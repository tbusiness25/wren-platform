'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const signedIn = require('../middleware/auth');
const { hasRole } = require('../middleware/auth'); // one role rule: ROLE_SATISFIES in src/middleware/auth.js
// 28 Dec 2026: a permission slip is the request that belongs to one trip. It is prepared, sent and answered in src/lib/trip-consent.js, and
// the trip's own page (Roost, Routines, Outings) is where a manager does it. These addresses stay for the Permission slips list in Messages.
const T = require('../lib/trip-consent');

const authenticate = [signedIn, (req, res, next) => (T.maySee(req.user) ? next() : res.status(403).json({ error: 'Trips are for staff who work with the children.' }))];

const managerOnly = (req, res, next) => {
  if (!hasRole(req.user, ['manager', 'deputy_manager', 'admin']))
    return res.status(403).json({ error: 'Manager only' });
  next();
};
/** The trip a slip belongs to, or null for one made on its own before trips and slips were joined up. */
async function tripOf(id) {
  const { rows } = await getPool().query('SELECT outing_id FROM permission_slips WHERE id=$1', [T.wholeNumber(id) || 0]);
  if (!rows.length) throw new T.TripError(404, 'not_found', 'Not found');
  return rows[0].outing_id;
}
const ALONE = 'This slip has no trip. Make the trip in Outings, then prepare the request there.';

// ── List slips ─────────────────────────────────────────────────────────────────
router.get('/', authenticate, async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT ps.*,
        s.first_name || ' ' || s.last_name AS created_by_name,
        (SELECT COUNT(*) FROM permission_slip_responses psr WHERE psr.slip_id=ps.id) AS total_children,
        (SELECT COUNT(*) FROM permission_slip_responses psr WHERE psr.slip_id=ps.id AND psr.response='approved') AS approved_count,
        (SELECT COUNT(*) FROM permission_slip_responses psr WHERE psr.slip_id=ps.id AND psr.response='declined') AS declined_count
      FROM permission_slips ps
      LEFT JOIN staff s ON s.id = ps.created_by
      ORDER BY ps.created_at DESC
    `);
    const sums = await T.summaries(db, rows.map(r => r.outing_id).filter(Boolean)).catch(() => ({}));
    res.json(rows.map(r => (sums[r.outing_id] ? { ...r, consent: sums[r.outing_id] } : r)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Get single slip with responses ────────────────────────────────────────────
router.get('/:id', authenticate, async (req, res) => {
  try {
    const db = getPool();
    if (!T.wholeNumber(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const { rows: sl } = await db.query('SELECT * FROM permission_slips WHERE id=$1', [req.params.id]);
    if (!sl.length) return res.status(404).json({ error: 'Not found' });

    const { rows: responses } = await db.query(`
      SELECT psr.*, c.first_name, c.last_name, c.room_id
      FROM permission_slip_responses psr
      JOIN children c ON c.id = psr.child_id
      WHERE psr.slip_id=$1
      ORDER BY c.first_name, c.last_name
    `, [req.params.id]);

    // 25 Dec 2026: a parent's own signing link (and signature) is not for every colleague; with it anybody could sign for the family
    const mgr = hasRole(req.user, ['manager', 'deputy_manager', 'admin']);
    res.json({ ...sl[0], responses: mgr ? responses : responses.map(({ token, signature_data, ip_address, user_agent, parent_name, parent_email, ...r }) => r) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Create slip ────────────────────────────────────────────────────────────────
router.post('/', authenticate, managerOnly, async (req, res) => {
  // 28 Dec 2026: a slip is made from its trip, so the date, times, place and travel are written once, on the trip.
  if (!T.wholeNumber(req.body && req.body.outing_id)) return res.status(409).json({ error: 'Make the trip in Outings first, then prepare the request there.' });
  try { res.status(201).json((await T.prepare(getPool(), req.body.outing_id, asRequest(req.body), req.user)).request); }
  catch (e) { T.send(res, e, 'make slip'); }
});
/** The older names for the request's own parts. */
function asRequest(b) {
  const out = {}, names = { description: 'words', words: 'words', what_to_bring: 'what_to_bring', cost: 'cost', deadline: 'answer_by', answer_by: 'answer_by', ask_again: 'ask_again' };
  for (const k of Object.keys(names)) if (b && b[k] !== undefined) out[names[k]] = b[k];
  return out;
}

// ── Update slip ────────────────────────────────────────────────────────────────
router.put('/:id', authenticate, managerOnly, async (req, res) => {
  const next = asRequest(req.body);
  if (!Object.keys(next).length) return res.status(400).json({ error: 'No fields to update' });
  try {
    const trip = await tripOf(req.params.id);
    if (!trip) return res.status(409).json({ error: ALONE });
    res.json((await T.prepare(getPool(), trip, next, req.user)).request);
  } catch (e) { T.send(res, e, 'save slip'); }
});

// ── Send and remind ────────────────────────────────────────────────────────────
// Until 27 Dec 2026 these marked every family as told when no message had gone. Now they are the trip's own send and remind: refused, with
// nothing written, while the switch in Settings is off.
const passOn = (fn) => async (req, res) => {
  try {
    if (!(await T.switchOn(getPool()))) return res.status(501).json({ error: T.NOT_SENT });
    const trip = await tripOf(req.params.id);
    if (!trip) return res.status(409).json({ error: ALONE });
    res.json(await fn(getPool(), trip, req.body, req.user));
  } catch (e) { T.send(res, e, 'slip'); }
};
router.post('/:id/send', authenticate, managerOnly, passOn(T.ask));
router.post('/:id/remind', authenticate, managerOnly, passOn(T.remind));

// ── The old signing link ───────────────────────────────────────────────────────
// 28 Dec 2026: anybody holding a link could sign, with no sign-in, so nobody could say who had. None was ever sent. Families answer in their
// own app, signed in (src/routes/parent-trips.js), and these three addresses only say so.
const GONE = (req, res) => res.status(410).json({ error: 'This link is not used any more. Please sign in to the parents app and open Trips.' });
router.get('/sign/:token', GONE);
router.post('/sign/:token', GONE);
router.post('/sign/:token/revoke', GONE);

// ── Get signing status summary ────────────────────────────────────────────────
router.get('/:id/status', authenticate, async (req, res) => {
  try {
    const { rows } = await getPool().query(`
      SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE response='approved') AS approved,
        COUNT(*) FILTER (WHERE response='declined') AS declined,
        COUNT(*) FILTER (WHERE response='pending') AS pending,
        COUNT(*) FILTER (WHERE response='pending' AND reminded_at IS NOT NULL) AS reminded
      FROM permission_slip_responses WHERE slip_id=$1
    `, [req.params.id]);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Close slip ─────────────────────────────────────────────────────────────────
router.post('/:id/close', authenticate, managerOnly, async (req, res) => {
  try {
    const trip = await tripOf(req.params.id);
    if (trip) await T.close(getPool(), trip, req.user);
    else await getPool().query(`UPDATE permission_slips SET status='closed' WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  } catch (e) { T.send(res, e, 'close slip'); }
});

