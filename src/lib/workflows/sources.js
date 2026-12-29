'use strict';
const C = require('./clock');

const STAFF_NAME = `btrim(coalesce(s.preferred_name, s.first_name, '') || ' ' || coalesce(s.last_name, ''))`;
const REAL_CHILD = 'COALESCE(c.is_demo, false) = false';
const REAL_STAFF = 'COALESCE(s.is_demo, false) = false';
const yn = (sql) => `CASE WHEN ${sql} THEN 'yes' ELSE 'no' END`;
const ROOM = `LEFT JOIN rooms r ON r.id = `;
const roomName = `COALESCE(r.display_name, r.name, '')`;

const missing = (e) => e && (e.code === '42P01' || e.code === '42703' || e.code === '42883');

/** Run one source's SQL with the filters the engine needs. dates: {from,to} (days) or {since,until} (instants). */
async function run(db, sql, args, f = {}) {
  const a = args.slice(); const w = [];
  const p = (v) => { a.push(v); return '$' + a.length; };
  if (f.id != null) w.push(`q.id = ${p(Number(f.id))}`);
  if (f.from) w.push(`q.day >= ${p(f.from)}::date`);
  if (f.to) w.push(`q.day <= ${p(f.to)}::date`);
  if (f.since) w.push(`q.at > ${p(f.since)}::timestamptz`);
  if (f.until) w.push(`q.at <= ${p(f.until)}::timestamptz`);
  const { rows } = await db.query(`SELECT q.* FROM (${sql}) q ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY q.id LIMIT 5000`, a);
  return rows.map((r) => { if (r.day instanceof Date) r.day = localDay(r.day); return r; });
}
const localDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// words shared by several sources
const F = {
  days: { key: 'days', label: 'days to go', type: 'number' },
  room: { key: 'room', label: 'room', type: 'text' },
  name: { key: 'name', label: 'the person’s name', type: 'text' },
};
const CERTS = [
  ['paediatric_first_aid', 'Paediatric first aid'], ['dbs', 'DBS check'], ['right_to_work', 'Right to work'], ['visa', 'Visa'],
  ['safeguarding_training', 'Safeguarding training'], ['mandatory_training', 'Other required training'],
].map(([value, label]) => ({ value, label }));

/** The expiry collector Wren already has (compliance-expiry.js), read as a source: one answer to "what runs out". */
async function expiring(db, kinds, f) {
  const { items: rows } = await require('../compliance-expiry').collectExpiring(db, { kinds, win: 3650, includeOk: true });
  const L = require('../compliance-expiry').KIND_LABELS;
  // The key says WHICH certificate, not only whose: DBS, right to work and visa all carry the item key "staff:<id>", so
  // without the kind two of them running out on one day would count as one and the second would never start.
  // A course written down both as training and as CPD is still one certificate: the first of the two is used.
  const seen = new Set();
  return rows.filter((r) => r.subject_id != null && kinds.includes(r.kind) && (f.id == null || Number(r.subject_id) === Number(f.id))
      && (!f.from || r.due_date >= f.from) && (!f.to || r.due_date <= f.to))
    .map((r) => ({ id: Number(r.subject_id), okey: `${r.kind}:${r.item_key}:${r.due_date}`, day: r.due_date, live: true, name: r.subject_type === 'staff' ? r.subject_name : '',
      what: r.kind === 'mandatory_training' ? tidy(r.detail) : (L[r.kind] || r.kind), certificate: r.kind }))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.okey < b.okey ? 1 : a.okey > b.okey ? -1 : 0))
    .filter((r) => { if (r.certificate !== 'mandatory_training') return true; const k = `${r.id}|${r.day}|${r.what.toLowerCase()}`; if (seen.has(k)) return false; seen.add(k); return true; });
}
const tidy = (s) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };

const S = {};
const date = (key, o) => { S[key] = Object.assign({ key, type: 'date', params: [], facts: [], days: 14, dir: 'before' }, o); };
const event = (key, o) => { S[key] = Object.assign({ key, type: 'event', params: [], facts: [] }, o); };

