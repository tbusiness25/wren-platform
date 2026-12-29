'use strict';

const offratio = require('./offratio');
const ratioEngine = require('../services/ratio-engine');

// The settled middle of the day. See the header for why the edges are excluded.
const PEAK_START_MIN = 9 * 60 + 30;   // 09:30
const PEAK_END_MIN   = 16 * 60 + 30;  // 16:30

const DOW_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

/**
 * The cap-related half of settings.rota_settings. These keys are merged into the
 * same JSON blob the rest of the rota settings live in (rota.js
 * DEFAULT_ROTA_SETTINGS spreads CAP_DEFAULTS), so there is one settings row, not
 * a second one to keep in step.
 */
const CAP_DEFAULTS = {
  caps_enabled: false,          // the owner flips this. Off = report only, block nothing.
  caps_mode: 'auto',            // 'auto' (from bookings) | 'fixed' (caps_fixed below)
  caps_fixed: {},               // { room_id: { mon..fri: n } } — used when mode is 'fixed'
  caps_extra_people: 1,         // the +1 on top of comfortable_peak
  extras_need_approver: false,  // overtime approval + over-cap open shifts need an approver
};

function toMin(t) {
  if (t == null) return null;
  const s = String(t).substring(0, 5);
  if (!/^\d{1,2}:\d{2}$/.test(s)) return null;
  const [h, m] = s.split(':').map(Number);
  return h * 60 + m;
}
function ymd(d) {
  if (!d) return null;
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}
function dowKey(dateStr) {
  // JS getDay() 0=Sun…6=Sat → mon-first key, matching caps_fixed and child_bookings.
  const js = new Date(dateStr + 'T00:00:00').getDay();
  return DOW_KEYS[(js + 6) % 7];
}
function round1(n) { return Math.round((n || 0) * 10) / 10; }

/** Read the cap settings out of the shared rota_settings blob. */
async function capSettings(db) {
  const out = { ...CAP_DEFAULTS };
  try {
    const { rows } = await db.query("SELECT value FROM settings WHERE key='rota_settings'");
    if (rows.length && rows[0].value) {
      const parsed = typeof rows[0].value === 'string' ? JSON.parse(rows[0].value) : rows[0].value;
      for (const k of Object.keys(CAP_DEFAULTS)) if (parsed && k in parsed) out[k] = parsed[k];
    }
  } catch (_) { /* unreadable settings → defaults, i.e. caps off */ }
  out.caps_enabled = !!out.caps_enabled;
  out.extras_need_approver = !!out.extras_need_approver;
  out.caps_mode = out.caps_mode === 'fixed' ? 'fixed' : 'auto';
  const extra = Number(out.caps_extra_people);
  out.caps_extra_people = Number.isFinite(extra) && extra >= 0 ? Math.floor(extra) : 1;
  if (!out.caps_fixed || typeof out.caps_fixed !== 'object' || Array.isArray(out.caps_fixed)) out.caps_fixed = {};
  return out;
}

/** The configured fixed cap for a room on a weekday, or null. */
function fixedCapFor(settings, roomId, dateStr) {
  const perRoom = settings.caps_fixed && settings.caps_fixed[String(roomId)];
  if (!perRoom || typeof perRoom !== 'object') return null;
  const n = Number(perRoom[dowKey(dateStr)]);
  return (Number.isFinite(n) && n > 0) ? Math.floor(n) : null;
}

/**
 * Approved over-cap headroom per room for one date:
 *   { room_id: { people_requested, request_id, decided_by } }
 * An approval covers that room-day up to people_requested and no further — ask
 * for 7 and get 7, not "over cap is fine now".
 */
async function approvedHeadroom(db, dateStr) {
  const out = {};
  try {
    const { rows } = await db.query(`
      SELECT id, room_id, people_requested, decided_by
        FROM rota_cap_requests
       WHERE shift_date = $1::date AND status = 'approved'
       ORDER BY people_requested DESC, id DESC`, [dateStr]);
    for (const r of rows) {
      const key = String(r.room_id);
      if (!out[key] || Number(r.people_requested) > Number(out[key].people_requested)) {
        out[key] = { request_id: r.id, people_requested: Number(r.people_requested), decided_by: r.decided_by };
      }
    }
  } catch (_) { /* table not migrated in this edition → no headroom, caps still only warn */ }
  return out;
}

