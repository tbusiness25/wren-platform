'use strict';
/**
 * 27 Dec 2026 (question 2): nobody can ask for the same whole day of holiday twice.
 * Two taps, or the same week asked for again, used to make two waiting requests, and both came off the balance if both
 * were approved. This looks only at the person's own waiting or approved holiday. Half days and sickness are left alone.
 */
const S = () => process.env.PG_SCHEMA || 'ladn';
const DAY = 86400000;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v);
const weekday = d => ![0, 6].includes(new Date(d + 'T00:00:00Z').getUTCDay());
const isHalf = v => v != null && v !== false && !['', 'none', 'false', 'f', 'no', '0'].includes(String(v).trim().toLowerCase());
const words = (d, year) => `${Number(d.slice(8))} ${MONTHS[Number(d.slice(5, 7)) - 1]}${year ? ' ' + d.slice(0, 4) : ''}`;

/** The part of a booking that is whole days off, or null. Wren puts a half on the last day; BrightHR can put one at either end. */
function wholePart(b) {
  let { from, to } = b;
  if (isHalf(b.half)) {
    if (from === to) return null;
    to = addDays(to, -1);
    if (b.brighthr) from = addDays(from, 1);
  }
  return from <= to ? { from, to } : null;
}

/** Pure: the first and last weekday two bookings both take as whole days, or null. */
function overlap(a, b) {
  const x = wholePart(a), y = wholePart(b);
  if (!x || !y) return null;
  let from = x.from > y.from ? x.from : y.from, to = x.to < y.to ? x.to : y.to;
  while (from <= to && !weekday(from)) from = addDays(from, 1);
  while (to >= from && !weekday(to)) to = addDays(to, -1);
  return from <= to ? { from, to } : null;
}

/** Pure: what the person is told. */
function message(o, status, today) {
  const year = o.from.slice(0, 4) !== String(today || new Date().toISOString()).slice(0, 4) || o.from.slice(0, 4) !== o.to.slice(0, 4);
  const first = o.from.slice(0, 7) === o.to.slice(0, 7) ? String(Number(o.from.slice(8))) : words(o.from, year);
  const when = o.from === o.to ? words(o.from, year) : `${first} to ${words(o.to, year)}`;
  return status === 'approved' ? `You already have ${when} booked as holiday.` : `You have already asked for ${when}. It is waiting for a decision.`;
}

/** @returns {Promise<null|{id,status,from,to,message}>} the person's own booking that already takes one of these whole days */
async function find(db, staffId, { from, to, half }) {
  const want = { from: String(from || '').slice(0, 10), to: String(to || '').slice(0, 10), half };
  if (!isDate(want.from) || !isDate(want.to) || !wholePart(want)) return null;
  const { rows } = await db.query(
    `SELECT id, start_date::text AS d1, COALESCE(end_date, start_date)::text AS d2, status, half_day, created_via
       FROM ${S()}.absence_requests
      WHERE staff_id = $1 AND request_type = 'holiday' AND status IN ('approved','pending')
        AND start_date <= $3::date AND COALESCE(end_date, start_date) >= $2::date
      ORDER BY (status = 'approved') DESC, start_date, id`, [staffId, want.from, want.to]);
  for (const r of rows) {
    const o = overlap(want, { from: r.d1, to: r.d2, half: r.half_day, brighthr: r.created_via === 'brighthr' });
    if (o) return { id: r.id, status: r.status, ...o, message: message(o, r.status) };
  }
  return null;
}

/**
 * Save a request and be sure there is only one: two taps arriving together wait for each other here.
 * `insert(client)` does the saving. Resolves { clash } or { result }.
 */
async function saveOnce(pool, staffId, req, insert) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT pg_advisory_xact_lock(hashtext('leave-request'), $1::int)", [staffId]);
    const clash = await find(c, staffId, req);
    if (clash) { await c.query('ROLLBACK'); return { clash }; }
    const result = await insert(c);
    await c.query('COMMIT');
    return { result };
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

module.exports = { find, saveOnce, overlap, wholePart, message };
