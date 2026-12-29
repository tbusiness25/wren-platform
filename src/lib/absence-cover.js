'use strict';
/**
 * absence-cover.js — b751 (15 Dec 2026). The cover engine behind James's staff absence line.
 *
 * Given a member of staff, the date(s) and the part of the day they are off, it answers:
 *   - who is rostered, in which room, at what times;
 *   - booked children per room per half hour (Wren's own booked register, child_bookings, with sign-in
 *     times where they exist) and the staff those children need under Wren's CONFIGURED ratios;
 *   - whether cover is needed, and when;
 *   - ranked options: 1 move a colleague between rooms, 2 a part-timer extends their day, 3 someone on a
 *     day off comes in, 4 bank staff (and other settings), 5 an agency, last;
 *   - a plan in plain words with its reasons.
 *
 * NO RATIO RULES LIVE HERE. Every "is this room in ratio?" answer comes from src/lib/offratio.js
 * ratioCheck() — the per-room, per-30-minute check the rota already uses — which itself takes its numbers
 * from services/ratio-engine (settings `ratios`, `ratios_rounding`) and its "who counts" rule from
 * lib/ratio-eligibility. To ask "what if Sam moved to the Baby Room 08:00–13:00?" the engine makes that
 * change to rota_shifts INSIDE A TRANSACTION, runs ratioCheck, and ROLLS BACK. Nothing is ever committed
 * here: this file only reads. (Savepoints let it try one option after another in one transaction.)
 *
 * Who counts as "on a day off": somebody on THIS WEEK'S rota who has no shift that day. When the week has
 * no rota at all, the staff work patterns are used instead (a pattern day marked off, or no pattern row).
 * People on approved leave covering the day are never offered.
 *
 * Health: this file never sees a reason or a note. It is given a staff id, dates and a part of the day.
 */

const offratio = require('./offratio');
const { countsOnRatio } = require('./ratio-eligibility');

const DAY_START = '08:00', DAY_END = '18:00', MIDDAY = '13:00';
const MAX_WEEK_MINUTES = 48 * 60;   // the Working Time Regulations' average weekly limit, used as a per-week cap
const MAX_ITER = 8;

