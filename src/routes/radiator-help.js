'use strict';

const express = require('express');
const router  = express.Router();

const { getPool }     = require('../db/pool');
const authenticate    = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const z2m     = require('../services/zigbee-ha');
const catalog = require('../lib/zigbee-catalog');
const truth   = require('../lib/heating-truth');   // b702
const bd      = require('./building-devices');   // foundInSession / markRejoined — one definition

const PAIR_SECONDS   = 120;
const LOW_BATTERY    = 20;
const OPENS_PER_HOUR = 6;
const HA_HELP = 'Wren cannot see the radiators just now. Tell the office.';

function nestStaff(req, res, next) {
  if ((req._portal || null) !== 'learning') {
    return res.status(403).json({ error: 'forbidden_portal', message: 'Radiator help is on Nest (the room tablets).' });
  }
  if (!req.user || req.user.role === 'parent') return res.status(403).json({ error: 'forbidden', message: 'Staff only.' });
  next();
}
const gate = [authenticate, nestStaff];
router.use(express.json({ limit: '4kb' }));

// The steps, from SONOFF's own TRVZB manual (sources are on the catalog entry).
function steps() {
  const m = catalog.modelInfo('TRVZB');
  return {
    battery: m.battery,                 // '3 × AA batteries'
    check: [
      { n: 1, title: 'Check the batteries', text: 'Press the middle button. If the little screen stays blank, the batteries are flat. It takes 3 × AA — pull the cover off the valve, swap all three, and wait a minute.' },
      { n: 2, title: 'Press to wake it', text: 'Press the middle button once so the screen lights up. Give it two minutes, then tap “Check again” below.' },
      { n: 3, title: 'Still not working? Pair it again', text: 'Tap “Pair a radiator” below, then do the steps at the valve. It takes two minutes and it keeps its name and its room.' },
    ],
    pair: {
      lead: m.pairing.lead,
      steps: [
        'Turn the dial anticlockwise until the screen shows OF.',
        'Hold the middle button for 3 seconds, until a signal icon starts flashing.',
        'Leave it alone. This screen says “Connected” when it is back.',
      ],
      if_stuck: 'If the screen shows FS or RD, or stays dark, press the middle button until a temperature shows, then start again.',
      success: m.pairing.success,
    },
  };
}

// Wren's two rooms → the rooms the valves are in. A person with no room sees every room.
async function myRoomKeys(db, req) {
  let name = null;
  try {
    const rid = Number(req.query.room_id);
    if (Number.isInteger(rid) && rid > 0) {
      const { rows } = await db.query(`SELECT name FROM rooms WHERE id = $1`, [rid]);
      name = rows[0] ? rows[0].name : null;
    } else {
      const { rows } = await db.query(
        `SELECT r.name FROM staff s JOIN rooms r ON r.id = s.room_id WHERE s.id = $1`, [req.user.id]);
      name = rows[0] ? rows[0].name : null;
    }
  } catch { /* no room: every room */ }
  const n = String(name || '').toLowerCase();
  if (/baby/.test(n)) return { name, keys: ['baby_room'] };
  if (/pre/.test(n))  return { name, keys: ['ps1', 'ps2'] };
  return { name: null, keys: null };
}

function valveRow(d, mine) {
  const batt = Number.isFinite(d.battery_pct) ? d.battery_pct : null;
  const low = !d.offline && batt !== null && batt < LOW_BATTERY;
  const state = d.offline ? 'offline' : low ? 'low_battery' : 'ok';
  return {
    ieee: d.ieee,
    name: /^0x[0-9a-f]{16}$/i.test(d.name) ? 'Radiator (no name yet)' : d.name,
    room: d.room, room_label: catalog.roomLabel(d.room),
    mine,
    state,
    battery_pct: d.offline ? null : batt,
    says: state === 'offline' ? 'Not working — it has stopped answering.'
        : state === 'low_battery' ? `Battery low (${batt}%). Change the 3 AA batteries soon.`
        : 'Working.',
  };
}

