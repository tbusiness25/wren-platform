'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const chat = require('../lib/history/chat');
const namesLib = require('../lib/history/names');

function onRoost(req, res, next) {
  if ((req._portal || null) !== 'admin' || !req.user || req.user.aud !== 'admin') return res.status(404).json({ error: 'not_on_this_portal', message: 'This is on Roost only.' });
  if (req.user.vas || req.viewAs) return res.status(403).json({ error: 'forbidden', message: 'Not available while viewing as someone else.' });
  next();
}
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res, getPool())).catch((e) => {
  if (e.code === '42P01' || e.code === '42703') return res.status(503).json({ error: 'not_ready', message: 'This has not been set up on this system yet.' });
  if (!e.status) console.error('[ask-history]', req.method, req.path, e.message);
  res.status(e.status || 500).json({ error: e.status ? 'ask' : 'server', message: e.status ? e.message : 'Something went wrong.' });
});
router.get('/access', require('../lib/yes-no'));   // the menu's question gets an answer, not a refusal (the checks below still decide it)
router.use(authenticate, onRoost, async (req, res, next) => {
  try {
    const { rows: [sw] } = await getPool().query(`SELECT value FROM settings WHERE key = 'history_chat_enabled'`);
    if (!sw || String(sw.value).replace(/"/g, '').toLowerCase() !== 'true') return res.status(403).json({ error: 'forbidden', access: false, message: 'Ask about anything is switched off.' });
    req._scope = await chat.scopeFor(getPool(), req.user);
    if (!req._scope) return res.status(403).json({ error: 'forbidden', access: false, message: 'Not shared with you.' });
    res.setHeader('Cache-Control', 'no-store');
    next();
  } catch (e) { console.error('[ask-history] access:', e.message); res.status(500).json({ error: 'server' }); }
});

router.get('/access', (req, res) => res.json({ access: true }));
router.get('/', wrap(async (req, res, db) => {
  const names = await namesLib.cachedFor(db);
  const { rows: mine } = await db.query('SELECT id, asked_at, question, answered, answer, citations FROM history_chat_log WHERE staff_id = $1 ORDER BY id DESC LIMIT 10', [req.user.id]);
  const { rows: topics } = await db.query(`SELECT slug, title, body, citations, built_at, shared FROM history_topics WHERE body <> '' ${req._scope === 'full' ? '' : 'AND shared'} ORDER BY title`);
  const { rows: [last] } = await db.query('SELECT ran_at, ok, added, total FROM history_index_runs ORDER BY id DESC LIMIT 1');
  const open = await db.query(`SELECT count(*)::int AS n FROM history_unknowns u JOIN tasks t ON t.id = u.task_id WHERE t.status IN ('open','in_progress')`);
  res.json({ access: true, scope: req._scope, owner: Number(req.user.id) === chat.OWNER, history: mine.reverse(),
    topics: topics.map((t) => Object.assign(t, { body: names.scrub(t.body) })), last_run: last || null, unanswered: open.rows[0].n });
}));
router.post('/ask', wrap(async (req, res, db) => res.json(await chat.ask(db, req.user, req.body || {}))));
router.post('/topics/:slug/share', wrap(async (req, res, db) => {
  if (Number(req.user.id) !== chat.OWNER) return res.status(403).json({ error: 'forbidden', message: 'Only the owner shares a topic page.' });
  const on = !!(req.body || {}).shared;
  const r = await db.query('UPDATE history_topics SET shared = $2, shared_by = $3, shared_at = now() WHERE slug = $1', [req.params.slug, on, req.user.id]);
  if (!r.rowCount) return res.status(404).json({ error: 'not_found', message: 'No such page.' });
  res.json({ ok: true, shared: on });
}));
module.exports = router;
