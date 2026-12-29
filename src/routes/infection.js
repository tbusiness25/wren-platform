'use strict';
/**
 * b719 — infectious illness reporting and the illness tracker.
 *
 *   parentRouter  mounted at /welcome/illnesses/api   (parents identity gate: _WELCOME_API_RE; cookie identity)
 *     GET  /summary        { enabled, current, unseen, recent, list, mine }   notices never name a child
 *     GET  /form           the conditions a parent can pick, and the questions each one needs
 *     POST /preview        { answers } -> "when can they come back" (writes nothing)
 *     POST /seen           { id, acknowledge }   the pop-up was shown / "Seen it" was tapped
 *     GET  /case/:id       the family's own report      PUT /case/:id   update it (e.g. confirmed by the GP later)
 *   A new report is made by the existing POST /welcome/absence/api/report with an `illness` object (one absence, one case).
 *
 *   staffRouter   mounted at /api/infection           (signed-in staff; parents refused)
 *     GET  /access  /tracker  /off-now  /conditions  /export.csv  /cases/:id/audit
 *     POST /cases  PUT /cases/:id  POST /cases/:id/(confirm|not_infectious|clear|return_date)     managers
 *     PUT  /conditions/:key  PUT /settings  POST /rules-checked                                   managers
 *
 * Nothing here emails or texts anybody. Module flag: feature_flags.infection_tracker.
 */
const express = require('express');
const { getPool } = require('../db/pool');
const { parentEmailOf } = require('../lib/parent-identity');
const I = require('../lib/infection');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');

const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
const fail = (res, e, where) => {
  if (e && e.status) return res.status(e.status).json({ error: e.message });
  if (e && (e.code === '42P01' || e.code === '42703')) return res.status(503).json({ error: 'not_ready' });
  console.error(`[infection] ${where}:`, e && e.message);
  res.status(500).json({ error: 'Internal error' });
};
const wrap = (where, fn) => async (req, res) => { try { await fn(req, res, getPool()); } catch (e) { fail(res, e, where); } };

// ═══ parents ════════════════════════════════════════════════════════════════════════════════════
const parentRouter = express.Router();
parentRouter.use((req, res, next) => (req._portal === 'parents' ? next() : next('router')), noStore, express.json({ limit: '16kb' }));
parentRouter.use(async (req, res, next) => {
  try {
    req.pEmail = parentEmailOf(req);
    if (!req.pEmail) return res.status(401).json({ error: 'Not authenticated' });
    const db = getPool();
    req.pFamily = (await I.flagOn(db)) ? await I.familyOf(db, req.pEmail) : null;
    if (req.path === '/switch') return res.json({ enabled: !!req.pFamily });
    if (!req.pFamily) return req.path === '/summary' ? res.json({ enabled: false }) : res.status(404).json({ error: 'not_enabled' });
    next();
  } catch (e) { fail(res, e, 'parent gate'); }
});

parentRouter.get('/summary', wrap('summary', async (req, res, db) => {
  res.json({ enabled: true, ...(await I.forFamily(db, req.pEmail)) });
}));

parentRouter.get('/form', wrap('form', async (req, res, db) => {
  const cfg = await I.config(db);
  const list = (await I.conditions(db)).filter((c) => c.show_to_parents).map((c) => I.publicCondition(c, cfg));
  res.json({ conditions: list, children: req.pFamily.children.map((c) => ({ id: c.id, first_name: c.first_name })), today: I.londonYmd() });
}));

parentRouter.post('/preview', wrap('preview', async (req, res, db) => {
  const a = I.cleanAnswers((req.body || {}).answers, I.londonYmd());
  const cond = await I.condition(db, a.condition_key);
  if (!cond || !cond.active || !cond.show_to_parents) return res.status(400).json({ error: 'Choose what the illness is' });
  const r = I.returnFor(cond, a, await I.config(db));
  res.json({ state: r.state, date: r.date, words: r.words, rule: r.rule, not_before: r.not_before || null, link: cond.source_url, condition: cond.name, notice: cond.notice_allowed });
}));

parentRouter.post('/seen', wrap('seen', async (req, res, db) => {
  res.json(await I.markSeen(db, req.pEmail, (req.body || {}).id, !!(req.body || {}).acknowledge));
}));

