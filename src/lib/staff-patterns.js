'use strict';
const closures = require('./closures');

const LATE_GRACE_MIN = 5;
const C = require('./chance');
const AP = require('./absence-picture');   // 24 Dec 2026: spells, season, rooms, chats, review points
const { binomTail, poissonTail, oneIn } = C;

const DAY = 86400000;
// Words that take an absence out of every count, whatever type it was entered as. 24 Dec 2026: appointments, bereavement and the
// rest of family leave joined the list. Wide on purpose: leaving one too many out is the kinder mistake.
const PROTECTED_RE = 'pregnan|disab|dependant|antenatal|ante-natal|maternity|paternity|parental|adoption|miscarr|fertility|ivf|reasonable adjustment|appointment|bereave|funeral|compassion';

// ── small helpers ───────────────────────────────────────────────────────────────────────────────
const ymd = d => d.toISOString().slice(0, 10);
const addDays = (s, n) => ymd(new Date(Date.parse(s + 'T00:00:00Z') + n * DAY));
const isoDow = s => { const d = new Date(s + 'T00:00:00Z').getUTCDay(); return d === 0 ? 7 : d; }; // 1=Mon..7=Sun
const toMin = t => { if (!t) return null; const m = /^(\d{1,2}):(\d{2})/.exec(String(t)); return m ? (+m[1]) * 60 + (+m[2]) : null; };
const londonToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
const round1 = x => Math.round(x * 10) / 10;
function category(typ) {
  const t = String(typ || '').toLowerCase().trim();
  if (/sick|self-isolat|illness|unwell/.test(t)) return 'sick';
  if (/dependant|antenatal|ante-natal|maternity|paternity|parental|adoption|pregnan|disab|appointment|medical/.test(t)) return 'protected';
  if (/compassion|bereave/.test(t)) return 'compassionate';
  if (t === 'family') return 'family';
  if (t === 'other') return 'other';
  return 'planned';   // holiday, annual leave, TOIL, training, public holiday, unpaid …
}

