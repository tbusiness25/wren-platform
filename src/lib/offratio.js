'use strict';
/**
 * offratio.js — b189 (2026-08-19): per-slot ratio checking and off-ratio accountability.
 *
 * TWO JOBS:
 *   1. ratioCheck(db, date)  — per room, per 30-minute slot across 08:00-18:00:
 *      children booked, staff rostered (excluding anyone who does not count on
 *      ratio), staff required by the CONFIGURED ratios, and under|exact|over.
 *   2. computeSurplus / logSurplusDay — turn (1) into "surplus staffed minutes" per
 *      room-day and, above a threshold, raise an accountability entry for the room
 *      leader to answer in words.
 *
 * WHY OFF-RATIO ACCOUNTABILITY IS NOT A TELLING-OFF: being over ratio is usually
 * deliberate and good — settling a new child, SEND support, planning, supervision,
 * deep-cleaning, a student on top of the count. The problem the setting had was that
 * this time was INVISIBLE: nobody could answer "what did we do with the extra hands
 * on Monday?" and nobody could answer "I had no off-ratio time" with data either.
 * This makes the number visible and asks for a sentence about it. That is all.
 *
 * ARITHMETIC — deliberately conservative, and the reasons matter:
 *   * Surplus is summed PER SLOT as max(0, staff - required) x 30 minutes. It is NOT
 *     netted against under-ratio slots: a room that is one short at 08:00 and two
 *     over at 15:00 has BOTH a ratio problem and surplus time, and netting them to
 *     zero would hide both.
 *   * Breaks are modelled per slot ONLY where the shift says when the break falls.
 *     b546 added rota_shifts.break_start; where it is set the person is deducted from
 *     the room for the slots their break covers, and where it is NULL they are still
 *     counted all day, because guessing a lunch hour would move a room in and out of
 *     ratio on invented data. Every response carries breaks_modelled: 'partial' plus,
 *     per room, breaks_with_a_start / breaks_without_a_start and the day's total break
 *     minutes, so the figure can be read with that in mind.
 *   * Children's presence uses actual sign-in/sign-out times WHERE THEY EXIST, and
 *     otherwise assumes a booked child is present for the whole window. The count of
 *     each is returned per slot (from_actual / from_booking) rather than hidden.
 *
 * DATA-QUALITY GUARD (this is the important one): the booked register child_bookings
 * is the authoritative "who is expected in". On prod it currently covers only some of
 * the active children. If the register does not cover a room properly, EVERY room
 * looks overstaffed and this engine would manufacture accountability demands out of a
 * data gap. So logSurplusDay() refuses to write a row when booking coverage for the
 * room is below `offratio_min_booking_coverage` (default 0.8) and says so.
 */

const ratioEngine = require('../services/ratio-engine');
const closures = require('./closures');   // b194 — bank holidays + settings.closure_dates

const SLOT_MINUTES = 30;
const DAY_START_MIN = 8 * 60;    // 08:00
const DAY_END_MIN   = 18 * 60;   // 18:00

const DEFAULT_MIN_SURPLUS_MINUTES  = 60;    // an hour of a whole extra pair of hands
const DEFAULT_MIN_BOOKING_COVERAGE = 0.8;

// One definition of ratio eligibility, shared with the absence gatekeeper.
const { countsOnRatio, ratioLevelOf } = require('./ratio-eligibility');

function toMin(t) {
  if (t == null) return null;
  const s = String(t).substring(0, 5);
  if (!/^\d{1,2}:\d{2}$/.test(s)) return null;
  const [h, m] = s.split(':').map(Number);
  return h * 60 + m;
}
function fmt(mins) {
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}
/** "9h 00m" — how the figure is shown to the room leader. */
function humanMinutes(mins) {
  const m = Math.max(0, Math.round(mins || 0));
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
function ymd(d) {
  if (!d) return null;
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}

/** Slot boundaries across the configured day window. 08:00-18:00 / 30m = 20 slots. */
function slots() {
  const out = [];
  for (let m = DAY_START_MIN; m < DAY_END_MIN; m += SLOT_MINUTES) {
    out.push({ start_min: m, end_min: m + SLOT_MINUTES, start: fmt(m), end: fmt(m + SLOT_MINUTES) });
  }
  return out;
}

async function getSetting(db, key, fallback) {
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
    if (rows.length && rows[0].value != null && rows[0].value !== '') {
      const n = Number(rows[0].value);
      return Number.isFinite(n) ? n : fallback;
    }
  } catch (e) { /* fall through */ }
  return fallback;
}

