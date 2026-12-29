'use strict';
// b607 (2026-11-20) — "Sent home": homework, choir/music practice tracks + lyrics,
// clubs & extracurriculars, things-to-do-at-home, spellings, reading, letters —
// anything a setting sends home with a child. One shared router, mounted at
// /api/sent-home. Portal-aware via req._portal:
//   admin / learning (Roost / Nest) → staff create, edit and manage clubs.
//   parents (Egg)                   → read-only, scoped to what the family's own
//                                      child(ren) can see (whole setting / their
//                                      room / a club they belong to).
//   hr                              → refused: no child data on the HR portal.
//
// Files follow the person-documents.js (b104/b321) multer pattern: tmp dir →
// rename to a per-item final dir. Media is served through a short-lived signed
// URL (src/lib/media-url.js, b491) rather than the raw path, because a plain
// <audio>/<a> tag cannot carry an Authorization header.

const express = require('express');
const router  = express.Router();
const path    = require('path');
const fs      = require('fs');
const multer  = require('multer');

const { getPool }  = require('../db/pool');
const authenticate = require('../middleware/auth');
const mediaUrl     = require('../lib/media-url');

const SCHEMA = () => process.env.PG_SCHEMA || 'ladn';
const STORE_BASE = process.env.SENT_HOME_BASE
  || path.join(__dirname, '../../data/sent-home');

const MAX_BYTES = 20 * 1024 * 1024; // 20MB — see NOTES: nginx's per-portal
// client_max_body_size (Roost 6MB / EY 16MB today — reference_nginx_body_limits_per_portal)
// is the REAL ceiling once this is behind nginx; raising it for choir videos is a
// deploy-time nginx change, not a code change, and is called out in NOTES rather
// than silently assumed here.
const ALLOWED_EXT = {
  '.pdf': 'application/pdf', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime',
  '.txt': 'text/plain',
};
const AUDIENCE_TYPES = ['setting', 'room', 'club'];
const DEFAULT_CATEGORIES = [
  { key: 'homework', label: 'Homework' },
  { key: 'music', label: 'Music lessons' },
  { key: 'choir', label: 'Choir' },
  { key: 'clubs', label: 'Clubs & extracurriculars' },
  { key: 'home_activities', label: 'Things to do at home' },
  { key: 'spellings', label: 'Spellings' },
  { key: 'reading', label: 'Reading' },
  { key: 'letters', label: 'Letters home / other' },
];

