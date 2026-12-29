'use strict';

const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { requireCapability } = require('../lib/capabilities');
const { recordAudit } = require('../utils/audit');
const CW = require('../lib/casework-context');
const CL = require('../lib/casework-letters');
const ER = require('../lib/employment-rules');

const SCHEMA = () => process.env.PG_SCHEMA || 'ladn';

router.use(authenticate);
// Roost only. authenticate() already refuses a token minted for another portal, so this is
// the second of the two locks rather than the only one.
router.use((req, res, next) => {
  if (req._portal !== 'admin') {
    return res.status(403).json({ error: 'roost_only',
      message: 'Staff casework is on the Roost (admin) portal only.' });
  }
  next();
});
router.use(requireCapability('casework.manage'));

const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error('[casework]', req.method, req.path, e.message);
  if (!res.headersSent) res.status(500).json({ error: e.message });
});

/** Access log. Fire-and-forget: a failed log must not block a manager mid-case. */
function logAccess(req, { subjectStaffId, caseId, action, detail }) {
  getPool().query(
    `INSERT INTO ${SCHEMA()}.casework_access_log (actor_id, subject_staff_id, case_id, action, detail)
     VALUES ($1,$2,$3,$4,$5)`,
    [Number.isInteger(req.user && req.user.id) ? req.user.id : null,
     subjectStaffId || null, caseId || null, action, detail ? JSON.stringify(detail) : null]
  ).catch(e => console.warn('[casework] access log failed (non-fatal):', e.message));
}

function manager(req) {
  return { id: req.user && req.user.id, name: (req.user && req.user.name) || 'the manager',
           job_title: (req.user && req.user.job_title) || null };
}

async function loadCase(db, id) {
  const { rows } = await db.query(
    `SELECT c.*, s.first_name, s.last_name, s.preferred_name, s.job_title, s.role
       FROM ${SCHEMA()}.disciplinary_cases c
       JOIN ${SCHEMA()}.staff s ON s.id = c.staff_id
      WHERE c.id = $1`, [Number(id)]);
  if (!rows[0]) return null;
  const c = rows[0];
  c.staff_name = (c.preferred_name || c.first_name) + ' ' + c.last_name;
  const { rows: steps } = await db.query(
    `SELECT * FROM ${SCHEMA()}.disciplinary_case_steps WHERE case_id = $1
      ORDER BY occurred_on NULLS LAST, id`, [Number(id)]);
  c.steps = steps;
  c.stage = CW.caseStage(c, steps);
  return c;
}

// ── GET /meta ────────────────────────────────────────────────────────────────
router.get('/meta', wrap(async (req, res) => {
  const db = getPool();
  const rules = await require('../services/employment-rules-service').loadRules(db, 'discipline').catch(() => new Map());
  const order = ER.ruleFor(rules, 'discipline.acas_order');
  res.json({
    letter_kinds: Object.entries(CL.KINDS).map(([key, k]) => ({
      key, label: k.label, audience: k.audience, acas: k.acas, needs: k.needs })),
    acas_steps: ER.ACAS_STEPS,
    case_types: ['conduct', 'capability', 'gross_misconduct'],
    outcomes: Object.entries(CW.OUTCOME_LABEL).map(([key, label]) => ({ key, label })),
    warning_months: CL.WARNING_MONTHS,
    dossier_sections: ['service', 'absence', 'timekeeping', 'supervisions', 'training',
                       'performance', 'incidents', 'toil', 'probation', 'warnings', 'signals'],
    blocking_rule: { rule_key: order.rule_key, rule: order.rule, source: order.source,
                     source_url: order.source_url, enforcement: order.enforcement },
    steps_are_recorded_at: '/api/discipline/cases/:id/steps',
  });
}));

// ── GET /resolve?q= ──────────────────────────────────────────────────────────
router.get('/resolve', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ query: q, candidates: [] });
  const candidates = await CW.resolveStaff(getPool(), q);
  res.json({
    query: q,
    candidates: candidates.map(c => ({
      id: c.id, name: c.display_name, role: c.role, job_title: c.job_title || null,
      is_active: c.is_active !== false, match_score: c.match_score,
    })),
    ambiguous: candidates.length > 1 && candidates[0].match_score === (candidates[1] || {}).match_score,
  });
}));

