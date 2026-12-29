'use strict';
// portal-map routes — b684 (2026-12-01): More -> Layout and the keyword search read these.
//
//   GET /api/portal-map              staff portals (Roost, Nest, Seed), staff JWT. The portal is the
//                                    one the request arrived on; there is no parameter to ask for another.
//   GET /welcome/layout/api/map      Parents app, behind the verified parent session. Only ever
//                                    reads parents.json, so a family can never be sent a staff page.
// Both answer with the pages THIS person's menu shows them (src/lib/portal-map.js), nothing else.
// No child, family or staff record is read: titles, addresses and words only.
const express = require('express');
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const PM = require('../lib/portal-map');

const staffRouter = express.Router();
staffRouter.use(authenticate);
staffRouter.get('/', async (req, res) => {
  const name = PM.BY_PORTAL[req._portal];
  if (!name || name === 'parents') return res.status(404).json({ error: 'No layout on this portal' });
  if (!req.user || !req.user.id || req.user.role === 'parent') return res.status(403).json({ error: 'Staff only' });
  try {
    const { map, pages } = await PM.staffPages(name, req, getPool());
    res.set('Cache-Control', 'private, no-store');
    res.json(PM.respond(name, map, pages));
  } catch (e) {
    console.error('[portal-map] staff:', e.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

const parentRouter = express.Router();
parentRouter.get('/map', async (req, res) => {
  try {
    const { map, pages } = await PM.parentPages(req, getPool());
    res.set('Cache-Control', 'private, no-store');
    res.json(PM.respond('parents', map, pages));
  } catch (e) {
    console.error('[portal-map] parents:', e.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

module.exports = { staffRouter, parentRouter };
