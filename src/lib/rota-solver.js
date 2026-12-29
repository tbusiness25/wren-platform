'use strict';
const S = require('./rota-statutory');

const LUNCH_FROM = 11 * 60;
const LUNCH_TO = 15 * 60;               // latest start; the cost pulls lunches towards 12:30
const IDEAL_LUNCH = 12 * 60 + 30;

/** Possible lunch starts for a shift, on the half hour. */
function lunchOptions(p) {
  if (!p.breakMins) return [null];
  if (p.fixedBreak != null) return [p.fixedBreak];
  const out = [];
  for (let t = LUNCH_FROM; t <= LUNCH_TO; t += 30) {
    if (t >= p.start + 120 && t + p.breakMins <= p.end - 60) out.push(t);
  }
  if (p.prefBreak != null && !out.includes(p.prefBreak) && p.prefBreak >= p.start && p.prefBreak + p.breakMins <= p.end) out.push(p.prefBreak);
  if (!out.length) {                    // a short or odd shift: the middle of it
    out.push(Math.round((p.start + (p.end - p.start - p.breakMins) / 2) / 30) * 30);
  }
  return out.sort((a, b) => a - b);
}

/** Is person `s` able to leave room-slot without breaking the room they leave? */
function donorSafe(donorOn, mover, counts, ratios) {
  const rest = donorOn.filter(x => x !== mover);
  const total = counts.under2 + counts.two + counts.threePlus;
  if (!total) return true;
  const qts = rest.some(x => x.qts13) && rest.some(x => !x.qts13 && x.level >= 3);
  if (rest.length < S.requiredFor(counts, ratios, qts)) return false;
  const before = S.qualificationState(counts, donorOn).state;
  const after = S.qualificationState(counts, rest).state;
  return !(before === 'pass' && after !== 'pass');
}

/**
 * Lunch cover: slot by slot, move spare people into short (or unqualified) rooms, preferring whoever
 * covered the half hour before, then merge each person's consecutive slots into blocks.
 * Mutates shifts[].covers.
 */
function placeCovers(day, shifts) {
  const ratios = S.effectiveRatios(day.ratios);
  for (const s of shifts) s.covers = [];
  if (day.rooms.length < 2) return;
  const covering = [];                    // slot -> Map(staffId -> room)
  for (let i = 0; i < S.SLOTS; i++) {
    const prev = covering[i - 1] || new Map();
    const now = new Map();
    const floor = new Map(day.rooms.map(r => [r.id, []]));
    for (const s of shifts) {
      if (!s.counts) continue;
      const w = S.whereIs(s, i, true);
      if (w && !w.onBreak && floor.has(w.room)) floor.get(w.room).push(s);
    }
    const need = rid => {
      const c = S.countsIn(day.children, i, rid), on = floor.get(rid);
      const total = c.under2 + c.two + c.threePlus;
      if (!total) return { short: 0, qual: false };
      const qts = on.some(x => x.qts13) && on.some(x => !x.qts13 && x.level >= 3);
      return { short: Math.max(0, S.requiredFor(c, ratios, qts) - on.length), qual: S.qualificationState(c, on).state === 'fail' };
    };
    for (const r of day.rooms) {
      for (let guard = 0; guard < 12; guard++) {
        const n = need(r.id);
        if (!n.short && !n.qual) break;
        let best = null;
        for (const d of day.rooms) {
          if (d.id === r.id) continue;
          for (const m of floor.get(d.id)) {
            if (now.has(m.staffId) || !donorSafe(floor.get(d.id), m, S.countsIn(day.children, i, d.id), ratios)) continue;
            // a qualification gap is only worth a move if this person closes it
            if (!n.short && S.qualificationState(S.countsIn(day.children, i, r.id), floor.get(r.id).concat(m)).state === 'fail') continue;
            const score = (prev.get(m.staffId) === r.id ? 100 : 0) + (S.qualificationState(S.countsIn(day.children, i, r.id), floor.get(r.id).concat(m)).state === 'pass' ? 20 : 0) + (m.level >= 2 ? 1 : 0);
            if (!best || score > best.score || (score === best.score && m.staffId < best.m.staffId)) best = { m, d, score };
          }
        }
        if (!best) break;
        floor.set(best.d.id, floor.get(best.d.id).filter(x => x !== best.m));
        floor.get(r.id).push(best.m);
        now.set(best.m.staffId, r.id);
      }
    }
    covering.push(now);
  }
  for (const s of shifts) {
    for (let i = 0; i < S.SLOTS; i++) {
      const room = covering[i].get(s.staffId);
      if (room == null) continue;
      const last = s.covers[s.covers.length - 1];
      if (last && last.room === room && last.to === S.slotStart(i)) last.to += S.SLOT;
      else s.covers.push({ from: S.slotStart(i), to: S.slotStart(i) + S.SLOT, room });
    }
  }
}

