'use strict';
const data = require('./rota-data');
const solver = require('./rota-solver');
const S = require('./rota-statutory');

const nameList = (inputs) => new Map(inputs.staff.map(s => [s.id, data.nameOf(s)]));

/** Apply preferences to one day's people. Manual "off"/"times" are availability: absolute. Learnt ones are habits. */
function withPreferences(inputs, day, { learnt = true } = {}) {
  const people = [], applied = [];
  for (const p of day.people) {
    const mine = inputs.preferences.filter(x => x.staff_id === p.staffId && x.day_of_week === day.dow && (learnt || x.source === 'manual'));
    const q = { ...p };
    if (mine.some(x => x.kind === 'off')) { applied.push(...mine.filter(x => x.kind === 'off')); continue; }
    for (const x of mine) {
      if (x.kind === 'room' && inputs.rooms.some(r => r.id === Number(x.value))) q.prefRoom = Number(x.value);
      else if (x.kind === 'lunch' && S.toMin(x.value) != null) q.learntBreak = S.toMin(x.value);
      else if (x.kind === 'times') {
        const [a, b] = String(x.value).split('-').map(S.toMin);
        if (a == null || b == null || b <= a) continue;
        q.start = a; q.end = b;
        if (b - a > 360 && q.breakMins < 20) q.breakMins = 60;
      }
      applied.push(x);
    }
    people.push(q);
  }
  return { people, applied };
}

const hardOf = o => o.cost.slice(0, 3);
const worse = (a, b) => { for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] > b[i]; } return false; };

/** Solve every open day. Pure given `inputs`. */
function solveWeek(inputs) {
  const prevRoom = new Map();
  return inputs.days.map(day => {
    if (day.closed) return { date: day.date, closed: day.closed, options: [] };
    const base = { rooms: inputs.rooms, children: day.children, ratios: inputs.ratios, pfaRegisterHeld: inputs.pfaRegisterHeld };
    const carry = list => list.map(p => ({ ...p, lastRoom: p.lastRoom != null ? p.lastRoom : prevRoom.get(p.staffId) || null }));
    let pref = withPreferences(inputs, day);
    let solved = solver.solveDay(base, carry(pref.people));
    let habitsDropped = false;
    const hard = hardOf(solved.options[0]);
    if ((hard[0] || hard[1] || hard[2]) && pref.applied.some(x => x.source === 'learnt')) {
      // a habit must never cost a ratio: try again with availability only
      const plain = withPreferences(inputs, day, { learnt: false });
      const again = solver.solveDay(base, carry(plain.people));
      if (worse(hard, hardOf(again.options[0]))) { solved = again; pref = plain; habitsDropped = true; }
    }
    for (const s of solved.options[0].shifts) if (s.room != null) prevRoom.set(s.staffId, s.room);
    return { date: day.date, closed: null, options: solved.options, applied: pref.applied, habitsDropped };
  });
}

const describeOption = (inputs, o) => o.shifts.filter(s => s.counts).map(s => {
  const room = inputs.rooms.find(r => r.id === s.room);
  return `#${s.staffId} ${room ? room.name : '-'}${s.breakStart != null ? ' lunch ' + S.hhmm(s.breakStart) : ''}${s.covers.map(c => ` covers ${(inputs.rooms.find(r => r.id === c.room) || {}).name} ${S.hhmm(c.from)}-${S.hhmm(c.to)}`).join('')}`;
}).join('; ');

function habitText(inputs, p) {
  const who = nameList(inputs).get(p.staff_id) || `staff #${p.staff_id}`;
  const day = data.DAYNAMES[p.day_of_week];
  const because = p.reason ? ` (“${p.reason}”)` : '';
  if (p.kind === 'room') return `put ${who} in ${(inputs.rooms.find(r => r.id === Number(p.value)) || {}).name || 'room ' + p.value} on ${day}s${because}`;
  if (p.kind === 'lunch') return `give ${who} lunch at ${p.value} on ${day}s${because}`;
  if (p.kind === 'times') return `roster ${who} ${String(p.value).replace('-', '–')} on ${day}s${because}`;
  return `leave ${who} off on ${day}s${because}`;
}

/**
 * The model's note is shown only if it invents nothing: every number in it must be in the facts,
 * and it may not say the week is fine when the check says otherwise.
 */
