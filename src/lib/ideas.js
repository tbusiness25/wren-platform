'use strict';
/**
 * b692 (2026-12-02) — the Ideas board: feature requests everyone on a board can see, add to and vote on.
 *
 * Two boards, kept apart: 'staff' (Nest, Seed, Roost) and 'family' (the parents app). A family never
 * reads a staff post and staff who are not managers never read a family post. Managers moderate both.
 *
 * Who somebody is, on the board:
 *   - a parent is "A parent". No name, no email and no child is stored or sent. The row keeps a salted
 *     one-way hash (author_key) so that parent can see their own waiting idea and so five a day and one
 *     vote each can be counted. The hash is never sent to any browser, Roost included.
 *   - a member of staff shows their first name, or "Anonymous" if they ticked the box: then the staff
 *     id is left off the row and the same kind of hash is kept instead.
 *
 * Core, not LADN-only: table names are unqualified (the pool's search_path decides the schema), and
 * nothing here reads a nursery-specific table except children.first_name for the name filter.
 * Nothing in this file sends anything to anybody. wren_product_ideas is an outbox nothing reads yet.
 */
const crypto = require('crypto');

const CATEGORIES = [
  { key: 'app', label: 'The app' },
  { key: 'day', label: 'The nursery day' },
  { key: 'communication', label: 'Communication' },
  { key: 'food', label: 'Food' },
  { key: 'outdoor', label: 'Outdoor' },
  { key: 'fees', label: 'Fees and admin' },
  { key: 'other', label: 'Other' },
];
const CAT = new Map(CATEGORIES.map(c => [c.key, c.label]));
// the statuses a board shows, in the order an idea moves through them
const STATUSES = [
  { key: 'new', label: 'New' },
  { key: 'considering', label: 'Under consideration' },
  { key: 'planned', label: 'Planned' },
  { key: 'in_progress', label: 'In progress' },
  { key: 'done', label: 'Done' },
  { key: 'not_planned', label: 'Not planned' },
];
const STATUS = new Map(STATUSES.map(s => [s.key, s.label]));
const VISIBLE = STATUSES.map(s => s.key);
const HIDDEN_LABEL = { pending: 'Waiting to be read', declined: 'Not added to the board', merged: 'Joined with another idea' };
const TITLE_MAX = 80, DETAIL_MAX = 1000, COMMENT_MAX = 500, REASON_MAX = 500;
const POSTS_PER_DAY = 5, COMMENTS_PER_DAY = 20;

const bad = (status, message, extra) => Object.assign(new Error(message), { status, extra });
const intId = v => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 && String(n) === String(v).trim() ? n : null; };

// Plain text only: control characters out, line ends tidied, capped. Escaped again where shown.
function clean(v, max, oneLine) {
  let s = String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\r\n?/g, '\n');
  s = oneLine ? s.replace(/\s+/g, ' ') : s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  s = s.trim();
  return max ? s.slice(0, max + 1) : s;        // one over the cap, so "too long" can be told from "exactly the cap"
}

// ── who is asking ────────────────────────────────────────────────────────────────────────────────────
// The salt lives in settings (made once, at first use) so the hashes survive a change of JWT secret:
// otherwise every parent could vote a second time after one.
let _salt = null;
async function salt(db) {
  if (_salt) return _salt;
  const read = async () => (await db.query(`SELECT value FROM settings WHERE key = 'ideas_key_salt'`)).rows[0];
  let row = await read();
  if (!row || !row.value) {
    await db.query(`INSERT INTO settings (key, value, updated_at) VALUES ('ideas_key_salt', $1, now()) ON CONFLICT (key) DO NOTHING`,
      [crypto.randomBytes(32).toString('hex')]);
    row = await read();
  }
  if (!row || !row.value) throw new Error('ideas: no salt');
  _salt = row.value;
  return _salt;
}
const hash = (s, what) => crypto.createHmac('sha256', s).update('b692-ideas|' + what).digest('hex').slice(0, 40);

/** A member of staff. manager = may moderate and may read the family board. */
async function staffMe(db, user, manager) {
  const id = Number(user && user.id) || 0;
  if (!id) throw bad(401, 'Sign in first');
  return { kind: 'staff', staffId: id, voterKey: 'staff:' + id, anonKey: 'anon:' + hash(await salt(db), 'staff|' + id), manager: !!manager };
}
/** A parent, known only by a hash of the address they signed in with. */
async function parentMe(db, email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) throw bad(401, 'Sign in first');
  const key = 'parent:' + hash(await salt(db), 'parent|' + e);
  return { kind: 'parent', staffId: null, voterKey: key, anonKey: key, manager: false };
}
const isMine = (row, me) => !!me && ((me.staffId && Number(row.author_staff_id) === me.staffId) || (!!row.author_key && row.author_key === me.anonKey));
function canRead(me, board) {
  if (board === 'family') return me.kind === 'parent' || (me.kind === 'staff' && me.manager);
  if (board === 'staff') return me.kind === 'staff';
  return false;
}
function need(me, board) { if (!canRead(me, board)) throw bad(403, 'That board is not yours to open'); }