// ── GET /staff/:id/context ───────────────────────────────────────────────────
router.get('/staff/:id/context', wrap(async (req, res) => {
  const staffId = Number(req.params.id);
  if (!Number.isInteger(staffId) || staffId < 1) return res.status(400).json({ error: 'bad staff id' });
  const db = getPool();
  const sections = String(req.query.sections || '').split(',').map(s => s.trim()).filter(Boolean);
  const months = Number(req.query.months) > 0 ? Math.min(120, Number(req.query.months)) : undefined;
  const dossier = await CW.buildDossier(db, staffId, { sections, ...(months ? { months } : {}) });
  if (!dossier) return res.status(404).json({ error: 'no such member of staff' });
  logAccess(req, { subjectStaffId: staffId, action: 'context_view',
                   detail: { sections: sections.length ? sections : 'all' } });
  recordAudit({ req, action: 'view', entity_type: 'staff', entity_id: staffId,
                meta: { what: 'casework dossier', sections: sections.length ? sections : 'all' } });
  res.json(dossier);
}));

// ── GET /cases ───────────────────────────────────────────────────────────────
router.get('/cases', wrap(async (req, res) => {
  const db = getPool();
  const params = [];
  const where = [];
  if (req.query.staff_id) { params.push(Number(req.query.staff_id)); where.push(`c.staff_id = $${params.length}`); }
  if (req.query.status)   { params.push(String(req.query.status));   where.push(`c.status = $${params.length}`); }
  const { rows } = await db.query(
    `SELECT c.id, c.staff_id, c.reference, c.case_type, c.concern, c.status, c.opened_on,
            c.outcome, c.outcome_on, c.warning_expires_on, c.appeal_lodged_on, c.closed_on,
            s.first_name, s.last_name, s.preferred_name, s.job_title,
            (SELECT COUNT(*) FROM ${SCHEMA()}.disciplinary_case_steps st WHERE st.case_id = c.id)::int AS step_count,
            (SELECT json_agg(json_build_object('step_key', st.step_key, 'occurred_on', st.occurred_on))
               FROM ${SCHEMA()}.disciplinary_case_steps st WHERE st.case_id = c.id) AS steps,
            (SELECT COUNT(*) FROM ${SCHEMA()}.casework_letters l WHERE l.case_id = c.id)::int AS letter_count
       FROM ${SCHEMA()}.disciplinary_cases c
       JOIN ${SCHEMA()}.staff s ON s.id = c.staff_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY (c.status = 'open') DESC, c.opened_on DESC, c.id DESC`, params);
  const t = CW.today();
  res.json(rows.map(r => {
    const stage = CW.caseStage(r, r.steps || []);
    const expires = CW.ymd(r.warning_expires_on);
    return {
      id: r.id, staff_id: r.staff_id,
      staff_name: (r.preferred_name || r.first_name) + ' ' + r.last_name,
      job_title: r.job_title || null,
      reference: r.reference, case_type: r.case_type, status: r.status,
      concern: String(r.concern || '').slice(0, 300),
      opened_on: CW.ymd(r.opened_on), outcome: r.outcome,
      outcome_label: CW.OUTCOME_LABEL[r.outcome] || null, outcome_on: CW.ymd(r.outcome_on),
      warning_expires_on: expires, warning_live: expires ? expires >= t : null,
      appeal_lodged_on: CW.ymd(r.appeal_lodged_on), closed_on: CW.ymd(r.closed_on),
      stage: stage.key, stage_label: stage.label,
      step_count: r.step_count, letter_count: r.letter_count,
    };
  }));
}));

