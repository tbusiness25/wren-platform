'use strict';
/**
 * b760 (16 Dec 2026) — the ONE place for statutory pay figures.
 *
 * Every figure was read off gov.uk on 16 Dec 2026 (not taken from a brief or from memory):
 *   [A] https://www.gov.uk/guidance/rates-and-thresholds-for-employers-2026-to-2027   (6 Apr 2026 to 5 Apr 2027)
 *   [B] https://www.gov.uk/national-minimum-wage-rates
 *   [C] https://www.gov.uk/workplace-pensions/what-you-your-employer-and-the-government-pay
 *   [D] https://www.gov.uk/workplace-pensions/joining-a-workplace-pension
 *   [E] https://www.gov.uk/government/publications/minimum-wage-rates-for-2027
 *   [F] https://www.gov.uk/statutory-sick-pay/what-youll-get
 *
 * To add a tax year: add a row to TAX_YEARS and (each April) a row to MIN_WAGE. Nothing else in Wren
 * may type one of these numbers: payroll-engine.js, payroll-file.js, finance-wages.js and
 * payroll-costs.js all read them from here.
 *
 * Tax, NI and pension from these are ESTIMATES for planning (basic rate only, no tax codes, no NI
 * letters, no student loans). Paycheck works out the real figures.
 */

const TAX_YEARS = [
  {
    label: '2026-27', from: '2026-04-06', to: '2027-04-05',
    source: 'https://www.gov.uk/guidance/rates-and-thresholds-for-employers-2026-to-2027',
    personal_allowance_annual: 12570,           // [A] "£1,048 per month, £12,570 per year"
    basic_rate: 0.20,                           // [A] "Basic tax rate: 20%"
    ni: {
      primary_threshold_monthly: 1048,          // [A] "Primary threshold: £242 per week, £1,048 per month"
      upper_earnings_limit_monthly: 4189,       // [A] "Upper earnings limit: ... £4,189 per month"
      employee_rate: 0.08,                      // [A] category A: 8% between the primary threshold and the upper limit
      employee_rate_above_uel: 0.02,            // [A] category A: 2% above
      secondary_threshold_monthly: 417,         // [A] "Secondary threshold: £96 per week, £417 per month, £5,000 per year"
      employer_rate: 0.15,                      // [A] category A: 15%
      employment_allowance_annual: 10500,       // [A] "Employment Allowance for 2026 to 2027 is £10,500" (not applied to the estimates)
    },
    pension: {                                  // automatic enrolment
      trigger_annual: 10000,                    // [D] "you earn at least £10,000 per year"
      min_age: 22,                              // [D] "aged between 22 and State Pension age"
      qualifying_lower_annual: 6240,            // [C] "total earnings between £6,240 and £50,270 a year"
      qualifying_upper_annual: 50270,
      employee_rate: 0.05,                      // [C] minimum: employer 3%, worker 5%, total 8%
      employer_rate: 0.03,
    },
    ssp: {
      weekly: 123.25,                           // [A][F] "£123.25 or 80% of the employee's average weekly earnings, whichever is lower"
      earnings_share: 0.80,
      from_day_one: true,                       // [A] "for each day they're off work from the first day of illness"
      max_weeks: 28,
    },
  },
];

/** National Minimum Wage, by the date the rate starts. [B] "The rates change on 1 April every year." */
const MIN_WAGE = [
  { from: '2026-04-01', source: 'https://www.gov.uk/national-minimum-wage-rates', age21: 12.71, age18: 10.85, under18: 8.00, apprentice: 8.00 },
  // [B] row "April 2027" and [E] (Low Pay Commission, accepted in full by the Government)
  { from: '2027-04-01', source: 'https://www.gov.uk/government/publications/minimum-wage-rates-for-2027', age21: 13.21, age18: 11.27, under18: 8.31, apprentice: 8.31 },
];

const ymdOf = v => (!v ? null : typeof v === 'string' ? v.slice(0, 10)
  : `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`);
const todayYmd = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());

/** The tax year a date falls in. A date outside every row uses the nearest row and says so (`exact: false`). */
function taxYearFor(ymd) {
  const d = ymdOf(ymd) || todayYmd();
  const hit = TAX_YEARS.find(y => d >= y.from && d <= y.to);
  if (hit) return { ...hit, exact: true };
  const near = d < TAX_YEARS[0].from ? TAX_YEARS[0] : TAX_YEARS[TAX_YEARS.length - 1];
  return { ...near, exact: false };
}

/** The minimum wage row in force on a date, or null when Wren holds no row that early. */
function minWageRowFor(ymd) {
  const d = ymdOf(ymd) || todayYmd();
  let row = null;
  for (const r of MIN_WAGE) if (r.from <= d) row = r;
  return row;
}

function ageOn(dob, on) {
  const b = ymdOf(dob), d = ymdOf(on);
  if (!b || !d) return null;
  let a = Number(d.slice(0, 4)) - Number(b.slice(0, 4));
  if (d.slice(5) < b.slice(5)) a -= 1;
  return a;
}
const addYear = s => `${Number(s.slice(0, 4)) + 1}${s.slice(4)}`;