async function ownCase(db, req) {
  const k = await I.getCase(db, req.params.id);
  if (!k || !req.pFamily.children.some((c) => c.id === k.child_id)) throw Object.assign(new Error('Not your report'), { status: 403 });
  return k;
}
parentRouter.get('/case/:id', wrap('case', async (req, res, db) => {
  const k = await ownCase(db, req);
  const { room_id, return_overridden_by, return_override_reason, manager_confirmed_at, source, ...mine } = k;
  res.json({ ...mine, id: Number(k.id) });
}));
parentRouter.put('/case/:id', wrap('case update', async (req, res, db) => {
  const k = await ownCase(db, req);
  const r = await I.updateCase(db, k.id, (req.body || {}).answers || {}, { kind: 'parent', email: req.pEmail });
  res.json({ id: Number(r.id), state: r.ret.state, date: r.ret.date, words: r.ret.words, rule: r.ret.rule, changed: r.changed });
}));

/**
 * Called by the existing absence route after it has made the absence row. Returns null when the module is
 * off or there is no illness block, so that route behaves exactly as before.
 */
async function caseFromAbsence(db, { email, childId, absenceId, illness }) {
  if (!illness || typeof illness !== 'object' || !(await I.flagOn(db))) return null;
  const r = await I.createCase(db, { childId, absenceId, body: illness, actor: { kind: 'parent', email } });
  return { id: Number(r.id), state: r.ret.state, date: r.ret.date, words: r.ret.words, rule: r.ret.rule, condition: r.condition.name, notice: r.condition.notice_allowed };
}
/** Checked BEFORE the absence row is made, so a bad illness block never leaves a half-made report. */
async function checkIllness(db, illness) {
  if (!illness || typeof illness !== 'object' || !(await I.flagOn(db))) return;
  const a = I.cleanAnswers(illness, I.londonYmd());
  const c = await I.condition(db, a.condition_key);
  if (!c || !c.active || !c.show_to_parents) throw Object.assign(new Error('Choose what the illness is'), { status: 400 });
  if (c.key === 'other' && !a.other_text) throw Object.assign(new Error('Say what the illness is'), { status: 400 });
}

// ═══ staff ══════════════════════════════════════════════════════════════════════════════════════
const staffRouter = express.Router();
staffRouter.use(authenticate, noStore, express.json({ limit: '32kb' }));
staffRouter.use((req, res, next) => (req.user && req.user.role === 'parent' ? res.status(403).json({ error: 'Staff only' }) : next()));
const isManager = (req) => hasRole(req.user, I.MANAGER_ROLES);
const manager = (req, res, next) => (isManager(req) ? next() : res.status(403).json({ error: 'Managers only' }));
const actor = (req) => ({ kind: 'staff', staffId: req.user.id });

staffRouter.get('/access', wrap('access', async (req, res, db) => { const enabled = await I.flagOn(db); res.json({ enabled, manager: isManager(req), access: enabled && isManager(req) }); }));
staffRouter.use(async (req, res, next) => { try { if (await I.flagOn(getPool())) return next(); res.status(404).json({ error: 'not_enabled' }); } catch (e) { fail(res, e, 'flag'); } });

staffRouter.get('/tracker', wrap('tracker', async (req, res, db) => {
  const mgr = isManager(req) && req.query.view !== 'staff';
  res.json(await I.tracker(db, { level: mgr ? 'manager' : 'staff', roomId: parseInt(req.query.room_id, 10) || null, history: mgr && req.query.history === '1', days: parseInt(req.query.days, 10) || 90 }));
}));
staffRouter.get('/off-now', wrap('off-now', async (req, res, db) => { res.json(await I.offNow(db)); }));

staffRouter.get('/conditions', wrap('conditions', async (req, res, db) => {
  const cfg = await I.config(db);
  const rows = await I.conditions(db, { all: isManager(req) });
  res.json({ manager: isManager(req), source: I.SEED.source, checked_on: cfg.checkedOn,
    settings: isManager(req) ? { mode: cfg.mode, min_room: cfg.minRoom, antibiotics_hours: cfg.abxHours, hpt_name: cfg.hptName, hpt_phone: cfg.hptPhone, can_set_mode: hasRole(req.user, ['owner', 'admin']) } : undefined,
    conditions: rows.filter((c) => isManager(req) || c.category !== 'private').map((c) => ({ ...c, rule_words: I.ruleWords(c, cfg) })) });
}));
staffRouter.put('/conditions/:key', manager, wrap('rule', async (req, res, db) => { res.json(await I.saveRule(db, req.params.key, req.body || {}, req.user.id)); }));

