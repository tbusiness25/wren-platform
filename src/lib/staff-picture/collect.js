'use strict';
const S = require('../rota-statutory');
const ratioEngine = require('../../services/ratio-engine');
const RD = require('../rota-data');
const { countsOnRatio } = require('../ratio-eligibility');
const closures = require('../closures');
const SP = require('../staff-patterns');
const { areaForPath } = require('../staff-activity-areas');

const DAY = 86400000;
const CHILD_DATA_FROM = '2026-11-01';   // room_headcounts / sign-in data before November is not trusted (6 Nov staffing report)
const ymd = d => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const addDays = (s, n) => ymd(new Date(Date.parse(s + 'T00:00:00Z') + n * DAY));
const isoDow = s => { const d = new Date(s + 'T00:00:00Z').getUTCDay(); return d === 0 ? 7 : d; };
const LMIN = col => `(EXTRACT(HOUR FROM (${col}) AT TIME ZONE 'Europe/London')::int * 60 + EXTRACT(MINUTE FROM (${col}) AT TIME ZONE 'Europe/London')::int)`;
const LDATE = col => `((${col}) AT TIME ZONE 'Europe/London')::date::text`;
const slotOf = min => (min == null || min < S.DAY_START || min >= S.DAY_END) ? null : Math.floor((min - S.DAY_START) / S.SLOT);
const r1 = x => Math.round(x * 10) / 10;
const r2 = x => Math.round(x * 100) / 100;

async function safe(db, sql, params) {
  try { return { rows: (await db.query(sql, params)).rows }; } catch (e) { return { rows: [], error: e.message }; }
}
function src(name, tables, res, note) {
  return { name, tables, rows: res && res.rows ? res.rows.length : 0, error: res && res.error ? res.error : undefined, note: note || undefined };
}

/** The range and the open days in it. Default: the last four full Monday–Friday weeks before `today`. */
async function rangeFor(db, opts = {}) {
  const today = opts.today || new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  let to = opts.to, from = opts.from;
  if (!to) { to = addDays(today, -1); while (isoDow(to) !== 5) to = addDays(to, -1); }
  if (!from) from = addDays(to, -(7 * (opts.weeks || 4)) + 3);   // a Monday
  const closed = await closures.loadClosures(db, from, to);
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (isoDow(d) <= 5 && !closed.has(d)) days.push(d);
  return { today, from, to, days, closedDays: [...closed.keys()].filter(d => d >= from && d <= to && isoDow(d) <= 5) };
}

// ── 1. Who works here: staff, contracts, rates, levels ───────────────────────────────────────────
async function collectStaff(db, R, scope) {
  const staff = await RD.loadStaff(db);
  const ids = scope.staff_ids && scope.staff_ids.length ? new Set(scope.staff_ids.map(Number)) : null;
  const list = staff.filter(s => !ids || ids.has(s.id));
  const contracts = await safe(db, `
    SELECT DISTINCT ON (staff_id) staff_id, contracted_hours::float AS hours, annual_salary_pennies, pay_rate_type, pay_rate_pennies, employment_type
      FROM staff_contracts WHERE staff_id = ANY($1::int[]) AND start_date <= $2::date AND (end_date IS NULL OR end_date >= $3::date)
     ORDER BY staff_id, start_date DESC`, [list.map(s => s.id), R.to, R.from]);
  const extra = await safe(db, `SELECT id, annual_salary::float AS salary, is_first_aider FROM staff WHERE id = ANY($1::int[])`, [list.map(s => s.id)]);
  const appr = await safe(db, `
    SELECT staff_id, level, status, expected_end_date::text AS ends FROM apprenticeships
     WHERE staff_id = ANY($1::int[]) AND COALESCE(status, 'active') NOT IN ('withdrawn', 'completed', 'cancelled')`, [list.map(s => s.id)]);
  const cBy = new Map(contracts.rows.map(r => [r.staff_id, r])), xBy = new Map(extra.rows.map(r => [r.id, r]));
  const aBy = new Map(appr.rows.map(r => [r.staff_id, r]));
  const out = list.map(s => {
    const c = cBy.get(s.id) || {}, x = xBy.get(s.id) || {};
    const hours = c.hours != null ? Number(c.hours) : s.contracted_hours != null ? Number(s.contracted_hours) : s.hours_per_week != null ? Number(s.hours_per_week) : null;
    let rate = parseFloat(s.hourly_rate), rateFrom = 'staff.hourly_rate';
    if (!Number.isFinite(rate) && c.pay_rate_type === 'hourly' && c.pay_rate_pennies) { rate = c.pay_rate_pennies / 100; rateFrom = 'contract hourly rate'; }
    const salary = c.annual_salary_pennies ? c.annual_salary_pennies / 100 : x.salary;
    if (!Number.isFinite(rate) && salary && hours) { rate = salary / 52 / hours; rateFrom = 'salary ÷ 52 ÷ contracted hours'; }
    const a = aBy.get(s.id);
    return {
      id: s.id, name: RD.nameOf(s), role: s.role, home_room: s.room_id, counts: countsOnRatio(s), level: RD.levelOf(s),
      apprentice: s.role === 'apprentice' || !!a, apprenticeship: a ? { level: a.level, ends: a.ends } : null,
      contracted_hours: hours, rate: Number.isFinite(rate) ? r2(rate) : null, rate_from: Number.isFinite(rate) ? rateFrom : null,
      first_aider_flag: !!x.is_first_aider,
    };
  });
  const pfa = await RD.firstAid(db);
  return { staff: out, pfa, source: [src('staff', ['staff', 'staff_contracts', 'apprenticeships'], { rows: out }), src('first_aid', ['mandatory_training'], { rows: [...pfa.until.keys()] })] };
}