function noteIsHonest(note, facts, verdict, staffIds = []) {
  const t = String(note || '').trim();
  if (!t || t.length > 900) return false;
  const known = new Set((facts.match(/\d+/g) || []).map(Number));
  // "#102" naming a real person on this rota is not a figure; any other number must be in the facts
  const figures = t.replace(/#(\d+)/g, (m, n) => (staffIds.includes(Number(n)) ? '' : m));
  if ((figures.match(/\d+/g) || []).map(Number).some(n => !known.has(n))) return false;
  if (verdict === 'short' && (!/short|not met|gap|missing|below|no .*first aid/i.test(t) || /all (ratios|days|rooms)[^.]*\b(met|covered|fine)\b/i.test(t))) return false;
  if (verdict === 'unknown' && /all (ratios|rules|checks)[^.]*\b(met|pass)/i.test(t)) return false;
  return true;
}

/**
 * Ask the local model to rank equally good options and write the note. `generate` is injected in
 * tests. Any failure at all leaves the solver's first choice and no note.
 */
async function askModel(inputs, solved, facts, verdict, { generate } = {}) {
  const choosable = solved.filter(d => d.options.length > 1);
  const habits = inputs.preferences.map(p => habitText(inputs, p).replace(/[A-Z][a-z]+ [A-Z]\b/g, () => 'staff #' + p.staff_id));
  // names never go to the model: staff are numbers there and back
  let anon = facts;
  for (const [id, name] of [...nameList(inputs)].sort((a, b) => b[1].length - a[1].length)) anon = anon.split(name).join(`staff #${id}`);
  const prompt = [
    'You help a nursery manager with next week\'s staff rota. The ratios have ALREADY been checked by software; do not recalculate them.',
    choosable.length ? 'For each day below, pick the option that best fits the manager\'s habits. All options for a day are equally legal.' : 'There is nothing to choose between.',
    habits.length ? 'Manager\'s habits:\n- ' + habits.join('\n- ') : 'No habits recorded yet.',
    choosable.map(d => `${d.date}\n` + d.options.map(o => `  option ${o.id}: ${describeOption(inputs, o)}`).join('\n')).join('\n'),
    'Checked facts about the first option of each day:\n' + anon,
    'Reply with JSON only: {"choices": {"YYYY-MM-DD": "A"}, "note": "at most three plain British English sentences about what to watch, using only numbers that appear in the facts"}',
  ].filter(Boolean).join('\n\n');
  try {
    const sovereign = generate ? null : require('./sovereign-model');
    const run = generate || (o => sovereign.generateJSON(o));
    const r = await run({ prompt, numPredict: 700, timeoutMs: 90000, keepAlive: -1 });
    if (!r || !r.ok) return { used: false, why: (r && r.error) || 'no answer', choices: {}, note: null };
    const choices = {};
    for (const d of choosable) {
      const pick = r.value.choices && r.value.choices[d.date];
      if (d.options.some(o => o.id === pick)) choices[d.date] = pick;       // anything else is ignored
    }
    let note = typeof r.value.note === 'string' ? r.value.note.trim() : '';
    if (!noteIsHonest(note, anon + ' ' + choosable.map(d => d.date).join(' '), verdict, inputs.staff.map(s => s.id))) note = '';
    for (const [id, name] of nameList(inputs)) note = note.replace(new RegExp(`(staff )?#${id}\\b`, 'gi'), name);
    return { used: true, why: null, choices, note: note || null };
  } catch (e) {
    return { used: false, why: e.message, choices: {}, note: null };
  }
}

const rowsFor = (solved, pick) => solved.flatMap(d => {
  if (d.closed) return [];
  const o = d.options.find(x => x.id === pick[d.date]) || d.options[0];
  return o.shifts.map(s => ({ shift_date: d.date, staff_id: s.staffId, room_id: s.room, planned_start: S.hhmm(s.start), planned_end: S.hhmm(s.end),
    break_mins: s.breakMins, break_start: s.breakStart == null ? null : S.hhmm(s.breakStart), covers: data.coversOut(s.covers), is_absent: false, notes: null }));
});
const awayRows = inputs => inputs.days.flatMap(d => (d.away || []).map(a => ({ shift_date: d.date, staff_id: a.staffId, room_id: a.room || null,
  planned_start: S.hhmm(a.start), planned_end: S.hhmm(a.end), break_mins: a.end - a.start > 360 ? 60 : 0, break_start: null, covers: [], is_absent: true,
  notes: a.why === 'away' ? 'Away (approved absence)' : 'Time off in lieu' })));
const asStored = (rows) => rows.map(r => ({ ...r, is_meeting: false, is_open: false }));

const snapshotOf = shifts => shifts.filter(s => !s.is_open && s.staff_id).map(s => ({
  staff_id: s.staff_id, shift_date: s.shift_date, slot: s.shift_slot || 'FULL', room_id: s.room_id,
  planned_start: s.planned_start ? String(s.planned_start).slice(0, 5) : null, planned_end: s.planned_end ? String(s.planned_end).slice(0, 5) : null,
  break_start: s.break_start ? String(s.break_start).slice(0, 5) : null, break_mins: Number(s.break_mins) || 0, is_absent: !!s.is_absent, covers: s.covers || [],
}));

class BuildRefused extends Error { constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; } }

