'use strict';

const z2m      = require('../services/zigbee-ha');
const catalog  = require('./zigbee-catalog');
const closures = require('./closures');

const BOILER_ENTITY    = 'climate.thermostat_2';             // Hive — same fixed id as nest-building.js
const HA_AUTO_FLAG     = 'input_boolean.ladn_heating_auto';  // HA's own schedule switch
const HARD_MIN_C = 5;
const HARD_MAX_C = 28;
const AIRCON = { min_c: 19, max_c: 25, from: '08:00', to: '18:00', modes: ['cool', 'heat', 'dry', 'fan_only', 'auto'] };
const BOOST_MINUTES = 60;
const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const LOCK_MSG = 'The heating is set by the owner. If a room is too cold or too hot, tell the office.';

// ── London time ─────────────────────────────────────────────────────────────
const _fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' });
const _DOW = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
function london(d) {
  const p = Object.fromEntries(_fmt.formatToParts(d || new Date()).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, dow: _DOW[p.weekday] };
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function dowOf(dateStr) { const g = new Date(dateStr + 'T00:00:00Z').getUTCDay(); return g === 0 ? 7 : g; }
const hm5 = t => String(t || '').slice(0, 5);

function isDevDb() {
  const n = String(process.env.PG_DB || '');
  return /(^|_)dev$/i.test(n);
}
function testEntity() {
  const e = String(process.env.HEATING_TEST_ENTITY || '').trim().toLowerCase();
  return /^input_number\.[a-z0-9_]*test[a-z0-9_]*$/.test(e) ? e : null;
}
/** 'live' (prod), 'test' (every temperature goes to the test entity), or 'refuse' (dev, no test entity). */
function writeMode() {
  if (testEntity()) return 'test';
  return isDevDb() ? 'refuse' : 'live';
}
function refuseErr() {
  const e = new Error('This is the test copy of Wren, so nothing is sent to the real heating.');
  e.code = 'dev_no_ha_writes';
  return e;
}

/** Set a temperature. In test mode it lands on the test entity instead; on dev without one it refuses. */
async function sendTarget(entity_id, temperature) {
  const m = writeMode();
  if (m === 'refuse') throw refuseErr();
  if (m === 'test') {
    await z2m.callService('input_number', 'set_value', { entity_id: testEntity(), value: temperature });
    return { entity_id: testEntity(), instead_of: entity_id, test: true };
  }
  if (entity_id === BOILER_ENTITY) await z2m.callService('climate', 'set_temperature', { entity_id, temperature });
  else await z2m.setTemperature(entity_id, temperature);
  return { entity_id, test: false };
}
/** Any other HA service call. Skipped (and said so) in test mode; refused on dev. */
async function sendService(domain, service, data) {
  const m = writeMode();
  if (m === 'refuse') throw refuseErr();
  if (m === 'test') return { skipped: true, test: true };
  await z2m.callService(domain, service, data);
  return { skipped: false };
}

// ── Settings ────────────────────────────────────────────────────────────────
function numOr(v, d, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.max(lo, Math.min(hi, n));
}
async function readSettings(db) {
  const { rows } = await db.query(
    `SELECT key, value FROM settings WHERE key = ANY($1::text[])`,
    [['heating_controller_staff_ids', 'heating_owner_only', 'heating_engine', 'heating_ceiling_c', 'heating_setback_c',
      'heating_frost_c', 'heating_boiler_day_c', 'heating_sampling', 'aircon_auto_off']]);
  const s = Object.fromEntries(rows.map(r => [r.key, r.value]));
  let ids = [];
  try { ids = JSON.parse(s.heating_controller_staff_ids || '[]'); } catch { ids = []; }
  ids = (Array.isArray(ids) ? ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0);
  const ceiling = numOr(s.heating_ceiling_c, 21, 15, HARD_MAX_C);
  return {
    // A missing row means "this schema never had b664's migration": behave as before it.
    migrated: s.heating_owner_only !== undefined,
    controllers: ids,
    ownerOnly: s.heating_owner_only === 'on',
    engine: s.heating_engine === 'wren' ? 'wren' : 'off',
    ceiling,
    setback: Math.min(ceiling, numOr(s.heating_setback_c, 16, HARD_MIN_C, HARD_MAX_C)),
    frost: Math.min(ceiling, numOr(s.heating_frost_c, 7, HARD_MIN_C, 12)),
    boilerDay: numOr(s.heating_boiler_day_c, 21, HARD_MIN_C, 24),
    sampling: s.heating_sampling !== 'off',
    airconAutoOff: s.aircon_auto_off !== 'off',
  };
}

async function isController(db, user) {
  if (!user || user.role === 'parent') return false;
  try {
    const s = await readSettings(db);
    return s.controllers.includes(Number(user.id));
  } catch { return false; }
}

/**
 * Middleware for the EXISTING heating writes (Nest Building, Roost Building & devices, the
 * Security hub). While heating_owner_only is 'on', only a controller gets through.
 * Fails OPEN when the setting cannot be read or was never created — that is the behaviour
 * those routes had before b664, and a schema without the migration must not change.
 */
function lockGuard(getPool) {
  return (req, res, next) => {
    readSettings(getPool()).then(s => {
      if (!s.migrated || !s.ownerOnly) return next();
      if (req.user && req.user.role !== 'parent' && s.controllers.includes(Number(req.user.id))) return next();
      res.status(403).json({ error: 'heating_owner_only', message: LOCK_MSG });
    }).catch(() => next());
  };
}
async function lockedFor(db, user) {
  try {
    const s = await readSettings(db);
    if (!s.migrated || !s.ownerOnly) return false;
    return !(user && s.controllers.includes(Number(user.id)));
  } catch { return false; }
}

// ── The schedule ────────────────────────────────────────────────────────────
async function loadSchedule(db) {
  const { rows } = await db.query(
    `SELECT room_key, dow, active, on_time::text AS on_time, off_time::text AS off_time, comfort_c::float AS comfort_c
       FROM heating_schedule ORDER BY room_key, dow`);
  const by = {};
  for (const r of rows) {
    (by[r.room_key] = by[r.room_key] || {})[r.dow] =
      { active: r.active, on: hm5(r.on_time), off: hm5(r.off_time), comfort_c: r.comfort_c };
  }
  return by;
}
async function liveBoosts(db) {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (room_key) id, room_key, temp_c::float AS temp_c, until, started_by
       FROM heating_boosts WHERE cancelled_at IS NULL AND until > now()
      ORDER BY room_key, until DESC`);
  return Object.fromEntries(rows.map(r => [r.room_key, r]));
}

/**
 * What one room should be at one London moment. Pure — no I/O.
 *   boost   → the boost temperature, never above the ceiling
 *   frost   → a closure date or bank holiday, or a day the room is switched off (weekends)
 *   comfort → inside the room's hours
 *   setback → an open day, outside the hours
 */
function desired(cfg, schedule, room, at, closedMap, boost) {
  if (boost && new Date(boost.until) > (at.instant || new Date())) {
    return { mode: 'boost', target: Math.min(cfg.ceiling, Number(boost.temp_c)), why: 'Boost', until: boost.until };
  }
  if (closedMap && closedMap.has(at.date)) {
    return { mode: 'frost', target: cfg.frost, why: `Closed: ${closedMap.get(at.date) || 'closure day'}` };
  }
  const row = schedule[room] && schedule[room][at.dow];
  if (!row || !row.active) return { mode: 'frost', target: cfg.frost, why: `${DAY_NAMES[at.dow]} is not a heating day` };
  if (at.hm >= row.on && at.hm < row.off) {
    return { mode: 'comfort', target: Math.min(cfg.ceiling, row.comfort_c), why: `On ${row.on} to ${row.off}` };
  }
  return { mode: 'setback', target: cfg.setback, why: at.hm < row.on ? `Before ${row.on}` : `After ${row.off}` };
}

/** The next moment the room's mode or target changes, looking 8 days ahead. */
function nextChange(cfg, schedule, room, at, closedMap, boost) {
  const now = desired(cfg, schedule, room, at, closedMap, boost);
  if (now.mode === 'boost') {
    const end = new Date(boost.until);
    const after = desired(cfg, schedule, room, { ...london(end), instant: end }, closedMap, null);
    return { date: london(end).date, hm: london(end).hm, mode: after.mode, target: after.target };
  }
  for (let i = 0; i <= 8; i++) {
    const date = addDays(at.date, i), dow = dowOf(date);
    const row = schedule[room] && schedule[room][dow];
    const times = ['00:00'].concat(row && row.active ? [row.on, row.off] : []).sort();
    for (const hm of times) {
      if (i === 0 && hm <= at.hm) continue;
      const then = desired(cfg, schedule, room, { date, hm, dow }, closedMap, null);
      if (then.mode !== now.mode || then.target !== now.target) return { date, hm, mode: then.mode, target: then.target };
    }
  }
  return null;
}

function modeLabel(m) {
  return { comfort: 'On', setback: 'Setback', frost: 'Frost protection', boost: 'Boost' }[m] || m;
}

/** Everything the plan needs, in one read. `at` defaults to now. */
async function plan(db, when) {
  const instant = when || new Date();
  const at = { ...london(instant), instant };
  const [cfg, schedule, boosts, closedMap] = await Promise.all([
    readSettings(db), loadSchedule(db), liveBoosts(db),
    closures.loadClosures(db, at.date, addDays(at.date, 9)),
  ]);
  const rooms = Object.keys(schedule).sort((a, b) =>
    catalog.ROOMS.findIndex(r => r.key === a) - catalog.ROOMS.findIndex(r => r.key === b));
  const out = rooms.map(room => {
    const want = desired(cfg, schedule, room, at, closedMap, boosts[room]);
    return { room, label: catalog.roomLabel(room), ...want, mode_label: modeLabel(want.mode),
             boost: boosts[room] || null, next: nextChange(cfg, schedule, room, at, closedMap, boosts[room]) };
  });
  return { at, cfg, schedule, boosts, closedMap, rooms: out };
}

async function log(db, row) {
  try {
    await db.query(
      `INSERT INTO heating_log (room_key, what, mode, target_c, entities, ok, note, staff_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [row.room_key, row.what, row.mode || null, row.target_c ?? null, row.entities || 0,
       row.ok !== false, row.note ? String(row.note).slice(0, 400) : null, row.staff_id || null]);
  } catch (e) { console.error('[heating] log not written:', e.message); }
}

