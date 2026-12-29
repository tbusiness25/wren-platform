'use strict';

const hrw = require('./hr-warnings');
const ER = require('./employment-rules');

const TZ = 'Europe/London';
// No schema is named here (24 Dec 2026): every query uses the connection's own search path (src/db/pool.js), so another nursery's copy
// reads its own tables. The `source` labels are table names for the reader, and never carry a schema either.

/** Today in Europe/London, YYYY-MM-DD. */
const today = () => hrw.londonToday();

/** pg hands a DATE back as a JS Date at local midnight — format with LOCAL getters. */
function ymd(v) {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  if (!(v instanceof Date) || isNaN(v)) return null;
  return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
}

function monthsBefore(ymdStr, months) {
  const d = new Date(`${ymdStr}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - Number(months));
  return d.toISOString().slice(0, 10);
}

/** A tool result. */
const tool = (key, label, source, range, extra) =>
  Object.assign({ key, label, source, range: range || null }, extra || {});

/** Run a tool and turn a throw into a reported failure, never a missing section. */
async function safely(key, label, source, range, fn) {
  try { return await fn(); }
  catch (e) { return tool(key, label, source, range, { error: e.message, rows: [], count: 0 }); }
}

// ═════════════════════════════════════════════════════════════════════════════
// RESOLVE A NAME TO AN ID — server-side, always
// ═════════════════════════════════════════════════════════════════════════════
async function resolveStaff(db, text, { includeInactive = true } = {}) {
  const needle = String(text || '').trim();
  if (needle.length < 2) return [];
  const { rows } = await db.query(
    `SELECT id, first_name, last_name, preferred_name, role, job_title, is_active,
            contract_start, contract_end, terminated, termination_date
       FROM staff
      ${includeInactive ? '' : 'WHERE is_active = true'}`);
  const hay = ' ' + needle.toLowerCase().replace(/[^a-z0-9\-' ]/g, ' ') + ' ';
  const wordHit = n => {
    const s = String(n || '').toLowerCase().replace(/[^a-z0-9\-' ]/g, '').trim();
    if (s.length < 2) return false;
    return new RegExp(`(^|[^a-z0-9])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i').test(hay);
  };
  const scored = [];
  for (const s of rows) {
    const full = `${s.first_name || ''} ${s.last_name || ''}`.trim();
    let score = 0;
    if (wordHit(full)) score = 100;
    else if (wordHit(s.preferred_name) && wordHit(s.last_name)) score = 90;
    else if (wordHit(s.first_name) && wordHit(s.last_name)) score = 90;
    else if (wordHit(s.preferred_name)) score = 60;
    else if (wordHit(s.first_name)) score = 55;
    else if (wordHit(s.last_name)) score = 50;
    if (!score) continue;
    if (s.is_active === false) score -= 15;      // a leaver is a weaker match than a colleague
    scored.push({ ...s, display_name: (s.preferred_name || s.first_name) + ' ' + s.last_name, match_score: score });
  }
  scored.sort((a, b) => b.match_score - a.match_score);
  return scored.slice(0, 6);
}

