'use strict';
const data = require('./rota-data');
const S = require('./rota-statutory');
const solver = require('./rota-solver');
const publish = require('./rota-publish');
const { snapshotOf } = require('./rota-builder');
const { countsOnRatio } = require('./ratio-eligibility');
const ER = require('./employment-rules');
const SL = require('./sickness-line');

const MAX_DAY = 10 * 60;               // nobody is suggested for more than ten hours from first to last minute
const TYPE_BASE = Object.freeze({ none: 4, move: 3, extend: 2, call_in: 1, pair: 0 });
const REASONS = Object.freeze(['already in', 'knows the room', 'agreed to stay or come in', 'needs the hours', 'owes or wants TOIL', 'qualification or first aid', 'said no', 'keeps key children settled', 'cheaper', 'other']);

const total = t => [t.shortPersonSlots, t.qualFail, t.pfaFail, t.qualUnknown + t.pfaUnknown];
const problems = t => t.shortPersonSlots + t.qualFail + t.pfaFail;
const better = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
const clone = shifts => shifts.map(s => Object.assign({}, s, { covers: (s.covers || []).map(c => Object.assign({}, c)) }));
const span = (a, b) => `${S.hhmm(a)}–${S.hhmm(b)}`;

/** Consecutive slot indexes → [{from,to}] in minutes. */
function blocks(indexes) {
  const out = [];
  for (const i of indexes) {
    const from = S.slotStart(i), last = out[out.length - 1];
    if (last && last.to === from) last.to += S.SLOT; else out.push({ from, to: from + S.SLOT });
  }
  return out;
}

// ── the day, with and without them ──────────────────────────────────────────────────────────────
async function dayCase(db, absentId, date) {
  const closed = await require('../services/ratio-engine').closedReason(db, date);
  if (closed || !ER.isoDow(date) || ER.isoDow(date) > 5) return { closed: closed || 'Weekend: the nursery is closed.' };
  const inputs = await data.loadInputs(db, date);
  inputs.pfaUntil = (await data.firstAid(db)).until;
  const day = inputs.days.find(d => d.date === date);
  if (!day || day.closed) return { closed: (day && day.closed) || 'Closed.' };
  const week = await data.weekShifts(db, inputs.weekStart);
  const stored = week.filter(r => r.shift_date === date);
  const base = { rooms: inputs.rooms, children: day.children, ratios: inputs.ratios, pfaRegisterHeld: inputs.pfaRegisterHeld };
  let planned, source;
  if (stored.length) {
    // their own shift was marked away when they rang: for "as planned" it is read as if they were coming
    planned = data.dayModel(inputs, day, stored.map(r => (r.staff_id === absentId ? Object.assign({}, r, { is_absent: false }) : r))).shifts;
    source = 'rota';
  } else {
    planned = day.people.length ? solver.solveDay(base, day.people).options[0].shifts : [];
    source = 'pattern';
  }
  const mine = planned.filter(s => s.staffId === absentId);
  const without = planned.filter(s => s.staffId !== absentId);
  const evalOf = shifts => S.evaluateDay(Object.assign({ shifts }, base));
  return { inputs, day, week, stored, source, base, planned, mine, without, evalOf, before: evalOf(planned), after: evalOf(without) };
}

function gapOf(c) {
  const rooms = [];
  for (const r of c.inputs.rooms) {
    const pick = f => c.after.slots.filter(s => f(s.rooms[r.id])).map(s => s.i);
    const short = pick(x => x.status === 'short'), qual = pick(x => x.qual === 'fail');
    if (!short.length && !qual.length) continue;
    const worst = Math.max(0, ...short.map(i => c.after.slots[i].rooms[r.id].required - c.after.slots[i].rooms[r.id].onFloor.length));
    rooms.push({ room_id: r.id, room: r.name, short: S.ranges(short), qualifications: S.ranges(qual), most_missing: worst, slots: [...new Set(short.concat(qual))].sort((a, b) => a - b) });
  }
  const pfa = c.after.slots.filter(s => s.firstAid === 'fail').map(s => s.i);
  const already = problems(c.before.totals);
  return {
    source: c.source,
    their_shift: c.mine.map(s => ({ start: S.hhmm(s.start), end: S.hhmm(s.end), room_id: s.room, room: (c.inputs.rooms.find(r => r.id === s.room) || {}).name || null })),
    rooms: rooms.map(r => { const x = Object.assign({}, r); delete x.slots; return x; }),
    first_aid: S.ranges(pfa),
    needed: problems(c.after.totals) > 0,
    already_short_before: already > 0,
    unknown: c.after.totals.qualUnknown + c.after.totals.pfaUnknown + c.after.totals.uncheckedRoomSlots > 0,
    no_shift: !c.mine.length,
    // their own unconfirmed absence is not news on this screen
    warnings: c.inputs.warnings.filter(w => !/^Leave still waiting/.test(w)),
    _slots: rooms,
  };
}

