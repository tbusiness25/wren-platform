'use strict';
const F = require('./facts');
const M = require('./model');

const S = () => require('../signoff');
const link = (pack) => `/signoff-packs.html#pack-${pack.id}`;

// ── packs ────────────────────────────────────────────────────────────────────────────────────────
async function sendInvoices(db, { year, month, now = null } = {}) {
  const per = (year && month) ? { year, month } : F.defaultPeriod(now);
  const period = `${per.year}-${String(per.month).padStart(2, '0')}`;
  const r = await S().preparePack(db, 'invoices', period, { quiet: true });
  const p = r.pack, s = p.summary_json || {};
  const label = F.monthLabel(per.year, per.month);
  let text;
  if (r.skipped) text = `The ${label} invoices pack has already gone (${r.skipped}). Nothing new was prepared.`;
  else if (r.error) text = `I could not prepare the ${label} invoices pack: ${r.error}. Nothing was sent.`;
  else {
    const flagged = S().flaggedCount(p.checks_json);
    text = `The ${label} invoices are ready for your tick: ${s.bills != null ? s.bills : 0} bills to send, ${F.gbp(s.total_pence)} in total` +
      (flagged ? `, ${flagged} thing${flagged === 1 ? '' : 's'} flagged for you to look at` : ', nothing flagged') + '.' +
      ` Nothing has been sent. Open Ready to sign off, check it and tick it; it goes out on ${F.niceDate(F.ymdOf(p.send_on))}` +
      ` (or within a few minutes of the tick if that date has passed), and only if automatic sending is switched on there.`;
  }
  return { kind: 'pack', pack_id: p.id, pack_kind: 'invoices', status: p.status, sent: false, text, links: [{ label: 'Open Ready to sign off', href: link(p) }],
    figures: { bills: s.bills || 0, total_pence: s.total_pence || 0 } };
}

async function reissueBill(db, { childId, year, month, now = null } = {}) {
  const per = (year && month) ? { year, month } : F.defaultPeriod(now);
  const mod = require('../signoff/kind-reissue');
  const r = await S().preparePack(db, 'invoice_reissue', mod.periodOf(childId, per.year, per.month), { quiet: true });
  const p = r.pack, s = p.summary_json || {};
  // The scheduler's "not sent: waiting for your tick" on-the-day message is for dated packs. This one was asked
  // for a moment ago, so mark that message as already said.
  await db.query(`UPDATE signoff_packs SET reminders = COALESCE(reminders, '{}'::jsonb) || $2::jsonb WHERE id = $1 AND NOT (COALESCE(reminders, '{}'::jsonb) ? 'day')`,
    [p.id, JSON.stringify({ day: new Date().toISOString() })]).catch(() => {});
  const [kid] = await F.children(db, [childId]);
  const name = kid ? `${kid.first} (child ${kid.id})` : `child ${childId}`;
  const label = F.monthLabel(per.year, per.month);
  let text;
  if (r.skipped) text = `That re-issue has already been done (${r.skipped}).`;
  else if (r.error) text = `I could not prepare the re-issue for ${name}: ${r.error}. Nothing was changed.`;
  else if (!s.invoice_id) text = `${name} has no live ${label} bill, so there is nothing to re-issue. Nothing was changed.`;
  else if (s.diff_pence == null) text = `The invoice engine cannot price ${name} for ${label} (left, not started, or no booking), so the bill of ${F.gbp(s.old_pence)} cannot be re-issued. Nothing was changed.`;
  else if (s.diff_pence === 0) {
    const gaps = await F.fundingGaps(db, { childIds: [childId] });
    text = `${name}'s ${label} bill is ${F.gbp(s.old_pence)} and the invoice engine says the same today, so a re-issue would change nothing.` +
      (gaps.declared_no_row.length ? ` A funding declaration was signed on ${F.niceDate(gaps.declared_no_row[0].signed_on)} but no funding record has been entered: enter it on the child's Funding tab first, then ask me again.` : '') +
      ' Nothing was changed.';
  } else {
    text = `Ready for your tick: re-issue ${name}'s ${label} bill, ${F.gbp(s.old_pence)} → ${F.gbp(s.new_pence)} (${s.diff_pence > 0 ? '+' : '-'}${F.gbp(Math.abs(s.diff_pence))}; ${s.reason}).` +
      ` ${s.how === 'reissue' ? 'The family has already been emailed this bill, so it will be credited and replaced.' : 'The family has not been emailed this bill, so it will be updated in place.'}` +
      (s.paid_pence > 0 ? ` ${F.gbp(s.paid_pence)} already paid moves to the new bill.` : '') +
      ' Nothing has changed yet and nobody will be emailed. Tick it on Ready to sign off.';
  }
  return { kind: 'pack', pack_id: p.id, pack_kind: 'invoice_reissue', status: p.status, sent: false, text, links: [{ label: 'Open Ready to sign off', href: link(p) }],
    figures: { old_pence: s.old_pence, new_pence: s.new_pence } };
}