function buildShifts(day, people, choice) {
  return people.map((p, k) => ({
    staffId: p.staffId, room: choice[k].room, start: p.start, end: p.end, breakStart: choice[k].lunch, breakMins: p.breakMins,
    covers: [], counts: p.counts, level: p.level, pfa: p.pfa, qts13: p.qts13,
  }));
}

/** Shortfall no arrangement could remove: more adults needed in a half hour than are on shift at all. */
function unavoidable(day, people) {
  const ratios = S.effectiveRatios(day.ratios);
  let n = 0;
  for (let i = 0; i < S.SLOTS; i++) {
    const here = people.filter(p => p.counts && S.overlaps(p.start, p.end, i));
    const qts = here.some(p => p.qts13);
    const need = day.rooms.reduce((a, r) => { const c = S.countsIn(day.children, i, r.id); return a + (c.under2 + c.two + c.threePlus ? S.requiredFor(c, ratios, qts) : 0); }, 0);
    n += Math.max(0, need - here.length);
  }
  return n;
}

/** [shortfall, firstAid, qualification, soft] — compared left to right. */
function cost(day, people, choice) {
  const shifts = buildShifts(day, people, choice);
  placeCovers(day, shifts);
  const e = S.evaluateDay({ ...day, shifts });
  let soft = e.totals.tightRoomSlots * 3 + e.totals.qualUnknown * 2 + e.totals.loneAdultSlots * 40;
  shifts.forEach((s, k) => {
    const p = people[k], c = choice[k];
    if (p.counts) {
      if (p.homeRoom != null && c.room !== p.homeRoom) soft += 24;
      if (p.lastRoom != null && c.room !== p.lastRoom) soft += 6;
      if (p.prefRoom != null && c.room !== p.prefRoom) soft += 60;
    }
    if (c.lunch != null) {
      if (p.prefBreak != null && c.lunch !== p.prefBreak) soft += 4;
      if (p.learntBreak != null && c.lunch !== p.learntBreak) soft += 14;
      soft += Math.abs(c.lunch - IDEAL_LUNCH) / 60;
    }
    soft += s.covers.length * 5 + s.covers.reduce((a, x) => a + (x.to - x.from) / S.SLOT, 0);
  });
  return { v: [e.totals.shortPersonSlots, e.totals.pfaFail, e.totals.qualFail, Math.round(soft * 10) / 10], shifts, evaluation: e };
}

const better = (a, b) => { for (let i = 0; i < a.length; i++) { if (a[i] !== b[i]) return a[i] < b[i]; } return false; };
const sameHard = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

function roomsFor(day, p) {
  if (p.fixedRoom !== undefined) return [p.fixedRoom];
  if (!p.counts) return [p.homeRoom != null ? p.homeRoom : null];   // not in ratio: leave them where they are
  return day.rooms.map(r => r.id);
}

function improve(day, people, start, memo) {
  const score = ch => {
    const k = signature(ch);
    let hit = memo.get(k);
    if (!hit) { hit = cost(day, people, ch); memo.set(k, hit); }
    return hit;
  };
  let choice = start.map(c => ({ ...c }));
  let cur = score(choice);
  for (let pass = 0; pass < 25; pass++) {
    let moved = false;
    for (let k = 0; k < people.length; k++) {
      for (const room of roomsFor(day, people[k])) {
        for (const lunch of lunchOptions(people[k])) {
          if (room === choice[k].room && lunch === choice[k].lunch) continue;
          const trial = choice.slice(); trial[k] = { room, lunch };
          const c = score(trial);
          if (better(c.v, cur.v)) { choice = trial; cur = c; moved = true; }
        }
      }
    }
    // swaps: two people exchange rooms, or lunch times
    for (let a = 0; a < people.length; a++) {
      for (let b = a + 1; b < people.length; b++) {
        const A = choice[a], B = choice[b];
        const trials = [];
        if (A.room !== B.room && people[a].counts && people[b].counts) trials.push([{ room: B.room, lunch: A.lunch }, { room: A.room, lunch: B.lunch }]);
        if (A.lunch !== B.lunch && lunchOptions(people[a]).includes(B.lunch) && lunchOptions(people[b]).includes(A.lunch)) trials.push([{ room: A.room, lunch: B.lunch }, { room: B.room, lunch: A.lunch }]);
        for (const [x, y] of trials) {
          const trial = choice.slice(); trial[a] = x; trial[b] = y;
          const c = score(trial);
          if (better(c.v, cur.v)) { choice = trial; cur = c; moved = true; break; }
        }
      }
    }
    if (!moved) break;
  }
  return { choice, ...cur };
}

