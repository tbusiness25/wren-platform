'use strict';
// Wren IT (25 Dec 2026): ending a session, and locking a lost device.
//
// Until tonight nothing could end a signed-in session: a token works until it runs out, up to 12 hours. Two short lists change that,
// checked at the front door of every portal, before any router:
//   session_cutoffs            a staff token issued before not_before is refused (the person signs in again)
//   enrolled_devices.locked_at every request that carries that device's key is refused, sign-in included
//
// It fails safe. A request never waits for the database here and never asks it anything: it looks at two small lists in memory. They are
// read in the background every 10 seconds, and at once when they are changed. If the database is slow, down or missing the tables, the last
// lists stay in force; if they were never read, nobody is refused. So the worst a database hiccup can do is delay a lock, never lock
// anybody out. WREN_SESSION_GATE=off in the environment takes the whole check away without a new release.
const jwt = require('jsonwebtoken');
const { getPool } = require('../db/pool');
const deviceToken = require('../lib/device-token');

const EVERY_MS = 10 * 1000, GIVE_UP_MS = 5 * 1000;
let state = { at: 0, cut: new Map(), locked: new Set() };
let loading = null, lastErr = '', timer = null;

// A cut-off in the future is a wrong clock, not a decision, and is left out: it would keep somebody out until that moment came.
const LISTS = `SELECT staff_id::text AS id, extract(epoch FROM not_before) * 1000 AS ms FROM session_cutoffs WHERE not_before <= now() + interval '1 minute'
  UNION ALL SELECT device_uuid::text, NULL FROM enrolled_devices WHERE locked_at IS NOT NULL AND device_uuid IS NOT NULL`;
function refresh() {
  if (loading) return loading;
  let clock;
  const late = new Promise((_, no) => { clock = setTimeout(() => no(new Error('the database did not answer in 5 seconds')), GIVE_UP_MS); });
  const ask = Promise.resolve().then(() => getPool().query(LISTS)); ask.catch(() => {});
  loading = Promise.race([ask, late]).then(({ rows }) => {
    state = { at: Date.now(), cut: new Map(rows.filter(r => r.ms != null).map(r => [Number(r.id), Number(r.ms)])), locked: new Set(rows.filter(r => r.ms == null).map(r => r.id)) };
    if (lastErr) console.log('[it-sessions] lists read again');
    lastErr = '';
  }).catch(e => {
    if (e.message !== lastErr) console.error('[it-sessions] lists not read, the last ones stay in force:', e.message);
    lastErr = e.message;
  }).finally(() => { clearTimeout(clock); loading = null; });
  return loading;
}
/** After a change made here: wait for a read that was already on its way, then read again. */
const forget = async () => { if (loading) await loading; return refresh(); };
/** Start reading in the background. Never keeps a script alive. */
function start() { if (timer) return; refresh(); timer = setInterval(refresh, EVERY_MS); timer.unref(); }

function tokensOf(req) {
  const h = String(req.headers.authorization || '');
  const q = req.query && req.query.token;
  return [h.startsWith('Bearer ') ? h.slice(7) : '', req.headers['x-wren-token'], Array.isArray(q) ? q[0] : q].filter(t => typeof t === 'string' && t);
}

/** What a token says about itself, unproved. A broken one says nothing; it must never stop the next one being looked at. */
const peek = t => { try { return jwt.decode(t); } catch { return null; } };

/** Pure: is this decoded staff token older than the person's cut-off? */
function isCut(dec, cut) {
  if (!dec || dec.role === 'parent' || dec.id == null || !dec.iat) return false;
  const nb = cut.get(Number(dec.id));
  return nb != null && dec.iat * 1000 < nb;
}

function gate(req, res, next) {
  let no = null;
  try {
    if (state.locked.size) {
      const raw = deviceToken.tokenOf(req);
      const d = raw && deviceToken.verifyRaw(raw);
      if (d && d.device_uuid && state.locked.has(d.device_uuid)) no = [403, { error: 'device_locked', message: 'This device has been locked. Please give it to a manager.' }];
    }
    if (!no && state.cut.size) {
      for (const t of tokensOf(req)) {
        if (!isCut(peek(t), state.cut)) continue;          // cheap look first; the signature is only checked for somebody on the list
        let dec = null; try { dec = jwt.verify(t, process.env.JWT_SECRET); } catch { /* not a sign-in token: the route says so itself */ }
        if (isCut(dec, state.cut)) { no = [401, { error: 'session_ended', message: 'You have been signed out. Please sign in again.', login: '/login.html' }]; break; }
      }
    }
  } catch (e) { no = null; console.error('[it-sessions]', e.message); }
  if (!no) return next();
  if (no[0] === 401) res.setHeader('X-Wren-Login', 'required');
  return res.status(no[0]).json(no[1]);
}

/** End every session a member of staff has: signed-in pages, and the devices that remember them. */
async function endSessions(db, staffId, reason, byId) {
  await db.query(`INSERT INTO session_cutoffs (staff_id, not_before, reason, set_by) VALUES ($1, now(), $2, $3)
    ON CONFLICT (staff_id) DO UPDATE SET not_before = now(), reason = EXCLUDED.reason, set_by = EXCLUDED.set_by`, [staffId, String(reason || '').slice(0, 200), byId]);
  const { rowCount } = await db.query('UPDATE refresh_tokens SET revoked = true WHERE staff_id = $1 AND revoked = false', [staffId]);
  await forget();
  return { remembered_devices: rowCount };
}

module.exports = { gate, start, refresh, forget, endSessions, isCut, tokensOf, peek, _state: () => state };
