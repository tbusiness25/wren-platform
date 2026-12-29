'use strict';
/**
 * ahead/learn.js (24 Dec 2026, night build "insight") — when does the office usually do a thing? Pure sums: no
 * database, no model, no names. scripts/insight/ahead-test.js plants habits and noise and counts the mistakes.
 *
 * THE QUESTION. A job was done on days that were 3, 4, 4 and 8 days before the 1st. Is that a habit, or could any four
 * days have looked like that? If n days fall anywhere in a cycle of L days, the chance that they all land inside some
 * stretch of w days is about n × (w / L)^(n-1). A habit is only called one when that is 1 in 20 or less.
 *
 * HABITS CHANGE. All the recent times are tried first; if they do not hang together, the newest five, four and three are
 * tried on their own (so a move from the 24th to the 1st is learnt in a few months), and each extra try has to clear a
 * higher bar, because looking more often finds more by luck.
 */
const { binomTail } = require('../chance');
const MIN_TIMES = 3;        // fewer than this: Wren says it has not seen enough
const HABIT_P = 0.05;       // 1 in 20
const DONE_SHARE = 0.6;     // a thing done in fewer than six of ten cycles is not a routine

const median = (l) => { const a = [...l].sort((x, y) => x - y), m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };

/** The chance that this many offsets (in days, any origin) would sit this close together by luck. cycle = days in a cycle. */
function togetherByLuck(offsets, cycle) {
  const n = offsets.length;
  if (n < 2) return 1;
  const w = Math.max(...offsets) - Math.min(...offsets) + 1;
  return w >= cycle ? 1 : Math.min(1, n * Math.pow(w / cycle, n - 1));
}

/**
 * offsets: oldest first, one per time it was done, in days from that cycle's anchor (the 1st, the term's start, a Monday).
 * → { habit, times, usual, from, to, luck, changed }   usual = the middle one; from/to = the earliest and latest.
 */
function habit(offsets, cycle, { keep = 6 } = {}) {
  const all = offsets.filter(Number.isFinite), recent = all.slice(-keep);
  const none = { habit: false, times: all.length, usual: all.length ? median(recent) : null, from: null, to: null, luck: 1, changed: false };
  if (all.length < MIN_TIMES) return none;
  let tries = 0;
  for (let k = recent.length; k >= MIN_TIMES; k--) {
    tries++;
    const part = recent.slice(-k);
    const sets = [part];
    if (k >= 5) { const m = median(part); let far = 0; part.forEach((x, i) => { if (Math.abs(x - m) > Math.abs(part[far] - m)) far = i; }); sets.push(part.filter((_, i) => i !== far)); }   // one odd month
    for (let i = 0; i < sets.length; i++) {
      const luck = Math.min(1, togetherByLuck(sets[i], cycle) * tries * (i ? k : 1));   // choosing which one to leave out is k more looks
      if (luck <= HABIT_P) {
        const s = sets[i];
        // six days can hang together and still be two habits, the old one and the new one: the newest three or more on
        // one side, everything before them clearly on the other. Then it is the new one that counts.
        for (let m = k - 1; !i && m >= MIN_TIMES; m--) {
          const now = part.slice(-m), was = part.slice(0, -m), lo = Math.min(...now), hi = Math.max(...now);
          if ((was.every(x => x < lo - 2) || was.every(x => x > hi + 2)) && togetherByLuck(now, cycle) * (tries + k - m) <= HABIT_P) {
            return { habit: true, times: m, usual: Math.round(median(now)), from: lo, to: hi, luck: togetherByLuck(now, cycle), changed: true };
          }
        }
        return { habit: true, times: k, usual: Math.round(median(s)), from: Math.min(...s), to: Math.max(...s), luck, changed: k < recent.length };
      }
    }
  }
  return none;
}

/** Was it done in enough of the cycles since the first time to be called a routine? */
const routine = (doneCycles, cyclesSinceFirst) => cyclesSinceFirst > 0 && doneCycles / cyclesSinceFirst >= DONE_SHARE;

/**
 * Something the office works on, as the list of open days it was touched. days: 'YYYY-MM-DD' in order; open: every open
 * day looked at, in order. → { kind: 'most_days' | 'weekday' | 'month_end' | 'month_start' | null, … }
 * Four questions are asked of each, so each has to clear a quarter of 1 in 20.
 */
function rhythmOf(days, open) {
  const idx = new Map(open.map((d, i) => [d, i])), did = days.filter(d => idx.has(d));
  const n = did.length, N = open.length;
  if (n < 6 || N < 20) return { kind: null, days: n, of: N };
  const share = n / N, last = did[n - 1], gap = N - 1 - idx.get(last), dow = (d) => new Date(d + 'T12:00:00Z').getUTCDay();
  const out = { kind: null, days: n, of: N, last, gap, share };
  if (share >= 0.75) return { ...out, kind: 'most_days', quiet: gap >= 3 && Math.pow(1 - share, gap) <= 0.02 };
  const bar = HABIT_P / 4;
  let best = null;
  for (let w = 1; w <= 5; w++) {
    const here = open.filter(d => dow(d) === w).length, k = did.filter(d => dow(d) === w).length;
    const p = binomTail(n, k, here / N) * 5;
    if (here && k / here >= DONE_SHARE && p <= bar && (!best || p < best.p)) best = { kind: 'weekday', weekday: w, on: k, chances: here, p };
  }
  if (best) return { ...out, ...best };
  for (const [kind, test] of [['month_end', (d) => new Date(Date.parse(d + 'T12:00:00Z') + 7 * 864e5).getUTCDate() <= 7], ['month_start', (d) => Number(d.slice(8)) <= 7]]) {
    const here = open.filter(test).length, k = did.filter(test).length;
    if (here && k >= 4 && binomTail(n, k, here / N) * 2 <= bar) return { ...out, kind, on: k, chances: here };
  }
  return out;
}

/**
 * The screens opened before a job, time after time. before: one Set of screen keys per time it was done;
 * otherwise: one Set per ordinary stretch of the same length. A screen counts when it came up every time (or all but one
 * of five or more) and that would be luck 1 time in 20 at most, allowing for how many screens there are.
 */
function usualScreens(before, otherwise) {
  const n = before.length;
  if (n < MIN_TIMES || otherwise.length < 8) return [];
  const all = new Set(before.flatMap(s => [...s])), need = n >= 5 ? n - 1 : n, out = [];
  for (const k of all) {
    const seen = before.filter(s => s.has(k)).length;
    if (seen < need) continue;
    const usual = (otherwise.filter(s => s.has(k)).length + 1) / (otherwise.length + 2);   // never nought: "not seen" is not "never happens"
    const p = binomTail(n, seen, usual) * Math.max(1, Math.min(all.size, 10));
    if (p <= HABIT_P) out.push({ key: k, seen, of: n, usual, p });
  }
  return out.sort((a, b) => a.p - b.p);
}

module.exports = { habit, togetherByLuck, routine, rhythmOf, usualScreens, median, MIN_TIMES, HABIT_P, DONE_SHARE };
