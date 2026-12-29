'use strict';
/* ===========================================================================
 * tap-readers.js — b680 (2026-12-01)
 *
 * Staff tap in and out of rooms with their fobs; the front door fob works too.
 * ONE entry point, processTap(), behind POST /api/clockin/tap, for every reader:
 *
 *   kind 'room'  a reader by a room door. A tap TOGGLES that person in or out of
 *                that room (table staff_room_presence, one row per stay).
 *                  - the first tap of the day also clocks them in, if nothing
 *                    else has yet (the door, the sign-in board);
 *                  - tapping out of a room is the start of a break: it writes a
 *                    clock_out, and the next tap into a room writes a clock_in,
 *                    so clock-pairing.js counts the gap as a break exactly as it
 *                    does for any other out/in pair (settings.tap_room_out_is_break,
 *                    'true' by default; 'false' = rooms only, pay untouched);
 *                  - tapping into a DIFFERENT room while still in one is a move:
 *                    one stay closes, the next opens, no clock event, no break.
 *   kind 'door'  the front door panel. Clock in or out through the SAME handler
 *                the Dahua webhook has always used (handleFobEvent in
 *                src/routes/clockin.js), so there is one set of repeat-tap and
 *                cross-source rules. The reader row's direction decides which.
 *
 * WHO MAY CALL
 * A reader proves itself with its own secret (tap_readers.secret_hash = sha256 of
 * a 32-byte random value shown once in Roost). An unknown reader id and a wrong
 * secret get the same answer. A 'wedge' reader (a USB reader typing into
 * /ey/tap on a room tablet) must ALSO arrive from an enrolled Nest tablet.
 *
 * FOB NUMBERS ARE CREDENTIALS (b310)
 * The number is kept in staff_fobs, and in tap_unknown_fobs only until that fob
 * is registered or dismissed. tap_events and staff_clock_events carry the salted
 * hash (clock-devices.hashFob). Nothing here logs or returns a number.
 * ===========================================================================*/

const crypto   = require('crypto');
const CLOCKDEV = require('./clock-devices');
const CLOCKDAY = require('./clock-day');

const TZ = 'Europe/London';
const londonDate = ts => new Date(ts).toLocaleDateString('en-CA', { timeZone: TZ });

// ── Secrets ────────────────────────────────────────────────────────────────
function newSecret() { return crypto.randomBytes(32).toString('base64url'); }
function hashSecret(s) { return crypto.createHash('sha256').update(String(s || '')).digest('hex'); }
function secretMatches(secret, hash) {
  if (!secret || !hash) return false;
  const a = Buffer.from(hashSecret(secret)), b = Buffer.from(String(hash));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** The secret a reader sent: x-reader-secret, or the Basic-auth password, or body.secret. */
function secretFrom(req) {
  const h = req.headers || {};
  if (h['x-reader-secret']) return String(h['x-reader-secret']);
  const a = h.authorization || '';
  if (a.startsWith('Basic ')) {
    try { const d = Buffer.from(a.slice(6), 'base64').toString('utf8'); return d.slice(d.indexOf(':') + 1); } catch (_) { /* fall through */ }
  }
  const b = req.body;
  return (b && typeof b === 'object' && b.secret) ? String(b.secret) : '';
}

// ── Fob numbers ────────────────────────────────────────────────────────────
/**
 * Readers do not agree on how to print the same fob:
 *   an ESPHome PN532/RC522 gives  "74-10-37-94"      (hex, in read order)
 *   the door panel gives          "74103794" or the bytes reversed
 *   a USB keyboard reader gives   "2486636660"       (10 decimal digits) or 8 hex
 * So a number is tidied to ONE form (upper-case hex, no separators; a 10-digit
 * all-decimal number is taken as decimal), and a fob is looked up by that form
 * AND by its bytes reversed. The first registration decides which is stored.
 */
function normaliseUid(raw) {
  let s = String(raw == null ? '' : raw).trim().toUpperCase().replace(/^0X/, '').replace(/[\s:\-.]/g, '');
  if (!s || s.length > 32 || !/^[0-9A-F]+$/.test(s)) return null;
  if (/^[0-9]{9,10}$/.test(s) && Number(s) <= 0xFFFFFFFF) s = Number(s).toString(16).toUpperCase().padStart(8, '0');
  if (s.length < 6) return null;
  return s;
}
function reverseBytes(hex) {
  if (!hex || hex.length % 2) return null;
  return hex.match(/../g).reverse().join('');
}
function uidCandidates(uid) {
  const out = [uid];
  const r = reverseBytes(uid);
  if (r && r !== uid) out.push(r);
  return out;
}

async function textSetting(db, key, fallback) {
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
    return rows.length && rows[0].value != null ? String(rows[0].value).trim() : fallback;
  } catch (_) { return fallback; }
}
const isOn = v => /^(true|on|yes|1)$/i.test(String(v || ''));

