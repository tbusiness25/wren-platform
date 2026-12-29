'use strict';
const PR = require('../invoice-pricing');
const OUT = require('../invoice-outstanding');
const LED = require('../family-ledger');
const FO = require('../fees-overdue');
const FE = require('../funding-expected');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const gbp = (p) => {
  const n = Math.round(Number(p) || 0);
  return (n < 0 ? '-' : '') + '£' + (Math.abs(n) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
const londonYmd = (now) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(now || new Date());
const ymdOf = (v) => (v == null ? null : (v instanceof Date
  ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}` : String(v).slice(0, 10)));
const niceDate = (ymd) => (ymd ? new Date(ymdOf(ymd) + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');
const daysBetween = (a, b) => Math.round((new Date(ymdOf(b) + 'T12:00:00Z') - new Date(ymdOf(a) + 'T12:00:00Z')) / 86400000);
const monthLabel = (y, m) => `${MONTHS[m - 1]} ${y}`;

/** The cause rules live in the reply-drafts script (one place). Loaded lazily; a missing script means "unclear", never a guess. */
let _cause = null;
function causeRules() {
  if (_cause !== null) return _cause;
  try {
    // rc3 (1 Dec 2026): look before loading. The committed copy of this script (release and dev alike) has no
    // "only when run directly" guard: requiring it STARTS the reply-drafts job inside the server and ends the
    // process if that job fails. Only the newer copy, which guards its job and exports the rules, is safe to load.
    const file = require('path').join(__dirname, '../../../scripts/invoice-reply-drafts.js');
    const src = require('fs').readFileSync(file, 'utf8');
    if (!/require\.main\s*===\s*module/.test(src) || !/module\.exports\s*=\s*\{[^}]*\bclassifyCause\b/.test(src)) {
      console.error('[finance-ai] cause rules not loaded: scripts/invoice-reply-drafts.js is the older copy (it would run on load)');
      _cause = false;
    } else {
      _cause = require(file).classifyCause || false;
    }
  }
  catch (e) { console.error('[finance-ai] cause rules not loadable:', e.message); _cause = false; }
  return _cause;
}

/** The billing month people mean by "the bill" today: next month's from the 20th (bills go out around the 26th), else this month's. */
function defaultPeriod(now) {
  const [y, m, d] = londonYmd(now).split('-').map(Number);
  if (d >= 20) return m === 12 ? { year: y + 1, month: 1 } : { year: y, month: m + 1 };
  return { year: y, month: m };
}

// ── who ──────────────────────────────────────────────────────────────────────────────────────────
async function children(db, ids) {
  const list = (ids || []).map(Number).filter(Number.isInteger);
  if (!list.length) return [];
  const { rows } = await db.query(
    `SELECT id, COALESCE(NULLIF(btrim(preferred_name), ''), first_name) AS first, status, room,
            (NULLIF(btrim(tfc_payment_reference), '') IS NOT NULL) AS has_tfc_ref
       FROM children WHERE id = ANY($1::int[]) ORDER BY id`, [list]);
  return rows.map(r => ({ id: Number(r.id), first: r.first, status: r.status, room: r.room, has_tfc_ref: !!r.has_tfc_ref }));
}
const who = (kids) => kids.map(k => `${k.first} (child ${k.id})`).join(' and ');

async function findChild(db, { id, words = [] } = {}) {
  if (Number.isInteger(id)) {
    const [c] = await children(db, [id]);
    return c ? { child: c } : { none: true, asked: `child ${id}` };
  }
  const w = [...new Set(words.map(x => String(x).toLowerCase()).filter(x => x.length >= 2))].slice(0, 12);
  if (!w.length) return { none: true };
  const { rows } = await db.query(
    `SELECT id, COALESCE(NULLIF(btrim(preferred_name), ''), first_name) AS first, lower(last_name) AS last, status, room,
            (COALESCE(is_active, true) AND status = 'active') AS on_roll
       FROM children
      WHERE (lower(first_name) = ANY($1::text[]) OR lower(btrim(preferred_name)) = ANY($1::text[]))
        AND erased_at IS NULL
      ORDER BY (COALESCE(is_active, true) AND status = 'active') DESC, id DESC LIMIT 40`, [w]);
  if (!rows.length) return { none: true };
  let hit = rows;
  const bySurname = rows.filter(r => r.last && w.includes(r.last));
  if (bySurname.length) hit = bySurname;
  if (hit.length > 1 && hit.some(r => r.on_roll)) hit = hit.filter(r => r.on_roll);
  const pub = (r) => ({ id: Number(r.id), first: r.first, status: r.status, room: r.room });
  return hit.length === 1 ? { child: pub(hit[0]) } : { ambiguous: hit.slice(0, 8).map(pub) };
}

// ── funding gaps (the 30 Nov check) ──────────────────────────────────────────────────────────────
const ENTITLEMENT = { universal_3_4: 'universal 15 hours', working_parent: 'working-parent hours', two_year_old: '2-year-old funding' };

async function fundingGaps(db, { childIds = null, today = null } = {}) {
  const t = today || londonYmd();
  const ids = Array.isArray(childIds) ? childIds.map(Number).filter(Number.isInteger) : null;
  const kidOk = `COALESCE(c.is_demo, false) = false AND c.erased_at IS NULL AND COALESCE(c.is_active, true)
                 AND (c.leave_date IS NULL OR c.leave_date >= $1::date)`;
  const { rows: a } = await db.query(
    `SELECT d.id AS declaration_id, d.child_id, d.term_id, d.signed_at::date::text AS signed_on,
            t.name AS term_name, t.start_date::text AS term_start, t.end_date::text AS term_end, COALESCE(t.is_current, false) AS is_current,
            d.payload->'entitlement'->>'entitlement_type' AS entitlement,
            d.payload->'entitlement'->>'hours_here' AS hours_here,
            d.payload->'entitlement'->>'stretched' AS taken,
            c.date_of_birth::text AS dob
       FROM funding_declarations d
       JOIN funding_terms t ON t.id = d.term_id
       JOIN children c ON c.id = d.child_id
      WHERE d.status = 'signed' AND d.signed_at IS NOT NULL
        AND t.end_date >= $1::date AND NOT COALESCE(t.is_archived, false)
        AND ${kidOk}
        AND ($2::int[] IS NULL OR d.child_id = ANY($2::int[]))
        AND NOT EXISTS (
              SELECT 1 FROM child_funding cf JOIN funding_terms t2 ON t2.id = cf.term_id
               WHERE cf.child_id = d.child_id AND COALESCE(cf.funding_type, 'none') <> 'none'
                 AND t2.start_date <= t.end_date AND t2.end_date >= t.start_date)
      ORDER BY d.signed_at`, [t, ids]);
  const { rows: b } = await db.query(
    `SELECT DISTINCT ON (cf.child_id) cf.id AS funding_id, cf.child_id, cf.term_id, cf.funding_type,
            COALESCE(cf.declaration_signed, false) AS ticked_on_paper,
            t.name AS term_name, t.start_date::text AS term_start, t.end_date::text AS term_end
       FROM child_funding cf
       JOIN funding_terms t ON t.id = cf.term_id
       JOIN children c ON c.id = cf.child_id
      WHERE COALESCE(cf.funding_type, 'none') <> 'none'
        AND t.end_date >= $1::date AND NOT COALESCE(t.is_archived, false)
        AND (COALESCE(t.is_current, false) OR t.start_date > $1::date)
        AND ${kidOk} AND c.status = 'active'
        AND ($2::int[] IS NULL OR cf.child_id = ANY($2::int[]))
        AND NOT EXISTS (
              SELECT 1 FROM funding_declarations d JOIN funding_terms t2 ON t2.id = d.term_id
               WHERE d.child_id = cf.child_id AND d.status = 'signed' AND d.signed_at IS NOT NULL
                 AND t2.start_date <= t.end_date AND t2.end_date >= t.start_date)
      ORDER BY cf.child_id, COALESCE(t.is_current, false) DESC, t.start_date`, [t, ids]);
  const kids = await children(db, [...a, ...b].map(r => r.child_id));
  const first = new Map(kids.map(k => [k.id, k.first]));
  return {
    today: t,
    declared_no_row: a.map(r => ({
      child_id: Number(r.child_id), first: first.get(Number(r.child_id)) || 'child', declaration_id: Number(r.declaration_id),
      term_id: Number(r.term_id), term_name: r.term_name, term_start: r.term_start, term_end: r.term_end, is_current_term: !!r.is_current,
      signed_on: r.signed_on, entitlement: r.entitlement || null, entitlement_label: ENTITLEMENT[r.entitlement] || r.entitlement || 'not stated',
      hours_here: Number(r.hours_here) > 0 ? Number(r.hours_here) : null, taken: r.taken || null, dob: r.dob,
    })),
    row_no_declaration: b.map(r => ({
      child_id: Number(r.child_id), first: first.get(Number(r.child_id)) || 'child', funding_id: Number(r.funding_id),
      term_id: Number(r.term_id), term_name: r.term_name, funding_type: r.funding_type, ticked_on_paper: !!r.ticked_on_paper,
    })),
  };
}

/** The funding record a declaration describes (type by the child's age at the term's start; stretched hours × 38/52, as every imported row is held). */
function rowFromDeclaration(g) {
  const hours = Number(g.hours_here) || (g.entitlement === 'universal_3_4' ? 15 : null);
  if (!hours || !g.entitlement) return null;
  const ageYears = g.dob ? daysBetween(g.dob, g.term_start) / 365.25 : null;
  let type;
  if (g.entitlement === 'universal_3_4') type = 'universal';
  else if (g.entitlement === 'two_year_old') type = 'two_year';
  else if (g.entitlement === 'working_parent') {
    if (ageYears == null) return null;
    type = ageYears < 2 ? 'under_2' : ageYears < 3 ? '2yr_working' : 'extended';
  } else return null;
  const stretched = /stretch/i.test(String(g.taken || ''));
  const week = stretched ? Math.round(hours * 38 / 52 * 100) / 100 : hours;
  return { funding_type: type, stretched, declared_hours: hours, hours_week: week };
}

/**
 * What the child's bill for a month would be if the declared funding were on file. Inserts the record inside a
 * transaction and ALWAYS rolls it back; returns null when it cannot be worked out (term not current, no hours
 * on the declaration, the child cannot be priced).
 * @returns {Promise<null|{with_funding_pence:number, funding_deduction_pence:number, assumed:object}>}
 */
async function whatIfFunded(pool, gap, { year, month, invoiceId = null }) {
  if (!gap || !gap.is_current_term || typeof pool.connect !== 'function') return null;   // the engine reads the CURRENT term's record only
  const row = rowFromDeclaration(gap);
  if (!row) return null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO child_funding (child_id, term_id, funding_type, stretched_funding, universal_hours_week, extended_hours_week, funded_hours_week, source)
       VALUES ($1,$2,$3,$4,$5,0,$5,'b674-what-if')`, [gap.child_id, gap.term_id, row.funding_type, row.stretched, row.hours_week]);
    const p = await PR.priceChildMonth(client, { childId: gap.child_id, year, month, fromInvoiceId: invoiceId, carryCreditsFromInvoiceId: invoiceId });
    if (!p) return null;
    return { with_funding_pence: p.amount_pence, funding_deduction_pence: p.funding_deduction_pence, assumed: row };
  } catch (e) {
    console.error('[finance-ai] what-if failed for child', gap.child_id, '-', e.message);
    return null;
  } finally {
    try { await client.query('ROLLBACK'); } catch (_) { /* the connection is dropped below */ }
    client.release();
  }
}

