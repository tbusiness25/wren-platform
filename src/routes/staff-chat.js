'use strict';
/**
 * /api/staff-chat — b713 (2026-12-03). Staff to staff messages, groups and announcements.
 * Rules and data: src/lib/staff-chat.js.
 *
 * Who gets in: a signed-in member of staff, as themselves. Never a parent token, never the parents
 * host, never a "View as" session (that would be reading somebody's private messages unlogged),
 * never a leaver or the accountant. An enrolled tablet on its own is nobody.
 */
const express = require('express');
const router = express.Router();
const fs = require('fs');
const os = require('os');
const path = require('path');
const multer = require('multer');
const authenticate = require('../middleware/auth');
const { verifyUpload } = require('../lib/upload-guard');
const { getPool } = require('../db/pool');
const chat = require('../lib/staff-chat');

const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'application/pdf': '.pdf' };
const upload = multer({
  storage: multer.diskStorage({
    destination(req, file, cb) { const d = path.join(os.tmpdir(), 'wren-staff-chat'); fs.mkdirSync(d, { recursive: true }); cb(null, d); },
    filename(req, file, cb) { cb(null, `file_${Date.now()}_${require('crypto').randomBytes(6).toString('hex')}${EXT[file.mimetype] || '.bin'}`); },
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 20 },
  fileFilter(req, file, cb) {
    if (EXT[file.mimetype]) return cb(null, true);
    cb(new chat.ChatError(400, 'Only photos and PDFs can be attached.'));
  },
}).single('file');
const dropTemp = req => { if (req.file && req.file.path) fs.unlink(req.file.path, () => {}); };

// ── The door ─────────────────────────────────────────────────────────────────
router.use(authenticate);
router.use(async (req, res, next) => {
  try {
    if (req._portal === 'parents' || !req.user || req.user.role === 'parent') return res.status(403).json({ error: 'Staff only' });
    if (req.viewAs || req.user.vas) return res.status(403).json({ error: 'Staff messages cannot be opened while viewing as somebody else.' });
    const db = getPool();
    if (!(await chat.available(db))) return res.status(503).json({ error: 'Staff messages are not set up here yet.' });
    const me = await chat.person(db, req.user.id);
    if (!me) return res.status(403).json({ error: 'Staff only' });
    req.me = me;
    res.set('Cache-Control', 'no-store');
    next();
  } catch (e) { console.error('[staff-chat]', e.message); res.status(500).json({ error: 'Staff messages are not available just now.' }); }
});

const h = fn => async (req, res) => {
  try { const out = await fn(req, getPool(), res); if (out !== undefined) res.json(out); }
  catch (e) {
    dropTemp(req);
    if (e instanceof chat.ChatError) return res.status(e.status).json({ error: e.message, code: e.code || undefined });
    console.error('[staff-chat]', req.method, req.path, e.message);
    res.status(500).json({ error: 'Something went wrong. Nothing may have been sent: check before trying again.' });
  }
};
/** An optional photo or PDF, checked by its bytes. */
const withFile = [
  (req, res, next) => upload(req, res, err => {
    if (!err) return next();
    dropTemp(req);
    res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'That file is over 10MB.' : (err.status ? err.message : 'That file could not be read.') });
  }),
  verifyUpload('message_attachment'),
];
const truthy = v => v === true || v === 'true' || v === '1';
const idList = v => { if (Array.isArray(v)) return v; try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return String(v || '').split(','); } };
/** Only management may mark a message urgent (it rings through the quiet hours). */
async function urgentFrom(req, db) { return truthy(req.body && req.body.urgent) && chat.isManagement(db, req.me.id); }
async function sendResult(db, out, req) { return { ...out, concern: await chat.childConcern(db, req.body && req.body.body), nudge: chat.NUDGE }; }

