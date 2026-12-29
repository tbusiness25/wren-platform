'use strict';
/**
 * rota-data.js — b712: reads what the rota builder needs, and checks a week that exists.
 * Reads only. TENANT-AWARE: no schema is named. Children leave this file as counts by age band.
 */
const ratioEngine = require('../services/ratio-engine');
const { countsOnRatio } = require('./ratio-eligibility');
const absenceSync = require('./rota-absence-sync');
const S = require('./rota-statutory');
const { certificatesFor } = require('./training-matrix');

const DAYNAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const mondayOf = d => addDays(d, -((new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7));
const ymd = d => (!d ? null : d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : String(d).slice(0, 10));
const dayLabel = d => `${DAYNAMES[(new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7] || 'Weekend'} ${new Date(d + 'T00:00:00Z').getUTCDate()}`;

async function setting(db, key) {
  const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows.length ? rows[0].value : null;
}

async function loadRooms(db) {
  return (await db.query('SELECT id, name FROM rooms ORDER BY id')).rows;
}

function roomIdFromText(text, rooms) {
  if (!text) return null;
  const t = String(text).toLowerCase().replace(/[^a-z]/g, '').slice(0, 3);
  const r = t && rooms.find(x => x.name.toLowerCase().replace(/[^a-z]/g, '').startsWith(t));
  return r ? r.id : null;
}

/**
 * Children expected on one date, per room, banded by their age ON THAT DAY (a child who turns 2 or 3
 * mid-week changes band that day). The booked register first; if it holds nothing for the date, the
 * last eight weeks' attendance for that weekday, and the result says so.
 */
async function childrenOn(db, date) {
  const inc = await setting(db, 'ratio_include_settling');
  const includeSettling = inc == null ? true : String(inc) !== 'false';
  const settled = `AND ($2::boolean OR NOT EXISTS (SELECT 1 FROM settling_in_plans sp WHERE sp.child_id = c.id AND COALESCE(sp.is_active,true) AND COALESCE(sp.counts_on_ratio,true) = false))`;
  let source = 'bookings';
  let { rows } = await db.query(`
    SELECT DISTINCT c.id, c.date_of_birth::text AS dob, COALESCE(b.room_id, c.room_id) AS room_id,
           b.start_time::text AS st, b.finish_time::text AS ft, b.session_type
      FROM child_bookings b JOIN children c ON c.id = b.child_id
     WHERE b.is_active AND COALESCE(c.is_active,true) AND COALESCE(c.is_demo,false) = false AND c.date_of_birth IS NOT NULL
       AND (c.leave_date IS NULL OR c.leave_date >= $1::date)
       AND $1::date BETWEEN b.start_date AND COALESCE(b.end_date, DATE '2100-01-01')
       AND CASE EXTRACT(DOW FROM $1::date)::int WHEN 1 THEN b.mon WHEN 2 THEN b.tue WHEN 3 THEN b.wed WHEN 4 THEN b.thu WHEN 5 THEN b.fri ELSE false END
       ${settled}`, [date, includeSettling]);
  if (!rows.length) {
    ({ rows } = await db.query(`
      SELECT DISTINCT c.id, c.date_of_birth::text AS dob, c.room_id, NULL AS st, NULL AS ft, NULL AS session_type
        FROM children c JOIN attendance a ON a.child_id = c.id
       WHERE c.is_active AND COALESCE(c.is_demo,false) = false AND c.date_of_birth IS NOT NULL
         AND (c.leave_date IS NULL OR c.leave_date >= $1::date)
         AND EXTRACT(DOW FROM a.date) = EXTRACT(DOW FROM $1::date) AND a.date > CURRENT_DATE - 56 AND a.date < $1::date
         AND COALESCE(a.absent,false) = false ${settled}`, [date, includeSettling]));
    source = rows.length ? 'attendance' : 'none';
  }
  const seen = new Set(), children = [];
  let noRoom = 0;
  for (const r of rows) {
    let start = S.toMin(r.st), end = S.toMin(r.ft);
    const type = String(r.session_type || '').toLowerCase();
    if (start == null) start = /^(pm|afternoon)/.test(type) ? 13 * 60 : S.DAY_START;
    if (end == null) end = /^(am|morning)/.test(type) ? 13 * 60 : S.DAY_END;
    const key = `${r.id}:${start}:${end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (r.room_id == null) { noRoom++; continue; }
    children.push({ room: r.room_id, band: ratioEngine.ageBandOn(r.dob, date), start, end });
  }
  const untimed = rows.length > 0 && rows.every(r => !r.st && !r.ft);
  return { children, source, noRoom, untimed };
}

const LEVELS = { unqualified: 0, level2: 2, level3: 3, level6: 6 };
/** The level somebody counts at: a manager's recorded judgement, else their recorded qualification, else NOT KNOWN. */
function levelOf(s) {
  if (s.ratio_level && LEVELS[s.ratio_level] != null) return LEVELS[s.ratio_level];
  return s.qualification_level == null ? null : Number(s.qualification_level);
}

async function loadStaff(db) {
  const { rows } = await db.query(`
    SELECT id, first_name, last_name, preferred_name, role, room_id, contracted_hours, hours_per_week, hourly_rate,
           qualification_level, ratio_level, counts_on_ratio, census_qts, census_eyps, census_eyts,
           contract_start::text AS contract_start, contract_end::text AS contract_end, termination_date::text AS termination_date,
           COALESCE(terminated,false) AS terminated
      FROM staff WHERE COALESCE(is_active,true) AND COALESCE(is_demo,false) = false ORDER BY id`);
  return rows;
}
const nameOf = s => `${s.preferred_name || s.first_name || ''} ${(s.last_name || '').slice(0, 1)}`.trim() || `Staff ${s.id}`;

function employedOn(s, date) {
  if (s.contract_start && date < s.contract_start) return false;
  if (s.contract_end && date > s.contract_end) return false;
  if (s.termination_date && date > s.termination_date) return false;
  if (s.terminated && !s.termination_date) return false;
  return true;
}

/**
 * Paediatric first aid register: Map staffId → last expiry. held=false when Wren has no certificate at all.
 * The dates come from the Training tab's rule (training-matrix.js, task 726): both lists, the latest course, and the
 * date done plus the course's length when the certificate has no end date (it used to count for ever).
 * Cover in a room needs PAEDIATRIC first aid, so a plain "first aid" course is still left out here.
 */
async function firstAid(db) {
  const { records } = await certificatesFor(db, ['paediatric_first_aid']);
  const paediatric = records.filter(r => r.category === 'paediatric_first_aid' || /p(a|ae|e)diatric|\bpfa\b/i.test(r.label || ''));
  // oldest first, so the latest course is the one that stays
  return { held: paediatric.length > 0, until: new Map(paediatric.map(r => [Number(r.staff_id), r.expires || '2100-01-01'])) };
}

/** The named 1:13 holder, or null with the reason it is ignored. */
async function ratio13(db, staff) {
  const v = String((await setting(db, 'rota_ratio_13_staff_id')) || '').trim();
  if (!v) return { id: null, warning: null };
  const s = staff.find(x => x.id === Number(v));
  if (s && (s.census_qts || s.census_eyps || s.census_eyts)) return { id: s.id, warning: null };
  return { id: null, warning: `1:13 is switched on for staff #${v}, but Wren holds no QTS, EYPS or EYTS for them, so 1:8 is used.` };
}

async function preferences(db) {
  const { rows } = await db.query('SELECT * FROM rota_preferences WHERE active AND deleted_at IS NULL ORDER BY id');
  return rows;
}

/** Everything the builder needs for the week starting `weekStart` (a Monday). */
async function loadInputs(db, weekStart) {
  const ws = mondayOf(weekStart);
  const dates = [0, 1, 2, 3, 4].map(i => addDays(ws, i));
  const rooms = await loadRooms(db);
  const ratios = S.effectiveRatios(await ratioEngine.getRatios(db));
  const staff = await loadStaff(db);
  const pfa = await firstAid(db);
  const r13 = await ratio13(db, staff);
  const prefs = await preferences(db);
  const absences = await absenceSync.absenceDaysInRange(db, ws, dates[4]);
  const halves = new Map((await db.query(`
    SELECT staff_id, start_date::text AS d, lower(half_day) AS half FROM absence_requests
     WHERE status = 'approved' AND COALESCE(half_day,'') <> '' AND start_date BETWEEN $1::date AND $2::date`, [ws, dates[4]])).rows
    .map(r => [`${r.staff_id}:${r.d}`, /^(first|am|morning)/.test(r.half) ? 'am' : 'pm']));
  const toil = (await db.query(`SELECT staff_id, occurred_on::text AS d, sum(hours)::float AS h FROM toil_entries
     WHERE type = 'used' AND occurred_on BETWEEN $1::date AND $2::date GROUP BY 1,2`, [ws, dates[4]])).rows;
  const toilMap = new Map(toil.map(t => [`${t.staff_id}:${t.d}`, t.h]));
  const patterns = (await db.query(`
    SELECT staff_id, day_of_week, shift_start::text AS s, shift_end::text AS e, COALESCE(is_off,false) AS is_off,
           lunch_break_minutes AS brk, break_start::text AS bs, room, effective_from::text AS f, effective_to::text AS t
      FROM staff_work_patterns WHERE effective_from <= $2::date AND (effective_to IS NULL OR effective_to >= $1::date)
     ORDER BY effective_from, id`, [ws, dates[4]])).rows;
  const last = new Map((await db.query(`
    SELECT rs.staff_id, rs.shift_date::text AS d, rs.room_id FROM rota_shifts rs
     WHERE rs.shift_date BETWEEN $1::date AND $2::date AND rs.staff_id IS NOT NULL AND rs.room_id IS NOT NULL AND COALESCE(rs.is_absent,false) = false`,
    [addDays(ws, -7), addDays(ws, -3)])).rows.map(r => [`${r.staff_id}:${(new Date(r.d + 'T00:00:00Z').getUTCDay() + 6) % 7}`, r.room_id]));
  const pending = (await db.query(`SELECT DISTINCT staff_id FROM absence_requests
     WHERE status = 'pending' AND start_date <= $2::date AND end_date >= $1::date ORDER BY 1`, [ws, dates[4]])).rows.map(r => r.staff_id);

  const warnings = [];
  if (r13.warning) warnings.push(r13.warning);
  if (!pfa.held) warnings.push('Wren holds no paediatric first aid certificates, so first aid cover is "not known".');
  const unknownLevel = staff.filter(s => countsOnRatio(s) && levelOf(s) == null).map(s => `#${s.id}`);
  if (unknownLevel.length) warnings.push(`No qualification level recorded for staff ${unknownLevel.join(', ')}.`);
  if (pending.length) warnings.push(`Leave still waiting for a decision this week: staff ${pending.map(i => '#' + i).join(', ')}.`);
  const noPattern = staff.filter(s => countsOnRatio(s) && !patterns.some(p => p.staff_id === s.id)).map(s => `#${s.id}`);
  if (noPattern.length) warnings.push(`No working pattern, so not rostered: staff ${noPattern.join(', ')}.`);

  const days = [];
  let notBooked = 0, untimedDays = 0;
  for (let i = 0; i < 5; i++) {
    const date = dates[i];
    const closed = await ratioEngine.closedReason(db, date);
    if (closed) { days.push({ date, dow: i, closed }); continue; }
    const kids = await childrenOn(db, date);
    if (i === 0) notBooked = (await ratioEngine.bookedChildrenByRoom(db, date)).not_booked.total;
    const people = [], away = [], offToday = [];
    for (const s of staff) {
      if (!employedOn(s, date)) continue;
      // latest pattern wins for this person and weekday
      const mine = patterns.filter(p => p.staff_id === s.id && p.day_of_week === i && p.f <= date && (!p.t || p.t >= date));
      const p = mine[mine.length - 1];
      if (!p) continue;
      const gone = absences.get(s.id) && absences.get(s.id).get(date);
      const half = halves.get(`${s.id}:${date}`);
      const toilH = toilMap.get(`${s.id}:${date}`) || 0;
      if (p.is_off || !p.s || !p.e) { if (!gone && countsOnRatio(s)) offToday.push(s.id); continue; }
      if ((gone && !half) || toilH >= 6) { away.push({ staffId: s.id, why: toilH >= 6 && !gone ? 'time off in lieu' : 'away', start: S.toMin(p.s), end: S.toMin(p.e), room: roomIdFromText(p.room, rooms) || s.room_id }); continue; }
      if (toilH > 0) warnings.push(`Staff #${s.id} has ${toilH} h time off in lieu on ${dayLabel(date)} with no times recorded: check their hours.`);
      let start = S.toMin(p.s), end = S.toMin(p.e);
      if (half === 'am') start = Math.max(start, 13 * 60);
      if (half === 'pm') end = Math.min(end, 13 * 60);
      if (end <= start) continue;
      let breakMins = p.brk == null ? 0 : Number(p.brk);
      if (end - start > 360 && breakMins < 20) breakMins = 60;   // lunch is an hour, unpaid
      if (half && end - start <= 360) breakMins = 0;
      const until = pfa.until.get(s.id);
      people.push({
        staffId: s.id, start, end, breakMins, patternStart: start, patternEnd: end,
        prefBreak: S.toMin(p.bs), learntBreak: null, prefRoom: null,
        homeRoom: roomIdFromText(p.room, rooms) || s.room_id || null,
        lastRoom: last.get(`${s.id}:${i}`) || null,
        counts: countsOnRatio(s), level: levelOf(s), pfa: !!until && until >= date, qts13: r13.id === s.id,
      });
    }
    days.push({ date, dow: i, closed: null, source: kids.source, noRoom: kids.noRoom, children: kids.children, people, away, offToday });
    if (kids.untimed) untimedDays++;
    if (kids.source === 'attendance') warnings.push(`${dayLabel(date)}: nothing in the booked register, so the children are estimated from recent attendance.`);
    if (kids.source === 'none') warnings.push(`${dayLabel(date)}: Wren has no booked or recent attendance, so nothing can be checked.`);
    if (kids.noRoom) warnings.push(`${dayLabel(date)}: ${kids.noRoom} booked child(ren) have no room and are not in any room's ratio.`);
  }
  if (untimedDays) warnings.unshift('The bookings record no arrival or leaving times, so every booked child is counted from 08:00 to 18:00. A shortfall early or late in the day may be children who are not in yet.');
  if (notBooked) warnings.push(`${notBooked} enrolled child(ren) have no live booking, so they are in nobody's count.`);
  return { weekStart: ws, dates, rooms, ratios, staff, pfaRegisterHeld: pfa.held, ratio13StaffId: r13.id, preferences: prefs, days, warnings };
}

// ── Checking a week that exists ──────────────────────────────────────────────
async function weekShifts(db, ws) {
  const { rows } = await db.query(`
    SELECT rs.id, rs.staff_id, rs.room_id, rs.shift_date::text AS shift_date, rs.planned_start::text AS planned_start, rs.planned_end::text AS planned_end,
           rs.break_mins, rs.break_start::text AS break_start, rs.covers, rs.label, rs.shift_slot, COALESCE(rs.is_absent,false) AS is_absent,
           COALESCE(rs.is_meeting,false) AS is_meeting, COALESCE(rs.is_open,false) AS is_open, rs.source
      FROM rota_shifts rs JOIN rota_weeks rw ON rw.id = rs.rota_week_id
     WHERE rw.week_start = $1::date ORDER BY rs.shift_date, rs.staff_id, rs.planned_start`, [ws]);
  return rows;
}

const coversIn = list => (Array.isArray(list) ? list : []).map(c => ({ from: S.toMin(c.from), to: S.toMin(c.to), room: Number(c.room_id) })).filter(c => c.from != null && c.to > c.from);
const coversOut = list => (list || []).map(c => ({ from: S.hhmm(c.from), to: S.hhmm(c.to), room_id: c.room }));

/** One day of stored shifts in the shape evaluateDay() reads. */
function dayModel(inputs, day, shifts) {
  const byId = new Map(inputs.staff.map(s => [s.id, s]));
  const held = new Map(day.people.map(p => [p.staffId, p]));
  const out = [];
  for (const r of shifts) {
    if (r.shift_date !== day.date || r.is_absent || r.is_meeting || r.is_open || !r.staff_id) continue;
    const s = byId.get(r.staff_id);
    if (!s) continue;
    const start = S.toMin(r.planned_start) ?? S.DAY_START, end = S.toMin(r.planned_end) ?? S.DAY_END;
    const breakStart = S.toMin(r.break_start);
    const breakMins = Number(r.break_mins) || 0;
    const p = held.get(s.id);
    out.push({
      shiftId: r.id, staffId: s.id, room: r.room_id, start, end, breakStart, breakMins, covers: coversIn(r.covers),
      breakUntimed: breakStart == null && breakMins >= 20,
      counts: countsOnRatio(s), level: levelOf(s), pfa: p ? p.pfa : !!(inputs.pfaUntil && inputs.pfaUntil.get(s.id) >= day.date),
      qts13: inputs.ratio13StaffId === s.id,
    });
  }
  return { rooms: inputs.rooms, children: day.children, shifts: out, ratios: inputs.ratios, pfaRegisterHeld: inputs.pfaRegisterHeld };
}

const WORD = { under2: 'under-2', two: '2-year-old', threePlus: '3-and-over' };
const bandsText = c => Object.entries(WORD).filter(([k]) => c[k]).map(([k, w]) => `${c[k]} ${w}${c[k] > 1 && k !== 'threePlus' ? 's' : ''}`).join(', ');

/** Plain facts about one checked day — written by code, from the evaluation, with nothing guessed. */
function dayFacts(inputs, day, model, e) {
  const names = new Map(inputs.staff.map(s => [s.id, nameOf(s)]));
  const lines = [];
  for (const room of inputs.rooms) {
    const pick = f => e.slots.filter(s => f(s.rooms[room.id])).map(s => s.i);
    const short = pick(r => r.status === 'short');
    if (short.length) {
      const worst = e.slots.filter(s => short.includes(s.i)).map(s => s.rooms[room.id]).sort((a, b) => (b.required - b.onFloor.length) - (a.required - a.onFloor.length))[0];
      lines.push({ level: 'short', text: `${room.name} is SHORT ${S.ranges(short).join(', ')}: ${bandsText(worst.counts)} need ${worst.required}, ${worst.onFloor.length} in the room.` });
    }
    const unchecked = pick(r => r.status === 'unchecked');
    if (unchecked.length) lines.push({ level: 'unknown', text: `${room.name} cannot be confirmed ${S.ranges(unchecked).join(', ')}: a lunch has no time set.` });
    const qf = pick(r => r.qual === 'fail'), qu = pick(r => r.qual === 'unknown');
    if (qf.length) { const why = e.slots[qf[0]].rooms[room.id].qualWhy; lines.push({ level: 'short', text: `${room.name} qualifications NOT met ${S.ranges(qf).join(', ')}: ${why}.` }); }
    if (qu.length) lines.push({ level: 'unknown', text: `${room.name} qualifications not known ${S.ranges(qu).join(', ')}: ${e.slots[qu[0]].rooms[room.id].qualWhy}.` });
    const tight = pick(r => r.status === 'tight');
    if (tight.length && !short.length) {
      const peak = e.slots.filter(s => tight.includes(s.i)).map(s => s.rooms[room.id]).sort((a, b) => b.required - a.required)[0];
      lines.push({ level: 'tight', text: `${room.name} is tight ${S.ranges(tight).join(', ')}: ${bandsText(peak.counts)} need ${peak.required}, with nobody spare.` });
    }
  }
  const faF = e.slots.filter(s => s.firstAid === 'fail').map(s => s.i), faU = e.slots.filter(s => s.firstAid === 'unknown').map(s => s.i);
  if (faF.length) lines.push({ level: 'short', text: `No recorded paediatric first aider on site ${S.ranges(faF).join(', ')}.` });
  if (faU.length) lines.push({ level: 'unknown', text: `Paediatric first aid cover not known ${S.ranges(faU).join(', ')}.` });
  const lone = e.slots.filter(s => s.adults < 2 && Object.values(s.rooms).some(r => r.children)).map(s => s.i);
  if (lone.length) lines.push({ level: 'tight', text: `Fewer than two adults on site ${S.ranges(lone).join(', ')}.` });
  for (const s of model.shifts) {
    for (const c of s.covers) {
      const room = inputs.rooms.find(r => r.id === c.room);
      lines.push({ level: 'cover', text: `${names.get(s.staffId)} covers ${room ? room.name : 'another room'} ${S.hhmm(c.from)}–${S.hhmm(c.to)}.` });
    }
  }
  return lines;
}

/** Check a stored week, slot by slot. `shifts` may be supplied (a draft not yet saved). */
async function analyseWeek(db, weekStart, opts = {}) {
  const inputs = opts.inputs || await loadInputs(db, weekStart);
  inputs.pfaUntil = inputs.pfaUntil || (await firstAid(db)).until;
  const shifts = opts.shifts || await weekShifts(db, inputs.weekStart);
  const byId = new Map(inputs.staff.map(s => [s.id, s]));
  const hours = new Map();
  for (const r of shifts) {
    if (r.is_open || !r.staff_id || !byId.has(r.staff_id)) continue;
    const h = hours.get(r.staff_id) || { minutes: 0, absentDays: 0, days: 0 };
    if (r.is_absent) h.absentDays++;
    else { const a = S.toMin(r.planned_start), b = S.toMin(r.planned_end); if (a != null && b != null) { h.minutes += Math.max(0, b - a - (Number(r.break_mins) || 0)); h.days++; } }
    hours.set(r.staff_id, h);
  }
  // somebody on leave all week has no shift rows in a built draft, and must still appear
  for (const d of inputs.days) for (const a of d.away || []) {
    if (!hours.has(a.staffId)) hours.set(a.staffId, { minutes: 0, absentDays: 0, days: 0, leaveOnly: true });
    if (hours.get(a.staffId).leaveOnly) hours.get(a.staffId).absentDays++;
  }
  let cost = 0, noRate = 0;
  const staffRows = [...hours.entries()].sort((a, b) => a[0] - b[0]).map(([id, h]) => {
    const s = byId.get(id), contract = s.contracted_hours != null ? Number(s.contracted_hours) : s.hours_per_week != null ? Number(s.hours_per_week) : null;
    const worked = Math.round(h.minutes / 6) / 10;
    const rate = parseFloat(s.hourly_rate);
    if (opts.withPay) { if (Number.isFinite(rate)) cost += worked * rate; else if (worked) noRate++; }
    return { id, name: nameOf(s), hours: worked, days: h.days, absent_days: h.absentDays, contract, difference: contract == null ? null : Math.round((worked - contract) * 10) / 10,
      ...(opts.withPay ? { cost: Number.isFinite(rate) ? Math.round(worked * rate * 100) / 100 : null } : {}) };
  });

  const days = inputs.days.map(day => {
    if (day.closed) return { date: day.date, label: dayLabel(day.date), closed: day.closed, verdict: 'closed', lines: [{ level: 'closed', text: day.closed }], rooms: [] };
    const model = dayModel(inputs, day, shifts);
    const e = S.evaluateDay(model);
    const lines = dayFacts(inputs, day, model, e);
    if (day.source === 'none') lines.unshift({ level: 'unknown', text: 'No booked or recent attendance for this day, so ratios are not known.' });
    const suggestions = e.totals.shortRoomSlots && day.offToday.length ? [`Not rostered that day and could be asked: ${day.offToday.map(i => nameOf(byId.get(i))).join(', ')}.`] : [];
    return {
      date: day.date, label: dayLabel(day.date), closed: null, verdict: day.source === 'none' ? 'unknown' : e.verdict, source: day.source, totals: e.totals, lines, suggestions,
      rooms: inputs.rooms.map(r => ({ id: r.id, name: r.name, slots: e.slots.map(s => { const x = s.rooms[r.id]; return { t: s.time, children: x.children, bands: x.counts, required: x.required, on: x.onFloor.length, status: x.status, qual: x.qual, ratio13: x.ratio13 }; }) })),
      firstAid: e.slots.map(s => ({ t: s.time, state: s.firstAid })),
      shifts: model.shifts.map(s => ({ id: s.shiftId, staff_id: s.staffId, name: nameOf(byId.get(s.staffId)), room_id: s.room, start: S.hhmm(s.start), end: S.hhmm(s.end),
        lunch: s.breakStart == null ? null : S.hhmm(s.breakStart), break_mins: s.breakMins, covers: coversOut(s.covers), counts: s.counts })),
      away: (day.away || []).map(a => ({ staff_id: a.staffId, name: nameOf(byId.get(a.staffId)), why: a.why })),
    };
  });
  const open = days.filter(d => !d.closed);
  const verdict = open.some(d => d.verdict === 'short') ? 'short' : open.some(d => d.verdict === 'unknown') ? 'unknown' : open.some(d => d.verdict === 'tight') ? 'tight' : open.length ? 'met' : 'closed';
  return { week_start: inputs.weekStart, rooms: inputs.rooms, ratios: inputs.ratios, ratio13_staff_id: inputs.ratio13StaffId, verdict, days, staff: staffRows,
    total_hours: Math.round(staffRows.reduce((a, s) => a + s.hours, 0) * 10) / 10,
    ...(opts.withPay ? { total_cost: Math.round(cost * 100) / 100, staff_without_a_rate: noRate } : {}),
    warnings: [...new Set(inputs.warnings)] };
}

module.exports = { DAYNAMES, addDays, mondayOf, ymd, dayLabel, setting, loadRooms, loadStaff, loadInputs, childrenOn, levelOf, nameOf, firstAid, weekShifts, coversIn, coversOut, dayModel, dayFacts, analyseWeek, roomIdFromText };
