'use strict';
/**
 * /api/automations — the July 2026 "recipes". Since 25 Dec 2026 they are workflows: one engine (src/lib/workflows),
 * one page (Roost → Workflows), one API (/api/workflows). This address stays so an old screen or a saved link gets a
 * plain answer instead of an error. It reads; every change happens on the Workflows page.
 *
 * The table is the same one (`automations`), so nothing a nursery had set up is lost.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const W = require('../lib/workflows');

router.use(authenticate);
router.get('/', async (req, res) => {
  try {
    if (!(await W.ensure(getPool()))) return res.json([]);
    const { rows } = await getPool().query('SELECT * FROM automations WHERE archived_at IS NULL ORDER BY enabled DESC, name');
    res.json(rows.map((a) => { const s = W.sentences(W.shape(a)); return { id: a.id, name: a.name, enabled: a.enabled, last_run_at: a.last_run_at, last_result: a.last_result, when: s.when, then: s.then }; }));
  } catch (e) { console.error('[automations]', e.message); res.status(500).json({ error: 'That did not work. Please try again.' }); }
});
router.use((req, res) => res.status(410).json({ error: 'Automations are now Workflows. Open Workflows to make or change one.', open: '/roost/automations.html' }));

module.exports = router;
