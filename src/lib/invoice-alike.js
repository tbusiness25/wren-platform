'use strict';
const gbp = p => (p < 0 ? '-' : '') + '£' + (Math.abs(p) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pence = li => Math.round(Number(li && li.amount_pence) || 0);

const PARTS = [['childcare', 'childcare'], ['funding', 'the funding taken off'], ['consumables', 'consumables'], ['discount', 'discounts'], ['credit', 'account credit'], ['other', 'extras']];
function partOf(li) {
  const c = String(li.category || ''), l = String(li.label || '').toLowerCase();
  if (li.is_credit || c === 'account_credit') return 'credit';
  if (li.is_discount || c === 'discount' || /discount/.test(l)) return 'discount';
  if (li.is_deduction || li.is_funded || c === 'funded_entitlement_hours') return 'funding';
  if (/consumable/.test(l) || c === 'non_food_consumables') return 'consumables';
  if (c === 'additional_private_paid_hours' && /^childcare\b/.test(l)) return 'childcare';
  return 'other';
}
/** What a bill is made of: pence per part, and the childcare day rate when there is exactly one childcare line. */
function shape(lines) {
  const s = { childcare: 0, funding: 0, consumables: 0, discount: 0, credit: 0, other: 0, rate: null };
  const care = [];
  for (const li of lines || []) { const p = partOf(li); s[p] += pence(li); if (p === 'childcare') care.push(li); }
  if (care.length === 1 && Number(care[0].unit_pence)) s.rate = Number(care[0].unit_pence);
  s.set_by_hand = care.some(li => li.price_overridden);   // a manager set this child's price on purpose
  return s;
}

/**
 * bills = [{ id, key, amount_pence, lines, skip }]. `key` says which bills should match; `skip` leaves a bill out (part of a month, a room move).
 * Returns Map(id -> { level, text, others }) for the odd ones out. A group needs three bills or more and a clear majority, so two different
 * bills never accuse each other.
 */
function alike(bills) {
  const groups = new Map(), out = new Map();
  for (const b of bills || []) if (b.key && !b.skip) { if (!groups.has(b.key)) groups.set(b.key, []); groups.get(b.key).push(b); }
  for (const g of groups.values()) {
    if (g.length < 3) continue;
    // compare the bill before discounts and credits: those are each family's own
    const core = b => { const s = b.shape || (b.shape = shape(b.lines)); return s.childcare + s.funding + s.consumables; };
    const tally = new Map(); g.forEach(b => tally.set(core(b), (tally.get(core(b)) || 0) + 1));
    const [usual, n] = [...tally.entries()].sort((a, b) => b[1] - a[1])[0];
    if (n < 2 || n * 2 <= g.length) continue;
    const model = g.find(b => core(b) === usual).shape;
    for (const b of g) {
      if (core(b) === usual) continue;
      const s = b.shape, why = [];
      for (const [k, name] of PARTS) {
        if (!['childcare', 'funding', 'consumables'].includes(k) || s[k] === model[k]) continue;
        if (k === 'childcare' && s.rate && model.rate && s.rate !== model.rate) why.push(`the day rate is ${gbp(s.rate)}, theirs is ${gbp(model.rate)}`);
        else if (k === 'consumables' && !s[k]) why.push(`no consumables, theirs is ${gbp(model[k])}`);
        else if (k === 'consumables' && !model[k]) why.push(`consumables of ${gbp(s[k])}, theirs has none`);
        else if (k === 'funding') why.push(`${gbp(Math.abs(s[k]))} of funding taken off, theirs is ${gbp(Math.abs(model[k]))}`);
        else why.push(`${name} is ${gbp(s[k])}, theirs is ${gbp(model[k])}`);
      }
      const d = core(b) - usual;
      // on purpose already: a price a manager set, or a family that opted out of consumables. Worth reading, not worth stopping for.
      const meant = s.funding === model.funding && (s.childcare === model.childcare || s.set_by_hand) && (s.consumables === model.consumables || b.opted_out);
      out.set(b.id, { others: n, difference_pence: d, level: meant ? 'info' : 'warn',
        text: `${gbp(Math.abs(d))} ${d > 0 ? 'more' : 'less'} than the ${n} other bills for the same room, days, age and funding: ${why.join('; ')}.${meant ? (s.set_by_hand ? ' A manager set this price.' : ' The family opted out of consumables.') : ''}` });
    }
  }
  return out;
}

const pad = n => String(n).padStart(2, '0');
/** What each child in the run is booked and funded for this month, so alike() knows which bills to compare. Map(child_id -> { key, skip, opted_out }). */
async function keysFor(db, childIds, year, month) {
  const first = `${year}-${pad(month)}-01`, last = `${year}-${pad(month)}-${pad(new Date(Date.UTC(year, month, 0)).getUTCDate())}`;
  const { rows } = await db.query(`
    SELECT c.id, to_char(c.date_of_birth,'YYYY-MM-DD') AS dob,
           (c.start_date > $2::date OR (c.leave_date IS NOT NULL AND c.leave_date < $3::date)) AS part_month,
           b.room_id, b.days, b.n AS patterns, cf.funding_type, COALESCE(cf.universal_hours_week,0) + COALESCE(cf.extended_hours_week,0) AS hours,
           cf.stretched_funding, cf.eylog_hours_basis, c.funding_billing_mode, c.stretch_weeks,
           EXISTS (SELECT 1 FROM child_fee_optouts o WHERE o.child_id = c.id AND o.opted_out AND o.status = 'approved') AS opted_out
      FROM children c
      LEFT JOIN LATERAL (SELECT id FROM funding_terms WHERE is_current ORDER BY start_date DESC LIMIT 1) t ON true
      LEFT JOIN child_funding cf ON cf.child_id = c.id AND cf.term_id = t.id
      LEFT JOIN LATERAL (
        SELECT (array_agg(bb.room_id ORDER BY bb.start_date DESC))[1] AS room_id, count(*)::int AS n,
               (array_agg(bb.mon::int + bb.tue::int + bb.wed::int + bb.thu::int + bb.fri::int ORDER BY bb.start_date DESC))[1] AS days
          FROM child_bookings bb WHERE bb.child_id = c.id AND bb.is_active AND bb.start_date <= $3::date AND (bb.end_date IS NULL OR bb.end_date >= $2::date)) b ON true
     WHERE c.id = ANY($1::int[])`, [childIds, first, last]);
  let floors = {};
  try { const { rows: [f] } = await db.query(`SELECT value FROM settings WHERE key = 'room_min_fee_band'`); floors = f ? JSON.parse(f.value || '{}') || {} : {}; } catch (_) { floors = {}; }
  const { ageBandOn } = require('../services/itemised-billing'), ORDER = ['under_2', '2yo', '3_4yo'], out = new Map();
  for (const r of rows) {
    let band = r.dob ? ageBandOn(r.dob, first) : null;
    const floor = floors[String(r.room_id)];
    if (band && floor && ORDER.indexOf(band) < ORDER.indexOf(floor)) band = floor;
    const funded = r.funding_type && r.funding_type !== 'none' && Number(r.hours) > 0;
    out.set(Number(r.id), { skip: !!r.part_month || Number(r.patterns) !== 1 || !r.days || !band, opted_out: !!r.opted_out,
      key: [r.room_id, r.days, band, funded ? [r.funding_type, Number(r.hours), r.stretched_funding, r.eylog_hours_basis, r.funding_billing_mode, r.stretch_weeks].join('/') : 'no funding'].join('|') });
  }
  return out;
}

/** Children booked in for part of the month with no live bill for it: [{ child_id, initials, text }]. `named` = children the run already says it could not bill. */
async function noBill(db, year, month, named = []) {
  const first = `${year}-${pad(month)}-01`, last = `${year}-${pad(month)}-${pad(new Date(Date.UTC(year, month, 0)).getUTCDate())}`;
  const { rows } = await db.query(`
    SELECT c.id AS child_id, c.status, upper(left(COALESCE(c.first_name,''),1) || left(COALESCE(c.last_name,''),1)) AS initials
      FROM children c
     WHERE COALESCE(c.is_demo,false) = false AND (c.is_active OR (c.status IN ('active','pending','confirmed') AND c.start_date IS NOT NULL))
       AND (c.start_date IS NULL OR c.start_date <= $4::date) AND (c.leave_date IS NULL OR c.leave_date >= $3::date)
       AND EXISTS (SELECT 1 FROM child_bookings b WHERE b.child_id = c.id AND b.is_active AND (b.mon OR b.tue OR b.wed OR b.thu OR b.fri)
                      AND b.start_date <= $4::date AND (b.end_date IS NULL OR b.end_date >= $3::date))
       AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.child_id = c.id AND i.period_year = $1 AND i.period_month = $2 AND i.status NOT IN ('written_off','credit_note'))
       AND NOT (c.id = ANY($5::int[]))
     ORDER BY c.id`, [year, month, first, last, named]);
  return rows.map(r => ({ child_id: Number(r.child_id), initials: r.initials || '',
    text: r.status === 'active' ? 'Booked in for this month and has no bill. Press Prepare again.' : 'Booked in for this month, but their record is not marked active, so no bill is raised. Check whether they have started.' }));
}

module.exports = { partOf, shape, alike, keysFor, noBill };
