'use strict';
/**
 * quality.js — b772 (2026-12-18). Mounted at /api/quality. "Quality and inspection".
 *
 * One self-evaluation on Ofsted's renewed early years framework, drafted from what Wren already
 * holds (src/lib/quality.js). Wren's draft is never an Ofsted grade and is labelled as a draft in
 * every response that carries it.
 *
 * LEADERS (manager roles on the Roost allow-list: the b356 toolkit's own rule)
 *   GET  /framework                       the one framework definition (current + archived versions)
 *   GET  /readiness[?fresh=1]             the one "how ready are we" view
 *   GET  /areas/:key[?fresh=1]            one area: Ofsted's points, evidence cards, Wren's draft, the leaders' view, actions
 *   PUT  /areas/:key/self-evaluation      { grade, strengths, gaps:[{id,text,root_cause,task_id}], draft_id } — versioned
 *   GET  /areas/:key/history
 *   POST /areas/:key/draft                { model: true|false } — Wren's draft (rule; wording by the LOCAL model when asked)
 *   POST /areas/:key/actions              { title, root_cause, owner_staff_id, due_date, gap_id } → a tasks row tagged ofsted:<area>
 *   GET  /actions                         open and recently done actions, every area
 *   GET  /staff-options                   who an action can be given to
 *   GET  /case-samples                    ids and initials only; nothing here goes to a model
 *   GET  /planning-call                   the planning-call brief (also inside GET /api/inspection/crib-sheet)
 *   GET  /practice/summary                "practised this month: 12 of 18" — a head count, no names
 *
 * LEADERS AND ROOM LEADERS
 *   GET/POST /walk-rounds                 shared observation / walk-round notes (about the room, never a grade of a person)
 *   GET/POST /environment                 environment audits (the existing environment_assessments table)
 *
 * ANY MEMBER OF STAFF (Nest "Our inspection")
 *   GET  /our-inspection                  practice questions, the room's curriculum intent, the safeguarding lead card
 *   POST /practice/done                   { question_key } — records THAT it was practised; there is no score
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { isRoostAllowed } = require('../lib/roost-allowlist');
const FW = require('../lib/ofsted-framework');
const Q = require('../lib/quality');
const PRACTICE = require('../content/ofsted/practice-questions.json');

router.use(authenticate);
// staff only: a parent token never reaches a quality route, whatever host it arrives on
router.use((req, res, next) => (req.user && req.user.role !== 'parent' && req.user.id ? next() : res.status(403).json({ error: 'Staff only' })));

const MANAGER_ROLES = ['manager', 'deputy_manager', 'admin', 'owner', 'headteacher'];
const LEADER_ROLES = MANAGER_ROLES.concat(['room_leader']);
const isManager = req => Number(req.user.id) === 1 || hasRole(req.user, MANAGER_ROLES);
const managerOnly = async (req, res, next) => {
  const no = () => res.status(403).json({ error: 'Management access required' });
  if (!isManager(req)) return no();
  let ok;
  try { ok = await isRoostAllowed(req.user.id); } catch { ok = Number(req.user.id) === 1; }
  return ok ? next() : no();
};
const leaderOnly = (req, res, next) => (Number(req.user.id) === 1 || hasRole(req.user, LEADER_ROLES) ? next() : res.status(403).json({ error: 'Leaders only' }));

const schemaMissing = e => e && (e.code === '42P01' || e.code === '42703');
function fail(res, e, what) {
  if (schemaMissing(e)) {
    return res.status(503).json({ error: 'schema_not_applied', message: 'Quality and inspection needs migrations/2026-12-18-b772-quality-inspection.sql applied to this database.' });
  }
  console.error(`[quality] ${what} failed:`, e && (e.code || e.message || 'error'));
  return res.status(500).json({ error: 'Something went wrong.' });
}
const fresh = req => req.query.fresh === '1' || req.query.fresh === 'true';
const schemaKey = () => process.env.PG_SCHEMA || 'ladn';

/* ── framework ───────────────────────────────────────────────────────────── */
router.get('/framework', managerOnly, (req, res) => {
  const v = req.query.version && FW.VERSIONS[req.query.version] ? req.query.version : FW.CURRENT;
  res.json({ current: FW.CURRENT, framework: FW.framework(v),
    versions: Object.values(FW.VERSIONS).map(x => ({ version: x.version, label: x.label, status: x.status, in_use_from: x.in_use_from, retired_on: x.retired_on || null })) });
});