// ── Readers ────────────────────────────────────────────────────────────────
async function findReader(db, readerId) {
  const id = String(readerId || '').trim().slice(0, 80);
  if (!id) return null;
  const { rows } = await db.query(
    `SELECT t.*, r.name AS room_name FROM tap_readers t LEFT JOIN rooms r ON r.id = t.room_id
      WHERE lower(t.reader_id) = lower($1)`, [id]);
  return rows[0] || null;
}

/**
 * @returns {{ok:true, reader}|{ok:false, status:number, error:string}}
 * 'refused' covers both an unknown reader and a wrong secret, on purpose.
 */
async function authenticate(db, req, readerId) {
  let reader;
  try { reader = await findReader(db, readerId); }
  catch (e) { if (e.code === '42P01') return { ok: false, status: 403, error: 'refused' }; throw e; }
  const secret = secretFrom(req);
  if (!reader || !secretMatches(secret, reader.secret_hash)) {
    if (reader) db.query('UPDATE tap_readers SET last_refused = now() WHERE id = $1', [reader.id]).catch(() => {});
    return { ok: false, status: 403, error: 'refused' };
  }
  if (!reader.is_active) {
    db.query('UPDATE tap_readers SET last_refused = now() WHERE id = $1', [reader.id]).catch(() => {});
    return { ok: false, status: 403, error: 'reader_disabled' };
  }
  // b690: a 'screen' reader is the USB reader on a room board's computer. Its taps arrive through
  // POST /api/board/tap with that board's own token (src/routes/board.js), never here on a secret.
  if (reader.transport === 'screen') return { ok: false, status: 403, error: 'refused' };
  if (reader.transport === 'wedge') {
    const dev = req._enrolledDevice;
    if (!dev || dev.revoked || !['ey_tablet', 'ey_laptop'].includes(dev.device_type)) {
      return { ok: false, status: 403, error: 'tablet_not_enrolled' };
    }
  }
  return { ok: true, reader };
}

// ── The tap log ────────────────────────────────────────────────────────────
async function logTap(db, reader, row) {
  const { rows } = await db.query(
    `INSERT INTO tap_events (reader, kind, room_id, staff_id, fob_hash, outcome, is_break, clock_event_id, presence_id, tapped_at, meta)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) RETURNING id`,
    [reader.id, reader.kind, reader.room_id || null, row.staff_id || null, row.fob_hash || null, row.outcome,
     !!row.is_break, row.clock_event_id || null, row.presence_id || null, row.at, JSON.stringify(row.meta || {})]);
  return rows[0].id;
}

async function noteUnknown(db, reader, uid, at) {
  const hash = CLOCKDEV.hashFob(uid);
  const up = await db.query(
    `UPDATE tap_unknown_fobs SET last_seen = $2, taps = taps + 1, last_reader = $3
      WHERE fob_hash = $1 AND resolved_at IS NULL RETURNING id`, [hash, at, reader.id]);
  if (!up.rows.length) {
    await db.query(
      `INSERT INTO tap_unknown_fobs (fob_hash, fob_uid, first_seen, last_seen, last_reader)
       VALUES ($1,$2,$3,$3,$4) ON CONFLICT DO NOTHING`, [hash, uid, at, reader.id]);
  }
  return hash;
}

