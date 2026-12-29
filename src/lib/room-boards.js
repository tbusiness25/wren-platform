'use strict';
/* ===========================================================================
 * room-boards.js — b690 (2026-12-02)
 *
 * Room boards: one wall screen each for the Baby Room, Pre-school and the Office.
 * A board is a grid of widgets (a layout kept as JSON in room_boards.layout). This
 * file holds the list of widgets, the default layouts, the layout checker, the
 * board's own sign-in (a one-time code from Roost, then a token kept on the
 * screen) and the READ side of every widget.
 *
 * PRIVACY IS APPLIED HERE, NOT IN THE PAGE
 * A wall screen can be read by anyone standing in the room, so what leaves this
 * file is already cut down to the board's privacy level:
 *   'counts'  numbers only; no child is named and no child id is sent
 *   'names'   a child is "Mia B." (first name + surname initial). The default.
 *   'detail'  as 'names', and a name may also sit beside an allergy swap or a
 *             medicine line (for a room no visitor walks through)
 * Never sent at any level: a photo, a date of birth, an allergy or a diagnosis,
 * a medicine's name or dose, a parent's or a visitor's name on a room board, the
 * reason somebody is off, a fob number.
 * Staff are first names only.
 * ===========================================================================*/

const crypto = require('crypto');
const TZ = 'Europe/London';

