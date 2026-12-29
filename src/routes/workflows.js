'use strict';
/**
 * /api/workflows — 24 Dec 2026. Wren Workflows (src/lib/workflows). When → if → then, in Wren's own database.
 *
 * This file used to pass calls on to n8n. n8n has gone (its licence does not allow us to ship it), and so have the
 * 36 "templates" that were only names of n8n flows that were never built.
 *
 * WHO: managers and the deputy, for everything, because runs and drafts can name families and private staff matters.
 * The one exception is /mine: a member of staff asked a question by a workflow may see and answer that question.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const W = require('../lib/workflows');
const O = require('../lib/workflows/outward');
const P = require('../lib/workflows/people');
const ST = require('../lib/workflows/steps');
const SRC = require('../lib/workflows/sources');
const TPL = require('../lib/workflows/templates');
const C = require('../lib/workflows/clock');

router.use(authenticate);
const h = (fn) => async (req, res) => {
  try { const r = await fn(req, res); if (r !== undefined && !res.headersSent) res.json(r); }
  catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message, problems: e.problems });
    console.error('[workflows]', e.message); res.status(500).json({ error: 'That did not work. Please try again.' });
  }
};
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const me = (req) => Number(req.user && req.user.id) || 0;

// Is anything set up here? And is there a review queue, which is where families' emails are approved at this setting?
router.use(async (req, res, next) => {
  try { if (await W.ensure(getPool())) return next(); } catch (_) { /* falls through */ }
  res.status(503).json({ error: 'Workflows are not set up here yet.' });
});
const inQueue = () => { try { return !!require('../lib/review-queue').running; } catch (_) { return false; } };

// ── what a member of staff has been asked ────────────────────────────────────────────────────────────────────
async function questionsFor(db, staffId, manager) {
  const { rows } = await db.query(`SELECT a.id, a.subject, a.who, a.made_at, a.run_id, r.why, r.subject_type, r.subject_id, au.name AS workflow
    FROM automation_approvals a JOIN automation_runs r ON r.id = a.run_id JOIN automations au ON au.id = a.automation_id WHERE a.kind = 'question' AND a.status = 'waiting' ORDER BY a.made_at`);
  const out = [];
  for (const q of rows) if (manager || (await P.resolve(db, q.who, { type: q.subject_type, id: q.subject_id })).people.some((p) => p.id === staffId)) out.push({ id: q.id, question: q.subject, why: q.why, workflow: q.workflow, made_at: q.made_at });
  return out;
}
router.get('/mine', h(async (req) => ({ questions: await questionsFor(getPool(), me(req), false) })));
router.post('/approvals/:id/answer', h(async (req) => {
  const db = getPool(); const b = req.body || {};
  const { rows: [a] } = await db.query('SELECT kind FROM automation_approvals WHERE id = $1', [Number(req.params.id) || 0]);
  if (!a) fail(404, 'That is no longer there.');
  if (a.kind !== 'question' && inQueue()) fail(409, 'At this nursery, anything going out is approved in To review.');
  return O.decide(db, req.params.id, { by: me(req), answer: b.answer, reason: b.reason, seen: b.seen });
}));

// ── everything from here on: managers and the deputy ─────────────────────────────────────────────────────────
router.use(h(async (req, res) => {
  if (!(await P.isManager(getPool(), me(req)))) fail(403, 'Workflows are for managers.');
  req.next();
}));

const view = async (db, a, extra) => {
  const d = W.shape(a); const s = W.sentences(d, extra); const clash = await TPL.clash(db, d.template_key);
  return { id: a.id, name: d.name, description: a.kind === 'workflow' ? a.body || '' : '', enabled: d.enabled, template_key: d.template_key, trigger: d.trigger, conditions: d.conditions, steps: d.steps, sentence: s, clash,
    held: a.held_at ? a.held_count : null, problem: a.problem || null, last_run_at: a.last_run_at, last_result: a.last_result, checked_at: a.checked_at, active_from: a.active_from };
};
const around = async (db) => ({ assistant: await ST.assistantHere(db).catch(() => false), formName: await W.formNames(db) });