// ── the candidates ──────────────────────────────────────────────────────────────────────────────
function gapRooms(c, gap) {
  const ids = gap._slots.map(r => ({ id: r.room_id, slots: r.slots }));
  const pfa = c.after.slots.filter(s => s.firstAid === 'fail').map(s => s.i);
  if (!ids.length && pfa.length) ids.push({ id: (c.mine[0] && c.mine[0].room) || c.inputs.rooms[0].id, slots: pfa });
  return ids;
}

function addCover(shift, room, wins) {
  for (const w of wins) {
    shift.covers = shift.covers.filter(x => !(x.from < w.to && x.to > w.from));
    shift.covers.push({ from: w.from, to: w.to, room });
  }
  shift.covers.sort((a, b) => a.from - b.from);
}

/** Apply one change to a list of shifts (in memory). */
function applyChange(shifts, ch) {
  const out = clone(shifts);
  if (ch.kind === 'add') { out.push(Object.assign({ covers: [] }, ch.shift)); return out; }
  const s = out.find(x => x.staffId === ch.staff_id);
  if (!s) return out;
  if (ch.kind === 'hours') { s.start = ch.start; s.end = ch.end; }
  addCover(s, ch.room_id, ch.windows);
  return out;
}

function singles(c, gap, people) {
  const found = [];
  const mine = c.mine.length ? { start: Math.min(...c.mine.map(s => s.start)), end: Math.max(...c.mine.map(s => s.end)) } : { start: S.DAY_START, end: S.DAY_END };
  for (const g of gapRooms(c, gap)) {
    for (const s of c.without) {
      if (!s.counts) continue;
      // move: somebody already working, into the short room for the half hours it is short
      const here = g.slots.filter(i => { const w = S.whereIs(s, i); return w && !w.onBreak && w.room !== g.id; });
      if (here.length) {
        const wins = blocks(here);
        found.push({ type: 'move', staff: [s.staffId], room_id: g.id, changes: [{ kind: 'cover', staff_id: s.staffId, room_id: g.id, windows: wins }], windows: wins });
      }
      // stay later or start earlier
      const outside = g.slots.filter(i => !S.overlaps(s.start, s.end, i));
      if (outside.length) {
        let start = Math.min(s.start, Math.max(mine.start, S.slotStart(outside[0])));
        let end = Math.max(s.end, Math.min(mine.end, S.slotStart(outside[outside.length - 1]) + S.SLOT));
        if (end - start > MAX_DAY) { if (start < s.start) start = end - MAX_DAY; else end = start + MAX_DAY; }
        const wins = blocks(outside.filter(i => S.slotStart(i) >= start && S.slotStart(i) + S.SLOT <= end));
        if (wins.length && (start < s.start || end > s.end)) {
          found.push({ type: 'extend', staff: [s.staffId], room_id: g.id, changes: [{ kind: 'hours', staff_id: s.staffId, room_id: g.id, start, end, windows: wins }], windows: wins, hours: [start, end] });
        }
      }
    }
    // ask somebody not working that day
    for (const id of c.day.offToday || []) {
      const p = people.get(id);
      if (!p || !countsOnRatio(p) || c.without.some(x => x.staffId === id)) continue;
      const base = { staffId: id, room: g.id, start: mine.start, end: mine.end, counts: true, level: data.levelOf(p),
        pfa: !!(c.inputs.pfaUntil.get(id) >= c.day.date), qts13: c.inputs.ratio13StaffId === id };
      const long = mine.end - mine.start > 360;
      let best = null;
      for (const at of long ? [13 * 60, 12 * 60, 14 * 60, 11 * 60] : [null]) {
        const shift = Object.assign({ breakStart: at, breakMins: long ? 60 : 0 }, base);
        const e = c.evalOf(c.without.concat(Object.assign({ covers: [] }, shift)));
        if (!best || better(total(e.totals), total(best.e.totals)) < 0) best = { shift, e };
      }
      found.push({ type: 'call_in', staff: [id], room_id: g.id, changes: [{ kind: 'add', staff_id: id, shift: best.shift }], hours: [mine.start, mine.end] });
    }
  }
  return found;
}

