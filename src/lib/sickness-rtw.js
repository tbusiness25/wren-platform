'use strict';
const ER = require('./employment-rules');
const SL = require('./sickness-line');

const DEFAULT_RULES = Object.freeze({ every_absence: true, min_calendar_days: 8, bradford_min: null, spells: 3, spells_weeks: 13, work_related: true, staff_asks: true });

async function getRules(db) {
  const r = Object.assign({}, DEFAULT_RULES, SL.parseJson(await SL.readSetting(db, 'sickness_rtw_rules'), {}));
  let policyTrigger = null;
  try {
    const { rows } = await db.query(`SELECT min(threshold)::int AS t FROM hr_warning_stages WHERE kind = 'bradford' AND is_active`);
    policyTrigger = rows[0] ? rows[0].t : null;
  } catch (_) { /* no warning stages in this setting */ }
  return Object.assign(r, { policy_bradford: policyTrigger, bradford_used: r.bradford_min == null ? policyTrigger : r.bradford_min });
}

async function saveRules(db, body, by) {
  const b = body || {}, cur = Object.assign({}, DEFAULT_RULES, SL.parseJson(await SL.readSetting(db, 'sickness_rtw_rules'), {}));
  const num = (k, lo, hi, blank) => {
    if (b[k] === undefined) return;
    if (blank && (b[k] === null || b[k] === '')) { cur[k] = null; return; }
    const n = Number(b[k]);
    if (!Number.isInteger(n) || n < lo || n > hi) { const e = new Error(`${k} must be a whole number from ${lo} to ${hi}`); e.status = 400; throw e; }
    cur[k] = n;
  };
  num('min_calendar_days', 0, 60); num('bradford_min', 1, 2000, true); num('spells', 0, 20); num('spells_weeks', 1, 52);
  for (const k of ['every_absence', 'work_related', 'staff_asks']) if (b[k] !== undefined) cur[k] = b[k] === true;
  await SL.writeSetting(db, 'sickness_rtw_rules', JSON.stringify(cur), by);
  return getRules(db);
}

/** Why an interview is offered, in plain sentences. An empty list means it is not. Pure. */
function reasonsFor(rules, f) {
  const out = [];
  if (rules.every_absence) out.push('The absence policy: a short conversation after every absence.');
  if (rules.min_calendar_days && f.calendar_days >= rules.min_calendar_days) out.push(`Off for ${f.calendar_days} calendar days (${rules.min_calendar_days} or more).`);
  // Pregnancy-related sickness never counts towards a pattern (policy section 9).
  if (!f.pregnancy_related) {
    if (rules.bradford_used && f.bradford != null && f.bradford >= rules.bradford_used) out.push(`Bradford factor ${f.bradford} (${rules.bradford_used} or more).`);
    if (rules.spells && f.recent_spells >= rules.spells) out.push(`${f.recent_spells} separate spells in ${rules.spells_weeks} weeks (${rules.spells} or more).`);
  }
  if (rules.work_related && f.work_related) out.push('They said it was connected with work, or an injury at work.');
  if (rules.staff_asks && f.staff_asked) out.push('They asked for a conversation.');
  return out;
}

async function formById(db, formId) {
  const { rows } = await db.query(
    `SELECT f.*, a.start_date::text AS start_date, a.end_date::text AS end_date FROM return_to_work_forms f
       JOIN absence_requests a ON a.id = f.absence_request_id WHERE f.id = $1`, [formId]);
  return rows[0] || null;
}

async function refreshOffer(db, formId, now) {
  const f = await formById(db, formId);
  if (!f) return null;
  const rules = await getRules(db);
  const today = ER.londonParts(now || new Date()).ymd;
  const { rows: reps } = await db.query(`SELECT category, work_related, work_injury FROM sickness_reports WHERE absence_request_id = $1 AND status IN ('reported','closed')`, [f.absence_request_id]);
  let bradford = null, recent = 0;
  try {
    const { calculateBradfordFactor } = require('../services/bradford-factor');
    const bf = await calculateBradfordFactor(db, f.staff_id, new Date(today + 'T12:00:00Z'));
    bradford = bf.score;
    const since = ER.addDays(today, -7 * rules.spells_weeks);
    recent = (bf.detail || []).filter(e => e.start && String(e.start).slice(0, 10) >= since).length;
  } catch (e) { console.error('[sickness-rtw] pattern failed:', e.message); }
  const reasons = reasonsFor(rules, {
    calendar_days: ER.daysBetweenYmd(f.start_date, f.end_date) + 1, bradford, recent_spells: recent,
    pregnancy_related: reps.some(r => r.category === 'pregnancy_related'),
    work_related: reps.some(r => r.work_related === true || r.work_injury === true) || (f.self_answers && f.self_answers.work_related === true),
    staff_asked: !!(f.self_answers && f.self_answers.wants_conversation === true),
  });
  const { rows } = await db.query('UPDATE return_to_work_forms SET interview_offered = $2, interview_reasons = $3, updated_at = now() WHERE id = $1 RETURNING *',
    [formId, reasons.length > 0, JSON.stringify(reasons)]);
  return rows[0];
}

