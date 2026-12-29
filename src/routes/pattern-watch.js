'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const PW = require('../lib/pattern-watch');

router.use(authenticate);
router.use((req, res, next) => (req.user && req.user.role !== 'parent' && req.user.id ? next() : res.status(403).json({ error: 'Staff only.' })));
router.param('id', (req, res, next, v) => (/^\d+$/.test(v) ? next() : res.status(404).json({ error: 'Not found' })));
const isManager = (req) => hasRole(req.user, ['manager', 'admin']);
const managers = (req, res, next) => (isManager(req) ? next() : res.status(403).json({ error: 'Managers only.' }));
const audit = (req, action, id, meta) => recordAudit({ req, action: `pattern_watch.${action}`, entity_type: 'pattern_finding', entity_id: id, meta }).catch(() => {});
const fail = (res, e) => {
  if (e.code === '42P01') return res.status(503).json({ error: 'Pattern watch is not set up on this system yet.', available: false });
  if (!e.status) console.error('[pattern-watch]', e.message);
  res.status(e.status || 500).json({ error: e.status ? e.message : 'Internal error' });
};
const scopeOf = (req) => ({ ...(isManager(req) ? { all: true } : { key_person_id: req.user.id }), dsl: !!req._dsl });
router.use(async (req, res, next) => { req._dsl = await PW.isDsl(getPool(), req.user.id); next(); });
// Who may act on one finding: a safeguarding one belongs to the leads; everything else to managers. Anybody else is told
// it is not there, which is also what they would see in their list.
const mayAct = async (req, res, next) => {
  try {
    const f = await PW.getFinding(getPool(), Number(req.params.id));
    if (PW.isDslKind(f.kind) ? req._dsl : isManager(req)) return next();
    if (PW.isDslKind(f.kind)) return res.status(404).json({ error: 'That finding is not there.' });
    return res.status(403).json({ error: 'Managers only.' });
  } catch (e) { return fail(res, e); }
};

// GET / — the findings this person may see. ?show=open (default) | dismissed | resolved, ?category=
router.get('/', async (req, res) => {
  try {
    const db = getPool();
    const show = String(req.query.show || 'open');
    const statuses = show === 'dismissed' ? ['dismissed'] : show === 'resolved' ? ['resolved'] : PW.OPEN;
    const category = PW.CATEGORIES[req.query.category] ? String(req.query.category) : null;
    const manager = isManager(req);
    const findings = await PW.list(db, { statuses, category, scope: scopeOf(req) });
    const out = { available: true, can_manage: manager, safeguarding_lead: req._dsl, show, findings,
      categories: Object.fromEntries(Object.entries(PW.CATEGORIES).map(([k, c]) => [k, c.label])) };
    if (manager) {
      out.enabled = await PW.isEnabled(db);
      out.counts = await PW.counts(db, { dsl: req._dsl });
      out.last_run = await PW.lastRun(db);
      out.dismissed = (await db.query(`SELECT count(*)::int AS n FROM pattern_findings WHERE status='dismissed' AND ($1 OR NOT (kind = ANY($2::text[])))`, [req._dsl, PW.DSL_KINDS])).rows[0].n;
      if (!req._dsl && !(await PW.dslIds(db)).length) out.no_dsl = 'Wren also checks for children who are away without a reason. Only a safeguarding lead can see those, and nobody is recorded as one. Set it on their staff record.';
      out.suppress_days = PW.SUPPRESS_DAYS;
    } else {
      // counts of what THEY can see only: never a hint of how many staff or money findings exist
      out.counts = { children: { new: findings.filter(f => f.status === 'new').length, open: findings.length } };
    }
    res.json(out);
  } catch (e) { fail(res, e); }
});

// POST /:id/status { status: new | seen | acting }
router.post('/:id/status', mayAct, async (req, res) => {
  try {
    const f = await PW.setStatus(getPool(), Number(req.params.id), String((req.body || {}).status || ''), req.user.id);
    audit(req, 'status', f.id, { kind: f.kind, status: f.status });
    res.json({ ok: true, id: f.id, status: f.status });
  } catch (e) { fail(res, e); }
});

// POST /:id/dismiss { reason } — away for 60 days unless it gets worse
router.post('/:id/dismiss', mayAct, async (req, res) => {
  try {
    const f = await PW.dismiss(getPool(), Number(req.params.id), (req.body || {}).reason, req.user.id);
    audit(req, 'dismiss', f.id, { kind: f.kind, severity: Number(f.severity), worse_at: Number(f.worse_at) });
    res.json({ ok: true, id: f.id, status: f.status, suppressed_until: String(f.suppressed_until instanceof Date ? f.suppressed_until.toLocaleDateString('en-CA') : f.suppressed_until).slice(0, 10) });
  } catch (e) { fail(res, e); }
});

// POST /:id/task — one click: the finding becomes a ladn.tasks row for the person who clicked (never a second one)
router.post('/:id/task', mayAct, async (req, res) => {
  try {
    const r = await PW.makeTask(getPool(), Number(req.params.id), req.user.id);
    if (r.created) audit(req, 'task', r.finding.id, { kind: r.finding.kind, task_id: r.task_id });
    res.json({ ok: true, id: r.finding.id, task_id: r.task_id, created: r.created, status: r.created ? r.finding.status : undefined });
  } catch (e) { fail(res, e); }
});

// POST /run — look now (the nightly run does this by itself). Managers only. Writes findings; sends nothing.
router.post('/run', managers, async (req, res) => {
  try {
    const db = getPool();
    const r = await PW.run(db, { trigger: `manual:${req.user.id}` });
    const worded = await PW.word(db, { limit: 8 }).catch(() => ({ unavailable: true }));
    audit(req, 'run', null, { counts: r.counts, failed: r.failed.map(f => f.watcher) });
    res.json({ ok: true, today: r.today, counts: r.counts, failed: r.failed.map(f => f.watcher), worded: worded.worded || 0 });
  } catch (e) { fail(res, e); }
});

// GET /digest — the text of Friday's message, as it would read now. Shows it; sends nothing.
router.get('/digest', managers, async (req, res) => {
  try {
    const d = await PW.digest(getPool());
    res.json({ text: d.text, total: d.total, new: d.new, sends: 'Fridays from 15:00, to the owner only, when Pattern watch is switched on.' });
  } catch (e) { fail(res, e); }
});

// POST /enabled { on } — the switch for the nightly run and the Friday message
router.post('/enabled', managers, async (req, res) => {
  try {
    const on = (req.body || {}).on === true;
    await PW.setSetting(getPool(), 'pattern_watch_enabled', on ? 'true' : 'false', req.user.id);
    audit(req, on ? 'switch_on' : 'switch_off', null, {});
    res.json({ ok: true, enabled: on });
  } catch (e) { fail(res, e); }
});

module.exports = router;