/** The active fob row for a number in any of the forms a reader may print it. */
async function findFob(db, uid) {
  const { rows } = await db.query(
    `SELECT sf.id, sf.staff_id, sf.fob_uid, sf.is_active, s.first_name, s.preferred_name, s.is_active AS staff_active
       FROM staff_fobs sf JOIN staff s ON s.id = sf.staff_id
      WHERE sf.fob_uid = ANY($1::text[])
      ORDER BY sf.is_active DESC, (sf.fob_uid = $2) DESC LIMIT 1`, [uidCandidates(uid), uid]);
  return rows[0] || null;
}
const shownName = f => (f.preferred_name || f.first_name || 'Staff');

// ── Keeping the room list honest ───────────────────────────────────────────
/**
 * Close stays that cannot still be true: one from an earlier day, and one whose
 * person has since clocked out some other way (the sign-in board, the door, the
 * automatic close). Called before every tap and every read of the live view.
 */
async function tidy(db, staffId, now = new Date()) {
  const today = londonDate(now);
  const who = staffId ? 'AND p.staff_id = $2' : '';
  const args = staffId ? [today, staffId] : [today];
  await db.query(
    `UPDATE staff_room_presence p
        SET left_at = LEAST(now(), ((p.day + 1)::timestamp AT TIME ZONE '${TZ}')), left_reason = 'day_end'
      WHERE p.left_at IS NULL AND p.day < $1::date ${who}`, args);
  await db.query(
    `UPDATE staff_room_presence p
        SET left_at = e.event_time, left_reason = 'clocked_out'
       FROM (SELECT DISTINCT ON (c.staff_id) c.staff_id, c.event_type, c.event_time
               FROM staff_clock_events_current c
              WHERE (c.event_time AT TIME ZONE '${TZ}')::date = $1::date
              ORDER BY c.staff_id, c.event_time DESC, c.id DESC) e
      WHERE e.staff_id = p.staff_id AND p.left_at IS NULL AND p.day = $1::date ${who}
        AND e.event_type = 'clock_out' AND e.event_time >= p.entered_at`, args);
}

async function writeClock(db, { staffId, type, reader, fobHash, at }) {
  const { rows } = await db.query(
    `INSERT INTO staff_clock_events (staff_id, event_type, method, fob_hash, device_id, door_name, event_time, source, source_raw)
     VALUES ($1,$2,'fob',$3,$4,$5,$6,$7,$8::jsonb) RETURNING id`,
    [staffId, type, fobHash, reader.reader_id, reader.label, at, 'fob:tap:' + reader.reader_id,
     JSON.stringify({ tap_reader: reader.reader_id, kind: reader.kind, room_id: reader.room_id || null })]);
  return rows[0].id;
}

