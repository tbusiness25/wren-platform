'use strict';
// Finance Wages — b760: shows the ONE payroll's figures (the Paycheck model). It used to add up rota shifts itself.
// Mounted at /api/finance/wages

const express      = require('express');
const router       = express.Router();
const { getPool }  = require('../db/pool');
const authenticate = require('../middleware/auth');
const { requireSalaryView } = require('../lib/capabilities');

router.use(authenticate);

// PROMPT 35 (2026-06-30): wages are pay/salary data → manager-only (deputy excluded).
// Was a static manager/deputy/admin role check; now gated on view_staff_salaries
// (manager + business_manager + headteacher + capability override; deputy denied).
router.use(requireSalaryView);

function penceToGBP(p) { return ((p || 0) / 100).toFixed(2); }

// ── b760 (16 Dec 2026): ONE PAYROLL ──────────────────────────────────────────
// This tab used to add up rota shifts (drafts included) x rate, ignore salaries and price NI at
// out-of-date thresholds: a second payroll that disagreed with the first. It now shows the figures of
// the one payroll (src/lib/payroll-engine.js computeRun -> src/lib/payroll-file.js compute, the Paycheck
// model) for the pay period of the month asked for, and never works out a total of its own.
const engine = require('../lib/payroll-engine');

/** The one payroll's lines for a pay month, in this tab's old row shape. */
async function wagesFor(db, year, month) {
  const key = `${year}-${String(month).padStart(2, '0')}`;
  const run = await engine.computeRun(db, { period: key });
  const lines = run.lines.map(l => ({
    staff_id: l.staff_id, staff_name: l.staff_name, role: l.role,
    contract_type: l.contract_type || 'hourly',
    hourly_rate_pence: l.hourly_rate_pence,
    hours_per_week: l.weekly_hours,
    hours_worked: l.paid_hours,                 // the flat month's contract hours, less unpaid, plus extra
    contracted_hours: l.contracted_hours,
    unpaid_hours: l.other_unpaid_hours, sick_hours: l.sick_hours, extra_hours: l.extra_hours,
    holiday_hours: 0,                           // paid leave is never taken off, so there is nothing to show against pay
    complete_shifts: null, days_worked: null,   // the rota no longer feeds pay
    gross_pence: l.gross_pence, ssp_pence: l.ssp_pence,
    tax_pence: l.tax_pence, ni_pence: l.ni_pence, pension_pence: l.pension_pence, net_pence: l.net_pence,
    employer_ni_pence: l.employer_ni_pence, employer_pension_pence: l.employer_pension_pence,
    pay_basis: l.pay_basis, min_wage_status: l.min_wage_status,
  }));
  return { run, lines, key };
}