/**
 * The legal minimum hourly rate for one person on one date.
 *   who = { dob, employedFrom, apprentice: {start, end?} | null, saysApprentice: boolean }
 * Returns { ok: true, rate, band } or { ok: false, why } ("can't check"). A missing or impossible date of
 * birth, or a record that says "apprentice" with no apprenticeship dates, is never passed as fine.
 * The band is a word ("21 and over"), never an age or a date of birth.
 */
function minWageOn(who, on) {
  const d = ymdOf(on);
  const row = minWageRowFor(d);
  if (!row) return { ok: false, why: `Wren holds no minimum wage rates before ${MIN_WAGE[0].from}` };
  const dob = ymdOf(who && who.dob);
  if (!dob) return { ok: false, why: 'no date of birth on the record' };
  const age = ageOn(dob, d);
  const started = ymdOf(who.employedFrom);
  if (age == null || age < 14 || age > 90 || (started && dob >= started)) return { ok: false, why: 'the date of birth on the record cannot be right' };
  const ap = who.apprentice && ymdOf(who.apprentice.start) ? { start: ymdOf(who.apprentice.start), end: ymdOf(who.apprentice.end) } : null;
  if (who.saysApprentice && !ap) return { ok: false, why: 'the record says apprentice but there is no apprenticeship record with a start date' };
  if (ap && ap.start <= d && (!ap.end || ap.end >= d)) {
    // [B] apprentice rate: aged under 19, or 19 or over and in the first year of the apprenticeship
    if (age < 19) return { ok: true, rate: row.apprentice, band: 'apprentice under 19', source: row.source };
    if (d < addYear(ap.start)) return { ok: true, rate: row.apprentice, band: 'apprentice in the first year', source: row.source };
  }
  if (age >= 21) return { ok: true, rate: row.age21, band: '21 and over', source: row.source };
  if (age >= 18) return { ok: true, rate: row.age18, band: '18 to 20', source: row.source };
  return { ok: true, rate: row.under18, band: 'under 18', source: row.source };
}

/**
 * Check a person's hourly pay against the minimum on every day of [from, to].
 *   rateOn(ymd) → the hourly rate they are paid that day (null = unknown)
 * Returns { status: 'ok' | 'below' | 'cant_check', message, min, paid, from? } — the first day it fails.
 */
function minWageCheck(who, from, to, rateOn) {
  const DAY = 86400000, t0 = Date.parse(`${ymdOf(from)}T00:00:00Z`), t1 = Date.parse(`${ymdOf(to)}T00:00:00Z`);
  let last = null;
  for (let t = t0; t <= t1; t += DAY) {
    const d = new Date(t).toISOString().slice(0, 10);
    const m = minWageOn(who, d);
    if (!m.ok) return { status: 'cant_check', message: `Minimum wage: can't check (${m.why}).` };
    const paid = rateOn(d);
    if (paid == null || !(Number(paid) > 0)) return { status: 'cant_check', message: "Minimum wage: can't check (no hourly rate, or no weekly hours to turn a salary into one)." };
    if (Number(paid) + 0.0001 < m.rate) {
      // Never print the day it starts unless it is the public 1 April change: any other day is a birthday
      // or an apprenticeship anniversary, and a date of birth must not be readable off a list.
      const when = t === t0 ? 'for these dates' : MIN_WAGE.some(r => r.from === d) ? `from ${d} (the April rates)` : 'from part-way through these dates (a birthday, or the end of the first apprenticeship year)';
      return { status: 'below', min: m.rate, paid: Number(paid), band: m.band,
        message: `Below the minimum wage ${when}: paid £${Number(paid).toFixed(2)} an hour, the rate for "${m.band}" is £${m.rate.toFixed(2)}.` };
    }
    last = m;
  }
  return { status: 'ok', min: last ? last.rate : null, band: last ? last.band : null, message: last ? `At or above the minimum wage (£${last.rate.toFixed(2)}, ${last.band}).` : '' };
}

/**
 * Statutory Sick Pay for some sick days, as an estimate.
 *   weeklyEarnings: average weekly earnings (Wren uses the contract: annual pay / 52)
 *   qualifyingDays: days a week they normally work (their pattern), 1..7
 *   days: sick days that fall on working days
 * [A]: the weekly rate (or 80% of average weekly earnings if lower) divided by the qualifying days in the
 * week, for each day off from the first day. The daily table on [A] rounds the total UP to the penny.
 */
function sspEstimate({ weeklyEarnings, qualifyingDays, days, on }) {
  const y = taxYearFor(on).ssp;
  const qd = Math.min(7, Math.max(1, Math.round(Number(qualifyingDays) || 5)));
  const n = Math.max(0, Number(days) || 0);
  const capped = weeklyEarnings != null && Number(weeklyEarnings) > 0 && Number(weeklyEarnings) * y.earnings_share < y.weekly;
  const weekly = capped ? Number(weeklyEarnings) * y.earnings_share : y.weekly;
  const daily = weekly / qd;
  const amount = Math.ceil(daily * n * 100 - 1e-6) / 100;
  return { amount, weekly: Math.round(weekly * 100) / 100, daily, qualifyingDays: qd, days: n, basis: capped ? '80% of average weekly earnings' : `the standard £${y.weekly.toFixed(2)} a week` };
}