/* ── readiness + areas ────────────────────────────────────────────────────── */
router.get('/readiness', managerOnly, async (req, res) => {
  try { res.json(await Q.readiness(getPool(), { fresh: fresh(req), schemaKey: schemaKey() })); } catch (e) { fail(res, e, 'readiness'); }
});

router.get('/areas/:key', managerOnly, async (req, res) => {
  try {
    const out = await Q.areaDetail(getPool(), req.params.key, { fresh: fresh(req), schemaKey: schemaKey() });
    if (!out) return res.status(404).json({ error: 'not_found' });
    res.json(out);
  } catch (e) { fail(res, e, 'area'); }
});

router.put('/areas/:key/self-evaluation', managerOnly, async (req, res) => {
  try {
    await Q.ensureFramework(getPool(), schemaKey());
    const out = await Q.saveSelfEvaluation(getPool(), req.params.key, req.body || {}, req.user.id);
    if (out.error === 'not_found') return res.status(404).json(out);
    if (out.error) return res.status(400).json(out);
    res.json(out);
  } catch (e) { fail(res, e, 'save self-evaluation'); }
});

router.get('/areas/:key/history', managerOnly, async (req, res) => {
  try { res.json({ history: await Q.selfEvaluationHistory(getPool(), req.params.key) }); } catch (e) { fail(res, e, 'history'); }
});

router.post('/areas/:key/draft', managerOnly, async (req, res) => {
  try {
    if (!FW.area(req.params.key)) return res.status(404).json({ error: 'not_found' });
    const d = await Q.makeDraft(getPool(), req.params.key, { useModel: !!(req.body && req.body.model), staffId: req.user.id, fresh: true });
    d.band_label = (FW.grade(req.params.key, d.grade_band) || {}).label || null;
    res.json({ draft: d, label: 'Wren’s draft. Not an Ofsted grade.' });
  } catch (e) { fail(res, e, 'draft'); }
});

/* ── actions (tasks rows) ─────────────────────────────────────────────────── */
router.post('/areas/:key/actions', managerOnly, async (req, res) => {
  try {
    const out = await Q.createAction(getPool(), req.params.key, req.body || {}, req.user.id);
    if (out.error === 'not_found') return res.status(404).json(out);
    if (out.error) return res.status(400).json(out);
    res.status(201).json(out);
  } catch (e) { fail(res, e, 'create action'); }
});

router.get('/actions', managerOnly, async (req, res) => {
  try { res.json({ actions: await Q.actions(getPool(), req.query.area && FW.area(req.query.area) ? req.query.area : null) }); } catch (e) { fail(res, e, 'actions'); }
});

router.get('/staff-options', managerOnly, async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `SELECT id, btrim(coalesce(nullif(preferred_name, ''), first_name, '') || ' ' || coalesce(last_name, '')) AS name, role
         FROM staff WHERE is_active = true AND COALESCE(is_demo, false) = false ORDER BY 2`);
    res.json({ staff: rows, me: req.user.id });
  } catch (e) { fail(res, e, 'staff options'); }
});

/* ── planning call + case sampling ────────────────────────────────────────── */
router.get('/planning-call', managerOnly, async (req, res) => {
  try { res.json(await Q.planningCall(getPool())); } catch (e) { fail(res, e, 'planning call'); }
});
router.get('/case-samples', managerOnly, async (req, res) => {
  try { res.json(await Q.caseSamples(getPool())); } catch (e) { fail(res, e, 'case samples'); }
});

