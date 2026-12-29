'use strict';
const F = require('./facts');
const A = require('./actions');
const M = require('./model');
const T = require('./tray');

const MONTH_RE = new RegExp('\\b(' + F.MONTHS.map(m => m.toLowerCase()).join('|') + '|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\\b', 'i');
const MONTH_IDX = (w) => { const k = w.toLowerCase().slice(0, 3); return ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(k) + 1; };

async function allowedIds(db) {
  const ids = new Set([1]);
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'finance_ai_staff_ids' LIMIT 1`);
    const v = rows[0] ? JSON.parse(rows[0].value) : [];
    if (Array.isArray(v)) v.map(Number).filter(Number.isInteger).forEach(i => ids.add(i));
  } catch (_) { /* unset or unreadable: the owner only */ }
  return ids;
}
async function settingOn(db, key) {
  try { const { rows } = await db.query('SELECT value FROM settings WHERE key = $1 LIMIT 1', [key]); return !!rows[0] && String(rows[0].value).trim().toLowerCase() === 'true'; }
  catch (_) { return false; }
}
async function mayUse(db, staffId) { return (await allowedIds(db)).has(Number(staffId)); }

// ── reading the question ─────────────────────────────────────────────────────────────────────────
const MONEY = /\b(invoices?|bills?|billed|billing|owe[sd]?|owing|paid|pay(ing|ment|ments)?|unpaid|overdue|arrears|balances?|outstanding|chas(e|ing)|remind(er|ers)?|fund(ed|ing)?|declarations?|headcount|head count|census|tfc|tax[- ]?free|fees?|re-?issue[ds]?|credit notes?|credit|refunds?|tray|statement|money|accounts?|debts?|settled?|settles|up to date|fallen behind|behind on|charged?|charges|over-?charged|under-?charged)\b/i;

function parsePeriod(q, now) {
  const [y, m] = F.londonYmd(now).split('-').map(Number);
  const s = q.toLowerCase();
  if (/\bnext month('s)?\b/.test(s)) return m === 12 ? { year: y + 1, month: 1 } : { year: y, month: m + 1 };
  if (/\blast month('s)?\b/.test(s)) return m === 1 ? { year: y - 1, month: 12 } : { year: y, month: m - 1 };
  if (/\bthis month('s)?\b/.test(s)) return { year: y, month: m };
  const mm = MONTH_RE.exec(s);
  if (!mm || (mm[1] === 'may' && !/\bmay\b(?=\s+(bill|invoice|20\d\d|fees?))|\b(in|for|of)\s+may\b/.test(s))) return null;
  const month = MONTH_IDX(mm[1]);
  const yy = /\b(20\d\d)\b/.exec(s);
  if (yy) return { year: Number(yy[1]), month };
  // no year said: the nearest one (six months back to five ahead)
  let year = y;
  const delta = (year * 12 + month) - (y * 12 + m);
  if (delta > 5) year--; else if (delta < -6) year++;
  return { year, month };
}

const NOT_NAMES = new Set(['wren', 'roost', 'toby', 'tfc', 'hmrc', 'ealing', 'eylog', 'eyman', 'xero', 'gocardless', 'direct', 'debit', 'tax', 'free', 'childcare',
  'baby', 'room', 'pre', 'school', 'preschool', 'ready', 'sign', 'off', 'needs', 'approval', 'comms', 'drive', 'pdf', 'ok', 'please', 'thanks', 'hi', 'hello',
  'what', 'which', 'who', 'why', 'how', 'when', 'is', 'are', 'does', 'do', 'did', 'has', 'have', 'can', 'could', 'send', 'draft', 'chase', 'put', 'pop', 'show',
  'tell', 'give', 'check', 'the', 'a', 'an', 'my', 'this', 'that', 'and', 'for', 'i', 'it', 'december', 'bill', 'bills', 'invoice', 'invoices', 'family', 'child',
  ...F.MONTHS.map(m => m.toLowerCase())]);

/** The child a question names: an id, or words that could be a name (capitalised words first; then any word, for "what does oliver owe"). */
function parseWho(q) {
  const idm = /\b(?:child|family|kid|id)\s*(?:id\s*)?#?\s*(\d{1,6})\b/i.exec(q) || /#(\d{1,6})\b/.exec(q);
  if (idm) return { id: Number(idm[1]), words: [] };
  const tokens = q.replace(/[’']s\b/g, '').split(/[^A-Za-zÀ-ÿ-]+/).filter(Boolean);
  const caps = tokens.filter(t => /^[A-ZÀ-Þ]/.test(t) && !NOT_NAMES.has(t.toLowerCase()));
  const lower = tokens.filter(t => t.length >= 3 && !NOT_NAMES.has(t.toLowerCase()));
  return { id: null, words: caps, fallbackWords: lower };
}

const INTENTS = ['family_money', 'bill_check', 'wrong_bills', 'unpaid', 'funding_gaps', 'headcount', 'tfc', 'open_items',
  'send_invoices', 'reissue', 'chase', 'draft_reply', 'tray', 'tray_note'];

/** Rules first. Returns an intent name, or null when the rules cannot tell. */
function route(q) {
  const s = q.toLowerCase().replace(/[’]/g, "'");
  const asksIf = /^(did|have|has|was|were|is|are|when|why)\b/.test(s.trim());
  // actions
  if (/\b(put|pop|add|file|save|stick|drop)\b.{0,40}\b(tray|requested by toby|to read|my drive|wren docs)\b/.test(s)) {
    return /\b(this|that|it|the answer|above)\b/.test(s) && !/\b(everything|all|open items|whatever)\b/.test(s) ? 'tray_note' : 'tray';
  }
  if (/\b(update|refresh|rebuild|fill|redo)\b.{0,20}\b(my )?tray\b/.test(s)) return 'tray';
  if (!asksIf && /\b(send|email|issue|get)\b.{0,40}\b(invoices|bills)\b/.test(s) && !/\bre-?issue\b/.test(s)) return 'send_invoices';
  if (/\b(re-?issue|re-?do|regenerate|re-?raise|re-?bill)\b/.test(s) || /\b(correct|fix)\b.{0,30}\b(bill|invoice)\b/.test(s)) return 'reissue';
  if (!asksIf && /\b(chase|remind|nudge)\b/.test(s)) return 'chase';
  if (/\b(draft|write|prepare)\b.{0,50}\b(reply|response|answer|email|message)\b/.test(s) || /\breply to\b/.test(s)) return 'draft_reply';
  // questions
  if (/\b(headcount|head count|census)\b/.test(s) || /\bhow many\b.{0,30}\bfunded\b/.test(s)) return 'headcount';
  if (/\b(tfc|tax[- ]?free)\b/.test(s) && /\b(mismatch\w*|missing|wrong|problem\w*|issue\w*|reference\w*|which|any)\b/.test(s)) return 'tfc';
  if (/\bfund\w*\b|\bdeclaration\w*\b/.test(s) && /\b(missing|without|no|not|gap\w*|haven't|hasn't|unsigned|never)\b/.test(s) && /\b(which|who|any|are|children|list|missing)\b/.test(s)) return 'funding_gaps';
  if (/\b(bills?|invoices?)\b.{0,40}\b(wrong|incorrect|out of date|mistakes?|errors?|need (fixing|correcting|re-?issuing)|don't match|not right)\b/.test(s)
      || /\b(wrong|incorrect)\b.{0,20}\b(bills?|invoices?)\b/.test(s)) {
    if (/\b(which|what|any|are there|how many|list|show)\b/.test(s) && !/\b(child|family)\s*#?\d/.test(s)) return 'wrong_bills';
  }
  if (/\b(who|which|anyone|anybody|how many|list|show)\b.{0,60}\b(hasn't paid|haven't paid|not paid|unpaid|owes?|owing|behind|overdue|arrears|outstanding|late)\b/.test(s)) return 'unpaid';
  if (/\b(fallen behind|behind on (their|the) (fees|bills?|payments?))\b/.test(s)) return 'unpaid';
  if (/\b(what|anything|everything)\b.{0,50}\b(need|needs|to sort|sort out|outstanding|open|to do|left)\b.{0,40}\b(invoices?|bills?|funding|money|fees)\b/.test(s)
      || /\b(invoices?|bills?|funding|money)\b.{0,40}\b(need|needs)\b.{0,20}\b(sorting|me|doing|attention)\b/.test(s)) return 'open_items';
  if (/\b(is|are|was|check)\b.{0,60}\b(bill|invoice)\b.{0,30}\b(right|correct|ok|okay|accurate|wrong)\b/.test(s)) return 'bill_check';
  if (/\b(owe[sd]?|owing|balance|bill|invoice|paid|pay|statement|why)\b/.test(s)) return 'family_money';   // needs a child; checked by the caller
  return null;
}

async function routeByModel(db, q) {
  const r = await M.chat(db, { json: true, maxTokens: 60, temperature: 0, timeoutMs: 30000,
    system: `Classify a nursery owner's message about money or funding. Reply with JSON {"intent": one of ${JSON.stringify([...INTENTS, 'other'])}}.
family_money = what a named child or family owes, has paid, or why. bill_check = is one child's bill right. wrong_bills = which bills are wrong.
unpaid = who has not paid. funding_gaps = funded children missing a funding record or declaration. headcount = the term's funded headcount.
tfc = Tax-Free Childcare problems. open_items = everything that needs sorting. send_invoices = send or issue invoices. reissue = re-issue or correct a bill.
chase = chase or remind unpaid families. draft_reply = draft a reply to a parent. tray = put open items in the owner's tray. tray_note = put the last answer in the tray.
other = anything else.`, user: q.slice(0, 600) });
  if (!r.ok) return { intent: null, ms: r.ms };
  try { const j = JSON.parse(r.text); return { intent: INTENTS.includes(j.intent) ? j.intent : null, ms: r.ms, model: r.model }; }
  catch (_) { return { intent: null, ms: r.ms }; }
}

// ── saying it ────────────────────────────────────────────────────────────────────────────────────
const bullet = (a) => a.map(x => `- ${x}`).join('\n');
const cap = (arr, n, more) => (arr.length > n ? [...arr.slice(0, n), more(arr.length - n)] : arr);

function sayFamily(f, intent) {
  const out = [];
  if (!f.bills.length) {
    const bal = f.totals.balance_pence;
    out.push(`${F.who(f.family)} has no live ${f.period.label} bill. The whole account is ${bal > 0 ? F.gbp(bal) + ' owed' : bal < 0 ? F.gbp(-bal) + ' in credit' : 'at £0.00, nothing owed'}.`);
    if ((f.open_invoices || []).length) out.push('Bills still open:\n' + bullet(f.open_invoices.map(o => `bill ${o.invoice_number}${o.period_label ? ' (' + o.period_label + ')' : ''}: ${F.gbp(o.left_pence)} left to pay`)));
    if (f.funding_gaps.length) out.push(`**Cause: ${f.cause.cause}.** ${f.cause.todo}.`);
    return out.join('\n');
  }
  const t = f.totals;
  const bal = t.balance_pence;
  if (intent === 'bill_check') {
    const wrongByFunding = f.funding_gaps.some(g => g.bill_invoice_id);
    const wrongByEngine = t.should_pence != null && t.should_pence !== t.billed_pence;
    out.push(wrongByFunding || wrongByEngine ? `No. The ${f.period.label} bill for ${F.who(f.family)} is not right.`
      : t.should_pence == null ? `I cannot confirm the ${f.period.label} bill for ${F.who(f.family)}: the invoice engine could not price it.`
      : `Yes. The ${f.period.label} bill for ${F.who(f.family)} matches what the invoice engine says today.`);
  } else {
    out.push(`${F.who(f.family)} ${f.family.length > 1 ? 'owe' : 'owes'} ${bal > 0 ? F.gbp(bal) : '£0.00'} on the whole account${bal < 0 ? ` (it is ${F.gbp(-bal)} in credit)` : ''}; ${F.gbp(t.month_left_pence)} of that is the ${f.period.label} bill.`);
  }
  out.push(bullet(f.bills.map(b => `${f.bills.length > 1 ? b.first + ', ' : ''}bill ${b.invoice_number}: billed ${F.gbp(b.billed_pence)}, ` +
    (b.should_pence == null ? `should be: not known (${b.note})` : b.should_pence === b.billed_pence ? `the engine says the same today` : `should be ${F.gbp(b.should_pence)} (${b.should_pence > b.billed_pence ? 'under' : 'over'}-billed by ${F.gbp(Math.abs(b.should_pence - b.billed_pence))}; ${b.why || 'recalculated'})`) +
    `, funding taken off ${F.gbp(b.funding_deduction_pence)}, paid ${F.gbp(b.paid_pence)}, left to pay ${F.gbp(b.left_pence)}${b.due_on ? ', due ' + F.niceDate(b.due_on) : ''}`)));
  if (f.pending_bank.count) out.push(`${f.pending_bank.count} bank payment${f.pending_bank.count === 1 ? '' : 's'} (${F.gbp(f.pending_bank.pence)}) ${f.pending_bank.count === 1 ? 'is' : 'are'} waiting to be confirmed in Reconcile.`);
  out.push(`**Cause: ${f.cause.cause}.** ${f.cause.todo}.`);
  return out.join('\n');
}

function sayWrong(w) {
  const out = [];
  const n = w.stale.length + w.unfunded.length;
  if (!n) return `No ${w.period.label} bill is wrong: ${w.priced} bills priced again today and every one matches.` + (w.unpriceable ? ` ${w.unpriceable} could not be priced (the child has left or has no booking).` : '');
  out.push(`${n} ${w.period.label} bill${n === 1 ? ' is' : 's are'} wrong (${w.priced} priced again today).`);
  if (w.unfunded.length) {
    out.push('**Raised with no funding, though the family signed a declaration:**');
    out.push(bullet(w.unfunded.map(u => `${u.first} (child ${u.child_id}), bill ${u.invoice_number || u.invoice_id}: billed ${F.gbp(u.billed_pence)}` +
      (u.with_funding_pence != null ? `, ${F.gbp(u.with_funding_pence)} with the funding entered (over-billed by ${F.gbp(u.billed_pence - u.with_funding_pence)})` : '') + `; declaration signed ${F.niceDate(u.signed_on)}`)));
  }
  if (w.stale.length) {
    out.push(`**No longer matching the invoice engine** (net ${w.total_diff_pence >= 0 ? 'under' : 'over'}-billed by ${F.gbp(Math.abs(w.total_diff_pence))}):`);
    out.push(bullet(cap(w.stale.map(s => s.fix === 'check'   // task 1135: two bills in one month
      ? `${s.first} (child ${s.child_id}), bill ${s.invoice_number || s.invoice_id}: ${F.gbp(s.billed_pence)}, and there is another bill for the same month. Check the two together by hand`
      : `${s.first} (child ${s.child_id}), bill ${s.invoice_number || s.invoice_id}: billed ${F.gbp(s.billed_pence)}, should be ${F.gbp(s.should_pence)} (${s.diff_pence > 0 ? 'under' : 'over'} by ${F.gbp(Math.abs(s.diff_pence))}; ${s.reason})${s.would_zero ? ' — would become £0: check the booking first' : ''}`), 25, k => `and ${k} more: they are all in your tray if you say "put everything in my tray"`)));
  }
  out.push('To fix one, say "re-issue child N\'s bill" and tick the pack. Nothing changes without your tick.');
  return out.join('\n');
}

function sayUnpaid(u) {
  if (!u.families.length) return `Nobody is ${u.min_days ? `more than ${u.min_days} days ` : ''}past due with a balance still owed.` + (u.waiting_dd.length ? ` ${u.waiting_dd.length} famil${u.waiting_dd.length === 1 ? 'y is' : 'ies are'} waiting for a Direct Debit collection.` : '');
  const out = [`${u.families.length} famil${u.families.length === 1 ? 'y has' : 'ies have'} a bill past its due date${u.min_days ? ` by ${u.min_days} days or more` : ''} and money still owed: ${F.gbp(u.total_pence)} in all.`];
  out.push(bullet(cap(u.families.map(f => `${f.who}: ${F.gbp(f.balance_pence)} owed, ${f.days_overdue} days past due (oldest bill due ${F.niceDate(f.oldest_due_on)})`), 30, k => `and ${k} more`)));
  if (u.waiting_dd.length) out.push(`${u.waiting_dd.length} more famil${u.waiting_dd.length === 1 ? 'y is' : 'ies are'} not listed because Direct Debit is about to collect.`);
  out.push('Say "chase unpaid" and I will draft a reminder for each one for you to approve. Nothing is sent without you.');
  return out.join('\n');
}

function sayGaps(g) {
  const a = g.declared_no_row, b = g.row_no_declaration;
  if (!a.length && !b.length) return 'No gaps: every signed declaration has a funding record for its term, and every funded child has a signed declaration in Wren.';
  const out = [];
  out.push(a.length ? `**${a.length} child${a.length === 1 ? ' has' : 'ren have'} a signed declaration but no funding record** (their bills carry no funding):` : 'Every signed declaration has a funding record.');
  if (a.length) out.push(bullet(a.map(d => `${d.first} (child ${d.child_id}): signed ${F.niceDate(d.signed_on)} for ${d.term_name || 'term ' + d.term_id}, ${d.hours_here ? d.hours_here + ' hours, ' : ''}${d.entitlement_label}`)));
  if (b.length) {
    const paper = b.filter(r => r.ticked_on_paper).length;
    out.push(`**${b.length} funded child${b.length === 1 ? ' has' : 'ren have'} no declaration signed in Wren** (${paper} of them ticked "declaration signed" on the record, so it may be on paper):`);
    out.push(bullet(cap(b.map(r => `${r.first} (child ${r.child_id}): ${r.funding_type}${r.ticked_on_paper ? ', ticked on the record' : ', nothing at all'}`), 40, k => `and ${k} more`)));
  }
  out.push('To fix the first kind: the child\'s profile → Funding → Add funding. The second kind: Finance → Funding → Send declaration. Both are yours to press.');
  return out.join('\n');
}

function sayHeadcount(h) {
  if (!h.terms.length) return 'There is no current or coming funding term set up in Wren.';
  const out = [];
  for (const t of h.terms) {
    out.push(`**${t.name || 'Term ' + t.term_id}** (${F.niceDate(t.start)} to ${F.niceDate(t.end)}${t.is_current ? ', the current term' : ''}): ${t.children} funded child${t.children === 1 ? '' : 'ren'}, ${t.hours_week} term-time hours a week. ` +
      (t.headcount_date ? `Headcount date ${F.niceDate(t.headcount_date)} (${t.days_to_headcount >= 0 ? 'in ' + t.days_to_headcount + ' days' : Math.abs(t.days_to_headcount) + ' days ago'}).` : 'No headcount date is set for it in Wren.'));
    if (t.by_type.length) out.push(bullet(t.by_type.map(b => `${b.label}: ${b.children} child${b.children === 1 ? '' : 'ren'}, ${Math.round(b.hours_week * 100) / 100} hours`)));
  }
  out.push(`Gaps: ${h.declared_no_row} signed declaration${h.declared_no_row === 1 ? '' : 's'} with no funding record; ${h.row_no_declaration} funded child${h.row_no_declaration === 1 ? '' : 'ren'} with no declaration signed in Wren. Ask "which funded children are missing a funding record or declaration" for the list.`);
  return out.join('\n');
}

function sayTfc(t) {
  if (!t.no_reference.length && !t.reference_differs.length) return 'No Tax-Free Childcare mismatches: every family that has paid by TFC in the last 120 days has a reference on the child, and no unpaid bill carries a different one.';
  const out = [];
  if (t.no_reference.length) {
    out.push(`**${t.no_reference.length} child${t.no_reference.length === 1 ? '' : 'ren'} paid for by Tax-Free Childcare with no TFC reference on file** (the next payment will wait in Reconcile):`);
    out.push(bullet(cap(t.no_reference.map(r => `${r.first} (child ${r.child_id}): ${r.payments} payment${r.payments === 1 ? '' : 's'}, ${F.gbp(r.pence)}, last on ${F.niceDate(r.last_on)}`), 30, k => `and ${k} more`)));
  }
  if (t.reference_differs.length) {
    out.push(`**${t.reference_differs.length} unpaid bill${t.reference_differs.length === 1 ? '' : 's'} carrying a TFC reference different from the child's record:**`);
    out.push(bullet(t.reference_differs.map(r => `${r.first} (child ${r.child_id}), bill ${r.invoice_number || r.invoice_id}: ${F.gbp(r.left_pence)} left to pay`)));
  }
  return out.join('\n');
}

