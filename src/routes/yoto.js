'use strict';

const express = require('express');
const router = express.Router();

const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { pkcePair, randomToken } = require('../lib/oidc-core');
const tokenCrypto = require('../utils/token-encrypt');

const SCHEMA = () => process.env.PG_SCHEMA || 'ladn';

// Base URLs are env-overridable so the WHOLE flow (authorize → callback →
// token exchange → refresh → library → stream) can be driven against
// scripts/b599-mock-yoto-server.js tonight. Defaults are the real Yoto hosts
// per the brief's research notes — the reviewing session should confirm the
// exact paths against Yoto's own developer docs before any real client ID is
// ever put in front of this.
const YOTO_AUTH_BASE = (process.env.YOTO_AUTH_BASE || 'https://login.yotoplay.com').replace(/\/+$/, '');
const YOTO_TOKEN_BASE = (process.env.YOTO_TOKEN_BASE || 'https://login.yotoplay.com').replace(/\/+$/, '');
const YOTO_API_BASE = (process.env.YOTO_API_BASE || 'https://api.yotoplay.com').replace(/\/+$/, '');
const YOTO_SCOPE = 'family:library:view user:content:view';

function clientId() { return String(process.env.YOTO_CLIENT_ID || '').trim(); }
function callbackUrl(req) {
  const proto = req.protocol || 'https';
  const host = req.get('host');
  return `${proto}://${host}/api/yoto/callback`;
}

router.use((req, res, next) => {
  if (req._portal === 'learning' || req._portal === 'admin') return next();
  return res.status(403).json({ error: 'forbidden_portal' });
});
router.use(authenticate);
function requireManager(req, res, next) {
  if (!hasRole(req.user, 'manager')) return res.status(403).json({ error: 'Manager access required' });
  next();
}

async function getSetting(db, key, fallback = null) {
  try {
    const { rows } = await db.query(`SELECT value FROM ${SCHEMA()}.settings WHERE key=$1`, [key]);
    return rows.length ? rows[0].value : fallback;
  } catch (e) { return fallback; }
}
async function setSetting(db, key, value, staffId) {
  await db.query(
    `INSERT INTO ${SCHEMA()}.settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,NOW())
     ON CONFLICT (key) DO UPDATE SET value=$2, updated_by=$3, updated_at=NOW()`,
    [key, String(value), staffId || null]);
}

async function currentAuthRow(db) {
  const { rows } = await db.query(`SELECT * FROM ${SCHEMA()}.yoto_auth ORDER BY id DESC LIMIT 1`);
  return rows[0] || null;
}

// ── GET /status — Roost Music → Yoto settings panel ─────────────────────────
router.get('/status', requireManager, async (req, res) => {
  const db = getPool();
  const [enabled, row] = await Promise.all([getSetting(db, 'yoto_enabled', 'false'), currentAuthRow(db)]);
  res.json({
    client_id_configured: !!clientId(),
    enabled: enabled === 'true',
    connected: !!(row && row.refresh_token_enc),
    consent_confirmed: !!(row && row.consent_confirmed),
    scope: row ? row.scope : null,
    connected_at: row ? row.connected_at : null,
    mock_mode: YOTO_AUTH_BASE !== 'https://login.yotoplay.com',
  });
});

// ── POST /enable — the tickbox + on/off switch (does not itself connect) ────
router.post('/enable', requireManager, async (req, res) => {
  const { enabled, consent_confirmed } = req.body || {};
  const db = getPool();
  if (enabled && !consent_confirmed) {
    return res.status(400).json({ error: 'consent_required', message: 'Tick "I have Yoto\'s written permission..." first.' });
  }
  if (enabled && !clientId()) {
    return res.status(400).json({ error: 'no_client_id', message: 'YOTO_CLIENT_ID is not set in the environment yet.' });
  }
  await setSetting(db, 'yoto_enabled', enabled ? 'true' : 'false', req.user.id);
  if (consent_confirmed != null) {
    const row = await currentAuthRow(db);
    if (row) await db.query(`UPDATE ${SCHEMA()}.yoto_auth SET consent_confirmed=$1, updated_at=NOW() WHERE id=$2`, [!!consent_confirmed, row.id]);
  }
  res.json({ ok: true, enabled: !!enabled });
});

