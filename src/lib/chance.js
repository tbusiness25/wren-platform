'use strict';
/**
 * chance.js (24 Dec 2026, night build "insight") — the one place Wren works out "could this just be luck?"
 *
 * Used by staff-patterns.js, absence-picture.js, pattern-watch and ahead. binomTail and poissonTail were written for
 * b754 in staff-patterns.js and moved here unchanged. Nothing in this file knows what it is counting.
 *
 * WHY standsOut() EXISTS. Test 18 people for three patterns each at "1 in 20" and two or three will look odd every
 * single time, with nothing going on. So the tests are judged together (Benjamini and Hochberg's method): a pattern
 * stands out only if it would still be unusual given how many were looked at. The rest are shown as "could be
 * chance", with the number luck alone would be expected to throw up.
 */
function lnFact(n) { let s = 0; for (let i = 2; i <= n; i++) s += Math.log(i); return s; }
const lnChoose = (n, k) => lnFact(n) - lnFact(k) - lnFact(n - k);

/** P(X >= k) for X ~ Binomial(n, p). */
function binomTail(n, k, p) {
  if (k <= 0) return 1; if (k > n) return 0; if (p <= 0) return 0; if (p >= 1) return 1;
  let s = 0;
  for (let i = k; i <= n; i++) s += Math.exp(lnChoose(n, i) + i * Math.log(p) + (n - i) * Math.log(1 - p));
  return Math.min(1, s);
}
/** P(X >= k) for X ~ Poisson(lambda). */
function poissonTail(k, lambda) {
  if (k <= 0) return 1; if (lambda <= 0) return 0;
  let s = 0, term = Math.exp(-lambda);
  for (let i = 0; i < k; i++) { s += term; term *= lambda / (i + 1); }
  return Math.max(0, 1 - s);
}
/** One-sided Fisher exact: is a of n1 more than b of n0 would explain? P of a split at least this lopsided. */
function fisherTail(a, n1, b, n0) {
  const N = n1 + n0, K = a + b;
  if (!n1 || !n0 || !K) return 1;
  let s = 0;
  for (let i = a; i <= Math.min(n1, K); i++) if (K - i <= n0) s += Math.exp(lnChoose(n1, i) + lnChoose(n0, K - i) - lnChoose(N, K));
  return Math.min(1, s);
}
/** "about 1 in 5" from a probability. */
function oneIn(p) {
  if (!(p > 0)) return 'almost never';
  if (p >= 0.5) return `about ${Math.round(p * 10)} in 10`;
  return `about 1 in ${Math.max(2, Math.round(1 / p))}`;
}
/** "about 0.3" / "almost never" for an expected count. */
const byChance = x => (x < 0.05 ? 'almost never' : `about ${Math.round(x * 10) / 10}`);

/**
 * Judge many tests together. tests: [{ p, … }]. Returns { count, line, by_luck } and sets t.stands_out on each.
 * `rate` is the share of the ones that stand out which could still be luck (0.2 = one in five).
 */
function standsOut(tests, rate = 0.2) {
  const real = tests.filter(t => Number.isFinite(t.p));
  const sorted = [...real].sort((a, b) => a.p - b.p);
  let line = 0;
  sorted.forEach((t, i) => { if (t.p <= ((i + 1) / sorted.length) * rate) line = t.p; });
  // never call something that would happen more than 1 time in 20 on its own, however few tests were run
  const cut = Math.min(line, 0.05);
  tests.forEach(t => { t.stands_out = Number.isFinite(t.p) && cut > 0 && t.p <= cut; });
  return { count: real.length, line: cut, by_luck: Math.round(real.length * 0.05 * 10) / 10 };
}

module.exports = { lnFact, binomTail, poissonTail, fisherTail, oneIn, byChance, standsOut };