// ── Reading ──────────────────────────────────────────────────────────────────
router.get('/me', h(async (req, db) => ({
  id: req.me.id, name: req.me.name, room_id: req.me.room_id, management: await chat.isManagement(db, req.me.id),
  rooms: await chat.rooms(db), team: (await chat.team(db)).filter(p => p.id !== req.me.id),
})));
router.get('/threads', h(async (req, db) => chat.listThreads(db, req.me.id)));
router.get('/unread', h(async (req, db) => chat.unreadCount(db, req.me.id)));
router.get('/banner', h(async (req, db) => chat.banners(db, req.me.id)));
router.get('/threads/:id', h(async (req, db) => chat.openThread(db, req.params.id, req.me.id)));
router.post('/threads/:id/read', h(async (req, db) => chat.markRead(db, req.params.id, req.me.id)));
router.get('/threads/:id/file/:name', h(async (req, db, res) => {
  const { thread, member } = await chat.requireRead(db, req.params.id, req.me.id);
  const f = await chat.attachmentPath(db, thread.id, req.params.name);
  if (!f || (member && member.visible_from && f.created_at < member.visible_from)) throw new chat.ChatError(404, 'That file is not here.');
  sendFile(res, f);
}));
function sendFile(res, f) {
  res.set({ 'Content-Type': f.mime || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
  fs.createReadStream(f.full).pipe(res);
}

// ── Writing ──────────────────────────────────────────────────────────────────
router.post('/direct', ...withFile, h(async (req, db) =>
  sendResult(db, await chat.sendDirect(db, req.me.id, req.body.staff_id, req.body.body, { file: req.file, urgent: await urgentFrom(req, db) }), req)));
router.post('/groups', ...withFile, h(async (req, db) =>
  sendResult(db, await chat.createGroup(db, req.me.id, req.body.name, idList(req.body.member_ids), req.body.body, { file: req.file }), req)));
router.post('/announce', ...withFile, h(async (req, db) =>
  sendResult(db, await chat.announce(db, req.me.id, { audience: req.body.audience, roomId: req.body.room_id, subject: req.body.subject, body: req.body.body, file: req.file, urgent: await urgentFrom(req, db) }), req)));
router.post('/threads/:id/messages', ...withFile, h(async (req, db) =>
  sendResult(db, await chat.reply(db, req.params.id, req.me.id, req.body.body, { file: req.file, urgent: await urgentFrom(req, db) }), req)));
router.post('/threads/:id/members', h(async (req, db) => chat.changeGroup(db, req.params.id, req.me.id, { name: req.body.name, add: idList(req.body.add), remove: idList(req.body.remove) })));
router.post('/threads/:id/leave', h(async (req, db) => chat.leaveGroup(db, req.params.id, req.me.id)));
router.post('/threads/:id/pin', h(async (req, db) => chat.setPinned(db, req.params.id, req.me.id, truthy(req.body.pinned))));
/** Asked before sending: does this look like a worry about a child? Yes or no; nothing is kept. */
router.post('/check', h(async (req, db) => ({ concern: await chat.childConcern(db, req.body && req.body.body), nudge: chat.NUDGE })));

// ── Management: logged access, and the settings ──────────────────────────────
router.post('/access', h(async (req, db) => chat.requestAccess(db, req.me.id, req.body.staff_id, req.body.reason)));
router.get('/access/log', h(async (req, db) => chat.accessLog(db, req.me.id)));
router.get('/access/:id/threads', h(async (req, db) => chat.accessList(db, req.me.id, req.params.id)));
router.get('/access/:id/threads/:tid', h(async (req, db) => chat.accessRead(db, req.me.id, req.params.id, req.params.tid)));
router.get('/access/:id/threads/:tid/file/:name', h(async (req, db, res) => {
  const a = await chat.liveAccess(db, req.me.id, req.params.id);
  const t = await chat.accessThread(db, a, req.params.tid);
  const f = await chat.attachmentPath(db, t.id, req.params.name);
  if (!f) throw new chat.ChatError(404, 'That file is not here.');
  await chat.logView(db, a.id, t.id, 'file');
  sendFile(res, f);
}));

router.get('/settings', h(async (req, db) => {
  await chat.requireManagement(db, req.me.id);
  return { management_ids: await chat.managementIds(db), retention_months: Number(await chat.setting(db, 'staff_chat_retention_months', '24')),
    retention_delete: (await chat.setting(db, 'staff_chat_retention_delete', 'false')) === 'true' };
}));
router.put('/settings', h(async (req, db) => {
  await chat.requireManagement(db, req.me.id);
  const b = req.body || {};
  const put = (k, v) => db.query('INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = $2', [k, v]);
  if (b.management_ids !== undefined) {
    const ids = [...new Set(idList(b.management_ids).map(Number))];
    for (const i of ids) if (!(await chat.person(db, i))) throw new chat.ChatError(400, 'Management must be current staff.');
    // nobody removes themselves by accident, and the list is never empty
    if (!ids.includes(req.me.id)) throw new chat.ChatError(400, 'Keep yourself on the list. Another manager can take you off.');
    await put('staff_chat_management_ids', JSON.stringify(ids.sort((x, y) => x - y)));
  }
  if (b.retention_months !== undefined) {
    const m = parseInt(b.retention_months, 10);
    if (!(m >= 6 && m <= 120)) throw new chat.ChatError(400, 'Keep messages between 6 months and 10 years.');
    await put('staff_chat_retention_months', String(m));
  }
  if (b.retention_delete !== undefined) await put('staff_chat_retention_delete', truthy(b.retention_delete) ? 'true' : 'false');
  return { ok: true };
}));

module.exports = router;