// ── POST /cases ──────────────────────────────────────────────────────────────
// Opening a case is the 'concern' step and nothing more. No outcome, no stage jump.
router.post('/cases', wrap(async (req, res) => {
  const db = getPool();
  const staffId = Number(req.body && req.body.staff_id);
  const caseType = String((req.body && req.body.case_type) || 'conduct');
  const concern = String((req.body && req.body.concern) || '').trim();
  if (!Number.isInteger(staffId) || staffId < 1) return res.status(400).json({ error: 'staff_id required' });
  if (!['conduct', 'capability', 'gross_misconduct'].includes(caseType)) return res.status(400).json({ error: 'bad case_type' });
  if (concern.length < 10) {
    return res.status(400).json({ error: 'concern_too_short',
      message: 'Say what the concern is, when it arose and who raised it. A case opened with "attitude" is a case '
             + 'that cannot be answered, and the wording here is what goes in the invitation letter.' });
  }
  const staff = await CW.staffById(db, staffId);
  if (!staff) return res.status(404).json({ error: 'no such member of staff' });
  if (staffId === 1) {
    return res.status(400).json({ error: 'not_applicable',
      message: 'That is the owner\'s own record. A disciplinary case cannot be opened against it here.' });
  }
  const rules = await require('../services/employment-rules-service').loadRules(db, 'discipline').catch(() => new Map());
  const service = CW.serviceStanding(staff, null, rules);

  const { rows } = await db.query(
    `INSERT INTO ${SCHEMA()}.disciplinary_cases
       (staff_id, reference, case_type, concern, status, opened_on, opened_by, service_months_at_open)
     VALUES ($1,$2,$3,$4,'open',CURRENT_DATE,$5,$6) RETURNING id`,
    [staffId, (req.body && req.body.reference) ? String(req.body.reference).slice(0, 60) : null,
     caseType, concern, req.user.id, service.value.service_months]);
  const caseId = rows[0].id;
  await db.query(
    `INSERT INTO ${SCHEMA()}.disciplinary_case_steps (case_id, step_key, occurred_on, summary, recorded_by)
     VALUES ($1,'concern',CURRENT_DATE,$2,$3)`, [caseId, concern.slice(0, 2000), req.user.id]);

  logAccess(req, { subjectStaffId: staffId, caseId, action: 'case_open', detail: { case_type: caseType } });
  recordAudit({ req, action: 'create', entity_type: 'module_record', entity_id: caseId,
                meta: { what: 'disciplinary case', staff_id: staffId, case_type: caseType } });

  // A dossier is built immediately so the stop signals are in front of the manager
  // at the moment they open the case, not three letters later.
  const dossier = await CW.buildDossier(db, staffId).catch(() => null);
  res.status(201).json({
    ok: true, case_id: caseId,
    next_step: ER.nextStep({ id: caseId }, [{ step_key: 'concern' }]),
    signals: dossier ? CW.flagsOf(dossier) : [],
  });
}));