/* ── practice questions (Nest) ────────────────────────────────────────────── */
async function settingFacts(db, staffId) {
  const out = { dsl: [], deputy: [], intent: [], policies: [] };
  try {
    const { rows } = await db.query(
      `SELECT btrim(coalesce(nullif(preferred_name, ''), first_name, '') || ' ' || coalesce(last_name, '')) AS name, coalesce(job_title, role) AS job, is_dsl, is_deputy_dsl
         FROM staff WHERE is_active = true AND COALESCE(is_demo, false) = false AND (is_dsl OR is_deputy_dsl) ORDER BY is_dsl DESC, 1`);
    out.dsl = rows.filter(r => r.is_dsl).map(r => ({ name: r.name, job: r.job }));
    out.deputy = rows.filter(r => r.is_deputy_dsl && !r.is_dsl).map(r => ({ name: r.name, job: r.job }));
  } catch (_) { /* staff flags not on this edition */ }
  try {
    const { rows } = await db.query(
      `SELECT r.id AS room_id, coalesce(r.display_name, r.name) AS room, ci.intent, ci.status,
              (r.id = (SELECT room_id FROM staff WHERE id = $1)) AS mine
         FROM curriculum_intent ci JOIN rooms r ON r.id = ci.room_id
        WHERE ci.intent IS NOT NULL AND btrim(ci.intent) <> ''
        ORDER BY (ci.status = 'published') DESC, ci.updated_at DESC`, [staffId]);
    const seen = new Set();
    for (const r of rows) { if (seen.has(r.room_id)) continue; seen.add(r.room_id); out.intent.push({ room: r.room, intent: String(r.intent).slice(0, 1200), published: r.status === 'published', mine: !!r.mine }); }
    out.intent.sort((a, b) => (b.mine - a.mine));
  } catch (_) { /* no curriculum intent on this edition */ }
  try {
    const { rows } = await db.query(`SELECT id, title FROM policies WHERE is_active = true ORDER BY sort_order NULLS LAST, id`);
    out.policies = rows;
  } catch (_) { /* no policies on this edition */ }
  return out;
}
const names = list => list.map(p => p.name).filter(Boolean).join(' and ');
function hereLines(q, facts) {
  const lines = [];
  for (const h of q.here || []) {
    if (h === 'dsl') lines.push(facts.dsl.length ? { text: `Our safeguarding lead is ${names(facts.dsl)}.` } : { text: 'No safeguarding lead is marked on the staff records yet: ask your manager who it is.' });
    else if (h === 'deputy') { if (facts.deputy.length) lines.push({ text: `The deputy safeguarding lead is ${names(facts.deputy)}.` }); }
    else if (h === 'intent') { const i = facts.intent[0]; if (i) lines.push({ text: `What we say we want children to learn (${i.room}${i.published ? '' : ', still a draft'}): ${i.intent.slice(0, 420)}${i.intent.length > 420 ? '…' : ''}` }); }
    else if (h.startsWith('policy:')) {
      const word = h.slice(7).toLowerCase();
      const p = facts.policies.find(x => String(x.title || '').toLowerCase().includes(word));
      if (p && !lines.some(l => l.policy_id === p.id)) lines.push({ text: `Our policy: ${p.title}.`, policy_id: p.id });
    }
  }
  return lines;
}

router.get('/our-inspection', async (req, res) => {
  try {
    const db = getPool();
    const facts = await settingFacts(db, req.user.id);
    let practised = [];
    try {
      practised = (await db.query(`SELECT DISTINCT question_key FROM inspection_practice_log WHERE staff_id = $1 AND practised_on >= date_trunc('month', current_date)`, [req.user.id])).rows.map(r => r.question_key);
    } catch (e) { if (!schemaMissing(e)) throw e; }
    const areas = FW.areas().map(a => ({
      key: a.key, label: a.label, short: a.short, icon: a.icon, plain: a.plain,
      questions: ((PRACTICE.areas || {})[a.key] || []).map(q => ({ key: q.key, q: q.q, covers: q.covers, here: hereLines(q, facts), practised: practised.includes(q.key) })),
    }));
    res.json({
      note: 'A few minutes of practice. Nobody is scored: inspectors do not grade individual staff and neither does Wren. Your manager sees only how many people have practised this month.',
      areas, dsl: facts.dsl, deputy: facts.deputy, intent: facts.intent,
      what_to_do: ['Write down what you saw or heard, the same day.', 'Tell the safeguarding lead straight away.', 'If a child is in immediate danger, call 999.'],
      practised_this_month: practised.length,
    });
  } catch (e) { fail(res, e, 'our inspection'); }
});

