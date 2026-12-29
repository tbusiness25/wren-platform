'use strict';
/**
 * alarms.js — b616 (2026-11-23), mounted at /api/alarms.
 *
 * Room alarms & timers for the Nest tablets. No cloud, no microphone.
 *   - Medicine reminder: set from the Medicine page for one child ("Calpol due 12:30").
 *   - Named daily alarms per room ("Sun cream 13:00") — room leaders manage them.
 *   - Room countdown timers — any staff.
 *
 * Every ring is a row in ladn.alarm_fires, so it is shared by all the room's tablets,
 * survives a page reload and is acknowledged once for everybody. Tablets reach it by
 * polling GET /poll (public/js/wren-alarms.js, injected by the shell). There is no
 * existing room-tablet push channel (wren-screening/phone SSE is Roost/Seed only and
 * deliberately not Nest), so this polls: 10 s idle, 3 s while ringing.
 *
 * PRIVACY: the card names the child by FIRST NAME only. Medicine name / dose and the
 * "open record" / "given" buttons need the medicine_record capability
 * (wren-docs/decisions/2026-06-06-medicine-per-staff-permissions.md); anyone else in
 * the room still hears the alarm and sees "Medicine due: <first name>".
 *
 * Staff only: Nest (learning) and Roost (admin) portals. Not on PARENT_ALLOW.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { hasCapability } = require('../lib/capabilities');

const SCHEMA = () => process.env.PG_SCHEMA || 'ladn';
const S = () => SCHEMA();
const LEADER_ROLES = ['manager', 'deputy_manager', 'admin', 'room_leader'];
const SNOOZE_MIN = 5;
const STALE_HOURS = 3;   // an unacknowledged ring older than this is closed as 'expired'

router.use(authenticate);
router.use((req, res, next) => {
  if (req._portal === 'learning' || req._portal === 'admin') return next();
  return res.status(403).json({ error: 'forbidden_portal', message: 'Alarms are on Nest (staff) and Roost only.' });
});

const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
const intOrNull = v => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };
async function canMed(req) { try { return await hasCapability(req.user, 'medicine_record'); } catch (e) { return false; } }
function isLeader(req) { try { return hasRole(req.user, LEADER_ROLES) || req.user.id === 1; } catch (e) { return false; } }

// Turn due alarm definitions for these rooms into alarm_fires rows (idempotent via the
// unique (alarm_id, fire_at) index), and close very stale unacknowledged rings.
async function materialise(db, roomIds) {
  await db.query(`
    UPDATE ${S()}.alarm_fires SET acked_at=now(), ack_action='expired'
     WHERE acked_at IS NULL AND room_id = ANY($1) AND fire_at < now() - ($2 || ' hours')::interval`, [roomIds, String(STALE_HOURS)]);
  // daily / repeating: today's London date + time_of_day
  await db.query(`
    INSERT INTO ${S()}.alarm_fires (alarm_id, room_id, kind, label, child_id, medicine_name, dose, fire_at, created_by)
    SELECT a.id, a.room_id, a.kind, a.label, a.child_id, a.medicine_name, a.dose,
           ((now() AT TIME ZONE 'Europe/London')::date + a.time_of_day) AT TIME ZONE 'Europe/London', a.created_by
      FROM ${S()}.room_alarms a
     WHERE a.active AND a.repeat_daily AND a.room_id = ANY($1) AND a.time_of_day IS NOT NULL
       AND EXTRACT(isodow FROM (now() AT TIME ZONE 'Europe/London'))::int = ANY(a.days_of_week)
       AND ((now() AT TIME ZONE 'Europe/London')::date + a.time_of_day) AT TIME ZONE 'Europe/London' <= now()
       AND ((now() AT TIME ZONE 'Europe/London')::date + a.time_of_day) AT TIME ZONE 'Europe/London' > now() - ($2 || ' hours')::interval
    ON CONFLICT DO NOTHING`, [roomIds, String(STALE_HOURS)]);
  // one-off
  await db.query(`
    INSERT INTO ${S()}.alarm_fires (alarm_id, room_id, kind, label, child_id, medicine_name, dose, fire_at, created_by)
    SELECT a.id, a.room_id, a.kind, a.label, a.child_id, a.medicine_name, a.dose, a.one_off_at, a.created_by
      FROM ${S()}.room_alarms a
     WHERE a.active AND NOT a.repeat_daily AND a.one_off_at IS NOT NULL AND a.room_id = ANY($1)
       AND a.one_off_at <= now() AND a.one_off_at > now() - ($2 || ' hours')::interval
    ON CONFLICT DO NOTHING`, [roomIds, String(STALE_HOURS)]);
}

async function roomsFor(db, req) {
  const { rows: all } = await db.query(`SELECT id, name FROM ${S()}.rooms ORDER BY id`);
  let mine = [];
  try {
    const { rows } = await db.query(`
      SELECT room_id FROM ${S()}.staff WHERE id=$1 AND room_id IS NOT NULL
      UNION SELECT room_id FROM ${S()}.staff_room_allocations
        WHERE staff_id=$1 AND effective_from <= CURRENT_DATE AND (effective_to IS NULL OR effective_to >= CURRENT_DATE)`, [req.user.id]);
    mine = rows.map(r => r.room_id);
  } catch (e) { /* fall through */ }
  return { all, mine };
}

