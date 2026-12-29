'use strict';

/** What is still owed on one invoice — the one rule, inlined unqualified (see above). */
const OWED_SQL = `(i.amount_pence
  + COALESCE((SELECT SUM(cn.amount_pence) FROM invoices cn
               WHERE cn.credit_note_for_id = i.id AND cn.status = 'credit_note'), 0)
  - COALESCE((SELECT SUM(a.amount_pence) FROM payment_allocations a WHERE a.invoice_id = i.id), 0)
  - COALESCE((SELECT SUM(p.amount_pence) FROM payments p
               WHERE p.invoice_id = i.id AND p.status = 'succeeded'
                 AND NOT EXISTS (SELECT 1 FROM payment_allocations a2 WHERE a2.payment_id = p.id)), 0))`;

/**
 * Apply a child_deposits row to the child's account. Idempotent: only a 'paid' deposit with a
 * child is applied; it becomes 'credited' with the payment's invoice recorded.
 * @param {import('pg').PoolClient|import('pg').Pool} db  (call inside the caller's transaction)
 * @returns {Promise<{payment_id:number, invoice_id:number|null, allocated_pence:number, credit_pence:number}|null>}
 */
async function applyDepositToAccount(db, depositId, { onDate = null, source = 'manual', bankLineId = null } = {}) {
  const { rows: [d] } = await db.query(
    `SELECT id, child_id, amount_pence, paid_date FROM child_deposits
      WHERE id = $1 AND status = 'paid' AND child_id IS NOT NULL FOR UPDATE`, [depositId]);
  if (!d || !(Number(d.amount_pence) > 0)) return null;
  const amount = Number(d.amount_pence);
  // the oldest invoice still owing for this child — a deposit pays what is due first
  const { rows: [inv] } = await db.query(`
    SELECT i.id, i.bill_payer_email, ${OWED_SQL}::int AS owed FROM invoices i
     WHERE i.child_id = $1 AND i.status IN ('sent','overdue') AND i.amount_pence > 0
       AND ${OWED_SQL} > 0
     ORDER BY i.issued_on NULLS LAST, i.id LIMIT 1`, [d.child_id]);
  // b570 — a deposit BIGGER than the bill it lands on is not tied whole to that bill any
  // more: the bill's share is an allocation (exactly the shape account-allocate.js writes
  // for an overpayment) and the remainder is credit on account for the next bill. Tying it
  // whole left the bill overpaid and the excess invisible to the next invoice.
  const owed = inv ? Math.max(0, Number(inv.owed) || 0) : 0;
  const splits = !!inv && amount > owed;
  const { rows: [pmt] } = await db.query(`
    INSERT INTO payments (invoice_id, child_id, bill_payer_email, amount_pence, payment_method, status,
                          description, bank_statement_line_id, reconciliation_status, paid_on, source, updated_at)
    VALUES ($1,$2,$3,$4,'deposit','succeeded','Deposit — taken onto the account',$5,'reconciled',
            COALESCE($6::date, $7::date, CURRENT_DATE),$8,NOW())
    RETURNING id`,
    [splits || !inv ? null : inv.id, d.child_id, inv ? inv.bill_payer_email : null, amount,
     bankLineId, onDate, d.paid_date, source]);
  if (splits && owed > 0) {
    await db.query(`
      INSERT INTO payment_allocations (payment_id, invoice_id, child_id, amount_pence, allocated_on, source, reference)
      VALUES ($1,$2,$3,$4, COALESCE($5::date, CURRENT_DATE), 'deposit', 'Deposit — the rest stays as credit on your account')`,
      [pmt.id, inv.id, d.child_id, owed, onDate || d.paid_date]);
  }
  if (inv) {
    await db.query(`
      UPDATE invoices i SET status='paid', paid_on=COALESCE($2::date, CURRENT_DATE), updated_at=NOW()
       WHERE i.id=$1 AND i.status <> 'paid' AND ${OWED_SQL} <= 0`,
      [inv.id, onDate]);
  }
  await db.query(`
    UPDATE child_deposits SET status='credited', applied_invoice_id=$2,
           notes = COALESCE(notes || ' · ', '') || 'Taken onto the account (payment ' || $3 || ')'
     WHERE id=$1`, [d.id, inv ? inv.id : null, pmt.id]);
  // 2026-10-06 — the family sees it on their account (in-app bell only, never email).
  try {
    await require('./parent-payment-notice').notifyPaymentReceived(
      db, d.child_id, amount, { onDate: onDate || d.paid_date, kind: 'deposit' });
  } catch (_) {}
  return {
    payment_id: pmt.id,
    invoice_id: inv ? inv.id : null,
    allocated_pence: inv ? Math.min(amount, owed) : 0,
    credit_pence: amount - (inv ? Math.min(amount, owed) : 0),
  };
}