// ═══ A date coming up ═══════════════════════════════════════════════════════
date('certificate', {
  group: 'staff', subject: 'staff', label: 'a certificate or check runs out', still: 'it has not been renewed', days: 60,
  params: [{ key: 'kinds', label: 'Which ones', type: 'many', options: CERTS, all: 'Any certificate or check' }],
  facts: [{ key: 'what', label: 'which certificate', type: 'text' }, F.name],
  fetch: (db, p, f) => expiring(db, p.kinds && p.kinds.length ? p.kinds : CERTS.map((c) => c.value), f),
});
date('staff_starts', {
  group: 'staff', subject: 'staff', label: 'somebody new starts work', days: 7,
  facts: [F.name, F.room, { key: 'job', label: 'job title', type: 'text' }],
  sql: () => `SELECT s.id, 'start:' || s.id || ':' || s.contract_start AS okey, s.contract_start::date AS day, (s.is_active IS NOT FALSE) AS live,
      ${STAFF_NAME} AS name, ${roomName} AS room, COALESCE(s.job_title, '') AS job
    FROM staff s ${ROOM} s.room_id WHERE s.contract_start IS NOT NULL AND ${REAL_STAFF}`,
});
date('staff_leaves', {
  group: 'staff', subject: 'staff', near: 'somebody’s last day at work', label: 'somebody’s last day at work comes round', days: 14,
  facts: [F.name, F.room],
  sql: () => `SELECT s.id, 'leave:' || s.id || ':' || COALESCE(s.termination_date, s.contract_end) AS okey, COALESCE(s.termination_date, s.contract_end)::date AS day, true AS live,
      ${STAFF_NAME} AS name, ${roomName} AS room
    FROM staff s ${ROOM} s.room_id WHERE COALESCE(s.termination_date, s.contract_end) IS NOT NULL AND ${REAL_STAFF}`,
});
date('probation_review', {
  group: 'staff', subject: 'staff', label: 'a probation review is due', still: 'the review has not been held',
  facts: [F.name, { key: 'review', label: 'which review', type: 'text' }],
  sql: () => `SELECT pp.staff_id AS id, 'probation:' || pr.id || ':' || pr.scheduled_date AS okey, pr.scheduled_date::date AS day,
      (pr.completed_date IS NULL AND COALESCE(pp.status, 'active') IN ('active', 'extended') AND s.is_active) AS live,
      ${STAFF_NAME} AS name, replace(COALESCE(pr.review_type, 'review'), '_', ' ') AS review
    FROM probation_reviews pr JOIN probation_periods pp ON pp.id = pr.probation_id JOIN staff s ON s.id = pp.staff_id
    WHERE pr.scheduled_date IS NOT NULL AND ${REAL_STAFF}`,
});
date('supervision', {
  group: 'staff', subject: 'staff', label: 'a supervision is due', days: 7, still: 'the date has not moved', facts: [F.name],
  fetch: (db, p, f) => expiring(db, ['supervision_due'], f),
});
date('staff_birthday', {
  group: 'staff', subject: 'staff', near: 'a colleague’s birthday', label: 'it is a colleague’s birthday', days: 0, dir: 'after', facts: [F.name, F.room],
  sql: () => `SELECT s.id, 'birthday:' || s.id || ':' || (s.date_of_birth + make_interval(years => y))::date AS okey, (s.date_of_birth + make_interval(years => y))::date AS day, s.is_active AS live,
      ${STAFF_NAME} AS name, ${roomName} AS room
    FROM staff s ${ROOM} s.room_id CROSS JOIN generate_series(15, 90) y WHERE s.date_of_birth IS NOT NULL AND s.is_active AND ${REAL_STAFF} AND COALESCE(s.birthday_on_calendar, true)`,
});
date('sick_back', {
  group: 'staff', subject: 'staff', label: 'somebody is due back from being off sick', days: 0, dir: 'after', still: 'the return-to-work chat has not been held', private: 'managers',
  facts: [F.name],
  sql: () => `SELECT a.staff_id AS id, 'back:' || a.id || ':' || a.end_date AS okey, (a.end_date + 1)::date AS day, (a.status = 'approved' AND a.rtw_interview_at IS NULL) AS live, ${STAFF_NAME} AS name
    FROM absence_requests a JOIN staff s ON s.id = a.staff_id WHERE a.absence_type IN ('sick', 'sickness') AND a.end_date IS NOT NULL AND s.is_active AND ${REAL_STAFF}`,
});