router.post('/practice/done', async (req, res) => {
  try {
    const key = String((req.body && req.body.question_key) || '');
    let areaKey = null;
    for (const [a, list] of Object.entries(PRACTICE.areas || {})) if (list.some(q => q.key === key)) areaKey = a;
    if (!areaKey) return res.status(404).json({ error: 'not_found' });
    await getPool().query(
      `INSERT INTO inspection_practice_log (staff_id, area_key, question_key) VALUES ($1,$2,$3) ON CONFLICT (staff_id, question_key, practised_on) DO NOTHING`,
      [req.user.id, areaKey, key]);
    res.json({ ok: true });
  } catch (e) { fail(res, e, 'practice done'); }
});

router.get('/practice/summary', managerOnly, async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `SELECT (SELECT count(DISTINCT p.staff_id)::int FROM inspection_practice_log p JOIN staff s ON s.id = p.staff_id AND s.is_active AND COALESCE(s.is_demo, false) = false
                WHERE p.practised_on >= date_trunc('month', current_date)) AS practised,
              (SELECT count(*)::int FROM staff s WHERE s.is_active AND COALESCE(s.is_demo, false) = false) AS staff`);
    const { rows: byArea } = await getPool().query(
      `SELECT area_key, count(DISTINCT staff_id)::int AS people FROM inspection_practice_log WHERE practised_on >= date_trunc('month', current_date) GROUP BY 1`);
    const total = Object.values(PRACTICE.areas || {}).reduce((n, l) => n + l.length, 0);
    res.json({ practised: rows[0].practised, staff: rows[0].staff, line: `Practised this month: ${rows[0].practised} of ${rows[0].staff}`, questions: total,
      by_area: FW.areas().map(a => ({ key: a.key, label: a.short, people: (byArea.find(b => b.area_key === a.key) || {}).people || 0 })),
      note: 'A head count only. Wren keeps no score and shows no names here.' });
  } catch (e) { fail(res, e, 'practice summary'); }
});

/* ── shared observations / walk-rounds ────────────────────────────────────── */
const EYFS_AREAS = ['Communication and Language', 'Personal, Social and Emotional Development', 'Physical Development', 'Literacy', 'Mathematics', 'Understanding the World', 'Expressive Arts and Design'];
const txt = (s, max) => String(s == null ? '' : s).replace(/\r\n?/g, '\n').trim().slice(0, max);

router.get('/walk-rounds', leaderOnly, async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT w.id, to_char(w.walked_on, 'YYYY-MM-DD') AS walked_on, w.room_id, coalesce(r.display_name, r.name) AS room, w.area_key, w.curriculum_area,
              w.saw, w.strengths, w.next_step, w.task_id, w.shared_with,
              btrim(coalesce(s.first_name,'') || ' ' || coalesce(s.last_name,'')) AS walked_by_name
         FROM quality_walkrounds w LEFT JOIN rooms r ON r.id = w.room_id LEFT JOIN staff s ON s.id = w.walked_by
        ORDER BY w.walked_on DESC, w.id DESC LIMIT 100`);
    const { rows: rooms } = await db.query(`SELECT id, coalesce(display_name, name) AS name FROM rooms ORDER BY id`);
    res.json({ walk_rounds: rows, rooms, areas: FW.areas().map(a => ({ key: a.key, label: a.label })), curriculum_areas: EYFS_AREAS,
      note: 'Ofsted calls these shared observations. Write about the room and what the children experienced. This is not a grade of a member of staff: do not name staff or children.' });
  } catch (e) { fail(res, e, 'walk-rounds'); }
});

router.post('/walk-rounds', leaderOnly, async (req, res) => {
  try {
    const b = req.body || {};
    const saw = txt(b.saw, 2000);
    if (saw.length < 5) return res.status(400).json({ error: 'saw', message: 'Say what you saw, in a sentence or two.' });
    if (!FW.area(b.area_key)) return res.status(400).json({ error: 'area', message: 'Pick the evaluation area this is about.' });
    const db = getPool();
    const nextStep = txt(b.next_step, 600) || null;
    const { rows } = await db.query(
      `INSERT INTO quality_walkrounds (walked_on, room_id, area_key, curriculum_area, saw, strengths, next_step, walked_by, shared_with)
       VALUES (COALESCE($1::date, current_date), $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [/^\d{4}-\d{2}-\d{2}$/.test(String(b.walked_on || '')) ? b.walked_on : null, Number(b.room_id) || null, b.area_key,
       EYFS_AREAS.includes(b.curriculum_area) ? b.curriculum_area : null, saw, txt(b.strengths, 1000) || null, nextStep, req.user.id,
       ['alone', 'with a colleague'].includes(b.shared_with) ? b.shared_with : null]);
    let taskId = null;
    if (nextStep && b.make_task && isManager(req)) {
      const out = await Q.createAction(db, b.area_key, { title: nextStep.slice(0, 200), description: 'Next step from a shared observation / walk-round.', due_date: b.due_date, owner_staff_id: b.owner_staff_id }, req.user.id);
      if (out.ok) { taskId = out.task_id; await db.query(`UPDATE quality_walkrounds SET task_id = $1 WHERE id = $2`, [taskId, rows[0].id]); }
    }
    res.status(201).json({ ok: true, id: rows[0].id, task_id: taskId });
  } catch (e) { fail(res, e, 'save walk-round'); }
});