/**
 * Build the week and save it as a DRAFT. Refuses a published week, and an existing draft unless
 * replace=true (the shifts replaced are kept on the build row). Open shifts are left alone.
 */
async function buildWeek(pool, weekStart, { userId = null, replace = false, generate, useModel = true } = {}) {
  const ws = data.mondayOf(weekStart);
  const { rows: wk } = await pool.query('SELECT * FROM rota_weeks WHERE week_start = $1', [ws]);
  if (wk[0] && wk[0].published_at) throw new BuildRefused('rota_published', 'This week is published. Unlock it first if you want to rebuild it.');
  const existing = wk[0] ? await data.weekShifts(pool, ws) : [];
  if (existing.some(s => !s.is_open) && !replace) throw new BuildRefused('rota_exists', 'There is already a draft for this week.');

  const inputs = await data.loadInputs(pool, ws);
  if (inputs.days.every(d => d.closed)) throw new BuildRefused('week_closed', 'The nursery is closed all that week, so there is nothing to build.', 400);
  const solved = solveWeek(inputs);
  const first = {};
  const factsFor = async pick => data.analyseWeek(pool, ws, { inputs, shifts: asStored([...rowsFor(solved, pick), ...awayRows(inputs)]) });
  let report = await factsFor(first);
  const factsText = r => r.days.map(d => `${d.label}: ${d.lines.map(l => l.text).join(' ') || 'every rule met with a spare.'}`).join('\n');
  const model = useModel ? await askModel(inputs, solved, factsText(report), report.verdict, { generate }) : { used: false, why: 'not asked', choices: {}, note: null };
  if (Object.entries(model.choices).some(([, id]) => id !== 'A')) {
    report = await factsFor(model.choices);
    model.note = null;                              // the note was written about the first options
  }
  const rows = [...rowsFor(solved, model.choices), ...awayRows(inputs)];

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: w } = await client.query(`
      INSERT INTO rota_weeks (week_start, status, generated_from_pattern_at, created_at) VALUES ($1, 'draft', now(), now())
      ON CONFLICT (week_start) DO UPDATE SET generated_from_pattern_at = now(),
        -- an unlocked week that has been published stays 'published', so staff keep seeing that version
        status = CASE WHEN rota_weeks.version > 0 THEN rota_weeks.status ELSE 'draft' END
      RETURNING id, published_at`, [ws]);
    const weekId = w[0].id;
    if (w[0].published_at) throw new BuildRefused('rota_published', 'This week was published while it was being built.');
    // only a draft's own assigned rows are replaced; they are kept on the build row first
    await client.query('DELETE FROM rota_shifts WHERE rota_week_id = $1 AND COALESCE(is_open,false) = false', [weekId]);
    for (const r of rows) {
      const dow = (new Date(r.shift_date + 'T00:00:00Z').getUTCDay() + 6) % 7;
      await client.query(`
        INSERT INTO rota_shifts (rota_week_id, staff_id, shift_date, day_of_week, planned_start, planned_end, room_id, break_mins, break_start, covers, is_absent, notes, source, label, conflict_flags, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'ai-builder','Day','[]',now())`,
        [weekId, r.staff_id, r.shift_date, dow, r.planned_start, r.planned_end, r.room_id, r.break_mins, r.break_start, JSON.stringify(r.covers), r.is_absent, r.notes]);
    }
    const stored = snapshotOf((await data.weekShifts(client, ws)));
    const used = new Map();
    for (const d of solved) for (const p of d.applied || []) used.set(p.id, p);
    const summary = {
      verdict: report.verdict, note: model.note, model_used: model.used, model_why: model.why,
      habits: [...used.values()].map(p => habitText(inputs, p)),
      habits_dropped: solved.filter(d => d.habitsDropped).map(d => data.dayLabel(d.date)),
      facts: report.days.map(d => ({ date: d.date, label: d.label, verdict: d.verdict, lines: d.lines })),
    };
    const { rows: b } = await client.query(`
      INSERT INTO rota_builds (week_start, rota_week_id, built_by, generated, baseline, replaced, summary, model)
      VALUES ($1,$2,$3,$4,$4,$5,$6,$7) RETURNING id`,
      [ws, weekId, userId, JSON.stringify(stored), existing.length ? JSON.stringify(snapshotOf(existing)) : null, JSON.stringify(summary), model.used ? require('./ai-models').model('default') : null]);
    await client.query('COMMIT');
    return { build_id: b[0].id, week_id: weekId, week_start: ws, shifts_created: rows.length, summary };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