/**
 * b570 — record a deposit as received. The ONE write path: Reconcile's "Deposit…" button
 * and the Admissions "Deposit received" toggle both come through here, so a deposit always
 * reaches child_deposits (and therefore a bill) however it was entered.
 *
 * Give it a waiting-list entry or a child, and optionally the bank line the money came on;
 * with a bank line it also clears that line from the Reconcile queue, exactly as the
 * Reconcile button always did.
 *
 * @param {import('pg').PoolClient} client  MUST already be inside a transaction.
 * @returns {Promise<{deposit_id:number, applied:object|null, bank_line_id:number|null}>}
 */
async function recordDeposit(client, {
  waitingListId = null, childId = null, amountPence = null, paidDate = null,
  bankLineId = null, notes = null, createdBy = null, source = 'manual',
} = {}) {
  const wlId = waitingListId ? Number(waitingListId) : null;
  const kidId = childId ? Number(childId) : null;
  if (!wlId && !kidId) { const e = new Error('Pick one family'); e.status = 400; throw e; }
  if (wlId && kidId) { const e = new Error('Pick one family'); e.status = 400; throw e; }

  let line = null;
  if (bankLineId) {
    const { rows: [l] } = await client.query(
      `SELECT id, amount_pence, transaction_date, reconciled, excluded_reason, statement_id
         FROM bank_statement_lines WHERE id=$1 FOR UPDATE`, [bankLineId]);
    if (!l) { const e = new Error('Bank line not found'); e.status = 404; throw e; }
    if (l.reconciled || l.excluded_reason) { const e = new Error('That line is no longer in the queue'); e.status = 400; throw e; }
    if (l.amount_pence <= 0) { const e = new Error('Only money in can be a deposit'); e.status = 400; throw e; }
    line = l;
  }
  const amount = line ? Number(line.amount_pence) : parseInt(amountPence, 10);
  if (!(amount > 0)) { const e = new Error('How much was the deposit?'); e.status = 400; throw e; }
  const onDate = line ? line.transaction_date : (paidDate || null);

  if (wlId) {
    const { rows: [w] } = await client.query('SELECT id FROM waiting_list WHERE id=$1', [wlId]);
    if (!w) { const e = new Error('Waiting-list entry not found'); e.status = 404; throw e; }
  } else {
    const { rows: [c] } = await client.query('SELECT id FROM children WHERE id=$1', [kidId]);
    if (!c) { const e = new Error('Child not found'); e.status = 404; throw e; }
  }

  const { rows: [dep] } = await client.query(`
    INSERT INTO child_deposits (child_id, waiting_list_id, bank_line_id, amount_pence, status, paid_date, notes, created_by)
    VALUES ($1,$2,$3,$4,'paid',COALESCE($5::date, CURRENT_DATE),$6,$7) RETURNING id`,
    [kidId, wlId, bankLineId || null, amount, onDate,
     notes || (line ? 'Deposit received by bank transfer — recorded from Reconcile'
                    : 'Deposit received — recorded from Admissions'), createdBy]);

  if (wlId) {
    await client.query(
      `UPDATE waiting_list SET deposit_paid=true,
              deposit_amount_pence = COALESCE(deposit_amount_pence,0) + $2 WHERE id=$1`, [wlId, amount]);
  }
  let applied = null;
  if (kidId) applied = await applyDepositToAccount(client, dep.id, { onDate, source, bankLineId: bankLineId || null });

  if (line) {
    await client.query(`UPDATE reconciliation_matches SET status='superseded' WHERE bank_line_id=$1 AND status='pending'`, [bankLineId]);
    await client.query(`UPDATE bank_statement_lines SET reconciled=true, reconciled_at=NOW() WHERE id=$1`, [bankLineId]);
    await client.query(`
      UPDATE bank_statements SET reconciled_count = (SELECT COUNT(*) FROM bank_statement_lines WHERE statement_id=$1 AND reconciled=true)
       WHERE id=$1`, [line.statement_id]);
    await client.query(
      `INSERT INTO reconciliation_audit (event_type, bank_line_id, actor_id, detail) VALUES ('deposit_recorded',$1,$2,$3::jsonb)`,
      [bankLineId, createdBy, JSON.stringify({ deposit_id: dep.id, waiting_list_id: wlId, child_id: kidId })]);
  }
  return { deposit_id: dep.id, applied, bank_line_id: bankLineId || null, amount_pence: amount };
}

