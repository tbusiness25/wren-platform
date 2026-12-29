'use strict';

const express = require('express');
const router  = express.Router();

const { getPool }     = require('../db/pool');
const authenticate    = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const z2m     = require('../services/zigbee-ha');
const catalog = require('../lib/zigbee-catalog');
const H       = require('../lib/heating');
const truthLib = require('../lib/heating-truth');   // b702
const guardLib = require('../lib/heating-guard');

function roostController(req, res, next) {
  if ((req._portal || null) !== 'admin') {
    return res.status(403).json({ error: 'forbidden_portal', message: 'Heating & air con is on Roost only.' });
  }
  H.isController(getPool(), req.user).then(ok => {
    if (ok) return next();
    res.status(403).json({ error: 'heating_owner_only', message: 'Heating and air con are set by the owner.' });
  }).catch(() => res.status(500).json({ error: 'gate_unreadable', message: 'Wren could not check who may change the heating.' }));
}
const gate = [authenticate, roostController];

router.use(express.json({ limit: '16kb' }));

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const half = n => Math.round(Number(n) * 2) / 2;
function haFail(res, e, fallback) {
  if (e && e.code === 'dev_no_ha_writes') return res.status(409).json({ error: 'dev_no_ha_writes', message: e.message });
  if (z2m.notConfigured(e)) return res.status(503).json({ error: 'ha_not_configured', message: 'Home Assistant is not connected to Wren.' });
  return res.status(502).json({ error: 'ha_unreachable', message: z2m._haErr(e, fallback || 'Home Assistant did not answer.') });
}
async function setSetting(db, key, value, staffId) {
  await db.query(
    `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_by = $3, updated_at = now()`, [key, String(value), staffId || null]);
}

