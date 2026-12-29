'use strict';
/* Task 1209 — spending an account credit on a bill, once, for exactly what the bill used.
 *
 * A credit bigger than the bill was marked as used in full: £100 on account against a £60 bill took
 * £60 off, and the other £40 was never offered again. Now the credit is split. The part on the bill
 * becomes the used credit, and the rest is a credit of its own, still approved, for the next bill.
 * The two always add up to what the family was given.
 *
 * Used by every route that puts a credit on a bill: the monthly run, Update, Reissue and Apply credit.
 * Pass a client that is inside a transaction: the bill and its credits are saved together or not at all.
 */

/** What each credit gave to this bill, read from the bill's own lines: Map(credit id -> pence). */
function usedByCredit(lineItems) {
  const used = new Map();
  for (const li of (Array.isArray(lineItems) ? lineItems : [])) {
    if (!li || !li.is_credit || li.credit_id == null) continue;
    const id = Number(li.credit_id);
    used.set(id, (used.get(id) || 0) + Math.max(0, -(Number(li.amount_pence) || 0)));
  }
  return used;
}

/**
 * Make the credits agree with the bill's lines.
 * @param {object} client  a pg client inside a transaction
 * @param {object} o
 * @param {number} o.invoiceId       the bill the credits are now on
 * @param {object[]} o.lineItems     that bill's lines
 * @param {number|null} [o.fromInvoiceId]  the bill that held them before (Update: the same one,
 *                                         Reissue: the old one). What it no longer uses is given back.
 * @returns {Promise<{applied_pence:number, left_pence:number, released_pence:number}>}
 */
async function settleCredits(client, { invoiceId, lineItems, fromInvoiceId = null }) {
  const used = usedByCredit(lineItems);
  const out = { applied_pence: 0, left_pence: 0, released_pence: 0 };

  for (const [id, pence] of used) {
    if (pence <= 0) continue;
    const { rows: [cr] } = await client.query(
      `SELECT * FROM parent_account_credits
        WHERE id = $1 AND ((status = 'approved' AND applied_invoice_id IS NULL)
                           OR (status = 'applied' AND applied_invoice_id = $2))
        FOR UPDATE`, [id, fromInvoiceId]);
    // Spent on another bill between pricing this one and saving it: stop, so it is not given twice.
    if (!cr || Number(cr.amount_pence) < pence) {
      throw Object.assign(new Error('An account credit on this bill has just been used elsewhere. Try again.'), { code: 'credit_taken' });
    }
    const left = Number(cr.amount_pence) - pence;
    await client.query(
      `UPDATE parent_account_credits
          SET status = 'applied', applied_invoice_id = $1, amount_pence = $2, updated_at = NOW()
        WHERE id = $3`, [invoiceId, pence, id]);
    if (left > 0) {
      // reward_key is unique per family, so the remainder carries the id it came from and the bill.
      await client.query(
        `INSERT INTO parent_account_credits
           (parent_email, child_name, reward_key, amount_pence, reason, status, earned_at,
            reviewed_by, reviewed_at, review_notes)
         VALUES ($1, $2, $3, $4, $5, 'approved', $6, $7, $8, $9)`,
        [cr.parent_email, cr.child_name, await restKey(client, cr), left, cr.reason, cr.earned_at,
         cr.reviewed_by, cr.reviewed_at, cr.review_notes]);
    }
    out.applied_pence += pence;
    out.left_pence += left;
  }

  // A credit the bill held before and no longer needs goes back to the family's account.
  if (fromInvoiceId != null) {
    const { rows } = await client.query(
      `UPDATE parent_account_credits
          SET status = 'approved', applied_invoice_id = NULL, updated_at = NOW()
        WHERE status = 'applied' AND applied_invoice_id = $1 AND NOT (id = ANY($2::int[]))
        RETURNING amount_pence`,
      [fromInvoiceId, [...used].filter(([, p]) => p > 0).map(([id]) => id)]);
    out.released_pence = rows.reduce((s, r) => s + Number(r.amount_pence), 0);
  }
  return out;
}

/** 'gift' -> 'gift:rest-12', then 'gift:rest-12-2' and so on. Never grows with each split. */
async function restKey(client, cr) {
  const base = `${String(cr.reward_key).replace(/:rest-\d+(-\d+)?$/, '')}:rest-${cr.id}`;
  const { rows } = await client.query(
    `SELECT reward_key FROM parent_account_credits
      WHERE lower(parent_email) = lower($1) AND (reward_key = $2 OR reward_key LIKE $3)`,
    [cr.parent_email, base, `${base}-%`]);
  const taken = new Set(rows.map(r => r.reward_key));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

module.exports = { usedByCredit, settleCredits };
