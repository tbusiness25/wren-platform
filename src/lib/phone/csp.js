'use strict';
/**
 * csp.js — b552 (2026-11-04). The one CSP change Wren Phone needs, and why it
 * is not made until it is needed.
 *
 * The global helmet policy in editions/ladn/server-unified.js is
 * `connect-src 'self'`. The Twilio Voice JS SDK opens a WebSocket to
 * `wss://chunderw-*.twilio.com` and fetches from `eventgw.twilio.com`, so that
 * policy would block the phone — and the audio arrives as a MediaStream, which
 * needs `media-src blob:` since it otherwise falls back to `default-src 'self'`.
 *
 * TWO CHOICES, AND WHY THIS ONE
 * Widening the global policy for every page on every portal would weaken the
 * CSP of 1,500 pages for a feature nothing uses yet. Instead this middleware
 * appends the Twilio origins ONLY when:
 *   - the active provider is 'twilio' (so the simulator, which is same-origin
 *     SSE, changes nothing at all), AND
 *   - the response is an HTML document on a staff portal.
 * So on this build, with provider='simulator', the header is byte-identical to
 * before.
 *
 * The provider value is cached for 60s rather than read per request: this runs
 * on every page load on every portal, and a DB round trip there is a tax on
 * every screen in Wren.
 *
 * The SDK itself is vendored and same-origin (public/vendor/twilio-voice-2.18.5),
 * so script-src is NOT touched. That was the point of vendoring it.
 */

const SRC = 'https://*.twilio.com wss://*.twilio.com';

let _cache = { value: 'simulator', at: 0 };
const TTL_MS = 60000;

async function _provider() {
  if (Date.now() - _cache.at < TTL_MS) return _cache.value;
  let v = 'simulator';
  try {
    const { peekPool } = require('../../db/pool');
    const pool = peekPool();     // never creates a pool just to read a flag
    if (pool) {
      const { rows } = await pool.query(
        `SELECT key, value FROM phone_config WHERE key IN ('provider','enabled')`);
      const map = {};
      for (const row of rows) map[row.key] = row.value;
      // Only widen when a carrier is BOTH chosen and switched on.
      if (map.enabled === true && typeof map.provider === 'string') v = map.provider;
    }
  } catch (_) { v = 'simulator'; }
  _cache = { value: v, at: Date.now() };
  return v;
}

/** Drop the cache — called after the Connect page applies a provider. */
function invalidate() { _cache = { value: _cache.value, at: 0 }; }

const STAFF_PORTALS = new Set(['admin', 'hr', 'learning', 'ey']);

function phoneCsp() {
  return function (req, res, next) {
    if (!STAFF_PORTALS.has(req._portal)) return next();

    // Patch on the way out: the policy header is set by helmet (and rewritten
    // by the b508 nonce middleware) before a route runs, and the portal is
    // already known here.
    const origEnd = res.end;
    let patched = false;
    res.end = function (...args) {
      if (!patched) {
        patched = true;
        try {
          const ct = String(res.getHeader('Content-Type') || '');
          const csp = String(res.getHeader('Content-Security-Policy') || '');
          if (csp && /html/i.test(ct) && _cache.value === 'twilio') {
            let out = csp;
            if (/connect-src/.test(out)) {
              out = out.replace(/connect-src ([^;]*)/, (m, v) => `connect-src ${v} ${SRC}`);
            } else {
              out += `; connect-src 'self' ${SRC}`;
            }
            if (!/media-src/.test(out)) out += "; media-src 'self' blob: mediastream:";
            res.setHeader('Content-Security-Policy', out);
          }
        } catch (_) { /* never let a header rewrite break a response */ }
      }
      return origEnd.apply(res, args);
    };

    // Refresh the cached provider out of band so the check above stays sync.
    _provider().catch(() => {});
    next();
  };
}

module.exports = { phoneCsp, invalidate, SRC };
