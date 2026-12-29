'use strict';
/**
 * listen.js — b599 (2026-11-16/17), mounted at /api/listen.
 *
 * "Nest Listen": the AI-generated side of the Music on Nest (b575) library —
 * a child asking to "hear a story about a dragon and some beavers", and staff
 * making an AI song in Roost. Everything here runs on our own machines: the
 * local Ollama (speech → story) and the local Kokoro TTS container (text →
 * speech). Nothing in this file calls a cloud AI service.
 *
 * Staff only (same boundary as src/routes/music.js) — never the parents' app,
 * never HR/Seed.
 *
 * PRIVACY (GDPR DATA WALLS, CLAUDE.md #8, and the brief): a child's spoken
 * request is received into memory (multer memoryStorage — never multer
 * diskStorage), forwarded once to the local whisper container, and the buffer
 * is then simply let go out of scope. It is never written to a file, never
 * logged, never inserted into any table. Only the de-named, safety-checked
 * TEXT of the request is ever kept, and only if a manager/practitioner
 * explicitly chooses "Save to Stories".
 */

const express = require('express');
const router = express.Router();
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const ai = require('../lib/ai-models');
const { scrubNames } = require('../lib/child-name-scrub');
const safety = require('../lib/story-safety');
const mediaUrl = require('../lib/media-url');

const SCHEMA = () => process.env.PG_SCHEMA || 'ladn';
const MUSIC_DIR = '/app/uploads/music'; // same store as src/routes/music.js
const WHISPER_URL = process.env.WHISPER_URL || 'http://wren-whisper:9876';
const KOKORO_URL = process.env.KOKORO_URL || 'http://wren-tts:8880';
const KOKORO_VOICE = process.env.KOKORO_VOICE || 'bf_emma';
const ACE_STEP_URL = process.env.ACE_STEP_URL || ''; // e.g. http://your-ollama-host:8189 — empty = not installed

// Staff only — same gate as music.js.
router.use((req, res, next) => {
  if (req._portal === 'learning' || req._portal === 'admin') return next();
  return res.status(403).json({ error: 'forbidden_portal', message: 'Listen is on Nest (staff) and Roost (managers) only.' });
});

function isManager(req) { return hasRole(req.user, 'manager'); }

// ── Plain settings helpers (the `settings` key/value table — ai-models.js's
// own pattern; this file does not share a module with it, same as every
// other lib/*.js that reads a setting row). ────────────────────────────────
async function getSetting(db, key, fallback = null) {
  try {
    const { rows } = await db.query(`SELECT value FROM ${SCHEMA()}.settings WHERE key=$1`, [key]);
    return rows.length ? rows[0].value : fallback;
  } catch (e) { return fallback; }
}

// ── Health pings — used by the UI to show/hide tabs and buttons ─────────────
async function pingJson(url, timeoutMs = 4000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch (e) { return false; }
}

router.get('/capabilities', async (req, res) => {
  const db = getPool();
  const [yotoEnabled, kokoroUp, aceStepUp] = await Promise.all([
    getSetting(db, 'yoto_enabled', 'false'),
    pingJson(`${KOKORO_URL}/health`),
    ACE_STEP_URL ? pingJson(`${ACE_STEP_URL}/health`) : Promise.resolve(false),
  ]);
  res.json({
    kokoro_available: kokoroUp,
    ace_step_available: aceStepUp,
    yoto_enabled: yotoEnabled === 'true',
  });
});


// ── b616 (2026-11-23): audiobook store (read-only) + cover art ───────────────
// The parents' "Home Learning / Audio books and Music" folder is synced to
// /opt/parents-media/... by the rclone cron. Prod mounts it READ-ONLY at
// /app/audiobooks (compose line in b616.NOTES.md); dev uses a small sample under
// /app/data/audiobooks. Tracks with music_tracks.source_path are served from
// here in place — nothing is copied.
const AUDIOBOOK_ROOT = process.env.AUDIOBOOK_ROOT ||
  (fs.existsSync('/app/audiobooks') ? '/app/audiobooks' : '/app/data/audiobooks');
