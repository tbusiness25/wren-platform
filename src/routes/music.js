'use strict';
/**
 * music.js — b575 (2026-11-10), mounted at /api/music.
 *
 * "Music on Nest": a small, growing music library (Christmas playlist first) that
 * plays offline on the room tablets, with Bluetooth-speaker/lock-screen controls
 * via the Media Session API. Roost (managers) upload and manage; Nest (staff on
 * the EY tablets) play. Staff only — never the parents' app, never HR/Seed.
 *
 * Track bytes are served from THIS router (GET /track/:id), not express.static,
 * because the file must never be reachable without a short-lived signature — same
 * boundary as /uploads/child-photos and /uploads/staff-photos (src/lib/media-url.js,
 * b491). An <audio src> cannot carry an Authorization header, so that route carries
 * NO authenticate() — the signature is the only proof, exactly like those two.
 * Everything else here is a normal Bearer-authenticated JSON API.
 *
 * The already-global `/api` device gate in server-unified.js (DEVICE_ENFORCE +
 * settings.device_enforce_ey) covers every route in this file including /track/:id
 * (it reads the token from the header OR the `?dev=` query fallback — see
 * reference_device_gate_headerless_requests) — nothing extra is needed here for that.
 *
 * b599 (2026-11-16/17) — "Nest Listen": grew this one library to cover LibriVox
 * stories, our own spoken/sung rhymes and staff-reviewed AI-generated songs
 * alongside the original uploaded playlists. Added here: kind/licence/source/
 * attribution/age_band/tags columns, a ?kind= filter on /playlists and /tracks,
 * a review_status gate (a generated_song only reaches Nest once a manager
 * approves it in Roost), and GET /licences. The story-generation and Yoto
 * pieces are new files — src/routes/listen.js and src/routes/yoto.js — kept out
 * of this one so the "staff only" music boundary above stays simple to read.
 */

const express = require('express');
const router  = express.Router();
const path    = require('path');
const fs      = require('fs');
const multer  = require('multer');

const { getPool }    = require('../db/pool');
const authenticate   = require('../middleware/auth');
const { hasRole }    = require('../middleware/auth');
const { verifyUpload } = require('../lib/upload-guard');
const mediaUrl        = require('../lib/media-url');