// ── Time ───────────────────────────────────────────────────────────────────
function londonParts(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(now).map(x => [x.type, x.value]));
  const dow = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday];
  return { date: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour}:${p.minute}`, minutes: Number(p.hour) * 60 + Number(p.minute), dow, month: Number(p.month) };
}
const hhmmOf = ts => ts ? new Date(ts).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : null;
const minsOf = hhmm => { const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const addDays = (dateStr, n) => { const d = new Date(dateStr + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mondayOf = (dateStr, dow) => addDays(dateStr, -(dow - 1));
const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

async function setting(db, key, fallback) {
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
    return rows.length && rows[0].value != null && String(rows[0].value).trim() !== '' ? String(rows[0].value).trim() : fallback;
  } catch (_) { return fallback; }
}
const isOn = v => /^(true|on|yes|1)$/i.test(String(v || ''));

// ── Names ──────────────────────────────────────────────────────────────────
const firstOf = r => String((r.preferred_name && String(r.preferred_name).trim()) || r.first_name || '').trim();
/** "Mia B." — the only form a child's name ever takes on a board. */
function childName(r) {
  const f = firstOf(r) || 'Child';
  const l = String(r.last_name || '').trim();
  return l ? `${f} ${l[0].toUpperCase()}.` : f;
}
const staffName = r => firstOf(r) || 'Staff';

// ── The widgets ────────────────────────────────────────────────────────────
// w/h = the size a new one is dropped at (12 columns × 8 rows). office = only on an Office board.
const WIDGETS = {
  clock:          { label: 'Time and date',        icon: '🕒', w: 3, h: 2, blurb: 'The time, the date and the name of the board.' },
  room_now:       { label: 'Room now',             icon: '👥', w: 4, h: 4, blurb: 'Children signed in against expected, staff in the room, in ratio or not, and the next break.' },
  due_soon:       { label: 'Due soon',             icon: '⏰', w: 4, h: 4, blurb: 'Sleep checks, nappies, meals, medicine, 2-year checks and reports.' },
  today:          { label: 'Today',                icon: '📅', w: 4, h: 4, blurb: 'The menu, allergy swaps (as a count), activities, visitors and outings.' },
  notices:        { label: 'Notice board',         icon: '📌', w: 4, h: 4, blurb: 'Notices you post from Roost. Tap to read more.' },
  rota:           { label: 'Rota today',           icon: '🗓️', w: 4, h: 3, blurb: 'Who is in today and who is off (first names).' },
  sign_week:      { label: 'Sign of the week',     icon: '🤟', w: 3, h: 2, blurb: 'This week\'s sign for the room.' },
  birthdays:      { label: 'Birthdays',            icon: '🎂', w: 3, h: 2, blurb: 'Birthdays today and this week (first names).' },
  weather:        { label: 'Weather',              icon: '🌤️', w: 3, h: 2, blurb: 'Today\'s weather for Ealing and what to wear outside.' },
  fire_drill:     { label: 'Fire drill',           icon: '🔥', w: 3, h: 2, blurb: 'When the next fire drill is due.' },
  kitchen_checks: { label: 'Kitchen checks',       icon: '🌡️', w: 3, h: 2, blurb: 'The opening and closing kitchen checks: done or still to do.' },
  whats_new:      { label: 'What\'s new in Wren',   icon: '✨', w: 3, h: 2, blurb: 'The latest update for staff.' },
  gate_times:     { label: 'Gate times',           icon: '🚪', w: 4, h: 4, office: true, blurb: 'First and last opening of the gate, today and this week.' },
  enquiries:      { label: 'Viewings and enquiries', icon: '🏠', w: 4, h: 3, office: true, blurb: 'Viewings today and new enquiries.' },
  absences:       { label: 'Staff off',            icon: '🌴', w: 4, h: 3, office: true, blurb: 'Who is off today and this week.' },
  tasks_due:      { label: 'Tasks due today',      icon: '✅', w: 3, h: 2, office: true, blurb: 'How many tasks are due today and overdue (counts).' },
};
const COLS = 12, ROWS = 8, MAX_PAGES = 4, MAX_WIDGETS = 16;

function defaultLayout(kind) {
  const W = (type, x, y, w, h) => ({ id: type + '-' + x + '-' + y, type, x, y, w, h });
  if (kind === 'office') {
    return { v: 1, pages: [
      { name: 'Today', widgets: [
        W('clock', 0, 0, 3, 2), W('room_now', 3, 0, 5, 4), W('gate_times', 8, 0, 4, 4),
        W('tasks_due', 0, 2, 3, 2), W('absences', 0, 4, 4, 4), W('enquiries', 4, 4, 4, 4), W('notices', 8, 4, 4, 4) ] },
      { name: 'Nursery', widgets: [
        W('rota', 0, 0, 5, 5), W('today', 5, 0, 4, 5), W('weather', 9, 0, 3, 2), W('kitchen_checks', 9, 2, 3, 3),
        W('fire_drill', 0, 5, 3, 3), W('birthdays', 3, 5, 3, 3), W('whats_new', 6, 5, 3, 3), W('sign_week', 9, 5, 3, 3) ] },
    ] };
  }
  return { v: 1, pages: [
    { name: 'Room', widgets: [
      W('room_now', 0, 0, 4, 5), W('due_soon', 4, 0, 4, 5), W('today', 8, 0, 4, 5),
      W('clock', 0, 5, 2, 3), W('rota', 2, 5, 4, 3), W('notices', 6, 5, 4, 3), W('weather', 10, 5, 2, 3) ] },
    { name: 'More', widgets: [
      W('notices', 0, 0, 6, 5), W('sign_week', 6, 0, 3, 5), W('birthdays', 9, 0, 3, 5),
      W('room_now', 0, 5, 4, 3), W('fire_drill', 4, 5, 4, 3), W('whats_new', 8, 5, 4, 3) ] },
  ] };
}

/**
 * Check a layout from Roost and return a clean copy, or throw an Error whose
 * message is fit to show. Unknown keys are dropped; an office-only widget on a
 * room board is refused; two widgets may not sit on the same square.
 */
function cleanLayout(input, kind) {
  const bad = m => Object.assign(new Error(m), { status: 400 });
  if (!input || typeof input !== 'object' || !Array.isArray(input.pages)) throw bad('That layout could not be read.');
  if (!input.pages.length) throw bad('A board needs at least one page.');
  if (input.pages.length > MAX_PAGES) throw bad(`A board can have up to ${MAX_PAGES} pages.`);
  const int = v => Number.isInteger(v) ? v : NaN;
  const pages = input.pages.map((p, pi) => {
    const list = Array.isArray(p && p.widgets) ? p.widgets : [];
    if (list.length > MAX_WIDGETS) throw bad(`A page can hold up to ${MAX_WIDGETS} widgets.`);
    const taken = new Set();
    const widgets = list.map((w, wi) => {
      const def = w && WIDGETS[w.type];
      if (!def) throw bad('One of the widgets is not one Wren knows.');
      if (def.office && kind !== 'office') throw bad(`“${def.label}” can only go on an Office board.`);
      const x = int(w.x), y = int(w.y), ww = int(w.w), h = int(w.h);
      if (!(x >= 0 && y >= 0 && ww >= 1 && h >= 1 && x + ww <= COLS && y + h <= ROWS)) throw bad(`“${def.label}” does not fit on the grid.`);
      for (let i = x; i < x + ww; i++) for (let j = y; j < y + h; j++) {
        const k = i + ':' + j;
        if (taken.has(k)) throw bad(`“${def.label}” overlaps another widget on page ${pi + 1}.`);
        taken.add(k);
      }
      return { id: `p${pi}w${wi}`, type: w.type, x, y, w: ww, h };
    });
    return { name: String((p && p.name) || `Page ${pi + 1}`).slice(0, 30), widgets };
  });
  return { v: 1, pages };
}
const layoutTypes = layout => [...new Set(((layout && layout.pages) || []).flatMap(p => (p.widgets || []).map(w => w.type)))];

// ── A board's own sign-in ──────────────────────────────────────────────────
const sha = s => crypto.createHash('sha256').update(String(s || '')).digest('hex');
const newToken = () => 'wb_' + crypto.randomBytes(32).toString('base64url');
/** Eight digits: a wall screen has no keyboard, so the code is typed on a number pad. */
function newEnrolCode() { return String(crypto.randomInt(0, 100000000)).padStart(8, '0'); }
const ENROL_CODE_MINUTES = 15;

function tokenFrom(req) {
  const h = req.headers['x-wren-board'];
  if (h) return String(h);
  return (req.query && typeof req.query.bt === 'string') ? req.query.bt : '';
}
async function boardForToken(db, token) {
  if (!token || token.length < 20 || token.length > 200) return null;
  const { rows } = await db.query(
    `SELECT b.*, r.name AS room_name FROM room_boards b LEFT JOIN rooms r ON r.id = b.room_id
      WHERE b.token_hash = $1 AND b.is_active = true`, [sha(token)]);
  return rows[0] || null;
}
/** What a board (or Roost) may know about a board. Never the token or the code. */
function publicBoard(b) {
  return {
    id: b.id, name: b.name, kind: b.kind, room_id: b.room_id, room: b.room_name || null,
    privacy: b.privacy, theme: b.theme, rotate_seconds: b.rotate_seconds,
    fob_reader: !!b.tap_reader_id && b.reader_active !== false,
  };
}

// ── Reading: one function per widget ───────────────────────────────────────
// ctx = { db, board, now, t (londonParts), names (bool), detail (bool), office (bool) }

/** Children signed in right now (not absent, not signed out), with their room. */
async function childrenIn(ctx, roomId) {
  const { rows } = await ctx.db.query(
    `SELECT DISTINCT ON (c.id) c.id, c.first_name, c.preferred_name, c.last_name, c.date_of_birth, c.room_id, a.sign_in_time
       FROM attendance a JOIN children c ON c.id = a.child_id
      WHERE a.date = $1::date AND a.sign_in_time IS NOT NULL AND a.sign_out_time IS NULL
        AND COALESCE(a.absent,false) = false AND COALESCE(c.is_demo,false) = false
        AND ($2::int IS NULL OR c.room_id = $2::int)
      ORDER BY c.id, a.sign_in_time DESC`, [ctx.t.date, roomId || null]);
  return rows;
}

async function wClock(ctx) {
  return { board: ctx.board.name, room: ctx.board.room_name || null };
}

async function wRoomNow(ctx) {
  const TAP = require('./tap-readers');
  const OFF = require('./offratio');
  const ratioEngine = require('../services/ratio-engine');
  const { countsOnRatio } = require('./ratio-eligibility');
  const live = await TAP.liveRooms(ctx.db, ctx.now);
  const exp0 = await OFF.expectedForDay(ctx.db, ctx.t.date).catch(() => ({ kids: [], reported_off_by_room: {} }));   // b782: reported-off children still count as expected
  const expected = exp0.kids;
  const shifts = await OFF.shiftsForDay(ctx.db, ctx.t.date).catch(() => []);
  const ratios = await ratioEngine.getRatios(ctx.db);
  // Who has clocked in today, for a room with no fob reader of its own.
  const { rows: clocked } = await ctx.db.query(
    `SELECT DISTINCT ON (c.staff_id) c.staff_id, c.event_type FROM staff_clock_events_current c
      WHERE (c.event_time AT TIME ZONE '${TZ}')::date = $1::date ORDER BY c.staff_id, c.event_time DESC, c.id DESC`, [ctx.t.date]).catch(() => ({ rows: [] }));
  const inNow = new Set(clocked.filter(c => c.event_type === 'clock_in').map(c => c.staff_id));

  const rooms = live.rooms.filter(r => ctx.office || r.room_id === ctx.board.room_id).map(r => {
    const exp = expected.filter(c => c.room_id === r.room_id);
    const roomShifts = shifts.filter(s => s.room_id === r.room_id);
    let staff = r.staff.map(s => ({ name: s.name, counts: s.counts_on_ratio })), source = 'taps', counting = r.staff_counting;
    if (r.status === 'no_reader') {
      // No reader by this room's door: fall back to the rota, kept to people who have clocked in.
      const on = roomShifts.filter(s => inNow.has(s.staff_id));
      staff = on.map(s => ({ name: staffName(s), counts: countsOnRatio(s) }));
      counting = on.filter(countsOnRatio).length; source = 'rota';
    }
    // If everyone expected today were in, how many staff would the room need?
    const bands = { under2: 0, two: 0, threePlus: 0 };
    for (const c of exp) if (c.date_of_birth) bands[ratioEngine.ageBandOn(new Date(c.date_of_birth).toLocaleDateString('en-CA', { timeZone: TZ }), ctx.t.date)]++;
    const fullRequired = ratioEngine.requiredStaff(bands, ratios);
    let state = 'ok';
    if (r.children === 0) state = 'empty';
    else if (counting < r.required) state = 'short';
    else if (exp.length > r.children && counting < fullRequired) state = 'tight';
    // The next planned break that has not started yet (rota break_start).
    const next = roomShifts.map(s => ({ name: staffName(s), at: (s.break_start || '').slice(0, 5), m: minsOf(s.break_start), mins: s.break_mins || null }))
      .filter(b => b.m != null && b.m >= ctx.t.minutes - 5).sort((a, b) => a.m - b.m)[0] || null;
    return {
      room_id: r.room_id, room: r.room, children_in: r.children, children_expected: Math.max(exp.length, r.children), reported_off: exp0.reported_off_by_room[String(r.room_id)] || 0,
      staff, staff_counting: counting, staff_needed: r.required, short_by: Math.max(0, r.required - counting),
      state, staff_source: source,
      next_break: next ? { name: next.name, at: next.at, mins: next.mins } : null,
    };
  });
  return { rooms };
}

async function wDueSoon(ctx) {
  const db = ctx.db, roomId = ctx.office ? null : ctx.board.room_id, now = ctx.now;
  const kids = await childrenIn(ctx, roomId);
  const ids = kids.map(k => k.id);
  const byId = new Map(kids.map(k => [k.id, k]));
  const out = { sleep: [], nappies: [], meals: [], medicine: null, reports: null, can_tick: ctx.names && !ctx.office };
  const who = id => ctx.names ? { child_id: id, name: childName(byId.get(id)) } : {};

  // ── Sleep checks: who is asleep and when the next check is due (src/lib/sleep-due.js, task 638,
  // the same answer the sleep chart in Nest gives).
  const SLEEP = require('./sleep-due');
  const every = await SLEEP.every(db);
  for (const { child_id, ...c } of await SLEEP.sleeping(db, { childIds: ids, now: new Date(now), everyMin: every })) {
    out.sleep.push(Object.assign(c, who(child_id)));
  }
  out.sleep_every = every;

  // ── Nappies. "In nappies" = under two, or a nappy (not the toilet) written down in the
  // last 30 days. Due this many hours after the last change today, or after arriving.
  const hours = Math.max(1, Number(await setting(db, 'board_nappy_hours', '3')) || 3);
  if (ids.length) {
    const { rows: nap } = await db.query(
      `SELECT child_id,
              max(occurred_at) FILTER (WHERE (occurred_at AT TIME ZONE '${TZ}')::date = $2::date) AS last_today,
              bool_or(COALESCE(nappy_state,'') <> 'toilet') AS wears
         FROM diary_entries
        WHERE child_id = ANY($1::int[]) AND entry_type = 'nappy' AND deleted_at IS NULL
          AND occurred_at >= now() - interval '30 days'
        GROUP BY child_id`, [ids, ctx.t.date]);
    const n = new Map(nap.map(r => [r.child_id, r]));
    for (const k of kids) {
      const r = n.get(k.id);
      const months = k.date_of_birth ? (now - new Date(k.date_of_birth)) / (30.44 * 86400000) : 99;
      if (!(months < 24 || (r && r.wears))) continue;
      const from = new Date((r && r.last_today) || k.sign_in_time);
      const due = new Date(from.getTime() + hours * 3600000);
      if (due - now > 30 * 60000) continue;                 // not within half an hour of being due
      out.nappies.push(Object.assign({ last: r && r.last_today ? hhmmOf(r.last_today) : null, due: hhmmOf(due),
        over_mins: Math.max(0, Math.round((now - due) / 60000)), _due: due.getTime() }, who(k.id)));
    }
    out.nappies.sort((a, b) => a._due - b._due).forEach(s => delete s._due);
  }
  out.nappy_hours = hours;

  // ── Meals: the two the tablets already chase (lunch 11:45, tea 15:45), counted against who is in.
  const MEALS = [{ meal: 'lunch', label: 'Lunch', at: '11:45' }, { meal: 'tea', label: 'Tea', at: '15:45' }];
  if (ids.length) {
    const { rows: fed } = await db.query(
      `SELECT food_meal, count(DISTINCT child_id)::int AS n FROM diary_entries
        WHERE child_id = ANY($1::int[]) AND entry_type = 'food' AND deleted_at IS NULL
          AND (occurred_at AT TIME ZONE '${TZ}')::date = $2::date GROUP BY food_meal`, [ids, ctx.t.date]);
    for (const m of MEALS) {
      const done = (fed.find(f => f.food_meal === m.meal) || { n: 0 }).n;
      const mAt = minsOf(m.at);
      if (ctx.t.minutes < mAt - 45 || ctx.t.minutes > mAt + 150) continue;   // shown from 45 minutes before
      out.meals.push({ meal: m.meal, label: m.label, at: m.at, written: done, total: ids.length, done: done >= ids.length });
    }
  }

  // ── Medicine: Wren holds no dose times, so this is "how many children have medicine here
  // today" and how many doses are written down. Never the medicine, never the dose.
  if (ids.length) {
    const consent = await db.query(
      `SELECT DISTINCT child_id FROM parent_medicine_consents
        WHERE child_id = ANY($1::int[]) AND status IN ('submitted','acknowledged')
          AND $2::date BETWEEN COALESCE(valid_from, $2::date) AND COALESCE(valid_to, $2::date)`, [ids, ctx.t.date]).catch(() => ({ rows: [] }));
    const given = await db.query(
      `SELECT count(*)::int AS n FROM medicine_records
        WHERE child_id = ANY($1::int[]) AND (COALESCE(time_given, created_at) AT TIME ZONE '${TZ}')::date = $2::date`, [ids, ctx.t.date]).catch(() => ({ rows: [{ n: 0 }] }));
    if (consent.rows.length || given.rows[0].n) {
      out.medicine = { children: consent.rows.length, given_today: given.rows[0].n };
      if (ctx.detail) out.medicine.names = consent.rows.map(r => childName(byId.get(r.child_id)));
    }
  }

  // ── 2-year checks and reports: the report cycle's own list, for this room.
  try {
    const RC = require('./report-cycle');
    const sched = await cached('rc:' + (roomId || 'all'), 10 * 60000, () => RC.buildSchedule(db, roomId ? { room_id: roomId } : {}));
    const rows = RC.dueRows(sched, { states: ['overdue', 'due'] });
    const rep = { two_year: { due: 0, overdue: 0 }, other: { due: 0, overdue: 0 }, list: [] };
    for (const r of rows) {
      const g = r.format === 'two_year_check' ? rep.two_year : rep.other;
      g[r.state === 'overdue' ? 'overdue' : 'due']++;
      if (ctx.names && rep.list.length < 40) {
        const parts = String(r.child_name || '').trim().split(/\s+/);
        rep.list.push({ name: childName({ first_name: parts[0], last_name: parts.length > 1 ? parts[parts.length - 1] : '' }),
          what: r.format_label || r.format, state: r.state, due_on: r.due_on });
      }
    }
    if (rows.length) out.reports = rep;
  } catch (_) { /* the report cycle is not set up on this Wren */ }
  return out;
}

async function wToday(ctx) {
  const db = ctx.db, K = require('./kitchen-simple');
  const roomId = ctx.office ? null : ctx.board.room_id;
  const out = { menu: null, swaps: null, activities: [], viewings: [], visitors_here: 0, outings: [] };
  try {
    const m = await K.todaysMenu(db, ctx.t.date);
    if (!m.weekend && (m.lunch || m.pudding)) {
      const isBaby = /bab/i.test(ctx.board.room_name || '');
      const use = (isBaby && m.baby) ? m.baby : m;
      out.menu = { lunch: use.lunch || null, pudding: use.pudding || null, other_room: (ctx.office && m.baby) ? m.baby : null };
    }
  } catch (_) { /* no menu */ }
  try {
    const ab = await cached('allergen:' + ctx.t.date, 5 * 60000, () => K.allergenBoard(db, ctx.t.date));
    const cl = ab.clashes || [];
    if (cl.length) {
      const { rows } = await db.query('SELECT id, first_name, preferred_name, last_name, room_id FROM children WHERE id = ANY($1::int[])', [cl.map(c => c.id)]);
      const mine = rows.filter(r => !roomId || r.room_id === roomId);
      out.swaps = { count: mine.length };
      if (ctx.detail && !ctx.office) out.swaps.names = mine.map(childName);
      if (ctx.office) {
        const { rows: rooms } = await db.query('SELECT id, name FROM rooms ORDER BY id');
        out.swaps.rooms = rooms.map(r => ({ room: r.name, count: rows.filter(x => x.room_id === r.id).length }));
      }
    } else out.swaps = { count: 0 };
  } catch (_) { /* kitchen tables not here */ }
  try {
    const { rows } = await db.query(
      `SELECT pa.slot, COALESCE(NULLIF(pa.custom_title,''), NULLIF(pa.title,''), 'Activity') AS title
         FROM planned_activities pa
        WHERE pa.plan_date = $1::date AND COALESCE(pa.scope,'group') = 'group' AND pa.child_id IS NULL
          AND COALESCE(pa.status,'planned') <> 'cancelled' AND ($2::int IS NULL OR pa.room_id = $2::int)
        ORDER BY pa.slot NULLS LAST, pa.id LIMIT 8`, [ctx.t.date, roomId]);
    out.activities = rows.map(r => ({ slot: r.slot || null, title: String(r.title).slice(0, 80) }));
  } catch (_) { /* none */ }
  try {
    const { rows } = await db.query(
      `SELECT v.start_time, v.status, r.name AS room FROM viewings v LEFT JOIN rooms r ON r.id = v.room_id
        WHERE v.slot_date = $1::date AND v.status IN ('requested','confirmed','attended') AND ($2::int IS NULL OR v.room_id = $2::int OR v.room_id IS NULL)
        ORDER BY v.start_time`, [ctx.t.date, roomId]);
    out.viewings = rows.map(r => ({ at: String(r.start_time || '').slice(0, 5), room: r.room || null, confirmed: r.status !== 'requested' }));
  } catch (_) { /* none */ }
  try {
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM visitor_log WHERE (arrived_at AT TIME ZONE '${TZ}')::date = $1::date AND left_at IS NULL`, [ctx.t.date]);
    out.visitors_here = rows[0].n;
  } catch (_) { /* none */ }
  try {
    const { rows } = await db.query(
      `SELECT o.destination, to_char(o.departure_time,'HH24:MI') AS dep, to_char(o.return_time,'HH24:MI') AS ret,
              COALESCE(array_length(o.child_ids,1),0) AS children, COALESCE(array_length(o.staff_ids,1),0) AS staff
         FROM outings o WHERE o.date = $1::date AND ($2::int IS NULL OR o.room_id = $2::int OR o.room_id IS NULL) ORDER BY o.departure_time NULLS LAST`, [ctx.t.date, roomId]);
    out.outings = rows.map(r => ({ where: String(r.destination || 'Outing').slice(0, 60), leave: r.dep, back: r.ret, children: r.children, staff: r.staff }));
  } catch (_) { /* none */ }
  return out;
}

