'use strict';
const S = require('./index');

const SENDABLE = `
  i.period_year=$1 AND i.period_month=$2
  AND i.credit_note_for_id IS NULL AND i.sent_at IS NULL
  AND i.status IN ('draft','sent','overdue')
  AND i.eylog_ref IS NULL
  AND NOT EXISTS (SELECT 1 FROM invoices cn WHERE cn.credit_note_for_id = i.id)`;

function ym(period) {
  const m = /^(\d{4})-(\d{2})$/.exec(period || '');
  if (!m) throw new Error('invoices period must be YYYY-MM');
  return { y: Number(m[1]), m: Number(m[2]) };
}

async function schedule(db, period, dates, ctx = {}) {
  const { y, m } = ym(period);
  const p = S.prevMonth(y, m);                 // drafted and sent in the month BEFORE the service month
  return {
    title: `${S.periodLabel(period)} invoices`,
    draft_on: S.ymdOf(p.y, p.m, dates.invoices.draft_dom),
    send_on: S.ymdOf(p.y, p.m, dates.invoices.send_dom),
  };
}

/** The bills this pack would email: positive, unsent, not credited, Wren's own. */
async function sendable(db, period) {
  const { y, m } = ym(period);
  const { rows } = await db.query(
    `SELECT i.id, i.child_id, i.amount_pence::int AS p,
            md5(lower(coalesce(i.bill_payer_email,'')) || '|' || coalesce(i.line_items::text,'')) AS h
       FROM invoices i WHERE ${SENDABLE} AND i.amount_pence > 0 ORDER BY i.id`, [y, m]);
  return rows;
}
async function fingerprint(db, pack) {
  const rows = await sendable(db, pack.period);
  const detail = {};
  for (const r of rows) detail[r.id] = { p: r.p, h: r.h, c: r.child_id };
  return { hash: S.sha(rows.map(r => `${r.id}:${r.p}:${r.h}`).join('\n')), detail };
}
function diff(a, b) {
  const out = { added: [], removed: [], amount_changed: [], other_changed: [] };
  for (const id of Object.keys(b)) {
    if (!a[id]) out.added.push({ id: Number(id), pence: b[id].p });
    else if (a[id].p !== b[id].p) out.amount_changed.push({ id: Number(id), from_pence: a[id].p, to_pence: b[id].p });
    else if (a[id].h !== b[id].h) out.other_changed.push({ id: Number(id) });
  }
  for (const id of Object.keys(a)) if (!b[id]) out.removed.push({ id: Number(id), pence: a[id].p });
  return out;
}
function diffText(h) {
  const bits = [];
  if (h.amount_changed.length) bits.push('Amount changed: ' + h.amount_changed.map(x => `bill ${x.id} ${S.gbp(x.from_pence)} → ${S.gbp(x.to_pence)}`).join(', ') + '.');
  if (h.added.length) bits.push('New since the tick: ' + h.added.map(x => `bill ${x.id} (${S.gbp(x.pence)})`).join(', ') + '.');
  if (h.removed.length) bits.push('No longer in the run: ' + h.removed.map(x => `bill ${x.id} (${S.gbp(x.pence)})`).join(', ') + '.');
  if (h.other_changed.length) bits.push('Lines or the bill payer changed (same total): ' + h.other_changed.map(x => `bill ${x.id}`).join(', ') + '.');
  return bits.join(' ') || 'The set of bills changed.';
}