// ── what a person knows about each candidate, and what has been chosen before ────────────────────
async function factsFor(db, c, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const { rows: rooms } = await db.query(
    `SELECT staff_id, room_id, count(DISTINCT shift_date)::int AS n FROM rota_shifts
      WHERE staff_id = ANY($1::int[]) AND shift_date < $2::date AND shift_date >= $2::date - 42 AND room_id IS NOT NULL AND COALESCE(is_absent, false) = false
      GROUP BY 1, 2`, [ids, c.day.date]);
  const { rows: toil } = await db.query(
    `SELECT staff_id, sum(CASE WHEN type = 'earned' THEN hours WHEN type = 'used' THEN -hours ELSE 0 END)::float AS h FROM toil_entries
      WHERE staff_id = ANY($1::int[]) GROUP BY 1`, [ids]);
  const { rows: done } = await db.query(
    `SELECT (x.id)::int AS staff_id, count(*)::int AS n FROM cover_decisions d, jsonb_array_elements_text(COALESCE(d.chosen->'staff', '[]'::jsonb)) x(id)
      WHERE d.decided_at IS NOT NULL AND (x.id)::int = ANY($1::int[]) GROUP BY 1`, [ids]);
  for (const id of ids) {
    const p = c.inputs.staff.find(s => s.id === id);
    let mins = 0;
    for (const r of c.week) {
      if (r.staff_id !== id || r.is_absent) continue;
      const a = S.toMin(r.planned_start), b = S.toMin(r.planned_end);
      if (a != null && b != null) mins += Math.max(0, b - a - (Number(r.break_mins) || 0));
    }
    const contract = p && p.contracted_hours != null ? Number(p.contracted_hours) : p && p.hours_per_week != null ? Number(p.hours_per_week) : null;
    out.set(id, {
      name: p ? data.nameOf(p) : `Staff ${id}`, level: p ? data.levelOf(p) : null, first_aid: !!(c.inputs.pfaUntil.get(id) >= c.day.date),
      room_days: Object.fromEntries(rooms.filter(r => r.staff_id === id).map(r => [r.room_id, r.n])),
      toil_hours: Math.round(((toil.find(t => t.staff_id === id) || {}).h || 0) * 10) / 10,
      week_hours: c.week.length ? Math.round(mins / 6) / 10 : null, contract_hours: contract,
      covered_before: (done.find(d => d.staff_id === id) || {}).n || 0,
    });
  }
  return out;
}

/** How often each kind of fix, and each person, was taken when offered. Only people's choices count. */
async function history(db) {
  const { rows } = await db.query(`SELECT options, chosen FROM cover_decisions WHERE decided_at IS NOT NULL AND NOT decided_by_wren ORDER BY id DESC LIMIT 200`);
  const type = new Map(), staff = new Map();
  const bump = (m, k, f) => { const v = m.get(k) || { offered: 0, chosen: 0 }; v[f]++; m.set(k, v); };
  for (const r of rows) {
    const offered = r.options || [], ch = r.chosen || {};
    for (const t of new Set(offered.map(o => o.type))) bump(type, t, 'offered');
    for (const s of new Set(offered.flatMap(o => o.staff || []))) bump(staff, s, 'offered');
    if (ch.type && type.has(ch.type)) bump(type, ch.type, 'chosen');
    for (const s of ch.staff || []) if (staff.has(s)) bump(staff, s, 'chosen');
  }
  return { type, staff, decisions: rows.length };
}
const share = v => (v ? v.chosen / (v.offered + 2) : 0);

