'use strict';
/**
 * /api/sickness-line — b667 (28 Nov 2026).
 *
 * FOR EVERY MEMBER OF STAFF (Seed → "Being off sick"):
 *   GET  /rules                 the setting's sickness rules, in one object
 *   GET  /mine                  my own sickness reports (dates and process) and any form waiting for my signature
 *   POST /rtw/:formId/sign      sign my own return-to-work form
 *
 * FOR A MANAGER (Roost → Sickness line):
 *   PUT  /rules                 change the rules
 *   GET  /reports               who has rung in (no transcript in the list)
 *   GET  /reports/:id           one report: the answers, the transcript, the local-model write-up
 *   POST /reports/:id/summarise ask the LOCAL model again
 *   POST /reports/:id/dismiss   an unmatched caller that has been dealt with
 *   POST /absences/:id/back     they are back: closes the absence and raises the return-to-work form
 *   POST /absences/:id/extend   still off: move the last day on
 *   GET  /rtw                   the return-to-work forms
 *   GET  /rtw/:absenceId        one form, with the pattern (count, Bradford, weekdays)
 *   PUT  /rtw/:absenceId        save, or save and sign
 *   GET  /staff/:id/timeline    that person's timeline lines
 *   GET  /james                 the prompt section and the Vapi tool, filled in for this setting
 *
 * James's own endpoint is NOT here: it is POST /api/vapi-actions/staff-sickness, behind the Vapi shared secret.
 *
 * Staff health information. Every manager read is manager-only, a manager cannot open their own report or
 * form through the manager routes, and nothing here writes a health detail to a log. On HR_ALLOW and
 * COOK_ALLOW for the three self-service routes; a parent token is refused outright.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const SL = require('../lib/sickness-line');
const AL = require('../lib/sickness-alerts');   // b703
AL.start(getPool);
const CV = require('../lib/sickness-cover');    // b703
const RTW = require('../lib/sickness-rtw');     // b703
const ER = require('../lib/employment-rules');

const isManager = req => req._portal === 'admin' && SL.MANAGER_ROLES.includes(req.user && req.user.role);
const seen = (req, staffId, what, id) => SL.logView(getPool(), req.user.id, staffId, what, id)
  .catch(e => console.error('[sickness-line] view log failed:', e.message));
const KEPT = 'Kept with your employment record: 6 years after you leave (HR retention schedule, draft).';
const fail = (res, e) => res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Try again.' });
const log = (where, e) => { if (!e.status) console.error(`[sickness-line] ${where}:`, e.message); };
const intParam = v => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };

router.use(authenticate);
router.use((req, res, next) => {
  const u = req.user || {};
  if (!u.id || u.role === 'parent' || u.parent_id || u.type === 'parent') return res.status(403).json({ error: 'Forbidden' });
  // "View as" shows a manager somebody else's screen. Their health information is not part of it.
  if (req.viewAs || u.vas) return res.status(403).json({ error: 'Sickness records cannot be opened while viewing as somebody else.' });
  res.set('Cache-Control', 'private, no-store');
  next();
});

// ── everyone ────────────────────────────────────────────────────────────────────────────────────
router.get('/rules', async (req, res) => {
  try {
    const rules = await SL.getRules(getPool());
    if (!isManager(req)) { delete rules.policy_gaps; delete rules.rtw_auto_task; }
    res.json({ rules, can_edit: isManager(req), categories: SL.CATEGORIES });
  } catch (e) { log('rules', e); fail(res, e); }
});

router.get('/mine', async (req, res) => {
  try {
    const db = getPool();
    const { rows: reports } = await db.query(
      `SELECT r.id, r.status, r.reported_at, r.is_late, r.call_by, r.expected_back::text AS expected_back,
              r.earliest_return::text AS earliest_return, r.is_dv, r.returned_on::text AS returned_on,
              a.start_date::text AS start_date, a.end_date::text AS end_date, a.status AS absence_status,
              (a.proof_uploaded_at IS NOT NULL) AS has_fit_note,
              -- b703: it is their own record, so they see what was written down about them
              r.category, r.what_wrong, r.illness_declined, r.shift_words, r.started_on::text AS started_on, r.work_related, r.work_injury,
              r.cover_needs, r.summary, r.summary_status, r.transcript
         FROM sickness_reports r LEFT JOIN absence_requests a ON a.id = r.absence_request_id
        WHERE r.staff_id = $1 AND r.status IN ('reported','closed')
        ORDER BY r.reported_at DESC LIMIT 20`, [req.user.id]);
    // The manager's part is shown to its owner only once signed: until then it is a draft. b703: their OWN part
    // is there from the day they come back, when that is switched on.
    const { rows } = await db.query(
      `SELECT f.id, f.absence_request_id, f.returned_on::text AS returned_on, f.fit_to_work, f.fit_notes, f.adjustments_needed,
              f.adjustments, f.pattern_notes, f.manager_signed_at, f.manager_signed_name, f.staff_signed_at, f.staff_comment,
              f.self_requested_at, f.self_filled_at, f.self_answers, f.interview_offered, f.interview_booked_for,
              a.start_date::text AS start_date, a.end_date::text AS end_date
         FROM return_to_work_forms f JOIN absence_requests a ON a.id = f.absence_request_id
        WHERE f.staff_id = $1 AND (f.manager_signed_at IS NOT NULL OR f.self_requested_at IS NOT NULL OR f.interview_booked_for IS NOT NULL)
        ORDER BY f.id DESC LIMIT 20`, [req.user.id]);
    const MANAGERS = ['fit_to_work', 'fit_notes', 'adjustments_needed', 'adjustments', 'pattern_notes'];
    for (const f of rows) if (!f.manager_signed_at) MANAGERS.forEach(k => delete f[k]);
    const forms = rows.filter(f => f.manager_signed_at);
    const coming_back = rows.filter(f => !f.manager_signed_at);
    res.json({ reports, forms, coming_back, to_sign: forms.filter(f => !f.staff_signed_at).length,
      to_fill: coming_back.filter(f => f.self_requested_at && !f.self_filled_at).length, kept: KEPT });
  } catch (e) { log('mine', e); fail(res, e); }
});

router.post('/rtw/:formId/sign', async (req, res) => {
  const id = intParam(req.params.formId);
  if (!id) return res.status(400).json({ error: 'Bad form id' });
  try {
    const f = await SL.staffSignRtw(getPool(), id, req.user.id, req.body && req.body.comment);
    res.json({ id: Number(f.id), staff_signed_at: f.staff_signed_at });
  } catch (e) { log('sign', e); fail(res, e); }
});

// b703 — their own part of the return-to-work form.
router.post('/rtw/:formId/self', async (req, res) => {
  const id = intParam(req.params.formId);
  if (!id) return res.status(400).json({ error: 'Bad form id' });
  try {
    const f = await RTW.selfFill(getPool(), id, req.user.id, req.body);
    res.json({ id: Number(f.id), self_filled_at: f.self_filled_at, interview_offered: f.interview_offered });
  } catch (e) { log('self', e); fail(res, e); }
});

// b703 — "somebody has rung in: who is taking it on?" For the people on the list (any staff portal) and for
// managers on Roost. A name, dates and shifts; nothing about anybody's health.
router.get('/alerts', async (req, res) => {
  try { res.json(await AL.forPerson(getPool(), req.user.id, { isManager: isManager(req) })); }
  catch (e) { log('alerts', e); fail(res, e); }
});
router.post('/alerts/:id/ack', async (req, res) => {
  const id = intParam(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad alert id' });
  try { res.json(await AL.acknowledge(getPool(), id, req.user.id, { isManager: isManager(req) })); }
  catch (e) { log('ack', e); fail(res, e); }
});

// ── managers ────────────────────────────────────────────────────────────────────────────────────
router.use((req, res, next) => isManager(req) ? next() : res.status(403).json({ error: 'Managers only' }));

router.put('/rules', async (req, res) => {
  try { res.json({ rules: await SL.saveRules(getPool(), req.body, req.user.id) }); }
  catch (e) { log('save rules', e); fail(res, e); }
});

router.get('/reports', async (req, res) => {
  try {
    const db = getPool();
    const which = String(req.query.show || 'open');
    const where = which === 'all' ? `r.status IN ('reported','closed','unverified','cancelled')`
      : `(r.status IN ('reported','unverified') OR (r.status = 'closed' AND r.closed_at > now() - interval '14 days'))`;
    const { rows } = await db.query(
      `SELECT r.id, r.staff_id, r.status, r.channel, r.identified_by, r.reported_at, r.call_by, r.call_by_basis, r.is_late, r.minutes_late,
              r.expected_back::text AS expected_back, r.expected_back_words, r.earliest_return::text AS earliest_return,
              r.is_dv, r.is_infectious, r.work_related, (r.cover_needs IS NOT NULL) AS has_cover_needs,
              r.summary_status, r.rota_gap, r.ratio, r.absence_request_id, r.returned_on::text AS returned_on, r.task_id,
              COALESCE(NULLIF(s.preferred_name, ''), s.first_name) || ' ' || s.last_name AS staff_name,
              a.start_date::text AS start_date, a.end_date::text AS end_date, a.status AS absence_status,
              f.id AS form_id, f.manager_signed_at, f.staff_signed_at, r.work_injury,
              (SELECT string_agg(g->>'room', ', ') FROM cover_decisions d, jsonb_array_elements(COALESCE(d.gap->'rooms', '[]'::jsonb)) g
                WHERE d.report_id = r.id AND d.cover_date = a.start_date) AS rooms_short
         FROM sickness_reports r
         LEFT JOIN staff s ON s.id = r.staff_id
         LEFT JOIN absence_requests a ON a.id = r.absence_request_id
         LEFT JOIN return_to_work_forms f ON f.absence_request_id = r.absence_request_id
        WHERE ${where} AND (r.staff_id IS NULL OR r.staff_id <> $1)
        ORDER BY (r.status IN ('reported','unverified')) DESC, r.reported_at DESC LIMIT 100`, [req.user.id]);
    await seen(req, null, 'list', null);
    res.json({ reports: rows, today: ER.londonParts(new Date()).ymd });
  } catch (e) { log('reports', e); fail(res, e); }
});

async function loadReport(req, res) {
  const id = intParam(req.params.id);
  if (!id) { res.status(400).json({ error: 'Bad report id' }); return null; }
  const { rows } = await getPool().query(
    `SELECT r.*, r.expected_back::text AS expected_back, r.started_on::text AS started_on, r.earliest_return::text AS earliest_return,
            r.returned_on::text AS returned_on,
            COALESCE(NULLIF(s.preferred_name, ''), s.first_name) || ' ' || s.last_name AS staff_name,
            a.start_date::text AS start_date, a.end_date::text AS end_date, a.status AS absence_status
       FROM sickness_reports r LEFT JOIN staff s ON s.id = r.staff_id
       LEFT JOIN absence_requests a ON a.id = r.absence_request_id WHERE r.id = $1`, [id]);
  if (!rows[0]) { res.status(404).json({ error: 'Not found' }); return null; }
  // A manager's own sickness report is read by another manager, never by themselves.
  if (rows[0].staff_id && Number(rows[0].staff_id) === Number(req.user.id)) { res.status(403).json({ error: 'Another manager has to open your own report.' }); return null; }
  return rows[0];
}

router.get('/reports/:id', async (req, res) => {
  try {
    const r = await loadReport(req, res);
    if (!r) return;
    delete r.answers; // the raw tool arguments add nothing the named columns do not already hold
    await seen(req, r.staff_id, 'report', r.id);
    const { rows: views } = await getPool().query(
      `SELECT l.viewed_at, l.what, COALESCE(NULLIF(s.preferred_name, ''), s.first_name) || ' ' || s.last_name AS viewer
         FROM sickness_access_log l JOIN staff s ON s.id = l.viewer_id
        WHERE l.what = 'report' AND l.record_id = $1 ORDER BY l.viewed_at DESC LIMIT 20`, [r.id]);
    res.json({ report: r, views, kept: 'Kept with the employment record: 6 years after they leave (HR retention schedule, draft).' });
  } catch (e) { log('report', e); fail(res, e); }
});

router.post('/reports/:id/summarise', async (req, res) => {
  try {
    const r = await loadReport(req, res);
    if (!r) return;
    const out = await SL.summarise(getPool(), r.id);
    res.status(out.ok ? 200 : 503).json(out.ok ? { ok: true, model: out.model }
      : { ok: false, error: 'The local model did not answer, so there is no write-up yet. Nothing was sent anywhere else. Wren will try again by itself.' });
  } catch (e) { log('summarise', e); fail(res, e); }
});

router.post('/reports/:id/dismiss', async (req, res) => {
  try {
    const r = await loadReport(req, res);
    if (!r) return;
    if (r.status !== 'unverified') return res.status(409).json({ error: 'Only an unmatched call can be dismissed. Use "Back at work" for a logged absence.' });
    const db = getPool();
    await db.query(`UPDATE sickness_reports SET status = 'cancelled', closed_at = now(), closed_by = $2, updated_at = now() WHERE id = $1`, [r.id, req.user.id]);
    await db.query(
      `UPDATE tasks SET status = 'done', completed_at = now(), updated_at = now(), completion_note = 'Dealt with' WHERE source = 'sickness-line' AND source_ref = $1 AND status IN ('open','in_progress')`,
      ['report:' + r.id]);
    res.json({ ok: true });
  } catch (e) { log('dismiss', e); fail(res, e); }
});

async function notOwnAbsence(req, res, absenceId) {
  const { rows } = await getPool().query('SELECT staff_id FROM absence_requests WHERE id = $1', [absenceId]);
  if (!rows[0]) { res.status(404).json({ error: 'Not found' }); return false; }
  if (Number(rows[0].staff_id) === Number(req.user.id)) { res.status(403).json({ error: 'Another manager has to do this for your own absence.' }); return false; }
  return true;
}

router.post('/absences/:id/back', async (req, res) => {
  const id = intParam(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad absence id' });
  try {
    if (!(await notOwnAbsence(req, res, id))) return;
    res.json(await SL.closeAbsence(getPool(), id, { returned_on: req.body && req.body.returned_on, by: req.user.id }));
  } catch (e) { log('back', e); fail(res, e); }
});

router.post('/absences/:id/extend', async (req, res) => {
  const id = intParam(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad absence id' });
  try {
    if (!(await notOwnAbsence(req, res, id))) return;
    res.json(await SL.extendAbsence(getPool(), id, req.body && req.body.end_date, req.user.id));
  } catch (e) { log('extend', e); fail(res, e); }
});

router.get('/rtw', async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `SELECT f.id, f.absence_request_id, f.staff_id, f.returned_on::text AS returned_on, f.fit_to_work, f.adjustments_needed,
              f.manager_signed_at, f.manager_signed_name, f.staff_signed_at, f.task_id,
              f.self_requested_at, f.self_filled_at, f.interview_offered, f.interview_booked_for,
              COALESCE(NULLIF(s.preferred_name, ''), s.first_name) || ' ' || s.last_name AS staff_name,
              a.start_date::text AS start_date, a.end_date::text AS end_date
         FROM return_to_work_forms f JOIN staff s ON s.id = f.staff_id JOIN absence_requests a ON a.id = f.absence_request_id
        WHERE f.staff_id <> $1 AND (f.manager_signed_at IS NULL OR f.staff_signed_at IS NULL OR f.created_at > now() - interval '90 days')
        ORDER BY (f.manager_signed_at IS NULL) DESC, f.created_at DESC LIMIT 100`, [req.user.id]);
    res.json({ forms: rows });
  } catch (e) { log('rtw list', e); fail(res, e); }
});

router.get('/rtw/:absenceId', async (req, res) => {
  const id = intParam(req.params.absenceId);
  if (!id) return res.status(400).json({ error: 'Bad absence id' });
  try {
    if (!(await notOwnAbsence(req, res, id))) return;
    const db = getPool();
    const { rows } = await db.query(
      `SELECT f.*, f.returned_on::text AS returned_on,
              COALESCE(NULLIF(s.preferred_name, ''), s.first_name) || ' ' || s.last_name AS staff_name,
              a.start_date::text AS start_date, a.end_date::text AS end_date, a.report_timeliness,
              (a.proof_uploaded_at IS NOT NULL) AS has_fit_note
         FROM return_to_work_forms f JOIN staff s ON s.id = f.staff_id JOIN absence_requests a ON a.id = f.absence_request_id
        WHERE f.absence_request_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ error: 'There is no return-to-work form for this absence yet. Press "Back at work" first.' });
    const f = rows[0];
    if (!f.manager_signed_at) Object.assign(f, await RTW.refreshOffer(db, f.id).then(x => x ? { interview_offered: x.interview_offered, interview_reasons: x.interview_reasons } : {}).catch(() => ({})));
    // A signed form shows the pattern as it stood on the day; an open one shows it live.
    const pattern = f.manager_signed_at ? f.pattern_snapshot : await SL.pattern(db, f.staff_id);
    if (!f.manager_signed_at) await db.query('UPDATE return_to_work_forms SET pattern_snapshot = $2::jsonb WHERE id = $1', [f.id, JSON.stringify(pattern)]);
    const { rows: reports } = await db.query(
      `SELECT id, reported_at, is_late, is_dv, work_related, summary_status FROM sickness_reports WHERE absence_request_id = $1 AND status IN ('reported','closed') ORDER BY reported_at`, [id]);
    delete f.pattern_snapshot;
    await seen(req, f.staff_id, 'form', Number(f.id));
    res.json({ form: f, pattern, reports, working_days: ER.workingDaysIn(f.start_date, f.end_date) });
  } catch (e) { log('rtw get', e); fail(res, e); }
});

router.put('/rtw/:absenceId', async (req, res) => {
  const id = intParam(req.params.absenceId);
  if (!id) return res.status(400).json({ error: 'Bad absence id' });
  try {
    const f = await SL.saveRtwForm(getPool(), id, req.body, req.user);
    res.json({ id: Number(f.id), manager_signed_at: f.manager_signed_at, staff_signed_at: f.staff_signed_at });
  } catch (e) { log('rtw save', e); fail(res, e); }
});

router.post('/rtw/:absenceId/book', async (req, res) => {
  const id = intParam(req.params.absenceId);
  if (!id) return res.status(400).json({ error: 'Bad absence id' });
  try {
    if (!(await notOwnAbsence(req, res, id))) return;
    res.json(await RTW.book(getPool(), id, req.body, req.user));
  } catch (e) { log('book', e); fail(res, e); }
});
router.get('/rtw-rules', async (req, res) => {
  try {
    const db = getPool();
    const { rows: managers } = await db.query(
      `SELECT id, COALESCE(NULLIF(preferred_name, ''), first_name) || ' ' || last_name AS name FROM staff WHERE is_active AND role = ANY($1::text[]) AND COALESCE(is_demo, false) = false ORDER BY 2`, [SL.MANAGER_ROLES]);
    res.json({ rules: await RTW.getRules(db), managers });
  } catch (e) { log('rtw rules', e); fail(res, e); }
});
router.put('/rtw-rules', async (req, res) => {
  try { res.json({ rules: await RTW.saveRules(getPool(), req.body, req.user.id) }); }
  catch (e) { log('save rtw rules', e); fail(res, e); }
});

router.get('/staff/:id/timeline', async (req, res) => {
  const id = intParam(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad staff id' });
  try {
    const { rows } = await getPool().query(
      `SELECT id, happened_on::text AS happened_on, kind, title, detail, source_table, source_id FROM staff_timeline
        WHERE staff_id = $1 ORDER BY happened_on DESC, id DESC LIMIT 200`, [id]);
    await seen(req, id, 'timeline', null);
    res.json({ staff_id: id, lines: rows });
  } catch (e) { log('timeline', e); fail(res, e); }
});

// b703 — "James's script": every sentence, word for word, from the one copy the assistants are built from.
router.get('/script', async (req, res) => {
  try {
    const SCRIPT = require('../lib/sickness-script');
    const rules = await SL.getRules(getPool());
    res.json({ version: SCRIPT.VERSION, dated: SCRIPT.VERSION_DATE, steps: SCRIPT.steps(rules), never: SCRIPT.NEVER, sources: SCRIPT.SOURCES,
      prompt: SCRIPT.promptSection(rules, 'staffSickness'),
      status: 'Staged only. The live phone assistant changes when somebody applies it after your OK.' });
  } catch (e) { log('script', e); fail(res, e); }
});

// b703 — Who Wren tells.
router.get('/contacts', async (req, res) => {
  try {
    const db = getPool();
    const { rows: staff } = await db.query(
      `SELECT id, COALESCE(NULLIF(preferred_name, ''), first_name) || ' ' || last_name AS name, role FROM staff
        WHERE is_active = true AND COALESCE(terminated, false) = false AND COALESCE(is_demo, false) = false AND role <> 'parent' ORDER BY 2`);
    res.json({ contacts: await AL.listContacts(db), staff, channels: AL.CHANNELS,
      send_outside: (await SL.readSetting(db, 'sickness_alert_send')) === 'true', test_system: AL.isTestDb() });
  } catch (e) { log('contacts', e); fail(res, e); }
});
router.put('/contacts', async (req, res) => {
  try {
    const db = getPool();
    const b = req.body || {};
    const contacts = await AL.saveContacts(db, b.contacts, req.user.id);
    if (typeof b.send_outside === 'boolean') await SL.writeSetting(db, 'sickness_alert_send', b.send_outside ? 'true' : 'false', req.user.id);
    res.json({ contacts, send_outside: (await SL.readSetting(db, 'sickness_alert_send')) === 'true' });
  } catch (e) { log('save contacts', e); fail(res, e); }
});

// b703 — who has looked.
// b703 — cover: Wren suggests, a manager chooses, Wren writes both down. See lib/sickness-cover.js.
router.get('/cover', async (req, res) => {
  try {
    const db = getPool();
    const today = ER.londonParts(new Date()).ymd;
    const { rows: open } = await db.query(
      `SELECT r.id AS report_id, a.start_date::text AS start_date, a.end_date::text AS end_date,
              COALESCE(NULLIF(s.preferred_name, ''), s.first_name) || ' ' || s.last_name AS staff_name,
              (SELECT count(*)::int FROM cover_decisions d WHERE d.report_id = r.id AND d.decided_at IS NOT NULL) AS days_decided
         FROM sickness_reports r JOIN absence_requests a ON a.id = r.absence_request_id JOIN staff s ON s.id = r.staff_id
        WHERE r.status = 'reported' AND r.staff_id <> $1 AND a.end_date >= $2::date - 1 ORDER BY a.start_date DESC, r.id DESC LIMIT 30`, [req.user.id, today]);
    res.json({ open, log: await CV.logRows(db, req.user.id), stats: await CV.stats(db), auto: (await SL.readSetting(db, 'sickness_cover_auto')) === 'true', reasons: CV.REASONS });
  } catch (e) { log('cover', e); fail(res, e); }
});
router.get('/cover/:id', async (req, res) => {
  try {
    const r = await loadReport(req, res);
    if (!r) return;
    const out = await CV.suggest(getPool(), r.id, req.query.date);
    await seen(req, r.staff_id, 'cover', r.id);
    res.json(Object.assign(out, { staff_name: r.staff_name, start_date: r.start_date, end_date: r.end_date, reasons: CV.REASONS }));
  } catch (e) { log('cover one', e); fail(res, e); }
});
router.post('/cover/:id/choose', async (req, res) => {
  try {
    const r = await loadReport(req, res);
    if (!r) return;
    const d = await CV.choose(getPool(), r.id, req.body && req.body.date, req.body || {}, req.user.id);
    res.json({ id: Number(d.id), matched: d.matched, applied_note: d.applied_note, applied: !!d.applied_at });
  } catch (e) { log('choose', e); fail(res, e); }
});
router.get('/cover-share/:id', async (req, res) => {
  const id = intParam(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad id' });
  try { res.json(await CV.sharePreview(getPool(), id)); }
  catch (e) { log('share preview', e); fail(res, e); }
});
router.post('/cover-share/:id', async (req, res) => {
  const id = intParam(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad id' });
  try { res.json(await CV.shareRota(getPool(), id, req.user.id, { confirm: req.body && req.body.confirm, urgent: req.body && req.body.urgent })); }
  catch (e) { log('share', e); fail(res, e); }
});
router.put('/cover-auto', async (req, res) => {
  try {
    const on = req.body && req.body.on === true;
    if (on && req.body.confirm !== true) return res.status(400).json({ error: 'Confirm that Wren may change the rota by itself.' });
    await SL.writeSetting(getPool(), 'sickness_cover_auto', on ? 'true' : 'false', req.user.id);
    res.json({ auto: on });
  } catch (e) { log('auto', e); fail(res, e); }
});

router.get('/access-log', async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `SELECT l.id, l.viewed_at, l.what, l.record_id, l.staff_id,
              COALESCE(NULLIF(v.preferred_name, ''), v.first_name) || ' ' || v.last_name AS viewer,
              COALESCE(NULLIF(s.preferred_name, ''), s.first_name) || ' ' || s.last_name AS about
         FROM sickness_access_log l JOIN staff v ON v.id = l.viewer_id LEFT JOIN staff s ON s.id = l.staff_id
        ORDER BY l.id DESC LIMIT 200`);
    res.json({ views: rows });
  } catch (e) { log('access log', e); fail(res, e); }
});

router.get('/james', async (req, res) => {
  try {
    const rules = await SL.getRules(getPool());
    const base = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.headers.host}`;
    let target = null;
    try { target = SL.localModelTarget(); } catch (e) { target = { error: e.message }; }
    res.json({ prompt: SL.jamesPrompt(rules), tool: SL.vapiTool(base), write_up_model: target,
      note: 'Paste the prompt section into the assistant and add the tool in Vapi. Wren does not change the assistant itself.' });
  } catch (e) { log('james', e); fail(res, e); }
});

module.exports = router;