// ── data ────────────────────────────────────────────────────────────────────────────────────────
async function loadData(db, today) {
  const from12m = addDays(today, -365), from26 = addDays(today, -182);

  const { rows: staff } = await db.query(
    `SELECT id, first_name, last_name, role FROM staff
      WHERE is_active = true AND COALESCE(is_demo, false) = false ORDER BY first_name, last_name`);
  const ids = staff.map(s => s.id);
  if (!ids.length) return { staff: [], ids };

  const q = async (sql, params) => { try { return (await db.query(sql, params)).rows; } catch (e) { return { error: e.message }; } };

  const attendance = await q(
    `SELECT staff_id, shift_date::text AS d,
            to_char(MIN(clock_in_time)  AT TIME ZONE 'Europe/London', 'HH24:MI') AS cin,
            to_char(MAX(clock_out_time) AT TIME ZONE 'Europe/London', 'HH24:MI') AS cout
       FROM staff_shifts
      WHERE staff_id = ANY($1::int[]) AND shift_date BETWEEN $2::date AND $3::date AND clock_in_time IS NOT NULL
      GROUP BY staff_id, shift_date`, [ids, from12m, today]);
  const rota = await q(
    `SELECT staff_id, shift_date::text AS d, to_char(MIN(planned_start), 'HH24:MI') AS ps, to_char(MAX(planned_end), 'HH24:MI') AS pe
       FROM rota_shifts
      WHERE staff_id = ANY($1::int[]) AND shift_date BETWEEN $2::date AND $3::date
        AND NOT COALESCE(is_absent, false) AND NOT COALESCE(is_open, false) AND NOT COALESCE(is_meeting, false)
        AND planned_start IS NOT NULL
      GROUP BY staff_id, shift_date`, [ids, from12m, today]);
  const patterns = await q(
    `SELECT staff_id, day_of_week, to_char(shift_start, 'HH24:MI') AS ps, to_char(shift_end, 'HH24:MI') AS pe,
            COALESCE(is_off, false) AS is_off, effective_from::text AS ef, effective_to::text AS et
       FROM staff_work_patterns WHERE staff_id = ANY($1::int[])`, [ids]);
  // Absences from both stores. The free text is only tested here, in SQL; it never leaves the database.
  const absences = await q(
    `SELECT 'hr_absences' AS src, a.id, a.staff_id, a.start_date::text AS sd, a.end_date::text AS ed, a.absence_type AS typ,
            (COALESCE(a.reason, '') ~* $4) AS kw_protected, p.reason AS marked, 'ok' AS st
       FROM hr_absences a LEFT JOIN staff_absence_protected p ON p.source = 'hr_absences' AND p.absence_id = a.id AND p.cleared_at IS NULL
      WHERE a.staff_id = ANY($1::int[]) AND a.end_date >= $2::date AND a.start_date <= $3::date
     UNION ALL
     SELECT 'absence_requests', r.id, r.staff_id, r.start_date::text, COALESCE(r.end_date, r.start_date)::text,
            COALESCE(NULLIF(r.absence_type, ''), r.request_type),
            ((COALESCE(r.notes, '') || ' ' || COALESCE(r.report_note, '')) ~* $4), p.reason,
            CASE WHEN COALESCE(r.status, '') IN ('rejected', 'declined', 'refused') THEN 'refused'
                 WHEN COALESCE(r.status, '') IN ('cancelled', 'withdrawn') THEN 'cancelled' ELSE 'ok' END
       FROM absence_requests r LEFT JOIN staff_absence_protected p ON p.source = 'absence_requests' AND p.absence_id = r.id AND p.cleared_at IS NULL
      WHERE r.staff_id = ANY($1::int[]) AND COALESCE(r.end_date, r.start_date) >= $2::date AND r.start_date <= $3::date`,
    [ids, from12m, addDays(today, 60), PROTECTED_RE]);
  const terms = await q(`SELECT start_date::text AS s, end_date::text AS e FROM school_terms WHERE end_date >= $1::date AND start_date <= $2::date`, [from12m, today]);
  const rotaChanges = await q(
    `SELECT staff_id, shift_date::text AS d, created_at FROM rota_changes WHERE staff_id = ANY($1::int[]) AND shift_date BETWEEN $2::date AND $3::date`,
    [ids, from12m, today]);
  const obs = await q(
    `SELECT staff_id,
            COUNT(*) FILTER (WHERE created_at >= $2::date)                                         AS n_recent,
            COUNT(*) FILTER (WHERE created_at >= $3::date AND created_at < $2::date)               AS n_usual,
            AVG(length(COALESCE(observation_text, ''))) FILTER (WHERE created_at >= $2::date)       AS len_recent,
            AVG(length(COALESCE(observation_text, ''))) FILTER (WHERE created_at >= $3::date AND created_at < $2::date) AS len_usual,
            AVG(CASE WHEN COALESCE(next_steps, '') <> '' THEN 1 ELSE 0 END) FILTER (WHERE created_at >= $2::date) AS ns_recent,
            AVG(CASE WHEN COALESCE(next_steps, '') <> '' THEN 1 ELSE 0 END) FILTER (WHERE created_at >= $3::date AND created_at < $2::date) AS ns_usual,
            AVG(CASE WHEN COALESCE(array_length(linked_framework_ids, 1), 0) > 0 THEN 1 ELSE 0 END) FILTER (WHERE created_at >= $2::date) AS fw_recent,
            AVG(CASE WHEN COALESCE(array_length(linked_framework_ids, 1), 0) > 0 THEN 1 ELSE 0 END) FILTER (WHERE created_at >= $3::date AND created_at < $2::date) AS fw_usual,
            COUNT(*) FILTER (WHERE created_at >= $2::date AND review_status = 'returned')           AS returned_recent
       FROM observations
      WHERE staff_id = ANY($1::int[]) AND deleted_at IS NULL AND created_at >= $3::date
      GROUP BY staff_id`, [ids, addDays(today, -28), from26]);
  const sup = await q(
    `SELECT s.staff_id,
            MAX(COALESCE(s.conducted_date, s.scheduled_date)) FILTER (
              WHERE s.status IN ('completed', 'signed', 'done', 'closed', 'finalised', 'finalized') OR s.finalized_at IS NOT NULL)::text AS last_done,
            MIN(s.scheduled_date) FILTER (WHERE s.status IN ('scheduled', 'in_review', 'draft') AND s.scheduled_date >= CURRENT_DATE - 31)::text AS next_planned
       FROM supervisions s WHERE s.staff_id = ANY($1::int[]) GROUP BY s.staff_id`, [ids]);
  const supEvery = await q(`SELECT staff_id, every_months FROM supervision_cycle_overrides WHERE staff_id = ANY($1::int[])`, [ids]);
  const supSetting = await q(`SELECT value FROM settings WHERE key = 'supervision_cycle_months'`, []);
  // Out of date = red on the Training tab (src/lib/training-matrix.js, task 726). The two lists used to be added together, so
  // a course renewed on one of them still counted as out of date on the other.
  const training = await (async () => {
    try {
      const { courses, staff: grid } = await require('./training-matrix').computeTrainingMatrix(db, { includeInactive: true });
      const keys = courses.filter(c => c.mandatory !== false).map(c => c.key);
      return grid.filter(p => ids.includes(Number(p.staff_id)))
        .map(p => ({ staff_id: p.staff_id, n: keys.filter(k => p.cells[k].status === 'overdue').length })).filter(p => p.n);
    } catch (e) { return { error: e.message }; }
  })();
  const agenda = await q(
    `SELECT staff_id, COUNT(*)::int AS n, MAX(created_at) AS last FROM supervision_agenda_points
      WHERE staff_id = ANY($1::int[]) AND withdrawn_at IS NULL AND used_at IS NULL GROUP BY staff_id`, [ids]);
  const closed = await closures.loadClosures(db, from12m, addDays(today, 60));

  const errors = {};
  const arr = (name, v) => { if (v && v.error) { errors[name] = v.error; return []; } return v; };
  return {
    staff, ids, from12m, closed, errors,
    attendance: arr('attendance', attendance), rota: arr('rota', rota), patterns: arr('patterns', patterns),
    absences: arr('absences', absences), terms: arr('terms', terms), rotaChanges: arr('rota_changes', rotaChanges),
    obs: arr('observations', obs), sup: arr('supervisions', sup), supEvery: arr('supervision_cycle', supEvery),
    supMonths: Number((arr('settings', supSetting)[0] || {}).value) || 2,
    training: arr('training', training), agenda: arr('agenda', agenda),
  };
}

