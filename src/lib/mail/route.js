'use strict';
const { SAFEGUARD_RE_BROAD } = require('../safeguarding-keywords');

const DEFAULTS = {
  mine_domains: ['gov.uk', 'nhs.uk', 'parliament.uk', 'ofsted.gov.uk', 'hmrc.gov.uk', 'tpr.gov.uk', 'getwren.co.uk', 'wren.software'],
  mine_senders: [],
  // matched against the sender name, the sender address and the subject — only reached after the family check
  mine_words: '(\\bHMRC\\b|\\bOfsted\\b|\\bpension\\b|\\bpayroll\\b|\\baccountant|\\bsolicitor|\\blegal\\b|\\binsur(er|ance)\\b|\\bpublic liability\\b|\\blandlord\\b|\\bquote\\b|\\bPO\\b ?\\d|\\bpurchase order\\b|\\bsupplier\\b|\\bcouncil\\b|\\bLADO\\b|\\bcompanies house\\b|\\bbusiness rates\\b)',
  mine_sections: ['suppliers', 'ealing', 'finance', 'staff', 'apprenticeships'],
  family_sections: ['parents', 'admissions'],
};
const DEFAULT_SCOPE = 'all';
const SCOPES = ['mine', 'office', 'all'];

async function setting(db, key, dflt) {
  try { const { rows: [r] } = await db.query('SELECT value FROM settings WHERE key = $1', [key]); return r ? r.value : dflt; } catch (_) { return dflt; }
}
async function json(db, key, dflt) { try { const v = JSON.parse(await setting(db, key, '')); return v == null ? dflt : v; } catch (_) { return dflt; } }

async function rules(db) {
  const o = await json(db, 'mail_route_rules', {});
  const r = Object.assign({}, DEFAULTS, o && typeof o === 'object' ? o : {});
  return r;
}
/** 'mine' | 'office' | 'all' for one person. Unknown or unset is 'all' (nothing changes for them). */
async function scopeFor(db, staffId) {
  const m = await json(db, 'mail_scope', {});
  const s = m && m[String(staffId)];
  return SCOPES.includes(s) ? s : DEFAULT_SCOPE;
}
async function officeIds(db) { const a = await json(db, 'mail_office_staff_ids', []); return (Array.isArray(a) ? a : []).map(Number).filter(Number.isInteger); }

const emailOf = (s) => { const m = /<([^>]+)>/.exec(String(s || '')); return String(m ? m[1] : s || '').trim().toLowerCase(); };
const domainOf = (a) => (String(a).split('@')[1] || '').toLowerCase();

/** What the classifier needs from the database, read once per batch. */
async function context(db) {
  const rl = await rules(db);
  const fam = new Set(); const staff = new Set();
  try {
    const { rows } = await db.query(`SELECT lower(trim(e)) AS e FROM children c, LATERAL unnest(ARRAY[c.parent_1_email, c.parent_2_email]) e WHERE e LIKE '%@%'`);
    rows.forEach((r) => fam.add(r.e));
  } catch (_) { /* no child table: nothing is a known family, and unsure goes to the office anyway */ }
  try { const { rows } = await db.query(`SELECT lower(trim(email)) AS e FROM staff WHERE email LIKE '%@%'`); rows.forEach((r) => staff.add(r.e)); } catch (_) { /* as above */ }
  try { const { rows } = await db.query(`SELECT lower(trim(primary_email)) AS e FROM contacts WHERE primary_email LIKE '%@%' AND archived_at IS NULL AND child_ids IS NOT NULL`); rows.forEach((r) => fam.add(r.e)); } catch (_) { /* contacts table shape differs: fine */ }
  const aliases = await json(db, 'mail_owner_aliases', {});
  return { rules: rl, fam, staff, aliases, owners: Object.keys(aliases || {}).map(Number) };
}

/** One message → { route, reason }. Pure given the context. */
function classify(m, ctx) {
  const rl = ctx.rules;
  const out = m.direction && m.direction !== 'in';
  const other = emailOf(out ? m.to_email : m.from_email);
  const dom = domainOf(other);
  const hay = `${m.subject || ''} ${m.from_name || ''} ${other}`;
  const text = `${m.subject || ''} ${m.body_text || ''}`;
  if (SAFEGUARD_RE_BROAD.test(text)) return { route: 'mine', reason: 'safeguarding wording: the leader holds it' };
  if (ctx.fam.has(other)) return { route: 'office', reason: 'a family on a child record' };
  if ((rl.family_sections || []).includes(m.section)) return { route: 'office', reason: `sorted as ${m.section}` };
  if (ctx.staff.has(other)) return { route: 'mine', reason: 'a member of staff' };
  const toNames = String(out ? '' : m.addressed_to || '').replace(/<[^>]*>/g, ' ').replace(/[^\s<>"]+@[^\s<>"]+/g, ' ').toLowerCase();
  const greeting = out ? '' : String(m.body_text || '').slice(0, 160).toLowerCase();
  for (const id of ctx.owners) {
    const al = (ctx.aliases[String(id)] || []).map((x) => String(x).toLowerCase().replace(/[^a-z0-9 ]/g, '')).filter(Boolean);
    if (al.some((a) => new RegExp(`(^|[^a-z])${a}([^a-z]|$)`).test(toNames) || new RegExp(`^\\s*(dear|hi|hello|hey)\\s+${a}\\b`).test(greeting))) return { route: 'mine', reason: 'addressed to the owner by name' };
  }
  if ((rl.mine_senders || []).map((x) => String(x).toLowerCase()).includes(other)) return { route: 'mine', reason: 'a listed sender' };
  if (dom && (rl.mine_domains || []).some((d) => dom === d || dom.endsWith('.' + d))) return { route: 'mine', reason: `a listed domain (${dom})` };
  try { if (rl.mine_words && new RegExp(rl.mine_words, 'i').test(hay)) return { route: 'mine', reason: 'business wording (suppliers, council, tax, pension, legal, insurance)' }; } catch (_) { /* bad regex in settings: skip it */ }
  if ((rl.mine_sections || []).includes(m.section)) return { route: 'mine', reason: `sorted as ${m.section}` };
  return { route: 'office', reason: 'not sure: the office looks first' };
}

