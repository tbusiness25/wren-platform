'use strict';

/** Statutory minimum, in weeks, INCLUDING bank holidays. WTR 1998 reg. 13 + 13A. */
const STATUTORY_WEEKS = 5.6;
/** 5.6 / (52 - 5.6). The accrual rate for irregular-hours and part-year workers. */
const ACCRUAL_RATE = 0.1207;

const DAY_MS = 86400000;
const isDateStr = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

/** UTC midnight for a 'YYYY-MM-DD'. Never a local Date — see reference_pg_date_ymd_trap. */
function d(s) { return new Date(s + 'T00:00:00Z'); }

/** Inclusive day count between two 'YYYY-MM-DD'. 1 Jan..31 Dec = 365. */
function daysInclusive(from, to) { return Math.round((d(to) - d(from)) / DAY_MS) + 1; }

/** 0 = Sunday .. 6 = Saturday, in UTC so a BST date never slides a day. */
function dowOf(s) { return d(s).getUTCDay(); }

/** The next day, as 'YYYY-MM-DD'. */
function addDay(s) { return new Date(d(s).getTime() + DAY_MS).toISOString().slice(0, 10); }

/** 2dp. Hours are always expressed to 2dp and compared after rounding. */
function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }

function maxDate(a, b) { return a > b ? a : b; }
function minDate(a, b) { return a < b ? a : b; }

/**
 * A `dayHours` map is the single shape every function here takes for "what does
 * this person work in a week": { 0..6 (Sun..Sat) -> contracted hours }. A day
 * the person does not work is ABSENT from the map, not zero — so
 * `Object.keys(dayHours).length` is the days-per-week and a lookup miss is
 * unambiguously "not a working day".
 *
 * @param {object} dayHours
 * @returns {{daysPerWeek:number, weeklyHours:number}}
 */
function patternTotals(dayHours) {
  const out = { daysPerWeek: 0, weeklyHours: 0 };
  if (!dayHours || typeof dayHours !== 'object') return out;
  for (const k of Object.keys(dayHours)) {
    const h = Number(dayHours[k]);
    if (!Number.isFinite(h) || h <= 0) continue;
    out.daysPerWeek += 1;
    out.weeklyHours += h;
  }
  out.weeklyHours = round2(out.weeklyHours);
  return out;
}

/** The contracted hours on one date, or 0 if it is not a working day. */
function hoursOnDate(dayHours, dateStr) {
  if (!dayHours || !isDateStr(dateStr)) return 0;
  const map = dayHours.parts ? partOn(dayHours.parts, dateStr).dayHours : dayHours;   // 27 Dec 2026: the days they worked THEN
  const h = Number(map[dowOf(dateStr)]);
  return Number.isFinite(h) && h > 0 ? round2(h) : 0;
}

const sameDays = (a, b) => { const k = o => Object.keys(o || {}).filter(d => Number(o[d]) > 0).sort().map(d => `${d}:${round2(o[d])}`).join(); return k(a) === k(b); };
/** The part a date falls in. Before the first or after the last: the nearest one. */
function partOn(parts, dateStr) { return parts.find(p => dateStr <= p.to) || parts[parts.length - 1]; }
/** A dayHours map that also knows the other parts of the year. The parts are hidden from Object.keys and from JSON. */
function withParts(dayHours, parts) { return Object.defineProperty({ ...dayHours }, 'parts', { value: parts, enumerable: false }); }
/** The parts inside a window, cut to it. */
function clipParts(parts, from, to) {
  return (parts || []).filter(p => p.to >= from && p.from <= to).map(p => ({ ...p, from: maxDate(p.from, from), to: minDate(p.to, to) }));
}
/**
 * Working-pattern rows to parts, for the days from..to.
 * rows: [{dow (0=Sun..6=Sat), start 'HH:MM', end, lunch (minutes), from|null, to|null}], days worked only.
 * Days before the first pattern take the first one (nobody recorded an earlier one). A gap between two takes the one before it.
 * If two cover the same hours, the later one counts; but if nobody ended the earlier one the answer is 'clash', never a guess.
 * Null when there is nothing on file for the last day of the window.
 */
function partsFromRows(rows, from, to) {
  const cuts = new Set([from]);
  for (const r of rows) {
    if (r.from && r.from > from && r.from <= to) cuts.add(r.from);
    if (r.to && r.to >= from && r.to < to) cuts.add(addDay(r.to));
  }
  const starts = [...cuts].sort();
  const mins = v => { const [h, m] = String(v).split(':').map(Number); return h * 60 + (m || 0); };
  const spans = starts.map((a, i) => {
    const b = i + 1 < starts.length ? new Date(d(starts[i + 1]).getTime() - DAY_MS).toISOString().slice(0, 10) : to;
    const on = rows.filter(r => (!r.from || r.from <= a) && (!r.to || r.to >= a));
    const keep = on.filter(r => !on.some(o => o !== r && o.dow === r.dow && o.start < r.end && r.start < o.end && String(o.from || '') > String(r.from || '')));
    const dayHours = {};
    for (const r of keep) { const h = Math.max(0, mins(r.end) - mins(r.start) - (Number(r.lunch) || 0)) / 60; if (h > 0) dayHours[r.dow] = round2((dayHours[r.dow] || 0) + h); }
    return { from: a, to: b, dayHours: Object.keys(dayHours).length ? dayHours : null };
  });
  if (rows.some((r, i) => !r.to && rows.some((o, j) => j !== i && !o.to && o.dow === r.dow && r.start < o.end && o.start < r.end))) return 'clash';
  if (!spans.length || !spans[spans.length - 1].dayHours) return null;
  const first = spans.find(s => s.dayHours);
  const out = [];
  for (const s of spans) {
    const dayHours = s.dayHours || (out.length ? out[out.length - 1].dayHours : first.dayHours), last = out[out.length - 1];
    if (last && sameDays(last.dayHours, dayHours)) last.to = s.to;
    else out.push({ from: s.from, to: s.to, dayHours, ...patternTotals(dayHours) });
  }
  return out;
}

