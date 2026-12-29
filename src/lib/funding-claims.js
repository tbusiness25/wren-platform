'use strict';

const FE = require('./funding-expected');
const { ageBand } = require('./funding-rate');

const TERM_WEEKS = 38, YEAR_WEEKS = 52, DAY_HOURS = 10;
const EALING_RE = /\bEALING\b/i;
const EALING_WINDOW_DAYS = 10;            // the same window auto-allocate uses (src/lib/auto-allocate.js)
const SHORT_PCT = 5;

// The website's fees and funding calculator, read from example-nursery.co.uk/index.html
// (const fcFees) on 9 Dec 2026. rate = pounds per PAID hour, funded = funded hours a week
// (already stretched over 52 weeks), gap = consumables per FUNDED hour.
const WEBSITE_CALCULATOR = {
  read_on: '2026-12-09',
  source: 'example-nursery.co.uk → Fees → calculator (index.html, const fcFees)',
  fees: {
    'u2-funded': { label: 'Under 2, funded', rate: 10.50, funded: 21.92, gap: 0 },
    '2y-15':     { label: '2-year-old, 15 hours', rate: 9.70, funded: 10.96, gap: 0.54 },
    '2y-funded': { label: '2-year-old, 30 hours', rate: 9.70, funded: 21.92, gap: 0.54 },
    '3y-15':     { label: '3–4, 15 hours', rate: 8.90, funded: 10.96, gap: 2.96 },
    '3y-30':     { label: '3–4, 30 hours', rate: 8.90, funded: 21.92, gap: 2.96 },
  },
};
// Older rows spell the types differently ('3yr_extended', '2yr_working_parents'): same meaning.
const TYPE_ALIAS = { '2yr_working_parents': '2yr_working', '3yr_extended': 'extended', '3yr_universal': 'universal' };
const canon = (t) => TYPE_ALIAS[t] || t;
const CALC_KEY = { under_2: 'u2-funded', '2yr_working': '2y-funded', '2yr_disadvantaged': '2y-15', two_year: '2y-funded', extended: '3y-30', universal: '3y-15' };
const ENTITLEMENT = { under_2: 30, '2yr_working': 30, two_year: 30, '2yr_disadvantaged': 15, extended: 30, universal: 15 };
const TYPE_LABEL = {
  under_2: '9 months to 2 years (working parents)', '2yr_working': '2-year-old (working parents)',
  '2yr_disadvantaged': '2-year-old (15 hours)', two_year: '2-year-old', extended: '3–4, 30 hours (working parents)',
  universal: '3–4, 15 hours (universal)', none: 'Not funded',
};
const GROUPS = [
  { key: 'under_2', label: '9 months to 2 years' },
  { key: 'two', label: '2-year-olds' },
  { key: 'three_four_15', label: '3 and 4, 15 hours (universal)' },
  { key: 'three_four_30', label: '3 and 4, 30 hours (working parents)' },
  { key: 'other', label: 'Other' },
];
const GROUP_LABEL = Object.fromEntries(GROUPS.map((g) => [g.key, g.label]));

const int = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pad = (n) => String(n).padStart(2, '0');
const ymd = FE.toYmd;
const ymOf = (y, m) => `${y}-${pad(m)}`;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthLabel = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const nice = (d) => (d ? `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1].slice(0, 3)} ${d.slice(0, 4)}` : '');
const daysBetween = (a, b) => Math.round((new Date(a + 'T00:00:00Z') - new Date(b + 'T00:00:00Z')) / 86400000);
const todayYmd = (t) => ymd(t instanceof Date ? t : new Date(t || Date.now()));

function capFor(entitlementHours, daysPerWeek) {
  const termTime = Math.min(int(entitlementHours), int(daysPerWeek) * DAY_HOURS);
  return { term_time: termTime, stretched: Math.floor(termTime * TERM_WEEKS / YEAR_WEEKS * 100 + 1e-6) / 100 };
}

/** What the website calculator charges for a month. `fundedWeek` lets the caller apply the day cap. */
function calculatorMonth(key, daysPerWeek, fundedWeek) {
  const d = WEBSITE_CALCULATOR.fees[key];
  if (!d || !daysPerWeek) return null;
  const totalHrs = daysPerWeek * DAY_HOURS;
  const websiteFunded = Math.min(d.funded, totalHrs);            // the calculator's own line
  const funded = fundedWeek == null ? websiteFunded : Math.min(fundedWeek, totalHrs);
  const weeklyFee = (totalHrs - funded) * d.rate;
  const weeklyGap = funded * d.gap;
  return {
    key, label: d.label, rate_pence: Math.round(d.rate * 100), gap_pence_per_hour: Math.round(d.gap * 100),
    funded_week: r2(funded), website_funded_week: r2(websiteFunded),
    monthly_fee_pence: Math.round(weeklyFee * 100 * YEAR_WEEKS / 12),
    monthly_consumables_pence: Math.round(weeklyGap * 100 * YEAR_WEEKS / 12),
    monthly_total_pence: Math.round((weeklyFee + weeklyGap) * 100 * YEAR_WEEKS / 12),
  };
}