// ── A room tap ─────────────────────────────────────────────────────────────
async function roomTap(pool, reader, fob, at) {
  const staffId = fob.staff_id;
  const fobHash = CLOCKDEV.hashFob(fob.fob_uid);
  const day = londonDate(at);
  const repeat = Number(await textSetting(pool, 'tap_repeat_seconds', '8')) || 0;
  const breakMode = isOn(await textSetting(pool, 'tap_room_out_is_break', 'true'));

  const db = await pool.connect();
  let out, clockTouched = false;
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(680, $1)', [staffId]);   // one tap at a time per person
    await tidy(db, staffId, at);

    const open = (await db.query(
      `SELECT p.id, p.room_id, r.name AS room_name FROM staff_room_presence p JOIN rooms r ON r.id = p.room_id
        WHERE p.staff_id = $1 AND p.left_at IS NULL`, [staffId])).rows[0] || null;

    // The same fob held on the same reader again: one tap.
    const last = (await db.query(
      `SELECT id, outcome, tapped_at FROM tap_events
        WHERE staff_id = $1 AND reader = $2 AND outcome IN ('room_in','room_out','room_move')
        ORDER BY tapped_at DESC, id DESC LIMIT 1`, [staffId, reader.id])).rows[0];
    if (last && Math.abs(at - new Date(last.tapped_at)) < repeat * 1000) {
      const id = await logTap(db, reader, { staff_id: staffId, fob_hash: fobHash, outcome: 'repeat', at, meta: { repeat_of: last.id } });
      await db.query('COMMIT');
      return { ok: true, result: 'repeat', tap_id: id, staff_id: staffId, name: shownName(fob),
               in_room: open ? open.room_name : null, state: open ? 'in' : 'out' };
    }

    const lastClock = await CLOCKDAY.lastEvent(db, staffId, day);
    const clockedIn = !!(lastClock && lastClock.event_type === 'clock_in');

    if (open && open.room_id === reader.room_id) {
      // ── OUT of this room ──
      await db.query(`UPDATE staff_room_presence SET left_at = $2, left_reason = 'tap', out_reader = $3 WHERE id = $1`, [open.id, at, reader.id]);
      let clockId = null;
      if (breakMode && clockedIn) { clockId = await writeClock(db, { staffId, type: 'clock_out', reader, fobHash, at }); clockTouched = true; }
      const id = await logTap(db, reader, { staff_id: staffId, fob_hash: fobHash, outcome: 'room_out', is_break: breakMode,
                                           clock_event_id: clockId, presence_id: open.id, at });
      out = { ok: true, result: 'out', state: 'out', tap_id: id, staff_id: staffId, name: shownName(fob),
              room: reader.room_name, in_room: null, clocked: clockId ? 'out' : null, on_break: breakMode };
    } else {
      // ── IN to this room (from nowhere, or from another room) ──
      if (open) await db.query(`UPDATE staff_room_presence SET left_at = $2, left_reason = 'moved', out_reader = $3 WHERE id = $1`, [open.id, at, reader.id]);
      const pres = (await db.query(
        `INSERT INTO staff_room_presence (staff_id, room_id, day, entered_at, in_reader) VALUES ($1,$2,$3::date,$4,$5) RETURNING id`,
        [staffId, reader.room_id, day, at, reader.id])).rows[0];
      let clockId = null, breakEnded = false;
      if (!clockedIn) {
        clockId = await writeClock(db, { staffId, type: 'clock_in', reader, fobHash, at });
        clockTouched = true;
        breakEnded = !!(lastClock && lastClock.event_type === 'clock_out');
      }
      const id = await logTap(db, reader, { staff_id: staffId, fob_hash: fobHash, outcome: open ? 'room_move' : 'room_in', is_break: breakEnded,
                                           clock_event_id: clockId, presence_id: pres.id, at,
                                           meta: open ? { from_room: open.room_id } : (breakEnded ? { break_ended: true } : {}) });
      out = { ok: true, result: open ? 'moved' : 'in', state: 'in', tap_id: id, staff_id: staffId, name: shownName(fob),
              room: reader.room_name, in_room: reader.room_name, from_room: open ? open.room_name : null,
              clocked: clockId ? 'in' : null, break_ended: breakEnded };
    }
    await db.query('COMMIT');
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { db.release(); }

  if (clockTouched) {
    try {
      const d = await CLOCKDAY.recomputeDay(pool, staffId, day);
      out.break_minutes = d.breakMinutes; out.worked_minutes = d.workedMinutes;
    } catch (e) { console.error('[tap] recomputeDay:', e.message); }
  }
  return out;
}

// ── A door tap ─────────────────────────────────────────────────────────────
async function doorTap(pool, reader, uid, fob, at, handleFobEvent) {
  const r = await handleFobEvent({
    fob_uid: fob ? fob.fob_uid : uid,
    door_name: reader.label,
    event_time: at.toISOString(),
    source_raw: { tap_reader: reader.reader_id, kind: 'door' },
    device: { device_id: reader.reader_id, label: reader.label, direction: reader.direction },
    source: 'fob:tap:' + reader.reader_id,
  });
  if (r.unknown_fob) {
    const hash = await noteUnknown(pool, reader, uid, at);
    const id = await logTap(pool, reader, { fob_hash: hash, outcome: 'unknown_fob', at });
    return { ok: true, result: 'unknown', tap_id: id };
  }
  const fobHash = CLOCKDEV.hashFob(fob.fob_uid);
  if (r.ignored) {
    const id = await logTap(pool, reader, { staff_id: r.staff_id, fob_hash: fobHash, outcome: 'repeat', at });
    return { ok: true, result: 'repeat', tap_id: id, staff_id: r.staff_id, name: shownName(fob) };
  }
  const meta = {};
  if (r.event_type === 'clock_out') await tidy(pool, r.staff_id, at);
  if (r.event_type === 'clock_in') {
    // "First staff fob of the day disarms the alarm" — a STUB until Alarmo exists.
    // It records what it would call and calls nothing.
    if (isOn(await textSetting(pool, 'tap_door_first_fob_disarms_alarm', 'false'))) {
      const { rows } = await pool.query(
        `SELECT 1 FROM tap_events WHERE kind = 'door' AND outcome = 'clock_in'
            AND (tapped_at AT TIME ZONE '${TZ}')::date = $1::date LIMIT 1`, [londonDate(at)]);
      if (!rows.length) {
        meta.alarm_stub = { would_call: 'alarm_control_panel.alarm_disarm',
                            entity_id: await textSetting(pool, 'tap_alarm_entity', 'alarm_control_panel.alarmo'),
                            called: false };
        console.log('[tap] alarm stub: would call', meta.alarm_stub.would_call, 'on', meta.alarm_stub.entity_id, '(nothing was called)');
      }
    }
  }
  const id = await logTap(pool, reader, { staff_id: r.staff_id, fob_hash: fobHash, outcome: r.event_type, at,
                                         clock_event_id: r.event_id, is_break: false, meta });
  return { ok: true, result: r.event_type === 'clock_in' ? 'clocked_in' : 'clocked_out', tap_id: id, staff_id: r.staff_id,
           name: shownName(fob), break_minutes: r.break_minutes, alarm_stub: meta.alarm_stub || undefined };
}