async function wNotices(ctx) {
  const { rows } = await ctx.db.query(
    `SELECT id, title, body, pinned, (image IS NOT NULL) AS has_image, starts_at, expires_at, updated_at
       FROM board_notices
      WHERE archived_at IS NULL AND starts_at <= now() AND (expires_at IS NULL OR expires_at > now())
        AND (board_ids IS NULL OR $1::int = ANY(board_ids))
      ORDER BY pinned DESC, starts_at DESC, id DESC LIMIT 12`, [ctx.board.id]);
  return { notices: rows.map(r => ({ id: r.id, title: r.title, body: r.body, pinned: r.pinned, has_image: r.has_image,
    v: new Date(r.updated_at).getTime(), until: r.expires_at ? new Date(r.expires_at).toLocaleDateString('en-CA', { timeZone: TZ }) : null })) };
}

/** Approved time off covering a day: first names only, and "Holiday" or just "Off". */
async function offOn(db, from, to) {
  const { rows } = await db.query(
    `SELECT s.first_name, s.preferred_name, a.start_date::text AS start_date, a.end_date::text AS end_date,
            (COALESCE(a.request_type,'') = 'holiday') AS holiday, a.half_day
       FROM absence_requests a JOIN staff s ON s.id = a.staff_id
      WHERE a.status = 'approved' AND a.start_date <= $2::date AND a.end_date >= $1::date
        AND s.is_active = true AND COALESCE(s.is_demo,false) = false
      ORDER BY a.start_date, s.first_name`, [from, to]);
  return rows;
}

