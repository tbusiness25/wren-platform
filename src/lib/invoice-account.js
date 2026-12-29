'use strict';

const { familyLedger } = require('./family-ledger');

function _iso(d) {
  if (!d) return null;
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}

/**
 * @returns {Promise<null|{prior_balance_pence:number, payments_pence:number, total_due_pence:number,
 *           credit_remaining_pence:number, payments:object[]}>} null = keep the statement's own totals.
 */
async function accountTotals(db, invIn, { schema = 'ladn' } = {}) {
  if (!invIn || !invIn.id) return null;
  const S = /^[a-z_][a-z0-9_]*$/.test(schema) ? schema : 'ladn';
  // The invoice's OWN row: the statement loaders join the CHILD's eylog_ref over i.eylog_ref.
  const { rows: [inv] } = await db.query(
    `SELECT id, child_id, status, amount_pence, issued_on, credit_note_for_id, eylog_ref, source
       FROM ${S}.invoices WHERE id = $1`, [invIn.id]);
  if (!inv || !inv.child_id) return null;
  if (['draft', 'written_off', 'credit_note', 'brought_forward'].includes(inv.status)) return null;
  if (inv.credit_note_for_id || inv.eylog_ref || /^eylog|opening-balance/.test(String(inv.source || ''))) return null;
  if (!(Number(inv.amount_pence) >= 0)) return null;
  const issued = _iso(inv.issued_on);
  if (!issued) return null;

  // Latest bill only.
  const { rows: [later] } = await db.query(`
    SELECT 1 FROM ${S}.invoices o
     WHERE o.child_id = $1 AND o.id <> $2 AND o.credit_note_for_id IS NULL
       AND COALESCE(o.status,'') NOT IN ('draft','written_off','credit_note')
       AND o.amount_pence > 0
       AND (o.issued_on > $3::date OR (o.issued_on = $3::date AND o.id > $2))
     LIMIT 1`, [inv.child_id, inv.id, issued]);
  if (later) return null;

  const { rows: cnRows } = await db.query(
    `SELECT id FROM ${S}.invoices WHERE credit_note_for_id = $1 AND status = 'credit_note'`, [inv.id]);
  const cnIds = new Set(cnRows.map(r => Number(r.id)));

  // b570 (2026-11-06) — money that WENT ON THIS BILL is a payment on this bill, whatever
  // date it arrived. A deposit is paid weeks before the first invoice exists, so by date
  // alone it fell into "Account balance before this invoice" and the bill never said
  // "Deposit" anywhere. Display only: moving a row from `before` to `received` leaves
  // total_due identical (the same invariant b571 relies on for credit notes).
  const { rows: onThis } = await db.query(`
    SELECT a.payment_id AS id FROM ${S}.payment_allocations a WHERE a.invoice_id = $1
    UNION
    SELECT p.id FROM ${S}.payments p WHERE p.invoice_id = $1 AND p.status = 'succeeded'`, [inv.id]);
  const paidOnThis = new Set(onThis.map(r => Number(r.id)));

  const led = await familyLedger(db, [inv.child_id], { schema: S });
  let before = 0, received = 0, credits = 0;
  const payments = [];
  const creditNotes = [];
  for (const t of led.transactions) {
    const amt = Number(t.amount_pence) || 0;
    if (t.kind === 'invoice' && Number(t.id) === Number(inv.id)) continue;
    const on = _iso(t.on_date);
    if (t.kind === 'invoice' && cnIds.has(Number(t.id))) {
      // b571 (2026-11-06) — a credit note REDUCES THE BILL IT BELONGS TO; it is not
      // a payment. This replaces the cn-pay-20261106 display, for display only: the
      // arithmetic below is unchanged, because `credits` leaves `received` and
      // enters the invoice total instead, and total_due is the same number either
      // way. See wren-docs/decisions/2026-11-06-b571-accounts-back-to-basics.md.
      credits += -amt;
      creditNotes.push({ id: t.id, amount_pence: -amt, reference: t.label || '', date: on,
                         invoice_number: t.txn_no || null });
      continue;
    }
    if (t.kind === 'payment' && !t.opening_balance && (paidOnThis.has(Number(t.id)) || (on && on >= issued))) {
      received += -amt;
      payments.push({ id: t.id, amount_pence: -amt, method: t.mode || t.type || 'Payment',
                      reference: t.reference || t.label || '', date: on, status: 'succeeded' });
      continue;
    }
    before += amt;
  }
  const { rows: cross } = await db.query(`
    SELECT a.amount_pence::int AS pence, COALESCE(p.paid_on, p.created_at::date) AS on_date,
           p.payment_method, (i.child_id = $1) AS incoming
      FROM ${S}.payment_allocations a
      JOIN ${S}.payments p ON p.id = a.payment_id
      JOIN ${S}.invoices i ON i.id = a.invoice_id
     WHERE (i.child_id = $1 OR p.child_id = $1) AND (i.child_id = $1) <> (p.child_id = $1)
       AND p.status = 'succeeded' AND COALESCE(a.source, '') NOT LIKE 'eylog%'
       AND COALESCE(p.source, '') <> 'eylog-import-b205' AND p.eylog_payment_no IS NULL`, [inv.child_id]);
  const { modeOf } = require('./family-ledger');
  for (const c of cross) {
    const a = Number(c.pence) || 0;
    if (!a) continue;
    const on = _iso(c.on_date);
    if (on && on >= issued) {
      received += c.incoming ? a : -a;
      payments.push({ id: null, amount_pence: c.incoming ? a : -a, date: on, status: 'succeeded',
        method: c.incoming ? (modeOf(c.payment_method) || 'Payment') : 'Used on a brother or sister\'s bill',
        reference: c.incoming ? 'Paid with a brother or sister\'s payment' : '' });
    } else {
      before += c.incoming ? -a : a;
    }
  }
  const total = before + Number(inv.amount_pence) - credits - received;
  payments.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return {
    prior_balance_pence: before,
    payments_pence: received,
    credits_pence: credits,
    credit_notes: creditNotes,
    total_due_pence: Math.max(0, total),
    credit_remaining_pence: total < 0 ? -total : 0,
    payments,
    statement_rows: led.transactions.slice().reverse(),
    statement_balance_pence: total,
    sibling_adjust_pence: total - (Number(led.balance_pence) || 0),
  };
}