// ── invoice lines ───────────────────────────────────────────────────────────
// The same reading of a line as src/lib/invoice-working-steps.js (kindOf).
function lineKind(li) {
  const c = li.category || li.statutory_category || '';
  if ((c === 'funded_entitlement_hours' || li.is_deduction) && (li.unit_label || 'hours') === 'hours') return 'funded';
  if (li.is_credit || c === 'account_credit') return 'credit';
  if (c === 'food') return 'consumables';
  if (c === 'discount' || li.is_discount) return 'discount';
  if (li.is_extra_session || c === 'additional_paid_hours') return 'extra';
  if (c === 'additional_private_paid_hours') return 'childcare';
  return 'other';
}
function readInvoices(invs) {
  const out = { ids: [], total_pence: 0, childcare_pence: 0, funded_pence: 0, funded_hours_month: 0, consumables_pence: 0,
    extra_pence: 0, other_pence: 0, days_per_week: null, day_rate_pence: null, part_month: false, itemised: false };
  for (const inv of invs) {
    out.ids.push(inv.id);
    out.total_pence += int(inv.amount_pence);
    const lines = Array.isArray(inv.line_items) ? inv.line_items : [];
    for (const li of lines) {
      const k = lineKind(li), a = Math.round(int(li.amount_pence));
      if (['food', 'funded_entitlement_hours', 'additional_private_paid_hours'].includes(li.category)) out.itemised = true;
      if (k === 'childcare') {
        out.childcare_pence += a;
        if ((li.unit_label || '') === 'days/week') { out.days_per_week = int(li.quantity); out.day_rate_pence = int(li.unit_pence); }
        if ((li.unit_label || '') === 'sessions' || /of the \d+ weekdays/.test(li.note || '') || li.room_move) out.part_month = true;
      } else if (k === 'funded') { out.funded_pence += a; out.funded_hours_month += Number(li.quantity) || 0; if (/of the \d+ weekdays|week\(s\)/.test(li.note || '')) out.part_month = true; }
      else if (k === 'consumables') out.consumables_pence += a;
      else if (k === 'extra') out.extra_pence += a;
      else out.other_pence += a;
    }
  }
  out.funded_hours_month = r2(out.funded_hours_month);
  out.funded_hours_week = r2(out.funded_hours_month * 12 / YEAR_WEEKS);
  out.core_pence = out.childcare_pence + out.funded_pence + out.consumables_pence;
  return out;
}

const liveInvoice = (a) => `${a}.status NOT IN ('void','voided','cancelled','draft','credit_note') AND ${a}.credit_note_for_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM invoices cn WHERE cn.credit_note_for_id = ${a}.id AND cn.amount_pence = -${a}.amount_pence)`;
async function tableExists(db, name) {
  const { rows } = await db.query('SELECT to_regclass($1) AS t', [name]);
  return !!(rows[0] && rows[0].t);
}

/** Everything the claim arithmetic needs, in one go. */
async function loadClaimInputs(db) {
  const [{ rows: periods }, { rows: rateRows }, { rows: kids }, termRows] = await Promise.all([
    db.query(`
      SELECT p.*, t.name AS term_name, t.start_date AS term_start, t.end_date AS term_end,
             t.funding_eligible_date, t.is_current, t.is_archived, t.source AS term_source,
             t.rate_under_2, t.rate_2yr_working_parents, t.rate_2yr_disadvantaged, t.rate_3yr_universal, t.rate_3yr_extended
        FROM funding_claim_periods p JOIN funding_terms t ON t.id = p.term_id
       ORDER BY p.period_year, p.period_month, p.id`),
    db.query('SELECT age_band, funding_year, pence_per_hour FROM funding_rates'),
    db.query(`
      SELECT cf.term_id, cf.child_id, c.date_of_birth AS dob, cf.funding_type, cf.funded_hours_week, cf.total_hours_week,
             cf.stretched_funding, cf.declaration_signed, cf.declaration_signed_date, cf.declaration_method,
             c.start_date, c.leave_date
        FROM child_funding cf JOIN children c ON c.id = cf.child_id`),
    db.query('SELECT start_date::text AS start, end_date::text AS end FROM school_terms').then((r) => r.rows).catch(() => []),
  ]);
  const rates = new Map(rateRows.map((r) => [`${r.age_band}|${r.funding_year}`, r.pence_per_hour]));
  const byTerm = new Map();
  for (const k of kids) { if (!byTerm.has(k.term_id)) byTerm.set(k.term_id, []); byTerm.get(k.term_id).push(k); }
  const termStart = new Map(periods.map((p) => [p.term_id, p.term_start]));
  let rebanded = 0;
  for (const [tid, list] of byTerm) rebanded += FE.applyAgeBands(list, termStart.get(tid));
  return { periods, rates, byTerm, termRows, rebanded };
}

function groupOf(band, termTimeHours) {
  if (band === 'under_2' || band === 'two') return band;
  if (band === 'three_four') return termTimeHours > 15 ? 'three_four_30' : 'three_four_15';
  return 'other';
}

/** Cost one claim period child by child. The total is the sum of the children — never a second calculation. */
function costChildren(period, inputs) {
  const p = Object.assign({}, period, { claim_start: ymd(period.claim_start), claim_end: ymd(period.claim_end),
    payment_expected: ymd(period.payment_expected), adj_payment_expected: ymd(period.adj_payment_expected) });
  const children = [];
  let noRate = 0, noHours = 0;
  for (const r of inputs.byTerm.get(period.term_id) || []) {
    const c = FE.costPeriod([r], p, inputs.rates, period, inputs.termRows);
    if (!c.children) continue;                       // not funded, or not on roll in this month
    noRate += c.gaps.children_with_no_rate; noHours += c.gaps.children_with_no_hours;
    const b = c.bands[0];
    const tt = FE.hoursPerWeek(r).hours;
    children.push({
      child_id: r.child_id, funding_type: r.funding_type, band: b.band, group: groupOf(b.band, tt),
      banded_by_age: !!r.band_override, hours_week: tt,
      weeks: tt > 0 ? r2(b.hours_claim / tt) : 0, hours: b.hours_claim,
      pence_per_hour: b.pence_per_hour, rate_source: b.rate_source, expected_pence: c.expected_pence,
    });
  }
  children.sort((a, b) => a.child_id - b.child_id);
  const groups = GROUPS.map((g) => {
    const mine = children.filter((c) => c.group === g.key);
    const rateSet = [...new Set(mine.map((c) => c.pence_per_hour).filter(Boolean))];
    return { key: g.key, label: g.label, children: mine.length, hours: r2(mine.reduce((a, c) => a + c.hours, 0)),
      pence_per_hour: rateSet.length === 1 ? rateSet[0] : null, expected_pence: mine.reduce((a, c) => a + c.expected_pence, 0) };
  }).filter((g) => g.children > 0);
  return { period: p, children, groups,
    expected_pence: children.reduce((a, c) => a + c.expected_pence, 0),
    hours: r2(children.reduce((a, c) => a + c.hours, 0)),
    gaps: { children_with_no_rate: noRate, children_with_no_hours: noHours } };
}