function seededRandom(seed) { let x = seed >>> 0 || 1; return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 4294967296; }; }

function startPoint(day, people, variant, rnd) {
  const load = new Map();
  return people.map(p => {
    const rooms = roomsFor(day, p);
    const opts = lunchOptions(p);
    let room = [p.prefRoom, variant === 'last' ? p.lastRoom : null, p.homeRoom, p.lastRoom].find(r => r != null && rooms.includes(r));
    if (room === undefined) room = rooms[0];
    let lunch;
    if (rnd) { room = rooms[Math.floor(rnd() * rooms.length)]; lunch = opts[Math.floor(rnd() * opts.length)]; }
    else if (p.fixedBreak != null) lunch = p.fixedBreak;
    else if (p.learntBreak != null && opts.includes(p.learntBreak)) lunch = p.learntBreak;
    else if (p.prefBreak != null && opts.includes(p.prefBreak)) lunch = p.prefBreak;
    else {
      // spread lunches: the least used start so far
      const order = variant === 'late' ? opts.slice().reverse() : opts;
      lunch = order.reduce((best, t) => ((load.get(t) || 0) < (load.get(best) || 0) ? t : best), order[0]);
    }
    if (lunch != null) for (let t = lunch; t < lunch + p.breakMins; t += 30) load.set(t, (load.get(t) || 0) + 1);
    return { room, lunch };
  });
}

const signature = choice => choice.map(c => `${c.room}@${c.lunch}`).join('|');

/**
 * Solve one day.
 * day: { rooms, children, ratios, pfaRegisterHeld }
 * people: [{ staffId, start, end, breakMins, prefBreak, learntBreak, homeRoom, lastRoom, prefRoom, counts, level, pfa, qts13 }]
 * Returns { options: [{ id, shifts, evaluation, cost }] } best first. Every option has the SAME
 * hard-rule result, so choosing between them can only ever be a matter of taste.
 */
function solveDay(day, people, opts = {}) {
  const sorted = people.slice().sort((a, b) => a.staffId - b.staffId);
  if (!sorted.length) {
    const e = S.evaluateDay({ ...day, shifts: [] });
    return { options: [{ id: 'A', shifts: [], evaluation: e, cost: [e.totals.shortPersonSlots, e.totals.pfaFail, e.totals.qualFail, 0] }] };
  }
  const memo = new Map();
  const results = ['home', 'last', 'late'].map(v => improve(day, sorted, startPoint(day, sorted, v), memo));
  const floor = unavoidable(day, sorted);
  // restarts only while something that COULD be fixed is still broken
  const hardBad = r => r.v[0] > floor || r.v[1] || r.v[2];
  const restarts = opts.restarts == null ? 8 : opts.restarts;
  if (results.every(hardBad)) {
    let best = results.reduce((a, r) => (better(r.v, a.v) ? r : a)), stale = 0;
    for (let n = 1; n <= restarts && stale < 3; n++) {
      const r = improve(day, sorted, startPoint(day, sorted, 'home', seededRandom(n * 7919)), memo);
      results.push(r);
      if (!hardBad(r)) break;
      if (better(r.v.slice(0, 3), best.v.slice(0, 3))) { best = r; stale = 0; } else stale++;
    }
  }
  results.sort((a, b) => (better(a.v, b.v) ? -1 : better(b.v, a.v) ? 1 : 0));
  const seen = new Set(), options = [];
  for (const r of results) {
    if (!sameHard(r.v, results[0].v)) continue;
    // "equally valid" also means not much untidier than the best
    if (r.v[3] > results[0].v[3] + 40) continue;
    const sig = signature(r.choice);
    if (seen.has(sig)) continue;
    seen.add(sig);
    options.push({ id: 'ABC'[options.length], shifts: r.shifts, evaluation: r.evaluation, cost: r.v });
    if (options.length === 3) break;
  }
  return { options };
}

module.exports = { LUNCH_FROM, LUNCH_TO, lunchOptions, placeCovers, cost, solveDay };