router.get('/', h(async () => {
  const db = getPool(); const extra = await around(db);
  const { rows } = await db.query(`SELECT * FROM automations WHERE archived_at IS NULL ORDER BY enabled DESC, lower(name)`);
  const { rows: st } = await db.query(`SELECT automation_id AS id, count(*) FILTER (WHERE status IN ('running', 'waiting'))::int AS going, count(*) FILTER (WHERE status = 'needs_person')::int AS person,
    count(*) FILTER (WHERE status = 'failed')::int AS stuck, count(*) FILTER (WHERE ran_at > now() - interval '30 days')::int AS month FROM automation_runs WHERE status IS NOT NULL GROUP BY 1`);
  const by = new Map(st.map((r) => [r.id, r]));
  const list = []; for (const a of rows) list.push({ ...(await view(db, a, extra)), counts: by.get(a.id) || { going: 0, person: 0, stuck: 0, month: 0 } });
  return { on: await W.isOn(db), assistant: extra.assistant, in_queue: inQueue(), test: O.isTest(), workflows: list, waiting: await waiting(db) };
}));

async function waiting(db) {
  const { rows } = await db.query(`SELECT a.*, r.why, r.facts->>'_source' AS source, au.name AS workflow, s.detail->'notes' AS notes FROM automation_approvals a JOIN automation_runs r ON r.id = a.run_id JOIN automations au ON au.id = a.automation_id
    LEFT JOIN automation_run_steps s ON s.run_id = a.run_id AND s.step_no = a.step_no WHERE a.status IN ('waiting', 'sending', 'failed') ORDER BY a.made_at`);
  return rows.map((a) => ({ id: a.id, run_id: a.run_id, kind: a.kind, what: O.WHAT[a.kind] || 'question', audience: a.audience, who: a.kind === 'question' ? P.labelOf(a.who) : null, to: a.to_emails ? a.to_emails.split(',') : [], subject: a.kind === 'survey' ? 'Family survey' : a.subject,
    body: a.body, seen: a.fingerprint, status: a.status, reason: a.status === 'failed' ? a.reason : null, made_at: a.made_at, why: a.why, workflow: a.workflow, notes: a.notes || [], editable: ['email', 'letter', 'app'].includes(a.kind) }));
}
router.get('/waiting', h(async () => ({ waiting: await waiting(getPool()), in_queue: inQueue() })));
router.put('/approvals/:id', h(async (req) => { const a = await O.edit(getPool(), req.params.id, { by: me(req), subject: (req.body || {}).subject, body: (req.body || {}).body, readdress: !!(req.body || {}).readdress }); return { ok: true, seen: a.fingerprint, to: a.to_emails ? a.to_emails.split(',') : [], subject: a.subject, body: a.body }; }));
router.get('/approvals/:id/letter.pdf', h(async (req, res) => {
  const db = getPool(); const { rows: [a] } = await db.query(`SELECT * FROM automation_approvals WHERE id = $1 AND kind IN ('letter', 'email')`, [Number(req.params.id) || 0]); if (!a) fail(404, 'That is no longer there.');
  const name = (await W.setting(db, 'nursery_name', '')) || ''; const address = (await W.setting(db, 'nursery_address', '')) || '';
  const buf = await require('../lib/letter-pdf').renderLetterPdf({ title: a.subject, body_md: a.body, setting: { name, address }, isDraft: !['approved', 'by_hand', 'sent'].includes(a.status) });
  res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Disposition', 'inline; filename="letter.pdf"'); res.end(buf);
}));

