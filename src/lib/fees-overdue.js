'use strict';

const { familyChildIds, familyBalance } = require('./invoice-outstanding');

const sch = (s) => { if (!/^[a-z_][a-z0-9_]*$/.test(s || '')) throw new Error('bad schema'); return s; };

const CHASE_FROM_DAY = 5;

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** 'YYYY-MM-DD' for today, or for the Date / ISO string given. Local, never UTC. */
function today(on) {
  if (!on) return ymd(new Date());
  if (on instanceof Date) return ymd(on);
  return String(on).slice(0, 10);
}

/** settings.fees_overdue_banner === 'true'. Never throws; fails OFF. */
async function bannerEnabled(db, schema = 'ladn') {
  const S = sch(schema);
  try {
    const { rows } = await db.query(`SELECT value FROM ${S}.settings WHERE key = 'fees_overdue_banner' LIMIT 1`);
    return !!rows.length && String(rows[0].value).trim().toLowerCase() === 'true';
  } catch (_) { return false; }
}

/** Is the calendar past the day of the month we are willing to chase on? */
function inChaseWindow(on) {
  const d = Number(today(on).slice(8, 10));
  return Number.isFinite(d) && d >= CHASE_FROM_DAY;
}

/**
 * The family's unpaid invoices DUE this month or earlier, oldest first.
 * Drafts, credit notes, write-offs, voids and the EyLog-era brought-forward rows are
 * not bills anyone can be chased for. An invoice with no due date is read as due on
 * its issue date — a bill with neither is left alone.
 */
async function overdueInvoices(db, childIds, { on, schema = 'ladn' } = {}) {
  const S = sch(schema);
  const ids = (childIds || []).map(Number).filter(Number.isInteger);
  if (!ids.length) return [];
  const asOf = today(on);
  const { rows } = await db.query(`
    SELECT i.id, i.child_id, i.invoice_number, i.reference, i.period_label,
           i.amount_pence, i.status, i.issued_on, i.due_on,
           GREATEST(${require('./invoice-outstanding').outstandingSql('i', S)}, 0)::int AS outstanding_pence
      FROM ${S}.invoices i
      JOIN ${S}.children c ON c.id = i.child_id
     WHERE i.child_id = ANY($1::int[])
       AND COALESCE(c.is_demo, false) = false
       AND i.credit_note_for_id IS NULL
       AND COALESCE(i.status, '') IN ('sent', 'overdue', 'partial', 'unpaid', 'issued', 'pending')
       AND COALESCE(i.due_on, i.issued_on) IS NOT NULL
       -- "due this month or earlier": the LAST day of the month asOf falls in.
       -- Postgres works that out; building it as asOf[0:7] + '-31' is a 30-day-month
       -- crash ("2026-11-31" is not a date) and a silent off-by-one in February.
       AND COALESCE(i.due_on, i.issued_on)
           <= (date_trunc('month', $2::date) + INTERVAL '1 month - 1 day')::date
     ORDER BY COALESCE(i.due_on, i.issued_on), i.id`, [ids, asOf]);
  return rows.filter(r => Number(r.outstanding_pence) > 0);
}

/**
 * Is a Direct Debit going to take this money without anybody being chased?
 *
 * Two shapes, both of which mean "leave them alone":
 *   pending   — a GoCardless payment already in flight against one of these invoices.
 *   scheduled — an ACTIVE mandate on the bill payer, collection switched on
 *               (settings.dd_collection_enabled = 'on'), and at least one of these
 *               invoices is one src/jobs/dd-billing-cycle.js would pick up on its next
 *               run (due today or earlier, on or after settings.dd_collect_from, with no
 *               pending or successful payment against it yet).
 * Returns null when neither holds. Never throws — a missing GoCardless table in a demo
 * schema simply means there is no Direct Debit to wait for.
 */