router.get('/rooms', async (req, res) => {
  try { res.json(await roomsFor(getPool(), req)); } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /poll?rooms=1,2 — what is ringing / counting down for these rooms right now.
router.get('/poll', async (req, res) => {
  try {
    const db = getPool();
    let roomIds = String(req.query.rooms || '').split(',').map(intOrNull).filter(Boolean);
    if (!roomIds.length) { const r = await roomsFor(db, req); roomIds = r.mine; }
    if (!roomIds.length) return res.json({ now: Date.now(), ringing: [], timers: [], rooms: [] });
    await materialise(db, roomIds);
    const med = await canMed(req);
    const { rows } = await db.query(`
      SELECT f.id, f.kind, f.label, f.room_id, r.name AS room_name, f.fire_at, f.snoozes,
             f.child_id, f.medicine_name, f.dose, c.first_name AS child_first_name
        FROM ${S()}.alarm_fires f
        JOIN ${S()}.rooms r ON r.id=f.room_id
        LEFT JOIN ${S()}.children c ON c.id=f.child_id
       WHERE f.acked_at IS NULL AND f.room_id = ANY($1)
       ORDER BY f.fire_at`, [roomIds]);
    const nowMs = Date.now();
    const ringing = [], timers = [];
    const { rows: snz } = await db.query(`SELECT id, snooze_until FROM ${S()}.alarm_fires WHERE id = ANY($1)`, [rows.map(r => r.id)]);
    const snoozeById = new Map(snz.map(s => [s.id, s.snooze_until ? new Date(s.snooze_until).getTime() : 0]));
    for (const f of rows) {
      const fireMs = new Date(f.fire_at).getTime();
      const dueMs = Math.max(fireMs, snoozeById.get(f.id) || 0);
      const item = {
        id: f.id, kind: f.kind, label: f.label, room_id: f.room_id, room_name: f.room_name,
        fire_at: f.fire_at, ends_at: new Date(dueMs).toISOString(), snoozes: f.snoozes,
      };
      if (f.kind === 'medicine') {
        item.child_first_name = f.child_first_name || null;
        if (med) { item.medicine_name = f.medicine_name; item.dose = f.dose; item.child_id = f.child_id; }
        item.can_open = med;           // opening the record / marking given needs medicine_record
      }
      if (dueMs <= nowMs) ringing.push(item); else timers.push(item);
    }
    res.json({ now: nowMs, rooms: roomIds, ringing, timers });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /medicine { child_id, medicine_name, dose, time:'HH:MM', repeat:true|false, date? }
router.post('/medicine', async (req, res) => {
  try {
    if (!(await canMed(req))) return res.status(403).json({ error: 'Medicine capability required (medicine_record)' });
    const b = req.body || {};
    const childId = intOrNull(b.child_id);
    const name = String(b.medicine_name || '').trim().slice(0, 120);
    const dose = String(b.dose || '').trim().slice(0, 120);
    if (!childId || !name) return res.status(400).json({ error: 'child_id and medicine_name are required' });
    if (!hhmm.test(String(b.time || ''))) return res.status(400).json({ error: 'time must be HH:MM' });
    const db = getPool();
    const { rows: c } = await db.query(`SELECT id, first_name, room_id FROM ${S()}.children WHERE id=$1`, [childId]);
    if (!c.length || !c[0].room_id) return res.status(404).json({ error: 'Child or their room not found' });
    const repeat = !!b.repeat;
    const label = `Medicine due: ${c[0].first_name}`;
    let oneOff = null;
    if (!repeat) {
      const { rows } = await db.query(`SELECT (((now() AT TIME ZONE 'Europe/London')::date + $1::time) AT TIME ZONE 'Europe/London') AS t`, [b.time]);
      oneOff = rows[0].t;
    }
    const { rows } = await db.query(`
      INSERT INTO ${S()}.room_alarms (room_id, kind, label, child_id, medicine_name, dose, repeat_daily, time_of_day, one_off_at, created_by)
      VALUES ($1,'medicine',$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, room_id`,
      [c[0].room_id, label, childId, name, dose || null, repeat, b.time, oneOff, req.user.id]);
    res.status(201).json({ ok: true, id: rows[0].id, room_id: rows[0].room_id, repeat, time: b.time });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /daily { room_id, label, time, days:[1..7] } — room leaders.
router.post('/daily', async (req, res) => {
  try {
    if (!isLeader(req)) return res.status(403).json({ error: 'Room leaders and managers set daily alarms' });
    const b = req.body || {};
    const roomId = intOrNull(b.room_id);
    const label = String(b.label || '').trim().slice(0, 80);
    if (!roomId || !label) return res.status(400).json({ error: 'room_id and label are required' });
    if (!hhmm.test(String(b.time || ''))) return res.status(400).json({ error: 'time must be HH:MM' });
    const days = (Array.isArray(b.days) && b.days.length ? b.days : [1, 2, 3, 4, 5]).map(intOrNull).filter(d => d >= 1 && d <= 7);
    const { rows } = await getPool().query(`
      INSERT INTO ${S()}.room_alarms (room_id, kind, label, repeat_daily, time_of_day, days_of_week, created_by)
      VALUES ($1,'daily',$2,true,$3,$4,$5) RETURNING id`, [roomId, label, b.time, days, req.user.id]);
    res.status(201).json({ ok: true, id: rows[0].id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 25 Dec 2026: a tablet away from the nursery gets the lists without the children's medicine. The reminder itself still rings there.
// GET /definitions?room_id= — daily alarms (everyone), medicine reminders (medicine_record only).
router.get('/definitions', async (req, res) => {
  try {
    const med = !req._noChildNames && await canMed(req);
    const roomId = intOrNull(req.query.room_id);
    const { rows } = await getPool().query(`
      SELECT a.id, a.room_id, a.kind, a.label, a.repeat_daily, to_char(a.time_of_day,'HH24:MI') AS time,
             a.days_of_week, a.one_off_at, a.medicine_name, a.dose, c.first_name AS child_first_name
        FROM ${S()}.room_alarms a LEFT JOIN ${S()}.children c ON c.id=a.child_id
       WHERE a.active AND ($1::int IS NULL OR a.room_id=$1)
         AND (a.kind='daily' OR $2::boolean)
         AND (a.repeat_daily OR a.one_off_at > now() - interval '1 day')
       ORDER BY a.time_of_day NULLS LAST, a.id`, [roomId, med]);
    res.json({ can_medicine: med, can_daily: isLeader(req), alarms: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/definitions/:id', async (req, res) => {
  try {
    const db = getPool();
    const id = intOrNull(req.params.id);
    const { rows } = await db.query(`SELECT kind, created_by FROM ${S()}.room_alarms WHERE id=$1 AND active`, [id]);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    const ok = rows[0].kind === 'medicine' ? await canMed(req) : isLeader(req);
    if (!ok) return res.status(403).json({ error: 'Not allowed' });
    await db.query(`UPDATE ${S()}.room_alarms SET active=false WHERE id=$1`, [id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /timer { room_id, minutes, label } — a countdown that rings every tablet in the room.
router.post('/timer', async (req, res) => {
  try {
    const b = req.body || {};
    const roomId = intOrNull(b.room_id);
    const mins = Number(b.minutes);
    if (!roomId || !(mins > 0 && mins <= 240)) return res.status(400).json({ error: 'room_id and minutes (1–240) required' });
    const label = String(b.label || 'Timer').trim().slice(0, 60) || 'Timer';
    const { rows } = await getPool().query(`
      INSERT INTO ${S()}.alarm_fires (room_id, kind, label, fire_at, created_by)
      VALUES ($1,'timer',$2, now() + ($3 || ' seconds')::interval, $4) RETURNING id, fire_at`,
      [roomId, label, String(Math.round(mins * 60)), req.user.id]);
    res.status(201).json({ ok: true, id: rows[0].id, fire_at: rows[0].fire_at });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /fires/:id/ack { action: 'given' | 'dismiss' } — first tablet wins; stops everywhere.
router.post('/fires/:id/ack', async (req, res) => {
  try {
    const db = getPool();
    const id = intOrNull(req.params.id);
    const action = req.body && req.body.action === 'given' ? 'given' : 'dismissed';
    const { rows: f } = await db.query(`SELECT kind FROM ${S()}.alarm_fires WHERE id=$1`, [id]);
    if (!f.length) return res.status(404).json({ error: 'not_found' });
    if (f[0].kind === 'medicine' && action === 'given' && !(await canMed(req)))
      return res.status(403).json({ error: 'Marking medicine as given needs the medicine permission' });
    const { rows } = await db.query(`
      UPDATE ${S()}.alarm_fires SET acked_at=now(), acked_by=$2, ack_action=$3
       WHERE id=$1 AND acked_at IS NULL RETURNING id`, [id, req.user.id, action]);
    res.json({ ok: true, already: rows.length === 0 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/fires/:id/snooze', async (req, res) => {
  try {
    const id = intOrNull(req.params.id);
    const { rows } = await getPool().query(`
      UPDATE ${S()}.alarm_fires SET snooze_until=now() + ($2 || ' minutes')::interval, snoozes=snoozes+1
       WHERE id=$1 AND acked_at IS NULL RETURNING snooze_until`, [id, String(SNOOZE_MIN)]);
    res.json({ ok: true, already: rows.length === 0, snooze_until: rows[0] && rows[0].snooze_until });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Recent history (who acknowledged what) — managers/leaders, and medicine holders for medicine rows.
router.get('/history', async (req, res) => {
  try {
    const med = !req._noChildNames && await canMed(req);
    if (!med && !isLeader(req)) return res.status(403).json({ error: 'Not allowed' });
    const { rows } = await getPool().query(`
      SELECT f.id, f.kind, f.label, r.name AS room_name, f.fire_at, f.acked_at, f.ack_action, f.snoozes,
             s.first_name || ' ' || s.last_name AS acked_by_name
        FROM ${S()}.alarm_fires f JOIN ${S()}.rooms r ON r.id=f.room_id LEFT JOIN ${S()}.staff s ON s.id=f.acked_by
       WHERE f.fire_at > now() - interval '3 days' AND (f.kind <> 'medicine' OR $1::boolean)
       ORDER BY f.fire_at DESC LIMIT 100`, [med]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