staffRouter.put('/settings', manager, wrap('settings', async (req, res, db) => {
  const b = req.body || {}, put = [];
  const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  if ('hpt_name' in b) put.push(['ukhsa_hpt_name', str(b.hpt_name, 120)]);
  if ('hpt_phone' in b) { const p = str(b.hpt_phone, 40); if (p && !/^[0-9+() -]{6,40}$/.test(p)) return res.status(400).json({ error: 'That does not look like a phone number' }); put.push(['ukhsa_hpt_phone', p]); }
  if ('min_room' in b) { const n = parseInt(b.min_room, 10); if (!(n >= 3 && n <= 60)) return res.status(400).json({ error: 'Smallest room to name: 3 to 60 children' }); put.push(['infection_notice_min_room_size', String(n)]); }
  if ('antibiotics_hours' in b) { const n = parseInt(b.antibiotics_hours, 10); if (!(n >= 0 && n <= 96)) return res.status(400).json({ error: 'Hours after starting treatment: 0 to 96' }); put.push(['infection_antibiotics_min_hours', String(n)]); }
  if ('mode' in b) {
    // Telling families without a second pair of eyes is the owner's choice alone.
    if (!hasRole(req.user, ['owner', 'admin'])) return res.status(403).json({ error: 'Only the owner can change how families are told' });
    if (!['review', 'on_confirm'].includes(b.mode)) return res.status(400).json({ error: 'mode: review or on_confirm' });
    put.push(['infection_notice_mode', b.mode]);
  }
  for (const [k, v] of put) await db.query(`INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [k, v, req.user.id]);
  res.json({ ok: true, saved: put.map((p) => p[0]) });
}));

staffRouter.post('/rules-checked', manager, wrap('rules-checked', async (req, res, db) => {
  const today = I.londonYmd();
  await db.query(`INSERT INTO settings (key, value, updated_by, updated_at) VALUES ('infection_rules_checked_on',$1,$2,now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [today, req.user.id]);
  await db.query(`UPDATE tasks SET status='done', completed_at=now(), updated_at=now(), completion_note='Checked on the Illness rules page' WHERE source='infection' AND source_ref LIKE 'rules-review-%' AND status IN ('open','in_progress') AND due_date <= CURRENT_DATE + 60`);
  res.json({ checked_on: today, next_task: await I.reviewTask(db, today) });
}));

staffRouter.post('/preview', manager, wrap('preview', async (req, res, db) => {
  const a = I.cleanAnswers((req.body || {}).answers, I.londonYmd());
  const cond = await I.condition(db, a.condition_key);
  if (!cond) return res.status(400).json({ error: 'Choose what the illness is' });
  const r = I.returnFor(cond, a, await I.config(db));
  res.json({ state: r.state, date: r.date, words: r.words, rule: r.rule, not_before: r.not_before || null });
}));

staffRouter.post('/cases', manager, wrap('log', async (req, res, db) => {
  const b = req.body || {};
  const childId = parseInt(b.child_id, 10);
  if (!childId) return res.status(400).json({ error: 'Choose the child' });
  const r = await I.createCase(db, { childId, absenceId: null, body: b.answers || {}, actor: actor(req) });
  res.status(201).json({ id: Number(r.id), state: r.ret.state, date: r.ret.date });
}));
staffRouter.put('/cases/:id', manager, wrap('edit', async (req, res, db) => {
  const r = await I.updateCase(db, req.params.id, (req.body || {}).answers || {}, actor(req));
  res.json({ id: Number(r.id), state: r.ret.state, date: r.ret.date, changed: r.changed });
}));
staffRouter.post('/cases/:id/:action', manager, wrap('act', async (req, res, db) => {
  if (!['confirm', 'not_infectious', 'clear', 'return_date'].includes(req.params.action)) return res.status(404).json({ error: 'Unknown action' });
  const k = await I.act(db, req.params.id, req.params.action, actor(req), req.body || {});
  const cfg = await I.config(db);
  res.json({ case: k, mode: cfg.mode });
}));
staffRouter.get('/cases/:id/audit', manager, wrap('audit', async (req, res, db) => {
  const { rows } = await db.query(
    `SELECT a.action, a.actor_kind, a.changes, a.created_at, s.first_name AS by FROM infection_case_audit a LEFT JOIN staff s ON s.id = a.actor_staff_id WHERE a.case_id = $1 ORDER BY a.created_at, a.id`, [parseInt(req.params.id, 10) || 0]);
  res.json(rows);
}));

staffRouter.get('/export.csv', manager, wrap('export', async (req, res, db) => {
  const rows = await I.countsByMonth(db, parseInt(req.query.months, 10) || 12);
  const q = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', 'attachment; filename="illness-counts.csv"');
  res.send(['Month,Illness,Room,Cases,Confirmed by a manager,Not infectious after all'].concat(rows.map((r) => [r.month, q(r.condition), q(r.room), r.cases, r.confirmed, r.not_infectious].join(','))).join('\n') + '\n');
}));

module.exports = staffRouter;
module.exports.parentRouter = parentRouter;
module.exports.caseFromAbsence = caseFromAbsence;
module.exports.checkIllness = checkIllness;