// ── GET /api/finance/wages/summary?year=&month= ───────────────────────────────
router.get('/summary', async (req, res) => {
  const db  = getPool();
  const now = new Date();
  const year  = parseInt(req.query.year  || now.getFullYear());
  const month = parseInt(req.query.month || now.getMonth() + 1);
  try {
    // b760: the one payroll's figures for this pay month. No second calculation lives here.
    const { run, lines: staffLines } = await wagesFor(db, year, month);
    const t = run.totals;
    const totals = {
      total_hours: t.paid_hours, gross_pence: t.gross_pence, ssp_pence: t.ssp_pence,
      tax_pence: t.tax_pence, ni_pence: t.ni_pence, pension_pence: t.pension_pence, net_pence: t.net_pence,
      employer_ni_pence: t.employer_ni_pence, employer_pension_pence: t.employer_pension_pence,
      sick_hours: t.sick_hours, unpaid_hours: t.other_unpaid_hours, extra_hours: t.extra_hours,
    };
    res.json({
      period: { year, month, label: run.period.label, from: run.period.from, to: run.period.to,
                pay_period: run.period.pay_period },
      staff:  staffLines,
      totals,
      // What this tab is, said once: the same figures as Staff → Payroll and the Paycheck file.
      source: { same_as: 'Staff → Payroll', link: '/roost/money.html#tab=pay', model: run.hours_note, notes: run.data_quality },
    });
  } catch (e) {
    console.error('[finance-wages] error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/finance/wages/export?year=&month=&format=csv|full ───────────────
// format=csv : basic summary (default)
// format=full: full payroll map — all columns incl. employer costs + absence
router.get('/export', async (req, res) => {
  const { year, month, format = 'csv' } = req.query;
  const now = new Date();
  const y = parseInt(year || now.getFullYear());
  const m = parseInt(month || now.getMonth() + 1);

  try {
    const db = getPool();
    // b760: the one payroll's figures (see wagesFor above). Nothing is worked out here.
    const { run, lines: wl } = await wagesFor(db, y, m);
    const label = run.period.label;
    const fmt = p => ((p || 0) / 100).toFixed(2);
    const lines = wl.map(w => ({
      s: { staff_name: w.staff_name, role: w.role, contract_type: w.contract_type, hours_per_week: w.hours_per_week },
      hrs: Number(w.hours_worked) || 0, rate: w.hourly_rate_pence || 0,
      sickDays: 0, holDays: 0, sickHrs: Number(w.sick_hours) || 0, holHrs: 0, unpaidHrs: Number(w.unpaid_hours) || 0, extraHrs: Number(w.extra_hours) || 0,
      grossPence: w.gross_pence, sspPence: w.ssp_pence || 0, taxPence: w.tax_pence, eeNIPence: w.ni_pence, erNIPence: w.employer_ni_pence,
      eePensionP: w.pension_pence, erPensionP: w.employer_pension_pence, netPence: w.net_pence,
      totalCost: (w.gross_pence || 0) + (w.ssp_pence || 0) + (w.employer_ni_pence || 0) + (w.employer_pension_pence || 0),
      shifts: '', days: '',
    }));

    const filename = `payroll-full-report-${y}-${String(m).padStart(2, '0')}`;
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);

    if (format === 'full') {
      const totals = lines.reduce((acc, l) => ({
        hrs:      acc.hrs      + l.hrs,
        gross:    acc.gross    + l.grossPence,
        tax:      acc.tax      + l.taxPence,
        eeNI:     acc.eeNI    + l.eeNIPence,
        erNI:     acc.erNI    + l.erNIPence,
        eePen:    acc.eePen   + l.eePensionP,
        erPen:    acc.erPen   + l.erPensionP,
        net:      acc.net      + l.netPence,
        cost:     acc.cost     + l.totalCost,
      }), { hrs: 0, gross: 0, tax: 0, eeNI: 0, erNI: 0, eePen: 0, erPen: 0, net: 0, cost: 0 });

      const cols = [
        'Name','Role','Contract','Rate (£/hr)','Contracted hrs/wk',
        'Paid Hours (flat month)','Unpaid Hours','Extra Hours','Sick Hours','SSP est. (£)','(not used)','(not used)',
        'Pay (£)','PAYE Tax (£)','EE NI (£)','ER NI (£)','EE Pension (£)','ER Pension (£)',
        'Net Pay (£)','Total Employer Cost (£)',
      ];
      const rows = lines.map(l => [
        l.s.staff_name, l.s.role, l.s.contract_type || 'hourly',
        fmt(l.rate), l.s.hours_per_week || '',
        l.hrs.toFixed(2), l.unpaidHrs.toFixed(2), l.extraHrs.toFixed(2),
        l.sickHrs.toFixed(2), fmt(l.sspPence),
        '', '',
        fmt(l.grossPence), fmt(l.taxPence), fmt(l.eeNIPence), fmt(l.erNIPence),
        fmt(l.eePensionP), fmt(l.erPensionP), fmt(l.netPence), fmt(l.totalCost),
      ].map(v => `"${v}"`).join(','));

      const totalRow = [
        '"TOTAL"','','','','',
        `"${totals.hrs.toFixed(2)}"`, '', '',
        '','','','',
        `"${fmt(totals.gross)}"`, `"${fmt(totals.tax)}"`, `"${fmt(totals.eeNI)}"`,
        `"${fmt(totals.erNI)}"`, `"${fmt(totals.eePen)}"`, `"${fmt(totals.erPen)}"`,
        `"${fmt(totals.net)}"`, `"${fmt(totals.cost)}"`,
      ].join(',');

      const meta = [`# Your Nursery — Full Payroll Report`,
                    `# Period: ${label}`,
                    `# Dates: ${run.period.from} to ${run.period.to}. The same figures as Staff -> Payroll and the Paycheck file (flat monthly pay less unpaid hours).`,
                    `# NOTE: PAYE/NI/pension/SSP are estimates on 2026-27 gov.uk thresholds. Paycheck works out the real figures.`,
                    `# Generated: ${new Date().toLocaleDateString('en-GB')}`, ''];
      res.send(meta.join('\n') + cols.map(c => `"${c}"`).join(',') + '\n' + rows.join('\n') + '\n' + totalRow + '\n');
    } else {
      // Basic CSV (backwards-compatible)
      const header = 'Name,Role,Contract,Hourly Rate (£),Hours Worked,Gross Pay (£),Tax (£),NI (£),Pension (£),Net Pay (£)\n';
      const csvLines = lines.map(l =>
        [l.s.staff_name, l.s.role, l.s.contract_type || 'hourly',
         fmt(l.rate), l.hrs.toFixed(2), fmt(l.grossPence),
         fmt(l.taxPence), fmt(l.eeNIPence), fmt(l.eePensionP), fmt(l.netPence)]
          .map(v => `"${v}"`).join(',')
      ).join('\n');
      res.send(header + csvLines + '\n');
    }
  } catch (e) {
    console.error('[finance-wages] export error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