function words(o, facts, rooms) {
  const room = id => (rooms.find(r => r.id === id) || {}).name || 'the room';
  return o.changes.map(ch => {
    const who = facts.get(ch.staff_id) ? facts.get(ch.staff_id).name : `Staff ${ch.staff_id}`;
    if (ch.kind === 'cover') return `Move ${who} into ${room(ch.room_id)} ${ch.windows.map(w => span(w.from, w.to)).join(', ')}`;
    if (ch.kind === 'hours') return `Ask ${who} to work ${span(ch.start, ch.end)}, in ${room(ch.room_id)} ${ch.windows.map(w => span(w.from, w.to)).join(', ')}`;
    return `Ask ${who} to come in ${span(ch.shift.start, ch.shift.end)}, ${room(ch.shift.room)}`;
  }).join('; and ');
}

function whyOf(o, facts, hist) {
  const out = [];
  for (const id of o.staff) {
    const f = facts.get(id); if (!f) continue;
    const bits = [];
    const there = f.room_days[o.room_id] || 0;
    if (there) bits.push(`${there} day(s) in that room in six weeks`);
    if (f.week_hours != null && f.contract_hours != null) bits.push(`${f.week_hours} h of ${f.contract_hours} h this week`);
    if (f.toil_hours) bits.push(`TOIL balance ${f.toil_hours} h`);
    bits.push(f.level == null ? 'qualification not recorded' : `level ${f.level}`);
    if (f.first_aid) bits.push('paediatric first aid');
    if (f.covered_before) bits.push(`chosen to cover ${f.covered_before} time(s) before`);
    const h = hist.staff.get(id);
    if (h && h.chosen) bits.push(`taken ${h.chosen} of ${h.offered} times offered`);
    out.push(`${f.name}: ${bits.join(', ')}`);
  }
  return out;
}

/** Everything about one day: the gap and the options, best first. Reads only. */
async function options(db, absentId, date) {
  const c = await dayCase(db, absentId, date);
  if (c.closed) return { closed: c.closed };
  const gap = gapOf(c);
  const people = new Map(c.inputs.staff.map(s => [s.id, s]));
  const hist = await history(db);
  const start = total(c.after.totals);
  const result = o => { let shifts = c.without; for (const ch of o.changes) shifts = applyChange(shifts, ch); const e = c.evalOf(shifts); return Object.assign(o, { cost: total(e.totals), closes: problems(e.totals) === 0, after: { short_person_half_hours: e.totals.shortPersonSlots, qualification_fails: e.totals.qualFail, first_aid_fails: e.totals.pfaFail, unknown: e.totals.qualUnknown + e.totals.pfaUnknown } }); };
  let list = [];
  if (!gap.needed) {
    list = [{ key: 'none', type: 'none', staff: [], changes: [], cost: start, closes: true, text: 'No change needed: every ratio Wren can check is still met without them.', why: [], learn: TYPE_BASE.none }];
  } else {
    list = singles(c, gap, people).map(result).filter(o => better(o.cost, start) < 0);
    if (!list.some(o => o.closes)) {
      const top = list.slice().sort((a, b) => better(a.cost, b.cost)).slice(0, 8);
      for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) {
        if (top[i].staff[0] === top[j].staff[0]) continue;
        const pair = result({ type: 'pair', staff: top[i].staff.concat(top[j].staff), room_id: top[i].room_id, changes: top[i].changes.concat(top[j].changes) });
        if (better(pair.cost, top[i].cost) < 0 && better(pair.cost, top[j].cost) < 0) list.push(pair);
      }
    }
  }
  const ids = [...new Set(list.flatMap(o => o.staff))];
  const facts = await factsFor(db, c, ids);
  for (const o of list) {
    if (o.type === 'none') continue;
    o.key = `${o.type}:${o.staff.slice().sort((a, b) => a - b).join('+')}:${o.room_id}`;
    o.learn = TYPE_BASE[o.type] + 3 * share(hist.type.get(o.type)) + 3 * (o.staff.reduce((a, id) => a + share(hist.staff.get(id)) + Math.min((facts.get(id).room_days[o.room_id] || 0), 20) / 100, 0) / o.staff.length);
    o.text = words(o, facts, c.inputs.rooms);
    o.why = whyOf(o, facts, hist);
  }
  const over = o => o.staff.reduce((a, id) => { const f = facts.get(id); return a + (f && f.week_hours != null && f.contract_hours != null ? Math.max(0, f.week_hours - f.contract_hours) : 0); }, 0);
  list.sort((a, b) => better(a.cost, b.cost) || (b.learn - a.learn) || (over(a) - over(b)) || a.key.localeCompare(b.key));
  const seen = new Set();
  list = list.filter(o => (seen.has(o.key) ? false : seen.add(o.key))).slice(0, 12);
  delete gap._slots;
  const away = (c.day.away || []).map(a => { const p = people.get(a.staffId); return { staff_id: a.staffId, name: p ? data.nameOf(p) : `Staff ${a.staffId}`, why: a.why }; });
  return { gap, options: list, suggestion_key: list.length ? list[0].key : null, learnt_from: hist.decisions, away, rooms: c.inputs.rooms, week_stored: c.source === 'rota' };
}

