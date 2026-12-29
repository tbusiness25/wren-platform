'use strict';
// b660 (27 Nov 2026) — read-only view of the weekly security scans for the Roost "Security scans" card.
// The scans themselves run on the host (scripts/security-scan/, cron Sunday 05:00 + 05:30) and write
// ladn.security_scan_runs / ladn.security_scan_findings. /summary never starts a scan.
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const onBox = () => { try { return require('../lib/box').isBox(); } catch (_) { return false; } };

router.use(authenticate);
router.use((req, res, next) => {
  if (!hasRole(req.user, ['manager', 'admin'])) return res.status(403).json({ error: 'forbidden_role' });
  next();
});

// Dates go out as text (YYYY-MM-DD): a pg DATE turned into a JS Date shifts a day in summer time.
// GET /api/security-scans/summary — last run, counts, and the findings that are open or were fixed in the last run
router.get('/summary', async (req, res) => {
  try {
    const db = getPool();
    const t = await db.query("select to_regclass('security_scan_runs') is not null as ok");
    if (!t.rows[0].ok) return res.json({ available: false, box: onBox() });
    const run = (await db.query('select scan_date::text as scan_date, internal_ran, external_ran, counts, report_path, updated_at from security_scan_runs order by scan_date desc limit 1')).rows[0];
    if (!run) return res.json({ available: true, last_run: null, findings: [], box: onBox() });
    const { rows } = await db.query(`
      select key, kind, tool, target, severity, title, detail, fix, status, triage, triage_note, first_seen::text as first_seen, last_seen::text as last_seen, fixed_on::text as fixed_on, task_id
        from security_scan_findings
       where status <> 'fixed' or fixed_on = $1::date   -- everything still open (even if its tool did not run this week) + what the last run fixed
       order by array_position(array['CRITICAL','HIGH','MEDIUM','LOW','INFO'], severity), key`, [run.scan_date]);
    res.json({ available: true, last_run: run, findings: rows, box: onBox() });
  } catch (e) {
    console.error('[security-scans] summary:', e.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// b727 (10 Dec 2026) — "Run security check" in every edition. Appended; /summary above only lost its
// hard-coded ladn. prefix (the tables are found in this edition's own schema through the pool's search_path).
//   POST /api/security-scans/run        run Wren's own check now (and ask the machine for its scan where it can)
//   GET  /api/security-scans/report     the last check + anything the machine scans found, as red / amber / green
//   PUT  /api/security-scans/schedule   off (the default; weekly on a Wren box) | weekly | monthly
const check = require('../lib/security-check');
check.startSchedule(getPool);

router.post('/run', async (req, res) => {
  try {
    const out = await check.run(getPool(), { by: 'user-' + req.user.id, host: req.headers.host });
    res.json({ ok: true, run: out, report: await check.report(getPool()) });
  } catch (e) {
    console.error('[security-scans] run:', e.message);
    res.status(500).json({ error: 'The check could not run. Try again in a minute.' });
  }
});
router.get('/report', async (req, res) => {
  try { res.json(await check.report(getPool())); } catch (e) { console.error('[security-scans] report:', e.message); res.status(500).json({ error: 'Internal error' }); }
});
router.put('/schedule', async (req, res) => {
  const s = String((req.body || {}).schedule || '');
  if (!['weekly', 'monthly', 'off'].includes(s)) return res.status(400).json({ error: 'Choose weekly, monthly or off.' });
  try {
    await getPool().query(`INSERT INTO settings (key, value, updated_at) VALUES ('security_check_schedule', $1, NOW())
                           ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`, [s]);
    try { const box = require('../lib/box'); if (box.hasHelper()) box.request('scan-schedule', { schedule: s }); } catch (_) { /* no machine helper here */ }
    res.json({ ok: true, schedule: s });
  } catch (e) { console.error('[security-scans] schedule:', e.message); res.status(500).json({ error: 'Internal error' }); }
});

module.exports = router;
