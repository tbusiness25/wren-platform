'use strict';
/**
 * parent-trips.js — 28 Dec 2026. A family reads about a trip and says yes or no, in the parents' app.
 *
 * Mounted at /welcome/trips/api, so the parents' identity gate, the "view as a parent" read-only guard and the enquiry gate already stand in
 * front of it. Which children are theirs is read again on every call (src/lib/trip-consent.js); a child or a request in the body is never believed.
 *
 *   GET  /switch   { on }           is there a Trips page at all? (settings.trip_consent_to_families)
 *   GET  /state    this family's own requests: waiting, answered, past. Empty while the switch is off
 *   POST /answer   { request_id, child_id, answer: 'yes'|'no', note, seen, who | name }
 */
const express = require('express');
const { getPool } = require('../db/pool');
const { parentEmailOf } = require('../lib/parent-identity');
const { recordAudit } = require('../utils/audit');
const T = require('../lib/trip-consent');

const router = express.Router();
router.use((req, res, next) => (req._portal === 'parents' ? next() : next('router')));
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, express.json({ limit: '16kb' }));
router.use((req, res, next) => {
  req.familyEmail = parentEmailOf(req);
  return req.familyEmail ? next() : res.status(401).json({ error: 'Not authenticated' });
});

router.get('/switch', async (req, res) => {
  try { res.json({ on: (await T.ready(getPool())) && (await T.switchOn(getPool())) }); } catch (_) { res.json({ on: false }); }
});

router.get('/state', async (req, res) => {
  try { res.json(await T.forFamily(getPool(), req.familyEmail)); } catch (e) { T.send(res, e, 'family list'); }
});

router.post('/answer', async (req, res) => {
  try {
    const r = await T.answerFromFamily(getPool(), req.familyEmail, req.body);
    // ids only: never the note, never what was shown
    if (!r.repeat) await recordAudit({ req, action: 'answer', entity_type: 'trip_consent', entity_id: r.id, actor_type: 'parent', actor_email: req.familyEmail, meta: { child_id: r.child_id } });
    res.status(r.repeat ? 200 : 201).json({ ok: true, state: await T.forFamily(getPool(), req.familyEmail) });
  } catch (e) { T.send(res, e, 'family answer'); }
});

module.exports = router;