const toMin = t => { if (t == null) return null; const m = /^(\d{1,2}):(\d{2})/.exec(String(t)); return m ? (+m[1]) * 60 + (+m[2]) : null; };
const hm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const ymdAdd = (ymd, n) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const isoDow = ymd => { const d = new Date(ymd + 'T12:00:00Z').getUTCDay(); return d === 0 ? 7 : d; };
const weekStart = ymd => ymdAdd(ymd, 1 - isoDow(ymd));
const hoursWords = mins => { const h = Math.floor(mins / 60), m = mins % 60; return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`; };
const DOW = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
function dayWords(ymd) {
  const d = new Date(ymd + 'T12:00:00Z');
  return `${DOW[isoDow(ymd) - 1]} ${d.getUTCDate()} ${d.toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' })}`;
}
const nameOf = s => (s && (s.preferred_name || s.first_name)) ? `${s.preferred_name || s.first_name}${s.last_name ? ' ' + s.last_name.charAt(0) + '.' : ''}` : `staff #${s && s.id}`;

/** The hours the absence takes out of a day. */
function absentWindow(partDay) {
  if (partDay === 'am') return [toMin(DAY_START), toMin(MIDDAY)];
  if (partDay === 'pm') return [toMin(MIDDAY), toMin(DAY_END)];
  return [toMin(DAY_START), toMin(DAY_END)];
}

// ── reading ─────────────────────────────────────────────────────────────────────────────────
async function staffRows(db, ids) {
  if (!ids.length) return [];
  const { rows } = await db.query(
    `SELECT id, first_name, last_name, preferred_name, role, room_id, contracted_hours, hours_per_week,
            qualification_level, counts_on_ratio, ratio_level, phone, email, employment_type
       FROM staff WHERE id = ANY($1::int[])`, [ids]);
  return rows;
}

async function shiftsOn(db, ymd) {
  const { rows } = await db.query(
    `SELECT rs.id, rs.staff_id, rs.room_id, r.name AS room, to_char(rs.planned_start,'HH24:MI') AS start,
            to_char(rs.planned_end,'HH24:MI') AS "end", rs.break_mins, to_jsonb(rs)->'covers' AS covers,
            COALESCE(rs.is_absent,false) AS is_absent
       FROM rota_shifts rs LEFT JOIN rooms r ON r.id = rs.room_id
      WHERE rs.shift_date = $1::date AND rs.staff_id IS NOT NULL
        AND COALESCE(rs.is_meeting,false) = false AND COALESCE(rs.is_open,false) = false
      ORDER BY rs.planned_start NULLS LAST, rs.id`, [ymd]);
  return rows;
}

/** Minutes each person is rostered in the ISO week holding ymd (breaks taken off). */
async function weekMinutes(db, ymd) {
  const ws = weekStart(ymd);
  const { rows } = await db.query(
    `SELECT staff_id, shift_date::text AS d,
            GREATEST(0, EXTRACT(EPOCH FROM (planned_end - planned_start)) / 60 - COALESCE(break_mins, 0))::int AS mins
       FROM rota_shifts
      WHERE shift_date BETWEEN $1::date AND $2::date AND staff_id IS NOT NULL
        AND planned_start IS NOT NULL AND planned_end IS NOT NULL
        AND COALESCE(is_absent,false) = false AND COALESCE(is_open,false) = false`, [ws, ymdAdd(ws, 6)]);
  const out = new Map();
  for (const r of rows) {
    const o = out.get(r.staff_id) || { mins: 0, days: new Set() };
    o.mins += r.mins; o.days.add(r.d); out.set(r.staff_id, o);
  }
  return out;
}

async function onLeave(db, ymd) {
  const { rows } = await db.query(
    `SELECT DISTINCT staff_id FROM absence_requests
      WHERE status = 'approved' AND start_date <= $1::date AND end_date >= $1::date`, [ymd]);
  return new Set(rows.map(r => r.staff_id));
}

async function toilBalances(db, ids) {
  if (!ids.length) return new Map();
  try {
    const { rows } = await db.query(
      `SELECT staff_id,
              COALESCE(SUM(CASE WHEN type IN ('earned','adjustment') THEN hours ELSE 0 END),0)
            - COALESCE(SUM(CASE WHEN type = 'used' THEN hours ELSE 0 END),0) AS bal
         FROM toil_entries WHERE staff_id = ANY($1::int[]) GROUP BY staff_id`, [ids]);
    return new Map(rows.map(r => [r.staff_id, Number(r.bal) || 0]));
  } catch (_) { return new Map(); }
}

async function toilPaused(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'toil_lock'`);
    if (!rows[0]) return false;
    const v = typeof rows[0].value === 'string' ? JSON.parse(rows[0].value) : rows[0].value;
    return !!(v && v.enabled);
  } catch (_) { return false; }
}

/** Staff who could come in on a day off: on this week's rota (or, with no rota this week, on a work pattern). */
async function dayOffPool(db, ymd, rosteredIds, excludeId) {
  const ws = weekStart(ymd);
  const { rows: week } = await db.query(
    `SELECT DISTINCT rs.staff_id FROM rota_shifts rs JOIN staff s ON s.id = rs.staff_id
      WHERE rs.shift_date BETWEEN $1::date AND $2::date AND s.is_active AND COALESCE((to_jsonb(s)->>'is_demo')::boolean,false) = false
        AND COALESCE(s.terminated,false) = false`, [ws, ymdAdd(ws, 6)]);
  let ids = week.map(r => r.staff_id), source = 'this week\'s rota';
  if (!ids.length) {
    const { rows } = await db.query(
      `SELECT DISTINCT wp.staff_id FROM staff_work_patterns wp JOIN staff s ON s.id = wp.staff_id
        WHERE s.is_active AND COALESCE((to_jsonb(s)->>'is_demo')::boolean,false) = false AND COALESCE(s.terminated,false) = false
          AND (wp.effective_from IS NULL OR wp.effective_from <= $1::date)
          AND (wp.effective_to IS NULL OR wp.effective_to >= $1::date)
          AND NOT EXISTS (SELECT 1 FROM staff_work_patterns w2 WHERE w2.staff_id = wp.staff_id AND w2.day_of_week = $2
                           AND COALESCE(w2.is_off,false) = false AND w2.shift_start IS NOT NULL)`,
      [ymd, isoDow(ymd) - 1]);
    ids = rows.map(r => r.staff_id); source = 'work patterns (no rota for this week yet)';
  }
  return { ids: ids.filter(id => id !== excludeId && !rosteredIds.has(id)), source };
}

async function coverContacts(db) {
  try {
    const { rows } = await db.query(
      `SELECT id, kind, name, phone, email, room_ids, ages, qualification_level, cost_per_hour, notes
         FROM cover_contacts WHERE active ORDER BY kind, id`);
    return rows;
  } catch (_) { return []; }
}

// ── the ratio question, asked with a change made and rolled back ───────────────────────────────
/** Gaps: contiguous half-hour runs where a room is under ratio. */
function gapsFrom(check) {
  const out = [];
  for (const room of check.rooms) {
    let run = null;
    for (const s of room.slots) {
      if (s.delta < 0) {
        if (!run) run = { room_id: room.room_id, room: room.room_name, start: s.start, end: s.end, short: -s.delta, slots: 0 };
        run.end = s.end; run.short = Math.max(run.short, -s.delta); run.slots++;
      } else if (run) { out.push(run); run = null; }
    }
    if (run) out.push(run);
  }
  return out;
}
const deficit = check => check.rooms.reduce((a, r) => a + r.slots.reduce((b, s) => b + (s.delta < 0 ? -s.delta : 0), 0), 0);
const roomSlots = (check, roomId) => (check.rooms.find(r => Number(r.room_id) === Number(roomId)) || { slots: [] }).slots;

/** Take the absent person out of the rota for the part of the day they are off (inside the transaction). */
async function applyAbsence(client, staffId, ymd, partDay) {
  const [a0, a1] = absentWindow(partDay);
  const { rows } = await client.query(
    `SELECT id, to_char(planned_start,'HH24:MI') AS s, to_char(planned_end,'HH24:MI') AS e FROM rota_shifts
      WHERE staff_id = $1 AND shift_date = $2::date AND COALESCE(is_absent,false) = false`, [staffId, ymd]);
  for (const r of rows) {
    const s = toMin(r.s) ?? a0, e = toMin(r.e) ?? a1;
    if (a0 <= s && a1 >= e) { await client.query(`UPDATE rota_shifts SET is_absent = true WHERE id = $1`, [r.id]); continue; }
    if (a1 <= s || a0 >= e) continue;                         // the shift is outside the hours they are off
    if (a0 <= s) await client.query(`UPDATE rota_shifts SET planned_start = $2::time WHERE id = $1`, [r.id, hm(a1)]);
    else await client.query(`UPDATE rota_shifts SET planned_end = $2::time WHERE id = $1`, [r.id, hm(a0)]);
  }
  return rows.length;
}

/** The rota week a new shift belongs to (rota_shifts.rota_week_id is required). Made if missing. */
async function rotaWeekId(db, ymd) {
  const ws = weekStart(ymd);
  const { rows } = await db.query(`SELECT id FROM rota_weeks WHERE week_start = $1::date ORDER BY id LIMIT 1`, [ws]);
  if (rows[0]) return rows[0].id;
  const { rows: made } = await db.query(
    `INSERT INTO rota_weeks (week_start, status, notes) VALUES ($1::date, 'draft', 'made by the absence line (b751) for a cover shift') RETURNING id`, [ws]);
  return made[0].id;
}

async function trial(client, name, fn) {
  await client.query(`SAVEPOINT ${name}`);
  try { return await fn(); } finally { await client.query(`ROLLBACK TO SAVEPOINT ${name}`); }
}

// ── one day ───────────────────────────────────────────────────────────────────────────────────
/**
 * @returns {object} day plan: rostered, rooms (booked + required per half hour, only where it matters),
 *          gaps before the fix, chosen steps, alternatives, and words.
 */
async function planDay(pool, staffId, ymd, partDay, opts = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // An absence already recorded has marked their shifts away. Put them back (in here only) so "before" is
    // the day as planned, and the gap is attributed to this absence rather than reported as already there.
    if (Array.isArray(opts.unmark) && opts.unmark.length) {
      await client.query(`UPDATE rota_shifts SET is_absent = false WHERE id = ANY($1::int[]) AND staff_id = $2`, [opts.unmark.map(Number), staffId]);
    }
    const before = await offratio.ratioCheck(client, ymd);
    if (before.weekend || before.closed) {
      await client.query('ROLLBACK');
      return { date: ymd, closed: true, reason: before.closure || 'weekend', needs_cover: false, steps: [], gaps: [] };
    }
    const shifts = await shiftsOn(client, ymd);
    const theirShifts = shifts.filter(s => s.staff_id === staffId && !s.is_absent);
    const alreadyShort = gapsFrom(before);
    await applyAbsence(client, staffId, ymd, partDay);
    let check = await offratio.ratioCheck(client, ymd);
    const afterAbsence = check;
    let gaps0 = gapsFrom(check);
    // b770 — a room that was ALREADY short before this absence, and is no shorter because of it, is not this
    // absence's gap to fill (it belongs to whatever caused it, usually another absence with its own plan).
    // Without this, two people off on one day each got a plan for the same gap. It is still said in the words.
    const alreadyThere = (deficit(check) <= deficit(before)) ? gaps0 : [];
    if (alreadyThere.length) gaps0 = [];
    // A gap that was there before this absence is still a gap; it is reported, and marked as not caused by it.
    for (const g of gaps0) {
      g.before_absence = alreadyShort.some(b => b.room_id === g.room_id && toMin(b.start) < toMin(g.end) && toMin(b.end) > toMin(g.start));
    }

    const ids = [...new Set(shifts.map(s => s.staff_id))];
    const pool2 = await dayOffPool(client, ymd, new Set(ids), staffId);
    const people = new Map((await staffRows(client, [...new Set(ids.concat(pool2.ids, [staffId]))])).map(s => [s.id, s]));
    const week = await weekMinutes(client, ymd);
    const leave = await onLeave(client, ymd);
    const toil = await toilBalances(client, [...people.keys()]);
    const paused = await toilPaused(client);
    const contacts = await coverContacts(client);
    const { rows: roomRows } = await client.query('SELECT id, name FROM rooms ORDER BY id');
    const roomName = id => (roomRows.find(r => r.id === Number(id)) || {}).name || `room ${id}`;

    const rostered = shifts.filter(s => !s.is_absent).map(s => ({
      staff_id: s.staff_id, name: nameOf(people.get(s.staff_id)), room_id: s.room_id, room: s.room,
      start: s.start, end: s.end, absent: s.staff_id === staffId,
    }));

    const steps = [], alternatives = [], used = new Set([staffId]);
    const external = [];   // {room_id, start, end, count} — bank / agency fill, not simulated on the rota
    const remaining = () => gapsFrom(check).map(g => {
      // take off what external cover already fills
      const ext = external.filter(x => x.room_id === g.room_id && toMin(x.start) <= toMin(g.start) && toMin(x.end) >= toMin(g.end))
        .reduce((a, x) => a + x.count, 0);
      return Object.assign({}, g, { short: g.short - ext });
    }).filter(g => g.short > 0);

    const weekOf = id => week.get(id) || { mins: 0, days: new Set() };
    const contractMins = s => Math.round(Number(s.contracted_hours || s.hours_per_week || 0) * 60) || null;
    const workFacts = (s, extraMins) => {
      const w = weekOf(s.id);
      const after = w.mins + extraMins;
      const c = contractMins(s);
      return {
        week_minutes_now: w.mins, week_minutes_after: after, over_48: after > MAX_WEEK_MINUTES,
        contracted_minutes: c, over_contract_minutes: c ? Math.max(0, after - c) : null,
        days_this_week: w.days.size, toil_balance_hours: toil.get(s.id) || 0,
      };
    };

    for (let iter = 0; iter < MAX_ITER; iter++) {
      const gaps = remaining();
      if (!gaps.length) break;
      const g = gaps[0];
      const g0 = toMin(g.start), g1 = toMin(g.end), gLen = g1 - g0;
      const cands = [];
      const deficitNow = deficit(check);

      // 1. move a colleague: rostered in another room, on shift for the whole gap, counts on ratio
      for (const s of shifts) {
        if (s.is_absent || used.has(s.staff_id) || Number(s.room_id) === Number(g.room_id)) continue;
        const p = people.get(s.staff_id); if (!p || !countsOnRatio(p)) continue;
        if (toMin(s.start) > g0 || toMin(s.end) < g1) continue;
        const covers = (Array.isArray(s.covers) ? s.covers : []).concat([{ room_id: g.room_id, from: g.start, to: g.end }]);
        const r = await trial(client, 'mv', async () => {
          await client.query(`UPDATE rota_shifts SET covers = $2::jsonb WHERE id = $1`, [s.id, JSON.stringify(covers)]);
          const c = await offratio.ratioCheck(client, ymd);
          return { d: deficit(c), donorUnder: roomSlots(c, s.room_id).some(x => x.delta < 0 && toMin(x.start) < g1 && toMin(x.end) > g0) };
        });
        const ok = r.d < deficitNow && !r.donorUnder;
        cands.push({ tier: 1, kind: 'rota_move', staff_id: s.staff_id, name: nameOf(p), shift_id: s.id,
          from_room_id: s.room_id, from_room: s.room, room_id: g.room_id, room: g.room, start: g.start, end: g.end,
          fixes: ok, why_not: ok ? null : (r.donorUnder ? `${s.room} would then be under ratio` : 'does not close the gap'),
          change: { shift_id: s.id, covers }, extra_minutes: 0 });
      }

      // 2. a part-timer extends their day: rostered today, shift does not already cover the whole gap
      for (const s of shifts) {
        if (s.is_absent || used.has(s.staff_id)) continue;
        const p = people.get(s.staff_id); if (!p || !countsOnRatio(p)) continue;
        const s0 = toMin(s.start), s1 = toMin(s.end);
        if (s0 <= g0 && s1 >= g1) continue;                // already there all through the gap (that is a move)
        const n0 = Math.min(s0, g0), n1 = Math.max(s1, g1);
        if (s1 < g0 || s0 > g1) { if (!(s1 === g0 || s0 === g1)) continue; }   // must join up with their shift
        const extra = (s0 - n0) + (n1 - s1);
        const facts = workFacts(p, extra);
        const sameRoom = Number(s.room_id) === Number(g.room_id);
        const covers = sameRoom ? (Array.isArray(s.covers) ? s.covers : [])
          : (Array.isArray(s.covers) ? s.covers : []).concat([{ room_id: g.room_id, from: g.start, to: g.end }]);
        const r = await trial(client, 'ex', async () => {
          await client.query(`UPDATE rota_shifts SET planned_start = $2::time, planned_end = $3::time, covers = $4::jsonb WHERE id = $1`,
            [s.id, hm(n0), hm(n1), JSON.stringify(covers)]);
          const c = await offratio.ratioCheck(client, ymd);
          return { d: deficit(c), donorUnder: !sameRoom && roomSlots(c, s.room_id).some(x => x.delta < 0 && toMin(x.start) < g1 && toMin(x.end) > g0) };
        });
        const ok = r.d < deficitNow && !r.donorUnder && !facts.over_48;
        cands.push({ tier: 2, kind: 'rota_extend', staff_id: s.staff_id, name: nameOf(p), shift_id: s.id,
          room_id: g.room_id, room: g.room, home_room: s.room, start: hm(n0), end: hm(n1), was: `${s.start}–${s.end}`,
          fixes: ok, why_not: ok ? null : facts.over_48 ? 'would go over 48 hours this week' : r.donorUnder ? `${s.room} would then be under ratio` : 'does not close the gap',
          change: { shift_id: s.id, planned_start: hm(n0), planned_end: hm(n1), covers }, extra_minutes: extra, facts });
      }

      // 3. someone on a day off comes in
      for (const id of pool2.ids) {
        if (used.has(id)) continue;
        const p = people.get(id); if (!p || !countsOnRatio(p)) continue;
        const facts = workFacts(p, gLen);
        const why = leave.has(id) ? 'on approved leave' : facts.over_48 ? 'would go over 48 hours this week'
          : facts.days_this_week >= 6 ? 'already working six days this week' : null;
        let ok = !why;
        if (ok) {
          const r = await trial(client, 'ad', async () => {
            await client.query(
              `INSERT INTO rota_shifts (rota_week_id, staff_id, shift_date, planned_start, planned_end, room_id, source, notes)
               VALUES ($6, $1, $2::date, $3::time, $4::time, $5, 'b751-trial', 'trial only, rolled back')`,
              [id, ymd, g.start, g.end, g.room_id, await rotaWeekId(client, ymd)]);
            return deficit(await offratio.ratioCheck(client, ymd));
          });
          ok = r < deficitNow;
        }
        cands.push({ tier: 3, kind: 'rota_add', staff_id: id, name: nameOf(p), room_id: g.room_id, room: g.room,
          start: g.start, end: g.end, fixes: ok, why_not: ok ? null : (why || 'does not close the gap'),
          change: { staff_id: id, shift_date: ymd, planned_start: g.start, planned_end: g.end, room_id: g.room_id },
          extra_minutes: gLen, facts, toil_note: paused ? 'TOIL earning is paused: extra hours would be paid, not TOIL' : null });
      }

      // 4. bank staff and other settings that can cover this room
      for (const c of contacts.filter(c => c.kind === 'bank_staff' || c.kind === 'other_setting')) {
        const fits = !c.room_ids || !c.room_ids.length || c.room_ids.map(Number).includes(Number(g.room_id));
        cands.push({ tier: 4, kind: 'bank_request', cover_contact_id: c.id, name: c.name, contact_kind: c.kind,
          room_id: g.room_id, room: g.room, start: g.start, end: g.end, fixes: fits,
          why_not: fits ? null : `does not cover the ${g.room}`, qualification_level: c.qualification_level,
          cost_per_hour: c.cost_per_hour, extra_minutes: gLen });
      }
      // 5. agency, last
      for (const c of contacts.filter(c => c.kind === 'agency')) {
        const fits = !c.room_ids || !c.room_ids.length || c.room_ids.map(Number).includes(Number(g.room_id));
        cands.push({ tier: 5, kind: 'agency_email', cover_contact_id: c.id, name: c.name, room_id: g.room_id, room: g.room,
          start: g.start, end: g.end, fixes: fits, why_not: fits ? null : `does not cover the ${g.room}`,
          cost_per_hour: c.cost_per_hour, extra_minutes: gLen });
      }

      // rank: tier, then same room first, then fewest extra minutes, then least TOIL already owed
      // (a room leader is moved out of their own room only when nobody else will do; someone whose usual room
      //  is the gap's room goes first)
      for (const c of cands) {
        const p = c.staff_id ? people.get(c.staff_id) : null;
        c.room_leader = !!(p && p.role === 'room_leader');
        c.knows_room = !!(p && Number(p.room_id) === Number(g.room_id));
      }
      const score = c => [c.tier, c.kind === 'rota_move' && c.room_leader ? 1 : 0, c.knows_room ? 0 : 1,
        c.kind === 'rota_extend' && c.home_room !== c.room ? 1 : 0, c.extra_minutes || 0,
        (c.facts && c.facts.toil_balance_hours) || 0, c.facts && c.facts.over_contract_minutes ? 1 : 0];
      cands.sort((a, b) => { const x = score(a), y = score(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; });
      const pick = cands.find(c => c.fixes);
      alternatives.push({ gap: g, options: cands });
      if (!pick) {
        steps.push({ kind: 'unfilled', room_id: g.room_id, room: g.room, start: g.start, end: g.end, short: g.short });
        external.push({ room_id: g.room_id, start: g.start, end: g.end, count: g.short });
        continue;
      }
      pick.gap = { room: g.room, start: g.start, end: g.end, short: g.short };
      steps.push(pick);
      if (pick.staff_id) used.add(pick.staff_id);
      // keep the chosen change in the transaction so the next gap is worked out on top of it
      if (pick.kind === 'rota_move') await client.query(`UPDATE rota_shifts SET covers = $2::jsonb WHERE id = $1`, [pick.change.shift_id, JSON.stringify(pick.change.covers)]);
      else if (pick.kind === 'rota_extend') await client.query(`UPDATE rota_shifts SET planned_start = $2::time, planned_end = $3::time, covers = $4::jsonb WHERE id = $1`, [pick.change.shift_id, pick.change.planned_start, pick.change.planned_end, JSON.stringify(pick.change.covers)]);
      else if (pick.kind === 'rota_add') await client.query(`INSERT INTO rota_shifts (rota_week_id, staff_id, shift_date, planned_start, planned_end, room_id, source) VALUES ($6,$1,$2::date,$3::time,$4::time,$5,'b751-trial')`, [pick.change.staff_id, ymd, pick.change.planned_start, pick.change.planned_end, pick.change.room_id, await rotaWeekId(client, ymd)]);
      else external.push({ room_id: g.room_id, start: g.start, end: g.end, count: 1 });
      check = await offratio.ratioCheck(client, ymd);
    }

    // b770 — WHY no cover is needed, in counts. Asked while the absence is still applied and nothing else is
    // changed: the same day with every booked child counted (offratio's countOff). If that day would have
    // been short, the children who are off are the reason; otherwise the room simply has staff to spare.
    let why = null;
    if (!gaps0.length) {
      if (alreadyThere.length) why = { kind: 'not_caused', words: `their absence changes nothing (${alreadyThere.map(g => `the ${g.room} is already ${g.short} short ${g.start}–${g.end} for another reason`).join('; ')}: see that day's other absence)` };
      else if (!theirShifts.length) why = { kind: 'no_shift', words: 'they are not on the rota that day' };
      else {
        const myRooms = new Set(theirShifts.map(s => Number(s.room_id)));
        const withAll = await offratio.ratioCheck(client, ymd, { countOff: true });
        const wouldBe = gapsFrom(withAll).filter(g => myRooms.has(Number(g.room_id)));
        const offN = afterAbsence.rooms.filter(r => myRooms.has(Number(r.room_id))).reduce((a, r) => a + (r.children_off_today || 0), 0);
        const roomWords = [...new Set(theirShifts.map(s => s.room))].map(r => /^the /i.test(r) ? r : `the ${r}`).join(' and ');
        if (wouldBe.length && offN > 0) {
          const short = Math.max(...wouldBe.map(g => g.short));
          why = { kind: 'children_off', children_off: offN, would_be_short: short,
            words: `${offN} ${offN === 1 ? 'child is' : 'children are'} off too in ${roomWords} (with every booked child in, it would have been ${short} short)` };
        } else {
          const [a0, a1] = absentWindow(partDay);
          const spare = Math.min(...afterAbsence.rooms.filter(r => myRooms.has(Number(r.room_id)))
            .flatMap(r => r.slots.filter(x => toMin(x.start) < a1 && toMin(x.end) > a0).map(x => x.delta)));
          why = { kind: 'spare', spare: Number.isFinite(spare) ? spare : 0, children_off: offN,
            words: Number.isFinite(spare) && spare > 0
              ? `${roomWords} still has ${spare} more ${spare === 1 ? 'member of staff' : 'staff'} than it needs`
              : `${roomWords} still has exactly the staff it needs` };
        }
      }
    }

    // b782 — the data-quality guard. A room whose bookings look incomplete (fewer than offratio_min_booking_coverage
    // of its active children have a booking that day) shows too few children, so "no gap" cannot be trusted.
    // Such a day is marked booking_unsure: Wren never closes it by itself; the lead is asked to check.
    const minCov = await offratio.getSetting(client, 'offratio_min_booking_coverage', offratio.DEFAULT_MIN_BOOKING_COVERAGE);
    const myRoomIds = new Set(theirShifts.map(s => Number(s.room_id)));
    const thinRooms = before.rooms.filter(r => myRoomIds.has(Number(r.room_id)) && r.booking_coverage != null && r.booking_coverage < minCov)
      .map(r => r.room_name);
    const bookingUnsure = !gaps0.length && thinRooms.length > 0;

    // booked children and staff needed per room per half hour, for the rooms the absence touches
    const touched = new Set(gaps0.map(g => g.room_id).concat(theirShifts.map(s => s.room_id)));
    const rooms = before.rooms.filter(r => touched.has(r.room_id)).map(r => ({
      room_id: r.room_id, room: r.room_name, booked: r.children_booked_today, children_off: r.children_off_today || 0,
      slots: r.slots.map((s, i) => ({ t: s.start, children: s.children, required: s.required, staff_before: s.staff,
        staff_without: (roomSlots(afterAbsence, r.room_id)[i] || {}).staff })),
    }));
    await client.query('ROLLBACK');
    return {
      date: ymd, closed: false, part_day: partDay, their_shifts: theirShifts.map(s => ({ room: s.room, start: s.start, end: s.end })),
      rostered, rooms, gaps: gaps0, needs_cover: gaps0.length > 0, why, steps, alternatives,
      booking_unsure: bookingUnsure, booking_unsure_rooms: bookingUnsure ? thinRooms : [],
      day_off_pool_source: pool2.source, toil_paused: paused, ratios: before.ratios,
      booking_note: 'Children from the booked register (child_bookings), less the children who are off that day (marked absent, reported off by a parent, or on a booked holiday); a child who is in counts for the whole day unless signed in/out times exist.',
      network_needed: steps.some(s => s.kind === 'unfilled' || s.kind === 'agency_email'),
      words: dayText(ymd, theirShifts, gaps0, steps, partDay, why)
        + (bookingUnsure ? ` Wren cannot be sure: the bookings for ${thinRooms.join(' and ')} look incomplete that day, so please check before relying on "no cover needed".` : ''),
    };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already gone */ }
    throw e;
  } finally { client.release(); }
}