// ── one family's money for one month ─────────────────────────────────────────────────────────────
/**
 * Everything about a family's bill for a month: billed, should be (the engine, today), paid, left, the whole
 * account balance, and the CAUSE with what to do. `line` is the one sentence with every figure in it.
 */
async function familyMoney(db, childId, { year, month, now = null } = {}) {
  const per = (year && month) ? { year: Number(year), month: Number(month) } : defaultPeriod(now);
  const label = monthLabel(per.year, per.month);
  // the family as the parents' app sees it (one login) AND as billing sees it (one billing email): siblings count once
  const ids = [...new Set([...(await LED.familyChildIds(db, Number(childId))), ...(await OUT.familyChildIds(db, Number(childId)))].map(Number))].sort((a, b) => a - b);
  const kids = await children(db, ids);
  const firstOf = new Map(kids.map(k => [k.id, k.first]));

  const { rows: inv } = await db.query(
    `SELECT i.id, i.child_id, i.invoice_number, i.status, i.amount_pence, i.line_items, i.reissued_from_id,
            i.issued_on, i.due_on, i.period_label, i.period_year, i.period_month, i.sent_at, i.eylog_ref,
            COALESCE(i.funding_reduction_pence, i.funding_deduction_pence, 0)::int AS fund,
            COALESCE((SELECT SUM(cn.amount_pence) FROM invoices cn WHERE cn.credit_note_for_id = i.id AND cn.status = 'credit_note'), 0)::int AS cn,
            (COALESCE((SELECT SUM(a.amount_pence) FROM payment_allocations a WHERE a.invoice_id = i.id), 0)
             + COALESCE((SELECT SUM(p.amount_pence) FROM payments p WHERE p.invoice_id = i.id AND p.status = 'succeeded'
                          AND NOT EXISTS (SELECT 1 FROM payment_allocations a2 WHERE a2.payment_id = p.id)), 0))::int AS paid,
            (${OUT.outstandingSql('i', 'ladn').replace(/ladn\./g, '')})::int AS owed
       FROM invoices i
      WHERE i.child_id = ANY($1::int[]) AND i.period_year = $2 AND i.period_month = $3
        AND i.credit_note_for_id IS NULL AND i.eylog_ref IS NULL
        AND i.status NOT IN ('credit_note','written_off','draft','brought_forward')
        AND NOT EXISTS (SELECT 1 FROM invoices r WHERE r.reissued_from_id = i.id AND r.status <> 'written_off')
      ORDER BY i.id`, [ids, per.year, per.month]);

  const bills = [], sig = [];
  for (const i of inv) {
    const billed = Number(i.amount_pence) || 0, paid = Number(i.paid) || 0, left = Math.max(Number(i.owed) || 0, 0);
    let should = null, why = '', note = '';
    try {
      const nowP = await PR.priceInvoiceToday(db, i);
      if (!nowP) note = 'the engine cannot price this child for this month (left, not started, or no booking)';
      else if (Number(nowP.amount_pence) === 0 && billed > 0) note = 'the engine prices this at £0.00, which usually means no booking pattern is set';
      else {
        should = Number(nowP.amount_pence);
        if (should !== billed) why = (PR.changeReason(Array.isArray(i.line_items) ? i.line_items : [], nowP.line_items) || {}).reason || '';
      }
    } catch (e) { note = `the engine failed (${String(e.message).slice(0, 60)})`; }
    bills.push({
      invoice_id: Number(i.id), invoice_number: i.invoice_number || `#${i.id}`, child_id: Number(i.child_id), first: firstOf.get(Number(i.child_id)) || 'child',
      status: i.status, billed_pence: billed, should_pence: should, why, note, paid_pence: paid, left_pence: left,
      credit_notes_pence: Number(i.cn) || 0, funding_deduction_pence: Number(i.fund) || 0,
      due_on: ymdOf(i.due_on), emailed: !!i.sent_at, reissued: !!i.reissued_from_id,
    });
    sig.push({ billed, should, why, reissued: !!i.reissued_from_id, origPence: null, paid, left, dueOn: ymdOf(i.due_on) });
  }

  const led = await LED.familyLedger(db, ids);
  const balance = Number(led.balance_pence) || 0;
  const opening = led.opening || [];
  const openingTotal = opening.reduce((s, o) => s + Number(o.balance_pence || 0), 0);
  const one = async (sql, params, dflt) => { try { const { rows } = await db.query(sql, params); return rows[0] || dflt; } catch (_) { return dflt; } };
  const pend = await one(
    `SELECT count(*)::int AS n, COALESCE(SUM(l.amount_pence), 0)::bigint AS s FROM reconciliation_matches m
       JOIN bank_statement_lines l ON l.id = m.bank_line_id LEFT JOIN invoices i ON i.id = m.invoice_id
      WHERE m.status = 'pending' AND i.child_id = ANY($1::int[])`, [ids], { n: 0, s: 0 });
  const dd = await one(`SELECT count(*) FILTER (WHERE status = 'active')::int AS active FROM gocardless_mandates WHERE child_id = ANY($1::int[])`, [ids], { active: 0 });
  const tfcPaid = await one(
    `SELECT count(*)::int AS n FROM payments WHERE child_id = ANY($1::int[]) AND status = 'succeeded'
        AND payment_method ~* 'tax.?free|tfc' AND COALESCE(paid_on, created_at::date) > CURRENT_DATE - 120`, [ids], { n: 0 });
  const usesTfc = Number(tfcPaid.n) > 0;
  const tfcRefMissing = usesTfc && kids.some(k => inv.some(i => Number(i.child_id) === k.id) && !k.has_tfc_ref);

  const monthLeft = bills.reduce((s, b) => s + b.left_pence, 0);
  const billed = bills.reduce((s, b) => s + b.billed_pence, 0);
  const paid = bills.reduce((s, b) => s + b.paid_pence, 0);
  const shouldKnown = bills.length > 0 && bills.every(b => b.should_pence != null);
  const should = shouldKnown ? bills.reduce((s, b) => s + b.should_pence, 0) : null;

  // the cause rules (the reply-drafts script's, unchanged), then the one thing they cannot see: a signed
  // declaration with no funding record prices "correctly" against the records and is still a wrong bill.
  let cause;
  const rules = causeRules();
  if (!bills.length) cause = { cause: 'unclear', fault: 'unknown', todo: `no live ${label} bill found for this family`, checks: ['which invoice'] };
  else if (rules) cause = rules({ invoices: sig, balance, openingTotal, openingCount: opening.length, pendingN: Number(pend.n) || 0,
    ddActive: Number(dd.active) > 0, claimsPaid: null, method: usesTfc ? 'tax_free_childcare' : 'unknown', tfcRefMissing, today: londonYmd(now) });
  else cause = { cause: 'unclear', fault: 'unknown', todo: 'the cause rules could not be loaded; look at this account by hand', checks: ['cause'] };

  if (cause && cause.todo) cause.todo = String(cause.todo).replace(/\.?\s*Explain the breakdown kindly\.?/i, '').replace(/; confirm the match in Reconcile, reassure the parent/i, '; confirm the match in Reconcile').replace(/£(\d{4,})(\.\d\d)?/g, (_, a, b) => '£' + Number(a).toLocaleString('en-GB') + (b || ''));
  // every bill the family still has open, whatever month: what the balance is made of
  let open = [];
  try { open = (await OUT.familyOpenInvoices(db, ids)).map(o => ({ invoice_id: Number(o.id), invoice_number: o.invoice_number || `#${o.id}`, child_id: Number(o.child_id),
    period_label: o.period_label || null, left_pence: Number(o.outstanding_pence) })); } catch (_) { /* the balance still stands */ }

  const gaps = await fundingGaps(db, { childIds: ids, today: londonYmd(now) });
  const funding = [];
  for (const g of gaps.declared_no_row) {
    const bill = bills.find(b => b.child_id === g.child_id);
    const inTerm = `${per.year}-${String(per.month).padStart(2, '0')}-01` >= g.term_start.slice(0, 8) + '01' && `${per.year}-${String(per.month).padStart(2, '0')}-01` <= g.term_end;
    let wi = null;
    if (bill && inTerm) wi = await whatIfFunded(db, g, { year: per.year, month: per.month, invoiceId: bill.invoice_id });
    funding.push({ ...g, dob: undefined, bill_invoice_id: bill ? bill.invoice_id : null, what_if: wi });
  }
  if (funding.length) {
    const bits = funding.map(f => {
      const base = `${f.first} (child ${f.child_id}): a ${f.hours_here ? f.hours_here + '-hour ' : ''}${f.entitlement_label} declaration was signed on ${niceDate(f.signed_on)} for ${f.term_name || 'term ' + f.term_id}, but no funding record was ever entered`;
      const bill = bills.find(b => b.child_id === f.child_id);
      if (bill && f.what_if) return `${base}, so the ${label} bill of ${gbp(bill.billed_pence)} has no funding on it. With the funding entered it prices at ${gbp(f.what_if.with_funding_pence)} (a difference of ${gbp(bill.billed_pence - f.what_if.with_funding_pence)}; worked out by the invoice engine in a test that saved nothing)`;
      return bill ? `${base}, so the ${label} bill of ${gbp(bill.billed_pence)} has no funding on it` : base;
    });
    cause = { cause: 'nursery mistake', fault: 'nursery', checks: cause.checks || [],
      todo: `${bits.join('; ')}. Enter the funding on the child's Funding tab, then re-issue the bill (your call: it changes what the family owes)` };
  }

  const balText = balance > 0 ? `${gbp(balance)} owed` : balance < 0 ? `${gbp(-balance)} in credit` : 'nothing owed (£0.00)';
  const line = bills.length
    ? `${who(kids)}, ${label}: billed ${gbp(billed)}, should be ${should == null ? 'not known (the engine could not price it)' : gbp(should)}, paid ${gbp(paid)}, left to pay on this bill ${gbp(monthLeft)}; whole account ${balText}. Cause: ${cause.cause}. ${cause.todo}.`
    : `${who(kids)}: no live ${label} bill. Whole account ${balText}.`;

  return {
    family: kids.map(k => ({ id: k.id, first: k.first })), period: { ...per, label }, bills,
    totals: { billed_pence: billed, should_pence: should, paid_pence: paid, month_left_pence: monthLeft, balance_pence: balance },
    pending_bank: { count: Number(pend.n) || 0, pence: Number(pend.s) || 0 }, direct_debit_active: Number(dd.active) > 0,
    opening_balance_pence: opening.length ? openingTotal : null,
    open_invoices: open,
    funding_gaps: funding, cause, line,
  };
}