/**
 * The contracted hours a booking spans: every working day from `from` to `to`
 * inclusive. This is what a holiday request actually costs, and it is why
 * counting in hours is worth the trouble — a Monday-to-Friday week off costs
 * one practitioner 37.5 hours and another 22.5, and neither figure is "5 days".
 *
 * @param {object} dayHours
 * @param {string} from 'YYYY-MM-DD'
 * @param {string} to   'YYYY-MM-DD'
 * @param {number} [halfDayFactor] 0.5 for a half day; only applied when from === to
 * @returns {{hours:number, workingDays:number, dates:string[]}}
 */
function hoursForRange(dayHours, from, to, halfDayFactor) {
  const out = { hours: 0, workingDays: 0, dates: [] };
  if (!isDateStr(from) || !isDateStr(to) || from > to) return out;
  // Bounded: a typo'd year must not spin here. Two years of a single booking is
  // already absurd for leave, so 800 iterations is a generous ceiling.
  let cur = from;
  for (let i = 0; i < 800 && cur <= to; i++) {
    const h = hoursOnDate(dayHours, cur);
    if (h > 0) { out.hours += h; out.workingDays += 1; out.dates.push(cur); }
    cur = addDay(cur);
  }
  const f = Number(halfDayFactor);
  if (from === to && Number.isFinite(f) && f > 0 && f < 1) out.hours *= f;
  out.hours = round2(out.hours);
  return out;
}

/**
 * Work out one person's HOURS allowance for one holiday year.
 *
 * @param {object} o
 * @param {string}  o.yearStart         'YYYY-MM-DD'
 * @param {string}  o.yearEnd           'YYYY-MM-DD'
 * @param {object}  o.dayHours          { 0..6 -> hours }. REQUIRED for a figure.
 * @param {number} [o.contractWeeks]    weeks of leave INCLUDING bank holidays. Default 5.6.
 * @param {string} [o.employmentStart]  'YYYY-MM-DD' — pro-rate from here
 * @param {string} [o.employmentEnd]    'YYYY-MM-DD' — pro-rate to here
 * @param {string} [o.accrualMode]      'fixed' (default) | 'irregular_1207'
 * @param {number} [o.hoursWorked]      irregular_1207 only: hours actually worked so far
 * @param {number} [o.carryInHours]
 * @param {number} [o.carryCapHours]    0 = no carry-over allowed. Default 0.
 * @returns {object} the answer plus `workings`, an ordered list of readable steps.
 */