/** One staff row by id, or null. */
async function staffById(db, staffId) {
  const { rows } = await db.query(
    `SELECT id, first_name, last_name, preferred_name, role, job_title, is_active,
            employment_type, contract_type, contract_start, contract_end, contracted_hours,
            hours_per_week, qualification, qualification_level, room_id, date_of_birth,
            years_of_service, is_dsl, is_first_aider, terminated, termination_date,
            brighthr_employee_id, counts_on_ratio, ratio_level
       FROM staff WHERE id = $1`, [Number(staffId)]);
  if (!rows[0]) return null;
  const s = rows[0];
  s.display_name = (s.preferred_name || s.first_name) + ' ' + s.last_name;
  return s;
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. SERVICE AND STANDING
// ═════════════════════════════════════════════════════════════════════════════
/**
 * Continuous service, and what it buys them. The reason this is the FIRST thing in
 * the dossier: from 1 January 2027 the unfair-dismissal qualifying period drops from
 * two years to six months and the cap comes off the award, so "how long have they
 * been here" stops being a reason to relax and starts being a date to check.
 */
function serviceStanding(staff, asOf, rules) {
  const start = ymd(staff.contract_start);
  const end = ymd(staff.contract_end) || ymd(staff.termination_date) || null;
  const to = asOf || today();
  let months = null;
  if (start) {
    const a = new Date(`${start}T00:00:00Z`), b = new Date(`${(end && end < to) ? end : to}T00:00:00Z`);
    months = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth())
      - (b.getUTCDate() < a.getUTCDate() ? 1 : 0);
    if (months < 0) months = 0;
  }
  let pos = null;
  try { pos = ER.unfairDismissalPosition(rules || new Map(), start, new Date(`${to}T12:00:00Z`)); } catch { pos = null; }
  let age = null;
  const dob = ymd(staff.date_of_birth);
  if (dob) {
    const a = new Date(`${dob}T00:00:00Z`), b = new Date(`${to}T00:00:00Z`);
    age = b.getUTCFullYear() - a.getUTCFullYear() - ((b.getUTCMonth() < a.getUTCMonth()
      || (b.getUTCMonth() === a.getUTCMonth() && b.getUTCDate() < a.getUTCDate())) ? 1 : 0);
  }
  return tool('service', 'Service and standing', 'staff', start ? `${start} → ${end || to}` : null, {
    value: {
      contract_start: start, contract_end: end, service_months: months,
      contract_type: staff.contract_type || staff.employment_type || null,
      contracted_hours: staff.contracted_hours || staff.hours_per_week || null,
      role: staff.role, job_title: staff.job_title || null,
      is_active: staff.is_active !== false,
      age_years: age,
      unfair_dismissal: pos,
    },
    note: start ? null : 'No contract_start on record — service length and the unfair-dismissal position cannot be stated.',
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// 2. ABSENCE TIMELINE + BRADFORD
// ═════════════════════════════════════════════════════════════════════════════
/**
 * Every absence spell in the window, from both stores, de-duplicated the way
 * lib/hr-warnings.js de-duplicates them: absence_requests is authoritative for the
 * Wren era, so an hr_absences row starting the same day is the BrightHR copy of the
 * same spell and is dropped rather than counted twice.
 */
async function absenceTimeline(db, staffId, { months = 24 } = {}) {
  const to = today(), from = monthsBefore(to, months);
  const [{ rows: bhr }, { rows: wren }] = await Promise.all([
    db.query(
      `SELECT start_date, end_date, absence_type, duration_days, duration_hours,
              is_certified, is_paid, reason, source, 'hr_absences' AS store
         FROM hr_absences
        WHERE staff_id = $1 AND start_date >= $2::date AND start_date <= $3::date
        ORDER BY start_date`, [staffId, from, to]),
    db.query(
      `SELECT start_date, end_date, absence_type, request_type, days_count AS duration_days,
              duration_hours, status, notes AS reason, created_via AS source,
              report_timeliness, rtw_interview_at, return_to_work_date,
              'absence_requests' AS store
         FROM absence_requests
        WHERE staff_id = $1 AND start_date >= $2::date AND start_date <= $3::date
        ORDER BY start_date`, [staffId, from, to]),
  ]);
  const wrenStarts = new Set(wren.map(r => ymd(r.start_date)));
  const spells = [
    ...wren.map(r => ({
      from: ymd(r.start_date), to: ymd(r.end_date) || ymd(r.start_date),
      type: r.absence_type || r.request_type || 'unknown',
      days: r.duration_days == null ? null : Number(r.duration_days),
      hours: r.duration_hours == null ? null : Number(r.duration_hours),
      status: r.status || null, certified: null, paid: null,
      reported: r.report_timeliness || null,
      return_to_work: r.rtw_interview_at ? 'interview held' : (r.return_to_work_date ? 'date recorded' : null),
      reason: r.reason ? String(r.reason).slice(0, 300) : null,
      store: 'absence_requests (Wren)',
    })),
    ...bhr.filter(r => !wrenStarts.has(ymd(r.start_date))).map(r => ({
      from: ymd(r.start_date), to: ymd(r.end_date) || ymd(r.start_date),
      type: r.absence_type || 'unknown',
      days: r.duration_days == null ? null : Number(r.duration_days),
      hours: r.duration_hours == null ? null : Number(r.duration_hours),
      status: 'recorded', certified: r.is_certified, paid: r.is_paid, reported: null, return_to_work: null,
      reason: r.reason ? String(r.reason).slice(0, 300) : null,
      store: 'hr_absences (BrightHR)',
    })),
  ].sort((a, b) => String(b.from).localeCompare(String(a.from)));

  const byType = {};
  for (const s of spells) byType[s.type] = (byType[s.type] || 0) + 1;

  // Bradford at the two windows the b366 ladder uses, so a figure quoted in a letter
  // matches the figure the warnings screen raised the trigger on.
  const [b52, b26] = await Promise.all([
    hrw.bradford(db, staffId, hrw.weeksBefore(to, 52), to).catch(() => null),
    hrw.bradford(db, staffId, hrw.weeksBefore(to, 26), to).catch(() => null),
  ]);

  return tool('absence', 'Absence timeline', 'absence_requests + hr_absences', `${from} → ${to}`, {
    rows: spells, count: spells.length,
    value: {
      by_type: byType,
      sickness_spells: spells.filter(s => /sick/i.test(s.type)).length,
      bradford_52w: b52 ? { score: b52.score, episodes: b52.instances, days: b52.days, window: `${b52.counted_from} → ${to}` } : null,
      bradford_26w: b26 ? { score: b26.score, episodes: b26.instances, days: b26.days, window: `${b26.counted_from} → ${to}` } : null,
    },
    note: 'Bradford = S²×D over the window, counting one illness as ONE episode (consecutive working days merge). '
        + 'A Bradford score is a prompt to look, not a finding: it cannot see a disability, a pregnancy or cancer treatment.',
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// 3. LATENESS AND EARLY LEAVING, CLOCK vs ROTA
// ═════════════════════════════════════════════════════════════════════════════
async function timekeeping(db, staffId, { months = 12, grace = 5 } = {}) {
  const to = today(), from = monthsBefore(to, months);
  const late = await hrw.lateCount(db, staffId, from, to, grace).catch(() => null);
  const { rows: days } = await db.query(
    `WITH ev AS (
       SELECT (e.event_time AT TIME ZONE '${TZ}')::date AS d,
              min(CASE WHEN e.event_type = 'clock_in'  THEN (e.event_time AT TIME ZONE '${TZ}')::time END) AS first_in,
              max(CASE WHEN e.event_type = 'clock_out' THEN (e.event_time AT TIME ZONE '${TZ}')::time END) AS last_out
         FROM staff_clock_events_current e
        WHERE e.staff_id = $1
          AND (e.event_time AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date
        GROUP BY 1
     ),
     sched AS (
       SELECT rs.shift_date AS d, min(rs.planned_start) AS start_t, max(rs.planned_end) AS end_t
         FROM rota_shifts rs
        WHERE rs.staff_id = $1 AND rs.shift_date BETWEEN $2::date AND $3::date
          AND COALESCE(rs.is_absent, false) = false AND COALESCE(rs.is_open, false) = false
        GROUP BY 1
     )
     SELECT s.d::text AS date,
            to_char(s.start_t,'HH24:MI') AS rota_start, to_char(s.end_t,'HH24:MI') AS rota_end,
            to_char(ev.first_in,'HH24:MI') AS clocked_in, to_char(ev.last_out,'HH24:MI') AS clocked_out,
            CASE WHEN ev.first_in IS NULL THEN NULL
                 ELSE (EXTRACT(EPOCH FROM (ev.first_in - s.start_t))/60)::int END AS in_delta_mins,
            CASE WHEN ev.last_out IS NULL THEN NULL
                 ELSE (EXTRACT(EPOCH FROM (ev.last_out - s.end_t))/60)::int END AS out_delta_mins
       FROM sched s LEFT JOIN ev ON ev.d = s.d
      ORDER BY s.d DESC`, [staffId, from, to]);

  const measured = days.filter(d => d.in_delta_mins != null);
  const lateDays = measured.filter(d => d.in_delta_mins > grace);
  const earlyLeave = days.filter(d => d.out_delta_mins != null && d.out_delta_mins < -grace);
  const noSwipe = days.filter(d => d.clocked_in == null);
  const totalLateMins = lateDays.reduce((s, d) => s + d.in_delta_mins, 0);

  return tool('timekeeping', 'Timekeeping — clock events against the rota',
    'staff_clock_events_current + rota_shifts', `${from} → ${to}`, {
      rows: days.slice(0, 120), count: days.length,
      value: {
        rota_days: days.length,
        days_with_a_clock_in: measured.length,
        days_with_no_clock_event: noSwipe.length,
        late_arrivals: lateDays.length,
        late_minutes_total: totalLateMins,
        worst_late_minutes: lateDays.reduce((m, d) => Math.max(m, d.in_delta_mins), 0),
        early_departures: earlyLeave.length,
        grace_minutes: grace,
        lateness_score_hr_warnings: late ? late.score : null,
      },
      note: `A rota'd day with no clock event is not counted as late — ${noSwipe.length} of ${days.length} `
          + 'rota days have no swipe at all, and a missing swipe is a forgotten fob, not a finding. '
          + `Late means more than ${grace} minutes after the rota'd start.`,
    });
}

// ═════════════════════════════════════════════════════════════════════════════
// 4. TOIL
// ═════════════════════════════════════════════════════════════════════════════
async function toil(db, staffId, { months = 24 } = {}) {
  const to = today(), from = monthsBefore(to, months);
  const { rows } = await db.query(
    `SELECT occurred_on, type, hours, reason, approved_by
       FROM toil_entries
      WHERE staff_id = $1 AND occurred_on >= $2::date AND occurred_on <= $3::date
      ORDER BY occurred_on DESC`, [staffId, from, to]);
  // toil_entries.type is constrained to earned | used | adjustment. An 'adjustment' can go
  // either way, so its sign decides; a negative 'earned' is still a debit.
  let accrued = 0, taken = 0;
  for (const r of rows) {
    const h = Number(r.hours) || 0;
    const isDebit = /^used$/i.test(r.type || '') || h < 0;
    if (isDebit) taken += Math.abs(h); else accrued += h;
  }
  return tool('toil', 'Time off in lieu', 'toil_entries', `${from} → ${to}`, {
    rows: rows.map(r => ({ on: ymd(r.occurred_on), type: r.type, hours: Number(r.hours), reason: r.reason || null })),
    count: rows.length,
    value: { accrued_hours: Math.round(accrued * 10) / 10, taken_hours: Math.round(taken * 10) / 10,
             balance_hours: Math.round((accrued - taken) * 10) / 10 },
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// 5. SUPERVISIONS AND TARGETS
// ═════════════════════════════════════════════════════════════════════════════
/**
 * The single most load-bearing section in a capability case: if there is no record of
 * anyone having told them, in a supervision, that the thing was a problem, the case is
 * not a capability case yet. That is why the gap in months is computed and stated.
 */
async function supervisions(db, staffId, { months = 36 } = {}) {
  const to = today(), from = monthsBefore(to, months);
  const { rows } = await db.query(
    `SELECT s.id, s.scheduled_date, s.conducted_date, s.status, s.type, s.wellbeing_score,
            s.wellbeing_rag, s.next_supervision_date, s.finalized_at,
            sup.first_name || ' ' || sup.last_name AS supervisor_name
       FROM supervisions s
       LEFT JOIN staff sup ON sup.id = s.supervisor_id
      WHERE s.staff_id = $1
        AND COALESCE(s.conducted_date::date, s.scheduled_date::date) >= $2::date
      ORDER BY COALESCE(s.conducted_date::date, s.scheduled_date::date) DESC`, [staffId, from]);
  const { rows: targets } = await db.query(
    `SELECT target_text, area, due_date, achieved, achieved_date, progress_notes, supervision_id
       FROM supervision_targets
      WHERE staff_id = $1 ORDER BY COALESCE(due_date, created_at::date) DESC`, [staffId]);
  const held = rows.filter(r => r.conducted_date);
  const lastHeld = held[0] ? ymd(held[0].conducted_date) : null;
  let gapMonths = null;
  if (lastHeld) {
    const a = new Date(`${lastHeld}T00:00:00Z`), b = new Date(`${to}T00:00:00Z`);
    gapMonths = Math.round(((b - a) / 86400000 / 30.44) * 10) / 10;
  }
  return tool('supervisions', 'Supervisions and agreed targets',
    'supervisions + supervision_targets', `${from} → ${to}`, {
      rows: rows.map(r => ({
        id: r.id, scheduled: ymd(r.scheduled_date), conducted: ymd(r.conducted_date),
        status: r.status, type: r.type, supervisor: r.supervisor_name || null,
        wellbeing: r.wellbeing_score == null ? null : Number(r.wellbeing_score),
        wellbeing_rag: r.wellbeing_rag || null, next_due: ymd(r.next_supervision_date),
      })),
      count: rows.length,
      value: {
        held: held.length, scheduled_not_held: rows.length - held.length,
        last_held: lastHeld, months_since_last_held: gapMonths,
        targets_total: targets.length,
        targets_open: targets.filter(t => !t.achieved).length,
        targets_overdue: targets.filter(t => !t.achieved && ymd(t.due_date) && ymd(t.due_date) < to).length,
        targets: targets.slice(0, 20).map(t => ({
          target: String(t.target_text || '').slice(0, 240), area: t.area || null,
          due: ymd(t.due_date), achieved: !!t.achieved, achieved_on: ymd(t.achieved_date),
          notes: t.progress_notes ? String(t.progress_notes).slice(0, 240) : null,
        })),
      },
      note: held.length
        ? null
        : 'NO supervision has been RECORDED AS HELD in this window. A capability case normally needs '
          + 'evidence that the concern was raised and support offered before it became formal — if those '
          + 'conversations happened, they are not in Wren, and the record is what a tribunal reads.',
    });
}

// ═════════════════════════════════════════════════════════════════════════════
// 6. PROBATION
// ═════════════════════════════════════════════════════════════════════════════
async function probation(db, staffId) {
  const { rows } = await db.query(
    `SELECT start_date, length_weeks, review_1_date, review_2_date, final_review_date,
            status, outcome_note, decided_at
       FROM probation_periods WHERE staff_id = $1
      ORDER BY start_date DESC LIMIT 3`, [staffId]);
  // probation_reviews hangs off the PERIOD, not the person.
  const { rows: rev } = await db.query(
    `SELECT COUNT(*)::int AS n,
            max(COALESCE(r.completed_date, r.scheduled_date))::date::text AS last,
            COUNT(*) FILTER (WHERE r.completed_date IS NOT NULL)::int AS completed
       FROM probation_reviews r
       JOIN probation_periods p ON p.id = r.probation_id
      WHERE p.staff_id = $1`, [staffId]).catch(() => ({ rows: [{ n: 0, last: null, completed: 0 }] }));
  const p = rows[0] || null;
  const t = today();
  return tool('probation', 'Probation', 'probation_periods + probation_reviews', null, {
    rows: rows.map(r => ({
      start: ymd(r.start_date), weeks: r.length_weeks, status: r.status,
      review_1: ymd(r.review_1_date), review_2: ymd(r.review_2_date), final_review: ymd(r.final_review_date),
      decided_at: ymd(r.decided_at), outcome: r.outcome_note ? String(r.outcome_note).slice(0, 240) : null,
    })),
    count: rows.length,
    value: {
      on_probation_now: !!(p && p.status && /active|open|in_?progress/i.test(p.status)
        && (!p.final_review_date || ymd(p.final_review_date) >= t)),
      reviews_recorded: rev[0] ? rev[0].n : 0, reviews_completed: rev[0] ? rev[0].completed : 0,
      last_review: rev[0] ? rev[0].last : null,
    },
    note: p
      ? 'Probation does not remove the right not to be discriminated against, and it does not remove '
        + 'the automatically-unfair reasons (whistleblowing, pregnancy, asserting a statutory right) — '
        + 'none of which has a qualifying period.'
      : 'No probation period on record.',
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// 7. CPD / TRAINING, AND WHAT IS MISSING
// ═════════════════════════════════════════════════════════════════════════════
/**
 * Training is BOTH sides of a capability case: what they have been given, and what
 * they were never given. The second is the one the employer gets asked about.
 */
async function training(db, staffId, { months = 36 } = {}) {
  const to = today(), from = monthsBefore(to, months);
  const { rows } = await db.query(
    `SELECT course_name, provider, completion_date, expiry_date, is_mandatory, hours,
            category, course_level, quiz_score
       FROM cpd_records
      WHERE staff_id = $1
      ORDER BY COALESCE(completion_date, created_at::date) DESC`, [staffId]);
  const recent = rows.filter(r => ymd(r.completion_date) && ymd(r.completion_date) >= from);
  const expired = rows.filter(r => ymd(r.expiry_date) && ymd(r.expiry_date) < to);
  const expiringSoon = rows.filter(r => {
    const e = ymd(r.expiry_date);
    return e && e >= to && e <= monthsBefore(to, -3);
  });
  const mandatory = rows.filter(r => r.is_mandatory);
  const hours = recent.reduce((s, r) => s + (Number(r.hours) || 0), 0);
  // Courses this setting expects everyone to hold. Named here rather than inferred,
  // because "we never trained her in it" is a defence and a guess is not.
  const EXPECTED = [
    { key: 'safeguarding', rx: /safeguard|child protection|prevent|fgm/i, label: 'Safeguarding / child protection' },
    { key: 'first_aid', rx: /first aid|paediatric/i, label: 'Paediatric first aid' },
    { key: 'food_hygiene', rx: /food (hygiene|safety)|level 2 food/i, label: 'Food hygiene' },
    { key: 'health_safety', rx: /health (and|&) safety|manual handling|coshh|fire/i, label: 'Health & safety / fire' },
    { key: 'send', rx: /\bsend\b|special educational|inclusion/i, label: 'SEND / inclusion' },
    { key: 'gdpr', rx: /gdpr|data protection|confidential/i, label: 'Data protection' },
  ];
  const gaps = EXPECTED.filter(e => !rows.some(r => e.rx.test(r.course_name || '') || e.rx.test(r.category || '')))
    .map(e => e.label);
  return tool('training', 'Training and CPD', 'cpd_records', `${from} → ${to} (all records read for gaps)`, {
    rows: rows.slice(0, 40).map(r => ({
      course: r.course_name, provider: r.provider || null, completed: ymd(r.completion_date),
      expires: ymd(r.expiry_date), mandatory: !!r.is_mandatory, hours: r.hours == null ? null : Number(r.hours),
      category: r.category || null, level: r.course_level || null,
    })),
    count: rows.length,
    value: {
      records_total: rows.length, records_in_window: recent.length,
      cpd_hours_in_window: Math.round(hours * 10) / 10,
      mandatory_held: mandatory.length,
      expired: expired.map(r => ({ course: r.course_name, expired_on: ymd(r.expiry_date) })),
      expiring_within_3_months: expiringSoon.map(r => ({ course: r.course_name, expires: ymd(r.expiry_date) })),
      no_record_of: gaps,
    },
    note: gaps.length
      ? `Wren holds NO record of: ${gaps.join('; ')}. That is a gap in the RECORD — it may have been `
        + 'delivered and never entered. Check before relying on it either way, and never put "untrained" '
        + 'in a letter on the strength of an empty table.'
      : null,
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// 8. INCIDENTS AND CONCERNS THEY ARE LINKED TO
// ═════════════════════════════════════════════════════════════════════════════
async function incidents(db, staffId, { months = 24 } = {}) {
  const to = today(), from = monthsBefore(to, months);
  const { rows } = await db.query(
    `SELECT id, incident_date, incident_type, location, status,
            first_aid_given, parent_notified, manager_reviewed, manager_sign_off_at,
            riddor_reportable, riddor_submitted_at, follow_up_required,
            CASE WHEN reported_by = $1 THEN 'reported'
                 WHEN first_aid_by = $1 THEN 'gave first aid'
                 WHEN manager_signed_by = $1 THEN 'signed off' END AS involvement
       FROM incidents
      WHERE (reported_by = $1 OR first_aid_by = $1 OR manager_signed_by = $1)
        AND incident_date >= $2::date AND incident_date <= $3::date
      ORDER BY incident_date DESC`, [staffId, from, to]);
  const { rows: sg } = await db.query(
    `SELECT COUNT(*)::int AS n FROM safeguarding_concern_persons
      WHERE person_type = 'staff' AND person_id = $1`, [staffId])
    .catch(() => ([{ n: null }]));
  return tool('incidents', 'Accident and incident records they are named on', 'incidents', `${from} → ${to}`, {
    rows: rows.slice(0, 60).map(r => ({
      id: r.id, on: ymd(r.incident_date), type: r.incident_type, location: r.location || null,
      involvement: r.involvement, status: r.status,
      parent_notified: r.parent_notified, manager_reviewed: r.manager_reviewed,
      riddor: !!r.riddor_reportable, riddor_submitted: !!r.riddor_submitted_at,
      follow_up_required: !!r.follow_up_required,
    })),
    count: rows.length,
    value: {
      total: rows.length,
      reported_by_them: rows.filter(r => r.involvement === 'reported').length,
      riddor_reportable: rows.filter(r => r.riddor_reportable).length,
      parent_not_notified: rows.filter(r => r.parent_notified === false).length,
      not_manager_reviewed: rows.filter(r => !r.manager_reviewed).length,
      safeguarding_records_naming_them: sg && sg[0] ? sg[0].n : null,
    },
    note: 'Appearing on an accident record is usually evidence of doing the job, not of doing it badly. '
        + 'A safeguarding record naming a member of staff is NOT disciplinary material until the '
        + 'safeguarding process has run — LADO first, allegation management first, disciplinary behind it.',
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// 9. PERFORMANCE FLAGS AND OBSERVATION OUTPUT
// ═════════════════════════════════════════════════════════════════════════════
async function performance(db, staffId, { months = 24 } = {}) {
  const to = today(), from = monthsBefore(to, months);
  const { rows: flags } = await db.query(
    `SELECT flag_type, period_start, period_end, generated_at, acknowledged_at
       FROM staff_performance_flags
      WHERE staff_id = $1 AND generated_at >= $2::date
      ORDER BY generated_at DESC`, [staffId, from]).catch(() => ({ rows: [] }));
  const { rows: byMonth } = await db.query(
    `SELECT to_char(created_at, 'YYYY-MM') AS month, COUNT(*)::int AS observations
       FROM observations
      WHERE staff_id = $1 AND created_at >= $2::date
      GROUP BY 1 ORDER BY 1 DESC`, [staffId, from]);
  const counts = byMonth.map(r => r.observations);
  const avg = counts.length ? counts.reduce((a, b) => a + b, 0) / counts.length : 0;
  // Team median for the same window, so "low output" is a comparison and not a vibe.
  const { rows: team } = await db.query(
    `WITH per AS (
       SELECT o.staff_id, to_char(o.created_at,'YYYY-MM') AS month, COUNT(*)::int n
         FROM observations o
         JOIN staff s ON s.id = o.staff_id AND s.is_active = true
        WHERE o.created_at >= $1::date AND o.staff_id IS NOT NULL
        GROUP BY 1,2)
     SELECT ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY n)::numeric, 1) AS median_per_staff_month,
            COUNT(DISTINCT staff_id)::int AS staff_counted
       FROM per`, [from]).catch(() => ({ rows: [{}] }));
  return tool('performance', 'Performance flags and observation output',
    'staff_performance_flags + observations', `${from} → ${to}`, {
      rows: byMonth, count: byMonth.length,
      value: {
        flags: flags.map(f => ({ type: f.flag_type, period: `${ymd(f.period_start)} → ${ymd(f.period_end)}`,
                                 raised: ymd(f.generated_at), acknowledged: !!f.acknowledged_at })),
        observations_by_month: byMonth.reduce((o, r) => (o[r.month] = r.observations, o), {}),
        months_with_any: byMonth.length,
        months_in_window_with_none: Math.max(0, Math.round(months) - byMonth.length),
        their_average_per_active_month: Math.round(avg * 10) / 10,
        team_median_per_staff_month: team[0] ? team[0].median_per_staff_month : null,
        team_staff_counted: team[0] ? team[0].staff_counted : null,
      },
      note: 'Observation counts measure WRITTEN OUTPUT, not quality of practice, and they are affected by '
          + 'room, ratio, key-children allocation and whether somebody else types them up. A month with '
          + 'zero is as likely to be leave or a room move as a performance matter — check the absence '
          + 'timeline and the rota for the same month before drawing anything from it.',
    });
}

// ═════════════════════════════════════════════════════════════════════════════
// 10. PRIOR WARNINGS AND LIVE CASES
// ═════════════════════════════════════════════════════════════════════════════
const OUTCOME_LABEL = {
  no_action: 'no action', informal: 'informal action', verbal_warning: 'verbal warning',
  written_warning: 'written warning', final_written_warning: 'final written warning',
  demotion: 'demotion', suspension_without_pay: 'suspension without pay', dismissal: 'dismissal',
};

/** Which ACAS stage a case has actually reached, DERIVED from its steps. */
function caseStage(caseRow, steps) {
  const have = new Set((steps || []).map(s => s.step_key));
  if (caseRow && caseRow.appeal_outcome) return { key: 'appeal', label: 'Appeal decided' };
  if (have.has('appeal_outcome')) return { key: 'appeal', label: 'Appeal decided' };
  if (have.has('appeal_meeting') || have.has('appeal_invitation') || (caseRow && caseRow.appeal_lodged_on))
    return { key: 'appeal', label: 'Appeal in progress' };
  if (have.has('outcome') || (caseRow && caseRow.outcome)) return { key: 'outcome', label: 'Outcome recorded' };
  if (have.has('meeting')) return { key: 'hearing', label: 'Meeting held, awaiting decision' };
  if (have.has('invitation')) return { key: 'hearing', label: 'Invited to a meeting' };
  if (have.has('investigation')) return { key: 'investigation', label: 'Investigation' };
  return { key: 'informal', label: 'Concern recorded (informal)' };
}

async function priorWarnings(db, staffId) {
  const t = today();
  const { rows: cases } = await db.query(
    `SELECT c.*,
            (SELECT json_agg(json_build_object('step_key', st.step_key, 'occurred_on', st.occurred_on)
                             ORDER BY st.occurred_on)
               FROM disciplinary_case_steps st WHERE st.case_id = c.id) AS steps
       FROM disciplinary_cases c
      WHERE c.staff_id = $1 ORDER BY c.opened_on DESC`, [staffId]);
  const { rows: trig } = await db.query(
    `SELECT stage_key, kind, score, threshold, window_from, window_to, status,
            detected_on, approved_at, dismissed_at, dismissed_reason, case_id
       FROM hr_warning_triggers
      WHERE staff_id = $1 ORDER BY detected_on DESC`, [staffId]).catch(() => ({ rows: [] }));

  const mapped = cases.map(c => {
    const steps = c.steps || [];
    const stage = caseStage(c, steps);
    const expires = ymd(c.warning_expires_on);
    return {
      id: c.id, reference: c.reference, type: c.case_type, status: c.status,
      opened_on: ymd(c.opened_on), concern: String(c.concern || '').slice(0, 400),
      stage: stage.key, stage_label: stage.label,
      outcome: c.outcome, outcome_label: OUTCOME_LABEL[c.outcome] || c.outcome || null,
      outcome_on: ymd(c.outcome_on),
      warning_expires_on: expires,
      warning_live: expires ? expires >= t : null,
      suspended: ymd(c.suspended_from) ? `${ymd(c.suspended_from)} → ${ymd(c.suspended_to) || 'open'}${c.suspension_paid === false ? ' (UNPAID)' : ''}` : null,
      appeal: c.appeal_lodged_on ? { lodged: ymd(c.appeal_lodged_on), heard: ymd(c.appeal_heard_on), outcome: c.appeal_outcome } : null,
      closed_on: ymd(c.closed_on),
      steps: steps.map(s => ({ step: s.step_key, on: ymd(s.occurred_on) })),
    };
  });
  const live = mapped.filter(c => c.warning_live === true);
  const open = mapped.filter(c => c.status === 'open');
  return tool('warnings', 'Disciplinary history', 'disciplinary_cases + disciplinary_case_steps + hr_warning_triggers', null, {
    rows: mapped, count: mapped.length,
    value: {
      cases_total: mapped.length, cases_open: open.length,
      live_warnings: live.map(c => ({ case_id: c.id, outcome: c.outcome_label, expires_on: c.warning_expires_on })),
      highest_live_outcome: ['dismissal', 'final_written_warning', 'written_warning', 'verbal_warning']
        .find(o => live.some(c => c.outcome === o)) || null,
      expired_warnings: mapped.filter(c => c.warning_live === false)
        .map(c => ({ case_id: c.id, outcome: c.outcome_label, expired_on: c.warning_expires_on })),
      triggers: trig.map(r => ({
        stage: r.stage_key, kind: r.kind, score: r.score == null ? null : Number(r.score),
        threshold: r.threshold, window: `${ymd(r.window_from)} → ${ymd(r.window_to)}`,
        status: r.status, detected: ymd(r.detected_on), case_id: r.case_id,
        dismissed_reason: r.dismissed_reason ? String(r.dismissed_reason).slice(0, 200) : null,
      })),
      triggers_awaiting_approval: trig.filter(r => r.status === 'draft').length,
    },
    note: 'A warning past its expiry date is DISREGARDED — it cannot be relied on as a previous stage and '
        + 'must not be cited in a new letter. Where a warning has expired, the ladder starts again from the '
        + 'stage below. (Handbook: verbal 3 months, written 6, final written 12.)',
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// 11. PROTECTED-CHARACTERISTIC AND AUTOMATIC-UNFAIRNESS SIGNALS
// ═════════════════════════════════════════════════════════════════════════════
/**
 * THE SECTION THAT EXISTS TO SLOW A MANAGER DOWN.
 *
 * It is NOT a diagnosis and it is NOT an allegation. Each signal is a pattern in the
 * record that, if it is what it looks like, changes what the law requires — and every
 * one of them is a thing a Bradford score and a lateness count cannot see. The only
 * action a signal asks for is: take advice before proceeding.
 *
 * Signals come from STRUCTURED fields — absence category, spell length, certification,
 * dates, age — never from guessing at a free-text reason. Wren does not read somebody's
 * sick note and decide they are disabled.
 */
async function protectedSignals(db, staffId, { absence, service, probation: prob } = {}) {
  const t = today();
  const out = [];
  const add = (level, key, title, advice, basis) => out.push({ level, key, title, advice, basis });

  const spells = (absence && absence.rows) || [];

  // ── Pregnancy / maternity / family leave ──
  const FAMILY_RX = /matern|patern|antenatal|pregnan|adopt|shared parental|parental leave|ivf|miscarr/i;
  const family = spells.filter(s => FAMILY_RX.test(s.type || ''));
  if (family.length) {
    add('stop', 'pregnancy_maternity',
      'Pregnancy, maternity or family-leave absence is on the record',
      'Pregnancy-related absence must be DISREGARDED entirely in any absence trigger or Bradford score, '
      + 'and dismissal or detriment for a pregnancy-related reason is automatically unfair with no qualifying '
      + 'period (Equality Act 2010 ss.17–18; ERA 1996 s.99; reg 20 MPL Regs 1999). Recompute the absence '
      + 'position with those spells removed before going any further, and take advice.',
      `${family.length} spell(s) categorised: ${[...new Set(family.map(s => s.type))].join(', ')}`);
  }

  // ── Possible disability: length and repetition, not reasons ──
  const LONG_DAYS = 28;
  const longSpells = spells.filter(s => {
    if (!/sick/i.test(s.type || '')) return false;
    if (Number(s.days) >= LONG_DAYS) return true;
    if (!s.from || !s.to) return false;
    return (new Date(`${s.to}T00:00:00Z`) - new Date(`${s.from}T00:00:00Z`)) / 86400000 >= LONG_DAYS;
  });
  const certified = spells.filter(s => s.certified === true);
  const sickCount = spells.filter(s => /sick/i.test(s.type || '')).length;
  const medical = spells.filter(s => /medical|hospital|dental|appointment|therap|counsel/i.test(s.type || ''));
  if (longSpells.length || certified.length >= 3 || (sickCount >= 8 && spells.length)) {
    add('stop', 'possible_disability',
      'The absence pattern may be related to a long-term health condition',
      'Where a condition has a substantial, long-term adverse effect it is a disability under s.6 Equality '
      + 'Act 2010 — whatever it is called in the record, and whether or not anybody has used the word. That '
      + 'brings a duty to make reasonable adjustments (ss.20–21) and makes dismissal for something arising '
      + 'in consequence of the disability unlawful unless justified (s.15). Get occupational-health advice '
      + 'and discuss adjustments BEFORE any formal attendance process, and record that you did.',
      `${longSpells.length} spell(s) of ${LONG_DAYS}+ days, ${certified.length} certified, ${sickCount} sickness spells`
      + (medical.length ? `, ${medical.length} medical/hospital appointment spell(s)` : ''));
  } else if (medical.length >= 4) {
    add('care', 'ongoing_treatment',
      'Repeated medical or hospital appointments on the record',
      'A run of appointments can indicate ongoing treatment. Ask (carefully, and about capability to do the '
      + 'job, not about the diagnosis) before treating the time off as a conduct matter.',
      `${medical.length} appointment spell(s)`);
  }

  // ── Short service, and the 1 January 2027 cliff ──
  const sm = service && service.value ? service.value.service_months : null;
  if (sm != null) {
    if (sm < 6) {
      add('care', 'short_service',
        `Under six months' service (${sm} month${sm === 1 ? '' : 's'})`,
        'Short service limits an ORDINARY unfair-dismissal claim only. Discrimination, whistleblowing, '
        + 'asserting a statutory right, trade-union activity, health-and-safety activity and pregnancy or '
        + 'family leave all have NO qualifying period and no cap. Follow the process anyway.',
        `contract_start ${service.value.contract_start || 'unknown'}`);
    } else if (sm < 24 && t < '2027-01-01') {
      add('care', 'qualifying_period_changes',
        `${sm} months' service — under two years today, over six months from 1 January 2027`,
        'From 1 January 2027 the unfair-dismissal qualifying period falls to six months and the compensatory '
        + 'award is uncapped (Employment Rights Act 2025). A process that would have been unchallengeable in '
        + 'December is challengeable in January. Do it properly now.',
        `service_months ${sm}`);
    }
  }
  if (prob && prob.value && prob.value.on_probation_now) {
    add('care', 'on_probation',
      'Currently inside a probation period',
      'A probationary dismissal still needs a reason, a fair process proportionate to the situation, and '
      + 'contractual notice. Probation is not a licence; it changes the length of the process, not whether '
      + 'there is one.', 'probation_periods');
  }

  // ── Age: under 18, and over 65 ──
  const age = service && service.value ? service.value.age_years : null;
  if (age != null && age < 18) {
    add('stop', 'young_worker',
      `Under 18 (age ${age})`,
      'A young worker has separate working-time limits (8 hours a day, 40 a week, no 48-hour opt-out), '
      + 'different rest-break rules, and — where they are an apprentice — a training plan an employer is '
      + 'contractually committed to. Check those before treating hours or lateness as misconduct, and make '
      + 'sure a parent or guardian is informed as the handbook requires.',
      `date_of_birth on file`);
  }

  // ── Union / representative role, DSL, whistleblowing-adjacent ──
  // No table records union membership in Wren, which is itself worth saying once:
  // a manager who does not know whether somebody is a rep can still invite the wrong
  // companion-refusal into the record.
  add('info', 'companion_unknown',
    'Wren holds no record of union membership or representative roles',
    'The right to be accompanied (s.10 Employment Relations Act 1999) belongs to the worker, not to Wren\'s '
    + 'knowledge of it. Offer it in writing in the invitation, and record who came or that the offer was declined.',
    'no table records this');

  return tool('signals', 'Advice-before-you-proceed signals', 'derived from the sections above', null, {
    rows: out, count: out.length,
    value: {
      stop: out.filter(s => s.level === 'stop').length,
      care: out.filter(s => s.level === 'care').length,
      info: out.filter(s => s.level === 'info').length,
    },
    note: 'These are PATTERNS IN THE RECORD, not findings about a person, and not a diagnosis. '
        + 'A "stop" signal means take advice before proceeding — it does not mean the concern is not real.',
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// THE DOSSIER
// ═════════════════════════════════════════════════════════════════════════════
/**
 * Assemble everything for one member of staff. Each section degrades on its own.
 * `sections` narrows the work when a question only needs part of it.
 */
async function buildDossier(db, staffId, opts = {}) {
  const staff = await staffById(db, staffId);
  if (!staff) return null;
  const want = opts.sections && opts.sections.length ? new Set(opts.sections) : null;
  const wants = k => !want || want.has(k);

  const rules = await require('../services/employment-rules-service').loadRules(db, 'discipline').catch(() => new Map());
  const service = serviceStanding(staff, opts.asOf, rules);
  const [absence, timekeepingR, toilR, supervisionsR, probationR, trainingR, incidentsR, performanceR, warningsR] =
    await Promise.all([
      wants('absence')      ? safely('absence', 'Absence timeline', 'absence_requests + hr_absences', null, () => absenceTimeline(db, staffId, opts)) : null,
      wants('timekeeping')  ? safely('timekeeping', 'Timekeeping', 'staff_clock_events_current + rota_shifts', null, () => timekeeping(db, staffId, opts)) : null,
      wants('toil')         ? safely('toil', 'Time off in lieu', 'toil_entries', null, () => toil(db, staffId, opts)) : null,
      wants('supervisions') ? safely('supervisions', 'Supervisions', 'supervisions + supervision_targets', null, () => supervisions(db, staffId, opts)) : null,
      wants('probation')    ? safely('probation', 'Probation', 'probation_periods', null, () => probation(db, staffId)) : null,
      wants('training')     ? safely('training', 'Training and CPD', 'cpd_records', null, () => training(db, staffId, opts)) : null,
      wants('incidents')    ? safely('incidents', 'Incidents', 'incidents', null, () => incidents(db, staffId, opts)) : null,
      wants('performance')  ? safely('performance', 'Performance', 'staff_performance_flags + observations', null, () => performance(db, staffId, opts)) : null,
      wants('warnings')     ? safely('warnings', 'Disciplinary history', 'disciplinary_cases', null, () => priorWarnings(db, staffId)) : null,
    ]);

  const signals = await safely('signals', 'Advice-before-you-proceed signals', 'derived', null,
    () => protectedSignals(db, staffId, { absence, service, probation: probationR }));

  const sections = [service, absence, timekeepingR, supervisionsR, trainingR, performanceR,
                    incidentsR, toilR, probationR, warningsR, signals].filter(Boolean);
  return {
    staff: {
      id: staff.id, display_name: staff.display_name, role: staff.role,
      job_title: staff.job_title || null, is_active: staff.is_active !== false,
    },
    as_of: opts.asOf || today(),
    sections,
    section_index: sections.reduce((o, s) => (o[s.key] = s, o), {}),
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// RENDER — the block the model is given, with a citation on every section
// ═════════════════════════════════════════════════════════════════════════════
function fmt(v) {
  if (v == null) return 'not recorded';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (Array.isArray(v)) return v.length ? v.map(fmt).join('; ') : 'none';
  if (typeof v === 'object') return Object.entries(v).map(([k, x]) => `${k}: ${fmt(x)}`).join(', ');
  return String(v);
}

/** The casework block for the system prompt. Caps hard — this sits next to other grounding. */
function dossierMarkdown(dossier, { max = 9000 } = {}) {
  if (!dossier) return '';
  const L = [];
  L.push(`### Casework dossier — ${dossier.staff.display_name} (staff id ${dossier.staff.id}, ${dossier.staff.job_title || dossier.staff.role}${dossier.staff.is_active ? '' : ', LEFT'}), as at ${dossier.as_of}`);
  L.push('Every line below is live Wren data with its table named. Cite the table and the date range when you use it. Do not add figures that are not here.');
  for (const s of dossier.sections) {
    L.push(`\n#### ${s.label}  [source: ${s.source}${s.range ? `; ${s.range}` : ''}]`);
    if (s.error) { L.push(`- COULD NOT BE READ: ${s.error}. Treat this section as UNKNOWN, not as empty.`); continue; }
    if (s.key === 'absence' && s.rows) {
      const v = s.value || {};
      if (v.bradford_52w) L.push(`- Bradford (52 weeks, ${v.bradford_52w.window}): ${v.bradford_52w.score} — ${v.bradford_52w.episodes} episodes, ${v.bradford_52w.days} days`);
      if (v.bradford_26w) L.push(`- Bradford (26 weeks, ${v.bradford_26w.window}): ${v.bradford_26w.score} — ${v.bradford_26w.episodes} episodes, ${v.bradford_26w.days} days`);
      L.push(`- Spells by category: ${fmt(v.by_type)}`);
      if (s.rows.length) {
        L.push('- Timeline (most recent first):');
        L.push('  | from | to | category | days | notes |');
        L.push('  |---|---|---|---|---|');
        for (const r of s.rows.slice(0, 40)) {
          L.push(`  | ${r.from} | ${r.to} | ${r.type} | ${r.days == null ? '?' : r.days} | ${[r.status, r.certified === true ? 'certified' : null, r.reported ? `reported ${r.reported}` : null, r.return_to_work].filter(Boolean).join(', ') || '—'} |`);
        }
        if (s.rows.length > 40) L.push(`  (…${s.rows.length - 40} older spells not shown)`);
      } else L.push('- No absence recorded in this window.');
    } else if (s.key === 'warnings' && s.rows) {
      const v = s.value || {};
      L.push(`- Cases: ${v.cases_total} (${v.cases_open} open). Live warnings: ${v.live_warnings && v.live_warnings.length ? fmt(v.live_warnings) : 'NONE'}. Expired (must NOT be relied on): ${v.expired_warnings && v.expired_warnings.length ? fmt(v.expired_warnings) : 'none'}`);
      for (const c of s.rows.slice(0, 8)) {
        L.push(`- Case ${c.id}${c.reference ? ` (${c.reference})` : ''}: ${c.type}, opened ${c.opened_on}, stage "${c.stage_label}", status ${c.status}`
          + (c.outcome ? `, outcome ${c.outcome_label} on ${c.outcome_on}${c.warning_expires_on ? ` (expires ${c.warning_expires_on}${c.warning_live ? ', LIVE' : ', EXPIRED'})` : ''}` : ', no outcome recorded')
          + `\n    steps: ${c.steps.length ? c.steps.map(x => `${x.step}@${x.on}`).join(' → ') : 'none recorded'}`
          + `\n    concern: ${c.concern || '—'}`);
      }
      if (v.triggers && v.triggers.length) L.push(`- Automatic warning triggers raised: ${v.triggers.slice(0, 6).map(t => `${t.stage} (${t.kind} ${t.score}/${t.threshold}) ${t.status} ${t.detected}`).join('; ')}`);
    } else if (s.key === 'signals' && s.rows) {
      if (!s.rows.length) L.push('- No signals raised.');
      for (const g of s.rows) L.push(`- [${g.level.toUpperCase()}] ${g.title}\n    basis: ${g.basis}\n    advice: ${g.advice}`);
    } else {
      if (s.value) for (const [k, v] of Object.entries(s.value)) L.push(`- ${k}: ${fmt(v)}`);
      if (s.rows && s.rows.length && !s.value) L.push(`- ${s.count} record(s).`);
    }
    if (s.note) L.push(`- CAVEAT: ${s.note}`);
  }
  let body = L.join('\n');
  if (body.length > max) body = body.slice(0, max) + '\n…(dossier truncated — ask about one section for the full detail)';
  return `\n\n--- CASEWORK DOSSIER (live Wren data, computed just now — authoritative over anything retrieved) ---\n${body}`;
}

/** Just the citations, for attaching to a saved letter. */
function citations(dossier) {
  if (!dossier) return [];
  return dossier.sections.filter(s => !s.error).map(s => ({
    source: s.source, range: s.range, section: s.label,
    records: s.count == null ? null : s.count,
  }));
}

/** Flags, frozen, for attaching to a saved letter. */
function flagsOf(dossier) {
  const s = dossier && dossier.section_index && dossier.section_index.signals;
  return (s && s.rows) ? s.rows.map(g => ({ level: g.level, key: g.key, title: g.title, advice: g.advice, basis: g.basis })) : [];
}

const CASEWORK_RX = new RegExp([
  'disciplinar', 'grievance', 'misconduct', 'gross misconduct', 'capability',
  'investigat', 'allegation', 'suspend', 'suspension', 'dismiss', 'sack', 'fire(d)?\\b',
  'warning letter', 'written warning', 'final written', 'verbal warning',
  'invite .*(meeting|hearing)', 'hearing', 'appeal', 'acas', 'probation',
  'performance (issue|concern|problem)', 'under ?perform', 'conduct (issue|concern)',
  'absence (record|pattern|management|trigger)', 'bradford', 'sickness (record|absence)',
  'keeps (being|arriving) late', 'lateness', 'time ?keeping',
  'casework', 'hr case', 'write .*(letter|up).*(staff|member|employee)',
  'why (their|his|her) work', 'when (they|she|he) (were|was) (ill|off|sick)',
].join('|'), 'i');

function looksLikeCasework(message) {
  return CASEWORK_RX.test(String(message || ''));
}

module.exports = {
  today, ymd, monthsBefore,
  resolveStaff, staffById,
  serviceStanding, absenceTimeline, timekeeping, toil, supervisions, probation,
  training, incidents, performance, priorWarnings, protectedSignals,
  caseStage, buildDossier, dossierMarkdown, citations, flagsOf,
  looksLikeCasework, CASEWORK_RX, OUTCOME_LABEL,
};