/**
 * Children booked into each room on `dateStr`, with dob and (where recorded) the
 * actual times they were signed in and out.
 *
 * room_id is taken from the booking, falling back to the child's own room — 9 of the
 * dev bookings and none of the prod ones have a NULL booking room, but the fallback
 * costs nothing and stops a NULL quietly deleting a child from the count.
 */
async function childrenForDay(db, dateStr, opts) {
  // b770 (18 Dec 2026): a child who is OFF that day does not count. Before this a child marked absent on the
  // register (attendance.absent = true), or reported off by a parent, was still counted for the whole day
  // (the LEFT JOIN below only dropped their sign-in times), so a room looked as if it needed staff for
  // children who were not coming. "Off" means, for that date:
  //   - the register has them marked absent and has NO signed-in session for them; or
  //   - a parent reported an absence covering the date (parent_reported_absences, any status except
  //     rejected / cancelled / declined: the same test the register uses), or a holiday is booked for the
  //     date (child_holidays), AND they have not been signed in. A child who turns up anyway counts.
  // opts.includeOff = true returns those children too, each with off: true and off_why
  // ('marked_absent' | 'parent_reported' | 'holiday'), so a caller can say how many are off.
  // b782: the exclusion is part of the Staff cover module and applies ONLY while the staff_cover flag is on
  // (opts.excludeOff overrides, for the tests). Switched off, every booked child counts, as before b770.
  const includeOff = !!(opts && opts.includeOff);
  const exclude = (opts && opts.excludeOff != null) ? !!opts.excludeOff : await staffCoverOn(db);
  const off = await childrenOffOn(db, dateStr);
  const { rows: all } = await db.query(`
    SELECT DISTINCT ON (c.id)
           c.id, c.date_of_birth,
           COALESCE(b.room_id, c.room_id) AS room_id,
           to_char(a.sign_in_time  AT TIME ZONE 'Europe/London', 'HH24:MI') AS actual_in,
           to_char(a.sign_out_time AT TIME ZONE 'Europe/London', 'HH24:MI') AS actual_out
      FROM child_bookings b
      JOIN children c ON c.id = b.child_id
      LEFT JOIN attendance a
             ON a.child_id = c.id AND a.date = $1::date AND COALESCE(a.absent, false) = false
     WHERE b.is_active = true
       AND COALESCE(c.is_active, true) = true
       AND COALESCE((to_jsonb(c)->>'is_demo')::boolean, false) = false   -- b770: a schema without the column (the demos) reads as "not a demo child"
       AND c.date_of_birth IS NOT NULL
       AND $1::date BETWEEN b.start_date AND COALESCE(b.end_date, DATE '2100-01-01')
       AND CASE EXTRACT(DOW FROM $1::date)::int
             WHEN 1 THEN b.mon WHEN 2 THEN b.tue WHEN 3 THEN b.wed
             WHEN 4 THEN b.thu WHEN 5 THEN b.fri ELSE false END
     ORDER BY c.id, a.sign_in_time NULLS LAST
  `, [dateStr]);
  const rows = [];
  for (const r of all) {
    // signed in today = here, whatever anybody reported beforehand
    const why = r.actual_in ? null : (off.get(Number(r.id)) || null);
    const isOff = exclude && !!why;
    if (isOff && !includeOff) continue;
    // off_why is always reported (the room board says "2 reported off"); off is true only when the child is left out
    rows.push(includeOff ? Object.assign(r, { off: isOff, off_why: why }) : r);
  }
  return rows;
}

/** b782 — is the Staff cover module on? A checked-out client may be inside a transaction, so the one query is
 *  wrapped in a savepoint: a schema without feature_flags (a demo) reads as "off" and never aborts the caller. */
