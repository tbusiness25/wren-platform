'use strict';

const express = require('express');
const router  = express.Router();
const crypto  = require('crypto');
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');

const CAMERA_KEY = 'cot_cam';
// 2026-12-08 — the cot room now has two fixed Tapo C110s (the builder fitted them 8 Dec;
// the E1 Pro could not see the bottom bunks). Each is its own ladn.cameras row (lan_only)
// and its own entry in cameras_in_service, behind exactly the same checks as cot_cam.
// The Tapos open over WebRTC only: the LAN gateway (Caddy on the AI workstation) has fixed stream
// names for cot_cam and is not used for them. Pan/tilt (b714) is the E1 Pro's alone.
// Nest lists the cameras in this order. `fix` goes into the owner's outage task.
const CAMS = {
  cot_bunks:  { main: 'cot_bunks',  sub: 'cot_bunks_sub',  gateway: false, ptz: false,
    fix: 'the camera on the single-cot wall facing the six bunks has power and is on the nursery Wi-Fi (not the guest one); '
       + 'its Camera account in the Tapo app matches (set-cotroom-tapo-login on wren-server)' },
  cot_single: { main: 'cot_single', sub: 'cot_single_sub', gateway: false, ptz: false,
    fix: 'the camera over the single cot has power and is on the nursery Wi-Fi (not the guest one); '
       + 'its Camera account in the Tapo app matches (set-cotroom-tapo-login on wren-server)' },
  cot_cam:    { main: 'cot_cam',    sub: 'cot_cam_sub',    gateway: true,  ptz: true,
    fix: 'the camera has power and is on the nursery Wi-Fi; in the Reolink app RTSP and ONVIF are on and the password '
       + 'matches (set-cotcam-password on wren-server)' },
};
const _camKey = (v) => (Object.prototype.hasOwnProperty.call(CAMS, String(v)) ? String(v) : CAMERA_KEY);
const TOKEN_TTL_MS = 30_000;
const PROFILES = new Set(['main', 'sub']);
const PORTALS = new Set(['learning', 'admin']);

const NURSERY_IP = process.env.NURSERY_PUBLIC_IP || '203.0.113.10';   // same default as server-unified.js
const DEV_DB = /_dev$/.test(String(process.env.PG_DB || ''));
function _atNursery(req) {
  const cf = String(req.headers['cf-connecting-ip'] || '').trim().replace('::ffff:', '');
  if (cf && cf === NURSERY_IP) return { ok: true, why: 'nursery public IP' };
  if (DEV_DB) return { ok: true, why: `DEV BYPASS of the nursery-IP check (client ${cf || 'no CF header'})` };
  return { ok: false, why: `client ${cf || 'not via Cloudflare'} is not the nursery's public IP` };
}

const _csv = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

