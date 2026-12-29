'use strict';

const { deputyWhere } = require('../lib/deputies'); // bughunt2-1124 roles
const express = require('express');
const router  = express.Router();
const path    = require('path');
const fs      = require('fs');
const multer  = require('multer');
const { verifyUpload } = require('../lib/upload-guard');
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth'); // one role rule: ROLE_SATISFIES in src/middleware/auth.js

const MGR_ROLES = ['manager', 'deputy_manager', 'admin'];
const managerOnly = (req, res, next) => {
  if (!req.user || !hasRole(req.user, MGR_ROLES))
    return res.status(403).json({ error: 'Manager only' });
  next();
};

// ── Lazy self-heal schema ────────────────────────────────────────────────────
// Mirrors messages.js's ensureArchiveSchema()/ensureBroadcastReadsSchema()
// convention: idempotent, runs with `ladn` already on the search_path (this
// route file is mounted inside the pool whose search_path resolves bare table
// names to ladn — see src/db/pool.js), so table names here are UNqualified.
// The migration (migrations/2026-11-11-b583-noticeboard.sql) mirrors this
// same DDL, qualified as ladn.<table>, for environments that apply it up
// front rather than relying on the self-heal.
let _schemaReady = false;
async function ensureSchema(db) {
  if (_schemaReady) return true;
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS staff_noticeboard_posts (
        id               serial PRIMARY KEY,
        author_staff_id  integer NOT NULL REFERENCES staff(id),
        title            text NOT NULL,
        body             text NOT NULL,
        pinned_at        timestamptz,
        pinned_by        integer REFERENCES staff(id),
        attachment_path  text,
        attachment_mime  text,
        created_at       timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS staff_noticeboard_recipients (
        post_id   integer NOT NULL REFERENCES staff_noticeboard_posts(id) ON DELETE CASCADE,
        staff_id  integer NOT NULL REFERENCES staff(id),
        PRIMARY KEY (post_id, staff_id)
      );
      CREATE TABLE IF NOT EXISTS staff_noticeboard_reads (
        post_id   integer NOT NULL REFERENCES staff_noticeboard_posts(id) ON DELETE CASCADE,
        staff_id  integer NOT NULL REFERENCES staff(id),
        read_at   timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (post_id, staff_id)
      );
      CREATE INDEX IF NOT EXISTS staff_noticeboard_posts_pinned_idx
        ON staff_noticeboard_posts ((pinned_at IS NULL), pinned_at DESC, created_at DESC);
      CREATE INDEX IF NOT EXISTS staff_noticeboard_recipients_staff_idx
        ON staff_noticeboard_recipients (staff_id);
      CREATE INDEX IF NOT EXISTS staff_noticeboard_reads_staff_idx
        ON staff_noticeboard_reads (staff_id);
    `);
    _schemaReady = true;
    return true;
  } catch (e) { console.error('[staff-noticeboard] ensureSchema:', e.message); return false; }
}

// ── Upload config (own multer — not shared with messages.js) ───────────────
const NB_UPLOAD_BASE = process.env.DATA_DIR
  ? path.join(process.env.DATA_DIR, 'noticeboard')
  : path.join(__dirname, '../../data/ladn/uploads/noticeboard');

const ATTACH_EXT = {
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
};
const IMG_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };

// The post doesn't have an id yet at upload time (the id only exists once the
// INSERT in POST / below has run) — write to a holding dir first, then move
// the file into data/<postId>/ once the id is known (mirrors the
// write-to-tmp-then-move-once-you-have-the-id trick messages.js's upload
// destination() falls back to via `req.params.id || 'tmp'` when there's no
// :id in the route yet).
const nbStorage = multer.diskStorage({
  destination(req, file, cb) {
    const dir = path.join(NB_UPLOAD_BASE, 'tmp');
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(req, file, cb) {
    // sec-20261026 convention (messages.js): extension comes from the
    // (filtered) mimetype, never the client's filename.
    const ext = Object.assign({}, IMG_EXT, ATTACH_EXT)[file.mimetype] || '.bin';
    cb(null, `attach_${Date.now()}${ext}`);
  },
});
const nbUpload = multer({
  storage: nbStorage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter(req, file, cb) {
    cb(null, /^image\/(jpeg|png|webp|gif)$/.test(file.mimetype) || !!ATTACH_EXT[file.mimetype]);
  },
});
function _cleanupUpload(req) {
  if (req.file && req.file.path) { try { fs.unlinkSync(req.file.path); } catch (_) { /* already gone */ } }
}

router.use(authenticate);
// Staff-only feature — same convention as messages.js.
router.use((req, res, next) => {
  if (req.user && req.user.role === 'parent') return res.status(403).json({ error: 'Staff only' });
  next();
});

// ── Audience resolution (mirrors staff-notices.js's audienceWhere) ─────────
// 'managers' | 'room_leaders' | 'room:<room name>'. 'all' (or no audience at
// all) is handled by the caller — it means "the createPost() default", not a
// query run here.
async function resolveAudience(db, audience) {
  if (audience === 'managers') {
    const { rows } = await db.query(
      `SELECT id FROM staff WHERE is_active=true AND COALESCE(is_demo,false)=false
         AND (role IN ('manager','admin') OR ${deputyWhere('staff')})`); // bughunt2-1124
    return rows.map(r => r.id);
  }
  if (audience === 'room_leaders') {
    const { rows } = await db.query(
      `SELECT id FROM staff WHERE is_active=true AND COALESCE(is_demo,false)=false
         AND role IN ('room_leader','manager','deputy_manager','admin')`);
    return rows.map(r => r.id);
  }
  if (String(audience || '').startsWith('room:')) {
    const roomName = String(audience).slice(5);
    const { rows } = await db.query(
      `SELECT s.id FROM staff s JOIN rooms r ON r.id = s.room_id
        WHERE s.is_active=true AND COALESCE(s.is_demo,false)=false AND r.name=$1`,
      [roomName]);
    return rows.map(r => r.id);
  }
  return null; // unrecognised — caller falls back to the default audience
}

// ── createPost() — the one entry point staff-notices.js's send route calls ──
// recipientStaffIds: explicit staff id array. If null/undefined, defaults to
// ALL active, non-demo staff (is_active=true AND role != 'parent' AND
// COALESCE(is_demo,false)=false) — the exact filter
// notification-dispatcher.js's 'all-staff' broadcast uses.
async function createPost(db, {
  title, body, authorStaffId, pinned = false,
  attachmentPath = null, attachmentMime = null, recipientStaffIds = null,
}) {
  await ensureSchema(db);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    void pinned;
    const now = new Date();
    const { rows: [post] } = await client.query(`
      INSERT INTO staff_noticeboard_posts
        (author_staff_id, title, body, pinned_at, pinned_by, attachment_path, attachment_mime)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [authorStaffId, title, body, now, now ? authorStaffId : null, attachmentPath, attachmentMime]);

    let ids = Array.isArray(recipientStaffIds)
      ? recipientStaffIds.map(Number).filter(Number.isInteger)
      : null;
    if (!ids) {
      const { rows } = await client.query(
        `SELECT id FROM staff WHERE is_active=true AND role != 'parent' AND COALESCE(is_demo,false)=false`);
      ids = rows.map(r => r.id);
    }
    for (const sid of ids) {
      await client.query(
        `INSERT INTO staff_noticeboard_recipients (post_id, staff_id) VALUES ($1,$2)
         ON CONFLICT (post_id, staff_id) DO NOTHING`,
        [post.id, sid]);
    }
    await client.query('COMMIT');
    return { ...post, recipient_count: ids.length };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

// ── POST / — create a post (manager/deputy/admin only) ─────────────────────
// multipart/form-data: title, body, pinned ('true'/'1'/'on' or boolean),
// optional audience ('all' | 'room_leaders' | 'managers' | 'room:<name>'),
// optional file field 'document'.
router.post('/', managerOnly, nbUpload.single('document'), verifyUpload('message_attachment'), async (req, res) => {
  const title = String((req.body && req.body.title) || '').trim();
  const body  = String((req.body && req.body.body) || '').trim();
  const pinned = /^(true|1|on)$/i.test(String((req.body && req.body.pinned) || ''));
  const audienceRaw = String((req.body && req.body.audience) || '').trim();
  if (!title || !body) {
    _cleanupUpload(req);
    return res.status(400).json({ error: 'title and body are required' });
  }
  try {
    const db = getPool();
    await ensureSchema(db);

    let recipientStaffIds = null;
    if (audienceRaw && audienceRaw !== 'all') {
      recipientStaffIds = await resolveAudience(db, audienceRaw);
      if (recipientStaffIds === null) {
        _cleanupUpload(req);
        return res.status(400).json({ error: `Unknown audience "${audienceRaw}"` });
      }
      if (!recipientStaffIds.length) {
        _cleanupUpload(req);
        return res.status(400).json({ error: `No staff match audience "${audienceRaw}"` });
      }
    }

    const post = await createPost(db, { title, body, authorStaffId: req.user.id, pinned, recipientStaffIds });

    // Now that the post id exists, move the upload out of the tmp holding dir
    // into its own id-keyed directory, and record the servable path.
    if (req.file) {
      const destDir = path.join(NB_UPLOAD_BASE, String(post.id));
      fs.mkdirSync(destDir, { recursive: true });
      const finalPath = path.join(destDir, req.file.filename);
      fs.renameSync(req.file.path, finalPath);
      const attachment_path = `/api/staff-noticeboard/${post.id}/attachment/${req.file.filename}`;
      await db.query(
        `UPDATE staff_noticeboard_posts SET attachment_path=$2, attachment_mime=$3 WHERE id=$1`,
        [post.id, attachment_path, req.file.mimetype]);
      post.attachment_path = attachment_path;
      post.attachment_mime = req.file.mimetype;
    }

    res.json({ post });
  } catch (e) {
    _cleanupUpload(req);
    res.status(500).json({ error: e.message });
  }
});

// ── GET / — the feed visible to the current staff member ───────────────────
// Posts where I'm a recipient, or that I authored. Pinned first, then newest.
// read_count/total_count are attached only for the author or a manager —
// everyone else just gets their own `read` flag.
router.get('/', async (req, res) => {
  try {
    const db = getPool();
    await ensureSchema(db);
    const me = req.user.id;
    const isManager = hasRole(req.user, MGR_ROLES);
    const { rows } = await db.query(`
      SELECT p.id, p.title, p.body, p.author_staff_id, p.pinned_at, p.pinned_by,
             p.attachment_path, p.attachment_mime, p.created_at,
             s.first_name || ' ' || s.last_name AS author_name,
             EXISTS(SELECT 1 FROM staff_noticeboard_reads r WHERE r.post_id=p.id AND r.staff_id=$1) AS read,
             (SELECT count(*) FROM staff_noticeboard_recipients rc WHERE rc.post_id=p.id) AS total_count,
             (SELECT count(*) FROM staff_noticeboard_reads rr WHERE rr.post_id=p.id) AS read_count
        FROM staff_noticeboard_posts p
        JOIN staff s ON s.id = p.author_staff_id
       WHERE p.id IN (
             SELECT post_id FROM staff_noticeboard_recipients WHERE staff_id=$1
             UNION
             SELECT id FROM staff_noticeboard_posts WHERE author_staff_id=$1
           )
       ORDER BY (p.pinned_at IS NULL), p.pinned_at DESC, p.created_at DESC
    `, [me]);
    const posts = rows.map(r => {
      const canSeeCounts = isManager || r.author_staff_id === me;
      const out = {
        id: r.id, title: r.title, body: r.body,
        author_staff_id: r.author_staff_id, author_name: r.author_name,
        pinned: !!r.pinned_at, pinned_at: r.pinned_at, pinned_by: r.pinned_by,
        attachment_path: r.attachment_path, attachment_mime: r.attachment_mime,
        created_at: r.created_at, read: !!r.read,
      };
      if (canSeeCounts) { out.read_count = Number(r.read_count); out.total_count = Number(r.total_count); }
      return out;
    });
    res.json({ posts });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /:id/read — I have read this (any recipient, own id only) ─────────
router.post('/:id/read', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      `SELECT 1 FROM staff_noticeboard_recipients WHERE post_id=$1 AND staff_id=$2
       UNION SELECT 1 FROM staff_noticeboard_posts WHERE id=$1 AND author_staff_id=$2`,
      [id, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    await db.query(
      `INSERT INTO staff_noticeboard_reads (post_id, staff_id) VALUES ($1,$2)
       ON CONFLICT (post_id, staff_id) DO NOTHING`,
      [id, req.user.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /:id/reads — the full per-person list (author or manager only) ─────
// "The poster sees who hasn't read it."
router.get('/:id/reads', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool();
    await ensureSchema(db);
    const { rows: postRows } = await db.query(`SELECT * FROM staff_noticeboard_posts WHERE id=$1`, [id]);
    if (!postRows.length) return res.status(404).json({ error: 'Not found' });
    const post = postRows[0];
    if (post.author_staff_id !== req.user.id && !hasRole(req.user, MGR_ROLES)) {
      return res.status(403).json({ error: 'Not allowed' });
    }
    const { rows } = await db.query(`
      SELECT rc.staff_id, s.first_name || ' ' || s.last_name AS name, rd.read_at
        FROM staff_noticeboard_recipients rc
        JOIN staff s ON s.id = rc.staff_id
        LEFT JOIN staff_noticeboard_reads rd ON rd.post_id = rc.post_id AND rd.staff_id = rc.staff_id
       WHERE rc.post_id = $1
       ORDER BY (rd.read_at IS NULL), rd.read_at, s.first_name, s.last_name
    `, [id]);
    res.json({
      recipients: rows.map(r => ({ staff_id: r.staff_id, name: r.name, read_at: r.read_at || null })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /:id/pin, /:id/unpin — manager/deputy/admin only ───────────────────
router.post('/:id/pin', managerOnly, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      `UPDATE staff_noticeboard_posts SET pinned_at=now(), pinned_by=$2 WHERE id=$1 RETURNING *`,
      [id, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ post: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/:id/unpin', managerOnly, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(
      `UPDATE staff_noticeboard_posts SET pinned_at=NULL, pinned_by=NULL WHERE id=$1 RETURNING *`,
      [id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ post: rows[0] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /:id/attachment/:filename — authed serve of a posted document ──────
// Gated: the author, a manager/deputy/admin, or a recorded recipient of this
// post. This sits behind the same router.use(authenticate) as everything else
// on this router — the Nest/Seed pages fetch it with Wren.authHeaders() and
// open the result as a blob (see noticeboard.html), rather than a bare
// <a href>, because a plain anchor click carries no Authorization header and
// this route (deliberately) does not add a second, signed-URL path into
// src/lib/media-url.js's path allowlist, which is out of scope for this build.
router.get('/:id/attachment/:filename', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Not found' });
  try {
    const db = getPool();
    await ensureSchema(db);
    const { rows } = await db.query(`SELECT * FROM staff_noticeboard_posts WHERE id=$1`, [id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const post = rows[0];
    const isManager = hasRole(req.user, MGR_ROLES);
    const isAuthor = post.author_staff_id === req.user.id;
    let isRecipient = false;
    if (!isManager && !isAuthor) {
      const { rows: rc } = await db.query(
        `SELECT 1 FROM staff_noticeboard_recipients WHERE post_id=$1 AND staff_id=$2`,
        [id, req.user.id]);
      isRecipient = rc.length > 0;
    }
    if (!isManager && !isAuthor && !isRecipient) return res.status(403).json({ error: 'Forbidden' });
    const name = path.basename(req.params.filename); // strip path traversal
    const full = path.join(NB_UPLOAD_BASE, String(id), name);
    if (!fs.existsSync(full)) return res.status(404).json({ error: 'Not found' });
    res.sendFile(full);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports.createPost = createPost;
module.exports.resolveAudience = resolveAudience; // b618 — the Wren Assistant's notice preview counts the same audience this route posts to
