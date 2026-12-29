'use strict';

const hermes = require('./inbox-hermes');
const sovereign = require('./sovereign-model');
const { isLocalOnly } = require('./local-only');
const { SAFEGUARD_RE } = require('./safeguarding-keywords');

const REQUEST_TYPES = ['question', 'documents', 'complaint', 'change_of_details', 'money', 'safeguarding'];
const money = p => (p == null ? null : `£${(Number(p) / 100).toFixed(2)}`);
const ymd = hermes.ymd;
const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

// ── who is an authority? (domain rules; a table would be one more thing to keep) ─────────────────
const AUTHORITIES = [
  [/(^|\.)ofsted\.gov\.uk$/i,            { key: 'ofsted',  name: 'Ofsted',               group: 'ofsted'  }],
  [/(^|\.)ealing\.gov\.uk$/i,            { key: 'council', name: 'Ealing Council',       group: 'council' }],
  [/(^|\.)hmrc\.gov\.uk$/i,              { key: 'hmrc',    name: 'HMRC',                 group: 'government' }],
  [/(^|\.)ico\.org\.uk$/i,               { key: 'ico',     name: 'Information Commissioner\'s Office', group: 'regulator' }],
  [/(^|\.)education\.gov\.uk$/i,         { key: 'dfe',     name: 'Department for Education', group: 'government' }],
  [/(^|\.)(nhs\.uk|nhs\.net)$/i,         { key: 'health',  name: 'NHS / health services', group: 'health'  }],
  [/(^|\.)gov\.uk$/i,                    { key: 'gov',     name: 'Government or a local authority', group: 'council' }],
];
const FREEMAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'hotmail.co.uk', 'yahoo.com', 'yahoo.co.uk',
  'icloud.com', 'aol.com', 'live.com', 'live.co.uk', 'me.com', 'msn.com', 'protonmail.com', 'btinternet.com', 'sky.com']);
const domainOf = e => String(e || '').toLowerCase().trim().split('@')[1] || '';
function authorityFor(email) {
  const d = domainOf(email);
  if (!d) return null;
  for (const [re, a] of AUTHORITIES) if (re.test(d)) return Object.assign({ domain: d }, a);
  return null;
}

// ── the request, by keyword (the model may refine it; it can never undo 'safeguarding') ───────────
const WANT = {
  statement:  /\b(statement( of account)?|account summary|what (do )?(i|we) owe|breakdown of (my|our) (account|payments))\b/i,
  invoice:    /\b((copy|copies) of (the |my |our |last |this )?\w*\s?(invoice|receipt|bill)s?|(re-?send|send|forward|attach)\b[^.?!]{0,40}\b(invoice|receipt|bill)s?|invoice copy)\b/i,
  funding:    /\b(funding (letter|confirmation|statement|breakdown)|proof of (funding|funded hours)|confirm(ation)?\b[^.?!]{0,40}\bfunded hours|letter\b[^.?!]{0,40}\bfund(ed|ing))\b/i,
  policy:     /\b(polic(y|ies)|procedure)\b/i,
  reference:  /\b(reference (request|for)|employment reference|provide (a|us with a) reference|character reference|reference letter)\b/i,
};
const ASKS_FOR_DOC = /\b(send|re-?send|copy|copies|attach|provide|forward|share|supply|could (i|we) (have|get)|can (i|we) (have|get)|please (can|could)|request(ing)?|need)\b/i;
const KEYWORD_TYPES = [
  ['complaint',         /\b(complain\w*|unhappy|disappointed|unacceptable|escalat\w*|not good enough|formal(ly)? raise)\b/i],
  ['change_of_details', /\b(new|chang\w+|updat\w+|moved?|moving)\b[^.?!]{0,50}\b(address|phone|mobile|number|e-?mail|surname|bank details|emergency contact|days|sessions|hours)\b/i],
  ['money',             /\b(invoice|bill|fees?|payment|paid|refund|price (rise|increase)|increase in (price|cost|fees)|overdue|direct debit|balance|credit note|quote|remittance|tax[- ]free)\b/i],
];
function wantedDocs(text) {
  const out = [];
  for (const k of Object.keys(WANT)) if (WANT[k].test(text)) out.push(k);
  // "policy" and "reference" are ordinary words: only a document request when somebody is asking for one.
  return out.filter(k => (k === 'policy' || k === 'reference' || k === 'invoice') ? ASKS_FOR_DOC.test(text) : true);
}
function keywordRequest(text) {
  if (SAFEGUARD_RE.test(text)) return 'safeguarding';
  const docs = wantedDocs(text);
  for (const [t, re] of KEYWORD_TYPES) if (t === 'complaint' && re.test(text)) return 'complaint';
  if (docs.length) return 'documents';
  for (const [t, re] of KEYWORD_TYPES) if (re.test(text)) return t;
  return 'question';
}

