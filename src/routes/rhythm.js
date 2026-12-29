'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const R = require('../lib/rhythm');
const Steady = require('../lib/rhythm/steady');

router.use(authenticate);
router.use((req, res, next) => (hasRole(req.user, ['manager', 'admin']) ? next() : res.status(403).json({ error: 'Managers only.' })));
router.param('id', (req, res, next, v) => (/^\d+$/.test(v) ? next() : res.status(404).json({ error: 'Not found' })));
const audit = (req, action, id, meta) => recordAudit({ req, action: `rhythm.${action}`, entity_type: 'rhythm', entity_id: id, meta }).catch(() => {});
const fail = (res, e) => {
  if (e.code === '42P01') return res.status(503).json({ error: 'The rhythm is not set up on this system yet.', available: false });
  if (!e.status) console.error('[rhythm]', e.message);
  res.status(e.status || 500).json({ error: e.status ? e.message : 'Internal error' });
};

async function staffNames(db) {
  const { rows } = await db.query(`SELECT id, first_name FROM staff WHERE COALESCE(is_active, true) ORDER BY first_name, id`);
  return rows.map(r => ({ id: Number(r.id), name: r.first_name || `Staff ${r.id}` }));
}

// GET /plan — eight weeks of planned minutes per person, and the moves Wren suggests
router.get('/plan', async (req, res) => {
  try {
    const db = getPool();
    const [p, staff, roles] = [await Steady.plan(db), await staffNames(db), await R.getRoles(db)];
    const nameOf = new Map(staff.map(s => [s.id, s.name]));
    for (const o of p.owners) o.name = nameOf.get(o.staff_id) || o.role_label;
    for (const s of p.suggestions) s.name = nameOf.get(s.staff_id) || '';
    const { rows: moved } = await db.query(
      `SELECT o.task_id, t.title, to_char(o.moved_from,'YYYY-MM-DD') AS moved_from, to_char(o.moved_to,'YYYY-MM-DD') AS moved_to, t.owner_staff_id
         FROM rhythm_occurrences o JOIN tasks t ON t.id = o.task_id
        WHERE o.moved_at IS NOT NULL AND t.status IN ('open','in_progress') ORDER BY o.moved_at DESC LIMIT 20`);
    // roles with nobody (active) behind them: their jobs fall to the owner until someone is set
    const active = new Set(staff.map(s => s.id));
    const unfilled = R.ROLES.filter(r => !roles[r] || !active.has(Number(roles[r]))).map(r => R.ROLE_LABEL[r]);
    res.json({ ...p, moved, unfilled_roles: unfilled, enabled: await R.isEnabled(db),
      generated_on: await R.getSetting(db, 'rhythm_generated_on', null), horizon_days: R.HORIZON_DAYS });
  } catch (e) { fail(res, e); }
});

// POST /moves/accept { task_id, to_date } — the click. Changes that task's date and nothing else.
router.post('/moves/accept', async (req, res) => {
  try {
    const { task_id, to_date } = req.body || {};
    if (!/^\d+$/.test(String(task_id)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(to_date || ''))) return res.status(400).json({ error: 'task_id and to_date are needed' });
    const s = await Steady.acceptMove(getPool(), { task_id: Number(task_id), to_date, staff_id: req.user.id });
    audit(req, 'move_accept', Number(task_id), { from: s.from_date, to: s.to_date, minutes: s.minutes });
    res.json({ ok: true, moved: s });
  } catch (e) { fail(res, e); }
});

// POST /moves/undo { task_id } — put it back on the date the rhythm gave it
router.post('/moves/undo', async (req, res) => {
  try {
    const { task_id } = req.body || {};
    if (!/^\d+$/.test(String(task_id))) return res.status(400).json({ error: 'task_id is needed' });
    const r = await Steady.undoMove(getPool(), { task_id: Number(task_id) });
    audit(req, 'move_undo', Number(task_id), { to: r.date });
    res.json({ ok: true, ...r });
  } catch (e) { fail(res, e); }
});

// POST /generate — make the next six weeks of tasks now (the same job the daily beat runs; a second click makes nothing)
router.post('/generate', async (req, res) => {
  try {
    const r = await R.generate(getPool(), { dryRun: !!(req.body && req.body.dry_run) });
    audit(req, 'generate', null, { created: r.created, adopted: r.adopted, updated: r.updated, dry_run: !!(req.body && req.body.dry_run) });
    res.json({ window: r.window, created: r.created, adopted: r.adopted, covered: r.covered, updated: r.updated, already_there: r.skipped, would_create: r.would_create.length });
  } catch (e) { fail(res, e); }
});