// ── which bills are wrong ────────────────────────────────────────────────────────────────────────
/**
 * Bills that no longer match what the engine says (the b535 scan), plus bills raised without funding for a child
 * whose family signed a declaration (the scan cannot see those: the records agree with the bill).
 */
async function wrongBills(db, { year, month, now = null } = {}) {
  const per = (year && month) ? { year: Number(year), month: Number(month) } : defaultPeriod(now);
  const key = PR.monthKey(per.year, per.month);
  const scan = await PR.staleScan(db, { from: key, to: key });
  const kids = await children(db, scan.invoices.map(r => r.child_id));
  const first = new Map(kids.map(k => [k.id, k.first]));
  const stale = scan.invoices.map(r => ({
    invoice_id: r.invoice_id, invoice_number: r.invoice_number, child_id: r.child_id, first: first.get(Number(r.child_id)) || 'child',
    billed_pence: r.old_pence, should_pence: r.new_pence, diff_pence: r.diff_pence, reason: r.reason,
    emailed: r.seen_by_family, paid: r.paid, would_zero: r.would_zero, fix: r.action,   // regenerate | reissue | carry | check (two bills in one month)
    other_bills: r.other_bills || [],
  }));
  const gaps = await fundingGaps(db, { today: londonYmd(now) });
  const unfunded = [];
  for (const g of gaps.declared_no_row) {
    const { rows: [bill] } = await db.query(
      `SELECT i.id, i.invoice_number, i.amount_pence FROM invoices i
        WHERE i.child_id = $1 AND i.period_year = $2 AND i.period_month = $3 AND i.credit_note_for_id IS NULL AND i.eylog_ref IS NULL
          AND i.status NOT IN ('credit_note','written_off','draft','brought_forward')
          AND NOT EXISTS (SELECT 1 FROM invoices r WHERE r.reissued_from_id = i.id AND r.status <> 'written_off')
        ORDER BY i.id DESC LIMIT 1`, [g.child_id, per.year, per.month]);
    if (!bill) continue;
    const wi = await whatIfFunded(db, g, { year: per.year, month: per.month, invoiceId: bill.id });
    unfunded.push({ invoice_id: Number(bill.id), invoice_number: bill.invoice_number, child_id: g.child_id, first: g.first,
      billed_pence: Number(bill.amount_pence), with_funding_pence: wi ? wi.with_funding_pence : null, signed_on: g.signed_on,
      hours_here: g.hours_here, entitlement_label: g.entitlement_label });
  }
  return { period: { ...per, label: monthLabel(per.year, per.month) }, scanned: scan.scanned, priced: scan.priced, unpriceable: scan.unpriceable,
    failed: scan.failed, stale, total_diff_pence: scan.total_diff_pence, unfunded };
}

