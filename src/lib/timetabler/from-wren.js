'use strict';
/**
 * Fills the timetable wizard in from what the school already has in Wren, so nobody types their school out by hand.
 * With a timetable already there it reads every class's lessons, teachers and option columns from it. Without one it brings the people, subjects,
 * rooms and year groups, and step 6 makes the classes.
 * Ids that come from Wren start with "w" (w12 = row 12), so accepting a timetable can go straight back to the same people and rooms.
 */
const KINDS = [[/lab|science/i, /science|biology|chemistry|physics/i], [/sport|gym|\bpe\b|field|hall/i, /^pe$|physical education|dance|games/i], [/art/i, /^art|textiles|photography/i], [/music/i, /music/i], [/drama|studio theatre/i, /drama|theatre/i],
  [/workshop|food|tech/i, /design|technology|food|engineering|resistant/i], [/\bit\b|\bict\b|comput/i, /comput|\bit\b|\bict\b|business|media/i]];
const low = (x) => String(x ?? '').trim().toLowerCase(), hm = (t) => (t ? String(t).slice(0, 5) : '');
const yearOf = (x) => parseInt(String(x ?? '').replace(/\D+/g, ''), 10) || null;

async function fromWren(db, s) {
  const has = async (t) => (await db.query('SELECT to_regclass($1) AS t', [`${s}.${t}`])).rows[0].t !== null;
  const all = async (t, sql, args) => ((await has(t)) ? (await db.query(sql, args)).rows : []);
  const people = await all('staff', `SELECT * FROM ${s}.staff WHERE is_active ORDER BY last_name, first_name`);
  const subjectRows = await all('subjects', `SELECT * FROM ${s}.subjects ORDER BY name`);
  const roomRows = await all('rooms', `SELECT * FROM ${s}.rooms ORDER BY name`);
  const classRows = await all('classes', `SELECT * FROM ${s}.classes WHERE is_active IS NOT FALSE ORDER BY year_group, name`);
  const periodRows = await all('timetable_periods', `SELECT * FROM ${s}.timetable_periods WHERE week_pattern = 1 ORDER BY day_of_week, period_num`);
  const slots = await all('timetable_slots', `SELECT ts.* FROM ${s}.timetable_slots ts JOIN ${s}.classes c ON c.id = ts.class_id ORDER BY ts.class_id, ts.day_of_week, ts.period`);
  const groupRows = await all('teaching_groups', `SELECT teacher_id, subject_id FROM ${s}.teaching_groups WHERE teacher_id IS NOT NULL`);
  const kids = await all('children', `SELECT class_id, year_group, count(*)::int AS n FROM ${s}.children WHERE is_active IS NOT FALSE GROUP BY class_id, year_group`);

  // the day
  const day = periodRows.filter((p) => p.day_of_week === (periodRows[0] || {}).day_of_week && !p.is_break && !p.is_lunch && p.period_num > 0);
  const calendar = { weeks: 1, days: 5, periods_per_day: day.length || Math.max(6, ...slots.map((x) => x.period)), period_times: day.map((p, i) => ({ period: i + 1, start: hm(p.start_time), end: hm(p.end_time) })) };

  // subjects: the ones on the timetable, or the whole list when there isn't one. "7A - English" is how some lists write it
  const plain = (name) => String(name || '').replace(/^\S+\s+-\s+/, '').trim();
  const subjects = [], byName = new Map();
  const subject = (name) => { const k = low(name); if (!k) return null; if (!byName.has(k)) { const row = subjectRows.find((r) => low(r.name) === k), x = { id: row ? `w${row.id}` : `n${byName.size + 1}`, code: (row && row.code) || String(name).slice(0, 3).toUpperCase(), name: row ? row.name : String(name).trim(), periods_per_week: {} }; byName.set(k, x); subjects.push(x); } return byName.get(k); };
  for (const x of slots) subject(plain(x.subject)); if (!slots.length) for (const r of subjectRows) subject(r.name);

  // rooms, and what a room is for when its kind or its name says so
  const rooms = roomRows.filter((r) => r.code || r.room_type).map((r) => ({ id: `w${r.id}`, name: r.code || r.name, code: r.code || r.name, capacity: r.capacity || r.target_capacity || 30, kind: `${r.room_type || ''} ${r.display_name || ''}`.trim() || r.name, unavailable: [] }));
  for (const name of new Set(slots.map((x) => x.room).filter(Boolean))) if (!rooms.some((r) => [r.name, r.code].map(low).includes(low(name)))) rooms.push({ id: `rm${rooms.length + 1}`, name, code: String(name).slice(0, 20), capacity: 30, kind: name, unavailable: [] });
  for (const r of rooms) { const k = /classroom/i.test(r.kind) ? null : KINDS.find(([room]) => room.test(r.kind)); r.subject_restrictions = k ? subjects.filter((x) => k[1].test(x.name)).map((x) => x.id) : []; delete r.kind; }
  const roomId = (name) => (rooms.find((r) => [r.name, r.code].map(low).includes(low(name))) || {}).id;

  // teachers: everybody who has a class now, or who is down as a teacher
  const teaches = new Map(), add = (id, name) => { if (!id || !name) return; if (!teaches.has(id)) teaches.set(id, new Map()); const m = teaches.get(id); m.set(name, (m.get(name) || 0) + 1); };
  for (const x of slots) add(x.teacher_id, (subject(plain(x.subject)) || {}).name);
  if (!slots.length) for (const g of groupRows) { const r = subjectRows.find((y) => y.id === g.subject_id); if (r) add(g.teacher_id, r.name); }
  const teachers = people.filter((p) => teaches.has(p.id) || /teacher|head of|lead practitioner/i.test(`${p.role} ${p.job_title || ''}`) && !/assistant/i.test(`${p.role} ${p.job_title || ''}`)).map((p) => {
    const mine = slots.filter((x) => x.teacher_id === p.id), hours = Number(p.contracted_hours || p.hours_per_week) || 37, inRoom = new Map(); for (const x of mine) if (x.room) inRoom.set(x.room, (inRoom.get(x.room) || 0) + 1);
    const top = [...inRoom].sort((a, b) => b[1] - a[1])[0], perWeek = 5 * calendar.periods_per_day;
    return { id: `w${p.id}`, name: `${p.first_name} ${p.last_name}`.trim(), specialisms: [...(teaches.get(p.id) || new Map())].sort((a, b) => b[1] - a[1]).map(([n]) => n), max_periods_day: calendar.periods_per_day,
      max_periods_week: Math.max(mine.length, Math.min(perWeek, Math.round(perWeek * 0.9 * Math.min(1, hours / 32.5)))), unavailable: [], room_id: top && top[1] >= mine.length * 0.6 ? roomId(top[0]) : undefined };
  });

  // classes: each class and subject with its teacher and how many lessons it has now
  const isForm = (c) => !!c.form_tutor_id || kids.some((k) => k.class_id === c.id), inClass = (c) => kids.filter((k) => k.class_id === c.id).reduce((n, k) => n + k.n, 0) || c.current_pupils || null;
  const formsIn = (y) => classRows.filter((c) => yearOf(c.year_group) === y && isForm(c)).map((c) => c.code || c.name), activities = [];
  for (const c of classRows) {
    const mine = slots.filter((x) => x.class_id === c.id); if (!mine.length) continue;
    const y = yearOf(c.year_group), sets = new Map(); for (const x of mine) { const sub = subject(plain(x.subject)); if (!sub) continue; const k = `${sub.id}|${x.teacher_id || ''}`; sets.set(k, (sets.get(k) || 0) + 1); }
    for (const [k, n] of sets) {
      const [sid, tid] = k.split('|'), sub = subjects.find((x) => x.id === sid), t = teachers.find((x) => x.id === `w${tid}`);
      activities.push({ id: `c${c.id}_${sid}${tid ? `_${tid}` : ''}`, class_id: c.id, class_name: c.name, subject_id: sid, subject_name: sub.name, subject_code: sub.code, year_group: y, set_num: null, groups: isForm(c) ? [c.code || c.name] : (formsIn(y).length ? formsIn(y) : [c.name]), teacher_id: t ? t.id : null, teacher_name: t ? t.name : null, pupil_count: inClass(c), periods_week: n, doubles: 0, block: '' });
      if (y) sub.periods_per_week[y] = Math.max(sub.periods_per_week[y] || 0, n);
    }
  }
  // option columns: classes that are not a form, in one year, that always run at the same times
  const when = new Map(); for (const c of classRows) { if (isForm(c)) continue; const mine = slots.filter((x) => x.class_id === c.id).map((x) => `${x.day_of_week}.${x.period}`).sort().join(); if (!mine) continue; const k = `${yearOf(c.year_group)}|${mine}`; when.set(k, [...(when.get(k) || []), c.id]); }
  const letter = {}; for (const [k, ids] of when) { if (ids.length < 2) continue; const y = k.split('|')[0]; letter[y] = (letter[y] || 0) + 1; for (const a of activities) if (ids.includes(a.class_id)) a.block = `Year ${y} options ${String.fromCharCode(64 + letter[y])}`; }

  const years = [...new Set([...classRows.map((c) => yearOf(c.year_group)), ...kids.map((k) => yearOf(k.year_group))].filter((y) => y >= 7 && y <= 13))].sort((a, b) => a - b);
  const year_groups = years.map((y) => ({ id: `yg${y}`, name: `Year ${y}`, year: y, students: kids.filter((k) => yearOf(k.year_group) === y).reduce((n, k) => n + k.n, 0) || 120, set_count: formsIn(y).length || 1 }));
  return { state: { calendar, teachers, subjects, year_groups, rooms, activities }, found: { teachers: teachers.length, subjects: subjects.length, rooms: rooms.length, years: years.length, classes: new Set(activities.map((a) => a.class_id)).size, lessons: activities.reduce((n, a) => n + a.periods_week, 0), blocks: new Set(activities.map((a) => a.block).filter(Boolean)).size } };
}
module.exports = { fromWren };