// ── per person ──────────────────────────────────────────────────────────────────────────────────
function plannedFor(D, staffId, d) {
  const r = D.rotaBy.get(`${staffId}|${d}`);
  if (r) return { ps: toMin(r.ps), pe: toMin(r.pe), from: 'rota' };
  const dow0 = isoDow(d) - 1;   // staff_work_patterns: 0 = Monday
  const p = (D.patBy.get(staffId) || []).find(x => x.day_of_week === dow0 && (!x.ef || x.ef <= d) && (!x.et || x.et >= d));
  if (p && !p.is_off && p.ps) return { ps: toMin(p.ps), pe: toMin(p.pe), from: 'pattern' };
  return null;
}

/** Weekdays this person usually works (0..4 → weight). Their current pattern, else where their clock-ins fall, else even. */
function weekdayWeights(D, staffId, attendance) {
  const pat = (D.patBy.get(staffId) || []).filter(p => !p.et || p.et >= D.today);
  const on = [0, 1, 2, 3, 4].map(w => pat.some(p => p.day_of_week === w && !p.is_off && p.ps) ? 1 : 0);
  if (on.some(Boolean) && pat.length) return { w: on.map(x => x / on.reduce((a, b) => a + b, 0)), from: 'pattern' };
  const c = [0, 0, 0, 0, 0];
  attendance.forEach(a => { const k = isoDow(a.d) - 1; if (k < 5) c[k]++; });
  const n = c.reduce((a, b) => a + b, 0);
  if (n >= 20) return { w: c.map(x => x / n), from: 'clock-ins' };
  return { w: [0.2, 0.2, 0.2, 0.2, 0.2], from: 'even' };
}