function computeAllowance(o = {}) {
  const out = {
    yearStart: o.yearStart, yearEnd: o.yearEnd,
    unit: 'hours',
    accrualMode: o.accrualMode === 'irregular_1207' ? 'irregular_1207' : 'fixed',
    contractWeeks: null,
    daysPerWeek: null, weeklyHours: null, dayHours: null,
    windowStart: null, windowEnd: null, windowDays: null, yearDays: null, fraction: null,
    allowanceFullHours: null, allowanceHours: null,
    statutoryFloorHours: null, topUpHours: null,
    hoursWorked: null, accrualRate: null,
    carryInHours: 0, carryInApplied: 0, carryCapHours: null,
    totalAvailableHours: null,
    notSetReason: null,
    workings: [],
  };
  const step = (label, detail, value) => out.workings.push({ label, detail, value });

  if (!isDateStr(o.yearStart) || !isDateStr(o.yearEnd) || o.yearStart > o.yearEnd) {
    out.notSetReason = 'The holiday year is not set.';
    step('No allowance can be calculated', 'the holiday year has no start and end date', 'not set');
    step('What would fix it', 'set the holiday-year start in Settings → Leave', '—');
    return out;
  }

  const totals = patternTotals(o.dayHours);
  if (!(totals.weeklyHours > 0)) {
    out.notSetReason = 'No working pattern on file — we do not know this person\'s contracted hours, so no allowance can be calculated.';
    step('Holiday year', `${o.yearStart} to ${o.yearEnd}`, `${daysInclusive(o.yearStart, o.yearEnd)} days`);
    step('Contracted hours a week', 'no working pattern on file for this person', 'unknown');
    step('No allowance can be calculated',
      'the allowance is a number of weeks of the person\'s own hours, so without those hours there is no figure — and we will not invent one',
      'not set');
    step('What would fix it', 'set a working pattern on this person\'s page, then recalculate', '—');
    return out;
  }
  out.daysPerWeek = totals.daysPerWeek;
  out.weeklyHours = totals.weeklyHours;
  out.dayHours = { ...o.dayHours };

  const weeks = Number.isFinite(Number(o.contractWeeks)) && Number(o.contractWeeks) > 0
    ? Number(o.contractWeeks) : STATUTORY_WEEKS;
  out.contractWeeks = weeks;

  // ── 1. The window: the part of the holiday year this person is employed for ─
  const empStart = isDateStr(o.employmentStart) ? o.employmentStart : null;
  const empEnd   = isDateStr(o.employmentEnd)   ? o.employmentEnd   : null;
  const windowStart = empStart ? maxDate(o.yearStart, empStart) : o.yearStart;
  const windowEnd   = empEnd   ? minDate(o.yearEnd,   empEnd)   : o.yearEnd;
  if (windowStart > windowEnd) {
    out.notSetReason = 'Not employed at any point in this holiday year.';
    step('Holiday year', `${o.yearStart} to ${o.yearEnd}`, `${daysInclusive(o.yearStart, o.yearEnd)} days`);
    step('Employment', `${empStart || 'unknown start'} to ${empEnd || 'no end date'}`, 'outside this year');
    step('No allowance for this year', 'this person is not employed on any day of it', 'not set');
    return out;
  }
  const yearDays   = daysInclusive(o.yearStart, o.yearEnd);
  const windowDays = daysInclusive(windowStart, windowEnd);
  const fraction   = windowDays / yearDays;
  out.windowStart = windowStart; out.windowEnd = windowEnd;
  out.yearDays = yearDays; out.windowDays = windowDays; out.fraction = fraction;

  step('Holiday year', `${o.yearStart} to ${o.yearEnd}`, `${yearDays} days`);
  step('Contracted hours', `${totals.daysPerWeek} day${totals.daysPerWeek === 1 ? '' : 's'} a week`,
    `${totals.weeklyHours} h a week`);

  if (windowDays !== yearDays) {
    const why = empStart && windowStart === empStart && empEnd && windowEnd === empEnd
      ? 'started and left inside this year'
      : (empStart && windowStart === empStart ? 'started part-way through the year' : 'leaves part-way through the year');
    step('Employed for part of the year', `${windowStart} to ${windowEnd} — ${why}`,
      `${windowDays} of ${yearDays} days (${(fraction * 100).toFixed(1)}%)`);
  } else {
    step('Employed for the whole year', 'no pro-rata applies', '100%');
  }

  // ── 2. The allowance ───────────────────────────────────────────────────────
  if (out.accrualMode === 'irregular_1207') {
    // Irregular hours: there is no yearly figure to pro-rate. The allowance IS
    // whatever has accrued, and it grows with every shift worked. The 5.6-week
    // figure is still printed, as context, so the two can be compared.
    // Number(null) is 0, not NaN — so this MUST test for null/'' before
    // coercing, or "we have no hours for this person" silently becomes "this
    // person has accrued zero hours", which reads on screen as a real balance.
    // (The same trap bit b511: see reference_building_devices_b511.)
    const worked = (o.hoursWorked == null || o.hoursWorked === '') ? NaN : Number(o.hoursWorked);
    out.accrualRate = ACCRUAL_RATE;
    out.allowanceFullHours = round2(weeks * totals.weeklyHours);
    step('Irregular hours / part-year', '12.07% of the hours actually worked (5.6 / (52 − 5.6))',
      `${(ACCRUAL_RATE * 100).toFixed(2)}%`);
    if (!Number.isFinite(worked) || worked < 0) {
      out.notSetReason = 'This person accrues leave at 12.07% of hours worked, but we have no record of hours worked in this leave year yet.';
      step('Hours worked this leave year', 'no clock-in or timesheet hours recorded yet', 'unknown');
      step('No allowance can be calculated', 'an accrual of nothing is not the same as an accrual of zero', 'not set');
      return out;
    }
    out.hoursWorked = round2(worked);
    out.allowanceHours = round2(worked * ACCRUAL_RATE);
    step('Hours worked this leave year', 'from clock-in / timesheet records', `${out.hoursWorked} h`);
    step('Accrued allowance', `${out.hoursWorked} h × ${(ACCRUAL_RATE * 100).toFixed(2)}%`,
      `${out.allowanceHours} h`);
    step('For comparison', `a fixed ${weeks}-week contract on ${totals.weeklyHours} h a week would be`,
      `${out.allowanceFullHours} h a year`);
  } else {
    const fullHours = weeks * totals.weeklyHours;
    out.allowanceFullHours = round2(fullHours);
    out.allowanceHours = round2(fullHours * fraction);
    step('Allowance', `${weeks} weeks × ${totals.weeklyHours} h a week, bank holidays included`,
      `${out.allowanceFullHours} h a year`);
    if (windowDays !== yearDays) {
      step('Pro-rata for part-year', `${out.allowanceFullHours} × ${windowDays}/${yearDays}`,
        `${out.allowanceHours} h`);
    }

    // ── 3. The statutory floor ──────────────────────────────────────────────
    // 5.6 weeks INCLUDING bank holidays is the floor, and the allowance here is
    // already expressed the same way — so unless contractWeeks is set BELOW 5.6
    // the check never bites. It is still run, and still printed, because a
    // setting that can be edited can be edited wrongly.
    const statFull = STATUTORY_WEEKS * totals.weeklyHours;
    out.statutoryFloorHours = round2(statFull * fraction);
    const topUp = Math.max(0, out.statutoryFloorHours - out.allowanceHours);
    out.topUpHours = round2(topUp);
    if (topUp > 0) {
      step('Statutory top-up',
        `${out.allowanceHours} h is below the ${STATUTORY_WEEKS}-week statutory minimum of ${out.statutoryFloorHours} h`,
        `+${out.topUpHours} h`);
      out.allowanceHours = round2(out.allowanceHours + topUp);
      step('Allowance after top-up', 'raised to the statutory minimum', `${out.allowanceHours} h`);
    } else {
      step('Statutory check', `${out.allowanceHours} h meets the ${STATUTORY_WEEKS}-week minimum of ${out.statutoryFloorHours} h`,
        'no top-up');
    }
  }

  // ── 4. Carry-over ──────────────────────────────────────────────────────────
  const carryIn = Number.isFinite(Number(o.carryInHours)) ? Math.max(0, Number(o.carryInHours)) : 0;
  const cap = Number.isFinite(Number(o.carryCapHours)) ? Math.max(0, Number(o.carryCapHours)) : 0;
  out.carryInHours = round2(carryIn);
  out.carryCapHours = round2(cap);
  out.carryInApplied = round2(Math.min(carryIn, cap));
  if (carryIn > 0) {
    step('Carried over from last year',
      carryIn > cap ? `${out.carryInHours} h carried, capped at ${out.carryCapHours} h`
                    : `${out.carryInHours} h, within the ${out.carryCapHours} h cap`,
      `+${out.carryInApplied} h`);
  }

  out.totalAvailableHours = round2(out.allowanceHours + out.carryInApplied);
  step('Total allowance', 'this year\'s allowance plus anything carried over',
    `${out.totalAvailableHours} h`);
  return out;
}

