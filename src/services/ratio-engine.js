
// STATUTORY defaults (EYFS): under-2 → 1:3, 2yr → 1:5, 3yr+ → 1:8. These are the
// fallback for any setting WITHOUT a `ratios` row (important for self-host installs).
const RATIOS = { under2: 3, two: 5, threePlus: 8 };
// One definition of ratio eligibility, shared with the rota's per-slot view.
const { countsOnRatio } = require('../lib/ratio-eligibility');
// b712 — one answer to "is the nursery open?": bank_holidays + settings.closure_dates.
const closures = require('../lib/closures');
const SPARE_BUFFER = 1;            // Q6: keep one spare staff above the requirement
const MAX_BLOCK_DAYS = 14;         // Q9
const LOOKBACK_WEEKS = 8;          // booking-pattern derivation window
const SEARCH_HORIZON_DAYS = 90;    // how far ahead to look for nearest passing dates

// b594 (2026-11-16): pure string/integer maths, no Date object — the engine
// used to build `new Date(dateStr)`/`new Date(dob)` and read getFullYear()/
// getMonth()/getDate() off them. Date's string constructor parses 'YYYY-MM-DD'
// at UTC midnight, but those getters are LOCAL, so on a host whose container
// timezone is not UTC this silently drifts (verified UTC on wren-ladn-dev/
// wren-ladn today, so no live numbers changed — but the next TZ change to the
// container would have moved a child's band without anyone touching this file).
// Whole-years-on-a-date is the same string arithmetic ageYearsAt() below
// already uses safely — ageBandOn now shares it instead of its own Date path.
function ageBandOn(dob, dateStr) {
  // b691 (2026-12-02): pg hands a DATE column over as a Date object, and String(Date) is
  // "Tue Jan 05 2025 …", which parsed to NaN and put EVERY child in the 3-and-over band (1:8).
  // A Date is read by its local year/month/day (pg builds it at local midnight); a string as before.
  if (dob instanceof Date) dob = `${dob.getFullYear()}-${String(dob.getMonth() + 1).padStart(2, '0')}-${String(dob.getDate()).padStart(2, '0')}`;
  const [by, bm, bd] = String(dob).slice(0, 10).split('-').map(Number);
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  let yrs = y - by;
  if (m < bm || (m === bm && d < bd)) yrs--;
  if (yrs < 2) return 'under2';
  if (yrs < 3) return 'two';
  return 'threePlus';
}

// Configurable ratios (2026-08-03). A setting can run stricter than statutory.
// LADN runs the EYFS statutory ratios (2yr 1:5) — see b594 EYFS research in
// ladn-ready/logs/b594-eyfs-research.md. `ratios` is the {under2,two,threePlus} object from
// getRatios(db); when omitted we fall back to the statutory RATIOS constant so every
// existing synchronous caller keeps its previous behaviour unchanged.
//
// ── b567 (2026-11-06) — ROUNDING MODE. Read this before changing it. ────────
// There are two defensible ways to turn a room's age bands into a staff number,
// and they do not always agree:
//
//   per_band  (the default, and what Wren has always done)
//             ceil(u2/R.under2) + ceil(two/R.two) + ceil(threePlus/R.threePlus)
//             Each band is rounded up on its own. STRICTER: 13 twos + 11 threes
//             at 1:5 / 1:8 is ceil(2.6)=3 plus ceil(1.375)=2 → 5.
//
//   combined  ceil(u2/R.under2 + two/R.two + threePlus/R.threePlus)
//             The fractional parts are added before one rounding. This is how
//             the EYFS whole-provision ratio is usually calculated in practice:
//             the same 13 + 11 is ceil(3.975) → 4.
//
// The mode travels ON THE RATIOS OBJECT (`ratios.rounding`), set once by
// getRatios(db) from settings key `ratios_rounding`. That is deliberate: every
// caller that already does `requiredStaff(counts, await getRatios(db))` — the
// absence gatekeeper, offratio's per-slot check, the register, the rota and the
// b567 caps — picks up the setting with no call-site change, so the five of them
// cannot drift apart. A caller that passes no ratios still gets statutory +
// per_band, exactly as before. `mode` is a third-argument override for tests.
const ROUNDING_MODES = ['per_band', 'combined'];
function requiredStaff(counts, ratios, mode) {
  const R = ratios || RATIOS;
  const u2 = (counts.under2 || 0) / R.under2;
  const tw = (counts.two || 0) / R.two;
  const tp = (counts.threePlus || 0) / R.threePlus;
  const rounding = ROUNDING_MODES.includes(mode) ? mode
    : (ROUNDING_MODES.includes(R.rounding) ? R.rounding : 'per_band');
  // Round the sum to 9 places first: 1/5ths and 1/3rds are not exact in binary, and
  // e.g. 0.4 + 0.6 can come out as 1.0000000000000002, which would ceil to a whole
  // extra member of staff.
  if (rounding === 'combined') return Math.ceil(Number((u2 + tw + tp).toFixed(9)));
  return Math.ceil(u2) + Math.ceil(tw) + Math.ceil(tp);
}

