'use strict';
/**
 * funding-claims.js (route) — b723 (9 Dec 2026)
 *
 * Money → Funding → "Claims, month by month" and "Funding check".
 *
 *   GET /api/finance/funding-claims/months            every claim month: claim, actual, difference, bills
 *   GET /api/finance/funding-claims/months/:ym        one month, with the children (ids and hours only)
 *   GET /api/finance/funding-claims/export.csv        the monthly table for the accountant
 *   GET /api/finance/funding-claims/export.pdf        the same, as a PDF (pdfkit)
 *   GET /api/finance/funding-claims/check[?ym=]       every funded child checked (managers only)
 *
 * READ-ONLY. There is no POST, PUT or DELETE here and src/lib/funding-claims.js writes nothing:
 * no bill, fee, funding row or bank line is changed by opening these pages.
 *
 * ACCESS: the Roost (admin) portal, manager or admin. The accountant may read the monthly table
 * and its exports (src/lib/accountant-gate.js lists exactly those paths); the per-child check is
 * for managers only. Children appear by id, never by name.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const FC = require('../lib/funding-claims');

function adminPortal(roles) {
  return (req, res, next) => {
    if ((req._portal || null) !== 'admin') {
      return res.status(403).json({ error: 'forbidden_portal', message: 'Funding claims are on the Roost (admin) portal only.' });
    }
    if (!req.user || !hasRole(req.user, roles)) {
      return res.status(403).json({ error: 'forbidden_role', message: 'Manager access only.' });
    }
    next();
  };
}
const readers = [authenticate, adminPortal(['manager', 'admin', 'accountant'])];
const managers = [authenticate, adminPortal(['manager', 'admin'])];

const fail = (res, where) => (e) => {
  console.error('[funding-claims]', where, e.message);
  res.status(500).json({ error: 'funding_claims_failed', message: 'Could not work out the funding claims. ' + e.message });
};
const isYm = (s) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s || ''));

router.get('/months', readers, (req, res) => {
  FC.monthly(getPool()).then((d) => res.json(Object.assign({ ok: true }, d))).catch(fail(res, 'months'));
});

router.get('/months/:ym', readers, (req, res) => {
  if (!isYm(req.params.ym)) return res.status(400).json({ error: 'bad_month', message: 'Month must look like 2026-12.' });
  FC.monthDetail(getPool(), req.params.ym)
    .then((d) => (d ? res.json(Object.assign({ ok: true }, d)) : res.status(404).json({ error: 'no_such_month', message: 'There is no claim month for that date.' })))
    .catch(fail(res, 'month'));
});

router.get('/export.csv', readers, (req, res) => {
  FC.monthly(getPool()).then((d) => {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="funding-claims-by-month-${d.as_at}.csv"`);
    res.send(FC.toCsv(d));
  }).catch(fail(res, 'csv'));
});

router.get('/export.pdf', readers, (req, res) => {
  FC.monthly(getPool()).then((d) => FC.toPdf(d).then((buf) => {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="funding-claims-by-month-${d.as_at}.pdf"`);
    res.send(buf);
  })).catch(fail(res, 'pdf'));
});

router.get('/check', managers, (req, res) => {
  const ym = req.query.ym;
  if (ym != null && ym !== '' && !isYm(ym)) return res.status(400).json({ error: 'bad_month', message: 'Month must look like 2026-12.' });
  FC.fundingCheck(getPool(), { ym: ym || undefined }).then((d) => res.json(Object.assign({ ok: true }, d))).catch(fail(res, 'check'));
});

module.exports = router;