/**
 * b570 — undo "deposit received" while nothing has been spent. Only a deposit still sitting
 * as 'paid' can be un-marked; once it is on a bill ('credited') the money is real and has to
 * be unpicked where it landed (Reconcile → Undo, or a credit note), never by clearing a flag.
 * @returns {Promise<{waived:number[], blocked:number[]}>}
 */
async function unmarkWaitlistDeposit(client, waitingListId) {
  const wlId = Number(waitingListId);
  const { rows } = await client.query(
    `SELECT id, status, amount_pence, bank_line_id FROM child_deposits
      WHERE waiting_list_id = $1 AND status IN ('paid','credited') FOR UPDATE`, [wlId]);
  const blocked = rows.filter(r => r.status === 'credited').map(r => r.id);
  if (blocked.length) { const e = new Error('That deposit is already on a bill — undo it in Finance instead'); e.status = 409; e.blocked = blocked; throw e; }
  const waived = [];
  for (const r of rows) {
    await client.query(
      `UPDATE child_deposits SET status='waived',
              notes = COALESCE(notes || ' · ', '') || 'marked not received again in Admissions' WHERE id=$1`, [r.id]);
    waived.push(r.id);
    if (r.bank_line_id) {
      // put the bank line back in the Reconcile queue — the same undo the Reconcile
      // screen does, so a line never stays "matched" to a deposit that no longer exists.
      await client.query(`UPDATE bank_statement_lines SET reconciled=false, reconciled_at=NULL WHERE id=$1`, [r.bank_line_id]);
      await client.query(`
        UPDATE bank_statements s SET reconciled_count =
          (SELECT COUNT(*) FROM bank_statement_lines WHERE statement_id = s.id AND reconciled = true)
         WHERE s.id = (SELECT statement_id FROM bank_statement_lines WHERE id=$1)`, [r.bank_line_id]);
    }
  }
  await client.query(
    `UPDATE waiting_list SET deposit_paid=false, deposit_amount_pence=NULL WHERE id=$1`, [wlId]);
  return { waived, blocked };
}

/**
 * A child record has just been created (registration form, enquiry portal, convert):
 * adopt any deposit taken while they were on the waiting list and take it onto their account.
 *
 * b570 — the link comes FIRST and the name last. Matching on first name + surname (+ DOB)
 * alone lost a deposit whenever the surname on the waiting list was not the surname on the
 * child record (a double-barrelled name shortened, a family that changed it between enquiry
 * and start). Order: the deposit's own waiting_list row → the child's enquiry, then the name
 * as a FALLBACK, which is reported so it can be checked.
 * @returns {Promise<{adopted:object[], applied:object[]}>}
 */