// ── OAuth: in-memory PKCE/state store for the handful of seconds a manager's
// browser is away at Yoto's consent screen. Single-tenant, single process —
// the same scale as every other in-memory map in this codebase (rate limits
// in transcribe.js/listen.js). Entries expire after 10 minutes. ─────────────
const pending = new Map(); // state -> { verifier, staffId, at }
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [state, v] of pending) if (v.at < cutoff) pending.delete(state);
}, 60 * 1000);

// ── GET /connect — redirects the manager's browser to Yoto's consent screen ─
router.get('/connect', requireManager, (req, res) => {
  if (!clientId()) return res.status(400).json({ error: 'no_client_id' });
  const { verifier, challenge } = pkcePair();
  const state = randomToken(24);
  pending.set(state, { verifier, staffId: req.user.id, at: Date.now() });
  const params = new URLSearchParams({
    client_id: clientId(),
    redirect_uri: callbackUrl(req),
    response_type: 'code',
    scope: YOTO_SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  res.json({ authorize_url: `${YOTO_AUTH_BASE}/oauth2/auth?${params.toString()}` });
});

// ── GET /callback — Yoto redirects here with ?code=&state= ─────────────────
router.get('/callback', async (req, res) => {
  const { code, state, error } = req.query || {};
  if (error) return res.status(400).send(`Yoto declined: ${error}`);
  const entry = state && pending.get(String(state));
  if (!entry) return res.status(400).send('Unknown or expired state — try connecting again from Roost.');
  pending.delete(String(state));
  try {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(code || ''),
      redirect_uri: callbackUrl(req),
      client_id: clientId(),
      code_verifier: entry.verifier,
    });
    const r = await fetch(`${YOTO_TOKEN_BASE}/oauth2/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(),
      signal: AbortSignal.timeout(10000),
    });
    const payload = await r.json().catch(() => null);
    if (!r.ok || !payload || !payload.refresh_token) {
      console.error('[yoto] token exchange failed:', r.status, payload);
      return res.status(502).send('Could not complete the Yoto connection — see server logs.');
    }
    await persistTokens(payload, entry.staffId);
    res.send('<p>Yoto connected. You can close this tab and return to Roost Music.</p>');
  } catch (e) {
    console.error('[yoto] callback failed:', e.message);
    res.status(500).send('Could not complete the Yoto connection.');
  }
});

// Every new token response (first connect, or any refresh) overwrites the
// stored one — Yoto's refresh tokens are single-use, so the previous value
// must never be reused or kept around.
async function persistTokens(payload, staffId) {
  const db = getPool();
  const accessEnc = payload.access_token ? tokenCrypto.encrypt(payload.access_token) : null;
  const refreshEnc = tokenCrypto.encrypt(payload.refresh_token);
  const expiresAt = payload.expires_in ? new Date(Date.now() + Number(payload.expires_in) * 1000) : null;
  const row = await currentAuthRow(db);
  if (row) {
    await db.query(
      `UPDATE ${SCHEMA()}.yoto_auth SET access_token_enc=$1, access_token_exp=$2, refresh_token_enc=$3, scope=$4, updated_at=NOW() WHERE id=$5`,
      [accessEnc, expiresAt, refreshEnc, payload.scope || YOTO_SCOPE, row.id]);
  } else {
    await db.query(
      `INSERT INTO ${SCHEMA()}.yoto_auth (client_id, access_token_enc, access_token_exp, refresh_token_enc, scope, consent_confirmed, connected_by)
       VALUES ($1,$2,$3,$4,$5,true,$6)`,
      [clientId(), accessEnc, expiresAt, refreshEnc, payload.scope || YOTO_SCOPE, staffId || null]);
  }
}

// ── Access token, refreshed on demand ────────────────────────────────────────
async function getAccessToken(db) {
  const row = await currentAuthRow(db);
  if (!row || !row.refresh_token_enc) return null;
  const stillValid = row.access_token_enc && row.access_token_exp && new Date(row.access_token_exp).getTime() - Date.now() > 30000;
  if (stillValid) return tokenCrypto.decrypt(row.access_token_enc);

  const refreshToken = tokenCrypto.decrypt(row.refresh_token_enc);
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId() });
  const r = await fetch(`${YOTO_TOKEN_BASE}/oauth2/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(),
    signal: AbortSignal.timeout(10000),
  });
  const payload = await r.json().catch(() => null);
  if (!r.ok || !payload || !payload.refresh_token) throw new Error('yoto_refresh_failed');
  await persistTokens(payload, row.connected_by);
  return payload.access_token;
}

async function enabledOrRefuse(req, res) {
  const db = getPool();
  const enabled = await getSetting(db, 'yoto_enabled', 'false');
  if (enabled !== 'true') { res.status(403).json({ error: 'yoto_disabled' }); return null; }
  try {
    const token = await getAccessToken(db);
    if (!token) { res.status(409).json({ error: 'not_connected' }); return null; }
    return token;
  } catch (e) {
    res.status(502).json({ error: 'token_refresh_failed' });
    return null;
  }
}

// ── GET /library — the family library, for Nest's Yoto tab ──────────────────
router.get('/library', async (req, res) => {
  const token = await enabledOrRefuse(req, res);
  if (!token) return;
  try {
    const r = await fetch(`${YOTO_API_BASE}/family/library`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) return res.status(502).json({ error: 'yoto_library_failed' });
    const data = await r.json();
    const cards = Array.isArray(data.cards) ? data.cards : Array.isArray(data) ? data : [];
    res.json(cards.map((c) => ({ id: c.cardId || c.id, title: c.title, cover: c.metadata && c.metadata.cover ? c.metadata.cover.imageL : (c.cover || null) })));
  } catch (e) {
    console.error('[yoto] library failed:', e.message);
    res.status(502).json({ error: 'yoto_library_failed' });
  }
});

// ── GET /stream/:cardId/:trackIndex — proxy one track's bytes to the tablet ──
// Never downloads to disk, never caches: fetches from Yoto with OUR access
// token and pipes the response straight through, so the token and the signed
// Yoto URL are never exposed to the client.
router.get('/stream/:cardId/:trackIndex', async (req, res) => {
  const token = await enabledOrRefuse(req, res);
  if (!token) return;
  const trackIndex = parseInt(req.params.trackIndex, 10) || 0;
  try {
    const contentRes = await fetch(`${YOTO_API_BASE}/content/${encodeURIComponent(req.params.cardId)}?playable=true&signingType=s3`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000),
    });
    if (!contentRes.ok) return res.status(502).json({ error: 'yoto_content_failed' });
    const content = await contentRes.json();
    const chapters = (content.content && content.content.chapters) || content.chapters || [];
    const track = chapters[trackIndex] && chapters[trackIndex].tracks && chapters[trackIndex].tracks[0];
    const playUrl = track && (track.trackUrl || track.url);
    if (!playUrl) return res.status(404).json({ error: 'track_not_found' });

    const audioRes = await fetch(playUrl, { signal: AbortSignal.timeout(20000) });
    if (!audioRes.ok || !audioRes.body) return res.status(502).json({ error: 'yoto_stream_failed' });
    res.setHeader('Content-Type', audioRes.headers.get('content-type') || 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store'); // never cache Yoto audio beyond this one stream
    const { Readable } = require('stream');
    Readable.fromWeb(audioRes.body).pipe(res);
  } catch (e) {
    console.error('[yoto] stream failed:', e.message);
    res.status(502).json({ error: 'yoto_stream_failed' });
  }
});

module.exports = router;