async function _settings(db, keys) {
  const { rows } = await db.query(`SELECT key, value FROM settings WHERE key = ANY($1)`, [keys]);
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

// Same precedence as cameras.js camerasInService(): settings → env → 'door'.
// Re-read every time (no cache) so switching the camera off takes effect at once.
async function _inService(db, key = CAMERA_KEY) {
  const s = await _settings(db, ['cameras_in_service']);
  let keys = _csv(s.cameras_in_service).map((k) => k.toLowerCase());
  if (!keys.length) keys = _csv(process.env.CAMERAS_IN_SERVICE).map((k) => k.toLowerCase());
  if (!keys.length) keys = ['door'];
  return keys.includes(_camKey(key));
}

async function _camera(db, key = CAMERA_KEY) {
  const { rows } = await db.query(
    `SELECT id, key, name, enabled, COALESCE(lan_only, false) AS lan_only
       FROM cameras WHERE key = $1`, [_camKey(key)]);
  return rows[0] || null;
}

function _gatewayOrigin(url) {
  try {
    const u = new URL(String(url || '').trim());
    if (u.protocol !== 'https:') return null;   // tablets load Nest over https: ws:// is mixed content
    return u;
  } catch { return null; }
}

// Exported for the page route in server-unified.js (CSP connect-src).
async function gatewayWsOrigin(db) {
  const s = await _settings(db || getPool(), ['cotcam_gateway_url']);
  const u = _gatewayOrigin(s.cotcam_gateway_url);
  return u ? `wss://${u.host}` : null;
}

async function _mayView(db, user) {
  if (!user || user.id == null) return { ok: false, why: 'not signed in' };
  if (hasRole(user, 'manager')) return { ok: true, why: `manager tier (role=${user.role})` };
  const s = await _settings(db, ['cotcam_room_ids', 'cotcam_extra_staff_ids']);
  if (_csv(s.cotcam_extra_staff_ids).map(Number).includes(Number(user.id))) {
    return { ok: true, why: 'listed in cotcam_extra_staff_ids' };
  }
  let roomIds = _csv(s.cotcam_room_ids).map(Number).filter(Number.isFinite);
  if (!roomIds.length) {
    const { rows } = await db.query(`SELECT id FROM rooms WHERE lower(name) = 'baby room'`);
    roomIds = rows.map((r) => Number(r.id));
  }
  const { rows } = await db.query(`SELECT room_id FROM staff WHERE id = $1`, [user.id]);
  const roomId = rows[0] ? Number(rows[0].room_id) : null;
  if (roomId != null && roomIds.includes(roomId)) return { ok: true, why: `Baby Room staff (room_id=${roomId})` };
  return { ok: false, why: `not Baby Room staff (role=${user.role || 'none'}, room_id=${roomId == null ? 'none' : roomId})` };
}

async function _audit(req, { cameraId, granted, reason, action = 'view_cot_cam' }) {
  const { rows } = await getPool().query(
    `INSERT INTO camera_access_log (staff_id, camera_id, action, granted, reason, ip, user_agent, trigger_reason)
     VALUES ($1, $2, $7, $3, $4, $5, $6, 'sleep_check') RETURNING id`,
    [
      req.user?.id || null, cameraId || null, !!granted,
      String(reason || '').slice(0, 2000),
      String(req.ip || req.socket?.remoteAddress || '').slice(0, 64),
      String(req.headers['user-agent'] || '').slice(0, 1000),
      action,
    ]);
  return rows[0] && rows[0].id;
}

// token -> { staffId, cameraId, profile, logId, expires }
const _tokens = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of _tokens) if (v.expires < now) _tokens.delete(k);
}, 60_000).unref?.();

// ── GET /api/cot-cam — what the page should show ──────────────────────────────
router.get('/', authenticate, async (req, res) => {
  try {
    const db = getPool();
    const may = await _mayView(db, req.user);
    const s = await _settings(db, ['cotcam_gateway_url']);
    const gw = _gatewayOrigin(s.cotcam_gateway_url);
    const webrtc = !!(await _webrtcUrl(db));
    // 2026-12-08: every cot room camera that is registered, switched on and in service,
    // and that this tablet has a way to open (WebRTC, or the gateway for cot_cam).
    let registered = 0;
    const live = [];
    for (const key of Object.keys(CAMS)) {
      const cam = await _camera(db, key);
      if (!cam) continue;
      registered++;
      if (!cam.enabled || !(await _inService(db, key))) continue;
      live.push({ key, id: cam.id, name: cam.name, gateway: CAMS[key].gateway, ptz: CAMS[key].ptz });
    }
    const usable = live.filter((c) => webrtc || (c.gateway && gw));
    const first = live[0] || null;
    res.json({
      camera: first ? { id: first.id, name: first.name } : null,
      cameras: may.ok ? usable : [],
      in_service: live.length > 0,
      may_view: may.ok,
      gateway_configured: !!gw,
      webrtc,
      reason: !registered ? 'The cot cam is not registered.'
        : !live.length ? 'The cot cam is switched off in Wren.'
        : !may.ok ? 'The cot cam is for Baby Room staff and managers.'
        : !usable.length ? 'The cot cam is not set up yet (no LAN gateway address).'
        : null,
    });
  } catch (e) {
    console.error('[cot-cam] status failed:', e.message);
    res.status(500).json({ error: 'status_failed' });
  }
});

