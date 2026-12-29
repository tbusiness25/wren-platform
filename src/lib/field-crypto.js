'use strict';
/**
 * field-crypto.js — b402 (2026-10-06).
 *
 * The AES-256-GCM helper, factored out of src/lib/payment-settings.js so the
 * b402 encryption pilot (and anything after it) can encrypt a column at rest
 * without a second key-derivation scheme in the codebase. payment-settings.js
 * now calls this with namespace 'payments', reproducing its original key byte
 * for byte (sha256('payments:' + JWT_SECRET)) — existing encrypted settings
 * decrypt exactly as before.
 *
 * `namespace` scopes the derived key per call site (e.g. 'pii:staff.ni_number')
 * so two unrelated secrets never share a key, and a leaked namespace string
 * alone reveals nothing about the key.
 */

const crypto = require('crypto');

const ALGO = 'aes-256-gcm';

// b695 (2 Dec 2026): the root secret now comes from key-roots.js. Writes stay on
// the JWT_SECRET-derived key until FIELD_CRYPTO_ROOT=encryption-key is set; reads
// try every known root (WREN_ENCRYPTION_KEY, JWT_SECRET and their *_PREVIOUS), so
// a value decrypts on either side of the migration and of a later rotation.
const keyRoots = require('./key-roots');

function _key(namespace) {
  if (!namespace) throw new Error('field-crypto: namespace is required');
  return keyRoots.deriveKey(namespace, keyRoots.atRestWriteSecret());
}
function _readKeys(namespace) {
  if (!namespace) throw new Error('field-crypto: namespace is required');
  return keyRoots.atRestReadSecrets().map(s => keyRoots.deriveKey(namespace, s));
}

function encrypt(plain, namespace) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, _key(namespace), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { enc_value: enc.toString('hex'), iv: iv.toString('hex'), tag: tag.toString('hex') };
}

function _decryptWith(key, enc_value, iv, tag) {
  const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(iv, 'hex'));
  decipher.setAuthTag(Buffer.from(tag, 'hex'));
  return Buffer.concat([
    decipher.update(Buffer.from(enc_value, 'hex')),
    decipher.final(),
  ]).toString('utf8');
}

function decrypt(enc_value, iv, tag, namespace) {
  const keys = _readKeys(namespace);
  let firstErr;
  for (const k of keys) {
    try { return _decryptWith(k, enc_value, iv, tag); } catch (e) { firstErr = firstErr || e; }
  }
  throw firstErr || new Error('field-crypto: no key is set');
}

/**
 * b695: which root a stored value is under, without returning the plaintext.
 * 'write' = the current write root, 'other' = a readable older root (needs
 * re-encrypting before that root is retired), 'none' = no known key opens it.
 */
function rootOf(enc_value, iv, tag, namespace) {
  const keys = _readKeys(namespace);
  for (let i = 0; i < keys.length; i++) {
    try { _decryptWith(keys[i], enc_value, iv, tag); return i === 0 ? 'write' : 'other'; } catch (_) { /* next */ }
  }
  return 'none';
}

module.exports = { encrypt, decrypt, rootOf, ALGO };
