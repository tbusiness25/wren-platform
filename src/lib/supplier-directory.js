'use strict';

const SR = require('./supplier-register');

const ymd = v => (v == null ? null : (v instanceof Date ? new Date(v.getTime() - v.getTimezoneOffset() * 60000).toISOString().slice(0, 10) : String(v).slice(0, 10)));
const monthOf = d => ymd(d).slice(0, 7);
const tryRows = async (db, sql, params) => { try { return (await db.query(sql, params)).rows; } catch (e) { if (e.code === '42P01' || e.code === '42703') return []; throw e; } };

// ── how it is paid, read from the bank's own wording ─────────────────────────────────────────────
function paymentMethod(text) {
  const t = ` ${String(text || '').toLowerCase()} `;
  if (/\b(direct debit|ddr?|d\/d)\b/.test(t)) return 'Direct Debit';
  if (/\b(standing order|sto|s\/o)\b/.test(t)) return 'standing order';
  if (/\b(card|visa|mastercard|contactless|pos|debit card)\b/.test(t)) return 'card';
  if (/\b(faster payment|fpo|fps|bacs|bill payment|bank transfer|transfer|chaps|bgc|online)\b/.test(t)) return 'bank transfer';
  if (/\b(cheque|chq)\b/.test(t)) return 'cheque';
  return null;
}
function commonest(list) {
  const n = {}; let best = null;
  for (const x of list) { if (!x) continue; n[x] = (n[x] || 0) + 1; if (!best || n[x] > n[best]) best = x; }
  return best;
}

// ── a first guess at category, only ever for a row Wren itself creates ───────────────────────────
const CATEGORY_RULES = [
  ['utilities',   'utility',               /\b(gas|electric\w*|energy|water|thames|edf|eon|octopus|british gas|broadband|telecom|bt group|vodafone|ee limited|o2|virgin media)\b/i],
  ['insurance',   'insurance',             /\b(insur\w+|morton michel|aviva|axa|zurich|hiscox)\b/i],
  ['food',        'supplies',              /\b(food|catering|grocer\w*|tesco|sainsbury\w*|asda|waitrose|ocado|morrisons|aldi|lidl|co-?op|bakery|dairy|milk|butcher\w*|fruit|produce)\b/i],
  ['software',    'IT',                    /\b(software|microsoft|google|adobe|xero|brighthr|eylog|zoom|apple|amazon web|aws|hosting|domain|cloudflare|subscription)\b/i],
  ['cleaning',    'trades',                /\b(clean\w*|hygiene|janitorial|laundry)\b/i],
  ['refuse',      'utility',               /\b(waste|refuse|recycling|skip)\b/i],
  ['maintenance', 'trades',                /\b(plumb\w*|electrician|builder\w*|repair\w*|maintenance|locksmith|glaz\w+|boiler|pest|fire (safety|alarm|protection)|security)\b/i],
  ['other',       'training',              /\b(training|course\w*|academy|college|first aid)\b/i],
  ['other',       'professional services', /\b(accountan\w+|solicitor\w*|legal|payroll|consult\w+|hr\b|audit\w*)\b/i],
  ['other',       'local authority',       /\b(council|borough|lbe|business rates)\b/i],
  ['other',       'finance',               /\b(bank|barclay\w*|lloyds|natwest|hsbc|loan|finance|leasing|hmrc|pension|nest)\b/i],
  ['other',       'supplies',              /\b(amazon|argos|ikea|supplies|stationery|toys?|books?|craft|early years resources|tts|consortium)\b/i],
];
function guessCategory(label) {
  for (const [category, orgType, re] of CATEGORY_RULES) if (re.test(label)) return { category, org_type: orgType };
  return { category: 'other', org_type: 'other' };
}

// ── Part 3: which group a row belongs to in the contacts directory ───────────────────────────────
const GROUPS = [
  ['ofsted',  'Ofsted and regulators',     s => s.org_type === 'regulator' || /ofsted|\bico\b|information commissioner|environmental health|hse\b|health and safety executive/i.test(s._text)],
  ['council', 'Council and local authority', s => s.org_type === 'local authority' || /council|borough|\.gov\.uk|local authority|early years (team|funding)/i.test(s._text)],
  ['sen',     'SEN and inclusion services', s => /\b(senco?|send\b|special educational|inclusion|portage|speech and language|salt\b|educational psycholog|area senco)\b/i.test(s._text)],
  ['health',  'Health',                    s => /\b(health visit\w*|nhs|gp surgery|clinic|public health|school nurs\w*|dietitian|safeguarding (children )?partnership|mash\b|social (care|services|worker))\b|nhs\.(uk|net)/i.test(s._text)],
  ['insurer', 'Insurers',                  s => s.org_type === 'insurance' || s.category === 'insurance'],
  ['utility', 'Utilities',                 s => s.org_type === 'utility' || ['utilities', 'refuse'].includes(s.category)],
];
function directoryGroup(s) {
  const row = Object.assign({}, s, { _text: `${s.name || ''} ${s.what_for || ''} ${s.email || ''} ${s.website || ''}` });
  for (const [key, , test] of GROUPS) if (test(row)) return key;
  return null;
}
const GROUP_LABELS = GROUPS.reduce((m, [k, label]) => { m[k] = label; return m; }, {});

