'use strict';
const ACCOUNTANT_ALLOWED_PATHS = [
  /^\/money(\/|$)/i,
  /^\/finance\/invoices(\/|$)/i,
  /^\/finance\/payments(\/|$)/i,
  /^\/finance\/opening-balance(\/|$)/i,
  /^\/finance\/payment-plan(\/|$)/i,
  /^\/finance\/reconcile(\/|$)/i,
  /^\/finance\/payment-matching(\/|$)/i,
  // b524 (2026-10-21) — Finance → Accounts, the one money home. Nathan is the
  // bookkeeper and this is the page he lands on. READ-ONLY comes from the gate
  // itself (GET/HEAD only, enforced in server-unified.js before any route runs),
  // not from anything in the router — so no write path is opened by listing it.
  //
  // What it returns: fee-run counts and totals, payroll run TOTALS, the bank
  // summary, Ealing funding expected-vs-received by age band, the auto-allocate
  // queue and the duplicate-line dry run. No child, family, bill-payer or staff
  // NAME, and no line of bank text, by construction (see the router's header).
  //
  // Pay: accountant never holds view_staff_salaries, so canViewSalaries() is
  // false and the payroll figures are OMITTED from /accounts/home rather than
  // zeroed, and /accounts/payroll-runs, /accounts/payroll/* and /accounts/ledger
  // 403 on requireSalaryView inside the router. Listing the prefix here does not
  // widen that — it is a second gate, not this one.
  /^\/finance\/accounts(\/|$)/i,
  /^\/finance\/forecast(\/|$)/i,
  /^\/finance\/dashboard(\/|$)/i,
  /^\/finance\/pnl(\/|$)/i,
  /^\/finance\/reports(\/|$)/i,
  /^\/finance\/termly-report(\/|$)/i,
  /^\/finance\/funding-claims\/(months(\/|$)|export\.(csv|pdf)$)/i, // b723 — the monthly claim table and its exports; NOT /check (per child, managers only)
  /^\/funding-portal\/exports(\/\d+(\/compare)?)?$/i, // b734 — portal exports: the list, and totals only (the route strips every child row for the accountant)
  /^\/finance\/status$/i,              // finance-xero.js — Xero connection status
  /^\/finance\/xero\/accounts$/i,
  /^\/finance\/xero\/monthly-pl$/i,
  /^\/finance\/xero\/push-candidates$/i,
  /^\/finance\/accountant-pack(\/|$)/i, // b481's export, nested guess
  /^\/accountant-pack(\/|$)/i,          // b481's export, top-level guess
  /^\/funding\/terms(\/|$)/i,
  /^\/funding\/calendar$/i,
  // b480 review F2: /funding/child/:id removed — it returns child_funding.* (carer NI
  // number, declaration_token) and no finance page calls it (only child-profile.html).
  /^\/payments-admin\/ledger(\/|$)/i,
  // b571 — the same money, grouped as one bill a month (src/lib/account-view.js).
  // Read-only, and it returns no more than /ledger already does.
  /^\/payments-admin\/account-view(\/|$)/i,
  // The shell itself — every Roost page calls these on boot, accountant's
  // page included. None of these name a child, a family or a colleague.
  /^\/auth\/(me|logout|refresh)$/i,
  /^\/nav-layout(\/|$)/i,
  // b480 review F3: the old pattern's optional group also matched '/notifications/',
  // the full notification list (bodies included) for this staff id.
  /^\/notifications\/(unread-count|prefs)$/i,
];

function isAccountantRole(role) {
  return role === 'accountant';
}

function isAccountantPathAllowed(path) {
  const p = String(path || '');
  return ACCOUNTANT_ALLOWED_PATHS.some((re) => re.test(p));
}

module.exports = { ACCOUNTANT_ALLOWED_PATHS, isAccountantRole, isAccountantPathAllowed };