async function staffCoverOn(db) {
  const inTx = typeof db.release === 'function';
  let sp = false;
  if (inTx) { try { await db.query('SAVEPOINT b782_flag'); sp = true; } catch (_) { sp = false; } }
  try {
    const on = await require('./absence-leads').moduleOn(db);
    if (sp) await db.query('RELEASE SAVEPOINT b782_flag');
    return !!on;
  } catch (_) {
    if (sp) { try { await db.query('ROLLBACK TO SAVEPOINT b782_flag'); } catch (__) { /* gone */ } }
    return false;
  }
}

/**
 * b782 — the children a PLANNING view (rota caps, room boards) should expect on `dateStr`. A child reported off by
 * a parent or on a booked holiday is still expected: they can walk in at 08:30 and the board must never show
 * fewer expected children than might arrive. Only a child a PERSON has marked absent on the register is left out,
 * and only while the staff_cover module is on. `reported_off` counts them (per room too) so a board can say
 * "2 reported off". A child who has already signed out is not "reported off" any more; they have been and gone.
 */
async function expectedForDay(db, dateStr) {
  const on = await staffCoverOn(db);
  const all = await childrenForDay(db, dateStr, { includeOff: true, excludeOff: false });
  const kids = all.filter(k => !(on && k.off_why === 'marked_absent'));
  const reportedOff = all.filter(k => !k.actual_out && (k.off_why === 'parent_reported' || k.off_why === 'holiday'));
  const byRoom = {};
  for (const k of reportedOff) { const key = String(k.room_id); byRoom[key] = (byRoom[key] || 0) + 1; }
  return { kids, reported_off: reportedOff.length, reported_off_by_room: byRoom };
}

/**
 * b770 — child id -> why they are off on `dateStr`. Ids only: no name and no reason text is read.
 * Each source is optional (a setting without the parents app has no reports; an older schema may not have the
 * table at all), so a missing table means "nobody is off by that route", never an error. A savepoint keeps a
 * missing table from aborting a caller's transaction (the cover engine asks from inside one).
 */
async function childrenOffOn(db, dateStr) {
  const map = new Map();
  const inTx = typeof db.release === 'function';   // a checked-out client may be inside BEGIN
  const tryRows = async (name, sql) => {
    let sp = false;
    if (inTx) { try { await db.query(`SAVEPOINT b770_${name}`); sp = true; } catch (_) { sp = false; /* client, but no transaction open */ } }
    try {
      const { rows } = await db.query(sql, [dateStr]);
      if (sp) await db.query(`RELEASE SAVEPOINT b770_${name}`);
      return rows;
    } catch (e) {
      if (sp) { try { await db.query(`ROLLBACK TO SAVEPOINT b770_${name}`); } catch (_) { /* already gone */ } }
      return [];
    }
  };
  for (const r of await tryRows('hol', `SELECT child_id FROM child_holidays WHERE date = $1::date`)) map.set(Number(r.child_id), 'holiday');
  for (const r of await tryRows('par', `
      SELECT child_id FROM parent_reported_absences
       WHERE start_date <= $1::date AND COALESCE(end_date, start_date) >= $1::date
         AND lower(COALESCE(status, '')) NOT IN ('rejected', 'cancelled', 'declined')`)) map.set(Number(r.child_id), 'parent_reported');
  for (const r of await tryRows('att', `
      SELECT a.child_id FROM attendance a
       WHERE a.date = $1::date AND a.absent = true
         AND NOT EXISTS (SELECT 1 FROM attendance x WHERE x.child_id = a.child_id AND x.date = a.date
                          AND COALESCE(x.absent, false) = false AND x.sign_in_time IS NOT NULL)`)) map.set(Number(r.child_id), 'marked_absent');
  return map;
}

/**
 * Rostered shifts on `dateStr`. Excludes shifts that are absent, a meeting, still
 * open (nobody claimed them) or unassigned — none of those is a pair of hands in the
 * room. Excluded-role staff are kept in the result but marked counts_on_ratio:false
 * so the caller can SHOW that they were there without counting them.
 */