/**
 * Turn an allowance plus a ledger into the balance a card shows.
 *
 * `ledger` is the full list of movements for the year: holiday rows derived from
 * bookings, generated bank-holiday and closure rows, hand adjustments. Every
 * one carries SIGNED `hours` (see the migration), so this function SUMs and
 * never branches on kind to decide a direction — the one place a sign could be
 * got wrong is the one place it is written.
 *
 * `opening` is the January switch off BrightHR:
 *   { hours, mode: 'carry_in' | 'replaces_remaining', asAt: 'YYYY-MM-DD' }
 * In 'replaces_remaining' mode the figure IS the balance on `asAt`, so anything
 * dated BEFORE that day is excluded from the sum — BrightHR already counted it,
 * and counting it twice would halve someone's year.
 *
 * @param {object} allowance  what computeAllowance() returned
 * @param {Array}  ledger     [{kind, hours, status, entry_date, ...}]
 * @param {object} [opening]
 * @returns {object}
 */
function balanceHours(allowance, ledger = [], opening = null) {
  const rows = Array.isArray(ledger) ? ledger : [];
  const op = opening && Number.isFinite(Number(opening.hours)) ? {
    hours: round2(Number(opening.hours)),
    mode: opening.mode === 'replaces_remaining' ? 'replaces_remaining' : 'carry_in',
    asAt: isDateStr(opening.asAt) ? opening.asAt : null,
  } : null;

  const replaces = !!(op && op.mode === 'replaces_remaining' && op.asAt);
  const counted = rows.filter(r => {
    if (r.is_void) return false;
    if (!replaces) return true;
    // A year-level adjustment (no date) is always counted: it was entered by a
    // human in Wren, so it is never part of the BrightHR figure.
    if (!r.entry_date) return true;
    return r.entry_date >= op.asAt;
  });

  const sum = kinds => round2(counted
    .filter(r => kinds.includes(r.kind) && (r.status || 'approved') === 'approved')
    .reduce((a, r) => a + (Number(r.hours) || 0), 0));

  const holidayHours      = -sum(['holiday']);         // stored negative; shown positive
  const bankHolidayHours  = -sum(['bank_holiday']);
  const closureHours      = -sum(['closure']);
  const adjustmentHours   =  sum(['adjustment', 'accrual']);  // signed, kept signed

  // Pending requests are not deducted — they are shown as "awaiting a decision"
  // so a card can say both "you have 40 h left" and "30 h of that is requested".
  const pendingHours = -round2(counted
    .filter(r => r.kind === 'holiday' && r.status === 'pending')
    .reduce((a, r) => a + (Number(r.hours) || 0), 0));

  // Booked-but-not-yet-taken is the split a manager asks for first: "how much of
  // the remaining figure is already spoken for".
  const today = new Date().toISOString().slice(0, 10);
  const splitTaken = kind => {
    const past = counted.filter(r => r.kind === kind && (r.status || 'approved') === 'approved'
      && r.entry_date && r.entry_date <= today);
    const future = counted.filter(r => r.kind === kind && (r.status || 'approved') === 'approved'
      && r.entry_date && r.entry_date > today);
    return { taken: -round2(past.reduce((a, r) => a + (Number(r.hours) || 0), 0)),
             booked: -round2(future.reduce((a, r) => a + (Number(r.hours) || 0), 0)) };
  };
  const hol = splitTaken('holiday');
  const bh  = splitTaken('bank_holiday');
  const clo = splitTaken('closure');

  const notSet = !allowance || allowance.allowanceHours == null;
  if (notSet && !replaces) {
    return {
      set: false, unit: 'hours',
      allowanceHours: null, openingBalanceHours: op ? op.hours : null,
      openingBalanceMode: op ? op.mode : null, openingBalanceAsAt: op ? op.asAt : null,
      totalAvailableHours: null,
      holidayHours, bankHolidayHours, closureHours, adjustmentHours, pendingHours,
      takenHours: round2(hol.taken + bh.taken + clo.taken),
      bookedHours: round2(hol.booked + bh.booked + clo.booked),
      usedHours: round2(holidayHours + bankHolidayHours + closureHours - adjustmentHours),
      remainingHours: null, remainingIfPendingApproved: null, percentRemaining: null,
      notSetReason: (allowance && allowance.notSetReason) || 'Allowance not set.',
    };
  }

  // In 'replaces_remaining' mode the BrightHR figure IS the starting total and
  // the calculated allowance is context only; in 'carry_in' mode it is added on
  // top of the calculated allowance, over and above any carry-over already in it.
  const total = replaces
    ? op.hours
    : round2((allowance.totalAvailableHours || 0) + (op ? op.hours : 0));

  const used = round2(holidayHours + bankHolidayHours + closureHours - adjustmentHours);
  const remaining = round2(total - used);

  return {
    set: true, unit: 'hours',
    allowanceHours: allowance ? allowance.allowanceHours : null,
    carryInApplied: allowance ? allowance.carryInApplied : 0,
    openingBalanceHours: op ? op.hours : null,
    openingBalanceMode: op ? op.mode : null,
    openingBalanceAsAt: op ? op.asAt : null,
    totalAvailableHours: total,
    holidayHours, bankHolidayHours, closureHours, adjustmentHours,
    takenHours: round2(hol.taken + bh.taken + clo.taken),
    bookedHours: round2(hol.booked + bh.booked + clo.booked),
    pendingHours,
    usedHours: used,
    remainingHours: remaining,
    remainingIfPendingApproved: round2(remaining - pendingHours),
    percentRemaining: total > 0 ? Math.max(0, Math.min(100, Math.round((remaining / total) * 100))) : null,
    notSetReason: null,
  };
}