async function pendingRequests(db, dateStr) {
  const out = {};
  try {
    const { rows } = await db.query(`
      SELECT id, room_id, people_requested, requested_by, reason, created_at
        FROM rota_cap_requests
       WHERE shift_date = $1::date AND status = 'pending'
       ORDER BY id DESC`, [dateStr]);
    for (const r of rows) if (!out[String(r.room_id)]) out[String(r.room_id)] = r;
  } catch (_) { /* not migrated — nothing pending */ }
  return out;
}

/**
 * THE CORE. Per room on one date: the three numbers, what is actually rostered,
 * and whether that is within the cap.
 *
 * Returns { date, closed, closure, peak_window, ratios, rooms: [...] }.
 * Every room row carries cap_applied + cap_note so a caller never has to guess
 * why a cap is null — a closure day and a room whose booked register is too
 * patchy to trust are different answers and read differently on screen.
 */
async function capsForDate(db, dateStr, opts) {
  const options = opts || {};
  const settings = options.settings || await capSettings(db);
  const check = options.check || await offratio.ratioCheck(db, dateStr);
  const ratios = check.ratios || await ratioEngine.getRatios(db);
  const minCoverage = options.minCoverage != null ? options.minCoverage
    : await offratio.getSetting(db, 'offratio_min_booking_coverage', offratio.DEFAULT_MIN_BOOKING_COVERAGE);

  // Children per room, as counts per age band only. childrenForDay is the same
  // §55 register read the ratio check uses; a closed day has nobody booked.
  const bands = {};
  if (!check.closed) {
    const kids = (await offratio.expectedForDay(db, dateStr)).kids;   // b782: a reported-off child is still expected
    for (const k of kids) {
      const key = String(k.room_id == null ? 'none' : k.room_id);
      if (!bands[key]) bands[key] = { total: 0, under2: 0, two: 0, threePlus: 0 };
      bands[key][ratioEngine.ageBandOn(k.date_of_birth, dateStr)]++;
      bands[key].total++;
    }
  }

  // Rostered PEOPLE (distinct staff, not shifts: an AM + a PM is one person) and
  // the floor hours those shifts amount to. shiftsForDay already drops absent,
  // meeting, open and unassigned shifts — the four things that are not a pair of
  // hands in the room — and marks who counts on ratio.
  const shifts = await offratio.shiftsForDay(db, dateStr);
  const peopleByRoom = {}, hoursByRoom = {};
  for (const s of shifts) {
    if (!s.counts_on_ratio) continue;
    const key = String(s.room_id == null ? 'none' : s.room_id);
    if (!peopleByRoom[key]) peopleByRoom[key] = new Set();
    peopleByRoom[key].add(Number(s.staff_id));
    const start = toMin(s.planned_start), end = toMin(s.planned_end);
    if (start != null && end != null && end > start) {
      const brk = parseInt(s.break_mins, 10) || 0;
      hoursByRoom[key] = (hoursByRoom[key] || 0) + Math.max(0, (end - start) - brk) / 60;
    }
  }

  const headroom = await approvedHeadroom(db, dateStr);
  const pending = await pendingRequests(db, dateStr);

  const rooms = [];
  // Register coverage for the CAP decision (6 Nov 2026). offratio's own
  // booking_coverage divides "booked TODAY" by every active child in the room, so a
  // baby who starts in January and a two-day child on their day off both read as a
  // hole in the register: on prod the Baby Room showed 77% and Friday Pre-school 77%,
  // and neither got a cap. For capping, the question is "is this room's register
  // complete?", so count only children who have started and not left, and ask
  // whether each has ANY live booking row covering the date. offratio's guard is
  // deliberately left alone: it gates the nightly off-ratio prompts to room leaders,
  // and widening it would start those prompts while the rota patterns still drift.
  const registerCoverage = {};
  if (!check.closed) {
    const { rows: covRows } = await db.query(`
      SELECT c.room_id, count(*)::int AS n,
             count(*) FILTER (WHERE EXISTS (
               SELECT 1 FROM child_bookings b
                WHERE b.child_id = c.id AND b.is_active = true
                  AND $1::date BETWEEN b.start_date AND COALESCE(b.end_date, DATE '2100-01-01')))::int AS booked
        FROM children c
       WHERE COALESCE(c.is_active, true) = true AND COALESCE(c.is_demo, false) = false
         AND c.room_id IS NOT NULL AND c.date_of_birth IS NOT NULL
         AND (c.start_date IS NULL OR c.start_date <= $1::date)
         AND (c.leave_date IS NULL OR c.leave_date >= $1::date)
       GROUP BY c.room_id`, [dateStr]);
    for (const r of covRows) registerCoverage[r.room_id] = r.n > 0 ? Math.round((r.booked / r.n) * 100) / 100 : null;
  }

  for (const room of (check.rooms || [])) {
    const coverage = registerCoverage[room.room_id] !== undefined ? registerCoverage[room.room_id] : room.booking_coverage;
    const key = String(room.room_id);
    const b = bands[key] || { total: 0, under2: 0, two: 0, threePlus: 0 };
    const peak = peakFromSlots(room.slots || []);
    const legalPeak = peak.required;
    const comfortablePeak = legalPeak > 0 ? legalPeak + 1 : 0;
    const autoCap = comfortablePeak > 0 ? comfortablePeak + settings.caps_extra_people : 0;
    const fixed = fixedCapFor(settings, room.room_id, dateStr);
    const rosteredPeople = peopleByRoom[key] ? peopleByRoom[key].size : 0;
    const rosteredHours = round1(hoursByRoom[key] || 0);

    // Which cap applies, and WHY. The three "no cap" answers are different facts
    // and must not collapse into one silent null.
    let capPeople = null, capApplied = false, capNote = null, capSource = null;
    if (check.closed) {
      capNote = `Closed — ${check.closure || 'closure day'}. No cap.`;
    } else if (settings.caps_mode === 'fixed') {
      if (fixed != null) {
        capPeople = fixed; capApplied = true; capSource = 'fixed';
        // A fixed cap can be typed BELOW what the ratios require, and nothing in
        // the settings form stops that. Left unsaid it would refuse to publish a
        // rota that is merely legal, and the manager would have no idea why. So
        // the cap still applies (it is what was configured) but it says so.
        if (legalPeak > 0 && fixed < legalPeak) {
          capNote = `The fixed cap of ${fixed} is BELOW the ${legalPeak} the ratios require for the `
            + `${b.total} children booked. Staffing this room legally will read as over cap. `
            + `Raise the fixed figure, or switch the mode back to "from bookings".`;
        }
      } else capNote = 'No fixed cap set for this room on this day — nothing is capped.';
    } else if (coverage != null && coverage < minCoverage) {
      // offratio's data-quality guard. Without a trustworthy booked register the
      // "legal peak" is measuring a gap in the register, and capping on it would
      // refuse a publish over missing data. Fall back to a fixed cap if one is
      // set; otherwise say so and block nothing.
      if (fixed != null) {
        capPeople = fixed; capApplied = true; capSource = 'fixed_fallback';
        capNote = `Only ${Math.round(coverage * 100)}% of ${room.room_name}'s children are on the booked `
          + `register, so the cap comes from the fixed figure for this day, not from bookings.`;
      } else {
        capNote = `Bookings incomplete, cap not applied — only ${Math.round(coverage * 100)}% of `
          + `${room.room_name}'s children are on the booked register (needs ${Math.round(minCoverage * 100)}%).`;
      }
    } else if (b.total === 0 && rosteredPeople === 0) {
      capNote = 'Room not in use on this day. No cap.';
    } else if (autoCap > 0) {
      capPeople = autoCap; capApplied = true; capSource = 'auto';
    } else {
      capNote = 'No children booked, so there is nothing to work a cap out from.';
    }

    const approved = headroom[key] || null;
    const allowed = capPeople == null ? null
      : Math.max(capPeople, approved ? approved.people_requested : 0);
    const status = (capApplied && allowed != null && rosteredPeople > allowed) ? 'over' : 'within';

    rooms.push({
      date: dateStr,
      room_id: room.room_id,
      room_name: room.room_name,
      closed: !!check.closed,
      children_booked: b.total,
      children_by_band: { under2: b.under2, two: b.two, threePlus: b.threePlus },
      legal_peak: legalPeak,
      comfortable_peak: comfortablePeak,
      cap_people: capPeople,
      cap_source: capSource,
      cap_applied: capApplied,
      cap_note: capNote,
      cap_allowed: allowed,                 // cap plus any approved headroom
      peak_slot: peak.slot,
      rostered_people: rosteredPeople,
      rostered_hours: rosteredHours,
      comfortable_hours: round1(comfortableHoursFromSlots(room.slots || [])),
      comfortable_hours_is_upper_bound: true,
      presence_from_actual_times: presenceConfidence(room.slots || []),
      legal_hours: round1((room.required_minutes || 0) / 60),
      status,
      over_by: status === 'over' ? rosteredPeople - allowed : 0,
      booking_coverage: coverage,
      booked_today_share: room.booking_coverage,
      approved_request: approved,
      pending_request: pending[key]
        ? { id: pending[key].id, people_requested: Number(pending[key].people_requested),
            requested_by: pending[key].requested_by }
        : null,
    });
  }

  return {
    date: dateStr,
    closed: !!check.closed,
    closure: check.closure || null,
    weekend: !!check.weekend,
    caps_enabled: settings.caps_enabled,
    caps_mode: settings.caps_mode,
    caps_extra_people: settings.caps_extra_people,
    ratios,
    ratios_rounding: ratios.rounding || 'per_band',
    peak_window: '09:30-16:30',
    peak_window_note: 'The cap is set by the busiest part of the settled day. Drop-off and pick-up slots are '
      + 'excluded on purpose: one child at 08:00 still needs two adults, and letting that slot set the peak '
      + 'would say the room needs its whole team all day.',
    rooms,
  };
}