async function shiftsForDay(db, dateStr) {
  const { rows } = await db.query(`
    SELECT rs.id, rs.staff_id, rs.room_id, rs.break_mins, rs.is_lunch_cover, rs.label,
           rs.planned_start::text AS planned_start, rs.planned_end::text AS planned_end,
           rs.break_start::text AS break_start,
           rs.pattern_id,
           to_jsonb(rs)->'covers' AS covers,   -- b712 lunch cover; absent column → null
           s.first_name, s.last_name, s.role,
           s.counts_on_ratio, s.ratio_level
      FROM rota_shifts rs
      LEFT JOIN staff s ON s.id = rs.staff_id
     WHERE rs.shift_date = $1::date
       AND COALESCE(rs.is_absent, false) = false
       AND COALESCE(rs.is_meeting, false) = false
       AND COALESCE(rs.is_open, false) = false
       AND rs.staff_id IS NOT NULL
       AND COALESCE((to_jsonb(s)->>'is_demo')::boolean, false) = false   -- b770: as above, for staff
  `, [dateStr]);
  return rows.map(r => ({ ...r, counts_on_ratio: countsOnRatio(r), ratio_level: ratioLevelOf(r) }));
}

/**
 * THE CORE: per room, per 30-minute slot — children, staff, required, status.
 *
 * Reuses ratioEngine.getRatios() (settings key `ratios`, LADN = under2 1:3, two 1:4,
 * threePlus 1:8) and ratioEngine.requiredStaff()/ageBandOn() rather than restating
 * any of that arithmetic here. This endpoint does NOT change those values; it only
 * surfaces what they imply slot by slot.
 */