/** Ealing's credits on the bank feed, each placed on a claim month. */
async function loadActuals(db, primaries) {
  const { rows: lines } = await db.query(`
    SELECT id, transaction_date, amount_pence, description, reference, payee_name, line_item_desc
      FROM bank_statement_lines
     WHERE amount_pence > 0 AND duplicate_of_line_id IS NULL
       AND (coalesce(description,'') || ' ' || coalesce(reference,'') || ' ' || coalesce(payee_name,'') || ' ' || coalesce(line_item_desc,'')) ~* '\\mEALING\\M'
     ORDER BY transaction_date, id`);
  // Where the bank feed really starts: the first month with at least 20 lines. (Live holds an
  // 11-line CSV from March 2026 months before the feed proper begins in July; counting from that
  // CSV would call April and May "nothing received" when there is simply no bank data.)
  const { rows: [range] } = await db.query(`
    WITH m AS (SELECT date_trunc('month', transaction_date) AS mo, min(transaction_date) AS lo, count(*) AS n
                 FROM bank_statement_lines GROUP BY 1)
    SELECT COALESCE((SELECT min(lo) FROM m WHERE n >= 20), (SELECT min(lo) FROM m)) AS lo, (SELECT max(transaction_date) FROM bank_statement_lines) AS hi`);
  const receipts = (await tableExists(db, 'funding_claim_receipts'))
    ? (await db.query('SELECT claim_period_id, bank_line_id, amount_pence, received_on, is_adjustment FROM funding_claim_receipts')).rows : [];
  const byLine = new Map(receipts.filter((r) => r.bank_line_id != null).map((r) => [r.bank_line_id, r]));
  const periodYm = new Map();
  for (const p of primaries) for (const id of p.all_period_ids) periodYm.set(id, p.ym);

  const placed = [], seen = new Set();
  for (const l of lines) {
    const text = `${l.description || ''} ${l.reference || ''} ${l.payee_name || ''} ${l.line_item_desc || ''}`;
    if (!EALING_RE.test(text)) continue;
    const on = ymd(l.transaction_date);
    const rec = byLine.get(l.id);
    seen.add(l.id);
    if (rec && periodYm.has(rec.claim_period_id)) {
      placed.push({ bank_line_id: l.id, received_on: on, amount_pence: int(l.amount_pence), ym: periodYm.get(rec.claim_period_id), match: 'confirmed', is_adjustment: !!rec.is_adjustment });
      continue;
    }
    // By date: the nearest payment date in Ealing's timetable, within 10 days. A first payment wins a tie with an adjustment.
    const cands = [];
    for (const p of primaries) {
      for (const [field, isAdj] of [['payment_expected', false], ['adj_payment_expected', true]]) {
        if (!p[field]) continue;
        const gap = Math.abs(daysBetween(on, p[field]));
        if (gap <= EALING_WINDOW_DAYS) cands.push({ ym: p.ym, gap, isAdj });
      }
    }
    cands.sort((a, b) => a.gap - b.gap || (a.isAdj ? 1 : 0) - (b.isAdj ? 1 : 0) || (a.ym < b.ym ? -1 : 1));
    if (cands.length) placed.push({ bank_line_id: l.id, received_on: on, amount_pence: int(l.amount_pence), ym: cands[0].ym, match: 'by_date', is_adjustment: cands[0].isAdj });
    else placed.push({ bank_line_id: l.id, received_on: on, amount_pence: int(l.amount_pence), ym: null, match: 'unmatched', is_adjustment: false });
  }
  // A receipt recorded by hand against a line that is not an Ealing-named credit still counts.
  for (const rec of receipts) {
    if (rec.bank_line_id != null && seen.has(rec.bank_line_id)) continue;
    if (!periodYm.has(rec.claim_period_id)) continue;
    placed.push({ bank_line_id: rec.bank_line_id, received_on: ymd(rec.received_on), amount_pence: int(rec.amount_pence), ym: periodYm.get(rec.claim_period_id), match: 'confirmed', is_adjustment: !!rec.is_adjustment });
  }
  return { placed, bank_from: ymd(range && range.lo), bank_to: ymd(range && range.hi) };
}

/** What the invoices say, month by month, for the families who had funded hours taken off. */
async function loadBills(db) {
  const { rows } = await db.query(`
    WITH inv AS (
      SELECT i.id, i.child_id, i.period_year, i.period_month, i.line_items,
             GREATEST(COALESCE(i.funding_deduction_pence,0), COALESCE(i.funding_reduction_pence,0))::bigint AS funded
        FROM invoices i
       WHERE i.period_year IS NOT NULL AND i.period_month BETWEEN 1 AND 12
         AND ${liveInvoice('i')})
    SELECT period_year AS y, period_month AS m,
           COUNT(DISTINCT child_id) FILTER (WHERE funded > 0)::int AS children,
           COALESCE(SUM(funded),0)::bigint AS funded_pence,
           COALESCE(SUM((SELECT SUM((e->>'amount_pence')::numeric) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(line_items)='array' THEN line_items ELSE '[]'::jsonb END) e
                          WHERE e->>'category' = 'food')) FILTER (WHERE funded > 0),0)::bigint AS consumables_pence,
           COALESCE(SUM((SELECT SUM((e->>'amount_pence')::numeric) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(line_items)='array' THEN line_items ELSE '[]'::jsonb END) e
                          WHERE e->>'category' = 'additional_paid_hours' OR e->>'is_extra_session' = 'true')) FILTER (WHERE funded > 0),0)::bigint AS extras_pence,
           BOOL_OR(EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(line_items)='array' THEN line_items ELSE '[]'::jsonb END) e
                            WHERE e->>'category' IN ('food','funded_entitlement_hours','additional_private_paid_hours'))) AS itemised
      FROM inv GROUP BY 1,2`);
  const out = new Map();
  for (const r of rows) out.set(ymOf(r.y, r.m), { children: r.children, funding_taken_off_pence: int(r.funded_pence),
    consumables_pence: r.itemised ? int(r.consumables_pence) : null, extras_pence: r.itemised ? int(r.extras_pence) : null, itemised: !!r.itemised });
  return out;
}

