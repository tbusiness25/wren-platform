'use strict';
/**
 * Wren's own school timetabler (30 Dec 2026). No outside program and no separate service: worker.js runs this file beside the server.
 *
 * Words used here
 *   activity   one class doing one subject with one teacher: "10A maths, 5 a week"
 *   group      pupils who move together (a form, or "Year 10 set 2"). A group can only be in one place at a time
 *   block      activities that must happen at the same time (option columns, or maths sets across a year)
 *   event      what gets placed: one activity, or a whole block
 *   lesson     one sitting of an event: a single period, or a double
 *
 * How it works
 *   1. prepare()  turns what the school typed into events, and finds what can never work ("Year 10 set 2 has 31 lessons for 30 periods")
 *   2. staffUp()  gives a teacher to every activity that has none, by subject and by how full each week is
 *   3. search()   places the hardest lessons first. When nothing is free it takes the place that upsets least, and what it pushed out goes
 *                 back in the queue. A lesson that keeps being pushed out gets heavier, so the search does not go round in circles
 *   4. polish()   swaps whole chains of lessons to make the week kinder, never breaking a rule
 * check.js then counts every clash again from nothing, without using any of this file.
 */

const NONE = -1;

function solve(input, opts = {}) {
  const started = Date.now(), { onProgress = () => {}, isCancelled = () => false } = opts;
  const searchMs = opts.searchMs ?? 45000, polishMs = opts.polishMs ?? 10000;
  let seed = (opts.seed ?? (Date.now() & 0x7fffffff)) || 1;
  const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (n) => Math.floor(rnd() * n);

  const S = prepare(input);
  staffUp(S);
  capacityHints(S);
  const { D, P, W, slots, events, lessons, teachers, rooms } = S;
  if (!lessons.length) return finish(S, started, 0);

  // ── who is where ───────────────────────────────────────────────────────────────────────────────────
  const tAt = teachers.map(() => new Int32Array(slots).fill(NONE)), gAt = S.groups.map(() => new Int32Array(slots).fill(NONE)), rAt = rooms.map(() => new Int32Array(slots).fill(NONE));
  const tDay = teachers.map(() => new Int16Array(W * D)), eDay = events.map(() => new Int16Array(W * D));
  const dayOf = (s) => Math.floor(s / P), periodOf = (s) => s % P;
  const weight = new Float64Array(lessons.length).fill(1), lastAt = lessons.map(() => new Map());

  function roomFree(r, s, len) { for (let k = 0; k < len; k++) if (rAt[r][s + k] !== NONE || rooms[r].off[s + k]) return false; return true; }
  // a room for part i of a lesson at s: a free one, or one that can be freed by moving whoever is in it to another room. `held` = rooms already promised
  function findRoom(part, s, len, held, depth = 2) {
    for (const r of part.rooms) if (!held.has(r) && roomFree(r, s, len)) return [[null, 0, r]];
    if (!depth) return null;
    for (const r of part.rooms) {
      if (held.has(r)) continue;
      const m = rAt[r][s]; if (m === NONE) continue;
      const L = lessons[m]; if (L.at !== s || L.len !== len) continue;                               // only a lesson that sits in exactly these periods
      let clear = true; for (let k = 0; k < len; k++) if (rAt[r][s + k] !== m || rooms[r].off[s + k]) clear = false;
      if (!clear) continue;
      const i = L.rooms.indexOf(r), next = findRoom(events[L.e].parts[i], s, len, new Set([...held, r, ...L.rooms]), depth - 1);
      if (next) return [...next.map((x) => (x[0] === null ? [m, i, x[2]] : x)), [null, 0, r]];
    }
    return null;
  }
  function takeRooms(L, s) {                                                                         // rooms for every part, or null and nothing changed
    const got = [], undo = [], held = new Set();
    for (const part of events[L.e].parts) {
      if (!part.rooms.length) { got.push(NONE); continue; }
      const path = findRoom(part, s, L.len, held);
      if (!path) { for (const [m, i, from, to] of undo.reverse()) moveRoom(lessons[m], i, to, from); return null; }
      let mine = NONE;
      for (const [m, i, r] of path) { if (m === null) mine = r; else { const from = lessons[m].rooms[i]; moveRoom(lessons[m], i, from, r); undo.push([m, i, from, r]); } }
      got.push(mine); held.add(mine);
    }
    return got;
  }
  function moveRoom(L, i, from, to) { for (let k = 0; k < L.len; k++) { if (rAt[from][L.at + k] === L.id) rAt[from][L.at + k] = NONE; } for (let k = 0; k < L.len; k++) rAt[to][L.at + k] = L.id; L.rooms[i] = to; }

  function put(L, s, got) {
    const E = events[L.e]; L.at = s; L.rooms = got;
    for (let k = 0; k < L.len; k++) { for (const t of E.teachers) tAt[t][s + k] = L.id; for (const g of E.groups) gAt[g][s + k] = L.id; for (const r of got) if (r !== NONE) rAt[r][s + k] = L.id; }
    for (const t of E.teachers) tDay[t][dayOf(s)] += L.len; eDay[L.e][dayOf(s)]++;
  }
  function lift(L) {
    const E = events[L.e], s = L.at; if (s === NONE) return;
    for (let k = 0; k < L.len; k++) { for (const t of E.teachers) tAt[t][s + k] = NONE; for (const g of E.groups) gAt[g][s + k] = NONE; for (const r of L.rooms) if (r !== NONE) rAt[r][s + k] = NONE; }
    for (const t of E.teachers) tDay[t][dayOf(s)] -= L.len; eDay[L.e][dayOf(s)]--;
    L.at = NONE; L.rooms = null;
  }
  const canStart = (L, s) => { const E = events[L.e]; if (periodOf(s) + L.len > P) return false; for (let k = 0; k < L.len; k++) if (E.off[s + k]) return false; return !(L.len === 2 && S.noDoubleAfter[periodOf(s)]); };

  /** The lessons that would have to go for L to sit at s. null = never. */
  function inTheWay(L, s, best = Infinity) {
    if (!canStart(L, s)) return null;
    const E = events[L.e], out = new Set(); let w = 0;
    const add = (m) => { if (m !== NONE && !out.has(m)) { out.add(m); w += weight[m]; } };
    for (let k = 0; k < L.len; k++) { for (const t of E.teachers) add(tAt[t][s + k]); for (const g of E.groups) add(gAt[g][s + k]); if (w > best) return { w, out }; }
    const d = dayOf(s);
    if (eDay[L.e][d] >= E.perDay) for (const m of E.lessons) if (lessons[m].at !== NONE && dayOf(lessons[m].at) === d && !out.has(m)) { add(m); break; }
    for (const t of E.teachers) {                                                                    // a teacher's most lessons in a day
      let load = tDay[t][d] + L.len; for (const m of out) if (events[lessons[m].e].teachers.includes(t) && dayOf(lessons[m].at) === d) load -= lessons[m].len;
      for (let p = d * P; load > teachers[t].maxDay && p < d * P + P; p++) { const m = tAt[t][p]; if (m !== NONE && !out.has(m)) { load -= lessons[m].len; add(m); } }
      if (load > teachers[t].maxDay) return null;
    }
    return { w, out };
  }

  // ── search ─────────────────────────────────────────────────────────────────────────────────────────
  const hard = (L) => { const E = events[L.e]; return E.parts.length * 6 + E.groups.length * 5 + L.len * 8 + E.tight; };
  const queue = lessons.map((L) => L.id).sort((a, b) => hard(lessons[b]) - hard(lessons[a]));
  let best = { left: Infinity, state: null, when: started }, turn = 0, told = 0; const stallMs = opts.stallMs ?? 15000;
  const keep = () => { if (queue.length < best.left) best = { left: queue.length, when: Date.now(), state: lessons.map((L) => [L.at, L.rooms && [...L.rooms]]) }; };
  const end = started + searchMs;
  while (queue.length && Date.now() < end && Date.now() - best.when < stallMs) {
    if ((++turn & 255) === 0) { if (isCancelled()) return { success: false, status: 'cancelled', message: 'Cancelled' }; if (Date.now() - told > 700) { told = Date.now(); onProgress({ stage: 'placing', placed: lessons.length - Math.min(queue.length, best.left), total: lessons.length }); } }
    let qi = 0; if (queue.length > 1) { const a = int(queue.length), b = int(queue.length); qi = turn < lessons.length ? 0 : (weight[queue[a]] > weight[queue[b]] ? a : b); }
    const L = lessons[queue.splice(qi, 1)[0]];
    let pick = null, bw = Infinity, n = 0;
    const from = L.week * D * P, to = from + D * P;
    for (let s = from; s < to; s++) {
      const c = inTheWay(L, s, bw + 1); if (!c) continue;
      const w = c.w * 10 + (lastAt[L.id].get(s) || 0) + S.wish(L, s) * 0.2 + rnd() * 0.5;
      if (w < bw) { bw = w; pick = { s, out: c.out }; n = 1; }
    }
    if (!pick) { L.never = true; continue; }
    for (const m of pick.out) { lift(lessons[m]); queue.push(m); weight[m] += 0.6; }
    let got = takeRooms(L, pick.s);
    for (let guard = 0; !got && guard < 40; guard++) {                                               // full of other lessons: turn out the lightest one in a room L could use
      let m = NONE; for (const part of events[L.e].parts) for (const r of part.rooms) for (let k = 0; k < L.len; k++) { const x = rAt[r][pick.s + k]; if (x !== NONE && (m === NONE || weight[x] < weight[m])) m = x; }
      if (m === NONE) break;
      lift(lessons[m]); queue.push(m); weight[m] += 0.6; got = takeRooms(L, pick.s);
    }
    if (!got) { lastAt[L.id].set(pick.s, (lastAt[L.id].get(pick.s) || 0) + 50); weight[L.id] += 1; if (lastAt[L.id].size > D * P * 0.8 && [...lastAt[L.id].values()].every((v) => v >= 500)) L.never = true; else queue.push(L.id); continue; }
    put(L, pick.s, got); lastAt[L.id].set(pick.s, (lastAt[L.id].get(pick.s) || 0) + 1);
    if (queue.length < best.left) keep();
  }
  keep();
  if (queue.length) {                                                                                // time is up: go back to the fullest week it found
    for (const L of lessons) lift(L);
    best.state.forEach(([at, rs], i) => { if (at !== NONE) put(lessons[i], at, rs); });
    for (const L of lessons) if (L.at === NONE) { const from = L.week * D * P; for (let s = from; s < from + D * P; s++) { const c = inTheWay(L, s); if (c && !c.out.size) { const got = takeRooms(L, s); if (got) { put(L, s, got); break; } } } }
  }

  // ── polish: chains of lessons change places between two periods ─────────────────────────────────────
  const ruleTeachers = S.kindToTeacher;
  const costT = (t) => {
    let c = 0; const T = teachers[t], row = tAt[t];
    for (let d = 0; d < W * D; d++) {
      let first = NONE, last = NONE, n = 0;
      for (let p = 0; p < P; p++) {
        const m = row[d * P + p]; if (m === NONE) continue;
        if (first === NONE) first = p; last = p; n++;
        if (p && row[d * P + p - 1] !== NONE && row[d * P + p - 1] !== m) { if (T.noBackToBack) c += 6; const a = roomOfTeacher(row[d * P + p - 1], t), b = roomOfTeacher(m, t); if (a !== b) c += 0.4; }
        if (T.home !== NONE && roomOfTeacher(m, t) !== T.home) c += 0.25;
      }
      if (n === P && P > 4) c += 2;                                                                  // a day with no free period at all
      if (n > 1) c += Math.max(0, last - first + 1 - n - 1) * 0.3;                                   // more than one gap in the day
      c += n * n * 0.03;                                                                             // an even week
    }
    return c;
  };
  const roomOfTeacher = (m, t) => { const L = lessons[m]; return L.rooms[events[L.e].parts.findIndex((p) => p.teacher === t)] ?? NONE; };
  const costE = (e) => {
    const E = events[e], at = E.lessons.map((m) => lessons[m]).filter((L) => L.at !== NONE); let c = 0; const seen = {};
    for (const L of at) { c += S.wish(L, L.at); for (let i = 0; i < E.parts.length; i++) c += E.parts[i].cost.get(L.rooms[i]) || 0; const p = periodOf(L.at); seen[p] = (seen[p] || 0) + 1; }
    for (const p in seen) if (seen[p] > 2) c += (seen[p] - 2) * (+p === P - 1 ? 1.2 : 0.4);          // always last thing in the day is hard on a class
    if (E.count <= 3 || E.minGap > 1) { const days = at.map((L) => dayOf(L.at)).sort((a, b) => a - b); for (let i = 1; i < days.length; i++) { const gap = days[i] - days[i - 1]; if (Math.floor(days[i] / D) !== Math.floor(days[i - 1] / D)) continue; if (gap < E.minGap) c += 5 * (E.minGap - gap); else if (gap < 2) c += 0.8; } }
    return c;
  };
  const single = lessons.filter((L) => L.at !== NONE);
  const total = () => teachers.reduce((n, _, t) => n + costT(t), 0) + events.reduce((n, _, e) => n + costE(e), 0);
  const costBefore = single.length ? total() : 0; let cost = costBefore; let tries = 0, kept = 0;
  const pEnd = Date.now() + (single.length ? polishMs : 0), pStart = Date.now();
  while (Date.now() < pEnd) {
    if ((++tries & 127) === 0) { if (isCancelled()) return { success: false, status: 'cancelled', message: 'Cancelled' }; if (Date.now() - told > 700) { told = Date.now(); onProgress({ stage: 'improving', placed: single.length, total: lessons.length, better: costBefore ? Math.max(0, Math.round((1 - cost / costBefore) * 100)) : 0 }); } }
    const L = single[int(single.length)], a = L.at, b = L.week * D * P + int(D * P); if (a === b || L.len > 1 && Math.abs(a - b) < L.len) continue;
    // everybody who has to change over, both ways
    const toB = new Set([L.id]), toA = new Set(), todo = [[L.id, true]]; let ok = true;
    while (todo.length && ok) {
      const [m, goesToB] = todo.pop(), M = lessons[m], E = events[M.e], s = goesToB ? b : a;
      if (M.at !== (goesToB ? a : b) || M.len !== L.len || !canStart(M, s) || toA.size + toB.size > 24) { ok = false; break; }
      const other = goesToB ? toA : toB;
      for (let k = 0; k < L.len; k++) { for (const t of E.teachers) { const x = tAt[t][s + k]; if (x !== NONE && !other.has(x)) { other.add(x); todo.push([x, !goesToB]); } } for (const g of E.groups) { const x = gAt[g][s + k]; if (x !== NONE && !other.has(x)) { other.add(x); todo.push([x, !goesToB]); } } }
    }
    if (!ok) continue;
    for (const m of toA) if (toB.has(m)) ok = false;
    if (!ok) continue;
    const all = [...toB, ...toA], ts = new Set(), es = new Set(); for (const m of all) { es.add(lessons[m].e); for (const t of events[lessons[m].e].teachers) ts.add(t); }
    // rooms at a and b may be shuffled for others too, so remember both columns
    const near = new Set(all); for (let k = 0; k < L.len; k++) for (const r of rAt) { if (r[a + k] !== NONE) near.add(r[a + k]); if (r[b + k] !== NONE) near.add(r[b + k]); }
    for (const m of near) { es.add(lessons[m].e); for (const t of events[lessons[m].e].teachers) ts.add(t); }
    const was = [...near].map((m) => [m, lessons[m].at, [...lessons[m].rooms]]); let before = 0; for (const t of ts) before += costT(t); for (const e of es) before += costE(e);
    for (const m of all) lift(lessons[m]);
    let fine = true;
    for (const [set, s] of [[toB, b], [toA, a]]) for (const m of set) { if (!fine) break; const c = inTheWay(lessons[m], s); if (!c || c.out.size) { fine = false; break; } const got = takeRooms(lessons[m], s); if (!got) { fine = false; break; } put(lessons[m], s, got); }
    let after = 0; if (fine) { for (const t of ts) after += costT(t); for (const e of es) after += costE(e); }
    const heat = 1.2 * Math.max(0.02, 1 - (Date.now() - pStart) / polishMs);
    if (fine && (after <= before || rnd() < Math.exp((before - after) / heat))) { cost += after - before; kept++; continue; }
    for (const [m] of was) lift(lessons[m]); for (const [m, at, rs] of was) put(lessons[m], at, rs);
  }
  tidyRooms();
  return finish(S, started, turn, { before: costBefore, after: single.length ? total() : 0, moves: kept });

  /** Each teacher in their own room, and specialist lessons in specialist rooms, wherever two lessons can simply exchange rooms. */
  function tidyRooms() {
    const worth = (L, i, r) => { const E = events[L.e], p = E.parts[i]; return (p.cost.get(r) || 0) + (p.teacher !== NONE && teachers[p.teacher].home !== NONE && teachers[p.teacher].home !== r ? 0.25 : 0); };
    for (let round = 0; round < 3; round++) for (const L of lessons) {
      if (L.at === NONE) continue;
      events[L.e].parts.forEach((part, i) => {
        const now = L.rooms[i]; if (now === NONE) return;
        for (const r of part.rooms) {
          if (r === now || worth(L, i, r) >= worth(L, i, now)) continue;
          if (roomFree(r, L.at, L.len)) { moveRoom(L, i, now, r); return; }
          const m = rAt[r][L.at]; if (m === NONE || m === L.id) continue;
          const M = lessons[m]; if (M.at !== L.at || M.len !== L.len) continue; const j = M.rooms.indexOf(r); if (!events[M.e].parts[j].rooms.includes(now)) continue;
          if (worth(L, i, r) + worth(M, j, now) < worth(L, i, now) + worth(M, j, r)) { for (let k = 0; k < L.len; k++) { rAt[r][L.at + k] = L.id; rAt[now][L.at + k] = M.id; } L.rooms[i] = r; M.rooms[j] = now; return; }
        }
      });
    }
  }
}

