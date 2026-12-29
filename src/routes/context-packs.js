'use strict';
/**
 * context-packs.js — b670 (28 Nov 2026) · /api/context-packs
 *
 *   GET  /email/:id            the pack above an email (built on demand; ?build=0 to only read)
 *   POST /email/:id/build      build it again
 *   POST /email/:id/used       record that a person took the draft into the reply box
 *   GET  /message/:id          the same three for a parent's portal message
 *   POST /message/:id/build
 *   POST /message/:id/used
 *   GET  /status               on/off, and which local model would write a pack
 *
 * ACCESS. Email packs: the same rule as the email itself (src/lib/inbox-access.js: Roost, on the management
 * email list, and granted that mailbox). Message packs: Roost managers.
 *
 * THIS ROUTER CANNOT SEND ANYTHING. "Use draft" copies text into the reply box in the browser; the only send
 * path is still a person pressing Send there. There is no mail transport required in this file.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const access = require('../lib/inbox-access');
const packs = require('../lib/context-pack');
const sovereign = require('../lib/sovereign-model');
const { isLocalOnly } = require('../lib/local-only');

router.use(authenticate);

const fail = (res, e) => { console.error('[context-packs]', e.message); res.status(500).json({ error: 'context_pack_failed', message: e.message }); };
const emailGuard = access.guard();
function messageGuard(req, res, next) {
  if ((req._portal || null) !== 'admin') return res.status(403).json({ error: 'forbidden_portal', message: 'Context packs are on Roost only.' });
  if (!hasRole(req.user, ['manager', 'deputy_manager', 'admin'])) return res.status(403).json({ error: 'forbidden', message: 'Manager access required.' });
  next();
}
async function emailAllowed(db, req, res) {
  const email = await packs.loadEmail(db, req.params.id);
  if (!email) { res.status(404).json({ error: 'not_found' }); return null; }
  if (!req._mailboxes.includes(email.mailbox)) { res.status(403).json({ error: 'no_mailbox_access' }); return null; }
  // b787: whose mail this person sees (settings.mail_scope), the same rule as Roost Mail and /api/comms
  const mr = require('../lib/mail/route');
  const sc = await mr.scopeForRequest(db, req.user.id);
  if ((await mr.canSee(db, sc, email.id)) === false) { res.status(403).json({ error: 'forbidden', message: sc === 'office' ? 'That one is not in the office queue.' : 'That one is with the office.' }); return null; }
  return email;
}
async function messageAllowed(db, req, res) {
  const m = await packs.loadMessage(db, req.params.id);
  if (!m) { res.status(404).json({ error: 'not_found' }); return null; }
  if (m.sender_type !== 'parent') { res.status(400).json({ error: 'not_inbound', message: 'A pack is only made for a message from a family.' }); return null; }
  return m;
}

router.get('/status', messageGuard, async (req, res) => {
  try {
    const db = getPool();
    const out = { enabled: await packs.enabled(db), local_only: isLocalOnly(), provider: 'ollama-local', model: null, host: null, reachable: false };
    try { const p = await sovereign.assertSovereign(); out.model = p.model; out.host = p.host; out.reachable = true; }
    catch (e) { out.reason = e.message.slice(0, 200); }
    const { rows } = await db.query(`SELECT count(*)::int AS packs, count(*) FILTER (WHERE route = 'dsl')::int AS dsl,
                                            count(*) FILTER (WHERE used_at IS NOT NULL)::int AS used FROM context_packs`);
    res.json(Object.assign(out, rows[0]));
  } catch (e) { fail(res, e); }
});

for (const kind of ['email', 'message']) {
  const guard = kind === 'email' ? emailGuard : messageGuard;
  const allowed = kind === 'email' ? emailAllowed : messageAllowed;

  router.get(`/${kind}/:id`, guard, async (req, res) => {
    try {
      const db = getPool();
      const src = await allowed(db, req, res); if (!src) return;
      let pack = await packs.get(db, kind, src.id);
      if (!pack && req.query.build !== '0') pack = await packs.build(db, kind, src.id, { staffId: req.user.id });
      res.json({ pack, note: 'A pack is a draft for a person to check. Nothing in it is sent by Wren.' });
    } catch (e) { fail(res, e); }
  });

  router.post(`/${kind}/:id/build`, guard, async (req, res) => {
    try {
      const db = getPool();
      const src = await allowed(db, req, res); if (!src) return;
      res.json({ pack: await packs.build(db, kind, src.id, { staffId: req.user.id }) });
    } catch (e) { fail(res, e); }
  });

  router.post(`/${kind}/:id/used`, guard, async (req, res) => {
    try {
      const db = getPool();
      const src = await allowed(db, req, res); if (!src) return;
      const pack = await packs.get(db, kind, src.id);
      if (!pack) return res.status(404).json({ error: 'no_pack' });
      if (pack.route === 'dsl' || !pack.draft_reply) return res.status(409).json({ error: 'no_draft', message: 'This pack has no draft reply.' });
      res.json({ ok: true, used: await packs.markUsed(db, kind, src.id, req.user.id) });
    } catch (e) { fail(res, e); }
  });
}

module.exports = router;