function stepWords(s) {
  switch (s.kind) {
    case 'rota_move': return `Move ${s.name} from ${s.from_room} to the ${s.room} ${s.start}–${s.end}. ${s.from_room} stays in ratio without them.`;
    case 'rota_extend': {
      const f = s.facts || {};
      const extra = `${hoursWords(s.extra_minutes)} extra`;
      const over = f.over_contract_minutes ? `, ${hoursWords(f.over_contract_minutes)} over their contract this week` : '';
      return `Ask ${s.name} to work ${s.start}–${s.end} instead of ${s.was}${s.home_room !== s.room ? ` (in the ${s.room} for ${s.gap.start}–${s.gap.end})` : ''}: ${extra}${over}, ${hoursWords(f.week_minutes_after || 0)} this week.`;
    }
    case 'rota_add': {
      const f = s.facts || {};
      return `Ask ${s.name} (day off) to come in ${s.start}–${s.end} in the ${s.room}: ${hoursWords(f.week_minutes_after || 0)} this week, under 48. TOIL already owed: ${f.toil_balance_hours || 0}h.${s.toil_note ? ' ' + s.toil_note + '.' : ''}`;
    }
    case 'bank_request': return `Ask ${s.name} (${s.contact_kind === 'other_setting' ? 'another setting' : 'bank staff'}) to cover the ${s.room} ${s.start}–${s.end}.`;
    case 'agency_email': return `Book agency cover from ${s.name} for the ${s.room} ${s.start}–${s.end} (last resort: it costs${s.cost_per_hour ? ` about £${Number(s.cost_per_hour).toFixed(2)} an hour` : ' the most'}). Wren has the email ready; James can read the phone script.`;
    case 'unfilled': return `Nobody found for the ${s.room} ${s.start}–${s.end} (${s.short} short). Ask the local staff network (coming), or a manager steps in.`;
    default: return '';
  }
}