// ── who hasn't paid ──────────────────────────────────────────────────────────────────────────────
/**
 * Every family with a bill past its due date and a balance still owed, oldest first. The amount is the family's
 * statement balance (fees-overdue's rule: siblings once, deposits and credit counted). A family whose Direct
 * Debit is about to collect is listed apart (`waiting_dd`), never as someone to chase.
 */
async function unpaid(db, { minDays = 0, now = null } = {}) {
  const today = londonYmd(now);
  const { rows: kidsRows } = await db.query(
    `SELECT c.id, lower(btrim(c.primary_contact_email)) AS family_key FROM children c
      WHERE COALESCE(c.is_demo, false) = false AND EXISTS (
            SELECT 1 FROM invoices i WHERE i.child_id = c.id AND i.status IN ('sent','overdue') AND i.credit_note_for_id IS NULL
               AND COALESCE(i.due_on, i.issued_on) < $1::date)
      ORDER BY c.id`, [today]);
  const seen = new Set(), heads = [];
  for (const k of kidsRows) { const key = k.family_key || 'child:' + k.id; if (!seen.has(key)) { seen.add(key); heads.push(Number(k.id)); } }
  const families = [], waiting = [];
  for (const head of heads) {
    const ids = await OUT.familyChildIds(db, head);
    const invs = (await FO.overdueInvoices(db, ids, { on: today })).filter(i => ymdOf(i.due_on || i.issued_on) < today);
    if (!invs.length) continue;
    let balance;
    try { balance = await OUT.familyBalance(db, head); } catch (_) { balance = invs.reduce((s, i) => s + Number(i.outstanding_pence), 0); }
    if (!(balance > 0)) continue;
    const oldest = ymdOf(invs[0].due_on || invs[0].issued_on);
    const days = daysBetween(oldest, today);
    const kids = await children(db, ids);
    const row = { child_ids: ids, firsts: kids.map(k => k.first), who: who(kids), balance_pence: balance, oldest_due_on: oldest, days_overdue: days,
      invoices: invs.map(i => ({ invoice_id: Number(i.id), invoice_number: i.invoice_number, left_pence: Number(i.outstanding_pence), due_on: ymdOf(i.due_on || i.issued_on) })) };
    const hold = await FO.directDebitHold(db, ids, invs, {});
    if (hold) { waiting.push({ ...row, hold }); continue; }
    if (days >= minDays) families.push(row);
  }
  families.sort((x, y) => y.days_overdue - x.days_overdue || y.balance_pence - x.balance_pence);
  return { today, min_days: minDays, families, total_pence: families.reduce((s, f) => s + f.balance_pence, 0), waiting_dd: waiting };
}

