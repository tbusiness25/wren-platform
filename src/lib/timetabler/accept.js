'use strict';
/**
 * Makes a finished draft the school's timetable, and puts the old one back if they change their mind.
 *   timetable_activities   what the timetable, cover and swap pages read
 *   timetable_slots        what pupils, parents and class pages read: one row for each class and lesson
 * Everything it takes away is kept in the draft's `undo` first. The caller holds the transaction.
 */
const low = (x) => String(x ?? '').trim().toLowerCase(), own = (id) => { const m = /^w(\d+)$/.exec(String(id ?? '')); return m ? +m[1] : null; };

async function accept(client, s, draft) {
  const state = draft.state || {}, result = draft.result || {}, placed = result.assignments || result.partial_assignments || [], weeks = +(state.calendar || {}).weeks || 1, notes = [];
  if (!placed.length) throw Object.assign(new Error('There are no lessons in this draft.'), { status: 400 });
  const rows = async (sql, args) => (await client.query(sql, args)).rows;

  // the school's own periods. The wizard counts lessons only (1 to 5); Wren's list has registration, break and lunch in it too
  const periodAt = new Map(), times = (state.calendar || {}).period_times || [], P = +(state.calendar || {}).periods_per_day || 6;
  for (let w = 1; w <= weeks; w++) for (let d = 1; d <= 5; d++) {
    let list = await rows(`SELECT id, period_num, start_time, end_time, is_break, is_lunch FROM ${s}.timetable_periods WHERE week_pattern = $1 AND day_of_week = $2 ORDER BY period_num`, [w, d]);
    if (!list.length && w === 2) { await client.query(`INSERT INTO ${s}.timetable_periods (week_pattern, day_of_week, period_num, label, start_time, end_time, is_break, is_lunch) SELECT 2, day_of_week, period_num, label, start_time, end_time, is_break, is_lunch FROM ${s}.timetable_periods WHERE week_pattern = 1 AND day_of_week = $1 ON CONFLICT DO NOTHING`, [d]); list = await rows(`SELECT id, period_num, start_time, end_time, is_break, is_lunch FROM ${s}.timetable_periods WHERE week_pattern = 2 AND day_of_week = $1 ORDER BY period_num`, [d]); }
    const lessons = list.filter((p) => !p.is_break && !p.is_lunch && p.period_num > 0); let top = Math.max(0, ...list.map((p) => p.period_num));
    for (let n = lessons.length + 1; n <= P && top < 9; n++) { const t = times.find((x) => +x.period === n) || {}; lessons.push((await rows(`INSERT INTO ${s}.timetable_periods (week_pattern, day_of_week, period_num, label, start_time, end_time) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, period_num, start_time, end_time`, [w, d, ++top, `Period ${n}`, t.start || null, t.end || null]))[0]); }
    lessons.slice(0, P).forEach((p, i) => periodAt.set(`${w}.${d}.${i + 1}`, p));
  }

  // who and where, by Wren's own number, or by name for what was typed in by hand
  const people = await rows(`SELECT id, first_name, last_name FROM ${s}.staff WHERE is_active`), roomRows = await rows(`SELECT id, name, code FROM ${s}.rooms`), subjectRows = await rows(`SELECT id, name, code FROM ${s}.subjects ORDER BY id`), classRows = await rows(`SELECT id, name, code FROM ${s}.classes`);
  const find = (list, id, names, match) => { const n = own(id); if (n && list.some((x) => x.id === n)) return n; const want = names.map(low).filter(Boolean), hit = list.find((x) => match(x).map(low).some((y) => y && want.includes(y))); return hit ? hit.id : null; };
  const teacher = (a) => find(people, a.teacher_id, [a.teacher_name], (x) => [`${x.first_name} ${x.last_name}`]), room = (a) => find(roomRows, a.room_id, [a.room_code, a.room_name], (x) => [x.code, x.name]);
  const subject = (a) => find(subjectRows, a.subject_id, [a.subject_name], (x) => [x.name]), klass = (a) => (a.class_id != null && classRows.some((x) => x.id === +a.class_id) ? +a.class_id : find(classRows, null, [a.class_name], (x) => [x.name, x.code]));
  const lost = { teacher: new Set(), room: new Set(), subject: new Set() }, cut = (x, n) => (x == null ? null : String(x).slice(0, n)), num = (x) => { const n = parseInt(String(x ?? '').replace(/\D+/g, ''), 10); return n >= 7 && n <= 13 ? n : null; };
  const lessons = placed.map((a) => {
    const t = teacher(a), r = room(a), j = subject(a), p = periodAt.get(`${a.week_pattern}.${a.day_of_week}.${a.period_num}`);
    if (a.teacher_name && !t) lost.teacher.add(a.teacher_name); if (a.room_code && !r) lost.room.add(a.room_code); if (a.subject_name && !j) lost.subject.add(a.subject_name);
    return { a, t, r, j, c: klass(a), p, set: a.class_name || (a.set_num ? `Set ${a.set_num}` : null) };
  });
  const list = (x) => { const l = [...x]; return l.slice(0, 5).join(', ') + (l.length > 5 ? ` and ${l.length - 5} more` : ''); };
  if (lost.teacher.size) notes.push(`These teachers are on the timetable by name only, because they are not on the staff list: ${list(lost.teacher)}.`);
  if (lost.room.size) notes.push(`These rooms are on the timetable by name only, because they are not on the room list: ${list(lost.room)}.`);

  // keep what is there now, then swap it
  const has = async (t) => (await rows('SELECT to_regclass($1) AS t', [`${s}.${t}`]))[0].t !== null, classIds = [...new Set(lessons.map((l) => l.c).filter(Boolean))], undo = { at: new Date().toISOString(), classes: classIds };
  undo.activities = await rows(`SELECT * FROM ${s}.timetable_activities`);
  for (const t of ['timetable_cover', 'timetable_swaps']) undo[t] = (await has(t)) ? await rows(`SELECT * FROM ${s}.${t}`) : [];
  undo.slots = classIds.length ? await rows(`SELECT * FROM ${s}.timetable_slots WHERE class_id = ANY($1::int[])`, [classIds]) : [];
  await client.query(`DELETE FROM ${s}.timetable_activities`);
  if (classIds.length) await client.query(`DELETE FROM ${s}.timetable_slots WHERE class_id = ANY($1::int[])`, [classIds]);
  if (undo.timetable_cover.length) notes.push(`${undo.timetable_cover.length} cover arrangement${undo.timetable_cover.length === 1 ? '' : 's'} belonged to the old timetable and went with it. Putting the old one back brings ${undo.timetable_cover.length === 1 ? 'it' : 'them'} back.`);

  const batch = require('crypto').randomUUID(), col = (f) => lessons.map(f);
  await client.query(`INSERT INTO ${s}.timetable_activities (source_kind, import_batch, week_pattern, day_of_week, period_id, year_group, subject_id, class_id, teacher_id, room_id, teacher_name, subject_name, room_code, pupil_count, is_double, notes)
    SELECT 'generated', $1, * FROM unnest($2::int[],$3::int[],$4::int[],$5::int[],$6::int[],$7::int[],$8::int[],$9::int[],$10::text[],$11::text[],$12::text[],$13::int[],$14::boolean[],$15::text[])`,
    [batch, col((l) => l.a.week_pattern), col((l) => l.a.day_of_week), col((l) => (l.p ? l.p.id : null)), col((l) => num(l.a.year_group)), col((l) => l.j), col((l) => l.c), col((l) => l.t), col((l) => l.r), col((l) => cut(l.a.teacher_name, 100)), col((l) => cut(l.a.subject_name, 100)), col((l) => cut(l.a.room_code, 20)), col((l) => l.a.pupil_count || null), col((l) => !!l.a.is_double), col((l) => (l.c ? null : l.set))]);

  // pupils, parents and class pages. Two weeks: one row where both weeks are the same, and "(week A)" on the ones that differ
  const cells = new Map(); for (const l of lessons) { if (!l.c) continue; const k = [l.c, l.a.day_of_week, l.a.period_num, l.a.subject_name, l.t || l.a.teacher_name, l.a.room_code].join('|'); if (!cells.has(k)) cells.set(k, { l, weeks: new Set() }); cells.get(k).weeks.add(l.a.week_pattern); }
  const out = [...cells.values()].map(({ l, weeks: w }) => ({ c: l.c, d: l.a.day_of_week - 1, p: l.a.period_num, a: l.p ? l.p.start_time : null, b: l.p ? l.p.end_time : null, s: cut(`${l.a.subject_name || 'Lesson'}${weeks > 1 && w.size === 1 ? ` (week ${[...w][0] === 1 ? 'A' : 'B'})` : ''}`, 80), r: cut(l.a.room_code || l.a.room_name, 60), t: l.t })).filter((x) => x.p <= 8 && x.d <= 4), f = (k) => out.map((x) => x[k]);
  if (out.length) await client.query(`INSERT INTO ${s}.timetable_slots (class_id, day_of_week, period, start_time, end_time, subject, room, teacher_id) SELECT * FROM unnest($1::int[],$2::int[],$3::int[],$4::time[],$5::time[],$6::text[],$7::text[],$8::int[])`, [f('c'), f('d'), f('p'), f('a'), f('b'), f('s'), f('r'), f('t')]);
  const without = lessons.filter((l) => !l.c).length; if (without) notes.push(`${without} lesson${without === 1 ? ' is' : 's are'} for classes Wren does not have yet, so pupils and parents cannot see ${without === 1 ? 'it' : 'them'}. Add the classes under Classes, or start the draft with "Fill in from Wren".`);
  await client.query(`UPDATE ${s}.timetable_drafts SET status = 'accepted', undo = $1, updated_at = now() WHERE id = $2`, [JSON.stringify(undo), draft.id]);
  return { inserted: lessons.length, shown_to_families: out.length, batch_id: batch, notes };
}

async function putBack(client, s, draft) {
  const u = draft.undo; if (!u) throw Object.assign(new Error('There is no earlier timetable kept with this draft.'), { status: 400 });
  const back = async (t, list) => { if (list && list.length) await client.query(`INSERT INTO ${s}.${t} SELECT * FROM jsonb_populate_recordset(NULL::${s}.${t}, $1::jsonb)`, [JSON.stringify(list)]); };
  await client.query(`DELETE FROM ${s}.timetable_activities`); if ((u.classes || []).length) await client.query(`DELETE FROM ${s}.timetable_slots WHERE class_id = ANY($1::int[])`, [u.classes]);
  await back('timetable_activities', u.activities); await back('timetable_cover', u.timetable_cover); await back('timetable_swaps', u.timetable_swaps); await back('timetable_slots', u.slots);
  await client.query(`UPDATE ${s}.timetable_drafts SET status = $2, undo = NULL, updated_at = now() WHERE id = $1`, [draft.id, (draft.result || {}).success ? 'generated' : 'infeasible']);
  return { lessons: u.activities.length };
}
module.exports = { accept, putBack };
