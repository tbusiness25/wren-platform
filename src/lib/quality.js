'use strict';
/**
 * quality.js — b772 (2026-12-18). "Quality and inspection": the one self-evaluation.
 *
 * The design rule (Ofsted, early years inspection information, Sept 2026): "We do not expect
 * providers to have completed any formal self-evaluation using the toolkit." So nothing here asks
 * a leader to write evidence. Wren reads what the setting already records, DRAFTS each area, and
 * the leader reads, agrees or corrects, and keeps a short list of what to improve.
 *
 *   framework      src/lib/ofsted-framework.js (the one definition; versioned)
 *   evidence       src/lib/report-card.js + src/lib/quality-evidence.js (one engine, one snapshot)
 *   leader's view  inspection_toolkit_answers / _answer_history (b356 tables, + grade + detail)
 *   Wren's draft   inspection_toolkit_drafts (rule from the cards; words optionally by the LOCAL model)
 *   actions        tasks rows tagged ofsted:<area> (the task list is the one action list)
 *
 * GDPR: every figure is a count. Nothing sent to the model carries a name, an id or free text
 * from a child's, parent's or staff member's record: the prompt is built from card labels and
 * card detail sentences only, and those are built from counts (see quality-evidence.js).
 */
const crypto = require('crypto');
const FW = require('./ofsted-framework');
const RC = require('./report-card');

const SNAPSHOT_MAX_AGE_HOURS = 26;   // the nightly job refreshes it; a page open never waits on 59 queries twice a day

/* ── framework rows (insert-if-missing; a new toolkit version is a data change) ──────────────── */
let _ensured = new Set();
async function ensureFramework(db, schemaKey) {
  const fw = FW.framework();
  const memo = (schemaKey || 'default') + ':' + fw.version;
  if (_ensured.has(memo)) return fw;
  for (const a of fw.areas) {
    const { rows } = await db.query(
      `INSERT INTO inspection_toolkit_areas (ref_code, title, sort_order, framework_version, area_key)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (ref_code) DO UPDATE SET title = EXCLUDED.title, sort_order = EXCLUDED.sort_order, area_key = EXCLUDED.area_key
       RETURNING id`, [a.ref, a.label, 100 + a.sort_order, fw.version, a.key]);
    const areaId = rows[0].id;
    await db.query(
      `INSERT INTO inspection_toolkit_criteria (area_id, ref_code, criterion, look_for, kind, source, sort_order)
       VALUES ($1, $2, $3, $4, 'self_evaluation', $5, 0) ON CONFLICT (ref_code) DO NOTHING`,
      [areaId, a.ref + '.SE', `${a.label}: where we think we are`, a.plain, 'Wren']);
    const themes = (a.toolkit && a.toolkit.themes) || [];
    for (let i = 0; i < themes.length; i++) {
      const t = themes[i];
      await db.query(
        `INSERT INTO inspection_toolkit_criteria (area_id, ref_code, criterion, look_for, kind, source, sort_order)
         VALUES ($1, $2, $3, $4, 'point', $5, $6) ON CONFLICT (ref_code) DO NOTHING`,
        [areaId, `${a.ref}.T${i + 1}`, t.theme.charAt(0).toUpperCase() + t.theme.slice(1),
         t.lead + '\n' + t.points.map(p => (p.level === 2 ? '   – ' : '• ') + p.text).join('\n'),
         `Ofsted, Early years inspection toolkit ${fw.toolkit_source ? fw.toolkit_source.version : ''} (${fw.toolkit_source ? fw.toolkit_source.updated : ''})`, i + 1]);
    }
  }
  _ensured.add(memo);
  return fw;
}

/* ── evidence: one engine, cached in report_card_snapshots ─────────────────────────────── */
async function evidence(db, opts) {
  const o = opts || {};
  await RC.ensureSnapshotTable(db);
  if (!o.fresh) {
    const { rows } = await db.query(
      `SELECT computed_at, snapshot_date, overall_score, rag, scores, weakest FROM report_card_snapshots
        WHERE computed_at > now() - ($1::int * interval '1 hour') ORDER BY computed_at DESC LIMIT 1`, [SNAPSHOT_MAX_AGE_HOURS]);
    if (rows.length && (rows[0].scores || {}).framework_version === FW.CURRENT) {
      const s = rows[0].scores;
      return { computed_at: rows[0].computed_at, cached: true, framework_version: s.framework_version, thresholds: s.thresholds,
        areas: (s.domains || []).map(d => Object.assign({}, d, {
          cards: (d.sub_metrics || []).map(m => Object.assign({ why: (RC.METRICS.find(x => x.key === m.key) || {}).why || null,
            sources: (RC.METRICS.find(x => x.key === m.key) || {}).sources || [] }, m)), sub_metrics: undefined })) };
    }
  }
  const card = await RC.buildReportCard(db);
  try { await RC.saveSnapshot(db, card, o.source || 'quality'); } catch (e) { console.error('[quality] snapshot write failed:', e.message); }
  return { computed_at: card.computed_at, cached: false, framework_version: card.framework_version, thresholds: card.thresholds,
    areas: card.domains.map(d => Object.assign({}, d, { cards: d.sub_metrics, sub_metrics: undefined })) };
}