// ── this term's headcount ────────────────────────────────────────────────────────────────────────
const TYPE_LABEL = { universal: '3 and 4 year olds, universal 15', extended: '3 and 4 year olds, working parents', two_year: '2 year olds (disadvantaged)',
  '2yr_working': '2 year olds, working parents', '2yr_working_parents': '2 year olds, working parents', '2yr_disadvantaged': '2 year olds (disadvantaged)',
  under_2: 'under 2s, working parents', '3yr_extended': '3 and 4 year olds, working parents' };

async function termHeadcount(db, term, today) {
  const { rows } = await db.query(
    `SELECT cf.child_id, cf.funding_type, cf.stretched_funding, cf.funded_hours_week, cf.total_hours_week
       FROM child_funding cf JOIN children c ON c.id = cf.child_id
      WHERE cf.term_id = $1 AND COALESCE(cf.funding_type, 'none') <> 'none'
        AND COALESCE(c.is_demo, false) = false AND c.erased_at IS NULL
        AND (c.leave_date IS NULL OR c.leave_date >= GREATEST($2::date, $3::date))
        AND COALESCE(c.start_date, c.created_at::date) <= $4::date`, [term.id, today, ymdOf(term.start_date), ymdOf(term.end_date)]);
  const byType = {};
  let hours = 0;
  for (const r of rows) {
    const h = FE.hoursPerWeek(r).hours;
    const t = byType[r.funding_type] || (byType[r.funding_type] = { type: r.funding_type, label: TYPE_LABEL[r.funding_type] || r.funding_type, children: 0, hours_week: 0 });
    t.children++; t.hours_week += h; hours += h;
  }
  const hd = ymdOf(term.funding_eligible_date);
  return { term_id: Number(term.id), name: term.name, start: ymdOf(term.start_date), end: ymdOf(term.end_date), is_current: !!term.is_current,
    headcount_date: hd, days_to_headcount: hd ? daysBetween(today, hd) : null,
    children: rows.length, hours_week: Math.round(hours * 100) / 100, by_type: Object.values(byType).sort((x, y) => y.children - x.children) };
}