const CHILD_FACTS = [F.room, { key: 'key_person', label: 'has a key person', type: 'yesno' }];
const childCols = `${roomName} AS room, ${yn('c.key_person_id IS NOT NULL')} AS key_person`;
date('child_starts', {
  group: 'children', subject: 'child', label: 'a child starts', facts: CHILD_FACTS,
  sql: () => `SELECT c.id, 'start:' || c.id || ':' || c.start_date AS okey, c.start_date::date AS day, (c.leave_date IS NULL OR c.leave_date > c.start_date) AS live, ${childCols}
    FROM children c ${ROOM} c.room_id WHERE c.start_date IS NOT NULL AND ${REAL_CHILD}`,
});
date('child_leaves', {
  group: 'children', subject: 'child', near: 'a child’s last day', label: 'a child’s last day comes round', days: 21, facts: CHILD_FACTS,
  sql: () => `SELECT c.id, 'leave:' || c.id || ':' || c.leave_date AS okey, c.leave_date::date AS day, true AS live, ${childCols}
    FROM children c ${ROOM} c.room_id WHERE c.leave_date IS NOT NULL AND ${REAL_CHILD}`,
});
date('child_birthday', {
  group: 'children', subject: 'child', near: 'a child’s birthday', label: 'it is a child’s birthday', days: 1, facts: [F.room, { key: 'age', label: 'age', type: 'number' }],
  sql: () => `SELECT c.id, 'birthday:' || c.id || ':' || (c.date_of_birth + make_interval(years => y))::date AS okey, (c.date_of_birth + make_interval(years => y))::date AS day, c.is_active AS live, ${roomName} AS room, y AS age
    FROM children c ${ROOM} c.room_id CROSS JOIN generate_series(1, 12) y WHERE c.date_of_birth IS NOT NULL AND c.is_active AND ${REAL_CHILD}`,
});
date('child_age', {
  group: 'children', subject: 'child', label: 'a child reaches an age', days: 0, dir: 'after', facts: CHILD_FACTS,
  params: [{ key: 'months', label: 'Age in months', type: 'number', min: 1, max: 72, value: 24 }],
  sql: (p, arg) => `SELECT c.id, 'age:' || ${arg(p.months)}::int || ':' || c.id || ':' || c.date_of_birth AS okey, (c.date_of_birth + make_interval(months => ${arg(p.months)}::int))::date AS day, c.is_active AS live, ${childCols}
    FROM children c ${ROOM} c.room_id WHERE c.date_of_birth IS NOT NULL AND c.is_active AND ${REAL_CHILD}`,
});
date('two_year_check', {
  group: 'children', subject: 'child', label: 'a two-year check is due (30 months old)', days: 42, still: 'the check has not been shared with the family', facts: CHILD_FACTS,
  sql: () => `SELECT c.id, 'two-year:' || c.id || ':' || c.date_of_birth AS okey, (c.date_of_birth + interval '30 months')::date AS day,
      (c.is_active AND NOT EXISTS (SELECT 1 FROM reports rp WHERE rp.child_id = c.id AND rp.report_type = 'two_year_check' AND (rp.sent_at IS NOT NULL OR rp.shared_with_parents OR rp.status IN ('sent', 'complete', 'completed')))) AS live, ${childCols}
    FROM children c ${ROOM} c.room_id WHERE c.date_of_birth IS NOT NULL AND ${REAL_CHILD}`,
});
date('funding_code', {
  group: 'children', subject: 'child', label: 'a funding code needs confirming again', days: 28, still: 'the code has not been confirmed', facts: CHILD_FACTS,
  sql: () => `SELECT c.id, 'code:' || c.id || ':' || COALESCE(c.eligibility_code_expiry, c.thirty_hour_code_expiry) AS okey, COALESCE(c.eligibility_code_expiry, c.thirty_hour_code_expiry)::date AS day, c.is_active AS live, ${childCols}
    FROM children c ${ROOM} c.room_id WHERE COALESCE(c.eligibility_code_expiry, c.thirty_hour_code_expiry) IS NOT NULL AND ${REAL_CHILD}`,
});

