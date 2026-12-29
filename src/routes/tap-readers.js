'use strict';
/* ===========================================================================
 * tap-readers.js — b680 (2026-12-01) — mounted at /api/tap-readers.
 *
 * The Roost side of room taps (/room-taps.html):
 *   GET  /live                    who is in each room now, against the children signed in
 *   GET  /readers                 the fob readers
 *   POST /readers                 add one — the reply carries its secret ONCE
 *   POST /readers/:id/secret      make a new secret (the old one stops working) — shown ONCE
 *   PATCH /readers/:id            switch on/off, rename, move to another room, door direction
 *   GET  /unknown                 fobs that were tapped and belong to nobody yet
 *   POST /unknown/:id/assign      register that fob to a member of staff, in one step
 *   POST /unknown/:id/dismiss     not ours (a visitor's card, a bank card)
 *   GET  /fobs                    every member of staff and the fobs they hold
 *   POST /fobs                    register a fob by typing its number
 *   POST /fobs/:id/unassign       stop Wren recognising a fob
 *   GET  /history                 everyone's taps (managers)
 *
 * The tap itself is POST /api/clockin/tap (src/routes/clockin.js); a person's own
 * taps are GET /api/clockin/taps/my.
 *
 * WHO: a signed-in manager (the one role rule in src/middleware/auth.js). Every
 * write is Roost-only as well. Tap records are HR data: nothing here returns a fob
 * number (only its last four characters), and children are counted, never listed.
 * ===========================================================================*/

const express = require('express');
const router  = express.Router();
const { getPool }     = require('../db/pool');
const authenticate    = require('../middleware/auth');
const { hasRole }     = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const TAP      = require('../lib/tap-readers');
const CLOCKDEV = require('../lib/clock-devices');

router.use(express.json({ limit: '16kb' }));
router.use(authenticate);

function manager(req, res, next) {
  if (!req.user || req.user.role === 'parent' || !hasRole(req.user, ['manager', 'deputy_manager', 'admin'])) {
    return res.status(403).json({ error: 'forbidden', message: 'Managers only.' });
  }
  next();
}
function roost(req, res, next) {
  if ((req._portal || null) !== 'admin') return res.status(403).json({ error: 'forbidden_portal', message: 'This is done in Roost.' });
  next();
}
router.use(manager);

const KINDS = {
  // what the person picks → what is stored
  room_esphome: { kind: 'room', transport: 'esphome' },
  room_wedge:   { kind: 'room', transport: 'wedge' },
  door_dahua:   { kind: 'door', transport: 'dahua' },
};
const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const fail = (res, e, where) => {
  if (e && e.code === '42P01') return res.status(503).json({ error: 'not_ready', message: 'Room taps are not set up on this Wren yet.' });
  console.error('[tap-readers' + where + ']', e.message);
  res.status(500).json({ error: 'server_error' });
};

function readerOut(r) {
  return { id: r.id, reader_id: r.reader_id, label: r.label, kind: r.kind, transport: r.transport,
           room_id: r.room_id, room: r.room_name || null, direction: r.direction, is_active: r.is_active,
           last_seen: r.last_seen, last_refused: r.last_refused, created_at: r.created_at };
}

// ── Live rooms ─────────────────────────────────────────────────────────────
router.get('/live', async (req, res) => {
  try {
    const db = getPool();
    TAP.purgeSometimes(db);
    res.json(await TAP.liveRooms(db));
  } catch (e) { fail(res, e, '/live'); }
});

