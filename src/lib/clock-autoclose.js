'use strict';

const CLOCKDAY = require('./clock-day');
const TZ = CLOCKDAY.TZ; // 'Europe/London'

let _retryAfter = 0; // set when the b404 columns are missing, so we don't spam errors

/** A time-of-day setting ('HH:MM'), with a stated fallback. Never throws. */
async function _timeSetting(db, key, fallback) {
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
    const v = rows[0] && String(rows[0].value || '').trim();
    return (v && /^([01]\d|2[0-3]):[0-5]\d$/.test(v)) ? v : fallback;
  } catch (_) { return fallback; }
}

/** A numeric setting >= min, with a stated fallback. Never throws. */
async function _numSetting(db, key, fallback, min) {
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
    const n = rows.length ? Number(rows[0].value) : NaN;
    return Number.isFinite(n) && n >= min ? n : fallback;
  } catch (_) { return fallback; }
}

/**
 * 774 (26 Dec 2026): "is it closed already? then close it" has to be one step. Two boards opened in the same second both saw an open shift and
 * both closed it: 87 days on live carry the same automatic sign-out two or three times (the hours were still right, the list was not). One lock
 * per person, held for this one insert; the second caller waits, looks again and finds it closed.
 */
async function _onePerPerson(db, staffId, sql, params) {
  if (typeof db.connect !== 'function' || !('totalCount' in db)) return db.query(sql, params);   // a client inside the caller's own transaction
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT pg_advisory_xact_lock(hashtext('clock-autoclose'), $1::int)", [staffId]);
    const r = await c.query(sql, params);
    await c.query('COMMIT');
    return r;
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

/**
 * Close out any staff member whose most recent LIVE clock event is an
 * unmatched clock_in that is now overdue (see the header). Safe to call on
 * every page load.
 *
 * @param {object} db
 * @param {{staffId?: number, now?: number}} [opts]  staffId limits the sweep to
 *        one person; now (ms since epoch) is for tests only.
 * @returns {Promise<Array<{staff_id:number, event_id:number, reason:string, closed_at:string}>>}
 */
async function autoCloseOverdueShifts(db, { staffId, now: nowOverride } = {}) {
  if (Date.now() < _retryAfter) return [];
  const closingTime  = await _timeSetting(db, 'closing_time', '18:00');
  const longGapHours = await _numSetting(db, 'clock_autoclose_long_gap_hours', 14, 0.01);
  const graceMin     = await _numSetting(db, 'clock_autoclose_grace_minutes', 60, 0);

  // One row per staff member — the single most recent live event they have,
  // ever — kept only when that event is an un-matched clock_in. Bounded by
  // headcount, not by how far back their open shift started.
  const { rows: open } = await db.query(`
    WITH last_ev AS (
      SELECT DISTINCT ON (e.staff_id) e.staff_id, e.id, e.event_type, e.event_time
        FROM staff_clock_events_current e
        JOIN staff s ON s.id = e.staff_id AND s.is_active = true
       WHERE ($1::int IS NULL OR e.staff_id = $1)
       ORDER BY e.staff_id, e.event_time DESC, e.id DESC
    )
    SELECT staff_id, id AS event_id, event_time,
           (((event_time AT TIME ZONE '${TZ}')::date)::text || ' ' || $2::text)::timestamp
             AT TIME ZONE '${TZ}' AS close_at,
           ((((event_time AT TIME ZONE '${TZ}')::date + 1)::timestamp AT TIME ZONE '${TZ}')
             - interval '1 minute') AS day_end
      FROM last_ev
     WHERE event_type = 'clock_in'`,
    [staffId || null, closingTime]
  );
  if (!open.length) return [];

  const now = nowOverride || Date.now();
  const closed = [];
  for (const row of open) {
    const clockInMs = new Date(row.event_time).getTime();
    const closeAtMs = new Date(row.close_at).getTime();
    const dayEndMs  = new Date(row.day_end).getTime();

    let reason = null, eventMs = null;
    if (clockInMs < closeAtMs) {
      if (now >= closeAtMs + graceMin * 60000) { reason = 'closing_time'; eventMs = closeAtMs; }
    } else if (dayEndMs > clockInMs && now >= dayEndMs) {
      reason = 'end_of_day'; eventMs = dayEndMs;
    }
    if (!reason && now - clockInMs >= longGapHours * 3600000) {
      reason = 'long_gap';
      eventMs = (dayEndMs > clockInMs) ? Math.min(now, dayEndMs) : now;
    }
    if (!reason) continue; // still legitimately open
    if (eventMs <= clockInMs) eventMs = clockInMs + 60000; // never before/at the tap it closes

    const dateOfEvent = new Date(row.event_time).toLocaleDateString('en-CA', { timeZone: TZ });

    let ins;
    try {
      ({ rows: ins } = await _onePerPerson(db, row.staff_id, `
        INSERT INTO staff_clock_events
          (staff_id, event_type, method, event_time, source, recorded_by,
           is_automatic, auto_close_reason, source_raw)
        SELECT $1::int, 'clock_out', 'auto', $2::timestamptz, 'auto_close', NULL, true, $3::text, $4::jsonb
         WHERE NOT EXISTS (
           SELECT 1 FROM staff_clock_events x
            WHERE x.staff_id = $1::int AND x.is_automatic = true
              AND (x.source_raw->>'open_since_event_id')::int = $5::int)
        RETURNING id`,
        [row.staff_id, new Date(eventMs).toISOString(), reason,
         JSON.stringify({
           closing_time: closingTime,
           grace_minutes: graceMin,
           long_gap_hours: longGapHours,
           open_since_event_id: row.event_id,
         }),
         row.event_id]
      ));
    } catch (e) {
      if (e && e.code === '42703') { // undefined_column: migration not applied yet
        _retryAfter = Date.now() + 60000;
        console.error('[clock-autoclose] skipped — apply migrations/2026-10-06-b404-staff-signin-autoclose.sql:', e.message);
        return closed;
      }
      throw e;
    }
    if (!ins.length) continue; // already closed by a concurrent read

    // b310 rule: staff_shifts is DERIVED, never patched by hand — replay the
    // whole day from the events, same as every other writer in this codebase.
    await CLOCKDAY.recomputeDay(db, row.staff_id, dateOfEvent);

    closed.push({ staff_id: row.staff_id, event_id: ins[0].id, reason, closed_at: new Date(eventMs).toISOString() });
  }
  return closed;
}

module.exports = { autoCloseOverdueShifts };