async function build(db, pack, ctx = {}) {
  const { y, m } = ym(pack.period);
  const fin = require('../../routes/finance-invoices');
  const PRICING = require('../invoice-pricing');
  const owner = await S.staffUser(db, (await S.ownerIds(db))[0]);
  const checks = [];
  const first = S.ymdOf(y, m, 1);
  const last = S.ymdOf(y, m, new Date(Date.UTC(y, m, 0)).getUTCDate());

  // 1. The run. A child who already has a bill for the month is skipped by the run itself,
  //    so a second pass creates nothing new.
  let created = [], runFailed = [];
  if (ctx.generate !== false) {
    const r = await S.callRoute(fin, 'post', '/generate', { body: { year: y, month: m, preview: false }, user: owner });
    if (r.status >= 400) throw new Error('invoice run refused: ' + ((r.body && r.body.error) || r.status));
    created = (r.body.invoices || []).map(i => i.id).filter(Boolean);
    runFailed = (r.body.failed || []).map(f => ({ type: 'child', id: f.child_id, note: 'the run could not price this child' }));
    if (created.length) {
      await db.query(`UPDATE invoices SET status='draft', updated_at=now() WHERE id = ANY($1::int[]) AND status='sent' AND sent_at IS NULL`, [created]);
    }
  }
  checks.push({ key: 'run', label: 'The invoice run priced every child', result: runFailed.length ? 'fail' : 'pass',
    count: runFailed.length, items: runFailed, note: `${created.length} new draft bill${created.length === 1 ? '' : 's'} made on this pass.` });

  // 2. The numbers
  const { rows: bills } = await db.query(
    `SELECT i.id, i.child_id, i.amount_pence::int AS p, i.status, i.line_items, i.room_id, i.sent_at IS NOT NULL AS sent
       FROM invoices i
      WHERE i.period_year=$1 AND i.period_month=$2 AND i.credit_note_for_id IS NULL
        AND i.status NOT IN ('written_off','credit_note')
        AND NOT EXISTS (SELECT 1 FROM invoices cn WHERE cn.credit_note_for_id = i.id)
      ORDER BY i.id`, [y, m]);
  const toSend = await sendable(db, pack.period);
  const total = toSend.reduce((a, r) => a + r.p, 0);
  const pm = S.prevMonth(y, m);
  const { rows: lastRows } = await db.query(
    `SELECT i.id, i.child_id, i.amount_pence::int AS p, i.line_items
       FROM invoices i
      WHERE i.period_year=$1 AND i.period_month=$2 AND i.credit_note_for_id IS NULL
        AND i.status NOT IN ('written_off','credit_note')
        AND NOT EXISTS (SELECT 1 FROM invoices cn WHERE cn.credit_note_for_id = i.id)`, [pm.y, pm.m]);
  const lastTotal = lastRows.filter(r => r.p > 0).reduce((a, r) => a + r.p, 0);
  const lastByChild = new Map(lastRows.map(r => [r.child_id, r]));

  let feeItems = [], moveItems = [], consItems = [], exemptCount = 0, engineNote = '';
  try {
    const FE = fin.__feeEngine;
    const IBX = require('../../services/itemised-billing');
    const { rows: [term] } = await db.query(`SELECT id FROM funding_terms WHERE is_current = true ORDER BY start_date DESC LIMIT 1`);
    const { rows: kids } = await db.query(FE.LEGACY_CHILD_SELECT, [term ? term.id : null, y, m]);
    await FE.applyFeeBandRule(db, kids, y, m);
    let exempt = [1], consEnabled = false;
    try { const v = JSON.parse(await S.getSetting(db, 'consumables_exempt_room_ids', '[1]')); if (Array.isArray(v)) exempt = v.map(Number); } catch (_) {}
    consEnabled = String(await S.getSetting(db, 'consumables_enabled', '')).toLowerCase() === 'true';
    const billByChild = new Map(bills.map(b => [b.child_id, b]));
    let audited = 0;
    for (const c of kids) {
      const bill = billByChild.get(c.id);
      if (!bill) continue;
      audited++;
      const lines = Array.isArray(bill.line_items) ? bill.line_items : [];
      const childcare = lines.filter(li => PRICING.lineKind(li) === 'childcare');
      const raw = c.date_of_birth ? IBX.ageBandOn(c.date_of_birth, first) : null;
      if (Number(c.booked_days) > 0 && c.day_rate_pence == null) feeItems.push({ type: 'child', id: c.id, invoice_id: bill.id, note: 'no day rate for this child\'s age band' });
      else if (c.price_override_id) feeItems.push({ type: 'child', id: c.id, invoice_id: bill.id, note: `priced by hand (price override ${c.price_override_id}), ${S.gbp(c.day_rate_pence)} a day against ${S.gbp(c.catalogue_day_rate_pence)} in the fee list`, info: true });
      else if (!c.room_move && childcare.length === 1 && childcare[0].unit_pence != null && c.day_rate_pence != null
               && /day/i.test(String(childcare[0].unit_label || 'day')) && Number(childcare[0].unit_pence) !== Number(c.day_rate_pence)) {
        feeItems.push({ type: 'child', id: c.id, invoice_id: bill.id, note: `billed ${S.gbp(childcare[0].unit_pence)} a day; today's band (${c.fee_band || 'unknown'}) is ${S.gbp(c.day_rate_pence)}` });
      }
      if (raw && c.fee_band && raw !== c.fee_band) feeItems.push({ type: 'child', id: c.id, invoice_id: bill.id, note: `room floor applied: age band ${raw}, billed as ${c.fee_band}`, info: true });
      const ch = IBX.bandChangeInMonth ? IBX.bandChangeInMonth(c.date_of_birth, y, m) : null;
      if (ch) feeItems.push({ type: 'child', id: c.id, invoice_id: bill.id, note: `moves from ${ch.before} to ${ch.after} on ${S.niceDate(ch.effective_iso)}; billed on the band at the 1st`, info: true });
      if (c.room_move) {
        const ok = childcare.length >= 2;
        moveItems.push({ type: 'child', id: c.id, invoice_id: bill.id, bad: !ok,
          note: `room change in the week of ${S.niceDate(c.room_move.split_iso)}: ${c.room_move.weekdays_before} of ${c.room_move.weekdays_total} weekdays at the old room's rate` + (ok ? '' : '. The bill does NOT show two childcare lines') });
      }
      const inExempt = exempt.includes(Number(c.booking_room_id || c.room_id));
      const hasCons = lines.some(li => PRICING.lineKind(li) === 'consumables');
      if (inExempt) { exemptCount++; if (hasCons) consItems.push({ type: 'child', id: c.id, invoice_id: bill.id, note: 'in an exempt room but the bill has a consumables line' }); }
    }
    engineNote = `${audited} billed children checked against the fee engine. Consumables are ${consEnabled ? 'on' : 'off'}; ${exemptCount} billed children are in an exempt room.`;
  } catch (e) {
    checks.push({ key: 'fee_band', label: 'Fee-band audit', result: 'fail', count: 1, items: [], note: 'The audit could not run: ' + String(e.message).slice(0, 160) });
  }
  const realFee = feeItems.filter(i => !i.info);
  if (engineNote) {
    checks.push({ key: 'fee_band', label: 'Fee-band audit: every child\'s day rate matches their band', result: realFee.length ? 'flag' : 'pass',
      count: realFee.length, items: feeItems, note: engineNote });
    checks.push({ key: 'room_move', label: 'Room moves are split at the week the child moves', result: moveItems.some(i => i.bad) ? 'flag' : 'pass',
      count: moveItems.filter(i => i.bad).length, items: moveItems, note: `${moveItems.length} child${moveItems.length === 1 ? '' : 'ren'} change room or pattern this month.` });
    checks.push({ key: 'consumables', label: 'No consumables charge in an exempt room', result: consItems.length ? 'flag' : 'pass',
      count: consItems.length, items: consItems, note: `${exemptCount} billed children are exempt.` });
  }

  // 4. Zero and negative bills (never emailed by this pack)
  const zero = bills.filter(b => !b.sent && b.p <= 0).map(b => ({ type: 'child', id: b.child_id, invoice_id: b.id, note: b.p < 0 ? `credit balance ${S.gbp(b.p)}` : 'a bill for £0' }));
  checks.push({ key: 'zero', label: 'No £0 or negative bills', result: zero.length ? 'flag' : 'pass', count: zero.length, items: zero,
    note: zero.length ? 'These are left out of the send.' : '' });

  // 5. Bookings with no bill, and bills with no booking
  const { rows: booked } = await db.query(
    `SELECT DISTINCT c.id FROM children c JOIN child_bookings b ON b.child_id=c.id
      WHERE c.status='active' AND COALESCE(c.is_demo,false)=false AND b.is_active
        AND COALESCE(b.extra_session,false)=false
        AND (b.mon OR b.tue OR b.wed OR b.thu OR b.fri)
        AND b.start_date <= $2::date AND (b.end_date IS NULL OR b.end_date >= $1::date)
        AND (c.leave_date IS NULL OR c.leave_date >= $1::date) AND (c.start_date IS NULL OR c.start_date <= $2::date)`, [first, last]);
  const billed = new Set(bills.map(b => b.child_id)), bookedSet = new Set(booked.map(r => r.id));
  const noBill = [...bookedSet].filter(id => !billed.has(id)).map(id => ({ type: 'child', id, note: 'has a booking this month but no bill' }));
  const noBooking = bills.filter(b => !b.sent && !bookedSet.has(b.child_id)).map(b => ({ type: 'child', id: b.child_id, invoice_id: b.id, note: `billed ${S.gbp(b.p)} with no booking this month` }));
  checks.push({ key: 'booking_no_bill', label: 'Every child with a booking has a bill', result: noBill.length ? 'flag' : 'pass', count: noBill.length, items: noBill });
  checks.push({ key: 'bill_no_booking', label: 'Every bill has a booking behind it', result: noBooking.length ? 'flag' : 'pass', count: noBooking.length, items: noBooking });

  // 6. Duplicates: two bills for one child, or one child on the register twice
  const seen = new Map(), dupItems = [];
  for (const b of bills) { if (seen.has(b.child_id)) dupItems.push({ type: 'child', id: b.child_id, invoice_id: b.id, note: `two bills for this month (bills ${seen.get(b.child_id)} and ${b.id})` }); else seen.set(b.child_id, b.id); }
  const { rows: twins } = await db.query(
    `SELECT array_agg(c.id ORDER BY c.id) AS ids FROM children c
      WHERE c.id = ANY($1::int[]) AND c.date_of_birth IS NOT NULL
      GROUP BY lower(btrim(c.first_name)), lower(btrim(c.last_name)), c.date_of_birth HAVING count(*) > 1`, [[...billed]]);
  for (const t of twins) dupItems.push({ type: 'child', id: t.ids[0], note: `the same child looks to be on the register twice (child ids ${t.ids.join(', ')}), both billed` });
  checks.push({ key: 'duplicates', label: 'No child billed twice', result: dupItems.length ? 'flag' : 'pass', count: dupItems.length, items: dupItems });

  // 7. More than 25% different from last month, with the reason
  const jumps = [];
  for (const b of bills) {
    if (b.sent || b.p <= 0) continue;
    const prev = lastByChild.get(b.child_id);
    if (!prev) { continue; }
    if (prev.p <= 0) continue;
    const pct = Math.round(((b.p - prev.p) / prev.p) * 100);
    if (Math.abs(pct) <= 25) continue;
    let why = '';
    try {
      const r = PRICING.changeReason(Array.isArray(prev.line_items) ? prev.line_items : [], Array.isArray(b.line_items) ? b.line_items : []);
      const codes = (r && r.codes) || [];
      why = codes.map(c => PRICING.CODE_LABEL[c] || c).join(', ');
    } catch (_) {}
    jumps.push({ type: 'child', id: b.child_id, invoice_id: b.id, note: `${S.gbp(prev.p)} last month, ${S.gbp(b.p)} now (${pct > 0 ? '+' : ''}${pct}%)` + (why ? `. Reason: ${why}` : '') });
  }
  const firstBills = bills.filter(b => !b.sent && b.p > 0 && !lastByChild.has(b.child_id)).length;
  checks.push({ key: 'jump', label: 'No bill is more than 25% different from last month', result: jumps.length ? 'flag' : 'pass', count: jumps.length, items: jumps,
    note: `${firstBills} bill${firstBills === 1 ? ' is' : 's are'} for a child with no bill last month.` });

  // 8. Two funding terms covering the same month (a child funded on the other one is billed in full)
  try {
    const { rows: shadow } = await db.query(
      `SELECT cf.child_id FROM child_funding cf JOIN funding_terms t ON t.id = cf.term_id
        WHERE COALESCE(t.is_current,false)=false AND t.start_date <= $2::date AND t.end_date >= $1::date
          AND cf.funding_type IS NOT NULL AND cf.funding_type <> 'none' AND cf.child_id = ANY($3::int[])
          AND NOT EXISTS (SELECT 1 FROM child_funding c2 JOIN funding_terms t2 ON t2.id=c2.term_id
                           WHERE c2.child_id=cf.child_id AND t2.is_current AND c2.funding_type IS NOT NULL AND c2.funding_type <> 'none')`,
      [first, last, [...billed]]);
    const items = [...new Set(shadow.map(r => r.child_id))].map(id => ({ type: 'child', id, note: 'funded on a term that is not the current one, so billed with no funding taken off' }));
    checks.push({ key: 'funding_term', label: 'Every funded child\'s funding is on the current term', result: items.length ? 'flag' : 'pass', count: items.length, items });
  } catch (_) { /* older schema: skip */ }

  const fp = await fingerprint(db, pack);
  const summary = {
    period: pack.period, bills: toSend.length, total_pence: total,
    last_month_total_pence: lastTotal, change_pence: total - lastTotal,
    already_sent: bills.filter(b => b.sent).length, left_out_zero_or_negative: zero.length,
    created_this_pass: created.length, to_look_at: S.flaggedCount(checks),
    invoice_ids: toSend.map(r => r.id),
  };
  const files = [{ kind: 'draft_bills', label: `${toSend.length} draft bills, not emailed`, href: `/finance.html#invoices`, count: toSend.length }];
  return { summary, checks, files, fingerprint: fp };
}