// ── Readers ────────────────────────────────────────────────────────────────
router.get('/readers', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT t.*, r.name AS room_name FROM tap_readers t LEFT JOIN rooms r ON r.id = t.room_id ORDER BY t.kind, t.label`);
    const { rows: rooms } = await db.query('SELECT id, name FROM rooms ORDER BY id');
    res.json({ readers: rows.map(readerOut), rooms,
               settings: {
                 room_out_is_break: /^(true|on|yes|1)$/i.test(await TAP.textSetting(db, 'tap_room_out_is_break', 'true')),
                 door_first_fob_disarms_alarm: /^(true|on|yes|1)$/i.test(await TAP.textSetting(db, 'tap_door_first_fob_disarms_alarm', 'false')),
                 retention_months: Number(await TAP.textSetting(db, 'tap_retention_months', '12')) || 12,
               } });
  } catch (e) { fail(res, e, '/readers'); }
});

router.post('/readers', roost, async (req, res) => {
  const b = req.body || {};
  const k = KINDS[b.type];
  const label = String(b.label || '').trim().slice(0, 80);
  if (!k) return res.status(400).json({ error: 'bad_type', message: 'Choose what kind of reader it is.' });
  if (!label) return res.status(400).json({ error: 'label_required', message: 'Give the reader a name, for example "Baby Room door".' });
  const roomId = k.kind === 'room' ? Number(b.room_id) : null;
  if (k.kind === 'room' && !Number.isInteger(roomId)) return res.status(400).json({ error: 'room_required', message: 'Choose the room this reader is for.' });
  const direction = k.kind === 'door' && ['in', 'out', 'both'].includes(b.direction) ? b.direction : 'in';
  try {
    const db = getPool();
    if (roomId != null && !(await db.query('SELECT 1 FROM rooms WHERE id = $1', [roomId])).rows.length) {
      return res.status(400).json({ error: 'room_required', message: 'Choose the room this reader is for.' });
    }
    const base = slug(label) || 'reader';
    const secret = TAP.newSecret();
    let row = null;
    for (let i = 0; i < 20 && !row; i++) {
      const rid = i ? `${base}-${i + 1}` : base;
      const ins = await db.query(
        `INSERT INTO tap_readers (reader_id, label, kind, transport, room_id, direction, secret_hash, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING *`,
        [rid, label, k.kind, k.transport, roomId, direction, TAP.hashSecret(secret), req.user.id]);
      row = ins.rows[0] || null;
    }
    if (!row) return res.status(409).json({ error: 'name_taken', message: 'Pick a different name for this reader.' });
    recordAudit({ req, action: 'create', entity_type: 'tap_reader', entity_id: row.id,
                  meta: { reader_id: row.reader_id, kind: row.kind, transport: row.transport, room_id: row.room_id } });
    // The only time the secret leaves the server.
    res.status(201).json({ reader: readerOut(row), secret, shown_once: true });
  } catch (e) { fail(res, e, ' POST /readers'); }
});

router.post('/readers/:id/secret', roost, async (req, res) => {
  try {
    const secret = TAP.newSecret();
    const { rows } = await getPool().query(
      `UPDATE tap_readers SET secret_hash = $2, updated_at = now() WHERE id = $1 RETURNING *`, [Number(req.params.id), TAP.hashSecret(secret)]);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    recordAudit({ req, action: 'update', entity_type: 'tap_reader', entity_id: rows[0].id, meta: { new_secret: true } });
    res.json({ reader: readerOut(rows[0]), secret, shown_once: true });
  } catch (e) { fail(res, e, ' secret'); }
});

router.patch('/readers/:id', roost, async (req, res) => {
  const b = req.body || {};
  try {
    const db = getPool();
    const cur = (await db.query('SELECT * FROM tap_readers WHERE id = $1', [Number(req.params.id)])).rows[0];
    if (!cur) return res.status(404).json({ error: 'not_found' });
    const next = {
      is_active: typeof b.is_active === 'boolean' ? b.is_active : cur.is_active,
      label: b.label != null && String(b.label).trim() ? String(b.label).trim().slice(0, 80) : cur.label,
      room_id: cur.kind === 'room' && b.room_id != null && Number.isInteger(Number(b.room_id)) ? Number(b.room_id) : cur.room_id,
      direction: cur.kind === 'door' && ['in', 'out', 'both'].includes(b.direction) ? b.direction : cur.direction,
    };
    if (next.room_id != null && !(await db.query('SELECT 1 FROM rooms WHERE id = $1', [next.room_id])).rows.length) {
      return res.status(400).json({ error: 'room_required' });
    }
    const { rows } = await db.query(
      `UPDATE tap_readers SET is_active = $2, label = $3, room_id = $4, direction = $5, updated_at = now() WHERE id = $1 RETURNING *`,
      [cur.id, next.is_active, next.label, next.room_id, next.direction]);
    recordAudit({ req, action: 'update', entity_type: 'tap_reader', entity_id: cur.id,
                  meta: { is_active: next.is_active, room_id: next.room_id, direction: next.direction } });
    const room = rows[0].room_id ? (await db.query('SELECT name FROM rooms WHERE id = $1', [rows[0].room_id])).rows[0] : null;
    res.json({ reader: readerOut(Object.assign(rows[0], { room_name: room && room.name })) });
  } catch (e) { fail(res, e, ' PATCH'); }
});

// ── Unknown fobs ───────────────────────────────────────────────────────────
router.get('/unknown', async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `SELECT u.id, u.fob_uid, u.first_seen, u.last_seen, u.taps, t.label AS reader
         FROM tap_unknown_fobs u LEFT JOIN tap_readers t ON t.id = u.last_reader
        WHERE u.resolved_at IS NULL ORDER BY u.last_seen DESC LIMIT 100`);
    res.json({ unknown: rows.map(r => ({ id: r.id, fob: CLOCKDEV.maskFob(r.fob_uid), first_seen: r.first_seen,
                                         last_seen: r.last_seen, taps: r.taps, reader: r.reader })) });
  } catch (e) { fail(res, e, '/unknown'); }
});

router.post('/unknown/:id/assign', roost, async (req, res) => {
  const staffId = Number((req.body || {}).staff_id);
  const label = String((req.body || {}).label || '').trim().slice(0, 100) || null;
  if (!Number.isInteger(staffId)) return res.status(400).json({ error: 'staff_required', message: 'Choose who holds this fob.' });
  const pool = getPool();
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const u = (await db.query('SELECT * FROM tap_unknown_fobs WHERE id = $1 AND resolved_at IS NULL FOR UPDATE', [Number(req.params.id)])).rows[0];
    if (!u || !u.fob_uid) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'not_found', message: 'That fob has already been dealt with.' }); }
    const s = (await db.query('SELECT id, first_name, preferred_name FROM staff WHERE id = $1 AND is_active = true', [staffId])).rows[0];
    if (!s) { await db.query('ROLLBACK'); return res.status(400).json({ error: 'staff_required', message: 'Choose who holds this fob.' }); }
    const held = await TAP.findFob(db, u.fob_uid);
    if (held && held.is_active && held.staff_id !== staffId) {
      await db.query('ROLLBACK');
      return res.status(409).json({ error: 'fob_in_use', message: 'That fob is already registered to someone else.' });
    }
    const f = (await db.query(
      `INSERT INTO staff_fobs (staff_id, fob_uid, label, is_active, issued_by)
       VALUES ($1,$2,$3,true,$4)
       ON CONFLICT (fob_uid) DO UPDATE SET staff_id = EXCLUDED.staff_id, label = COALESCE(EXCLUDED.label, staff_fobs.label),
                                           is_active = true, deactivated_at = NULL
       RETURNING id`, [staffId, held ? held.fob_uid : u.fob_uid, label, req.user.id])).rows[0];
    // The number has done its job here: blank it.
    await db.query(`UPDATE tap_unknown_fobs SET resolved_at = now(), resolved_by = $2, resolution = 'assigned', staff_id = $3, fob_uid = NULL WHERE id = $1`,
                   [u.id, req.user.id, staffId]);
    await db.query('COMMIT');
    recordAudit({ req, action: 'create', entity_type: 'staff_fob', entity_id: f.id, meta: { staff_id: staffId, from_unknown: u.id } });
    res.json({ ok: true, fob_id: f.id, staff_id: staffId, name: s.preferred_name || s.first_name,
               door_note: 'This fob now works on the room readers. To make it open the front door too, add it in Door & access.' });
  } catch (e) { await db.query('ROLLBACK').catch(() => {}); fail(res, e, ' assign'); }
  finally { db.release(); }
});

router.post('/unknown/:id/dismiss', roost, async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `UPDATE tap_unknown_fobs SET resolved_at = now(), resolved_by = $2, resolution = 'dismissed', fob_uid = NULL
        WHERE id = $1 AND resolved_at IS NULL RETURNING id`, [Number(req.params.id), req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true });
  } catch (e) { fail(res, e, ' dismiss'); }
});

// ── Fobs, per member of staff ──────────────────────────────────────────────
router.get('/fobs', async (req, res) => {
  try {
    const db = getPool();
    const { rows: staff } = await db.query(
      `SELECT id, first_name, preferred_name, last_name, role FROM staff
        WHERE is_active = true AND COALESCE(is_demo,false) = false ORDER BY first_name, last_name`);
    const { rows: fobs } = await db.query(
      `SELECT sf.id, sf.staff_id, sf.fob_uid, sf.label, sf.registered_at, sf.device_recno, sf.device_state,
              (SELECT max(tapped_at) FROM tap_events te WHERE te.staff_id = sf.staff_id) AS last_tap
         FROM staff_fobs sf WHERE sf.is_active = true ORDER BY sf.registered_at`);
    res.json({ staff: staff.map(s => ({
      id: s.id, name: `${s.preferred_name || s.first_name} ${s.last_name || ''}`.trim(), role: s.role,
      fobs: fobs.filter(f => f.staff_id === s.id).map(f => ({
        id: f.id, fob: CLOCKDEV.maskFob(f.fob_uid), label: f.label, registered_at: f.registered_at,
        on_front_door: f.device_recno != null && !['removed', 'not_on_device'].includes(String(f.device_state || '')),
        last_tap: f.last_tap })),
    })) });
  } catch (e) { fail(res, e, '/fobs'); }
});

router.post('/fobs', roost, async (req, res) => {
  const staffId = Number((req.body || {}).staff_id);
  const uid = TAP.normaliseUid((req.body || {}).fob_uid);
  const label = String((req.body || {}).label || '').trim().slice(0, 100) || null;
  if (!Number.isInteger(staffId)) return res.status(400).json({ error: 'staff_required', message: 'Choose who holds this fob.' });
  if (!uid) return res.status(400).json({ error: 'bad_uid', message: 'That does not look like a fob number.' });
  try {
    const db = getPool();
    if (!(await db.query('SELECT 1 FROM staff WHERE id = $1 AND is_active = true', [staffId])).rows.length) {
      return res.status(400).json({ error: 'staff_required', message: 'Choose who holds this fob.' });
    }
    const held = await TAP.findFob(db, uid);
    if (held && held.is_active && held.staff_id !== staffId) return res.status(409).json({ error: 'fob_in_use', message: 'That fob is already registered to someone else.' });
    const f = (await db.query(
      `INSERT INTO staff_fobs (staff_id, fob_uid, label, is_active, issued_by) VALUES ($1,$2,$3,true,$4)
       ON CONFLICT (fob_uid) DO UPDATE SET staff_id = EXCLUDED.staff_id, label = COALESCE(EXCLUDED.label, staff_fobs.label),
                                           is_active = true, deactivated_at = NULL
       RETURNING id`, [staffId, held ? held.fob_uid : uid, label, req.user.id])).rows[0];
    await db.query(`UPDATE tap_unknown_fobs SET resolved_at = now(), resolved_by = $2, resolution = 'assigned', staff_id = $3, fob_uid = NULL
                     WHERE resolved_at IS NULL AND fob_uid = ANY($1::text[])`, [TAP.uidCandidates(uid), req.user.id, staffId]);
    recordAudit({ req, action: 'create', entity_type: 'staff_fob', entity_id: f.id, meta: { staff_id: staffId, typed: true } });
    res.status(201).json({ ok: true, fob_id: f.id });
  } catch (e) { fail(res, e, ' POST /fobs'); }
});

router.post('/fobs/:id/unassign', roost, async (req, res) => {
  try {
    const db = getPool();
    const f = (await db.query('SELECT id, staff_id, device_recno, device_state FROM staff_fobs WHERE id = $1 AND is_active = true', [Number(req.params.id)])).rows[0];
    if (!f) return res.status(404).json({ error: 'not_found' });
    // A fob that is on the front door panel has to come off the PANEL too, and
    // only Door & access does that (and checks it worked). Taking it off here
    // would leave a fob that opens the door and belongs to nobody.
    if (f.device_recno != null && !['removed', 'not_on_device'].includes(String(f.device_state || ''))) {
      return res.status(409).json({ error: 'use_door_page', href: '/door-access.html',
        message: 'This fob also opens the front door. Take it off in Door & access, which removes it from the door panel as well.' });
    }
    await db.query('UPDATE staff_fobs SET is_active = false, deactivated_at = now() WHERE id = $1', [f.id]);
    await db.query(`UPDATE staff_room_presence SET left_at = now(), left_reason = 'fob_removed' WHERE staff_id = $1 AND left_at IS NULL
                      AND NOT EXISTS (SELECT 1 FROM staff_fobs x WHERE x.staff_id = $1 AND x.is_active = true)`, [f.staff_id]);
    recordAudit({ req, action: 'update', entity_type: 'staff_fob', entity_id: f.id, meta: { staff_id: f.staff_id, unassigned: true } });
    res.json({ ok: true });
  } catch (e) { fail(res, e, ' unassign'); }
});

// ── Everyone's taps ────────────────────────────────────────────────────────
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
router.get('/history', async (req, res) => {
  try {
    const db = getPool();
    const day = isDate(req.query.date) ? req.query.date : TAP.londonDate(new Date());
    const staffId = req.query.staff_id ? Number(req.query.staff_id) : null;
    const args = [day]; let who = '';
    if (Number.isInteger(staffId)) { args.push(staffId); who = 'AND e.staff_id = $2'; }
    const { rows } = await db.query(
      `SELECT e.id, e.tapped_at, e.kind, e.outcome, e.is_break, e.staff_id, s.first_name, s.preferred_name, s.last_name,
              t.label AS reader, r.name AS room
         FROM tap_events e LEFT JOIN staff s ON s.id = e.staff_id LEFT JOIN tap_readers t ON t.id = e.reader
         LEFT JOIN rooms r ON r.id = e.room_id
        WHERE (e.tapped_at AT TIME ZONE 'Europe/London')::date = $1::date ${who}
        ORDER BY e.tapped_at DESC, e.id DESC LIMIT 500`, args);
    res.json({ date: day, taps: rows.map(r => ({
      id: r.id, at: r.tapped_at, kind: r.kind, outcome: r.outcome, is_break: r.is_break, staff_id: r.staff_id,
      name: r.staff_id ? `${r.preferred_name || r.first_name} ${r.last_name || ''}`.trim() : null, reader: r.reader, room: r.room })) });
  } catch (e) { fail(res, e, '/history'); }
});

module.exports = router;