// ── 2. Who is MEANT to be there: rota, else working pattern (the contract's days) ─────────────────
async function collectRoster(db, R, staffIds) {
  const rota = await safe(db, `
    SELECT staff_id, shift_date::text AS d, room_id, ${'EXTRACT(HOUR FROM planned_start)::int*60+EXTRACT(MINUTE FROM planned_start)::int'} AS s,
           EXTRACT(HOUR FROM planned_end)::int*60+EXTRACT(MINUTE FROM planned_end)::int AS e,
           CASE WHEN break_start IS NULL THEN NULL ELSE EXTRACT(HOUR FROM break_start)::int*60+EXTRACT(MINUTE FROM break_start)::int END AS bs,
           COALESCE(break_mins, 0) AS bm, covers
      FROM rota_shifts
     WHERE staff_id = ANY($1::int[]) AND shift_date BETWEEN $2::date AND $3::date AND planned_start IS NOT NULL
       AND NOT COALESCE(is_absent, false) AND NOT COALESCE(is_open, false) AND NOT COALESCE(is_meeting, false)`, [staffIds, R.from, R.to]);
  const pat = await safe(db, `
    SELECT staff_id, day_of_week, EXTRACT(HOUR FROM shift_start)::int*60+EXTRACT(MINUTE FROM shift_start)::int AS s,
           EXTRACT(HOUR FROM shift_end)::int*60+EXTRACT(MINUTE FROM shift_end)::int AS e, COALESCE(is_off,false) AS off,
           COALESCE(lunch_break_minutes, 0) AS bm, effective_from::text AS f, effective_to::text AS t, room::text AS room,
           CASE WHEN break_start IS NULL THEN NULL ELSE EXTRACT(HOUR FROM break_start)::int*60+EXTRACT(MINUTE FROM break_start)::int END AS bs
      FROM staff_work_patterns WHERE staff_id = ANY($1::int[])`, [staffIds]);
  const rooms = await RD.loadRooms(db);
  const byKey = new Map();
  for (const r of rota.rows) {
    const k = `${r.staff_id}|${r.d}`;
    const x = byKey.get(k);
    if (!x) byKey.set(k, { staff_id: r.staff_id, d: r.d, room: r.room_id, start: r.s, end: r.e, breakStart: r.bs, breakMins: Number(r.bm) || 0, covers: RD.coversIn(r.covers), from: 'rota' });
    else { x.start = Math.min(x.start, r.s); x.end = Math.max(x.end, r.e); }
  }
  let fromPattern = 0;
  for (const d of R.days) for (const id of staffIds) {
    const k = `${id}|${d}`;
    if (byKey.has(k)) continue;
    const p = pat.rows.find(x => x.staff_id === id && x.day_of_week === isoDow(d) - 1 && (!x.f || x.f <= d) && (!x.t || x.t >= d));
    if (p && !p.off && p.s != null) { byKey.set(k, { staff_id: id, d, room: p.room ? (/^\d+$/.test(p.room) ? Number(p.room) : RD.roomIdFromText(p.room, rooms)) : null, start: p.s, end: p.e, breakStart: p.bs, breakMins: Number(p.bm) || 0, covers: [], from: 'pattern' }); fromPattern++; }
  }
  return { byKey, source: [src('rota', ['rota_shifts'], rota), src('working_patterns', ['staff_work_patterns'], pat, `${fromPattern} staff-days had no rota row and came from the working pattern`)] };
}

// ── 3. Who WAS there: clock-ins (fob, gate, tablet) and room taps ────────────────────────────────
async function collectClock(db, R, staffIds) {
  const shifts = await safe(db, `
    SELECT staff_id, shift_date::text AS d, ${LMIN('MIN(clock_in_time)')} AS cin, ${LMIN('MAX(clock_out_time)')} AS cout,
           SUM(COALESCE(worked_minutes, total_minutes))::int AS worked, SUM(COALESCE(break_minutes, 0))::int AS brk
      FROM staff_shifts WHERE staff_id = ANY($1::int[]) AND shift_date BETWEEN $2::date AND $3::date AND clock_in_time IS NOT NULL
     GROUP BY staff_id, shift_date`, [staffIds, R.from, R.to]);
  const methods = await safe(db, `
    SELECT COALESCE(method, source, 'unknown') AS method, COUNT(*)::int AS n FROM staff_clock_events
     WHERE staff_id = ANY($1::int[]) AND event_time >= $2::date AND event_time < $3::date + 1 GROUP BY 1`, [staffIds, R.from, R.to]);
  const taps = await safe(db, `
    SELECT staff_id, day::text AS d, room_id, ${LMIN('entered_at')} AS a, ${LMIN('COALESCE(left_at, entered_at + interval \'10 hours\')')} AS b
      FROM staff_room_presence WHERE staff_id = ANY($1::int[]) AND day BETWEEN $2::date AND $3::date`, [staffIds, R.from, R.to]);
  const byKey = new Map(shifts.rows.map(r => [`${r.staff_id}|${r.d}`, r]));
  const tapsBy = new Map();
  taps.rows.forEach(t => { const k = `${t.staff_id}|${t.d}`; if (!tapsBy.has(k)) tapsBy.set(k, []); tapsBy.get(k).push(t); });
  return { byKey, tapsBy, methods: methods.rows, source: [src('clock_ins', ['staff_shifts', 'staff_clock_events'], shifts), src('room_taps', ['staff_room_presence'], taps, taps.rows.length ? null : 'no room fob taps in the range; the room comes from the rota, else the person\'s home room')] };
}