// ── 1. what the school typed ──────────────────────────────────────────────────────────────────────────
function prepare(input) {
  const cal = input.calendar || {}, D = Math.min(Math.max(+cal.days || 5, 1), 7), P = Math.min(Math.max(+cal.periods_per_day || 6, 1), 14), W = Math.min(Math.max(+cal.weeks || 1, 1), 2), slots = W * D * P;
  const hints = [], notes = [], str = (x) => String(x ?? ''), low = (x) => str(x).trim().toLowerCase();
  const subjects = new Map((input.subjects || []).map((s) => [str(s.id), s]));
  const offRow = (list) => { const o = new Uint8Array(slots); for (const u of list || []) { const [w, d, p] = u.length === 3 ? u : [0, ...u]; for (let k = 0; k < W; k++) if (!w || w === k + 1) if (d >= 1 && d <= D && p >= 1 && p <= P) o[k * D * P + (d - 1) * P + p - 1] = 1; } return o; };
  const teachers = (input.teachers || []).map((t) => ({ id: str(t.id), raw: t, name: str(t.name || t.teacher_name) || 'A teacher with no name', off: offRow(t.unavailable), maxDay: Math.min(+t.max_periods_day || P, P), maxWeek: +t.max_periods_week || D * P, spec: (t.specialisms || []).map(low).filter(Boolean), load: 0, noBackToBack: false, home: NONE }));
  const rooms = (input.rooms || []).map((r) => ({ id: str(r.id), raw: r, name: str(r.name || r.code) || 'A room with no name', cap: +r.capacity || 0, only: (r.subject_restrictions || []).map(str), off: offRow(r.unavailable) }));
  const tIx = new Map(teachers.map((t, i) => [t.id, i])), rIx = new Map(rooms.map((r, i) => [r.id, i]));
  const byName = (list, name) => { const n = low(name); return n ? list.findIndex((x) => low(x.name) === n) : NONE; };
  teachers.forEach((t) => { t.home = t.raw.room_id != null && rIx.has(str(t.raw.room_id)) ? rIx.get(str(t.raw.room_id)) : NONE; });

  // rules: the ones added by hand, and the ones read from plain English (they come as { type, params })
  const shut = new Uint8Array(P), early = new Map(), late = new Map(), locked = new Map(), gapOf = new Map(), pairs = [], blocks = [], fixed = [];
  const subjectIds = (c) => { const p = c.params || c, want = [p.subject_id, p.subject_code, p.subject_name].map(low).filter(Boolean); return [...subjects.values()].filter((s) => [s.id, s.code, s.name].map(low).some((x) => want.includes(x))).map((s) => str(s.id)); };
  const teacherIx = (c) => { const p = c.params || c; return tIx.has(str(p.teacher_id)) ? tIx.get(str(p.teacher_id)) : byName(teachers, p.teacher_name); };
  const years = (c) => { const y = (c.params || c).year_groups || ((c.params || c).year_group != null ? [(c.params || c).year_group] : null); return Array.isArray(y) && y.length ? y.map(str) : null; };
  for (const c of input.constraints || []) {
    const p = c.params || c, t = str(c.type).replace(/-/g, '_'), ids = subjectIds(c), miss = (what) => notes.push(`A rule was left out: ${what} is not in the lists.`);
    if (t === 'no_back_to_back' || t === 'teacher_no_back_to_back') { const i = teacherIx(c); if (i >= 0) teachers[i].noBackToBack = true; else miss(p.teacher_name || 'the teacher'); }
    else if (t === 'teacher_unavailable') { const i = teacherIx(c); if (i < 0) { miss(p.teacher_name || 'the teacher'); continue; } const ps = Array.isArray(p.periods) && p.periods.length ? p.periods : [...Array(P).keys()].map((x) => x + 1); offRow(ps.map((x) => [+p.day, +x])).forEach((v, s) => { if (v) teachers[i].off[s] = 1; }); }
    else if (t === 'prefer_early' || t === 'subject_prefer_early') { if (!ids.length) miss(p.subject_name || p.subject_code || 'the subject'); ids.forEach((s) => early.set(s, years(c))); }
    else if (t === 'prefer_late' || t === 'subject_prefer_late') { if (!ids.length) miss(p.subject_name || p.subject_code || 'the subject'); ids.forEach((s) => late.set(s, years(c))); }
    else if (t === 'room_locked') { const r = rIx.has(str(p.room_id)) ? rIx.get(str(p.room_id)) : byName(rooms, p.room_name); if (r < 0 || !ids.length) { miss(r < 0 ? p.room_name || 'the room' : p.subject_name || 'the subject'); continue; } ids.forEach((s) => locked.set(s, [...(locked.get(s) || []), r])); }
    else if (t === 'min_days_between') ids.forEach((s) => gapOf.set(s, Math.max(1, +p.min_days || 1) + 0));
    else if (t === 'pair_lock') pairs.push([ids, years(c)]);
    else if (t === 'parallel_block') blocks.push([ids, years(c), p.label]);
    else if (t === 'lunch_protected') for (let x = +p.start_period; x <= +p.end_period; x++) if (x >= 1 && x <= P) shut[x - 1] = 1;
    else notes.push(`A rule of a kind the timetabler does not know was left out (${str(c.type)}).`);
  }
  // a double lesson does not run across break or lunch: any gap of more than ten minutes
  const mins = (x) => { const m = /^(\d{1,2}):(\d{2})/.exec(str(x)); return m ? +m[1] * 60 + +m[2] : null; }, pt = new Map((cal.period_times || []).map((x) => [+x.period, x]));
  const noDoubleAfter = [...Array(P).keys()].map((p) => { const a = mins(pt.get(p + 1)?.end), b = mins(pt.get(p + 2)?.start); return p === P - 1 || (a != null && b != null && b - a > 10); });
  if (P > 1 && noDoubleAfter.every(Boolean)) noDoubleAfter.fill(false, 0, P - 1);

  const groups = [], gIx = new Map(), group = (g) => { if (!gIx.has(g)) { gIx.set(g, groups.length); groups.push({ name: g, need: 0 }); } return gIx.get(g); };
  const setName = (a) => (Array.isArray(a.groups) && a.groups.length ? a.groups.map(str) : [`Year ${str(a.year_group).replace(/^Year\s*/i, '')} set ${a.set_num || 1}`]);
  const acts = (input.activities || []).filter((a) => (+a.periods_week || 0) > 0).map((a) => {
    const sid = str(a.subject_id), yr = str(a.year_group).replace(/^Year\s*/i, ''), inYear = (ys) => !ys || ys.includes(yr);
    const pair = pairs.some(([ids, ys]) => ids.includes(sid) && inYear(ys)), auto = blocks.find(([ids, ys]) => (!ids.length || ids.includes(sid)) && inYear(ys));
    const n = Math.min(+a.periods_week, D * P), doubles = Math.min(Math.floor(n / 2), +a.doubles || (pair ? 1 : 0));
    return { raw: a, sid, yr, n, doubles, label: a.label || `${a.class_name || `Year ${yr} set ${a.set_num || 1}`} ${str(a.subject_name || sid)}`.trim(), who: setName(a), block: str(a.block).trim() || (auto ? `${auto[2] || 'block'} ${yr} ${sid}` : ''), teacher: a.teacher_id != null && tIx.has(str(a.teacher_id)) ? tIx.get(str(a.teacher_id)) : NONE, pupils: +a.pupil_count || 0 };
  });

  // which rooms each activity may use, best first
  const special = new Set(rooms.flatMap((r) => r.only));
  for (const a of acts) {
    const lock = locked.get(a.sid), home = a.teacher !== NONE ? teachers[a.teacher].home : NONE; a.cost = new Map();
    const can = rooms.map((r, i) => i).filter((i) => (lock ? lock.includes(i) : (!rooms[i].only.length || rooms[i].only.includes(a.sid)) && (!rooms[i].cap || !a.pupils || rooms[i].cap >= a.pupils)));
    for (const i of can) a.cost.set(i, !lock && special.has(a.sid) && !rooms[i].only.includes(a.sid) ? 4 : 0);   // science in an ordinary classroom: allowed, but dear
    a.rooms = can.sort((x, y) => a.cost.get(x) - a.cost.get(y) || (y === home) - (x === home) || (rooms[x].cap || 999) - (rooms[y].cap || 999));
    if (rooms.length && !can.length) { hints.push(`${a.label}: no room is allowed for it${a.pupils ? ` with space for ${a.pupils}` : ''}.`); a.noRoom = true; }
  }

  // events: a block is one event
  const events = [], lessons = [], blockOf = new Map();
  for (const a of acts) { if (!a.block) { events.push({ name: a.label, acts: [a] }); continue; } const k = a.block; if (!blockOf.has(k)) { blockOf.set(k, { name: k, acts: [] }); events.push(blockOf.get(k)); } blockOf.get(k).acts.push(a); }
  for (const E of [...events]) {
    if (E.acts.length < 2) continue;
    const n = Math.min(...E.acts.map((a) => a.n)), odd = E.acts.filter((a) => a.n !== n);
    if (odd.length) { notes.push(`"${E.name}" runs together ${n} time${n === 1 ? '' : 's'} a week. ${odd.map((a) => a.label).join(', ')} ${odd.length === 1 ? 'has' : 'have'} more than that, so the rest are placed on their own.`); for (const a of odd) events.push({ name: a.label, acts: [{ ...a, n: a.n - n, doubles: 0, rest: a }] }); E.acts = E.acts.map((a) => (a.n === n ? a : { ...a, n, doubles: Math.min(a.doubles, Math.floor(n / 2)), rest: a })); }
  }
  events.forEach((E, e) => {
    E.count = E.acts[0].n; E.doubles = Math.min(Math.floor(E.count / 2), Math.max(...E.acts.map((a) => a.doubles)));
    E.groups = [...new Set(E.acts.flatMap((a) => a.who))].map(group); E.groups.forEach((g) => { groups[g].need += E.count; });
    E.sittings = E.count - E.doubles; E.perDay = Math.ceil(E.sittings / D); E.minGap = Math.max(1, ...E.acts.map((a) => gapOf.get(a.sid) || 1)); E.lessons = [];
    for (let w = 0; w < W; w++) for (let i = 0; i < E.sittings; i++) { const L = { id: lessons.length, e, week: w, len: i < E.doubles ? 2 : 1, at: NONE, rooms: null }; lessons.push(L); E.lessons.push(L.id); }
  });
  const S = { D, P, W, slots, teachers, rooms, groups, acts, events, lessons, hints, notes, shut, noDoubleAfter, subjects, tIx, input };
  S.wish = (L, s) => { let c = 0; const p = s % P; for (const a of events[L.e].acts) { const e = early.get(a.sid), l = late.get(a.sid); if (e !== undefined && (!e || e.includes(a.yr))) c += p * 1.2; if (l !== undefined && (!l || l.includes(a.yr))) c += (P - 1 - p) * 1.2; } return c; };
  return S;
}