function dayText(ymd, theirShifts, gaps, steps, partDay, why) {
  const lines = [];
  const off = partDay === 'am' ? 'the morning' : partDay === 'pm' ? 'the afternoon' : 'the day';
  lines.push(`${dayWords(ymd)} (${off}):`);
  if (!theirShifts.length) lines.push('They have no shift on the rota that day.');
  else lines.push(`On the rota ${theirShifts.map(s => `${s.start}–${s.end} in the ${s.room}`).join(', ')}.`);
  if (!gaps.length) {
    // b770: say why, in counts (never which children)
    if (why && why.kind === 'no_shift') lines.push('No cover needed.');
    else if (why && why.kind === 'not_caused') lines.push(`No cover needed for this absence: ${why.words}.`);
    else lines.push(`No cover needed: every room stays in ratio without them${why && why.words ? `, because ${why.words}` : ''}.`);
    return lines.join(' ');
  }
  lines.push('Without them: ' + gaps.map(g => `the ${g.room} is ${g.short} short ${g.start}–${g.end}${g.before_absence ? ' (it was already short then)' : ''}`).join('; ') + '.');
  lines.push('Plan: ' + steps.map(stepWords).join(' '));
  return lines.join(' ');
}

/**
 * The whole plan for an absence (one or more days).
 * @param pool  a pg Pool (needs connect() for the trial transactions)
 */
