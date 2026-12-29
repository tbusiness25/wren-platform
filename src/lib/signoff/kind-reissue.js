'use strict';
const S = require('./index');
const PR = require('../invoice-pricing');
const OUT = require('../invoice-outstanding');

function parse(period) {
  const m = /^(\d{4})-(\d{2})-c(\d+)$/.exec(String(period));
  if (!m) throw new Error('bad re-issue period: ' + period);
  return { y: Number(m[1]), m: Number(m[2]), childId: Number(m[3]) };
}
const periodOf = (childId, year, month) => `${year}-${S.pad(month)}-c${childId}`;

async function schedule(db, period) {
  const p = parse(period);
  const today = S.londonYmd();
  return { title: `Re-issue: child ${p.childId}, ${S.periodLabel(`${p.y}-${S.pad(p.m)}`)} bill`, draft_on: today, send_on: today };
}

async function liveInvoice(db, p) {
  const { rows } = await db.query(
    `SELECT i.*, ${OUT.outstandingSql('i', 'ladn').replace(/ladn\./g, '')} AS outstanding_pence
       FROM invoices i
      WHERE i.child_id = $1 AND i.period_year = $2 AND i.period_month = $3
        AND i.credit_note_for_id IS NULL AND i.eylog_ref IS NULL
        AND i.status NOT IN ('credit_note','written_off','brought_forward')
        AND NOT EXISTS (SELECT 1 FROM invoices r WHERE r.reissued_from_id = i.id AND r.status <> 'written_off')
      ORDER BY i.id DESC LIMIT 1`, [p.childId, p.y, p.m]);
  return rows[0] || null;
}

async function state(db, pack) {
  const p = parse(pack.period);
  const inv = await liveInvoice(db, p);
  if (!inv) return { p, inv: null };
  const now = await PR.priceInvoiceToday(db, inv);
  return { p, inv, now, oldPence: Number(inv.amount_pence) || 0, newPence: now ? Number(now.amount_pence) || 0 : null };
}
const fpOf = (st) => {
  const detail = st.inv ? { [st.inv.id]: { old: st.oldPence, new: st.newPence } } : {};
  return { hash: S.sha(JSON.stringify(detail)), detail };
};
async function fingerprint(db, pack) { return fpOf(await state(db, pack)); }

function diff(a, b) {
  const out = [];
  for (const id of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
    const x = (a || {})[id], y = (b || {})[id];
    if (!x || !y) out.push({ id: Number(id), gone: !y, added: !x });
    else if (x.old !== y.old || x.new !== y.new) out.push({ id: Number(id), was: x, now: y });
  }
  return out;
}
function diffText(h) {
  return (h || []).map(d => d.gone ? `bill ${d.id} is no longer the live bill` : d.added ? `bill ${d.id} is now the live bill`
    : `bill ${d.id}: was ${S.gbp(d.was.old)} → ${S.gbp(d.was.new)}, is now ${S.gbp(d.now.old)} → ${d.now.new == null ? 'cannot be priced' : S.gbp(d.now.new)}`).join('; ') + '.';
}