// ── 2. a teacher for everything ──────────────────────────────────────────────────────────────────────
function staffUp(S) {
  const { acts, teachers, D, P, events, shut } = S, low = (x) => String(x ?? '').trim().toLowerCase();
  const root = (a) => a.rest || a;                                                                   // a class split between a block and lessons of its own keeps one teacher
  const real = [...new Set(events.flatMap((E) => E.acts.map(root)))];
  for (const t of teachers) { t.room4 = 0; for (let s = 0; s < D * P; s++) if (!t.off[s] && !shut[s % P]) t.room4++; t.days = 0; for (let d = 0; d < D; d++) { let any = 0; for (let p = 0; p < P; p++) if (!t.off[d * P + p] && !shut[p]) any = 1; t.days += any; } t.cap = Math.min(t.maxWeek, t.room4, t.maxDay * t.days); }
  for (const a of real) if (a.teacher !== NONE) teachers[a.teacher].load += a.n;
  const names = (a) => { const s = S.subjects.get(a.sid) || {}; return [a.sid, a.raw.subject_name, a.raw.subject_code, s.name, s.code].map(low).filter(Boolean); };
  const inBlock = (a, t) => a.block && real.some((b) => b !== a && b.block === a.block && b.teacher === t);
  const free = real.filter((a) => a.teacher === NONE && teachers.length); let given = 0;
  for (const a of free) { const n = names(a); a.could = teachers.map((t, i) => i).filter((i) => teachers[i].spec.some((x) => n.includes(x))); }
  for (const a of free.sort((x, y) => x.could.length - y.could.length || y.n - x.n)) {
    const fits = (t, extra = 0) => teachers[t].load + a.n - extra <= teachers[t].cap && !inBlock(a, t), part = (x) => (teachers[x].days < Math.min(a.n - a.doubles, D) ? 0.5 : 0), least = (l) => l.sort((x, y) => (teachers[x].load + a.n) / teachers[x].cap + part(x) - (teachers[y].load + a.n) / teachers[y].cap - part(y))[0];
    let t = least(a.could.filter((x) => fits(x)));
    if (t === undefined) {                                                                           // everybody is full: can somebody hand a class on?
      search: for (const x of a.could) for (const b of free) { if (b.teacher !== x || !fits(x, b.n)) continue; const y = b.could.find((z) => z !== x && teachers[z].load + b.n <= teachers[z].cap && !inBlock(b, z)); if (y === undefined) continue; teachers[x].load -= b.n; teachers[y].load += b.n; b.teacher = y; t = x; break search; }
    }
    if (t === undefined) { a.noTeacher = a.could.length ? 'full' : 'none'; continue; }
    a.teacher = t; teachers[t].load += a.n; given++;
  }
  S.given = given;
  for (const E of events) for (const a of E.acts) if (a.rest) a.teacher = a.rest.teacher;
  // which periods each event can never use, and how tight it is
  for (const E of events) {
    E.parts = E.acts.map((a) => ({ act: a, teacher: a.teacher, rooms: a.rooms, cost: a.cost })); E.teachers = [...new Set(E.acts.map((a) => a.teacher).filter((t) => t !== NONE))];
    E.off = new Uint8Array(S.slots); let open = 0; const days = new Set();
    for (let s = 0; s < S.slots; s++) { if (shut[s % P] || E.teachers.some((t) => teachers[t].off[s])) E.off[s] = 1; else { open++; if (s < D * P) days.add(Math.floor(s / P)); } }
    E.perDay = Math.ceil(E.sittings / Math.max(1, Math.min(days.size, D)));                            // a teacher here three days a week gives a class its four lessons on three days
    E.tight = 40 * (1 - open / S.slots) + E.teachers.reduce((n, t) => n + 10 * teachers[t].load / Math.max(1, teachers[t].cap), 0) + 20 / Math.max(1, Math.min(...E.parts.map((p) => p.rooms.length || 20)));
    for (const t of E.teachers) if (E.acts.filter((a) => a.teacher === t).length > 1) { S.hints.push(`"${E.name}" runs at one time, but ${teachers[t].name} is down for ${E.acts.filter((a) => a.teacher === t).map((a) => a.label).join(' and ')} in it.`); E.twice = true; }
  }
}