// ── Lunches and cover for a draft somebody has edited ────────────────────────
/**
 * Keep every room and every lunch that has a time; give a time to each lunch without one; then work
 * the lunch cover out again. Draft only.
 */
async function recover(pool, weekStart) {
  const ws = data.mondayOf(weekStart);
  const { rows: w } = await pool.query('SELECT id, published_at FROM rota_weeks WHERE week_start = $1', [ws]);
  if (!w.length) throw new BuildRefused('no_rota', 'There is no rota for this week yet.', 404);
  if (w[0].published_at) throw new BuildRefused('rota_published', 'This week is published. Unlock it first.');
  const inputs = await data.loadInputs(pool, ws);
  inputs.pfaUntil = (await data.firstAid(pool)).until;
  const shifts = await data.weekShifts(pool, ws);
  let updated = 0;
  for (const day of inputs.days) {
    if (day.closed) continue;
    const model = data.dayModel(inputs, day, shifts);
    if (!model.shifts.length) continue;
    const held = new Map(day.people.map(p => [p.staffId, p]));
    // one entry per shift row (an AM and a PM for the same person are two)
    const people = model.shifts.map(s => ({
      staffId: s.shiftId, start: s.start, end: s.end, breakMins: s.breakMins, fixedRoom: s.room,
      fixedBreak: s.breakStart == null ? null : s.breakStart, prefBreak: held.get(s.staffId) ? held.get(s.staffId).prefBreak : null,
      learntBreak: null, prefRoom: null, homeRoom: s.room, lastRoom: null, counts: s.counts, level: s.level, pfa: s.pfa, qts13: s.qts13,
    }));
    const best = solver.solveDay(model, people, { restarts: 3 }).options[0];
    for (const s of best.shifts) {
      await pool.query('UPDATE rota_shifts SET break_start = $2, covers = $3 WHERE id = $1',
        [s.staffId, s.breakStart == null ? null : S.hhmm(s.breakStart), JSON.stringify(data.coversOut(s.covers))]);
      updated++;
    }
  }
  return { updated };
}

function diffShifts(before, after) {
  const key = s => `${s.staff_id}|${s.shift_date}|${s.slot}`;
  const a = new Map(before.map(s => [key(s), s])), b = new Map(after.map(s => [key(s), s]));
  const out = [];
  for (const [k, o] of a) {
    const n = b.get(k);
    const at = { staff_id: o.staff_id, shift_date: o.shift_date };
    if (!n) { if (!o.is_absent) out.push({ ...at, field: 'removed', old_value: `${o.planned_start}-${o.planned_end}`, new_value: '' }); continue; }
    if (o.is_absent || n.is_absent) continue;                 // an absence is not a habit
    if ((o.room_id || null) !== (n.room_id || null)) out.push({ ...at, field: 'room', old_value: String(o.room_id || ''), new_value: String(n.room_id || '') });
    if (o.planned_start !== n.planned_start || o.planned_end !== n.planned_end) out.push({ ...at, field: 'times', old_value: `${o.planned_start}-${o.planned_end}`, new_value: `${n.planned_start}-${n.planned_end}` });
    if (n.break_start && o.break_start !== n.break_start) out.push({ ...at, field: 'lunch', old_value: o.break_start || '', new_value: n.break_start });
  }
  for (const [k, n] of b) if (!a.has(k) && !n.is_absent) out.push({ staff_id: n.staff_id, shift_date: n.shift_date, field: 'added', old_value: '', new_value: `${n.planned_start}-${n.planned_end}` });
  return out;
}

const KIND = { room: 'room', lunch: 'lunch', times: 'times', removed: 'off' };
/**
 * A habit is learnt from the same change made in two different weeks, or from one change with a
 * reason typed. A deleted habit stays deleted.
 */