async function loadEylogHistory(db) {
  if (!(await tableExists(db, 'eyman_monthly_funding'))) return new Map();
  const { rows } = await db.query(`
    SELECT to_char(as_of_month,'YYYY-MM') AS ym, COUNT(DISTINCT child_id)::int AS children,
           COALESCE(SUM(used_hours),0)::numeric AS hours, COALESCE(SUM(amount_pence),0)::bigint AS pence
      FROM eyman_monthly_funding GROUP BY 1`);
  return new Map(rows.map((r) => [r.ym, { children: r.children, hours: r2(r.hours), amount_pence: int(r.pence) }]));
}

// ── the month-by-month table ────────────────────────────────────────────────
/**
 * @returns {{ months, summary, unmatched_receipts, notes, as_at }}
 * months are oldest first. `opts.withChildren` keeps each month's child list (ids and hours).
 */
async function monthly(db, opts = {}) {
  const today = todayYmd(opts.today);
  const inputs = opts.inputs || await loadClaimInputs(db);

  // Cost every period, then keep ONE per month: two terms can cover a month (the duplicate-term
  // fault) and their figures must never be added. The one with the children on it wins.
  const byYm = new Map();
  for (const p of inputs.periods) {
    const ym = ymOf(p.period_year, p.period_month);
    const c = costChildren(p, inputs);
    if (!byYm.has(ym)) byYm.set(ym, []);
    byYm.get(ym).push(c);
  }
  const primaries = [];
  for (const [ym, list] of byYm) {
    const best = list.slice().sort((a, b) => (b.expected_pence - a.expected_pence) || (b.children.length - a.children.length)
      || ((a.period.is_archived ? 1 : 0) - (b.period.is_archived ? 1 : 0)) || (a.period.id - b.period.id))[0];
    const other = list.filter((c) => c !== best && c.expected_pence > 0);
    primaries.push(Object.assign({ ym, costed: best, all_period_ids: list.map((c) => c.period.id),
      also_costed: other.map((c) => ({ claim_period_id: c.period.id, term_id: c.period.term_id, term_name: c.period.term_name, expected_pence: c.expected_pence })),
      payment_expected: best.period.payment_expected, adj_payment_expected: best.period.adj_payment_expected }));
  }
  primaries.sort((a, b) => (a.ym < b.ym ? -1 : 1));

  const [actuals, bills, eylog] = await Promise.all([loadActuals(db, primaries), loadBills(db), loadEylogHistory(db)]);
  const bankFrom = actuals.bank_from;

  const months = primaries.map((pr) => {
    const c = pr.costed, p = c.period, ym = pr.ym;
    const ey = eylog.get(ym) || null;
    const receipts = actuals.placed.filter((x) => x.ym === ym);
    const actual = receipts.reduce((a, x) => a + x.amount_pence, 0);
    const wren = c.expected_pence > 0;
    // EyLog's total stands in ONLY where Wren cannot cost the month (children on the term but no
    // rate or no hours held). A month Wren costs at nothing (August: no term weeks) stays nothing.
    const cannotCost = !wren && (c.gaps.children_with_no_rate + c.gaps.children_with_no_hours) > 0;
    const claimSource = wren ? 'wren' : (cannotCost && ey && ey.amount_pence > 0 ? 'eylog' : 'none');
    const claim = wren ? c.expected_pence : (claimSource === 'eylog' ? ey.amount_pence : 0);
    const due = p.payment_expected || null;
    const started = p.claim_start <= today, ended = p.claim_end < today;

    let status, difference = null;
    const bankCovers = !!(bankFrom && (due ? due >= bankFrom : p.claim_end >= bankFrom));
    if (!started) status = 'future';
    else if (!ended && actual <= 0) status = claim > 0 ? 'in_progress' : 'nothing_due';
    else if (claim <= 0 && actual <= 0) status = 'nothing_due';
    else if (!bankCovers && actual <= 0) status = 'no_bank_data';
    else if (claimSource !== 'wren' && actual <= 0) status = 'no_bank_data';
    else if (actual <= 0) {
      if (due && daysBetween(today, due) > 3) { status = 'missing'; difference = -claim; }
      else status = 'awaiting';
    } else {
      difference = actual - claim;
      const pct = claim > 0 ? difference / claim * 100 : null;
      status = pct == null ? 'over' : pct < -SHORT_PCT ? 'short' : pct > SHORT_PCT ? 'over' : 'received';
    }

    let todo = null;
    if (!ended && wren) {
      todo = p.portal_closes
        ? `Claim ${c.children.length} children, ${c.hours} hours, on Ealing's portal by ${nice(ymd(p.portal_closes))}. Payment is due ${due ? nice(due) : 'on a date not yet set'}.`
        : `Claim ${c.children.length} children, ${c.hours} hours. Ealing's portal dates for this month are not entered yet.`;
    } else if (!ended && !wren) {
      todo = 'No funded children are allocated to this funding period yet, so there is nothing to claim.';
    }

    const b0 = bills.get(ym) || null;
    const b = b0 && (b0.children > 0 || b0.funding_taken_off_pence > 0) ? b0 : null;   // a month with no funded bill shows as none
    return {
      ym, label: monthLabel(ym), term_id: p.term_id, term_name: p.term_name, claim_period_id: p.id,
      claim_start: p.claim_start, claim_end: p.claim_end, weeks: Number(p.weeks), weeks_confirmed: !!p.weeks_confirmed,
      headcount_date: ymd(p.funding_eligible_date), portal_opens: ymd(p.portal_opens), portal_closes: ymd(p.portal_closes),
      payment_expected: due, adj_portal_closes: ymd(p.adj_portal_closes), adj_payment_expected: p.adj_payment_expected || null,
      children: wren ? c.children.length : (claimSource === 'eylog' ? ey.children : c.children.length),
      hours: wren ? c.hours : (claimSource === 'eylog' ? ey.hours : 0),
      groups: c.groups, gaps: c.gaps,
      banded_by_age: c.children.filter((x) => x.banded_by_age).length,
      claim_pence: claim, claim_source: claimSource,
      claim_note: claimSource === 'eylog'
        ? 'EyLog’s own monthly funding total (funded hours used × the council rate, spread over 52 weeks). Wren holds no Ealing rate or week count for this month.'
        : claimSource === 'wren'
          ? `Term-time hours × ${Number(p.weeks)} weeks${p.weeks_confirmed ? ' (Ealing’s timetable)' : ' (Wren’s estimate, not confirmed)'} × Ealing’s hourly rate, child by child.`
          : 'No funded hours are held for this month.',
      eylog,
      actual_pence: actual, receipts, difference_pence: difference, status, todo,
      bills: b, also_costed: pr.also_costed,
      child_rows: opts.withChildren ? c.children : undefined,
    };
  });

  // The plain summary: only months where both sides exist can be compared.
  const comparable = months.filter((m) => m.claim_source === 'wren' && m.payment_expected && bankFrom && m.payment_expected >= bankFrom
    && (daysBetween(today, m.payment_expected) > 3 || m.actual_pence > 0));
  const unmatched = actuals.placed.filter((x) => !x.ym);
  const claimed = comparable.reduce((a, m) => a + m.claim_pence, 0);
  const received = comparable.reduce((a, m) => a + m.actual_pence, 0);
  const unmatchedInWindow = comparable.length
    ? unmatched.filter((x) => x.received_on >= comparable[0].claim_start).reduce((a, x) => a + x.amount_pence, 0) : 0;
  const next = months.find((m) => m.todo && m.claim_source === 'wren' && (!m.portal_closes || m.portal_closes >= today)) || null;

  return {
    as_at: today,
    months,
    unmatched_receipts: unmatched,
    summary: {
      bank_from: bankFrom, bank_to: actuals.bank_to,
      compared_from: comparable.length ? comparable[0].ym : null,
      compared_to: comparable.length ? comparable[comparable.length - 1].ym : null,
      months_compared: comparable.length,
      claimed_pence: claimed, received_pence: received, unmatched_pence: unmatchedInWindow,
      difference_pence: received + unmatchedInWindow - claimed,
      months_missing: months.filter((m) => m.status === 'missing').map((m) => m.ym),
      months_short: months.filter((m) => m.status === 'short').map((m) => m.ym),
      next_claim: next ? { ym: next.ym, label: next.label, by: next.portal_closes, children: next.children, hours: next.hours, claim_pence: next.claim_pence, payment_expected: next.payment_expected } : null,
      rebanded_rows: inputs.rebanded,
    },
    sources: {
      claim: 'Hours a week (term-time) × Ealing’s weeks for the month × Ealing’s hourly rate, child by child (Money → Funding → Funding dates holds the weeks and rates).',
      actual: 'Credits from Ealing on the bank feed. “Matched” means a person confirmed the month; “by date” means Wren placed it on the nearest payment date in Ealing’s timetable.',
      bills: 'Taken off families’ bills for funded hours, and consumables billed to those families, from the invoices for that month.',
      eylog: 'Before April 2026 the claim column is EyLog’s own monthly funding total, because Wren holds no Ealing rate or week count for those months.',
    },
  };
}