/* ── environment audits (the existing environment_assessments table) ──────────────── */
const SCALES = [
  { key: 'iters_3', label: 'ITERS-3 (babies and toddlers)', subscales: ['Space and furnishings', 'Personal care routines', 'Language and books', 'Activities', 'Interaction', 'Program structure'] },
  { key: 'ecers_3', label: 'ECERS-3 (ages 3 to 5)', subscales: ['Space and furnishings', 'Personal care routines', 'Language and literacy', 'Learning activities', 'Interaction', 'Program structure'] },
];
router.get('/environment', leaderOnly, async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT ea.id, ea.scale, ea.room_id, coalesce(r.display_name, r.name) AS room, to_char(ea.assessed_at, 'YYYY-MM-DD') AS assessed_at, ea.scores, ea.overall_avg, ea.notes, ea.next_step,
              btrim(coalesce(s.first_name,'') || ' ' || coalesce(s.last_name,'')) AS assessor_name
         FROM environment_assessments ea LEFT JOIN rooms r ON r.id = ea.room_id LEFT JOIN staff s ON s.id = ea.assessor_id
        ORDER BY ea.assessed_at DESC, ea.id DESC LIMIT 60`);
    const { rows: rooms } = await db.query(`SELECT id, coalesce(display_name, name) AS name, max_age_months FROM rooms ORDER BY id`);
    res.json({ audits: rows, rooms, scales: SCALES, scale_note: 'Each part is scored 1 (inadequate) to 7 (excellent), as the published scales do. Use your own copy of the scale for the item wording: Wren stores your scores, it does not reproduce the scale.' });
  } catch (e) { fail(res, e, 'environment'); }
});
router.post('/environment', leaderOnly, async (req, res) => {
  try {
    const b = req.body || {};
    const scale = SCALES.find(s => s.key === b.scale);
    if (!scale) return res.status(400).json({ error: 'scale', message: 'Pick the scale you used.' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.assessed_at || ''))) return res.status(400).json({ error: 'date', message: 'Give the date of the audit.' });
    const scores = {};
    for (const sub of scale.subscales) { const n = Number((b.scores || {})[sub]); if (Number.isFinite(n) && n >= 1 && n <= 7) scores[sub] = Math.round(n * 10) / 10; }
    const vals = Object.values(scores);
    if (!vals.length) return res.status(400).json({ error: 'scores', message: 'Score at least one part, from 1 to 7.' });
    const avg = Math.round((vals.reduce((a, c) => a + c, 0) / vals.length) * 100) / 100;
    const { rows } = await getPool().query(
      `INSERT INTO environment_assessments (scale, room_id, assessed_at, assessor_id, scores, overall_avg, notes, next_step)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8) RETURNING id`,
      [scale.key, Number(b.room_id) || null, b.assessed_at, req.user.id, JSON.stringify(scores), avg, txt(b.notes, 2000) || null, txt(b.next_step, 600) || null]);
    res.status(201).json({ ok: true, id: rows[0].id, overall_avg: avg });
  } catch (e) { fail(res, e, 'save environment audit'); }
});

module.exports = router;
