'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const Q = require('../lib/review-queue');

function onRoost(req, res, next) {
  if ((req._portal || null) !== 'admin' || !req.user || req.user.aud !== 'admin') {
    return res.status(404).json({ error: 'not_on_this_portal', message: 'The review queue is on Roost only.' });
  }
  if (req.user.vas || req.viewAs) return res.status(403).json({ error: 'forbidden', message: 'Not available while viewing as someone else.' });
  next();
}
const fail = (req, res, e) => {
  if (e.code === '42P01' || e.code === '42703') return res.status(503).json({ error: 'not_ready', message: 'The review queue has not been set up on this system yet.' });
  if (!e.status) console.error('[review-queue]', req.method, req.path, e.message);
  res.status(e.status || 500).json(Object.assign({ error: e.status ? 'refused' : 'server', message: e.status ? e.message : 'Something went wrong.' },
    e.extra && e.extra.stale ? { stale: true } : {}, e.extra && e.extra.needs_confirm ? { needs_confirm: true } : {},
    e.extra && e.extra.needs_reason ? { needs_reason: true } : {}, e.extra && e.extra.qwen ? { qwen: e.extra.qwen } : {}));   // b755
};
async function access(req, res, next) {
  try {
    req._review = await Q.accessFor(getPool(), req.user);
    if (!req._review) return res.status(403).json({ error: 'forbidden', message: 'Not shared with you.' });
    res.setHeader('Cache-Control', 'no-store');
    next();
  } catch (e) { fail(req, res, e); }
}
const guard = [authenticate, onRoost, access];
const wrap = (fn) => (req, res) => fn(req, res, getPool()).catch((e) => fail(req, res, e));
router.param('id', (req, res, next, v) => (/^\d{1,12}$/.test(String(v)) ? next() : res.status(404).json({ error: 'not_found' })));

router.get('/access', require('../lib/yes-no'), guard, wrap(async (req, res, db) => res.json({ access: true, count: (await Q.summary(db, req._review)).count })));
router.get('/summary', guard, wrap(async (req, res, db) => {
  if (req.query.fresh === '1') await Q.sync(db);
  res.json(await Q.summary(db, req._review));
}));
router.get('/', guard, wrap(async (req, res, db) => res.json(await Q.list(db, req._review))));

router.get('/document/:docId/file', guard, wrap(async (req, res, db) => {
  const docId = /^\d{1,12}$/.test(req.params.docId) ? req.params.docId : 0;
  const { rows: [d] } = await db.query('SELECT file_name, file_mime, file_data FROM review_items WHERE id = $1', [docId]);
  if (!d || !d.file_data) return res.status(404).json({ error: 'not_found' });
  const mime = d.file_mime === 'application/pdf' ? d.file_mime : 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `${mime === 'application/pdf' ? 'inline' : 'attachment'}; filename="${String(d.file_name).replace(/[^\w. -]/g, '_')}"`);
  res.end(d.file_data);
}));

router.get('/:id', guard, wrap(async (req, res, db) => res.json(await Q.detail(db, req._review, req.params.id))));

const act = (name, fn) => router.post(`/:id/${name}`, guard, wrap(async (req, res, db) => {
  const out = await fn(db, req._review, req.params.id, req.body || {});
  recordAudit({ req, action: 'update', entity_type: 'review_queue', entity_id: Number(req.params.id), meta: { what: name, status: out.status || null } }).catch(() => {});
  res.json(out);
}));
act('approve', Q.approve);
act('send-now', Q.sendNow);
act('take-back', Q.takeBack);
act('edit', Q.edit);
act('send-back', Q.sendBack);
act('not-sending', Q.notSending);
act('pass', Q.pass);
act('qwen-check', Q.qwenCheck);   // b755: Qwen reads it again now
act('use-qwen', Q.useQwen);       // b755: Qwen's version replaces the words (nothing is sent)

module.exports = router;