// ── sources ──────────────────────────────────────────────────────────────────────────────────────
async function loadEmail(db, id) {
  const { rows } = await db.query(`SELECT * FROM comms_email_queue WHERE id = $1`, [parseInt(id, 10)]);
  return rows[0] || null;
}
/** A parent's portal message, shaped like an email row so facts() and the prompt can read it. */
async function loadMessage(db, id) {
  const { rows } = await db.query(`
    SELECT m.id, m.thread_id AS portal_thread_id, m.sender_type, m.parent_email, m.body, m.created_at,
           t.child_id, t.subject
      FROM messages m JOIN message_threads t ON t.id = m.thread_id
     WHERE m.id = $1`, [parseInt(id, 10)]);
  const m = rows[0];
  if (!m) return null;
  return {
    id: m.id, _message: true, sender_type: m.sender_type, portal_thread_id: m.portal_thread_id, portal_child_id: m.child_id,
    from_email: m.parent_email || '', from_name: '', subject: m.subject || '(portal message)', body_text: m.body || '',
    received_at: m.created_at, section: 'parents', mailbox: null, thread_id: null, direction: 'in',
  };
}

// ── who ──────────────────────────────────────────────────────────────────────────────────────────
async function staffEmailSet(db) {
  try { return new Set((await require('./child-emails').staffEmails(db)).map(e => String(e).toLowerCase())); }
  catch (_) { return new Set(); }
}
async function supplierByDomain(db, email) {
  const d = domainOf(email);
  if (!d || FREEMAIL.has(d)) return null;
  try {
    const { rows } = await db.query(`
      SELECT id, name, category, org_type, what_for, account_ref, status
        FROM suppliers
       WHERE status IS DISTINCT FROM 'inactive'
         AND (lower(split_part(email, '@', 2)) = $1
              OR regexp_replace(regexp_replace(lower(COALESCE(website, '')), '^https?://(www\\.)?', ''), '[/:].*$', '') = $1)
       ORDER BY (lower(split_part(email, '@', 2)) = $1) DESC, id LIMIT 1`, [d]);
    return rows[0] || null;
  } catch (_) { return null; }
}

async function resolveWho(db, src, f) {
  const from = String(src.from_email || '').toLowerCase().trim();
  const who = { kind: 'unknown', known: false, child_ids: [], children: [], supplier_id: null, staff_id: null,
                enquiry_id: null, contact_id: null, authority: null, from_domain: domainOf(from) || null, links: [] };

  // Staff first, always: a member of staff who is also a parent is staff here. Their own address is never
  // treated as a family's (same rule as child-emails.js).
  const staffSet = await staffEmailSet(db);
  if (from && staffSet.has(from)) {
    let st = f.staff;
    if (!st) {
      try { st = (await db.query(`SELECT id, first_name, role, job_title FROM staff WHERE lower(email) = $1 ORDER BY is_active DESC, id LIMIT 1`, [from])).rows[0] || null; }
      catch (_) { st = null; }
    }
    who.kind = 'staff'; who.known = true; who.staff_id = st ? st.id : null;
    who.label = st ? `${st.first_name || 'Member of staff'}${st.job_title || st.role ? ' · ' + (st.job_title || st.role) : ''}` : 'A member of staff';
    if (st) who.links.push({ label: 'Staff profile', href: `/staff-profile.html?id=${st.id}` });
    return who;
  }

  let kids = (f.children || []).map(c => ({ id: c.id, first_name: c.first_name, room: c.room, on_roll: c.on_roll }));
  if (src._message && src.portal_child_id && !kids.some(k => k.id === src.portal_child_id)) {
    try {
      const { rows } = await db.query(`
        SELECT c.id, c.first_name, r.name AS room, c.is_active FROM children c LEFT JOIN rooms r ON r.id = c.room_id WHERE c.id = $1`, [src.portal_child_id]);
      if (rows[0]) kids.unshift({ id: rows[0].id, first_name: rows[0].first_name, room: rows[0].room, on_roll: rows[0].is_active === true });
    } catch (_) {}
  }
  if (kids.length) {
    who.kind = 'family'; who.known = true; who.children = kids; who.child_ids = kids.map(k => k.id);
    who.label = `Family of ${kids.map(k => `${k.first_name || 'child'} (${k.room || 'no room'})`).join(', ')}`;
    for (const k of kids) who.links.push({ label: `Child ${k.id}`, href: `/child-profile.html?id=${k.id}` });
    try {
      const { rows } = await db.query(`SELECT id FROM contacts WHERE lower(primary_email) = $1 LIMIT 1`, [from]);
      if (rows[0]) who.contact_id = rows[0].id;
    } catch (_) {}
    return who;
  }

  const auth = authorityFor(from);
  if (auth) {
    who.kind = 'authority'; who.known = true; who.authority = auth; who.label = auth.name;
    const sup = f.supplier || await supplierByDomain(db, from);
    if (sup) { who.supplier_id = sup.id; who.links.push({ label: 'Directory entry', href: `/supplier-directory.html?supplier=${sup.id}` }); }
    return who;
  }

  const sup = f.supplier || await supplierByDomain(db, from);
  if (sup) {
    who.kind = 'supplier'; who.known = true; who.supplier_id = sup.id;
    who.label = `${sup.name}${sup.org_type || sup.category ? ' · ' + (sup.org_type || sup.category) : ''}`;
    who.supplier = { id: sup.id, name: sup.name, what_for: sup.what_for || null, account_ref: sup.account_ref || null };
    who.links.push({ label: 'Supplier', href: `/supplier-directory.html?supplier=${sup.id}` });
    return who;
  }

  if (f.enquiry) {
    who.kind = 'prospect'; who.known = true; who.enquiry_id = f.enquiry.id;
    who.label = `Prospective family · enquiry ${f.enquiry.id}`;
    who.links.push({ label: 'Enquiry', href: `/admin/enquiries?id=${f.enquiry.id}` });
    return who;
  }
  if (src.section === 'admissions') { who.kind = 'prospect'; who.label = 'A prospective family (no enquiry on file yet)'; return who; }
  who.label = 'Not on file';
  return who;
}

