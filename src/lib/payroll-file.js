'use strict';
const fs = require('fs');
const path = require('path');
const RATES = require('./pay-rates');

const TEMPLATE = path.join(__dirname, 'payroll-file', 'paycheck-template.xlsx');
const FIRST_ROW = 2, LAST_TEMPLATE_ROW = 20, TOTAL_ROW = 21, PERIOD_ROW = 23;   // the template's own layout
const COMPANY_SST = 13;                                                         // "YOUR NURSERY LTD" in the template's shared strings
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SHORT = MONTHS.map(m => m.slice(0, 3));

// ── dates (plain 'YYYY-MM-DD' strings, UTC arithmetic: never a local Date) ───
const pad = n => String(n).padStart(2, '0');
const parseYmd = s => { const [y, m, d] = String(s).slice(0, 10).split('-').map(Number); return { y, m, d }; };
const utc = s => { const { y, m, d } = parseYmd(s); return Date.UTC(y, m - 1, d); };
const addDays = (s, n) => new Date(utc(s) + n * 86400000).toISOString().slice(0, 10);
const dowOf = s => new Date(utc(s)).getUTCDay();                    // 0 = Sunday
const ymdOfDate = v => (!v ? null : typeof v === 'string' ? v.slice(0, 10) : `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`);
const maxYmd = (a, b) => (a > b ? a : b), minYmd = (a, b) => (a < b ? a : b);
const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const ordinal = d => d + (d % 100 >= 11 && d % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][d % 10] || 'th');
/** "30th Oct" */
const shortDay = s => { const { m, d } = parseYmd(s); return `${ordinal(d)} ${SHORT[m - 1]}`; };
const longDay = s => { const { y, m, d } = parseYmd(s); return `${ordinal(d)} ${MONTHS[m - 1]} ${y}`; };
/** "30th Oct - 23rd Nov": what goes in D23 */
const periodLabel = (from, to) => `${shortDay(from)} - ${shortDay(to)}`;
const span = (a, b) => (a === b ? shortDay(a) : parseYmd(a).m === parseYmd(b).m ? `${ordinal(parseYmd(a).d)}-${shortDay(b)}` : `${shortDay(a)}-${shortDay(b)}`);
const hrs = h => `${r2(h)}h`;

// ── which absences cost pay ──────────────────────────────────────────────────
const KIND_LABEL = {
  holiday: 'Holiday', closure: 'Public holiday', toil: 'TOIL', training: 'Training', antenatal: 'Antenatal appointment',
  unpaid: 'Unpaid leave', sick: 'Sickness', appointment: 'Appointment', compassionate: 'Compassionate leave',
  dependants: 'Time off for dependants', parental: 'Parental leave', statutory: 'Maternity or paternity leave', other: 'Other absence',
  jury: 'Jury service or public duties', late: 'Lateness',
};
/**
 * The kinds that cost pay. Everything else is paid at the usual rate, so nothing is taken off.
 * b760: holiday, public holidays, TOIL taken, training and antenatal are NEVER here. 'sick' is here because the
 * Paycheck sheet takes sick hours off in column I and Paycheck adds Statutory Sick Pay: Wren shows the sick
 * hours and an SSP estimate beside them. Time off for dependants and ordinary parental leave are unpaid
 * (policy 70 section 9, and the law). Bereavement (compassionate) leave and jury service are paid here.
 * Change the list with settings.payroll_file_unpaid_kinds.
 */
const DEFAULT_UNPAID_KINDS = ['unpaid', 'late', 'sick', 'appointment', 'dependants', 'parental', 'other'];
/** Kinds the written policy gives no pay rule for: each one is flagged for a person to confirm, whichever way it fell. */
const CONFIRM_KINDS = ['compassionate', 'appointment', 'jury', 'other'];
/** A type string from either absence table (and, for BrightHR's "Other", its reason) → one of KIND_LABEL's keys. */
function classify(type, reason) {
  const t = `${type || ''} ${reason || ''}`.toLowerCase();
  if (/unpaid|unauthori[sz]ed/.test(t)) return 'unpaid';
  if (/matern|patern|adoption|shared parental|parental bereavement|neonatal/.test(t)) return 'statutory';
  if (/antenatal/.test(t)) return 'antenatal';
  if (/parental/.test(t)) return 'parental';
  if (/sick|self-isolation|illness/.test(t)) return 'sick';
  if (/public[ _-]?holiday|bank[ _-]?holiday|mandatory/.test(t)) return 'closure';
  if (/toil|time off in lieu/.test(t)) return 'toil';
  if (/annual leave|holiday/.test(t)) return 'holiday';
  if (/training/.test(t)) return 'training';
  if (/medical|dental|hospital|appointment/.test(t)) return 'appointment';
  if (/bereave|compassion/.test(t)) return 'compassionate';
  if (/dependant|^family\b|family emergency/.test(t)) return 'dependants';
  if (/jury|public dut/.test(t)) return 'jury';
  if (/^late\b|lateness/.test(t)) return 'late';
  return 'other';
}

// ── settings ─────────────────────────────────────────────────────────────────
async function getSetting(db, key, fallback) {
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key=$1', [key]);
    return rows.length && rows[0].value != null && rows[0].value !== '' ? rows[0].value : fallback;
  } catch (_) { return fallback; }
}
async function jsonSetting(db, key, fallback) {
  try { const v = JSON.parse(await getSetting(db, key, 'null')); return v == null ? fallback : v; } catch (_) { return fallback; }
}
function lastDom(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
const isYmd = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const prevMonth = period => { const [y, m] = period.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`; };
const nextMonth = period => { const [y, m] = period.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`; };
/**
 * b760: ONE payday, from ONE setting (settings.payroll_pay_day, a day of the month; default the 1st).
 * A pay month 'YYYY-MM' is the month the period ends in. A payday in the first half of a month pays the
 * month just ended (the 1st = the 1st of the NEXT month); a later payday falls inside the pay month.
 * b675 hard-coded "the 1st" here while Staff → Payroll read payroll_pay_day: two paydays. Now there is one.
 */
async function paydayFor(db, period) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
  if (!m) throw new Error('payroll file period must be YYYY-MM');
  const y = Number(m[1]), mo = Number(m[2]);
  const day = Math.min(31, Math.max(1, parseInt(await getSetting(db, 'payroll_pay_day', '1'), 10) || 1));
  if (day <= 15) { const [ny, nm] = nextMonth(period).split('-').map(Number); return { payday: `${ny}-${pad(nm)}-${pad(day)}`, day }; }
  return { payday: `${y}-${pad(mo)}-${pad(Math.min(lastDom(y, mo), day))}`, day };
}
/**
 * The last day a pay month's period covers, and the day the file is due.
 *   settings.payroll_period_end (b760, the explicit setting):
 *     'month-end'           the last day of the pay month
 *     'day-before-payday'   the day before payday
 *     '<1..28>'             that day of the pay month
 *     'payday-N'            N days before payday
 *   When payroll_period_end is not set, b675's settings.payroll_cutoff_day is still honoured (a day, or
 *   'payday-N'; default 23) so nothing moves until somebody chooses.
 *   settings.payroll_submit_days_before_payday (default 7): the file is drafted that many days before payday,
 *   never later than the period's last day.
 */