async function appliedToInvoice(db, invoiceId, { schema = 'ladn' } = {}) {
  const S = /^[a-z_][a-z0-9_]*$/.test(schema) ? schema : 'ladn';
  const { modeOf } = require('./family-ledger');
  const { rows } = await db.query(`
    SELECT 'cn' AS k, cn.id, -cn.amount_pence AS pence, COALESCE(cn.issued_on, cn.created_at::date) AS on_date,
           NULL::text AS method, cn.notes AS note
      FROM ${S}.invoices cn WHERE cn.credit_note_for_id = $1 AND cn.status = 'credit_note'
    UNION ALL
    SELECT 'al', p.id, a.amount_pence, COALESCE(a.allocated_on, p.paid_on, p.created_at::date),
           p.payment_method, p.source
      FROM ${S}.payment_allocations a JOIN ${S}.payments p ON p.id = a.payment_id
     WHERE a.invoice_id = $1
    UNION ALL
    SELECT 'pm', p.id, p.amount_pence, COALESCE(p.paid_on, p.created_at::date), p.payment_method, p.source
      FROM ${S}.payments p
     WHERE p.invoice_id = $1 AND p.status = 'succeeded'
       AND NOT EXISTS (SELECT 1 FROM ${S}.payment_allocations a2 WHERE a2.payment_id = p.id)
     ORDER BY on_date, id`, [invoiceId]);
  return rows.filter(r => Number(r.pence)).map(r => ({
    id: r.id, amount_pence: Number(r.pence), date: _iso(r.on_date), status: 'succeeded',
    method: r.k === 'cn' ? 'Credit note'
      : r.note === 'opening-balance' ? 'Credit brought forward'
      : (modeOf(r.method) || 'Payment'),
    reference: r.k === 'cn' ? (String(r.note || '').split('\n')[0].slice(0, 120) || 'Credit note') : '',
  }));
}

/** Overwrite a built statement's totals with the account view, when it applies. */
async function applyAccountTotals(db, statement, inv, opts) {
  let acc = null;
  try { acc = await accountTotals(db, inv, opts); }
  catch (e) { console.error('[invoice-account]', e.message); }
  if (!acc && statement && statement.totals && inv && inv.id
      && !['draft', 'credit_note'].includes(String(inv.status || ''))) {
    // An older bill (or one from before the account view): its own credit notes and payments.
    try {
      const applied = await appliedToInvoice(db, inv.id, opts);
      if (applied.length) {
        // b571 — the credit notes on this bill are shown as a reduction of the bill,
        // the real payments as payments. The sum, and therefore total due, is identical.
        const cns = applied.filter(p => p.method === 'Credit note');
        const real = applied.filter(p => p.method !== 'Credit note');
        const credits = cns.reduce((s, p) => s + p.amount_pence, 0);
        const got = real.reduce((s, p) => s + p.amount_pence, 0);
        const total = Number(statement.totals.invoice_total_pence) || 0;
        statement.payments = real;
        statement.totals = { ...statement.totals, payments_pence: got, credits_pence: credits,
          credit_notes: cns,
          total_due_pence: inv.status === 'written_off' ? 0 : Math.max(0, total - credits - got),
          settled_without_payment_record: false, basis: 'applied' };
        if (credits + got >= total) statement.payment_status = 'Paid';
      }
    } catch (e) { console.error('[invoice-account] applied:', e.message); }
    return statement;
  }
  if (!acc || !statement || !statement.totals) return statement;
  statement.totals = {
    ...statement.totals,
    prior_balance_pence: acc.prior_balance_pence,
    payments_pence: acc.payments_pence,
    credits_pence: acc.credits_pence,
    credit_notes: acc.credit_notes,
    total_due_pence: acc.total_due_pence,
    credit_remaining_pence: acc.credit_remaining_pence,
    settled_without_payment_record: false,
    basis: 'account',
  };
  statement.payments = acc.payments;
  statement.account_statement = {   // stmt-20261126 — drawn as the PDF's last page
    rows: acc.statement_rows || [], balance_pence: acc.statement_balance_pence,
    sibling_adjust_pence: acc.sibling_adjust_pence || 0,
  };
  if (acc.total_due_pence === 0) statement.payment_status = acc.credit_remaining_pence > 0 ? 'Paid — in credit' : 'Paid';
  return statement;
}

module.exports = { accountTotals, applyAccountTotals, appliedToInvoice };