/** The absence has ended and a form exists: put the person's own part in front of them, if that is switched on. */
async function onReturn(db, formId, opt = {}) {
  const rules = await SL.getRules(db);
  if (rules.rtw_auto_task) await db.query('UPDATE return_to_work_forms SET self_requested_at = COALESCE(self_requested_at, $2) WHERE id = $1', [formId, opt.now || new Date()]);
  return refreshOffer(db, formId, opt.now);
}

/** Their own part. They can change it until the manager signs the form. */
async function selfFill(db, formId, staffId, body, now) {
  const f = await formById(db, formId);
  if (!f || Number(f.staff_id) !== Number(staffId) || !f.self_requested_at) { const e = new Error('Not found'); e.status = 404; throw e; }
  if (f.manager_signed_at) { const e = new Error('Your manager has finished this form. Speak to them if something needs changing.'); e.status = 409; throw e; }
  const b = body || {};
  const fit = SL.bool(b.fit_now);
  if (fit === null) { const e = new Error('Say whether you are well enough to be at work.'); e.status = 400; throw e; }
  if (b.confirm_dates !== true) { const e = new Error('Tick to confirm the dates you were unfit for work, or tell your manager they are wrong.'); e.status = 400; throw e; }
  const answers = { fit_now: fit, confirm_dates: true, anything_to_know: SL.clip(b.anything_to_know, 2000), changes_wanted: SL.clip(b.changes_wanted, 2000),
    work_related: SL.bool(b.work_related), wants_conversation: SL.bool(b.wants_conversation) };
  const first = !f.self_filled_at;
  await db.query('UPDATE return_to_work_forms SET self_answers = $2, self_filled_at = $3, updated_at = now() WHERE id = $1', [formId, JSON.stringify(answers), now || new Date()]);
  const out = await refreshOffer(db, formId, now);
  if (first) {
    await SL.timeline(db, f.staff_id, ER.londonParts(now || new Date()).ymd, 'return_to_work_self', 'Filled in their return-to-work form', `Form #${formId}.`, 'return_to_work_forms', Number(formId), staffId);
    try {
      require('../services/notification-dispatcher').notify('staff_sick', 'all-managers', null, `Staff #${f.staff_id} has filled in their return-to-work form`,
        'Open Roost → Sickness line → Return to work.', { link: '/sickness-line.html#rtw', skipDedup: true });
    } catch (e) { console.error('[sickness-rtw] notify failed:', e.message); }
  }
  return out;
}

/** Book the conversation: a task for the manager who will hold it. `when` is a London time, YYYY-MM-DDTHH:MM. */
async function book(db, absenceId, body, manager) {
  const m = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)$/.exec(String((body && body.when) || ''));
  if (!m) { const e = new Error('Pick a day and a time.'); e.status = 400; throw e; }
  const form = await SL.ensureRtw(db, absenceId);
  if (!form) { const e = new Error('No such absence'); e.status = 404; throw e; }
  if (form.manager_signed_at) { const e = new Error('That form is already signed.'); e.status = 409; throw e; }
  if (Number(form.staff_id) === Number(manager.id)) { const e = new Error('Another manager has to hold your own conversation.'); e.status = 403; throw e; }
  const owner = Number(body.manager_id) || manager.id;
  const { rows: ok } = await db.query('SELECT 1 FROM staff WHERE id = $1 AND is_active AND role = ANY($2::text[])', [owner, SL.MANAGER_ROLES]);
  if (!ok[0] || owner === form.staff_id) { const e = new Error('Pick a manager to hold it.'); e.status = 400; throw e; }
  const at = ER.londonInstant(m[1], `${m[2]}:${m[3]}`);
  const title = `Return-to-work interview: staff #${form.staff_id}, ${SL.shortDay(m[1], ER.londonParts(new Date()).ymd)} at ${m[2]}:${m[3]}`;
  const taskId = await SL.raiseTask(db, { title, description: `Hold the return-to-work conversation, then fill in and sign the form: Roost → Sickness line → Return to work (form #${form.id}).`,
    owner, sourceRef: 'interview:' + absenceId, linkedTo: 'return_to_work_form', linkedId: Number(form.id), due: m[1], priority: 'medium' });
  await db.query('UPDATE tasks SET title = $2, due_date = $3::date, owner_staff_id = $4, updated_at = now() WHERE id = $1', [taskId, title, m[1], owner]);
  await db.query('UPDATE return_to_work_forms SET interview_booked_for = $2, interview_task_id = $3, updated_at = now() WHERE id = $1', [form.id, at, taskId]);
  return { form_id: Number(form.id), task_id: Number(taskId), booked_for: at };
}

module.exports = { DEFAULT_RULES, getRules, saveRules, reasonsFor, refreshOffer, onReturn, selfFill, book };