/** Funded children and term-time hours a week for the current term and the next one, with the headcount dates and the gaps. */
async function headcount(db, { now = null } = {}) {
  const today = londonYmd(now);
  const { rows: terms } = await db.query(
    `SELECT * FROM funding_terms WHERE NOT COALESCE(is_archived, false) AND end_date >= $1::date
        AND (COALESCE(is_current, false) OR start_date > $1::date)
      ORDER BY COALESCE(is_current, false) DESC, start_date LIMIT 2`, [today]);
  const out = [];
  for (const t of terms) out.push(await termHeadcount(db, t, today));
  const gaps = await fundingGaps(db, { today });
  return { today, terms: out, declared_no_row: gaps.declared_no_row.length, row_no_declaration: gaps.row_no_declaration.length,
    gap_child_ids: { declared_no_row: gaps.declared_no_row.map(g => g.child_id), row_no_declaration: gaps.row_no_declaration.map(g => g.child_id) } };
}

// ── Tax-Free Childcare mismatches ────────────────────────────────────────────────────────────────
/**
 * Two kinds: a child whose family has paid by Tax-Free Childcare in the last 120 days with no TFC reference on
 * the child's record (the next payment cannot be matched by reference), and an unpaid bill that carries a TFC
 * reference different from the one on the child's record.
 */