/* ── Wren's draft ─────────────────────────────────────────────────────────── */
// Cards that measure an EYFS requirement: one of these weak means the expected standard is in doubt
// whatever the area's average says.
const STATUTORY = new Set(['ach_two_year_checks', 'ww_medicine_consent', 'ww_accident_parent_told', 'lm_paediatric_first_aid',
  'lm_ratio_compliance', 'ba_key_person', 'lm_ofsted_notifications', 'lm_safeguarding_training', 'lm_dbs_current', 'sg_dsl_cover',
  'lm_supervisions', 'ba_register_completeness']);
const STRONG_AT = 85;

/**
 * The band Wren's draft suggests, from the cards alone. It never suggests 'exceptional' or 'urgent
 * improvement' (both turn on impact on children, which numbers cannot show) and never 'not met'.
 */
function suggestBand(areaDef, ev, thresholds) {
  const amber = (thresholds && thresholds.amber) || 60;
  const cards = (ev && ev.cards) || [];
  const scored = cards.filter(c => c.score != null);
  const weak = cards.filter(c => c.direction === 'weakens');
  const weakStat = weak.filter(c => STATUTORY.has(c.key));
  // b782 — safeguarding is "met" or "not met", so Wren draws it only from a COMPLETE picture: every card that counts
  // has data, and none weakens it. Anything less is "Not enough evidence yet", with the cards that have no data named.
  const required = cards.filter(c => !c.info);
  const missing = required.filter(c => c.score == null || c.direction === 'no_data').map(c => c.label);
  if (areaDef.grade_type === 'met' && !weak.length && missing.length) {
    return { band: null, insufficient: true, missing, basis: `Not enough evidence yet to suggest “met”: ${missing.length} of ${required.length} safeguarding ${required.length === 1 ? 'card has' : 'cards have'} no data (${missing.map(m => m.toLowerCase()).join('; ')}). A good result on the others does not make up for them.` };
  }
  // one card is not a picture of an area: say so instead of guessing (a demo schema with one good card read "strong")
  if (scored.length < 2) return { band: null, basis: `Not enough is recorded in Wren yet to suggest where this area sits (${scored.length} of ${cards.filter(c => !c.info).length} cards have data).` };
  const thin = ev.low_confidence ? ' Under half of this area’s cards have data, so treat this as a first guess.' : '';
  if (areaDef.grade_type === 'met') {
    if (!weak.length) return { band: 'met', basis: `All ${scored.length} safeguarding cards with data are in a good place. That is what the records show; it is not the same as an inspector finding safeguarding met.${thin}` };
    return { band: null, check: true, basis: `${weak.length} safeguarding ${weak.length === 1 ? 'card needs' : 'cards need'} checking before you could say “met” with confidence: ${weak.map(c => c.label.toLowerCase()).join('; ')}.${thin}` };
  }
  if (weakStat.length) return { band: 'needs_attention', basis: `${weakStat.length} ${weakStat.length === 1 ? 'card that measures an EYFS requirement is' : 'cards that measure EYFS requirements are'} weak (${weakStat.map(c => c.label.toLowerCase()).join('; ')}). Expected standard needs every requirement met.${thin}` };
  if (ev.score >= STRONG_AT && !weak.length && scored.length >= 3 && !ev.low_confidence) return { band: 'strong_standard', basis: `Every card with data supports this area (${ev.score} of 100 across ${scored.length} cards). Strong standard also needs every strong standard in the toolkit: only you can judge that.${thin}` };
  if (ev.score >= amber) return { band: 'expected_standard', basis: `${ev.supports} ${ev.supports === 1 ? 'card supports' : 'cards support'} this area and ${weak.length} ${weak.length === 1 ? 'weakens' : 'weaken'} it (${ev.score} of 100 across ${scored.length} cards).${thin}` };
  return { band: 'needs_attention', basis: `More cards weaken this area than support it (${ev.score} of 100 across ${scored.length} cards; ${weak.length} weak).${thin}` };
}