function safeUnder(root, rel) {
  const full = path.resolve(root, String(rel || ''));
  return full.startsWith(path.resolve(root) + path.sep) ? full : null;
}
const IMG_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

// GET /cover/:id — album art for a track, signature-authorised (an <img> carries no bearer).
router.get('/cover/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const check = mediaUrl.verify(req);
  if (!check.ok) return res.status(check.reason === 'missing_params' ? 401 : 403).json({ error: 'invalid_or_expired_media_url' });
  try {
    const { rows } = await getPool().query(`SELECT cover_path FROM ${SCHEMA()}.music_tracks WHERE id=$1 AND cover_path IS NOT NULL`, [id]);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    const full = safeUnder(AUDIOBOOK_ROOT, rows[0].cover_path);
    if (!full || !fs.existsSync(full)) return res.status(404).json({ error: 'not_found' });
    res.setHeader('Content-Type', IMG_MIME[path.extname(full).slice(1).toLowerCase()] || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(full);
  } catch (e) { res.status(500).json({ error: 'cover_failed' }); }
});

router.use(authenticate);

// ── Rate limit: 1 "Make a story" per room tablet per 2 minutes ──────────────
// In-memory, single-process — same shape as transcribe.js's own limiter.
const lastStoryAt = new Map(); // room key -> timestamp
const STORY_COOLDOWN_MS = 2 * 60 * 1000;
function roomKey(req) { return String((req.body && req.body.room_id) || req.user.room_id || req.user.id || 'default'); }
function checkStoryRateLimit(key) {
  const now = Date.now();
  const last = lastStoryAt.get(key) || 0;
  if (now - last < STORY_COOLDOWN_MS) return false;
  lastStoryAt.set(key, now);
  return true;
}