// ── Delete slip (draft only) ──────────────────────────────────────────────────
router.delete('/:id', authenticate, managerOnly, async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query('SELECT status FROM permission_slips WHERE id=$1', [T.wholeNumber(req.params.id) || 0]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    if (rows[0].status !== 'draft') return res.status(403).json({ error: 'Families have been asked with this slip, so it is kept. Close it instead.' });
    await db.query('DELETE FROM permission_slips WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    if (e.code === '23503') return res.status(409).json({ error: 'An answer has been recorded on this slip, so it is kept.' });
    res.status(500).json({ error: e.message });
  }
});

// ── Hash chain tamper verification ────────────────────────────────────────────
router.get('/:id/verify-chain', authenticate, managerOnly, async (req, res) => {
  try { res.json(await T.checkChain(getPool(), req.params.id)); }   // every answer, in order, against the one before it
  catch (e) { T.send(res, e, 'check answers'); }
});

// ── ICS calendar download ─────────────────────────────────────────────────────
router.get('/:id/calendar.ics', authenticate, async (req, res) => {
  try {
    const { rows: sl } = await getPool().query(
      'SELECT * FROM permission_slips WHERE id=$1',
      [req.params.id]
    );
    if (!sl.length) return res.status(404).json({ error: 'Not found' });
    const slip = sl[0];

    const uid = `wren-trip-${slip.id}@example-nursery.co.uk`;
    const now = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';

    // Build date strings — full day event if no departure time
    let dtStart, dtEnd;
    if (slip.trip_date) {
      const d = slip.trip_date.toISOString ? slip.trip_date.toISOString().split('T')[0] : String(slip.trip_date).split('T')[0];
      if (slip.departure_time) {
        const depClean = slip.departure_time.replace(':', '') + '00';
        const retClean = slip.return_time ? slip.return_time.replace(':', '') + '00' : null;
        const dateStr = d.replace(/-/g, '');
        dtStart = `DTSTART:${dateStr}T${depClean}`;
        dtEnd = retClean ? `DTEND:${dateStr}T${retClean}` : `DTEND:${dateStr}T${depClean}`;
      } else {
        const dateStr = d.replace(/-/g, '');
        dtStart = `DTSTART;VALUE=DATE:${dateStr}`;
        const nextDay = new Date(d);
        nextDay.setDate(nextDay.getDate() + 1);
        dtEnd = `DTEND;VALUE=DATE:${nextDay.toISOString().split('T')[0].replace(/-/g, '')}`;
      }
    } else {
      return res.status(400).json({ error: 'Trip has no date set' });
    }

    const summary = slip.title || 'School Trip';
    const location = slip.destination || '';
    const description = [
      slip.description || '',
      slip.transport ? `Transport: ${slip.transport}` : '',
      slip.cost ? `Cost: £${parseFloat(slip.cost).toFixed(2)}` : '',
    ].filter(Boolean).join('\\n');

    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Wren//Your Nursery//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTAMP:${now}`,
      dtStart,
      dtEnd,
      `SUMMARY:${summary.replace(/,/g, '\\,')}`,
      location ? `LOCATION:${location.replace(/,/g, '\\,')}` : '',
      description ? `DESCRIPTION:${description}` : '',
      'STATUS:CONFIRMED',
      'END:VEVENT',
      'END:VCALENDAR'
    ].filter(Boolean).join('\r\n');

    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="trip-${slip.id}.ics"`);
    res.send(ics);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
