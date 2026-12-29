'use strict';

const { familyLedger, familyChildIds, modeOf } = require('./family-ledger');
const { periodOfInvoice } = require('./allocation-period');

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

const sch = (s) => { if (!/^[a-z_][a-z0-9_]*$/.test(s || '')) throw new Error('bad schema'); return s; };

const BF_KEY = 'bf';
const int = (v) => Number(v) || 0;

function _iso(d) {
  if (!d) return null;
  if (d instanceof Date) {
    // pg hands a DATE back at LOCAL midnight — toISOString() would shift it a
    // day back over BST (reference_pg_date_ymd_trap).
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  return String(d).slice(0, 10);
}
function _monthKey(y, m) { return `${y}-${String(m).padStart(2, '0')}`; }
function _monthLabel(y, m) { return `${MONTH_NAMES[m - 1]} ${y}`; }

/** A credit note, or credit held on account — money that reduces a bill, not money in. */
function isCreditRow(p) {
  if (!p) return false;
  if (String(p.source || '') === 'opening-balance') return false;   // that is EyLog credit: real money in
  return String(p.source || '') === 'credit-note-excess'
      || /^credit(_?note)?$/i.test(String(p.payment_method || '').trim());
}

/** How the family paid, in the words the office and the parents both use. */
function howPaid(p) {
  if (!p) return 'Payment';
  // b578 — "your" and "account", so it reads as the family's own money, not a
  // technical ledger label. Said once, so wherever this credit's real allocation
  // lands it carries the same words (the BF bucket, or the live bill it was moved to).
  if (String(p.source || '') === 'opening-balance') return 'Credit from your EyLog account';
  if (p.is_deposit) return 'Deposit';
  const mode = modeOf(p.payment_method);
  if (!mode || mode === 'Other') return 'Payment';
  return mode === 'Tax Free Childcare' ? 'Tax-Free Childcare' : mode;
}

const INV_NUMBER_RX = /\b(?:INV-\d{4}-\d{3,6}|LA\d{3,7}|BF-\d+)\b/gi;
const MONTH_RX = new RegExp(`\\b(${MONTH_NAMES.join('|')})\\b\\s*(20\\d\\d)?`, 'gi');
// A month name next to one of these is the month the credit is FOR, not the day
// the office happened to key it in.
const SUBJECT_RX = /correction|invoice|bill|fees|charge|month|credit|refund/i;

/**
 * @param {object} pay       the ladn.payments row (description / manual_notes / cash_reference)
 * @param {object} ctx       { invByNumber, bucketOfInvoice, buckets, allocKey, payDate }
 * @returns {{key:string|null, why:string}}
 */
function tracePeriod(pay, ctx) {
  const text = [pay.description, pay.manual_notes, pay.cash_reference]
    .filter(Boolean).join(' · ');

  // 1. An invoice number in the reason — including a credit note's own number,
  //    which resolves on through credit_note_for_id to the bill it credited.
  const nums = text.match(INV_NUMBER_RX) || [];
  for (const n of nums) {
    const inv = ctx.invByNumber.get(n.toUpperCase());
    if (!inv) continue;
    const key = ctx.bucketOfInvoice(inv.id);
    if (key) return { key, why: `the reason names ${n.toUpperCase()}` };
  }

  let best = null;
  MONTH_RX.lastIndex = 0;
  for (let m = MONTH_RX.exec(text); m; m = MONTH_RX.exec(text)) {
    const month = MONTH_NAMES.findIndex(x => x.toLowerCase() === m[1].toLowerCase()) + 1;
    const year = m[2] ? Number(m[2]) : null;
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 48);
    const score = (SUBJECT_RX.test(after) ? 2 : 0) + (year ? 1 : 0);
    if (!best || score >= best.score) best = { month, year, score, at: m.index };
  }
  if (best) {
    const want = best.year ? _monthKey(best.year, best.month) : null;
    if (want && ctx.buckets.has(want)) return { key: want, why: `the reason names ${_monthLabel(best.year, best.month)}` };
    if (!best.year) {
      // The family's own months with that month number: the most recent one that
      // is not after the day the credit was raised, else the earliest.
      const cands = [...ctx.buckets.keys()]
        .filter(k => Number(k.slice(5)) === best.month)
        .sort();
      const upto = cands.filter(k => !ctx.payDate || k <= ctx.payDate.slice(0, 7));
      const pick = upto.length ? upto[upto.length - 1] : cands[0];
      if (pick) return { key: pick, why: `the reason names ${MONTH_NAMES[best.month - 1]}` };
    }
    if (want) return { key: want, why: `the reason names ${_monthLabel(best.year, best.month)}` };
  }

  // 3. Where the money is actually sitting today.
  if (ctx.allocKey) return { key: ctx.allocKey, why: 'the bill it is allocated to' };

  // 4. Nothing to go on: the month it was raised in.
  if (ctx.payDate) return { key: ctx.payDate.slice(0, 7), why: 'the month it was raised' };
  return { key: null, why: 'no period could be worked out' };
}