// The checks every way of opening the cot cam shares (portal, registered, switched on,
// who, where). Returns { refused } after logging the refusal, or { may, here }.
async function _admit(req, res, db, cam, action = 'view_cot_cam') {
  const refuse = async (status, error, message, logReason) => {
    try { await _audit(req, { action, cameraId: cam && cam.id, granted: false, reason: `REFUSED (${error}): ${logReason || message}` }); }
    catch (e) { console.error('[cot-cam] refusal audit failed:', e.message); }
    res.status(status).json({ error, message });
    return { refused: true };
  };
  if (req._portal && !PORTALS.has(req._portal)) {
    return refuse(403, 'forbidden_portal', 'The cot cam is on Nest (and Roost) only.', `portal=${req._portal}`);
  }
  if (!cam) return refuse(404, 'not_registered', 'The cot cam is not registered.');
  if (!(await _inService(db, cam.key))) {
    return refuse(409, 'not_in_service', 'The cot cam is switched off in Wren.',
      `"${cam.name}" is not in settings.cameras_in_service`);
  }
  if (!cam.enabled) return refuse(409, 'camera_disabled', 'The cot cam is switched off in Wren.');
  const may = await _mayView(db, req.user);
  if (!may.ok) return refuse(403, 'forbidden_staff', 'The cot cam is for Baby Room staff and managers.', may.why);
  const here = _atNursery(req);
  if (!here.ok) return refuse(403, 'offsite', 'The cot cam only works on the nursery Wi-Fi.', here.why);
  return { may, here, refuse };
}

// ── WebRTC (2026-11-05) ───────────────────────────────────────────────────────
// The nursery router (an ISP Technicolor DGA0122) drops public DNS answers that point at
// a private address, so tablets cannot resolve cotcam.example-nursery.co.uk and the
// websocket gateway never connects. WebRTC needs no name and no certificate: Wren brokers
// the offer/answer (a few hundred bytes of SDP, over Tailscale to Frigate's go2rtc), and the
// tablet then connects straight to the AI workstation's LAN address 192.0.2.233:8555, which go2rtc
// advertises (Frigate config go2rtc.webrtc.candidates). The video still never passes through
// Wren or leaves the nursery. 'off' in settings.cotcam_webrtc_url turns this path off.
const WEBRTC_DEFAULT = 'http://your-ollama-host:5000/api/go2rtc/webrtc';
async function _webrtcUrl(db) {
  const s = await _settings(db, ['cotcam_webrtc_url']);
  const v = String(s.cotcam_webrtc_url || '').trim();
  if (v.toLowerCase() === 'off') return null;
  return v || WEBRTC_DEFAULT;
}

// ── POST /api/cot-cam/webrtc — the same authorisation point, WebRTC transport ─
router.post('/webrtc', authenticate, express.json({ limit: '24kb' }), async (req, res) => {
  const profile = PROFILES.has(String(req.body?.profile)) ? String(req.body.profile) : 'main';
  const sdp = String(req.body?.sdp || '');
  if (!/^v=0\r?\n/.test(sdp) || sdp.length > 20000 || !/\nm=video /.test(sdp)) return res.status(400).json({ error: 'bad_offer' });
  const key = _camKey(req.body?.cam);
  try {
    const db = getPool();
    const cam = await _camera(db, key);
    const ok = await _admit(req, res, db, cam);
    if (ok.refused) return;
    const url = await _webrtcUrl(db);
    if (!url) return ok.refuse(503, 'webrtc_off', 'The cot cam is not set up for this tablet yet.');
    // Log row first, answer second: no picture for a view that was not logged.
    const logId = await _audit(req, { cameraId: cam.id, granted: true, reason: `GRANTED: ${ok.may.why}; ${ok.here.why}; camera=${key}; profile=${profile}; webrtc` });
    if (!logId) throw new Error('access log row was not written');
    const r = await fetch(`${url}?src=${CAMS[key][profile]}`, {
      method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: sdp, signal: AbortSignal.timeout(8000),
    });
    const answer = await r.text();
    if (!r.ok || !/^v=0\r?\n/.test(answer)) {
      console.error('[cot-cam] webrtc answer failed:', r.status, answer.slice(0, 120));
      return res.status(502).json({ error: 'no_answer', message: 'The cot cam is not responding. Tell a manager if this keeps happening.' });
    }
    res.json({ sdp: answer, access_log_id: logId, profile, cam: key });
  } catch (e) {
    console.error('[cot-cam] webrtc failed:', e.message);
    res.status(502).json({ error: 'no_answer', message: 'The cot cam is not responding. Tell a manager if this keeps happening.' });
  }
});