/** One month, with the children (ids and hours) and what each family's bill said. */
async function monthDetail(db, ym, opts = {}) {
  const all = await monthly(db, Object.assign({}, opts, { withChildren: true }));
  const m = all.months.find((x) => x.ym === ym);
  if (!m) return null;
  const [y, mo] = ym.split('-').map(Number);
  const { rows: invs } = await db.query(`
    SELECT id, child_id, amount_pence, line_items,
           GREATEST(COALESCE(funding_deduction_pence,0), COALESCE(funding_reduction_pence,0))::bigint AS funded
      FROM invoices i WHERE period_year = $1 AND period_month = $2 AND ${liveInvoice('i')}`, [y, mo]);
  const byChild = new Map();
  for (const i of invs) { if (!byChild.has(i.child_id)) byChild.set(i.child_id, []); byChild.get(i.child_id).push(i); }
  const { rows: decl } = await db.query(
    `SELECT DISTINCT child_id FROM funding_declarations WHERE term_id = $1 AND status = 'signed'`, [m.term_id]).catch(() => ({ rows: [] }));
  const signed = new Set(decl.map((d) => d.child_id));
  const children = (m.child_rows || []).map((c) => {
    const mine = byChild.get(c.child_id) || [];
    const bill = readInvoices(mine);
    return Object.assign({}, c, { group_label: GROUP_LABEL[c.group], type_label: TYPE_LABEL[canon(c.funding_type)] || c.funding_type,
      declaration_signed: signed.has(c.child_id),
      bill_funding_taken_off_pence: mine.reduce((a, i) => a + int(i.funded), 0),
      bill_consumables_pence: bill.itemised ? bill.consumables_pence : null, invoice_ids: bill.ids });
  });
  delete m.child_rows;
  return Object.assign({}, m, { children, sources: all.sources, as_at: all.as_at });
}

// ── every funded child, checked ─────────────────────────────────────────────
/**
 * The current funding term's children against: a signed declaration, the booked pattern, the
 * 10-hours-a-day cap, and the website calculator against the month's bill.
 * @param opts.ym  the bill month to compare ('YYYY-MM'); defaults to the current month
 */