// ── the background: one line and a link each ─────────────────────────────────────────────────────
const tryRows = async (db, sql, params) => { try { return (await db.query(sql, params)).rows; } catch (_) { return []; } };

async function background(db, src, who, f) {
  const items = [];
  const from = String(src.from_email || '').toLowerCase().trim();
  const add = (kind, line, link, extra) => items.push(Object.assign({ kind, line, link: link || null }, extra || {}));

  // 1. the last interactions — email both ways, then portal messages for a family
  if (from) {
    const rows = await tryRows(db, `
      SELECT id, direction, subject, COALESCE(received_at, sent_at) AS at, status
        FROM comms_email_queue
       WHERE (lower(from_email) = $1 OR lower(to_email) = $1) AND id <> $2
       ORDER BY COALESCE(received_at, sent_at) DESC NULLS LAST LIMIT 5`, [from, src._message ? -1 : src.id]);
    for (const r of rows) {
      add('interaction', `${ymd(r.at) || 'undated'} · ${r.direction === 'out' ? 'we wrote' : 'they wrote'}${r.direction !== 'out' && r.status === 'sent' ? ' (we replied)' : ''}: ${clip(r.subject || '(no subject)', 80)}`,
        `/admin/communications/gmail-inbox?email=${r.id}`, { email_id: r.id });
    }
  }
  if (who.child_ids.length) {
    const rows = await tryRows(db, `
      SELECT m.id, m.thread_id, m.sender_type, m.created_at, t.child_id
        FROM messages m JOIN message_threads t ON t.id = m.thread_id
       WHERE t.child_id = ANY($1::int[]) AND m.id <> $2 AND m.retracted_at IS NULL
       ORDER BY m.created_at DESC LIMIT 3`, [who.child_ids, src._message ? src.id : -1]);
    for (const r of rows) {
      add('interaction', `${ymd(r.created_at)} · portal message ${r.sender_type === 'parent' ? 'from the family' : 'from us'} (child ${r.child_id})`,
        `/admin/communications/messages?thread=${r.thread_id}`);
    }
  }
  if (who.contact_id) {
    const rows = await tryRows(db, `
      SELECT summary, generated_at FROM contact_conversation_summaries
       WHERE contact_id = $1 AND summary IS NOT NULL ORDER BY generated_at DESC LIMIT 1`, [who.contact_id]);
    if (rows[0]) add('summary', `Earlier conversations (summarised ${ymd(rows[0].generated_at)}): ${clip(rows[0].summary, 260)}`, null);
  }

  // 2. open tasks tied to this email, these children or this supplier
  {
    const refs = [];
    if (!src._message) refs.push(`email:${src.id}`, String(src.id));
    const rows = await tryRows(db, `
      SELECT id, title, due_date, status FROM tasks
       WHERE status IN ('open', 'in_progress') AND archived_at IS NULL
         AND ( (linked_to IN ('child', 'children') AND linked_id = ANY($1::int[]))
            OR (relevant_kind = 'child' AND relevant_ref = ANY($2::text[]))
            OR (linked_to IN ('email', 'comms_email') AND linked_id = $3)
            OR (source IN ('email', 'inbox', 'inbox-hermes') AND source_ref = ANY($4::text[]))
            OR (linked_to = 'supplier' AND linked_id = $5) )
       ORDER BY due_date NULLS LAST, id LIMIT 5`,
      [who.child_ids, who.child_ids.map(String), src._message ? -1 : src.id, refs, who.supplier_id || -1]);
    for (const r of rows) add('task', `Open task ${r.id}${r.due_date ? ', due ' + ymd(r.due_date) : ''}: ${clip(r.title, 90)}`, `/tasks.html?task=${r.id}`, { task_id: r.id });
  }

  // 3. money: the balance, from the same statement the family would be sent
  if (who.kind === 'family' && who.child_ids.length) {
    let done = false;
    try {
      const FS = require('./finance-statement');
      const st = await FS.familyStatement(db, { childId: who.child_ids[0] });
      if (st && st.totals) {
        const b = Number(st.totals.balance_pence || 0);
        add('balance', b > 0 ? `Balance: ${money(b)} owed to us` : b < 0 ? `Balance: ${money(-b)} in credit` : 'Balance: nothing owed',
          `/admin/finance?statement_child=${who.child_ids[0]}`, { balance_pence: b });
        done = true;
      }
    } catch (_) {}
    if (!done && f.outstanding) add('balance', `Outstanding on recent invoices: ${f.outstanding}`, '/admin/finance');
    if ((f.invoices || []).length) {
      const i = f.invoices[0];
      add('invoice', `Latest invoice ${i.number}${i.period ? ' (' + i.period + ')' : ''}: total ${i.total || 'not stated'}, outstanding ${i.outstanding || '£0.00'}, ${i.status || 'status unknown'}`, '/admin/finance');
    }
  }

  // 4. recent incidents and absences — counts and dates only; the detail stays behind the link
  if (who.child_ids.length) {
    const inc = await tryRows(db, `
      SELECT child_id, count(*)::int AS n, max(incident_date) AS latest
        FROM incidents WHERE child_id = ANY($1::int[]) AND incident_date >= CURRENT_DATE - 30 GROUP BY child_id`, [who.child_ids]);
    for (const r of inc) add('incident', `Child ${r.child_id}: ${r.n} accident/incident form${r.n === 1 ? '' : 's'} in the last 30 days, latest ${ymd(r.latest)}`, `/incidents.html?child_id=${r.child_id}`);
    const abs = await tryRows(db, `
      SELECT child_id, count(DISTINCT date)::int AS n, max(date) AS latest
        FROM attendance WHERE child_id = ANY($1::int[]) AND absent = true AND date >= CURRENT_DATE - 14 GROUP BY child_id`, [who.child_ids]);
    for (const r of abs) add('absence', `Child ${r.child_id}: absent ${r.n} day${r.n === 1 ? '' : 's'} in the last 14, latest ${ymd(r.latest)}`, `/child-profile.html?id=${r.child_id}`);
  }
  if (who.kind === 'staff' && who.staff_id) {
    const rows = await tryRows(db, `
      SELECT id, absence_type, status, start_date, end_date FROM absence_requests
       WHERE staff_id = $1 AND end_date >= CURRENT_DATE - 30 ORDER BY start_date DESC LIMIT 3`, [who.staff_id]);
    for (const r of rows) add('absence', `${r.absence_type || 'Absence'} ${ymd(r.start_date)} to ${ymd(r.end_date)} (${r.status})`, `/staff-profile.html?id=${who.staff_id}`);
  }

  // 5. a supplier or an authority: what we spend, when it renews, when we last spoke
  if (who.supplier_id) {
    const rows = await tryRows(db, `
      SELECT spend_12m_pence, payments_12m, last_paid_on, payment_method, last_spoke_at,
             (SELECT min(renewal_date) FROM supplier_contracts c WHERE c.supplier_id = s.id AND c.status <> 'inactive' AND c.renewal_date >= CURRENT_DATE) AS next_renewal,
             (SELECT count(*)::int FROM supplier_contracts c WHERE c.supplier_id = s.id AND c.status <> 'inactive') AS contracts
        FROM suppliers s WHERE id = $1`, [who.supplier_id]);
    const s = rows[0];
    if (s) {
      if (s.spend_12m_pence != null && Number(s.spend_12m_pence) > 0) {
        add('spend', `Paid ${money(s.spend_12m_pence)} over the last 12 months in ${s.payments_12m || 0} payment${s.payments_12m === 1 ? '' : 's'}${s.last_paid_on ? ', last on ' + ymd(s.last_paid_on) : ''}${s.payment_method ? ' by ' + s.payment_method : ''}`,
          `/supplier-directory.html?supplier=${who.supplier_id}`);
      }
      if (s.next_renewal) add('renewal', `Contract renews ${ymd(s.next_renewal)}`, `/supplier-directory.html?supplier=${who.supplier_id}`);
      else if (s.contracts) add('renewal', `${s.contracts} contract${s.contracts === 1 ? '' : 's'} on file, no renewal date recorded`, `/supplier-directory.html?supplier=${who.supplier_id}`);
    }
  }
  if (f.enquiry) {
    add('enquiry', `Enquiry ${f.enquiry.id}: stage ${f.enquiry.stage || f.enquiry.status || 'new'}, wants to start ${f.enquiry.preferred_start_date || f.enquiry.start_date_requested || 'date not given'}, ${f.enquiry.replied_at ? 'we have replied' : 'not yet replied to'}`,
      `/admin/enquiries?id=${f.enquiry.id}`);
  }
  if (f.thread_message_count > 1) add('thread', `Message ${f.thread_message_count} in this conversation; we have sent ${f.thread_replies_sent || 0}`, null);
  return items;
}