/**
 * One tap from an authenticated reader.
 * @param pool            pg pool
 * @param reader          the tap_readers row (from authenticate())
 * @param rawUid          whatever the reader read
 * @param handleFobEvent  the door clock handler from src/routes/clockin.js
 * @param [at]            Date; tests only. A reader's own clock is never believed.
 */
async function processTap(pool, { reader, rawUid, handleFobEvent, at }) {
  at = at instanceof Date ? at : new Date();
  pool.query('UPDATE tap_readers SET last_seen = now() WHERE id = $1', [reader.id]).catch(() => {});
  const uid = normaliseUid(rawUid);
  if (!uid) return { ok: false, status: 400, error: 'bad_uid' };

  const fob = await findFob(pool, uid);
  if (fob && (!fob.is_active || !fob.staff_active)) {
    const id = await logTap(pool, reader, { staff_id: fob.staff_id, fob_hash: CLOCKDEV.hashFob(fob.fob_uid), outcome: 'inactive_fob', at });
    return { ok: true, result: 'inactive_fob', tap_id: id };
  }
  if (reader.kind === 'door') return doorTap(pool, reader, uid, fob, at, handleFobEvent);

  if (!fob) {
    const hash = await noteUnknown(pool, reader, uid, at);
    const id = await logTap(pool, reader, { fob_hash: hash, outcome: 'unknown_fob', at });
    return { ok: true, result: 'unknown', tap_id: id };
  }
  return roomTap(pool, reader, fob, at);
}

// ── The live room view ─────────────────────────────────────────────────────
/**
 * Who is in each room now, against the children signed in to it, on the ratio
 * engine's own maths (age bands, the configured ratios, the rounding mode).
 * Children are counted, never listed.
 */