function ruleDraft(areaDef, ev, thresholds) {
  const cards = (ev && ev.cards) || [];
  const s = suggestBand(areaDef, ev, thresholds);
  const byWeight = (a, b) => (b.weight || 0) - (a.weight || 0) || (a.score == null ? 50 : a.score) - (b.score == null ? 50 : b.score);
  const strengths = cards.filter(c => c.direction === 'supports' && c.detail).sort((a, b) => (b.weight || 0) - (a.weight || 0) || (b.score || 0) - (a.score || 0))
    .slice(0, 3).map(c => ({ text: c.detail, card: c.key, link: c.link }));
  const gaps = cards.filter(c => c.direction === 'weakens' && c.detail).sort(byWeight).slice(0, 3).map(c => ({ text: c.detail, card: c.key, link: c.link }));
  return { area_key: areaDef.key, grade_band: s.band, check: !!s.check, insufficient: !!s.insufficient, missing: s.missing || [], basis: s.basis, strengths, gaps, written_by: 'rule', model: null,
    evidence_hash: crypto.createHash('sha1').update(JSON.stringify(cards.map(c => [c.key, c.score, c.direction, c.detail]))).digest('hex').slice(0, 16) };
}

/** The exact text the local model is given. Exported so the proof can show it holds no names. */
function draftPrompt(areaDef, ev, rule) {
  const cards = ((ev && ev.cards) || []).filter(c => c.detail && c.direction !== 'no_data');
  const considers = ((areaDef.toolkit && areaDef.toolkit.considers) || []).map(c => '- ' + c.text).join('\n');
  return `You help an English nursery's leaders with their own self-evaluation for Ofsted's evaluation area "${areaDef.label}".
Ofsted says this area considers:
${considers}

These are the ONLY facts you may use. Each is a count from the nursery's own records (S = supports the area, W = weakens it, N = neutral):
${cards.map(c => `[${c.direction === 'supports' ? 'S' : c.direction === 'weakens' ? 'W' : 'N'}] ${c.label}: ${c.detail}`).join('\n')}

Write the leaders' draft in plain English, as "we".
Rules: British English. Short sentences, no jargon, no dashes. Use only the numbers given above and do not add any fact, cause or plan that is not there. Do not name or describe any person. Do not give a grade. Each point is one sentence of at most 30 words.
Reply with JSON only, in this shape: {"strengths":["...","..."],"gaps":["...","..."]}
Give ${Math.min(3, Math.max(1, rule.strengths.length))} strengths (from S or N facts; if there are none, give an empty list) and ${Math.min(3, Math.max(1, rule.gaps.length))} gaps (from W facts; if there are none, give an empty list).`;
}

function parseDraftJson(raw) {
  const cleaned = String(raw || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    const tidy = a => (Array.isArray(a) ? a : []).map(x => String(x || '').replace(/\s+/g, ' ').replace(/\s[—–]\s/g, ', ').trim()).filter(x => x.length > 8 && x.length < 400).slice(0, 3);
    return { strengths: tidy(j.strengths), gaps: tidy(j.gaps) };
  } catch (_) { return null; }
}

/**
 * Wren's draft for one area. Always returns the rule draft; when `useModel` is set and the local
 * model answers, its plain-English wording replaces the card sentences (the band stays the rule's).
 * Local model only (ai-models host = the setting's own Ollama). One call, num_ctx always sent.
 */