// ── the documents they asked for, as drafts ──────────────────────────────────────────────────────
const NURSERY = 'Your Nursery';
function fundingLetter(who, f) {
  const lines = [`**${NURSERY}** · 123 Example Lane, London AB1 2CD`, '', `Date: ${ymd(new Date())}`, '', 'To whom it may concern,', ''];
  const kids = who.children || [];
  if (!(f.funding || []).length) {
    lines.push(`This letter confirms that [CHECK: child's full name] attends ${NURSERY}.`,
      '', 'Funded hours: [CHECK: Wren holds no funding line for this term. Add the hours by hand or do not send this letter]');
  } else {
    for (const fn of f.funding) {
      const k = kids.find(c => c.id === fn.child_id);
      lines.push(`This letter confirms that ${k ? k.first_name : '[CHECK: child\'s name]'} [CHECK: surname] attends ${NURSERY}`
        + `${f.term ? ` and, for the ${f.term.name} term (${f.term.start} to ${f.term.end}),` : ''} receives `
        + `${fn.funded_hours_week != null ? fn.funded_hours_week + ' funded hours a week' : '[CHECK: funded hours a week]'}`
        + `${fn.weeks_in_term ? ' over ' + fn.weeks_in_term + ' weeks' : ''}${fn.stretched ? ' (stretched across the year)' : ''}`
        + `${fn.type ? ', funding type: ' + fn.type : ''}.`);
      if (!fn.declaration_signed) lines.push('', '[CHECK: the parental declaration for this term is not signed]');
    }
  }
  lines.push('', 'Yours faithfully,', '', '[CHECK: name and role of the person signing]', NURSERY);
  return lines.join('\n');
}
function referenceTemplate() {
  return [`**${NURSERY}** · 123 Example Lane, London AB1 2CD`, '', `Date: ${ymd(new Date())}`, '',
    'Private and confidential', '', 'Dear [CHECK: name of the person asking],', '',
    'Reference for [CHECK: full name]', '',
    `I confirm that [CHECK: full name] was employed by ${NURSERY} as [CHECK: job title] from [CHECK: start date] to [CHECK: leaving date].`, '',
    '[CHECK: reason for leaving, only if we choose to give it]', '',
    '[CHECK: safeguarding question. If they ask whether there were any safeguarding concerns or disciplinary action, the manager answers this personally. Never leave it blank.]', '',
    'This reference is given in good faith and in confidence, on the information we hold.', '',
    'Yours sincerely,', '', '[CHECK: name and role]', NURSERY].join('\n');
}