async function adoptWaitlistDeposits(db, childId, { apply = true } = {}) {
  const adopted = [];
  // 1. the strong link: the waiting-list entry and the child both point at one enquiry.
  const { rows: byEnquiry } = await db.query(`
    UPDATE child_deposits d SET child_id = c.id
      FROM children c, waiting_list w
     WHERE c.id = $1 AND d.waiting_list_id = w.id AND d.child_id IS NULL AND d.status = 'paid'
       AND w.enquiry_id IS NOT NULL AND c.enquiry_id IS NOT NULL AND w.enquiry_id = c.enquiry_id
    RETURNING d.id`, [childId]);
  for (const r of byEnquiry) adopted.push({ deposit_id: r.id, matched_by: 'enquiry_id' });
  // 2. fallback: the same name, and the same date of birth when both are known.
  const { rows: byName } = await db.query(`
    UPDATE child_deposits d SET child_id = c.id
      FROM children c, waiting_list w
     WHERE c.id = $1 AND d.waiting_list_id = w.id AND d.child_id IS NULL AND d.status = 'paid'
       AND lower(btrim(w.child_first_name)) = lower(btrim(c.first_name))
       AND lower(btrim(w.child_last_name))  = lower(btrim(c.last_name))
       AND (w.child_dob IS NULL OR c.date_of_birth IS NULL OR w.child_dob = c.date_of_birth)
    RETURNING d.id`, [childId]);
  for (const r of byName) adopted.push({ deposit_id: r.id, matched_by: 'name_and_dob' });
  if (byName.length) {
    console.warn('[deposits] child', childId, '— waiting-list deposit(s)', byName.map(r => r.id).join(','),
      'adopted on NAME, not on the enquiry link. Worth a look if the name has changed.');
  }
  if (!apply) return { adopted, applied: [] };
  const { rows } = await db.query(
    `SELECT id FROM child_deposits WHERE child_id = $1 AND status = 'paid' AND waiting_list_id IS NOT NULL
      ORDER BY COALESCE(paid_date, created_at::date), id`, [childId]);
  const applied = [];
  for (const r of rows) {
    const a = await applyDepositToAccount(db, r.id, { source: 'manual' });
    if (a) applied.push(a);
  }
  return { adopted, applied };
}

async function applyDepositsOnBill(db, childId, invoiceId, { onDate = null, source = 'invoice' } = {}) {
  const out = { adopted: [], applied: [], pence: 0, credit_pence: 0 };
  if (!childId) return out;
  const { adopted } = await adoptWaitlistDeposits(db, childId, { apply: false });
  out.adopted = adopted;
  const { rows } = await db.query(
    `SELECT id FROM child_deposits WHERE child_id = $1 AND status = 'paid'
      ORDER BY COALESCE(paid_date, created_at::date), id`, [childId]);
  // Nothing to do for the overwhelming majority of bills: no deposit held, and no deposit
  // credit left over from a previous one. Leave the invoice exactly as the generator made it.
  if (!rows.length) {
    const { rows: [left] } = await db.query(`
      SELECT 1 FROM payments p
       WHERE p.child_id IN (
               SELECT o.id FROM children c JOIN children o ON o.id = c.id
                 OR (NULLIF(lower(btrim(c.primary_contact_email)), '') IS NOT NULL
                     AND lower(btrim(o.primary_contact_email)) = lower(btrim(c.primary_contact_email)))
                WHERE c.id = $1)
         AND p.status = 'succeeded' AND p.payment_method = 'deposit'
         AND p.invoice_id IS NULL
         AND p.amount_pence > COALESCE((SELECT SUM(a.amount_pence) FROM payment_allocations a
                                         WHERE a.payment_id = p.id), 0)
       LIMIT 1`, [childId]);
    if (!left) return out;
  }
  for (const r of rows) {
    const a = await applyDepositToAccount(db, r.id, { onDate, source });
    if (!a) continue;
    out.applied.push(a);
    out.pence += Number(a.allocated_pence) || 0;
  }
  // Credit already sitting on the account from an EARLIER deposit (one bigger than the bill
  // it first landed on) belongs on this one — the same path every other credit uses.
  try {
    const { applyUnallocatedCredit } = require('./invoice-outstanding');
    const r = await applyUnallocatedCredit(db, invoiceId);
    out.pence += Number(r && r.pence) || 0;
  } catch (e) { console.error('[deposits] credit on bill', invoiceId, e.message); }
  // What is genuinely left over, read back rather than inferred: deposit money on the
  // account with no bill of its own and not yet spent on one.
  const { rows: [left] } = await db.query(`
    SELECT COALESCE(SUM(p.amount_pence
             - COALESCE((SELECT SUM(a.amount_pence) FROM payment_allocations a
                          WHERE a.payment_id = p.id), 0)), 0)::int AS pence
      FROM payments p
     WHERE p.child_id = $1 AND p.status = 'succeeded' AND p.payment_method = 'deposit'
       AND p.invoice_id IS NULL`, [childId]);
  out.credit_pence = Number(left && left.pence) || 0;
  return out;
}

module.exports = {
  applyDepositToAccount, adoptWaitlistDeposits, recordDeposit, unmarkWaitlistDeposit,
  applyDepositsOnBill,
};
