'use strict';
const express = require('express');
const crypto  = require('crypto');
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { renderUpdate } = require('../lib/wren-update-render');
const { parentEmailOf } = require('../lib/parent-identity');

const WINDOW_DAYS = 45;   // an update older than this never pops up for someone new

// b488 (L11) — audiences is now matched by OVERLAP against a list, not
// equality against one tag. HR and EY used to both resolve to the single
// 'staff' tag (see staffAudience below), so a tablet-only announcement (EyLog
// diary, phonics lessons) popped up on HR same as EY. audiences param is now
// an array of tags this reader's portal accepts.
async function latestFor(db, audiences, readerKey) {
  const { rows } = await db.query(`
    SELECT u.id, u.title, u.summary, u.body, u.published_at
      FROM wren_updates u
     WHERE COALESCE(u.popup, false) AND u.archived_at IS NULL
       AND u.published_at IS NOT NULL AND u.published_at <= now()
       AND u.published_at > now() - make_interval(days => $3)
       AND COALESCE(u.audiences, '{admin}'::text[]) && $1::text[]
       AND NOT EXISTS (SELECT 1 FROM wren_update_popups_seen s
                        WHERE s.update_id = u.id AND s.reader_key = $2)
     ORDER BY u.published_at DESC, u.id DESC
     LIMIT 1`, [audiences, readerKey, WINDOW_DAYS]);
  const u = rows[0];
  if (!u) return null;
  return { id: u.id, title: u.title, summary: u.summary || '', html: renderUpdate(u.body || ''), published_at: u.published_at };
}

const IDEA_MAX = 1000;
const IDEAS_PER_DAY = 5;

// The survey this update points at, if it is still open and meant for this kind of reader.
// kind: 'staff' | 'parent' (survey_templates.audience). The surveys are anonymous, so the store
// cannot tell who has answered: the client hides the button on a device that has submitted it.
async function surveyFor(db, updateId, kind, portal) {
  try {
    const { rows } = await db.query(`
      SELECT t.slug, t.name
        FROM wren_updates u
        JOIN survey_templates t ON t.slug = u.survey_slug
       WHERE u.id = $1 AND t.active = true AND t.audience = $2`, [updateId, kind]);
    if (!rows.length) return null;
    const slug = rows[0].slug, q = encodeURIComponent(slug);
    // Roost gets no button: every /api call there needs the manager's sign-in, and a signed-in
    // call would put a name and a time beside an anonymous answer in the request log. Managers
    // answer in Nest or Seed like everyone else (Seed, My Surveys always lists it).
    if (kind === 'staff' && portal === 'admin') return null;
    const url = kind === 'parent' ? '/welcome/surveys/' + q
      : portal === 'hr' ? '/my-surveys.html?slug=' + q         // Seed
      :                   '/ey/survey?slug=' + q;              // Nest
    return { slug, name: rows[0].name, url, label: 'Take the 1-minute survey' };
  } catch (e) {
    if (e.code !== '42703' && e.code !== '42P01') console.error('[whats-new] survey lookup:', e.message);
    return null;
  }
}
// b692 (2026-12-02): the ideas box on the pop-up becomes one button, "Suggest an idea or vote", that opens
// the Ideas board (src/routes/ideas.js). Only once the board's tables exist; until then (and for a browser
// still running the older script) the b683 box and its /idea route below carry on, and what is typed there
// goes onto the board as an idea waiting for approval.
async function ideasFor(db, kind, portal) {
  try {
    if (!(await require('../lib/ideas').ready(db))) return null;
    const url = kind === 'parent' ? '/welcome/ideas'
      : portal === 'admin' ? '/roost/feedback.html#tab=ideas'   // Roost: Comms -> Feedback -> Ideas
      : portal === 'hr' ? '/ideas.html'                          // Seed
      :                   '/ey/ideas';                           // Nest
    return { url, label: 'Suggest an idea or vote' };
  } catch (_) { return null; }
}
async function withSurvey(db, update, kind, portal) {
  if (update) {
    update.survey = await surveyFor(db, update.id, kind, portal);
    update.ideas = await ideasFor(db, kind, portal);
  }
  return update;
}

