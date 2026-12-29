'use strict';
// Late collections (26 Dec 2026, task 771), mounted by src/routes/attendance.js at /api/attendance/late, so the walls round attendance
// (staff only, at the nursery on tablets, never the staff-HR or family sites) are the walls round this.
//   GET  /switches            { enabled, slip }
//   PUT  /switches            managers
//   POST /                    anybody who signs children in and out writes one down (one row per child per day; again = put it right)
//   POST /:id/slip-given      the slip was handed over
//   GET  /?from&to            managers: the list, with what the Terms say and what was decided
//   PUT  /:id/outcome         managers: on the bill, let off, or still waiting. This is a note for the office: no bill is changed.
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const { closingTimeSetting } = require('../lib/child-day-gate');
const L = require('../lib/late-collection');

router.use(authenticate);
router.use((req, res, next) => (req._portal === 'parents' || !req.user || req.user.role === 'parent' ? res.status(403).json({ error: 'Not available here' }) : next()));

router.param('id', (req, res, next, id) => (/^\d{1,9}$/.test(id) ? next() : res.status(404).json({ error: 'Not found' })));

const isManager = (req) => authenticate.rolesHeldBy(req.user.role).includes('manager');
const manager = (req, res, next) => (isManager(req) ? next() : res.status(403).json({ error: 'Managers only' }));
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const clean = (v, n) => { const t = String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n); return t || null; };
const wrap = (fn) => (req, res) => fn(req, res, getPool()).catch((e) => {
  if (e.code === '42P01') return res.status(503).json({ error: 'Late collections are not set up here yet' });
  console.error('[late-collections]', e.message); res.status(500).json({ error: 'That did not work. Please try again.' });
});
const shape = (r) => ({ ...r, date: r.date, collected_at: String(r.collected_at).slice(0, 5) });
const COLS = `l.id, l.child_id, to_char(l.date, 'YYYY-MM-DD') AS date, l.collected_at, l.minutes_late, l.collected_by, l.stayed_ids, l.reason,
  l.charge_pence, l.outcome, l.outcome_note, l.outcome_at, l.slip_given_at, l.recorded_at`;

router.get('/switches', wrap(async (req, res, db) => res.json(Object.assign(await L.switches(db), { can_change: isManager(req) }))));

