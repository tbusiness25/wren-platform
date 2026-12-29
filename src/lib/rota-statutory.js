'use strict';
/**
 * rota-statutory.js — b712 (3 Dec 2026): the EYFS rules for one room in one half hour.
 *
 * PURE. No database, no clock, no model. Everything the rota builder and the rota check say
 * about a ratio comes out of this file, and the local model never touches it.
 *
 * RATIOS (EYFS September 2026, paras 3.47-3.51; same figures as 2024): under 2 → 1:3; aged 2 → 1:5; 3 and over → 1:8. A setting may run
 * stricter (settings.ratios); it can never run looser here — effectiveRatios() clamps.
 * 1:13 for three and over applies ONLY when a named QTS / EYTS / EYPS holder
 * (settings.rota_ratio_13_staff_id) is on the floor in that room AND another level 3 is too.
 *
 * MIXED ROOMS (EYFS 3.30–3.34): each age group is staffed at its own ratio and the groups are
 * added up. The addition uses services/ratio-engine requiredStaff(), so the builder, the ratio
 * board and the absence check round the same way (settings.ratios_rounding; per_band is the
 * stricter of the two and the default).
 *
 * QUALIFICATIONS: in a room with under-2s, at least one level 3, and at least half of the other
 * staff level 2. PAEDIATRIC FIRST AID: at least one holder on site whenever children are there.
 * Where Wren does not hold the data the answer is 'unknown' — never a pass.
 */
const ratioEngine = require('../services/ratio-engine');

const SLOT = 30;
const DAY_START = 8 * 60;
const DAY_END = 18 * 60;
const SLOTS = (DAY_END - DAY_START) / SLOT;
const STATUTORY = Object.freeze({ under2: 3, two: 5, threePlus: 8 });

const toMin = t => { if (t == null || t === '') return null; const m = /^(\d{1,2}):(\d{2})/.exec(String(t)); return m ? +m[1] * 60 + +m[2] : null; };
const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const slotStart = i => DAY_START + i * SLOT;
const overlaps = (aStart, aEnd, i) => aStart < slotStart(i) + SLOT && aEnd > slotStart(i);

/** The ratios to apply: the setting's, never looser than statute. */
function effectiveRatios(configured) {
  const c = configured || {};
  const clamp = k => (Number(c[k]) > 0 ? Math.min(Number(c[k]), STATUTORY[k]) : STATUTORY[k]);
  return { under2: clamp('under2'), two: clamp('two'), threePlus: clamp('threePlus'),
    rounding: c.rounding === 'combined' ? 'combined' : 'per_band' };
}

/** Is this person on shift, at lunch, or covering elsewhere in slot i? Returns { room } or null. */
function whereIs(shift, i, ignoreCovers) {
  if (!overlaps(shift.start, shift.end, i)) return null;
  if (shift.breakStart != null && shift.breakMins > 0 && overlaps(shift.breakStart, shift.breakStart + shift.breakMins, i)) return { onBreak: true, room: shift.room };
  for (const c of (!ignoreCovers && shift.covers) || []) {
    if (overlaps(c.from, c.to, i)) return { room: c.room, covering: true };
  }
  return { room: shift.room };
}

/** Required staff for the children in one room-slot. `hasQts13` = the named 1:13 holder is there with another L3. */
function requiredFor(counts, ratios, hasQts13) {
  const R = hasQts13 ? { ...ratios, threePlus: Math.max(ratios.threePlus, 13) } : ratios;
  return ratioEngine.requiredStaff(counts, R);
}

const knownL3 = s => s.level != null && s.level >= 3;

/**
 * EYFS qualification rule for a room with under-2s. `staff` = the ratio-counting people on the
 * floor: [{ level: 0|1|2|3|6|null }]. Returns 'n/a' | 'pass' | 'fail' | 'unknown'.
 */
function qualificationState(counts, staff) {
  if (!counts.under2) return { state: 'n/a', why: null };
  if (!staff.length) return { state: 'fail', why: 'no staff in the room' };
  const known3 = staff.filter(knownL3).length;
  const unknown = staff.filter(s => s.level == null).length;
  if (!known3) {
    return unknown ? { state: 'unknown', why: 'no level 3 recorded; a qualification is missing' }
      : { state: 'fail', why: 'no level 3 in a room with under-2s' };
  }
  const others = staff.length - 1;                    // everyone but the one level 3
  const need = Math.ceil(others / 2);
  const l2 = staff.filter(s => s.level != null && s.level >= 2).length - 1;
  if (l2 >= need) return { state: 'pass', why: null };
  if (l2 + unknown >= need) return { state: 'unknown', why: 'not enough level 2 recorded; a qualification is missing' };
  return { state: 'fail', why: `fewer than half of the other staff are level 2 (${l2} of ${others})` };
}

/**
 * Paediatric first aid on site in one slot. `present` = everyone on site (counting or not, not at lunch).
 * s.pfa: true (in date) | false (record held, none in date / none recorded) ; registerHeld=false → unknown.
 */
function firstAidState(present, registerHeld) {
  if (present.some(s => s.pfa === true)) return { state: 'pass', why: null };
  if (!registerHeld) return { state: 'unknown', why: 'Wren holds no paediatric first aid certificates' };
  return { state: 'fail', why: 'nobody on site has an in-date paediatric first aid certificate recorded in Wren' };
}