async function cutoffFor(db, period) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
  if (!m) throw new Error('payroll file period must be YYYY-MM');
  const y = Number(m[1]), mo = Number(m[2]);
  const { payday } = await paydayFor(db, period);
  const explicit = String(await getSetting(db, 'payroll_period_end', '') || '').trim().toLowerCase();
  const raw = explicit || String(await getSetting(db, 'payroll_cutoff_day', '23')).trim().toLowerCase();
  let to, rule;
  const wk = /^payday-(\d{1,2})$/.exec(raw);
  if (raw === 'month-end') { to = `${y}-${pad(mo)}-${pad(lastDom(y, mo))}`; rule = 'the last day of the month'; }
  else if (raw === 'day-before-payday') { to = addDays(payday, -1); rule = 'the day before payday'; }
  else if (wk) { to = addDays(payday, -Number(wk[1])); rule = `${wk[1]} days before payday`; }
  else { const day = Math.min(lastDom(y, mo), Math.max(1, parseInt(raw, 10) || 23)); to = `${y}-${pad(mo)}-${pad(day)}`; rule = `the ${ordinal(day)}`; }
  let submit = to;
  if (explicit) {
    const lead = Math.min(28, Math.max(0, parseInt(await getSetting(db, 'payroll_submit_days_before_payday', '7'), 10) || 0));
    submit = minYmd(to, addDays(payday, -lead));
  }
  return { to, payday, rule, submit_on: submit, explicit: !!explicit };
}
/**
 * The dates a pay month's file covers. Periods never overlap and never leave a gap:
 *   1. settings.payroll_file_periods {"2026-11": {"from": "...", "to": "..."}} wins for that month;
 *   2. else it starts the day after the LATEST end Wren knows of before this period's end, out of:
 *        the last ticked or finished Payroll file pack,
 *        an earlier month set in payroll_file_periods,
 *        settings.payroll_file_last_to (the end of the last file made by hand),
 *        last month's own period end.
 * (b760: step 2 used to take the first of these it found, and ignored earlier months in payroll_file_periods,
 * so December could start on 24 Nov and count 24-30 Nov a second time.)
 */
async function resolvePeriod(db, period) {
  const cut = await cutoffFor(db, period);
  const pinned = await jsonSetting(db, 'payroll_file_periods', {});
  const over = pinned[period] || {};
  const to = isYmd(over.to) ? over.to : cut.to;
  let from = isYmd(over.from) ? over.from : null, basis = from ? 'set for this month in settings' : null;
  if (!from) {
    const known = [];
    try {
      const { rows } = await db.query(
        `SELECT summary_json->>'period_to' AS t FROM signoff_packs
          WHERE kind='payroll_file' AND period < $1 AND approved_at IS NOT NULL AND status IN ('approved','sending','done')
          ORDER BY period DESC LIMIT 1`, [period]);
      if (rows[0] && isYmd(rows[0].t)) known.push({ t: rows[0].t, why: 'the day after the last file you ticked' });
    } catch (e) { if (e.code !== '42P01') throw e; }
    for (const k of Object.keys(pinned)) {
      if (/^\d{4}-\d{2}$/.test(k) && k < period && pinned[k] && isYmd(pinned[k].to)) known.push({ t: pinned[k].to, why: `the day after the period set for ${k}` });
    }
    const last = await getSetting(db, 'payroll_file_last_to', null);
    if (isYmd(last)) known.push({ t: last, why: 'the day after the last file (settings.payroll_file_last_to)' });
    // Last month's own period end is always a candidate too: a known end from two months back must not
    // swallow the month in between (January starts after December, not after the last file made by hand).
    const prev = prevMonth(period);
    known.push({ t: pinned[prev] && isYmd(pinned[prev].to) ? pinned[prev].to : (await cutoffFor(db, prev)).to, why: "the day after last month's period end" });
    const usable = known.filter(k => k.t < to && utc(to) - utc(k.t) <= 62 * 86400000).sort((a, b) => b.t.localeCompare(a.t));
    if (usable.length) { from = addDays(usable[0].t, 1); basis = usable[0].why; }
  }
  if (!from) { from = addDays((await cutoffFor(db, prevMonth(period))).to, 1); basis = "the day after last month's period end"; }
  if (from > to) throw new Error(`payroll file period starts (${from}) after it ends (${to})`);
  return { period, from, to, payday: cut.payday, cutoff_rule: cut.rule, submit_on: minYmd(cut.submit_on, to), from_basis: basis, label: periodLabel(from, to) };
}
/** The pay month a date falls in: the first month (from two back) whose period contains it. */
async function periodFor(db, ymd) {
  const d = String(ymd).slice(0, 10);
  let k = prevMonth(prevMonth(d.slice(0, 7)));
  for (let i = 0; i < 5; i++, k = nextMonth(k)) {
    try { const p = await resolvePeriod(db, k); if (d >= p.from && d <= p.to) return p; } catch (_) { /* try the next */ }
  }
  return resolvePeriod(db, d.slice(0, 7));
}
/** Pay periods around a date, oldest first: `back` before the current one and `ahead` after it. */
async function listPeriods(db, ymd, { back = 3, ahead = 1 } = {}) {
  const cur = await periodFor(db, ymd);
  let k = cur.period; for (let i = 0; i < back; i++) k = prevMonth(k);
  const out = [];
  for (let i = 0; i < back + ahead + 1; i++, k = nextMonth(k)) {
    try { const p = k === cur.period ? cur : await resolvePeriod(db, k); out.push({ ...p, current: k === cur.period }); } catch (_) { /* skip a month that cannot be resolved */ }
  }
  return out;
}