function headline(pack) {
  const s = pack.summary_json || {};
  const { y, m } = ym(pack.period);
  const pm = S.prevMonth(y, m);
  const look = s.to_look_at ? ` ${s.to_look_at} to look at.` : ' Nothing flagged.';
  return `${S.periodLabel(pack.period)} invoices are drafted: ${s.bills} bill${s.bills === 1 ? '' : 's'}, ${S.gbp(s.total_pence)} (${S.signedGbp(s.change_pence)} on ${S.periodLabel(`${pm.y}-${S.pad(pm.m)}`).split(' ')[0]}).${look}`;
}

/** Send = the Roost Send button's own handler, as the person who ticked. */
async function send(db, pack, ctx = {}) {
  const fp = pack.approved_detail || {};
  const ids = Object.keys(fp).map(Number);
  if (!ids.length) return { ok: true, sent: 0, failed: 0, note: 'no bills to send' };
  if (S.isDev() && process.env.SIGNOFF_DEV_REAL_HANDLERS !== '1') {
    // Dev never runs the real Send: it would stamp the bills sent with no email behind them.
    return { ok: true, sent: 0, failed: 0, dev_fake: true, would_send: ids.length };
  }
  const fin = require('../../routes/finance-invoices');
  const user = await S.staffUser(db, pack.approved_by);
  const r = await S.callRoute(fin, 'post', '/send', { body: { invoice_ids: ids }, user });
  const b = r.body || {};
  return { ok: r.status < 400 && b.ok !== false, http: r.status, sent: b.sent || 0, failed: b.failed || 0,
    failures: (b.failures || []).map(f => ({ id: f.id, code: f.code })), error: r.status >= 400 ? (b.error || 'send refused') : undefined };
}
function sentText(pack, r) {
  if (r.dev_fake) return `dev: would have emailed ${r.would_send} bills. Nothing left the building.`;
  return `sent. ${r.sent} bill${r.sent === 1 ? '' : 's'} emailed` + (r.failed ? `, ${r.failed} did NOT go (bills ${r.failures.map(f => f.id).join(', ')}).` : ', none failed.');
}

module.exports = { schedule, build, fingerprint, diff, diffText, headline, send, sentText, sendable };