// ── 4. Children present: sign-in and sign-out times (the register) from November 2026 ─────────────
async function collectChildren(db, R, scope) {
  const childIds = scope.child_ids && scope.child_ids.length ? scope.child_ids.map(Number) : null;
  const from = R.from < CHILD_DATA_FROM ? CHILD_DATA_FROM : R.from;
  const res = await safe(db, `
    SELECT a.date::text AS d, c.room_id AS room, c.date_of_birth::text AS dob,
           CASE WHEN a.sign_in_time IS NULL THEN NULL ELSE ${LMIN('a.sign_in_time')} END AS a,
           CASE WHEN a.sign_out_time IS NULL THEN NULL ELSE ${LMIN('a.sign_out_time')} END AS b,
           b.st, b.ft
      FROM attendance a JOIN children c ON c.id = a.child_id
      LEFT JOIN LATERAL (SELECT EXTRACT(HOUR FROM start_time)::int*60+EXTRACT(MINUTE FROM start_time)::int AS st,
                                EXTRACT(HOUR FROM finish_time)::int*60+EXTRACT(MINUTE FROM finish_time)::int AS ft
                           FROM child_bookings b WHERE b.child_id = a.child_id AND b.is_active AND a.date BETWEEN b.start_date AND COALESCE(b.end_date, DATE '2100-01-01')
                          ORDER BY b.start_date DESC LIMIT 1) b ON true
     WHERE a.date BETWEEN $1::date AND $2::date AND NOT COALESCE(a.absent, false) AND c.date_of_birth IS NOT NULL
       AND COALESCE(c.is_demo, false) = false ${childIds ? 'AND c.id = ANY($3::int[])' : ''}`,
    childIds ? [from, R.to, childIds] : [from, R.to]);
  const byDay = new Map();
  let timed = 0, untimed = 0, noRoom = 0;
  for (const r of res.rows) {
    if (r.room == null) { noRoom++; continue; }
    let start = r.a, end = r.b;
    if (start == null) { start = r.st != null ? r.st : S.DAY_START; untimed++; } else timed++;
    if (end == null) end = r.ft != null ? r.ft : S.DAY_END;
    if (end <= start) end = Math.min(S.DAY_END, start + 30);
    if (!byDay.has(r.d)) byDay.set(r.d, []);
    byDay.get(r.d).push({ room: r.room, band: ratioEngine.ageBandOn(r.dob, r.d), start, end });
  }
  const note = `${timed} attendances with a sign-in time, ${untimed} without (booking times or 08:00–18:00 used); ${noRoom} with no room left out.` +
    (R.from < CHILD_DATA_FROM ? ` Days before ${CHILD_DATA_FROM} are not counted: the register is not trusted before November 2026.` : '');
  return { byDay, timed, untimed, source: [src('children_present', ['attendance', 'children', 'child_bookings'], res, note)] };
}

// ── 5. What the law needs + who was on the floor: the half-hour grid (rota-statutory) ─────────────
/**
 * grid: one cell per open day × room × half hour:
 *   { d, room, i, children, bands, required, rostered:[ids], floor:[ids], surplus, short, qual, pfa, levels }
 * `floor` = people who counted on ratio, clocked in, not at lunch, in that room. Lunch: the rota's timed
 * break, else an untimed break placed by clock-in order across 11:30–14:00 (labelled an assumption).
 */
