'use strict';
/**
 * Counts a finished timetable's mistakes again from nothing. It shares no code with solver.js on purpose: the solver must not mark its own work.
 * check(input, assignments) → { faults: [plain sentences], counts }. An empty list means the timetable can be used.
 */
function check(input, assignments) {
  const faults = [], cal = input.calendar || {}, D = +cal.days || 5, P = +cal.periods_per_day || 6, W = +cal.weeks || 1;
  const acts = new Map((input.activities || []).map((a) => [String(a.id), a])), teachers = new Map((input.teachers || []).map((t) => [String(t.id), t])), rooms = new Map((input.rooms || []).map((r) => [String(r.id), r]));
  const when = (x) => `week ${x.week_pattern}, day ${x.day_of_week}, period ${x.period_num}`, slot = (x) => `${x.week_pattern}|${x.day_of_week}|${x.period_num}`;
  const away = (o, x) => (o.unavailable || []).some((u) => { const [w, d, p] = u.length === 3 ? u : [0, ...u]; return (!w || +w === x.week_pattern) && +d === x.day_of_week && +p === x.period_num; });
  const who = (a) => (Array.isArray(a.groups) && a.groups.length ? a.groups.map(String) : [`${String(a.year_group).replace(/^Year\s*/i, '')}/${a.set_num || 1}`]);
  // the rules added by hand or in plain words that must never be broken
  const low = (v) => String(v ?? '').trim().toLowerCase(), rules = (input.constraints || []).map((c) => ({ t: String(c.type || '').replace(/-/g, '_'), p: c.params || c }));
  const isT = (p, t) => String(p.teacher_id ?? '') === String(t.id) || (p.teacher_name && low(t.name) === low(p.teacher_name)), subs = input.subjects || [];
  const isS = (p, a) => { const want = [p.subject_id, p.subject_code, p.subject_name].map(low).filter(Boolean), s = subs.find((y) => String(y.id) === String(a.subject_id)) || {}; return [a.subject_id, a.subject_name, a.subject_code, s.name, s.code].map(low).filter(Boolean).some((v) => want.includes(v)); };
  const awayRules = rules.filter((c) => c.t === 'teacher_unavailable'), lunch = rules.filter((c) => c.t === 'lunch_protected'), locks = rules.filter((c) => c.t === 'room_locked' && [...rooms.values()].some((r) => String(r.id) === String(c.p.room_id) || (c.p.room_name && [r.name, r.code].map(low).includes(low(c.p.room_name)))));
  const mins = (v) => { const m = /^(\d{1,2}):(\d{2})/.exec(String(v || '')); return m ? +m[1] * 60 + +m[2] : null; }, times = new Map((cal.period_times || []).map((v) => [+v.period, v]));
  const breakAfter = (p) => { const a = mins((times.get(p) || {}).end), b = mins((times.get(p + 1) || {}).start); return a != null && b != null && b - a > 10; };
  const allBroken = P > 1 && [...Array(P - 1).keys()].every((i) => breakAfter(i + 1)), weekT = new Map(), pairs = new Map();
  const chosen = new Map(); for (const a of acts.values()) if (a.teacher_id != null) chosen.set(String(a.teacher_id), (chosen.get(String(a.teacher_id)) || 0) + (+a.periods_week || 0));   // over the limit because the school chose it: a note, not a fault
  const seenT = new Map(), seenR = new Map(), seenG = new Map(), count = new Map(), dayT = new Map();
  const twice = (map, key, x, words) => { const was = map.get(key); if (was && was !== x) faults.push(`${words} twice in ${when(x)}`); map.set(key, x); };
  for (const x of assignments) {
    const a = acts.get(String(x.activity_id)); if (!a) { faults.push('a lesson nobody asked for'); continue; }
    if (!(x.week_pattern >= 1 && x.week_pattern <= W && x.day_of_week >= 1 && x.day_of_week <= D && x.period_num >= 1 && x.period_num <= P)) faults.push(`a lesson outside the week (${when(x)})`);
    if (x.teacher_id != null) {
      const t = teachers.get(String(x.teacher_id)); twice(seenT, `${x.teacher_id}|${slot(x)}`, x, `${t ? t.name : 'a teacher'} is wanted`);
      if (t && (away(t, x) || awayRules.some(({ p }) => isT(p, t) && +p.day === x.day_of_week && (!Array.isArray(p.periods) || !p.periods.length || p.periods.map(Number).includes(x.period_num))))) faults.push(`${t.name} is away in ${when(x)}`);
      const wk = `${x.teacher_id}|${x.week_pattern}`; weekT.set(wk, (weekT.get(wk) || 0) + 1); if (t && +t.max_periods_week && weekT.get(wk) === +t.max_periods_week + 1 && (chosen.get(String(t.id)) || 0) <= +t.max_periods_week) faults.push(`${t.name} has more than ${t.max_periods_week} lessons a week`);
      const k = `${x.teacher_id}|${x.week_pattern}|${x.day_of_week}`; dayT.set(k, (dayT.get(k) || 0) + 1);
      if (t && t.max_periods_day && dayT.get(k) === +t.max_periods_day + 1) faults.push(`${t.name} has more than ${t.max_periods_day} lessons on day ${x.day_of_week}`);
    }
    if (a.teacher_id != null && teachers.has(String(a.teacher_id)) && String(a.teacher_id) !== String(x.teacher_id)) faults.push(`${a.subject_name || 'a class'} was given a different teacher from the one chosen`);
    if (x.room_id != null) {
      const r = rooms.get(String(x.room_id)); twice(seenR, `${x.room_id}|${slot(x)}`, x, `room ${r ? r.name : '?'} is used`);
      if (r && away(r, x)) faults.push(`room ${r.name} is shut in ${when(x)}`);
      if (r && (r.subject_restrictions || []).length && !r.subject_restrictions.map(String).includes(String(a.subject_id)) && !locks.some((c) => isS(c.p, a))) faults.push(`room ${r.name} has a subject it is not for`);
      const mine = locks.filter((c) => isS(c.p, a)); if (r && mine.length && !mine.some((c) => String(c.p.room_id) === String(r.id) || [r.name, r.code].map(low).includes(low(c.p.room_name)))) faults.push(`${a.subject_name || 'a class'} is not in the room it was tied to`);
      if (r && !mine.length && +(r.capacity) && +a.pupil_count > +r.capacity) faults.push(`room ${r.name} is too small for ${a.pupil_count} pupils`);
    } else if ((input.rooms || []).length) faults.push(`a lesson with no room in ${when(x)}`);
    for (const g of who(a)) { const k = `${g}|${slot(x)}`, was = seenG.get(k); if (was && !(a.block && was.block && was.block === a.block) && !(x.block && was.xblock === x.block)) faults.push(`the pupils of ${g} are wanted twice in ${when(x)}`); if (!was) seenG.set(k, { block: a.block, xblock: x.block }); }
    count.set(String(a.id), (count.get(String(a.id)) || 0) + 1);
    if (lunch.some(({ p }) => x.period_num >= +p.start_period && x.period_num <= +p.end_period)) faults.push(`a lesson in the time kept for lunch (${when(x)})`);
    const at = `${a.id}|${x.week_pattern}`; if (!pairs.has(at)) pairs.set(at, []); pairs.get(at).push(x);
  }
  // a double is two lessons side by side on one day, not across break or lunch
  for (const l of pairs.values()) {
    const d = l.filter((x) => x.is_double).sort((x, y) => x.day_of_week - y.day_of_week || x.period_num - y.period_num), name = (acts.get(String(l[0].activity_id)) || {}).subject_name || 'a class';
    for (let i = 0; i < d.length; i += 2) { const x = d[i], y = d[i + 1]; if (!y || y.day_of_week !== x.day_of_week || y.period_num !== x.period_num + 1) { faults.push(`a double ${name} lesson is not side by side (${when(x)})`); break; } if (breakAfter(x.period_num) && !allBroken) faults.push(`a double ${name} lesson runs across a break (${when(x)})`); }
  }
  // classes that run together: as many shared times as the one with fewest lessons has
  const together = new Map(); for (const a of acts.values()) if (String(a.block || '').trim() && +a.periods_week > 0) { const k = String(a.block).trim(); together.set(k, [...(together.get(k) || []), a]); }
  for (const [k, l] of together) {
    if (l.length < 2) continue; const sets = l.map((a) => new Set([...Array(W).keys()].flatMap((w) => pairs.get(`${a.id}|${w + 1}`) || []).map(slot))), least = Math.min(...sets.map((v) => v.size)), shared = [...sets[0]].filter((v) => sets.every((o) => o.has(v))).length;
    if (shared < least) faults.push(`the classes in "${k}" do not run at the same time`);
  }
  let short = 0;
  for (const a of acts.values()) { const want = (+a.periods_week || 0) * W, got = count.get(String(a.id)) || 0; if (got > want) faults.push(`${a.subject_name || a.id} has ${got} lessons, not ${want}`); if (got < want) short += want - got; }
  return { faults, counts: { lessons: assignments.length, short, teachers: new Set(assignments.map((x) => x.teacher_id).filter((x) => x != null)).size, rooms: new Set(assignments.map((x) => x.room_id).filter((x) => x != null)).size } };
}
module.exports = { check };