async function gatherDocuments(db, src, who, f, text) {
  const wanted = wantedDocs(text);
  const docs = [];
  const missing = [];
  if (!wanted.length) return { docs, missing };
  const family = who.kind === 'family' && who.child_ids.length;

  if (wanted.includes('statement')) {
    if (family) {
      try {
        const FS = require('./finance-statement');
        const st = await FS.familyStatement(db, { childId: who.child_ids[0] });
        if (st) {
          const rows = (st.rows || []).slice(-12).map(r => ({
            date: r.on_date || '', what: clip([r.type, r.ref, r.description].filter(Boolean).join(' · '), 70),
            debit: r.debit_pence ? money(r.debit_pence) : '', credit: r.credit_pence ? money(r.credit_pence) : '',
            balance: r.balance_pence != null ? money(r.balance_pence) : '' }));
          docs.push({
            kind: 'statement', status: 'draft', title: 'Statement of account (draft)',
            href: `/admin/finance?statement_child=${who.child_ids[0]}`,
            api: `/api/finance/statements/statement?child_id=${who.child_ids[0]}`,
            facts: { family_id: st.family_id, child_ids: (st.children || []).map(c => c.id), lines: (st.rows || []).length,
                     balance: money(st.totals.balance_pence), balance_pence: Number(st.totals.balance_pence || 0),
                     period_from: st.period && ymd(st.period.from), period_to: st.period && ymd(st.period.to), problems: st.problem_count || 0 },
            rows,
            check: st.problem_count ? `The statement has ${st.problem_count} line${st.problem_count === 1 ? '' : 's'} flagged for review. Look at them before sending.`
                                    : 'Check the balance and the last few lines before sending.',
          });
        } else missing.push('a statement (no account found for this family)');
      } catch (e) { missing.push(`a statement (could not be drawn up: ${clip(e.message, 80)})`); }
    } else missing.push('a statement (the sender is not matched to a family)');
  }

  if (wanted.includes('invoice')) {
    if (family && (f.invoices || []).length) {
      for (const i of f.invoices.slice(0, 2)) {
        docs.push({ kind: 'invoice', status: 'draft', title: `Invoice ${i.number}${i.period ? ' · ' + i.period : ''}`,
          href: `/api/finance/invoices/${i.id}/pdf`, facts: { invoice_id: i.id, child_id: i.child_id, total: i.total, outstanding: i.outstanding, status: i.status },
          check: 'Check it is the invoice they mean.' });
      }
    } else missing.push(family ? 'an invoice copy (no invoice on file)' : 'an invoice copy (the sender is not matched to a family)');
  }

  if (wanted.includes('funding')) {
    if (family) docs.push({ kind: 'funding_letter', status: 'draft', title: 'Funding confirmation letter (draft)', body_md: fundingLetter(who, f),
      facts: { child_ids: who.child_ids, term: f.term ? f.term.name : null, funding_lines: (f.funding || []).length },
      check: 'Fill in every [CHECK] and have a manager sign it.' });
    else missing.push('a funding letter (the sender is not matched to a family)');
  }

  if (wanted.includes('policy')) {
    // Only policies marked for parents ever leave the building; words from the message pick which.
    const words = Array.from(new Set(String(text).toLowerCase().match(/[a-z]{4,}/g) || []))
      .filter(w => !['policy', 'policies', 'procedure', 'please', 'could', 'would', 'send', 'copy', 'your', 'have', 'with', 'that', 'this', 'thank', 'thanks', 'nursery', 'about', 'regards', 'kind'].includes(w));
    const rows = await tryRows(db, `
      SELECT id, title, category, version_label, effective_date FROM policies
       WHERE is_active = true AND parent_facing = true ORDER BY sort_order NULLS LAST, title`, []);
    const scored = rows.map(p => ({ p, n: words.filter(w => String(p.title).toLowerCase().includes(w)).length })).filter(x => x.n > 0)
      .sort((a, b) => b.n - a.n).slice(0, 3);
    for (const { p } of scored) {
      docs.push({ kind: 'policy', status: 'draft', title: `Policy: ${p.title}`, href: `/policies.html?id=${p.id}`,
        facts: { policy_id: p.id, version: p.version_label || null, effective: ymd(p.effective_date) },
        check: 'Check it is the current version before attaching.' });
    }
    if (!scored.length) {
      // Nothing marked for parents matched. A policy that is NOT marked for parents can still be the one they
      // mean, so it is offered with a plain warning rather than hidden; it is still only a draft to check.
      const other = await tryRows(db, `SELECT id, title, version_label, effective_date FROM policies WHERE is_active = true AND parent_facing IS DISTINCT FROM true`, []);
      const alt = other.map(p => ({ p, n: words.filter(w => String(p.title).toLowerCase().includes(w)).length })).filter(x => x.n > 0)
        .sort((a, b) => b.n - a.n).slice(0, 2);
      for (const { p } of alt) {
        docs.push({ kind: 'policy', status: 'draft', title: `Policy: ${p.title}`, href: `/policies.html?id=${p.id}`,
          facts: { policy_id: p.id, version: p.version_label || null, effective: ymd(p.effective_date), parent_facing: false },
          check: 'This policy is NOT marked as one for parents. Decide whether it should be shared before attaching it.' });
      }
      if (!alt.length) missing.push('a policy (no policy title matched their words; pick it by hand)');
    }
  }

  if (wanted.includes('reference')) {
    docs.push({ kind: 'reference_template', status: 'draft', title: 'Reference letter (template)', body_md: referenceTemplate(), facts: {},
      check: 'A reference is a manager\'s decision. Wren has not looked anybody up: fill in every [CHECK] from the HR record.' });
  }
  return { docs, missing };
}