async function buildGrid(db, R, ctx) {
  const ratios = S.effectiveRatios(await ratioEngine.getRatios(db));
  const rooms = ctx.rooms;
  const staffBy = new Map(ctx.staff.map(s => [s.id, s]));
  const cells = [];
  let untimedLunches = 0, noRoomSlots = 0, daysWithoutChildren = 0;
  for (const d of R.days) {
    const kids = ctx.children.byDay.get(d) || [];
    if (!kids.length) daysWithoutChildren++;
    // place people
    const people = [];
    for (const s of ctx.staff) {
      const ros = ctx.roster.byKey.get(`${s.id}|${d}`);
      const clk = ctx.clock.byKey.get(`${s.id}|${d}`);
      if (!ros && !clk) continue;
      const room = (ros && ros.room) || s.home_room || null;
      people.push({ s, ros, clk, room, taps: ctx.clock.tapsBy.get(`${s.id}|${d}`) || [] });
    }
    // untimed lunches, spread by clock-in order
    const lunchAt = new Map();
    const untimed = people.filter(p => p.clk && !(p.ros && p.ros.breakStart != null) && ((p.ros && p.ros.breakMins) || p.clk.brk || 30) >= 20)
      .sort((a, b) => (a.clk.cin || 0) - (b.clk.cin || 0));
    untimed.forEach((p, k) => { lunchAt.set(p.s.id, 11 * 60 + 30 + (k % 6) * 30); untimedLunches++; });
    for (let i = 0; i < S.SLOTS; i++) {
      const t0 = S.slotStart(i), t1 = t0 + S.SLOT;
      const on = (a, b) => a != null && b != null && a < t1 && b > t0;
      const atLunch = p => {
        if (p.ros && p.ros.breakStart != null && p.ros.breakMins) return on(p.ros.breakStart, p.ros.breakStart + p.ros.breakMins);
        const l = lunchAt.get(p.s.id); return l != null && on(l, l + Math.max(30, (p.ros && p.ros.breakMins) || p.clk.brk || 30));
      };
      const roomAt = p => {
        const tap = p.taps.find(t => on(t.a, t.b)); if (tap) return tap.room_id;
        const c = p.ros && p.ros.covers.find(c => on(c.from, c.to)); if (c) return c.room;
        return p.room;
      };
      const onSite = people.filter(p => p.clk && on(p.clk.cin, p.clk.cout == null ? S.DAY_END : p.clk.cout) && !atLunch(p));
      const pfaOk = onSite.length ? S.firstAidState(onSite.map(p => ({ pfa: !!(ctx.pfa.until.get(p.s.id) >= d) || p.s.first_aider_flag })), ctx.pfa.held || ctx.staff.some(s => s.first_aider_flag)).state : 'n/a';
      for (const room of rooms) {
        const counts = { under2: 0, two: 0, threePlus: 0 };
        kids.forEach(k => { if (k.room === room.id && on(k.start, k.end)) counts[k.band]++; });
        const total = counts.under2 + counts.two + counts.threePlus;
        const floorP = onSite.filter(p => p.s.counts && roomAt(p) === room.id);
        const rostered = people.filter(p => p.ros && on(p.ros.start, p.ros.end) && (p.ros.room || p.s.home_room) === room.id && p.s.counts).map(p => p.s.id);
        const required = total ? S.requiredFor(counts, ratios, false) : 0;
        const qual = total ? S.qualificationState(counts, floorP.map(p => ({ level: p.s.level }))).state : 'n/a';
        const lv = { l3: 0, l2: 0, unq: 0, unknown: 0, appr: 0 };
        floorP.forEach(p => { const L = p.s.level; if (L == null) lv.unknown++; else if (L >= 3) lv.l3++; else if (L >= 2) lv.l2++; else lv.unq++; if (p.s.apprentice) lv.appr++; });
        cells.push({ d, room: room.id, i, t: S.hhmm(t0), children: total, bands: counts, required, rostered, floor: floorP.map(p => p.s.id),
          surplus: total ? Math.max(0, floorP.length - required) : floorP.length, short: total ? Math.max(0, required - floorP.length) : 0,
          noChildrenData: !kids.length, qual, pfa: pfaOk, levels: lv, capacity: room.capacity || null });
      }
      noRoomSlots += onSite.filter(p => p.s.counts && roomAt(p) == null).length;
    }
  }
  return { cells, ratios, notes: { untimedLunches, noRoomSlots, daysWithoutChildren }, source: [src('statutory_need', ['rota-statutory (code)', 'settings.ratios'], { rows: cells },
    `${untimedLunches} lunches had no time on the rota and were placed between 11:30 and 14:00 by clock-in order (an assumption). ${daysWithoutChildren} open days had no children's register, so their need is not known.`)] };
}

// ── 6. Off-ratio time: adult-hours above the statutory need, and whose they were ───────────────────
function offRatio(grid) {
  const perPerson = new Map();   // id → { off_h, on_h, slots_off:[key] }
  const perRoomSlot = new Map(); // `${room}|${i}` → { surplus_h, short_h, n }
  for (const c of grid.cells) {
    if (c.noChildrenData) continue;
    const k = `${c.room}|${c.i}`;
    const rs = perRoomSlot.get(k) || { room: c.room, i: c.i, t: c.t, surplus_h: 0, short_h: 0, days: 0, children: 0, floor: 0, required: 0 };
    rs.surplus_h += c.surplus * 0.5; rs.short_h += c.short * 0.5; rs.days++; rs.children += c.children; rs.floor += c.floor.length; rs.required += c.required;
    perRoomSlot.set(k, rs);
    const n = c.floor.length; if (!n) continue;
    const share = c.surplus / n;
    for (const id of c.floor) {
      const p = perPerson.get(id) || { id, off_h: 0, on_h: 0, offSlots: new Set(), onSlots: new Set() };
      p.off_h += share * 0.5; p.on_h += (1 - share) * 0.5;
      (share > 0 ? p.offSlots : p.onSlots).add(`${c.d}|${c.i}`);
      perPerson.set(id, p);
    }
  }
  return { perPerson, perRoomSlot };
}