/**
 * Hours into days, for a card that wants to print both. The divisor is the
 * person's own average contracted day, so "28 days" means 28 of THEIR days.
 * Returns null rather than 0 when there is no pattern — "0 days" would be a lie.
 */
function hoursToDays(hours, weeklyHours, daysPerWeek) {
  const h = Number(hours), wh = Number(weeklyHours), dpw = Number(daysPerWeek);
  if (!Number.isFinite(h) || !Number.isFinite(wh) || !Number.isFinite(dpw) || wh <= 0 || dpw <= 0) return null;
  const perDay = wh / dpw;
  if (!(perDay > 0)) return null;
  return Math.round((h / perDay) * 100) / 100;
}

/** How much of a fixed yearly allowance has been EARNED by a given date. */
function accruedToDate(allowance, asOf) {
  if (!allowance || allowance.allowanceHours == null || !isDateStr(asOf)) {
    return { accruedHours: null, elapsedDays: 0, windowDays: (allowance && allowance.windowDays) || 0,
             note: 'Allowance not set.' };
  }
  if (allowance.accrualMode === 'irregular_1207') {
    return { accruedHours: allowance.allowanceHours, elapsedDays: 0, windowDays: allowance.windowDays,
             note: 'Irregular hours — the allowance IS what has accrued, so all of it is earned.' };
  }
  if (asOf < allowance.windowStart) {
    return { accruedHours: 0, elapsedDays: 0, windowDays: allowance.windowDays,
             note: 'Employment has not started yet in this holiday year.' };
  }
  const to = minDate(asOf, allowance.windowEnd);
  const elapsed = daysInclusive(allowance.windowStart, to);
  const accrued = Math.min(allowance.allowanceHours, round2(allowance.parts
    // earned at the rate of the days they were working at the time
    ? allowance.parts.filter(p => p.from <= to).reduce((n, p) => n + p.holidayHours * daysInclusive(p.from, minDate(to, p.to)) / p.days, 0)
    : allowance.allowanceHours * (elapsed / allowance.windowDays)));
  return {
    accruedHours: accrued, elapsedDays: elapsed, windowDays: allowance.windowDays,
    note: `${elapsed} of ${allowance.windowDays} days into the year — ${accrued} of ${allowance.allowanceHours} h earned`,
  };
}

module.exports = {
  computeAllowance, balanceHours, accruedToDate,
  patternTotals, hoursOnDate, hoursForRange, hoursToDays, partOn, withParts, clipParts, partsFromRows, sameDays,
  round2, daysInclusive, dowOf, addDay, isDateStr,
  STATUTORY_WEEKS, ACCRUAL_RATE,
};

const SPLIT_MODEL = 'weeks_plus_bh';
const SPLIT_LEAVE_WEEKS = 5;
const cent = n => Math.round((Number(n) || 0) * 100);
const uncent = c => c / 100;
const longDay = s => d(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });

/**
 * @param {object} o  yearStart, yearEnd, dayHours, bankHolidays:[{date,name}] (the WHOLE
 *   leave year), leaveWeeks, employmentStart, employmentEnd, carryInHours, carryCapHours,
 *   accrualMode, hoursWorked, parts (the year's working days when they changed; see partsFromRows)
 */