async function ratioCheck(db, dateStr, opts) {
  const ratios = await ratioEngine.getRatios(db);
  // b194: a bank holiday / settings.closure_dates day is CLOSED. ladn.bank_holidays already
  // held 2026-08-31 but nothing outside rota.js read it, so the ratio check treated a closed
  // day as a normal one — every rostered minute became "surplus" and the day looked
  // dramatically overstaffed. Closed => no children, nothing required, nothing to log.
  const closedMap = await closures.loadClosures(db, dateStr, dateStr);
  const closureName = closedMap.get(dateStr) || null;
  const { rows: rooms } = await db.query(
    'SELECT id, name, capacity, ratio_children_per_staff FROM rooms ORDER BY id');
  // b770: everyone booked (the booking-coverage guard needs the whole register), then only the children who
  // are not off count towards the staff needed. opts.countOff = true puts them back: "what would this day
  // have needed with every booked child in?", which is how the cover plan explains a no-cover day.
  const booked = closureName ? [] : await childrenForDay(db, dateStr, { includeOff: true, excludeOff: opts && opts.excludeOff });
  const kids = (opts && opts.countOff) ? booked : booked.filter(k => !k.off);
  const shifts = await shiftsForDay(db, dateStr);
  const theSlots = slots();

  // Active children per room — the denominator for the booking-coverage guard.
  const { rows: rosterRows } = await db.query(`
    SELECT room_id, count(*)::int AS n FROM children
     WHERE COALESCE(is_active, true) = true AND COALESCE((to_jsonb(children)->>'is_demo')::boolean, false) = false
       AND room_id IS NOT NULL GROUP BY room_id`);
  const rosterByRoom = {};
  for (const r of rosterRows) rosterByRoom[r.room_id] = r.n;

  const dow = new Date(dateStr + 'T00:00:00').getDay();
  const weekend = (dow === 0 || dow === 6);

  const out = [];
  for (const room of rooms) {
    const roomKids   = kids.filter(k => Number(k.room_id) === Number(room.id));
    const roomBooked = booked.filter(k => Number(k.room_id) === Number(room.id));
    const roomOff    = roomBooked.filter(k => k.off);
    const roomShifts = shifts.filter(s => Number(s.room_id) === Number(room.id));

    // Precompute each child's presence window and age band once.
    const kidWindows = roomKids.map(k => {
      const inM  = toMin(k.actual_in);
      const outM = toMin(k.actual_out);
      const fromActual = inM != null;
      return {
        band: ratioEngine.ageBandOn(k.date_of_birth, dateStr),
        start: fromActual ? inM : DAY_START_MIN,
        end:   (outM != null) ? outM : DAY_END_MIN,
        from_actual: fromActual,
      };
    });
    // b546 — a break is now deducted slot by slot FOR THE SHIFTS THAT SAY WHEN IT FALLS.
    // rota_shifts.break_start is new (staffing review §9 item 7). Where it is set, the
    // person is not a pair of hands in the room between break_start and break_start +
    // break_mins, and the slot arithmetic below drops them for exactly those slots. Where
    // it is NULL nothing is assumed — the old behaviour, counting them all day — because a
    // guessed lunch hour would move a room in and out of ratio on invented data. The
    // response reports both counts so a reader knows which half they are looking at.
    // b712 — somebody from another room may be down to cover this one for part of the day
    // (rota_shifts.covers), and somebody from this room may be covering elsewhere.
    const coverList = s => (Array.isArray(s.covers) ? s.covers : [])
      .map(c => ({ start: toMin(c.from), end: toMin(c.to), room: Number(c.room_id) }))
      .filter(c => c.start != null && c.end > c.start);
    const visiting = shifts.filter(s => Number(s.room_id) !== Number(room.id)
      && coverList(s).some(c => c.room === Number(room.id)));
    const staffWindows = roomShifts.concat(visiting).map(s => {
      const brkMins = parseInt(s.break_mins, 10) || 0;
      const brkStart = toMin(s.break_start);
      return {
        staff_id: s.staff_id,
        start: toMin(s.planned_start) ?? DAY_START_MIN,
        end:   toMin(s.planned_end)   ?? DAY_END_MIN,
        counts_on_ratio: s.counts_on_ratio,
        name: [s.first_name, s.last_name].filter(Boolean).join(' ') || null,
        role: s.role,
        break_mins: brkMins,
        // Null unless BOTH a start and a length are known.
        break_start: (brkStart != null && brkMins > 0) ? brkStart : null,
        break_end:   (brkStart != null && brkMins > 0) ? brkStart + brkMins : null,
        home: Number(s.room_id) === Number(room.id),
        covers: coverList(s),
      };
    });
    const breaksKnown = staffWindows.filter(w => w.home && w.break_start != null).length;

    const slotRows = [];
    let surplusMinutes = 0, deficitMinutes = 0, requiredMinutes = 0, staffedMinutes = 0;

    for (const sl of theSlots) {
      // A child/shift covers a slot if it overlaps it at all.
      const inSlot = w => w.start < sl.end_min && w.end > sl.start_min;
      const present = kidWindows.filter(inSlot);
      const counts = { under2: 0, two: 0, threePlus: 0 };
      let fromActual = 0;
      for (const k of present) { counts[k.band]++; if (k.from_actual) fromActual++; }

      const required = ratioEngine.requiredStaff(counts, ratios);
      // b546 — a known break takes the person out of the room for the slots it covers.
      // "Covers" is any overlap, the same test as the shift itself: a 30-minute slot with a
      // lunch starting halfway through it has someone leaving the floor during it, and
      // counting them for that slot is the error that matters for ratio.
      const onBreak = w => w.break_start != null
        && w.break_start < sl.end_min && w.break_end > sl.start_min;
      // b712 — in this room for this slot: at home and not covering elsewhere, or covering here.
      const inRoom = w => {
        const away = w.covers.find(c => c.start < sl.end_min && c.end > sl.start_min);
        return away ? away.room === Number(room.id) : w.home;
      };
      const onShift  = staffWindows.filter(w => inSlot(w) && inRoom(w) && !onBreak(w));
      const staffed  = onShift.filter(w => w.counts_on_ratio);
      const offRatioPresent = onShift.length - staffed.length;
      const onBreakNow = staffWindows.filter(w => w.home && inSlot(w) && onBreak(w) && w.counts_on_ratio).length;

      const delta = staffed.length - required;
      const status = delta < 0 ? 'under' : (delta === 0 ? 'exact' : 'over');

      requiredMinutes += required * SLOT_MINUTES;
      staffedMinutes  += staffed.length * SLOT_MINUTES;
      if (delta > 0) surplusMinutes += delta * SLOT_MINUTES;
      if (delta < 0) deficitMinutes += (-delta) * SLOT_MINUTES;

      slotRows.push({
        slot: `${sl.start}-${sl.end}`, start: sl.start, end: sl.end,
        children: present.length,
        children_by_band: counts,
        children_from_actual_times: fromActual,
        children_from_booking_only: present.length - fromActual,
        staff: staffed.length,
        staff_present_not_on_ratio: offRatioPresent,
        staff_on_break: onBreakNow,   // b546 — deducted from `staff` above, shown so it is not invisible
        required,
        delta,
        status,
      });
    }

    const rosterN = rosterByRoom[room.id] || 0;
    // b770: coverage is about the REGISTER (is this room's booking data complete?), so a child who is off
    // today still counts as booked here.
    const coverage = rosterN > 0 ? Math.round((roomBooked.length / rosterN) * 100) / 100 : null;

    out.push({
      room_id: room.id,
      room_name: room.name,
      capacity: room.capacity,
      children_booked_today: roomBooked.length,
      // b770 — booked but off today (marked absent, reported off by a parent, or on a booked holiday), and so
      // not counted in the slots below unless opts.countOff. Counts only.
      children_off_today: roomOff.length,
      children_off_by_reason: roomOff.reduce((a, k) => { a[k.off_why] = (a[k.off_why] || 0) + 1; return a; }, {}),
      children_expected_today: roomBooked.length - roomOff.length,
      children_on_roster: rosterN,
      booking_coverage: coverage,
      staff_rostered: staffWindows.filter(w => w.home && w.counts_on_ratio).length,
      staff_present_not_on_ratio: staffWindows.filter(w => w.home && !w.counts_on_ratio)
        .map(w => ({ staff_id: w.staff_id, name: w.name, role: w.role })),
      total_break_mins: staffWindows.filter(w => w.home && w.counts_on_ratio)
        .reduce((a, w) => a + w.break_mins, 0),
      // b546 — how much of this room-day's break time Wren actually knows the timing of.
      breaks_with_a_start: breaksKnown,
      breaks_without_a_start: staffWindows.filter(w => w.home && w.break_mins > 0 && w.break_start == null).length,
      required_minutes: requiredMinutes,
      staffed_minutes: staffedMinutes,
      surplus_minutes: surplusMinutes,
      surplus_human: humanMinutes(surplusMinutes),
      deficit_minutes: deficitMinutes,
      net_minutes: staffedMinutes - requiredMinutes,
      any_under: slotRows.some(s => s.status === 'under'),
      slots: slotRows,
    });
  }

  return {
    date: dateStr,
    weekend,
    closed: !!closureName,
    closure: closureName,
    slot_minutes: SLOT_MINUTES,
    window: `${fmt(DAY_START_MIN)}-${fmt(DAY_END_MIN)}`,
    ratios,
    ratios_note: 'Configured ratios, unchanged by this endpoint. under-2 1:3 is statutory; '
      + 'two-year-olds 1:4 is deliberately MORE generous than the statutory 1:5; '
      + '3+ at 1:8 is the conservative reading (1:13 needs a L6/QTS practitioner working directly with the children).',
    // b546 — 'partial' is the honest answer: a shift with rota_shifts.break_start set has
    // its break deducted slot by slot; one without it is still counted all day. Per room,
    // breaks_with_a_start / breaks_without_a_start says which shifts were which.
    breaks_modelled: 'partial',
    breaks_note: 'A shift that records WHEN its break falls (rota_shifts.break_start, added b546) '
      + 'has that break deducted slot by slot — the person is not counted in ratio while they are '
      + 'on it. A shift that records only the LENGTH is still counted all day, because guessing the '
      + 'time would move a room in and out of ratio on invented data. Per room, breaks_with_a_start '
      + 'and breaks_without_a_start give the split, and total_break_mins the whole day\'s break time.',
    rooms: out,
  };
}