const storage = multer.diskStorage({
  destination(req, file, cb) {
    const dir = path.join(STORE_BASE, 'tmp');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    cb(null, dir);
  },
  filename(req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase() || '.bin';
    cb(null, `sh_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_BYTES },
  fileFilter(req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_EXT[ext]) return cb(null, true);
    cb(new Error(`Unsupported file type "${ext}". Accepted: ${Object.keys(ALLOWED_EXT).join(', ')}`));
  },
});

function portal(req) { return req._portal || 'learning'; }
function isStaffPortal(req) { return ['admin', 'learning'].includes(portal(req)); }
function isManager(req) { return ['manager', 'deputy_manager', 'admin'].includes(req.user && req.user.role); }

// Same pattern as person-documents.js parentChildIds(): trust the token's own
// child_ids/child_id first, fall back to a DB lookup by email for older tokens.
async function parentChildIds(req, db) {
  const ids = new Set();
  if (Array.isArray(req.user.child_ids)) req.user.child_ids.forEach(i => ids.add(Number(i)));
  if (req.user.child_id != null) ids.add(Number(req.user.child_id));
  if (ids.size) return [...ids];
  const email = (req.user.email || req.user.name || '').toLowerCase();
  if (email) {
    try {
      const { rows } = await db.query(
        `SELECT child_id FROM ${SCHEMA()}.parent_portal_access
         WHERE lower(email)=$1 AND is_active=true AND child_id IS NOT NULL`, [email]);
      rows.forEach(r => ids.add(Number(r.child_id)));
    } catch (_) {}
  }
  return [...ids];
}

// What a parent token's own child(ren) can see: their room(s) and the clubs
// they are (actively) a member of. Used to scope both the list and a single
// item's visibility check.
async function parentAudience(req, db) {
  const childIds = await parentChildIds(req, db);
  if (!childIds.length) return { childIds: [], roomIds: [], clubIds: [] };
  const { rows: kids } = await db.query(
    `SELECT id, room_id FROM ${SCHEMA()}.children WHERE id = ANY($1::int[])`, [childIds]);
  const roomIds = [...new Set(kids.map(k => k.room_id).filter(v => v != null))];
  const { rows: memberships } = await db.query(
    `SELECT DISTINCT club_id FROM ${SCHEMA()}.sent_home_club_members
     WHERE child_id = ANY($1::int[]) AND removed_at IS NULL`, [childIds]);
  return { childIds, roomIds, clubIds: memberships.map(m => m.club_id) };
}

function itemVisibleToAudience(item, aud) {
  if (item.audience_type === 'setting') return true;
  if (item.audience_type === 'room') return aud.roomIds.includes(item.audience_room_id);
  if (item.audience_type === 'club') return aud.clubIds.includes(item.audience_club_id);
  return false;
}

async function getCategories(db) {
  try {
    const { rows } = await db.query(
      `SELECT value FROM ${SCHEMA()}.settings WHERE key='sent_home_categories' LIMIT 1`);
    if (rows[0] && rows[0].value) {
      const parsed = JSON.parse(rows[0].value);
      if (Array.isArray(parsed) && parsed.length) return parsed;
    }
  } catch (_) {}
  return DEFAULT_CATEGORIES;
}

function pubItem(r) {
  return {
    id: r.id, category: r.category, title: r.title, description: r.description,
    audience_type: r.audience_type, audience_room_id: r.audience_room_id,
    audience_club_id: r.audience_club_id, room_name: r.room_name || null,
    club_name: r.club_name || null,
    due_date: r.due_date, visible_from: r.visible_from,
    is_future: !!(r.visible_from && new Date(r.visible_from) > new Date()),
    file_count: r.file_count != null ? Number(r.file_count) : undefined,
    created_by: r.created_by, created_at: r.created_at, updated_at: r.updated_at,
  };
}

function pubFile(r, req) {
  const base = {
    id: r.id, kind: r.kind, filename: r.filename, mime: r.mime,
    size_bytes: r.size_bytes != null ? Number(r.size_bytes) : null,
    sort_order: r.sort_order,
  };
  if (r.kind === 'link') return { ...base, external_url: r.external_url };
  if (r.kind === 'lyrics') return { ...base, text_content: r.text_content };
  // kind === 'file' — mint a signed URL rather than a plain path (b491 pattern).
  // uid=0 for a parent token, same convention as every other parent-facing signer.
  const rawPath = `/api/sent-home/${r.item_id}/files/${r.id}`;
  return { ...base, file_url: mediaUrl.sign(rawPath, { uid: req.user.id || 0, portal: portal(req) }) };
}

router.use((req, res, next) => {
  if (portal(req) === 'hr') return res.status(403).json({ error: 'Not available on the HR portal' });
  next();
});

// ── Categories (admin-editable list) ─────────────────────────────────────────
router.get('/categories', authenticate, async (req, res) => {
  try { res.json(await getCategories(getPool())); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/categories', authenticate, async (req, res) => {
  if (!isStaffPortal(req) || !isManager(req)) return res.status(403).json({ error: 'Manager access required' });
  const cats = (req.body || {}).categories;
  if (!Array.isArray(cats) || !cats.length) return res.status(400).json({ error: 'categories (non-empty array) required' });
  const clean = cats
    .map(c => ({ key: String((c || {}).key || '').trim(), label: String((c || {}).label || '').trim() }))
    .filter(c => c.key && c.label);
  if (!clean.length) return res.status(400).json({ error: 'Every category needs a key and a label' });
  try {
    await getPool().query(
      `INSERT INTO ${SCHEMA()}.settings(key, value, updated_by, updated_at)
       VALUES ('sent_home_categories', $1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=now()`,
      [JSON.stringify(clean), req.user.id || null]);
    res.json(clean);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Clubs ─────────────────────────────────────────────────────────────────────
router.get('/clubs', authenticate, async (req, res) => {
  if (!isStaffPortal(req)) return res.status(403).json({ error: 'Staff access required' });
  try {
    const { rows } = await getPool().query(`
      SELECT c.*, (SELECT count(*)::int FROM ${SCHEMA()}.sent_home_club_members m
                   WHERE m.club_id=c.id AND m.removed_at IS NULL) AS member_count
      FROM ${SCHEMA()}.sent_home_clubs c WHERE c.is_active=true ORDER BY c.name`);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/clubs', authenticate, async (req, res) => {
  if (!isStaffPortal(req)) return res.status(403).json({ error: 'Staff access required' });
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    const { rows: [row] } = await getPool().query(
      `INSERT INTO ${SCHEMA()}.sent_home_clubs (name, description, created_by)
       VALUES ($1,$2,$3) RETURNING *`,
      [name, (req.body.description || '').trim() || null, req.user.id]);
    res.status(201).json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.patch('/clubs/:id', authenticate, async (req, res) => {
  if (!isStaffPortal(req)) return res.status(403).json({ error: 'Staff access required' });
  const sets = [], vals = [];
  if (req.body.name != null) { vals.push(String(req.body.name).trim()); sets.push(`name=$${vals.length}`); }
  if (req.body.description != null) { vals.push(String(req.body.description).trim() || null); sets.push(`description=$${vals.length}`); }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  vals.push(req.params.id);
  try {
    const { rows: [row] } = await getPool().query(
      `UPDATE ${SCHEMA()}.sent_home_clubs SET ${sets.join(', ')} WHERE id=$${vals.length} AND is_active=true RETURNING *`, vals);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/clubs/:id', authenticate, async (req, res) => {
  if (!isStaffPortal(req) || !isManager(req)) return res.status(403).json({ error: 'Manager access required' });
  try {
    const { rows: [row] } = await getPool().query(
      `UPDATE ${SCHEMA()}.sent_home_clubs SET is_active=false WHERE id=$1 RETURNING id`, [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/clubs/:id/members', authenticate, async (req, res) => {
  if (!isStaffPortal(req)) return res.status(403).json({ error: 'Staff access required' });
  try {
    const { rows } = await getPool().query(`
      SELECT m.id AS membership_id, c.id AS child_id,
             COALESCE(c.preferred_name, c.first_name) AS display_name, c.last_name, r.name AS room_name
      FROM ${SCHEMA()}.sent_home_club_members m
      JOIN ${SCHEMA()}.children c ON c.id = m.child_id
      LEFT JOIN ${SCHEMA()}.rooms r ON r.id = c.room_id
      WHERE m.club_id=$1 AND m.removed_at IS NULL
      ORDER BY display_name`, [req.params.id]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/clubs/:id/members', authenticate, async (req, res) => {
  if (!isStaffPortal(req)) return res.status(403).json({ error: 'Staff access required' });
  const childId = parseInt(req.body.child_id, 10);
  if (!Number.isInteger(childId)) return res.status(400).json({ error: 'child_id required' });
  try {
    const { rows: [row] } = await getPool().query(
      `INSERT INTO ${SCHEMA()}.sent_home_club_members (club_id, child_id, added_by)
       VALUES ($1,$2,$3) RETURNING *`,
      [req.params.id, childId, req.user.id]);
    res.status(201).json(row);
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Already a member' });
    res.status(500).json({ error: e.message });
  }
});

router.delete('/clubs/:id/members/:childId', authenticate, async (req, res) => {
  if (!isStaffPortal(req)) return res.status(403).json({ error: 'Staff access required' });
  try {
    const { rows: [row] } = await getPool().query(
      `UPDATE ${SCHEMA()}.sent_home_club_members
       SET removed_at=now(), removed_by=$3
       WHERE club_id=$1 AND child_id=$2 AND removed_at IS NULL RETURNING id`,
      [req.params.id, req.params.childId, req.user.id]);
    if (!row) return res.status(404).json({ error: 'Not a current member' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Items — list ──────────────────────────────────────────────────────────────
router.get('/', authenticate, async (req, res) => {
  try {
    const db = getPool();
    if (portal(req) === 'parents') {
      const aud = await parentAudience(req, db);
      const { rows } = await db.query(`
        SELECT shi.*, r.name AS room_name, c.name AS club_name
        FROM ${SCHEMA()}.sent_home_items shi
        LEFT JOIN ${SCHEMA()}.rooms r ON r.id = shi.audience_room_id
        LEFT JOIN ${SCHEMA()}.sent_home_clubs c ON c.id = shi.audience_club_id
        WHERE shi.is_active = true
          AND (shi.visible_from IS NULL OR shi.visible_from <= CURRENT_DATE)
          AND (shi.audience_type = 'setting'
               OR (shi.audience_type = 'room' AND shi.audience_room_id = ANY($1::int[]))
               OR (shi.audience_type = 'club' AND shi.audience_club_id = ANY($2::int[])))
        ORDER BY shi.created_at DESC`,
        [aud.roomIds, aud.clubIds]);
      return res.json(rows.map(pubItem));
    }

    if (!isStaffPortal(req)) return res.status(403).json({ error: 'Forbidden' });
    const where = ['shi.is_active = true']; const vals = [];
    if (req.query.category) { vals.push(req.query.category); where.push(`shi.category = $${vals.length}`); }
    if (req.query.audience_type && AUDIENCE_TYPES.includes(req.query.audience_type)) {
      vals.push(req.query.audience_type); where.push(`shi.audience_type = $${vals.length}`);
    }
    const { rows } = await db.query(`
      SELECT shi.*, r.name AS room_name, c.name AS club_name,
        (SELECT count(*)::int FROM ${SCHEMA()}.sent_home_files f WHERE f.item_id = shi.id) AS file_count
      FROM ${SCHEMA()}.sent_home_items shi
      LEFT JOIN ${SCHEMA()}.rooms r ON r.id = shi.audience_room_id
      LEFT JOIN ${SCHEMA()}.sent_home_clubs c ON c.id = shi.audience_club_id
      WHERE ${where.join(' AND ')}
      ORDER BY shi.created_at DESC`, vals);
    res.json(rows.map(pubItem));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── One item + its files ──────────────────────────────────────────────────────
router.get('/:id', authenticate, async (req, res) => {
  if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Not found' });
  try {
    const db = getPool();
    const { rows: [item] } = await db.query(`
      SELECT shi.*, r.name AS room_name, c.name AS club_name
      FROM ${SCHEMA()}.sent_home_items shi
      LEFT JOIN ${SCHEMA()}.rooms r ON r.id = shi.audience_room_id
      LEFT JOIN ${SCHEMA()}.sent_home_clubs c ON c.id = shi.audience_club_id
      WHERE shi.id=$1 AND shi.is_active=true`, [req.params.id]);
    if (!item) return res.status(404).json({ error: 'Not found' });

    if (portal(req) === 'parents') {
      const aud = await parentAudience(req, db);
      if (item.visible_from && new Date(item.visible_from) > new Date()) return res.status(403).json({ error: 'Forbidden' });
      if (!itemVisibleToAudience(item, aud)) return res.status(403).json({ error: 'Forbidden' });
    } else if (!isStaffPortal(req)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const { rows: files } = await db.query(
      `SELECT * FROM ${SCHEMA()}.sent_home_files WHERE item_id=$1 ORDER BY sort_order, id`, [req.params.id]);
    res.json({ ...pubItem(item), files: files.map(f => pubFile(f, req)) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Create ────────────────────────────────────────────────────────────────────
router.post('/', authenticate, (req, res) => {
  if (!isStaffPortal(req)) return res.status(403).json({ error: 'Staff access required' });
  upload.array('files', 10)(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    const cleanup = () => (req.files || []).forEach(f => { try { fs.unlinkSync(f.path); } catch (_) {} });
    try {
      const db = getPool();
      const title = String(req.body.title || '').trim();
      if (!title) { cleanup(); return res.status(400).json({ error: 'title required' }); }
      const categories = await getCategories(db);
      let category = String(req.body.category || 'other');
      if (!categories.some(c => c.key === category)) category = categories[0] ? categories[0].key : 'other';
      let audienceType = String(req.body.audience_type || 'setting');
      if (!AUDIENCE_TYPES.includes(audienceType)) audienceType = 'setting';
      let roomId = audienceType === 'room' ? parseInt(req.body.audience_room_id, 10) : null;
      let clubId = audienceType === 'club' ? parseInt(req.body.audience_club_id, 10) : null;
      if (audienceType === 'room' && !Number.isInteger(roomId)) { cleanup(); return res.status(400).json({ error: 'audience_room_id required for a room audience' }); }
      if (audienceType === 'club' && !Number.isInteger(clubId)) { cleanup(); return res.status(400).json({ error: 'audience_club_id required for a club audience' }); }

      let links = [];
      if (req.body.links) {
        try { links = JSON.parse(req.body.links); if (!Array.isArray(links)) links = []; } catch (_) { links = []; }
      }
      const lyricsText = (req.body.lyrics_text || '').trim();

      const { rows: [item] } = await db.query(`
        INSERT INTO ${SCHEMA()}.sent_home_items
          (category, title, description, audience_type, audience_room_id, audience_club_id,
           due_date, visible_from, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [category, title, (req.body.description || '').trim() || null, audienceType, roomId, clubId,
         req.body.due_date || null, req.body.visible_from || null, req.user.id]);

      const finalDir = path.join(STORE_BASE, String(item.id));
      fs.mkdirSync(finalDir, { recursive: true });
      let order = 0;
      for (const file of (req.files || [])) {
        const finalPath = path.join(finalDir, path.basename(file.path));
        fs.renameSync(file.path, finalPath);
        const ext = path.extname(file.originalname).toLowerCase();
        await db.query(
          `INSERT INTO ${SCHEMA()}.sent_home_files (item_id, kind, filename, stored_path, mime, size_bytes, sort_order)
           VALUES ($1,'file',$2,$3,$4,$5,$6)`,
          [item.id, file.originalname, finalPath, ALLOWED_EXT[ext] || file.mimetype, file.size, order++]);
      }
      for (const link of links) {
        const url = String((link || {}).url || '').trim();
        // review b607-b610: http(s) only — a javascript:/data: URL here would run
        // on the parents origin the moment a family taps the link.
        if (!url || !/^https?:\/\//i.test(url)) continue;
        await db.query(
          `INSERT INTO ${SCHEMA()}.sent_home_files (item_id, kind, filename, external_url, sort_order)
           VALUES ($1,'link',$2,$3,$4)`,
          [item.id, String((link || {}).label || url).trim(), url, order++]);
      }
      if (lyricsText) {
        await db.query(
          `INSERT INTO ${SCHEMA()}.sent_home_files (item_id, kind, filename, text_content, sort_order)
           VALUES ($1,'lyrics','Lyrics',$2,$3)`,
          [item.id, lyricsText, order++]);
      }

      const { rows: files } = await db.query(
        `SELECT * FROM ${SCHEMA()}.sent_home_files WHERE item_id=$1 ORDER BY sort_order, id`, [item.id]);
      res.status(201).json({ ...pubItem(item), files: files.map(f => pubFile(f, req)) });
    } catch (e) {
      cleanup();
      res.status(500).json({ error: e.message });
    }
  });
});

// ── Add files to an existing item ─────────────────────────────────────────────
router.post('/:id/files', authenticate, (req, res) => {
  if (!isStaffPortal(req)) return res.status(403).json({ error: 'Staff access required' });
  upload.array('files', 10)(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    const cleanup = () => (req.files || []).forEach(f => { try { fs.unlinkSync(f.path); } catch (_) {} });
    try {
      const db = getPool();
      const { rows: [item] } = await db.query(
        `SELECT id FROM ${SCHEMA()}.sent_home_items WHERE id=$1 AND is_active=true`, [req.params.id]);
      if (!item) { cleanup(); return res.status(404).json({ error: 'Not found' }); }
      if (!req.files || !req.files.length) return res.status(400).json({ error: 'files required' });
      const { rows: [{ max_order }] } = await db.query(
        `SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM ${SCHEMA()}.sent_home_files WHERE item_id=$1`, [item.id]);
      const finalDir = path.join(STORE_BASE, String(item.id));
      fs.mkdirSync(finalDir, { recursive: true });
      let order = Number(max_order) + 1;
      const out = [];
      for (const file of req.files) {
        const finalPath = path.join(finalDir, path.basename(file.path));
        fs.renameSync(file.path, finalPath);
        const ext = path.extname(file.originalname).toLowerCase();
        const { rows: [row] } = await db.query(
          `INSERT INTO ${SCHEMA()}.sent_home_files (item_id, kind, filename, stored_path, mime, size_bytes, sort_order)
           VALUES ($1,'file',$2,$3,$4,$5,$6) RETURNING *`,
          [item.id, file.originalname, finalPath, ALLOWED_EXT[ext] || file.mimetype, file.size, order++]);
        out.push(pubFile(row, req));
      }
      res.status(201).json(out);
    } catch (e) {
      cleanup();
      res.status(500).json({ error: e.message });
    }
  });
});