// ── what the builder can offer ───────────────────────────────────────────────────────────────────────────────
router.get('/catalogue', h(async () => {
  const db = getPool(); const extra = await around(db); const sources = [];
  for (const s of Object.values(SRC.SOURCES)) if (await SRC.isHere(db, s.key)) sources.push({ key: s.key, type: s.type, group: s.group, label: s.label, subject: s.subject, days: s.days, dir: s.dir, still: s.still || null, private: !!s.private, params: s.params, facts: s.facts, own_facts: !!s.ownFacts });
  let forms = []; try { forms = (await db.query('SELECT id, name, fields FROM modules WHERE is_active ORDER BY name')).rows.map((m) => ({ id: m.id, name: m.name, fields: (Array.isArray(m.fields) ? m.fields : []).map((f) => ({ key: f.key || f.id || f.name, label: f.label || f.name || f.key })).filter((f) => f.key) })); } catch (_) { /* no forms here */ }
  const { rows: staff } = await db.query(`SELECT s.id, btrim(coalesce(s.preferred_name, s.first_name, '') || ' ' || coalesce(s.last_name, '')) AS name FROM staff s WHERE s.is_active AND COALESCE(s.is_demo, false) = false AND s.role <> 'parent' ORDER BY 2`);
  const templates = []; const { rows: have } = await db.query('SELECT template_key FROM automations WHERE archived_at IS NULL AND template_key IS NOT NULL'); const used = new Set(have.map((r) => r.template_key));
  for (const t of TPL.TEMPLATES) if (t.trigger.type === 'time' || sources.some((s) => s.key === t.trigger.source)) templates.push({ key: t.key, group: t.group, name: t.name, what: t.what, used: used.has(t.key), clash: await TPL.clash(db, t.key), sentence: W.sentences(W.tidy(t), extra) });
  return { groups: SRC.GROUPS, sources, steps: Object.entries(ST.KINDS).filter(([, k]) => !k.templateOnly).map(([key, k]) => ({ key, label: k.label, hint: k.hint, outward: !!k.outward, form_only: !!k.formOnly, needs_forms: !!k.needsForms, fresh: k.fresh })),
    audiences: P.AUDIENCES, ops: ST.OPS, priorities: ST.PRIORITIES, words: ST.BASE, family_words: ST.FAMILY, days: C.DAY_NAMES, months: C.MONTHS, forms, staff, templates, assistant: extra.assistant, today: C.dayOf(new Date()) };
}));
/** The builder's live sentence and its list of what is still missing. Writes nothing. */
router.post('/read-back', h(async (req) => { const d = W.tidy(req.body || {}); return { sentence: W.sentences(d, await around(getPool())), problems: W.problems(d) }; }));
router.post('/try', h(async (req) => { const b = req.body || {}; const today = C.dayOf(new Date()); return W.tryOut(getPool(), b.workflow || {}, { from: b.from || C.addDays(today, -90), to: b.to || today }); }));