async function learnFrom(db, edit) {
  const kind = KIND[edit.field];
  if (!kind || (kind !== 'off' && !edit.new_value)) return null;
  const dow = (new Date(edit.shift_date + 'T00:00:00Z').getUTCDay() + 6) % 7;
  const value = kind === 'off' ? '' : edit.new_value;
  const { rows: n } = await db.query(`
    SELECT count(DISTINCT week_start)::int AS weeks, max(reason) AS reason FROM rota_edits
     WHERE staff_id = $1 AND field = $2 AND new_value = $3 AND EXTRACT(ISODOW FROM shift_date)::int = $4`,
    [edit.staff_id, edit.field, edit.new_value, dow + 1]);
  if (n[0].weeks < 2 && !n[0].reason) return null;
  // the newest habit of a kind replaces an older learnt one for the same person and weekday
  await db.query(`UPDATE rota_preferences SET active = false, updated_at = now()
     WHERE staff_id = $1 AND day_of_week = $2 AND kind = $3 AND value <> $4 AND source = 'learnt' AND active`, [edit.staff_id, dow, kind, value]);
  const { rows } = await db.query(`
    INSERT INTO rota_preferences (source, staff_id, day_of_week, kind, value, reason, evidence) VALUES ('learnt',$1,$2,$3,$4,$5,$6)
    ON CONFLICT (staff_id, day_of_week, kind, value) DO UPDATE SET evidence = $6, reason = COALESCE($5, rota_preferences.reason), active = true, updated_at = now()
      WHERE rota_preferences.deleted_at IS NULL
    RETURNING *`, [edit.staff_id, dow, kind, value, n[0].reason, n[0].weeks]);
  return rows[0] || null;
}

/** Compare the week with the builder's draft and record anything changed since last time. Never throws. */
async function recordEdits(db, weekStart, userId, reason) {
  try {
    const ws = data.mondayOf(weekStart);
    const { rows: b } = await db.query('SELECT id, baseline FROM rota_builds WHERE week_start = $1 ORDER BY id DESC LIMIT 1', [ws]);
    if (!b.length) return [];
    const now = snapshotOf(await data.weekShifts(db, ws));
    const found = diffShifts(b[0].baseline || [], now);
    if (!found.length) return [];
    const why = String(reason || '').trim().slice(0, 300) || null;
    const saved = [];
    for (const e of found) {
      const { rows } = await db.query(`INSERT INTO rota_edits (build_id, week_start, staff_id, shift_date, field, old_value, new_value, reason, edited_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *, shift_date::text AS shift_date`,
        [b[0].id, ws, e.staff_id, e.shift_date, e.field, e.old_value, e.new_value, why, userId]);
      saved.push(rows[0]);
    }
    await db.query('UPDATE rota_builds SET baseline = $1 WHERE id = $2', [JSON.stringify(now), b[0].id]);
    for (const e of saved) await learnFrom(db, e);
    return saved;
  } catch (e) {
    console.error('[rota-builder] could not record edits:', e.message);
    return [];
  }
}

// ── Keeping lunches through a grid save ──────────────────────────────────────
// POST /week/:date/draft deletes and re-inserts the week and knows nothing about lunch times or
// cover moves. These two carry them across for any shift whose person, day and times are unchanged.
async function snapshotBreaks(db, weekId) {
  try {
    return (await db.query(`SELECT staff_id, shift_date::text AS d, shift_slot, room_id, planned_start::text AS s, planned_end::text AS e, break_start::text AS bs, covers, source
      FROM rota_shifts WHERE rota_week_id = $1 AND COALESCE(is_open,false) = false`, [weekId])).rows;
  } catch (e) { return []; }
}
async function restoreBreaks(db, weekId, before) {
  try {
    for (const r of before) {
      if (!r.bs && !(r.covers && r.covers.length) && r.source !== 'ai-builder') continue;
      await db.query(`UPDATE rota_shifts SET break_start = $5, source = CASE WHEN $8 = 'ai-builder' THEN 'ai-builder' ELSE source END,
          covers = CASE WHEN room_id IS NOT DISTINCT FROM $6 THEN $7::jsonb ELSE '[]'::jsonb END
        WHERE rota_week_id = $1 AND staff_id = $2 AND shift_date = $3::date AND shift_slot IS NOT DISTINCT FROM $4
          AND planned_start::text IS NOT DISTINCT FROM $9 AND planned_end::text IS NOT DISTINCT FROM $10`,
        [weekId, r.staff_id, r.d, r.shift_slot, r.bs, r.room_id, JSON.stringify(r.covers || []), r.source, r.s, r.e]);
    }
  } catch (e) { console.error('[rota-builder] could not keep lunch times through the save:', e.message); }
}

module.exports = { BuildRefused, withPreferences, solveWeek, askModel, noteIsHonest, habitText, buildWeek, recover, diffShifts, learnFrom, recordEdits, snapshotOf, snapshotBreaks, restoreBreaks };
