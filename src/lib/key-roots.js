'use strict';
/**
 * key-roots.js — b695 (2 Dec 2026). One place that says which secret each job uses.
 *
 * WHY: JWT_SECRET used to be the login key AND the root of the data-at-rest keys,
 * the fob salt, the reply-token HMAC and more. Rotating it on 9 Oct 2026 broke
 * payments, open banking and every tablet. After b695 each job has its own name:
 *
 *   login tokens ............ JWT_SECRET                       (rotate = people sign in again)
 *   data at rest ............ WREN_ENCRYPTION_KEY              (field-crypto, open banking, Twinkl, phone)
 *   tablet device tokens .... JWT_SECRET, verify-only fallbacks DEVICE_TOKEN_PREVIOUS_SECRET + JWT_SECRET_PREVIOUS
 *   parent reply tokens ..... PARENT_REPLY_SECRET              (pinned; lives in old email threads)
 *   fob hashes .............. FOB_HASH_SALT                    (pinned)
 *   slot-interest hashes .... SLOT_INTEREST_SALT               (pinned)
 *   children's-area PINs .... CHILDRENS_AREA_SALT              (pinned)
 *   stable pseudonyms ....... PSEUDONYM_SALT                   (pinned)
 *
 * Every pinned name falls back to JWT_SECRET when unset, so deploying this file
 * changes nothing until `wren-secrets separate` pins them.
 *
 * DATA AT REST — deploying this changes nothing either:
 *   - WRITES use the JWT_SECRET-derived key until FIELD_CRYPTO_ROOT=encryption-key
 *     is set (wren-secrets sets it in the same step as the re-encrypt).
 *   - READS try every known root, so a row decrypts whichever side of the
 *     migration it is on. That is what makes the migration safe to stop half way.
 *
 * `*_PREVIOUS` values are comma-separated lists and are VERIFY/DECRYPT ONLY:
 * nothing is ever signed or encrypted with one.
 *
 * Nothing in this file logs or returns a secret to a caller outside the process.
 */
const crypto = require('crypto');

function _list(name) {
  return String(process.env[name] || '').split(',').map(s => s.trim()).filter(Boolean);
}
function _uniq(arr) {
  const seen = new Set(); const out = [];
  for (const v of arr) { if (v && !seen.has(v)) { seen.add(v); out.push(v); } }
  return out;
}

// ── data at rest ─────────────────────────────────────────────────────────────
function atRestWriteRootName() {
  return (process.env.WREN_ENCRYPTION_KEY && process.env.FIELD_CRYPTO_ROOT === 'encryption-key')
    ? 'WREN_ENCRYPTION_KEY' : 'JWT_SECRET';
}
function atRestWriteSecret() {
  const s = process.env[atRestWriteRootName()];
  if (!s) throw new Error('key-roots: no data-at-rest key (JWT_SECRET / WREN_ENCRYPTION_KEY) is set');
  return s;
}
/** Every root a stored value may have been encrypted under, write root first. */
function atRestReadSecrets() {
  return _uniq([
    process.env[atRestWriteRootName()],
    process.env.WREN_ENCRYPTION_KEY,
    process.env.JWT_SECRET,
    ..._list('WREN_ENCRYPTION_KEY_PREVIOUS'),
    ..._list('JWT_SECRET_PREVIOUS'),
  ]);
}
/** The one derivation: sha256('<namespace>:<secret>') — byte for byte what b402 shipped. */
function deriveKey(namespace, secret) {
  if (!namespace) throw new Error('key-roots: namespace is required');
  return crypto.createHash('sha256').update(`${namespace}:${secret}`).digest();
}

// ── signed tokens that are NOT login sessions ────────────────────────────────
/** Secrets a tablet device token may be signed with (first = the signing key). */
function deviceTokenVerifySecrets() {
  return _uniq([process.env.JWT_SECRET, ..._list('DEVICE_TOKEN_PREVIOUS_SECRET'), ..._list('JWT_SECRET_PREVIOUS')]);
}
/** Previous login keys, for long-lived LINK tokens only (never a login session). */
function previousLoginSecrets() { return _list('JWT_SECRET_PREVIOUS'); }

// ── pinned salts and HMAC keys ───────────────────────────────────────────────
/** The pinned value, else JWT_SECRET (the pre-b695 behaviour), else `fallback`. */
function pinned(name, fallback) {
  return process.env[name] || process.env.JWT_SECRET || fallback || '';
}
/** [signing secret, ...verify-only]. `name`_PREVIOUS and JWT_SECRET are verify-only. */
function hmacSecrets(name) {
  return _uniq([pinned(name), process.env.JWT_SECRET, ..._list(name + '_PREVIOUS'), ..._list('JWT_SECRET_PREVIOUS')]);
}

/** Names only — what the Keys page and the CLI report. Never a value. */
function describe() {
  const set = (n) => !!process.env[n];
  return {
    at_rest_write_root: atRestWriteRootName(),
    at_rest_read_roots: atRestReadSecrets().length,
    encryption_key_set: set('WREN_ENCRYPTION_KEY'),
    pinned: {
      FOB_HASH_SALT: set('FOB_HASH_SALT'), SLOT_INTEREST_SALT: set('SLOT_INTEREST_SALT'),
      PARENT_REPLY_SECRET: set('PARENT_REPLY_SECRET'), CHILDRENS_AREA_SALT: set('CHILDRENS_AREA_SALT'),
      PSEUDONYM_SALT: set('PSEUDONYM_SALT'),
    },
    previous: {
      JWT_SECRET_PREVIOUS: _list('JWT_SECRET_PREVIOUS').length,
      DEVICE_TOKEN_PREVIOUS_SECRET: _list('DEVICE_TOKEN_PREVIOUS_SECRET').length,
      WREN_ENCRYPTION_KEY_PREVIOUS: _list('WREN_ENCRYPTION_KEY_PREVIOUS').length,
    },
  };
}

module.exports = {
  atRestWriteRootName, atRestWriteSecret, atRestReadSecrets, deriveKey,
  deviceTokenVerifySecrets, previousLoginSecrets, pinned, hmacSecrets, describe,
};