// ── GET /cases/:id ───────────────────────────────────────────────────────────
router.get('/cases/:id', wrap(async (req, res) => {
  const db = getPool();
  const c = await loadCase(db, req.params.id);
  if (!c) return res.status(404).json({ error: 'no such case' });
  const [{ rows: letters }, { rows: pins }] = await Promise.all([
    db.query(`SELECT id, kind, title, status, model, meeting_on, meeting_at, meeting_place,
                     created_at, updated_at, length(body_md) AS body_bytes,
                     jsonb_array_length(flags) AS flag_count
                FROM ${SCHEMA()}.casework_letters WHERE case_id = $1 ORDER BY created_at`, [c.id]),
    db.query(`SELECT id, fact, source, created_at FROM ${SCHEMA()}.casework_pins
               WHERE case_id = $1 ORDER BY created_at`, [c.id]),
  ]);
  const outcomeGate = ER.canRecordOutcome(c.steps);
  const have = new Set(c.steps.map(s => s.step_key));
  logAccess(req, { subjectStaffId: c.staff_id, caseId: c.id, action: 'conversation_view', detail: { what: 'case' } });
  res.json({
    case: {
      id: c.id, staff_id: c.staff_id, staff_name: c.staff_name, job_title: c.job_title,
      reference: c.reference, case_type: c.case_type, concern: c.concern, status: c.status,
      opened_on: CW.ymd(c.opened_on),
      outcome: c.outcome, outcome_label: CW.OUTCOME_LABEL[c.outcome] || null,
      outcome_on: CW.ymd(c.outcome_on), outcome_note: c.outcome_note,
      warning_expires_on: CW.ymd(c.warning_expires_on),
      warning_live: CW.ymd(c.warning_expires_on) ? CW.ymd(c.warning_expires_on) >= CW.today() : null,
      suspended_from: CW.ymd(c.suspended_from), suspended_to: CW.ymd(c.suspended_to),
      suspension_paid: c.suspension_paid,
      appeal_lodged_on: CW.ymd(c.appeal_lodged_on), appeal_heard_on: CW.ymd(c.appeal_heard_on),
      appeal_outcome: c.appeal_outcome, closed_on: CW.ymd(c.closed_on),
      stage: c.stage.key, stage_label: c.stage.label,
    },
    steps: c.steps.map(s => ({
      id: s.id, step: s.step_key, on: CW.ymd(s.occurred_on), summary: s.summary,
      accompaniment_offered: s.accompaniment_offered, accompanied_by: s.accompanied_by,
      companion_declined: s.companion_declined, attendees: s.attendees,
    })),
    missing_steps: ER.ACAS_STEPS.filter(s => s.required && !have.has(s.key))
      .map(s => ({ key: s.key, label: s.label, help: s.help })),
    letters: letters.map(l => ({ ...l, body_bytes: Number(l.body_bytes) })),
    pins,
    can_draft: Object.fromEntries(Object.keys(CL.KINDS).map(k => {
      const g = CL.canDraft(k, c, c.steps);
      return [k, { ok: g.ok, message: g.message || null }];
    })),
    outcome_gate: { ok: outcomeGate.ok, message: outcomeGate.message, missing: outcomeGate.missing },
  });
}));

// ── POST /cases/:id/letters ──────────────────────────────────────────────────
router.post('/cases/:id/letters', wrap(async (req, res) => {
  const db = getPool();
  const c = await loadCase(db, req.params.id);
  if (!c) return res.status(404).json({ error: 'no such case' });
  const kind = String((req.body && req.body.kind) || '');
  if (!CL.KINDS[kind]) return res.status(400).json({ error: 'bad letter kind', kinds: Object.keys(CL.KINDS) });

  const gate = CL.canDraft(kind, c, c.steps);
  if (!gate.ok) {
    // 409, not 403: the manager is allowed to do this, the CASE is not ready for it.
    return res.status(409).json({ error: 'acas_order', message: gate.message, missing: gate.missing || [],
                                  rule: 'discipline.acas_order' });
  }

  const meeting = {
    on: (req.body && req.body.meeting_on) ? String(req.body.meeting_on).slice(0, 10) : null,
    at: (req.body && req.body.meeting_at) ? String(req.body.meeting_at).slice(0, 40) : null,
    place: (req.body && req.body.meeting_place) ? String(req.body.meeting_place).slice(0, 160) : null,
    chair: (req.body && req.body.chair) ? String(req.body.chair).slice(0, 120) : null,
  };
  const { rows: pins } = await db.query(
    `SELECT fact, source FROM ${SCHEMA()}.casework_pins WHERE case_id = $1 ORDER BY created_at`, [c.id]);
  const dossier = await CW.buildDossier(db, c.staff_id).catch(() => null);

  const drafted = await CL.draft(db, {
    kind, caseRow: c, steps: c.steps, dossier, pins, meeting, manager: manager(req),
    useModel: (req.body && req.body.use_model) !== false,
  });
  if (!drafted.ok) return res.status(409).json({ error: 'acas_order', message: drafted.message, missing: drafted.missing });

  const { rows } = await db.query(
    `INSERT INTO ${SCHEMA()}.casework_letters
       (case_id, kind, title, body_md, status, evidence, flags, meeting_on, meeting_at, meeting_place, model, drafted_by)
     VALUES ($1,$2,$3,$4,'draft',$5::jsonb,$6::jsonb,$7::date,$8,$9,$10,$11)
     RETURNING id, created_at`,
    [c.id, kind, drafted.title, drafted.body_md,
     JSON.stringify(drafted.evidence), JSON.stringify(drafted.flags),
     meeting.on || null, meeting.at, meeting.place, drafted.model, req.user.id]);

  logAccess(req, { subjectStaffId: c.staff_id, caseId: c.id, action: 'letter_draft',
                   detail: { kind, model: drafted.model, template_only: drafted.skeleton_used } });
  recordAudit({ req, action: 'create', entity_type: 'module_record', entity_id: rows[0].id,
                meta: { what: 'casework letter draft', kind, case_id: c.id, staff_id: c.staff_id } });

  res.status(201).json({
    ok: true, id: rows[0].id, kind, title: drafted.title, body_md: drafted.body_md,
    status: 'draft', model: drafted.model, template_only: drafted.skeleton_used,
    evidence: drafted.evidence, flags: drafted.flags, created_at: rows[0].created_at,
  });
}));