// ── the figures ──────────────────────────────────────────────────────────────
const minsOf = t => { const [h, m] = String(t || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
let _bank = null;
function isBankHoliday(ymd) {
  if (_bank === null) { try { _bank = require('./uk-bank-holidays'); } catch (_) { _bank = false; } }
  return _bank && typeof _bank.isBankHoliday === 'function' ? _bank.isBankHoliday(ymd) : false;
}
/** Contracted hours for one person on one date: their working pattern if they have one, else a fifth of the week, Mon-Fri. */
function dayHours(person, ymd) {
  const dow = dowOf(ymd);
  if (isBankHoliday(ymd)) return 0;
  const live = (person.pattern || []).filter(p => p.effective_from <= ymd && p.effective_to >= ymd);
  if (live.length) {
    const row = live.find(p => Number(p.day_of_week) === dow - 1);      // staff_work_patterns: 0 = Monday
    if (!row || row.is_off) return 0;
    return Math.max(0, (minsOf(row.shift_end) - minsOf(row.shift_start) - (Number(row.lunch_break_minutes) || 0)) / 60);
  }
  if (dow === 0 || dow === 6) return 0;
  return person.hoursWeek ? person.hoursWeek / 5 : 0;
}
/**
 * Hours of one absence that fall inside the period.
 * A whole-day absence = the contracted hours of each day it covers. A recorded hours figure wins when the
 * absence sits wholly inside the period; one that straddles the edge is shared out by contracted hours.
 */
function absenceHours(person, a, from, to) {
  const s = a.start, e = a.end || a.start;
  let all = 0, inside = 0, days = 0, daysIn = 0;
  for (let d = s; d <= e; d = addDays(d, 1)) {
    const h = dayHours(person, d);
    if (h > 0) days++;
    all += h;
    if (d >= from && d <= to) { inside += h; if (h > 0) daysIn++; }
  }
  const whole = s >= from && e <= to;
  if (a.hours != null && Number(a.hours) > 0) {
    // A clock span on the record (07:30 to 18:00) includes the lunch break: never deduct more than the contracted hours of those days.
    if (whole) return all > 0 && Number(a.hours) > all + 0.001 ? { hours: r2(all), workDays: daysIn, how: `the record says ${r2(a.hours)} h; capped at their contracted hours for the day` } : { hours: r2(a.hours), workDays: daysIn, how: 'hours on the record' };
    return all > 0 ? { hours: r2(Number(a.hours) * inside / all), workDays: daysIn, how: 'hours on the record, shared across the period edge' } : { hours: 0, workDays: 0, how: 'no contracted hours on those days' };
  }
  let factor = 1;
  if (a.half_day) factor = 0.5 / Math.max(days, 1) + (days > 1 ? (days - 1) / days : 0);   // half a day off one end
  else if (a.days != null && days > 0 && Number(a.days) > 0 && Number(a.days) < days) factor = Number(a.days) / days;
  const hours = r2(inside * factor);
  const basis = (person.pattern || []).length ? 'their working pattern' : person.hoursWeek ? 'a fifth of their weekly hours a day' : null;
  return { hours, workDays: daysIn, how: basis ? (factor < 1 ? `part days, from ${basis}` : `from ${basis}`) : 'no working pattern or weekly hours on their record' };
}

/**
 * b760: what a figure on the staff record (hourly rate, salary, weekly hours) was on a given day.
 * `changes` are that person's staff_pay_changes rows for one field, oldest first. The record holds today's
 * figure; a dated change says what it was before and after. Works whether or not the record has been
 * moved on yet (a change dated in the future leaves the record as it is until the day comes).
 */
function valueOn(changes, ymd, current) {
  if (!changes || !changes.length) return current;
  let v;
  for (const c of changes) { if (c.effective <= ymd) v = c.to; else break; }
  if (v !== undefined && v != null) return v;
  const first = changes[0];                       // every change is after this day: it was the first change's old figure
  return first.from != null ? first.from : current;
}
/** Days a week somebody normally works on a date (their pattern), for Statutory Sick Pay's "qualifying days". */
function workDaysAWeek(person, ymd) {
  const live = (person.pattern || []).filter(p => p.effective_from <= ymd && p.effective_to >= ymd && !p.is_off
    && minsOf(p.shift_end) - minsOf(p.shift_start) - (Number(p.lunch_break_minutes) || 0) > 0);
  const n = new Set(live.map(p => Number(p.day_of_week))).size;
  return n || 5;
}

/**
 * Everything the file and the checks need for [from, to]. HOLDS NAMES AND PAY.
 * opts.staffIds limits it to those people (tests keep to their own fixtures).
 */
/* opts.whatIf (proofs only, never a screen): { <staffId>: { hourly, hours } } = "as if the record said this". Used by
 * scripts/b760/prod-compare.js to show, read-only, what the data pack's corrections would give. Nothing is saved. */
async function compute(db, { from, to, payday, staffIds, excludeIds, whatIf } = {}) {
  if (!from || !to) throw new Error('compute needs from and to');
  payday = payday || addDays(to, 8);
  const only = Array.isArray(staffIds) && staffIds.length ? staffIds.map(Number) : null;
  const leaveOut = Array.isArray(excludeIds) && excludeIds.length ? excludeIds.map(Number) : [];
  // b760: a Wren login that is not an employee (staff.on_payroll = false) is never on the file or the page.
  // A database that has not had the b760 migration yet has no such column: there, everyone is on payroll.
  const hasOnPayroll = await db.query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'staff' AND column_name = 'on_payroll'`)
    .then(r => r.rows.length > 0).catch(() => false);
  const company = await getSetting(db, 'payroll_file_company', 'YOUR NURSERY LTD');
  const unpaidKinds = new Set(await jsonSetting(db, 'payroll_file_unpaid_kinds', DEFAULT_UNPAID_KINDS));
  const order = (await jsonSetting(db, 'payroll_file_order', [])).map(v => String(v).trim());

  const { rows: staff } = await db.query(
    `SELECT s.id, s.first_name, s.last_name, s.is_active, s.payroll_reference, s.contract_type, s.employment_type,
            s.contract_start, s.termination_date, s.contract_end,
            COALESCE(s.hours_per_week, s.contracted_hours) AS hours_week, s.hourly_rate, s.annual_salary, s.fixed_annual_salary,
            s.role, s.job_title, s.date_of_birth::text AS dob, s.pension_eligible, s.pension_employee_contribution,
            s.hours_per_week AS hpw, s.contracted_hours AS ch
       FROM staff s
      WHERE COALESCE(s.is_demo,false)=false AND COALESCE(s.is_volunteer,false)=false
        AND (($3::int[] IS NULL) OR s.id = ANY($3::int[]))
        AND NOT (s.id = ANY($4::int[]))
        ${hasOnPayroll ? 'AND COALESCE(s.on_payroll, true)' : ''}
        -- everyone working now, and anyone who left inside the period (or after it). A leaving date before the
        -- period takes them off the file even if their record was never switched to inactive.
        AND ( CASE WHEN COALESCE(s.termination_date, s.contract_end) IS NOT NULL
                   THEN COALESCE(s.termination_date, s.contract_end) >= $1::date
                   ELSE (s.is_active AND COALESCE(s.terminated,false)=false) END )
        -- starters: on the sheet once they start on or before payday
        AND (s.contract_start IS NULL OR s.contract_start <= $2::date)
      ORDER BY s.id`, [from, payday, only, leaveOut]);
  const ids = staff.map(s => Number(s.id));
  if (!ids.length) return { from, to, payday, company, people: [], pending: [], rates: RATES.describe(to) };

  const { rows: patterns } = await db.query(
    `SELECT staff_id, day_of_week, shift_start::text AS shift_start, shift_end::text AS shift_end, COALESCE(is_off,false) AS is_off,
            COALESCE(lunch_break_minutes,0) AS lunch_break_minutes,
            COALESCE(effective_from::text,'2000-01-01') AS effective_from, COALESCE(effective_to::text,'9999-12-31') AS effective_to
       FROM staff_work_patterns WHERE staff_id = ANY($1::int[])`, [ids]).catch(() => ({ rows: [] }));
  // Approved absences that touch the period, from both tables. A Wren-era request wins over an imported
  // row for the same person starting the same day (the rule /api/absence/all and the Bradford score use).
  const { rows: reqs } = await db.query(
    `SELECT 'r' AS src, id, staff_id, start_date::text AS start, COALESCE(end_date, start_date)::text AS "end",
            COALESCE(NULLIF(absence_type,''), request_type) AS type, duration_hours AS hours, COALESCE(days_count, duration_days) AS days,
            half_day, NULL::boolean AS is_paid,
            CASE WHEN notes ~* '^reason:' OR notes ~* ' — reason:' THEN substring(notes from '(?i)reason:\\s*(.{1,60})') END AS reason
       FROM absence_requests
      WHERE status='approved' AND staff_id = ANY($3::int[]) AND start_date <= $2::date AND COALESCE(end_date, start_date) >= $1::date`, [from, to, ids]);
  const { rows: hist } = await db.query(
    `SELECT 'h' AS src, h.id, h.staff_id, h.start_date::text AS start, COALESCE(h.end_date, h.start_date)::text AS "end",
            h.absence_type AS type, h.duration_hours AS hours, h.duration_days AS days, NULL::text AS half_day, h.is_paid, NULL::text AS reason
       FROM hr_absences h
      WHERE h.staff_id = ANY($3::int[]) AND h.start_date <= $2::date AND COALESCE(h.end_date, h.start_date) >= $1::date
        AND NOT EXISTS (SELECT 1 FROM absence_requests r WHERE r.staff_id = h.staff_id AND r.start_date = h.start_date)`, [from, to, ids]).catch(() => ({ rows: [] }));
  const { rows: pending } = await db.query(
    `SELECT staff_id, count(*)::int AS n FROM absence_requests
      WHERE status='pending' AND staff_id = ANY($3::int[]) AND start_date <= $2::date AND COALESCE(end_date, start_date) >= $1::date
      GROUP BY staff_id ORDER BY staff_id`, [from, to, ids]);
  // Extra hours to PAY: approved overtime settled as pay (not TOIL), worked in the period, or worked before
  // it and only approved inside it (so a late approval is not lost between two files).
  const { rows: extra } = await db.query(
    `SELECT id, staff_id, date::date::text AS date, hours, rate, (date::date < $1::date) AS late
       FROM hr_overtime
      WHERE staff_id = ANY($3::int[]) AND COALESCE(hours,0) > 0 AND lower(COALESCE(settlement,'')) = 'pay'
        AND (status = 'approved' OR (status IS NULL AND approved IS TRUE))
        AND ( (date::date BETWEEN $1::date AND $2::date)
              OR (date::date < $1::date AND approved_at IS NOT NULL AND (approved_at AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date) )
      ORDER BY date, id`, [from, to, ids]).catch(e => { if (e.code === '42703' || e.code === '42P01') return { rows: [] }; throw e; });
  // Every dated pay or hours change (b760: the whole history, so the rate in force on each day can be worked out).
  // in_period = took effect in the period, or was entered in it backdated: those are the ones the Comments mention.
  const { rows: allChanges } = await db.query(
    `SELECT staff_id, field, effective_date::text AS effective, old_value, new_value,
            ( effective_date BETWEEN $1::date AND $2::date
              OR (effective_date < $1::date AND (recorded_at AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date) ) AS in_period
       FROM staff_pay_changes
      WHERE staff_id = ANY($3::int[]) AND voided_at IS NULL
      ORDER BY effective_date, id`, [from, to, ids]).catch(e => { if (e.code === '42P01') return { rows: [] }; throw e; });
  const changes = allChanges.filter(c => c.in_period);
  // Clock-ins, for information only: they never change pay. A day whose clock-out was the automatic 18:00
  // close is not a measurement, so it is counted apart and its hours are never shown as worked. A real
  // day counts worked minutes (the break already out), never clock-in to clock-out.
  const { rows: clock } = await db.query(
    `SELECT sh.staff_id, count(*)::int AS days,
            count(*) FILTER (WHERE x.auto)::int AS auto_days,
            count(*) FILTER (WHERE NOT COALESCE(x.auto,false) AND sh.clock_out_time IS NOT NULL)::int AS real_days,
            COALESCE(sum(CASE WHEN NOT COALESCE(x.auto,false) AND sh.clock_out_time IS NOT NULL
                              THEN GREATEST(0, COALESCE(sh.worked_minutes, COALESCE(sh.total_minutes, 0) - COALESCE(sh.break_minutes, 0))) END), 0)::float / 60 AS real_hours
       FROM staff_shifts sh
       LEFT JOIN LATERAL (
         SELECT bool_or(COALESCE(e.is_automatic,false) OR e.auto_close_reason IS NOT NULL) AS auto
           FROM staff_clock_events e
          WHERE e.staff_id = sh.staff_id AND e.event_type = 'clock_out'
            AND (e.event_time AT TIME ZONE 'Europe/London')::date = sh.shift_date ) x ON true
      WHERE sh.staff_id = ANY($3::int[]) AND sh.shift_date BETWEEN $1::date AND $2::date AND sh.clock_in_time IS NOT NULL
      GROUP BY sh.staff_id`, [from, to, ids]).catch(e => { if (['42P01', '42703'].includes(e.code)) return { rows: [] }; throw e; });
  // TOIL: the bank Wren itself writes (toil_entries: earned, used, adjustment). Balance at the period's end, and what moved in it.
  const { rows: toil } = await db.query(
    `SELECT staff_id,
            COALESCE(sum(CASE WHEN type='used' THEN -hours ELSE hours END), 0)::float AS balance,
            COALESCE(sum(hours) FILTER (WHERE type='earned' AND occurred_on >= $1::date), 0)::float AS earned,
            COALESCE(sum(hours) FILTER (WHERE type='used' AND occurred_on >= $1::date), 0)::float AS used
       FROM toil_entries WHERE staff_id = ANY($3::int[]) AND occurred_on <= $2::date GROUP BY staff_id`, [from, to, ids])
    .catch(e => { if (['42P01', '42703'].includes(e.code)) return { rows: [] }; throw e; });
  // Apprenticeships, for the minimum wage check (the start date decides the first year).
  const { rows: apps } = await db.query(
    `SELECT staff_id, start_date::text AS start, expected_end_date::text AS "end" FROM apprenticeships
      WHERE staff_id = ANY($1::int[]) AND start_date IS NOT NULL AND COALESCE(status,'') NOT IN ('withdrawn','cancelled')
      ORDER BY start_date DESC`, [ids]).catch(e => { if (['42P01', '42703'].includes(e.code)) return { rows: [] }; throw e; });

  const by = (rows, k = 'staff_id') => rows.reduce((m, r) => (m.set(Number(r[k]), [...(m.get(Number(r[k])) || []), r]), m), new Map());
  const patBy = by(patterns), absBy = by([...reqs, ...hist]), extraBy = by(extra), chBy = by(changes), allChBy = by(allChanges), appBy = by(apps);
  const clockBy = new Map(clock.map(c => [Number(c.staff_id), c])), toilBy = new Map(toil.map(t => [Number(t.staff_id), t]));
  const periodDays = Math.round((utc(to) - utc(from)) / 86400000) + 1;

  const pos = v => (v != null && Number(v) > 0 ? Number(v) : null);
  const people = staff.map(s => {
    const id = Number(s.id);
    const chAll = (allChBy.get(id) || []).map(c => ({ field: c.field, effective: c.effective, from: c.old_value != null ? Number(c.old_value) : null, to: c.new_value != null ? Number(c.new_value) : null }));
    const chOf = f => chAll.filter(c => c.field === f);
    const wi = (whatIf && whatIf[id]) || {};
    const recHours = pos(wi.hours != null ? wi.hours : s.hours_week), recFixed = pos(s.fixed_annual_salary), recHourly = pos(wi.hourly != null ? wi.hourly : s.hourly_rate);
    const hoursOn = d => pos(valueOn(chOf('hours'), d, recHours));
    const fixedOn = d => pos(valueOn(chOf('annual'), d, recFixed));
    const hourlyRateOn = d => pos(valueOn(chOf('hourly'), d, recHourly));
    const hoursWeek = hoursOn(to), fixed = fixedOn(to), hourlyRate = hourlyRateOn(to);
    const annualOnly = s.annual_salary != null && Number(s.annual_salary) > 0 ? Number(s.annual_salary) : null;
    // Salaried = a fixed annual figure on the record; hourly = an hourly rate and weekly hours (E is then a formula).
    let basis = 'unknown', annual = null, hourly = null;
    if (fixed != null) { basis = 'salaried'; annual = fixed; }
    else if (hourlyRate != null && hoursWeek != null) { basis = 'hourly'; hourly = hourlyRate; annual = hourlyRate * hoursWeek * 52; }
    else if (annualOnly != null && /salar|annual|fixed/i.test(`${s.contract_type || ''} ${s.employment_type || ''}`)) { basis = 'salaried'; annual = annualOnly; }
    else if (annualOnly != null && hoursWeek != null) { basis = 'hourly'; hourly = r2(annualOnly / 52 / hoursWeek); annual = hourly * hoursWeek * 52; }
    else if (annualOnly != null) { basis = 'salaried'; annual = annualOnly; }
    const person = { id, hoursWeek, pattern: patBy.get(id) || [] };
    const start = ymdOfDate(s.contract_start), left = ymdOfDate(s.termination_date || s.contract_end);
    // One month's pay, and the hourly rate, as they stood on a given day.
    const annualOn = d => {
      if (basis === 'unknown') return null;
      if (fixed != null) return fixedOn(d) != null ? fixedOn(d) : annual;
      if (basis === 'hourly' && recHourly != null) { const r = hourlyRateOn(d), h = hoursOn(d); return r != null && h != null ? r * h * 52 : annual; }
      return annual;
    };
    const rateOn = d => {
      if (basis === 'hourly') return recHourly != null ? (hourlyRateOn(d) != null ? hourlyRateOn(d) : hourly) : hourly;
      if (basis === 'salaried') { const h = hoursOn(d), a = annualOn(d); return h && a ? a / 52 / h : null; }
      return null;
    };

    const items = [];
    for (const a of absBy.get(id) || []) {
      const kind = classify(a.type, a.reason);
      // Nothing is counted before they started or after they left.
      const clipFrom = maxYmd(from, start || from), clipTo = minYmd(to, left || to);
      const { hours, how, workDays } = clipFrom <= clipTo ? absenceHours(person, a, clipFrom, clipTo) : { hours: 0, workDays: 0, how: 'outside their employment' };
      const effect = kind === 'statutory' ? 'statutory' : a.is_paid === true ? 'paid' : (a.is_paid === false || unpaidKinds.has(kind)) ? 'unpaid' : 'paid';
      const item = { effect, kind, label: KIND_LABEL[kind], from: maxYmd(a.start, from), to: minYmd(a.end, to), hours, how, ref: a.src + a.id,
        straddles: a.start < from || a.end > to, days: workDays || 0 };
      if (CONFIRM_KINDS.includes(kind) && a.is_paid == null && hours > 0) item.confirm = true;      // the policy gives no pay rule for this kind
      if (effect === 'unpaid' && kind === 'sick' && hours > 0) {
        // Statutory Sick Pay is due from the first day (since 6 Apr 2026). An ESTIMATE from the contract: Paycheck works out the real one.
        const a0 = annualOn(item.from);
        const est = RATES.sspEstimate({ weeklyEarnings: a0 != null ? a0 / 52 : null, qualifyingDays: workDaysAWeek(person, item.from), days: item.days || 1, on: item.from });
        item.ssp = est.amount; item.sspHow = `${est.days} day${est.days === 1 ? '' : 's'} at £${est.daily.toFixed(2)} (${est.basis}, ${est.qualifyingDays} working days a week)`;
      }
      items.push(item);
    }
    for (const o of extraBy.get(id) || []) {
      items.push({ effect: 'extra', kind: 'extra', label: 'Extra hours', from: o.date, to: o.date, hours: r2(o.hours), ref: 'o' + o.id,
        how: o.late ? 'worked before this period, approved in it' : 'approved overtime, to be paid', rate: o.rate != null ? Number(o.rate) : null });
    }
    items.sort((a, b) => a.from.localeCompare(b.from) || a.ref.localeCompare(b.ref));
    const sumOf = f => r2(items.filter(f).reduce((n, i) => n + i.hours, 0));
    const unpaid = sumOf(i => i.effect === 'unpaid');
    const sickHours = sumOf(i => i.effect === 'unpaid' && i.kind === 'sick');
    const extraHours = sumOf(i => i.effect === 'extra');
    const toilTaken = sumOf(i => i.kind === 'toil');
    const net = r2(unpaid - extraHours);
    const ssp = r2(items.reduce((n, i) => n + (i.ssp || 0), 0));

    const starter = !!(start && start >= from && start <= to), startsSoon = !!(start && start > to && start <= payday);
    const leaver = !!(left && left >= from && left <= to);
    const payChanges = (chBy.get(id) || []).map(c => ({ field: c.field, effective: c.effective, from: c.old_value != null ? Number(c.old_value) : null, to: c.new_value != null ? Number(c.new_value) : null }));

    // Column M: the reasons, in the sheet's own style. Kinds and dates only — never a note somebody typed.
    const comments = [];
    if (leaver) comments.push(`Left ${longDay(left)}`);
    if (starter) comments.push(`Started ${longDay(start)}`);
    if (startsSoon) comments.push(`Starts ${longDay(start)}`);
    const seen = new Set();
    for (const c of payChanges) {
      const text = c.field === 'hours' ? `new hours per week effective ${longDay(c.effective)} - Column F` : `new salary effective ${longDay(c.effective)} - Column E`;
      if (!seen.has(text)) { seen.add(text); comments.push(text); }
    }
    for (const i of items) {
      if (i.effect === 'unpaid' && i.kind === 'sick' && i.hours > 0) comments.push(`${i.label} ${span(i.from, i.to)} (${hrs(i.hours)} sick, SSP due)`);
      else if (i.effect === 'unpaid' && i.hours > 0) comments.push(`${i.label} ${span(i.from, i.to)} (${hrs(i.hours)} unpaid)`);
      else if (i.effect === 'extra') comments.push(`Extra hours ${shortDay(i.from)} (${hrs(i.hours)} to pay)`);
      else if (i.effect === 'statutory') comments.push(`${i.label} ${span(i.from, i.to)} - statutory pay for Paycheck to work out`);
    }
    // A salaried person has no rate on the sheet, so J cannot be a formula: Wren works it out and says how.
    let adjustment = null, derivedHourly = null;
    if (basis === 'hourly') adjustment = net ? -net * hourly : 0;
    else if (basis === 'salaried') {
      if (net && hoursWeek) { derivedHourly = annual / 52 / hoursWeek; adjustment = r2(-net * derivedHourly); comments.push(`Column J at £${derivedHourly.toFixed(2)} an hour (salary / 52 / ${r2(hoursWeek)} hours)`); }
      else adjustment = 0;
    }
    const monthly = annual != null ? annual / 12 : null;

    // b760 — the pay for THIS period. With no dated change and a full period it is the sheet's G + J exactly.
    // A rise or an hours change part-way through is split by calendar days; so is a start or a leaving date.
    const empFrom = maxYmd(from, start || from), empTo = minYmd(to, left || to);
    const splitChange = chAll.some(c => c.effective > from && c.effective <= to);
    const partPeriod = empFrom > from || empTo < to;
    let basePay = monthly, payNotes = [];
    if (monthly != null && (splitChange || partPeriod)) {
      let total = 0;
      for (let d = from; d <= to; d = addDays(d, 1)) if (d >= empFrom && d <= empTo) total += (annualOn(d) || 0) / 12 / periodDays;
      basePay = r2(total);
      if (splitChange) payNotes.push('Pay or hours changed part-way through: each day is paid at the figure in force that day.');
      if (partPeriod) payNotes.push('Started or left part-way through: paid for the days employed, by calendar days. Paycheck works out the real figure.');
    }
    let unpaidValue = 0, extraValue = 0, priced = true;
    for (const i of items) {
      if (i.effect !== 'unpaid' && i.effect !== 'extra') continue;
      const r = rateOn(i.from);
      if (r == null) { if (i.hours > 0) priced = false; continue; }
      if (i.effect === 'unpaid') unpaidValue += i.hours * r; else extraValue += i.hours * r;
    }
    const pay = basePay != null ? r2(basePay - unpaidValue + extraValue) : null;
    const sheetPay = monthly != null ? r2(monthly + (adjustment || 0)) : null;     // the sheet's G + J

    // Minimum wage, on every day of the period they were employed. Manager-only wherever it is shown.
    let minWage = { status: 'cant_check', message: "Minimum wage: can't check (no pay rate on the record)." };
    if (basis !== 'unknown' && empFrom <= empTo) {
      minWage = RATES.minWageCheck({ dob: s.dob, employedFrom: start, apprentice: (appBy.get(id) || [])[0] || null,
        saysApprentice: /apprentice/i.test(`${s.role || ''} ${s.job_title || ''}`) }, empFrom, empTo, rateOn);
    }
    const c = clockBy.get(id), t = toilBy.get(id);
    // Two things the audit found drifting apart: the working pattern against the contract, and the record's two weekly-hours fields.
    const livePat = person.pattern.filter(p => p.effective_from <= to && p.effective_to >= to);
    const patternWeekHours = livePat.length ? r2(livePat.reduce((n, p) => n + (p.is_off ? 0 : Math.max(0, (minsOf(p.shift_end) - minsOf(p.shift_start) - (Number(p.lunch_break_minutes) || 0)) / 60)), 0)) : null;
    const hoursFieldsDisagree = pos(s.hpw) != null && pos(s.ch) != null && Math.abs(Number(s.hpw) - Number(s.ch)) > 0.001 ? [r2(s.hpw), r2(s.ch)] : null;
    return {
      patternWeekHours, hoursFieldsDisagree,
      id, number: s.payroll_reference != null && String(s.payroll_reference).trim() !== '' ? String(s.payroll_reference).trim() : null,
      forenames: s.first_name || '', surname: s.last_name || '', role: s.role || null, company, basis, annual, hoursWeek, hourly, derivedHourly,
      monthly, unpaidHours: unpaid, extraHours, net, adjustment, items, payChanges,
      starter, startsSoon, leaver, start, left, hasPattern: person.pattern.length > 0, comments: comments.join('; '),
      // b760
      sickHours, otherUnpaidHours: r2(unpaid - sickHours), sspEstimate: ssp, toilTaken,
      contractMonthHours: hoursWeek != null ? r2(hoursWeek * 52 / 12) : null,
      basePay, pay, sheetPay, payPriced: priced, payNotes, splitChange, partPeriod,
      rateNow: rateOn(to), minWage: { status: minWage.status, message: minWage.message, min: minWage.min || null },
      confirm: items.filter(i => i.confirm).map(i => ({ kind: i.kind, label: i.label, from: i.from, to: i.to, hours: i.hours, effect: i.effect })),
      clock: c ? { days: c.days, autoDays: c.auto_days, realDays: c.real_days, realHours: r2(c.real_hours) } : { days: 0, autoDays: 0, realDays: 0, realHours: 0 },
      toil: t ? { balance: r2(t.balance), earned: r2(t.earned), used: r2(t.used) } : { balance: 0, earned: 0, used: 0 },
      pensionEligible: s.pension_eligible, pensionEmployeeRate: s.pension_employee_contribution != null && Number(s.pension_employee_contribution) > 0 ? Number(s.pension_employee_contribution) / 100 : null,
    };
  });

  const rank = p => { const i = p.number ? order.indexOf(p.number) : -1; return i === -1 ? 1e6 : i; };
  const numOf = p => (p.number && /^\d+$/.test(p.number) ? Number(p.number) : 1e9);
  people.sort((a, b) => rank(a) - rank(b) || numOf(a) - numOf(b) || a.id - b.id);
  return { from, to, payday, company, people, pending: pending.map(p => ({ id: Number(p.staff_id), n: p.n })), rates: RATES.describe(to) };
}

// ── the sheet ────────────────────────────────────────────────────────────────
const COLS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M'];
const xml = s => String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c])).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const num = n => String(Number(n));

/**
 * What each cell of the sheet holds, before any XML: { ref: {v} | {f, v} | {s} }.
 * Pure, so the tests can check formulas and figures without opening a file.
 */
function sheetModel(model) {
  const { people, from, to } = model;
  const n = people.length;
  const lastData = Math.max(LAST_TEMPLATE_ROW, FIRST_ROW + n - 1);     // the template has room for 19; more push the totals down
  const shift = lastData - LAST_TEMPLATE_ROW;
  const total = TOTAL_ROW + shift, cells = {};
  people.forEach((p, i) => {
    const r = FIRST_ROW + i;
    cells['A' + r] = { s: p.company };
    if (p.number) cells['B' + r] = { s: p.number };
    if (p.forenames) cells['C' + r] = { s: p.forenames };
    if (p.surname) cells['D' + r] = { s: p.surname };
    if (p.basis === 'hourly') {
      cells['E' + r] = { f: `SUM(H${r}*F${r}*52)`, v: p.hourly * p.hoursWeek * 52 };
      cells['F' + r] = { v: p.hoursWeek };
      cells['H' + r] = { v: p.hourly };
    } else if (p.basis === 'salaried') {
      cells['E' + r] = { v: p.annual };
    }
    if (p.basis !== 'unknown') cells['G' + r] = { f: `SUM(E${r}/12)`, v: p.annual / 12 };
    if (p.net) cells['I' + r] = { v: p.net };
    if (p.basis === 'hourly') cells['J' + r] = { f: `+-I${r}*H${r}`, v: p.net ? -p.net * p.hourly : 0 };
    else if (p.basis === 'salaried') cells['J' + r] = { v: p.adjustment || 0 };
    if (p.comments) cells['M' + r] = { s: p.comments };
  });
  // Spare rows keep what the template has in them (row 20 carries two formulas that come to 0).
  if (n < 19) { cells.G20 = { f: 'SUM(E20/12)', v: 0 }; cells.J20 = { f: '+-I20*H20', v: 0 }; }
  const col = (c, a, b) => { let t = 0; for (let r = a; r <= b; r++) { const x = cells[c + r]; if (x && typeof x.v === 'number') t += x.v; } return t; };
  cells['E' + total] = { f: `SUM(E2:E${lastData})`, v: col('E', 2, lastData) };
  cells['F' + total] = { f: 'SUM(F2:F13)/19', v: col('F', 2, 13) / 19 };
  cells['G' + total] = { f: 'SUM(G2:G13)', v: col('G', 2, 13) };
  cells['H' + total] = { f: `SUM(H2:H${lastData})/19`, v: col('H', 2, lastData) / 19 };
  cells['I' + total] = { f: `SUM(I2:I${lastData})`, v: col('I', 2, lastData) };
  cells['J' + total] = { f: `SUM(J2:J${lastData})`, v: col('J', 2, lastData) };
  cells['D' + (PERIOD_ROW + shift)] = { s: periodLabel(from, to) };
  return { cells, lastData, total, periodRow: PERIOD_ROW + shift, shift };
}

/** Fill the template. Returns the .xlsx as a Buffer. */
async function render(model) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(fs.readFileSync(process.env.PAYROLL_FILE_TEMPLATE || TEMPLATE));
  const sm = sheetModel(model);
  let sheet = await zip.file('xl/worksheets/sheet1.xml').async('string');
  let sst = await zip.file('xl/sharedStrings.xml').async('string');
  const strings = [];
  let base = (sst.match(/<si>/g) || []).length;
  const sref = text => {
    if (text === 'YOUR NURSERY LTD') return COMPANY_SST;
    let i = strings.indexOf(text);
    if (i === -1) { strings.push(text); i = strings.length - 1; }
    return base + i;
  };

  const rowRe = /<row r="(\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  const tpl = new Map();
  let m;
  while ((m = rowRe.exec(sheet))) tpl.set(Number(m[1]), { attrs: m[2], body: m[3] || '' });
  const styleOf = (rowNo, c) => {
    const row = tpl.get(rowNo); if (!row) return null;
    const mm = new RegExp(`<c r="${c}${rowNo}"[^>]*? s="(\\d+)"`).exec(row.body) || new RegExp(`<c r="${c}${rowNo}" s="(\\d+)"`).exec(row.body);
    return mm ? mm[1] : null;
  };
  const cellXml = (ref, style, c) => {
    const s = style != null ? ` s="${style}"` : '';
    if (!c) return style != null ? `<c r="${ref}"${s}/>` : '';
    if (c.s != null) return `<c r="${ref}"${s} t="s"><v>${sref(c.s)}</v></c>`;
    if (c.f) return `<c r="${ref}"${s}><f>${xml(c.f)}</f><v>${num(c.v)}</v></c>`;
    return `<c r="${ref}"${s}><v>${num(c.v)}</v></c>`;
  };
  const buildRow = (r, styleRow) => {
    const t = tpl.get(styleRow) || { attrs: ' spans="1:13" ht="14.25" customHeight="1"' };
    const body = COLS.map(c => cellXml(c + r, styleOf(styleRow, c), sm.cells[c + r])).join('');
    return `<row r="${r}"${t.attrs}>${body}</row>`;
  };
  const renumber = (rowNo, to) => {
    const t = tpl.get(rowNo);
    const body = t.body.replace(new RegExp(`(<c r="[A-Z]+)${rowNo}"`, 'g'), `$1${to}"`);
    return body ? `<row r="${to}"${t.attrs}>${body}</row>` : `<row r="${to}"${t.attrs}/>`;
  };

  const out = [];
  const head = /<row r="1"[\s\S]*?<\/row>/.exec(sheet)[0];
  out.push(head);
  // People use the style of the template row they land on; rows beyond the template's 19 copy row 18 (the last styled person row).
  for (let r = FIRST_ROW; r <= sm.lastData; r++) {
    const isPerson = r - FIRST_ROW < model.people.length;
    out.push(buildRow(r, r <= LAST_TEMPLATE_ROW ? r : (isPerson ? 18 : LAST_TEMPLATE_ROW)));
  }
  out.push(buildRow(sm.total, TOTAL_ROW));
  out.push(renumber(22, 22 + sm.shift));
  out.push(buildRow(sm.periodRow, PERIOD_ROW));
  const maxRow = Math.max(...tpl.keys());
  for (let r = PERIOD_ROW + 1; r <= maxRow; r++) if (tpl.has(r) && r + sm.shift <= 1048576) out.push(renumber(r, r + sm.shift));

  sheet = sheet.replace(/<sheetData>[\s\S]*<\/sheetData>/, `<sheetData>${out.join('')}</sheetData>`);
  if (sm.shift) sheet = sheet.replace(/<dimension ref="A1:M(\d+)"\/>/, (a, last) => `<dimension ref="A1:M${Number(last) + sm.shift}"/>`);
  zip.file('xl/worksheets/sheet1.xml', sheet);

  const total = base + strings.length;
  sst = sst.replace(/<sst ([^>]*?)count="\d+" uniqueCount="\d+">/, `<sst $1count="${total}" uniqueCount="${total}">`)
    .replace('</sst>', strings.map(t => `<si><t xml:space="preserve">${xml(t)}</t></si>`).join('') + '</sst>');
  zip.file('xl/sharedStrings.xml', sst);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** compute + render for a pay month ('YYYY-MM') or explicit dates. */
async function generate(db, opts = {}) {
  const per = opts.from && opts.to ? { from: opts.from, to: opts.to, payday: opts.payday, label: periodLabel(opts.from, opts.to) } : await resolvePeriod(db, opts.period);
  const model = await compute(db, { from: per.from, to: per.to, payday: per.payday, staffIds: opts.staffIds });
  return { period: per, model, buffer: await render(model) };
}

module.exports = {
  TEMPLATE, DEFAULT_UNPAID_KINDS, CONFIRM_KINDS, KIND_LABEL,
  classify, dayHours, absenceHours, valueOn, workDaysAWeek, periodLabel, shortDay, longDay, ordinal, addDays, r2,
  paydayFor, cutoffFor, resolvePeriod, periodFor, listPeriods, compute, sheetModel, render, generate,
};
