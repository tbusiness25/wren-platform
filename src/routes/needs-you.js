'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const NY = require('../lib/needs-you');

function onRoost(req, res, next) {
  if ((req._portal || null) !== 'admin' || !req.user || req.user.aud !== 'admin') return res.status(404).json({ error: 'not_on_this_portal', message: 'Needs you is on Roost only.' });
  if (req.user.vas || req.viewAs) return res.status(403).json({ error: 'forbidden', message: 'Not available while viewing as someone else.' });
  next();
}
const fail = (req, res, e) => {
  if (e.code === '42P01' || e.code === '42703') return res.status(503).json({ error: 'not_ready', message: 'Needs you has not been set up on this system yet.' });
  if (!e.status) console.error('[needs-you]', req.method, req.path, e.message);
  res.status(e.status || 500).json({ error: e.status ? (e.code || 'refused') : 'server', message: e.status ? e.message : 'Something went wrong.' });
};
const wrap = (fn) => (req, res) => fn(req, res, getPool()).catch((e) => fail(req, res, e));
const guard = [authenticate, onRoost, (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); }];
const me = (req) => Number(req.user.id);

router.get('/access', guard, wrap(async (req, res, db) => {
  const on = await NY.enabled(db);
  const u = await NY.mayUse(db, me(req));
  res.json({ access: on && !!u.ok, enabled: on });   // "no" is an answer, not a refusal: every Roost page asks this, so a 403 would fill the log
}));

router.get('/', guard, wrap(async (req, res, db) => {
  const on = await NY.enabled(db);
  const u = await NY.mayUse(db, me(req));
  if (!u.ok) return res.status(403).json({ error: 'forbidden', message: 'Needs you is for managers.' });
  if (!on) return res.json({ enabled: false, items: [], done: [], snoozed: 0, later: 0, can_settings: u.owner });
  // no model while he waits: a voicemail's one line comes from the morning run, or is the start of its own words
  const [l, d] = await Promise.all([NY.list(db, me(req), { model: false, build: true }), NY.doneToday(db, me(req))]);
  res.json({ enabled: true, items: l.items, today: NY.TODAY_MAX, snoozed: l.snoozed, later: l.later, errors: l.errors, done: d, can_settings: u.owner });
}));

router.post('/act', guard, express.json(), wrap(async (req, res, db) => {
  const b = req.body || {};
  if (!b.seen) return res.status(400).json({ error: 'not_read', message: 'Open the card again, then choose.' });
  const r = await NY.act(db, me(req), { source: String(b.source || ''), ref_id: String(b.ref_id || ''), way: String(b.way || ''), seen: String(b.seen) });
  recordAudit({ req, action: 'needs_you_act', entity_type: 'needs_you', entity_id: 0, meta: { source: b.source, way: b.way, outcome: r.outcome || (r.stage ? 'stage' : r.status) } });
  res.json(r);
}));

router.post('/snooze', guard, express.json(), wrap(async (req, res, db) => {
  const b = req.body || {};
  if (!(await NY.enabled(db))) return res.status(409).json({ error: 'off', message: 'Needs you is switched off.' });
  res.json(await NY.snooze(db, me(req), { source: String(b.source || ''), ref_id: String(b.ref_id || ''), until: b.until, hours: b.hours }));
}));

router.get('/done', guard, wrap(async (req, res, db) => {
  const u = await NY.mayUse(db, me(req));
  if (!u.ok) return res.status(403).json({ error: 'forbidden', message: 'Needs you is for managers.' });
  res.json({ done: await NY.doneToday(db, me(req)) });
}));

// The switches live in Settings, so they answer while the list is off.
router.get('/settings', guard, wrap(async (req, res, db) => {
  const u = await NY.mayUse(db, me(req));
  if (!u.owner) return res.json({ can_settings: false });   // an answer, not a refusal: every manager's Settings page asks
  res.json({ can_settings: true, ready: await NY.ready(db), switches: await NY.switches(db) });
}));
router.put('/settings', guard, express.json(), wrap(async (req, res, db) => {
  if (!(await NY.ready(db))) return res.status(503).json({ error: 'not_ready', message: 'Needs you has not been set up on this system yet.' });
  const switches = await NY.setSwitches(db, me(req), req.body || {});
  recordAudit({ req, action: 'needs_you_settings', entity_type: 'settings', entity_id: 0, meta: switches });
  res.json({ switches });
}));

module.exports = router;