date('unpaid_bill', {
  group: 'money', subject: 'child', near: 'a bill was due, if it is still unpaid', label: 'a bill is past its due date and still unpaid', days: 7, dir: 'after', still: 'the bill is still unpaid', private: 'managers',
  facts: [{ key: 'amount', label: 'pounds still to pay', type: 'number' }, { key: 'bill', label: 'bill number', type: 'text' }, { key: 'direct_debit', label: 'a Direct Debit is on its way', type: 'yesno' }],
  sql: () => {
    const owed = require('../invoice-outstanding').outstandingSql('i', process.env.PG_SCHEMA || 'ladn');
    return `SELECT i.child_id AS id, 'bill:' || i.id AS okey, COALESCE(i.due_on, i.issued_on)::date AS day,
      (${owed} > 0 AND i.status IN ('sent', 'overdue', 'partial', 'unpaid', 'issued')) AS live, round(GREATEST(${owed}, 0) / 100.0, 2)::text AS amount,
      COALESCE(i.invoice_number, i.reference, i.id::text) AS bill,
      ${yn(`EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id = i.id AND p.status IN ('pending', 'submitted', 'pending_submission', 'confirmed'))`)} AS direct_debit
    FROM invoices i JOIN children c ON c.id = i.child_id
    WHERE i.credit_note_for_id IS NULL AND i.status IN ('sent', 'overdue', 'partial', 'unpaid', 'issued', 'paid') AND COALESCE(i.due_on, i.issued_on) IS NOT NULL AND ${REAL_CHILD}`;
  },
});
date('viewing', {
  group: 'families', subject: 'viewing', near: 'a family’s visit', label: 'a family has been to look round', days: 1, dir: 'after', still: 'the family is still deciding',
  facts: [{ key: 'came', label: 'marked as attended', type: 'yesno' }, { key: 'has_email', label: 'we have their email', type: 'yesno' }],
  sql: () => `SELECT v.id, 'viewing:' || v.id || ':' || v.slot_date AS okey, v.slot_date::date AS day,
      (v.status IN ('confirmed', 'attended', 'completed') AND CASE WHEN e.id IS NOT NULL THEN COALESCE(e.stage, 'new') IN ('new', 'tour_booked', 'tour_done') ELSE COALESCE(w.status, 'waiting') IN ('waiting', 'viewing') END) AS live,
      ${yn(`v.status IN ('attended', 'completed')`)} AS came, ${yn(`COALESCE(e.parent_email, w.parent_email, '') LIKE '%_@_%'`)} AS has_email
    FROM viewings v LEFT JOIN enquiries e ON v.family_type IN ('enquiry', 'enquiries') AND e.id = v.family_id
      LEFT JOIN waiting_list w ON v.family_type IN ('waiting_list', 'waiting', 'waitlist') AND w.id = v.family_id
    WHERE v.slot_date IS NOT NULL AND COALESCE(v.status, '') NOT IN ('cancelled', 'declined', 'no_show')`,   // a visit that never happened starts nothing, and is not in a dry run either
});