/**
 * The family's account, as one bill a month with its payments underneath.
 *
 * @param {import('pg').Pool} db
 * @param {number[]} childIds  the children who share the account
 * @param {{schema?:string, working?:boolean}} [opts]  working:true adds the
 *        staff-only "Show the working" detail. NEVER pass it on a parents route.
 */
async function accountView(db, childIds, { schema = 'ladn', working = false } = {}) {
  const S = sch(schema);
  const ids = (childIds || []).map(Number).filter(Number.isInteger);
  if (!ids.length) {
    return { child_ids: [], children: [], bills: [], transactions: [], balance_pence: 0,
             deposit_pence: 0, credit_on_account_pence: 0, bf: null, opening: [],
             totals: { amount_pence: 0, paid_pence: 0, owed_pence: 0 }, history: [] };
  }

  const led = await familyLedger(db, ids, { schema: S });
  const live = led.transactions || [];
  const hist = led.history || [];

  // ── the rows behind the ledger rows ──────────────────────────────────────
  // GDPR: no eylog_ref (free bank text — reference_payments_eylog_ref_is_bank_text_pii),
  // no bill-payer names or emails. description/manual_notes are read to TRACE a
  // credit and are never returned.
  const { rows: invRows } = await db.query(`
    SELECT i.id, i.child_id, i.invoice_number, i.period_year, i.period_month, i.period_label,
           i.amount_pence, i.status, i.issued_on, i.due_on, i.credit_note_for_id,
           i.reissued_from_id, i.source, i.service_from, i.line_items,
           left(COALESCE(i.notes, ''), 160) AS note
      FROM ${S}.invoices i WHERE i.child_id = ANY($1::int[])`, [ids]);
  const { rows: payRows } = await db.query(`
    SELECT p.id, p.child_id, p.invoice_id, p.amount_pence, p.payment_method, p.source,
           p.paid_on, p.created_at, p.is_deposit, p.description, p.manual_notes, p.cash_reference
      FROM ${S}.payments p WHERE p.child_id = ANY($1::int[])`, [ids]);
  const { rows: allocRows } = await db.query(`
    SELECT a.id, a.payment_id, a.invoice_id, a.amount_pence, a.allocated_on, a.source
      FROM ${S}.payment_allocations a
     WHERE a.payment_id = ANY($1::int[]) OR a.invoice_id = ANY($2::int[])
     ORDER BY a.id`, [payRows.map(p => p.id), invRows.map(i => i.id)]);
  const { rows: kids } = await db.query(
    `SELECT id, COALESCE(NULLIF(btrim(preferred_name), ''), first_name) AS first_name
       FROM ${S}.children WHERE id = ANY($1::int[]) ORDER BY id`, [ids]);

  const invById = new Map(invRows.map(r => [Number(r.id), r]));
  const payById = new Map(payRows.map(r => [Number(r.id), r]));
  const invByNumber = new Map(invRows.filter(r => r.invoice_number)
    .map(r => [String(r.invoice_number).toUpperCase(), r]));
  const allocByPayment = new Map();
  for (const a of allocRows) {
    const k = Number(a.payment_id);
    if (!allocByPayment.has(k)) allocByPayment.set(k, []);
    allocByPayment.get(k).push(a);
  }
  // What each invoice has been credited (so "which bill is the real one this
  // month" can skip a bill that a credit note has already cancelled).
  const creditedOf = new Map();
  // b578 — the credit note that corrected a given original invoice, so a reissued
  // bill can say WHEN the family actually learned the real amount (see `replaces`
  // below) rather than the period's standing due day, which never moves.
  const cnByOriginal = new Map();
  for (const r of invRows) {
    if (!r.credit_note_for_id) continue;
    const t = Number(r.credit_note_for_id);
    creditedOf.set(t, (creditedOf.get(t) || 0) + Math.abs(int(r.amount_pence)));
    if (r.status === 'credit_note' && !cnByOriginal.has(t)) cnByOriginal.set(t, r);
  }
  const childName = new Map(kids.map(k => [Number(k.id), k.first_name || '']));

  // ── which month is an invoice in ─────────────────────────────────────────
  const invKeyCache = new Map();
  function bucketOfInvoice(invoiceId, seen) {
    const id = Number(invoiceId);
    if (!id) return null;
    if (invKeyCache.has(id)) return invKeyCache.get(id);
    const inv = invById.get(id);
    let key = null;
    if (inv) {
      if (String(inv.source || '') === 'opening-balance' || inv.status === 'brought_forward') {
        key = BF_KEY;
      } else if (inv.credit_note_for_id && !(seen || new Set()).has(id)) {
        // A credit note belongs to the month of the bill it credits.
        const s = new Set(seen || []); s.add(id);
        key = bucketOfInvoice(inv.credit_note_for_id, s);
      }
      if (!key) {
        const p = periodOfInvoice(inv);
        if (p && p.year && p.month) key = _monthKey(p.year, p.month);
      }
    }
    invKeyCache.set(id, key);
    return key;
  }

  /** The child a bill belongs to — a credit note's is the credited bill's child. */
  function invChildOf(invoiceId, seen) {
    const inv = invById.get(Number(invoiceId));
    if (!inv) return null;
    if (inv.credit_note_for_id && !(seen || new Set()).has(Number(invoiceId))) {
      const s = new Set(seen || []); s.add(Number(invoiceId));
      const up = invChildOf(inv.credit_note_for_id, s);
      if (up) return up;
    }
    return Number(inv.child_id) || null;
  }

  // ── the buckets ──────────────────────────────────────────────────────────
  const buckets = new Map();
  function bucket(key, childId) {
    const k = key === BF_KEY ? BF_KEY : `${key}:${childId}`;
    if (!buckets.has(k)) {
      buckets.set(k, {
        key: k, month_key: key === BF_KEY ? null : key, child_id: key === BF_KEY ? null : childId,
        charge_signed: 0, paid_signed: 0, hist_signed: 0, live_rows: 0,
        payments: [], charges: [], credits: [], notes: [],
      });
    }
    return buckets.get(k);
  }
  // Pre-create a bucket for every invoice so tracePeriod has the family's real
  // months to choose from before any payment is placed.
  for (const r of invRows) {
    if (['draft', 'written_off'].includes(String(r.status || ''))) continue;
    const k = bucketOfInvoice(r.id);
    if (k) bucket(k, invChildOf(r.id) || Number(r.child_id));
  }
  const monthKeys = new Set([...buckets.values()].filter(b => b.month_key).map(b => b.month_key));

  let creditOnAccountSigned = 0;          // signed: a credit on account is negative
  const onAccount = [];

  // ── distribute every ledger row ──────────────────────────────────────────
  const place = (row, preWren) => {
    const signed = int(row.amount_pence);
    const date = _iso(row.on_date);

    if (row.kind === 'invoice') {
      const inv = invById.get(Number(row.id)) || {};
      const key = bucketOfInvoice(row.id) || (date ? date.slice(0, 7) : null);
      if (!key) return;
      const b = bucket(key, invChildOf(row.id) || Number(row.child_id));
      b.charge_signed += signed;
      if (preWren) b.hist_signed += signed; else b.live_rows++;
      const isCN = row.credit_note || inv.status === 'credit_note' || signed < 0;
      const entry = {
        invoice_id: Number(row.id), invoice_number: inv.invoice_number || null,
        label: inv.period_label || row.label || '', amount_pence: signed,
        status: inv.status || row.status || null, date, pre_wren: !!preWren,
        source: inv.source || null, note: isCN ? (inv.note || '').split('\n')[0] || null : null,
        kind: String(inv.source || '') === 'opening-balance' || inv.status === 'brought_forward' ? 'brought-forward'
          : isCN ? 'credit-note'
          : /correction/i.test(String(inv.source || '')) ? 'correction'
          : inv.reissued_from_id ? 'reissue' : 'bill',
      };
      (isCN ? b.credits : b.charges).push(entry);
      return;
    }

    // ── a payment ──
    const pay = payById.get(Number(row.id)) || {};

    // A sibling's bill is the sibling's month, not the payer child's: one bank
    // transfer across twins must land £645 on one child's October and £512 on
    // the other's, not £1,157 on whichever child the payment row names.
    const allocs = (allocByPayment.get(Number(row.id)) || [])
      .map(a => ({ ...a, key: bucketOfInvoice(a.invoice_id), invoice_id: Number(a.invoice_id),
                   child_id: invChildOf(a.invoice_id) || Number(row.child_id) }))
      .filter(a => a.key);

    if (String(pay.source || '') === 'opening-balance' || row.opening_balance) {
      const amount = -signed;                              // positive = money in
      const liveAllocs = allocs.filter(a => a.key !== BF_KEY);
      const liveTotal = liveAllocs.reduce((s, a) => s + int(a.amount_pence), 0);
      const parts = [];
      if (liveAllocs.length && liveTotal > 0) {
        let placed = 0;
        liveAllocs.forEach((a, n) => {
          const share = n === liveAllocs.length - 1 && liveTotal >= amount
            ? amount - placed
            : Math.round((int(a.amount_pence) / liveTotal) * Math.min(amount, liveTotal));
          const take = Math.max(0, Math.min(share, amount - placed));
          if (take > 0) { parts.push({ key: a.key, pence: take, child_id: a.child_id }); placed += take; }
        });
        if (placed < amount) parts.push({ key: BF_KEY, pence: amount - placed, child_id: Number(row.child_id) });
      } else {
        parts.push({ key: BF_KEY, pence: amount, child_id: Number(row.child_id) });
      }
      for (const part of parts) {
        const b = bucket(part.key, part.child_id || Number(row.child_id));
        b.paid_signed += -part.pence;
        if (preWren) b.hist_signed += -part.pence; else b.live_rows++;
        b.payments.push({ payment_id: Number(row.id), date, how: howPaid(pay),
                          amount_pence: part.pence, pre_wren: !!preWren, kind: 'opening' });
      }
      return;
    }

    if (isCreditRow(pay)) {
      // A credit note held on account: it reduces the AMOUNT of the month it was
      // raised for, wherever the allocator has parked the money.
      const t = tracePeriod(pay, {
        invByNumber, bucketOfInvoice, buckets: new Map([...monthKeys].map(k => [k, true])),
        allocKey: allocs.length ? allocs[0].key : null, payDate: date,
      });
      const key = t.key || (date ? date.slice(0, 7) : null);
      if (!key) { creditOnAccountSigned += signed; onAccount.push({ payment_id: Number(row.id), date, how: 'Credit note', amount_pence: -signed, kind: 'credit' }); return; }
      const b = bucket(key, Number(row.child_id));
      b.charge_signed += signed;
      if (preWren) b.hist_signed += signed; else b.live_rows++;
      const sitsOn = allocs.length ? allocs[0] : null;   // where the money is parked today
      b.credits.push({
        invoice_id: null, payment_id: Number(row.id), invoice_number: null,
        label: 'Credit note held on account', amount_pence: signed, date,
        kind: 'credit-on-account', pre_wren: !!preWren,
        note: (pay.description || '').replace(/^Credit (on account|note on account)\s*[—-]\s*/i, '').slice(0, 160) || null,
        traced_by: t.why,
        allocated_to_invoice_id: sitsOn ? sitsOn.invoice_id : null,
        allocated_elsewhere: !!(sitsOn && sitsOn.key !== key),
      });
      if (sitsOn && sitsOn.key !== key) {
        b.notes.push(`This credit is still allocated to ${sitsOn.key === BF_KEY ? 'the EyLog brought-forward bill'
          : _monthLabel(Number(sitsOn.key.slice(0, 4)), Number(sitsOn.key.slice(5)))}'s bill — scripts/account-view-repoint.js can move it.`);
      }
      return;
    }

    // Real money. Split it across the bills it is allocated to, exactly — never
    // more and never less than the payment itself, whatever the allocation rows
    // happen to add up to.
    const amount = -signed;                       // positive = money in
    const parts = [];
    const allocTotal = allocs.reduce((s, a) => s + int(a.amount_pence), 0);
    if (allocs.length && allocTotal > 0) {
      let placed = 0;
      allocs.forEach((a, n) => {
        const share = n === allocs.length - 1 && allocTotal >= amount
          ? amount - placed
          : Math.round((int(a.amount_pence) / allocTotal) * Math.min(amount, allocTotal));
        const take = Math.max(0, Math.min(share, amount - placed));
        if (take > 0) { parts.push({ key: a.key, pence: take, invoice_id: a.invoice_id, child_id: a.child_id, source: a.source }); placed += take; }
      });
      if (placed < amount) {
        // Money on the account over and above its allocations.
        const k = pay.invoice_id ? bucketOfInvoice(pay.invoice_id) : null;
        if (k) parts.push({ key: k, pence: amount - placed, invoice_id: Number(pay.invoice_id), child_id: invChildOf(pay.invoice_id) });
        else parts.push({ key: null, pence: amount - placed });
      }
    } else if (pay.invoice_id && bucketOfInvoice(pay.invoice_id)) {
      parts.push({ key: bucketOfInvoice(pay.invoice_id), pence: amount, invoice_id: Number(pay.invoice_id), child_id: invChildOf(pay.invoice_id) });
    } else {
      parts.push({ key: null, pence: amount });
    }

    for (const part of parts) {
      if (!part.key) {
        if (!preWren) {
          creditOnAccountSigned += -part.pence;
          onAccount.push({ payment_id: Number(row.id), date, how: howPaid(pay),
                           amount_pence: part.pence, kind: part.pence < 0 ? 'refund' : 'credit' });
        }
        continue;
      }
      const b = bucket(part.key, part.child_id || Number(row.child_id));
      b.paid_signed += -part.pence;
      if (preWren) b.hist_signed += -part.pence; else b.live_rows++;
      b.payments.push({ payment_id: Number(row.id), date, how: howPaid(pay),
                        amount_pence: part.pence, pre_wren: !!preWren,
                        kind: part.pence < 0 ? 'refund' : 'payment',
                        invoice_id: part.invoice_id || null });
    }
  };

  for (const r of live) place(r, false);
  for (const r of hist) place(r, true);

  // ── turn the buckets into bills ──────────────────────────────────────────
  const today = _iso(new Date());
  const bills = [];
  for (const b of buckets.values()) {
    const owed = b.charge_signed + b.paid_signed - b.hist_signed;
    const amount = b.charge_signed;
    const paid = -b.paid_signed + b.hist_signed;
    const payments = b.payments.slice().sort((x, y) => String(x.date || '').localeCompare(String(y.date || '')));
    // When the history rows in a straddling month do NOT cancel, say so rather
    // than letting amount − paid disagree with what is owed.
    if (b.hist_signed) {
      payments.push({ payment_id: null, date: null, amount_pence: b.hist_signed,
                      how: b.hist_signed > 0 ? 'Carried into the Balance from EyLog' : 'Credit carried into the Balance from EyLog',
                      kind: 'carried', pre_wren: true });
    }
    // The month's real bill: the live, uncredited one with the latest date.
    const cands = b.charges.filter(c => c.kind !== 'credit-note' && c.amount_pence > 0);
    const uncredited = cands.filter(c => (creditedOf.get(c.invoice_id) || 0) < c.amount_pence);
    const prefer = (list) => list.filter(c => c.kind === 'bill' || c.kind === 'reissue' || c.kind === 'brought-forward');
    const pickFrom = prefer(uncredited).length ? prefer(uncredited)
      : uncredited.length ? uncredited
      : prefer(cands).length ? prefer(cands) : cands;
    const primary = pickFrom.slice().sort((x, y) =>
      String(x.date || '').localeCompare(String(y.date || '')) || (x.invoice_id - y.invoice_id)).pop() || null;
    const primaryInv = primary ? invById.get(primary.invoice_id) : null;
    let dueOn = primaryInv ? _iso(primaryInv.due_on) : null;
    let replaces = null;
    if (primaryInv && primaryInv.reissued_from_id) {
      const origId = Number(primaryInv.reissued_from_id);
      const orig = invById.get(origId);
      const cn = cnByOriginal.get(origId);
      const correctedOn = cn ? _iso(cn.issued_on) : null;
      if (correctedOn && (!dueOn || correctedOn > dueOn)) dueOn = correctedOn;
      if (orig) {
        replaces = {
          invoice_number: orig.invoice_number || null,
          issued_on: _iso(orig.issued_on),
          amount_pence: int(orig.amount_pence),
          corrected_on: correctedOn,
          // Review fix (10 Nov): the credit note's note is what staff typed for the
          // audit trail, not words for a family. Never on the bill.
          reason: null,
        };
      }
    }
    const anyOverdue = b.charges.some(c => c.status === 'overdue' && !c.pre_wren);
    // The day this month was first billed — the invoice line's date in the
    // transactions list, and the same for staff and for parents.
    const chargeDates = b.charges.filter(c => c.amount_pence > 0).map(c => c.date).filter(Boolean).sort();
    const chargedOn = chargeDates[0] || (b.month_key ? `${b.month_key}-01` : dueOn);

    let status, statusLabel;
    if (owed < 0) { status = 'credit'; statusLabel = 'In credit'; }
    else if (owed === 0) { status = 'paid'; statusLabel = 'Paid'; }
    else if (anyOverdue || (dueOn && dueOn < today)) { status = 'overdue'; statusLabel = 'Overdue'; }
    else if (paid > 0) { status = 'part'; statusLabel = 'Part paid'; }
    else { status = 'unpaid'; statusLabel = 'Unpaid'; }

    const isBf = b.key === BF_KEY;
    const bill = {
      key: b.key,
      month_key: b.month_key,
      child_id: b.child_id,
      child_first_name: b.child_id ? (childName.get(b.child_id) || '') : '',
      month_label: isBf
        ? `Balance from EyLog (to ${_bfDay(led)})`
        : _monthLabel(Number(b.month_key.slice(0, 4)), Number(b.month_key.slice(5))),
      brought_forward: isBf,
      pre_wren: !isBf && b.live_rows === 0,
      amount_pence: amount,
      paid_pence: paid,
      owed_pence: owed,
      status, status_label: statusLabel,
      due_on: dueOn,
      charged_on: chargedOn,
      invoice_id: primary ? primary.invoice_id : null,
      invoice_number: primary ? primary.invoice_number : null,
      replaces,
      payments,
      notes: b.notes,
    };
    if (isBf) {
      bill.bf_summary = owed < 0 ? { label: 'Credit from your EyLog account', amount_pence: -owed }
        : owed > 0 ? { label: 'Still owed from before Wren', amount_pence: owed }
        : null;
    }
    if (working) {
      bill.working = {
        charges: b.charges.slice().sort((x, y) => String(x.date || '').localeCompare(String(y.date || ''))),
        credits: b.credits.slice().sort((x, y) => String(x.date || '').localeCompare(String(y.date || ''))),
        hist_signed: b.hist_signed,
      };
    }
    bills.push(bill);
  }

  // Newest month first, brought-forward last; siblings grouped inside a month.
  bills.sort((a, b) => {
    if (a.brought_forward !== b.brought_forward) return a.brought_forward ? 1 : -1;
    if (a.month_key !== b.month_key) return String(b.month_key).localeCompare(String(a.month_key));
    return (a.child_id || 0) - (b.child_id || 0);
  });

  const liveBills = bills.filter(b => !b.pre_wren);
  const totals = {
    amount_pence: liveBills.reduce((s, b) => s + b.amount_pence, 0),
    paid_pence: liveBills.reduce((s, b) => s + b.paid_pence, 0),
    owed_pence: bills.reduce((s, b) => s + b.owed_pence, 0) - (-creditOnAccountSigned),
  };

  const cutoverIso = (led.opening || [])[0] ? _iso(led.opening[0].as_of) : null;

  return {
    child_ids: ids,
    children: kids,
    bills,
    transactions: buildTransactions(bills, onAccount, ids.length > 1),
    balance_pence: int(led.balance_pence),
    deposit_pence: int(led.deposit_pence),
    credit_on_account_pence: -creditOnAccountSigned,
    credit_on_account: onAccount,
    opening: led.opening || [],
    history: led.history || [],
    totals,
    eylog_cutover_iso: cutoverIso,
    eylog_divider_label: cutoverIso
      ? `Bills from EyLog (before ${new Date(cutoverIso + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })})`
      : 'Bills from EyLog',
  };
}