// ── GET /cases/:id/letters ───────────────────────────────────────────────────
router.get('/cases/:id/letters', wrap(async (req, res) => {
  const { rows } = await getPool().query(
    `SELECT id, case_id, kind, title, body_md, status, evidence, flags, model,
            meeting_on, meeting_at, meeting_place, created_at, updated_at
       FROM ${SCHEMA()}.casework_letters WHERE case_id = $1 ORDER BY created_at`, [Number(req.params.id)]);
  res.json(rows.map(r => ({ ...r, meeting_on: CW.ymd(r.meeting_on) })));
}));

async function loadLetter(db, id) {
  const { rows } = await db.query(
    `SELECT l.*, c.id AS case_id, c.reference, c.staff_id, c.case_type, c.outcome,
            s.first_name, s.last_name, s.preferred_name
       FROM ${SCHEMA()}.casework_letters l
       JOIN ${SCHEMA()}.disciplinary_cases c ON c.id = l.case_id
       JOIN ${SCHEMA()}.staff s ON s.id = c.staff_id
      WHERE l.id = $1`, [Number(id)]);
  if (!rows[0]) return null;
  const l = rows[0];
  l.staff_name = (l.preferred_name || l.first_name) + ' ' + l.last_name;
  return l;
}

// ── GET /letters/:id ─────────────────────────────────────────────────────────
router.get('/letters/:id', wrap(async (req, res) => {
  const l = await loadLetter(getPool(), req.params.id);
  if (!l) return res.status(404).json({ error: 'no such letter' });
  res.json({
    id: l.id, case_id: l.case_id, kind: l.kind, title: l.title, body_md: l.body_md,
    status: l.status, evidence: l.evidence, flags: l.flags, model: l.model,
    meeting_on: CW.ymd(l.meeting_on), meeting_at: l.meeting_at, meeting_place: l.meeting_place,
    staff_name: l.staff_name, created_at: l.created_at, updated_at: l.updated_at,
  });
}));

// ── PUT /letters/:id — the manager's own wording wins ────────────────────────
// `status: 'final'` means "I have signed this off in Wren". Wren still does not send it,
// and the evidence/flags columns are NOT editable: they are what the draft was built on.
router.put('/letters/:id', wrap(async (req, res) => {
  const db = getPool();
  const l = await loadLetter(db, req.params.id);
  if (!l) return res.status(404).json({ error: 'no such letter' });
  const body = (req.body && req.body.body_md) != null ? String(req.body.body_md) : null;
  const status = (req.body && req.body.status) ? String(req.body.status) : null;
  if (status && !['draft', 'final'].includes(status)) return res.status(400).json({ error: 'status must be draft or final' });
  if (body != null && body.trim().length < 40) return res.status(400).json({ error: 'the letter is too short to save' });
  const { rows } = await db.query(
    `UPDATE ${SCHEMA()}.casework_letters
        SET body_md = COALESCE($2, body_md),
            title   = COALESCE($3, title),
            status  = COALESCE($4, status),
            edited_by = $5, updated_at = now()
      WHERE id = $1 RETURNING id, status, updated_at`,
    [l.id, body, (req.body && req.body.title) ? String(req.body.title).slice(0, 200) : null, status, req.user.id]);
  logAccess(req, { subjectStaffId: l.staff_id, caseId: l.case_id, action: 'letter_edit',
                   detail: { kind: l.kind, status: rows[0].status, body_changed: body != null } });
  recordAudit({ req, action: 'update', entity_type: 'module_record', entity_id: l.id,
                meta: { what: 'casework letter', kind: l.kind, status: rows[0].status } });
  res.json({ ok: true, ...rows[0] });
}));