// ── POST /api/cot-cam/session — the authorisation point ──────────────────────
router.post('/session', authenticate, express.json({ limit: '2kb' }), async (req, res) => {
  const profile = PROFILES.has(String(req.body?.profile)) ? String(req.body.profile) : 'main';
  const key = _camKey(req.body?.cam);
  try {
    const db = getPool();
    const cam = await _camera(db, key);
    const ok = await _admit(req, res, db, cam);
    if (ok.refused) return;
    const { may, here, refuse } = ok;
    // The gateway's stream names are fixed to cot_cam (Caddyfile on the AI workstation).
    if (!CAMS[key].gateway) return refuse(503, 'no_gateway', 'This camera opens over the nursery Wi-Fi picture link only.', `camera=${key} has no gateway path`);
    const s = await _settings(db, ['cotcam_gateway_url']);
    const gw = _gatewayOrigin(s.cotcam_gateway_url);
    if (!gw) return refuse(503, 'no_gateway', 'The cot cam is not set up yet (no LAN gateway address).');

    // Log row first, token second: no token exists for a view that was not logged.
    const logId = await _audit(req, { cameraId: cam.id, granted: true, reason: `GRANTED: ${may.why}; ${here.why}; profile=${profile}` });
    if (!logId) throw new Error('access log row was not written');
    const token = crypto.randomBytes(24).toString('hex');
    _tokens.set(token, { staffId: req.user.id, cameraId: cam.id, profile, logId, expires: Date.now() + TOKEN_TTL_MS });
    res.json({
      ws_url: `wss://${gw.host}/ws/${profile}?t=${token}`,
      expires_in: TOKEN_TTL_MS / 1000,
      access_log_id: logId,
      profile,
    });
  } catch (e) {
    console.error('[cot-cam] session failed:', e.message);
    res.status(500).json({ error: 'session_failed' });
  }
});