async function build(db, pack) {
  const st = await state(db, pack);
  const checks = [];
  if (!st.inv) {
    checks.push({ key: 'bill', label: 'There is a live bill for this child and month', result: 'fail', blocking: true, detail: 'No bill found. Nothing to re-issue.' });
    return { summary: { child_id: st.p.childId, reissue: true }, checks, files: [], fingerprint: fpOf(st) };
  }
  const priced = st.now != null;
  const changed = priced && st.newPence !== st.oldPence;
  const reason = changed ? (PR.changeReason(Array.isArray(st.inv.line_items) ? st.inv.line_items : [], st.now.line_items).reason || 'recalculated') : null;
  const how = st.inv.sent_at || st.inv.locked_at ? 'reissue' : 'regenerate';
  checks.push({ key: 'priced', label: 'The invoice engine can price this child for the month', result: priced ? 'pass' : 'fail', blocking: true,
    detail: priced ? null : 'The child has left, has not started, or has no booking for this month.' });
  checks.push({ key: 'changed', label: 'The bill differs from what the engine says today', result: changed ? 'pass' : 'fail', blocking: true,
    detail: changed ? `${S.gbp(st.oldPence)} → ${S.gbp(st.newPence)} (${S.signedGbp(st.newPence - st.oldPence)}): ${reason}.`
      : priced ? `The bill is ${S.gbp(st.oldPence)} and the engine says the same. If funding is missing, enter it on the child's Funding tab first, then press Check again.` : null });
  if (priced && st.newPence === 0 && st.oldPence > 0) {
    checks.push({ key: 'zero', label: 'The new bill is not £0', result: 'fail', blocking: true, detail: 'It would become £0, which usually means the booking pattern is missing.' });
  }
  const paid = st.oldPence - Number(st.inv.outstanding_pence || 0);
  if (paid > 0) checks.push({ key: 'paid', label: 'Money already paid on this bill moves to the new one', result: 'flag', count: 1,
    items: [{ invoice_id: st.inv.id, text: `${S.gbp(paid)} paid so far` }] });
  return {
    summary: { reissue: true, child_id: st.p.childId, invoice_id: st.inv.id, old_pence: st.oldPence, new_pence: st.newPence,
      diff_pence: priced ? st.newPence - st.oldPence : null, reason, how, emailed: !!st.inv.sent_at, paid_pence: Math.max(paid, 0) },
    checks, files: [], fingerprint: fpOf(st),
  };
}

function headline(pack) {
  const s = pack.summary_json || {};
  if (!s.invoice_id) return `${pack.title}: no bill found.`;
  if (s.diff_pence == null || s.diff_pence === 0) return `${pack.title}: nothing to change (${S.gbp(s.old_pence)} already matches).`;
  return `${pack.title}: ${S.gbp(s.old_pence)} → ${S.gbp(s.new_pence)} (${S.signedGbp(s.diff_pence)}; ${s.reason}). ${s.how === 'reissue' ? 'Credit note and a replacement bill' : 'Updated in place (the family has not been emailed it)'}. Nobody is emailed.`;
}
function whenText() { return 'Tick it and Wren makes the change within a few minutes. It emails nobody.'; }

/** The Roost button's own handler, as the person who ticked. Never emails. */
async function send(db, pack) {
  const s = pack.summary_json || {};
  if (!s.invoice_id) return { ok: false, error: 'no bill' };
  const fin = require('../../routes/finance-invoices');
  const user = await S.staffUser(db, pack.approved_by);
  const path = s.how === 'reissue' ? '/:id/reissue' : '/:id/regenerate';
  const r = await S.callRoute(fin, 'post', path, { params: { id: String(s.invoice_id) }, user,
    body: { reason: `Re-issued from the sign-off pack (${S.gbp(s.old_pence)} → ${S.gbp(s.new_pence)}; ${s.reason || 'recalculated'})` } });
  const b = r.body || {};
  return { ok: r.status < 400, http: r.status, how: s.how, invoice_id: s.invoice_id,
    replacement_id: (b.replacement && b.replacement.id) || b.replacement_id || (b.invoice && b.invoice.id) || null,
    error: r.status >= 400 ? String(b.error || 'refused').slice(0, 200) : undefined };
}
function sentText(pack, r) {
  const s = pack.summary_json || {};
  return `done. Bill ${s.invoice_id} ${r.how === 'reissue' ? 'was credited and replaced' + (r.replacement_id ? ` by bill ${r.replacement_id}` : '') : 'was updated'}: ${S.gbp(s.old_pence)} → ${S.gbp(s.new_pence)}. Nobody was emailed; send it from Invoices when you are ready.`;
}

module.exports = { schedule, build, fingerprint, diff, diffText, headline, whenText, send, sentText, periodOf, parse };