const REPHRASE = `You are Wren, answering Nursery Manager, the owner of Your Nursery, about one family's money.
Rewrite the FACTS as a short, direct answer to his QUESTION, in plain UK English.
Rules:
- Lead with the answer to the question in one sentence.
- Use ONLY the FACTS. Copy every amount (£), date, bill number and child id exactly. Never add, round or work out a figure.
- Keep each child as "first name (child id)".
- Say the cause, then what to do, as the FACTS give them. Do not soften a "nursery mistake".
- No headings. Bullets (starting "- ") only for the bill lines. Under 140 words. No sign-off.`;

// ── the one entry point ──────────────────────────────────────────────────────────────────────────
/**
 * @param {object} pool   the app's pg pool (search_path ladn)
 * @param {string} question
 * @param {object} who    { staffId, history:[{role,text}], now, noModel }
 * @returns {Promise<{handled:boolean, intent?, text?, links?, action?, data?, timings?, model?, worded_by?}>}
 *          handled:false means "not a money question I can answer": the caller carries on as before.
 */
async function answer(pool, question, who = {}) {
  const q = String(question || '').trim();
  const t0 = Date.now();
  if (!q || !(await mayUse(pool, who.staffId))) return { handled: false, reason: 'not_allowed' };
  const hist = Array.isArray(who.history) ? who.history : [];
  const prevUser = hist.filter(h => h.role === 'user').map(h => String(h.text || '')).reverse();
  const prevBot = hist.filter(h => h.role === 'assistant').map(h => String(h.text || '')).reverse();
  const followUp = /^(and|what about|how about|why|so|ok|then)\b/i.test(q) || q.split(/\s+/).length <= 6;
  const moneyish = MONEY.test(q) || (followUp && prevUser.slice(0, 2).some(p => MONEY.test(p)));
  if (!moneyish) return { handled: false, reason: 'not_money' };

  const timings = { route_ms: 0, facts_ms: 0, model_ms: 0 };
  let intent = route(q), routedBy = 'rules', usedModel = null;
  if (!intent) {
    // a money question that names one child and nothing the rules know: it is about that family's account
    const w = parseWho(q);
    if (Number.isInteger(w.id) || w.words.length) {
      const f = await F.findChild(pool, { id: w.id, words: w.words }).catch(() => ({ none: true }));
      if (!f.none) intent = 'family_money';
    }
  }
  if (!intent && !who.noModel) {
    const r = await routeByModel(pool, q);
    timings.model_ms += r.ms; intent = r.intent; routedBy = 'model'; usedModel = r.model || null;
  }
  timings.route_ms = Date.now() - t0;
  if (!intent) return { handled: false, reason: 'no_intent', timings };

  const now = who.now || null;
  const period = parsePeriod(q, now) || (followUp ? prevUser.map(p => parsePeriod(p, now)).find(Boolean) : null) || null;

  // the child, for the intents that are about one family
  const needsChild = ['family_money', 'bill_check', 'reissue', 'draft_reply'].includes(intent);
  let child = null;
  if (needsChild) {
    const tryFind = async (text) => {
      const w = parseWho(text);
      let r = await F.findChild(pool, { id: w.id, words: w.words });
      if (r.none && !Number.isInteger(w.id) && w.fallbackWords && w.fallbackWords.length) r = await F.findChild(pool, { words: w.fallbackWords });
      return r;
    };
    let found = await tryFind(q);
    if (found.none) for (const p of prevUser.slice(0, 3)) { const r = await tryFind(p); if (!r.none) { found = r; break; } }
    if (found.ambiguous) {
      return { handled: true, intent, routed_by: routedBy, timings: { ...timings, total_ms: Date.now() - t0 }, worded_by: 'facts',
        text: `More than one child has that name. Which one?\n${bullet(found.ambiguous.map(c => `${c.first} (child ${c.id})${c.room ? ', ' + c.room : ''}${c.status && c.status !== 'active' ? ', ' + c.status : ''}`))}\nSay it again with the child number, for example "what does child ${found.ambiguous[0].id} owe".` };
    }
    if (found.none) {
      if (intent === 'family_money' && routedBy === 'rules' && !/\b(child|family)\b/i.test(q)) return { handled: false, reason: 'no_child', timings };   // "how do I pay a bill in Wren" is not ours
      return { handled: true, intent, routed_by: routedBy, timings: { ...timings, total_ms: Date.now() - t0 }, worded_by: 'facts',
        text: `Which child or family? Say a first name or the child number, for example "what does child 123 owe and why".${found.asked ? ` (I found no ${found.asked}.)` : ''}` };
    }
    child = found.child;
  }

  const tf = Date.now();
  let text, data = null, links = [], action = null, rephrase = false;
  try {
    switch (intent) {
      case 'family_money': case 'bill_check': {
        data = await F.familyMoney(pool, child.id, { ...(period || {}), now });
        text = sayFamily(data, intent); rephrase = data.bills.length > 0 && data.bills.length <= 3;
        links = [{ label: `Open ${child.first}'s billing`, href: `/child-profile.html?id=${child.id}#billing` }];
        if (data.funding_gaps.length) links.unshift({ label: `Open ${child.first}'s funding`, href: `/child-profile.html?id=${child.id}#funding` });
        break;
      }
      case 'wrong_bills': data = await F.wrongBills(pool, { ...(period || {}), now }); text = sayWrong(data); links = [{ label: 'Open Invoices', href: '/money.html' }]; break;
      case 'unpaid': {
        const dm = /\b(\d{1,3})\s*days?\b/i.exec(q);
        data = await F.unpaid(pool, { minDays: dm ? Number(dm[1]) : 0, now }); text = sayUnpaid(data); links = [{ label: 'Open Invoices', href: '/money.html' }]; break;
      }
      case 'funding_gaps': data = await F.fundingGaps(pool, { today: F.londonYmd(now) }); text = sayGaps(data); break;
      case 'headcount': data = await F.headcount(pool, { now }); text = sayHeadcount(data); links = [{ label: 'Open Ready to sign off', href: '/signoff-packs.html' }]; break;
      case 'tfc': data = await F.tfcMismatches(pool); text = sayTfc(data); break;
      case 'open_items': {
        const c = await T.collect(pool, { now });
        const by = {}; c.items.forEach(i => { (by[i.kind] = by[i.kind] || []).push(i.title); });
        const names = { unfunded_bill: 'Bills with no funding on them', wrong_bill: 'Bills out of date', unpaid: `Unpaid for more than ${T.UNPAID_DAYS} days`,
          declared_no_row: 'Declaration signed, no funding entered', row_no_declaration: 'Funded with no signed declaration in Wren', headcount: 'Headcount dates', tfc: 'Tax-Free Childcare' };
        data = { items: c.items.length, by_kind: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.length])) };
        text = c.items.length ? [`${c.items.length} money and funding item${c.items.length === 1 ? ' needs' : 's need'} you:`,
          ...Object.keys(names).filter(k => by[k]).map(k => `**${names[k]} (${by[k].length})**\n${bullet(cap(by[k], 8, n => `and ${n} more`))}`),
          'Say "put everything in my tray" and each one becomes a page in your Drive (WREN DOCS → 00 New - requested by the owner).'].join('\n')
          : 'Nothing is open: every bill matches the engine, nobody is more than 14 days behind, and the funding records and declarations agree.';
        break;
      }
      case 'send_invoices': action = await A.sendInvoices(pool, { ...(period || {}), now }); break;
      case 'reissue': action = await A.reissueBill(pool, { childId: child.id, ...(period || {}), now }); break;
      case 'chase': {
        const dm = /\b(\d{1,3})\s*days?\b/i.exec(q);
        action = await A.chaseUnpaid(pool, { minDays: dm ? Number(dm[1]) : 14, staffId: who.staffId, now }); break;
      }
      case 'draft_reply': action = await A.draftReply(pool, { childId: child.id, ...(period || {}), staffId: who.staffId, now, noModel: !!who.noModel }); if (action.model_ms) timings.model_ms += action.model_ms; break;
      case 'tray': {
        const r = await T.run(pool, { now });
        action = { kind: 'tray', sent: false, ...r, files: undefined, text: `Your tray is up to date: ${r.items} open item${r.items === 1 ? '' : 's'}, one page each, plus a summary page (${r.written} written, ${r.unchanged} unchanged, ${r.removed} removed because they are sorted). They reach Drive "WREN DOCS → 00 New - requested by the owner" as PDFs within the hour.` };
        break;
      }
      case 'tray_note': {
        const last = prevBot[0];
        if (!last) { action = { kind: 'tray', sent: false, text: 'There is no answer above to put in your tray. Ask me something first, then say "put this in my tray".' }; break; }
        const title = (prevUser[0] || 'Note from Wren Chat').replace(/\s+/g, ' ').slice(0, 80);
        const r = T.addNote(title, last, { now });
        action = { kind: 'tray', sent: false, note: true, existed: r.existed, text: `Done: that answer is ${r.existed ? 'already ' : ''}in your tray as "${title}". It reaches Drive "WREN DOCS → 00 New - requested by the owner" as a PDF within the hour.` };
        break;
      }
      default: return { handled: false, reason: 'no_intent', timings };
    }
  } catch (e) {
    console.error('[finance-ai]', intent, 'failed:', e.message);
    return { handled: true, intent, routed_by: routedBy, error: true, worded_by: 'facts', timings: { ...timings, total_ms: Date.now() - t0 },
      text: `I could not work that out (${String(e.message).slice(0, 120)}). Nothing was sent or changed.` };
  }
  if (action) { text = action.text; links = action.links || links; }
  timings.facts_ms = Date.now() - tf - (action && action.model_ms ? action.model_ms : 0);

  // Re-wording by the model is OFF unless settings.finance_ai_reword = 'true' (measured 30 Nov: it adds about 7 s to an
  // answer that is ready in under 1 s, and it tends to drop a figure). The plain facts are the answer by default.
  let wordedBy = 'facts';
  const reword = who.reword != null ? !!who.reword : await settingOn(pool, 'finance_ai_reword');
  if (rephrase && reword && !who.noModel) {
    const factsText = A.factsForModel(data);
    const r = await M.chat(pool, { system: REPHRASE, user: `QUESTION: ${q}\n\nFACTS:\n${factsText}`, maxTokens: 380, temperature: 0.1, timeoutMs: 60000 });
    timings.model_ms += r.ms; usedModel = r.model;
    if (r.ok && A.figuresOk(r.text, factsText) && /cause/i.test(r.text) === true) { text = r.text; wordedBy = 'model'; }
    else wordedBy = r.ok ? 'facts (the model\'s wording failed the figure check)' : 'facts (the model did not answer)';
  }
  timings.total_ms = Date.now() - t0;
  return { handled: true, intent, routed_by: routedBy, text, links, action: action ? { ...action, text: undefined, links: undefined, facts: undefined } : null,
    data, timings, model: usedModel, worded_by: wordedBy };
}

module.exports = { answer, route, parsePeriod, parseWho, mayUse, allowedIds, INTENTS, MONEY, facts: F, actions: A, tray: T, model: M };