// ── what can never work, in plain words ──────────────────────────────────────────────────────────────
function capacityHints(S) {
  const { D, P, shut, groups, teachers, rooms, acts, hints } = S, open = D * (P - shut.reduce((a, b) => a + b, 0)), n = (x, w) => `${x} ${w}${x === 1 ? '' : 's'}`;
  for (const g of groups) if (g.need > open) hints.push(`${g.name} has ${n(g.need, 'lesson')} a week, but there are only ${open} periods. Take ${g.need - open} away.`);
  for (const t of teachers) if (t.load > t.cap) hints.push(`${t.name} has ${n(t.load, 'lesson')} a week and can teach ${t.cap}${t.cap === t.maxWeek ? ' (their limit for the week)' : ' with the times they are away'}. Move ${t.load - t.cap} to somebody else.`);
  const none = {}, full = {}; for (const a of acts) { const k = String(a.raw.subject_name || a.sid); if (a.noTeacher === 'none') (none[k] = none[k] || []).push(a); if (a.noTeacher === 'full') (full[k] = full[k] || []).push(a); }
  for (const [k, l] of Object.entries(none)) S.notes.push(`Nobody has ${k} as a subject they teach, so ${l.length === 1 ? l[0].label : l.length + ' classes'} ${l.length === 1 ? 'has' : 'have'} no teacher.`);
  for (const [k, l] of Object.entries(full)) S.notes.push(`Everybody who teaches ${k} is full, so ${l.length === 1 ? l[0].label : l.length + ' classes'} (${n(l.reduce((x, a) => x + a.n, 0), 'lesson')} a week) ${l.length === 1 ? 'has' : 'have'} no teacher.`);
  const bySet = new Map(); for (const a of acts) if (a.rooms.length && rooms.length) { const k = [...a.rooms].sort((x, y) => x - y).join(); if (!bySet.has(k)) bySet.set(k, { need: 0, rooms: a.rooms, subs: new Set() }); const b = bySet.get(k); b.need += a.n; b.subs.add(String(a.raw.subject_name || a.sid)); }
  for (const b of bySet.values()) { const has = b.rooms.reduce((t, r) => { let k = 0; for (let s = 0; s < D * P; s++) if (!rooms[r].off[s] && !shut[s % P]) k++; return t + k; }, 0); if (b.need > has) hints.push(`${[...b.subs].slice(0, 3).join(', ')} need${b.subs.size === 1 ? 's' : ''} ${n(b.need, 'room period')} a week, but the rooms allowed (${b.rooms.slice(0, 4).map((r) => rooms[r].name).join(', ')}${b.rooms.length > 4 ? '…' : ''}) have ${has}.`); }
}

