'use strict';
// b771 (18 Dec 2026) — the monthly invoice run. Mounted at /api/finance/invoice-runs.
// Prepare whenever, tick "Ready to send", Wren sends on the send day. All the work is in
// src/lib/invoice-runs.js; this file is the doors and who may open them.
//   GET  /                      the run for a month (?ym=2027-01; default: the next month to send)
//   POST /prepare               { year, month }   make or re-make the drafts (sends nothing; manager or owner; hand-edited bills are kept)
//   POST /:id/items/:item/reprice               re-price ONE hand-edited bill (manager or owner)
//   POST /:id/ready             { ready }         tick or untick the run        (manager or owner)
//   POST /:id/items/:item/ready { ready }         tick or leave out one bill    (manager or owner)
//   GET  /settings, PUT /settings                 send day, time, weekend rule, who is told
// There is no "send now" door: bills leave through the job (src/jobs/automation-runner.js), which
// only ever sends a ticked run.

const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const RUNS = require('../lib/invoice-runs');

router.use(authenticate);
// Who may see and prepare: the people who can already generate invoices.
router.use((req, res, next) => {
  if (!hasRole(req.user, ['manager', 'deputy_manager', 'admin'])) return res.status(403).json({ error: 'Manager access required' });
  next();
});
// Who may tick and change the settings: a manager or the owner. Not a deputy.
const ownerOnly = (req, res, next) => {
  const held = require('../middleware/auth').rolesHeldBy(req.user && req.user.role);
  if (!held.some(r => RUNS.OWNER_ROLES.includes(r)) || req.user.role === 'deputy_manager') {
    return res.status(403).json({ error: 'Only a manager or the owner can do this.' });
  }
  next();
};
const fail = (res, what) => (e) => {
  if (e && e.status) return res.status(e.status).json({ error: e.message, code: e.code });
  if (/relation .* does not exist/.test(String(e && e.message))) return res.status(503).json({ error: 'The invoice run is not set up on this copy of Wren yet.', code: 'not_migrated' });
  console.error(`[invoice-runs] ${what}:`, e && e.message);
  res.status(500).json({ error: 'Something went wrong. Nothing was sent.' });
};
const canTick = (user) => hasRole(user, RUNS.OWNER_ROLES) && user.role !== 'deputy_manager';

router.get('/settings', (req, res) => {
  const db = getPool();
  Promise.all([
    RUNS.getSettings(db),
    db.query(`SELECT id, btrim(COALESCE(first_name,'')) AS first_name, role FROM staff
               WHERE COALESCE(is_active, true) AND role = ANY($1::text[]) ORDER BY id`, [['manager', 'admin', 'owner', 'deputy_manager']]),
  ]).then(async ([s, st]) => res.json({ ok: true, settings: s, default_staff: await RUNS.alertStaff(db, Object.assign({}, s, { alert_staff_ids: [] })),
    staff: st.rows.map(r => ({ id: r.id, first_name: r.first_name, role: r.role })), can_edit: canTick(req.user) }))
    .catch(fail(res, 'settings'));
});

router.put('/settings', ownerOnly, (req, res) => {
  RUNS.saveSettings(getPool(), req.body || {}, req.user.id).then((s) => {
    recordAudit({ req, action: 'update', entity_type: 'invoice_run_settings', meta: { day: s.day, time: s.time, weekend_friday: s.weekend_friday, enabled: s.enabled, alert_staff: s.alert_staff_ids.length } });
    res.json({ ok: true, settings: s });
  }).catch(fail(res, 'save settings'));
});

router.get('/', (req, res) => {
  const m = String(req.query.ym || '').match(/^(\d{4})-(\d{2})$/);
  RUNS.view(getPool(), m ? { year: Number(m[1]), month: Number(m[2]) } : {})
    .then((v) => res.json(Object.assign({ ok: true, can_tick: canTick(req.user) }, v)))
    .catch(fail(res, 'view'));
});

router.post('/prepare', ownerOnly, (req, res) => {   // b782: as for Ready, a manager or the owner (not a deputy)
  const { year, month } = req.body || {};
  RUNS.prepare(getPool(), { year, month, user: req.user }).then((r) => {
    recordAudit({ req, action: 'prepare', entity_type: 'invoice_run', entity_id: r.run_id,
      meta: { year: Number(year), month: Number(month), bills: r.counts.bills, new: r.counts.new, repriced: r.counts.repriced, withdrawn: r.counts.withdrawn } });
    res.json(Object.assign({ ok: true }, r));
  }).catch(fail(res, 'prepare'));
});

// b782 — "Re-price this bill": the only way a hand-edited draft is recalculated (Prepare leaves it alone).
router.post('/:id/items/:itemId/reprice', ownerOnly, (req, res) => {
  RUNS.repriceItem(getPool(), parseInt(req.params.id, 10), parseInt(req.params.itemId, 10), req.user).then((r) => {
    recordAudit({ req, action: 'reprice_bill', entity_type: 'invoice_run', entity_id: parseInt(req.params.id, 10), meta: { item: parseInt(req.params.itemId, 10), changed: !!r.changed } });
    res.json(r);
  }).catch(fail(res, 'reprice'));
});

router.post('/:id/ready', ownerOnly, (req, res) => {
  const ready = !!(req.body && req.body.ready);
  RUNS.setReady(getPool(), parseInt(req.params.id, 10), ready, req.user).then((r) => {
    recordAudit({ req, action: ready ? 'tick_ready' : 'untick_ready', entity_type: 'invoice_run', entity_id: parseInt(req.params.id, 10),
      meta: { ticked: r.ticked || 0, left: (r.left || []).length } });
    res.json(r);
  }).catch(fail(res, 'ready'));
});

router.post('/:id/items/:itemId/ready', ownerOnly, (req, res) => {
  const ready = !!(req.body && req.body.ready);
  RUNS.setItemReady(getPool(), parseInt(req.params.id, 10), parseInt(req.params.itemId, 10), ready, req.user).then((r) => {
    recordAudit({ req, action: ready ? 'tick_bill' : 'untick_bill', entity_type: 'invoice_run', entity_id: parseInt(req.params.id, 10), meta: { item: parseInt(req.params.itemId, 10) } });
    res.json(r);
  }).catch(fail(res, 'item ready'));
});

module.exports = router;