// ── The engine: apply the plan to the valves, on change only ────────────────
let _boilerTriedAt = 0;
async function tick(db, { force = false } = {}) {
  const p = await plan(db);
  const out = { engine: p.cfg.engine, write_mode: writeMode(), rooms: [], boiler: null, aircon: [], skipped: null };

  if (!z2m.configured()) { out.skipped = 'Home Assistant is not connected'; return out; }
  if (out.write_mode === 'refuse') { out.skipped = 'test copy of Wren: nothing is sent to the heating'; return out; }

  // Air con: off at closing and on closed days, whichever way the heating schedule is run.
  try { out.aircon = await airconAutoOff(db, p); } catch (e) { console.error('[heating] air-con auto-off:', z2m._haErr(e, e.message)); }

  if (p.cfg.engine !== 'wren') { out.skipped = 'Home Assistant is running its own schedule'; return out; }

  const climate = await z2m.controllableClimate({ force: true });
  const { rows: stRows } = await db.query(`SELECT room_key, mode, target_c::float AS target_c, applied FROM heating_room_state`);
  const state = Object.fromEntries(stRows.map(r => [r.room_key, r]));

  for (const r of p.rooms) {
    const prev = state[r.room] || { mode: null, target_c: null, applied: {} };
    const applied = { ...(prev.applied || {}) };
    const valves = climate.filter(v => v.room === r.room && v.available);
    const overCeiling = v => v.temperature !== null && v.temperature > p.cfg.ceiling;
    const todo = valves.filter(v => force || Number(applied[v.entity_id]) !== r.target || overCeiling(v));
    let sent = 0, failed = 0, ceilingHits = 0, lastErr = null;
    for (const v of todo) {
      try {
        await sendTarget(v.entity_id, r.target);
        applied[v.entity_id] = r.target; sent++;
        if (overCeiling(v) && Number((prev.applied || {})[v.entity_id]) === r.target) ceilingHits++;
      } catch (e) {
        // Forget what this valve was last sent, so the next run tries it again.
        failed++; delete applied[v.entity_id]; lastErr = z2m._haErr(e, 'Home Assistant would not set it.');
      }
    }
    const changed = prev.mode !== r.mode || Number(prev.target_c) !== r.target;
    if (changed || sent || failed) {
      await db.query(
        `INSERT INTO heating_room_state (room_key, mode, target_c, applied, applied_at)
         VALUES ($1, $2, $3, $4::jsonb, now())
         ON CONFLICT (room_key) DO UPDATE SET mode = $2, target_c = $3, applied = $4::jsonb, applied_at = now()`,
        [r.room, r.mode, r.target, JSON.stringify(applied)]);
      await log(db, { room_key: r.room, mode: r.mode, target_c: r.target, entities: sent, ok: !failed,
        what: ceilingHits && !changed ? 'ceiling' : r.mode === 'boost' ? 'boost' : prev.mode === 'boost' ? 'boost_end' : 'schedule',
        note: failed ? `${failed} valve${failed === 1 ? '' : 's'} did not take it: ${lastErr}`
            : ceilingHits && !changed ? `A valve had been turned above ${p.cfg.ceiling}°C and was put back.`
            : `${r.why}${out.write_mode === 'test' ? ' (test: sent to the test entity)' : ''}` });
    }
    out.rooms.push({ room: r.room, mode: r.mode, target: r.target, valves: valves.length, sent, failed });
  }

  // The boiler has to call for heat or no radiator gets warm. One target for the building.
  const anyWarm = p.rooms.some(r => r.mode === 'comfort' || r.mode === 'boost');
  const allFrost = p.rooms.length > 0 && p.rooms.every(r => r.mode === 'frost');
  const bWant = anyWarm ? { mode: 'comfort', target: p.cfg.boilerDay }
              : allFrost ? { mode: 'frost', target: p.cfg.frost } : { mode: 'setback', target: p.cfg.setback };
  const bPrev = state.boiler || { mode: null, target_c: null };
  if (force || bPrev.mode !== bWant.mode || Number(bPrev.target_c) !== bWant.target) {
    if (force || Date.now() - _boilerTriedAt > 3 * 60 * 1000) {     // the Hive cloud times out: retry gently
      _boilerTriedAt = Date.now();
      try {
        await sendTarget(BOILER_ENTITY, bWant.target);
        await db.query(
          `INSERT INTO heating_room_state (room_key, mode, target_c, applied, applied_at)
           VALUES ('boiler', $1, $2, '{}'::jsonb, now())
           ON CONFLICT (room_key) DO UPDATE SET mode = $1, target_c = $2, applied_at = now()`, [bWant.mode, bWant.target]);
        await log(db, { room_key: 'boiler', what: 'schedule', mode: bWant.mode, target_c: bWant.target, entities: 1,
          note: out.write_mode === 'test' ? 'test: sent to the test entity' : null });
        out.boiler = { ...bWant, sent: true };
      } catch (e) {
        await log(db, { room_key: 'boiler', what: 'schedule', mode: bWant.mode, target_c: bWant.target, ok: false,
          note: z2m._haErr(e, 'The boiler thermostat did not take it. Wren tries again in 3 minutes.') });
        out.boiler = { ...bWant, sent: false };
      }
    }
  }
  return out;
}