// ── the answer ───────────────────────────────────────────────────────────────────────────────────────
function finish(S, started, turns, polish) {
  const { D, P, events, lessons, teachers, rooms, hints, notes } = S, assignments = [], left = new Map(); let plain = 0, away = 0, homeKnown = 0;
  for (const L of lessons) {
    const E = events[L.e];
    if (L.at === NONE) { for (const a of E.acts) { const k = String(a.raw.id); if (!left.has(k)) left.set(k, { activity_id: a.raw.id, label: a.label, needed: 0, missing: 0 }); left.get(k).missing += L.len; } continue; }
    for (let k = 0; k < L.len; k++) E.parts.forEach((part, i) => {
      const a = part.act.raw, r = L.rooms[i] === NONE ? null : rooms[L.rooms[i]], t = part.teacher === NONE ? null : teachers[part.teacher], s = L.at + k;
      if (r && part.cost.get(L.rooms[i])) plain++; if (t && t.home !== NONE) { homeKnown++; if (L.rooms[i] !== t.home) away++; }
      assignments.push({ activity_id: a.id, week_pattern: Math.floor(s / (D * P)) + 1, day_of_week: Math.floor(s / P) % D + 1, period_num: s % P + 1, is_double: L.len === 2, block: part.act.block || null,
        room_id: r ? r.raw.id : null, room_code: r ? r.raw.code || r.raw.name || null : null, room_name: r ? r.raw.name || null : null, teacher_id: t ? t.raw.id : null, teacher_name: t ? t.name : null,
        subject_id: a.subject_id ?? null, subject_name: a.subject_name || null, subject_code: a.subject_code || null, year_group: a.year_group ?? null, set_num: a.set_num ?? null, class_id: a.class_id ?? null, class_name: a.class_name || null, groups: part.act.who, pupil_count: a.pupil_count ?? null });
    });
  }
  for (const u of left.values()) u.needed = (+S.acts.find((a) => String(a.raw.id) === String(u.activity_id)).raw.periods_week || 0) * S.W;
  const unassigned = [...left.values()].map((u) => ({ ...u, got: u.needed - u.missing })), missing = unassigned.reduce((n, u) => n + u.missing, 0), ok = !unassigned.length && assignments.length > 0;
  if (missing) hints.push(`${missing} lesson${missing === 1 ? '' : 's'} could not be placed: ${unassigned.slice(0, 5).map((u) => `${u.label} (${u.missing})`).join(', ')}${unassigned.length > 5 ? ` and ${unassigned.length - 5} more classes` : ''}.`);
  if (plain) notes.push(`${plain} lesson${plain === 1 ? ' is' : 's are'} in an ordinary room because the special rooms for that subject are full.`);
  if (S.given) notes.push(`${S.given} class${S.given === 1 ? ' was' : 'es were'} given a teacher, by subject and by who had most room in their week.`);
  if (homeKnown && away) notes.push(`${away} of ${homeKnown} lessons are away from the teacher's own room.`);
  if (ok) notes.unshift(...hints.splice(0));                                                         // it all fits, so these are things to know, not problems
  return { success: ok, status: ok ? 'success' : 'infeasible', message: ok ? 'Every lesson is placed.' : `${missing} lesson${missing === 1 ? '' : 's'} left to place by hand.`,
    assignments: ok ? assignments : undefined, partial_assignments: ok ? undefined : assignments, unassigned, diagnostics: { hints, notes },
    stats: { total: assignments.length, wanted: assignments.length + missing, attempts: turns, time_ms: Date.now() - started, better: polish && polish.before ? Math.max(0, Math.round((1 - polish.after / polish.before) * 100)) : 0 } };
}

module.exports = { solve, prepare };
