'use strict';
// ahead.js (24 Dec 2026, night build "insight") — what is coming in the office and what to prepare. Managers only.
// The work is in src/lib/ahead. It suggests: nothing here sends anything, and nothing is done for anybody.
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const A = require('../lib/ahead');

router.use(authenticate);
router.use((req, res, next) => (hasRole(req.user, ['manager', 'admin']) ? next() : res.status(403).json({ error: 'Managers only.' })));
const fail = (res, e) => {
  if (e.code === '42P01') return res.json({ enabled: false, available: false });
  if (!e.status) console.error('[ahead]', e.message);
  res.status(e.status || 500).json({ error: e.status ? e.message : 'That did not load just now.' });
};

// GET / — everything coming, in time order, each with its source. { enabled: false } while it is off.
router.get('/', async (req, res) => {
  try {
    const db = getPool();
    if (!(await A.isEnabled(db))) return res.json({ enabled: false });
    res.json({ enabled: true, ...(await A.page(db, { fresh: req.query.fresh === '1' })) });
  } catch (e) { fail(res, e); }
});
// POST /enabled { on }
router.post('/enabled', async (req, res) => {
  try {
    const on = !!(req.body && req.body.on === true);
    await require('../lib/signoff').setSetting(getPool(), A.KEY, on ? 'true' : 'false', req.user.id); A.forget();
    recordAudit({ req, action: on ? 'ahead.on' : 'ahead.off', entity_type: 'settings', entity_id: null, meta: {} }).catch(() => {});
    res.json({ enabled: on });
  } catch (e) { fail(res, e); }
});
// POST /answer { slug, period, answer } — done, later, too_early, not_useful, show_again. Ahead learns from it.
router.post('/answer', async (req, res) => {
  try {
    const { slug, period, answer } = req.body || {};
    if (!slug || !A.ANSWERS.includes(answer)) return res.status(400).json({ error: 'Choose one of the answers.' });
    const db = getPool();
    if (!(await A.isEnabled(db))) return res.status(409).json({ error: 'Ahead is switched off.' });
    await A.feedback(db, { slug: String(slug).slice(0, 40), period: String(period || '').slice(0, 40), answer, by: req.user.id }); A.forget();
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

module.exports = router;