async function plan(pool, { staff_id, date_from, date_to, part_day = 'all', unmark = [] }) {
  const staffId = Number(staff_id);
  if (!staffId) throw new Error('staff_id needed');
  const from = String(date_from).slice(0, 10), to = String(date_to || date_from).slice(0, 10);
  const days = [];
  for (let d = from, n = 0; d <= to && n < 14; d = ymdAdd(d, 1), n++) {
    if (isoDow(d) > 5) continue;
    days.push(await planDay(pool, staffId, d, (d === from || d === to) ? part_day : 'all', { unmark }));
  }
  const [who] = await staffRows(pool, [staffId]);
  const needs = days.some(d => d.needs_cover);
  const head = `${nameOf(who)} is off ${from === to ? dayWords(from) : `${dayWords(from)} to ${dayWords(to)}`}.`;
  const text = [head].concat(days.filter(d => !d.closed).map(d => d.words)).join('\n');
  const summary = !needs ? (days.some(d => d.booking_unsure) ? 'No gap found, but the bookings look incomplete: please check.' : 'No cover needed.')
    : days.some(d => d.steps.some(s => s.kind === 'unfilled')) ? 'Cover needed; not everything can be filled from inside.'
    : days.some(d => d.steps.some(s => s.kind === 'agency_email')) ? 'Cover needed; nobody internal is free, so an agency.'
    : 'Cover needed; it can be covered from inside.';
  // b770 — one short phrase for the lead's FYI when nothing is needed on any day
  const whys = days.filter(d => !d.closed && d.why);
  const offTotal = whys.filter(d => d.why.kind === 'children_off').reduce((a, d) => a + d.why.children_off, 0);
  const booking_unsure = !needs && days.some(d => d.booking_unsure);
  const why_words = needs ? null
    : booking_unsure ? 'the bookings for that day look incomplete, so Wren cannot be sure'
    : !whys.length ? 'the nursery is closed then'
    : whys.every(d => d.why.kind === 'no_shift') ? 'they were not on the rota'
    : days.length === 1 && whys[0].why.kind === 'not_caused' ? whys[0].why.words
    : days.length === 1 ? `rooms stay in ratio because ${whys[0].why.words}`
    : offTotal ? 'rooms stay in ratio on every day, partly because children are off too'
    : 'rooms stay in ratio on every day';
  return { staff_id: staffId, date_from: from, date_to: to, part_day, needs_cover: needs, booking_unsure, why_words, summary, days, text,
    network: days.some(d => d.network_needed) ? { offered: false, line: 'Ask the local staff network (coming)', task: 2102 } : null,
    made_at: new Date().toISOString() };
}

module.exports = { rotaWeekId, plan, planDay, gapsFrom, stepWords, absentWindow, weekStart, dayWords, nameOf, toMin, hm };