// ── 7. What happened: tablet and app activity, and the records people saved ──────────────────────
async function collectActivity(db, R, staffIds) {
  const q = (name, tables, sql) => safe(db, sql, [staffIds, R.from, R.to]).then(res => ({ name, tables, res }));
  const parts = await Promise.all([
    q('app_use', ['audit_log (entity ui: page views, clicks, heartbeats)'], `
      SELECT actor_id AS staff_id, ${LDATE('occurred_at')} AS d, ${LMIN('occurred_at')} AS m, COALESCE(meta->>'page', '') AS page
        FROM audit_log WHERE entity_type = 'ui' AND action IN ('page_view', 'click', 'heartbeat') AND actor_id = ANY($1::int[])
         AND occurred_at >= $2::date AND occurred_at < $3::date + 1`),
    q('records_saved', ['audit_log (create/update)'], `
      SELECT actor_id AS staff_id, ${LDATE('occurred_at')} AS d, ${LMIN('occurred_at')} AS m FROM audit_log
       WHERE action IN ('create', 'update') AND actor_id = ANY($1::int[]) AND COALESCE(actor_type, '') NOT IN ('parent', 'anonymous')
         AND occurred_at >= $2::date AND occurred_at < $3::date + 1`),
    q('observations', ['observations'], `SELECT staff_id, ${LDATE('created_at')} AS d, ${LMIN('created_at')} AS m FROM observations
       WHERE staff_id = ANY($1::int[]) AND deleted_at IS NULL AND created_at >= $2::date AND created_at < $3::date + 1`),
    q('diary', ['diary_entries', 'daily_diary'], `SELECT staff_id, ${LDATE('created_at')} AS d, ${LMIN('created_at')} AS m FROM diary_entries
       WHERE staff_id = ANY($1::int[]) AND deleted_at IS NULL AND created_at >= $2::date AND created_at < $3::date + 1
      UNION ALL SELECT staff_id, ${LDATE('created_at')}, ${LMIN('created_at')} FROM daily_diary WHERE staff_id = ANY($1::int[]) AND created_at >= $2::date AND created_at < $3::date + 1`),
    q('sleep_checks', ['sleep_checks'], `SELECT staff_id, ${LDATE('COALESCE(checked_at, check_time)')} AS d, ${LMIN('COALESCE(checked_at, check_time)')} AS m FROM sleep_checks
       WHERE staff_id = ANY($1::int[]) AND COALESCE(checked_at, check_time) >= $2::date AND COALESCE(checked_at, check_time) < $3::date + 1`),
    q('planning', ['weekly_plans'], `SELECT COALESCE(created_by, staff_id) AS staff_id, ${LDATE('created_at')} AS d, ${LMIN('created_at')} AS m FROM weekly_plans
       WHERE COALESCE(created_by, staff_id) = ANY($1::int[]) AND created_at >= $2::date AND created_at < $3::date + 1`),
    q('training', ['course_attempts'], `SELECT staff_id, ${LDATE('started_at::timestamptz')} AS d, ${LMIN('started_at::timestamptz')} AS m FROM course_attempts
       WHERE staff_id = ANY($1::int[]) AND started_at >= $2::date AND started_at < $3::date + 1`),
    q('assessments', ['framework_tracker'], `SELECT assessed_by AS staff_id, ${LDATE('assessed_at')} AS d, ${LMIN('assessed_at')} AS m FROM framework_tracker
       WHERE assessed_by = ANY($1::int[]) AND assessed_at >= $2::date AND assessed_at < $3::date + 1`),
    q('kitchen_checks', ['kitchen_sfbb_log'], `SELECT recorded_by_id AS staff_id, ${LDATE('recorded_at')} AS d, ${LMIN('recorded_at')} AS m FROM kitchen_sfbb_log
       WHERE recorded_by_id = ANY($1::int[]) AND recorded_at >= $2::date AND recorded_at < $3::date + 1`),
    q('notices_read', ['staff_noticeboard_reads'], `SELECT staff_id, ${LDATE('read_at')} AS d, ${LMIN('read_at')} AS m FROM staff_noticeboard_reads
       WHERE staff_id = ANY($1::int[]) AND read_at >= $2::date AND read_at < $3::date + 1`),
    q('messages_sent', ['messages'], `SELECT sender_id AS staff_id, ${LDATE('created_at')} AS d, ${LMIN('created_at')} AS m FROM messages
       WHERE sender_type = 'staff' AND sender_id = ANY($1::int[]) AND created_at >= $2::date AND created_at < $3::date + 1`),
  ]);
  const events = [];   // { staff_id, d, i, kind, area? }
  const appMinutes = new Map();   // `${id}|${d}|${i}` → Set(minute)
  for (const p of parts) for (const r of p.res.rows) {
    const i = slotOf(r.m); if (i == null || r.staff_id == null) continue;
    if (p.name === 'app_use') {
      const k = `${r.staff_id}|${r.d}|${i}`;
      if (!appMinutes.has(k)) appMinutes.set(k, { mins: new Set(), areas: {} });
      const x = appMinutes.get(k); x.mins.add(r.m); const a = areaForPath(r.page); x.areas[a] = (x.areas[a] || 0) + 1;
    } else events.push({ staff_id: r.staff_id, d: r.d, i, kind: p.name });
  }
  const missing = ['cleaning checks (kitchen_cleaning_log holds a name as text, not a staff id)', 'messages read by staff (no staff read time is stored for parent messages)', 'CPD course time beyond start times (course_attempts has no duration)'];
  const countAt = new Map();   // `${id}|${d}|${i}` → records saved in that half hour
  events.forEach(e => { const k = `${e.staff_id}|${e.d}|${e.i}`; countAt.set(k, (countAt.get(k) || 0) + 1); });
  const byStaff = new Map(); events.forEach(e => { if (!byStaff.has(e.staff_id)) byStaff.set(e.staff_id, []); byStaff.get(e.staff_id).push(e); });
  return { events, countAt, byStaff, appMinutes, kinds: parts.filter(p => p.name !== 'app_use').map(p => p.name),
    source: parts.map(p => src(p.name, p.tables, p.res)), missing };
}

