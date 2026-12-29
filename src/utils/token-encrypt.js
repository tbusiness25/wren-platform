'use strict';
// AES-256-GCM token encryption/decryption.
// Key source: WREN_ENCRYPTION_KEY env var (64-char hex = 32-byte key).
// Stored format: "<ivHex>:<ciphertextHex>:<tagHex>"

const crypto = require('crypto');

function getKey() {
  const k = process.env.WREN_ENCRYPTION_KEY;
  if (!k || k.length !== 64) throw new Error('WREN_ENCRYPTION_KEY must be a 64-char hex string');
  return Buffer.from(k, 'hex');
}

function encrypt(plaintext) {
  if (!plaintext) return null;
  const key = getKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${enc.toString('hex')}:${tag.toString('hex')}`;
}

function _decryptWith(key, ivHex, cipherHex, tagHex) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return decipher.update(Buffer.from(cipherHex, 'hex')) + decipher.final('utf8');
}

// b695: WREN_ENCRYPTION_KEY_PREVIOUS (comma-separated 64-hex keys) is tried, decrypt-only,
// when the current key does not open a value — so rotating WREN_ENCRYPTION_KEY cannot
// strand a Xero / Yoto / Wren Chat token before the re-encrypt has run.
function _previousKeys() {
  return String(process.env.WREN_ENCRYPTION_KEY_PREVIOUS || '').split(',')
    .map(s => s.trim()).filter(s => /^[0-9a-fA-F]{64}$/.test(s)).map(s => Buffer.from(s, 'hex'));
}

function decrypt(stored) {
  if (!stored) return null;
  const [ivHex, cipherHex, tagHex] = stored.split(':');
  if (!ivHex || !cipherHex || !tagHex) throw new Error('Invalid encrypted token format');
  const key = getKey();
  try { return _decryptWith(key, ivHex, cipherHex, tagHex); }
  catch (e) {
    for (const k of _previousKeys()) {
      try { return _decryptWith(k, ivHex, cipherHex, tagHex); } catch (_) { /* next */ }
    }
    throw e;
  }
}

/** b695: 'current' | 'previous' | 'none' | 'not-encrypted' — never returns the plaintext. */
function rootOf(stored) {
  if (!stored || !/^[0-9a-f]{24}:[0-9a-f]*:[0-9a-f]{32}$/i.test(stored)) return 'not-encrypted';
  const [ivHex, cipherHex, tagHex] = stored.split(':');
  try { _decryptWith(getKey(), ivHex, cipherHex, tagHex); return 'current'; } catch (_) { /* previous? */ }
  for (const k of _previousKeys()) {
    try { _decryptWith(k, ivHex, cipherHex, tagHex); return 'previous'; } catch (_) { /* next */ }
  }
  return 'none';
}

module.exports = { encrypt, decrypt, rootOf };