/**
 * Resolve who owns a room's off-ratio account. Preference order: an explicit
 * room_leader, then a senior practitioner, then a deputy attached to that room.
 * Returns null when nobody is attached — the caller then escalates to all-managers
 * rather than silently dropping the entry.
 */
async function resolveRoomLeader(db, roomId) {
  const { rows } = await db.query(`
    SELECT id, first_name, last_name, role FROM staff
     WHERE COALESCE(is_active, true) = true AND room_id = $1
       AND COALESCE(is_demo, false) = false
       AND role IN ('room_leader', 'senior_practitioner', 'deputy_manager', 'manager')
     ORDER BY CASE role WHEN 'room_leader' THEN 1 WHEN 'senior_practitioner' THEN 2 ELSE 3 END, id
     LIMIT 1`, [roomId]);
  return rows[0] || null;
}

/**
 * For one date: work out each room's surplus and, where it exceeds the threshold AND
 * booking coverage is good enough to trust the number, upsert an offratio_log row.
 *
 * Returns a report of what was written, what was under threshold, and what was
 * SKIPPED for poor data — the skips are the honest part and must not be swallowed.
 * Never updates a row whose account has already been written.
 */
async function logSurplusDay(db, dateStr, opts) {
  const options = opts || {};
  const check = await ratioCheck(db, dateStr);
  if (check.weekend) return { date: dateStr, weekend: true, created: [], below_threshold: [], skipped: [] };
  // A closed day has no children by definition, so every rostered minute would read as
  // off-ratio surplus. Nothing to account for.
  if (check.closed) return { date: dateStr, closed: true, closure: check.closure,
                             created: [], below_threshold: [], skipped: [] };

  const threshold = options.thresholdMinutes != null
    ? options.thresholdMinutes
    : await getSetting(db, 'offratio_min_minutes', DEFAULT_MIN_SURPLUS_MINUTES);
  const minCoverage = options.minCoverage != null
    ? options.minCoverage
    : await getSetting(db, 'offratio_min_booking_coverage', DEFAULT_MIN_BOOKING_COVERAGE);

  const created = [], belowThreshold = [], skipped = [];

  for (const room of check.rooms) {
    if (room.children_booked_today === 0 && room.staff_rostered === 0) continue;   // room not in use

    if (room.booking_coverage != null && room.booking_coverage < minCoverage) {
      skipped.push({
        room_id: room.room_id, room_name: room.room_name,
        surplus_minutes: room.surplus_minutes,
        reason: 'low_booking_coverage',
        detail: `Only ${Math.round((room.booking_coverage || 0) * 100)}% of ${room.room_name}'s active children `
          + `have an entry in the booked register (need ${Math.round(minCoverage * 100)}%). The surplus figure `
          + `would be measuring a gap in the register, not real off-ratio time, so no account has been requested.`,
      });
      continue;
    }
    if (room.surplus_minutes < threshold) {
      belowThreshold.push({ room_id: room.room_id, room_name: room.room_name,
                            surplus_minutes: room.surplus_minutes, threshold });
      continue;
    }

    const leader = await resolveRoomLeader(db, room.room_id);
    const detail = {
      threshold_minutes: threshold,
      required_minutes: room.required_minutes,
      staffed_minutes: room.staffed_minutes,
      deficit_minutes: room.deficit_minutes,
      total_break_mins: room.total_break_mins,
      booking_coverage: room.booking_coverage,
      // b546 — matches the ratioCheck response: deducted for the shifts that record a
      // break_start, counted all day for the ones that only record a length.
      breaks_modelled: 'partial',
      breaks_with_a_start: room.breaks_with_a_start,
      breaks_without_a_start: room.breaks_without_a_start,
      slots: room.slots.filter(s => s.status === 'over')
        .map(s => ({ slot: s.slot, children: s.children, staff: s.staff, required: s.required, delta: s.delta })),
    };

    // Never clobber an account that has already been written.
    const { rows } = await db.query(`
      INSERT INTO offratio_log (date, room_id, room_leader_id, surplus_minutes, detail)
      VALUES ($1::date, $2, $3, $4, $5::jsonb)
      ON CONFLICT (date, room_id) DO UPDATE
         SET surplus_minutes = EXCLUDED.surplus_minutes,
             room_leader_id  = COALESCE(offratio_log.room_leader_id, EXCLUDED.room_leader_id),
             detail          = EXCLUDED.detail
       WHERE offratio_log.account IS NULL
      RETURNING id, room_leader_id, (xmax = 0) AS inserted`, 
      [dateStr, room.room_id, leader ? leader.id : null, room.surplus_minutes, JSON.stringify(detail)]);

    if (!rows.length) {   // an account already exists for that room-day — leave it alone
      belowThreshold.push({ room_id: room.room_id, room_name: room.room_name,
                            surplus_minutes: room.surplus_minutes, note: 'already accounted for' });
      continue;
    }
    created.push({
      id: rows[0].id, room_id: room.room_id, room_name: room.room_name,
      room_leader_id: rows[0].room_leader_id,
      room_leader: leader ? `${leader.first_name} ${leader.last_name}` : null,
      surplus_minutes: room.surplus_minutes,
      surplus_human: humanMinutes(room.surplus_minutes),
      inserted: rows[0].inserted,
    });
  }

  return { date: dateStr, weekend: false, threshold, min_coverage: minCoverage,
           created, below_threshold: belowThreshold, skipped };
}