// ── 8. Observations and key-group progress (anonymous per key person) ─────────────────────────────
async function collectObservations(db, R, staffIds, scope) {
  const childIds = scope.child_ids && scope.child_ids.length ? scope.child_ids.map(Number) : null;
  const months = Math.max(1, (Date.parse(R.to) - Date.parse(R.from)) / DAY / 30.4);
  const groups = await safe(db, `
    SELECT c.key_person_id AS staff_id, COUNT(*)::int AS key_children,
           COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM observations o WHERE o.child_id = c.id AND o.deleted_at IS NULL AND o.created_at >= $2::date AND o.created_at < $3::date + 1))::int AS with_obs,
           (SELECT COUNT(*) FROM observations o JOIN children c2 ON c2.id = o.child_id WHERE c2.key_person_id = c.key_person_id AND o.deleted_at IS NULL
              AND o.created_at >= $2::date AND o.created_at < $3::date + 1 ${childIds ? 'AND c2.id = ANY($4::int[])' : ''})::int AS obs_on_group
      FROM children c
     WHERE c.key_person_id = ANY($1::int[]) AND COALESCE(c.is_active, true) AND COALESCE(c.is_demo, false) = false
       AND (c.leave_date IS NULL OR c.leave_date >= $2::date) ${childIds ? 'AND c.id = ANY($4::int[])' : ''}
     GROUP BY c.key_person_id`, childIds ? [staffIds, R.from, R.to, childIds] : [staffIds, R.from, R.to]);
  const written = await safe(db, `
    SELECT staff_id, COUNT(*)::int AS n,
           ROUND(AVG(length(COALESCE(observation_text, ''))))::int AS avg_len,
           ROUND(100 * AVG(CASE WHEN COALESCE(next_steps, '') <> '' THEN 1 ELSE 0 END))::int AS pct_next_steps,
           ROUND(100 * AVG(CASE WHEN COALESCE(array_length(linked_framework_ids, 1), 0) > 0 THEN 1 ELSE 0 END))::int AS pct_linked,
           ROUND(100 * AVG(CASE WHEN COALESCE(array_length(photo_urls, 1), 0) > 0 THEN 1 ELSE 0 END))::int AS pct_photo,
           COUNT(*) FILTER (WHERE review_status = 'returned')::int AS returned
      FROM observations WHERE staff_id = ANY($1::int[]) AND deleted_at IS NULL AND created_at >= $2::date AND created_at < $3::date + 1
     GROUP BY staff_id`, [staffIds, R.from, R.to]);
  const hours = await safe(db, `
    SELECT EXTRACT(HOUR FROM created_at AT TIME ZONE 'Europe/London')::int AS h, COUNT(*)::int AS n FROM observations
     WHERE staff_id = ANY($1::int[]) AND deleted_at IS NULL AND created_at >= $2::date AND created_at < $3::date + 1 GROUP BY 1 ORDER BY 1`, [staffIds, R.from, R.to]);
  const progress = await safe(db, `
    SELECT c.key_person_id AS staff_id, COUNT(DISTINCT f.child_id)::int AS children_assessed,
           COUNT(*) FILTER (WHERE f.status IN ('secure', 'achieved'))::int AS secure,
           COUNT(*) FILTER (WHERE f.status IN ('developing', 'emerging', 'observed'))::int AS developing,
           COUNT(*) FILTER (WHERE f.status = 'not_yet')::int AS not_yet
      FROM framework_tracker f JOIN children c ON c.id = f.child_id
     WHERE c.key_person_id = ANY($1::int[]) AND f.updated_at >= $2::date AND f.updated_at < $3::date + 1 ${childIds ? 'AND c.id = ANY($4::int[])' : ''}
     GROUP BY c.key_person_id`, childIds ? [staffIds, R.from, R.to, childIds] : [staffIds, R.from, R.to]);
  const gBy = new Map(groups.rows.map(r => [r.staff_id, r])), wBy = new Map(written.rows.map(r => [r.staff_id, r])), pBy = new Map(progress.rows.map(r => [r.staff_id, r]));
  const per = staffIds.map(id => {
    const g = gBy.get(id), w = wBy.get(id), p = pBy.get(id);
    return {
      staff_id: id, key_children: g ? g.key_children : 0, key_children_with_obs: g ? g.with_obs : 0,
      obs_per_key_child_per_month: g && g.key_children ? r1(g.obs_on_group / g.key_children / months) : null,
      written: w ? w.n : 0, avg_length: w ? w.avg_len : null, pct_next_steps: w ? w.pct_next_steps : null, pct_linked: w ? w.pct_linked : null,
      pct_photo: w ? w.pct_photo : null, returned: w ? w.returned : 0,
      progress: p ? { children_assessed: p.children_assessed, secure: p.secure, developing: p.developing, not_yet: p.not_yet,
        pct_secure: (p.secure + p.developing + p.not_yet) ? Math.round(100 * p.secure / (p.secure + p.developing + p.not_yet)) : null } : null,
    };
  });
  return { per, byHour: hours.rows, months: r1(months), source: [src('key_groups', ['children (key person, counts only)', 'observations'], groups), src('observation_quality', ['observations'], written), src('progress', ['framework_tracker'], progress)] };
}

