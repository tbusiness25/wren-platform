'use strict';
/* ═══════════════════════════════════════════════════════════════════════════════
 * heating-truth.js — b702 (2026-12-03)
 *
 * What the radiator valves are REALLY doing, room by room. On 3 Dec both Baby Room valves
 * read 25 and 28 °C in a 17 °C room (their temperature offset had stuck at +8.6 / +6), so
 * they stayed shut while Nest said "Working.". Online and charged is not the same as heating.
 *
 * ONE reading of Home Assistant for Nest (/api/radiator-help), Roost (/api/heating) and the
 * guard (heating-guard.js). READ ONLY. No child, parent or family data.
 *
 * THE VALVE is zigbee2mqtt's own entity for the TRVZB (its reading includes the offset in
 * number.<valve>_local_temperature_calibration).
 * THE WRAPPER is the Better Thermostat entity that normally sets that offset from a room
 * thermometer. HA does not say which wrapper drives which valve, so:
 *   1. settings.heating_bt_map  {"climate.br_long":"climate.br_rad_rear"}  if somebody set it;
 *   2. a wrapper with the same name as the valve;
 *   3. otherwise the room's remaining wrappers: ANY of them answering counts as "automatic
 *      control is working", so the guard leaves every valve in that room alone.
 * ═══════════════════════════════════════════════════════════════════════════════ */

const z2m      = require('../services/zigbee-ha');
const catalog  = require('./zigbee-catalog');
const closures = require('./closures');
const { london, BOILER_ENTITY } = require('./heating');

const HIGH_BY_C         = 3;      // reading this far above the room thermometer is wrong
const HIGH_NO_THERM_C   = 24;     // with no thermometer, a shut valve reading this is implausible
const OPEN_FROM = '07:00';
const OPEN_TO   = '18:00';
const NOT_A_ROOM_THERMOMETER = /fridge|freezer|probe|outside|outdoor/i;
const CALIBRATION_RE = /^number\.[a-z0-9_]+_local_temperature_calibration$/;

const num  = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
const gone = s => !s || ['unavailable', 'unknown'].includes(s.state);
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const deg  = v => `${Math.round(v)} °C`;
const one  = v => Math.round(v * 10) / 10;
const signed = v => (v > 0 ? '+' : '') + one(v);

/** 07:00–18:00 London on a weekday the nursery is not closed. */
async function openNow(db, instant) {
  const at = london(instant);
  if (at.dow > 5 || at.hm < OPEN_FROM || at.hm > OPEN_TO) return false;
  try { return !(await closures.loadClosures(db, at.date, at.date)).has(at.date); }
  catch { return true; }
}

/** Is this valve shut on a reading that cannot be right? Pure. */
function implausible(reading, room) {
  if (reading === null) return false;
  return room !== null ? reading - room >= HIGH_BY_C : reading >= HIGH_NO_THERM_C;
}

/** One valve in plain English. Pure. */
function assess(v, room, isOpen) {
  if (v.activity === 'offline') return { stuck: false, may_be_off: false, line: 'Not answering. Check the batteries.' };
  if (v.activity === 'off')     return { stuck: false, may_be_off: false, line: 'Switched off at the valve, so it will not heat.' };
  const bad = v.activity === 'holding' && implausible(v.reading_c, room);
  if (bad && isOpen) {
    if (room === null) {
      return { stuck: true, may_be_off: true,
        line: `Says ${deg(v.reading_c)} and has shut. There is no room thermometer to check it, and that looks far too warm.` };
    }
    const cold = v.target_c === null || room < v.target_c;
    return { stuck: true, may_be_off: cold,
      line: cold ? `Says ${deg(v.reading_c)} but the room is ${deg(room)}: the valve thinks it’s warm and has shut.`
                 : `Says ${deg(v.reading_c)} but the room is ${deg(room)}: the valve is reading high.` };
  }
  const reads = v.reading_c === null ? '' : ` It reads ${one(v.reading_c)} °C.`;
  if (v.activity === 'heating') return { stuck: false, may_be_off: false, line: `Heating now.${reads}` };
  return { stuck: false, may_be_off: false, line: `Holding: the valve is shut because it reads warm enough.${reads}` };
}