const _kids = new WeakMap();
/** Children per slot per room, worked out once per children list (the solver asks thousands of times). */
function childCounts(children) {
  let hit = _kids.get(children);
  if (hit && hit.n === children.length) return hit.slots;
  const slots = [];
  for (let i = 0; i < SLOTS; i++) {
    const per = new Map();
    for (const c of children) {
      if (!overlaps(c.start, c.end, i)) continue;
      if (!per.has(c.room)) per.set(c.room, { under2: 0, two: 0, threePlus: 0 });
      per.get(c.room)[c.band]++;
    }
    slots.push(per);
  }
  _kids.set(children, { n: children.length, slots });
  return slots;
}
const countsIn = (children, i, room) => childCounts(children)[i].get(room) || { under2: 0, two: 0, threePlus: 0 };

/**
 * Evaluate a whole day.
 * day = {
 *   rooms: [{ id, name }],
 *   children: [{ room, band: 'under2'|'two'|'threePlus', start, end }],      // minutes
 *   shifts: [{ staffId, room, start, end, breakStart, breakMins, covers:[{from,to,room}],
 *              counts, level, pfa, qts13, breakUntimed }],
 *   ratios, pfaRegisterHeld
 * }
 * status per room-slot: 'none' (no children) | 'short' | 'unchecked' (meets only if an untimed lunch
 * is not now) | 'tight' (exactly the minimum) | 'met' (at least one spare).
 */
function evaluateDay(day) {
  const ratios = effectiveRatios(day.ratios);
  const slots = [];
  const totals = { shortPersonSlots: 0, shortRoomSlots: 0, uncheckedRoomSlots: 0, tightRoomSlots: 0, qualFail: 0, qualUnknown: 0, pfaFail: 0, pfaUnknown: 0, loneAdultSlots: 0 };
  for (let i = 0; i < SLOTS; i++) {
    const present = [];
    const floor = new Map(day.rooms.map(r => [r.id, []]));
    const visiting = new Set();
    for (const s of day.shifts) {
      const w = whereIs(s, i);
      if (!w || w.onBreak) continue;
      present.push(s);
      if (s.counts && floor.has(w.room)) { floor.get(w.room).push(s); if (w.covering) visiting.add(s.staffId); }
    }
    const rooms = {};
    let anyChildren = 0;
    for (const r of day.rooms) {
      const counts = countsIn(day.children, i, r.id);
      const total = counts.under2 + counts.two + counts.threePlus;
      anyChildren += total;
      const on = floor.get(r.id);
      const qts = on.some(s => s.qts13) && on.some(s => !s.qts13 && knownL3(s));
      const required = total ? requiredFor(counts, ratios, qts) : 0;
      // Somebody whose lunch has a length but no time could be away in the middle of the day.
      const untimed = on.filter(s => s.breakUntimed && slotStart(i) >= 11 * 60 && slotStart(i) < 16 * 60).length;
      let status = 'none';
      if (total) {
        if (on.length < required) status = 'short';
        else if (on.length - untimed < required) status = 'unchecked';
        else status = on.length === required ? 'tight' : 'met';
      }
      const qual = total ? qualificationState(counts, on) : { state: 'n/a', why: null };
      if (status === 'short') { totals.shortRoomSlots++; totals.shortPersonSlots += required - on.length; }
      if (status === 'unchecked') totals.uncheckedRoomSlots++;
      if (status === 'tight') totals.tightRoomSlots++;
      if (qual.state === 'fail') totals.qualFail++;
      if (qual.state === 'unknown') totals.qualUnknown++;
      rooms[r.id] = { counts, children: total, required, onFloor: on.map(s => s.staffId), covering: on.filter(s => visiting.has(s.staffId)).map(s => s.staffId), status, qual: qual.state, qualWhy: qual.why, ratio13: qts && counts.threePlus > 0 };
    }
    const fa = anyChildren ? firstAidState(present, day.pfaRegisterHeld) : { state: 'n/a', why: null };
    if (fa.state === 'fail') totals.pfaFail++;
    if (fa.state === 'unknown') totals.pfaUnknown++;
    if (anyChildren && present.length < 2) totals.loneAdultSlots++;
    slots.push({ i, time: hhmm(slotStart(i)), rooms, firstAid: fa.state, firstAidWhy: fa.why, adults: present.length });
  }
  const verdict = totals.shortRoomSlots || totals.qualFail || totals.pfaFail ? 'short'
    : (totals.uncheckedRoomSlots || totals.qualUnknown || totals.pfaUnknown) ? 'unknown'
      : totals.tightRoomSlots ? 'tight' : 'met';
  return { slots, totals, verdict, ratios };
}

/** Collapse consecutive slot indexes into "12:00–13:00" ranges. */
function ranges(indexes) {
  const out = [];
  for (const i of indexes) {
    const last = out[out.length - 1];
    if (last && last.to === i) last.to = i + 1; else out.push({ from: i, to: i + 1 });
  }
  return out.map(r => `${hhmm(slotStart(r.from))}–${hhmm(slotStart(r.to))}`);
}

module.exports = { countsIn, SLOT, SLOTS, DAY_START, DAY_END, STATUTORY, toMin, hhmm, slotStart, overlaps, effectiveRatios, whereIs, requiredFor, qualificationState, firstAidState, evaluateDay, ranges };