/**
 * Estimated deductions on one month's gross (pence in, pence out). `fraction` scales the monthly
 * thresholds for a period that is not one pay month (1 = a month).
 *   opts: { on, fraction, pensionEligible (false = not in the scheme), employeePensionRate (a share, e.g. 0.05) }
 */
function estimateDeductions(grossPence, opts = {}) {
  const y = taxYearFor(opts.on), f = opts.fraction == null ? 1 : Number(opts.fraction);
  const gross = Math.max(0, Number(grossPence) || 0);
  const p = v => Math.round(v * 100 * f);
  const pa = p(y.personal_allowance_annual / 12), pt = p(y.ni.primary_threshold_monthly), uel = p(y.ni.upper_earnings_limit_monthly), st = p(y.ni.secondary_threshold_monthly);
  const tax = Math.round(Math.max(0, gross - pa) * y.basic_rate);
  const ni = Math.round(Math.max(0, Math.min(gross, uel) - pt) * y.ni.employee_rate + Math.max(0, gross - uel) * y.ni.employee_rate_above_uel);
  const employerNi = Math.round(Math.max(0, gross - st) * y.ni.employer_rate);
  // Automatic enrolment: only above the earnings trigger, and only on qualifying earnings (the band).
  const lower = p(y.pension.qualifying_lower_annual / 12), upper = p(y.pension.qualifying_upper_annual / 12), trigger = p(y.pension.trigger_annual / 12);
  const enrolled = opts.pensionEligible !== false && gross >= trigger;
  const qualifying = enrolled ? Math.max(0, Math.min(gross, upper) - lower) : 0;
  const eeRate = opts.employeePensionRate != null && Number(opts.employeePensionRate) > 0 ? Number(opts.employeePensionRate) : y.pension.employee_rate;
  const pension = Math.round(qualifying * eeRate);
  const employerPension = Math.round(qualifying * y.pension.employer_rate);
  return { tax_pence: tax, ni_pence: ni, employer_ni_pence: employerNi, pension_pence: pension, employer_pension_pence: employerPension,
    net_pence: gross - tax - ni - pension, pension_enrolled: enrolled, tax_year: y.label, exact_year: y.exact };
}

/** A plain description of the figures in force, for a page footer or a file header. */
function describe(on) {
  const y = taxYearFor(on), m = minWageRowFor(on);
  return {
    tax_year: y.label, exact_year: y.exact, source: y.source,
    lines: [
      `Tax year ${y.label} (gov.uk rates and thresholds for employers).`,
      `Employee National Insurance: ${y.ni.employee_rate * 100}% above £${y.ni.primary_threshold_monthly.toLocaleString('en-GB')} a month.`,
      `Employer National Insurance: ${y.ni.employer_rate * 100}% above £${y.ni.secondary_threshold_monthly} a month (Employment Allowance not taken off).`,
      `Pension: automatic enrolment above £${y.pension.trigger_annual.toLocaleString('en-GB')} a year; ${y.pension.employee_rate * 100}% from the worker and ${y.pension.employer_rate * 100}% from the employer on earnings between £${y.pension.qualifying_lower_annual.toLocaleString('en-GB')} and £${y.pension.qualifying_upper_annual.toLocaleString('en-GB')} a year.`,
      `Statutory Sick Pay: £${y.ssp.weekly.toFixed(2)} a week, or 80% of average weekly earnings if lower, from the first day.`,
      m ? `Minimum wage from ${m.from}: £${m.age21.toFixed(2)} (21 and over), £${m.age18.toFixed(2)} (18 to 20), £${m.under18.toFixed(2)} (under 18), £${m.apprentice.toFixed(2)} (apprentice under 19 or in the first year).` : 'Minimum wage: no rates held for this date.',
    ],
  };
}

/** The old PAYE constant block's shape, for code that still reads it (payroll-costs.js). Figures from TAX_YEARS. */
function legacyPaye(on) {
  const y = taxYearFor(on);
  return {
    personal_allowance_annual_pence: y.personal_allowance_annual * 100,
    basic_rate: y.basic_rate,
    ni_primary_threshold_monthly_pence: y.ni.primary_threshold_monthly * 100,
    ni_secondary_threshold_monthly_pence: y.ni.secondary_threshold_monthly * 100,
    ni_employee_rate: y.ni.employee_rate,
    ni_employer_rate: y.ni.employer_rate,
    pension_employee_default: y.pension.employee_rate,
    pension_employer_default: y.pension.employer_rate,
    avg_month_days: 30.4375,
  };
}

module.exports = { TAX_YEARS, MIN_WAGE, taxYearFor, minWageRowFor, minWageOn, minWageCheck, ageOn, sspEstimate, estimateDeductions, describe, legacyPaye };