// ── the record ──────────────────────────────────────────────────────────────────────────────────
async function reportOf(db, reportId) {
  const { rows } = await db.query(
    `SELECT r.id, r.staff_id, r.status, a.start_date::text AS start_date, a.end_date::text AS end_date
       FROM sickness_reports r JOIN absence_requests a ON a.id = r.absence_request_id WHERE r.id = $1 AND r.staff_id IS NOT NULL`, [reportId]);
  if (!rows[0]) { const e = new Error('There is no absence to cover for that report.'); e.status = 404; throw e; }
  return rows[0];
}
/** The day to look at: the one asked for if it is inside the absence, else today if they are off today, else the first day. */
function dayFor(r, date, now) {
  const today = ER.londonParts(now || new Date()).ymd;
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= r.start_date && date <= r.end_date) return date;
  return today >= r.start_date && today <= r.end_date ? today : r.start_date;
}

/** Work out the day and write Wren's suggestion down. A day already decided is never rewritten. */
async function suggest(db, reportId, date, opt = {}) {
  const r = await reportOf(db, reportId);
  const d = dayFor(r, date, opt.now);
  const { rows: had } = await db.query('SELECT * FROM cover_decisions WHERE report_id = $1 AND cover_date = $2::date', [reportId, d]);
  if (had[0] && had[0].decided_at) return { report_id: Number(reportId), date: d, absent_staff_id: r.staff_id, decision: had[0], decided: true };
  const o = await options(db, r.staff_id, d);
  if (o.closed) return { report_id: Number(reportId), date: d, absent_staff_id: r.staff_id, closed: o.closed };
  const { rows } = await db.query(
    `INSERT INTO cover_decisions (report_id, absent_staff_id, cover_date, gap, options, suggestion_key) VALUES ($1,$2,$3::date,$4,$5,$6)
     ON CONFLICT (report_id, cover_date) DO UPDATE SET gap = $4, options = $5, suggestion_key = $6, suggested_at = now(), updated_at = now()
       WHERE cover_decisions.decided_at IS NULL RETURNING *`,
    [reportId, r.staff_id, d, JSON.stringify(o.gap), JSON.stringify(o.options), o.suggestion_key]);
  let row = rows[0];
  if (row && (await SL.readSetting(db, 'sickness_cover_auto')) === 'true') row = (await autoDecide(db, row)) || row;
  return { report_id: Number(reportId), date: d, absent_staff_id: r.staff_id, decision: row, decided: !!(row && row.decided_at), away: o.away, learnt_from: o.learnt_from, week_stored: o.week_stored, rooms: o.rooms };
}

const dayShifts = async (db, date) => snapshotOf((await data.weekShifts(db, data.mondayOf(date))).filter(s => s.shift_date === date));

