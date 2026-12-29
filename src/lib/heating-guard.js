'use strict';

const z2m = require('../services/zigbee-ha');
const H = require('./heating');
const T = require('./heating-truth');

const FLOOR_NO_THERM_C = -8;
const WARM_BUILDING_C  = 23;
const MIN_GAP_MS       = 14 * 60 * 1000;
const ALERT_LINK       = '/roost/building.html#tab=heating';

const step02 = v => Math.round(Math.round(v / 0.2) * 2) / 10;   // the TRVZB takes 0.2 steps

/**
 * What to do about one valve. Pure — no I/O.
 *   { action: 'none' | 'wait' | 'write' | 'give_up' | 'done', to?, why? }
 */
function decide(v, roomC, boilerRoomC, prev) {
  if (v.wrapper !== 'unavailable') return { action: prev && prev.stepping ? 'done' : 'none' };
  if (v.activity === 'offline' || v.activity === 'off' || !v.calibration_entity
      || v.offset_c === null || v.reading_c === null) return { action: 'none' };

  if (roomC !== null) {
    const diff = roomC - v.reading_c;
    if (Math.abs(diff) < T.HIGH_BY_C) return { action: prev && (prev.stepping || prev.gave_up) ? 'done' : 'none' };
    const to = step02(Math.max(v.offset_min, Math.min(v.offset_max, v.offset_c + diff)));
    if (Math.abs(to - v.offset_c) < 0.2) return { action: 'give_up', why: 'the offset is already as far as the valve allows' };
    return { action: 'write', to, why: `reading ${T.one(v.reading_c)} °C, room ${T.one(roomC)} °C` };
  }

  if (v.activity === 'heating') return { action: prev && (prev.stepping || prev.gave_up) ? 'done' : 'none' };
  const starts = T.implausible(v.reading_c, null);
  if (!starts) {
    if (!(prev && prev.stepping)) return { action: 'none' };
    // Already below its setting: it is about to open. Give it time before stepping further.
    if (v.target_c === null || v.reading_c < v.target_c - 0.5) return { action: 'wait' };
  }
  if (boilerRoomC !== null && boilerRoomC >= WARM_BUILDING_C) return { action: 'none', why: 'the building is warm' };
  const to = v.offset_c > 0 ? 0 : step02(Math.max(FLOOR_NO_THERM_C, v.offset_c - 1));
  if (to >= v.offset_c) return { action: 'give_up', why: `still shut with the offset at ${T.signed(v.offset_c)}` };
  return { action: 'write', to, why: `shut while reading ${T.one(v.reading_c)} °C, no room thermometer`, stepping: true };
}

/** The one write. Refuses anything that is not a valve's calibration number. */
async function writeOffset(entity_id, value) {
  if (!T.CALIBRATION_RE.test(String(entity_id)) || !Number.isFinite(value) || Math.abs(value) > 12.7) {
    throw new Error('the guard only writes a valve calibration number');
  }
  if (H.writeMode() !== 'live') throw H.refuseErr();
  await z2m.callService('number', 'set_value', { entity_id, value });
}