/** Sort every message that has no row yet. Cheap when there is nothing new. Never throws into a reader. */
async function ensure(db, limit = 400) {
  try {
    const { rows } = await db.query(`SELECT q.id, q.direction, q.from_email, q.from_name, q.to_email, q.addressed_to, q.subject, q.body_text, q.section
        FROM comms_email_queue q LEFT JOIN mail_route r ON r.email_id = q.id WHERE r.email_id IS NULL ORDER BY q.id DESC LIMIT $1`, [limit]);
    if (!rows.length) return 0;
    const ctx = await context(db);
    for (const m of rows) {
      const c = classify(m, ctx);
      await db.query('INSERT INTO mail_route (email_id, route, reason, source) VALUES ($1,$2,$3,\'rule\') ON CONFLICT (email_id) DO NOTHING', [m.id, c.route, c.reason]);
    }
    return rows.length;
  } catch (e) { console.error('[mail] route.ensure:', e.message); return 0; }
}

/** A person's own choice, for whole conversations. */
async function setManual(db, emailIds, route, staffId) {
  if (!['mine', 'office'].includes(route)) { const e = new Error('Choose mine or office.'); e.status = 400; throw e; }
  await db.query(`INSERT INTO mail_route (email_id, route, reason, source, set_by) SELECT unnest($1::int[]), $2, $3, 'manual', $4
      ON CONFLICT (email_id) DO UPDATE SET route = EXCLUDED.route, reason = EXCLUDED.reason, source = 'manual', set_by = EXCLUDED.set_by, set_at = now()`,
  [emailIds, route, route === 'office' ? 'sent to the office by a person' : 'taken as mine by a person', staffId || null]);
}

/** The thread-level SQL condition for a scope. `t` is the grouped CTE in store.js. */
function sqlCondition(scope) { return scope === 'mine' ? 'NOT t.to_office' : scope === 'office' ? 't.to_office' : 'true'; }

/* ── b787 (21 Dec 2026): ONE rule for "is this conversation this person's?", used by Mail AND by the classic inbox
 * (/api/comms, /api/inbox-hermes). A conversation = same mailbox + same thread_id (a message with no thread is its own).
 * It is the office's if ANY message in it has route 'office' or has no route row at all (unsorted counts as the office's).
 * mine: only conversations that are NOT the office's. office: only the office's. all (or no setting): no filter.
 * An unknown scope value is treated as 'mine': a typo can only show less. */
function officeSql(alias) {
  return `EXISTS (SELECT 1 FROM comms_email_queue x2 LEFT JOIN mail_route r2 ON r2.email_id = x2.id
            WHERE (x2.id = ${alias}.id OR (${alias}.thread_id IS NOT NULL AND x2.mailbox = ${alias}.mailbox AND x2.thread_id = ${alias}.thread_id))
              AND COALESCE(r2.route, 'office') = 'office')`;
}
/** SQL condition on a comms_email_queue row aliased `alias`, or null when the person sees everything. */
function scopeSql(scope, alias) {
  const a = alias || 'comms_email_queue';
  if (!scope || scope === 'all') return null;
  return scope === 'office' ? officeSql(a) : `NOT ${officeSql(a)}`;
}
/** Can this person see the conversation that email `id` is in? true | false | null (no such email). */
async function canSee(db, scope, id) {
  const n = Number.parseInt(id, 10);
  if (!Number.isInteger(n)) return null;
  const { rows: [e] } = await db.query('SELECT 1 AS x FROM comms_email_queue WHERE id = $1', [n]);
  if (!e) return null;
  const c = scopeSql(scope, 'q');
  if (!c) return true;
  const { rows } = await db.query(`SELECT 1 FROM comms_email_queue q WHERE q.id = $1 AND ${c}`, [n]);
  return rows.length > 0;
}
/** The caller's scope, with new mail sorted first. If the setting cannot be read: 'mine' (show less). */
async function scopeForRequest(db, staffId) {
  let sc;
  try { sc = await scopeFor(db, staffId); } catch (_) { sc = 'mine'; }
  if (sc !== 'all') await ensure(db);
  return sc;
}
const EMAIL_ID_PATH = /^\/emails\/(\d+)(?:\/|$)/;
/** Express middleware for a router that already ran authenticate: sets req._scope and refuses /emails/:id[/...] for a
 *  conversation that is not this person's (403, same wording as Mail). A missing id falls through to the route's own 404. */
function expressGuard(getPool) {
  return (req, res, next) => {
    const db = getPool();
    scopeForRequest(db, req.user && req.user.id).then(async (sc) => {
      req._scope = sc;
      const m = sc !== 'all' && EMAIL_ID_PATH.exec(req.path);
      if (m && (await canSee(db, sc, m[1])) === false) return res.status(403).json({ error: 'forbidden', message: sc === 'mine' ? 'That one is with the office.' : 'That one is not in the office queue.' });
      next();
    }).catch(() => res.status(403).json({ error: 'forbidden', message: 'Mail scope could not be checked, so nothing is shown.' }));
  };
}

module.exports = { DEFAULTS, SCOPES, classify, context, ensure, setManual, scopeFor, officeIds, sqlCondition, rules, emailOf, officeSql, scopeSql, canSee, scopeForRequest, expressGuard };