async function makeDraft(db, areaKey, opts) {
  const o = opts || {};
  const fw = FW.framework(); const areaDef = fw.areas.find(a => a.key === areaKey);
  if (!areaDef) return null;
  const ev = await evidence(db, { fresh: !!o.fresh });
  const evArea = ev.areas.find(a => a.key === areaKey) || { cards: [] };
  const d = ruleDraft(areaDef, evArea, ev.thresholds);
  d.model_note = null;
  if (o.useModel) {
    try {
      const ai = require('./ai-models');
      try { await ai.ready(db); } catch (_) { /* settings unreadable: env or default */ }
      const model = o.model || ai.modelFor('summarise');   // o.model: scripts only (the proof uses whichever model is already resident)
      const res = await fetch(`${ai.host()}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, stream: false, think: false, format: 'json', keep_alive: -1,
          messages: [{ role: 'user', content: draftPrompt(areaDef, evArea, d) }],
          options: { temperature: 0.2, num_ctx: ai.ctxFor(model), num_predict: 500 } }),
        signal: AbortSignal.timeout(o.timeoutMs || 90000),
      });
      if (!res.ok) throw new Error('the local model answered ' + res.status);
      const j = await res.json();
      const parsed = parseDraftJson(j && j.message && j.message.content);
      if (!parsed || (!parsed.strengths.length && !parsed.gaps.length)) throw new Error('the local model gave nothing usable');
      // keep the link to the card behind each point where the order still lines up
      d.strengths = parsed.strengths.map((t, i) => ({ text: t, card: (d.strengths[i] || {}).card || null, link: (d.strengths[i] || {}).link || null }));
      d.gaps = parsed.gaps.map((t, i) => ({ text: t, card: (d.gaps[i] || {}).card || null, link: (d.gaps[i] || {}).link || null }));
      d.written_by = 'model'; d.model = model;
    } catch (e) {
      d.model_note = `The local model was not used (${String(e.message || e).slice(0, 120)}). This draft is the cards’ own wording.`;
    }
  }
  if (o.save !== false) {
    const { rows } = await db.query(
      `INSERT INTO inspection_toolkit_drafts (area_key, framework_version, grade_band, strengths, gaps, basis, written_by, model, evidence_hash, created_by)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8,$9,$10) RETURNING id, created_at`,
      [areaKey, fw.version, d.grade_band, JSON.stringify(d.strengths), JSON.stringify(d.gaps), d.basis, d.written_by, d.model, d.evidence_hash, o.staffId || null]);
    d.id = rows[0].id; d.created_at = rows[0].created_at;
  }
  return d;
}

async function latestDrafts(db) {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (area_key) id, area_key, grade_band, strengths, gaps, basis, written_by, model, evidence_hash, created_at
       FROM inspection_toolkit_drafts WHERE framework_version = $1 ORDER BY area_key, created_at DESC`, [FW.CURRENT]);
  return new Map(rows.map(r => [r.area_key, r]));
}

/* ── the leader's view ────────────────────────────────────────────────────── */
async function selfEvaluations(db) {
  const { rows } = await db.query(
    `SELECT a.area_key, c.id AS criterion_id, an.grade, an.body, an.detail, an.version,
            to_char(an.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at, an.updated_by,
            btrim(coalesce(s.first_name,'') || ' ' || coalesce(s.last_name,'')) AS updated_by_name
       FROM inspection_toolkit_areas a
       JOIN inspection_toolkit_criteria c ON c.area_id = a.id AND c.kind = 'self_evaluation'
       LEFT JOIN inspection_toolkit_answers an ON an.criterion_id = c.id
       LEFT JOIN staff s ON s.id = an.updated_by
      WHERE a.framework_version = $1`, [FW.CURRENT]);
  return new Map(rows.map(r => [r.area_key, r]));
}

const clean = (s, max) => String(s == null ? '' : s).replace(/\r\n?/g, '\n').trim().slice(0, max);

async function saveSelfEvaluation(db, areaKey, input, staffId) {
  const areaDef = FW.area(areaKey);
  if (!areaDef) return { error: 'not_found' };
  const grade = input.grade ? String(input.grade) : null;
  if (grade && !FW.grade(areaKey, grade)) return { error: 'bad_grade', message: 'That is not one of the grades for this area.' };
  const strengths = clean(input.strengths, 4000);
  const gaps = (Array.isArray(input.gaps) ? input.gaps : []).slice(0, 12).map((g, i) => ({
    id: String(g.id || ('g' + Date.now().toString(36) + i)).slice(0, 24),
    text: clean(g.text, 600), root_cause: clean(g.root_cause, 600),
    task_id: Number.isInteger(Number(g.task_id)) && Number(g.task_id) > 0 ? Number(g.task_id) : null,
  })).filter(g => g.text);
  const detail = { strengths, gaps, draft_id: Number(input.draft_id) || null, guidance: FW.GUIDANCE_2026.approach + '@' + FW.CURRENT };
  const body = [strengths && 'Strengths:\n' + strengths, gaps.length && 'To improve:\n' + gaps.map(g => '• ' + g.text + (g.root_cause ? ' (why: ' + g.root_cause + ')' : '')).join('\n')].filter(Boolean).join('\n\n');
  const { rows: crit } = await db.query(
    `SELECT c.id FROM inspection_toolkit_criteria c JOIN inspection_toolkit_areas a ON a.id = c.area_id
      WHERE a.framework_version = $1 AND a.area_key = $2 AND c.kind = 'self_evaluation'`, [FW.CURRENT, areaKey]);
  if (!crit.length) return { error: 'not_found' };
  const id = crit[0].id;
  const { rows } = await db.query(
    `INSERT INTO inspection_toolkit_answers (criterion_id, body, version, updated_by, updated_at, grade, detail)
     VALUES ($1, $2, 1, $3, now(), $4, $5::jsonb)
     ON CONFLICT (criterion_id) DO UPDATE
       SET body = $2, version = inspection_toolkit_answers.version + 1, updated_by = $3, updated_at = now(), grade = $4, detail = $5::jsonb
     RETURNING version`, [id, body, staffId, grade, JSON.stringify(detail)]);
  await db.query(
    `INSERT INTO inspection_toolkit_answer_history (criterion_id, version, body, updated_by, grade, detail) VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
    [id, rows[0].version, body, staffId, grade, JSON.stringify(detail)]);
  return { ok: true, version: rows[0].version, detail, grade };
}

async function selfEvaluationHistory(db, areaKey) {
  const { rows } = await db.query(
    `SELECT h.version, h.grade, h.body, h.detail, to_char(h.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at,
            btrim(coalesce(s.first_name,'') || ' ' || coalesce(s.last_name,'')) AS updated_by_name
       FROM inspection_toolkit_answer_history h
       JOIN inspection_toolkit_criteria c ON c.id = h.criterion_id AND c.kind = 'self_evaluation'
       JOIN inspection_toolkit_areas a ON a.id = c.area_id AND a.framework_version = $1 AND a.area_key = $2
       LEFT JOIN staff s ON s.id = h.updated_by
      ORDER BY h.version DESC LIMIT 50`, [FW.CURRENT, areaKey]);
  return rows;
}

/* ── actions: tasks rows tagged ofsted:<area> ─────────────────────────────────── */
async function actions(db, areaKey) {
  const { rows } = await db.query(
    `SELECT t.id, t.title, t.status, t.priority, to_char(t.due_date, 'YYYY-MM-DD') AS due_date, t.root_cause, t.owner_staff_id,
            btrim(coalesce(s.first_name,'') || ' ' || coalesce(s.last_name,'')) AS owner_name,
            (SELECT substring(g FROM 8) FROM unnest(t.tags) g WHERE g LIKE 'ofsted:%' LIMIT 1) AS area_key,
            (t.due_date IS NOT NULL AND t.due_date < current_date AND t.status IN ('open','in_progress')) AS overdue,
            to_char(t.completed_at, 'YYYY-MM-DD') AS completed_on
       FROM tasks t LEFT JOIN staff s ON s.id = t.owner_staff_id
      WHERE t.archived_at IS NULL AND t.status <> 'cancelled'
        AND EXISTS (SELECT 1 FROM unnest(t.tags) g WHERE g LIKE 'ofsted:%')
        AND ($1::text IS NULL OR ('ofsted:' || $1) = ANY (t.tags))
        AND (t.status IN ('open','in_progress') OR t.completed_at > now() - interval '120 days')
      ORDER BY (t.status IN ('open','in_progress')) DESC, t.due_date NULLS LAST, t.id`, [areaKey || null]);
  return rows;
}

async function createAction(db, areaKey, input, staffId) {
  const areaDef = FW.area(areaKey);
  if (!areaDef) return { error: 'not_found' };
  const title = clean(input.title, 200);
  if (title.length < 4) return { error: 'title', message: 'Say what will be done, in a few words.' };
  const due = /^\d{4}-\d{2}-\d{2}$/.test(String(input.due_date || '')) ? input.due_date : null;
  const owner = Number.isInteger(Number(input.owner_staff_id)) && Number(input.owner_staff_id) > 0 ? Number(input.owner_staff_id) : staffId;
  const rootCause = clean(input.root_cause, 600) || null;
  const gapId = input.gap_id ? String(input.gap_id).slice(0, 24) : null;
  const { rows } = await db.query(
    `INSERT INTO tasks (title, description, status, priority, due_date, owner_staff_id, created_by, source, source_ref, linked_to, category, tags, root_cause, done_looks_like)
     VALUES ($1, $2, 'open', $3, $4, $5, $6, 'quality', $7, 'ofsted_area', 'nursery', $8::text[], $9, $10) RETURNING id`,
    [title, clean(input.description, 2000) || `From the self-evaluation: ${areaDef.label}.`, ['low', 'medium', 'high', 'urgent'].includes(input.priority) ? input.priority : 'medium',
     due, owner, staffId, `ofsted:${areaKey}${gapId ? ':' + gapId : ''}`, ['ofsted', 'ofsted:' + areaKey], rootCause, clean(input.done_looks_like, 400) || null]);
  const taskId = rows[0].id;
  try { await db.query(`INSERT INTO task_history (task_id, actor_id, action, detail) VALUES ($1,$2,'created',$3::jsonb)`, [taskId, staffId, JSON.stringify({ from: 'quality', area: areaKey })]); } catch (_) { /* history is best-effort */ }
  // tie the gap in the saved self-evaluation to its task, so the gap shows "on the task list"
  if (gapId) {
    await db.query(
      `UPDATE inspection_toolkit_answers an SET detail = jsonb_set(an.detail, '{gaps}', (
           SELECT COALESCE(jsonb_agg(CASE WHEN g->>'id' = $3 THEN g || jsonb_build_object('task_id', $4::int) ELSE g END), '[]'::jsonb)
             FROM jsonb_array_elements(COALESCE(an.detail->'gaps', '[]'::jsonb)) g))
        FROM inspection_toolkit_criteria c JOIN inspection_toolkit_areas a ON a.id = c.area_id
       WHERE an.criterion_id = c.id AND c.kind = 'self_evaluation' AND a.framework_version = $1 AND a.area_key = $2 AND an.detail IS NOT NULL`,
      [FW.CURRENT, areaKey, gapId, taskId]);
  }
  return { ok: true, task_id: taskId };
}

/* ── the one readiness view ───────────────────────────────────────────────── */
async function readiness(db, opts) {
  const fw = await ensureFramework(db, opts && opts.schemaKey);
  const [ev, se, drafts, acts] = [await evidence(db, opts), await selfEvaluations(db), await latestDrafts(db), await actions(db, null)];
  const gradesByArea = {};
  const areas = fw.areas.map(a => {
    const e = ev.areas.find(x => x.key === a.key) || { cards: [] };
    const mine = se.get(a.key) || {};
    const live = ruleDraft(a, e, ev.thresholds);
    const saved = drafts.get(a.key) || null;
    // the band is always today's reading; a saved draft only supplies the wording while the evidence is unchanged
    const draft = saved && saved.evidence_hash === live.evidence_hash
      ? Object.assign({}, live, { id: saved.id, strengths: saved.strengths, gaps: saved.gaps, written_by: saved.written_by, model: saved.model, created_at: saved.created_at })
      : Object.assign({}, live, { stale_saved_draft: !!saved });
    if (mine.grade) gradesByArea[a.key] = mine.grade;
    const open = acts.filter(t => t.area_key === a.key && ['open', 'in_progress'].includes(t.status));
    return {
      key: a.key, ref: a.ref, label: a.label, short: a.short, icon: a.icon, plain: a.plain, grade_type: a.grade_type,
      leader: mine.grade || mine.body ? { grade: mine.grade || null, grade_label: (FW.grade(a.key, mine.grade) || {}).label || null, tone: (FW.grade(a.key, mine.grade) || {}).tone || null,
        updated_at: mine.updated_at, updated_by_name: mine.updated_by_name || null, version: mine.version, gaps: ((mine.detail || {}).gaps || []).length } : null,
      draft: { band: draft.grade_band, band_label: (FW.grade(a.key, draft.grade_band) || {}).label || null, check: draft.check, insufficient: !!draft.insufficient, missing: draft.missing || [], basis: draft.basis, written_by: draft.written_by },
      evidence: { score: e.score == null ? null : e.score, status: e.status || 'no_data', supports: e.supports || 0, weakens: e.weakens || 0,
        no_data: e.no_data_count || 0, cards: (e.cards || []).length, low_confidence: !!e.low_confidence },
      actions_open: open.length, actions_overdue: open.filter(t => t.overdue).length,
    };
  });
  return {
    framework: { version: fw.version, label: fw.label, toolkit: fw.toolkit_source, checked: fw.checked, guidance: fw.guidance, grades: fw.grades, safeguarding_grades: fw.safeguarding_grades },
    computed_at: ev.computed_at, cached: ev.cached,
    disclaimer: 'Not an Ofsted grade. The grade shown for each area is the leaders’ own view. “Wren’s draft” is a reading of this setting’s records, to agree with or correct.',
    areas,
    funding_risks: FW.fundingRisks(gradesByArea),
    actions: acts,
    counts: { areas: areas.length, with_leader_view: areas.filter(a => a.leader && a.leader.grade).length, actions_open: acts.filter(t => ['open', 'in_progress'].includes(t.status)).length },
  };
}

async function areaDetail(db, areaKey, opts) {
  const fw = await ensureFramework(db, opts && opts.schemaKey);
  const a = fw.areas.find(x => x.key === areaKey);
  if (!a) return null;
  const ev = await evidence(db, opts);
  const e = ev.areas.find(x => x.key === areaKey) || { cards: [] };
  const mine = (await selfEvaluations(db)).get(areaKey) || {};
  const saved = (await latestDrafts(db)).get(areaKey) || null;
  const live = ruleDraft(a, e, ev.thresholds);
  const draft = saved && saved.evidence_hash === live.evidence_hash
    ? Object.assign({}, live, { id: saved.id, strengths: saved.strengths, gaps: saved.gaps, written_by: saved.written_by, model: saved.model, created_at: saved.created_at })
    : live;
  draft.band_label = (FW.grade(areaKey, draft.grade_band) || {}).label || null;
  return {
    area: { key: a.key, ref: a.ref, label: a.label, icon: a.icon, plain: a.plain, grade_type: a.grade_type, toolkit: a.toolkit },
    grades: FW.gradesFor(areaKey), guidance: fw.guidance, toolkit_source: fw.toolkit_source,
    evidence: { computed_at: ev.computed_at, score: e.score, status: e.status, basis: e.basis, low_confidence: e.low_confidence, cards: e.cards || [] },
    draft,
    leader: { grade: mine.grade || null, strengths: (mine.detail || {}).strengths || '', gaps: (mine.detail || {}).gaps || [], version: mine.version || 0,
      updated_at: mine.updated_at || null, updated_by_name: mine.updated_by_name || null },
    actions: await actions(db, areaKey),
    funding_risks: FW.fundingRisks(mine.grade ? { [areaKey]: mine.grade } : {}),
  };
}

/* ── planning-call brief (extends the crib sheet) ─────────────────────────────── */
async function planningCall(db) {
  const fw = await ensureFramework(db);
  const se = await selfEvaluations(db);
  const acts = await actions(db, null);
  const q = async (sql) => { try { return (await db.query(sql)).rows[0]; } catch (_) { return null; } };
  const kids = await q(`SELECT count(*)::int AS on_roll,
      count(*) FILTER (WHERE c.eypp_eligible)::int AS eypp,
      count(*) FILTER (WHERE c.looked_after IS TRUE OR (c.social_worker_name IS NOT NULL AND btrim(c.social_worker_name) <> ''))::int AS social_care,
      count(*) FILTER (WHERE c.two_year_funded)::int AS funded_twos
    FROM children c WHERE c.is_active = true AND COALESCE(c.is_demo, false) = false`);
  const sen = await q(`SELECT count(DISTINCT g.child_id)::int AS send, count(DISTINCT g.child_id) FILTER (WHERE g.ehcp_date IS NOT NULL)::int AS ehcp
    FROM sen_register g JOIN children c ON c.id = g.child_id AND c.is_active = true WHERE g.is_active IS NOT FALSE`);
  const sg = await q(`SELECT count(*) FILTER (WHERE created_at > now() - interval '12 months')::int AS logged_12m,
      count(*) FILTER (WHERE status IN ('new','under_review'))::int AS open,
      count(*) FILTER (WHERE is_referral AND created_at > now() - interval '12 months')::int AS referrals_12m FROM safeguarding_concerns`);
  let intent = [];
  try {
    intent = (await db.query(`SELECT r.name AS room, left(ci.intent, 600) AS intent, ci.status FROM curriculum_intent ci LEFT JOIN rooms r ON r.id = ci.room_id
      WHERE ci.intent IS NOT NULL AND btrim(ci.intent) <> '' ORDER BY (ci.status = 'published') DESC, ci.updated_at DESC LIMIT 6`)).rows;
  } catch (_) { /* no curriculum intent on this edition */ }
  const gradesByArea = {};
  const areas = fw.areas.map(a => {
    const m = se.get(a.key) || {};
    if (m.grade) gradesByArea[a.key] = m.grade;
    const open = acts.filter(t => t.area_key === a.key && ['open', 'in_progress'].includes(t.status));
    const done = acts.filter(t => t.area_key === a.key && t.status === 'done');
    return { key: a.key, label: a.label, grade: m.grade || null, grade_label: (FW.grade(a.key, m.grade) || {}).label || 'Not yet decided',
      strengths: (m.detail || {}).strengths || '', updated_at: m.updated_at || null,
      priorities: ((m.detail || {}).gaps || []).map(g => ({ text: g.text, root_cause: g.root_cause || null, on_task_list: !!g.task_id })),
      actions_open: open.map(t => ({ id: t.id, title: t.title, due_date: t.due_date, root_cause: t.root_cause })),
      actions_done: done.map(t => ({ id: t.id, title: t.title, completed_on: t.completed_on })) };
  });
  return {
    note: 'On the planning call the inspector asks where leaders believe the setting sits on the five-point scale for each area, about the curriculum and inclusion, and agrees case samples. These are the leaders’ own grades, not Ofsted’s.',
    framework_version: fw.version, guidance_notice: fw.guidance.change_ahead.notice,
    areas, funding_risks: FW.fundingRisks(gradesByArea),
    children: Object.assign({ on_roll: 0, eypp: 0, social_care: 0, funded_twos: 0 }, kids || {}, { send: sen ? sen.send : null, ehcp: sen ? sen.ehcp : null }),
    safeguarding: sg || null,
    curriculum_ambition: intent,
    inclusion_approach: (se.get('inclusion') || {}).detail ? ((se.get('inclusion').detail.strengths) || '') : '',
    eypp_spend: 'Wren does not hold what EYPP was spent on. Have one line per child ready: what it paid for, why, and what changed.',
    will_ask_to_see: ['Paediatric first-aid arrangements', 'DBS and vetting records, including volunteers', 'The designated safeguarding lead', 'Safe sleeping, weaning and safer eating arrangements'],
    may_ask_to_see: ['EYFS policies', 'The register', 'LADO referrals', 'Multi-agency plans', 'Accident records', 'Records of refused places', 'Discrimination logs', 'Complaints'],
  };
}

/* ── case-sampling helper: ids and initials only, nothing to any model ─────────────────── */
async function caseSamples(db) {
  const { rows } = await db.query(`
    SELECT c.id,
           upper(left(coalesce(nullif(c.preferred_name, ''), c.first_name, '?'), 1)) || upper(left(coalesce(c.last_name, ''), 1)) AS initials,
           r.name AS room,
           (extract(year FROM age(current_date, c.date_of_birth)) * 12 + extract(month FROM age(current_date, c.date_of_birth)))::int AS age_months,
           to_char(c.start_date, 'YYYY-MM-DD') AS start_date,
           COALESCE(c.eypp_eligible, false) AS eypp,
           (c.looked_after IS TRUE OR (c.social_worker_name IS NOT NULL AND btrim(c.social_worker_name) <> '')) AS social_care,
           EXISTS (SELECT 1 FROM sen_register g WHERE g.child_id = c.id AND g.is_active IS NOT FALSE) AS send,
           EXISTS (SELECT 1 FROM sen_register g WHERE g.child_id = c.id AND g.is_active IS NOT FALSE AND g.ehcp_date IS NOT NULL) AS ehcp,
           EXISTS (SELECT 1 FROM sen_register g WHERE g.child_id = c.id AND g.is_active IS NOT FALSE AND (g.first_plan_date IS NOT NULL OR COALESCE(g.current_plan_number,0) > 0
                   OR (g.support_plan IS NOT NULL AND btrim(g.support_plan::text) NOT IN ('', '{}', '[]', 'null')))) AS support_plan,
           (c.key_person_id IS NOT NULL) AS has_key_person,
           btrim(coalesce(kp.first_name,'') || ' ' || left(coalesce(kp.last_name,''), 1)) AS key_person,
           (SELECT to_char(min(ft.assessed_at), 'YYYY-MM-DD') FROM framework_tracker ft WHERE ft.child_id = c.id AND ft.assessed_at IS NOT NULL) AS starting_point_on,
           (SELECT count(*)::int FROM framework_tracker ft WHERE ft.child_id = c.id AND ft.assessed_at > current_date - 120) AS assessed_this_term,
           (SELECT count(*)::int FROM observations o WHERE o.child_id = c.id AND o.deleted_at IS NULL AND o.created_at > current_date - 90) AS observations_90d,
           EXISTS (SELECT 1 FROM reports p WHERE p.child_id = c.id AND p.report_type = 'two_year_check') AS two_year_check,
           (SELECT CASE WHEN count(*) = 0 THEN NULL ELSE round(100.0 * count(*) FILTER (WHERE NOT COALESCE(a.absent, false)) / count(*))::int END
              FROM attendance a WHERE a.child_id = c.id AND a.date > current_date - 60) AS attendance_pct_60d,
           ((c.allergies IS NOT NULL AND btrim(c.allergies) <> '') OR COALESCE(array_length(c.allergens,1),0) > 0
             OR (c.medical_notes IS NOT NULL AND btrim(c.medical_notes) <> '') OR (c.dietary_requirements IS NOT NULL AND btrim(c.dietary_requirements) <> '')) AS care_needs
      FROM children c LEFT JOIN rooms r ON r.id = c.room_id LEFT JOIN staff kp ON kp.id = c.key_person_id
     WHERE c.is_active = true AND COALESCE(c.is_demo, false) = false
     ORDER BY c.id`);
  const flagged = rows.filter(r => r.eypp || r.social_care || r.send);
  return {
    note: 'The inspector agrees case samples on the planning call: usually a child with an EHC plan, a child known to social care and a child who gets EYPP. This list is ids and initials only and is never sent to a model. Open the child record for the detail.',
    asks: ['How well the key person knows the child', 'Starting points and the progress since', 'The progress check at age 2', 'What EYPP paid for and the difference it made', 'SEND support: the plan and its reviews', 'Attendance and what was done about absence', 'Care needs: allergies, medicine, sleep'],
    likely: flagged, others: rows.filter(r => !(r.eypp || r.social_care || r.send)),
    counts: { on_roll: rows.length, eypp: rows.filter(r => r.eypp).length, social_care: rows.filter(r => r.social_care).length, send: rows.filter(r => r.send).length, ehcp: rows.filter(r => r.ehcp).length },
  };
}

module.exports = {
  ensureFramework, evidence, readiness, areaDetail, suggestBand, ruleDraft, draftPrompt, parseDraftJson, makeDraft,
  selfEvaluations, saveSelfEvaluation, selfEvaluationHistory, actions, createAction, planningCall, caseSamples, STATUTORY,
};
