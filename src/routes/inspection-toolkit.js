'use strict';
/**
 * inspection-toolkit.js — b356 (2026-09-24). Mounted at /api/inspection-toolkit.
 *
 * The EYFS inspection self-evaluation toolkit: every judgement area, what an inspector looks
 * for, and — the thing no competitor can do — what Wren already knows against each point,
 * pulled live from real data. Plus a space for the setting's own written answer, saved and
 * versioned. Manager-only (this is a leadership tool, same class as the Setting Report Card
 * this file complements — see src/routes/inspection.js, whose computeReadiness() this reuses
 * for the DSL/DBS/mandatory-training evidence rather than re-scoring those checks here).
 *
 * ⚠️ Seeded criterion wording (migrations/2026-09-24b-b356-...sql) is a SCAFFOLD, not a
 * transcription of Ofsted's own toolkit document — see the b356 NOTES. The mechanism below
 * (evidence, self-eval, versioning, RAG) works regardless of the exact wording.
 *
 * Deliberately NOT CPD: this is what the SETTING can evidence, not what an individual has
 * learned. Deliberately not a rewrite of the Setting Report Card: that answers "are we
 * compliant"; this answers "how would we evidence this to an inspector, and what do we think".
 *
 *   GET  /areas                      full toolkit — areas, criteria, current answers, live evidence
 *   PUT  /criteria/:id/answer        { body } — save the setting's own answer (versioned)
 *   GET  /criteria/:id/history       every previous version of an answer
 *   GET  /export                     the whole toolkit as JSON, for printing/keeping outside Wren
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { isRoostAllowed } = require('../lib/roost-allowlist');
const { hasRole } = require('../middleware/auth'); // one role rule: ROLE_SATISFIES in src/middleware/auth.js

router.use(authenticate);

const MANAGER_ROLES = ['manager', 'deputy_manager', 'admin', 'owner', 'headteacher', 'room_leader'];
const isManager = req => Number(req.user.id) === 1 || hasRole(req.user, MANAGER_ROLES);
const managerOnly = async (req, res, next) => {
  const no = () => res.status(403).json({ error: 'Management access required' });
  if (!isManager(req)) return no();
  let ok;
  try { ok = await isRoostAllowed(req.user.id); } catch { ok = Number(req.user.id) === 1; }
  return ok ? next() : no();
};
router.use(managerOnly);

const schemaMissing = e => e && (e.code === '42P01' || e.code === '42703');
function notApplied(res) {
  return res.status(503).json({
    error: 'schema_not_applied',
    message: 'The inspection toolkit tables are not present. Apply migrations/2026-09-24b-b356-recognition-inspection-parent-voice.sql.',
  });
}
function fail(res, e, what) {
  if (schemaMissing(e)) return notApplied(res);
  console.error(`[inspection-toolkit] ${what} failed:`, e && (e.code || 'error'));
  return res.status(500).json({ error: 'Something went wrong.' });
}

// ── evidence — "what Wren already knows" against a criterion ─────────────────────────
// b772 (2026-12-18): this file no longer computes anything itself. The evidence keys the 2019
// scaffold used are read off the ONE evidence engine (src/lib/report-card.js + quality-evidence.js,
// cached in report_card_snapshots) — the same cards Quality and inspection shows. The duplicate SQL
// and the second DSL/DBS/training scoring (inspection.js computeReadiness) are no longer used here.
const FW = require('../lib/ofsted-framework');
const Q = require('../lib/quality');
const LEGACY_EVIDENCE = {
  dsl_training: 'sg_dsl_cover', dbs_checks: 'lm_dbs_current', mandatory_training: 'lm_safeguarding_training',
  observation_count_30d: 'qe_obs_coverage', safeguarding_open_concerns: 'sg_concerns_reviewed', sen_active_count: 'inc_support_plans',
  ratio_compliance_90d: 'lm_ratio_compliance', supervision_completion: 'lm_supervisions',
};
const RAG = { supports: 'green', mixed: 'amber', weakens: 'red' };
const cardEvidence = c => (c ? { kind: c.info ? 'info' : 'pct', value: c.score, label: c.detail || c.no_data || c.label, title: c.label, rag: RAG[c.direction] || '', direction: c.direction, link: c.link, card: c.key } : null);
async function evidenceIndex(db) {
  try { const ev = await Q.evidence(db); const m = new Map(); for (const a of ev.areas) for (const c of a.cards) m.set(c.key, c); return { byKey: m, areas: ev.areas }; }
  catch { return { byKey: new Map(), areas: [] }; }
}
const versionOf = req => (req.query.version && FW.VERSIONS[req.query.version] ? req.query.version : FW.CURRENT);

// GET /areas — the whole toolkit.
router.get('/areas', async (req, res) => {
  const db = getPool();
  const schema = process.env.PG_SCHEMA || 'ladn';
  try {
    // b772: the current framework version by default; ?version=ey-2019 reads the archived toolkit
    const version = versionOf(req);
    const archived = version !== FW.CURRENT;
    if (!archived) await Q.ensureFramework(db, schema);
    const { rows: areas } = await db.query(
      `SELECT id, ref_code, title, sort_order, framework_version, area_key FROM inspection_toolkit_areas WHERE framework_version = $1 ORDER BY sort_order, id`, [version]);
    const { rows: criteria } = await db.query(`
      SELECT c.id, c.area_id, c.ref_code, c.criterion, c.look_for, c.evidence_metric, c.sort_order, c.kind, c.source,
             a.body, a.version, a.grade, to_char(a.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at, a.updated_by,
             btrim(coalesce(s.first_name,'') || ' ' || coalesce(s.last_name,'')) AS updated_by_name
        FROM inspection_toolkit_criteria c
        JOIN inspection_toolkit_areas ar ON ar.id = c.area_id AND ar.framework_version = $1
        LEFT JOIN inspection_toolkit_answers a ON a.criterion_id = c.id
        LEFT JOIN staff s ON s.id = a.updated_by
       ORDER BY c.sort_order, c.id`, [version]);
    const idx = await evidenceIndex(db);
    for (const c of criteria) {
      c.evidence = c.evidence_metric ? cardEvidence(idx.byKey.get(LEGACY_EVIDENCE[c.evidence_metric])) : null;
      c.answered = !!(c.body && c.body.trim().length >= 20);
      c.read_only = archived;
    }
    const byArea = new Map(areas.map(a => [a.id, { ...a, criteria: [], self_evaluation: null,
      evidence: archived ? [] : ((idx.areas.find(x => x.key === a.area_key) || {}).cards || []).map(cardEvidence) }]));
    for (const c of criteria) {
      const a = byArea.get(c.area_id); if (!a) continue;
      // the area's one self-evaluation lives on Quality and inspection, not in the list of points
      if (c.kind === 'self_evaluation') a.self_evaluation = { grade: c.grade, grade_label: (FW.grade(a.area_key, c.grade) || {}).label || null, updated_at: c.updated_at, updated_by_name: c.updated_by_name };
      else a.criteria.push(c);
    }
    // RAG per area = self-evaluation COMPLETENESS, not a compliance judgement (that's the
    // Setting Report Card's job) — green once every criterion in the area has a real answer.
    const out = [...byArea.values()].map(a => {
      const total = a.criteria.length;
      const answered = a.criteria.filter(c => c.answered).length;
      const rag = total === 0 ? 'red' : answered === 0 ? 'red' : answered === total ? 'green' : 'amber';
      return { ...a, answered, total, rag };
    });
    const fw = FW.framework(version);
    res.json({ areas: out, framework_version: version, archived, current_version: FW.CURRENT,
      framework: { label: fw.label, status: fw.status, toolkit: fw.toolkit_source || null, guidance_notice: fw.guidance ? fw.guidance.change_ahead.notice : null },
      // Ofsted asks for no written evidence per standard: a note against a point is optional, so the b356
      // red/amber/green ("how much have you written") stays in the payload but is no longer a target.
      notes_optional: true,
      versions: Object.values(FW.VERSIONS).map(v => ({ version: v.version, label: v.label, status: v.status })) });
  } catch (e) { fail(res, e, 'areas'); }
});

// PUT /criteria/:id/answer — save the setting's own answer. Versioned: the old body is kept in
// history, never silently overwritten.
router.put('/criteria/:id/answer', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'not_found' });
  const body = String((req.body && req.body.body) || '').replace(/\r\n?/g, '\n').trim();
  if (body.length > 8000) return res.status(400).json({ error: 'too_long', message: 'That answer is over 8000 characters — please shorten it.' });
  const db = getPool();
  try {
    const { rows: crit } = await db.query(
      `SELECT c.id, c.kind, a.framework_version FROM inspection_toolkit_criteria c JOIN inspection_toolkit_areas a ON a.id = c.area_id WHERE c.id = $1`, [id]);
    if (!crit.length) return res.status(404).json({ error: 'not_found' });
    // b772: the 2019 answers are kept to read, not to add to; an area's self-evaluation is saved through /api/quality
    if (crit[0].framework_version !== FW.CURRENT) return res.status(409).json({ error: 'archived', message: 'This is the archived 2019 toolkit. It can be read but not changed.' });
    if (crit[0].kind === 'self_evaluation') return res.status(409).json({ error: 'use_quality', message: 'Save the self-evaluation on Quality and inspection.' });
    const { rows } = await db.query(
      `INSERT INTO inspection_toolkit_answers (criterion_id, body, version, updated_by, updated_at)
       VALUES ($1, $2, 1, $3, now())
       ON CONFLICT (criterion_id) DO UPDATE
         SET body = $2, version = inspection_toolkit_answers.version + 1, updated_by = $3, updated_at = now()
       RETURNING body, version, updated_at`, [id, body, req.user.id]);
    await db.query(
      `INSERT INTO inspection_toolkit_answer_history (criterion_id, version, body, updated_by)
       VALUES ($1, $2, $3, $4)`, [id, rows[0].version, body, req.user.id]);
    res.json({ ok: true, version: rows[0].version });
  } catch (e) { fail(res, e, 'save answer'); }
});

// GET /criteria/:id/history
router.get('/criteria/:id/history', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'not_found' });
  try {
    const { rows } = await getPool().query(
      `SELECT h.version, h.body, to_char(h.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at,
              btrim(coalesce(s.first_name,'') || ' ' || coalesce(s.last_name,'')) AS updated_by_name
         FROM inspection_toolkit_answer_history h LEFT JOIN staff s ON s.id = h.updated_by
        WHERE h.criterion_id = $1 ORDER BY h.version DESC LIMIT 50`, [id]);
    res.json({ history: rows });
  } catch (e) { fail(res, e, 'history'); }
});

// GET /export — the whole toolkit as JSON (criterion, look-for, evidence snapshot, answer).
// "Exportable" from the brief: a manager can save/print this; no PDF renderer in this build.
router.get('/export', async (req, res) => {
  const db = getPool();
  const schema = process.env.PG_SCHEMA || 'ladn';
  try {
    const version = versionOf(req);
    const { rows: areas } = await db.query(`SELECT id, ref_code, title, framework_version, area_key FROM inspection_toolkit_areas WHERE framework_version = $1 ORDER BY sort_order, id`, [version]);
    const { rows: criteria } = await db.query(`
      SELECT c.id, c.area_id, c.kind, c.criterion, c.look_for, c.evidence_metric, a.body, a.grade, a.detail, a.version, a.updated_at
        FROM inspection_toolkit_criteria c JOIN inspection_toolkit_areas ar ON ar.id = c.area_id AND ar.framework_version = $1
        LEFT JOIN inspection_toolkit_answers a ON a.criterion_id = c.id
       ORDER BY c.sort_order, c.id`, [version]);
    const idx = await evidenceIndex(db);
    for (const c of criteria) c.evidence = c.evidence_metric ? cardEvidence(idx.byKey.get(LEGACY_EVIDENCE[c.evidence_metric])) : null;
    for (const a of areas) a.evidence_cards = version === FW.CURRENT ? ((idx.areas.find(x => x.key === a.area_key) || {}).cards || []).map(c => ({ card: c.key, label: c.label, detail: c.detail || c.no_data, direction: c.direction })) : [];
    const byArea = new Map(areas.map(a => [a.id, { ...a, criteria: [] }]));
    for (const c of criteria) { const a = byArea.get(c.area_id); if (a) a.criteria.push(c); }
    res.setHeader('Content-Disposition', `attachment; filename="inspection-toolkit-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json({ exported_at: new Date().toISOString(), framework_version: version, note: 'The leaders’ own self-evaluation. Grades are the leaders’ view, not Ofsted’s.', areas: [...byArea.values()] });
  } catch (e) { fail(res, e, 'export'); }
});

module.exports = router;
