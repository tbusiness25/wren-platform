'use strict';
/**
 * rota-builder routes — b712. Mounted by routes/rota.js at /api/rota/builder (already authenticated).
 * Managers only. Nothing here publishes: publishing stays on the existing publish routes.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const { hasRole } = require('../middleware/auth');
const { canViewSalaries } = require('../lib/capabilities');
const approvers = require('../lib/staffing-approvers');
const data = require('../lib/rota-data');
const builder = require('../lib/rota-builder');
const publish = require('../lib/rota-publish');
const S = require('../lib/rota-statutory');

router.use((req, res, next) => (hasRole(req.user, ['manager', 'deputy_manager', 'admin'])
  ? next() : res.status(403).json({ error: 'Manager access required' })));

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const wrap = fn => async (req, res) => {
  try { await fn(req, res, getPool()); }
  catch (e) {
    if (e instanceof builder.BuildRefused) return res.status(e.status).json({ error: e.code, message: e.message });
    if (e.code === '42P01' || e.code === '42703') return res.status(503).json({ error: 'not_migrated', message: 'The rota builder needs its database update (migrations/2026-12-03-b712-rota-builder.sql).' });
    console.error(`rota builder ${req.method} ${req.path}:`, e.message);
    res.status(500).json({ error: 'The rota builder could not do that.' });
  }
};
const weekParam = (req, res) => {
  if (!DATE.test(req.params.date || '') || Number.isNaN(Date.parse(req.params.date))) { res.status(400).json({ error: 'date=YYYY-MM-DD required' }); return null; }
  return data.mondayOf(req.params.date);
};

router.get('/week/:date', wrap(async (req, res, db) => {
  const ws = weekParam(req, res); if (!ws) return;
  const withPay = await canViewSalaries(req.user);
  const inputs = await data.loadInputs(db, ws);
  const report = await data.analyseWeek(db, ws, { inputs, withPay });
  const { rows: w } = await db.query('SELECT id, status, published_at, version FROM rota_weeks WHERE week_start = $1', [ws]);
  const { rows: b } = await db.query('SELECT id, built_at, summary, model FROM rota_builds WHERE week_start = $1 ORDER BY id DESC LIMIT 1', [ws]);
  const { rows: edits } = await db.query('SELECT id, staff_id, shift_date::text AS shift_date, field, old_value, new_value, reason FROM rota_edits WHERE week_start = $1 ORDER BY id DESC LIMIT 40', [ws]);
  const names = new Map(inputs.staff.map(s => [s.id, data.nameOf(s)]));
  const roomName = v => (inputs.rooms.find(r => r.id === Number(v)) || {}).name || (v ? 'room ' + v : 'no room');
  const say = (f, v) => (f === 'room' ? roomName(v) : v || '—');
  const view = w.length ? await publish.visibleWeek(db, ws) : null;
  const { rows: cand } = await db.query(`SELECT id FROM staff WHERE COALESCE(is_active,true) AND COALESCE(is_demo,false) = false AND (census_qts OR census_eyps OR census_eyts) ORDER BY id`);
  res.json({
    week_start: ws,
    has_shifts: report.staff.length > 0 && !!w.length,
    week: w[0] ? { id: w[0].id, published: !!w[0].published_at, status: w[0].status, version: w[0].version } : null,
    report,
    build: b[0] || null,
    changes: view && view.version > 1 ? view.changes.map(c => ({ staff_id: c.staff_id, name: names.get(c.staff_id) || `Staff ${c.staff_id}`, shift_date: c.shift_date, old: publish.shiftText(c.old, inputs.rooms), new: publish.shiftText(c.new, inputs.rooms) })) : [],
    edits: edits.map(e => ({ ...e, name: names.get(e.staff_id) || `Staff ${e.staff_id}`, old_text: say(e.field, e.old_value), new_text: say(e.field, e.new_value) })),
    learnt: inputs.preferences.map(p => ({ id: p.id, source: p.source, staff_id: p.staff_id, text: builder.habitText(inputs, p), evidence: p.evidence })),
    staff_choices: inputs.staff.map(s => ({ id: s.id, name: data.nameOf(s) })),
    settings: {
      publish_push: await publish.isOn(db, 'rota_publish_push'),
      publish_reminder: await publish.isOn(db, 'rota_publish_reminder', true),
      ratio_13_staff_id: Number(await data.setting(db, 'rota_ratio_13_staff_id')) || null,
      ratio_13_candidates: cand.map(c => ({ id: c.id, name: names.get(c.id) || `Staff ${c.id}` })),
      can_change: await approvers.isApprover(db, req.user),
    },
  });
}));

router.post('/week/:date/build', wrap(async (req, res, db) => {
  const ws = weekParam(req, res); if (!ws) return;
  res.json({ ok: true, ...(await builder.buildWeek(db, ws, { userId: req.user.id, replace: !!(req.body && req.body.replace) })) });
}));

router.post('/week/:date/cover', wrap(async (req, res, db) => {
  const ws = weekParam(req, res); if (!ws) return;
  res.json({ ok: true, ...(await builder.recover(db, ws)) });
}));

// One shift in a draft: room, times, lunch — with an optional reason Wren can learn from.
router.post('/shift/:id', wrap(async (req, res, db) => {
  const id = parseInt(req.params.id, 10);
  const { rows } = await db.query(`SELECT rs.id, rs.room_id, rs.planned_start::text AS s, rs.planned_end::text AS e, rs.break_start::text AS bs, rs.break_mins,
      rw.week_start::text AS week_start, rw.published_at FROM rota_shifts rs JOIN rota_weeks rw ON rw.id = rs.rota_week_id WHERE rs.id = $1`, [id || 0]);
  if (!rows.length) return res.status(404).json({ error: 'Shift not found' });
  const cur = rows[0];
  if (cur.published_at) return res.status(409).json({ error: 'rota_published', message: 'This week is published. Unlock it before changing it.' });
  const b = req.body || {};
  const time = (v, was) => { if (v === undefined) return was; if (v === '' || v === null) return null; if (S.toMin(v) == null || S.toMin(v) >= 1440) throw new builder.BuildRefused('bad_time', 'Times are written HH:MM.', 400); return S.hhmm(S.toMin(v)); };
  const short = t => (t ? String(t).slice(0, 5) : null);
  const start = time(b.planned_start, short(cur.s)), end = time(b.planned_end, short(cur.e)), lunch = time(b.lunch, short(cur.bs));
  if (start && end && S.toMin(end) <= S.toMin(start)) return res.status(400).json({ error: 'bad_time', message: 'The finish must be after the start.' });
  let room = cur.room_id;
  if (b.room_id !== undefined) {
    room = b.room_id === null || b.room_id === '' ? null : Number(b.room_id);
    if (room !== null && !(await db.query('SELECT 1 FROM rooms WHERE id = $1', [room])).rows.length) return res.status(400).json({ error: 'unknown room' });
  }
  const moved = room !== cur.room_id || start !== short(cur.s) || end !== short(cur.e) || lunch !== short(cur.bs);
  if (!moved) return res.json({ ok: true, unchanged: true });
  await db.query(`UPDATE rota_shifts SET room_id = $2, planned_start = $3, planned_end = $4, break_start = $5, covers = '[]'::jsonb WHERE id = $1`, [id, room, start, end, lunch]);
  const edits = await builder.recordEdits(db, cur.week_start, req.user.id, b.reason);
  res.json({ ok: true, recorded: edits.length });
}));

router.post('/edit/:id/reason', wrap(async (req, res, db) => {
  const reason = String((req.body && req.body.reason) || '').trim().slice(0, 300);
  if (!reason) return res.status(400).json({ error: 'reason required' });
  const { rows } = await db.query('UPDATE rota_edits SET reason = $2 WHERE id = $1 RETURNING *, shift_date::text AS shift_date', [parseInt(req.params.id, 10) || 0, reason]);
  if (!rows.length) return res.status(404).json({ error: 'Change not found' });
  const learnt = await builder.learnFrom(db, rows[0]);
  res.json({ ok: true, learnt: !!learnt });
}));

// Availability and habits typed by a manager.
router.post('/preferences', wrap(async (req, res, db) => {
  const { staff_id, day_of_week, kind, value } = req.body || {};
  const d = Number(day_of_week), sid = Number(staff_id);
  if (!Number.isInteger(d) || d < 0 || d > 4 || !['off', 'times', 'room', 'lunch'].includes(kind)) return res.status(400).json({ error: 'staff_id, day_of_week 0–4 and kind required' });
  if (!(await db.query('SELECT 1 FROM staff WHERE id = $1', [sid || 0])).rows.length) return res.status(404).json({ error: 'No such member of staff' });
  const v = kind === 'off' ? '' : String(value || '').trim();
  const good = kind === 'off' ? true
    : kind === 'times' ? /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(v) && S.toMin(v.slice(6)) > S.toMin(v.slice(0, 5))
      : kind === 'lunch' ? /^\d{2}:\d{2}$/.test(v)
        : !!(await db.query('SELECT 1 FROM rooms WHERE id = $1', [Number(v) || 0])).rows.length;
  if (!good) return res.status(400).json({ error: 'That value is not understood.' });
  await db.query(`INSERT INTO rota_preferences (source, staff_id, day_of_week, kind, value) VALUES ('manual',$1,$2,$3,$4)
     ON CONFLICT (staff_id, day_of_week, kind, value) DO UPDATE SET source = 'manual', active = true, deleted_at = NULL, deleted_by = NULL, updated_at = now()`, [sid, d, kind, v]);
  res.json({ ok: true });
}));

// "Delete" a Wren learnt line: the row is kept, marked, so it is never learnt again.
router.delete('/preferences/:id', wrap(async (req, res, db) => {
  const r = await db.query('UPDATE rota_preferences SET active = false, deleted_at = now(), deleted_by = $2 WHERE id = $1 AND deleted_at IS NULL', [parseInt(req.params.id, 10) || 0, req.user.id]);
  if (!r.rowCount) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
}));

// The switches. Turning the staff push on is the rota approver's decision.
router.post('/settings', wrap(async (req, res, db) => {
  if (!(await approvers.isApprover(db, req.user))) return res.status(403).json({ error: `Only ${await approvers.approverLabel(db)} can change these.` });
  const b = req.body || {}, set = [];
  if ('publish_push' in b) set.push(['rota_publish_push', b.publish_push === true ? 'true' : 'false']);
  if ('publish_reminder' in b) set.push(['rota_publish_reminder', b.publish_reminder === true ? 'true' : 'false']);
  if ('ratio_13_staff_id' in b) {
    const id = Number(b.ratio_13_staff_id) || 0;
    if (id && !(await db.query('SELECT 1 FROM staff WHERE id = $1 AND (census_qts OR census_eyps OR census_eyts)', [id])).rows.length) {
      return res.status(400).json({ error: 'That person has no QTS, EYPS or EYTS recorded in Wren.' });
    }
    set.push(['rota_ratio_13_staff_id', id ? String(id) : '']);
  }
  for (const [k, v] of set) {
    await db.query(`INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [k, v, req.user.id]);
  }
  res.json({ ok: true, saved: set.map(s => s[0]) });
}));

module.exports = router;