// ── 9. Absence: b754's patterns (never a second copy) + days and their cost in this range ─────────
async function collectAbsence(db, R, staffIds, staffBy) {
  const patterns = await SP.analyse(db, { today: addDays(R.to, 1), staffIds });
  const res = await safe(db, `
    SELECT 'hr_absences' AS src, a.id, a.staff_id, GREATEST(a.start_date, $2::date)::text AS sd, LEAST(a.end_date, $3::date)::text AS ed, a.absence_type AS typ,
           (COALESCE(a.reason, '') ~* $4) AS kw, (p.absence_id IS NOT NULL) AS marked
      FROM hr_absences a LEFT JOIN staff_absence_protected p ON p.source = 'hr_absences' AND p.absence_id = a.id AND p.cleared_at IS NULL
     WHERE a.staff_id = ANY($1::int[]) AND a.end_date >= $2::date AND a.start_date <= $3::date
    UNION ALL
    SELECT 'absence_requests', r.id, r.staff_id, GREATEST(r.start_date, $2::date)::text, LEAST(COALESCE(r.end_date, r.start_date), $3::date)::text,
           COALESCE(NULLIF(r.absence_type, ''), r.request_type), ((COALESCE(r.notes, '') || ' ' || COALESCE(r.report_note, '')) ~* $4), (p.absence_id IS NOT NULL)
      FROM absence_requests r LEFT JOIN staff_absence_protected p ON p.source = 'absence_requests' AND p.absence_id = r.id AND p.cleared_at IS NULL
     WHERE r.staff_id = ANY($1::int[]) AND COALESCE(r.end_date, r.start_date) >= $2::date AND r.start_date <= $3::date
       AND COALESCE(r.status, '') NOT IN ('rejected', 'declined', 'refused', 'cancelled', 'withdrawn')`, [staffIds, R.from, R.to, SP.PROTECTED_RE]);
  const days = new Map();   // `${id}|${d}` → category (merged across the two stores)
  let protectedLeftOut = 0;
  const open = new Set(R.days);
  for (const a of res.rows) {
    const cat = SP.category(a.typ);
    const prot = cat === 'protected' || a.marked || (cat === 'sick' && a.kw) || cat === 'compassionate';
    for (let d = a.sd; d <= a.ed; d = addDays(d, 1)) {
      if (!open.has(d)) continue;
      if (prot) { protectedLeftOut++; days.set(`${a.staff_id}|${d}`, 'protected'); continue; }
      if (!['sick', 'family', 'other'].includes(cat)) continue;
      if (days.get(`${a.staff_id}|${d}`) !== 'protected') days.set(`${a.staff_id}|${d}`, cat);
    }
  }
  const unplanned = [...days.entries()].filter(([, c]) => c !== 'protected').map(([k, c]) => { const [id, d] = k.split('|'); return { staff_id: Number(id), d, cat: c }; });
  const ot = await safe(db, `SELECT staff_id, ${LDATE('date')} AS d, hours::float AS h, rate::float AS rate FROM hr_overtime
     WHERE staff_id = ANY($1::int[]) AND date >= $2::date AND date < $3::date + 1 AND COALESCE(status, 'approved') NOT IN ('rejected', 'declined')`, [staffIds, R.from, R.to]);
  const toil = await safe(db, `
    SELECT staff_id, hours::float AS h, 'accrued' AS kind FROM hr_toil_entries WHERE staff_id = ANY($1::int[]) AND accrued_date >= $2::date AND accrued_date < $3::date + 1
    UNION ALL SELECT staff_id, hours::float, type FROM toil_entries WHERE staff_id = ANY($1::int[]) AND occurred_on BETWEEN $2::date AND $3::date`, [staffIds, R.from, R.to]);
  const cover = await safe(db, `SELECT staff_id, date_from::text AS d, status, plan->>'chosen' AS chosen, (plan::text ~* 'agency') AS agency FROM absence_cover_plans
     WHERE staff_id = ANY($1::int[]) AND date_from BETWEEN $2::date AND $3::date`, [staffIds, R.from, R.to]);
  const dayHours = id => { const s = staffBy.get(id); return s && s.contracted_hours ? Math.min(10, s.contracted_hours / 5) : 7.5; };
  const absDates = new Set(unplanned.map(u => u.d));
  const otOnAbsenceDays = ot.rows.filter(o => absDates.has(o.d));
  return {
    patterns, unplanned, protectedLeftOut, overtime: ot.rows, toil: toil.rows, coverPlans: cover.rows,
    cost: {
      unplanned_days: unplanned.length,
      unplanned_hours: r1(unplanned.reduce((a, u) => a + dayHours(u.staff_id), 0)),
      paid_cost_if_paid: r2(unplanned.reduce((a, u) => { const s = staffBy.get(u.staff_id); return a + (s && s.rate ? s.rate * dayHours(u.staff_id) : 0); }, 0)),
      overtime_hours_on_absence_days: r1(otOnAbsenceDays.reduce((a, o) => a + (o.h || 0), 0)),
      overtime_cost_on_absence_days: r2(otOnAbsenceDays.reduce((a, o) => { const s = staffBy.get(o.staff_id); return a + (o.h || 0) * (o.rate || (s && s.rate) || 0); }, 0)),
      agency_plans: cover.rows.filter(c => c.agency).length,
    },
    source: [src('absence_patterns', ['b754 staff-patterns (hr_absences, absence_requests, staff_shifts, rota_shifts, …)'], { rows: patterns.people }),
      src('absence_days', ['hr_absences', 'absence_requests', 'staff_absence_protected'], res, `${protectedLeftOut} protected or compassionate staff-days left out of every count`),
      src('overtime', ['hr_overtime'], ot), src('toil', ['hr_toil_entries', 'toil_entries'], toil, 'TOIL after Dec 2025 may live only in BrightHR'), src('cover_plans', ['absence_cover_plans'], cover)],
  };
}