// ── drafts ───────────────────────────────────────────────────────────────────────────────────────
const familyKey = (ids) => ids.slice().sort((a, b) => a - b).join('+');

async function familyThread(db, ids) {
  const { rows } = await db.query(
    `SELECT id FROM message_threads WHERE child_id = ANY($1::int[]) AND COALESCE(recipient_type, 'nursery') IN ('nursery', 'management', 'manager')
      ORDER BY (recipient_type = 'nursery') DESC, last_message_at DESC NULLS LAST, id DESC LIMIT 1`, [ids]);
  return rows[0] ? Number(rows[0].id) : null;
}

/** Put a draft on a thread, replacing the one this assistant made before for the same family and kind if nobody has touched it. */
async function upsertThreadDraft(db, { kind, ids, threadId, body, staffId }) {
  const key = familyKey(ids);
  const { rows: [prev] } = await db.query(
    `SELECT d.id, d.message_id, d.body_sha FROM finance_ai_drafts d WHERE d.kind = $1 AND d.family_key = $2 AND d.message_id IS NOT NULL ORDER BY d.id DESC LIMIT 1`, [kind, key]);
  const sha = require('crypto').createHash('sha256').update(body).digest('hex');
  if (prev) {
    const { rows: [m] } = await db.query(
      `SELECT id, body, ai_draft, pending_review, review_decision FROM messages WHERE id = $1`, [prev.message_id]);
    const untouched = m && m.ai_draft && m.pending_review && m.review_decision === 'pending'
      && require('crypto').createHash('sha256').update(String(m.body || '')).digest('hex') === prev.body_sha;
    if (untouched) {
      await db.query(`UPDATE messages SET body = $2 WHERE id = $1 AND ai_draft = true AND pending_review = true AND review_decision = 'pending'`, [m.id, body.slice(0, 10000)]);
      await db.query(`UPDATE finance_ai_drafts SET body_sha = $2, updated_at = now() WHERE id = $1`, [prev.id, sha]);
      return { message_id: Number(m.id), updated: true };
    }
    if (m && m.ai_draft && m.pending_review && m.review_decision === 'pending') return { message_id: Number(m.id), kept: true };   // a person edited it: theirs now
  }
  const { rows: [ins] } = await db.query(
    `INSERT INTO messages (thread_id, sender_type, sender_id, body, ai_draft, pending_review, review_decision, draft_kind)
     VALUES ($1, 'staff', $2, $3, true, true, 'pending', 'approval') RETURNING id`, [threadId, staffId || 1, body.slice(0, 10000)]);
  await db.query(
    `INSERT INTO finance_ai_drafts (kind, family_key, child_ids, thread_id, message_id, body_sha, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [kind, key, ids, threadId, ins.id, sha, staffId || null]);
  return { message_id: Number(ins.id), created: true };
}

function chaseText(f) {
  const n = f.invoices.length;
  return [
    'Hello,',
    '',
    `A gentle reminder from Your Nursery: our records show ${F.gbp(f.balance_pence)} outstanding on your account (${n} invoice${n === 1 ? '' : 's'}, the oldest due on ${F.niceDate(f.oldest_due_on)}).`,
    '',
    'You can see every invoice and payment in the parents\' app under Invoices, where you can also pay by card or set up a Direct Debit. If you pay by bank transfer or Tax-Free Childcare, please quote your family payment reference so we can match it.',
    '',
    'If you have paid in the last few days, thank you, and please ignore this. If anything on the account does not look right, reply here and I will look into it.',
    '',
    'Many thanks,',
    'the owner',
  ].join('\n');
}

/** One draft per family more than `minDays` past due. Families about to be collected by Direct Debit are left out. */
async function chaseUnpaid(db, { minDays = 14, staffId = 1, now = null } = {}) {
  const u = await F.unpaid(db, { minDays, now });
  let created = 0, updated = 0, kept = 0;
  const noThread = [];
  for (const f of u.families) {
    const threadId = await familyThread(db, f.child_ids);
    if (!threadId) { noThread.push(f); continue; }
    const r = await upsertThreadDraft(db, { kind: 'fee_chase', ids: f.child_ids, threadId, body: chaseText(f), staffId });
    if (r.created) created++; else if (r.updated) updated++; else kept++;
  }
  const drafted = created + updated + kept;
  const drafts_total = u.families.filter(f => !noThread.includes(f)).reduce((s, f) => s + f.balance_pence, 0);
  const parts = [];
  if (!u.families.length) parts.push(`No family is more than ${minDays} days past due with a balance still owed, so there is nobody to chase.`);
  else {
    parts.push(`${drafted} reminder${drafted === 1 ? '' : 's'} drafted for families more than ${minDays} days past due, ${F.gbp(drafts_total)} between them` +
      ` (${created} new, ${updated} refreshed${kept ? `, ${kept} left as you edited them` : ''}).`);
    parts.push('Nothing has been sent. They are waiting in Comms → Messaging → Needs approval: read each one, change it if you like, and approve the ones you want to go.');
    if (noThread.length) parts.push(`${noThread.length} famil${noThread.length === 1 ? 'y has' : 'ies have'} no message thread, so I drafted nothing for them: ${noThread.map(f => `${f.who} ${F.gbp(f.balance_pence)}`).join('; ')}.`);
  }
  if (u.waiting_dd.length) parts.push(`${u.waiting_dd.length} famil${u.waiting_dd.length === 1 ? 'y is' : 'ies are'} left out because Direct Debit is about to collect.`);
  return { kind: 'drafts', sent: false, drafted, created, updated, kept, no_thread: noThread.length, text: parts.join(' '),
    links: [{ label: 'Open Needs approval', href: '/admin/communications/messaging?filter=needs_approval' }],
    figures: { total_pence: drafts_total, families: drafted } };
}

const REPLY_GUIDE = `You draft a reply for Nursery Manager, owner and manager of Your Nursery (Ealing), to a parent who has written about their invoice or funding.
Rules:
- Use ONLY the FACTS. Copy every amount, date and invoice number exactly as written. Never work out a new figure.
- Warm, plain UK English. Short paragraphs. No bullet lists, no bold, no headings.
- If the FACTS say the nursery made a mistake, apologise once, plainly, and say what will happen next. If the FACTS say a decision is the owner's, write [CHECK: what the owner must decide] at that point instead of promising anything.
- If something the parent asks is not in the FACTS, write [CHECK: what is missing]. Never guess.
- Do not mention staff, other families, systems or software names other than "the parents' app".
- Start with "Hello," and end with "Many thanks,\nToby". Output the reply only.`;

/**
 * Draft a reply to the family's latest message about their bill. Looks for an unanswered email in the Roost inbox
 * first, then the newest parent message on their thread. The words are the local model's; every figure is from FACTS.
 */
async function draftReply(db, { childId, year, month, staffId = 1, now = null, noModel = false } = {}) {
  const facts = await F.familyMoney(db, childId, { year, month, now });
  const ids = facts.family.map(k => k.id);
  const whoText = F.who(facts.family);
  const { rows: emails } = await db.query(
    `SELECT lower(btrim(e)) AS e FROM (
        SELECT primary_contact_email AS e FROM children WHERE id = ANY($1::int[])
        UNION SELECT bill_payer_email FROM invoices WHERE child_id = ANY($1::int[]) AND bill_payer_email IS NOT NULL) x
      WHERE NULLIF(btrim(e), '') IS NOT NULL`, [ids]);
  const addr = emails.map(r => r.e);
  let target = null, asked = '';
  if (addr.length) {
    const { rows: [q] } = await db.query(
      `SELECT id, subject, body_text, draft_text FROM comms_email_queue
        WHERE direction = 'in' AND sent_at IS NULL AND lower(from_email) = ANY($1::text[]) AND received_at > now() - interval '45 days'
        ORDER BY received_at DESC LIMIT 1`, [addr]).catch(() => ({ rows: [] }));
    if (q) { target = { type: 'email', id: Number(q.id), has_draft: !!String(q.draft_text || '').trim() }; asked = `${q.subject || ''}\n${q.body_text || ''}`; }
  }
  let threadId = null;
  if (!target) {
    threadId = await familyThread(db, ids);
    if (threadId) {
      const { rows: [pm] } = await db.query(
        `SELECT id, body FROM messages WHERE thread_id = $1 AND sender_type = 'parent' AND COALESCE(ai_draft, false) = false AND created_at > now() - interval '45 days'
          ORDER BY created_at DESC LIMIT 1`, [threadId]);
      if (pm) { target = { type: 'thread', id: threadId }; asked = String(pm.body || ''); }
    }
  }
  if (!target) {
    return { kind: 'draft', sent: false, drafted: 0, facts,
      text: `I can find no email or app message from ${whoText}'s family in the last 45 days to reply to, so I drafted nothing. The facts: ${facts.line}`, links: [] };
  }

  const tobyLine = `[FOR OWNER: ${facts.line} Delete this line before sending.]`;
  const factsText = factsForModel(facts);
  let body = null, model = null, ms = 0;
  if (!noModel) {
    const r = await M.chat(db, { system: REPLY_GUIDE, user: `FACTS:\n${factsText}\n\nTHE PARENT WROTE:\n${asked.slice(0, 4000)}\n\nWrite the reply.`, maxTokens: 700, temperature: 0.3, timeoutMs: 120000 });
    ms = r.ms; model = r.model;
    if (r.ok && figuresOk(r.text, factsText + '\n' + asked)) body = r.text.replace(/^\s*\[FOR OWNER:[^\n]*\n+/i, '').trim();
  }
  if (!body) {
    body = ['Hello,', '', 'Thank you for your message about your invoice. I have looked at your account.', '',
      ...facts.bills.map(b => `${b.invoice_number} for ${facts.period.label}: ${F.gbp(b.billed_pence)} billed, ${F.gbp(b.paid_pence)} paid, ${F.gbp(b.left_pence)} left to pay.`),
      '', '[CHECK: say what you want to do about it]', '', 'Many thanks,', 'the owner'].join('\n');
  }
  const text = `${tobyLine}\n\n${body}`;

  let where, changed = true;
  if (target.type === 'email') {
    if (target.has_draft) {
      const { rows: [mine] } = await db.query(`SELECT id FROM finance_ai_drafts WHERE kind = 'reply' AND queue_id = $1 AND body_sha = (SELECT encode(sha256(convert_to(draft_text, 'UTF8')), 'hex') FROM comms_email_queue WHERE id = $1) LIMIT 1`, [target.id]);
      if (!mine) changed = false;      // a person's draft (or one they edited): never overwritten
    }
    if (changed) {
      await db.query(`UPDATE comms_email_queue SET draft_text = $2, action_state = COALESCE(NULLIF(action_state, ''), 'needs_reply') WHERE id = $1 AND sent_at IS NULL`, [target.id, text]);
      await db.query(`INSERT INTO finance_ai_drafts (kind, family_key, child_ids, queue_id, body_sha, created_by) VALUES ('reply', $1, $2, $3, encode(sha256(convert_to($4, 'UTF8')), 'hex'), $5)`,
        [familyKey(ids), ids, target.id, text, staffId || null]);
    }
    where = { label: 'Open the Roost inbox', href: '/communications.html' };
  } else {
    const r = await upsertThreadDraft(db, { kind: 'reply', ids, threadId: target.id, body: text, staffId });
    changed = !r.kept;
    where = { label: 'Open Needs approval', href: '/admin/communications/messaging?filter=needs_approval' };
  }
  const out = changed
    ? `A reply to ${whoText}'s family is drafted ${target.type === 'email' ? 'on their email in the Roost inbox' : 'on their message thread, waiting in Needs approval'}. Nothing has been sent. It starts with a line for you (delete it before sending): ${facts.line}`
    : `There is already a draft a person wrote or edited on that ${target.type === 'email' ? 'email' : 'thread'}, so I left it alone. The facts: ${facts.line}`;
  return { kind: 'draft', sent: false, drafted: changed ? 1 : 0, target: target.type, facts, text: out, links: [where], model, model_ms: ms };
}

// ── shared with index.js ─────────────────────────────────────────────────────────────────────────
function factsForModel(f) {
  const out = [`Family: ${F.who(f.family)}. Month: ${f.period.label}.`];
  for (const b of f.bills) {
    out.push(`Bill ${b.invoice_number} for ${b.first}: billed ${F.gbp(b.billed_pence)}; ` +
      (b.should_pence == null ? `should be: not known (${b.note})` : b.should_pence === b.billed_pence ? `the invoice engine prices it at the same ${F.gbp(b.should_pence)} today`
        : `the invoice engine prices it at ${F.gbp(b.should_pence)} today, a difference of ${F.gbp(Math.abs(b.should_pence - b.billed_pence))} (${b.should_pence > b.billed_pence ? 'under' : 'over'}-billed; what differs: ${b.why || 'recalculated'})`) +
      `; funding taken off ${F.gbp(b.funding_deduction_pence)}; paid ${F.gbp(b.paid_pence)}; left to pay ${F.gbp(b.left_pence)}` +
      (b.due_on ? `; due ${F.niceDate(b.due_on)}` : '') + `; ${b.emailed ? 'emailed to the family' : 'not emailed to the family yet'}.`);
  }
  if (!f.bills.length) out.push(`There is no live bill for ${f.period.label}.`);
  const others = (f.open_invoices || []).filter(o => !f.bills.some(b => b.invoice_id === o.invoice_id));
  for (const o of others) out.push(`Another bill still open: ${o.invoice_number}${o.period_label ? ' (' + o.period_label + ')' : ''}, ${F.gbp(o.left_pence)} left to pay.`);
  const bal = f.totals.balance_pence;
  out.push(`Whole account balance (the figure in the parents' app): ${bal > 0 ? F.gbp(bal) + ' owed' : bal < 0 ? F.gbp(-bal) + ' in credit' : '£0.00, nothing owed'}.`);
  if (f.pending_bank.count) out.push(`Bank payments received and waiting to be confirmed in Reconcile: ${f.pending_bank.count} (${F.gbp(f.pending_bank.pence)}).`);
  out.push(`Direct Debit: ${f.direct_debit_active ? 'active' : 'none set up'}.`);
  out.push(`Cause: ${f.cause.cause}. Whose fault: ${f.cause.fault}.`);
  out.push(`What to do: ${f.cause.todo}.`);
  return out.join('\n');
}

/** Every £ amount and every number of 3+ digits in `text` must appear in `allowed`. The model may phrase; it may not count. */
function figuresOk(text, allowed) {
  const norm = (s) => String(s).replace(/,/g, '').replace(/−/g, '-');
  const a = norm(allowed);
  const money = norm(text).match(/£\s?\d+(?:\.\d{1,2})?/g) || [];
  for (const m of money) {
    const v = m.replace(/£\s?/, '');
    const forms = new Set([v, Number(v).toFixed(2), String(Number(v))]);
    if (![...forms].some(x => a.includes('£' + x))) return false;
  }
  const nums = norm(text).replace(/£\s?\d+(?:\.\d{1,2})?/g, ' ').match(/\d{3,}(?:\.\d+)?/g) || [];
  for (const n of nums) if (!a.includes(n)) return false;
  return true;
}

module.exports = { sendInvoices, reissueBill, chaseUnpaid, draftReply, chaseText, factsForModel, figuresOk, familyThread };
