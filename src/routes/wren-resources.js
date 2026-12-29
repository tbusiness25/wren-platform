'use strict';
/* b579 (2026-11-12) — staff-side "Find a resource" lookups against getwren-learn, via
 * src/lib/wren-resources.js. Read-only, no child data in or out: a caller sends a stage and
 * EYFS areas / free text, and gets back the matched units' own public links. Mounted at
 * /api/wren-resources (not on parents-portal PARENT_ALLOW — closed to the parents host by
 * the b580 allow-list, which is correct: staff Planning/Activities/Termly Update screens are
 * the only callers).
 */
const express = require('express');
const router = express.Router();
const authenticate = require('../middleware/auth');
const { getPool } = require('../db/pool');
const WR = require('../lib/wren-resources');

router.use(authenticate);

router.post('/match', async (req, res) => {
  try {
    const db = getPool();
    const { text, areas, stage, limit } = req.body || {};
    const items = await WR.findResources(db, { text, areas, stage, limit });
    res.json({ enabled: await WR.isResourceLinksEnabled(db), items });
  } catch (e) { res.status(500).json({ error: 'Internal error' }); }
});

// Where the More-menu tile and planning/activities pages send staff to browse everything.
router.get('/base-url', async (req, res) => {
  try {
    const db = getPool();
    const enabled = await WR.isResourceLinksEnabled(db);
    res.json({ enabled, baseUrl: enabled ? await WR.getBaseUrl(db) : null });
  } catch (e) { res.status(500).json({ error: 'Internal error' }); }
});

module.exports = router;