// ── 10. Communication: notices read, parent messages answered, supervisions kept ─────────────────
async function collectCommunication(db, R, staffIds) {
  const posts = await safe(db, `
    SELECT p.id, p.created_at,
           COALESCE((SELECT array_agg(staff_id) FROM staff_noticeboard_recipients r WHERE r.post_id = p.id), $1::int[]) AS recipients
      FROM staff_noticeboard_posts p WHERE p.created_at >= $2::date AND p.created_at < $3::date + 1`, [staffIds, R.from, R.to]);
  const reads = await safe(db, `SELECT r.post_id, r.staff_id, EXTRACT(EPOCH FROM (r.read_at - p.created_at)) / 3600 AS hrs
      FROM staff_noticeboard_reads r JOIN staff_noticeboard_posts p ON p.id = r.post_id
     WHERE p.created_at >= $2::date AND p.created_at < $3::date + 1 AND r.staff_id = ANY($1::int[])`, [staffIds, R.from, R.to]);
  const replies = await safe(db, `
    SELECT x.staff_id, COUNT(*)::int AS answered, percentile_cont(0.5) WITHIN GROUP (ORDER BY x.mins)::float AS median_mins
      FROM (SELECT (SELECT m2.sender_id FROM messages m2 WHERE m2.thread_id = m.thread_id AND m2.sender_type = 'staff' AND m2.created_at > m.created_at ORDER BY m2.created_at LIMIT 1) AS staff_id,
                   EXTRACT(EPOCH FROM ((SELECT MIN(m2.created_at) FROM messages m2 WHERE m2.thread_id = m.thread_id AND m2.sender_type = 'staff' AND m2.created_at > m.created_at) - m.created_at)) / 60 AS mins
              FROM messages m WHERE m.sender_type = 'parent' AND m.created_at >= $2::date AND m.created_at < $3::date + 1) x
     WHERE x.staff_id = ANY($1::int[]) GROUP BY x.staff_id`, [staffIds, R.from, R.to]);
  const unanswered = await safe(db, `SELECT COUNT(*)::int AS n FROM messages m WHERE m.sender_type = 'parent' AND m.created_at >= $1::date AND m.created_at < $2::date + 1
       AND NOT EXISTS (SELECT 1 FROM messages m2 WHERE m2.thread_id = m.thread_id AND m2.sender_type = 'staff' AND m2.created_at > m.created_at)`, [R.from, R.to]);
  const sup = await safe(db, `
    SELECT staff_id, COUNT(*)::int AS due,
           COUNT(*) FILTER (WHERE conducted_date IS NOT NULL AND conducted_date <= scheduled_date + 7)::int AS on_time,
           COUNT(*) FILTER (WHERE conducted_date IS NOT NULL AND conducted_date > scheduled_date + 7)::int AS late,
           COUNT(*) FILTER (WHERE conducted_date IS NULL AND scheduled_date < $3::date)::int AS missed
      FROM supervisions WHERE staff_id = ANY($1::int[]) AND scheduled_date BETWEEN $2::date AND $3::date GROUP BY staff_id`, [staffIds, R.from, R.to]);
  const per = new Map(staffIds.map(id => [id, { staff_id: id, notices_sent: 0, notices_read: 0, read_hours: [] }]));
  const readBy = new Map(); reads.rows.forEach(r => readBy.set(`${r.post_id}|${r.staff_id}`, Number(r.hrs)));
  for (const p of posts.rows) for (const id of (p.recipients || [])) {
    const x = per.get(Number(id)); if (!x) continue;
    x.notices_sent++;
    const h = readBy.get(`${p.id}|${id}`); if (h != null) { x.notices_read++; x.read_hours.push(h); }
  }
  const med = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return r1(s[Math.floor(s.length / 2)]); };
  const rBy = new Map(replies.rows.map(r => [r.staff_id, r])), sBy = new Map(sup.rows.map(r => [r.staff_id, r]));
  const out = [...per.values()].map(x => ({ staff_id: x.staff_id, notices_sent: x.notices_sent, notices_read: x.notices_read,
    pct_read: x.notices_sent ? Math.round(100 * x.notices_read / x.notices_sent) : null, median_hours_to_read: med(x.read_hours),
    parent_replies: rBy.get(x.staff_id) ? rBy.get(x.staff_id).answered : 0, median_reply_mins: rBy.get(x.staff_id) ? Math.round(rBy.get(x.staff_id).median_mins) : null,
    supervisions: sBy.get(x.staff_id) || null }));
  return { per: out, posts: posts.rows.length, unansweredParentMessages: (unanswered.rows[0] || {}).n || 0,
    source: [src('notices', ['staff_noticeboard_posts', 'staff_noticeboard_recipients', 'staff_noticeboard_reads'], posts), src('parent_replies', ['messages (times and sender ids only)'], replies),
      src('supervisions', ['supervisions (dates only)'], sup)],
    missing: ['appraisal dates (no appraisal record separate from supervisions)', 'staff notice (newsletter) read receipts: staff_notices has no reads'] };
}

/** Run every collector for one range. */
async function collectAll(db, opts = {}) {
  const R = await rangeFor(db, opts);
  const scope = opts.scope || {};
  const roomsAll = (await db.query('SELECT id, name, capacity FROM rooms ORDER BY id')).rows;
  const rooms = scope.room_ids && scope.room_ids.length ? roomsAll.filter(r => scope.room_ids.map(Number).includes(r.id)) : roomsAll;
  const st = await collectStaff(db, R, scope);
  const staff = st.staff;
  const ids = staff.map(s => s.id);
  const staffBy = new Map(staff.map(s => [s.id, s]));
  const [roster, clock, children] = await Promise.all([collectRoster(db, R, ids), collectClock(db, R, ids), collectChildren(db, R, scope)]);
  const grid = await buildGrid(db, R, { rooms, staff, roster, clock, children, pfa: st.pfa });
  const off = offRatio(grid);
  const [activity, obs, absence, comms] = await Promise.all([
    collectActivity(db, R, ids), collectObservations(db, R, ids, scope), collectAbsence(db, R, ids, staffBy), collectCommunication(db, R, ids)]);
  const sources = [].concat(st.source, roster.source, clock.source, children.source, grid.source, activity.source, obs.source, absence.source, comms.source);
  const missing = [].concat(activity.missing, comms.missing, [
    'agency invoices (Wren holds no agency spend; only cover plans that chose agency are counted)',
    'training for care of babies (EYFS) — Wren holds no record of it',
    'staff "comfortable" level is a setting (staff_picture_comfortable_l3_share), not a statutory number',
  ]);
  const agreed = !!(await require('../staff-usage-notice').personFrom(db).catch(() => null));
  return { R, staff_notice_agreed: agreed, scope, rooms, staff, staffBy, roster, clock, children, grid, off, activity, obs, absence, comms, clockMethods: clock.methods, sources, missing };
}

module.exports = { collectAll, rangeFor, collectStaff, collectRoster, collectClock, collectChildren, buildGrid, offRatio, collectActivity, collectObservations, collectAbsence, collectCommunication, CHILD_DATA_FROM, addDays, isoDow, slotOf };