/** Write an option onto the stored rota for that day. Nothing is published and nobody is told. */
async function applyToRota(db, date, option) {
  if (!option.changes.length) return { applied: false, note: 'Nothing to change on the rota.' };
  const ws = data.mondayOf(date);
  const { rows: w } = await db.query('SELECT id FROM rota_weeks WHERE week_start = $1::date', [ws]);
  const shifts = (await data.weekShifts(db, ws)).filter(s => s.shift_date === date);
  if (!w[0] || !shifts.length) return { applied: false, note: 'There is no rota stored for that day yet, so nothing was written. Build it in Rota first.' };
  // everything is checked before anything is written
  for (const ch of option.changes) {
    const mine = shifts.filter(s => s.staff_id === ch.staff_id);
    if (ch.kind === 'add' && mine.length) return { applied: false, note: 'They already have a line on that day\'s rota. Change it in Rota.' };
    if (ch.kind !== 'add' && !mine.some(s => !s.is_absent)) return { applied: false, note: 'The rota has changed since Wren looked. Open it in Rota.' };
  }
  for (const ch of option.changes) {
    if (ch.kind === 'add') {
      const s = ch.shift;
      await db.query(
        `INSERT INTO rota_shifts (rota_week_id, staff_id, shift_date, day_of_week, planned_start, planned_end, room_id, break_mins, break_start, covers, is_absent, source, label, conflict_flags, created_at)
         VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,'[]',false,'sickness-cover','Cover','[]',now())`,
        [w[0].id, ch.staff_id, date, ER.isoDow(date) - 1, S.hhmm(s.start), S.hhmm(s.end), s.room, s.breakMins, s.breakStart == null ? null : S.hhmm(s.breakStart)]);
      continue;
    }
    const row = shifts.find(s => s.staff_id === ch.staff_id && !s.is_absent);
    const model = { covers: data.coversIn(row.covers) };
    addCover(model, ch.room_id, ch.windows);
    const start = ch.kind === 'hours' ? S.hhmm(ch.start) : row.planned_start, end = ch.kind === 'hours' ? S.hhmm(ch.end) : row.planned_end;
    await db.query('UPDATE rota_shifts SET covers = $2::jsonb, planned_start = $3, planned_end = $4 WHERE id = $1', [row.id, JSON.stringify(data.coversOut(model.covers)), start, end]);
  }
  return { applied: true, note: 'Written onto the rota. Nobody has been told: use "Share the new rota with staff" when you are ready.' };
}

async function record(db, row, choice) {
  const before = await dayShifts(db, ER.ymd(row.cover_date));
  const { rows } = await db.query(
    `UPDATE cover_decisions SET chosen_key = $2, chosen = $3, matched = $4, reason = $5, reason_tags = $6, decided_by = $7, decided_by_wren = $8,
            decided_at = now(), rota_before = $9, updated_at = now() WHERE id = $1 AND decided_at IS NULL RETURNING *`,
    [row.id, choice.key, JSON.stringify(choice.chosen), choice.key === row.suggestion_key, choice.reason || null, choice.tags || [], choice.by || null, !!choice.wren, JSON.stringify(before)]);
  return rows[0] || null;
}