async function wRota(ctx) {
  const OFF = require('./offratio');
  const shifts = await OFF.shiftsForDay(ctx.db, ctx.t.date);
  const { rows: rooms } = await ctx.db.query('SELECT id, name FROM rooms ORDER BY id');
  const row = s => ({ name: staffName(s), from: (s.planned_start || '').slice(0, 5), to: (s.planned_end || '').slice(0, 5), label: s.label || null });
  const byTime = (a, b) => String(a.planned_start).localeCompare(String(b.planned_start)) || staffName(a).localeCompare(staffName(b));
  const groups = [];
  for (const r of rooms) {
    if (!ctx.office && r.id !== ctx.board.room_id) continue;
    groups.push({ room: r.name, staff: shifts.filter(s => s.room_id === r.id).sort(byTime).map(row) });
  }
  if (ctx.office) {
    const other = shifts.filter(s => !rooms.some(r => r.id === s.room_id)).sort(byTime).map(row);
    if (other.length) groups.push({ room: 'Office and kitchen', staff: other });
  }
  const off = (await offOn(ctx.db, ctx.t.date, ctx.t.date).catch(() => [])).map(a => staffName(a));
  return { groups, off: [...new Set(off)] };
}

async function wSignWeek(ctx) {
  const SIGN = require('./signing-week');
  let data;
  try { data = await cached('sign:content', 10 * 60000, () => SIGN.loadContent(ctx.db)); } catch (_) { return { sign: null }; }
  const rooms = await SIGN.roomSigns(ctx.db, data);
  const mine = rooms.find(r => r.room_id === ctx.board.room_id) || rooms[0];
  if (!mine || !mine.sign) return { sign: null };
  const s = SIGN.publicSign(mine.sign);
  // Words only. The video is a link to another website, which a wall screen does not open.
  return { sign: { word: s.word, how: s.how || null, tip: s.tip || null, when: s.when || null }, room: ctx.office ? mine.name : null };
}

