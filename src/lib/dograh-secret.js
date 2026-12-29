'use strict';
const crypto = require('crypto');

function isDevDb() {
  return /_dev$/i.test(String(process.env.PG_DB || process.env.PG_DATABASE || ''));
}

/** True when the request carries an x-dograh-secret header at all (right or wrong). */
function isDograh(req) {
  return !!(req && req.headers && req.headers['x-dograh-secret']);
}

/** True only for a request holding the right Dograh secret, where Dograh is allowed to call. */
function dograhSecretOk(req) {
  const want = String(process.env.DOGRAH_WEBHOOK_SECRET || '');
  if (!want) return false;
  if (!isDevDb() && String(process.env.DOGRAH_TOOLS_LIVE || '').toLowerCase() !== 'true') return false;
  const got = String((req && req.headers && req.headers['x-dograh-secret']) || '');
  const a = Buffer.from(got), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { dograhSecretOk, isDograh, isDevDb };