const SCHEMA = () => process.env.PG_SCHEMA || 'ladn';
const MUSIC_DIR = '/app/uploads/music';
const MAX_BYTES = 25 * 1024 * 1024; // the brief's cap
const EXT_MIME = { mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', webm: 'audio/webm' };

// Staff only — never the parents' app, never HR/Seed.
router.use((req, res, next) => {
  if (req._portal === 'learning' || req._portal === 'admin') return next();
  return res.status(403).json({ error: 'forbidden_portal', message: 'Music is on Nest (staff) and Roost (managers) only.' });
});

function isManager(req) { return hasRole(req.user, 'manager'); }

// ── GET /track/:id — the audio bytes, signature-authorised, no bearer needed ──
// Mirrors /uploads/child-photos and /uploads/staff-photos in server-unified.js:
// the request carries NO Authorization header (an <audio src> can't send one),
// so a media-url.js signature minted by GET / or GET /playlists below is the
// only proof. Deliberately registered before router.use(authenticate) is even
// reached — this route never requires a Bearer token.
router.get('/track/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(404).json({ error: 'not_found' });
  const check = mediaUrl.verify(req);
  if (!check.ok) {
    return res.status(check.reason === 'missing_params' ? 401 : 403)
      .json({ error: check.reason === 'missing_params' ? 'Unauthorised' : 'invalid_or_expired_media_url' });
  }
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT filename, mime, title, source_path FROM ${SCHEMA()}.music_tracks WHERE id=$1 AND active=true`, [id]);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    // b616: audiobook/parent-music tracks are served in place from the read-only audiobook store.
    let filePath = path.join(MUSIC_DIR, rows[0].filename);
    if (rows[0].source_path) {
      const root = require('./listen').AUDIOBOOK_ROOT;
      filePath = path.resolve(root, rows[0].source_path);
      if (!filePath.startsWith(path.resolve(root) + path.sep)) return res.status(404).json({ error: 'not_found' });
    }
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'not_found' });
    res.setHeader('Content-Type', rows[0].mime || 'audio/mpeg');
    res.setHeader('Cache-Control', 'private, max-age=86400'); // the signature already expires in ≤10 min
    res.sendFile(filePath); // honours Range requests (seeking) via the `send` library underneath
  } catch (e) {
    console.error('[music] track serve failed:', e.message);
    res.status(500).json({ error: 'track_failed' });
  }
});

router.use(authenticate);

// Every track path this request's identity is allowed to fetch, signed for ≤10 min.
function signTrack(req, id) {
  const uid = req.user.role === 'parent' ? 0 : req.user.id; // never reached — parents are refused above; kept for shape parity with media-url.js's own convention
  return mediaUrl.sign(`/api/music/track/${id}`, { uid, portal: req._portal });
}

// b599 — split a comma list of kinds from the query string, or null for "any kind".
function kindFilter(req) {
  const raw = String(req.query.kind || '').trim();
  if (!raw) return null;
  return raw.split(',').map((k) => k.trim()).filter(Boolean);
}

// ── GET /playlists — one row per playlist, for the Nest "playlists" screen ────
// b599: ?kind=song,rhyme (etc) narrows to the Listen tab's own kinds. Nest
// (non-manager / no all=1) never sees a review_status other than 'approved' —
// a generated_song is only on Nest once a manager has reviewed it in Roost.
router.get('/playlists', async (req, res) => {
  try {
    const db = getPool();
    const all = req._portal === 'admin' && req.query.all === '1' && isManager(req);
    const kinds = kindFilter(req);
    const params = [!all];
    let sql = `SELECT playlist, count(*)::int AS track_count, COALESCE(sum(bytes),0)::bigint AS bytes
         FROM ${SCHEMA()}.music_tracks
        WHERE ($1 = false OR active = true)`;
    if (!all) sql += ` AND review_status = 'approved'`;
    if (kinds) { params.push(kinds); sql += ` AND kind = ANY($${params.length})`; }
    sql += ` GROUP BY playlist ORDER BY min(sort_order), playlist`;
    const { rows } = await db.query(sql, params);
    res.json(rows);
  } catch (e) {
    console.error('[music] playlists failed:', e.message);
    res.status(500).json({ error: 'playlists_failed' });
  }
});

// ── GET /tracks?playlist=X — the tracks in one playlist, with signed URLs ─────
router.get('/tracks', async (req, res) => {
  try {
    const playlist = String(req.query.playlist || '').trim();
    if (!playlist) return res.status(400).json({ error: 'playlist_required' });
    const db = getPool();
    const all = req._portal === 'admin' && req.query.all === '1' && isManager(req);
    const kinds = kindFilter(req);
    const params = [playlist, !all];
    let sql = `SELECT id, playlist, title, artist, mime, bytes, duration_s, sort_order, active, created_at,
                      kind, source, licence, attribution, age_band, tags, review_status
         FROM ${SCHEMA()}.music_tracks
        WHERE playlist=$1 AND ($2 = false OR active = true)`;
    if (!all) sql += ` AND review_status = 'approved'`;
    if (kinds) { params.push(kinds); sql += ` AND kind = ANY($${params.length})`; }
    sql += ` ORDER BY sort_order, id`;
    const { rows } = await db.query(sql, params);
    res.json(rows.map((t) => ({ ...t, url: signTrack(req, t.id) })));
  } catch (e) {
    console.error('[music] tracks failed:', e.message);
    res.status(500).json({ error: 'tracks_failed' });
  }
});

// ── GET /licences — Roost's Licences screen: every distinct licence in use,
// with a track count and the PPL/PRS reminder (b599 #7). Managers only — the
// same boundary as the rest of Roost Music. ──────────────────────────────────
router.get('/licences', async (req, res) => {
  if (!isManager(req)) return res.status(403).json({ error: 'Manager access required' });
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT COALESCE(licence, 'not set') AS licence, source, count(*)::int AS track_count
         FROM ${SCHEMA()}.music_tracks
        GROUP BY COALESCE(licence, 'not set'), source
        ORDER BY licence, source`);
    res.json({
      licences: rows,
      notice: 'Playing recorded commercial music (the radio, a CD, a streamed playlist of chart or ' +
        'label-owned songs) to children at the nursery needs TheMusicLicence from PPL/PRS — about ' +
        '£119 + VAT a year for a nursery this size. Public-domain recordings (LibriVox), our own ' +
        'recordings (Kokoro/ACE-Step) and anything Yoto streams under your own Yoto account do not ' +
        'need it, but a staff-uploaded commercial song does.',
    });
  } catch (e) {
    console.error('[music] licences failed:', e.message);
    res.status(500).json({ error: 'licences_failed' });
  }
});