// ── making, changing, switching ──────────────────────────────────────────────────────────────────────────────
router.post('/', h(async (req) => view(getPool(), await W.save(getPool(), null, req.body || {}, me(req)), await around(getPool()))));
router.post('/from-template/:key', h(async (req) => { const t = TPL.TEMPLATES.find((x) => x.key === req.params.key); if (!t) fail(404, 'That ready-made workflow is not there.'); return view(getPool(), await W.save(getPool(), null, { ...t, description: t.what }, me(req), { template_key: t.key }), await around(getPool())); }));
router.put('/switch', h(async (req) => { await W.setEnabled(getPool(), !!(req.body || {}).on, me(req)); return { on: await W.isOn(getPool()) }; }));
router.get('/lists/:runId/:step', h(async (req) => { const { rows: [s] } = await getPool().query(`SELECT detail->'list' AS list, at FROM automation_run_steps WHERE run_id = $1 AND step_no = $2`, [Number(req.params.runId) || 0, Number(req.params.step) || 0]); if (!s || !s.list) fail(404, 'That list is not there.'); return { ...s.list, at: s.at }; }));
router.get('/runs', h(async (req) => {
  const q = req.query; const args = []; const w = ['r.status IS NOT NULL'];
  if (q.workflow) { args.push(Number(q.workflow) || 0); w.push(`r.automation_id = $${args.length}`); }
  const only = { going: `r.status IN ('running', 'waiting')`, person: `r.status = 'needs_person'`, stuck: `r.status = 'failed'`, finished: `r.status IN ('done', 'stopped')` }[q.show]; if (only) w.push(only);
  args.push(Math.max(Number(q.before) || 2147483647, 1)); w.push(`r.id < $${args.length}`);
  const { rows } = await getPool().query(`SELECT r.id, r.automation_id, a.name AS workflow, r.status, r.why, r.ran_at, r.finished_at, r.next_at, r.step_no, jsonb_array_length(COALESCE(r.steps, '[]')) AS steps, r.result, (SELECT s.said FROM automation_run_steps s WHERE s.run_id = r.id ORDER BY s.step_no DESC LIMIT 1) AS last
    FROM automation_runs r JOIN automations a ON a.id = r.automation_id WHERE ${w.join(' AND ')} ORDER BY r.id DESC LIMIT 40`, args);
  return { runs: rows };
}));
router.get('/runs/:id', h(async (req) => {
  const db = getPool(); const { rows: [r] } = await db.query('SELECT r.*, a.name AS workflow, a.enabled FROM automation_runs r JOIN automations a ON a.id = r.automation_id WHERE r.id = $1 AND r.status IS NOT NULL', [Number(req.params.id) || 0]); if (!r) fail(404, 'That one is not in the log.');
  const { rows: log } = await db.query(`SELECT step_no, kind, state, said, ref_type, ref_id, at, detail ? 'list' AS list, detail->>'error' AS error FROM automation_run_steps WHERE run_id = $1 ORDER BY step_no`, [r.id]);
  const { rows: ap } = await db.query(`SELECT id, step_no, kind, status FROM automation_approvals WHERE run_id = $1`, [r.id]);
  const extra = await W.surroundings(db, new Date()); const words = W.sentences({ trigger: r.facts._type === 'time' ? { type: 'time', every: 'day' } : { type: 'record', source: r.facts._source, params: r.facts._params || {}, days: 0 }, steps: r.steps || [] }, extra).then;
  return { id: r.id, automation_id: r.automation_id, workflow: r.workflow, paused: !r.enabled, status: r.status, why: r.why, ran_at: r.ran_at, finished_at: r.finished_at, next_at: r.next_at, step_no: r.step_no, last_error: r.last_error, attempts: r.attempts,
    log: log.map((l) => ({ ...l, approval: ap.find((x) => x.step_no === l.step_no) || null })), to_come: ['done', 'stopped'].includes(r.status) ? [] : words.slice(log.length) };
}));
router.post('/runs/:id/stop', h((req) => W.stopRun(getPool(), req.params.id, me(req))));
router.post('/runs/:id/retry', h((req) => W.retryRun(getPool(), req.params.id, me(req))));
router.get('/:id', h(async (req) => {
  const db = getPool(); const a = await W.get(db, req.params.id);
  const { rows: changes } = await db.query(`SELECT c.what, c.at, btrim(coalesce(s.preferred_name, s.first_name, '') || ' ' || coalesce(s.last_name, '')) AS who FROM automation_changes c LEFT JOIN staff s ON s.id = c.staff_id WHERE c.automation_id = $1 ORDER BY c.id DESC LIMIT 20`, [a.id]);
  return { ...(await view(db, a, await around(db))), changes };
}));
router.put('/:id', h(async (req) => view(getPool(), await W.save(getPool(), req.params.id, req.body || {}, me(req)), await around(getPool()))));
router.delete('/:id', h(async (req) => { await W.remove(getPool(), req.params.id, me(req)); return { ok: true }; }));
router.get('/:id/if-on', h(async (req) => W.ifSwitchedOn(getPool(), await W.get(getPool(), req.params.id))));
router.post('/:id/on', h(async (req) => view(getPool(), await W.switchOn(getPool(), req.params.id, me(req), { catchUp: !!(req.body || {}).catch_up }), await around(getPool()))));
router.post('/:id/off', h(async (req) => view(getPool(), await W.switchOff(getPool(), req.params.id, me(req)), await around(getPool()))));
router.post('/:id/release', h((req) => W.release(getPool(), req.params.id, me(req))));

module.exports = router;
