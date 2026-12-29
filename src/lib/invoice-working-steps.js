'use strict';

const gbp = p => {
  const n = Math.abs(Number(p) || 0) / 100;
  return '£' + n.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
const signed = p => (Number(p) < 0 ? '−' : '') + gbp(p);
const num = v => (v === null || v === undefined || v === '' ? null : Number(v));
const close = (a, b) => a != null && b != null && Math.abs(Math.round(a) - Math.round(b)) <= 2;
const fmtN = n => String(Math.round(Number(n) * 100) / 100);

function kindOf(li) {
  const c = li.category || li.statutory_category || '';
  if ((c === 'funded_entitlement_hours' || li.is_deduction) && (li.unit_label || 'hours') === 'hours') return 'funded';
  if (li.is_credit || c === 'account_credit') return 'credit';
  if (c === 'food') return 'consumables';
  if (c === 'discount' || li.is_discount) return 'discount';
  if (li.is_extra_session) return 'extra';
  if (c === 'additional_private_paid_hours' || c === 'additional_paid_hours') return 'childcare';
  return 'other';
}

function stepFor(li, meal) {
  const what = li.label || li.item || li.description || 'Charge';
  const q = num(li.quantity);
  const u = num(li.unit_pence != null ? li.unit_pence : (li.rate != null ? Math.round(Number(li.rate) * 100) : null));
  const a = Math.round(Number(li.amount_pence) || 0);
  const note = (li.note || '').trim();
  const unit = li.unit_label || '';
  const kind = kindOf(li);
  let sum = null;

  if (kind === 'childcare' && unit === 'days/week' && q && u) {
    const monthly = q * u * 52 / 12;
    const base = `${fmtN(q)} day${q === 1 ? '' : 's'} a week × ${gbp(u)} a day × 52 weeks ÷ 12 months`;
    const part = note.match(/for (\d+) of the (\d+) weekdays/);
    if (close(monthly, a)) sum = base;
    else if (part && close(monthly * Number(part[1]) / Number(part[2]), a)) {
      sum = `${base} = ${gbp(monthly)} a month, × ${part[1]} of the ${part[2]} weekdays this month`;
    }
  } else if (kind === 'funded' && q && u) {
    const wk = note.match(/([\d.]+)\s*hrs\/wk/);
    // The generator multiplies the unrounded monthly hours (e.g. 94.987) by the rate and stores the hours
    // rounded to 2dp, so hours × rate can be a few pence from the stored amount: allow that rounding.
    if (Math.abs(q * u - a) <= Math.abs(u) / 100 + 2) {
      sum = (wk ? `${wk[1]} funded hours a week × 52 ÷ 12 = ` : '') +
        `${fmtN(q)} funded hours this month × ${gbp(u)} an hour — taken off, because funded hours are free`;
    }
  } else if (kind === 'consumables') {
    const wk = note.match(/£([\d,.]+)\s*a week/);
    const weekly = wk ? Math.round(Number(wk[1].replace(/,/g, '')) * 100) : null;
    if (weekly != null && close(weekly * 52 / 12, a)) {
      sum = `${gbp(weekly)} a week × 52 ÷ 12`;
      if (meal && meal.basis) {
        const bands = [['2-year-old', meal.rate2Pence], ['3–4-year-old', meal.rate34Pence]].filter(b => b[1]);
        const hit = bands.find(([, r]) => r === weekly);
        if (hit) sum += ` (the ${hit[0]} funding rate for ${fmtN(meal.basis)} funded hours a week)`;
        else {
          const scaled = bands.map(([n, r]) => [n, r, weekly / r * meal.basis]).find(b => b[2] > 0 && b[2] < meal.basis);
          if (scaled) sum += ` (${gbp(scaled[1])} a week for ${fmtN(meal.basis)} funded hours, the ${scaled[0]} rate, scaled to the ${fmtN(scaled[2])} funded hours used)`;
        }
      }
    } else if (unit === 'sessions' && q && u && close(q * u, a)) sum = `${fmtN(q)} sessions × ${gbp(u)}`;
  } else if (kind === 'discount') {
    sum = li.description && li.description !== what ? li.description : null;
  } else if (kind === 'childcare' && unit === 'sessions' && q && u && close(q * u, a)) {
    sum = `${fmtN(q)} sessions this month × ${gbp(u)} a day (a part month is billed by the days actually booked)`;
  } else if (kind === 'credit' || (q === 1 && close(u, a))) {
    sum = null;                                    // a one-off amount: the label says what it is
  } else if (q && u && close(q * u, a)) {
    sum = `${fmtN(q)} ${unit || ''}`.trim() + ` × ${signed(u)}`;
  }

  return { kind, what, sum, note: sum ? null : (note || null), amount_pence: a, amount: signed(a) };
}

/**
 * @param lineItems    invoices.line_items (array)
 * @param amountPence  invoices.amount_pence
 * @param opts.meal    { rate2Pence, rate34Pence, basis } from settings (optional; only adds a sentence)
 * @returns { steps, lines_total_pence, total_pence, adds_up } or null when there are no lines
 */
function buildWorkingSteps(lineItems, amountPence, opts = {}) {
  const raw = Array.isArray(lineItems) ? lineItems : [];
  const steps = raw
    .filter(li => li && (Math.round(Number(li.amount_pence) || 0) !== 0 || li.note))
    .filter(li => !(raw.length > 1 && /^credit note$/i.test(li.label || '') && Math.abs(Number(li.amount_pence)) <= 1))
    .map(li => stepFor(li, opts.meal));
  if (!steps.length) return null;
  const order = { childcare: 0, extra: 1, funded: 2, consumables: 3, other: 4, discount: 5, credit: 6 };
  steps.sort((x, y) => (order[x.kind] ?? 9) - (order[y.kind] ?? 9));
  const linesTotal = steps.reduce((s, x) => s + x.amount_pence, 0);
  const total = Math.round(Number(amountPence) || 0);
  return { steps, lines_total_pence: linesTotal, total_pence: total, total: signed(total), adds_up: linesTotal === total };
}

module.exports = { buildWorkingSteps };