// Runtime ratio config: reads settings key 'ratios' (JSON {under2,two,threePlus}),
// cached briefly so the absence gatekeeper / rota don't hammer the DB. Any missing
// or non-positive value falls back to the statutory default for that band, so a
// partial/absent row can never produce a divide-by-zero or a laxer-than-statutory
// number by accident.
let _ratiosCache = null, _ratiosCacheAt = 0;
const RATIOS_TTL_MS = 60000;   // 60s — config changes rarely; refresh is cheap
function _sanitiseRatios(parsed) {
  const pick = (v, def) => (Number(v) > 0 ? Number(v) : def);
  return {
    under2:    pick(parsed && parsed.under2,    RATIOS.under2),
    two:       pick(parsed && parsed.two,       RATIOS.two),
    threePlus: pick(parsed && parsed.threePlus, RATIOS.threePlus),
  };
}
async function getRatios(db) {
  const now = Date.now();
  if (_ratiosCache && (now - _ratiosCacheAt) < RATIOS_TTL_MS) return _ratiosCache;
  let r = { ...RATIOS };
  r.rounding = 'per_band';
  try {
    const { rows } = await db.query(
      "SELECT key, value FROM settings WHERE key IN ('ratios','ratios_rounding')");
    const byKey = {};
    for (const row of rows) byKey[row.key] = row.value;
    if (byKey.ratios) {
      const parsed = typeof byKey.ratios === 'string' ? JSON.parse(byKey.ratios) : byKey.ratios;
      r = { ..._sanitiseRatios(parsed), rounding: r.rounding };
    }
    const mode = byKey.ratios_rounding == null ? null : String(byKey.ratios_rounding).trim();
    if (ROUNDING_MODES.includes(mode)) r.rounding = mode;
  } catch (e) { /* schema/parse issue → statutory default (never throws) */ }
  _ratiosCache = r; _ratiosCacheAt = now;
  return r;
}
/** b567 — drop the 60s ratios cache, so a settings write is visible immediately. */
function clearRatiosCache() { _ratiosCache = null; _ratiosCacheAt = 0; }