/** The person's choice. `key` is one of the options, or 'other' with what they did in their own words. */
async function choose(db, reportId, date, body, by) {
  const s = await suggest(db, reportId, date);
  if (s.closed) { const e = new Error(s.closed); e.status = 409; throw e; }
  if (s.decided) { const e = new Error('That day has already been decided.'); e.status = 409; throw e; }
  if (Number(s.absent_staff_id) === Number(by)) { const e = new Error('Somebody else has to arrange cover for your own absence.'); e.status = 403; throw e; }
  const row = s.decision;
  const key = String((body && body.key) || '');
  const opt = (row.options || []).find(o => o.key === key);
  let chosen;
  if (opt) chosen = { type: opt.type, staff: opt.staff, text: opt.text, closes: opt.closes };
  else if (key === 'other') {
    const text = SL.clip(body.other_text, 500);
    if (!text) { const e = new Error('Say what you did instead.'); e.status = 400; throw e; }
    const staff = [...new Set((Array.isArray(body.other_staff) ? body.other_staff : []).map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 6);
    chosen = { type: 'other', staff, text, closes: null };
  } else { const e = new Error('That option is no longer offered. Reload and choose again.'); e.status = 409; throw e; }
  const tags = (Array.isArray(body.tags) ? body.tags : []).filter(t => REASONS.includes(t));
  let out = await record(db, row, { key, chosen, reason: SL.clip(body.reason, 1000), tags, by });
  if (!out) { const e = new Error('That day has already been decided.'); e.status = 409; throw e; }
  if (body.apply === true && opt) {
    const a = await applyToRota(db, ER.ymd(out.cover_date), opt);
    ({ rows: [out] } = await db.query('UPDATE cover_decisions SET applied_at = CASE WHEN $2 THEN now() END, applied_note = $3 WHERE id = $1 RETURNING *', [out.id, a.applied, a.note]));
  }
  return out;
}

/** "Let Wren do it". Only what needs nobody's agreement, and only when it fixes everything. */
async function autoDecide(db, row) {
  const opt = (row.options || []).find(o => o.key === row.suggestion_key);
  if (!opt || !opt.closes || !['none', 'move'].includes(opt.type)) return null;
  let applied = { applied: false, note: 'Nothing to change on the rota.' };
  if (opt.type === 'move') {
    applied = await applyToRota(db, ER.ymd(row.cover_date), opt);
    if (!applied.applied) return null;
  }
  const out = await record(db, row, { key: opt.key, chosen: { type: opt.type, staff: opt.staff, text: opt.text, closes: true }, reason: 'Let Wren do it is on.', wren: true });
  if (!out) return null;
  const { rows } = await db.query('UPDATE cover_decisions SET applied_at = CASE WHEN $2 THEN now() END, applied_note = $3 WHERE id = $1 RETURNING *', [out.id, applied.applied, applied.note]);
  try {
    require('../services/notification-dispatcher').notify('staff_sick', 'all-managers', null, 'Wren arranged cover (nothing shared with staff)',
      'Check it in Roost → Sickness line → Cover.', { link: '/sickness-line.html#cover', skipDedup: true });
  } catch (e) { console.error('[sickness-cover] auto notify failed:', e.message); }
  return rows[0];
}

// ── sharing the new rota: a button, never automatic ─────────────────────────────────────────────
async function decisionById(db, id) {
  const { rows } = await db.query('SELECT *, cover_date::text AS day FROM cover_decisions WHERE id = $1', [id]);
  if (!rows[0]) { const e = new Error('No such cover decision'); e.status = 404; throw e; }
  return rows[0];
}
async function sharePreview(db, decisionId) {
  const d = await decisionById(db, decisionId);
  const ws = data.mondayOf(d.day);
  const { rows: w } = await db.query('SELECT id, status, published_at FROM rota_weeks WHERE week_start = $1::date', [ws]);
  if (!w[0]) return { can: false, why: 'There is no rota stored for that week.' };
  if (!w[0].published_at) return { can: false, why: 'That week is not published (or is unlocked for editing). Publish it from Rota: that shares it.' };
  const { rows: p } = await db.query('SELECT version, shifts FROM rota_publications WHERE rota_week_id = $1 ORDER BY version DESC LIMIT 1', [w[0].id]);
  if (!p[0]) return { can: false, why: 'This week was published before Wren kept versions, so sharing from here would message everybody. Unlock and publish it once from Rota.' };
  const changes = publish.changesBetween(p[0].shifts, snapshotOf(await data.weekShifts(db, ws)));
  const rooms = await data.loadRooms(db);
  const { rows: names } = await db.query(`SELECT id, COALESCE(NULLIF(preferred_name, ''), first_name) || ' ' || last_name AS name FROM staff WHERE id = ANY($1::int[])`, [changes.map(c => c.staff_id)]);
  return { can: changes.length > 0, why: changes.length ? null : 'Nothing on the rota has changed since it was last shared.', week_id: w[0].id, week_start: ws,
    phone_push: await publish.isOn(db, 'rota_publish_push'),
    changes: changes.map(c => ({ staff_id: c.staff_id, name: (names.find(n => n.id === c.staff_id) || {}).name || `Staff ${c.staff_id}`, date: c.shift_date, was: publish.shiftText(c.old, rooms), now: publish.shiftText(c.new, rooms) })) };
}
async function shareRota(db, decisionId, by, { confirm, urgent, notify } = {}) {
  if (confirm !== true) { const e = new Error('Press Share to confirm.'); e.status = 400; throw e; }
  const pre = await sharePreview(db, decisionId);
  if (!pre.can) { const e = new Error(pre.why); e.status = 409; throw e; }
  const out = await publish.onPublish(db, pre.week_id, pre.week_start, { userId: by, urgent: urgent === true, notify });
  const result = { version: out.version, changes: out.changes, told: out.told.length };
  await db.query('UPDATE cover_decisions SET shared_at = now(), shared_by = $2, shared_result = $3, updated_at = now() WHERE id = $1', [decisionId, by, JSON.stringify(result)]);
  return result;
}

// ── the log ─────────────────────────────────────────────────────────────────────────────────────
async function stats(db) {
  const { rows } = await db.query(
    `SELECT count(*) FILTER (WHERE NOT decided_by_wren)::int AS decided, count(*) FILTER (WHERE NOT decided_by_wren AND matched)::int AS matched,
            count(*) FILTER (WHERE NOT decided_by_wren AND decided_at > now() - interval '30 days')::int AS decided_30,
            count(*) FILTER (WHERE NOT decided_by_wren AND matched AND decided_at > now() - interval '30 days')::int AS matched_30,
            count(*) FILTER (WHERE decided_by_wren)::int AS by_wren FROM cover_decisions WHERE decided_at IS NOT NULL`);
  const { rows: months } = await db.query(
    `SELECT to_char(decided_at AT TIME ZONE 'Europe/London', 'YYYY-MM') AS month, count(*)::int AS decided, count(*) FILTER (WHERE matched)::int AS matched
       FROM cover_decisions WHERE decided_at IS NOT NULL AND NOT decided_by_wren GROUP BY 1 ORDER BY 1 DESC LIMIT 6`);
  const s = rows[0];
  return Object.assign(s, { rate: s.decided ? Math.round(100 * s.matched / s.decided) : null, rate_30: s.decided_30 ? Math.round(100 * s.matched_30 / s.decided_30) : null, months });
}
async function logRows(db, notStaffId) {
  const NAME = a => `COALESCE(NULLIF(${a}.preferred_name, ''), ${a}.first_name) || ' ' || ${a}.last_name`;
  const { rows } = await db.query(
    `SELECT d.id, d.report_id, d.cover_date::text AS date, d.suggestion_key, d.options, d.chosen_key, d.chosen, d.matched, d.reason, d.reason_tags,
            d.decided_at, d.decided_by_wren, d.applied_note, d.applied_at, d.shared_at, d.shared_result, d.rota_before,
            ${NAME('s')} AS absent_name, (SELECT ${NAME('m')} FROM staff m WHERE m.id = d.decided_by) AS decided_name
       FROM cover_decisions d JOIN staff s ON s.id = d.absent_staff_id WHERE d.absent_staff_id <> $1 ORDER BY d.cover_date DESC, d.id DESC LIMIT 60`, [notStaffId || 0]);
  const rooms = await data.loadRooms(db);
  const names = new Map((await db.query(`SELECT id, ${NAME('staff')} AS name FROM staff`)).rows.map(r => [r.id, r.name]));
  const out = [];
  for (const r of rows) {
    const sug = (r.options || []).find(o => o.key === r.suggestion_key);
    // what actually happened to the rota afterwards, whoever did it and wherever
    let changed = [];
    if (r.rota_before) {
      changed = publish.changesBetween(r.rota_before, await dayShifts(db, r.date))
        .map(c => ({ name: names.get(c.staff_id) || `Staff ${c.staff_id}`, was: publish.shiftText(c.old, rooms), now: publish.shiftText(c.new, rooms) }));
    }
    out.push({ id: Number(r.id), report_id: Number(r.report_id), date: r.date, absent_name: r.absent_name, suggested: sug ? sug.text : 'Nothing Wren could see would close the gap.',
      chosen: r.chosen ? r.chosen.text : null, matched: r.matched, reason: r.reason, tags: r.reason_tags, decided_at: r.decided_at, decided_by: r.decided_by_wren ? 'Wren' : r.decided_name,
      applied_note: r.applied_note, shared_at: r.shared_at, shared: r.shared_result, rota_changed_since: changed });
  }
  return out;
}

module.exports = { REASONS, TYPE_BASE, blocks, dayCase, options, suggest, choose, autoDecide, applyToRota, sharePreview, shareRota, stats, logRows, history, dayFor };
