'use strict';
/**
 * store.js — b552 (2026-11-04). Wren Phone's configuration and its secrets.
 *
 * Two tables, deliberately separate:
 *   ladn.phone_settings  encrypted provider credentials (AES-256-GCM via
 *                        src/lib/field-crypto.js, namespace 'phone' — the same
 *                        helper payment-settings.js uses, so there is not a
 *                        second key-derivation scheme in the codebase).
 *   ladn.phone_config    everything a human edits and is allowed to read back:
 *                        hours, step timeouts, caps, recording policy.
 *
 * Keeping them apart is what lets GET /api/phone/settings return the whole
 * configuration to the Phone page without a per-field redaction pass. A secret
 * is never in phone_config, so it can never leak through a screen that forgot
 * to mask it.
 *
 * JWT_SECRET is the key root for the credential table. Never rotate it casually
 * — rotating it makes every stored credential undecryptable (and the same is
 * true of payment_settings, which is why the rule exists).
 */

const { getPool } = require('../../db/pool');
const fieldCrypto = require('../field-crypto');

const NS = 'phone';

/** Credential keys. Anything not on this list is refused, so a typo in a POST
 *  body cannot quietly create a shadow setting nothing reads. */
const CREDENTIAL_KEYS = [
  // Twilio: three values (research §2.2 — the honest "paste a key" is three).
  'twilio_account_sid',   // ACxxxxxxxx — the account, not a secret on its own
  'twilio_api_key_sid',   // SKxxxxxxxx
  'twilio_api_key_secret',
  'twilio_auth_token',    // only needed to VERIFY webhook signatures; see note in twilio.js
  'twilio_twiml_app_sid', // APxxxxxxxx — written by applyPlan, read by accessToken
  'twilio_phone_sid',     // PNxxxxxxxx — the number Apply pointed at Wren
  // Telnyx (stub provider): one v2 API key.
  'telnyx_api_key',
  // Simulator: a shared secret so its "webhooks" are signed like the real ones.
  'simulator_secret',
  // b573 (2026-11-09): the coturn-style time-limited TURN credential's shared
  // secret (the 'use-auth-secret' scheme). Minted per call, never stored per
  // device — see src/lib/phone/app-calls.js mintTurnCredential(). Absent =
  // STUN-only ICE, which is the default.
  'turn_secret',
];

const CONFIG_KEYS = [
  'provider', 'enabled', 'hours', 'out_of_hours', 'presence_window_s',
  'recording', 'outbound', 'caller_id', 'voicemail_recipients',
  'public_base_url',   // what the provider should call back on (set by Apply preview)
  'manager_mobile',    // for the static fallback TwiML text only; never auto-dialled
  // b573 (2026-11-09) — app-to-app (WebRTC) calls. All three switches default
  // OFF: with them off the build is invisible (no new button, no new stream).
  'app_calls_enabled',          // staff ↔ staff, staff ↔ tablet
  'app_calls_parents',          // the parents app's "Call the nursery"
  'app_calls_parent_keyperson', // the extra "<child>'s key person" target
  'app_call_ring_timeout_s',    // how long a single app-call step rings before falling through
  'ice_servers',                // [{urls, username?, credential?}] — STUN by default
  'turn_urls',                  // TURN server URL(s) for the minted-credential scheme; unset = no TURN
];

const DEFAULTS = {
  provider: 'simulator',
  enabled: false,
  hours: { mon: ['08:00', '18:00'], tue: ['08:00', '18:00'], wed: ['08:00', '18:00'],
           thu: ['08:00', '18:00'], fri: ['08:00', '18:00'], sat: null, sun: null },
  out_of_hours: { mode: 'voicemail', greeting: null },
  presence_window_s: 75,
  recording: { enabled: false, announcement: null, retention_days: null },
  outbound: { enabled: true, allow: ['uk_landline', 'uk_mobile'],
              daily_call_cap: 120, daily_cost_cap_gbp: 15, per_user_per_hour: 30 },
  caller_id: null,
  voicemail_recipients: [],
  public_base_url: null,
  manager_mobile: null,
  // b573 defaults — see CONFIG_KEYS above for what each one gates.
  app_calls_enabled: false,
  app_calls_parents: false,
  app_calls_parent_keyperson: false,
  app_call_ring_timeout_s: 25,
  ice_servers: [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
  ],
  turn_urls: null,
};

// ── Config ───────────────────────────────────────────────────────────────────

