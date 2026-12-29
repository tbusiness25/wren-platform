'use strict';
/**
 * b689 (2026-12-01) — Fundraising: the shared rules for appeals, the match and "Shop and support us".
 * Used by src/routes/fundraising.js (staff: /api/fundraising; families: /welcome/fundraising/api).
 *
 * The rules that matter, in one place:
 *   - Wren never takes or pays money. A money row is an amount the office typed from the giving page
 *     (or a counted cash box); the match line records a payment the owner made himself.
 *   - The partner (a school, a charity) is a name. No child or family of theirs is ever recorded.
 *   - Our own families: counts and amounts only. A pledge keeps the parent's sign-in address so they can
 *     see and withdraw it; managers alone can see it, and closing the appeal blanks it.
 *   - The match is fixed once the appeal is live (the cap, the end date and the wording were promised).
 */

const CATEGORIES = [
  { key: 'bedding',         label: 'Bedding',             icon: '🛏️', hint: 'New only: duvets, pillows, covers, sheets, pyjamas.' },
  { key: 'warm_clothes',    label: 'Warm clothes',        icon: '🧤', hint: 'New: hats, gloves, socks, jumpers, coats.' },
  { key: 'school_supplies', label: 'School supplies',     icon: '✏️', hint: 'Pencil cases, colouring sets, notebooks, reading books.' },
  { key: 'toys_books',      label: 'Toys and books',      icon: '🧸', hint: 'New and unwrapped. Batteries included if it needs them.' },
  { key: 'toiletries',      label: 'Toiletries',          icon: '🧴', hint: 'New and unopened: soap, shampoo, toothbrushes, toothpaste.' },
  { key: 'food',            label: 'Food that keeps',     icon: '🥫', hint: 'In date and unopened: tins, pasta, rice, cereal, long-life milk. No alcohol, no baby formula.' },
  { key: 'vouchers',        label: 'Supermarket vouchers', icon: '🎟️', hint: 'Hand these to the office, not the box, so they can be counted and signed for.' },
  { key: 'other',           label: 'Something else',      icon: '🎁', hint: '' },
];
const CAT = new Map(CATEGORIES.map(c => [c.key, c]));
const AGE_BANDS = [
  { key: 'any', label: 'Any age' }, { key: '0-2', label: '0 to 2' }, { key: '3-5', label: '3 to 5' },
  { key: '6-8', label: '6 to 8' }, { key: '9-11', label: '9 to 11' }, { key: '12+', label: '12 and over' },
];
const AGE = new Map(AGE_BANDS.map(a => [a.key, a]));
const METHODS = [
  { key: 'giving_page', label: 'Giving page' }, { key: 'bank', label: 'Bank transfer to the recipient' },
  { key: 'cash', label: 'Cash (counted by two people)' }, { key: 'other', label: 'Other' },
];
const METHOD = new Map(METHODS.map(m => [m.key, m]));

const DEFAULT_ITEM_RULES = 'New and unwrapped, please, with a label saying the age it is for (for example “any, 3 to 5”). '
  + 'Nothing second-hand, no food inside gift bags, and no baby formula.';

