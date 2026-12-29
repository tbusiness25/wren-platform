'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// b693 — identity documents are encrypted on disk.
//
// A photograph of a birth certificate is the most valuable file Wren holds for
// the shortest time. It is written to disk as AES-256-GCM ciphertext, so a copy
// of the data folder (a stolen disk, a stray rsync, a backup that should not
// have included it) holds nothing readable without the key.
//
// THE KEY IS ITS OWN KEY: WREN_DOCS_KEY. Never JWT_SECRET, and never derived
// from it. JWT_SECRET is rotated when a login is compromised; a document key
// that hung off it would make every stored file unreadable on that day, and
// would make "someone who can sign a token" the same person as "someone who can
// read a birth certificate".
//
// WHERE THE KEY COMES FROM
//   1. process.env.WREN_DOCS_KEY          (production: the only source)
//   2. on a non-production database only: a key file made on first use under
//      the data folder. editions/ladn/.env is shared by prod and dev, so there
//      is no env change that reaches dev alone; this is how dev gets a key
//      without arming prod.
//
// Production with a short or JWT-equal key refuses to start (assertAtStartup,
// called from editions/ladn/server-unified.js). With NO key it starts, warns, and
// both upload routes refuse identity documents (rc6, b701).
//
// FILE FORMAT   "WRENDOC1" (8) | iv (12) | tag (16) | ciphertext
// ─────────────────────────────────────────────────────────────────────────────

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAGIC = Buffer.from('WRENDOC1', 'ascii');
const MIN_KEY_CHARS = 32;

/** Production = the live nursery database. Dev runs on wren_dev. */
function isProduction() {
  if (process.env.NODE_ENV === 'production') return true;
  return String(process.env.PG_DB || '') === 'wren';
}

function devKeyFile() {
  const base = process.env.PERSON_DOC_BASE || path.join(__dirname, '../../data/person-documents');
  return path.join(path.dirname(base), 'keys', 'wren-docs-dev.key');
}

let _key = null;      // 32 bytes
let _source = null;   // 'env' | 'dev-file'

/** Why the configured key cannot be used, or null if it can. */
function keyProblem() {
  const raw = process.env.WREN_DOCS_KEY;
  if (!raw) return 'WREN_DOCS_KEY is not set';
  if (raw.length < MIN_KEY_CHARS) return `WREN_DOCS_KEY is too short (needs ${MIN_KEY_CHARS} characters or more)`;
  if (process.env.JWT_SECRET && raw === process.env.JWT_SECRET) return 'WREN_DOCS_KEY must not be the same as JWT_SECRET';
  return null;
}

function loadKey() {
  if (_key) return _key;
  const problem = keyProblem();
  if (!problem) {
    _key = crypto.createHash('sha256').update('wren-docs-v1:' + process.env.WREN_DOCS_KEY).digest();
    _source = 'env';
    return _key;
  }
  if (isProduction()) throw new Error(`secure-docs: ${problem}`);
  // Dev only: a key file, made once.
  const file = devKeyFile();
  let raw = null;
  try { raw = fs.readFileSync(file, 'utf8').trim(); } catch (_) {}
  if (!raw || raw.length < MIN_KEY_CHARS) {
    raw = crypto.randomBytes(48).toString('hex');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, raw + '\n', { mode: 0o600 });
  }
  _key = crypto.createHash('sha256').update('wren-docs-v1:' + raw).digest();
  _source = 'dev-file';
  return _key;
}

/** Is there a usable key? Never throws. */
function available() {
  try { loadKey(); return true; } catch (_) { return false; }
}

function keySource() { return available() ? _source : null; }

/**
 * Called once at boot. In production a short or JWT-equal key stops the server
 * with a message that says what to do; a missing key only warns (uploads are
 * refused). Elsewhere it does nothing.
 */
function assertAtStartup() {
  if (!isProduction()) return { ok: true, production: false };
  const problem = keyProblem();
  if (!problem) return { ok: true, production: true };
  if (!process.env.WREN_DOCS_KEY) {
    console.warn('secure-docs: WREN_DOCS_KEY is not set. Identity-document uploads are refused until it is added to editions/ladn/.env (do this BEFORE switching id_docs_upload on).');
    return { ok: false, production: true };
  }
  console.error('');
  console.error('══════════════════════════════════════════════════════════════════════');
  console.error(' WREN WILL NOT START: ' + problem + '.');
  console.error(' Identity documents (Red Book, birth certificate) are encrypted with');
  console.error(' their own key. Add one line to editions/ladn/.env and restart:');
  console.error('   WREN_DOCS_KEY=<64 random characters, e.g. from: openssl rand -hex 48>');
  console.error(' It must not be JWT_SECRET. Keep a copy in the password vault: files');
  console.error(' encrypted with a lost key cannot be read again.');
  console.error('══════════════════════════════════════════════════════════════════════');
  console.error('');
  process.exit(1);
  return { ok: false, production: true };   // unreachable; keeps the shape honest
}

function encrypt(plain) {
  const key = loadKey();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
}

function isEncrypted(buf) {
  return !!buf && buf.length > MAGIC.length + 28 && buf.subarray(0, MAGIC.length).equals(MAGIC);
}

function decrypt(buf) {
  if (!isEncrypted(buf)) throw new Error('secure-docs: not an encrypted document');
  const key = loadKey();
  const iv = buf.subarray(8, 20);
  const tag = buf.subarray(20, 36);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(buf.subarray(36)), d.final()]);
}

/** Write `plain` to `file` encrypted. Returns the bytes written. */
function writeEncrypted(file, plain) {
  const out = encrypt(plain);
  fs.writeFileSync(file, out, { mode: 0o600 });
  return out.length;
}

/** Read a stored document back, decrypting if it is one of ours. */
function readStored(file) {
  const buf = fs.readFileSync(file);
  return isEncrypted(buf) ? decrypt(buf) : buf;
}

module.exports = {
  isProduction, keyProblem, available, keySource, assertAtStartup,
  encrypt, decrypt, isEncrypted, writeEncrypted, readStored,
};
