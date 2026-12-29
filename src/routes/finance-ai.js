'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const FA = require('../lib/finance-ai');

router.use(authenticate);
router.use(async (req, res, next) => {
  try {
    if (req._portal && req._portal !== 'admin') return res.status(403).json({ error: 'Roost only.' });
    if (!hasRole(req.user, ['manager', 'admin'])) return res.status(403).json({ error: 'Managers only.' });
    if (!(await FA.mayUse(getPool(), req.user.id))) return res.status(403).json({ error: 'Only the owner can ask about money and funding here.' });
    next();
  } catch (e) { res.status(500).json({ error: 'Internal error' }); }
});
const audit = (req, action, meta) => recordAudit({ req, action, entity_type: 'finance_ai', entity_id: null, meta }).catch(() => {});

router.get('/status', async (req, res) => {
  const db = getPool();
  let modelOk = false, model = FA.model.DEFAULT_MODEL, local = true;
  try {
    model = await FA.model.modelName(db);
    const origin = FA.model.localOrigin();
    const r = await fetch(origin + '/api/tags', { signal: AbortSignal.timeout(3000) });
    const j = r.ok ? await r.json() : { models: [] };
    modelOk = (j.models || []).some(m => m.name === model || m.name === model + ':latest');
  } catch (e) { if (/REFUSED|refusing/.test(String(e.message))) local = false; }
  res.json({ allowed_staff_ids: [...(await FA.allowedIds(db))], model, model_ok: modelOk, local_only: local,
    note: modelOk ? 'Answers come from the invoice engine and the ledger; the nursery\'s own AI reads unusual questions and writes reply drafts.'
      : 'The nursery\'s own AI is not answering. Money answers still work (they are worked out by Wren, not the model); reply drafts fall back to a plain template.' });
});

router.post('/ask', async (req, res) => {
  try {
    const message = String((req.body && req.body.message) || '').trim().slice(0, 2000);
    if (!message) return res.status(400).json({ error: 'Ask something first.' });
    const history = (Array.isArray(req.body.history) ? req.body.history : []).filter(h => h && typeof h.text === 'string').slice(-8)
      .map(h => ({ role: h.role === 'assistant' ? 'assistant' : 'user', text: h.text.slice(0, 4000) }));
    const r = await FA.answer(getPool(), message, { staffId: req.user.id, history });
    audit(req, 'ask', { handled: !!r.handled, intent: r.intent || null, action: r.action ? r.action.kind : null, ms: r.timings ? r.timings.total_ms : null });
    if (!r.handled) return res.json({ handled: false, text: 'That is not a money or funding question I can answer from the records. Try "what does child 123 owe and why", "which bills are wrong", "who hasn\'t paid" or "what\'s this term\'s headcount".' });
    res.json({ handled: true, intent: r.intent, text: r.text, links: r.links || [], action: r.action, timings: r.timings, worded_by: r.worded_by, sent: false });
  } catch (e) { console.error('[finance-ai] ask:', e.message); res.status(500).json({ error: 'Internal error. Nothing was sent.' }); }
});

router.get('/open-items', async (req, res) => {
  try {
    const c = await FA.tray.collect(getPool());
    const by = {};
    c.items.forEach(i => { by[i.kind] = (by[i.kind] || 0) + 1; });
    res.json({ today: c.today, count: c.items.length, by_kind: by, items: c.items.map(i => ({ kind: i.kind, title: i.title })) });
  } catch (e) { console.error('[finance-ai] open-items:', e.message); res.status(500).json({ error: 'Internal error' }); }
});

router.post('/tray/run', async (req, res) => {
  try {
    const r = await FA.tray.run(getPool());
    audit(req, 'tray_run', { items: r.items, written: r.written, removed: r.removed });
    res.json({ ok: true, items: r.items, written: r.written, unchanged: r.unchanged, removed: r.removed, by_kind: r.by_kind });
  } catch (e) { console.error('[finance-ai] tray:', e.message); res.status(500).json({ error: 'Could not write the tray pages.' }); }
});

module.exports = router;