/** The highest `required` across the peak window, and which slot it was. */
function peakFromSlots(slots) {
  let best = { required: 0, slot: null };
  for (const s of slots) {
    const start = toMin(s.start), end = toMin(s.end);
    if (start == null || end == null) continue;
    if (start < PEAK_START_MIN || end > PEAK_END_MIN) continue;
    if ((s.required || 0) > best.required) best = { required: s.required || 0, slot: s.slot };
  }
  return best;
}

/**
 * "Comfortable hours" for the Friday check: the required staffing in every slot
 * the room has children in, plus one spare pair of hands, summed in slot-minutes
 * so it is an HOURS figure comparable with rostered_hours.
 *
 * ⚠ READ THIS BEFORE TREATING THE NUMBER AS A TARGET. It is an UPPER BOUND, and
 * on current data a generous one:
 *
 *   * A booked child with no recorded sign-in / sign-out time is counted as
 *     present for the WHOLE 08:00-18:00 window (src/lib/offratio.js says so and
 *     reports the split per slot as children_from_actual_times /
 *     children_from_booking_only). Most children are not there for ten hours, so
 *     every slot carries more children than really attend and `required` stays
 *     flat across the day instead of tapering.
 *   * The +1 is added to EVERY occupied slot, including the quiet ends.
 *
 * So a room can read "300h comfortable" for a week when nobody sensible would
 * roster 300 hours. The figure is useful for comparing rooms and weeks against
 * each other, and for seeing the direction of travel, and it is honest about
 * being an upper bound — but the Friday card must never present it as a number
 * to staff up to. The whole point of b567 is to stop over-rostering.
 */
