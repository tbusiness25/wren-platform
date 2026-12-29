'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const D = require('../lib/decisions');

function onRoost(req, res, next) {
  if ((req._portal || null) !== 'admin' || !req.user || req.user.aud !== 'admin') {
    return res.status(404).json({ error: 'not_on_this_portal', message: 'Decisions are on Roost only.' });
  }
  next();
}
async function access(req, res, next) {
  try {
    req._decisions = await D.accessFor(getPool(), req.user);
    if (!req._decisions) return res.status(403).json({ error: 'forbidden', message: 'Not shared with you.' });
    next();
  } catch (e) { res.status(500).json({ error: 'server', message: e.message }); }
}
function ownerOnly(req, res, next) {
  if (req._decisions !== 'owner') return res.status(403).json({ error: 'read_only', message: 'Only the manager can open or change a decision.' });
  next();
}
const guard = [authenticate, onRoost, access];
router.param('id', (req, res, next, v) => (/^\d{1,9}$/.test(String(v)) ? next() : res.status(404).json({ error: 'not_found' })));
const fail = (res, e) => res.status(e.status || 500).json({ error: e.status ? 'bad_request' : 'server', message: e.message });
const audit = (req, action, id, meta) => recordAudit({ req, action, entity_type: 'decision', entity_id: id || null, meta: meta || {} }).catch(() => {});

router.get('/', guard, async (req, res) => {
  const db = getPool();
  try {
    let fed = null;
    if (req._decisions === 'owner' && req.query.nosync !== '1') fed = await D.feed(db);
    const out = await D.list(db, req._decisions);
    res.json(Object.assign(out, { fed, kinds: D.KINDS.map((k) => ({ key: k, label: D.KIND_LABEL[k] })) }));
  } catch (e) { console.error('[decisions] list:', e.message); fail(res, e); }
});

router.get('/decided', guard, ownerOnly, async (req, res) => {
  try { res.json({ items: await D.decided(getPool(), req.query.days) }); } catch (e) { fail(res, e); }
});

router.get('/people', guard, ownerOnly, async (req, res) => {
  const db = getPool();
  try {
    const { rows: staff } = await db.query(
      `SELECT id, first_name, left(COALESCE(last_name, ''), 1) AS initial FROM staff WHERE is_active = true AND id <> $1 AND COALESCE(is_demo, false) = false ORDER BY first_name`, [D.OWNER_ID]);
    const { rows: children } = await db.query(
      `SELECT id, first_name, left(COALESCE(last_name, ''), 1) AS initial FROM children WHERE COALESCE(is_active, true) = true AND COALESCE(is_demo, false) = false ORDER BY first_name`);
    res.json({ staff, children });
  } catch (e) { fail(res, e); }
});

router.post('/', guard, ownerOnly, async (req, res) => {
  try {
    const id = await D.addManual(getPool(), req.body || {}, Number(req.user.id));
    audit(req, 'create', id, {});
    res.status(201).json({ ok: true, id });
  } catch (e) { fail(res, e); }
});

router.get('/:id', guard, ownerOnly, async (req, res) => {
  const db = getPool();
  try {
    const r = await D.load(db, req.params.id);
    if (!r) return res.status(404).json({ error: 'not_found' });
    const ctx = await D.context(db, r);
    const card = D.shape(Object.assign({}, r, { size: ctx.size }), 'owner');
    audit(req, 'view', r.id, { facts: ctx.facts.length });
    res.json({
      card, status: r.status, facts: ctx.facts, steps: D.STEPS.map(([key, label]) => ({ key, label })),
      ask: await D.packLine(db, r),
      // shown only if he asked for it before; never produced by opening a card
      weighing: r.weighing || null,
      why: r.choice && r.choice !== 'not_now' ? (r.why || null) : null,
      message: r.message_draft || '',
      choices: D.CHOICES.map((c) => ({ key: c, label: D.CHOICE_LABEL[c] })),
    });
  } catch (e) { console.error('[decisions] card:', e.message); fail(res, e); }
});

router.patch('/:id', guard, ownerOnly, async (req, res) => {
  try { res.json(Object.assign({ ok: true }, await D.patch(getPool(), req.params.id, req.body || {}, Number(req.user.id)))); } catch (e) { fail(res, e); }
});

router.post('/:id/weigh', guard, ownerOnly, async (req, res) => {
  const db = getPool();
  try {
    const r = await D.load(db, req.params.id);
    if (!r) return res.status(404).json({ error: 'not_found' });
    const ctx = await D.context(db, r);
    const w = await D.weigh(db, r, ctx.facts);
    audit(req, 'view', r.id, { weigh: true, plain: w.plain });
    res.json({ weighing: w });
  } catch (e) { console.error('[decisions] weigh:', e.message); fail(res, e); }
});

router.post('/:id/decide', guard, ownerOnly, async (req, res) => {
  try {
    const out = await D.decide(getPool(), req.params.id, req.body || {}, Number(req.user.id));
    audit(req, 'update', out.id, { choice: out.choice });
    res.json(Object.assign({ ok: true }, out));
  } catch (e) { fail(res, e); }
});

router.post('/:id/why', guard, ownerOnly, async (req, res) => {
  const db = getPool();
  try {
    const r = await D.load(db, req.params.id);
    if (!r) return res.status(404).json({ error: 'not_found' });
    const ctx = await D.context(db, r);
    const w = await D.why(db, r, ctx.facts);
    res.json({ why: w, message: w.message });
  } catch (e) { console.error('[decisions] why:', e.message); fail(res, e); }
});

router.post('/:id/reopen', guard, ownerOnly, async (req, res) => {
  try {
    const out = await D.reopen(getPool(), req.params.id, Number(req.user.id));
    audit(req, 'update', out.id, { reopened: true });
    res.json(Object.assign({ ok: true }, out));
  } catch (e) { fail(res, e); }
});

module.exports = router;