async function liveRooms(db, now = new Date()) {
  const ratioEngine = require('../services/ratio-engine');
  const { countsOnRatio } = require('./ratio-eligibility');
  await tidy(db, null, now);
  const today = londonDate(now);
  const ratios = await ratioEngine.getRatios(db);

  const { rows: rooms } = await db.query('SELECT id, name FROM rooms ORDER BY id');
  const { rows: staff } = await db.query(
    `SELECT p.room_id, p.entered_at, s.id, s.first_name, s.preferred_name, s.role, s.counts_on_ratio, s.ratio_level
       FROM staff_room_presence p JOIN staff s ON s.id = p.staff_id
      WHERE p.left_at IS NULL AND p.day = $1::date ORDER BY p.entered_at`, [today]);
  const { rows: kids } = await db.query(
    `SELECT c.room_id, c.date_of_birth AS dob FROM children c JOIN attendance a ON a.child_id = c.id
      WHERE a.date = $1::date AND a.sign_in_time IS NOT NULL AND a.sign_out_time IS NULL
        AND COALESCE(a.absent,false) = false AND COALESCE(c.is_demo,false) = false`, [today]);
  // Clocked in, but in no room: on a break, in the office, or forgot to tap.
  const { rows: elsewhere } = await db.query(
    `SELECT s.id, s.first_name, s.preferred_name, s.role, s.counts_on_ratio, e.event_time
       FROM staff s
       JOIN LATERAL (SELECT event_type, event_time FROM staff_clock_events_current c
                      WHERE c.staff_id = s.id AND (c.event_time AT TIME ZONE '${TZ}')::date = $1::date
                      ORDER BY c.event_time DESC, c.id DESC LIMIT 1) e ON true
      WHERE s.is_active = true AND COALESCE(s.is_demo,false) = false AND e.event_type = 'clock_in'
        AND NOT EXISTS (SELECT 1 FROM staff_room_presence p WHERE p.staff_id = s.id AND p.left_at IS NULL)
      ORDER BY lower(COALESCE(NULLIF(btrim(s.preferred_name), ''), s.first_name)), s.id`, [today]);
  const { rows: readers } = await db.query(
    `SELECT room_id, count(*) FILTER (WHERE is_active)::int AS active, max(last_seen) AS last_seen
       FROM tap_readers WHERE kind = 'room' GROUP BY room_id`);

  const out = rooms.map(r => {
    const inRoom = staff.filter(s => s.room_id === r.id);
    const counts = { under2: 0, two: 0, threePlus: 0 };
    for (const k of kids) if (k.room_id === r.id && k.dob) counts[ratioEngine.ageBandOn(new Date(k.dob).toLocaleDateString('en-CA', { timeZone: TZ }), today)]++;
    const children = counts.under2 + counts.two + counts.threePlus;
    const required = ratioEngine.requiredStaff(counts, ratios);
    const counting = inRoom.filter(countsOnRatio).length;
    const rd = readers.find(x => x.room_id === r.id);
    return {
      room_id: r.id, room: r.name,
      staff: inRoom.map(s => ({ id: s.id, name: s.preferred_name || s.first_name, role: s.role,
                                counts_on_ratio: countsOnRatio(s), since: s.entered_at })),
      staff_counting: counting, children, bands: counts, required,
      status: !rd || !rd.active ? 'no_reader' : (children === 0 ? 'empty' : (counting >= required ? 'ok' : 'short')),
      short_by: Math.max(0, required - counting),
      reader_last_seen: rd ? rd.last_seen : null,
    };
  });
  return {
    at: now.toISOString(), ratios: { under2: ratios.under2, two: ratios.two, threePlus: ratios.threePlus, rounding: ratios.rounding },
    rooms: out,
    not_in_a_room: elsewhere.map(s => ({
      id: s.id, name: s.preferred_name || s.first_name, role: s.role, since: s.event_time })),
  };
}

// ── Retention ──────────────────────────────────────────────────────────────
/** Tap records are HR data: kept settings.tap_retention_months (12), then removed. */
async function purgeOld(db) {
  const months = Math.max(1, Number(await textSetting(db, 'tap_retention_months', '12')) || 12);
  const a = await db.query(`DELETE FROM tap_events WHERE tapped_at < now() - make_interval(months => $1::int)`, [months]);
  const b = await db.query(`DELETE FROM staff_room_presence WHERE left_at IS NOT NULL AND entered_at < now() - make_interval(months => $1::int)`, [months]);
  const c = await db.query(`DELETE FROM tap_unknown_fobs WHERE last_seen < now() - make_interval(months => $1::int)`, [months]);
  return { months, tap_events: a.rowCount, presence: b.rowCount, unknown_fobs: c.rowCount };
}
let _lastPurge = 0;
/** At most once a day per process, from whichever read happens first. Never throws. */
function purgeSometimes(db) {
  if (Date.now() - _lastPurge < 24 * 3600 * 1000) return;
  _lastPurge = Date.now();
  purgeOld(db).then(r => { if (r.tap_events || r.presence || r.unknown_fobs) console.log('[tap] retention:', JSON.stringify(r)); })
              .catch(e => console.error('[tap] retention:', e.message));
}

module.exports = {
  newSecret, hashSecret, secretMatches, secretFrom,
  normaliseUid, reverseBytes, uidCandidates,
  findReader, authenticate, processTap, findFob, tidy, liveRooms,
  purgeOld, purgeSometimes, textSetting, londonDate,
};