async function tfcMismatches(db) {
  const { rows: a } = await db.query(
    `SELECT c.id AS child_id, count(p.id)::int AS payments, COALESCE(SUM(p.amount_pence), 0)::bigint AS pence, max(COALESCE(p.paid_on, p.created_at::date))::text AS last_on
       FROM payments p JOIN children c ON c.id = p.child_id
      WHERE p.status = 'succeeded' AND p.payment_method ~* 'tax.?free|tfc'
        AND COALESCE(p.paid_on, p.created_at::date) > CURRENT_DATE - 120
        AND COALESCE(c.is_demo, false) = false AND c.status = 'active'
        AND NULLIF(btrim(c.tfc_payment_reference), '') IS NULL
      GROUP BY c.id ORDER BY c.id`);
  const { rows: b } = await db.query(
    `SELECT i.id AS invoice_id, i.invoice_number, i.child_id, GREATEST(${OUT.outstandingSql('i', 'ladn').replace(/ladn\./g, '')}, 0)::int AS left_pence
       FROM invoices i JOIN children c ON c.id = i.child_id
      WHERE i.status IN ('sent','overdue') AND i.credit_note_for_id IS NULL AND COALESCE(c.is_demo, false) = false
        AND NULLIF(btrim(i.tfc_reference), '') IS NOT NULL AND NULLIF(btrim(c.tfc_payment_reference), '') IS NOT NULL
        AND upper(regexp_replace(i.tfc_reference, '\\s', '', 'g')) <> upper(regexp_replace(c.tfc_payment_reference, '\\s', '', 'g'))
      ORDER BY i.id`);
  const kids = await children(db, [...a, ...b].map(r => r.child_id));
  const first = new Map(kids.map(k => [k.id, k.first]));
  return {
    no_reference: a.map(r => ({ child_id: Number(r.child_id), first: first.get(Number(r.child_id)) || 'child', payments: r.payments, pence: Number(r.pence), last_on: r.last_on })),
    reference_differs: b.filter(r => Number(r.left_pence) > 0).map(r => ({ child_id: Number(r.child_id), first: first.get(Number(r.child_id)) || 'child',
      invoice_id: Number(r.invoice_id), invoice_number: r.invoice_number, left_pence: Number(r.left_pence) })),
  };
}

module.exports = {
  gbp, londonYmd, ymdOf, niceDate, daysBetween, monthLabel, defaultPeriod, MONTHS,
  children, findChild, who, fundingGaps, rowFromDeclaration, whatIfFunded,
  familyMoney, wrongBills, unpaid, headcount, tfcMismatches,
};
