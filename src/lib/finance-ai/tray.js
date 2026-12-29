'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const F = require('./facts');

const DIR = () => process.env.FINANCE_TRAY_DIR || '/app/data/finance-tray';
const MARK = '<!-- wren-finance-tray: written by Wren; replaced on every run, removed when sorted -->';
const NOTE_MARK = '<!-- wren-finance-tray-note: you asked for this; delete it when you are done -->';
const PREFIX = 'Money - ';
const UNPAID_DAYS = 14;
const HEADCOUNT_WINDOW_DAYS = 45;

const kid = (r) => { const c = String(r.first || '').trim().charAt(0).toUpperCase(); return `child ${r.child_id != null ? r.child_id : r.id}${/[^\s\d]/.test(c) ? ` (${c})` : ''}`; };
const safe = (s) => String(s).replace(/[^A-Za-z0-9 ,.()£+-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 110);

function page(title, { wrong, figures, button, more = [] }, today) {
  return [
    `# ${title}`, '', `*From Wren, ${F.niceDate(today)}. Figures are live from the invoice engine and the family ledger.*`, '',
    '## What is wrong', '', wrong, '',
    '## The figures', '', ...figures.map(f => `- ${f}`), '',
    '## The one button', '', button, '',
    ...(more.length ? ['## Worth knowing', '', ...more.map(m => `- ${m}`), ''] : []),
    MARK, '',
  ].join('\n');
}

/** Every open item, as { file, title, kind, body, sort }. Read-only. */
async function collect(db, { now = null } = {}) {
  const today = F.londonYmd(now);
  const items = [];
  const add = (kind, key, title, parts, sort = 5) => items.push({ kind, title, sort, file: `${PREFIX}${safe(title)}.md`, key, body: page(title, parts, today) });

  // 1. wrong bills: this billing month and the next one
  const [y, m] = today.split('-').map(Number);
  const months = [{ year: y, month: m }, m === 12 ? { year: y + 1, month: 1 } : { year: y, month: m + 1 }];
  const unfundedSeen = new Set();
  for (const per of months) {
    let w;
    try { w = await F.wrongBills(db, { ...per, now }); } catch (e) { console.error('[finance-tray] wrong bills', per, e.message); continue; }
    for (const u of w.unfunded) {
      unfundedSeen.add(u.child_id);
      add('unfunded_bill', `unfunded-${u.invoice_id}`, `Bill has no funding on it - ${kid(u)} ${w.period.label}`, {
        wrong: `The family of ${kid(u)} signed a ${u.hours_here ? u.hours_here + '-hour ' : ''}${u.entitlement_label} declaration on ${F.niceDate(u.signed_on)}, but no funding record was ever entered for the term. So the ${w.period.label} bill went out with no funding taken off.`,
        figures: [`Billed: ${F.gbp(u.billed_pence)} (bill ${u.invoice_number || u.invoice_id})`,
          u.with_funding_pence != null ? `With the funding entered: ${F.gbp(u.with_funding_pence)}` : 'With the funding entered: Wren could not price it; enter the funding and look at Billing changes',
          ...(u.with_funding_pence != null ? [`Over-billed by: ${F.gbp(u.billed_pence - u.with_funding_pence)}`] : [])],
        button: `Roost → the child's profile → **Funding** tab → **Add funding** for this term (/child-profile.html?id=${u.child_id}#funding). Then in Wren Chat say "re-issue child ${u.child_id}'s ${w.period.label} bill" and tick the pack.`,
        more: ['Entering funding and re-issuing change what the family owes: both are your decision. Wren has changed nothing.',
          'The "with funding" figure was worked out by the invoice engine in a test that saved nothing.'],
      }, 1);
    }
    for (const s of w.stale) {
      if (s.fix === 'check') {   // task 1135: two bills for one month, so there is no button to press
        add('wrong_bill', `stale-${s.invoice_id}`, `Two bills in one month, check by hand - ${kid(s)} ${w.period.label}`, {
          wrong: 'This child has more than one bill for the month. The invoice engine prices the whole month, so each bill looks wrong on its own. Updating or re-issuing one of them could charge the family twice.',
          figures: [`This bill: ${F.gbp(s.billed_pence)} (bill ${s.invoice_number || s.invoice_id})`, ...(s.other_bills || []).map(o => `Other bill: ${F.gbp(o.amount_pence)} (bill ${o.invoice_number || o.id})`),
            `The whole month today: ${F.gbp(s.should_pence)}`],
          button: `Add the bills together and compare them with the whole month (/child-profile.html?id=${s.child_id}#billing). If they agree, nothing is wrong.`,
        }, 2);
        continue;
      }
      const fix = s.fix === 'regenerate' ? '**Update** (the family has not been emailed this bill)' : s.fix === 'reissue' ? '**Reissue** (credit note and a replacement; the family has been emailed this bill)' : '**Carry to the next bill** (an EyLog import cannot be re-issued)';
      add('wrong_bill', `stale-${s.invoice_id}`, `Bill out of date - ${kid(s)} ${w.period.label}`, {
        wrong: `This bill no longer matches what the invoice engine says today. What differs: ${s.reason}.${s.would_zero ? ' It would become £0, which usually means the booking pattern is missing, not that nothing is owed.' : ''}`,
        figures: [`Billed: ${F.gbp(s.billed_pence)} (bill ${s.invoice_number || s.invoice_id})`, `Should be today: ${F.gbp(s.should_pence)}`,
          `Difference: ${s.diff_pence > 0 ? 'under-billed' : 'over-billed'} by ${F.gbp(Math.abs(s.diff_pence))}`, `Emailed to the family: ${s.emailed ? 'yes' : 'no'}. Paid in full: ${s.paid ? 'yes' : 'no'}.`],
        button: `Roost → the child's profile → **Billing changes** tab → ${fix} (/child-profile.html?id=${s.child_id}#billing). Or in Wren Chat: "re-issue child ${s.child_id}'s ${w.period.label} bill", then tick the pack.`,
      }, 2);
    }
  }

  // 2. unpaid for more than 14 days
  try {
    const u = await F.unpaid(db, { minDays: UNPAID_DAYS, now });
    for (const f of u.families) {
      add('unpaid', `unpaid-${f.child_ids.join('+')}`, `Unpaid ${f.days_overdue} days - ${f.child_ids.map((id, i) => kid({ child_id: id, first: (f.firsts || [])[i] })).join(' and ')}`, {
        wrong: `This family has a balance still owed and the oldest unpaid bill was due on ${F.niceDate(f.oldest_due_on)}, ${f.days_overdue} days ago. No Direct Debit is about to collect it.`,
        figures: [`Owed on the account: ${F.gbp(f.balance_pence)} (the figure in the parents' app)`,
          ...f.invoices.map(i => `Bill ${i.invoice_number || i.invoice_id}: ${F.gbp(i.left_pence)} left, due ${F.niceDate(i.due_on)}`)],
        button: `In Wren Chat say **"chase unpaid"**. Wren drafts a reminder for each family; you approve the ones you want in Roost → Comms → Messaging → **Needs approval**. Nothing is sent until you approve it.`,
        more: [`To see why first, ask Wren Chat: "what does child ${f.child_ids[0]} owe and why".`],
      }, 3);
    }
  } catch (e) { console.error('[finance-tray] unpaid', e.message); }

  // 3. declarations and funding records that do not match
  try {
    const g = await F.fundingGaps(db, { today });
    for (const d of g.declared_no_row) {
      if (unfundedSeen.has(d.child_id)) continue;      // already a page of its own, with the bill's figures
      add('declared_no_row', `decl-${d.declaration_id}`, `Declaration signed, no funding entered - ${kid(d)}`, {
        wrong: `The family signed a funding declaration on ${F.niceDate(d.signed_on)} for ${d.term_name || 'term ' + d.term_id}, but the child has no funding record for that term. Any bill raised for the term will have no funding on it.`,
        figures: [`Declared: ${d.hours_here ? d.hours_here + ' hours a week, ' : ''}${d.entitlement_label}${d.taken ? ', ' + String(d.taken).toLowerCase() : ''}`, `Term: ${F.niceDate(d.term_start)} to ${F.niceDate(d.term_end)}`],
        button: `Roost → the child's profile → **Funding** tab → **Add funding** for this term (/child-profile.html?id=${d.child_id}#funding).`,
      }, 1);
    }
    if (g.row_no_declaration.length) {
      const paper = g.row_no_declaration.filter(r => r.ticked_on_paper), none = g.row_no_declaration.filter(r => !r.ticked_on_paper);
      add('row_no_declaration', 'row-no-declaration', `Funded with no signed declaration in Wren - ${g.row_no_declaration.length} children`, {
        wrong: 'These children have a funding record for the current or next term, and no declaration signed in Wren for it. The council can ask to see a signed declaration for every funded child.',
        figures: [`No declaration at all: ${none.length}${none.length ? ': ' + none.map(r => `${kid(r)}`).join(', ') : ''}`,
          `Ticked "declaration signed" on the record, but nothing signed in Wren (paper or EyLog): ${paper.length}${paper.length ? ': ' + paper.map(r => `${kid(r)}`).join(', ') : ''}`],
        button: 'Roost → Finance → Funding → **Send declaration** to each family (they sign it in the parents\' app). Sending is your call: Wren has sent nothing.',
      }, 4);
    }
  } catch (e) { console.error('[finance-tray] funding gaps', e.message); }

  // 4. headcount dates
  try {
    const h = await F.headcount(db, { now });
    for (const t of h.terms) {
      if (t.headcount_date == null) {
        if (!t.is_current && !t.children) continue;
        add('headcount', `headcount-${t.term_id}`, `No headcount date set - ${safe(t.name || 'term ' + t.term_id)}`, {
          wrong: `The ${t.is_current ? 'current' : 'next'} funding term has no headcount date in Wren, so Wren cannot prepare the headcount pack or remind you.`,
          figures: [`Term: ${F.niceDate(t.start)} to ${F.niceDate(t.end)}`, `Funded children on it: ${t.children}`, `Term-time hours a week: ${t.hours_week}`],
          button: 'Roost → Finance → **Funding dates** (/funding-dates.html) → set the headcount date for the term.',
        }, 4);
      } else if (t.days_to_headcount >= -7 && t.days_to_headcount <= HEADCOUNT_WINDOW_DAYS) {
        add('headcount', `headcount-${t.term_id}`, `Headcount ${t.days_to_headcount >= 0 ? 'in ' + t.days_to_headcount + ' days' : Math.abs(t.days_to_headcount) + ' days ago'} - ${safe(t.name || 'term ' + t.term_id)}`, {
          wrong: `The headcount date for this term is ${F.niceDate(t.headcount_date)}. The claim has to be right in the council's portal by then.`,
          figures: [`Funded children: ${t.children}`, `Term-time hours a week: ${t.hours_week}`, ...t.by_type.map(b => `${b.label}: ${b.children} children, ${Math.round(b.hours_week * 100) / 100} hours`),
            `Signed declaration but no funding record: ${h.declared_no_row}`, `Funding record but no signed declaration in Wren: ${h.row_no_declaration}`],
          button: 'Roost → Finance → **Ready to sign off** (/signoff-packs.html) → prepare and tick the funding headcount pack, then "Fill from Wren" in the portal. Wren never presses Submit.',
        }, 2);
      }
    }
  } catch (e) { console.error('[finance-tray] headcount', e.message); }

  // 5. Tax-Free Childcare
  try {
    const t = await F.tfcMismatches(db);
    if (t.no_reference.length) add('tfc', 'tfc-no-reference', `Tax-Free Childcare with no reference on file - ${t.no_reference.length} children`, {
      wrong: 'These families have paid by Tax-Free Childcare in the last 120 days, but the child has no TFC reference on their record. Wren cannot match their next payment by reference, so it will wait in Reconcile.',
      figures: t.no_reference.map(r => `${kid(r)}: ${r.payments} payment${r.payments === 1 ? '' : 's'}, ${F.gbp(r.pence)}, the last on ${F.niceDate(r.last_on)}`),
      button: 'Roost → the child\'s profile → **Details** → Tax-Free Childcare reference (/child-profile.html?id=<child id>#details). The family can also add it in the parents\' app under My details.',
    }, 5);
    if (t.reference_differs.length) add('tfc', 'tfc-differs', `Tax-Free Childcare reference differs on an unpaid bill - ${t.reference_differs.length} bills`, {
      wrong: 'The TFC reference printed on these unpaid bills is not the one on the child\'s record now. A family paying with the bill\'s reference may not be matched.',
      figures: t.reference_differs.map(r => `${kid(r)}: bill ${r.invoice_number || r.invoice_id}, ${F.gbp(r.left_pence)} left to pay`),
      button: 'Roost → Finance → Invoices (/money.html) → open the bill → check the reference against the child\'s record, then re-send it if it changed.',
    }, 5);
  } catch (e) { console.error('[finance-tray] tfc', e.message); }

  items.sort((a, b) => a.sort - b.sort || a.title.localeCompare(b.title));
  return { today, items };
}

function ensureDir() {
  const dir = DIR();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
const write = (file, text) => { fs.writeFileSync(file + '.part', text, { mode: 0o600 }); fs.renameSync(file + '.part', file); };

/**
 * Write every open item, delete the pages for items that are sorted, and write the summary page.
 * @returns {{dir, written:number, removed:number, unchanged:number, by_kind:object, files:string[]}}  (no page text)
 */
async function run(db, { now = null } = {}) {
  const { today, items } = await collect(db, { now });
  const dir = ensureDir();
  const by = {};
  for (const i of items) by[i.kind] = (by[i.kind] || 0) + 1;
  const summaryTitle = '00 Money and funding - what needs sorting';
  const label = { unfunded_bill: 'Bills with no funding on them', wrong_bill: 'Bills out of date', unpaid: `Unpaid for more than ${UNPAID_DAYS} days`,
    declared_no_row: 'Declaration signed, no funding entered', row_no_declaration: 'Funded with no signed declaration in Wren', headcount: 'Headcount dates', tfc: 'Tax-Free Childcare' };
  const summary = [`# Money and funding: what needs sorting`, '', `*From Wren, ${F.niceDate(today)}. One page each in this folder; this is the list.*`, '',
    items.length ? `**${items.length} open item${items.length === 1 ? '' : 's'}.**` : '**Nothing open. Every bill matches the engine, nobody is more than 14 days behind, and the funding records and declarations agree.**', '',
    ...Object.keys(label).filter(k => by[k]).flatMap(k => [`## ${label[k]} (${by[k]})`, '', ...items.filter(i => i.kind === k).map(i => `- ${i.title}`), '']),
    '## How to use these', '', '- Each page says what is wrong, the exact figures and the one button in Roost that fixes it.',
    '- You can ask Wren Chat (Roost → AI) the same things: "which bills are wrong", "who hasn\'t paid", "what does child 123 owe and why".',
    '- Wren sends nothing and changes no bill by itself. Packs wait for your tick; drafts wait for your approval.', '', MARK, ''].join('\n');
  const want = new Map(items.map(i => [i.file, i.body]));
  want.set(`${PREFIX}${summaryTitle}.md`, summary);

  let written = 0, unchanged = 0, removed = 0;
  for (const [file, body] of want) {
    const full = path.join(dir, file);
    let old = null;
    try { old = fs.readFileSync(full, 'utf8'); } catch (_) { /* new */ }
    // the date line changes every day; a page whose facts have not changed is not rewritten (so Drive keeps its PDF)
    const strip = (s) => String(s || '').replace(/^\*From Wren, [^\n]*\n/m, '');
    if (old != null && strip(old) === strip(body)) { unchanged++; continue; }
    write(full, body); written++;
  }
  for (const f of fs.readdirSync(dir)) {
    if (!f.startsWith(PREFIX) || !f.endsWith('.md') || want.has(f)) continue;
    const full = path.join(dir, f);
    let text = '';
    try { text = fs.readFileSync(full, 'utf8'); } catch (_) { continue; }
    if (text.includes(MARK)) { fs.unlinkSync(full); removed++; }      // sorted. Notes (NOTE_MARK) and anything else stay.
  }
  return { dir, today, items: items.length, written, unchanged, removed, by_kind: by, files: [...want.keys()] };
}

function addNote(title, text, { now = null } = {}) {
  const dir = ensureDir();
  const today = F.londonYmd(now);
  const h = crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 6);
  const file = `${PREFIX}Note ${today} (${h}).md`;   // task 1641: the question can hold a child's name, so it is the page's heading only
  const body = [`# ${title}`, '', `*You asked Wren to put this in your tray on ${F.niceDate(today)}.*`, '', String(text).trim(), '', NOTE_MARK, ''].join('\n');
  const full = path.join(dir, file);
  const existed = fs.existsSync(full);
  write(full, body);
  return { file, existed };
}

module.exports = { collect, run, addNote, DIR, MARK, NOTE_MARK, PREFIX, UNPAID_DAYS };