// Booked children by age band on a given date.
// Primary source: child_bookings (§55 register). Fallback: attendance proxy.
// Respects ratio_include_settling setting to exclude settling children if configured.
async function bookedChildrenByBand(db, dateStr) {
  // Read ratio settings
  const { rows: settingsRows } = await db.query(`
    SELECT key, value FROM settings WHERE key IN ('ratio_include_settling', 'ratio_include_event_children')
  `);
  const settings = {};
  for (const s of settingsRows) settings[s.key] = s.value === 'true';
  const includeSettling = settings.ratio_include_settling !== false; // default true

  // 1) Authoritative §55 booked register: an active pattern covering the date with
  //    the matching weekday bit set (Mon=1..Fri=5). One row per child (DISTINCT).
  // Optionally exclude children with active settling plans where counts_on_ratio=false.
  const { rows: booked } = await db.query(`
    SELECT DISTINCT c.id, c.date_of_birth
    FROM child_bookings b
    JOIN children c ON c.id = b.child_id
    WHERE b.is_active = true
      AND COALESCE(c.is_active, true) = true
      AND COALESCE(c.is_demo, false) = false
      AND c.date_of_birth IS NOT NULL
      AND $1::date BETWEEN b.start_date AND COALESCE(b.end_date, DATE '2100-01-01')
      AND CASE EXTRACT(DOW FROM $1::date)::int
            WHEN 1 THEN b.mon WHEN 2 THEN b.tue WHEN 3 THEN b.wed
            WHEN 4 THEN b.thu WHEN 5 THEN b.fri ELSE false END
      AND ($2::boolean = true OR NOT EXISTS (
        SELECT 1 FROM settling_in_plans sp
        WHERE sp.child_id = c.id
          AND COALESCE(sp.is_active, true) = true
          AND COALESCE(sp.counts_on_ratio, true) = false
      ))
  `, [dateStr, includeSettling]);
  if (booked.length) {
    const counts = { under2: 0, two: 0, threePlus: 0, total: booked.length, source: 'bookings' };
    for (const r of booked) counts[ageBandOn(r.date_of_birth, dateStr)]++;
    return counts;
  }

  // 2) Fallback proxy: children who attended this weekday at least once in the
  //    lookback window (used until the booked register is populated).
  const dow = new Date(dateStr + 'T00:00:00').getDay(); // 0=Sun..6=Sat
  const { rows } = await db.query(`
    SELECT DISTINCT c.id, c.date_of_birth
    FROM children c
    JOIN attendance a ON a.child_id = c.id
    WHERE c.is_active = true AND COALESCE(c.is_demo, false) = false AND c.date_of_birth IS NOT NULL
      AND EXTRACT(DOW FROM a.date) = $1
      AND a.date > (CURRENT_DATE - ($2 * 7) * INTERVAL '1 day')
      AND COALESCE(a.absent,false) = false
      AND ($3::boolean = true OR NOT EXISTS (
        SELECT 1 FROM settling_in_plans sp
        WHERE sp.child_id = c.id
          AND COALESCE(sp.is_active, true) = true
          AND COALESCE(sp.counts_on_ratio, true) = false
      ))
  `, [dow, LOOKBACK_WEEKS, includeSettling]);
  const counts = { under2: 0, two: 0, threePlus: 0, total: rows.length,
                   source: rows.length ? 'attendance_proxy' : 'none' };
  for (const r of rows) counts[ageBandOn(r.date_of_birth, dateStr)]++;
  return counts;
}

async function bookedChildrenByRoom(db, dateStr) {
  const { rows: settingsRows } = await db.query(
    `SELECT key, value FROM settings WHERE key IN ('ratio_include_settling')`);
  const settings = {};
  for (const s of settingsRows) settings[s.key] = s.value === 'true';
  const includeSettling = settings.ratio_include_settling !== false;

  const { rows: rooms } = await db.query('SELECT id, name FROM rooms ORDER BY id');
  const out = {};
  for (const r of rooms) {
    out[r.id] = { room_id: r.id, room_name: r.name, under2: 0, two: 0, threePlus: 0, total: 0 };
  }
  out._unassigned = { room_id: null, room_name: 'No room on the booking',
                      under2: 0, two: 0, threePlus: 0, total: 0 };

  const { rows: booked } = await db.query(`
    SELECT DISTINCT c.id, c.date_of_birth, b.room_id
    FROM child_bookings b
    JOIN children c ON c.id = b.child_id
    WHERE b.is_active = true
      AND COALESCE(c.is_active, true) = true
      AND COALESCE(c.is_demo, false) = false
      AND c.date_of_birth IS NOT NULL
      AND $1::date BETWEEN b.start_date AND COALESCE(b.end_date, DATE '2100-01-01')
      AND CASE EXTRACT(DOW FROM $1::date)::int
            WHEN 1 THEN b.mon WHEN 2 THEN b.tue WHEN 3 THEN b.wed
            WHEN 4 THEN b.thu WHEN 5 THEN b.fri ELSE false END
      AND ($2::boolean = true OR NOT EXISTS (
        SELECT 1 FROM settling_in_plans sp
        WHERE sp.child_id = c.id
          AND COALESCE(sp.is_active, true) = true
          AND COALESCE(sp.counts_on_ratio, true) = false
      ))
  `, [dateStr, includeSettling]);

  for (const r of booked) {
    const bucket = (r.room_id != null && out[r.room_id]) ? out[r.room_id] : out._unassigned;
    bucket[ageBandOn(r.date_of_birth, dateStr)]++;
    bucket.total++;
  }

  // Children who are active but have NO live booking are invisible to the
  // register and therefore to this count. Under-counting is the dangerous
  // direction for a ratio, so it is reported rather than papered over — the
  // caller decides what to say, but it can no longer fail to know.
  const { rows: nb } = await db.query(`
    SELECT c.room_id, count(*)::int AS n
      FROM children c
     WHERE COALESCE(c.is_active, true) = true
       AND COALESCE(c.is_demo, false) = false
       AND (c.leave_date IS NULL OR c.leave_date >= $1::date)
       AND NOT EXISTS (
         SELECT 1 FROM child_bookings b
          WHERE b.child_id = c.id AND b.is_active = true
            AND (b.end_date IS NULL OR b.end_date >= $1::date))
     GROUP BY c.room_id`, [dateStr]);
  const not_booked = { total: 0, by_room: {} };
  for (const r of nb) { not_booked.total += r.n; not_booked.by_room[r.room_id ?? 'none'] = r.n; }

  const rooms_out = Object.values(out).filter(r => r.room_id !== null || r.total > 0);
  return { source: 'bookings', rooms: rooms_out, not_booked };
}