// ── Kokoro TTS — OpenAI-compatible /v1/audio/speech, returns mp3 bytes ───────
async function speak(text, { voice = KOKORO_VOICE, timeoutMs = 60000 } = {}) {
  const r = await fetch(`${KOKORO_URL}/v1/audio/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'kokoro', input: text, voice, response_format: 'mp3' }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`kokoro ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  return buf;
}

// ── Local LLM — writes the story from a (de-named, safety-checked) request ──
function stripThink(s) { return String(s || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim(); }

async function writeStory(requestText) {
  const prompt = `You are a warm, gentle storyteller for a UK day nursery, writing for children aged 2-4.

Write an ORIGINAL story, 300-500 words, in UK English, based on what the child asked for below. Rules:
- Warm and gentle in tone throughout. A happy ending. Nothing frightening, violent, sad or unsettling.
- Include what the child asked for.
- If the request mentions a specific person's name, do NOT use any name in your story — refer to them as "a little friend" instead, exactly as the request itself already does.
- Write only the story itself — no title line, no commentary, no markdown.

The child asked for a story about: "${requestText}"

Story:`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  try {
    const r = await fetch(`${ai.host()}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: ai.model('heavy'),
        prompt,
        stream: false, think: false,
        options: ai.options({ temperature: 0.85, num_predict: 700 }),
      }),
      signal: controller.signal,
    });
    if (!r.ok) throw new Error(`ollama ${r.status}`);
    const data = await r.json();
    return stripThink(data.response).trim();
  } finally {
    clearTimeout(timeout);
  }
}

function titleFromRequest(requestText) {
  const words = String(requestText || 'story').trim().split(/\s+/).slice(0, 6).join(' ');
  return `A story about ${words}`.slice(0, 120);
}

// ── POST /story — hold-to-talk, max 60s client-side, multer memoryStorage ───
const uploadAudio = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

router.post('/story', uploadAudio.single('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no_audio' });
  const key = roomKey(req);
  if (!checkStoryRateLimit(key)) {
    return res.status(429).json({ error: 'rate_limited', message: 'Only one story every 2 minutes on this tablet — try again shortly.' });
  }

  let rawTranscript = '';
  try {
    // Forward the buffer ONCE, in memory, to the local whisper container. The
    // buffer (req.file.buffer) is never written to disk and is dropped the
    // moment this function returns — nothing below keeps a reference to it.
    const fd = new FormData();
    const ext = (req.file.mimetype || '').includes('ogg') ? 'recording.ogg' : 'recording.webm';
    fd.append('file', new Blob([req.file.buffer], { type: req.file.mimetype || 'audio/webm' }), ext);
    const whisperRes = await fetch(`${WHISPER_URL}/transcribe`, { method: 'POST', body: fd, signal: AbortSignal.timeout(90000) });
    if (!whisperRes.ok) return res.status(502).json({ error: 'transcribe_failed' });
    const data = await whisperRes.json();
    rawTranscript = String(data.text || '').trim();
  } catch (e) {
    console.error('[listen] transcribe failed:', e.message);
    return res.status(502).json({ error: 'transcribe_failed' });
  }
  // req.file.buffer is not referenced again anywhere below — it is discarded here.
  req.file = null;

  if (!rawTranscript) return res.status(400).json({ error: 'empty_request', message: "Didn't catch that — try again." });

  const { text: requestText, hits: nameHits } = scrubNames(rawTranscript);

  async function respondWithStock(reason) {
    const stock = safety.stockStory();
    let audioB64 = null;
    try { audioB64 = (await speak(stock.text)).toString('base64'); } catch (e) { console.error('[listen] kokoro (stock) failed:', e.message); }
    return res.json({
      ok: true, stock: true, reason,
      request_text: requestText, title: stock.title, story_text: stock.text,
      audio_data_url: audioB64 ? `data:audio/mpeg;base64,${audioB64}` : null,
    });
  }

  try {
    const reqSafety = await safety.check(requestText);
    if (!reqSafety.safe) return respondWithStock(`request_unsafe:${reqSafety.reason}`);

    const storyText = await writeStory(requestText);
    const storySafety = await safety.check(storyText);
    if (!storySafety.safe) return respondWithStock(`story_unsafe:${storySafety.reason}`);

    let audioB64 = null;
    try { audioB64 = (await speak(storyText)).toString('base64'); } catch (e) { console.error('[listen] kokoro failed:', e.message); }

    res.json({
      ok: true, stock: false,
      request_text: requestText, name_removed: nameHits.length > 0,
      title: titleFromRequest(requestText), story_text: storyText,
      audio_data_url: audioB64 ? `data:audio/mpeg;base64,${audioB64}` : null,
      model: ai.model('heavy'),
    });
  } catch (e) {
    console.error('[listen] story generation failed:', e.message);
    return respondWithStock('generation_error');
  }
});

// ── POST /story/save — "Save to Stories" (kind=generated_story) ─────────────
// Re-synthesises the audio at save time rather than caching the ephemeral
// base64 from POST /story — simpler than a temp-file lifecycle, and this path
// is staff-initiated and infrequent. Never stores the child's own audio;
// request_text here is already de-named and safety-checked by POST /story.
router.post('/story/save', async (req, res) => {
  const { request_text, story_text, title } = req.body || {};
  if (!String(story_text || '').trim()) return res.status(400).json({ error: 'story_text_required' });
  try {
    const audio = await speak(story_text);
    const filename = `story_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp3`;
    fs.mkdirSync(MUSIC_DIR, { recursive: true });
    fs.writeFileSync(path.join(MUSIC_DIR, filename), audio);

    const db = getPool();
    const { rows: ord } = await db.query(
      `SELECT COALESCE(max(sort_order), 0) + 10 AS next FROM ${SCHEMA()}.music_tracks WHERE playlist='Stories'`);
    const { rows } = await db.query(
      `INSERT INTO ${SCHEMA()}.music_tracks
         (playlist, title, filename, mime, bytes, sort_order, created_by, kind, source, licence, request_text, story_text)
       VALUES ('Stories',$1,$2,'audio/mpeg',$3,$4,$5,'generated_story','local LLM + Kokoro TTS','own (AI-generated locally)',$6,$7)
       RETURNING id, playlist, title, kind, source, licence, created_at`,
      [String(title || 'A made-up story').trim().slice(0, 200), filename, audio.length, ord[0].next, req.user.id,
        String(request_text || '').trim().slice(0, 1000) || null, story_text]);
    res.status(201).json(rows[0]);
  } catch (e) {
    console.error('[listen] story save failed:', e.message);
    res.status(500).json({ error: 'save_failed' });
  }
});

// ── Make a song (staff only, Roost Music) ────────────────────────────────────
// Hidden by the UI when ACE-Step isn't installed/reachable; this still 503s
// defensively if called anyway.
router.post('/song', async (req, res) => {
  if (!isManager(req)) return res.status(403).json({ error: 'Manager access required' });
  if (!ACE_STEP_URL) return res.status(503).json({ error: 'ace_step_not_installed' });
  const { theme = '', lyrics: givenLyrics = '' } = req.body || {};
  if (!theme.trim() && !givenLyrics.trim()) return res.status(400).json({ error: 'theme_or_lyrics_required' });

  try {
    let lyrics = String(givenLyrics || '').trim();
    if (!lyrics) {
      const prompt = `Write simple, repetitive, gentle nursery-song lyrics (UK English, 2-4 short verses, ` +
        `a repeating chorus) for a day nursery, on the theme: "${theme}". Age 2-4 appropriate, warm, no ` +
        `frightening or sad content. Lyrics only, no commentary.`;
      const r = await fetch(`${ai.host()}/api/generate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: ai.model('heavy'), prompt, stream: false, think: false, options: ai.options({ temperature: 0.8, num_predict: 400 }) }),
        signal: AbortSignal.timeout(45000),
      });
      if (!r.ok) throw new Error(`ollama ${r.status}`);
      lyrics = stripThink((await r.json()).response).trim();
    }
    const safetyCheck = await safety.check(lyrics);
    if (!safetyCheck.safe) return res.status(422).json({ error: 'lyrics_unsafe', reason: safetyCheck.reason });

    const aceRes = await fetch(`${ACE_STEP_URL}/generate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lyrics, tags: 'gentle, nursery, simple melody, children', duration_s: 60 }),
      signal: AbortSignal.timeout(180000),
    });
    if (!aceRes.ok) return res.status(502).json({ error: 'ace_step_failed' });
    const audio = Buffer.from(await aceRes.arrayBuffer());

    const filename = `song_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp3`;
    fs.mkdirSync(MUSIC_DIR, { recursive: true });
    fs.writeFileSync(path.join(MUSIC_DIR, filename), audio);

    const db = getPool();
    const { rows: ord } = await db.query(
      `SELECT COALESCE(max(sort_order), 0) + 10 AS next FROM ${SCHEMA()}.music_tracks WHERE playlist='Our Songs'`);
    const { rows } = await db.query(
      `INSERT INTO ${SCHEMA()}.music_tracks
         (playlist, title, filename, mime, bytes, sort_order, created_by, kind, source, licence, review_status, story_text)
       VALUES ('Our Songs',$1,$2,'audio/mpeg',$3,$4,$5,'generated_song','local LLM + ACE-Step 1.5','own (AI-generated locally)','pending',$6)
       RETURNING id, playlist, title, kind, review_status, created_at`,
      [String(theme || 'Our song').trim().slice(0, 200), filename, audio.length, ord[0].next, req.user.id, lyrics]);
    res.status(201).json({ ...rows[0], lyrics });
  } catch (e) {
    console.error('[listen] song generation failed:', e.message);
    res.status(500).json({ error: 'song_failed' });
  }
});


// ── b616: the one Listen library ─────────────────────────────────────────────
const TAB_KINDS = {
  songs:   ['song', 'generated_song'],
  stories: ['story', 'generated_story', 'audiobook'],
  rhymes:  ['rhyme'],
};
function signPath(req, p) { return mediaUrl.sign(p, { uid: req.user.id, portal: req._portal }); }

// GET /library?tab=songs|stories|rhymes — every approved track in the tab (no audio URLs:
// they expire in ≤10 min, so /play/:id mints a fresh one each time a track starts).
router.get('/library', async (req, res) => {
  try {
    const kinds = TAB_KINDS[String(req.query.tab || 'songs')];
    if (!kinds) return res.status(400).json({ error: 'bad_tab' });
    const db = getPool();
    const { rows } = await db.query(
      `SELECT id, title, artist, COALESCE(album, playlist) AS album, playlist, track_no, kind, duration_s, tags,
              (cover_path IS NOT NULL) AS has_cover, sort_order
         FROM ${SCHEMA()}.music_tracks
        WHERE active AND review_status='approved' AND kind = ANY($1)
        ORDER BY COALESCE(album, playlist), track_no NULLS LAST, sort_order, id`, [kinds]);
    // one cover per album: the first track that has one
    const albumCover = new Map();
    for (const t of rows) {
      const k = (t.artist || '') + '|' + t.album;
      if (t.has_cover && !albumCover.has(k)) albumCover.set(k, signPath(req, `/api/listen/cover/${t.id}`));
    }
    const tracks = rows.map(t => ({
      id: t.id, title: t.title, artist: t.artist, album: t.album, track_no: t.track_no, kind: t.kind,
      duration_s: t.duration_s, cover: albumCover.get((t.artist || '') + '|' + t.album) || null,
    }));
    const cap = parseInt(await getSetting(db, 'listen_volume_cap', '80'), 10);
    res.json({ tab: req.query.tab || 'songs', volume_cap: Number.isFinite(cap) ? cap : 80, tracks });
  } catch (e) { console.error('[listen] library failed:', e.message); res.status(500).json({ error: 'library_failed' }); }
});

// GET /play/:id — a fresh signed audio URL + cover + the notes the player's panel shows.
router.get('/play/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { rows } = await getPool().query(
      `SELECT id, title, artist, COALESCE(album, playlist) AS album, kind, licence, source, attribution, story_text,
              (cover_path IS NOT NULL) AS has_cover
         FROM ${SCHEMA()}.music_tracks WHERE id=$1 AND active AND review_status='approved'`, [id]);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    const t = rows[0];
    res.json({
      id: t.id, title: t.title, artist: t.artist, album: t.album, kind: t.kind,
      url: signPath(req, `/api/music/track/${t.id}`),
      cover: t.has_cover ? signPath(req, `/api/listen/cover/${t.id}`) : null,
      notes: t.story_text || null, licence: t.licence, source: t.source, attribution: t.attribution,
    });
  } catch (e) { res.status(500).json({ error: 'play_failed' }); }
});

// Favourites, per room.
router.get('/favourites', async (req, res) => {
  try {
    const roomId = parseInt(req.query.room_id, 10);
    if (!roomId) return res.json({ track_ids: [] });
    const { rows } = await getPool().query(`SELECT track_id FROM ${SCHEMA()}.music_favourites WHERE room_id=$1`, [roomId]);
    res.json({ track_ids: rows.map(r => r.track_id) });
  } catch (e) { res.status(500).json({ error: 'favourites_failed' }); }
});
router.post('/favourites', async (req, res) => {
  try {
    const roomId = parseInt(req.body && req.body.room_id, 10), trackId = parseInt(req.body && req.body.track_id, 10);
    if (!roomId || !trackId) return res.status(400).json({ error: 'room_id and track_id required' });
    const db = getPool();
    if (req.body.on === false) await db.query(`DELETE FROM ${SCHEMA()}.music_favourites WHERE room_id=$1 AND track_id=$2`, [roomId, trackId]);
    else await db.query(`INSERT INTO ${SCHEMA()}.music_favourites (room_id, track_id, added_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [roomId, trackId, req.user.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'favourites_failed' }); }
});

// Room volume cap (0–100, % of full) — managers set it, every player obeys it.
router.put('/volume-cap', async (req, res) => {
  try {
    if (!isManager(req)) return res.status(403).json({ error: 'Managers set the volume cap' });
    const v = Math.max(10, Math.min(100, parseInt(req.body && req.body.volume_cap, 10) || 80));
    await getPool().query(`INSERT INTO ${SCHEMA()}.settings (key, value) VALUES ('listen_volume_cap', $1)
                           ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [String(v)]);
    res.json({ ok: true, volume_cap: v });
  } catch (e) { res.status(500).json({ error: 'cap_failed' }); }
});


module.exports = router;
module.exports.AUDIOBOOK_ROOT = AUDIOBOOK_ROOT;