// ── the model half ───────────────────────────────────────────────────────────────────────────────
function packPrompt(src, who, bg, f, docsOut, examples, kwType) {
  const body = String(src.body_text || src.snippet || '').replace(/\s+/g, ' ').slice(0, 2500);
  const ex = examples.length
    ? `\nHOW THIS NURSERY WRITES (replies actually sent; copy the tone, not the content):\n` + examples.map((e, i) => `Example ${i + 1}: ${e}`).join('\n')
    : '';
  const docLines = docsOut.docs.length
    ? docsOut.docs.map(d => `- ${d.title}${d.facts && d.facts.balance ? ' (balance ' + d.facts.balance + ')' : ''}: gathered as a DRAFT for a person to check and attach`).join('\n')
    : '- none';
  const missLines = docsOut.missing.length ? '\nASKED FOR BUT NOT GATHERED:\n' + docsOut.missing.map(m => `- ${m}`).join('\n') : '';
  return `You are preparing a context pack for the manager of Your Nursery, a small nursery in Ealing, West London. A message has arrived. A person will read what you write, edit it, and decide whether to send anything. You never send anything.

THE MESSAGE (${src._message ? 'a message in the parents app; say "message", not "email"' : 'an email'})
From: ${src.from_name || ''} <${src.from_email || ''}>
Subject: ${src.subject || '(no subject)'}
Received: ${src.received_at ? new Date(src.received_at).toISOString().slice(0, 10) : 'unknown'}
Body: ${body}

WHO WREN THINKS THIS IS: ${who.label} (${who.kind})

WHAT WREN KNOWS (facts read from the nursery's own records):
${hermes.factsForPrompt(f)}

BACKGROUND:
${bg.length ? bg.map(b => `- ${b.line}`).join('\n') : '- nothing on file'}

DOCUMENTS GATHERED:
${docLines}${missLines}
${ex}

A keyword check suggests the request type is: ${kwType}.

Write a single JSON object with these keys and nothing else:
1. "request_type": exactly one of "question", "documents", "complaint", "change_of_details", "money", "safeguarding". Use "safeguarding" for ANY worry about a child's safety or welfare, however it is worded.
2. "request_summary": one or two plain sentences: what they want from us.
3. "draft_reply": a complete reply in UK English, warm and brief, the way a nursery manager writes to somebody they know. Every number, date and name must come from the facts above or from the message. Where a fact you need is NOT above, do not guess and do not leave it out: write [CHECK: what is missing] at that exact place. If a document was gathered, say it is attached (call it by its plain name, never "draft"). If something was asked for but not gathered, write [CHECK: ...] for it. For a complaint, acknowledge it and say a manager will come back to them; do not argue the case. Sign off "${NURSERY}". If the request type is safeguarding, set "draft_reply" to "".
4. "checks": a list of up to five short things the person should check before using the draft.
5. "confidence": a number from 0 to 1: how sure you are the draft is right to send after the [CHECK] items are filled in.

{"request_type":"...","request_summary":"...","draft_reply":"...","checks":["..."],"confidence":0.0}`;
}

function checkMarkers(text) {
  const out = []; const re = /\[CHECK:\s*([^\]]+)\]/g; let m;
  while ((m = re.exec(String(text || '')))) out.push(clip(m[1], 160));
  return out;
}

/**
 * Build (or rebuild) and store one pack.
 * @param {object} db
 * @param {'email'|'message'} kind
 * @param {number} id
 * @param {object} [opts] { staffId, timeoutMs, noModel }
 */