// ── Upload (Roost, managers only) ──────────────────────────────────────────────
const _storage = multer.diskStorage({
  destination(req, file, cb) { fs.mkdirSync(MUSIC_DIR, { recursive: true }); cb(null, MUSIC_DIR); },
  filename(req, file, cb) {
    // b575c (2026-11-12) — the extension used to come straight off the client's
    // originalname, which multer's own fileFilter doesn't fully constrain (it
    // also accepts by mimetype alone). Pin the stored extension to the SAME
    // EXT_MIME allow-list that decides the served Content-Type, never the raw
    // upload, so a crafted originalname can't land an unexpected extension on disk.
    const raw = path.extname(file.originalname).toLowerCase().replace('.', '');
    const ext = EXT_MIME[raw] ? raw : 'mp3';
    cb(null, `music_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`);
  },
});
const _upload = multer({
  storage: _storage,
  limits: { fileSize: MAX_BYTES },
  fileFilter(req, file, cb) { cb(null, /^audio\//.test(file.mimetype) || /\.(mp3|m4a|mp4|wav|ogg|oga|webm)$/i.test(file.originalname)); },
});

// b575b (2026-11-12) — manager check moved BEFORE multer even runs, so a
// non-manager's request never gets as far as writing a file to disk. Also
// catches multer's own errors (e.g. LIMIT_FILE_SIZE) here as JSON — left to
// Express's default handler, a 413 came back as an HTML page, which is why
// Roost's upload failure toast used to show nothing on an oversized file.
function requireManager(req, res, next) {
  if (!isManager(req)) return res.status(403).json({ error: 'Manager access required' });
  next();
}
router.post('/upload', requireManager, (req, res, next) => {
  _upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File too large — the limit is 25MB' });
    console.error('[music] upload (multer) failed:', err.message);
    return res.status(400).json({ error: 'upload_failed' });
  });
}, verifyUpload('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no_file' });
  try {
    const ext = path.extname(req.file.filename).toLowerCase().replace('.', '');
    // Never the client-supplied Content-Type — always the stored extension's
    // own entry in the allow-list, same list that decides the served
    // Content-Type on GET /track/:id below.
    const mime = EXT_MIME[ext] || 'audio/mpeg';
    const playlist = String(req.body.playlist || 'Christmas').trim().slice(0, 100) || 'Christmas';
    const title = String(req.body.title || '').trim().slice(0, 200)
      || path.basename(req.file.originalname, path.extname(req.file.originalname));
    const artist = String(req.body.artist || '').trim().slice(0, 200) || null;
    const durationS = Number.isFinite(Number(req.body.duration_s)) ? Math.round(Number(req.body.duration_s)) : null;
    // b599 — licence is required going forward (the brief: "every track must
    // have a licence value"); a manual Roost upload that omits it is flagged
    // the same way the pre-b599 rows were, rather than silently blocking a
    // busy manager's upload.
    const kind = ['song', 'rhyme', 'story'].includes(String(req.body.kind || '')) ? req.body.kind : 'song';
    const source = String(req.body.source || 'staff upload').trim().slice(0, 200) || 'staff upload';
    const licence = String(req.body.licence || '').trim().slice(0, 300) || 'needs review — not set at upload';
    const attribution = String(req.body.attribution || '').trim().slice(0, 300) || null;
    const ageBand = ['baby', 'preschool'].includes(String(req.body.age_band || '')) ? req.body.age_band : null;
    const db = getPool();
    const { rows: ord } = await db.query(
      `SELECT COALESCE(max(sort_order), 0) + 10 AS next FROM ${SCHEMA()}.music_tracks WHERE playlist=$1`, [playlist]);
    const { rows } = await db.query(
      `INSERT INTO ${SCHEMA()}.music_tracks
         (playlist, title, artist, filename, mime, bytes, duration_s, sort_order, created_by, kind, source, licence, attribution, age_band)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING id, playlist, title, artist, mime, bytes, duration_s, sort_order, active, created_at, kind, source, licence, attribution, age_band`,
      [playlist, title, artist, req.file.filename, mime, req.file.size, durationS, ord[0].next, req.user.id,
        kind, source, licence, attribution, ageBand]);
    res.json(rows[0]);
  } catch (e) {
    console.error('[music] upload failed:', e.message);
    if (req.file) fs.unlink(req.file.path, () => {});
    res.status(500).json({ error: 'upload_failed' });
  }
});