function comfortableHoursFromSlots(slots) {
  let mins = 0;
  for (const s of slots) {
    const req = s.required || 0;
    const need = req > 0 ? req + 1 : 0;
    mins += need * offratio.SLOT_MINUTES;
  }
  return mins / 60;
}

/** How much of a day's child-presence is real times rather than the booking. */
function presenceConfidence(slots) {
  let actual = 0, booked = 0;
  for (const s of slots) {
    actual += s.children_from_actual_times || 0;
    booked += s.children_from_booking_only || 0;
  }
  const total = actual + booked;
  return total ? Math.round((actual / total) * 100) / 100 : null;
}

/** capsForDate across several dates, sharing one settings read. */
async function capsForDates(db, dates, opts) {
  const settings = (opts && opts.settings) || await capSettings(db);
  const minCoverage = await offratio.getSetting(db, 'offratio_min_booking_coverage',
    offratio.DEFAULT_MIN_BOOKING_COVERAGE);
  const out = [];
  for (const d of dates) out.push(await capsForDate(db, d, { settings, minCoverage }));
  return out;
}

/** Mon–Fri of the week starting `weekStart` (a Monday). */
function weekDates(weekStart) {
  const out = [];
  for (let i = 0; i < 5; i++) {
    const d = new Date(weekStart + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + i);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/**
 * The flat list a draft-save / move / copy response carries, and the list a
 * publish refusal is built from: one row per room-day, no slot detail.
 */
async function capsForWeek(db, weekStart, opts) {
  const days = await capsForDates(db, weekDates(weekStart), opts);
  const flat = [];
  for (const day of days) {
    for (const r of day.rooms) {
      flat.push({
        date: r.date, room_id: r.room_id, room_name: r.room_name,
        children_booked: r.children_booked, children_by_band: r.children_by_band,
        legal_peak: r.legal_peak, comfortable_peak: r.comfortable_peak,
        cap_people: r.cap_people, cap_allowed: r.cap_allowed, cap_applied: r.cap_applied,
        cap_note: r.cap_note, cap_source: r.cap_source,
        rostered_people: r.rostered_people, rostered_hours: r.rostered_hours,
        comfortable_hours: r.comfortable_hours,
        presence_from_actual_times: r.presence_from_actual_times,
        status: r.status, over_by: r.over_by, closed: r.closed,
        booking_coverage: r.booking_coverage,
        approved_request: r.approved_request, pending_request: r.pending_request,
      });
    }
  }
  return flat;
}

/**
 * Room-days over cap in a week, only where caps are switched ON. This is what
 * decides a publish: with caps_enabled false it is always empty, so publishing
 * behaves exactly as it did before b567.
 */
async function overCapRoomDays(db, weekStart, opts) {
  const settings = (opts && opts.settings) || await capSettings(db);
  if (!settings.caps_enabled) return { enabled: false, over: [], caps: [] };
  const caps = await capsForWeek(db, weekStart, { settings });
  return { enabled: true, caps, over: caps.filter(c => c.status === 'over') };
}

/**
 * Would adding ONE more person to this room-day put it over? Used by the
 * open-shift gate and the claim re-check. Returns
 * { blocked, reason, cap } — blocked is false whenever caps are off, the day is
 * closed, the register is too patchy, or there is approved headroom to spare.
 *
 * `opts.staffId` matters: the cap counts PEOPLE, not shifts. Somebody who
 * already has the AM in that room and claims the open PM is not a seventh pair
 * of hands, they are the same pair for the other half of the day — so they do
 * not move the count and must not be refused.
 */
async function wouldExceedCap(db, dateStr, roomId, opts) {
  const settings = (opts && opts.settings) || await capSettings(db);
  if (!settings.caps_enabled) return { blocked: false, reason: 'caps_disabled', cap: null };
  if (roomId == null) return { blocked: false, reason: 'no_room', cap: null };
  const day = await capsForDate(db, dateStr, { settings });
  const row = day.rooms.find(r => Number(r.room_id) === Number(roomId));
  if (!row) return { blocked: false, reason: 'room_not_found', cap: null };
  if (!row.cap_applied) return { blocked: false, reason: 'cap_not_applied', cap: row };

  const staffId = opts && opts.staffId != null ? Number(opts.staffId) : null;
  let alreadyThere = false;
  if (staffId != null) {
    // Computed here rather than put on the caps payload: /week/:date/caps is open
    // to every signed-in staff member and does not need to carry a list of who is
    // rostered where.
    const shifts = await offratio.shiftsForDay(db, dateStr);
    alreadyThere = shifts.some(sh => sh.counts_on_ratio
      && Number(sh.room_id) === Number(roomId) && Number(sh.staff_id) === staffId);
  }
  if (alreadyThere) return { blocked: false, reason: 'already_in_room', cap: row };

  const after = row.rostered_people + 1;
  if (after <= (row.cap_allowed == null ? Infinity : row.cap_allowed)) {
    return { blocked: false, reason: 'within_cap', cap: row };
  }
  return {
    blocked: true, reason: 'over_cap', cap: row,
    message: `${row.room_name} already has ${row.rostered_people} people on ${dateStr} and its cap is `
      + `${row.cap_people}${row.cap_allowed > row.cap_people ? ` (${row.cap_allowed} with the approval already given)` : ''}. `
      + `One more needs to be agreed first.`,
  };
}

async function patternDrift(db, opts) {
  const options = opts || {};
  const asOf = options.asOf || new Date().toISOString().slice(0, 10);
  const tolerance = options.toleranceHours != null ? Number(options.toleranceHours) : 2;

  const { rows: patternRows } = await db.query(`
    SELECT p.staff_id, p.day_of_week, p.shift_start::text AS shift_start, p.shift_end::text AS shift_end,
           p.is_off, p.lunch_break_minutes, p.effective_from, p.effective_to,
           s.first_name, s.last_name, s.role, s.is_active, s.terminated, s.termination_date,
           s.contract_end, s.contracted_hours
      FROM staff_work_patterns p
      JOIN staff s ON s.id = p.staff_id
     WHERE (p.effective_to IS NULL OR p.effective_to >= $1::date)
       AND (p.effective_from IS NULL OR p.effective_from <= $1::date)
       AND COALESCE(s.is_demo, false) = false`, [asOf]);

  // One row per (staff, weekday): the latest effective_from wins, the same
  // de-duplication /auto-generate does, so the hours total matches what the rota
  // would actually create.
  const byStaffDay = new Map();
  for (const p of patternRows) {
    const key = `${p.staff_id}-${p.day_of_week}`;
    const prev = byStaffDay.get(key);
    if (!prev || String(p.effective_from) > String(prev.effective_from)) byStaffDay.set(key, p);
  }

  const staffAgg = new Map();
  for (const p of byStaffDay.values()) {
    let agg = staffAgg.get(p.staff_id);
    if (!agg) {
      agg = {
        staff_id: p.staff_id,
        name: [p.first_name, p.last_name].filter(Boolean).join(' ') || `Staff #${p.staff_id}`,
        role: p.role, is_active: p.is_active, terminated: p.terminated,
        termination_date: ymd(p.termination_date), contract_end: ymd(p.contract_end),
        contracted_hours: p.contracted_hours == null ? null : Number(p.contracted_hours),
        pattern_hours: 0, pattern_days: 0,
      };
      staffAgg.set(p.staff_id, agg);
    }
    if (p.is_off) continue;
    const start = toMin(p.shift_start), end = toMin(p.shift_end);
    if (start != null && end != null && end > start) {
      const brk = parseInt(p.lunch_break_minutes, 10);
      agg.pattern_hours += Math.max(0, (end - start) - (Number.isFinite(brk) ? brk : 0)) / 60;
      agg.pattern_days++;
    }
  }

  const leavers = [], hours = [];
  for (const a of staffAgg.values()) {
    a.pattern_hours = round1(a.pattern_hours);
    const gone = (a.is_active === false)
      || a.terminated === true
      || (a.termination_date && a.termination_date < asOf)
      || (a.contract_end && a.contract_end < asOf);
    if (gone) {
      leavers.push({
        staff_id: a.staff_id, name: a.name, role: a.role,
        pattern_days: a.pattern_days, pattern_hours: a.pattern_hours,
        is_active: a.is_active, terminated: a.terminated,
        termination_date: a.termination_date, contract_end: a.contract_end,
        detail: `${a.name} is not current staff but still has ${a.pattern_days} pattern day`
          + `${a.pattern_days === 1 ? '' : 's'} (${a.pattern_hours}h) that auto-generate would roster. `
          + `Close the pattern off (staff_work_patterns.effective_to) to stop it.`,
      });
      continue;
    }
    if (a.contracted_hours != null && a.contracted_hours > 0 && a.pattern_days > 0) {
      const diff = round1(a.pattern_hours - a.contracted_hours);
      if (Math.abs(diff) > tolerance) {
        hours.push({
          staff_id: a.staff_id, name: a.name, role: a.role,
          contracted_hours: a.contracted_hours, pattern_hours: a.pattern_hours,
          difference: diff, direction: diff > 0 ? 'pattern_above_contract' : 'pattern_below_contract',
          detail: `${a.name}'s weekly pattern is ${a.pattern_hours}h but their contract says `
            + `${a.contracted_hours}h — ${diff > 0 ? diff + 'h more' : Math.abs(diff) + 'h less'}. `
            + `The rota is built from the pattern, so one of the two is out of date.`,
        });
      }
    }
  }

  leavers.sort((a, b) => b.pattern_hours - a.pattern_hours);
  hours.sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference));
  return {
    as_of: asOf, tolerance_hours: tolerance,
    leaver_patterns: leavers, hours_drift: hours,
    total: leavers.length + hours.length,
    read_only: true,
    note: 'Read-only. Nothing here changes a pattern or a contract — the fix is a human decision '
      + 'about which of the two is right.',
  };
}

module.exports = {
  CAP_DEFAULTS, PEAK_START_MIN, PEAK_END_MIN,
  capSettings, fixedCapFor, approvedHeadroom, pendingRequests,
  capsForDate, capsForDates, capsForWeek, overCapRoomDays, wouldExceedCap,
  weekDates, peakFromSlots, comfortableHoursFromSlots, presenceConfidence, patternDrift,
};