// ── GET /letters/:id/pdf ─────────────────────────────────────────────────────
router.get('/letters/:id/pdf', wrap(async (req, res) => {
  const db = getPool();
  const l = await loadLetter(db, req.params.id);
  if (!l) return res.status(404).json({ error: 'no such letter' });
  const setting = await CL.settingIdentity(db);
  const buf = await CL.renderPdf({
    letter: l, caseRow: { id: l.case_id, reference: l.reference },
    staffName: l.staff_name, setting,
  });
  logAccess(req, { subjectStaffId: l.staff_id, caseId: l.case_id, action: 'letter_pdf', detail: { kind: l.kind } });
  const slug = `${l.kind}-case${l.case_id}-${CW.today()}`;
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${req.query.inline ? 'inline' : 'attachment'}; filename="${slug}.pdf"`,
    'Content-Length': buf.length,
  });
  res.send(buf);
}));

// ── Pins ─────────────────────────────────────────────────────────────────────
router.post('/cases/:id/pins', wrap(async (req, res) => {
  const db = getPool();
  const c = await loadCase(db, req.params.id);
  if (!c) return res.status(404).json({ error: 'no such case' });
  const fact = String((req.body && req.body.fact) || '').trim();
  if (fact.length < 3) return res.status(400).json({ error: 'nothing to pin' });
  const { rows } = await db.query(
    `INSERT INTO ${SCHEMA()}.casework_pins (case_id, fact, source, created_by)
     VALUES ($1,$2,$3,$4) RETURNING id, fact, source, created_at`,
    [c.id, fact.slice(0, 2000), (req.body && req.body.source) ? String(req.body.source).slice(0, 200) : null, req.user.id]);
  logAccess(req, { subjectStaffId: c.staff_id, caseId: c.id, action: 'letter_edit', detail: { what: 'pin added' } });
  res.status(201).json({ ok: true, pin: rows[0] });
}));

router.delete('/pins/:id', wrap(async (req, res) => {
  const db = getPool();
  const { rows } = await db.query(
    `DELETE FROM ${SCHEMA()}.casework_pins WHERE id = $1 RETURNING case_id`, [Number(req.params.id)]);
  if (!rows[0]) return res.status(404).json({ error: 'no such pin' });
  res.json({ ok: true });
}));

// ── GET /access-log ──────────────────────────────────────────────────────────
// Who has read whose record. Deliberately available to anyone who can open a dossier:
// the people who can look are the people who should be able to see that looking is seen.
router.get('/access-log', wrap(async (req, res) => {
  const db = getPool();
  const params = [];
  const where = [];
  if (req.query.subject_staff_id) { params.push(Number(req.query.subject_staff_id)); where.push(`l.subject_staff_id = $${params.length}`); }
  if (req.query.case_id) { params.push(Number(req.query.case_id)); where.push(`l.case_id = $${params.length}`); }
  params.push(Math.min(500, Number(req.query.limit) || 100));
  const { rows } = await db.query(
    `SELECT l.id, l.action, l.at, l.case_id, l.subject_staff_id, l.detail,
            a.first_name || ' ' || a.last_name AS actor_name,
            sub.first_name || ' ' || sub.last_name AS subject_name
       FROM ${SCHEMA()}.casework_access_log l
       LEFT JOIN ${SCHEMA()}.staff a   ON a.id = l.actor_id
       LEFT JOIN ${SCHEMA()}.staff sub ON sub.id = l.subject_staff_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY l.at DESC LIMIT $${params.length}`, params);
  res.json(rows);
}));

module.exports = router;
