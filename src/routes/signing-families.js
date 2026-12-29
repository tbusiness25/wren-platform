'use strict';
/**
 * b681b (2026-12-01) — Wren Signing in the parents app: "Learn to sign with us" (/welcome/signing).
 * Mounted at /welcome/signing/api in server-unified.js, parents portal only. The path shape puts every
 * route behind the portal-wide parent gate (_requireVerifiedParentSession) before it gets here;
 * requireParentIdentity is mounted again below so the router is safe wherever it is mounted.
 *
 *   GET  /switch      { enabled }  the More tile's gate: the setting is on AND the course is published
 *   GET  /page        the families' words, the sign of the week for the room(s) this parent's children
 *                     are in, the core signs with their video links, and this parent's own ticks
 *   POST /practised   { sign_id, on }  tick / untick "I've practised this" for this week
 *
 * What a parent is sent: course words, sign words, video links, room NAMES for their own children's
 * rooms, and their own ticks. No staff data (who chose the sign, who has done the course), no child
 * data, no other family's ticks, no counts. What is stored: the parent's sign-in address, a sign id
 * and the week. No child id. Signs held for checking are never sent.
 * Off (503 not_ready) until settings.parents_signing_enabled is 'true' and the course is published.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const { requireParentIdentity, parentEmailOf } = require('../lib/parent-identity');
const W = require('../lib/signing-week');

const wrap = fn => (req, res) => fn(req, res).catch(e => {
  if (e && (e.code === '42P01' || e.notReady)) return res.status(503).json({ error: 'not_ready' });
  console.error('signing-families:', e.message);
  res.status(500).json({ error: 'Something went wrong' });
});

router.use(requireParentIdentity);

async function ready(db) {
  if (!(await W.familiesEnabled(db))) throw Object.assign(new Error('off'), { notReady: true });
  return W.loadContent(db);                       // published only
}

router.get('/switch', async (req, res) => {
  try { await ready(getPool()); res.json({ enabled: true }); }
  catch (e) { res.json({ enabled: false }); }
});

/** Rooms this parent's own children are in (active portal access only). Ids and names of rooms, nothing else. */
async function myRooms(db, email) {
  const { rows } = await db.query(`
    SELECT DISTINCT r.id, r.name
      FROM parent_portal_access a JOIN children c ON c.id = a.child_id JOIN rooms r ON r.id = c.room_id
     WHERE lower(a.email) = $1 AND a.is_active = true
     ORDER BY r.id`, [email]);
  return rows;
}

router.get('/page', wrap(async (req, res) => {
  const email = parentEmailOf(req);
  if (!email) return res.status(401).json({ error: 'Unauthorised' });
  const db = getPool();
  const data = await ready(db);
  const week = W.weekStart();
  const [mine, all, ticks] = await Promise.all([
    myRooms(db, email),
    W.roomSigns(db, data, week),
    db.query(`SELECT sign_id, bool_or(week_start = $2) AS this_week, count(*)::int AS weeks
                FROM signing_family_practice WHERE parent_email = $1 AND undone_at IS NULL GROUP BY sign_id`, [email, week]),
  ]);
  const byRoom = new Map(all.map(r => [r.room_id, r]));
  const rooms = mine.map(r => byRoom.get(r.id)).filter(r => r && r.sign).map(r => ({ room: r.name, sign: W.familySign(r.sign) }));
  // a family with no child in a room yet (waiting to start): the nursery's course-order sign, no room named
  const def = W.defaultSign(data, week);
  const core = W.coreShown(data);
  const shown = W.shownSigns(data);
  res.set('Cache-Control', 'no-store');
  res.json({
    week_start: week,
    families: data.course.families || null,       // the families' words: title, lede, how to start at home
    notes: (data.course.about || []).slice(3, 5), // not a replacement for Makaton training; not BSL
    sign_of_week: rooms.length ? rooms : (def ? [{ room: null, sign: W.familySign(def) }] : []),
    core: core.map(W.familySign),
    core_total: (data.course.core40 || []).length,
    practised: ticks.rows.filter(t => shown.has(t.sign_id)),
  });
}));

router.post('/practised', wrap(async (req, res) => {
  const email = parentEmailOf(req);
  if (!email) return res.status(401).json({ error: 'Unauthorised' });
  // a manager looking at the app as this parent ("View as") reads only
  if (req.parent && req.parent.view_as) return res.status(403).json({ error: 'read_only' });
  const db = getPool();
  const data = await ready(db);
  const id = String((req.body && req.body.sign_id) || '');
  if (!W.shownSigns(data).has(id)) return res.status(400).json({ error: 'No such sign' });
  const on = !(req.body && req.body.on === false);
  const week = W.weekStart();
  if (on) {
    await db.query(`INSERT INTO signing_family_practice (parent_email, sign_id, week_start) VALUES ($1, $2, $3)
      ON CONFLICT (parent_email, sign_id, week_start) DO UPDATE SET undone_at = NULL,
        practised_at = CASE WHEN signing_family_practice.undone_at IS NULL THEN signing_family_practice.practised_at ELSE now() END`, [email, id, week]);
  } else {
    await db.query(`UPDATE signing_family_practice SET undone_at = now()
      WHERE parent_email = $1 AND sign_id = $2 AND week_start = $3 AND undone_at IS NULL`, [email, id, week]);
  }
  const { rows } = await db.query(`SELECT bool_or(week_start = $3) AS this_week, count(*)::int AS weeks
    FROM signing_family_practice WHERE parent_email = $1 AND sign_id = $2 AND undone_at IS NULL`, [email, id, week]);
  res.json({ sign_id: id, this_week: !!rows[0].this_week, weeks: rows[0].weeks });
}));

module.exports = { familiesRouter: router };