const ORG_WORDS = /\b(ltd|limited|plc|llp|inc|services?|council|borough|group|company|nurser(y|ies)|supplies|solutions|systems|insurance|energy|water|telecom|bank|hmrc|trust|association|society|academy|college)\b/i;
const FREEMAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'hotmail.co.uk', 'yahoo.com', 'yahoo.co.uk', 'icloud.com',
  'aol.com', 'live.com', 'live.co.uk', 'me.com', 'msn.com', 'protonmail.com', 'btinternet.com', 'sky.com', 'example-nursery.co.uk', 'getwren.co.uk']);
const domainOf = e => String(e || '').toLowerCase().trim().split('@')[1] || '';
const siteDomain = w => String(w || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[\/:?#]/)[0];
function prettyDomain(d) {
  const core = d.replace(/\.(co\.uk|org\.uk|gov\.uk|ac\.uk|nhs\.uk|com|net|org|io|uk)$/i, '').split('.').pop() || d;
  return core.charAt(0).toUpperCase() + core.slice(1);
}
function tidyLabel(label) {
  const t = String(label || '').replace(/\s+/g, ' ').replace(/\b\d{5,}\b/g, '').trim().slice(0, 80);
  return t || null;
}

// ── a renewal date in an email ───────────────────────────────────────────────────────────────────
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function findRenewalDates(text, today = new Date()) {
  const out = new Set();
  const t = String(text || '').replace(/\s+/g, ' ');
  const re = /\b(renew(?:s|al|ing|ed)?|expir(?:es|y|ing)|policy (?:ends|runs out)|contract (?:ends|end date)|term ends)\b[^.]{0,90}?(\d{1,2})(?:st|nd|rd|th)?[ \/.-](january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|\d{1,2})[ \/.-](\d{4})/gi;
  let m;
  while ((m = re.exec(t))) {
    const day = parseInt(m[2], 10);
    const mon = /^\d+$/.test(m[3]) ? parseInt(m[3], 10) : MONTHS[m[3].toLowerCase().slice(0, 3)];
    const year = parseInt(m[4], 10);
    if (!mon || mon > 12 || day < 1 || day > 31) continue;
    const d = new Date(Date.UTC(year, mon - 1, day));
    if (d.getUTCDate() !== day) continue;
    const days = (d.getTime() - today.getTime()) / 86400000;
    if (days < -1 || days > 800) continue;                       // a date already gone, or too far off to be a renewal
    out.add(d.toISOString().slice(0, 10));
  }
  return Array.from(out);
}

// ── the build ────────────────────────────────────────────────────────────────────────────────────
async function peopleGuard(db) {
  const staff = new Set((await tryRows(db, `SELECT first_name, last_name FROM staff`, []))
    .map(r => `${r.first_name || ''} ${r.last_name || ''}`.toLowerCase().replace(/[^a-z]+/g, ' ').trim()).filter(Boolean));
  let fam = { check: () => ({ hit: false }) };
  try { fam = await require('./reading-room-scan').buildGuard(sql => db.query(sql)); } catch (_) {}
  return label => {
    const norm = String(label || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim();
    if (!norm) return false;
    if (staff.has(norm)) return true;
    for (const s of staff) if (s.split(' ').length >= 2 && norm.includes(s)) return true;
    try { return !!fam.check(label).hit; } catch (_) { return false; }
  };
}

/**
 * Rebuild the directory. Idempotent: a second run on the same data creates nothing.
 * @param {object} db     a pool or a client (pass a client to run it inside a transaction)
 * @param {object} [opts] { trigger, today, newDays }
 */
async function refresh(db, opts = {}) {
  const today = opts.today ? new Date(opts.today) : new Date();
  const todayYmd = ymd(today);
  const from12 = new Date(today); from12.setMonth(from12.getMonth() - 12);
  const from12Ymd = ymd(from12);
  const newDays = opts.newDays || 60;
  const counts = { bank_lines: 0, bank_payees: 0, xero_contacts: 0, email_senders: 0, people_left_out: 0, matched: 0,
                   suppliers_created: 0, to_review: 0, already_answered: 0, suppliers_with_spend: 0, renewal_hints: 0,
                   contacts_grouped: 0, authorities_created: 0 };
  const run = (await db.query(`INSERT INTO supplier_directory_runs (trigger) VALUES ($1) RETURNING id`, [opts.trigger || 'manual'])).rows[0];

  try {
    let suppliers = (await db.query(`SELECT id, name, website, email, category, org_type, status, what_for, import_source FROM suppliers WHERE status IS DISTINCT FROM 'inactive'`)).rows;
    const isPerson = await peopleGuard(db);
    const reviews = new Map((await tryRows(db, `SELECT payee_key, decision, supplier_id FROM supplier_payee_reviews`, [])).map(r => [r.payee_key, r]));

    // 1. every payee, from three places ---------------------------------------------------------
    const payees = new Map();                                    // `${source}|${key}` -> payee
    const P = (source, key, label) => {
      const k = `${source}|${key}`;
      if (!payees.has(k)) payees.set(k, { source, key, label, first: null, last: null, n: 0, months: new Set(), total12: 0, byMonth: new Map(), methods: [], emails: [] });
      return payees.get(k);
    };
    const hit = (p, date, pence, method) => {
      const d = ymd(date); if (!d) return;
      p.n++; p.months.add(d.slice(0, 7));
      if (!p.first || d < p.first) p.first = d;
      if (!p.last || d > p.last) p.last = d;
      if (d >= from12Ymd && d <= todayYmd) {
        p.total12 += pence;
        const m = p.byMonth.get(d.slice(0, 7)) || { pence: 0, n: 0 }; m.pence += pence; m.n++; p.byMonth.set(d.slice(0, 7), m);
      }
      if (method) p.methods.push(method);
    };

    const lines = await tryRows(db, `
      SELECT transaction_date, amount_pence, payee_name, description, reference, bank_category
        FROM bank_statement_lines
       WHERE amount_pence < 0 AND duplicate_of_line_id IS NULL AND transaction_date >= $1::date - interval '12 months'`, [from12Ymd]);
    counts.bank_lines = lines.length;
    for (const l of lines) {
      const label = (l.payee_name && String(l.payee_name).trim()) || (l.description && String(l.description).trim()) || '';
      const key = SR.bankKey(label);
      if (!key) continue;
      hit(P('bank', key, label), l.transaction_date, Math.abs(Number(l.amount_pence)), paymentMethod(`${l.description || ''} ${l.reference || ''} ${l.bank_category || ''}`));
    }

    const xero = await tryRows(db, `
      SELECT contact_name, txn_date, total_pence, kind FROM xero_transactions
       WHERE direction = 'out' AND contact_name IS NOT NULL AND btrim(contact_name) <> ''
         AND COALESCE(status, '') NOT IN ('VOIDED', 'DELETED') AND txn_date >= $1::date - interval '12 months'`, [from12Ymd]);
    for (const x of xero) {
      const key = SR.orgKey(x.contact_name);
      if (!key) continue;
      hit(P('xero', `xero:${key}`, String(x.contact_name).trim()), x.txn_date, Math.abs(Number(x.total_pence)), null);
    }

    // supplier email: the supplier section, or mail that reads like an invoice, from a business domain
    const mail = await tryRows(db, `
      SELECT id, lower(from_email) AS from_email, received_at, subject, left(COALESCE(body_text, snippet, ''), 4000) AS body, section
        FROM comms_email_queue
       WHERE direction IS DISTINCT FROM 'out' AND received_at >= now() - interval '12 months'
         AND (section = 'suppliers' OR subject ~* '\\m(invoice|statement of account|remittance|receipt|renewal|your (bill|order))\\M')`, []);
    for (const m of mail) {
      const d = domainOf(m.from_email);
      if (!d || FREEMAIL.has(d)) continue;
      const p = P('email', `email:${d}`, prettyDomain(d));
      p.domain = d; p.n++; p.emails.push(m);
      const day = ymd(m.received_at);
      if (!p.first || day < p.first) p.first = day;
      if (!p.last || day > p.last) p.last = day;
    }

    // 2. match, de-duplicate, decide ------------------------------------------------------------
    const bySupplier = new Map();                                // supplier_id -> { bank: [], xero: [], email: [] }
    const link = (sid, p) => { if (!bySupplier.has(sid)) bySupplier.set(sid, { bank: [], xero: [], email: [] }); bySupplier.get(sid)[p.source].push(p); };
    const matchOne = p => {
      if (p.source === 'email') {
        return suppliers.find(s => domainOf(s.email) === p.domain || siteDomain(s.website) === p.domain) || null;
      }
      return SR.matchRegister({ payee: p.label, payee_key: p.source === 'bank' ? p.key : SR.bankKey(p.label) }, suppliers);
    };
    const createSupplier = async (p, source) => {
      const name = tidyLabel(p.label);
      if (!name) return null;
      const g = guessCategory(name);
      const { rows } = await db.query(`
        INSERT INTO suppliers (name, category, org_type, status, notes, import_source, import_key, import_issues)
        VALUES ($1, $2, $3, 'active', $4, $5, $6, '["found_by_wren"]'::jsonb)
        ON CONFLICT (import_source, import_key) WHERE import_key IS NOT NULL DO UPDATE SET updated_at = suppliers.updated_at
        RETURNING id, name, website, email, category, org_type, status, what_for, import_source, (xmax = 0) AS inserted`,
        [name, g.category, g.org_type,
         `Found by Wren in ${source === 'bank' ? 'the bank feed' : 'Xero'}: paid in ${p.months.size} different months. Check the name and the category.`,
         `b670-${source}`, p.key]);
      const s = rows[0];
      if (s.inserted) { counts.suppliers_created++; suppliers.push(s); }
      return s;
    };

    const ordered = Array.from(payees.values()).sort((a, b) => ['bank', 'xero', 'email'].indexOf(a.source) - ['bank', 'xero', 'email'].indexOf(b.source));
    for (const p of ordered) {
      if (p.source === 'bank') counts.bank_payees++; else if (p.source === 'xero') counts.xero_contacts++; else counts.email_senders++;
      const answered = reviews.get(p.key);
      let s = null;
      if (answered && answered.decision === 'registered' && answered.supplier_id) s = suppliers.find(x => x.id === answered.supplier_id) || null;
      if (answered && answered.decision === 'not_a_supplier') { p.state = 'answered'; counts.already_answered++; continue; }
      if (!s) s = matchOne(p);
      // The people check comes AFTER the register (same order as b352's bank check): a registered supplier is a
      // supplier even if its name collides with somebody's, and a name that is plainly a business is not a person
      // (the family-contact list holds some organisations, so the guard alone over-matches).
      if (!s && p.source !== 'email' && !ORG_WORDS.test(p.label) && isPerson(p.label)) { p.state = 'person'; counts.people_left_out++; continue; }
      if (!s && p.source !== 'email' && p.months.size >= 3) s = await createSupplier(p, p.source);   // paid again and again: it IS a supplier
      if (s) { p.state = 'matched'; p.supplier_id = s.id; link(s.id, p); counts.matched++; continue; }

      p.state = 'review';
      const ageDays = p.first ? (new Date(todayYmd) - new Date(p.first)) / 86400000 : 9999;
      p.reason = p.source === 'email' ? 'email_only' : (ageDays <= newDays ? 'new' : (p.n === 1 ? 'one_off' : 'occasional'));
      if (p.source === 'email' && p.n < 2) { p.state = 'skip'; continue; }        // one email from a stranger is not a supplier yet
      counts.to_review++;
    }

    // 3. write the payees (never a person) ------------------------------------------------------
    await db.query(`UPDATE supplier_payees SET state = 'gone' WHERE state <> 'gone'`);
    for (const p of payees.values()) {
      if (p.state === 'person' || p.state === 'skip' || !p.state) continue;
      await db.query(`
        INSERT INTO supplier_payees (payee_key, source, label, supplier_id, state, review_reason, first_seen, last_seen, payments, months_seen, total_12m_pence, payment_method, refreshed_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now())
        ON CONFLICT (source, payee_key) DO UPDATE SET label = EXCLUDED.label, supplier_id = EXCLUDED.supplier_id, state = EXCLUDED.state,
          review_reason = EXCLUDED.review_reason, first_seen = EXCLUDED.first_seen, last_seen = EXCLUDED.last_seen, payments = EXCLUDED.payments,
          months_seen = EXCLUDED.months_seen, total_12m_pence = EXCLUDED.total_12m_pence, payment_method = EXCLUDED.payment_method, refreshed_at = now()`,
        [p.key, p.source, tidyLabel(p.label), p.supplier_id || null, p.state, p.reason || null, p.first, p.last, p.n, p.months.size,
         Math.round(p.total12), commonest(p.methods)]);
    }

    // 4. spend per supplier: bank where there is any, otherwise Xero; never both ----------------
    await db.query(`UPDATE supplier_spend_monthly SET spend_pence = 0, payments = 0 WHERE spend_pence <> 0 OR payments <> 0`);
    await db.query(`UPDATE suppliers SET spend_12m_pence = 0, spend_month_pence = 0, payments_12m = 0, spend_refreshed_at = now()
                     WHERE COALESCE(spend_12m_pence, 0) <> 0 OR COALESCE(payments_12m, 0) <> 0`);
    const monthsOfHistory = Math.max(1, Math.min(12, new Set(lines.map(l => monthOf(l.transaction_date)).concat(xero.map(x => monthOf(x.txn_date)))).size));
    for (const [sid, src] of bySupplier) {
      const money = src.bank.length ? src.bank : src.xero;
      if (!money.length) continue;
      const months = new Map(); let total = 0, n = 0, last = null; const methods = [];
      for (const p of money) {
        total += p.total12; if (!last || (p.last && p.last > last)) last = p.last;
        methods.push(...p.methods);
        for (const [m, v] of p.byMonth) { const cur = months.get(m) || { pence: 0, n: 0 }; cur.pence += v.pence; cur.n += v.n; months.set(m, cur); n += v.n; }
      }
      for (const [m, v] of months) {
        await db.query(`INSERT INTO supplier_spend_monthly (supplier_id, month, spend_pence, payments) VALUES ($1,$2,$3,$4)
                        ON CONFLICT (supplier_id, month) DO UPDATE SET spend_pence = EXCLUDED.spend_pence, payments = EXCLUDED.payments`, [sid, m, Math.round(v.pence), v.n]);
      }
      await db.query(`UPDATE suppliers SET spend_12m_pence = $2, spend_month_pence = $3, payments_12m = $4, last_paid_on = COALESCE($5::date, last_paid_on),
                             payment_method = COALESCE($6, payment_method), spend_refreshed_at = now() WHERE id = $1`,
        [sid, Math.round(total), Math.round(total / monthsOfHistory), n, last, commonest(methods)]);
      if (total > 0) counts.suppliers_with_spend++;
    }

    // 5. renewal dates found in a matched supplier's email: suggestions only ---------------------
    for (const [sid, src] of bySupplier) {
      for (const p of src.email) {
        for (const m of p.emails) {
          for (const d of findRenewalDates(`${m.subject || ''}. ${m.body || ''}`, today)) {
            const known = await tryRows(db, `SELECT 1 FROM supplier_contracts WHERE supplier_id = $1 AND renewal_date = $2::date LIMIT 1`, [sid, d]);
            if (known.length) continue;
            const r = await db.query(`INSERT INTO supplier_renewal_hints (supplier_id, email_id, renewal_date) VALUES ($1,$2,$3::date)
                                      ON CONFLICT (supplier_id, renewal_date) DO NOTHING RETURNING id`, [sid, m.id, d]);
            if (r.rows.length) counts.renewal_hints++;
          }
        }
      }
    }

    // 6. Part 3: authorities that write to us and are not in the register yet, groups, last spoke -
    const { AUTHORITIES } = require('./context-pack');
    const senders = await tryRows(db, `
      SELECT lower(split_part(from_email, '@', 2)) AS domain, count(*)::int AS n
        FROM comms_email_queue WHERE direction IS DISTINCT FROM 'out' AND received_at >= now() - interval '12 months' AND from_email LIKE '%_@_%'
       GROUP BY 1`, []);
    for (const s of senders) {
      const auth = AUTHORITIES.map(([re, a]) => (re.test(s.domain) ? a : null)).find(Boolean);
      if (!auth || auth.key === 'gov') continue;                 // a bare *.gov.uk is too vague to name; it stays email-only
      if (suppliers.some(x => domainOf(x.email) === s.domain || siteDomain(x.website) === s.domain || SR.orgKey(x.name) === SR.orgKey(auth.name))) continue;
      const orgType = auth.group === 'council' ? 'local authority' : (auth.group === 'ofsted' || auth.group === 'regulator' ? 'regulator' : 'other');
      const { rows } = await db.query(`
        INSERT INTO suppliers (name, category, org_type, website, status, notes, import_source, import_key, import_issues)
        VALUES ($1, 'other', $2, $3, 'active', 'Found by Wren in the inbox: they write to us. Add a named contact when you have one.', 'b670-email', $3, '["found_by_wren"]'::jsonb)
        ON CONFLICT (import_source, import_key) WHERE import_key IS NOT NULL DO UPDATE SET updated_at = suppliers.updated_at
        RETURNING id, name, website, email, category, org_type, status, what_for, import_source, (xmax = 0) AS inserted`, [auth.name, orgType, s.domain]);
      if (rows[0].inserted) { counts.authorities_created++; suppliers.push(rows[0]); }
    }

    for (const s of suppliers) {
      const g = directoryGroup(s);
      await db.query(`UPDATE suppliers SET directory_group = $2 WHERE id = $1 AND directory_group IS DISTINCT FROM $2`, [s.id, g]);
      if (g) counts.contacts_grouped++;
    }
    // when we last spoke: by the supplier's exact address, or by its own (non-freemail) domain
    await db.query(`
      WITH doms AS (
        SELECT s.id, lower(s.email) AS email,
               NULLIF(lower(split_part(s.email, '@', 2)), '') AS edom,
               NULLIF(regexp_replace(regexp_replace(lower(COALESCE(s.website, '')), '^https?://(www\\.)?', ''), '[/:?#].*$', ''), '') AS wdom
          FROM suppliers s WHERE s.status IS DISTINCT FROM 'inactive'),
      spoke AS (
        SELECT d.id, max(COALESCE(q.received_at, q.sent_at)) AS last_at,
               count(*) FILTER (WHERE COALESCE(q.received_at, q.sent_at) >= now() - interval '90 days')::int AS n90,
               (array_agg(q.direction ORDER BY COALESCE(q.received_at, q.sent_at) DESC))[1] AS dir
          FROM doms d JOIN comms_email_queue q
            ON lower(q.from_email) = d.email OR lower(q.to_email) = d.email
            OR (d.edom IS NOT NULL AND d.edom <> ALL($1::text[]) AND (lower(split_part(q.from_email, '@', 2)) = d.edom OR lower(split_part(q.to_email, '@', 2)) = d.edom))
            OR (d.wdom IS NOT NULL AND (lower(split_part(q.from_email, '@', 2)) = d.wdom OR lower(split_part(q.to_email, '@', 2)) = d.wdom))
         GROUP BY d.id)
      UPDATE suppliers s SET last_spoke_at = spoke.last_at, emails_90d = spoke.n90,
             last_spoke_direction = CASE WHEN spoke.dir = 'out' THEN 'we wrote' ELSE 'they wrote' END
        FROM spoke WHERE spoke.id = s.id
         AND (s.last_spoke_at IS DISTINCT FROM spoke.last_at OR s.emails_90d IS DISTINCT FROM spoke.n90)`, [Array.from(FREEMAIL)]);

    await db.query(`UPDATE supplier_directory_runs SET finished_at = now(), counts = $2::jsonb WHERE id = $1`, [run.id, JSON.stringify(counts)]);
    return { ok: true, run_id: run.id, counts };
  } catch (e) {
    await db.query(`UPDATE supplier_directory_runs SET finished_at = now(), error = $2 WHERE id = $1`, [run.id, String(e.message).slice(0, 500)]).catch(() => {});
    throw e;
  }
}

// ── Part 3: "last spoke", one line, written by the LOCAL model ───────────────────────────────────
/**
 * For directory contacts we have exchanged email with since their summary was written. Subject lines and short
 * snippets only go to the model, and only through sovereign-model (private IP literal, local-only). On any
 * failure the row keeps its date and count and simply has no sentence.
 */
async function summariseLastSpoke(db, opts = {}) {
  const sovereign = require('./sovereign-model');
  const { isLocalOnly } = require('./local-only');
  const out = { considered: 0, written: 0, unavailable: null };
  if (!isLocalOnly()) { out.unavailable = 'not local-only'; return out; }
  const rows = await tryRows(db, `
    SELECT id, name, email, website FROM suppliers
     WHERE directory_group IS NOT NULL AND last_spoke_at IS NOT NULL
       AND (last_spoke_summary_at IS NULL OR last_spoke_summary_at < last_spoke_at)
       ${opts.supplierId ? 'AND id = ' + parseInt(opts.supplierId, 10) : ''}
     ORDER BY last_spoke_at DESC LIMIT $1`, [opts.limit || 8]);
  out.considered = rows.length;
  if (!rows.length) return out;
  let probe;
  try { probe = await sovereign.assertSovereign(); } catch (e) { out.unavailable = e.message.slice(0, 160); return out; }
  for (const s of rows) {
    const edom = domainOf(s.email), wdom = siteDomain(s.website);
    const doms = [edom, wdom].filter(d => d && !FREEMAIL.has(d));
    const mail = await tryRows(db, `
      SELECT direction, COALESCE(received_at, sent_at) AS at, subject, left(COALESCE(summary, snippet, body_text, ''), 300) AS gist
        FROM comms_email_queue
       WHERE lower(from_email) = $1 OR lower(to_email) = $1
          OR lower(split_part(from_email, '@', 2)) = ANY($2::text[]) OR lower(split_part(to_email, '@', 2)) = ANY($2::text[])
       ORDER BY COALESCE(received_at, sent_at) DESC LIMIT 3`, [String(s.email || '').toLowerCase(), doms]);
    if (!mail.length) continue;
    try {
      const r = await sovereign.generateJSON({
        prompt: `These are the most recent emails between a nursery and ${s.name}. Write ONE plain sentence (25 words at most, UK English) saying what the last contact was about and whether anything is waiting on the nursery. Use only what is below. No names of children or parents.\n\n`
          + mail.map(m => `${ymd(m.at)} · ${m.direction === 'out' ? 'we wrote' : 'they wrote'} · ${m.subject || '(no subject)'} · ${String(m.gist).replace(/\s+/g, ' ')}`).join('\n')
          + `\n\nReply with a single JSON object: {"summary":"..."}`,
        temperature: 0.1, numPredict: 160, timeoutMs: opts.timeoutMs || 120000,
      });
      const text = r.ok ? String((r.value || {}).summary || '').replace(/\s+/g, ' ').trim().slice(0, 300) : '';
      if (text) {
        await db.query(`UPDATE suppliers SET last_spoke_summary = $2, last_spoke_model = $3, last_spoke_summary_at = now() WHERE id = $1`, [s.id, text, probe.model]);
        out.written++;
      }
    } catch (e) { out.unavailable = e.message.slice(0, 160); break; }
  }
  return out;
}

// ── reads for the page ───────────────────────────────────────────────────────────────────────────
async function overview(db, opts = {}) {
  const within = Math.max(1, Math.min(365, parseInt(opts.withinDays, 10) || 90));
  const top = (await db.query(`
    SELECT s.id, s.name, s.category, s.org_type, s.spend_12m_pence, s.spend_month_pence, s.payments_12m, s.last_paid_on, s.payment_method,
           s.email, s.phone, s.website, s.contact_name, s.continuity_critical, (s.import_issues ? 'found_by_wren') AS found_by_wren, s.import_reviewed_at,
           (SELECT min(c.renewal_date) FROM supplier_contracts c WHERE c.supplier_id = s.id AND c.status <> 'inactive' AND c.renewal_date >= CURRENT_DATE) AS next_renewal,
           (SELECT count(*)::int FROM supplier_contracts c WHERE c.supplier_id = s.id AND c.status <> 'inactive') AS contracts
      FROM suppliers s
     WHERE s.status IS DISTINCT FROM 'inactive' AND COALESCE(s.spend_12m_pence, 0) > 0
     ORDER BY s.spend_12m_pence DESC, s.id LIMIT $1`, [opts.limit || 50])).rows;
  const renewals = (await db.query(`
    SELECT c.id AS contract_id, c.supplier_id, s.name AS supplier_name, c.title, c.renewal_date, (c.renewal_date - CURRENT_DATE) AS days_left,
           c.auto_renew, c.notice_period_days, c.annual_cost_pence, c.monthly_cost_pence, c.cost_pence, c.frequency
      FROM supplier_contracts c LEFT JOIN suppliers s ON s.id = c.supplier_id
     WHERE c.status <> 'inactive' AND c.renewal_date IS NOT NULL AND c.renewal_date BETWEEN CURRENT_DATE - 14 AND CURRENT_DATE + $1::int
     ORDER BY c.renewal_date`, [within])).rows;
  const hints = (await db.query(`
    SELECT h.id, h.supplier_id, s.name AS supplier_name, h.renewal_date, (h.renewal_date - CURRENT_DATE) AS days_left, h.email_id
      FROM supplier_renewal_hints h JOIN suppliers s ON s.id = h.supplier_id
     WHERE h.status = 'suggested' AND h.renewal_date >= CURRENT_DATE - 14 ORDER BY h.renewal_date`)).rows;
  const review = (await db.query(`
    SELECT p.source, p.payee_key, p.label, p.review_reason, p.first_seen, p.last_seen, p.payments, p.months_seen, p.total_12m_pence, p.payment_method
      FROM supplier_payees p
     WHERE p.state = 'review' AND NOT EXISTS (SELECT 1 FROM supplier_payee_reviews r WHERE r.payee_key = p.payee_key)
     ORDER BY p.total_12m_pence DESC, p.last_seen DESC NULLS LAST LIMIT 100`)).rows;
  const added = (await db.query(`
    SELECT id, name, category, org_type, spend_12m_pence, import_source FROM suppliers
     WHERE import_source IN ('b670-bank', 'b670-xero', 'b670-email') AND import_reviewed_at IS NULL AND status IS DISTINCT FROM 'inactive'
     ORDER BY COALESCE(spend_12m_pence, 0) DESC, id LIMIT 50`)).rows;
  const totals = (await db.query(`
    SELECT count(*) FILTER (WHERE status IS DISTINCT FROM 'inactive')::int AS suppliers,
           count(*) FILTER (WHERE COALESCE(spend_12m_pence, 0) > 0)::int AS with_spend,
           COALESCE(sum(spend_12m_pence), 0)::bigint AS spend_12m_pence,
           max(spend_refreshed_at) AS refreshed_at
      FROM suppliers`)).rows[0];
  const months = (await db.query(`SELECT month, sum(spend_pence)::bigint AS spend_pence, sum(payments)::int AS payments FROM supplier_spend_monthly
                                   WHERE month >= to_char(CURRENT_DATE - interval '11 months', 'YYYY-MM') GROUP BY month ORDER BY month`)).rows;
  const lastRun = (await db.query(`SELECT id, started_at, finished_at, trigger, counts, error FROM supplier_directory_runs ORDER BY id DESC LIMIT 1`)).rows[0] || null;
  const fix = r => Object.assign(r, { last_paid_on: ymd(r.last_paid_on), next_renewal: ymd(r.next_renewal), renewal_date: ymd(r.renewal_date),
    first_seen: ymd(r.first_seen), last_seen: ymd(r.last_seen), days_left: r.days_left == null ? undefined : Number(r.days_left) });
  return { within_days: within, totals, months, top: top.map(fix), renewals: renewals.map(fix), renewal_hints: hints.map(fix), review: review.map(fix), added_by_wren: added, last_run: lastRun };
}

async function supplierDetail(db, id) {
  const s = (await db.query(`SELECT * FROM suppliers WHERE id = $1`, [id])).rows[0];
  if (!s) return null;
  delete s.import_raw;
  const months = (await db.query(`SELECT month, spend_pence, payments FROM supplier_spend_monthly WHERE supplier_id = $1 AND (spend_pence <> 0 OR payments <> 0) ORDER BY month`, [id])).rows;
  const contracts = (await db.query(`SELECT id, title, contract_type, renewal_date, end_date, auto_renew, notice_period_days, monthly_cost_pence, annual_cost_pence, cost_pence, frequency, status
                                       FROM supplier_contracts WHERE supplier_id = $1 ORDER BY renewal_date NULLS LAST, id`, [id])).rows
    .map(c => Object.assign(c, { renewal_date: ymd(c.renewal_date), end_date: ymd(c.end_date) }));
  const payees = (await db.query(`SELECT source, label, payments, months_seen, total_12m_pence, last_seen, payment_method FROM supplier_payees WHERE supplier_id = $1 AND state = 'matched' ORDER BY source`, [id])).rows
    .map(p => Object.assign(p, { last_seen: ymd(p.last_seen) }));
  const hints = (await db.query(`SELECT id, renewal_date, status FROM supplier_renewal_hints WHERE supplier_id = $1 AND status = 'suggested' ORDER BY renewal_date`, [id])).rows
    .map(h => Object.assign(h, { renewal_date: ymd(h.renewal_date) }));
  s.last_paid_on = ymd(s.last_paid_on);
  return { supplier: s, months, contracts, payees, renewal_hints: hints };
}

/** Part 3: professionals and organisations, grouped. No families: every row is a `suppliers` row. */
async function contacts(db) {
  const rows = (await db.query(`
    SELECT id, name, directory_group, org_type, what_for, contact_name, email, phone, website, last_spoke_at, last_spoke_direction, emails_90d,
           last_spoke_summary, last_spoke_summary_at, continuity_critical, (import_issues ? 'found_by_wren') AS found_by_wren
      FROM suppliers WHERE status IS DISTINCT FROM 'inactive' AND directory_group IS NOT NULL
     ORDER BY directory_group, last_spoke_at DESC NULLS LAST, name`)).rows;
  const groups = GROUPS.map(([key, label]) => ({ key, label, contacts: [] }));
  for (const r of rows) {
    const g = groups.find(x => x.key === r.directory_group); if (!g) continue;
    // The sentence when the local model has written one that is still current; otherwise the plain facts.
    const fresh = r.last_spoke_summary && r.last_spoke_summary_at && (!r.last_spoke_at || new Date(r.last_spoke_summary_at) >= new Date(r.last_spoke_at));
    r.last_spoke = r.last_spoke_at
      ? `${ymd(r.last_spoke_at)} (${r.last_spoke_direction || 'email'})${r.emails_90d ? `, ${r.emails_90d} email${r.emails_90d === 1 ? '' : 's'} in the last 90 days` : ''}`
      : 'No email on record';
    r.last_spoke_summary = fresh ? r.last_spoke_summary : null;
    g.contacts.push(r);
  }
  return { groups, total: rows.length };
}

/** For the nursery map (b668), when it exists: Finance > Suppliers, ids and figures only. */
async function mapFeed(db) {
  const rows = (await db.query(`
    SELECT s.id, s.category, s.org_type, s.directory_group, COALESCE(s.spend_12m_pence, 0)::bigint AS spend_12m_pence, s.last_paid_on,
           (SELECT min(c.renewal_date) FROM supplier_contracts c WHERE c.supplier_id = s.id AND c.status <> 'inactive' AND c.renewal_date >= CURRENT_DATE) AS next_renewal
      FROM suppliers s WHERE s.status IS DISTINCT FROM 'inactive' AND (COALESCE(s.spend_12m_pence, 0) > 0 OR s.directory_group IS NOT NULL)
     ORDER BY 5 DESC, s.id`)).rows;
  return { area: 'Finance > Suppliers', nodes: rows.map(r => ({ kind: 'supplier', id: r.id, href: `/supplier-directory.html?supplier=${r.id}`, category: r.category, org_type: r.org_type,
    group: r.directory_group, spend_12m_pence: Number(r.spend_12m_pence), last_paid_on: ymd(r.last_paid_on), next_renewal: ymd(r.next_renewal) })) };
}

// ── the nightly beat ─────────────────────────────────────────────────────────────────────────────
let _busy = false;
async function nightly(db, opts = {}) {
  if (_busy) return { ran: false, why: 'busy' };
  const rows = await tryRows(db, `SELECT value FROM settings WHERE key = 'supplier_directory_enabled'`, []);
  if (String((rows[0] && rows[0].value) || '').replace(/"/g, '').trim().toLowerCase() !== 'true') return { ran: false, why: 'off' };
  const now = opts.now || new Date();
  if (now.getHours() < 2) return { ran: false, why: 'before 02:00' };
  const done = await tryRows(db, `SELECT 1 FROM supplier_directory_runs WHERE trigger = 'nightly' AND started_at::date = CURRENT_DATE LIMIT 1`, []);
  if (done.length) return { ran: false, why: 'already today' };
  _busy = true;
  try {
    const r = await refresh(db, { trigger: 'nightly' });
    let spoke = null;
    try { spoke = await summariseLastSpoke(db, { limit: 8 }); } catch (e) { spoke = { unavailable: e.message.slice(0, 120) }; }
    return { ran: true, counts: Object.assign({}, r.counts, { last_spoke_written: spoke.written || 0 }) };
  } finally { _busy = false; }
}

module.exports = {
  refresh, summariseLastSpoke, overview, supplierDetail, contacts, mapFeed, nightly,
  paymentMethod, guessCategory, directoryGroup, findRenewalDates, tidyLabel, GROUPS, GROUP_LABELS,
};
