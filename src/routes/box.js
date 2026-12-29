'use strict';
// b727 (10 Dec 2026) — Settings → This Wren box: the machine steps of the first-run wizard, re-runnable.
// ONLY on a Wren box (src/lib/box.js isBox): anywhere else every address here, and the page itself, does not exist (404).
// The nursery's own server does not mount this file at all.
// Managers only. The rules live in src/lib/box-setup.js (shared with the wizard's /api/setup/box routes).
//   GET  /api/box                 what is set, and what the machine reports (name, backups, disk, support, last scan)
//   POST /api/box/step/:name      network | email | backups | ai | support | scans
//   POST /api/box/action/:name    backup-run | backup-test-restore | security-scan | recovery-key-shown
//   GET  /api/box/request/:id     what happened to one request
//   GET  /api/box/recovery-key    the disk recovery key, only while it is still waiting to be written down
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const boxSetup = require('../lib/box-setup');
const box = require('../lib/box');

boxSetup.applyEmail(getPool()).catch(() => {});   // email settings chosen in the wizard apply from the first start

router.use((req, res, next) => (box.isBox() ? next() : res.status(404).json({ error: 'Not found' })));
router.use(authenticate);
router.use((req, res, next) => {
  if (!hasRole(req.user, ['manager', 'admin', 'headteacher', 'owner'])) return res.status(403).json({ error: 'forbidden_role' });
  next();
});
const fail = (res, e) => res.status(e.status || 500).json({ error: e.status ? e.message : 'Internal error', code: e.code });

router.get('/', async (req, res) => { try { res.json(await boxSetup.state(getPool())); } catch (e) { fail(res, e); } });
router.post('/step/:name', async (req, res) => { try { res.json(await boxSetup.save(getPool(), String(req.params.name), req.body)); } catch (e) { fail(res, e); } });
router.post('/action/:name', (req, res) => { try { res.json(boxSetup.action(String(req.params.name))); } catch (e) { fail(res, e); } });
router.get('/request/:id', (req, res) => res.json(boxSetup.result(req.params.id) || { pending: true }));
router.get('/recovery-key', (req, res) => { res.set('Cache-Control', 'no-store'); const k = boxSetup.recoveryKey(); return k ? res.json({ key: k }) : res.status(404).json({ error: 'No recovery key is waiting. It is shown once, when the box is first set up.' }); });

module.exports = router;
// the page lives outside the shared public folder, so no other edition can serve it by accident
module.exports.page = (req, res, next) => (box.isBox() ? res.sendFile(require('path').join(__dirname, '../pages/this-box.html')) : next());