function analysePerson(D, s) {
  const today = D.today, d28 = addDays(today, -28), d84 = addDays(today, -84), d182 = addDays(today, -182);
  const facts = [], flags = [], context = [];
  const att = D.attBy.get(s.id) || [];
  const weights = weekdayWeights(D, s.id, att);
  const works = w => weights.w[w] > 0;

  // ── unplanned absence days (by day, both stores merged) ──
  const abs = (D.absBy.get(s.id) || []);
  const unplanned = new Map();   // date → category
  const planned = new Set(), refused = new Set();
  let leftOutProtected = 0, leftOutCompassionate = 0;
  for (const a of abs) {
    const cat = a.marked ? 'protected' : (['sick', 'family', 'other'].includes(category(a.typ)) && a.kw_protected ? 'protected' : category(a.typ));
    const isUnplanned = ['sick', 'family', 'other'].includes(cat);
    if (a.st === 'cancelled') continue;
    if (a.st === 'refused') { if (cat === 'planned') eachDay(a.sd, a.ed, d => refused.add(d)); continue; }
    if (cat === 'protected') { leftOutProtected++; continue; }
    if (cat === 'compassionate') { leftOutCompassionate++; continue; }
    eachDay(a.sd, a.ed, d => {
      if (d > today || d < D.from12m) return;
      if (isoDow(d) > 5 || D.closed.has(d)) return;
      if (isUnplanned) { if (!unplanned.has(d)) unplanned.set(d, cat); } else planned.add(d);
    });
  }
  const unDays = [...unplanned.keys()].sort();
  const catCount = {}; unDays.forEach(d => { const c = unplanned.get(d); catCount[c] = (catCount[c] || 0) + 1; });
  const catText = Object.entries(catCount).map(([c, n]) => `${c} ${n}`).join(', ');
  const daysWord = Object.keys(catCount).length === 1 && catCount.sick ? 'sick days' : 'unplanned days off';

  // spells: runs of unplanned days with nothing but weekends/closures/their non-working days between
  const spells = [];
  for (const d of unDays) {
    const last = spells[spells.length - 1];
    if (last && nextWorkingDay(D, works, last.end) === d) { last.end = d; last.len++; last.days.push(d); }
    else spells.push({ start: d, end: d, len: 1, days: [d] });
  }
  const spells52 = spells.filter(x => x.end >= D.from12m);
  const S = spells52.length, Dd = unDays.length;

  const un4 = unDays.filter(d => d >= d28).length, un12 = unDays.filter(d => d >= d84).length;
  if (Dd) facts.push(`Unplanned absence: ${un4} day${un4 === 1 ? '' : 's'} in the last 4 weeks, ${un12} in 12 weeks, ${Dd} in 12 months (${catText}); ${S} spell${S === 1 ? '' : 's'}.`);

  // ── lateness and leaving early ──
  const late = { r: [0, 0], w12: [0, 0], u: [0, 0] }, early = { r: [0, 0], w12: [0, 0], u: [0, 0] };
  let plannedFrom = new Set();
  for (const a of att) {
    if (a.d < d182) continue;
    if (unplanned.has(a.d) || planned.has(a.d)) continue;   // a part day off is not "late"
    const p = plannedFor(D, s.id, a.d); if (!p) continue;
    plannedFrom.add(p.from);
    const cin = toMin(a.cin), cout = toMin(a.cout);
    const bucket = a.d >= d28 ? 'r' : 'u';
    const isLate = p.ps != null && cin != null && cin > p.ps + LATE_GRACE_MIN;
    const isEarly = p.pe != null && cout != null && cout < p.pe - LATE_GRACE_MIN;
    if (p.ps != null && cin != null) { late[bucket][1]++; if (isLate) late[bucket][0]++; if (a.d >= d84) { late.w12[1]++; if (isLate) late.w12[0]++; } }
    if (p.pe != null && cout != null) { early[bucket][1]++; if (isEarly) early[bucket][0]++; if (a.d >= d84) { early.w12[1]++; if (isEarly) early.w12[0]++; } }
  }
  const rate = x => x[1] ? x[0] / x[1] : 0;
  const change = (o, key, word) => {
    const rN = o.r[1], rk = o.r[0], uR = rate(o.u);
    if (rN) facts.push(`${word[0].toUpperCase() + word.slice(1)} ${rk} of the last ${rN} shifts (4 weeks); ${o.w12[0]} of ${o.w12[1]} in 12 weeks; usually ${o.u[1] ? `${Math.round(uR * 10)} in 10` : 'no earlier shifts to compare'}.`);
    if (rN >= 5 && rk >= 3 && rate(o.r) >= Math.max(2 * uR, uR + 0.2) && o.u[1] >= 10) {
      const usual = uR * rN;
      const usualText = usual < 0.5 ? 'usually none' : usual < 1.5 ? `usually 0 to 1 in ${rN}` : `usually about ${Math.round(usual)} in ${rN}`;
      flags.push({ key, label: `${word} ${rk} of the last ${rN} shifts (${usualText})`, area: key });
    }
  };
  change(late, 'late', 'late');
  change(early, 'early', 'left early');

  // ── absence: the spells, and what each one sat next to. The tests are in absence-picture.js, run once every
  //    person has been read, because illness going round and the false-alarm control need the whole team. ──
  // next to a break: weekend, bank holiday / INSET / closure, their own leave, half term, or a day they don't work
  const isBreak = d => { const w = isoDow(d); if (w > 5) return 'weekend'; if (D.closed.has(d)) return 'bank holiday or closure';
    if (planned.has(d)) return 'their leave'; if (!works(w - 1)) return 'a day they don\'t work'; if (D.schoolHoliday(d)) return 'half term or school holiday'; return null; };
  const adjacentKinds = sp => { const k = []; const b = isBreak(addDays(sp.start, -1)), a = isBreak(addDays(sp.end, 1)); if (b) k.push(b); if (a && a !== b) k.push(a); return k; };
  const workDays = [];
  if (spells52.length) for (let d = D.from12m; d <= today; d = addDays(d, 1)) { const w = isoDow(d); if (w <= 5 && !D.closed.has(d) && works(w - 1)) workDays.push(d); }
  const placement = new Map();   // spell length → of every place a spell this long could have started, the share touching a break
  for (const sp of spells52) {
    sp.sick = sp.days.every(d => unplanned.get(d) === 'sick');
    sp.next_to = adjacentKinds(sp);
    if (!placement.has(sp.len)) {
      let hit = 0;
      for (const st of workDays) { let end = st; for (let i = 1; i < sp.len; i++) end = nextWorkingDay(D, works, end) || end;
        if (isBreak(addDays(st, -1)) || isBreak(addDays(end, 1))) hit++; }
      placement.set(sp.len, workDays.length ? hit / workDays.length : 0.4);
    }
    sp.placement = placement.get(sp.len);
  }
  const changed = new Set((D.rcBy.get(s.id) || []).filter(r => r.d >= D.from12m).map(r => r.d));
  const abs12 = { spells: spells52, weights, refused, special: new Set([...changed, ...refused]), work_days: Math.max(1, workDaysCount(D, works, D.from12m, today)),
    left_out_protected: leftOutProtected, left_out_compassionate: leftOutCompassionate };

  // ── observations: output and quality, against their own usual ──
  const o = D.obsBy.get(s.id);
  if (o) {
    const nr = Number(o.n_recent) || 0, nu = Number(o.n_usual) || 0;
    const usualPer4 = nu / 22 * 4;
    if (nr || nu) facts.push(`Observations: ${nr} in the last 4 weeks; usually about ${Math.round(usualPer4)} in 4 weeks.`);
    // Only when they were actually at work: fewer than 5 clock-ins in 4 weeks (leave, illness, stale data) says nothing.
    const atWork4 = att.filter(a => a.d >= d28).length, hadClock = att.some(a => a.d >= d182);
    const present = !hadClock || atWork4 >= 5;
    if (present && usualPer4 >= 6 && nr <= 0.5 * usualPer4) flags.push({ key: 'obs_down', area: 'observations',
      label: `${nr} observation${nr === 1 ? "" : "s"} in the last 4 weeks (usually about ${Math.round(usualPer4)})` });
    if (present && nr >= 3 && nu >= 8) {
      const fell = (a, b) => b > 0 && a != null && Number(a) <= 0.7 * Number(b);
      const drops = [];
      if (fell(o.len_recent, o.len_usual)) drops.push(`shorter write-ups (about ${Math.round(o.len_recent)} characters, usually ${Math.round(o.len_usual)})`);
      if (fell(o.ns_recent, o.ns_usual)) drops.push(`fewer with next steps (${Math.round(o.ns_recent * 100)}%, usually ${Math.round(o.ns_usual * 100)}%)`);
      if (fell(o.fw_recent, o.fw_usual)) drops.push(`fewer linked to the framework (${Math.round(o.fw_recent * 100)}%, usually ${Math.round(o.fw_usual * 100)}%)`);
      if (drops.length >= 2) flags.push({ key: 'obs_quality', area: 'observations', label: `observations changing: ${drops.join('; ')}` });
      else if (drops.length) context.push(`Observations: ${drops[0]}.`);
      if (Number(o.returned_recent) >= 2) context.push(`${o.returned_recent} observations sent back for changes in the last 4 weeks.`);
    }
  }

  // ── supervision and training (context; listed with a person, not a reason to list them) ──
  const sp = D.supBy.get(s.id) || {};
  const every = (D.supEveryBy.get(s.id) || D.supMonths);
  const due = sp.last_done ? addMonths(sp.last_done, every) : null;
  const supOverdue = !sp.last_done || due < today;
  if (supOverdue) context.push(sp.last_done ? `Supervision overdue: last one ${fmt(sp.last_done)} (every ${every} months).` : 'No completed supervision on record.');
  else context.push(`Last supervision ${fmt(sp.last_done)}; next due by ${fmt(due)}.`);
  if (sp.next_planned) context.push(`Next supervision planned ${fmt(sp.next_planned)}.`);
  const tr = D.trBy.get(s.id) || 0;
  if (tr) context.push(`${tr} mandatory training item${tr === 1 ? '' : 's'} out of date.`);
  if (leftOutProtected) context.push(`${leftOutProtected} absence record${leftOutProtected === 1 ? '' : 's'} left out because ${leftOutProtected === 1 ? 'it is' : 'they are'} protected (disability, pregnancy, bereavement, a medical appointment, dependants or family leave).`);
  if (leftOutCompassionate) context.push(`${leftOutCompassionate} compassionate or bereavement absence${leftOutCompassionate === 1 ? '' : 's'} left out.`);
  if (plannedFrom.size && !plannedFrom.has('rota')) context.push('Start and finish times compared with their usual working pattern (no rota rows for these days).');

  return {
    staff_id: s.id, name: `${s.first_name || ''} ${s.last_name || ''}`.trim(), role: s.role,
    flags, facts, context, together: null, supervision_overdue: supOverdue, training_out_of_date: tr,
    agenda_points_waiting: (D.agBy.get(s.id) || {}).n || 0,
    left_out_protected: leftOutProtected, abs: abs12,
    weekday_weights_from: weights.from,
  };
}