// Plain text only: control characters out, line ends tidied, capped. Escaped again where shown.
function cleanIdea(v) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Five a day per reader. Staff are counted in the table (their id is on the row). A family's idea
// is stored with no identity, so families are counted in memory, keyed by the same hash the
// "seen" record already uses; the count is never written anywhere.
const _ideaDay = new Map();   // readerKey -> { day, n }
const _today = () => new Date().toISOString().slice(0, 10);
function memCount(key) { const r = _ideaDay.get(key); return r && r.day === _today() ? r.n : 0; }
function memBump(key) {
  const day = _today();
  if (_ideaDay.size > 5000) for (const [k, v] of _ideaDay) if (v.day !== day) _ideaDay.delete(k);
  _ideaDay.set(key, { day, n: memCount(key) + 1 });
}

// who = { audience: 'staff'|'parents', accepts: [audience tags], portal, staffId|null, readerKey }
async function saveIdea(db, updateId, rawText, who) {
  const text = cleanIdea(rawText);
  if (!updateId) return { status: 400, body: { error: 'Bad request' } };
  if (!text) return { status: 400, body: { error: 'Type your idea first' } };
  if (text.length > IDEA_MAX) return { status: 400, body: { error: `Please keep it under ${IDEA_MAX} characters` } };
  try {
    // only an update this reader could have been shown
    const { rowCount } = await db.query(`
      SELECT 1 FROM wren_updates u
       WHERE u.id = $1 AND u.archived_at IS NULL AND u.published_at <= now()
         AND COALESCE(u.audiences, '{admin}'::text[]) && $2::text[]`, [updateId, who.accepts]);
    if (!rowCount) return { status: 404, body: { error: 'That update is no longer there' } };
    let used;
    if (who.staffId) {
      const c = await db.query(
        `SELECT count(*)::int AS n FROM wren_update_ideas WHERE staff_id = $1 AND created_at > now() - interval '24 hours'`,
        [who.staffId]);
      used = c.rows[0].n;
    } else used = memCount(who.readerKey);
    if (used >= IDEAS_PER_DAY) return { status: 429, body: { error: 'Thank you. That is five ideas today; please send more tomorrow.' } };
    const ins = await db.query(
      `INSERT INTO wren_update_ideas (update_id, audience, portal, staff_id, text) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [updateId, who.audience, who.portal || null, who.staffId || null, text]);
    if (!who.staffId) memBump(who.readerKey);
    // b692: the same idea goes onto the Ideas board, waiting for approval. A family's idea still carries no
    // identity of any kind (the box promised "Your name is not attached"). Never fails the request.
    await require('../lib/ideas').fromPopup(db, { ideaRowId: ins.rows[0] && ins.rows[0].id, updateId, audience: who.audience, staffId: who.staffId || null, text });
    return { status: 200, body: { ok: true } };
  } catch (e) {
    if (e.code === '42P01') return { status: 503, body: { error: 'Ideas are not switched on yet' } };
    console.error('[whats-new] idea:', e.message);
    return { status: 500, body: { error: 'Internal error' } };
  }
}

async function markSeen(db, id, readerKey) {
  await db.query(
    `INSERT INTO wren_update_popups_seen (update_id, reader_key) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [id, readerKey]);
}

// ── staff portals ─────────────────────────────────────────────────────────────
const staffRouter = express.Router();
staffRouter.use(authenticate);
// b488 (L11) — was a single tag ('admin' vs 'staff'), which put HR and the EY
// tablet in the exact same bucket. Each portal now accepts the generic
// 'staff' tag (so nothing published before this fix stops showing anywhere)
// PLUS a tag of its own, so a new update can be scoped to just one of them.
const staffAudience = req => (
  req._portal === 'admin' ? ['admin'] :
  req._portal === 'hr'    ? ['staff', 'hr'] :
                             ['staff', 'tablet']
);
const staffKey = req => `staff:${Number(req.user && req.user.id) || 0}`;

staffRouter.get('/popup', async (req, res) => {
  try {
    if (!req.user || !req.user.id) return res.json({ update: null });
    res.json({ update: await withSurvey(getPool(), await latestFor(getPool(), staffAudience(req), staffKey(req)), 'staff', req._portal), audience: staffAudience(req) });
  } catch (e) {
    // A table that isn't migrated yet is "nothing to show", not an error screen.
    if (e.code === '42P01' || e.code === '42703') return res.json({ update: null });
    console.error('[whats-new] popup:', e.message); res.status(500).json({ error: 'Internal error' });
  }
});
staffRouter.post('/:id/seen', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id || !req.user || !req.user.id) return res.status(400).json({ error: 'Bad request' });
  try { await markSeen(getPool(), id, staffKey(req)); res.json({ ok: true }); }
  catch (e) { console.error('[whats-new] seen:', e.message); res.status(500).json({ error: 'Internal error' }); }
});