/** Weekday name used in the prompt shown to the room leader ("Monday - Pre-school - 9h 00m off ratio"). */
function weekdayName(dateStr) {
  return new Date(dateStr + 'T00:00:00').toLocaleDateString('en-GB', { weekday: 'long' });
}
function promptLine(dateStr, roomName, surplusMinutes) {
  return `${weekdayName(dateStr)} — ${roomName} — ${humanMinutes(surplusMinutes)} off ratio`;
}

/** Off-ratio minutes attributable to one member of staff over a window (b183 page). */
async function staffOffRatioMinutes(db, staffId, fromDate, toDate) {
  const { rows } = await db.query(`
    SELECT rs.shift_date, rs.room_id
      FROM rota_shifts rs
     WHERE rs.staff_id = $1
       AND rs.shift_date BETWEEN $2::date AND $3::date
       AND COALESCE(rs.is_absent, false) = false
       AND COALESCE(rs.is_meeting, false) = false
       AND COALESCE(rs.is_open, false) = false
       AND rs.room_id IS NOT NULL`, [staffId, fromDate, toDate]);
  if (!rows.length) return { staff_id: staffId, days: [], total_minutes: 0, total_human: humanMinutes(0) };

  // Share the room-day's surplus equally between the ratio-counting staff rostered in
  // that room that day. It is a share, not a measurement of that individual — the room
  // was over ratio, not the person — and the payload says so.
  const days = [];
  let total = 0;
  for (const r of rows) {
    const d = ymd(r.shift_date);
    const { rows: logRows } = await db.query(
      'SELECT surplus_minutes, account FROM offratio_log WHERE date = $1::date AND room_id = $2', [d, r.room_id]);
    if (!logRows.length || !logRows[0].surplus_minutes) continue;
    const peers = await shiftsForDay(db, d);
    const n = peers.filter(p => Number(p.room_id) === Number(r.room_id) && p.counts_on_ratio).length || 1;
    const share = Math.round(logRows[0].surplus_minutes / n);
    total += share;
    days.push({ date: d, room_id: r.room_id, room_surplus_minutes: logRows[0].surplus_minutes,
                staff_share_minutes: share, shared_between: n, accounted: !!logRows[0].account });
  }
  return {
    staff_id: staffId, from: fromDate, to: toDate,
    days, total_minutes: total, total_human: humanMinutes(total),
    basis: 'Equal share of the room-day surplus between the ratio-counting staff rostered in that room. '
         + 'It describes the ROOM being over ratio, not an individual choosing to step out.',
  };
}

module.exports = {
  SLOT_MINUTES, DAY_START_MIN, DAY_END_MIN,
  DEFAULT_MIN_SURPLUS_MINUTES, DEFAULT_MIN_BOOKING_COVERAGE,
  countsOnRatio, ratioLevelOf, humanMinutes, weekdayName, promptLine, slots, getSetting,
  childrenForDay, childrenOffOn, expectedForDay, staffCoverOn, shiftsForDay, ratioCheck,
  resolveRoomLeader, logSurplusDay, staffOffRatioMinutes,
};