function patternDow(dateStr) {
  return (new Date(dateStr + 'T00:00:00').getDay() + 6) % 7;   // Mon→0 … Sun→6
}

async function availableRatioStaff(db, dateStr, excludeStaffId) {
  const dow = patternDow(dateStr);
  const { rows } = await db.query(`
    SELECT DISTINCT s.id, s.first_name, s.last_name, s.role,
           s.counts_on_ratio, s.ratio_level
    FROM staff s
    JOIN staff_work_patterns wp ON wp.staff_id = s.id
    WHERE s.is_active = true
      AND COALESCE(s.is_demo, false) = false
      AND wp.day_of_week = $1
      AND COALESCE(wp.is_off,false) = false
      AND (wp.effective_from IS NULL OR wp.effective_from <= $2::date)
      AND (wp.effective_to   IS NULL OR wp.effective_to   >= $2::date)
      AND s.id <> COALESCE($3,-1)
      AND NOT EXISTS (
        SELECT 1 FROM absence_requests ar
        WHERE ar.staff_id = s.id AND ar.status='approved'
          AND ar.start_date <= $2::date AND ar.end_date >= $2::date)
  `, [dow, dateStr, excludeStaffId || null]);
  // 2026-09-04: one definition of "counts on ratio", in src/lib/offratio.js, so the
  // absence gatekeeper and the rota's slot view cannot drift apart. It honours the
  // per-staff staff.counts_on_ratio override and falls back to the role, replacing
  // the first-name regex that used to exclude two people by matching their name.
  return rows.filter(r => countsOnRatio(r));
}

// b712 (3 Dec 2026) — closed days. A bank holiday or a recorded closure day is closed
// exactly like a weekend. Before this, 25 Dec counted the children "booked" by their usual
// pattern while the bank-holiday absences left 0 staff, so the day read "Ratios fail".
// Two stores exist and both are read: bank_holidays + settings.closure_dates (lib/closures)
// and the older settings.nursery_closure_dates that invoicing reads.
// rc8 gate: the leave-request ratio check treats closed days as closed only once settings.rota_builder_enabled = 'true'.
async function b712On(db) {
  try { const { rows } = await db.query("SELECT value FROM settings WHERE key = 'rota_builder_enabled'"); return rows.length > 0 && String(rows[0].value).trim().toLowerCase() === 'true'; }
  catch (e) { return false; }
}
async function closedReason(db, dateStr) {
  const map = await closures.loadClosures(db, dateStr, dateStr);
  let label = map.get(dateStr) || null;
  let bank = false;
  if (label) {
    try {
      const { rows } = await db.query(
        'SELECT 1 FROM bank_holidays WHERE holiday_date = $1::date AND COALESCE(division, $2) = $2',
        [dateStr, closures.DIVISION]);
      bank = rows.length > 0;
    } catch (e) { /* no bank_holidays table in an older schema */ }
  } else {
    try {
      const { rows } = await db.query("SELECT value FROM settings WHERE key = 'nursery_closure_dates'");
      if (rows.length) label = closures.parseClosureSetting(rows[0].value).get(dateStr) || null;
    } catch (e) { /* no settings row */ }
  }
  if (!label) return null;
  if (bank) return 'Bank holiday: nursery closed.';
  return label === 'Closure' ? 'Nursery closed.' : `Nursery closed: ${label}.`;
}