date('policy_review', {
  group: 'setting', subject: 'policy', label: 'a policy is due its review', days: 30, still: 'the review date has not moved',
  facts: [{ key: 'what', label: 'the policy', type: 'text' }],
  sql: () => `SELECT p.id, 'policy:' || p.id || ':' || p.review_due AS okey, p.review_due::date AS day, true AS live, p.title AS what FROM policies p WHERE p.is_active AND p.review_due IS NOT NULL`,
});
date('risk_review', {
  group: 'setting', subject: 'risk assessment', label: 'a risk assessment is due its review', days: 21, still: 'the review date has not moved',
  facts: [{ key: 'what', label: 'the risk assessment', type: 'text' }],
  sql: () => `SELECT ra.id, 'risk:' || ra.id || ':' || ra.review_date AS okey, ra.review_date::date AS day, COALESCE(ra.status, '') NOT IN ('archived', 'superseded') AS live, ra.title AS what
    FROM risk_assessments ra WHERE ra.review_date IS NOT NULL AND ra.outing_id IS NULL`,
});
date('fire_drill', {
  group: 'setting', subject: 'fire drill', label: 'the next fire drill is due', days: 7, still: 'no drill has been recorded since',
  facts: [{ key: 'last_drill', label: 'the last drill', type: 'text' }],
  sql: () => `SELECT d.id, 'drill:' || d.id AS okey, COALESCE(d.next_drill_due, (d.drill_date + interval '3 months')::date)::date AS day,
      NOT EXISTS (SELECT 1 FROM fire_drills n WHERE n.drill_date > d.drill_date) AS live, to_char(d.drill_date, 'FMDD FMMonth YYYY') AS last_drill
    FROM fire_drills d WHERE d.drill_date IS NOT NULL`,
});
date('headcount', {
  group: 'money', subject: 'funding term', near: 'the funding headcount date', label: 'the funding headcount date comes round', days: 14,
  facts: [{ key: 'term', label: 'the term', type: 'text' }],
  sql: () => `SELECT t.id, 'headcount:' || t.id || ':' || t.funding_eligible_date AS okey, t.funding_eligible_date::date AS day, NOT COALESCE(t.is_archived, false) AS live, t.name AS term
    FROM funding_terms t WHERE t.funding_eligible_date IS NOT NULL`,
});
date('term', {
  group: 'setting', subject: 'funding term', label: 'a term starts or ends', days: 14, facts: [{ key: 'term', label: 'the term', type: 'text' }],
  params: [{ key: 'which', label: 'Which end of it', type: 'one', options: [{ value: 'start', label: 'Starts' }, { value: 'end', label: 'Ends' }], value: 'start' }],
  sql: (p) => { const col = p.which === 'end' ? 'end_date' : 'start_date';
    return `SELECT t.id, 'term-${p.which === 'end' ? 'end' : 'start'}:' || t.id || ':' || t.${col} AS okey, t.${col}::date AS day, NOT COALESCE(t.is_archived, false) AS live, t.name AS term FROM funding_terms t WHERE t.${col} IS NOT NULL`; },
});