/** Hand the schedule to Wren ('wren') or back to Home Assistant ('off'). */
async function setEngine(db, mode, staffId) {
  const next = mode === 'wren' ? 'wren' : 'off';
  let ha = null;
  if (z2m.configured() && writeMode() !== 'refuse') {
    // HA's own automation must stand down while Wren drives, and come back when Wren stops.
    try {
      const r = await sendService('input_boolean', next === 'wren' ? 'turn_off' : 'turn_on', { entity_id: HA_AUTO_FLAG });
      ha = r.skipped ? 'test mode: Home Assistant\'s own schedule was not touched' : (next === 'wren'
        ? 'Home Assistant\'s own schedule is switched off' : 'Home Assistant\'s own schedule is switched back on');
    } catch (e) {
      const err = new Error('Home Assistant did not answer, so nothing was changed. '
        + z2m._haErr(e, '') + ' Two schedules must never run at once.');
      err.code = 'ha_handover_failed';
      throw err;
    }
  }
  await db.query(
    `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ('heating_engine', $1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = $1, updated_by = $2, updated_at = now()`, [next, staffId || null]);
  // Start clean, so the first tick sets every valve. (An UPDATE, never a DELETE.)
  if (next === 'wren') await db.query(`UPDATE heating_room_state SET mode = NULL, target_c = NULL, applied = '{}'::jsonb WHERE room_key NOT LIKE 'aircon:%'`);
  await log(db, { room_key: 'building', what: 'engine', mode: next, staff_id: staffId, note: ha });
  return { engine: next, ha };
}