/** EyLog's last day — opening_balances.as_of is the first Wren day. */
function _bfDay(led) {
  const o = (led.opening || [])[0];
  if (!o || !o.as_of) return 'the move to Wren';
  const d = new Date(_iso(o.as_of) + 'T12:00:00');
  d.setDate(d.getDate() - 1);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function buildTransactions(bills, onAccount, many) {
  const rows = [];
  for (const b of bills) {
    if (b.pre_wren) continue;                     // reference only — the EyLog fold shows it
    // The child is only worth naming when siblings share the account.
    const who = many && b.child_first_name && !b.brought_forward ? ` · ${b.child_first_name}` : '';
    if (b.amount_pence || b.brought_forward) {
      rows.push({
        kind: b.brought_forward ? 'brought-forward' : 'invoice',
        date: b.charged_on, label: (b.brought_forward ? b.month_label : `Invoice — ${b.month_label}`) + who,
        amount_pence: b.amount_pence, bill_key: b.key, child_id: b.child_id,
      });
    }
    for (const p of b.payments) {
      if (!p.amount_pence) continue;
      rows.push({
        kind: p.kind === 'carried' ? 'carried' : p.kind === 'refund' ? 'refund' : 'payment',
        date: p.date || b.charged_on,
        label: `${p.kind === 'refund' ? 'Refund' : p.kind === 'carried' ? '' : 'Payment'}${p.kind === 'carried' ? '' : ' — '}${p.how}` + who,
        amount_pence: -p.amount_pence, bill_key: b.key, child_id: b.child_id,
      });
    }
  }
  for (const c of onAccount) {
    rows.push({ kind: c.kind === 'refund' ? 'refund' : 'credit-on-account', date: c.date,
      label: c.kind === 'refund' ? `Refund — ${c.how}` : `Credit on account — ${c.how}`,
      amount_pence: -c.amount_pence, bill_key: null, child_id: null });
  }
  rows.sort((a, b) => String(a.date || '').localeCompare(String(b.date || ''))
    || (a.kind === 'invoice' || a.kind === 'brought-forward' ? -1 : 1));
  let bal = 0;
  for (const r of rows) { bal += int(r.amount_pence); r.balance_pence = bal; }
  rows.reverse();                                  // newest first, like the ledger
  return rows;
}
/** The same answer for one child, resolving the family they share an account with. */
async function accountViewForChild(db, childId, { schema = 'ladn', working = false } = {}) {
  const ids = await familyChildIds(db, childId, { schema });
  return accountView(db, ids, { schema, working });
}

function visiblePayments(bill) {
  return (bill && bill.payments || []).filter(p => p.kind !== 'carried');
}
function visibleTransactions(view) {
  return ((view && view.transactions) || []).filter(t => t.kind !== 'carried');
}

module.exports = {
  accountView, accountViewForChild, isCreditRow, howPaid, tracePeriod,
  visiblePayments, visibleTransactions,
  BF_KEY, MONTH_NAMES,
};