async function btMap(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'heating_bt_map'`);
    const m = rows[0] ? JSON.parse(rows[0].value) : {};
    return m && typeof m === 'object' ? m : {};
  } catch { return {}; }
}

/**
 * Every room that has a radiator valve:
 * { open_now, boiler_room_c, rooms: [{ room, label, temperature_c, thermometer, valves: [...] }], pairing: [...] }
 */
async function read(db, { force = false, now = null } = {}) {
  const devices = await z2m.devices({ force });
  const [reg, states, map, isOpen] = await Promise.all([
    z2m.registries({}), z2m.states({}), btMap(db), openNow(db, now || new Date()),
  ]);
  const stateById = new Map(states.map(s => [s.entity_id, s]));
  const devById   = new Map(reg.devices.map(d => [d.id, d]));

  const wrappers = reg.entities.filter(e => {
    const d = e.device_id && devById.get(e.device_id);
    return e.entity_id.startsWith('climate.') && d && /better[_ ]?thermostat/i.test(String(d.manufacturer || ''));
  }).map(e => {
    const d = devById.get(e.device_id);
    const area = d.area_id || e.area_id;
    return { entity_id: e.entity_id, key: norm(d.name_by_user || d.name),
      room: (catalog.ROOM_BY_AREA[area] && catalog.ROOM_BY_AREA[area].key) || 'unassigned',
      available: !gone(stateById.get(e.entity_id)) };
  });

  const trvs = devices.filter(d => d.type === 'radiator').map(d => {
    const ids = reg.entities.filter(e => e.device_id === d.ha_device_id).map(e => e.entity_id);
    const climate = ids.find(i => i.startsWith('climate.')) || null;
    const calib   = ids.find(i => CALIBRATION_RE.test(i)) || null;
    const cs = climate ? stateById.get(climate) : null;
    const ks = calib ? stateById.get(calib) : null;
    const a  = (cs && cs.attributes) || {};
    const k  = (ks && ks.attributes) || {};
    const offline = d.offline || gone(cs);
    return {
      ieee: d.ieee, room: d.room,
      name: /^0x[0-9a-f]{16}$/i.test(d.name) ? 'Radiator (no name yet)' : d.name,
      climate_entity: climate, calibration_entity: calib,
      activity: offline ? 'offline' : cs.state === 'off' ? 'off' : a.hvac_action === 'heating' ? 'heating' : 'holding',
      reading_c: offline ? null : num(a.current_temperature),
      target_c:  offline ? null : num(a.temperature),
      offset_c:  gone(ks) ? null : num(ks.state),
      offset_min: num(k.min) ?? -12.7, offset_max: num(k.max) ?? 12.7,
    };
  });

  const claimed = new Set();
  for (const v of trvs) {
    const w = wrappers.find(x => x.entity_id === map[v.climate_entity])
           || wrappers.find(x => x.room === v.room && x.key === norm(v.name));
    if (w) { v._w = w; claimed.add(w.entity_id); }
  }
  for (const v of trvs) {
    const set = v._w ? [v._w] : wrappers.filter(x => x.room === v.room && !claimed.has(x.entity_id));
    v.wrapper = !set.length ? 'none' : set.some(x => x.available) ? 'available' : 'unavailable';
    delete v._w;
  }

  const rooms = catalog.ROOMS.filter(r => trvs.some(v => v.room === r.key)).map(r => {
    const therms = devices.filter(d => d.type === 'thermometer' && d.room === r.key && !NOT_A_ROOM_THERMOMETER.test(d.name));
    const live = therms.filter(d => !d.offline && num(d.temperature_c) !== null);
    const temp = live.length ? one(live.reduce((n, d) => n + Number(d.temperature_c), 0) / live.length) : null;
    const valves = trvs.filter(v => v.room === r.key).sort((a, b) => a.name.localeCompare(b.name))
      .map(v => ({ ...v, ...assess(v, temp, isOpen), auto_broken: v.wrapper === 'unavailable' }));
    return {
      room: r.key, label: r.label, temperature_c: temp,
      thermometer: temp !== null ? 'ok' : therms.length ? 'offline' : 'missing',
      may_be_off: valves.some(v => v.may_be_off),
      valves,
    };
  });

  const pairing = rooms.filter(r => r.thermometer !== 'ok' && r.room !== 'unassigned').map(r => ({
    room: r.room,
    title: r.thermometer === 'missing' ? `Pairing needed: ${r.label} thermometer` : `${r.label} thermometer is not answering`,
    text: r.thermometer === 'missing'
      ? `This room has radiator valves but no thermometer. Pair one and name it “${r.label} thermometer”, in the room “${r.label}”.`
      : 'Press its button once. If it does not come back, change the battery or pair it again.',
  }));

  const hive = stateById.get(BOILER_ENTITY);
  return { open_now: isOpen, boiler_room_c: gone(hive) ? null : num(hive.attributes && hive.attributes.current_temperature), rooms, pairing };
}

module.exports = { read, assess, implausible, openNow, signed, one, HIGH_BY_C, HIGH_NO_THERM_C, OPEN_FROM, OPEN_TO, CALIBRATION_RE };