/** The whole configuration, defaults filled in. Never contains a secret. */
async function getConfig() {
  const out = { ...DEFAULTS };
  try {
    const { rows } = await getPool().query(
      'SELECT key, value FROM phone_config WHERE key = ANY($1)', [CONFIG_KEYS]);
    for (const r of rows) out[r.key] = r.value;
  } catch (_) { /* a missing table reads as defaults — the feature is off, not broken */ }
  return out;
}

async function getConfigValue(key, fallback) {
  if (!CONFIG_KEYS.includes(key)) throw new Error(`phone store: unknown config key ${key}`);
  try {
    const { rows } = await getPool().query('SELECT value FROM phone_config WHERE key=$1', [key]);
    if (!rows.length) return fallback !== undefined ? fallback : DEFAULTS[key];
    return rows[0].value;
  } catch (_) {
    return fallback !== undefined ? fallback : DEFAULTS[key];
  }
}

async function setConfigValue(key, value, staffId) {
  if (!CONFIG_KEYS.includes(key)) throw new Error(`phone store: unknown config key ${key}`);
  await getPool().query(`
    INSERT INTO phone_config (key, value, updated_at, updated_by)
    VALUES ($1, $2::jsonb, now(), $3)
    ON CONFLICT (key) DO UPDATE SET value=$2::jsonb, updated_at=now(), updated_by=$3
  `, [key, JSON.stringify(value === undefined ? null : value), staffId || null]);
}

// ── Credentials ──────────────────────────────────────────────────────────────

async function getCredential(key) {
  if (!CREDENTIAL_KEYS.includes(key)) throw new Error(`phone store: unknown credential ${key}`);
  try {
    const { rows } = await getPool().query(
      'SELECT enc_value, iv, tag FROM phone_settings WHERE key=$1', [key]);
    if (!rows.length || !rows[0].enc_value) return null;
    return fieldCrypto.decrypt(rows[0].enc_value, rows[0].iv, rows[0].tag, NS);
  } catch (_) {
    return null;
  }
}

async function setCredential(key, value) {
  if (!CREDENTIAL_KEYS.includes(key)) throw new Error(`phone store: unknown credential ${key}`);
  if (value === null || value === '') {
    await getPool().query(
      `INSERT INTO phone_settings (key, enc_value, iv, tag, updated_at)
       VALUES ($1, NULL, NULL, NULL, now())
       ON CONFLICT (key) DO UPDATE SET enc_value=NULL, iv=NULL, tag=NULL, updated_at=now()`, [key]);
    return;
  }
  const { enc_value, iv, tag } = fieldCrypto.encrypt(value, NS);
  await getPool().query(`
    INSERT INTO phone_settings (key, enc_value, iv, tag, updated_at)
    VALUES ($1, $2, $3, $4, now())
    ON CONFLICT (key) DO UPDATE SET enc_value=$2, iv=$3, tag=$4, updated_at=now()
  `, [key, enc_value, iv, tag]);
}

/** All credentials for a provider, decrypted. Server-side only — never responded with. */
async function getCredentials(prefix) {
  const keys = CREDENTIAL_KEYS.filter(k => k.startsWith(prefix + '_'));
  const out = {};
  for (const k of keys) out[k.slice(prefix.length + 1)] = await getCredential(k);
  return out;
}

/** Last 4 characters only — what the Connect page is allowed to show. */
function mask(value) {
  if (!value) return null;
  const s = String(value);
  if (s.length <= 6) return '••••••';
  return '••••••' + s.slice(-4);
}

/** Which credentials are present, masked, plus when each was last written. */
async function credentialStatus() {
  let rows = [];
  try {
    ({ rows } = await getPool().query(
      'SELECT key, enc_value, iv, tag, updated_at FROM phone_settings WHERE key = ANY($1)',
      [CREDENTIAL_KEYS]));
  } catch (_) { rows = []; }
  const out = {};
  for (const key of CREDENTIAL_KEYS) {
    const row = rows.find(r => r.key === key);
    let masked = null;
    if (row && row.enc_value) {
      try { masked = mask(fieldCrypto.decrypt(row.enc_value, row.iv, row.tag, NS)); }
      catch (_) { masked = '(cannot decrypt)'; }
    }
    out[key] = { set: Boolean(masked), masked, updated_at: row ? row.updated_at : null };
  }
  return out;
}

module.exports = {
  CREDENTIAL_KEYS, CONFIG_KEYS, DEFAULTS,
  getConfig, getConfigValue, setConfigValue,
  getCredential, setCredential, getCredentials, credentialStatus, mask,
};