async function checkDate(db, dateStr, excludeStaffId) {
  const dow = new Date(dateStr + 'T00:00:00').getDay();
  const weekend = (dow === 0 || dow === 6);
  const closed = (weekend || !(await b712On(db))) ? null : await closedReason(db, dateStr);
  if (weekend || closed) {
    return {
      date: dateStr, weekday: dow, weekend, closed: !!closed,
      booked: { under2: 0, two: 0, threePlus: 0, total: 0, source: 'closed' },
      required: 0, spare_buffer: SPARE_BUFFER, need: 0, available: 0, pass: true,
      reason: closed || 'Weekend — nursery closed.',
    };
  }
  const booked = await bookedChildrenByBand(db, dateStr);
  const ratios = await getRatios(db);           // configured (LADN 2yr 1:4), else statutory
  const required = requiredStaff(booked, ratios);
  const available = (await availableRatioStaff(db, dateStr, excludeStaffId)).length;
  const need = required + SPARE_BUFFER;          // Q6 +1 spare
  const pass = booked.total === 0 || available >= need;
  return {
    date: dateStr, weekday: dow, weekend, closed: false,
    booked, required, spare_buffer: SPARE_BUFFER, need, available, pass,
    reason: pass
      ? (booked.total === 0 ? 'No children booked.' : `OK: ${available} staff available, ${need} needed (incl. +1 spare).`)
      : `Ratios fail: only ${available} ratio staff available but ${required} required +${SPARE_BUFFER} spare = ${need} needed (booked: ${booked.under2}×<2, ${booked.two}×2yr, ${booked.threePlus}×3yr+).`
  };
}

function addDays(dateStr, n) {
  // Build from LOCAL components — toISOString() would shift the date on BST/non-UTC hosts.
  const d = new Date(dateStr + 'T00:00:00'); d.setDate(d.getDate() + n);
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function daysBetween(a, b) {
  return Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 86400000);
}

// Check a whole requested range. Returns { pass, days[], failing_days[], blackout, nearest }.
async function checkRange(db, startDate, endDate, excludeStaffId) {
  const len = daysBetween(startDate, endDate) + 1;
  const blackout = len > MAX_BLOCK_DAYS;
  const days = [];
  for (let i = 0; i < len; i++) days.push(await checkDate(db, addDays(startDate, i), excludeStaffId));
  const failing = days.filter(d => !d.pass);
  let nearest = null;
  if (failing.length) nearest = await nearestPassingWindow(db, startDate, len, excludeStaffId);
  return {
    pass: failing.length === 0,
    request_days: len,
    blackout,
    blackout_note: blackout ? `Request is ${len} days — over the ${MAX_BLOCK_DAYS}-day limit; written manager permission required.` : null,
    days,
    failing_days: failing.map(d => ({ date: d.date, reason: d.reason })),
    nearest_passing_dates: nearest
  };
}

// Find up to 3 future start dates of length `len` where every working day passes.
async function nearestPassingWindow(db, fromDate, len, excludeStaffId) {
  const found = [];
  for (let offset = 1; offset <= SEARCH_HORIZON_DAYS && found.length < 3; offset++) {
    const start = addDays(fromDate, offset);
    // Only propose weekday start dates — nursery is closed at weekends, so a
    // weekend "pass" is meaningless for a leave request.
    const sdow = new Date(start + 'T00:00:00').getDay();
    if (sdow === 0 || sdow === 6) continue;
    if ((await b712On(db)) && (await closedReason(db, start))) continue;   // b712 — never offer a closed day as a start date
    let ok = true;
    for (let i = 0; i < len; i++) {
      const c = await checkDate(db, addDays(start, i), excludeStaffId);
      if (!c.pass) { ok = false; break; }
    }
    if (ok) { found.push(start); offset += len - 1; }
  }
  return found;
}

module.exports = {
  RATIOS, ROUNDING_MODES, getRatios, clearRatiosCache, ageBandOn, requiredStaff,
  bookedChildrenByBand, bookedChildrenByRoom, availableRatioStaff,
  closedReason, checkDate, checkRange, nearestPassingWindow,
};