// ═══ Something happens in Wren ══════════════════════════════════════════════
event('enquiry', {
  group: 'families', subject: 'enquiry', label: 'a new enquiry comes in', still: 'nobody has replied',
  facts: [{ key: 'room', label: 'room they want', type: 'text' }, { key: 'source', label: 'where it came from', type: 'text' }, { key: 'has_email', label: 'we have their email', type: 'yesno' }],
  sql: () => `SELECT e.id, 'enquiry:' || e.id AS okey, e.created_at::timestamptz AS at, (e.replied_at IS NULL AND e.last_contact_at IS NULL AND COALESCE(e.status, 'new') <> 'lost' AND COALESCE(e.stage, 'new') = 'new') AS live,
      COALESCE(e.preferred_room, e.room_needed, '') AS room, COALESCE(e.source, '') AS source, ${yn(`COALESCE(e.parent_email, '') LIKE '%_@_%'`)} AS has_email FROM enquiries e`,
});
event('waiting_list', {
  group: 'families', subject: 'waiting list entry', label: 'a family joins the waiting list', still: 'they are still waiting',
  facts: [{ key: 'room', label: 'room they want', type: 'text' }, { key: 'has_email', label: 'we have their email', type: 'yesno' }],
  sql: () => `SELECT w.id, 'waiting:' || w.id AS okey, w.created_at::timestamptz AS at, (w.status IN ('waiting', 'viewing') AND w.archived_at IS NULL AND w.merged_into_id IS NULL) AS live,
      COALESCE(w.room_needed, '') AS room, ${yn(`COALESCE(w.parent_email, '') LIKE '%_@_%'`)} AS has_email FROM waiting_list w`,
});
event('absence', {
  group: 'staff', subject: 'staff', label: 'somebody asks for time off or calls in', still: 'nobody has decided yet', private: 'managers',
  facts: [F.name, { key: 'kind', label: 'what kind', type: 'choice', options: ['holiday', 'sick', 'unpaid', 'toil', 'other'] }, { key: 'length', label: 'days off', type: 'number' }, { key: 'notice', label: 'days’ notice', type: 'number' }, { key: 'first_day', label: 'first day off', type: 'text' }],
  sql: () => `SELECT a.staff_id AS id, 'absence:' || a.id AS okey, a.created_at::timestamptz AS at, (a.status = 'pending') AS live, (a.status NOT IN ('cancelled', 'declined', 'rejected')) AS starts, ${STAFF_NAME} AS name,
      CASE WHEN a.absence_type IN ('holiday', 'sick', 'unpaid', 'toil') THEN a.absence_type ELSE 'other' END AS kind,
      COALESCE(a.days_count, a.duration_days, a.end_date - a.start_date + 1)::text AS length, (a.start_date - a.created_at::date) AS notice, to_char(a.start_date, 'FMDD FMMonth') AS first_day
    FROM absence_requests a JOIN staff s ON s.id = a.staff_id WHERE a.start_date IS NOT NULL AND ${REAL_STAFF}`,
});
event('accident', {
  group: 'children', subject: 'child', label: 'an accident or incident is recorded', still: 'the parent has not signed',
  facts: [F.room, { key: 'signed', label: 'the parent has signed', type: 'yesno' }, { key: 'reviewed', label: 'a manager has checked it', type: 'yesno' }, { key: 'hospital', label: 'went to hospital', type: 'yesno' }, { key: 'follow_up', label: 'marked for follow-up', type: 'yesno' }],
  sql: () => `SELECT i.child_id AS id, 'accident:' || i.id AS okey, i.created_at::timestamptz AS at, (i.parent_signed_at IS NULL) AS live, true AS starts, ${roomName} AS room,
      ${yn('i.parent_signed_at IS NOT NULL')} AS signed, ${yn('i.manager_reviewed')} AS reviewed, ${yn('i.hospital_transfer')} AS hospital, ${yn('i.follow_up_required')} AS follow_up
    FROM incidents i JOIN children c ON c.id = i.child_id ${ROOM} c.room_id WHERE ${REAL_CHILD} AND i.eylog_ref IS NULL`,
});
event('form_asked', {
  group: 'families', subject: 'child', label: 'a form is waiting for a parent to sign', still: 'it has not been signed',
  facts: [{ key: 'what', label: 'which form', type: 'text' }],
  sql: () => `SELECT f.child_id AS id, 'ask:' || f.id AS okey, f.first_seen_at::timestamptz AS at, (f.superseded_at IS NULL AND NOT EXISTS (SELECT 1 FROM parent_form_signatures g WHERE g.request_id = f.id)) AS live,
      replace(COALESCE(f.form_kind, 'form'), '_', ' ') AS what FROM parent_form_requests f JOIN children c ON c.id = f.child_id WHERE c.is_active AND ${REAL_CHILD}`,
});
event('form_signed', {
  group: 'families', subject: 'child', label: 'a parent signs a form',
  facts: [{ key: 'what', label: 'which form', type: 'text' }],
  sql: () => `SELECT g.child_id AS id, 'signed:' || g.id AS okey, g.signed_at::timestamptz AS at, true AS live, replace(COALESCE(g.form_kind, 'form'), '_', ' ') AS what
    FROM parent_form_signatures g JOIN children c ON c.id = g.child_id WHERE ${REAL_CHILD}`,
});
event('custom_form', {
  group: 'setting', subject: 'form', label: 'one of your own forms is filled in', params: [{ key: 'module_id', label: 'Which form', type: 'form' }], facts: [], ownFacts: true,
  sql: (p, arg) => `SELECT mr.id::int AS id, 'form:' || mr.id AS okey, mr.submitted_at AS at, true AS live, m.name AS form, mr.data AS _data
    FROM module_records mr JOIN modules m ON m.id = mr.module_id WHERE NOT mr.is_deleted AND mr.module_id = ${arg(p.module_id)}::int`,
});