router.get('/week-message', async (req, res) => {
  try { const b = await require('../lib/rhythm/week-message').build(getPool()); res.json({ text: b.text, count: b.count, minutes: b.minutes, week: b.week, sent: false }); }
  catch (e) { fail(res, e); }
});

// PUT /settings { enabled?, roles? } — the switch, and who holds each role (staff ids)
router.put('/settings', async (req, res) => {
  try {
    const db = getPool(), b = req.body || {}, changed = {};
    if (typeof b.enabled === 'boolean') { await R.setSetting(db, 'rhythm_enabled', b.enabled ? 'true' : 'false', req.user.id); changed.enabled = b.enabled; }
    if (b.roles && typeof b.roles === 'object') {
      const cur = await R.getRoles(db);
      for (const r of R.ROLES) if (b.roles[r] !== undefined) { const n = Number(b.roles[r]); cur[r] = Number.isFinite(n) && n > 0 ? n : null; }
      if (!cur.owner) return res.status(400).json({ error: 'The owner role needs a person.' });
      await R.setSetting(db, 'rhythm_role_staff', JSON.stringify(cur), req.user.id); changed.roles = cur;
    }
    audit(req, 'settings', null, changed);
    res.json({ enabled: await R.isEnabled(db), roles: await R.getRoles(db) });
  } catch (e) { fail(res, e); }
});

