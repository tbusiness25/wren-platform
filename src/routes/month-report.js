'use strict';
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const D = require('../lib/owner-digest');

const MONTHS_BACK = 18;

router.use(authenticate, (req, res, next) => {
  if (req._portal && req._portal !== 'admin') return res.status(404).json({ error: 'Not found' });
  if (!req.user || req.user.role === 'parent' || Number(req.user.id) !== 1) return res.status(403).json({ error: 'This report is for the owner only.' });
  next();
});

const lastMonth = () => D.monthBefore(new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' }));
function months() {
  const out = [];
  for (let m = lastMonth(); out.length < MONTHS_BACK; m = D.prevMonthOf(m)) out.push({ month: m, label: D.monthMeta(m).label });
  return out;
}

/** The finished, checked figures, or an answer already given. */
async function figures(req, res) {
  const month = String(req.query.month || lastMonth());
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) { res.status(400).json({ error: 'Choose a month from the list.' }); return null; }
  if (month > lastMonth()) { res.status(400).json({ error: 'That month is not finished yet.' }); return null; }
  const db = getPool();
  const digest = await D.buildOwnerDigest(db, month);
  const check = await D.assertNoChildNames(db, digest);
  if (!check.ok || check.skipped) {
    console.error(`[month-report] ${month} held back: ${check.skipped ? 'the name check could not run' : check.hits.length + ' name(s) found'}`);
    res.status(409).json({ code: 'name_check', error: check.skipped
      ? 'This month is not shown, because Wren could not check it for children\'s names.'
      : 'This month is not shown, because a child\'s name has got into the figures. They should be counts only.' });
    return null;
  }
  return digest;
}

router.get('/', async (req, res) => {
  try {
    const d = await figures(req, res);
    if (!d) return;
    recordAudit({ req, action: 'view', entity_type: 'month_report', entity_id: null, meta: { month: d.month } });
    const show = m => ({ ...m, good: D.isGood(m) });
    res.set('Cache-Control', 'private, no-store').json({ ...d, months: months(), headlines: d.headlines.map(show),
      sections: d.sections.map(s => ({ ...s, metrics: s.metrics.map(show) })) });
  } catch (e) { console.error('[month-report]', e.message); res.status(500).json({ error: 'The figures could not be worked out. Try again in a minute.' }); }
});

router.get('/pdf', async (req, res) => {
  let file;
  try {
    const d = await figures(req, res);
    if (!d) return;
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'month-report-')), `last-month-${d.month}.pdf`);
    await require('../lib/owner-digest-pdf').renderDigestPdf(d, file);
    const pdf = fs.readFileSync(file);
    recordAudit({ req, action: 'export', entity_type: 'month_report', entity_id: null, meta: { month: d.month } });
    res.set({ 'Content-Type': 'application/pdf', 'Cache-Control': 'private, no-store', 'Content-Disposition': `attachment; filename="${path.basename(file)}"` }).send(pdf);
  } catch (e) { console.error('[month-report/pdf]', e.message); if (!res.headersSent) res.status(500).json({ error: 'The PDF could not be made. Try again in a minute.' }); }
  finally { if (file) fs.rm(path.dirname(file), { recursive: true, force: true }, () => {}); }   // the copy on disk is only ever a stepping stone
});

module.exports = router;