const GROUPS = [['staff', 'The team'], ['children', 'Children'], ['families', 'Families'], ['money', 'Money'], ['setting', 'The nursery']].map(([key, label]) => ({ key, label }));

/** Rows from one source. f: {id} | {from,to} | {since,until}. Throws { notHere:true } when this setting has no such table. */
async function fetch(db, key, params, f) {
  const s = S[key];
  if (!s) throw Object.assign(new Error('That start no longer exists.'), { notHere: true });
  const p = Object.assign(Object.fromEntries(s.params.filter((x) => x.value !== undefined).map((x) => [x.key, x.value])), params || {});
  try {
    let rows;
    if (s.fetch) rows = await s.fetch(db, p, f);
    else {
      const args = []; const seen = new Map();
      const arg = (v) => { if (!seen.has(v)) { args.push(v); seen.set(v, '$' + args.length); } return seen.get(v); };
      rows = await run(db, s.sql(p, arg), args, f);
    }
    if (s.ownFacts) for (const r of rows) { Object.assign(r, formFacts(r._data)); delete r._data; }
    return rows;
  } catch (e) {
    if (missing(e)) throw Object.assign(new Error('This part of Wren is not set up here.'), { notHere: true });
    throw e;
  }
}
/** The answers on a custom form, as facts: short plain values only, never a signature or a file. */
function formFacts(data) {
  const out = {};
  for (const [k, v] of Object.entries(data && typeof data === 'object' ? data : {})) {
    if (!/^[a-z0-9_]{1,40}$/i.test(k) || ['id', 'okey', 'at', 'day', 'live'].includes(k)) continue;
    if (typeof v === 'boolean') out[k] = v ? 'yes' : 'no';
    else if (typeof v === 'number') out[k] = v;
    else if (typeof v === 'string' && v.length <= 200 && !v.startsWith('data:')) out[k] = v;
  }
  return out;
}

const _here = new Map();   // schema|key → bool, for the picker
async function isHere(db, key) {
  const k = (process.env.PG_SCHEMA || 'ladn') + '|' + key;
  if (!_here.has(k)) {
    try { await fetch(db, key, { module_id: 0 }, { id: -1 }); _here.set(k, true); }
    catch (e) { if (!e.notHere) return true; _here.set(k, false); }
  }
  return _here.get(k);
}

/** How a subject is written in a title or the log. Children, families and enquiries by number only. */
function who(source, row) {
  const s = S[source] || {};
  if (s.subject === 'staff') return (row.name || '').trim() || 'staff ' + row.id;
  if (['policy', 'risk assessment'].includes(s.subject)) return row.what || `${s.subject} ${row.id}`;
  if (s.subject === 'funding term') return row.term || 'term ' + row.id;
  if (s.subject === 'form') return `${row.form || 'form'} ${row.id}`;
  return s.subject ? `${s.subject} ${row.id}` : '';
}

module.exports = { SOURCES: S, GROUPS, fetch, isHere, who, localDay, missing };
