'use strict';
/* ===========================================================================
 * clock-devices.js — b310 (2026-09-10)
 *
 * Who is allowed to write a timesheet, and which way their taps count.
 *
 * POST /api/clockin/dahua-webhook is PUBLIC AND UNAUTHENTICATED — the door intercom
 * cannot send a JWT, and CLAUDE.md documents the endpoint as such. That is fine
 * for a doorbell relay and NOT fine for the record that decides what people are
 * paid. So the gate is moved from "who is calling" to "which reader is this":
 *
 *   resolve(body, req)  → a ladn.clock_devices row, or null
 *   null ⇒ 403, nothing written, nothing logged beyond the device id.
 *
 * MATCH ORDER
 *   1. an explicit device id in the payload (Dahua sends SN / DeviceID / MachineName)
 *   2. a door-name alias (the VTO on the gate sends DoorName: "Main Entrance")
 *   3. the source IP (the VTO is 192.0.2.10 on the nursery LAN)
 * First match wins. Inactive rows never match — deactivating a reader in Roost is
 * how a stolen or replaced reader is taken out of service, and it must take effect
 * without a deploy.
 *
 * FOB IDS ARE CREDENTIALS
 * A Mifare Classic 1K UID is all you need to clone the fob. It is stored ONCE, in
 * ladn.staff_fobs, because that table IS the registry of which card belongs to
 * whom. Everywhere else — every clock event, every log line, every audit blob —
 * carries hashFob(uid) instead, and maskFob(uid) is what a human is shown.
 *
 * RATE LIMITING
 * In-memory, per device and global. The webhook is on the public internet path,
 * so an unbounded POST loop from a compromised reader could otherwise write
 * thousands of rows into an employment record. Deliberately NOT in the DB: a rate
 * limiter that needs a round-trip to decide whether to allow a round-trip is not
 * a rate limiter, and wren-ladn is a single process (same reasoning as
 * src/lib/fob-enrol.js).
 * ===========================================================================*/

const crypto = require('crypto');

// ── Credential handling ──────────────────────────────────────────────────────

/**
 * The salt. FOB_HASH_SALT if set; JWT_SECRET otherwise, because it is present in
 * every environment Wren runs in and is never rotated casually. The hash only has
 * to be stable and unguessable — it is never used as a lookup key against an
 * external system.
 */
function _salt() {
  return process.env.FOB_HASH_SALT || process.env.JWT_SECRET || 'wren-fob-unsalted';
}

/** sha256(salt || uid) as 64 lowercase hex. This is what goes in the events table. */
function hashFob(uid) {
  const u = String(uid || '').toUpperCase().trim();
  if (!u) return null;
  return crypto.createHash('sha256').update(_salt() + '|' + u).digest('hex');
}

/**
 * What a human is shown: '••••C3D4'. Enough to tell two fobs on a keyring apart,
 * not enough to clone one. Used in Telegram alerts and on screen.
 */
function maskFob(uid) {
  const u = String(uid || '').toUpperCase().trim();
  if (!u) return '—';
  return u.length <= 4 ? '•'.repeat(u.length) : '••••' + u.slice(-4);
}

/**
 * Strip card numbers out of a payload before it is stored as audit meta.
 * The Dahua body arrives with CardNo in it and used to be written verbatim into
 * staff_clock_events.source_raw — an audit column is exactly where a credential
 * must not be. Keys are matched case-insensitively, at every depth.
 */
const CARD_KEY = /^(cardno|card_no|cardnumber|card_number|rfid|uid|fob_uid|cardid|card_id)$/i;
function scrubRaw(obj, depth = 0) {
  if (obj == null || depth > 6) return obj;
  if (Array.isArray(obj)) return obj.map(v => scrubRaw(v, depth + 1));
  if (typeof obj !== 'object') return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (CARD_KEY.test(k)) { out[k] = '[redacted]'; continue; }
    out[k] = (v && typeof v === 'object') ? scrubRaw(v, depth + 1) : v;
  }
  return out;
}