async function enabled(db) {
  const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'heating_guard'`);
  return !!rows[0] && rows[0].value === 'on';     // no row (migration not run) = off
}

async function saveValve(db, v, instant, p) {
  await db.query(
    `INSERT INTO heating_guard_valves (ieee, room_key, stepping_since, last_write_at, last_from_c, last_to_c, gave_up, updated_at)
     VALUES ($1, $2, CASE WHEN $3::boolean THEN $8::timestamptz END, CASE WHEN $4::boolean THEN $8::timestamptz END, $5, $6, $7, $8::timestamptz)
     ON CONFLICT (ieee) DO UPDATE SET room_key = $2,
       stepping_since = CASE WHEN $3::boolean THEN COALESCE(heating_guard_valves.stepping_since, $8::timestamptz) END,
       last_write_at  = CASE WHEN $4::boolean THEN $8::timestamptz ELSE heating_guard_valves.last_write_at END,
       last_from_c    = CASE WHEN $4::boolean THEN $5 ELSE heating_guard_valves.last_from_c END,
       last_to_c      = CASE WHEN $4::boolean THEN $6 ELSE heating_guard_valves.last_to_c END,
       gave_up = $7, updated_at = $8::timestamptz`,
    [v.ieee, v.room, !!p.stepping, !!p.wrote, p.from ?? null, p.to ?? null, !!p.gaveUp, instant]);
}

async function logRow(db, room, ok, note) {
  await db.query(
    `INSERT INTO heating_log (room_key, what, entities, ok, note, source) VALUES ($1, 'calibration', $2, $3, $4, 'guard')`,
    [room, ok ? 1 : 0, ok, String(note).slice(0, 400)]);
}

/** Once a day per room. Returns true when this call sent it. */
async function tellToby(db, day, room, lines) {
  const { rows } = await db.query(
    `INSERT INTO heating_guard_alerts (day, room_key) VALUES ($1::date, $2) ON CONFLICT DO NOTHING RETURNING day`, [day, room.room]);
  if (!rows.length) return false;
  const text = `${room.label} radiators: the automatic thermostat is not working and Wren stepped in.\n`
    + lines.join('\n')
    + (room.thermometer === 'ok' ? '' : `\nThere is no working ${room.label} thermometer: pair one.`)
    + '\nYou will not be told again about this room today; every change is in Roost → Heating & air con.';
  await require('./notifications').sendTelegramNow({ text, parse_mode: null, link: ALERT_LINK });
  return true;
}

let _running = false;
async function run(db, { now = null } = {}) {
  const instant = now || new Date();
  if (_running) return { skipped: 'already running' };
  _running = true;
  try {
    if (!(await enabled(db))) return { skipped: 'the guard is switched off' };
    if (!z2m.configured()) return { skipped: 'Home Assistant is not connected' };
    if (!(await T.openNow(db, instant))) return { skipped: 'outside 07:00–18:00 on an open weekday' };

    const truth = await T.read(db, { force: true, now: instant });
    const dry = H.writeMode() !== 'live';
    const day = H.london(instant).date;
    const { rows } = await db.query(
      `SELECT ieee, stepping_since, last_write_at, gave_up,
              (stepping_since AT TIME ZONE 'Europe/London')::date::text AS stepping_day,
              (updated_at AT TIME ZONE 'Europe/London')::date::text AS updated_day FROM heating_guard_valves`);
    const prior = Object.fromEntries(rows.map(r => [r.ieee, r]));
    const out = { dry, valves: [], alerted: [] };

    for (const room of truth.rooms) {
      const told = [];
      for (const v of room.valves) {
        const s = prior[v.ieee];
        // Yesterday's stepping, or yesterday's "gave up", does not carry over.
        const prev = s ? { stepping: !!s.stepping_since && s.stepping_day === day, gave_up: s.gave_up && s.updated_day === day } : null;
        const d = decide(v, room.temperature_c, truth.boiler_room_c, prev);
        out.valves.push({ room: room.room, valve: v.name, wrapper: v.wrapper, offset: v.offset_c, ...d });
        if (dry) continue;

        if (d.action === 'done') { await saveValve(db, v, instant, {}); continue; }
        if (d.action === 'give_up') {
          if (!(prev && prev.gave_up)) {
            const note = `${v.name}: Wren cannot correct it any further, ${d.why}. Somebody needs to look at it.`;
            await saveValve(db, v, instant, { gaveUp: true });
            await logRow(db, room.room, false, note);
            told.push(note);
          }
          continue;
        }
        if (d.action !== 'write') continue;
        if (s && s.last_write_at && instant - new Date(s.last_write_at) < MIN_GAP_MS) continue;   // let the valve report first
        const change = `offset ${T.signed(v.offset_c)} → ${T.signed(d.to)}`;
        try {
          await writeOffset(v.calibration_entity, d.to);
          await saveValve(db, v, instant, { wrote: true, stepping: d.stepping, from: v.offset_c, to: d.to });
          const note = `${v.name}: ${d.why}; ${change}.`;
          await logRow(db, room.room, true, note);
          told.push(note);
        } catch (e) {
          const note = `${v.name}: ${d.why}; Home Assistant did not take ${change}. ${z2m._haErr(e, '')}`;
          await logRow(db, room.room, false, note);
          told.push(`${v.name}: ${d.why}; the correction did not go through. Wren tries again in 15 minutes.`);
        }
      }
      if (told.length) {
        try { if (await tellToby(db, day, room, told)) out.alerted.push(room.room); }
        catch (e) { console.error('[heating-guard] the owner not told:', e.message); }
      }
    }
    return out;
  } finally { _running = false; }
}

module.exports = { decide, writeOffset, run, enabled, FLOOR_NO_THERM_C, WARM_BUILDING_C };