function computeSplitAllowance(o = {}) {
  const weeks = Number(o.leaveWeeks) > 0 ? Number(o.leaveWeeks) : SPLIT_LEAVE_WEEKS;
  // The window, pattern, accrual and "we do not know" answers are b522's, unchanged.
  const base = computeAllowance({ ...o, contractWeeks: weeks });
  const parts = base.allowanceHours != null && base.accrualMode === 'fixed' ? clipParts(o.parts, base.windowStart, base.windowEnd) : [];
  // Employed for one part only (left before the change, or started after it): that part's days are the ones that count.
  if (parts.length === 1 && !sameDays(parts[0].dayHours, o.dayHours)) return computeSplitAllowance({ ...o, dayHours: parts[0].dayHours, parts: null });
  const out = {
    ...base, model: SPLIT_MODEL, contractWeeks: weeks,
    bankHolidaysInYear: null, bankHolidayAllowanceHours: null, averageDayHours: null,
    totalEntitlementHours: null, statutoryFloorHours: null, floorOk: null,
    topUpHours: 0, workings: [],
  };
  const step = (label, detail, value) => out.workings.push({ label, detail, value });
  if (base.allowanceHours == null) { out.workings = base.workings; return out; }

  step('Holiday year', `${o.yearStart} to ${o.yearEnd}`, `${base.yearDays} days`);
  const week = p => `${p.daysPerWeek} day${p.daysPerWeek === 1 ? '' : 's'} a week`;
  if (parts.length < 2) step('Contracted hours', week(base), `${base.weeklyHours} h a week`);
  else for (const [i, p] of parts.entries()) step(i ? `Working days from ${longDay(p.from)}` : `Working days until ${longDay(p.to)}`, week(p), `${p.weeklyHours} h a week`);
  const part = base.windowDays !== base.yearDays;
  step(part ? 'Employed for part of the year' : 'Employed for the whole year',
    part ? `${base.windowStart} to ${base.windowEnd}` : 'no pro-rata applies',
    part ? `${base.windowDays} of ${base.yearDays} days` : '100%');

  if (base.accrualMode === 'irregular_1207') {
    out.allowanceHours = round2(base.hoursWorked * ACCRUAL_RATE);
    out.bankHolidayAllowanceHours = 0;
    out.totalEntitlementHours = out.allowanceHours;
    step('Irregular hours', `${base.hoursWorked} h worked x 12.07%; bank holidays are inside that rate, so there is no separate bank-holiday bucket`, `${out.allowanceHours} h`);
  } else {
    const bhs = (o.bankHolidays || []).filter(b => b.date >= o.yearStart && b.date <= o.yearEnd);
    if (!bhs.length) {
      out.allowanceHours = null;
      out.notSetReason = 'The bank holidays for this leave year are not loaded yet, so the bank-holiday hours cannot be worked out.';
      step('No allowance can be calculated', out.notSetReason, 'not set');
      return out;
    }
    const f = base.fraction;
    out.allowanceFullHours = round2(weeks * base.weeklyHours);
    out.allowanceHours = round2(weeks * base.weeklyHours * f);
    out.bankHolidaysInYear = bhs.length;
    out.averageDayHours = round2(base.weeklyHours / 5);
    out.bankHolidayAllowanceHours = round2(bhs.length * (base.weeklyHours / 5) * f);
    const pr = part ? ` x ${base.windowDays}/${base.yearDays}` : '';
    if (parts.length > 1) {
      // Question 29: the old days up to the change, the new days after it. The lines add up to the total, to the penny.
      out.parts = parts.map(p => { const days = daysInclusive(p.from, p.to), share = days / base.yearDays;
        return { from: p.from, to: p.to, days, daysPerWeek: p.daysPerWeek, weeklyHours: p.weeklyHours, dayHours: p.dayHours,
          holidayHours: round2(weeks * p.weeklyHours * share), bankHolidayHours: round2(bhs.length * (p.weeklyHours / 5) * share), floorHours: round2(STATUTORY_WEEKS * p.weeklyHours * share) }; });
      const sum = k => uncent(out.parts.reduce((n, p) => n + cent(p[k]), 0));
      out.allowanceHours = sum('holidayHours'); out.bankHolidayAllowanceHours = sum('bankHolidayHours');
      step('Worked out in parts', 'their working days changed during the year, so each part of the year counts its own days', `${out.parts.length} parts`);
      for (const p of out.parts) step(`Holiday hours, ${longDay(p.from)} to ${longDay(p.to)}`, `${weeks} weeks x ${p.weeklyHours} h x ${p.days}/${base.yearDays}`, `${p.holidayHours} h`);
      step('Holiday hours', out.parts.map(p => p.holidayHours).join(' + '), `${out.allowanceHours} h`);
      for (const p of out.parts) step(`Bank-holiday hours, ${longDay(p.from)} to ${longDay(p.to)}`, `${bhs.length} bank holidays x (${p.weeklyHours} h / 5) x ${p.days}/${base.yearDays}`, `${p.bankHolidayHours} h`);
      step('Bank-holiday hours', out.parts.map(p => p.bankHolidayHours).join(' + '), `${out.bankHolidayAllowanceHours} h`);
    } else {
      step('Holiday hours', `${weeks} weeks x ${base.weeklyHours} h${pr}`, `${out.allowanceHours} h`);
      step('Bank-holiday hours', `${bhs.length} bank holidays x (${base.weeklyHours} h / 5)${pr}`, `${out.bankHolidayAllowanceHours} h`);
    }
    out.totalEntitlementHours = round2(out.allowanceHours + out.bankHolidayAllowanceHours);
  }

  // The statutory floor, per person. 5.6 weeks of their own hours, pro rata. Accrual IS the statutory rate.
  out.statutoryFloorHours = base.accrualMode === 'irregular_1207' ? out.allowanceHours
    : out.parts ? uncent(out.parts.reduce((n, p) => n + cent(p.floorHours), 0)) : round2(STATUTORY_WEEKS * base.weeklyHours * base.fraction);
  out.floorOk = cent(out.totalEntitlementHours) >= cent(out.statutoryFloorHours) - 1;
  step('Statutory check', `holiday + bank-holiday hours = ${out.totalEntitlementHours} h against the 5.6-week minimum of ${out.statutoryFloorHours} h`,
    out.floorOk ? 'passes' : 'UNDER THE LEGAL MINIMUM');

  const carryIn = Math.max(0, Number(o.carryInHours) || 0), cap = Math.max(0, Number(o.carryCapHours) || 0);
  out.carryInHours = round2(carryIn); out.carryCapHours = round2(cap);
  out.carryInApplied = round2(Math.min(carryIn, cap));
  if (carryIn > 0) step('Carried over from last year', carryIn > cap ? `${out.carryInHours} h, capped at ${out.carryCapHours} h` : `${out.carryInHours} h`, `+${out.carryInApplied} h holiday`);
  out.totalAvailableHours = round2(out.allowanceHours + out.carryInApplied);
  return out;
}