// ── Parents app ───────────────────────────────────────────────────────────────
// Mounted under /welcome/whats-new/api, where the verified parent session has already run.
// The reader is keyed by a hash of the parent's email — the address itself is never stored here.
const parentRouter = express.Router();
parentRouter.use(express.json({ limit: '8kb' }));   // b683: was 2kb; an idea of 1,000 characters can be 4 kB of UTF-8
parentRouter.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const parentKey = req => {
  const email = String(parentEmailOf(req) || '').trim().toLowerCase();
  return email ? 'parent:' + crypto.createHash('sha256').update(email).digest('hex').slice(0, 32) : null;
};
parentRouter.get('/popup', async (req, res) => {
  const key = parentKey(req);
  if (!key) return res.json({ update: null });
  try { res.json({ update: await withSurvey(getPool(), await latestFor(getPool(), ['parents'], key), 'parent', 'parents') }); }
  catch (e) {
    if (e.code === '42P01' || e.code === '42703') return res.json({ update: null });
    console.error('[whats-new] parent popup:', e.message); res.status(500).json({ error: 'Internal error' });
  }
});
parentRouter.post('/:id/seen', async (req, res) => {
  const key = parentKey(req);
  const id = parseInt(req.params.id, 10);
  if (!key || !id) return res.status(400).json({ error: 'Bad request' });
  try { await markSeen(getPool(), id, key); res.json({ ok: true }); }
  catch (e) { console.error('[whats-new] parent seen:', e.message); res.status(500).json({ error: 'Internal error' }); }
});

// ── b683: POST /:id/idea — "Ideas to make this better?" ───────────────────────
// Staff: the staff id goes on the row. Families: nothing about the sender is stored at all.
staffRouter.post('/:id/idea', express.json({ limit: '8kb' }), async (req, res) => {
  if (!req.user || !req.user.id || req.user.role === 'parent') return res.status(400).json({ error: 'Bad request' });
  const r = await saveIdea(getPool(), parseInt(req.params.id, 10), req.body && req.body.text, {
    audience: 'staff', accepts: staffAudience(req), portal: req._portal || null,
    staffId: Number(req.user.id), readerKey: staffKey(req) });
  res.status(r.status).json(r.body);
});
parentRouter.post('/:id/idea', async (req, res) => {
  const key = parentKey(req);
  if (!key) return res.status(400).json({ error: 'Bad request' });
  const r = await saveIdea(getPool(), parseInt(req.params.id, 10), req.body && req.body.text, {
    audience: 'parents', accepts: ['parents'], portal: 'parents', staffId: null, readerKey: key });
  res.status(r.status).json(r.body);
});

module.exports = { staffRouter, parentRouter };
