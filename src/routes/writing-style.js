'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const W = require('../lib/writing-style');

function onlyToby(req, res, next) {
  if ((req._portal || null) !== 'admin' || !req.user || req.user.aud !== 'admin') return res.status(404).json({ error: 'not_on_this_portal' });
  if (req.user.vas || req.viewAs || Number(req.user.id) !== 1) return res.status(403).json({ error: 'forbidden', message: 'Only the owner can see and change this.' });
  res.setHeader('Cache-Control', 'no-store');
  next();
}
const guard = [authenticate, onlyToby];
const wrap = (fn) => (req, res) => fn(req, res, getPool()).catch((e) => {
  if (e.code === '42P01') return res.status(503).json({ error: 'not_ready', message: 'Not set up on this system yet.' });
  console.error('[writing-style]', e.message); res.status(500).json({ error: 'server', message: 'Something went wrong.' });
});

router.get('/access', require('../lib/yes-no'), guard, (req, res) => res.json({ access: 'owner' }));
router.get('/', guard, wrap(async (req, res, db) => {
  const c = await W.current(db);
  res.json({ registers: W.REGISTERS, enabled: await W.enabled(db), saved_at: c && c.saved_at, source: c && c.source, body: c ? W.shape(c.body) : W.shape({}), loaded: !!c });
}));
router.put('/', guard, wrap(async (req, res, db) => {
  const b = req.body || {};
  if (typeof b.enabled === 'boolean') await db.query(`INSERT INTO settings (key, value) VALUES ('writing_style_enabled', $1) ON CONFLICT (key) DO UPDATE SET value = $1`, [String(b.enabled)]);
  if (b.body) {
    const body = W.shape(b.body);
    // the style guide carries no names: a family's name typed here is refused, not saved
    const gate = require('../lib/name-gate');
    const text = Object.values(body.registers).concat([body.general]).map((r) => ['greeting', 'sign_off', 'length', 'warmth', 'how_he_says_no', 'habits', 'phrases_used', 'phrases_avoided', 'snippets'].map((k) => [].concat(r[k] || []).join('\n')).join('\n')).join('\n');
    const names = await gate.loadNames(db);
    // prose about style is full of words that are also somebody's name: only one written like a name counts
    const hit = { names: [...new Set(gate.spans(text, names).map((t) => t.word).filter((w) => /^\p{Lu}/u.test(w)))], contacts: gate.find(text, new Set()).contacts };
    if (!gate.clean(hit) && !b.keep_anyway) return res.status(422).json({ error: 'names', words: hit.names.slice(0, 12), contacts: hit.contacts, message: `These look like names or contact details: ${hit.names.slice(0, 12).join(', ') || 'an email address or phone number'}. Take them out, or save anyway if they are ordinary words.` });
    await W.save(db, body, Number(req.user.id), 'edited');
  }
  Promise.resolve(recordAudit({ req, action: 'update', entity_type: 'writing_style', entity_id: null, meta: { body: !!b.body, enabled: b.enabled } })).catch(() => {});
  res.json({ ok: true });
}));
router.get('/block', guard, wrap(async (req, res, db) => res.json({ block: await W.styleBlock(db, String(req.query.register || 'parents')) })));

module.exports = router;