/** Which bucket a booking takes from first. Unset means bank-holiday hours first. */
const bucketPref = v => (v === 'holiday_first' ? 'holiday_first' : 'bh_first');

/**
 * Turn the allowance, the bank holidays and the bookings into the two buckets.
 *
 * @param {object} a  computeSplitAllowance()
 * @param {object} i
 *   bankHolidayLines: [{id,date,label,hours(positive),is_void,void_reason}]  working-day bank holidays
 *   bookings:         [{id,from,to,status:'approved'|'pending',pref,days:[{date,hours}],label,estimated,source}]
 *   adjustments:      [{id,date,hours(signed),bucket:'holiday'|'bank_holiday',label,is_void}]
 *   opening:          {hours,mode,asAt}
 *   today:            'YYYY-MM-DD'
 */
function splitBalance(a, i = {}) {
  const today = isDateStr(i.today) ? i.today : new Date().toISOString().slice(0, 10);
  if (!a || a.allowanceHours == null) return { set: false, notSetReason: (a && a.notSetReason) || 'Allowance not set.' };
  const irregular = a.accrualMode === 'irregular_1207';
  const adj = (i.adjustments || []).filter(x => !x.is_void);
  const adjSum = b => adj.filter(x => (x.bucket === 'bank_holiday' ? 'bank_holiday' : 'holiday') === b).reduce((n, x) => n + cent(x.hours), 0);

  const op = i.opening && Number.isFinite(Number(i.opening.hours)) ? i.opening : null;
  const replaces = !!(op && op.mode === 'replaces_remaining' && isDateStr(op.asAt));
  const H = { allowance: replaces ? cent(op.hours) : cent(a.allowanceHours),
    carried: replaces ? 0 : cent(a.carryInApplied) + (op ? cent(op.hours) : 0),
    adjustments: adjSum('holiday'), covered: 0, used: 0, booked: 0, pending: 0, lines: [] };
  const B = { allowance: cent(a.bankHolidayAllowanceHours), carried: 0, adjustments: adjSum('bank_holiday'),
    covered: 0, used: 0, booked: 0, pending: 0, lines: [] };

  // 1. The bank holidays themselves. Past ones are used, future ones are already set aside (booked).
  let auto = 0;
  for (const l of (irregular ? [] : (i.bankHolidayLines || []).slice().sort((x, y) => x.date.localeCompare(y.date)))) {
    const h = cent(l.hours);
    if (!l.is_void) { auto += h; if (l.date <= today) B.used += h; else B.booked += h; }
    B.lines.push({ type: 'bank_holiday', id: l.id, date: l.date, label: l.label || 'Bank holiday', hours: uncent(h),
      state: l.is_void ? 'exempt' : (l.date <= today ? 'used' : 'booked'), note: l.is_void ? (l.void_reason || 'Not taken off') : null });
  }
  const pool = B.allowance + B.adjustments - auto;
  B.covered = irregular ? 0 : Math.max(0, -pool);
  let bhFree = Math.max(0, pool);
  let holFree = H.allowance + H.carried + H.adjustments;

  // 2. Bookings, approved first (they are decided), each in date order.
  const order = (x, y) => (x.status === y.status ? 0 : (x.status === 'approved' ? -1 : 1))
    || x.from.localeCompare(y.from) || String(x.id).localeCompare(String(y.id), 'en', { numeric: true });
  for (const bk of (i.bookings || []).slice().sort(order)) {
    const approved = (bk.status || 'approved') === 'approved';
    const pref = bucketPref(bk.pref);
    const t = { holiday: { all: 0, used: 0, booked: 0 }, bank_holiday: { all: 0, used: 0, booked: 0 } };
    let before = 0;
    for (const d of bk.days || []) {
      let left = cent(d.hours);
      const take = (bucket, n) => {
        if (n <= 0) return;
        left -= n;
        if (bucket === 'holiday') {
          if (replaces && d.date < op.asAt) { before += n; return; }   // BrightHR's figure already counts it
          holFree -= n;
        } else bhFree -= n;
        t[bucket].all += n;
        if (d.date <= today) t[bucket].used += n; else t[bucket].booked += n;
      };
      const fromBh = () => take('bank_holiday', Math.min(left, Math.max(0, bhFree)));
      const fromHol = () => take('holiday', Math.min(left, Math.max(0, holFree)));
      if (pref === 'bh_first') { fromBh(); fromHol(); } else { fromHol(); fromBh(); }
      take('holiday', left);     // more than both buckets hold: holiday goes negative, in plain sight
    }
    for (const [name, X] of [['holiday', H], ['bank_holiday', B]]) {
      const v = t[name];
      if (!v.all) continue;
      if (approved) { X.used += v.used; X.booked += v.booked; } else X.pending += v.all;
      X.lines.push({ type: 'booking', id: bk.id, date: bk.from, end_date: bk.to, label: bk.label || 'Holiday',
        hours: uncent(v.all), total_booking_hours: uncent(t.holiday.all + t.bank_holiday.all + before),
        state: !approved ? 'awaiting' : (v.booked && v.used ? 'part used' : (v.booked ? 'booked' : 'used')),
        estimated: !!bk.estimated, pref });
    }
    if (before) H.lines.push({ type: 'booking', id: bk.id, date: bk.from, end_date: bk.to, label: bk.label || 'Holiday', hours: uncent(before),
      state: 'in opening figure', note: `Before ${op.asAt}: already counted in the BrightHR figure` });
  }

  if (H.carried) H.lines.unshift({ type: 'carry', date: null, label: 'Carried over', hours: uncent(H.carried), state: 'added' });
  for (const x of adj) (x.bucket === 'bank_holiday' ? B : H).lines.push({ type: 'adjustment', id: x.id, date: x.date || null,
    label: x.label || 'Adjustment', hours: x.hours, state: Number(x.hours) >= 0 ? 'added' : 'taken off' });

  const close = X => {
    const total = X.allowance + X.carried + X.adjustments + X.covered;
    const left = total - X.used - X.booked;
    X.lines.sort((x, y) => String(x.date || '').localeCompare(String(y.date || '')));
    return { allowance: uncent(X.allowance), carried: uncent(X.carried), adjustments: uncent(X.adjustments),
      covered: uncent(X.covered), total: uncent(total), used: uncent(X.used), booked: uncent(X.booked),
      left: uncent(left), pending: uncent(X.pending), leftIfPending: uncent(left - X.pending), lines: X.lines };
  };
  const holiday = close(H), bank_holiday = close(B);
  // The footer check, recomputed from the LINES so a line missing from a bucket shows up here.
  const proves = X => {
    const sum = f => X.lines.filter(f).reduce((n, l) => n + cent(l.hours), 0);
    const spent = sum(l => l.type === 'booking' && ['used', 'booked', 'part used'].includes(l.state))
      + sum(l => l.type === 'bank_holiday' && l.state !== 'exempt');
    return spent === cent(X.used) + cent(X.booked) && cent(X.total) - cent(X.used) - cent(X.booked) === cent(X.left);
  };
  return { set: true, holiday, bank_holiday, check: { holiday: proves(holiday), bank_holiday: proves(bank_holiday) } };
}

