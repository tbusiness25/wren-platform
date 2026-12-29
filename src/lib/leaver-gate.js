'use strict';
/**
 * leaver-gate.js (24 Dec 2026, security). A staff sign-in lasts 12 hours, and nothing looked at whether the person still
 * works here: marking somebody as left stopped the NEXT sign-in, not the one in their pocket. Now it stops within a minute.
 * Reads only who is marked inactive, once a minute. If the database does not answer, everybody carries on as before.
 */
const jwt = require('jsonwebtoken');
const EVERY_MS = 60 * 1000;
let gone = new Set(), at = 0, asking = null;

async function refresh(pool) {
  at = Date.now();
  try { gone = new Set((await pool.query('SELECT id FROM staff WHERE is_active = false')).rows.map((r) => Number(r.id))); }
  catch (e) { console.error('[leaver-gate]', e.message); }
}
const tokenOf = (req) => { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') ? h.slice(7) : (req.headers['x-wren-token'] || (req.query && req.query.token) || ''); };

/** app.use('/api', leaverGate(getPool)) — before every router */
module.exports = (getPool) => async function leaverGate(req, res, next) {
  const tok = String(tokenOf(req) || ''); if (!tok || tok.startsWith('mt_')) return next();
  let d; try { d = jwt.verify(tok, process.env.JWT_SECRET); } catch { return next(); }   // the route says no in its own words
  if (!d || d.role === 'parent' || !(Number(d.id) > 0)) return next();
  // Asked in the background: nobody waits for it. Only the very first request after a start gives it up to half a second.
  if (Date.now() - at > EVERY_MS && !asking) { const first = at === 0; asking = refresh(getPool()).finally(() => { asking = null; }); if (first) await Promise.race([asking, new Promise((r) => setTimeout(r, 500))]); }
  if (!gone.has(Number(d.id))) return next();
  return res.status(401).json({ error: 'account_inactive', message: 'This account is no longer active.' });
};
module.exports._reset = () => { gone = new Set(); at = 0; };
