'use strict';
const express = require('express');
const multer = require('multer');
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const H = require('../lib/hide-names');

const OWNER = 1, SETTING = 'hide_names_open_to';
const router = express.Router();
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(authenticate);

async function openTo(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = $1`, [SETTING]);
    return rows[0] && String(rows[0].value).replace(/"/g, '') === 'managers' ? 'managers' : 'owner';
  } catch (_) { return 'owner'; }
}
async function allowed(req) {
  const u = req.user;
  if (!u || u.role === 'parent' || u.aud !== 'admin' || (req._portal || null) !== 'admin' || req.viewAs) return false;
  if (Number(u.id) === OWNER) return true;
  return hasRole(u, ['manager', 'deputy_manager', 'admin']) && (await openTo(getPool())) === 'managers';
}
router.get('/access', async (req, res) => {
  let access = false;
  try { access = await allowed(req); } catch (_) { /* no */ }
  res.json({ access });
});
router.use(async (req, res, next) => {
  let ok = false;
  try { ok = await allowed(req); } catch (_) { /* no */ }
  if (!ok) return res.status(403).json({ error: 'not_allowed', message: 'Hide names is for the owner, and for managers when he opens it to them.' });
  next();
});

/** One place for failures. The log gets a code, never a message: a database or JSON message can quote what it was given. */
const run = (what, fn) => async (req, res) => {
  try { await fn(req, res, getPool(), Number(req.user.id)); }
  catch (e) {
    if (e && e.plain) return res.status(e.status).json({ error: e.code, message: e.plain });
    const missing = e && e.code === '42P01';
    console.error('[hide-names]', what, (e && (e.code || e.name)) || 'failed');
    res.status(missing ? 503 : 500).json({
      error: missing ? 'not_installed' : 'failed',
      message: missing ? 'This page is not set up yet: run migrations/2026-12-26-hide-names.sql.' : 'That did not work. Nothing was sent anywhere. Try again.',
    });
  }
};
const note = (req, action, id, meta) => recordAudit({ req, action: 'hide_names.' + action, entity_type: 'hide_names', entity_id: id || null, meta });

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: H.MAX_FILE, files: 1, fields: 2, fieldSize: 1000 } });
const one = (req, res, next) => upload.single('document')(req, res, e => {
  if (!e) return next();
  const big = e.code === 'LIMIT_FILE_SIZE';
  res.status(big ? 413 : 400).json({ error: 'refused', message: big ? 'That file is over 10 MB.' : 'That file could not be read.' });
});

router.get('/', run('list', async (req, res, db, me) => {
  const owner = me === OWNER;
  res.json({ lists: await H.list(db, me), keep_hours: H.KEEP_HOURS, max_chars: H.MAX_CHARS, owner, open_to: owner ? await openTo(db) : undefined });
}));

router.post('/read', one, run('read', async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no_file', message: 'Choose a file first.' });
  const out = await H.readDocument(req.file.buffer, req.file.originalname);
  req.file.buffer = null;
  await note(req, 'read_file', null, { characters: out.text.length, cut: out.cut });
  res.json(out);
}));

router.post('/hide', run('hide', async (req, res, db, me) => {
  const b = req.body || {}, change = b.hide || b.keep ? { hide: b.hide, keep: b.keep } : null;
  const v = await H.hide(db, me, { text: b.text, id: b.id, change });
  if (!change) await note(req, 'hide', v.id, { names: v.names, details: v.details, places: v.places, unsure: v.unsure.length, kinds: v.kinds.map(k => k.kind) });
  res.json(v);
}));

router.post('/check', run('check', async (req, res, db, me) => {
  const b = req.body || {}, v = await H.check(db, me, { text: b.text, id: b.id });
  await note(req, 'second_check', v.id, { ran: v.second.ran, reason: v.second.reason, added: v.second.added, names: v.names, details: v.details });
  res.json(v);
}));

router.post('/restore', run('restore', async (req, res, db, me) => {
  const b = req.body || {}, v = await H.restore(db, me, { text: b.text, id: b.id });
  if (!v.choose) await note(req, 'restore', v.id, { put_back: v.back, to_check: v.check.length });
  res.json(v);
}));

router.put('/open-to', run('open-to', async (req, res, db, me) => {
  const v = (req.body || {}).open_to;
  if (me !== OWNER) return res.status(403).json({ error: 'not_allowed', message: 'Only the owner can change who may use this page.' });
  if (!['owner', 'managers'].includes(v)) return res.status(400).json({ error: 'bad_value', message: 'Choose owner or managers.' });
  await db.query(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [SETTING, v]);
  await note(req, 'open_to', null, { open_to: v });
  res.json({ open_to: v });
}));

router.delete('/', run('delete-all', async (req, res, db, me) => {
  const n = await H.remove(db, me);
  await note(req, 'delete', null, { lists: n });
  res.json({ deleted: n });
}));
router.delete('/:id', run('delete', async (req, res, db, me) => {
  await H.remove(db, me, req.params.id);
  await note(req, 'delete', req.params.id, { lists: 1 });
  res.json({ deleted: 1 });
}));

// Gone after three days even when nobody opens the page. A read-only copy of the database refuses, which is right: the main one does it.
const timer = setInterval(() => { H.purge(getPool()).catch(() => {}); }, 30 * 60 * 1000);
if (timer.unref) timer.unref();

module.exports = router;