/**
 * What a booking costs under the split rule: the contracted hours on each working day in the
 * range, NEVER a bank holiday (or, where closures are deducted anyway, a closure day).
 */
function bookingDays(dayHours, from, to, { skip, halfDays, recordedHours, fallbackPerDay, fallbackDays } = {}) {
  const span = hoursForRange(dayHours || {}, from, to);
  const dates = span.dates.filter(d => !(skip && skip.has(d)));
  let days = dates.map(date => ({ date, hours: hoursOnDate(dayHours, date) }));
  for (const [date, f] of Object.entries(halfDays || {})) days = days.map(d => d.date === date ? { date, hours: round2(d.hours * f) } : d);
  if (Number(recordedHours) > 0) {
    const on = days.length ? days.map(d => d.date) : [from];
    const total = cent(recordedHours), each = Math.floor(total / on.length);
    return { days: on.map((date, n) => ({ date, hours: uncent(n === on.length - 1 ? total - each * (on.length - 1) : each) })), basis: 'booked hours', estimated: false };
  }
  if (span.dates.length) return { days, basis: `${days.length} contracted working day${days.length === 1 ? '' : 's'}, bank holidays not counted`, estimated: false };
  if (!(dayHours && Object.keys(dayHours).length) && fallbackPerDay > 0)
    return { days: [{ date: from, hours: round2(fallbackDays * fallbackPerDay) }], basis: 'days x average day', estimated: true };
  return { days: [], basis: 'no contracted working day in the booking', estimated: false };
}

Object.assign(module.exports, { computeSplitAllowance, splitBalance, bookingDays, bucketPref, SPLIT_MODEL, SPLIT_LEAVE_WEEKS });