async function fundingCheck(db, opts = {}) {
  const today = todayYmd(opts.today);
  const ym = opts.ym || today.slice(0, 7);
  const [y, mo] = ym.split('-').map(Number);
  const mStart = `${ym}-01`, mEnd = ymd(new Date(Date.UTC(y, mo, 0)));

  const { rows: [term] } = await db.query(`
    SELECT id, name, start_date, end_date FROM funding_terms
     WHERE COALESCE(is_archived,false) = false AND start_date <= $2::date AND end_date >= $1::date
     ORDER BY is_current DESC, (SELECT COUNT(*) FROM child_funding cf WHERE cf.term_id = funding_terms.id AND cf.funding_type <> 'none') DESC, id LIMIT 1`, [mStart, mEnd]);
  if (!term) return { ym, term: null, children: [], counts: {}, calculator: WEBSITE_CALCULATOR };
  const termStart = ymd(term.start_date);

  const [{ rows: kids }, { rows: decl }, { rows: bookings }, { rows: invs }] = await Promise.all([
    db.query(`
      SELECT cf.child_id, c.date_of_birth AS dob, cf.funding_type, cf.stretched_funding, cf.total_hours_week, cf.funded_hours_week,
             cf.declaration_signed, cf.declaration_signed_date, cf.declaration_method, c.start_date, c.leave_date
        FROM child_funding cf JOIN children c ON c.id = cf.child_id
       WHERE cf.term_id = $1 AND cf.funding_type <> 'none'
         AND (c.leave_date IS NULL OR c.leave_date >= $2::date) AND (c.start_date IS NULL OR c.start_date <= $3::date)
       ORDER BY cf.child_id`, [term.id, mStart, mEnd]),
    db.query(`SELECT child_id, max(signed_at) AS signed_at FROM funding_declarations WHERE term_id = $1 AND status = 'signed' GROUP BY 1`, [term.id]).catch(() => ({ rows: [] })),
    db.query(`
      SELECT child_id, bool_or(mon) AS mon, bool_or(tue) AS tue, bool_or(wed) AS wed, bool_or(thu) AS thu, bool_or(fri) AS fri
        FROM child_bookings
       WHERE is_active AND COALESCE(extra_session,false) = false AND start_date <= $2::date AND (end_date IS NULL OR end_date >= $1::date)
       GROUP BY 1`, [mStart, mEnd]),
    db.query(`SELECT id, child_id, amount_pence, line_items FROM invoices i
               WHERE period_year = $1 AND period_month = $2 AND ${liveInvoice('i')}`, [y, mo]),
  ]);
  const signedOnline = new Map(decl.map((d) => [d.child_id, d.signed_at]));
  const booked = new Map(bookings.map((b) => [b.child_id, ['mon', 'tue', 'wed', 'thu', 'fri'].filter((d) => b[d]).length]));
  const invBy = new Map();
  for (const i of invs) { if (!invBy.has(i.child_id)) invBy.set(i.child_id, []); invBy.get(i.child_id).push(i); }

  const TYPE_BAND = { under_2: 'under_2', '2yr_working': 'two', '2yr_disadvantaged': 'two', two_year: 'two', extended: 'three_four', universal: 'three_four' };
  const BAND_WORD = { under_2: 'under 2', two: '2', three_four: '3 or 4', over_5: 'over 5', unknown: 'unknown' };
  const gbp = (p) => '£' + (Math.abs(p) / 100).toFixed(2);

  const children = kids.map((k) => {
    const flags = [];
    const flag = (code, level, text) => flags.push({ code, level, text });
    k.funding_type = canon(k.funding_type);
    const ent = ENTITLEMENT[k.funding_type] || 0;
    const claimed = r2(k.total_hours_week);
    const claimedTermTime = k.stretched_funding ? Math.round(claimed * YEAR_WEEKS / TERM_WEEKS * 2) / 2 : claimed;
    const recorded = r2(k.funded_hours_week);
    const days = booked.has(k.child_id) ? booked.get(k.child_id) : null;
    const bill = invBy.has(k.child_id) ? readInvoices(invBy.get(k.child_id)) : null;
    const daysForSums = days != null ? days : (bill && bill.days_per_week) || null;
    const cap = daysForSums ? capFor(ent, daysForSums) : null;
    const ageAtTerm = ageBand(k.dob, termStart), typeBand = TYPE_BAND[k.funding_type] || null;

    // 1. the parental declaration
    let declaration;
    if (signedOnline.has(k.child_id)) declaration = { status: 'signed', how: 'Signed in the parents app', on: ymd(signedOnline.get(k.child_id)) };
    else if (k.declaration_signed) declaration = { status: 'recorded', how: ({ parents_app: 'Signed in the parents app', paper: 'Paper form, recorded by the office', online: 'Signed online' })[k.declaration_method] || 'Recorded by the office', on: ymd(k.declaration_signed_date) };
    else { declaration = { status: 'missing', how: null, on: null }; flag('no_declaration', 'high', `No signed parental declaration for ${term.name}.`); }

    // 2. the hours, against the booked days
    if (days == null) flag('no_booking', 'medium', 'No booked days are held for this month, so the hours cannot be checked against a pattern.');
    if (days != null && bill && bill.days_per_week != null && bill.days_per_week !== days && !bill.part_month) {
      flag('days_differ', 'medium', `Booked ${days} day${days === 1 ? '' : 's'} a week, but the bill charges ${bill.days_per_week}.`);
    }
    if (cap) {
      if (claimed > cap.stretched + 0.02) {
        flag('cap_breach', 'high', `Claims ${claimed} funded hours a week, but ${daysForSums} day${daysForSums === 1 ? '' : 's'} a week allows at most ${cap.stretched} (${cap.term_time} term-time hours: 10 a day).`);
      } else if (claimed < cap.stretched - 0.02) {
        flag('wrong_hours', 'medium', `Claims ${claimed} funded hours a week. ${daysForSums} day${daysForSums === 1 ? '' : 's'} a week on this funding would be ${cap.stretched}.`);
      }
    }
    if (claimed > 0 && recorded === 0) flag('no_claim_hours', 'medium', `The allocation says ${claimed} hours a week, but the “hours claimed” box is empty (0).`);
    else if (recorded > 0 && Math.abs(recorded - claimed) > 0.02) flag('wrong_hours', 'medium', `The allocation says ${claimed} hours a week but “hours claimed” says ${recorded}.`);
    if (bill && !bill.part_month && bill.funded_hours_month > 0 && Math.abs(bill.funded_hours_week - claimed) > 0.05) {
      flag('bill_hours_differ', 'medium', `The bill takes off ${bill.funded_hours_week} funded hours a week; the allocation says ${claimed}.`);
    }
    if (typeBand && ageAtTerm !== 'unknown' && typeBand !== ageAtTerm) {
      flag('type_age', 'high', `Funding type is “${TYPE_LABEL[k.funding_type] || k.funding_type}”, but the child was ${BAND_WORD[ageAtTerm]} on the first day of term. Ealing pays a different rate for each age.`);
    }

    // 3. the website calculator against the month's bill
    const key = CALC_KEY[k.funding_type] || null;
    const calc = key && daysForSums ? calculatorMonth(key, daysForSums, cap ? cap.stretched : null) : null;
    let diff = null;
    if (!bill) flag('no_invoice', 'medium', `No bill for ${monthLabel(ym)}.`);
    else if (bill.part_month) flag('part_month', 'info', 'The bill is for part of the month (a start, a leave or a room move), so it is not compared with the calculator.');
    else if (calc) {
      const fees = (bill.childcare_pence + bill.funded_pence) - calc.monthly_fee_pence;
      const cons = bill.consumables_pence - calc.monthly_consumables_pence;
      diff = { fees_pence: fees, consumables_pence: cons, total_pence: fees + cons };
      if (Math.abs(fees) > 100) {
        const calcDay = calc.rate_pence * DAY_HOURS;
        const why = bill.day_rate_pence && bill.day_rate_pence !== calcDay
          ? ` The bill uses ${gbp(bill.day_rate_pence)} a day; the calculator’s rate for this funding type is ${gbp(calcDay)} a day.` : '';
        flag('charge_fees', 'high', `Childcare on the bill is ${gbp(bill.childcare_pence + bill.funded_pence)} after funding; the website calculator gives ${gbp(calc.monthly_fee_pence)} (${fees > 0 ? 'bill is higher' : 'bill is lower'} by ${gbp(fees)}).${why}`);
      }
      if (Math.abs(cons) > 100) flag('charge_consumables', 'medium', `Consumables on the bill are ${gbp(bill.consumables_pence)}; the website calculator gives ${gbp(calc.monthly_consumables_pence)} (${cons > 0 ? 'bill is higher' : 'bill is lower'} by ${gbp(cons)}). This is inbox question 1747.`);
    }
    if (calc && Math.abs(calc.website_funded_week - calc.funded_week) > 0.02) {
      flag('website_cap', 'info', `The website calculator would give ${calc.website_funded_week} funded hours a week for ${daysForSums} day${daysForSums === 1 ? '' : 's'}; the 10-hours-a-day rule gives ${calc.funded_week}.`);
    }

    const worst = flags.some((f) => f.level === 'high') ? 'high' : flags.some((f) => f.level === 'medium') ? 'medium' : 'ok';
    return {
      child_id: k.child_id, funding_type: k.funding_type, type_label: TYPE_LABEL[k.funding_type] || k.funding_type,
      age_band_at_term_start: ageAtTerm, stretched: !!k.stretched_funding,
      days_per_week: days, hours_claimed_week: claimed, hours_claimed_term_time: claimedTermTime, hours_claimed_box: recorded,
      cap, declaration,
      bill: bill ? { invoice_ids: bill.ids, total_pence: bill.total_pence, childcare_pence: bill.childcare_pence, funded_pence: bill.funded_pence,
        funded_hours_week: bill.funded_hours_week, consumables_pence: bill.consumables_pence, other_pence: bill.other_pence + bill.extra_pence,
        days_per_week: bill.days_per_week, day_rate_pence: bill.day_rate_pence, part_month: bill.part_month } : null,
      calculator: calc, difference: diff, flags, level: worst,
    };
  });

  const count = (code) => children.filter((c) => c.flags.some((f) => f.code === code)).length;
  return {
    as_at: today, ym, month_label: monthLabel(ym),
    term: { id: term.id, name: term.name, start: termStart, end: ymd(term.end_date) },
    calculator: WEBSITE_CALCULATOR,
    rules: [
      '21.92 is 30 funded hours a week in term time, spread over the whole year: 30 × 38 weeks ÷ 52 weeks. 10.96 is the same sum for 15 hours.',
      'At most 10 funded hours can be used on one day. So two days a week is at most 20 term-time hours, which is 14.61 a week over the year (20 × 38 ÷ 52). One day is 7.30.',
      'The website calculator: paid hours × the hourly rate, plus funded hours × the consumables rate, × 52 ÷ 12 for the month.',
    ],
    counts: {
      children: children.length, all_clear: children.filter((c) => c.level === 'ok').length,
      no_declaration: count('no_declaration'), wrong_hours: children.filter((c) => c.flags.some((f) => ['wrong_hours', 'no_claim_hours', 'bill_hours_differ'].includes(f.code))).length,
      cap_breach: count('cap_breach'), type_age: count('type_age'),
      charge_fees: count('charge_fees'), charge_consumables: count('charge_consumables'), no_invoice: count('no_invoice'), part_month: count('part_month'),
    },
    children,
  };
}