// ── the name filter ──────────────────────────────────────────────────────────────────────────────────
// Simple on purpose: an email address, a phone number, or a child's first name. A hit is a flag for
// the moderator (and holds a family comment back); it never rewrites what somebody typed.
// First names that are also everyday words only count when written with a capital mid-sentence.
const EVERYDAY = new Set(('rose grace joy faith hope summer may june april autumn ivy holly daisy poppy lily olive sky skye will mark art bill rob sunny ' +
  'river robin jack penny max sandy dawn eve iris jasmine heather hazel amber ruby pearl jade violet willow fern bay reed lane dean dale glen cliff ' +
  'page paige baby angel star storm rain winter spring bear wren teddy honey blue grey gray brown green white black young king prince duke earl ' +
  'miles drew chase hunter mason carter cooper taylor parker harper piper sage blossom primrose clay christian major noble sonny buddy ace').split(' '));
let _names = { at: 0, set: new Set() };
async function childNames(db) {
  if (Date.now() - _names.at < 5 * 60 * 1000) return _names.set;
  const set = new Set();
  const add = v => String(v || '').split(/[\s-]+/).forEach(w => { w = w.toLowerCase().replace(/[^\p{L}'’]/gu, ''); if (w.length >= 3) set.add(w); });
  try {
    let rows;
    try { rows = (await db.query(`SELECT first_name, preferred_name FROM children WHERE COALESCE(is_active, true) OR leave_date > now() - interval '1 year'`)).rows; }
    catch (e) { if (e.code !== '42703') throw e; rows = (await db.query('SELECT first_name FROM children')).rows; }
    rows.forEach(r => { add(r.first_name); add(r.preferred_name); });
  } catch (e) { if (e.code !== '42P01') console.error('ideas: name list:', e.message); }
  _names = { at: Date.now(), set };
  return set;
}
function forgetNames() { _names = { at: 0, set: new Set() }; }
/** → { flags: ['child_name'|'phone'|'email'], hits: [the words that matched] }. hits go to managers only. */
async function screen(db, text) {
  const t = String(text || ''), flags = [], hits = [];
  const emails = t.match(/[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/gi);
  if (emails) { flags.push('email'); hits.push(...emails); }
  const phones = (t.match(/(?:\+|\b0)[\d][\d\s().-]{7,16}\d/g) || []).filter(p => { const d = p.replace(/\D/g, ''); return d.length >= 10 && d.length <= 13; });
  if (phones.length) { flags.push('phone'); hits.push(...phones.map(p => p.trim())); }
  const names = await childNames(db);
  if (names.size) {
    const found = new Set();
    const re = /[\p{L}\p{N}][\p{L}\p{N}'’]*/gu; let m;        // a word with a digit in it ("Room2") is not a name
    while ((m = re.exec(t))) {
      const w = m[0].replace(/['’]s$/i, ''), low = w.toLowerCase();
      if (!names.has(low)) continue;
      if (EVERYDAY.has(low)) {
        const before = t.slice(0, m.index).replace(/\s+$/, '');
        const startsSentence = !before || /[.!?:\n]$/.test(before);
        if (w[0] !== w[0].toUpperCase() || w[0] === w[0].toLowerCase() || startsSentence) continue;
      }
      found.add(w);
    }
    if (found.size) { flags.push('child_name'); hits.push(...found); }
  }
  return { flags, hits: hits.slice(0, 12) };
}
const FLAG_WORDS = { child_name: 'what may be a child’s name', phone: 'a phone number', email: 'an email address' };
const flagLine = flags => flags.map(f => FLAG_WORDS[f] || f).join(', ');

// ── reading ──────────────────────────────────────────────────────────────────────────────────────────
const POST_SQL = `
  SELECT p.*, COALESCE(NULLIF(s.preferred_name, ''), s.first_name) AS staff_name,
         (SELECT count(*)::int FROM idea_votes v WHERE v.idea_id = p.id AND v.value = 1)  AS up,
         (SELECT count(*)::int FROM idea_votes v WHERE v.idea_id = p.id AND v.value = -1) AS down,
         (SELECT v.value FROM idea_votes v WHERE v.idea_id = p.id AND v.voter_key = $1)   AS my_vote,
         (SELECT count(*)::int FROM idea_comments c WHERE c.idea_id = p.id AND NOT c.held AND c.hidden_at IS NULL) AS comments
    FROM idea_posts p LEFT JOIN staff s ON s.id = p.author_staff_id`;

function byLine(p) {
  if (p.board === 'family') return 'A parent';
  if (p.anonymous || !p.staff_name) return p.anonymous ? 'Anonymous' : 'A member of staff';
  return p.staff_name;
}
// The update a Done idea shipped in. Shown by title only, and only to a board the update was meant for.
async function shippedFor(db, rows) {
  const ids = [...new Set(rows.map(r => r.shipped_update_id).filter(Boolean))];
  const out = new Map();
  if (!ids.length) return out;
  try {
    const { rows: us } = await db.query(`SELECT id, title, published_at, COALESCE(audiences, '{admin}'::text[]) AS audiences FROM wren_updates WHERE id = ANY($1::int[])`, [ids]);
    us.forEach(u => out.set(u.id, u));
  } catch (e) { if (e.code !== '42P01' && e.code !== '42703') throw e; }
  return out;
}
function shippedOut(p, ship, forManager) {
  const u = p.status === 'done' && p.shipped_update_id ? ship.get(p.shipped_update_id) : null;
  if (!u) return null;
  const meant = p.board === 'family' ? u.audiences.includes('parents') : u.audiences.some(a => a !== 'parents');
  if (!meant && !forManager) return null;
  return { id: forManager ? u.id : undefined, title: u.title, on: u.published_at };
}
function out(p, me, ship) {
  return {
    id: Number(p.id), board: p.board, title: p.title, detail: p.detail,
    category: p.category, category_label: CAT.get(p.category) || 'Other',
    status: p.status, status_label: STATUS.get(p.status) || HIDDEN_LABEL[p.status] || p.status,
    reason: p.status === 'not_planned' ? (p.status_reason || '') : undefined,
    by: byLine(p), mine: isMine(p, me),
    at: p.approved_at || p.created_at,
    up: p.up || 0, down: p.down || 0, score: (p.up || 0) - (p.down || 0),
    my_vote: p.my_vote || 0, comments: p.comments || 0,
    shipped: shippedOut(p, ship, false),
  };
}

/** One board: every approved idea, plus this person's own ideas that are not on it (waiting, declined, merged). */
async function board(db, me, which) {
  need(me, which);
  const { rows } = await db.query(POST_SQL + ` WHERE p.board = $2 AND p.status = ANY($3::text[]) ORDER BY p.approved_at DESC NULLS LAST, p.id DESC LIMIT 500`,
    [me.voterKey, which, VISIBLE]);
  const ship = await shippedFor(db, rows);
  const mine = me.kind === 'staff' && which === 'family' ? [] : await ownHidden(db, me, which);
  return { board: which, ideas: rows.map(p => out(p, me, ship)), mine };
}
async function ownHidden(db, me, which) {
  const { rows } = await db.query(`
    SELECT p.id, p.title, p.status, p.status_reason, p.created_at, p.moderated_at, t.id AS into_id, t.title AS into_title, t.status AS into_status
      FROM idea_posts p LEFT JOIN idea_posts t ON t.id = p.merged_into
     WHERE p.board = $1 AND p.status IN ('pending', 'declined', 'merged')
       AND (($2::int IS NOT NULL AND p.author_staff_id = $2) OR p.author_key = $3)
       AND (p.status = 'pending' OR COALESCE(p.moderated_at, p.created_at) > now() - interval '30 days')
     ORDER BY p.created_at DESC LIMIT 20`, [which, me.staffId, me.anonKey]);
  return rows.map(r => ({
    id: Number(r.id), title: r.title, status: r.status, status_label: HIDDEN_LABEL[r.status], at: r.created_at,
    reason: r.status === 'declined' ? (r.status_reason || '') : undefined,
    merged_into: r.status === 'merged' && r.into_id && VISIBLE.includes(r.into_status) ? { id: Number(r.into_id), title: r.into_title } : undefined,
  }));
}
async function loadVisible(db, me, which, id) {
  need(me, which);
  const n = intId(id); if (!n) throw bad(404, 'That idea is not on the board');
  const { rows } = await db.query(POST_SQL + ` WHERE p.id = $2 AND p.board = $3 AND p.status = ANY($4::text[])`, [me.voterKey, n, which, VISIBLE]);
  if (!rows[0]) throw bad(404, 'That idea is not on the board');
  return rows[0];
}
function commentOut(c, me, boardName, forManager) {
  const mine = !!me && ((me.staffId && Number(c.author_staff_id) === me.staffId && !c.from_nursery) || (!!c.author_key && c.author_key === me.anonKey)
    || (c.from_nursery && me.manager && Number(c.author_staff_id) === me.staffId));
  return {
    id: Number(c.id), body: c.body, at: c.created_at, mine,
    by: c.from_nursery ? 'The nursery' : boardName === 'family' ? 'A parent' : (c.anonymous || !c.staff_name) ? (c.anonymous ? 'Anonymous' : 'A member of staff') : c.staff_name,
    from_nursery: !!c.from_nursery, held: c.held || undefined, hidden: forManager && c.hidden_at ? true : undefined,
  };
}
async function comments(db, me, boardName, ideaId, forManager) {
  const { rows } = await db.query(`
    SELECT c.*, COALESCE(NULLIF(s.preferred_name, ''), s.first_name) AS staff_name
      FROM idea_comments c LEFT JOIN staff s ON s.id = c.author_staff_id
     WHERE c.idea_id = $1 ORDER BY c.created_at, c.id LIMIT 300`, [ideaId]);
  return rows.filter(c => forManager || ((!c.held && !c.hidden_at) || (c.held && !c.hidden_at && (c.author_key && c.author_key === me.anonKey))))
    .map(c => commentOut(c, me, boardName, forManager));
}
async function one(db, me, which, id) {
  const p = await loadVisible(db, me, which, id);
  const ship = await shippedFor(db, [p]);
  return { idea: out(p, me, ship), comments: await comments(db, me, which, p.id, false) };
}

// ── adding ───────────────────────────────────────────────────────────────────────────────────────────
function readPost(body) {
  const b = body || {};
  const title = clean(b.title, TITLE_MAX, true), detail = clean(b.detail, DETAIL_MAX, false);
  if (!title) throw bad(400, 'Give your idea a short title');
  if (title.length > TITLE_MAX) throw bad(400, `Please keep the title to ${TITLE_MAX} characters`);
  if (detail.length > DETAIL_MAX) throw bad(400, `Please keep the detail under ${DETAIL_MAX.toLocaleString('en-GB')} characters`);
  const category = b.category == null || b.category === '' ? 'other' : String(b.category);
  if (!CAT.has(category)) throw bad(400, 'Choose one of the categories');
  return { title, detail, category };
}
async function log(db, ideaId, kind, by, o) {
  o = o || {};
  await db.query(`INSERT INTO idea_events (idea_id, kind, from_status, to_status, note, detail, by_staff_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [ideaId, kind, o.from || null, o.to || null, o.note || null, o.detail ? JSON.stringify(o.detail) : null, by || null]);
}
/** A new idea. It waits for a manager; nobody else sees it until it is approved. */
async function addPost(db, me, which, body) {
  if (which === 'family' ? me.kind !== 'parent' : me.kind !== 'staff') throw bad(403, 'That board is not yours to post on');
  const p = readPost(body);
  const anonymous = which === 'staff' && !!(body && body.anonymous);
  const used = (await db.query(`SELECT count(*)::int AS n FROM idea_posts
      WHERE created_at > now() - interval '24 hours' AND source = 'board' AND (($1::int IS NOT NULL AND author_staff_id = $1) OR author_key = $2)`, [me.staffId, me.anonKey])).rows[0].n;
  if (used >= POSTS_PER_DAY) throw bad(429, 'Thank you. That is five ideas today; please add more tomorrow.');
  const s = await screen(db, p.title + '\n' + p.detail);
  const { rows } = await db.query(`
    INSERT INTO idea_posts (board, title, detail, category, status, author_staff_id, anonymous, author_key, flags, source)
    VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8, 'board') RETURNING id`,
    [which, p.title, p.detail, p.category, me.kind === 'staff' && !anonymous ? me.staffId : null, anonymous,
      me.kind === 'parent' ? me.anonKey : anonymous ? me.anonKey : null, s.flags]);
  await log(db, rows[0].id, 'created', null, { to: 'pending' });      // never who: an anonymous post stays anonymous in the log too
  return { ok: true, id: Number(rows[0].id), message: 'Thank you. The office reads every idea before it goes on the board.' };
}
/** An idea typed into b683's pop-up box (old clients). Comes in as a post waiting for approval. Never throws. */
async function fromPopup(db, o) {
  try {
    const text = clean(o.text, DETAIL_MAX, false).slice(0, DETAIL_MAX);
    if (!text) return;
    const title = clean(text.split('\n')[0], 0, true).slice(0, TITLE_MAX) || 'Idea';
    const which = o.audience === 'parents' ? 'family' : 'staff';
    const s = await screen(db, text);
    const { rows } = await db.query(`
      INSERT INTO idea_posts (board, title, detail, category, status, author_staff_id, flags, source, source_update_id, source_idea_id)
      VALUES ($1, $2, $3, 'app', 'pending', $4, $5, 'popup', $6, $7) ON CONFLICT DO NOTHING RETURNING id`,
      [which, title, text, which === 'staff' ? (o.staffId || null) : null, s.flags, o.updateId || null, o.ideaRowId || null]);
    if (rows[0]) await log(db, rows[0].id, 'created', null, { to: 'pending', note: 'From the What’s new pop-up' });
  } catch (e) { if (e.code !== '42P01') console.error('ideas: from pop-up:', e.message); }
}
/** Anything in b683's table that is not on the board yet (the same statement the migration runs). */
async function importPopupIdeas(db) {
  try {
    const r = await db.query(`
      INSERT INTO idea_posts (board, title, detail, category, status, author_staff_id, source, source_update_id, source_idea_id, created_at)
      SELECT CASE WHEN i.audience = 'parents' THEN 'family' ELSE 'staff' END,
             COALESCE(NULLIF(left(btrim(regexp_replace(split_part(i.text, E'\\n', 1), '\\s+', ' ', 'g')), 80), ''), 'Idea'),
             left(i.text, 1000), 'app', 'pending', CASE WHEN i.audience = 'staff' THEN i.staff_id END, 'import', i.update_id, i.id, i.created_at
        FROM wren_update_ideas i WHERE NOT EXISTS (SELECT 1 FROM idea_posts p WHERE p.source_idea_id = i.id)
       ORDER BY i.id ON CONFLICT DO NOTHING`);
    return r.rowCount;
  } catch (e) { if (e.code !== '42P01') console.error('ideas: import:', e.message); return 0; }
}

/** One vote each: 1 (up), -1 (down) or 0 (take it back). */
async function vote(db, me, which, id, value) {
  if (me.kind === 'staff' && which === 'family') throw bad(403, 'Votes on this board are for families');
  const p = await loadVisible(db, me, which, id);
  const v = Number(value);
  if (![1, -1, 0].includes(v)) throw bad(400, 'Vote up or down');
  if (v === 0) await db.query('DELETE FROM idea_votes WHERE idea_id = $1 AND voter_key = $2', [p.id, me.voterKey]);
  else await db.query(`INSERT INTO idea_votes (idea_id, voter_key, value) VALUES ($1, $2, $3)
    ON CONFLICT (idea_id, voter_key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [p.id, me.voterKey, v]);
  const c = (await db.query(`SELECT count(*) FILTER (WHERE value = 1)::int AS up, count(*) FILTER (WHERE value = -1)::int AS down FROM idea_votes WHERE idea_id = $1`, [p.id])).rows[0];
  return { ok: true, id: Number(p.id), up: c.up, down: c.down, score: c.up - c.down, my_vote: v };
}

async function addComment(db, me, which, id, body) {
  const p = await loadVisible(db, me, which, id);
  const text = clean(body && body.body, COMMENT_MAX, false);
  if (!text) throw bad(400, 'Type your comment first');
  if (text.length > COMMENT_MAX) throw bad(400, `Please keep a comment under ${COMMENT_MAX} characters`);
  const nursery = me.kind === 'staff' && which === 'family';          // a manager answering families speaks as the nursery
  const anonymous = me.kind === 'staff' && !nursery && !!(body && body.anonymous);
  const used = (await db.query(`SELECT count(*)::int AS n FROM idea_comments
      WHERE created_at > now() - interval '24 hours' AND (($1::int IS NOT NULL AND author_staff_id = $1) OR author_key = $2)`, [me.staffId, me.anonKey])).rows[0].n;
  if (used >= COMMENTS_PER_DAY) throw bad(429, 'That is a lot of comments for one day. Please come back tomorrow.');
  const s = await screen(db, text);
  const held = which === 'family' && !nursery && s.flags.length > 0;
  await db.query(`INSERT INTO idea_comments (idea_id, body, author_staff_id, anonymous, author_key, from_nursery, flags, held)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [p.id, text, me.kind === 'staff' && !anonymous ? me.staffId : null, anonymous, me.kind === 'parent' || anonymous ? me.anonKey : null, nursery, s.flags, held]);
  return { ok: true, held, message: held ? 'Thank you. The office will check your comment before it shows, because it may contain a name or contact details.' : undefined,
    comments: await comments(db, me, which, p.id, false) };
}

// ── managers ─────────────────────────────────────────────────────────────────────────────────────────
function manager(me) { if (!me || me.kind !== 'staff' || !me.manager) throw bad(403, 'Managers only.'); }
async function loadAny(db, id) {
  const n = intId(id); if (!n) throw bad(404, 'Not found');
  const { rows } = await db.query(POST_SQL + ' WHERE p.id = $2', ['', n]);
  if (!rows[0]) throw bad(404, 'Not found');
  return rows[0];
}
async function adminOut(db, p, me, ship, outbox) {
  const s = await screen(db, p.title + '\n' + p.detail);
  const o = out(p, me, ship);
  const sh = shippedOut(p, ship, true);
  const ob = outbox.get(Number(p.id));
  return { ...o, shipped: sh, reason: p.status === 'not_planned' || p.status === 'declined' ? (p.status_reason || '') : undefined,
    created_at: p.created_at, source: p.source, flags: s.flags, flag_line: flagLine(s.flags), hits: s.hits,
    merged_into: p.merged_into ? Number(p.merged_into) : undefined,
    sent_to_wren: ob || null };
}
async function outboxFor(db, ids) {
  const m = new Map();
  if (!ids.length) return m;
  const { rows } = await db.query('SELECT idea_id, status FROM wren_product_ideas WHERE idea_id = ANY($1::bigint[])', [ids]);
  rows.forEach(r => { if (r.status !== 'withdrawn') m.set(Number(r.idea_id), r.status); });
  return m;
}
async function adminList(db, me, rows) {
  const [ship, ob] = await Promise.all([shippedFor(db, rows), outboxFor(db, rows.map(r => r.id))]);
  const list = [];
  for (const p of rows) list.push(await adminOut(db, p, me, ship, ob));
  return list;
}
/** What is waiting: new ideas on both boards, and family comments the name filter held back. */
async function queue(db, me) {
  manager(me);
  const imported = await importPopupIdeas(db);
  const { rows } = await db.query(POST_SQL + ` WHERE p.status = 'pending' ORDER BY p.created_at, p.id LIMIT 300`, [me.voterKey]);
  const held = (await db.query(`
    SELECT c.id, c.body, c.flags, c.created_at, p.id AS idea_id, p.title AS idea_title, p.board
      FROM idea_comments c JOIN idea_posts p ON p.id = c.idea_id
     WHERE c.held AND c.hidden_at IS NULL ORDER BY c.created_at LIMIT 200`)).rows;
  const heldOut = [];
  for (const c of held) {
    const s = await screen(db, c.body);
    heldOut.push({ id: Number(c.id), body: c.body, at: c.created_at, idea_id: Number(c.idea_id), idea_title: c.idea_title, board: c.board,
      by: c.board === 'family' ? 'A parent' : 'A member of staff', flag_line: flagLine(s.flags.length ? s.flags : c.flags), hits: s.hits });
  }
  const counts = (await db.query(`SELECT board, count(*) FILTER (WHERE status = ANY($1::text[]))::int AS shown, count(*) FILTER (WHERE status = 'pending')::int AS pending
      FROM idea_posts GROUP BY board`, [VISIBLE])).rows;
  const n = (b, k) => (counts.find(r => r.board === b) || {})[k] || 0;
  return { pending: await adminList(db, me, rows), held_comments: heldOut, imported,
    counts: { staff: { shown: n('staff', 'shown'), pending: n('staff', 'pending') }, family: { shown: n('family', 'shown'), pending: n('family', 'pending') } } };
}
/** Every idea on one board, whatever its state, for the manager's view. */
async function adminBoard(db, me, which) {
  manager(me);
  if (which !== 'staff' && which !== 'family') throw bad(400, 'Which board?');
  const { rows } = await db.query(POST_SQL + ` WHERE p.board = $2 AND p.status <> 'pending' ORDER BY p.approved_at DESC NULLS LAST, p.id DESC LIMIT 800`, [me.voterKey, which]);
  return { board: which, ideas: await adminList(db, me, rows) };
}
async function adminOne(db, me, id) {
  const p = (await db.query(POST_SQL + ' WHERE p.id = $2', [me.voterKey, intId(id) || 0])).rows[0];
  if (!p) throw bad(404, 'Not found');
  return (await adminList(db, me, [p]))[0];
}
// Apply wording a manager typed. Returns the fields that changed (the old words are NOT kept: an edit is
// often there to take a name out).
async function applyWording(db, p, body) {
  const b = body || {};
  if (b.title === undefined && b.detail === undefined && b.category === undefined) return [];
  const next = readPost({ title: b.title === undefined ? p.title : b.title, detail: b.detail === undefined ? p.detail : b.detail, category: b.category === undefined ? p.category : b.category });
  const changed = ['title', 'detail', 'category'].filter(k => next[k] !== p[k]);
  if (!changed.length) return [];
  const s = await screen(db, next.title + '\n' + next.detail);
  await db.query('UPDATE idea_posts SET title = $2, detail = $3, category = $4, flags = $5, updated_at = now() WHERE id = $1', [p.id, next.title, next.detail, next.category, s.flags]);
  // an idea already in the outbox for the Wren team follows the wording
  await db.query(`UPDATE wren_product_ideas SET title = $2, detail = $3, category = $4 WHERE idea_id = $1 AND status = 'queued'`, [p.id, next.title, next.detail, next.category]);
  Object.assign(p, next);
  return changed;
}
async function edit(db, me, id, body) {
  manager(me);
  const p = await loadAny(db, id);
  const changed = await applyWording(db, p, body);
  if (changed.length) await log(db, p.id, 'edited', me.staffId, { note: 'Wording changed: ' + changed.join(', ') });
  return adminOne(db, me, p.id);
}
async function approve(db, me, id, body) {
  manager(me);
  const p = await loadAny(db, id);
  if (p.status !== 'pending' && p.status !== 'declined') throw bad(409, 'That idea is not waiting any more');
  const changed = await applyWording(db, p, body);
  const s = await screen(db, p.title + '\n' + p.detail);
  if (s.flags.length && !(body && body.confirm_flags)) {
    throw bad(409, 'This idea has ' + flagLine(s.flags) + ' in it. Change the wording, or confirm it is fine to show.', { needs_confirm: true, flags: s.flags, hits: s.hits });
  }
  if (changed.length) await log(db, p.id, 'edited', me.staffId, { note: 'Wording changed: ' + changed.join(', ') });
  await db.query(`UPDATE idea_posts SET status = 'new', status_reason = NULL, approved_at = now(), moderated_by = $2, moderated_at = now(), updated_at = now() WHERE id = $1`, [p.id, me.staffId]);
  await log(db, p.id, 'approved', me.staffId, { from: p.status, to: 'new' });
  return adminOne(db, me, p.id);
}
async function decline(db, me, id, body) {
  manager(me);
  const p = await loadAny(db, id);
  if (p.status !== 'pending') throw bad(409, 'That idea is not waiting any more');
  const reason = clean(body && body.reason, REASON_MAX, false);
  if (!reason) throw bad(400, 'Give a short, kind reason. The person who sent it will see it.');
  if (reason.length > REASON_MAX) throw bad(400, `Please keep the reason under ${REASON_MAX} characters`);
  await db.query(`UPDATE idea_posts SET status = 'declined', status_reason = $2, moderated_by = $3, moderated_at = now(), updated_at = now() WHERE id = $1`, [p.id, reason, me.staffId]);
  await log(db, p.id, 'declined', me.staffId, { from: 'pending', to: 'declined', note: reason });
  return adminOne(db, me, p.id);
}
/** Fold one idea into another on the same board. Its votes go across (one each still), and so does its author's. */
async function merge(db, me, id, body) {
  manager(me);
  const p = await loadAny(db, id);
  if (p.status === 'merged') throw bad(409, 'That idea has already been joined with another');
  const into = intId(body && body.into);
  if (!into || into === Number(p.id)) throw bad(400, 'Choose the idea to join it with');
  const t = (await db.query('SELECT id, board, title, status FROM idea_posts WHERE id = $1', [into])).rows[0];
  if (!t || t.board !== p.board || !VISIBLE.includes(t.status)) throw bad(400, 'Choose an idea that is on the same board');
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    await c.query(`INSERT INTO idea_votes (idea_id, voter_key, value) SELECT $2, voter_key, value FROM idea_votes WHERE idea_id = $1 ON CONFLICT DO NOTHING`, [p.id, t.id]);
    const authorKey = p.author_staff_id ? 'staff:' + p.author_staff_id : (p.board === 'family' && p.author_key ? p.author_key : null);
    if (authorKey) await c.query(`INSERT INTO idea_votes (idea_id, voter_key, value) VALUES ($1, $2, 1) ON CONFLICT DO NOTHING`, [t.id, authorKey]);
    await c.query(`UPDATE idea_posts SET status = 'merged', merged_into = $2, moderated_by = $3, moderated_at = now(), updated_at = now() WHERE id = $1`, [p.id, t.id, me.staffId]);
    await c.query(`UPDATE wren_product_ideas SET status = 'withdrawn', withdrawn_at = now() WHERE idea_id = $1 AND status = 'queued'`, [p.id]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  await log(db, p.id, 'merged', me.staffId, { from: p.status, to: 'merged', note: 'Joined with: ' + t.title, detail: { into: Number(t.id) } });
  await log(db, t.id, 'merged_in', me.staffId, { note: 'Another idea was joined with this one', detail: { from: Number(p.id) } });
  return { merged: await adminOne(db, me, p.id), into: await adminOne(db, me, t.id) };
}
async function setStatus(db, me, id, body) {
  manager(me);
  const p = await loadAny(db, id);
  const to = String((body && body.status) || '');
  if (!VISIBLE.includes(p.status)) throw bad(409, 'Approve the idea first');
  if (!VISIBLE.includes(to)) throw bad(400, 'Choose a status');
  let reason = null, shipped = null;
  if (to === 'not_planned') {
    reason = clean(body.reason, REASON_MAX, false);
    if (!reason) throw bad(400, 'Give a short, kind reason. Everyone on the board will see it.');
    if (reason.length > REASON_MAX) throw bad(400, `Please keep the reason under ${REASON_MAX} characters`);
    const s = await screen(db, reason);
    if (s.flags.length) throw bad(400, 'The reason has ' + flagLine(s.flags) + ' in it. Please take it out.');
  }
  if (to === 'done' && body.update_id != null && body.update_id !== '') {
    shipped = intId(body.update_id);
    let okUpdate = false;
    try { okUpdate = !!shipped && (await db.query('SELECT 1 FROM wren_updates WHERE id = $1', [shipped])).rowCount > 0; } catch (e) { if (e.code !== '42P01') throw e; }
    if (!okUpdate) throw bad(400, 'That What’s new note is not there');
  }
  if (to === p.status && (reason || null) === (p.status_reason || null) && (shipped || null) === (p.shipped_update_id || null)) return adminOne(db, me, p.id);
  await db.query('UPDATE idea_posts SET status = $2, status_reason = $3, shipped_update_id = $4, moderated_by = $5, moderated_at = now(), updated_at = now() WHERE id = $1',
    [p.id, to, reason, shipped, me.staffId]);
  await log(db, p.id, 'status', me.staffId, { from: p.status, to, note: reason, detail: shipped ? { update_id: shipped } : null });
  return adminOne(db, me, p.id);
}
/** "Send to the Wren team": copy the title and detail (nothing else) into the outbox, or take it back out. */
async function sendToWren(db, me, id, body) {
  manager(me);
  const p = await loadAny(db, id);
  const on = !!(body && body.on);
  const cur = (await db.query('SELECT status FROM wren_product_ideas WHERE idea_id = $1', [p.id])).rows[0];
  if (!on) {
    if (cur && cur.status === 'sent') throw bad(409, 'That one has already gone to the Wren team');
    if (cur && cur.status === 'queued') {
      await db.query(`UPDATE wren_product_ideas SET status = 'withdrawn', withdrawn_at = now() WHERE idea_id = $1`, [p.id]);
      await log(db, p.id, 'wren_team_off', me.staffId, { note: 'Taken out of the list for the Wren team' });
    }
    return adminOne(db, me, p.id);
  }
  if (!VISIBLE.includes(p.status)) throw bad(409, 'Approve the idea first');
  if (cur && cur.status !== 'withdrawn') return adminOne(db, me, p.id);
  const s = await screen(db, p.title + '\n' + p.detail);
  if (s.flags.length && !(body && body.confirm_flags)) {
    throw bad(409, 'This idea has ' + flagLine(s.flags) + ' in it. Change the wording first, or confirm it is fine to pass on.', { needs_confirm: true, flags: s.flags, hits: s.hits });
  }
  await db.query(`INSERT INTO wren_product_ideas (idea_id, board, category, title, detail, status, queued_by, queued_at)
    VALUES ($1, $2, $3, $4, $5, 'queued', $6, now())
    ON CONFLICT (idea_id) DO UPDATE SET board = EXCLUDED.board, category = EXCLUDED.category, title = EXCLUDED.title, detail = EXCLUDED.detail,
      status = 'queued', queued_by = EXCLUDED.queued_by, queued_at = now(), withdrawn_at = NULL`,
    [p.id, p.board, p.category, p.title, p.detail, me.staffId]);
  await log(db, p.id, 'wren_team_on', me.staffId, { note: 'Added to the list for the Wren team (title and detail only; nothing has been sent)' });
  return adminOne(db, me, p.id);
}
async function history(db, me, id) {
  manager(me);
  const p = await loadAny(db, id);
  const { rows } = await db.query(`
    SELECT e.kind, e.from_status, e.to_status, e.note, e.created_at, COALESCE(NULLIF(s.preferred_name, ''), s.first_name) AS by
      FROM idea_events e LEFT JOIN staff s ON s.id = e.by_staff_id WHERE e.idea_id = $1 ORDER BY e.created_at, e.id`, [p.id]);
  const label = k => STATUS.get(k) || HIDDEN_LABEL[k] || k;
  return { events: rows.map(e => ({ kind: e.kind, at: e.created_at, by: e.by || null, note: e.note || null,
    from: e.from_status ? label(e.from_status) : null, to: e.to_status ? label(e.to_status) : null })),
    comments: await comments(db, me, p.board, p.id, true) };
}
async function moderateComment(db, me, id, action) {
  manager(me);
  const n = intId(id); if (!n) throw bad(404, 'Not found');
  const c = (await db.query('SELECT id, idea_id, held, hidden_at FROM idea_comments WHERE id = $1', [n])).rows[0];
  if (!c) throw bad(404, 'Not found');
  if (action === 'release') await db.query('UPDATE idea_comments SET held = false, hidden_at = NULL, hidden_by = NULL WHERE id = $1', [n]);
  else if (action === 'hide') await db.query('UPDATE idea_comments SET hidden_at = now(), hidden_by = $2 WHERE id = $1', [n, me.staffId]);
  else throw bad(400, 'Hide or release');
  await log(db, c.idea_id, action === 'hide' ? 'comment_hidden' : 'comment_released', me.staffId, { detail: { comment: n } });
  return { ok: true };
}
/** The What's new notes an idea can be marked as shipped in. */
async function updatesList(db, me) {
  manager(me);
  try {
    const { rows } = await db.query(`SELECT id, title, published_at, COALESCE(audiences, '{admin}'::text[]) AS audiences FROM wren_updates
       WHERE archived_at IS NULL ORDER BY published_at DESC NULLS LAST, id DESC LIMIT 40`);
    return { updates: rows };
  } catch (e) { if (e.code === '42P01' || e.code === '42703') return { updates: [] }; throw e; }
}
/** Is the board there (the migration has run)? Cached once true. */
let _ready = false;
async function ready(db) {
  if (_ready) return true;
  try { _ready = !!(await db.query(`SELECT to_regclass('idea_posts') AS t`)).rows[0].t; } catch (_) { _ready = false; }
  return _ready;
}
function meta(me, which) {
  return { board: which, categories: CATEGORIES, statuses: STATUSES, limits: { title: TITLE_MAX, detail: DETAIL_MAX, comment: COMMENT_MAX, reason: REASON_MAX },
    who: me.kind === 'parent' ? 'parent' : 'staff', can_moderate: !!me.manager };
}

module.exports = {
  CATEGORIES, STATUSES, VISIBLE, TITLE_MAX, DETAIL_MAX, COMMENT_MAX,
  bad, intId, clean, screen, forgetNames, staffMe, parentMe, canRead, meta, ready,
  board, one, addPost, vote, addComment, fromPopup, importPopupIdeas,
  queue, adminBoard, adminOne, edit, approve, decline, merge, setStatus, sendToWren, history, moderateComment, updatesList,
};