// ── PATCH /:id — rename, change artist/playlist, hide/show (Roost, managers only) ──
router.patch('/:id', async (req, res) => {
  if (!isManager(req)) return res.status(403).json({ error: 'Manager access required' });
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad_id' });
  const fields = []; const vals = []; let i = 1;
  if (req.body.title != null) { fields.push(`title=$${i++}`); vals.push(String(req.body.title).trim().slice(0, 200)); }
  if (req.body.artist != null) { fields.push(`artist=$${i++}`); vals.push(String(req.body.artist).trim().slice(0, 200) || null); }
  if (req.body.playlist != null) { fields.push(`playlist=$${i++}`); vals.push(String(req.body.playlist).trim().slice(0, 100)); }
  if (req.body.active != null) { fields.push(`active=$${i++}`); vals.push(!!req.body.active); }
  // b599 — licence/provenance fields, plus the generated_song review gate
  // ('approved' or 'rejected'; only a manager reaches this route at all).
  if (req.body.licence != null) { fields.push(`licence=$${i++}`); vals.push(String(req.body.licence).trim().slice(0, 300) || null); }
  if (req.body.source != null) { fields.push(`source=$${i++}`); vals.push(String(req.body.source).trim().slice(0, 200) || null); }
  if (req.body.attribution != null) { fields.push(`attribution=$${i++}`); vals.push(String(req.body.attribution).trim().slice(0, 300) || null); }
  if (req.body.age_band != null) { fields.push(`age_band=$${i++}`); vals.push(['baby', 'preschool'].includes(req.body.age_band) ? req.body.age_band : null); }
  if (req.body.review_status != null) { fields.push(`review_status=$${i++}`); vals.push(['pending', 'approved', 'rejected'].includes(req.body.review_status) ? req.body.review_status : 'pending'); }
  if (!fields.length) return res.status(400).json({ error: 'nothing_to_update' });
  vals.push(id);
  try {
    const db = getPool();
    const { rows } = await db.query(
      `UPDATE ${SCHEMA()}.music_tracks SET ${fields.join(', ')} WHERE id=$${i} RETURNING id, playlist, title, artist, mime, bytes, duration_s, sort_order, active, created_at, kind, source, licence, attribution, age_band, review_status`,
      vals);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    res.json(rows[0]);
  } catch (e) {
    console.error('[music] patch failed:', e.message);
    res.status(500).json({ error: 'patch_failed' });
  }
});

// ── POST /reorder — { playlist, order:[id,...] } (Roost, managers only) ───────
router.post('/reorder', async (req, res) => {
  if (!isManager(req)) return res.status(403).json({ error: 'Manager access required' });
  const playlist = String(req.body.playlist || '').trim();
  const order = Array.isArray(req.body.order) ? req.body.order.map(Number).filter(Number.isFinite) : [];
  if (!playlist || !order.length) return res.status(400).json({ error: 'playlist_and_order_required' });
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    for (let idx = 0; idx < order.length; idx++) {
      await client.query(
        `UPDATE ${SCHEMA()}.music_tracks SET sort_order=$1 WHERE id=$2 AND playlist=$3`,
        [(idx + 1) * 10, order[idx], playlist]);
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[music] reorder failed:', e.message);
    res.status(500).json({ error: 'reorder_failed' });
  } finally {
    client.release();
  }
});

// ── DELETE /:id — remove a mis-uploaded track + its file (Roost, managers only) ──
router.delete('/:id', async (req, res) => {
  if (!isManager(req)) return res.status(403).json({ error: 'Manager access required' });
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad_id' });
  try {
    const db = getPool();
    const { rows } = await db.query(`DELETE FROM ${SCHEMA()}.music_tracks WHERE id=$1 RETURNING filename`, [id]);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    const fp = path.join(MUSIC_DIR, rows[0].filename);
    fs.unlink(fp, () => {});
    res.json({ ok: true });
  } catch (e) {
    console.error('[music] delete failed:', e.message);
    res.status(500).json({ error: 'delete_failed' });
  }
});

module.exports = router;