async function directDebitHold(db, childIds, invoices, { schema = 'ladn' } = {}) {
  const S = sch(schema);
  const ids = (childIds || []).map(Number).filter(Number.isInteger);
  if (!ids.length) return null;
  const invIds = (invoices || []).map(i => Number(i.id)).filter(Number.isInteger);
  try {
    if (invIds.length) {
      const { rows: pend } = await db.query(
        `SELECT 1 FROM ${S}.payments WHERE invoice_id = ANY($1::int[]) AND status = 'pending' LIMIT 1`, [invIds]);
      if (pend.length) return 'pending_collection';
    }
    const { rows: sw } = await db.query(
      `SELECT value FROM ${S}.settings WHERE key = 'dd_collection_enabled' LIMIT 1`);
    const ddOn = !!sw.length && String(sw[0].value).trim().toLowerCase() === 'on';
    if (!ddOn || !invIds.length) return null;
    const { rows: due } = await db.query(`
      SELECT 1
        FROM ${S}.invoices i
        JOIN ${S}.gocardless_mandates m
          ON lower(m.bill_payer_email) = lower(i.bill_payer_email)
         AND m.status = 'active' AND m.mandate_id IS NOT NULL
       WHERE i.id = ANY($1::int[])
         AND i.status IN ('sent', 'overdue')
         AND i.due_on <= CURRENT_DATE
         AND i.due_on >= COALESCE((SELECT NULLIF(btrim(value), '')::date FROM ${S}.settings WHERE key = 'dd_collect_from'), DATE '1900-01-01')
         AND NOT EXISTS (SELECT 1 FROM ${S}.payments p
                          WHERE p.invoice_id = i.id AND p.status IN ('pending', 'succeeded'))
       LIMIT 1`, [invIds]);
    return due.length ? 'scheduled_collection' : null;
  } catch (_) {
    return null;    // no GoCardless in this edition: nothing to wait for
  }
}

/**
 * The whole answer for one family, from any child in it.
 * @returns {Promise<{overdue:boolean, reason:string, amount_pence:number, invoice_count:number,
 *                    oldest_due_on:string|null, child_ids:number[]}>}
 *   `reason` is why it is NOT showing, when it is not: 'off' (the setting), 'too_early'
 *   (before the 5th), 'nothing_owed', 'pending_collection', 'scheduled_collection'.
 */
async function familyFeeState(db, childId, { on, schema = 'ladn', skipSwitch = false } = {}) {
  const S = sch(schema);
  const blank = { overdue: false, amount_pence: 0, invoice_count: 0, oldest_due_on: null, child_ids: [] };
  if (!skipSwitch && !(await bannerEnabled(db, S))) return { ...blank, reason: 'off' };
  const ids = await familyChildIds(db, childId, S);
  if (!inChaseWindow(on)) return { ...blank, reason: 'too_early', child_ids: ids };
  const invoices = await overdueInvoices(db, ids, { on, schema: S });
  if (!invoices.length) return { ...blank, reason: 'nothing_owed', child_ids: ids };
  // The amount said out loud is the family's statement balance, not the sum of the
  // invoices above: a deposit or a part payment already on the account has to count.
  let balance = 0;
  try { balance = await familyBalance(db, childId, S); } catch (_) {
    balance = invoices.reduce((s, i) => s + Number(i.outstanding_pence), 0);
  }
  if (!(balance > 0)) return { ...blank, reason: 'nothing_owed', child_ids: ids };
  const hold = await directDebitHold(db, ids, invoices, { schema: S });
  if (hold) return { ...blank, reason: hold, child_ids: ids };
  return {
    overdue: true,
    reason: 'overdue',
    amount_pence: balance,
    invoice_count: invoices.length,
    oldest_due_on: invoices[0] ? today(invoices[0].due_on || invoices[0].issued_on) : null,
    child_ids: ids,
  };
}

/**
 * Every family that should be chased, for the job. One entry per FAMILY (the children
 * are grouped by billing email first, so a two-child family is one row), each already
 * through every test in familyFeeState().
 */
async function overdueFamilies(db, { on, schema = 'ladn', skipSwitch = false } = {}) {
  const S = sch(schema);
  const { rows: kids } = await db.query(`
    SELECT c.id, lower(btrim(c.primary_contact_email)) AS family_key
      FROM ${S}.children c
     WHERE COALESCE(c.is_demo, false) = false
       AND (c.is_active IS DISTINCT FROM false)
     ORDER BY c.id`);
  // Group by billing email; a child with no billing email is their own family.
  const seen = new Set();
  const heads = [];
  for (const k of kids) {
    const key = k.family_key || ('child:' + k.id);
    if (seen.has(key)) continue;
    seen.add(key);
    heads.push(k.id);
  }
  const out = [];
  for (const childId of heads) {
    try {
      const st = await familyFeeState(db, childId, { on, schema: S, skipSwitch });
      if (st.overdue) out.push({ head_child_id: childId, ...st });
    } catch (e) {
      console.error('[fees-overdue] family state failed for child', childId, e.message);
    }
  }
  return out;
}

module.exports = {
  CHASE_FROM_DAY, bannerEnabled, inChaseWindow,
  overdueInvoices, directDebitHold, familyFeeState, overdueFamilies,
};
