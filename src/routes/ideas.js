'use strict';
/**
 * b692 (2026-12-02) — the Ideas board. Rules and wording live in src/lib/ideas.js.
 *
 * Two routers. An edition mounts both (LADN: editions/ladn/server-unified.js):
 *
 *   staffRouter     /api/ideas               any signed-in member of staff (Nest, Seed, Roost)
 *     GET  /meta                        categories, statuses, limits, whether this person moderates
 *     GET  /board[?board=family]        the staff board; the family board for managers only (read + reply)
 *     POST /                            a new idea for the staff board (waits for a manager)
 *     GET  /:id[?board=family]          one idea and its comments
 *     POST /:id/vote                    { value: 1 | -1 | 0 }   one vote each
 *     POST /:id/comments[?board=family] a comment (a manager on the family board speaks as "The nursery")
 *     managers:
 *     GET  /admin/queue                 ideas waiting on both boards + family comments the name filter held
 *     GET  /admin/board?board=          every idea on a board, whatever its state
 *     GET  /admin/updates               What's new notes a Done idea can point at
 *     POST /admin/:id/approve           { title?, detail?, category?, confirm_flags? }
 *     PUT  /admin/:id                   edit the wording
 *     POST /admin/:id/merge             { into }
 *     POST /admin/:id/decline           { reason }
 *     POST /admin/:id/status            { status, reason?, update_id? }   logged
 *     POST /admin/:id/wren-team         { on, confirm_flags? }   the outbox; nothing is sent
 *     GET  /admin/:id/history           the log + every comment
 *     POST /admin/comments/:id/hide | /release
 *
 *   familiesRouter  /welcome/ideas/api       the parents app, behind the verified parent session
 *     GET /meta   GET /board   POST /   GET /:id   POST /:id/vote   POST /:id/comments
 *
 * Nothing here sends a message to anybody. Without migrations/2026-12-02-b692-ideas-board.sql every
 * route answers 503 { error: 'not_ready' }.
 */
const express = require('express');
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { requireParentIdentity, parentEmailOf } = require('../lib/parent-identity');
const I = require('../lib/ideas');

const wrap = fn => (req, res) => fn(req, res).catch(e => {
  if (e && (e.code === '42P01' || e.code === '42703')) return res.status(503).json({ error: 'not_ready' });
  if (e && e.status) return res.status(e.status).json({ error: e.message, ...(e.extra || {}) });
  console.error('ideas:', e && e.message);
  res.status(500).json({ error: 'Something went wrong' });
});
const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
const json = express.json({ limit: '16kb' });

// ═══ staff ═══════════════════════════════════════════════════════════════════════════════════════════
const staffRouter = express.Router();
staffRouter.use(authenticate);
staffRouter.use(noStore);
staffRouter.use((req, res, next) => {
  if (!req.user || !req.user.id || req.user.role === 'parent') return res.status(403).json({ error: 'Staff only.' });
  next();
});
const isManager = req => hasRole(req.user, 'manager', 'admin', 'owner');
const me = req => I.staffMe(getPool(), req.user, isManager(req));
const whichBoard = req => (req.query.board === 'family' ? 'family' : 'staff');

staffRouter.get('/meta', wrap(async (req, res) => {
  const m = await me(req);
  res.json({ ...I.meta(m, whichBoard(req)), ready: await I.ready(getPool()) });
}));
staffRouter.get('/board', wrap(async (req, res) => {
  res.json(await I.board(getPool(), await me(req), whichBoard(req)));
}));
staffRouter.post('/', json, wrap(async (req, res) => {
  res.status(201).json(await I.addPost(getPool(), await me(req), 'staff', req.body));
}));

// managers (declared before /:id so "admin" is never read as an id)
const admin = express.Router();
admin.use((req, res, next) => { if (!isManager(req)) return res.status(403).json({ error: 'Managers only.' }); next(); });
admin.get('/queue', wrap(async (req, res) => res.json(await I.queue(getPool(), await me(req)))));
admin.get('/board', wrap(async (req, res) => res.json(await I.adminBoard(getPool(), await me(req), String(req.query.board || '')))));
admin.get('/updates', wrap(async (req, res) => res.json(await I.updatesList(getPool(), await me(req)))));
admin.post('/comments/:id/hide', wrap(async (req, res) => res.json(await I.moderateComment(getPool(), await me(req), req.params.id, 'hide'))));
admin.post('/comments/:id/release', wrap(async (req, res) => res.json(await I.moderateComment(getPool(), await me(req), req.params.id, 'release'))));
admin.post('/:id/approve', json, wrap(async (req, res) => res.json({ idea: await I.approve(getPool(), await me(req), req.params.id, req.body) })));
admin.put('/:id', json, wrap(async (req, res) => res.json({ idea: await I.edit(getPool(), await me(req), req.params.id, req.body) })));
admin.post('/:id/merge', json, wrap(async (req, res) => res.json(await I.merge(getPool(), await me(req), req.params.id, req.body))));
admin.post('/:id/decline', json, wrap(async (req, res) => res.json({ idea: await I.decline(getPool(), await me(req), req.params.id, req.body) })));
admin.post('/:id/status', json, wrap(async (req, res) => res.json({ idea: await I.setStatus(getPool(), await me(req), req.params.id, req.body) })));
admin.post('/:id/wren-team', json, wrap(async (req, res) => res.json({ idea: await I.sendToWren(getPool(), await me(req), req.params.id, req.body) })));
admin.get('/:id/history', wrap(async (req, res) => res.json(await I.history(getPool(), await me(req), req.params.id))));
staffRouter.use('/admin', admin);

staffRouter.get('/:id', wrap(async (req, res) => {
  res.json(await I.one(getPool(), await me(req), whichBoard(req), req.params.id));
}));
staffRouter.post('/:id/vote', json, wrap(async (req, res) => {
  res.json(await I.vote(getPool(), await me(req), whichBoard(req), req.params.id, req.body && req.body.value));
}));
staffRouter.post('/:id/comments', json, wrap(async (req, res) => {
  res.status(201).json(await I.addComment(getPool(), await me(req), whichBoard(req), req.params.id, req.body));
}));

// ═══ families ════════════════════════════════════════════════════════════════════════════════════════
// The reader is a salted hash of the address they signed in with; the address itself is never stored.
const familiesRouter = express.Router();
familiesRouter.use(requireParentIdentity);
familiesRouter.use(noStore);
const parent = req => I.parentMe(getPool(), parentEmailOf(req));

familiesRouter.get('/meta', wrap(async (req, res) => {
  res.json({ ...I.meta(await parent(req), 'family'), ready: await I.ready(getPool()) });
}));
familiesRouter.get('/board', wrap(async (req, res) => {
  res.json(await I.board(getPool(), await parent(req), 'family'));
}));
familiesRouter.post('/', json, wrap(async (req, res) => {
  res.status(201).json(await I.addPost(getPool(), await parent(req), 'family', req.body));
}));
familiesRouter.get('/:id', wrap(async (req, res) => {
  res.json(await I.one(getPool(), await parent(req), 'family', req.params.id));
}));
familiesRouter.post('/:id/vote', json, wrap(async (req, res) => {
  res.json(await I.vote(getPool(), await parent(req), 'family', req.params.id, req.body && req.body.value));
}));
familiesRouter.post('/:id/comments', json, wrap(async (req, res) => {
  res.status(201).json(await I.addComment(getPool(), await parent(req), 'family', req.params.id, req.body));
}));

module.exports = { staffRouter, familiesRouter };