// ── The monthly report: how long each valve was calling for heat ────────────
const SAMPLE_MINUTES = 5;
async function sample(db) {
  if (!z2m.configured()) return { skipped: 'Home Assistant is not connected' };
  const cfg = await readSettings(db);
  if (!cfg.sampling) return { skipped: 'sampling is off' };
  const day = london().date;
  const valves = (await z2m.controllableClimate({ force: true })).filter(v => v.available && v.room !== 'unassigned');
  for (const v of valves) {
    await db.query(
      `INSERT INTO heating_valve_samples (day, entity_id, room_key, label, samples, heating_minutes)
       VALUES ($1::date, $2, $3, $4, 1, $5)
       ON CONFLICT (day, entity_id) DO UPDATE
          SET samples = heating_valve_samples.samples + 1,
              heating_minutes = heating_valve_samples.heating_minutes + $5,
              room_key = $3, label = $4`,
      [day, v.entity_id, v.room, v.label, v.hvac_action === 'heating' ? SAMPLE_MINUTES : 0]);
  }
  return { day, valves: valves.length };
}

async function report(db, month) {
  const m = /^\d{4}-\d{2}$/.test(String(month || '')) ? month : london().date.slice(0, 7);
  const from = `${m}-01`;
  const { rows } = await db.query(
    `SELECT room_key, entity_id, max(label) AS label,
            round(sum(heating_minutes) / 60.0, 1)::float AS hours,
            count(*)::int AS days,
            round(sum(samples) * $2 / 60.0, 1)::float AS watched_hours
       FROM heating_valve_samples
      WHERE day >= $1::date AND day < ($1::date + interval '1 month')
      GROUP BY room_key, entity_id ORDER BY room_key, label`, [from, SAMPLE_MINUTES]);
  const { rows: days } = await db.query(
    `SELECT day::text AS day, room_key, round(max(heating_minutes) / 60.0, 1)::float AS hours
       FROM heating_valve_samples
      WHERE day >= $1::date AND day < ($1::date + interval '1 month')
      GROUP BY day, room_key ORDER BY day`, [from]);
  const rooms = {};
  for (const r of rows) {
    const o = rooms[r.room_key] = rooms[r.room_key] || { room: r.room_key, label: catalog.roomLabel(r.room_key), valves: [], valve_hours: 0, room_hours: 0, days: 0 };
    o.valves.push({ label: r.label, hours: r.hours, days: r.days, watched_hours: r.watched_hours });
    o.valve_hours = Math.round((o.valve_hours + r.hours) * 10) / 10;
    o.days = Math.max(o.days, r.days);
  }
  // A room's own figure is its busiest valve each day, so a room with four valves is not
  // counted four times over.
  for (const d of days) if (rooms[d.room_key]) rooms[d.room_key].room_hours = Math.round((rooms[d.room_key].room_hours + d.hours) * 10) / 10;
  return {
    month: m,
    rooms: Object.values(rooms),
    days: [...new Set(days.map(d => d.day))].length,
    how: `Wren looks at every valve every ${SAMPLE_MINUTES} minutes and counts the minutes it was open and calling for heat.`,
  };
}