async function loadValves(db, req, force) {
  const mine = await myRoomKeys(db, req);
  const devices = await z2m.devices({ force });
  const valves = devices.filter(d => d.type === 'radiator')
    .map(d => valveRow(d, !mine.keys || mine.keys.includes(d.room)))
    .sort((a, b) => (b.mine - a.mine) || (a.room_label || '').localeCompare(b.room_label || '') || a.name.localeCompare(b.name));
  return { mine, devices, valves };
}

async function latestSession(db) {
  const { rows } = await db.query(
    `SELECT id, opened_by, opened_at, expires_at, closed_at, baseline_count, baseline_offline, expecting_type
       FROM zigbee_join_sessions ORDER BY opened_at DESC LIMIT 1`);
  const s = rows[0] || null;
  const left = s && !s.closed_at ? Math.max(0, Math.round((new Date(s.expires_at) - Date.now()) / 1000)) : 0;
  return { session: s, open: left > 0, left };
}

// ── b702: what Wren is doing about a valve that has shut itself ─────────────
async function guardInfo(db) {
  let on = false, last = {};
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'heating_guard'`);
    on = !!rows[0] && rows[0].value === 'on';
  } catch { /* no setting: off */ }
  try {
    const { rows } = await db.query(
      `SELECT ieee, to_char(last_write_at AT TIME ZONE 'Europe/London', 'HH24:MI') AS at, gave_up
         FROM heating_guard_valves WHERE (last_write_at AT TIME ZONE 'Europe/London')::date = (now() AT TIME ZONE 'Europe/London')::date`);
    last = Object.fromEntries(rows.map(r => [r.ieee, r]));
  } catch { /* migration not run: nothing corrected yet */ }
  return { on, last };
}

function wrenSays(v, g) {
  const done = g.last[v.ieee];
  if (done && done.gave_up) return 'Wren has corrected it as far as it can. Tell the office.';
  const fixed = done ? `Wren corrected its reading at ${done.at}. ` : '';
  if (!v.stuck) return fixed.trim() || null;
  if (v.wrapper === 'available') return `${fixed}The automatic thermostat looks after this one. If the room is still cold in 30 minutes, tell the office.`;
  if (v.wrapper === 'unavailable' && g.on) return `${fixed}Wren is correcting its reading. It checks every 15 minutes. If the room is still cold in 30 minutes, tell the office.`;
  return 'Wren cannot correct this one by itself. Tell the office.';
}

function helpText(g) {
  return g.on
    ? 'Wren checks the valves every 15 minutes, 7am to 6pm on weekdays. If a valve has shut because its own reading is wrong, and the automatic thermostat is not working, Wren corrects the reading. It never changes the temperature setting. the owner is told the first time each day that Wren has to correct a room.'
    : 'Automatic correction is switched off. If a valve says it has shut and the room is cold, tell the office. the owner is not told automatically.';
}

async function roomTruth(db, mine, force) {
  const [t, g] = await Promise.all([truth.read(db, { force }), guardInfo(db)]);
  const rooms = t.rooms.map(r => ({
    room: r.room, label: r.label, mine: !mine.keys || mine.keys.includes(r.room),
    temperature_c: r.temperature_c, thermometer: r.thermometer, may_be_off: r.may_be_off,
    valves: r.valves.map(v => ({ ieee: v.ieee, name: v.name, activity: v.activity, reading_c: v.reading_c,
      target_c: v.target_c, offset_c: v.offset_c, stuck: v.stuck, may_be_off: v.may_be_off,
      auto_broken: v.auto_broken, line: v.line, wren: wrenSays(v, g) })),
  })).sort((a, b) => b.mine - a.mine);
  return { rooms, help: helpText(g), guard_on: g.on };
}

const roomList = names => names.length < 2 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

// ═════════════════════════════════════════════════════════════════════════════
// GET /status
// ═════════════════════════════════════════════════════════════════════════════
router.get('/status', ...gate, async (req, res) => {
  const db = getPool();
  const out = { configured: z2m.configured(), reason: null, room: null, radiators: [], attention: [],
                rooms: [], help: null, may_be_off: false,
                show_home_card: false, card_text: null, steps: steps(), pair_seconds: PAIR_SECONDS, pairing: { open: false, seconds_left: 0 } };
  if (!out.configured) { out.reason = HA_HELP; return res.json(out); }
  try {
    const { mine, valves } = await loadValves(db, req, req.query.refresh === '1');
    out.room = mine.name;
    out.radiators = valves;
    out.attention = valves.filter(v => v.mine && v.state !== 'ok');
    // b702 — the truth per room. If it cannot be worked out, the list above still shows.
    try { Object.assign(out, await roomTruth(db, mine, false)); }
    catch (e) { console.error('[radiator-help] room readings not read:', z2m._haErr(e, e.message)); }
    out.show_home_card = out.attention.length > 0;
    if (out.attention.length) {
      const off = out.attention.filter(v => v.state === 'offline').length;
      const low = out.attention.length - off;
      out.card_text = off ? (off === 1 ? `${out.attention.find(v => v.state === 'offline').name} is not working` : `${off} radiators are not working`)
                          : (low === 1 ? `${out.attention[0].name}: battery low` : `${low} radiators have low batteries`);
    }
    // b702 — a shut valve in a cold room outranks a low battery.
    const cold = out.rooms.filter(r => r.mine && r.may_be_off).map(r => r.label);
    if (cold.length) {
      out.may_be_off = true;
      out.show_home_card = true;
      out.card_text = `${roomList(cold)} radiators may be off`;
    }
  } catch (e) {
    out.reason = z2m.notConfigured(e) ? HA_HELP : 'Wren could not reach the radiators just now. Try again in a minute.';
  }
  try { const s = await latestSession(db); out.pairing = { open: s.open, seconds_left: s.left }; } catch { /* table missing: not open */ }
  res.json(out);
});

// ═════════════════════════════════════════════════════════════════════════════
// POST /pair/open — two minutes, through the same permit_join path as Roost
// ═════════════════════════════════════════════════════════════════════════════
router.post('/pair/open', ...gate, async (req, res) => {
  const db = getPool();
  if (!z2m.configured()) return res.status(503).json({ error: 'ha_not_configured', message: HA_HELP });

  // Already open (here, on another tablet or on Roost)? Join that window; do not stretch it.
  try {
    const cur = await latestSession(db);
    if (cur.open) {
      return res.json({ ok: true, already_open: true, session_id: cur.session.id, seconds: cur.left,
        baseline_from_session: true, says: 'Pairing is already open. Do the steps at the valve now.' });
    }
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM zigbee_join_sessions WHERE opened_by = $1 AND opened_at > now() - interval '1 hour'`, [req.user.id]);
    if (rows[0].n >= OPENS_PER_HOUR) {
      return res.status(429).json({ error: 'too_many', message: 'You have tried this several times in the last hour. Tell the office — the radiator may need looking at.' });
    }
  } catch (e) { console.error('[radiator-help] session check failed:', e.message); }

  let before, hub;
  try { [before, hub] = await Promise.all([z2m.devices({ force: true }), z2m.bridge({ force: true })]); }
  catch (e) { return res.status(502).json({ error: 'ha_unreachable', message: 'Wren could not reach the radiators just now. Try again in a minute.' }); }
  if (hub && hub.online === false) {
    return res.status(409).json({ error: 'hub_offline', message: 'The hub the radiators talk to is off. Pairing cannot work until it is back — tell the office.' });
  }
  const baseline = before.map(d => d.ieee);
  const baselineOffline = before.filter(d => d.offline).map(d => d.ieee);

  let opened;
  try { opened = await z2m.permitJoin(PAIR_SECONDS); }
  catch (e) { return res.status(502).json({ error: 'open_failed', message: 'Pairing did not open. Try again, or tell the office.' }); }

  let id = null;
  try {
    await db.query(`UPDATE zigbee_join_sessions SET closed_at = now(), close_reason = 'timeout' WHERE closed_at IS NULL`);
    const { rows } = await db.query(
      `INSERT INTO zigbee_join_sessions (opened_by, seconds, expires_at, expecting_type, baseline_count, baseline_offline)
       VALUES ($1, $2::int, now() + make_interval(secs => $2::int), 'radiator-help', $3, $4::text[]) RETURNING id`,
      [req.user.id, PAIR_SECONDS, baseline.length, baselineOffline]);
    id = rows[0].id;
  } catch (e) { console.error('[radiator-help] join session not recorded:', e.message); }

  await recordAudit({ req, action: 'update', entity_type: 'zigbee_permit_join', entity_id: String(id || 'unlogged'),
    diff: { new: { open: true, seconds: PAIR_SECONDS } }, meta: { via: 'radiator-help', baseline_devices: baseline.length } });

  res.json({ ok: true, session_id: id, seconds: PAIR_SECONDS, expires_at: opened.until, baseline,
    says: 'Pairing is open for 2 minutes. Do the steps at the valve now.' });
});

