'use strict';
// /api/it — Wren IT. Reached only through src/it (the gate has already checked the sign-in, the second step and the person). req.it says who:
// { level: 'admin' | 'support', person }. Every call is written to the audit log; every change also writes what was done.
const express = require('express');
const crypto = require('crypto');
const { getPool } = require('../../db/pool');
const { recordAudit } = require('../../utils/audit');
const access = require('../../it/access');
const sessions = require('../../it/sessions');
const moved = require('../../it/moved');

const router = express.Router({ caseSensitive: true });
router.use(express.json({ limit: '256kb' }));
router.use((req, res, next) => { try { require('../../utils/request-audit').logRequest(req, res); } catch { /* never in the way */ } next(); });

/** Wrap a handler: a planned refusal (err.status) is shown as written, anything else gets a reference and is logged. */
const h = fn => (req, res) => Promise.resolve().then(() => fn(req, res, getPool())).then(out => { if (out !== undefined && !res.headersSent) res.json(out); }).catch(e => {
  if (res.headersSent) return;
  if (e.status) return res.status(e.status).json({ error: 'refused', message: e.message });
  const ref = crypto.randomBytes(4).toString('hex'); console.error(`[wren-it ${ref}] ${req.method} ${req.path}: ${e.message}`);
  res.status(500).json({ error: 'failed', message: `Something went wrong on our side (ref ${ref}).` });
});
const stop = (status, message) => { throw Object.assign(new Error(message), { status }); };
const adminOnly = (req, res, next) => req.it && req.it.level === 'admin' ? next() : res.status(403).json({ error: 'not_for_support', message: 'Outside IT support can’t open this.' });
/** One line in the audit for something done here. Never a name, a note or a value. */
const did = (req, action, entity_type, entity_id, meta) => recordAudit({ req, action, entity_type, entity_id, meta: { portal: 'it', ...(req.it.level === 'support' ? { outside_support: true } : {}), ...(meta || {}) } });
const idOf = v => { const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 2147483647) stop(400, 'That number is not right.'); return n; };
const txt = (v, max = 200) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
const ctx = { h, stop, adminOnly, did, idOf, txt };

// ── who am I ─────────────────────────────────────────────────────────────────
router.get('/me', h(async (req, res, db) => {
  const { rows } = await db.query(`SELECT key, value FROM settings WHERE key IN ('nursery_name','invoice_nursery_name','it_support_access','it_portal_moved')`);
  const s = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const admin = req.it.level === 'admin';
  let support = null; if (admin) { try { const v = JSON.parse(s.it_support_access || '{}'); support = { open: access.supportOpen(v), mode: v.mode || 'off', until: v.until || null }; } catch { support = { open: false, mode: 'off' }; } }
  return { level: req.it.level, person: { id: req.it.person.id, first_name: req.it.person.first_name }, setting: s.nursery_name || s.invoice_nursery_name || 'Wren', support,
    signed_in_until: new Date(req.user.iat * 1000 + access.SESSION_HOURS * 3600000).toISOString(),
    pages: admin ? moved.PAGES.filter(p => !p.serverPage || req.app.get('wren_devices_page') !== false).map(({ id, group, title, blurb, src, roostOnly, both }) => ({ id, group, title, blurb, src, roost_only: roostOnly || null, both: !!both })) : [] };
}));
router.post('/sign-out', h(async (req, res, db) => {
  did(req, 'logout', 'it_portal', req.it.person.id);
  // This token stops working now, on this portal: an IT sign-in is not left lying about.
  signedOut.set(`${req.user.id}:${req.user.iat}`, Date.now());
  return { ok: true };
}));
// Tokens signed out in the last few hours. In memory: a restart forgets them, and a token lasts four hours here at most.
const signedOut = new Map();
router.isSignedOut = dec => signedOut.has(`${dec.id}:${dec.iat}`);
setInterval(() => { const old = Date.now() - 5 * 3600000; for (const [k, t] of signedOut) if (t < old) signedOut.delete(k); }, 3600000).unref();

require('./home')(router, ctx);
require('./audit')(router, ctx);
require('./network')(router, ctx);
require('./devices')(router, ctx);
require('./system')(router, ctx);
router.use((req, res) => res.status(404).json({ error: 'not_found', message: 'Not found.' }));
module.exports = router;
