'use strict';
// Roost Settings → Local Models (28 Nov 2026). Status of the Ascent and 3090 Ollamas + voice parts,
// what each model is for, and small fixed speed tests. Managers on Roost only (also on
// ROOST_ONLY_PREFIXES in server-unified.js). Tests send made-up text only — see src/lib/local-models.js.
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const lm = require('../lib/local-models');

router.use(authenticate);
router.use((req, res, next) => {
  if (!req.user || req.user.role === 'parent') return res.status(403).json({ error: 'Staff only' });
  if (req._portal && req._portal !== 'admin') return res.status(403).json({ error: 'Local Models is on Roost only' });
  if (!hasRole(req.user, ['manager', 'admin'])) return res.status(403).json({ error: 'forbidden_role' });
  next();
});

// GET /api/local-models/status — live view of every box, plus the latest test of each model
router.get('/status', async (req, res) => {
  try {
    const [st, rows] = await Promise.all([lm.status(), lm.latestResults(getPool(), 300)]);
    const latest = {};
    for (const r of rows) { const k = `${r.host}|${r.model}`; if (!latest[k]) latest[k] = { ...r.result, id: r.id, created_at: r.created_at }; }
    res.json({ ...st, latest, big_gb: lm.BIG_GB });
  } catch (e) {
    console.error('[local-models] status:', e.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

// GET /api/local-models/tests?host=&model= — history
router.get('/tests', async (req, res) => {
  const rows = await lm.latestResults(getPool(), 300);
  const host = String(req.query.host || ''); const model = String(req.query.model || '');
  res.json({ tests: rows.filter(r => (!host || r.host === host) && (!model || r.model === model)) });
});

// Tests can take minutes (a cold model loading from the 3090's disk), longer than nginx's 60 s on
// /api/. So a test that is still going after a moment answers {started:true} and carries on here;
// the page polls GET /job for the result. Quick answers (refusals, "needs confirm") come back directly.
let job = null; // { key, kind, started_at, done, ok, result, error }

function runInBackground(key, kind, promise, req, res) {
  job = { key, kind, started_at: new Date().toISOString(), done: false };
  const mine = job;
  const finished = promise.then(async (out) => {
    if (out.ok) out.result.saved = await lm.saveResult(getPool(), out.result, req.user.id);
    Object.assign(mine, { done: true, ok: out.ok, result: out.ok ? out.result : null, error: out.ok ? null : out.error, needs_confirm: !!out.needs_confirm, code: out.code || null, finished_at: new Date().toISOString() });
    return out;
  }).catch((e) => { Object.assign(mine, { done: true, ok: false, error: e.message }); return { ok: false, code: 500, error: e.message }; });
  const quick = new Promise((r) => setTimeout(() => r(null), 2500));
  Promise.race([finished, quick]).then((out) => {
    if (!out) return res.status(202).json({ started: true, key });
    if (!out.ok) return res.status(out.code || 500).json({ error: out.error, needs_confirm: !!out.needs_confirm });
    res.json(out.result);
  });
}

// GET /api/local-models/job — the test running now, or the last one finished
router.get('/job', (req, res) => res.json({ job }));

// POST /api/local-models/test { host, model, confirm_load }
router.post('/test', express.json(), (req, res) => {
  if (lm.busyNow()) return res.status(409).json({ error: `A test is already running (${lm.busyNow()}).` });
  const host = String((req.body && req.body.host) || '');
  const model = String((req.body && req.body.model) || '').slice(0, 120);
  runInBackground(`${host}|${model}`, 'chat', lm.runTest(host, model, { confirm_load: !!(req.body && req.body.confirm_load) }), req, res);
});

// POST /api/local-models/voice-test { voice } — Kokoro speaks a fixed line, each speech-to-text writes it back
router.post('/voice-test', express.json(), (req, res) => {
  if (lm.busyNow()) return res.status(409).json({ error: `A test is already running (${lm.busyNow()}).` });
  const voice = /^[a-z]{2}_[a-z0-9]{2,20}$/.test(String((req.body && req.body.voice) || '')) ? req.body.voice : 'bf_emma';
  runInBackground(`ascent|voice:${voice}`, 'voice', lm.runVoiceTest(voice), req, res);
});

module.exports = router;