async function wBirthdays(ctx) {
  const db = ctx.db, out = { today: [], week: [] };
  const end = addDays(ctx.t.date, 7);
  const optOut = String(await setting(db, 'board_birthday_optout_child_ids', '')).split(',').map(Number).filter(Boolean);
  const kidsOn = isOn(await setting(db, 'board_birthdays_children', 'on'));
  const people = [];
  if (kidsOn && ctx.names) {
    const { operationalChildFilter } = require('../utils/enrolment');
    const { rows } = await db.query(
      `SELECT c.id, c.first_name, c.preferred_name, c.date_of_birth::text AS dob FROM children c
        WHERE ${operationalChildFilter('c')} AND COALESCE(c.is_demo,false) = false AND c.date_of_birth IS NOT NULL
          AND ($1::int IS NULL OR c.room_id = $1::int)`, [ctx.office ? null : ctx.board.room_id]);
    for (const r of rows) if (!optOut.includes(r.id)) people.push({ name: firstOf(r), dob: r.dob, child: true });
  }
  // Staff are opt-IN (staff.birthday_on_calendar), and never with an age.
  const st = await db.query(
    `SELECT first_name, preferred_name, date_of_birth::text AS dob FROM staff
      WHERE is_active = true AND COALESCE(is_demo,false) = false AND COALESCE(birthday_on_calendar,false) = true AND date_of_birth IS NOT NULL`).catch(() => ({ rows: [] }));
  for (const r of st.rows) people.push({ name: staffName(r), dob: r.dob, child: false });
  for (let i = 0; i <= 7; i++) {
    const d = addDays(ctx.t.date, i), md = d.slice(5);
    for (const p of people) {
      const pmd = p.dob.slice(5) === '02-29' && !isLeap(Number(d.slice(0, 4))) ? '02-28' : p.dob.slice(5);
      if (pmd !== md) continue;
      const age = Number(d.slice(0, 4)) - Number(p.dob.slice(0, 4));
      const row = { name: p.name, age: p.child && age > 0 && age < 8 ? age : null, staff: !p.child };
      if (i === 0) out.today.push(row);
      else out.week.push(Object.assign(row, { day: DAY_NAMES[new Date(d + 'T12:00:00Z').getUTCDay() || 7] }));
    }
  }
  out.children_counted = ctx.names ? null : true;
  return out;
  function isLeap(y) { return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; }
}