router.delete('/:id/files/:fileId', authenticate, async (req, res) => {
  if (!isStaffPortal(req)) return res.status(403).json({ error: 'Staff access required' });
  try {
    const db = getPool();
    const { rows: [file] } = await db.query(
      `SELECT * FROM ${SCHEMA()}.sent_home_files WHERE id=$1 AND item_id=$2`, [req.params.fileId, req.params.id]);
    if (!file) return res.status(404).json({ error: 'Not found' });
    await db.query(`DELETE FROM ${SCHEMA()}.sent_home_files WHERE id=$1`, [file.id]);
    if (file.stored_path) { try { fs.unlinkSync(file.stored_path); } catch (_) {} }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Stream a file — signed-URL gate, not a Bearer token (b491 pattern) ────────
router.get('/:id/files/:fileId', async (req, res) => {
  const v = mediaUrl.verify(req);
  if (!v.ok) return res.status(403).json({ error: 'Link expired or invalid — reopen the item to get a fresh link.' });
  try {
    const db = getPool();
    const { rows: [file] } = await db.query(
      `SELECT * FROM ${SCHEMA()}.sent_home_files WHERE id=$1 AND item_id=$2 AND kind='file'`,
      [req.params.fileId, req.params.id]);
    if (!file || !file.stored_path || !fs.existsSync(file.stored_path)) return res.status(404).json({ error: 'File not on disk' });
    if (file.mime) res.setHeader('Content-Type', file.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const dl = String(req.query.download || '') === '1';
    res.setHeader('Content-Disposition', `${dl ? 'attachment' : 'inline'}; filename="${(file.filename || 'file').replace(/["\\]/g, '')}"`);
    fs.createReadStream(file.stored_path).pipe(res);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Edit / delete an item ─────────────────────────────────────────────────────
router.patch('/:id', authenticate, async (req, res) => {
  if (!isStaffPortal(req)) return res.status(403).json({ error: 'Staff access required' });
  try {
    const db = getPool();
    const categories = await getCategories(db);
    const sets = [], vals = [];
    const set = (col, val) => { vals.push(val); sets.push(`${col}=$${vals.length}`); };
    if (req.body.title != null) set('title', String(req.body.title).trim());
    if (req.body.description != null) set('description', String(req.body.description).trim() || null);
    if (req.body.category != null && categories.some(c => c.key === req.body.category)) set('category', req.body.category);
    if (req.body.due_date !== undefined) set('due_date', req.body.due_date || null);
    if (req.body.visible_from !== undefined) set('visible_from', req.body.visible_from || null);
    if (req.body.audience_type != null && AUDIENCE_TYPES.includes(req.body.audience_type)) {
      set('audience_type', req.body.audience_type);
      set('audience_room_id', req.body.audience_type === 'room' ? (parseInt(req.body.audience_room_id, 10) || null) : null);
      set('audience_club_id', req.body.audience_type === 'club' ? (parseInt(req.body.audience_club_id, 10) || null) : null);
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    sets.push('updated_at = now()');
    vals.push(req.params.id);
    const { rows: [row] } = await db.query(
      `UPDATE ${SCHEMA()}.sent_home_items SET ${sets.join(', ')} WHERE id=$${vals.length} AND is_active=true RETURNING *`, vals);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json(pubItem(row));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', authenticate, async (req, res) => {
  if (!isStaffPortal(req) || !isManager(req)) return res.status(403).json({ error: 'Manager access required' });
  try {
    const { rows: [row] } = await getPool().query(
      `UPDATE ${SCHEMA()}.sent_home_items SET is_active=false, updated_at=now() WHERE id=$1 RETURNING id`, [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/tell-families', authenticate, async (req, res) => {
  if (!isStaffPortal(req) || !isManager(req)) return res.status(403).json({ error: 'Manager access required' });
  try {
    const db = getPool();
    const { rows: [item] } = await db.query(
      `SELECT * FROM ${SCHEMA()}.sent_home_items WHERE id=$1 AND is_active=true`, [req.params.id]);
    if (!item) return res.status(404).json({ error: 'Not found' });
    const categories = await getCategories(db);
    const catLabel = (categories.find(c => c.key === item.category) || {}).label || item.category;
    const lines = [
      `<p><strong>${escapeHtml(catLabel)}: ${escapeHtml(item.title)}</strong></p>`,
      item.description ? `<p>${escapeHtml(item.description)}</p>` : '',
      item.due_date ? `<p>Due: ${new Date(item.due_date).toLocaleDateString('en-GB')}</p>` : '',
      `<p>See the Resources section of the app for the full details and any files.</p>`,
    ].filter(Boolean).join('\n');
    const { rows: [nl] } = await db.query(`
      INSERT INTO ${SCHEMA()}.newsletters (title, subject, html_content, status)
      VALUES ($1,$2,$3,'draft') RETURNING id`,
      [`Sent home: ${item.title}`, `Sent home: ${item.title}`, lines]);
    res.json({ ok: true, newsletter_id: nl.id, draft_only: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

module.exports = router;
