'use strict';
/**
 * /api/task-board/agent — 24 Dec 2026. The assistant's own door onto the board (Hermes and the all-day worker).
 * Rules in src/lib/board-agent.js. MOUNT ABOVE /api/task-board.
 *
 *   GET  /status        is it on, is somebody using the model, which model and window size
 *   GET  /cards         ?column=signoff&limit=15   counts and a short list
 *   GET  /cards/:id     one card with its brief in short
 *   POST /claim         { profile?, task_id? }                 → { card, run_id, lock } or { none }
 *   POST /heartbeat     { task_id, lock }
 *   POST /gather        { task_id, lock, queries: [..3] }      → { facts: [{ n, kind, source, date, text }] }
 *   POST /sort          { task_id, lock, area?, action_kind?, board_kind, why? }
 *   POST /brief         { task_id, lock, brief, model? }       cites facts by number; checked before it is stored
 *   POST /note          { task_id, lock, text }
 *   POST /hand-back     { task_id, lock, to: review | person | question, reason?, question? }
 *   POST /release       { task_id, lock, reason: busy | error, error? }
 *
 * There is no send, pay, publish, tick or close here, on purpose: those are a person's tap on /api/task-board/:id/signoff.
 *
 * WHO: the internal machine token only (X-Wren-Internal, the same one Hermes's other tools use). A person's sign-in is refused; so is
 * anything that came through the public tunnel (Cloudflare adds cf-connecting-ip / cf-ray) and any Ask Wren tool call.
 * Switches: settings.task_board_v2_enabled and task_board_assistant_enabled, both shipped off. Names are blanked in everything returned.
 */
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { getPool } = require('../db/pool');
const A = require('../lib/board-agent');
const K = require('../lib/board-kanban');

const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  const t = req.headers['x-wren-internal'], want = process.env.WREN_INTERNAL_TOKEN;
  if (!t || !want || !same(t, want)) return res.status(403).json({ error: 'machine_only' });
  if (req.headers['cf-connecting-ip'] || req.headers['cf-ray'] || req.headers['x-wren-loopback']) return res.status(403).json({ error: 'inside_only' });
  next();
});
router.use(express.json({ limit: '256kb' }));
const wrap = (fn, { off = false } = {}) => async (req, res) => {
  try {
    const db = getPool();
    if (!(await K.ready(db))) return res.status(503).json({ error: 'not_ready', message: 'The board has not been set up on this system yet.' });
    if (!off && !(await K.settings(db)).assistant) return res.status(409).json({ error: 'off', message: 'The assistant is switched off.' });
    res.json(await fn(db, req.body || {}, req));
  } catch (e) {
    if (!e.status) console.error('[task-board-agent]', req.method, req.path, e.message);
    res.status(e.status || 500).json({ error: e.status ? (e.code || 'refused') : 'server', message: e.status ? e.message : 'Something went wrong.' });
  }
};
router.get('/status', wrap((db) => A.status(db), { off: true }));
router.get('/cards', wrap((db, b, req) => A.list(db, { column: K.COLUMN_KEYS.includes(req.query.column) ? req.query.column : null, limit: req.query.limit })));
router.get('/cards/:id', wrap((db, b, req) => A.read(db, req.params.id)));
router.post('/claim', wrap((db, b) => A.claim(db, { profile: b.profile || 'worker', taskId: b.task_id ? Number(b.task_id) : null })));
router.post('/heartbeat', wrap((db, b) => A.heartbeat(db, b)));
router.post('/gather', wrap((db, b) => A.gather(db, b)));
router.post('/sort', wrap((db, b) => A.sort(db, b)));
router.post('/brief', wrap((db, b) => A.brief(db, b)));
router.post('/note', wrap((db, b) => A.note(db, b)));
router.post('/hand-back', wrap((db, b) => A.handBack(db, b)));
router.post('/release', wrap((db, b) => A.release(db, b)));
router.use((req, res) => res.status(404).json({ error: 'no_such_action' }));   // never falls through to the people's board below it
module.exports = router;