// ── Air con ─────────────────────────────────────────────────────────────────
/** May the air con be switched ON at this London moment? Off is always allowed. */
function airconAllowed(at, closedMap) {
  if (closures.isClosedOn(closedMap, at.date)) {
    return { ok: false, why: closedMap.has(at.date) ? `The nursery is closed today (${closedMap.get(at.date)}).` : 'The nursery is closed at weekends.' };
  }
  if (at.hm < AIRCON.from || at.hm >= AIRCON.to) {
    return { ok: false, why: `Air con only runs between ${AIRCON.from} and ${AIRCON.to} on days the nursery is open.` };
  }
  return { ok: true, why: null };
}

async function airconUnits(db) {
  const { rows } = await db.query(
    `SELECT id, unit_key, label, make, model, remote_model, control, ha_entity_id, notes, updated_at FROM aircon_units ORDER BY id`);
  return rows;
}

/** Switch off anything still on outside the hours. IR units also get one "off" at closing, seen or not. */
async function airconAutoOff(db, p) {
  if (!p.cfg.airconAutoOff) return [];
  const units = (await airconUnits(db)).filter(u => u.control !== 'none' && u.ha_entity_id);
  if (!units.length) return [];
  const allowed = airconAllowed(p.at, p.closedMap);
  if (allowed.ok) return [];
  const states = await z2m.states({ force: true });
  const out = [];
  for (const u of units) {
    const st = states.find(s => s.entity_id === u.ha_entity_id);
    if (!st || ['unavailable', 'unknown'].includes(st.state)) continue;
    const key = `aircon:${u.id}`;
    const { rows } = await db.query(`SELECT applied FROM heating_room_state WHERE room_key = $1`, [key]);
    const sentToday = rows[0] && rows[0].applied && rows[0].applied.off_sent === p.at.date;
    const looksOn = st.state !== 'off';
    // An IR remote is one-way: HA only knows what IT last sent. So once a day, after closing,
    // send "off" whether or not it looks on — somebody may have used the handset.
    const blind = u.control === 'ir' && !sentToday && p.at.hm >= AIRCON.to;
    if (!looksOn && !blind) continue;
    try {
      const r = await sendService('climate', 'turn_off', { entity_id: u.ha_entity_id });
      await db.query(
        `INSERT INTO heating_room_state (room_key, mode, applied, applied_at) VALUES ($1, 'off', $2::jsonb, now())
         ON CONFLICT (room_key) DO UPDATE SET mode = 'off', applied = $2::jsonb, applied_at = now()`,
        [key, JSON.stringify({ off_sent: p.at.date })]);
      await log(db, { room_key: key, what: 'aircon_auto_off', mode: 'off', entities: 1,
        note: `${u.label}: ${allowed.why}${r.skipped ? ' (test: not sent)' : ''}` });
      out.push({ unit: u.unit_key, off: true });
    } catch (e) {
      await log(db, { room_key: key, what: 'aircon_auto_off', mode: 'off', ok: false, note: z2m._haErr(e, 'did not switch off') });
      out.push({ unit: u.unit_key, off: false });
    }
  }
  return out;
}

module.exports = {
  BOILER_ENTITY, HA_AUTO_FLAG, HARD_MIN_C, HARD_MAX_C, AIRCON, BOOST_MINUTES, DAY_NAMES, LOCK_MSG, SAMPLE_MINUTES,
  london, addDays, dowOf, isDevDb, testEntity, writeMode,
  readSettings, isController, lockGuard, lockedFor,
  loadSchedule, liveBoosts, desired, nextChange, modeLabel, plan,
  sendTarget, sendService, tick, setEngine, log,
  sample, report,
  airconAllowed, airconUnits, airconAutoOff,
};