// ═════════════════════════════════════════════════════════════════════════════
// GET /pair/status
// ═════════════════════════════════════════════════════════════════════════════
router.get('/pair/status', ...gate, async (req, res) => {
  const db = getPool();
  let s;
  try { s = await latestSession(db); }
  catch (e) { return res.json({ open: false, seconds_left: 0, connected: [], unreliable: true }); }
  let connected = [], other = 0;
  if (z2m.configured() && s.session && !s.session.closed_at) {
    try {
      const devices = await z2m.devices({ force: true });
      const back = bd.foundInSession(devices, s.session, req.query.baseline);
      try { await bd.markRejoined(db, back.map(d => d.ieee)); } catch (e) { console.error('[radiator-help] rejoin not ticked:', e.message); }
      connected = back.filter(d => d.type === 'radiator' && !d.offline).map(d => ({
        ieee: d.ieee,
        name: /^0x[0-9a-f]{16}$/i.test(d.name) ? 'A new radiator valve' : d.name,
        room_label: catalog.roomLabel(d.room),
        needs_name: /^0x[0-9a-f]{16}$/i.test(d.name) || d.room === 'unassigned',
      }));
      other = back.length - connected.length;
    } catch { /* keep answering from Wren's own record */ }
  }
  res.json({ open: s.open, seconds_left: s.left, connected, other_found: other });
});