router.put('/switches', manager, wrap(async (req, res, db) => {
  const before = await L.switches(db);
  for (const k of Object.keys(L.SWITCHES)) {
    if (typeof (req.body || {})[k] !== 'boolean') continue;
    await db.query(`INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [L.SWITCHES[k], String(req.body[k]), req.user.id]);
  }
  const after = await L.switches(db);
  recordAudit({ req, action: 'update', entity_type: 'late_collection_switches', entity_id: null, meta: { before, after } });
  res.json(Object.assign(after, { can_change: true }));
}));

router.post('/', wrap(async (req, res, db) => {
  if (!(await L.switches(db)).enabled) return res.status(409).json({ error: 'Writing down late collections is switched off' });
  const b = req.body || {}, childId = Number(b.child_id);
  if (!Number.isInteger(childId) || childId < 1) return res.status(400).json({ error: 'Which child?' });
  const at = L.toMin(b.collected_at), closing = L.toMin(await closingTimeSetting(db));
  if (at === null) return res.status(400).json({ error: 'What time was the child collected?' });
  const minutes = at - closing;
  if (minutes < 1) return res.status(400).json({ error: 'That is before closing time, so it is not late' });
  if (at > L.toMin(L.londonTime()) + 1) return res.status(400).json({ error: 'That time has not come yet' });
  const { rows: [child] } = await db.query(
    `SELECT c.id, bool_or(a.sign_out_time IS NOT NULL) AS out FROM children c
       LEFT JOIN attendance a ON a.child_id = c.id AND a.date = (now() AT TIME ZONE 'Europe/London')::date WHERE c.id = $1 GROUP BY c.id`, [childId]);
  if (!child) return res.status(404).json({ error: 'Child not found' });
  if (!child.out) return res.status(409).json({ error: 'Sign the child out first' });
  const asked = [...new Set((Array.isArray(b.stayed_ids) ? b.stayed_ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 6);
  const { rows: real } = await db.query('SELECT id FROM staff WHERE id = ANY($1::int[]) AND is_active = true', [asked]);
  const stayed = real.map((r) => r.id);
  if (stayed.length < 2) return res.status(400).json({ error: 'Choose the two people who stayed. If only one did, tell a manager.' });   // the owner, 27 Dec 2026 (question 20)
  // Written down again the same day = put right, unless the office has already dealt with it.
  const { rows: [row] } = await db.query(
    `INSERT INTO late_collections AS l (child_id, date, collected_at, minutes_late, collected_by, stayed_ids, reason, charge_pence, recorded_by)
     VALUES ($1, (now() AT TIME ZONE 'Europe/London')::date, $2::time, $3, $4, $5::int[], $6, $7, $8)
     ON CONFLICT (child_id, date) DO UPDATE SET collected_at = EXCLUDED.collected_at, minutes_late = EXCLUDED.minutes_late, collected_by = EXCLUDED.collected_by,
       stayed_ids = EXCLUDED.stayed_ids, reason = EXCLUDED.reason, charge_pence = EXCLUDED.charge_pence, recorded_by = EXCLUDED.recorded_by, updated_at = now()
       WHERE l.outcome = 'waiting'
     RETURNING ${COLS}`,
    [childId, String(b.collected_at).slice(0, 5), minutes, clean(b.collected_by, 120), stayed, clean(b.reason, 300), L.chargePence(minutes), req.user.id]);
  if (!row) return res.status(409).json({ error: 'The office has already dealt with this one. Ask a manager to change it.' });
  recordAudit({ req, action: 'create', entity_type: 'late_collection', entity_id: row.id, meta: { child_id: childId, minutes_late: minutes } });
  const s = await L.switches(db);
  res.json(Object.assign(shape(row), { slip: s.slip, closing: await closingTimeSetting(db) }));
}));

router.post('/:id/slip-given', wrap(async (req, res, db) => {
  if (!(await L.switches(db)).slip) return res.status(409).json({ error: 'Late slips are switched off' });
  const { rows: [row] } = await db.query(
    `UPDATE late_collections l SET slip_given_at = COALESCE(slip_given_at, now()), slip_given_by = COALESCE(slip_given_by, $2), updated_at = now() WHERE id = $1 RETURNING ${COLS}`,
    [req.params.id, req.user.id]);
  if (!row) return res.status(404).json({ error: 'Not found' });
  recordAudit({ req, action: 'update', entity_type: 'late_collection', entity_id: row.id, meta: { action_detail: 'slip_given' } });
  res.json(shape(row));
}));

router.get('/', manager, wrap(async (req, res, db) => {
  const from = YMD.test(req.query.from) ? req.query.from : null, to = YMD.test(req.query.to) ? req.query.to : null;
  const { rows } = await db.query(
    `SELECT ${COLS}, c.first_name, c.last_name, r.name AS room_name,
            (SELECT array_agg(s.first_name || ' ' || s.last_name ORDER BY s.first_name) FROM staff s WHERE s.id = ANY(l.stayed_ids)) AS stayed_names
       FROM late_collections l JOIN children c ON c.id = l.child_id LEFT JOIN rooms r ON r.id = c.room_id
      WHERE l.date >= COALESCE($1::date, CURRENT_DATE - 92) AND l.date <= COALESCE($2::date, CURRENT_DATE)
      ORDER BY l.date DESC, l.collected_at DESC LIMIT 500`, [from, to]);
  res.json({ rows: rows.map(shape), switches: await L.switches(db), closing: await closingTimeSetting(db) });
}));

router.put('/:id/outcome', manager, wrap(async (req, res, db) => {
  const outcome = String((req.body || {}).outcome || '');
  if (!['waiting', 'on_bill', 'let_off'].includes(outcome)) return res.status(400).json({ error: 'Choose: on the bill, let off, or waiting' });
  const { rows: [row] } = await db.query(
    `UPDATE late_collections l SET outcome = $2, outcome_note = $3, outcome_by = $4, outcome_at = now(), updated_at = now() WHERE id = $1 RETURNING ${COLS}`,
    [req.params.id, outcome, clean(req.body.note, 300), req.user.id]);
  if (!row) return res.status(404).json({ error: 'Not found' });
  recordAudit({ req, action: 'update', entity_type: 'late_collection', entity_id: row.id, meta: { outcome } });
  res.json(shape(row));
}));

module.exports = router;