// ── exports for the accountant ──────────────────────────────────────────────
const STATUS_WORD = {
  future: 'To claim', in_progress: 'This month', awaiting: 'Awaiting payment', received: 'Received', short: 'Short',
  over: 'Over', missing: 'Nothing received', no_bank_data: 'No bank data held', nothing_due: 'Nothing due',
};
const money = (p) => (p == null ? '' : (int(p) / 100).toFixed(2));

function toCsv(data) {
  const head = ['Month', 'Funding period', 'Claim from', 'Claim to', 'Weeks', 'Weeks confirmed by Ealing', 'Headcount date', 'Claim by (portal closes)',
    'Payment due', 'Funded children', '9 months to 2 years', '2-year-olds', '3 and 4 (15 hours)', '3 and 4 (30 hours)', 'Hours claimed',
    'Claim (£)', 'Claim worked out from', 'Actual received (£)', 'Payments', 'Difference (£)', 'Status',
    'Taken off family bills for funded hours (£)', 'Consumables billed to funded families (£)', 'Extra sessions billed to funded families (£)'];
  const q = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const g = (m, k) => { const x = (m.groups || []).find((z) => z.key === k); return x ? x.children : (m.claim_source === 'wren' ? 0 : ''); };
  const rows = data.months.map((m) => [
    m.label, m.term_name, m.claim_start, m.claim_end, m.weeks, m.weeks_confirmed ? 'yes' : 'no', m.headcount_date || '', m.portal_closes || '',
    m.payment_expected || '', m.children, g(m, 'under_2'), g(m, 'two'), g(m, 'three_four_15'), g(m, 'three_four_30'), m.hours,
    money(m.claim_pence), m.claim_source === 'wren' ? 'Wren (Ealing weeks × rate)' : m.claim_source === 'eylog' ? 'EyLog monthly total' : 'nothing held',
    ['no_bank_data', 'future'].includes(m.status) ? '' : money(m.actual_pence),
    m.receipts.map((r) => `${r.received_on} ${money(r.amount_pence)} (${r.match === 'confirmed' ? 'matched' : 'by date'})`).join('; '),
    m.difference_pence == null ? '' : money(m.difference_pence), STATUS_WORD[m.status] || m.status,
    m.bills ? money(m.bills.funding_taken_off_pence) : '', m.bills && m.bills.consumables_pence != null ? money(m.bills.consumables_pence) : '',
    m.bills && m.bills.extras_pence != null ? money(m.bills.extras_pence) : '',
  ]);
  const lines = [head].concat(rows).map((r) => r.map(q).join(','));
  for (const u of data.unmatched_receipts) lines.push(['Not matched to a month', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', money(u.amount_pence), `${u.received_on} ${money(u.amount_pence)}`, '', 'Ealing payment with no claim month due within 10 days', '', '', ''].map(q).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

/** A landscape A4 table, pdfkit only. Returns a Buffer. No footers (they add blank pages in pdfkit). */
function toPdf(data, opts = {}) {
  const PDFDocument = require('pdfkit');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    const gbp = (p) => (p == null ? '' : (p < 0 ? '-' : '') + '£' + (Math.abs(int(p)) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    const W = doc.page.width - 72;
    const cols = [
      { t: 'Month', w: 82, v: (m) => m.label },
      { t: 'Weeks', w: 36, v: (m) => String(m.weeks) + (m.weeks_confirmed ? '' : '*'), a: 'right' },
      { t: 'Claim by', w: 62, v: (m) => m.portal_closes || '' },
      { t: 'Paid on', w: 62, v: (m) => m.payment_expected || '' },
      { t: 'Children', w: 46, v: (m) => String(m.children || ''), a: 'right' },
      { t: 'Hours', w: 52, v: (m) => (m.hours ? String(m.hours) : ''), a: 'right' },
      { t: 'Claim', w: 72, v: (m) => (m.claim_pence ? gbp(m.claim_pence) + (m.claim_source === 'eylog' ? ' †' : '') : ''), a: 'right' },
      { t: 'Actual', w: 72, v: (m) => (['no_bank_data', 'future', 'in_progress', 'nothing_due'].includes(m.status) && !m.actual_pence ? '' : gbp(m.actual_pence)), a: 'right' },
      { t: 'Difference', w: 70, v: (m) => (m.difference_pence == null ? '' : gbp(m.difference_pence)), a: 'right' },
      { t: 'Status', w: 86, v: (m) => STATUS_WORD[m.status] || m.status },
      { t: 'Off bills', w: 66, v: (m) => (m.bills ? gbp(m.bills.funding_taken_off_pence) : ''), a: 'right' },
      { t: 'Consumables', w: 64, v: (m) => (m.bills && m.bills.consumables_pence != null ? gbp(m.bills.consumables_pence) : ''), a: 'right' },
    ];
    const scale = W / cols.reduce((a, c) => a + c.w, 0);
    cols.forEach((c) => { c.w *= scale; });
    const rowH = 15, bottom = doc.page.height - 44;
    const header = () => {
      let x = 36; const y = doc.y;
      doc.font('Helvetica-Bold').fontSize(8);
      for (const c of cols) { doc.text(c.t, x + 2, y, { width: c.w - 4, align: c.a || 'left', lineBreak: false }); x += c.w; }
      doc.moveTo(36, y + 11).lineTo(36 + W, y + 11).lineWidth(0.6).stroke();
      doc.y = y + rowH;
    };
    const s = data.summary;
    doc.font('Helvetica-Bold').fontSize(15).text(opts.title || 'Funding claims, month by month', 36, 36);
    doc.font('Helvetica').fontSize(9).text(`${opts.setting || 'Your Nursery'} · as at ${data.as_at}`);
    doc.moveDown(0.4);
    if (s.months_compared) {
      doc.fontSize(9).text(`${monthLabel(s.compared_from)} to ${monthLabel(s.compared_to)} (the months where a payment date has passed and bank data is held): claimed ${gbp(s.claimed_pence)}, received ${gbp(s.received_pence + s.unmatched_pence)}, difference ${gbp(s.difference_pence)}.`, { width: W });
    }
    doc.fontSize(7.5).text('Claim = term-time hours × Ealing’s weeks × Ealing’s hourly rate. Actual = Ealing credits on the bank feed. Off bills = funded hours taken off families’ bills that month (spread over 52 weeks, so it will not equal the claim month by month). * weeks not confirmed by Ealing. † EyLog’s own monthly total (before April 2026).', { width: W });
    doc.moveDown(0.6);
    header();
    const list = opts.newestFirst === false ? data.months : data.months.slice().reverse();
    for (const m of list) {
      if (doc.y + rowH > bottom) { doc.addPage(); doc.y = 36; header(); }
      let x = 36; const y = doc.y;
      doc.font('Helvetica').fontSize(8);
      for (const c of cols) { doc.text(String(c.v(m) == null ? '' : c.v(m)), x + 2, y, { width: c.w - 4, align: c.a || 'left', lineBreak: false }); x += c.w; }
      doc.y = y + rowH;
    }
    if (data.unmatched_receipts.length) {
      if (doc.y + 30 > bottom) { doc.addPage(); doc.y = 36; }
      doc.moveDown(0.5).font('Helvetica-Bold').fontSize(8).text('Ealing payments not matched to a claim month', 36);
      doc.font('Helvetica').fontSize(8);
      for (const u of data.unmatched_receipts) doc.text(`${u.received_on}   ${gbp(u.amount_pence)}`, 36);
    }
    doc.end();
  });
}

module.exports = {
  WEBSITE_CALCULATOR, GROUPS, STATUS_WORD, TYPE_LABEL,
  capFor, calculatorMonth, readInvoices, lineKind,
  loadClaimInputs, costChildren, monthly, monthDetail, fundingCheck, toCsv, toPdf, monthLabel,
};