// ═════════════════════════════════════════════════════════════════════════════
// POST /pair/close
// ═════════════════════════════════════════════════════════════════════════════
router.post('/pair/close', ...gate, async (req, res) => {
  const db = getPool();
  const found = Array.isArray(req.body && req.body.found)
    ? req.body.found.map(x => String(x).toLowerCase()).filter(x => /^0x[0-9a-f]{16}$/.test(x)).slice(0, 20) : [];
  let closeErr = false;
  if (z2m.configured()) { try { await z2m.closeJoin(); } catch { closeErr = true; } }
  try {
    await db.query(
      `UPDATE zigbee_join_sessions SET closed_at = now(), close_reason = 'done',
              found_ieee = CASE WHEN $1::text[] = '{}' THEN found_ieee ELSE $1::text[] END
        WHERE closed_at IS NULL`, [found]);
  } catch { /* the hub closes by itself at the end of the two minutes */ }
  await recordAudit({ req, action: 'update', entity_type: 'zigbee_permit_join', entity_id: 'close',
    diff: { new: { open: false, reason: 'done' } }, meta: { via: 'radiator-help', found } });
  if (closeErr) return res.status(502).json({ ok: false, error: 'close_failed', message: 'Pairing did not confirm it closed. It closes by itself after two minutes.' });
  res.json({ ok: true, closed: true, says: 'Pairing is closed.' });
});

module.exports = router;
module.exports.steps = steps;