async function webhookSecret(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'dahua_webhook_secret'`);
    const v = String((rows[0] && rows[0].value) || '').trim();
    if (v) return v;
  } catch (e) { /* settings table absent (a bare demo schema): fall through */ }
  return String(process.env.DAHUA_WEBHOOK_SECRET || '').trim();
}
/** Constant-time-ish compare — these are short strings, but never use === on a secret. */
function _secretsMatch(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b)); } catch (_) { return false; }
}
/**
 * @returns {{ok:true}|{ok:false, reason:string}}
 */
function checkWebhookAuth(req, secret) {
  if (!secret) return { ok: false, reason: 'no_secret_configured' };
  const headerVal = req.headers?.['x-webhook-secret'];
  if (headerVal && _secretsMatch(String(headerVal), secret)) return { ok: true };
  const authHdr = req.headers?.['authorization'] || '';
  if (authHdr.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(authHdr.slice(6), 'base64').toString('utf8');
      const pass = decoded.slice(decoded.indexOf(':') + 1);
      if (_secretsMatch(pass, secret)) return { ok: true };
    } catch (_) { /* malformed header: fall through to refusal */ }
  }
  return { ok: false, reason: 'bad_secret' };
}

// ── Device resolution ────────────────────────────────────────────────────────

/** Pull a device id out of whatever the reader called the field. */
function deviceIdFrom(body) {
  if (!body || typeof body !== 'object') return null;
  const v = body.device_id || body.deviceId || body.DeviceID || body.DeviceId
         || body.SN || body.sn || body.SerialNumber || body.serial
         || body.MachineName || body.machine_name || body.ReaderID || body.reader_id;
  const s = String(v || '').trim();
  return s ? s.slice(0, 120) : null;
}

/** Pull the door/reader name out of whatever the reader called the field. */
function doorNameFrom(body) {
  if (!body || typeof body !== 'object') return null;
  const v = body.DoorName || body.door_name || body.doorName || body.Door || body.door
         || body.Location || body.location;
  const s = String(v || '').trim();
  return s ? s.slice(0, 120) : null;
}

/**
 * The caller's IP, through nginx / Cloudflare.
 *
 * b580: this used to take the FIRST entry of X-Forwarded-For, which is
 * whatever the CLIENT itself put in that header — nginx's own config here is
 * `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for`, which APPENDS
 * nginx's real $remote_addr rather than replacing a client-supplied value. So
 * a forged request carrying `X-Forwarded-For: 192.0.2.10` arrived at nginx
 * as `192.0.2.10, <attacker's real IP>`, and the old code read the first
 * (forged) segment straight back out — the IP check believed whatever the
 * attacker claimed. The LAST entry is always the thing nginx itself observed
 * and cannot be supplied by the caller. CF-Connecting-IP is unaffected (it is
 * written at Cloudflare's edge, not by nginx, and Cloudflare's edge strips any
 * client-supplied copy before a request ever reaches the tunnel) and stays
 * first in priority when present.
 */
function clientIp(req) {
  if (!req) return null;
  // Port to release (10 Nov): b580's dev copy still put CF-Connecting-IP first
  // for ANY caller, so a forged `CF-Connecting-IP: 192.0.2.10` from a LAN or
  // Tailscale device would have passed sourceAllowed() below. The shared
  // resolver believes that header only from cloudflared (via nginx) and reads
  // X-Forwarded-For only from nginx's /api/ locations.
  const ip = require('./client-ip').clientIp(req);
  return (ip && ip !== 'unknown') ? ip : null;
}

const DEFAULT_ALLOWED_SOURCES = ['192.0.2.10', '127.0.0.1', '::1'];
function _configuredAllowedSources() {
  const extra = (process.env.DAHUA_ALLOWED_IPS || '').split(',').map((s) => s.trim()).filter(Boolean);
  return extra.length ? extra : DEFAULT_ALLOWED_SOURCES;
}
function _ipToInt(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip || '');
  if (!m) return null;
  const parts = m.slice(1, 5).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return parts.reduce((acc, p) => acc * 256 + p, 0);
}
/** One entry: an exact IP, or an IPv4 CIDR (a.b.c.d/n). */
function _ipMatches(entry, ip) {
  const e = String(entry || '').trim();
  if (!e || !ip) return false;
  if (e === ip) return true;
  const cidr = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/.exec(e);
  if (!cidr) return false;
  const base = _ipToInt(cidr[1]); const bits = Number(cidr[2]); const target = _ipToInt(ip);
  if (base == null || target == null || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (base & mask) === (target & mask);
}
/** Per-device ip_allow wins if the row configures one; else the site-wide list. */
function sourceAllowed(device, ip) {
  if (!ip) return false;
  const perDevice = (device && device.ip_allow) || [];
  const list = perDevice.length ? perDevice : _configuredAllowedSources();
  return list.some((entry) => _ipMatches(entry, ip));
}

/**
 * Find the device this tap came from.
 * @returns {{device: object|null, matched_on: string|null, tried: object}}
 */
async function resolve(db, body, req) {
  const wantId   = deviceIdFrom(body);
  const wantDoor = doorNameFrom(body);
  const ip       = clientIp(req);
  const tried    = { device_id: wantId, door_name: wantDoor, ip };

  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT id, device_id, label, direction, location, kind, aliases, ip_allow, is_active
         FROM clock_devices WHERE is_active = true`
    ));
  } catch (e) {
    // Table missing (a demo schema, or the migration has not run here). Fail
    // CLOSED — an unauthenticated endpoint must not become open because a table
    // is absent.
    if (e.code === '42P01') return { device: null, matched_on: null, tried, reason: 'clock_devices table missing' };
    throw e;
  }

  let candidate = null, matchedOn = null;
  if (wantId) {
    const hit = rows.find(r => r.device_id.toLowerCase() === wantId.toLowerCase());
    if (hit) { candidate = hit; matchedOn = 'device_id'; }
  }
  if (!candidate && wantDoor) {
    const want = wantDoor.toLowerCase();
    const hit = rows.find(r => (r.aliases || []).some(a => String(a).trim().toLowerCase() === want)
                            || r.device_id.toLowerCase() === want
                            || String(r.label).trim().toLowerCase() === want);
    if (hit) { candidate = hit; matchedOn = 'door_name'; }
  }
  if (!candidate && ip) {
    const hit = rows.find(r => (r.ip_allow || []).some(a => String(a).trim() === ip));
    if (hit) { candidate = hit; matchedOn = 'ip'; }
  }
  if (!candidate) return { device: null, matched_on: null, tried, reason: 'no active clock_devices row matches' };
  // b580: a device_id or door_name match is not enough on its own — the tap
  // must also have come from a source this device (or the site) trusts.
  if (!sourceAllowed(candidate, ip)) {
    return { device: null, matched_on: null, tried, reason: 'source_not_allowed' };
  }
  return { device: candidate, matched_on: matchedOn, tried };
}

/**
 * Which way does a tap on this device count?
 * 'in' / 'out' are fixed by the reader — that is the whole design. 'both' falls
 * back to the pre-b310 toggle, which is what a single-reader setting has to do.
 */
function directionFor(device) {
  const d = String(device?.direction || 'both').toLowerCase();
  return (d === 'in' || d === 'out') ? d : 'both';
}

// ── Rate limiting ────────────────────────────────────────────────────────────
// Fixed windows, cheap and predictable. Numbers are sized for a nursery: 18 staff,
// two readers, a busy minute at 8am is maybe 10 taps.
const LIMITS = {
  perDevicePerMin: 40,     // one reader
  globalPerMin: 120,       // everything
  unknownPerIpPerMin: 10,  // a caller that has not matched a device yet
};
const _buckets = new Map();   // key -> { windowStart, count }

function _take(key, limit) {
  const now = Date.now();
  const win = Math.floor(now / 60000);
  const b = _buckets.get(key);
  if (!b || b.win !== win) { _buckets.set(key, { win, count: 1 }); return true; }
  if (b.count >= limit) return false;
  b.count += 1;
  return true;
}

/** Housekeeping so the map cannot grow without bound. */
function _sweep() {
  const win = Math.floor(Date.now() / 60000);
  for (const [k, b] of _buckets) if (b.win < win - 2) _buckets.delete(k);
}

/**
 * @returns {{ok:true}|{ok:false, scope:string}}
 */
function rateLimit({ deviceId, ip }) {
  if (_buckets.size > 500) _sweep();
  if (!_take('global', LIMITS.globalPerMin)) return { ok: false, scope: 'global' };
  if (deviceId) {
    if (!_take('dev:' + deviceId.toLowerCase(), LIMITS.perDevicePerMin)) return { ok: false, scope: 'device' };
  } else if (ip) {
    if (!_take('unk:' + ip, LIMITS.unknownPerIpPerMin)) return { ok: false, scope: 'unknown_ip' };
  }
  return { ok: true };
}

// ── Recent refusals, for the setup screen ────────────────────────────────────
// A ring buffer, not a table. A refused tap is a CONFIGURATION problem — the
// reader is calling itself something Wren has not been told about — and the
// person fixing it is stood at the reader watching Roost. It is deliberately not
// persisted: it holds no staff identity, needs no retention policy, and a restart
// clearing it is correct behaviour.
const _refusals = [];
function noteRefusal(entry) {
  _refusals.unshift({ ...entry, at: new Date().toISOString() });
  if (_refusals.length > 40) _refusals.length = 40;
}
function recentRefusals() { return _refusals.slice(); }

module.exports = {
  hashFob, maskFob, scrubRaw,
  deviceIdFrom, doorNameFrom, clientIp,
  resolve, directionFor,
  rateLimit, LIMITS,
  noteRefusal, recentRefusals,
  webhookSecret, checkWebhookAuth, sourceAllowed, // b580
};