function fmt(s) { return new Date(s + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); }
function addMonths(s, m) { const d = new Date(s + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + Number(m || 2)); return ymd(d); }
function eachDay(a, b, fn) { if (!a) return; const end = b && b >= a ? b : a; let d = a, i = 0; while (d <= end && i++ < 120) { fn(d); d = addDays(d, 1); } }
function nextWorkingDay(D, works, d) {
  let x = d; for (let i = 0; i < 14; i++) { x = addDays(x, 1); const w = isoDow(x); if (w <= 5 && !D.closed.has(x) && works(w - 1)) return x; }
  return null;
}
function workDaysCount(D, works, a, b) { let n = 0; for (let d = a; d <= b; d = addDays(d, 1)) { const w = isoDow(d); if (w <= 5 && !D.closed.has(d) && works(w - 1)) n++; } return n; }

const STEP = 'Talk it through at the next supervision; ask if anything has changed for them, and what would help.';
/** Two or more areas changing at once is worth saying, and saying carefully. */
function together(flags) {
  const areas = [...new Set(flags.map(f => f.area))];
  if (areas.length < 2) return null;
  const name = { late: 'lateness', early: 'leaving early', absence: 'absence', observations: 'observations' };
  return `${areas.map(a => name[a] || a).join(' and ')} are changing at the same time. That doesn't tell us why; ask.`;
}