// ── the editable year view (b669 part 5) ─────────────────────────────────────────────────────────────────────
const int = (v, lo, hi, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def; };
function cleanRule(recurrence, r = {}) {
  if (recurrence === 'weekly') return { dow: int(r.dow, 1, 5, 1) };
  if (recurrence === 'monthly') {
    const out = { dom: int(r.dom, 1, 31, 1) };
    if (r.overrides && typeof r.overrides === 'object') {
      const ov = {};
      for (const [m, d] of Object.entries(r.overrides)) { const mm = int(m, 1, 12, null), dd = int(d, 1, 31, null); if (mm && dd) ov[mm] = dd; }
      if (Object.keys(ov).length) out.overrides = ov;
    }
    return out;
  }
  if (recurrence === 'months') {
    const months = [...new Set((Array.isArray(r.months) ? r.months : []).map(m => int(m, 1, 12, null)).filter(Boolean))].sort((a, b) => a - b);
    if (!months.length) { const e = new Error('Choose at least one month.'); e.status = 400; throw e; }
    return { months, day: int(r.day, 1, 31, 1) };
  }
  if (recurrence === 'termly' || recurrence === 'half_termly') return { from: r.from === 'end' ? 'end' : 'start', offset_days: int(r.offset_days, -90, 90, 0) };
  if (recurrence === 'every_n_weeks') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.start || ''))) { const e = new Error('Give the date of the first one.'); e.status = 400; throw e; }
    return { weeks: int(r.weeks, 1, 52, 6), start: r.start };
  }
  if (recurrence === 'before_anchor') {
    const out = { anchor: 'funding_headcount', working_days: int(r.working_days, 0, 40, 10) };
    if (r.approve_working_days != null && r.approve_working_days !== '') out.approve_working_days = int(r.approve_working_days, 0, 40, 3);
    return out;
  }
  const e = new Error('Unknown pattern.'); e.status = 400; throw e;
}
/** Body → the columns a manager may set. `cur` is the row being edited (null for a new job). */
function cleanJob(b = {}, cur) {
  const bad = m => { const e = new Error(m); e.status = 400; return e; };
  const has = k => Object.prototype.hasOwnProperty.call(b, k);
  const out = {};
  if (has('title') || !cur) { const t = String(b.title || '').trim(); if (t.length < 3 || t.length > 160) throw bad('Give the job a title (3 to 160 letters).'); out.title = t; }
  if (has('detail')) out.detail = String(b.detail || '').trim().slice(0, 600) || null;
  if (has('area') || !cur) { if (!R.AREAS.includes(String(b.area))) throw bad(`area must be one of: ${R.AREAS.join(', ')}`); out.area = String(b.area); }
  if (has('owner_role') || has('owner_staff_id') || !cur) {
    const sid = b.owner_staff_id == null || b.owner_staff_id === '' ? null : int(b.owner_staff_id, 1, 1e9, null);
    const role = b.owner_role == null || b.owner_role === '' ? null : String(b.owner_role);
    if (role && !R.ROLES.includes(role)) throw bad('Unknown role.');
    if (!sid && !role) throw bad('Choose who does it: a role or a person.');
    out.owner_staff_id = sid; out.owner_role = sid ? (role || (cur && cur.owner_role) || null) : role;
  }
  if (has('recurrence') || has('rule') || !cur) {
    const rec = String(has('recurrence') ? b.recurrence : cur && cur.recurrence);
    if (!R.RECURRENCES.includes(rec)) throw bad('Unknown pattern.');
    out.recurrence = rec; out.rule = JSON.stringify(cleanRule(rec, has('rule') ? b.rule : cur && cur.rule));
  }
  if (has('effort_minutes') || !cur) { const n = parseInt(b.effort_minutes, 10); if (!(n >= 1 && n <= 2400)) throw bad('Effort is in minutes, from 1 to 2400.'); out.effort_minutes = n; }
  if (has('prep_days')) out.prep_days = int(b.prep_days, 0, 120, 0);
  if (has('approve_by_offset')) out.approve_by_offset = b.approve_by_offset == null || b.approve_by_offset === '' ? null : int(b.approve_by_offset, 0, 120, 0);
  if (has('due_offset')) out.due_offset = int(b.due_offset, 0, 120, 0);
  if (has('link')) { const l = String(b.link || '').trim(); if (l && !/^\/[A-Za-z0-9._~\/?#=&%-]*$/.test(l)) throw bad('The link must be a Wren page, starting with "/".'); out.link = l || null; }
  for (const k of ['statutory', 'movable', 'date_confirmed']) if (has(k)) out[k] = !!b[k];
  return out;
}
const pubJob = (j, ctx) => {
  const owner = R.ownerOf(j, ctx.roles, ctx.active);
  const asked = j.owner_staff_id || (j.owner_role && ctx.roles[j.owner_role]) || null;
  return {
    id: j.id, slug: j.slug, title: j.title, detail: j.detail, area: j.area, owner_role: j.owner_role, owner_staff_id: j.owner_staff_id,
    owner: { staff_id: owner, name: ctx.nameOf.get(owner) || `Staff ${owner}`, role_label: j.owner_staff_id ? null : R.ROLE_LABEL[j.owner_role] || null,
      fallen_to_owner: Number(asked) !== Number(owner) },
    recurrence: j.recurrence, rule: j.rule || {}, when: R.describe(j, ctx.anchors),
    effort_minutes: j.effort_minutes, prep_days: j.prep_days, approve_by_offset: j.approve_by_offset, due_offset: j.due_offset,
    link: j.link, link_kind: j.link_kind, link_ref: j.link_ref, statutory: j.statutory, movable: j.movable, date_confirmed: j.date_confirmed,
    active: j.active, retired_at: j.retired_at, source: j.source,
    next: j.active ? R.expandOpen(j, ctx.today, R.addDays(ctx.today, 400), ctx.anchors, ctx.closed).slice(0, 2).map(o => ({ planned: o.planned, due: o.due })) : [],
    tasks_made: Number(ctx.counts.get(j.id) || 0),
  };
};
async function jobCtx(db) {
  const staff = await staffNames(db), today = R.londonYmd();
  const { rows } = await db.query('SELECT job_id, count(task_id) AS n FROM rhythm_occurrences GROUP BY job_id');
  return { staff, today, nameOf: new Map(staff.map(s => [s.id, s.name])), roles: await R.getRoles(db), active: await R.activeStaffIds(db),
    anchors: await R.loadAnchors(db), closed: await R.loadClosed(db, R.addDays(today, -10), R.addDays(today, 450)),
    counts: new Map(rows.map(r => [r.job_id, r.n])) };
}

// GET /jobs — every job, retired ones too (retiring keeps history), with who does it and when it next falls
router.get('/jobs', async (req, res) => {
  try {
    const db = getPool(), ctx = await jobCtx(db);
    const { rows } = await db.query('SELECT * FROM rhythm_jobs ORDER BY active DESC, id');
    res.json({ jobs: rows.map(j => pubJob(j, ctx)), roles: ctx.roles, role_labels: R.ROLE_LABEL, staff: ctx.staff, areas: R.AREAS, enabled: await R.isEnabled(db), today: ctx.today });
  } catch (e) { fail(res, e); }
});

// After a change: keep the open tasks in step (only when the rhythm is switched on; otherwise nothing is made)
async function afterEdit(db, jobId) {
  const out = { cancelled: await R.pruneOrphans(db, jobId) };
  if (await R.isEnabled(db)) { const g = await R.generate(db); out.created = g.created; out.updated = g.updated; }
  return out;
}

// POST /jobs — add a job
router.post('/jobs', async (req, res) => {
  try {
    const db = getPool(), c = cleanJob(req.body || {}, null);
    const cols = Object.keys(c);
    const { rows: [j] } = await db.query(
      `INSERT INTO rhythm_jobs (${cols.join(', ')}, source, created_by, updated_by) VALUES (${cols.map((k, i) => (k === 'rule' ? `$${i + 1}::jsonb` : `$${i + 1}`)).join(', ')}, 'manual', $${cols.length + 1}, $${cols.length + 1}) RETURNING *`,
      [...cols.map(k => c[k]), req.user.id]);
    const after = await afterEdit(db, j.id);
    audit(req, 'job_add', j.id, { recurrence: j.recurrence, effort_minutes: j.effort_minutes, ...after });
    res.status(201).json({ job: pubJob(j, await jobCtx(db)), ...after });
  } catch (e) { fail(res, e); }
});

// PUT /jobs/:id — edit the date, the owner, the effort or anything else. Open tasks follow; finished ones are history.
router.put('/jobs/:id', async (req, res) => {
  try {
    const db = getPool();
    const { rows: [cur] } = await db.query('SELECT * FROM rhythm_jobs WHERE id=$1', [req.params.id]);
    if (!cur) return res.status(404).json({ error: 'Job not found' });
    const c = cleanJob(req.body || {}, cur);
    const cols = Object.keys(c);
    if (!cols.length) return res.status(400).json({ error: 'Nothing to change.' });
    const { rows: [j] } = await db.query(
      `UPDATE rhythm_jobs SET ${cols.map((k, i) => `${k} = $${i + 2}${k === 'rule' ? '::jsonb' : ''}`).join(', ')}, updated_by=$${cols.length + 2}, updated_at=now() WHERE id=$1 RETURNING *`,
      [cur.id, ...cols.map(k => c[k]), req.user.id]);
    const after = j.active ? await afterEdit(db, j.id) : {};
    audit(req, 'job_edit', j.id, { changed: cols, ...after });
    res.json({ job: pubJob(j, await jobCtx(db)), ...after });
  } catch (e) { fail(res, e); }
});

// POST /jobs/:id/retire — it stops making tasks; open ones are cancelled; the job and everything done stay as history
router.post('/jobs/:id/retire', async (req, res) => {
  try {
    const r = await R.retireJob(getPool(), Number(req.params.id), req.user.id);
    if (!r.retired) return res.status(409).json({ error: 'That job is already retired, or is not there.' });
    audit(req, 'job_retire', Number(req.params.id), { cancelled: r.cancelled });
    res.json({ ok: true, ...r });
  } catch (e) { fail(res, e); }
});

// POST /jobs/:id/restore — bring a retired job back
router.post('/jobs/:id/restore', async (req, res) => {
  try {
    const db = getPool();
    const { rows: [j] } = await db.query(`UPDATE rhythm_jobs SET active=true, retired_at=NULL, retired_by=NULL, updated_by=$2, updated_at=now() WHERE id=$1 AND NOT active RETURNING id`, [req.params.id, req.user.id]);
    if (!j) return res.status(409).json({ error: 'That job is not retired.' });
    audit(req, 'job_restore', j.id, {});
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

const Flex = require('../lib/rhythm/flex');

router.get('/needs-you', async (req, res) => {
  try {
    const db = getPool();
    let who = Number(req.user.id);
    if (req.query.for !== undefined) {
      const want = Number(req.query.for);
      if (!Number.isInteger(want) || want < 1) return res.status(400).json({ error: 'for is a staff id' });
      if (want !== who) {
        let viewers = [];
        try { viewers = JSON.parse(await R.getSetting(db, 'handover_viewers', '[]')).map(Number); } catch (_) { viewers = []; }
        if (who !== 1 && !viewers.includes(who)) return res.status(403).json({ error: 'You can only see your own week.' });
        if (want !== 1 && !viewers.includes(want)) return res.status(403).json({ error: 'You can only see your own week.' });
        who = want;
      }
    }
    const out = await Flex.needsYou(db, who);
    out.mine = who === Number(req.user.id);
    res.json(out);
  } catch (e) { fail(res, e); }
});

router.post('/tasks/:id/snooze-week', async (req, res) => {
  try {
    const db = getPool(), id = Number(req.params.id), me = Number(req.user.id);
    const { rows: [t] } = await db.query(
      `SELECT t.owner_staff_id, EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.staff_id = $2) AS assigned FROM tasks t WHERE t.id = $1`, [id, me]);
    if (!t) return res.status(404).json({ error: 'Not found' });
    if (me !== 1 && Number(t.owner_staff_id) !== me && !t.assigned) return res.status(403).json({ error: 'That job belongs to somebody else.' });
    const r = await Flex.snoozeWeek(db, { task_id: id, staff_id: me });
    audit(req, 'snooze_week', id, { from: r.from_date, to: r.to_date });
    res.json({ ok: true, ...r });
  } catch (e) { fail(res, e); }
});

module.exports = router;