// ═════════════════════════════════════════════════════════════════════════════
// GET /overview
// ═════════════════════════════════════════════════════════════════════════════
router.get('/overview', ...gate, async (req, res) => {
  const db = getPool();
  let p;
  try { p = await H.plan(db); }
  catch (e) {
    return res.status(503).json({ error: 'not_set_up',
      message: 'The heating tables are not on this database yet (migrations/2026-11-27-b664-heating.sql).' });
  }

  let valves = [], states = [], haReason = null;
  const configured = z2m.configured();
  if (configured) {
    try { [valves, states] = await Promise.all([z2m.controllableClimate({ force: req.query.refresh === '1' }), z2m.states({})]); }
    catch (e) { haReason = z2m._haErr(e, 'Home Assistant did not answer.'); }
  } else haReason = 'Home Assistant is not connected to this copy of Wren, so live temperatures are not shown.';

  const rooms = p.rooms.map(r => {
    const mine = valves.filter(v => v.room === r.room);
    return {
      room: r.room, label: r.label, mode: r.mode, mode_label: r.mode_label, target: r.target, why: r.why,
      next: r.next ? { ...r.next, mode_label: H.modeLabel(r.next.mode) } : null,
      boost_until: r.boost ? r.boost.until : null,
      valves: mine.map(v => ({ label: v.label, available: v.available, current_temperature: v.current_temperature,
        temperature: v.temperature, heating_now: v.hvac_action === 'heating',
        over_ceiling: v.temperature !== null && v.temperature > p.cfg.ceiling })),
      days: [1, 2, 3, 4, 5, 6, 7].map(dow => ({ dow, name: H.DAY_NAMES[dow],
        ...(p.schedule[r.room][dow] || { active: false, on: '07:30', off: '18:15', comfort_c: 20 }) })),
    };
  });

  const closed = [...p.closedMap.entries()].sort().map(([date, name]) => ({ date, name }));
  const haAuto = states.find(s => s.entity_id === H.HA_AUTO_FLAG);

  let units = [];
  try { units = await H.airconUnits(db); } catch { /* table missing */ }
  const allowed = H.airconAllowed(p.at, p.closedMap);
  const aircon = units.map(u => {
    const st = u.ha_entity_id ? states.find(s => s.entity_id === u.ha_entity_id) : null;
    const a = (st && st.attributes) || {};
    return { ...u,
      connected: u.control !== 'none' && !!u.ha_entity_id,
      found_in_ha: !!st,
      state: st ? st.state : null,
      temperature: st && Number.isFinite(Number(a.temperature)) ? Number(a.temperature) : null,
      current_temperature: st && Number.isFinite(Number(a.current_temperature)) ? Number(a.current_temperature) : null,
      one_way: u.control === 'ir',
    };
  });

  // b702 — what the valves are really doing, and what cannot be fixed without a thermometer.
  let truth = { rooms: [], pairing: [], error: null };
  if (configured && !haReason) {
    try {
      const t = await truthLib.read(db, {});
      truth = { rooms: t.rooms.map(r => ({ room: r.room, label: r.label, temperature_c: r.temperature_c, thermometer: r.thermometer,
        may_be_off: r.may_be_off, valves: r.valves.map(v => ({ name: v.name, activity: v.activity, reading_c: v.reading_c,
          target_c: v.target_c, offset_c: v.offset_c, stuck: v.stuck, auto_broken: v.auto_broken, wrapper: v.wrapper, line: v.line })) })),
        pairing: t.pairing, error: null };
    } catch (e) { truth.error = z2m._haErr(e, 'The valve readings could not be worked out.'); }
  }
  let guardOn = false;
  try { guardOn = await guardLib.enabled(db); } catch { /* off */ }

  let controllers = [];
  try {
    const { rows } = await db.query(
      `SELECT id, COALESCE(preferred_name, first_name) AS name FROM staff WHERE id = ANY($1::int[]) ORDER BY id`, [p.cfg.controllers]);
    controllers = rows.map(r => ({ id: r.id, name: String(r.name || '').split(' ')[0] }));
  } catch { /* names are a nicety */ }

  res.json({
    now: p.at.date + ' ' + p.at.hm,
    engine: p.cfg.engine,
    ha: { configured, reason: haReason, own_schedule_on: haAuto ? haAuto.state === 'on' : null },
    write_mode: H.writeMode(), test_entity: H.testEntity(),
    limits: { ceiling_c: p.cfg.ceiling, setback_c: p.cfg.setback, frost_c: p.cfg.frost, boiler_day_c: p.cfg.boilerDay },
    owner_only: p.cfg.ownerOnly,
    controllers,
    rooms,
    truth,
    guard: { on: guardOn },
    closures: closed,
    aircon: { units: aircon, allowed_now: allowed.ok, why_not: allowed.why, rules: H.AIRCON, auto_off: p.cfg.airconAutoOff },
    boost_minutes: H.BOOST_MINUTES,
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// PUT /schedule — one room's week
// ═════════════════════════════════════════════════════════════════════════════
router.put('/schedule', ...gate, async (req, res) => {
  const db = getPool();
  const room = String((req.body && req.body.room) || '');
  const days = Array.isArray(req.body && req.body.days) ? req.body.days : [];
  const cfg = await H.readSettings(db);
  const { rows: known } = await db.query(`SELECT DISTINCT room_key FROM heating_schedule`);
  if (!known.some(k => k.room_key === room)) {
    return res.status(400).json({ error: 'bad_room', message: 'That is not a room with a heating schedule.' });
  }
  const clean = [];
  for (const d of days) {
    const dow = Number(d.dow);
    if (!Number.isInteger(dow) || dow < 1 || dow > 7) return res.status(400).json({ error: 'bad_day', message: 'Days are Monday to Sunday.' });
    const on = String(d.on || ''), off = String(d.off || '');
    if (!HM.test(on) || !HM.test(off) || on >= off) {
      return res.status(400).json({ error: 'bad_times', message: `${H.DAY_NAMES[dow]}: the on time must be before the setback time.` });
    }
    const c = half(d.comfort_c);
    if (!Number.isFinite(c) || c < 12 || c > cfg.ceiling) {
      return res.status(400).json({ error: 'bad_temperature',
        message: `${H.DAY_NAMES[dow]}: pick a temperature between 12°C and your limit of ${cfg.ceiling}°C.` });
    }
    clean.push({ dow, active: !!d.active, on, off, comfort_c: c });
  }
  if (!clean.length) return res.status(400).json({ error: 'nothing_to_save', message: 'Nothing to save.' });
  const { rows: before } = await db.query(
    `SELECT dow, active, on_time::text AS on, off_time::text AS off, comfort_c::float AS comfort_c FROM heating_schedule WHERE room_key = $1 ORDER BY dow`, [room]);
  for (const d of clean) {
    await db.query(
      `INSERT INTO heating_schedule (room_key, dow, active, on_time, off_time, comfort_c, updated_by, updated_at)
       VALUES ($1, $2, $3, $4::time, $5::time, $6, $7, now())
       ON CONFLICT (room_key, dow) DO UPDATE
          SET active = $3, on_time = $4::time, off_time = $5::time, comfort_c = $6, updated_by = $7, updated_at = now()`,
      [room, d.dow, d.active, d.on, d.off, d.comfort_c, req.user.id]);
  }
  await recordAudit({ req, action: 'update', entity_type: 'heating_schedule', entity_id: room,
    diff: { old: before, new: clean }, meta: { room: catalog.roomLabel(room) } });
  await H.log(db, { room_key: room, what: 'settings', staff_id: req.user.id, note: 'Weekly schedule changed.' });
  res.json({ ok: true, says: `${catalog.roomLabel(room)}'s week is saved.`
    + (cfg.engine === 'wren' ? ' The valves follow it within a minute.' : ' Wren is not running the schedule yet, so nothing changes on the radiators until you switch it on.') });
});

// ═════════════════════════════════════════════════════════════════════════════
// PUT /limits
// ═════════════════════════════════════════════════════════════════════════════
router.put('/limits', ...gate, async (req, res) => {
  const db = getPool();
  const b = req.body || {};
  const before = await H.readSettings(db);
  const want = {
    heating_ceiling_c:    b.ceiling_c    !== undefined ? half(b.ceiling_c)    : before.ceiling,
    heating_setback_c:    b.setback_c    !== undefined ? half(b.setback_c)    : before.setback,
    heating_frost_c:      b.frost_c      !== undefined ? half(b.frost_c)      : before.frost,
    heating_boiler_day_c: b.boiler_day_c !== undefined ? half(b.boiler_day_c) : before.boilerDay,
  };
  const bad = (m) => res.status(400).json({ error: 'bad_limit', message: m });
  if (!(want.heating_ceiling_c >= 16 && want.heating_ceiling_c <= 24)) return bad('The limit must be between 16°C and 24°C.');
  if (!(want.heating_frost_c >= 5 && want.heating_frost_c <= 12)) return bad('Frost protection must be between 5°C and 12°C.');
  if (!(want.heating_setback_c >= want.heating_frost_c && want.heating_setback_c <= want.heating_ceiling_c)) {
    return bad('Setback must sit between frost protection and the limit.');
  }
  if (!(want.heating_boiler_day_c >= 16 && want.heating_boiler_day_c <= 24)) return bad('The boiler day temperature must be between 16°C and 24°C.');
  for (const [k, v] of Object.entries(want)) await setSetting(db, k, v, req.user.id);
  // A lower limit pulls any room's comfort temperature down with it — the limit is the point.
  const { rowCount } = await db.query(
    `UPDATE heating_schedule SET comfort_c = $1, updated_by = $2, updated_at = now() WHERE comfort_c > $1`,
    [want.heating_ceiling_c, req.user.id]);
  await recordAudit({ req, action: 'update', entity_type: 'heating_limits', entity_id: 'limits',
    diff: { old: { ceiling: before.ceiling, setback: before.setback, frost: before.frost, boiler_day: before.boilerDay }, new: want } });
  await H.log(db, { room_key: 'building', what: 'settings', staff_id: req.user.id,
    note: `Limits: never above ${want.heating_ceiling_c}°C, setback ${want.heating_setback_c}°C, frost ${want.heating_frost_c}°C.` });
  res.json({ ok: true, lowered_days: rowCount,
    says: `Saved. No room is set above ${want.heating_ceiling_c}°C.`
      + (rowCount ? ` ${rowCount} day${rowCount === 1 ? '' : 's'} in the schedule came down to match.` : '') });
});

// ═════════════════════════════════════════════════════════════════════════════
// POST /engine — who runs the schedule
// ═════════════════════════════════════════════════════════════════════════════
router.post('/engine', ...gate, async (req, res) => {
  const db = getPool();
  const mode = req.body && req.body.mode === 'wren' ? 'wren' : 'off';
  let out;
  try { out = await H.setEngine(db, mode, req.user.id); }
  catch (e) {
    if (e.code === 'ha_handover_failed') return res.status(502).json({ error: e.code, message: e.message });
    return haFail(res, e);
  }
  await recordAudit({ req, action: 'update', entity_type: 'heating_engine', entity_id: 'engine', diff: { new: { engine: out.engine } }, meta: { ha: out.ha } });
  let first = null;
  if (out.engine === 'wren') { try { first = await H.tick(db, { force: true }); } catch (e) { first = { skipped: z2m._haErr(e, 'first run failed') }; } }
  res.json({ ok: true, engine: out.engine, ha: out.ha, first,
    says: out.engine === 'wren'
      ? 'Wren now runs the heating schedule.' + (first && first.skipped ? ` (${first.skipped}.)` : '')
      : 'Home Assistant runs its own schedule again. Wren sets nothing.' });
});

router.post('/apply', ...gate, async (req, res) => {
  const db = getPool();
  try {
    const out = await H.tick(db, { force: true });
    await recordAudit({ req, action: 'update', entity_type: 'heating_engine', entity_id: 'apply', diff: { new: { rooms: out.rooms.length } } });
    res.json({ ok: true, ...out, says: out.skipped ? `Nothing was sent: ${out.skipped}.`
      : `Sent the schedule to ${out.rooms.reduce((n, r) => n + r.sent, 0)} valve(s).` });
  } catch (e) { haFail(res, e); }
});

// ═════════════════════════════════════════════════════════════════════════════
// Boost one room for an hour
// ═════════════════════════════════════════════════════════════════════════════
router.post('/boost', ...gate, async (req, res) => {
  const db = getPool();
  const room = String((req.body && req.body.room) || '');
  const p = await H.plan(db);
  const r = p.rooms.find(x => x.room === room);
  if (!r) return res.status(400).json({ error: 'bad_room', message: 'That is not a room with a heating schedule.' });
  if (p.cfg.engine !== 'wren') {
    return res.status(409).json({ error: 'engine_off',
      message: 'Boost works once Wren runs the schedule. Switch that on at the top of this page first.' });
  }
  // Boost = that room's usual comfort temperature (today's row, else the warmest in its week), capped.
  const week = Object.values(p.schedule[room] || {});
  const today = p.schedule[room] && p.schedule[room][p.at.dow];
  const temp = Math.min(p.cfg.ceiling, (today && today.active ? today.comfort_c : Math.max(...week.map(d => d.comfort_c), 18)));
  await db.query(`UPDATE heating_boosts SET cancelled_at = now() WHERE room_key = $1 AND cancelled_at IS NULL AND until > now()`, [room]);
  const { rows } = await db.query(
    `INSERT INTO heating_boosts (room_key, temp_c, until, started_by)
     VALUES ($1, $2, now() + make_interval(mins => $3::int), $4) RETURNING id, until`, [room, temp, H.BOOST_MINUTES, req.user.id]);
  await recordAudit({ req, action: 'create', entity_type: 'heating_boost', entity_id: String(rows[0].id),
    diff: { new: { room, temp_c: temp, minutes: H.BOOST_MINUTES } } });
  let sent = null;
  try { sent = await H.tick(db); } catch (e) { sent = { skipped: z2m._haErr(e, 'not sent yet') }; }
  res.json({ ok: true, id: rows[0].id, until: rows[0].until, temp_c: temp, sent,
    says: `${r.label} is boosted to ${temp}°C for one hour, then goes back to the schedule.` });
});

router.post('/boost/cancel', ...gate, async (req, res) => {
  const db = getPool();
  const room = String((req.body && req.body.room) || '');
  const { rowCount } = await db.query(
    `UPDATE heating_boosts SET cancelled_at = now() WHERE room_key = $1 AND cancelled_at IS NULL AND until > now()`, [room]);
  if (rowCount) {
    await recordAudit({ req, action: 'update', entity_type: 'heating_boost', entity_id: room, diff: { new: { cancelled: true } } });
    try { await H.tick(db); } catch { /* the next minute's tick picks it up */ }
  }
  res.json({ ok: true, cancelled: rowCount, says: rowCount ? 'Boost stopped. Back to the schedule.' : 'There was no boost running.' });
});

// ═════════════════════════════════════════════════════════════════════════════
// Report + log
// ═════════════════════════════════════════════════════════════════════════════
router.get('/report', ...gate, async (req, res) => {
  try { res.json(await H.report(getPool(), req.query.month)); }
  catch (e) { res.status(500).json({ error: 'report_failed', message: 'The report could not be worked out.' }); }
});

router.get('/log', ...gate, async (req, res) => {
  const { rows } = await getPool().query(
    `SELECT l.at, l.room_key, l.what, l.mode, l.target_c::float AS target_c, l.entities, l.ok, l.note,
            to_jsonb(l)->>'source' AS source,
            COALESCE(s.preferred_name, s.first_name) AS by_name
       FROM heating_log l LEFT JOIN staff s ON s.id = l.staff_id ORDER BY l.at DESC LIMIT 60`);
  res.json({ rows: rows.map(r => ({ ...r, by_name: r.by_name ? String(r.by_name).split(' ')[0] : null,
    room_label: r.room_key === 'boiler' ? 'Boiler' : r.room_key === 'building' ? 'Whole building'
      : r.room_key.startsWith('aircon:') ? 'Air con' : catalog.roomLabel(r.room_key) })) });
});

// ═════════════════════════════════════════════════════════════════════════════
// Air con
// ═════════════════════════════════════════════════════════════════════════════
const ENTITY_RE = /^climate\.[a-z0-9_]{1,80}$/;

router.put('/aircon/:id', ...gate, async (req, res) => {
  const db = getPool();
  const id = Number(req.params.id);
  const b = req.body || {};
  const { rows } = await db.query(`SELECT * FROM aircon_units WHERE id = $1`, [id]);
  if (!rows.length) return res.status(404).json({ error: 'not_found', message: 'No such air-con unit.' });
  const txt = (v, n) => (v === undefined || v === null ? null : String(v).trim().slice(0, n) || null);
  const control = ['none', 'native', 'ir'].includes(b.control) ? b.control : rows[0].control;
  let entity = b.ha_entity_id === undefined ? rows[0].ha_entity_id : txt(String(b.ha_entity_id || '').toLowerCase(), 100);
  if (entity) {
    if (!ENTITY_RE.test(entity)) {
      return res.status(400).json({ error: 'bad_entity', message: 'That should look like climate.baby_room_air_con (letters, numbers and _ only).' });
    }
    if (entity === H.BOILER_ENTITY) return res.status(400).json({ error: 'bad_entity', message: 'That is the boiler thermostat, not an air-con unit.' });
    if (z2m.configured()) {
      try {
        const [rads, states] = await Promise.all([z2m.controllableClimate({}), z2m.states({})]);
        if (rads.some(r => r.entity_id === entity)) return res.status(400).json({ error: 'bad_entity', message: 'That is a radiator valve, not an air-con unit.' });
        if (!states.some(s => s.entity_id === entity)) {
          return res.status(400).json({ error: 'entity_not_found',
            message: 'Home Assistant has nothing with that name yet. Add the unit in Home Assistant first, then put its name here.' });
        }
      } catch (e) { return haFail(res, e); }
    }
  }
  if (control !== 'none' && !entity) {
    return res.status(400).json({ error: 'entity_needed', message: 'To connect it, Wren needs the unit\'s name in Home Assistant.' });
  }
  await db.query(
    `UPDATE aircon_units SET make = $2, model = $3, remote_model = $4, control = $5, ha_entity_id = $6, notes = $7,
            updated_by = $8, updated_at = now() WHERE id = $1`,
    [id, b.make === undefined ? rows[0].make : txt(b.make, 80), b.model === undefined ? rows[0].model : txt(b.model, 80),
     b.remote_model === undefined ? rows[0].remote_model : txt(b.remote_model, 80), control, entity,
     b.notes === undefined ? rows[0].notes : txt(b.notes, 500), req.user.id]);
  await recordAudit({ req, action: 'update', entity_type: 'aircon_unit', entity_id: String(id),
    diff: { old: { control: rows[0].control, ha_entity_id: rows[0].ha_entity_id }, new: { control, ha_entity_id: entity } } });
  res.json({ ok: true, says: `${rows[0].label} saved.` });
});

router.post('/aircon/:id/set', ...gate, async (req, res) => {
  const db = getPool();
  const id = Number(req.params.id);
  const b = req.body || {};
  const { rows } = await db.query(`SELECT * FROM aircon_units WHERE id = $1`, [id]);
  const u = rows[0];
  if (!u) return res.status(404).json({ error: 'not_found', message: 'No such air-con unit.' });
  if (u.control === 'none' || !u.ha_entity_id) {
    return res.status(409).json({ error: 'not_connected', message: `${u.label} is not connected to Wren yet.` });
  }
  const power = b.power === 'off' ? 'off' : 'on';
  const key = `aircon:${u.id}`;
  if (power === 'off') {
    try { await H.sendService('climate', 'turn_off', { entity_id: u.ha_entity_id }); }
    catch (e) { return haFail(res, e, 'Home Assistant would not switch it off.'); }
    await recordAudit({ req, action: 'update', entity_type: 'aircon_unit', entity_id: String(id), diff: { new: { power: 'off' } } });
    await H.log(db, { room_key: key, what: 'aircon', mode: 'off', entities: 1, staff_id: req.user.id, note: `${u.label} off` });
    return res.json({ ok: true, says: `${u.label} is off.` });
  }
  const p = await H.plan(db);
  const allowed = H.airconAllowed(p.at, p.closedMap);
  if (!allowed.ok) return res.status(409).json({ error: 'outside_hours', message: allowed.why });
  const mode = H.AIRCON.modes.includes(b.mode) ? b.mode : 'cool';
  const t = Math.round(Number(b.temperature));
  if (!Number.isFinite(t) || t < H.AIRCON.min_c || t > H.AIRCON.max_c) {
    return res.status(400).json({ error: 'bad_temperature',
      message: `Air con can be set between ${H.AIRCON.min_c}°C and ${H.AIRCON.max_c}°C.` });
  }
  try {
    await H.sendService('climate', 'set_hvac_mode', { entity_id: u.ha_entity_id, hvac_mode: mode });
    if (H.writeMode() === 'test') await H.sendTarget(u.ha_entity_id, t);
    else await H.sendService('climate', 'set_temperature', { entity_id: u.ha_entity_id, temperature: t });
  } catch (e) { return haFail(res, e, 'Home Assistant would not set the air con.'); }
  await recordAudit({ req, action: 'update', entity_type: 'aircon_unit', entity_id: String(id), diff: { new: { power: 'on', mode, temperature: t } } });
  await H.log(db, { room_key: key, what: 'aircon', mode, target_c: t, entities: 1, staff_id: req.user.id, note: `${u.label} on` });
  res.json({ ok: true, says: `${u.label}: ${mode === 'fan_only' ? 'fan' : mode} at ${t}°C. It switches off by itself at ${H.AIRCON.to}.`
    + (u.control === 'ir' ? ' Sent by infra-red, so Wren cannot see whether the unit heard it.' : '') });
});

module.exports = router;