/** A starting list for a Christmas collection. Targets are left empty: the school gives numbers by age band. */
const CHRISTMAS_NEEDS = [
  ['bedding', 'any', 'Single duvet and pillow'], ['bedding', 'any', 'Single duvet cover and sheet set'],
  ['bedding', '3-5', 'Pyjamas'], ['bedding', '6-8', 'Pyjamas'], ['bedding', '9-11', 'Pyjamas'],
  ['warm_clothes', 'any', 'Hats, gloves and socks'],
  ['school_supplies', 'any', 'Pencil cases and colouring sets'], ['school_supplies', 'any', 'Reading books'],
  ['toys_books', '0-2', 'Toy or book'], ['toys_books', '3-5', 'Toy or book'], ['toys_books', '6-8', 'Toy or book'], ['toys_books', '9-11', 'Toy or book'],
  ['toiletries', 'any', 'Toiletries'],
  ['food', 'any', 'Tins, pasta, rice, cereal, long-life milk, treats'],
  ['vouchers', 'any', 'Supermarket vouchers'],
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = s => typeof s === 'string' && DATE_RE.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
const clean = (s, max) => { const t = String(s == null ? '' : s).replace(/\u0000/g, '').trim(); return t ? t.slice(0, max) : null; };
/** Only ever an https address, and never one with a username in it. */
function httpsUrl(s) {
  const t = clean(s, 500);
  if (!t) return null;
  try { const u = new URL(t); return (u.protocol === 'https:' && !u.username && !u.password) ? u.toString() : undefined; } catch (_) { return undefined; }
}
function toPence(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) : NaN;
  const t = String(v == null ? '' : v).replace(/[£,\s]/g, '');
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(t)) return NaN;
  return Math.round(parseFloat(t) * 100);
}
const pounds = p => '£' + (p / 100).toLocaleString('en-GB', { minimumFractionDigits: p % 100 ? 2 : 0, maximumFractionDigits: 2 });
const todayLondon = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
const ymd = d => (d == null ? null : (d instanceof Date ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(d) : String(d).slice(0, 10)));
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5);
const niceDate = s => (s ? new Date(s + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '');

/** The pledge wording from the research note, filled in. The office can change it before the appeal opens. */
function suggestedMatchWording(a) {
  const cap = a.match_cap_pence != null ? pounds(a.match_cap_pence) : '£[cap]';
  const from = a.starts_on ? niceDate(ymd(a.starts_on)) : '[start date]';
  const to = (a.match_ends_on || a.ends_on) ? niceDate(ymd(a.match_ends_on || a.ends_on)) : '[end date]';
  return `For every £1 our families give between ${from} and ${to}, Your Nursery will add another £1 from the nursery’s own funds, up to a total of ${cap}. `
    + `If families give more than ${cap}, every extra pound still goes in full; only our top-up stops at ${cap}. `
    + 'Our contribution comes from the nursery, not from fees. We will share the final total in January.';
}

/** Is this live appeal showing to families today? (live, and not past its end date) */
function showing(a, today) {
  if (!a || a.status !== 'live') return false;
  const t = today || todayLondon();
  if (a.starts_on && ymd(a.starts_on) > t) return false;
  // families keep the page for a week after the end date, so the totals can be read
  if (a.ends_on && daysBetween(ymd(a.ends_on), t) > 7) return false;
  return true;
}

/**
 * Everything counted for one appeal. Counts and amounts only.
 * money_pence: every money row. match_base_pence: the money rows dated inside the match window.
 */
async function totals(db, a) {
  const id = a.id;
  const [needs, items, pledges, money, paid] = await Promise.all([
    db.query(`SELECT n.id, n.category, n.age_band, n.label, n.target_count, n.note, n.sort,
                     coalesce((SELECT sum(g.quantity) FROM fundraising_gifts g WHERE g.need_id = n.id AND g.kind = 'items' AND g.voided_at IS NULL), 0)::int AS received,
                     coalesce((SELECT sum(g.quantity) FROM fundraising_gifts g WHERE g.need_id = n.id AND g.kind = 'pledge' AND g.voided_at IS NULL), 0)::int AS pledged
                FROM fundraising_needs n WHERE n.appeal_id = $1 AND n.archived_at IS NULL ORDER BY n.sort, n.id`, [id]),
    db.query(`SELECT category, coalesce(sum(quantity), 0)::int AS n FROM fundraising_gifts
               WHERE appeal_id = $1 AND kind = 'items' AND voided_at IS NULL GROUP BY category`, [id]),
    db.query(`SELECT category, coalesce(sum(quantity), 0)::int AS n, count(DISTINCT lower(parent_email))::int AS families FROM fundraising_gifts
               WHERE appeal_id = $1 AND kind = 'pledge' AND voided_at IS NULL GROUP BY category`, [id]),
    db.query(`SELECT coalesce(sum(amount_pence), 0)::int AS total,
                     coalesce(sum(amount_pence) FILTER (WHERE ($2::date IS NULL OR given_on >= $2::date) AND ($3::date IS NULL OR given_on <= $3::date)), 0)::int AS in_window,
                     count(*)::int AS n
                FROM fundraising_gifts WHERE appeal_id = $1 AND kind = 'money' AND voided_at IS NULL`,
      [id, a.starts_on ? ymd(a.starts_on) : null, (a.match_ends_on || a.ends_on) ? ymd(a.match_ends_on || a.ends_on) : null]),
    db.query(`SELECT id, families_total_pence, cap_pence, match_pence, paid_on, paid_ref, paid_to, recorded_at
                FROM fundraising_match_ledger WHERE appeal_id = $1 AND voided_at IS NULL`, [id]),
  ]);
  const got = new Map(items.rows.map(r => [r.category, r.n]));
  const pl = new Map(pledges.rows.map(r => [r.category, r]));
  const byCat = CATEGORIES.map(c => {
    const ns = needs.rows.filter(n => n.category === c.key);
    const targeted = ns.filter(n => n.target_count != null);
    return {
      key: c.key, label: c.label, icon: c.icon, hint: c.hint,
      needs: ns.map(n => ({ id: n.id, label: n.label, age_band: n.age_band, age_label: AGE.get(n.age_band).label, target: n.target_count, received: n.received, pledged: n.pledged, note: n.note })),
      target: targeted.length ? targeted.reduce((s, n) => s + n.target_count, 0) : null,
      received: got.get(c.key) || 0,
      pledged: (pl.get(c.key) || {}).n || 0,
    };
  }).filter(c => c.needs.length || c.received || c.pledged);
  const money_pence = money.rows[0].total, base = money.rows[0].in_window;
  const cap = a.match_on && a.match_cap_pence != null ? a.match_cap_pence : 0;
  const match_pence = a.match_on ? Math.min(base, cap) : 0;
  const p = paid.rows[0] || null;
  return {
    categories: byCat,
    items_received: byCat.reduce((s, c) => s + c.received, 0),
    items_target: byCat.some(c => c.target != null) ? byCat.reduce((s, c) => s + (c.target || 0), 0) : null,
    items_pledged: byCat.reduce((s, c) => s + c.pledged, 0),
    pledging_families: (await db.query(`SELECT count(DISTINCT lower(parent_email))::int AS n FROM fundraising_gifts
        WHERE appeal_id = $1 AND kind = 'pledge' AND voided_at IS NULL AND parent_email IS NOT NULL`, [id])).rows[0].n,
    money_pence, money_rows: money.rows[0].n, match_base_pence: base,
    match_on: !!a.match_on, match_cap_pence: a.match_on ? a.match_cap_pence : null, match_pence,
    match_left_pence: a.match_on ? Math.max(0, cap - match_pence) : null,
    match_paid: p ? { id: p.id, families_total_pence: p.families_total_pence, cap_pence: p.cap_pence, match_pence: p.match_pence, paid_on: ymd(p.paid_on), paid_ref: p.paid_ref, paid_to: p.paid_to } : null,
  };
}

/** The dates a card or a page needs, worked out once. */
function clock(a, today) {
  const t = today || todayLondon();
  const end = a.ends_on ? ymd(a.ends_on) : null, start = a.starts_on ? ymd(a.starts_on) : null;
  return {
    today: t,
    days_left: end ? Math.max(0, daysBetween(t, end)) : null,
    ended: end ? t > end : false,
    not_started: start ? t < start : false,
  };
}

/** Why this appeal cannot be opened to families yet. Empty = it can. */
function publishBlockers(a, needCount) {
  const why = [];
  if (!clean(a.title, 200)) why.push('Give it a title.');
  if (!clean(a.why, 4000)) why.push('Write the “why”.');
  else if (!a.why_approved_at) why.push('the owner has not approved the “why” yet.');
  if (!a.starts_on || !a.ends_on) why.push('Set the start and end dates.');
  else if (ymd(a.ends_on) < ymd(a.starts_on)) why.push('The end date is before the start date.');
  else if (ymd(a.ends_on) < todayLondon()) why.push('The end date has passed.');
  if (!needCount && !a.giving_url) why.push('Add at least one thing that is needed, or a giving link.');
  if (needCount && (!clean(a.dropoff_place, 300) || !clean(a.dropoff_times, 300))) why.push('Say where and when families can drop things off.');
  if (a.match_on) {
    if (a.match_cap_pence == null || a.match_cap_pence <= 0) why.push('The match is on: set its cap in pounds.');
    if (!clean(a.match_wording, 2000)) why.push('The match is on: write its wording.');
    if (!a.giving_url) why.push('The match is on: add the giving link, so there is money to match.');
  }
  return why;
}

/** "Shop and support us": the four settings, read as one object. */
async function shop(db) {
  const { rows } = await db.query(`SELECT key, value FROM settings WHERE key IN
    ('fundraising_shop_link','fundraising_shop_cause_name','fundraising_shop_raised_pence','fundraising_shop_raised_on')`);
  const v = Object.fromEntries(rows.map(r => [r.key, r.value || '']));
  const link = httpsUrl(v.fundraising_shop_link) || null;
  const raised = /^\d+$/.test(v.fundraising_shop_raised_pence || '') ? parseInt(v.fundraising_shop_raised_pence, 10) : null;
  return {
    link, on: !!link,
    cause_name: v.fundraising_shop_cause_name || null,
    raised_pence: raised,
    raised_on: isDate(v.fundraising_shop_raised_on) ? v.fundraising_shop_raised_on : null,
  };
}

/** The live appeal row, or null. */
async function liveAppeal(db) {
  const { rows } = await db.query(`SELECT * FROM fundraising_appeals WHERE status = 'live' LIMIT 1`);
  return rows[0] || null;
}

module.exports = {
  CATEGORIES, CAT, AGE_BANDS, AGE, METHODS, METHOD, DEFAULT_ITEM_RULES, CHRISTMAS_NEEDS,
  isDate, clean, httpsUrl, toPence, pounds, todayLondon, ymd, daysBetween, niceDate,
  suggestedMatchWording, showing, totals, clock, publishBlockers, shop, liveAppeal,
};
