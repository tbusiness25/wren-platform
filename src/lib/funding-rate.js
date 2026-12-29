'use strict';

// The entitlement types Wren uses. 'two_year' is the legacy spelling still on older rows.
const TYPES = {
  none: { label: 'Not funded', rateKey: null },
  under_2: { label: 'Under 2 (working parent)', rateKey: 'rate_under_2' },
  '2yr_working': { label: '2-year-old (working parent)', rateKey: 'rate_2yr_working_parents' },
  '2yr_disadvantaged': { label: '2-year-old (disadvantaged)', rateKey: 'rate_2yr_disadvantaged' },
  two_year: { label: '2-year-old (legacy row)', rateKey: 'rate_2yr_working_parents' },
  universal: { label: 'Universal 15 (3-4)', rateKey: 'rate_3yr_universal' },
  extended: { label: 'Extended 30 (3-4)', rateKey: 'rate_3yr_extended' },
};

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/** The hourly rate a term pays for an entitlement. 0 when unfunded or the rate is unset. */
function rateFor(term, fundingType) {
  const t = TYPES[fundingType];
  if (!t || !t.rateKey || !term) return 0;
  return num(term[t.rateKey]);
}

/** Age band on a given date — the LA counts age at the start of the funding period. */
function ageBand(dob, onDate) {
  if (!dob) return 'unknown';
  const d = new Date(dob), on = new Date(onDate || Date.now());
  if (isNaN(d) || isNaN(on)) return 'unknown';
  let years = on.getFullYear() - d.getFullYear();
  const m = on.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && on.getDate() < d.getDate())) years--;
  if (years < 2) return 'under_2';
  if (years < 3) return 'two';
  if (years < 5) return 'three_four';
  return 'over_5';
}

/**
 * Which entitlement an age band can hold.
 * Under-2 and two-year-old funded places exist only for eligible working parents, so the
 * category follows from the age. A 3-4 year old may be on either, so this never overrides one.
 */
function expectedTypeFor(band, currentType) {
  if (band === 'under_2') return 'under_2';
  if (band === 'two') return (currentType === '2yr_disadvantaged') ? '2yr_disadvantaged' : '2yr_working';
  return null;   // 3-4 (and anything else): universal or extended, both legitimate — caller decides
}

/** True when the row's entitlement cannot be right for the child's age. */
function mismatched(band, fundingType) {
  if (!fundingType || fundingType === 'none') return false;
  const want = expectedTypeFor(band, fundingType);
  return !!want && want !== fundingType;
}

module.exports = { TYPES, rateFor, ageBand, expectedTypeFor, mismatched };