/**
 * analyse(db, { today, staffIds }) → { generated_at, today, people: [...], together: [...], notes, errors }
 * Each person: { staff_id, name, role, flags:[{key,label,area}], facts, context, together, suggested_step, … }
 */
async function analyse(db, opts = {}) {
  const today = opts.today || londonToday();
  const D = await loadData(db, today);
  if (!D.staff.length) return { today, people: [], together: [], team: null, notes: [], errors: D.errors || {} };
  D.today = today;
  const group = (rows, key = 'staff_id') => { const m = new Map(); rows.forEach(r => { const k = r[key]; if (!m.has(k)) m.set(k, []); m.get(k).push(r); }); return m; };
  D.attBy = group(D.attendance); D.absBy = group(D.absences); D.patBy = group(D.patterns); D.rcBy = group(D.rotaChanges);
  D.rotaBy = new Map(D.rota.map(r => [`${r.staff_id}|${r.d}`, r]));
  D.obsBy = new Map(D.obs.map(r => [r.staff_id, r])); D.supBy = new Map(D.sup.map(r => [r.staff_id, r]));
  D.supEveryBy = new Map(D.supEvery.map(r => [r.staff_id, Number(r.every_months) || null]));
  D.agBy = new Map(D.agenda.map(r => [r.staff_id, r]));
  D.trBy = new Map(); D.training.forEach(r => D.trBy.set(r.staff_id, (D.trBy.get(r.staff_id) || 0) + Number(r.n)));
  const termRanges = D.terms.map(t => [t.s, t.e]);
  const tMin = termRanges.length ? termRanges.reduce((m, t) => t[0] < m ? t[0] : m, '9999') : null;
  const tMax = termRanges.length ? termRanges.reduce((m, t) => t[1] > m ? t[1] : m, '0000') : null;
  D.schoolHoliday = d => !!(tMin && d >= tMin && d <= tMax && !termRanges.some(([a, b]) => d >= a && d <= b));

  const X = await AP.loadExtra(db, today, D.ids, PROTECTED_RE);
  const all = D.staff.map(s => analysePerson(D, s));
  AP.markWaves(all, today, D.from12m);
  const tests = all.flatMap(p => AP.personTests(p, all, today));
  const pairTests = AP.pairTests(all, today, D.from12m);
  const judged = C.standsOut([...tests, ...pairTests]);
  const pairs = pairTests.filter(t => t.stands_out);
  for (const p of all) {
    p.absence = AP.finish(p, X, tests, today);
    for (const t of tests) if (t.staff_id === p.staff_id && t.stands_out) p.flags.push({ key: t.key, area: t.area, p: t.p, label: t.label });
  }
  for (const pr of pairs) {
    for (const [me, other] of [[pr.a, pr.b], [pr.b, pr.a]]) {
      all.find(x => x.staff_id === me).flags.push({ key: 'off_together', area: 'absence', with_staff_id: other, p: pr.p,
        label: `off on the same day as staff ${other} ${pr.k} times in 12 months; by chance ${C.byChance(pr.lam)}` });
    }
  }
  const team = AP.teamPicture(all, X, judged, today);
  all.forEach(p => { p.together = together(p.flags); p.suggested_step = p.flags.length ? STEP : null; delete p.abs; });
  const want = opts.staffIds && opts.staffIds.length ? new Set(opts.staffIds.map(Number)) : null;
  const people = want ? all.filter(p => want.has(p.staff_id)) : all;
  return {
    generated_at: new Date().toISOString(), today, people, team, together: pairs.map(x => ({ a: x.a, b: x.b, days: x.k, by_chance: round1(x.lam) })),
    windows: { recent: '4 weeks', twelve: '12 weeks', usual: 'weeks 5 to 26 before today', absence_patterns: '12 months' },
    notes: [
      'Each person is compared with their own usual, not with colleagues.',
      'Absence that may be protected (disability, pregnancy, medical appointments, dependants\' leave, maternity, paternity and parental leave) is left out of every count, and so are compassionate and bereavement leave. How many were left out is shown for each person.',
      'Only the reason category is shown (sick, family, other), never health details.',
      'An illness is one spell however many days it lasts. Spells in a week when several people were ill are left out of the pattern checks.',
      'A pattern is only listed when luck is a poor explanation, allowing for how many people and patterns were checked. About one in five of the ones listed could still be luck.',
      'Late or early means more than 5 minutes after the rostered start, or before the rostered finish.',
    ],
    errors: D.errors,
  };
}

/** For Hermes: ids and short labels only. No names, no facts, no notes. */
function forHermes(result) {
  return result.people.filter(p => p.flags.length).map(p => ({ staff_id: p.staff_id, labels: p.flags.map(f => f.label), keys: p.flags.map(f => f.key + (f.with_staff_id ? ':' + f.with_staff_id : '')) }));
}

module.exports = { analyse, forHermes, category, binomTail, poissonTail, oneIn, PROTECTED_RE, LATE_GRACE_MIN };