async function build(db, kind, id, opts = {}) {
  const started = Date.now();
  const src = kind === 'message' ? await loadMessage(db, id) : await loadEmail(db, id);
  if (!src) return null;

  const text = `${src.subject || ''}\n${src.body_text || src.snippet || ''}`;
  const f = await hermes.facts(db, src);
  const who = await resolveWho(db, src, f);
  // A member of staff is never handed a family's money or children as background.
  if (who.kind === 'staff') { f.children = []; f.invoices = []; f.payments = []; f.funding = []; f.outstanding = null; }
  const bg = await background(db, src, who, f);

  const kwType = keywordRequest(text);
  const pack = {
    source_kind: kind, source_id: src.id, who, background: bg, request_type: kwType, request_summary: null,
    route: 'reply', documents: [], draft_reply: null, checks: [], confidence: null,
    provider: null, model: null, host: null, unavailable: null,
  };

  if (kwType === 'safeguarding') {
    // Rule 3: no model call, no draft, no documents. The DSL route only.
    const dsl = await tryRows(db, `SELECT id, is_dsl, is_deputy_dsl FROM staff WHERE is_active = true AND (is_dsl = true OR is_deputy_dsl = true) ORDER BY is_dsl DESC, id`, []);
    pack.route = 'dsl';
    pack.who.dsl_staff_ids = dsl.map(r => r.id);
    pack.request_summary = 'This message contains words that can mean a safeguarding worry. Wren has not drafted a reply and will not.';
    pack.checks = ['Do not reply from here.', 'Pass it to the Designated Safeguarding Lead today and record it on the safeguarding page.',
      'If it turns out to be something else, the DSL can say so and it can be answered in the usual way.'];
    pack.confidence = null;
    return store(db, pack, started, opts);
  }

  const docsOut = await gatherDocuments(db, src, who, f, text);
  pack.documents = docsOut.docs;
  const fixedChecks = [];
  if (!who.known) fixedChecks.push('The sender is not on file. Check who they are before replying.');
  for (const m of docsOut.missing) fixedChecks.push(`They asked for ${m}.`);
  for (const d of docsOut.docs) if (d.check) fixedChecks.push(`${d.title}: ${d.check}`);

  if (opts.noModel) {
    pack.unavailable = 'Built without the model (facts, background and documents only).';
  } else if (!isLocalOnly()) {
    pack.unavailable = 'Refused: this copy of Wren is not in local-only mode, and a context pack is never written by a cloud model.';
  } else {
    try {
      const probe = await sovereign.assertSovereign();          // throws unless the host is a private IP and the model is there
      pack.provider = 'ollama-local'; pack.model = probe.model; pack.host = probe.host;
      const examples = src._message ? [] : await hermes.voiceExamples(db, src);
      const out = await sovereign.generateJSON({
        prompt: packPrompt(src, who, bg, f, docsOut, examples, kwType),
        temperature: 0.2, numPredict: 1000, long: true,
        timeoutMs: opts.timeoutMs || await hermes.cardTimeoutMs(db),
      });
      if (out.ok) {
        const v = out.value || {};
        const mt = String(v.request_type || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
        if (mt === 'safeguarding') {
          // The model saw a worry the keywords did not. Same rule: throw the draft away.
          const dsl = await tryRows(db, `SELECT id FROM staff WHERE is_active = true AND (is_dsl = true OR is_deputy_dsl = true) ORDER BY is_dsl DESC, id`, []);
          pack.route = 'dsl'; pack.request_type = 'safeguarding'; pack.documents = []; pack.draft_reply = null;
          pack.who.dsl_staff_ids = dsl.map(r => r.id);
          pack.request_summary = clip(v.request_summary || 'The local model read this as a possible safeguarding worry.', 600);
          pack.checks = ['Do not reply from here.', 'Pass it to the Designated Safeguarding Lead today and record it on the safeguarding page.'];
          return store(db, pack, started, opts);
        }
        if (REQUEST_TYPES.includes(mt)) pack.request_type = mt;
        pack.request_summary = clip(v.request_summary || '', 600) || null;
        pack.draft_reply = String(v.draft_reply || '').trim().slice(0, 6000) || null;
        // The model is told to mark what was asked for and not gathered. If it wrote "attached" anyway, the
        // marker is put in for it: a draft must never promise a document nobody has checked exists.
        if (pack.draft_reply && docsOut.missing.length && !/\[CHECK:/.test(pack.draft_reply)) {
          pack.draft_reply = `[CHECK: they asked for ${docsOut.missing.map(m => m.replace(/\s*\(.*\)$/, '')).join(' and ')}, which Wren could not gather. Attach it by hand or change this reply]\n\n${pack.draft_reply}`;
        }
        const modelChecks = Array.isArray(v.checks) ? v.checks.map(c => clip(c, 200)).filter(Boolean).slice(0, 5) : [];
        const markers = checkMarkers(pack.draft_reply).map(m => `Fill in: ${m}`);
        pack.checks = Array.from(new Set([...fixedChecks, ...markers, ...modelChecks]));
        let conf = Number(v.confidence);
        if (!Number.isFinite(conf)) conf = 0.5;
        conf = Math.max(0, Math.min(1, conf));
        if (!who.known) conf = Math.min(conf, 0.5);
        if (markers.length || docsOut.missing.length) conf = Math.min(conf, 0.7);
        if (pack.request_type === 'complaint') conf = Math.min(conf, 0.6);
        pack.confidence = Math.round(conf * 1000) / 1000;
        if (!pack.draft_reply) pack.unavailable = 'The local model answered but wrote no draft.';
      } else {
        pack.unavailable = `The local model could not write the pack (${clip(out.error, 160)}).`;
      }
    } catch (e) {
      pack.unavailable = /unreachable/.test(e.message)
        ? 'The summary and draft are unavailable: the nursery\'s own AI box is not reachable. Who, the background and the documents were read straight out of Wren and are unaffected.'
        : `The summary and draft are unavailable: ${clip(e.message, 200)}`;
    }
  }
  if (!pack.checks.length) pack.checks = fixedChecks;
  return store(db, pack, started, opts);
}

async function store(db, pack, started, opts) {
  // Last line of defence for rule 3, at the only place a pack is written.
  if (pack.route === 'dsl' || pack.request_type === 'safeguarding') {
    pack.route = 'dsl'; pack.draft_reply = null; pack.documents = [];
    // Money has no place on a safeguarding pack: who it is and the recent contact are what the DSL needs.
    pack.background = (pack.background || []).filter(b => !['balance', 'invoice', 'spend', 'renewal'].includes(b.kind));
  }
  const { rows } = await db.query(`
    INSERT INTO context_packs
      (source_kind, source_id, who, background, request_type, request_summary, route, documents, draft_reply,
       checks, confidence, provider, model, host, unavailable, duration_ms, built_at, built_for, used_at, used_by)
    VALUES ($1,$2,$3::jsonb,$4::jsonb,$5,$6,$7,$8::jsonb,$9,$10::jsonb,$11,$12,$13,$14,$15,$16,now(),$17,NULL,NULL)
    ON CONFLICT (source_kind, source_id) DO UPDATE SET
      who = EXCLUDED.who, background = EXCLUDED.background, request_type = EXCLUDED.request_type,
      request_summary = EXCLUDED.request_summary, route = EXCLUDED.route, documents = EXCLUDED.documents,
      draft_reply = EXCLUDED.draft_reply, checks = EXCLUDED.checks, confidence = EXCLUDED.confidence,
      provider = EXCLUDED.provider, model = EXCLUDED.model, host = EXCLUDED.host, unavailable = EXCLUDED.unavailable,
      duration_ms = EXCLUDED.duration_ms, built_at = now(), built_for = EXCLUDED.built_for
    RETURNING *`,
    [pack.source_kind, pack.source_id, JSON.stringify(pack.who), JSON.stringify(pack.background), pack.request_type,
     pack.request_summary, pack.route, JSON.stringify(pack.documents), pack.draft_reply, JSON.stringify(pack.checks),
     pack.confidence, pack.provider, pack.model, pack.host, pack.unavailable, Date.now() - started, (opts && opts.staffId) || null]);
  return rows[0];
}

async function get(db, kind, id) {
  const { rows } = await db.query(`SELECT * FROM context_packs WHERE source_kind = $1 AND source_id = $2`, [kind, parseInt(id, 10)]);
  return rows[0] || null;
}
async function markUsed(db, kind, id, staffId) {
  const { rows } = await db.query(`UPDATE context_packs SET used_at = now(), used_by = $3 WHERE source_kind = $1 AND source_id = $2 RETURNING id, used_at`,
    [kind, parseInt(id, 10), staffId || null]);
  return rows[0] || null;
}

// ── the beat: a pack for every inbound item that needs a person and has none ─────────────────────
const NOREPLY = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|noreply|notifications?|mailer|bounce|newsletter|news|marketing)[@=+._-]/i;
async function enabled(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'context_packs_enabled'`);
    return String((rows[0] && rows[0].value) || '').replace(/"/g, '').trim().toLowerCase() === 'true';
  } catch (_) { return false; }
}
let _busy = false;
async function beat(db, opts = {}) {
  if (_busy) return { skipped: 'busy' };
  if (!opts.force && !(await enabled(db))) return { skipped: 'off' };
  _busy = true;
  const out = { emails: 0, messages: 0, dsl: 0, unavailable: 0 };
  try {
    const limit = opts.limit || 3;
    const emails = await tryRows(db, `
      SELECT q.id, q.from_email FROM comms_email_queue q
       WHERE q.direction IS DISTINCT FROM 'out' AND q.status = 'pending'
         AND COALESCE(q.action_state, 'needs_reply') = 'needs_reply'
         AND q.received_at >= now() - interval '7 days'
         AND NOT EXISTS (SELECT 1 FROM context_packs p WHERE p.source_kind = 'email' AND p.source_id = q.id)
       ORDER BY q.received_at DESC LIMIT $1`, [limit * 4]);
    for (const e of emails.filter(r => !NOREPLY.test(String(r.from_email || ''))).slice(0, limit)) {
      const p = await build(db, 'email', e.id, opts);
      if (p) { out.emails++; if (p.route === 'dsl') out.dsl++; if (p.unavailable) out.unavailable++; }
    }
    const msgs = await tryRows(db, `
      SELECT m.id FROM messages m
       WHERE m.sender_type = 'parent' AND m.retracted_at IS NULL AND m.created_at >= now() - interval '7 days'
         AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.thread_id = m.thread_id AND r.sender_type = 'staff' AND r.created_at > m.created_at)
         AND NOT EXISTS (SELECT 1 FROM context_packs p WHERE p.source_kind = 'message' AND p.source_id = m.id)
       ORDER BY m.created_at DESC LIMIT $1`, [limit]);
    for (const m of msgs) {
      const p = await build(db, 'message', m.id, opts);
      if (p) { out.messages++; if (p.route === 'dsl') out.dsl++; if (p.unavailable) out.unavailable++; }
    }
  } finally { _busy = false; }
  return out;
}

module.exports = {
  build, get, markUsed, beat, enabled, loadEmail, loadMessage,
  keywordRequest, wantedDocs, authorityFor, checkMarkers, resolveWho, background, gatherDocuments, packPrompt,
  fundingLetter, referenceTemplate, REQUEST_TYPES, AUTHORITIES,
};