const WMO = { 0: ['Clear', '☀️'], 1: ['Mostly clear', '🌤️'], 2: ['Some cloud', '⛅'], 3: ['Cloudy', '☁️'], 45: ['Fog', '🌫️'], 48: ['Fog', '🌫️'],
  51: ['Drizzle', '🌦️'], 53: ['Drizzle', '🌦️'], 55: ['Drizzle', '🌦️'], 56: ['Freezing drizzle', '🌧️'], 57: ['Freezing drizzle', '🌧️'],
  61: ['Light rain', '🌧️'], 63: ['Rain', '🌧️'], 65: ['Heavy rain', '🌧️'], 66: ['Freezing rain', '🌧️'], 67: ['Freezing rain', '🌧️'],
  71: ['Light snow', '🌨️'], 73: ['Snow', '🌨️'], 75: ['Heavy snow', '❄️'], 77: ['Snow', '🌨️'], 80: ['Showers', '🌦️'], 81: ['Showers', '🌦️'], 82: ['Heavy showers', '⛈️'],
  85: ['Snow showers', '🌨️'], 86: ['Snow showers', '🌨️'], 95: ['Thunder', '⛈️'], 96: ['Thunder and hail', '⛈️'], 99: ['Thunder and hail', '⛈️'] };

/** What to do about the weather outdoors, from the numbers alone. */
function outdoorAdvice({ temp, feels, max, rain, uv, wind }) {
  const tips = [];
  const cold = Math.min(temp, feels);
  if (cold <= 2) tips.push('Very cold: coats, hats and gloves, and keep it short');
  else if (cold <= 8) tips.push('Coats, hats and gloves');
  else if (cold <= 13) tips.push('Coats on');
  if (rain >= 60) tips.push('Rain likely: waterproofs and wellies');
  else if (rain >= 30) tips.push('Might rain: take waterproofs');
  if (uv >= 6) tips.push('Strong sun: sun cream, hats, shade, and stay in from 11 to 3');
  else if (uv >= 3) tips.push('Sun cream and hats');
  if (max >= 27) tips.push('Hot: water out, shade, shorter time outside');
  if (wind >= 50) tips.push('Very windy: check the garden first');
  if (!tips.length) tips.push('Good for outdoors');
  return tips;
}
async function wWeather(ctx) {
  if (!isOn(await setting(ctx.db, 'board_weather', 'on'))) return { off: true };
  const lat = Number(await setting(ctx.db, 'board_weather_lat', '51.5154')), lon = Number(await setting(ctx.db, 'board_weather_lon', '-0.3190'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { off: true };
  const w = await cached('weather:' + lat + ',' + lon, 20 * 60000, async () => {
    // Open-Meteo: no key, no account. The only thing sent is the two coordinates.
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}` +
      '&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m' +
      '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,uv_index_max,sunrise,sunset&timezone=Europe%2FLondon&forecast_days=1';
    const r = await fetch(u, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error('weather ' + r.status);
    return r.json();
  }, 3 * 60000);
  const c = w.current || {}, d = w.daily || {};
  const v = { temp: Math.round(c.temperature_2m), feels: Math.round(c.apparent_temperature), max: Math.round((d.temperature_2m_max || [])[0]),
    min: Math.round((d.temperature_2m_min || [])[0]), rain: Math.round((d.precipitation_probability_max || [])[0] || 0),
    uv: Math.round((d.uv_index_max || [])[0] || 0), wind: Math.round(c.wind_speed_10m || 0) };
  if (!Number.isFinite(v.temp)) throw new Error('weather: no reading');
  const [text, icon] = WMO[c.weather_code] || ['', '🌡️'];
  return Object.assign(v, { text, icon, tips: outdoorAdvice(v),
    sunrise: String((d.sunrise || [])[0] || '').slice(11, 16) || null, sunset: String((d.sunset || [])[0] || '').slice(11, 16) || null });
}

async function wFireDrill(ctx) {
  const { rows } = await ctx.db.query(`SELECT drill_date::text AS last, next_drill_due::text AS due FROM fire_drills ORDER BY drill_date DESC LIMIT 1`);
  if (!rows.length) return { last: null, due: null, state: 'none' };
  const due = rows[0].due || addDays(rows[0].last, 91);
  const days = Math.round((new Date(due + 'T12:00:00Z') - new Date(ctx.t.date + 'T12:00:00Z')) / 86400000);
  return { last: rows[0].last, due, days, state: days < 0 ? 'overdue' : (days <= 14 ? 'soon' : 'ok') };
}

async function wKitchenChecks(ctx) {
  const K = require('./kitchen-simple');
  if (!K.isWeekday(ctx.t.date)) return { closed: true };
  const st = await K.checksStatus(ctx.db, ctx.t.date);
  const one = (s, dueMin) => {
    const x = st[s] || {};
    const due = `${String(Math.floor(dueMin / 60)).padStart(2, '0')}:${String(dueMin % 60).padStart(2, '0')}`;
    return { done: !!x.done, answered: x.answered || 0, total: x.total || 0, at: x.completed_hhmm || null, due_by: due,
      late: !x.done && ctx.t.minutes > dueMin, problems: Array.isArray(x.problems) ? x.problems.length : (Number(x.problems) || 0) };
  };
  return { opening: one('opening', K.OPENING_DUE_MIN), closing: one('closing', K.CLOSING_DUE_MIN) };
}

async function wWhatsNew(ctx) {
  const { rows } = await ctx.db.query(
    `SELECT title, summary, COALESCE(release_date::text, (published_at AT TIME ZONE '${TZ}')::date::text) AS day
       FROM wren_updates WHERE archived_at IS NULL AND audience = ANY('{all,staff}') AND published_at <= now()
      ORDER BY published_at DESC LIMIT 1`);
  return { update: rows[0] ? { title: rows[0].title, summary: rows[0].summary ? String(rows[0].summary).slice(0, 400) : null, day: rows[0].day } : null };
}

// ── Office-only ────────────────────────────────────────────────────────────
async function wGateTimes(ctx) {
  const mon = mondayOf(ctx.t.date, ctx.t.dow);
  // The gate logs some events twice under a different record number, so an "opening"
  // is one distinct (time, method, direction).
  const { rows } = await ctx.db.query(
    `SELECT day::text AS day, to_char(min(lt), 'HH24:MI') AS first, to_char(max(lt), 'HH24:MI') AS last, count(*)::int AS openings
       FROM (SELECT DISTINCT (event_time AT TIME ZONE '${TZ}')::date AS day, (event_time AT TIME ZONE '${TZ}') AS lt, method, direction
               FROM gate_access_log
              WHERE source = 'dahua_gate' AND event_time >= ($1::date::timestamp AT TIME ZONE '${TZ}')
                AND event_time < (($2::date + 1)::timestamp AT TIME ZONE '${TZ}')) e
      GROUP BY day ORDER BY day`, [mon, ctx.t.date]);
  const latest = await ctx.db.query(`SELECT max(event_time) AS at FROM gate_access_log WHERE source = 'dahua_gate'`);
  const days = [];
  for (let d = mon; d <= ctx.t.date; d = addDays(d, 1)) {
    const r = rows.find(x => x.day === d);
    days.push({ day: d, name: DAY_NAMES[new Date(d + 'T12:00:00Z').getUTCDay() || 7], first: r ? r.first : null, last: r ? r.last : null, openings: r ? r.openings : 0 });
  }
  const today = days[days.length - 1];
  // The copy from the gate runs once a night, so "today" fills in tomorrow unless it has been run by hand.
  return { today, week: days, copied_to: latest.rows[0].at ? new Date(latest.rows[0].at).toLocaleDateString('en-CA', { timeZone: TZ }) + ' ' + hhmmOf(latest.rows[0].at) : null };
}

async function wEnquiries(ctx) {
  const out = { viewings: [], new_today: 0, new_week: 0 };
  const v = await ctx.db.query(
    `SELECT v.start_time, v.status, r.name AS room FROM viewings v LEFT JOIN rooms r ON r.id = v.room_id
      WHERE v.slot_date = $1::date AND v.status IN ('requested','confirmed','attended','no_show') ORDER BY v.start_time`, [ctx.t.date]).catch(() => ({ rows: [] }));
  out.viewings = v.rows.map(r => ({ at: String(r.start_time || '').slice(0, 5), room: r.room || null, status: r.status }));
  const e = await ctx.db.query(
    `SELECT count(*) FILTER (WHERE (created_at AT TIME ZONE '${TZ}')::date = $1::date)::int AS today,
            count(*) FILTER (WHERE (created_at AT TIME ZONE '${TZ}')::date >= $2::date)::int AS week
       FROM enquiries WHERE created_at >= now() - interval '8 days'`, [ctx.t.date, mondayOf(ctx.t.date, ctx.t.dow)]).catch(() => ({ rows: [{ today: 0, week: 0 }] }));
  out.new_today = e.rows[0].today; out.new_week = e.rows[0].week;
  return out;
}

async function wAbsences(ctx) {
  const fri = addDays(mondayOf(ctx.t.date, ctx.t.dow), 4);
  const rows = await offOn(ctx.db, ctx.t.date, fri < ctx.t.date ? ctx.t.date : fri);
  const fmt = a => ({ name: staffName(a), what: a.holiday ? 'Holiday' : 'Off', from: a.start_date, to: a.end_date, half_day: a.half_day || null });
  return { today: rows.filter(a => a.start_date <= ctx.t.date && a.end_date >= ctx.t.date).map(fmt),
           later: rows.filter(a => a.start_date > ctx.t.date).map(fmt) };
}

async function wTasksDue(ctx) {
  const { rows } = await ctx.db.query(
    `SELECT count(*) FILTER (WHERE status IN ('open','in_progress') AND due_date = $1::date)::int AS today,
            count(*) FILTER (WHERE status IN ('open','in_progress') AND due_date < $1::date)::int AS overdue,
            count(*) FILTER (WHERE status = 'done' AND (updated_at AT TIME ZONE '${TZ}')::date = $1::date)::int AS done_today
       FROM tasks WHERE archived_at IS NULL AND COALESCE(is_project,false) = false AND COALESCE(category,'nursery') = 'nursery'`, [ctx.t.date]);
  return rows[0];
}

const BUILDERS = {
  clock: wClock, room_now: wRoomNow, due_soon: wDueSoon, today: wToday, notices: wNotices, rota: wRota, sign_week: wSignWeek,
  birthdays: wBirthdays, weather: wWeather, fire_drill: wFireDrill, kitchen_checks: wKitchenChecks, whats_new: wWhatsNew,
  gate_times: wGateTimes, enquiries: wEnquiries, absences: wAbsences, tasks_due: wTasksDue,
};

// A small in-process cache for the slow or outside reads (weather, the report cycle, the signs).
const _cache = new Map();
async function cached(key, ms, fn, failMs) {
  const hit = _cache.get(key);
  if (hit && hit.until > Date.now()) { if (hit.err) throw hit.err; return hit.value; }
  try {
    const value = await fn();
    _cache.set(key, { value, until: Date.now() + ms });
    return value;
  } catch (err) {
    if (failMs) _cache.set(key, { err, until: Date.now() + failMs });
    throw err;
  }
}
function clearCache() { _cache.clear(); }

/**
 * Everything a board shows, for the widget types asked for.
 * A widget that cannot be read comes back as { unavailable: true } and the rest still load.
 */
async function boardData(db, board, types, now = new Date()) {
  const t = londonParts(now);
  const office = board.kind === 'office';
  const ctx = { db, board, now, t, office, names: board.privacy !== 'counts', detail: board.privacy === 'detail' };
  const widgets = {};
  await Promise.all(types.map(async type => {
    const def = WIDGETS[type], fn = BUILDERS[type];
    if (!def || !fn || (def.office && !office)) return;
    try { widgets[type] = await fn(ctx); }
    catch (e) {
      if (e && e.code !== '42P01' && e.code !== '42703') console.error('[board] ' + type + ':', e.message);
      widgets[type] = { unavailable: true };
    }
  }));
  return { at: now.toISOString(), date: t.date, time: t.hhmm, widgets };
}

module.exports = {
  WIDGETS, COLS, ROWS, MAX_PAGES, MAX_WIDGETS, ENROL_CODE_MINUTES,
  defaultLayout, cleanLayout, layoutTypes,
  sha, newToken, newEnrolCode, tokenFrom, boardForToken, publicBoard,
  boardData, childrenIn, childName, staffName, londonParts, hhmmOf, setting, isOn, outdoorAdvice, clearCache,
};