// ── GET /api/cot-cam/verify — called by the AI workstation gateway (Caddy forward_auth) ─
// No staff JWT: the token IS the credential (192 random bits, 30 s, single use).
// Exempt from the EY device gate in server-unified.js for that reason. Returns no
// body worth reading; 204 = open the websocket, anything else = refuse it.
// The gateway passes ?t=<token>&p=<profile path>. The profile must match the one the
// token was minted for, so a 'sub' token cannot open the main stream or vice versa.
router.get('/verify', async (req, res) => {
  const t = String(req.query.t || '');
  const p = String(req.query.p || '').replace(/^.*\//, '');   // '/ws/main' → 'main'
  const s = _tokens.get(t);
  _tokens.delete(t);                                          // single use, whatever happens
  if (!s || s.expires < Date.now()) return res.status(401).end();
  if (p && p !== s.profile) return res.status(401).end();
  try {
    // Re-check the switch at the moment of opening: a token minted a second before the
    // camera was taken out of service does not open it.
    const db = getPool();
    const cam = await _camera(db);
    if (!cam || !cam.enabled || cam.id !== s.cameraId || !(await _inService(db))) return res.status(409).end();
    res.setHeader('X-Cotcam-Log', String(s.logId));
    return res.status(204).end();
  } catch (e) {
    console.error('[cot-cam] verify failed:', e.message);
    return res.status(500).end();
  }
});

// ── POST /api/cot-cam/failed — "neither way of opening it worked" (b714, 3 Dec) ──
// The tablet tells Wren after BOTH transports failed. Wren writes the access-log row with
// the reason and makes ONE task for the owner per outage day. The page only says "the
// office has been told" when this answers office_told. Codes only: no free text, no names.
const FAIL_CODES = new Set(['webrtc_no_answer', 'webrtc_no_picture', 'webrtc_off', 'gateway_session',
  'gateway_closed', 'gateway_timeout', 'gateway_error', 'no_codec', 'timeout', 'dropped']);
const OWNER_STAFF_ID = 1;
const _failHits = new Map();                                  // staff id -> recent report times
const _londonDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(d);

async function _outageTask(db, codes, cam) {
  const key = _camKey(cam && cam.key);
  const day = _londonDay();
  // cot_cam keeps its original ref; each Tapo gets its own task per outage day.
  const ref = key === CAMERA_KEY ? `cotcam-outage:${day}` : `cotcam-outage:${key}:${day}`;
  const which = key === CAMERA_KEY ? 'Cot cam' : `Cot cam (${cam.name})`;
  const nice = new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [ref]);   // two tablets at once: one task
    const had = await client.query(`SELECT id FROM tasks WHERE source = 'cot_cam' AND source_ref = $1 LIMIT 1`, [ref]);
    let id = had.rows[0] && had.rows[0].id;
    const created = !id;
    if (!id) {
      const text = `A Nest tablet could not get a picture from the Baby Room ${which.replace(/^Cot cam/, 'cot cam')} (${codes}). `
        + `Staff were told to check the babies in person. Check: ${CAMS[key].fix}; `
        + 'the tablet is on the nursery Wi-Fi. Every attempt is in the camera access log.';
      id = (await client.query(
        `INSERT INTO tasks (title, description, status, priority, due_date, owner_staff_id, source, source_ref, category)
         VALUES ($1, $2, 'open', 'urgent', $3, $4, 'cot_cam', $5, 'nursery') RETURNING id`,
        [`${which} is not connecting on Nest (${nice})`, text, day, OWNER_STAFF_ID, ref])).rows[0].id;
    }
    await client.query('COMMIT');
    return { id, created };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

router.post('/failed', authenticate, express.json({ limit: '2kb' }), async (req, res) => {
  const codes = [req.body?.webrtc, req.body?.reason].map((c) => String(c || '')).filter((c) => FAIL_CODES.has(c));
  if (!codes.length) return res.status(400).json({ error: 'bad_reason' });
  const key = _camKey(req.body?.cam);
  try {
    const db = getPool();
    const cam = await _camera(db, key);
    const ok = await _admit(req, res, db, cam, 'view_cot_cam_failed');
    if (ok.refused) return;
    const now = Date.now();
    const hits = (_failHits.get(req.user.id) || []).filter((t) => now - t < 10 * 60_000);
    if (hits.length >= 10) return res.status(429).json({ error: 'too_many', office_told: false });
    hits.push(now); _failHits.set(req.user.id, hits);
    await _audit(req, { action: 'view_cot_cam_failed', cameraId: cam.id, granted: true,
      reason: `FAILED: no picture (${codes.join(', ')}); camera=${key}; ${ok.may.why}; ${ok.here.why}` });
    const task = await _outageTask(db, codes.join(', '), cam);
    res.json({ office_told: true, new_task: task.created });
  } catch (e) {
    console.error('[cot-cam] failure report failed:', e.message);
    res.status(500).json({ error: 'report_failed', office_told: false });
  }
});

// ── b714: pan / tilt and saved positions (/api/cot-cam/ptz…), behind the same _admit() ──
const ptz = require('./cot-cam-ptz')(router,
  { getPool, authenticate, hasRole, _settings, _camera, _admit, _inService, DEV_DB });

module.exports = router;
module.exports._ptz = ptz;
module.exports.gatewayWsOrigin = gatewayWsOrigin;
module.exports._test = { _mayView, _gatewayOrigin, _tokens, _atNursery, CAMS, _camKey };
