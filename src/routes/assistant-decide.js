'use strict';

const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const decideSources = require('../lib/decide-sources');
const decideEngine = require('../lib/decide-engine');
const { logDecision, completeDecision } = require('../lib/decision-log');
const { SAFEGUARD_RE_BROAD } = require('../lib/safeguarding-keywords');
const sovereign = require('../lib/sovereign-model');

const MAX_Q = 600;

// ── the gate — code only, never the matrix (see header) ─────────────────────
function tobyOnRoost(req, res, next) {
  if ((req._portal || null) !== 'admin') {
    return res.status(404).json({ error: 'not_on_this_portal', message: 'Help me decide is on Roost only.' });
  }
  if (!req.user || Number(req.user.id) !== 1) {
    return res.status(403).json({ error: 'forbidden', message: 'Help me decide is available to the manager account only.' });
  }
  next();
}
const guard = [authenticate, tobyOnRoost];

/** The citation list the UI shows under "Facts I looked at" — never the full text twice. */
function factsForUi(facts) {
  return facts.map((f) => ({ source: f.source, label: f.label, date: f.date, url: f.url }));
}

// ── POST /ask ────────────────────────────────────────────────────────────────
router.post('/ask', guard, async (req, res) => {
  const t0 = Date.now();
  const question = String((req.body && req.body.question) || '').trim().slice(0, MAX_Q);
  if (!question) return res.status(400).json({ error: 'question_required', message: 'Type the decision you are weighing.' });
  // Release review 12 Nov: same line Ask Wren holds for everyone, managers included.
  // A safeguarding decision follows the safeguarding procedure, never a model's weighing.
  if (SAFEGUARD_RE_BROAD.test(question)) {
    return res.status(422).json({ error: 'safeguarding', message: 'This sounds like a safeguarding matter. That decision follows the safeguarding procedure and the DSL, not Help me decide — record it in Safeguarding. Nothing was sent or logged.' });
  }
  const db = getPool();
  const ctx = { req, user: req.user, portal: 'admin', pool: db };

  let facts = [];
  try { facts = await decideSources.gatherFacts(ctx, question); }
  catch (e) { console.error('[decide] gatherFacts failed:', e.message); }

  let result;
  try { result = await decideEngine.decide(ctx, question, facts); }
  catch (e) {
    console.error('[decide] engine failed:', e.message);
    return res.status(503).json({ error: 'model_unavailable', message: 'The nursery\'s own AI model could not be reached, so there is nothing to show — try again in a moment. Nothing was logged.' });
  }
  if (!result.ok) {
    return res.status(502).json({ error: 'no_answer', message: 'The model could not produce a usable answer that time. Try rephrasing, or try again — nothing was logged.' });
  }

  const precedent = facts.filter((f) => f.source === 'precedent');
  const ms = Date.now() - t0;

  recordAudit({
    req, action: 'view', entity_type: 'decide_ask', entity_id: null,
    meta: { ms, fact_count: facts.length, sources: [...new Set(facts.map((f) => f.source))], confidence: result.value.confidence, model: result.model },
  }).catch(() => {});

  res.json({
    question,
    facts: factsForUi(facts),
    precedent_count: precedent.length,
    answer: result.value,
    model: result.model,
    ms,
  });
});

// ── POST /confirm — "I'll go with this" ──────────────────────────────────────
router.post('/confirm', guard, async (req, res) => {
  const b = req.body || {};
  const question = String(b.question || '').trim().slice(0, MAX_Q);
  const answer = b.answer && typeof b.answer === 'object' ? b.answer : null;
  if (!question || !answer || !answer.recommendation) {
    return res.status(400).json({ error: 'bad_request', message: 'The question and its answer are both required to log a decision.' });
  }
  try {
    const decisionMade = {
      taken: true,
      recommendation: String(answer.recommendation).slice(0, 2000),
      reasons: Array.isArray(answer.reasons) ? answer.reasons.slice(0, 5).map((r) => ({ text: String((r && r.text) || '').slice(0, 600), source: String((r && r.source) || '').slice(0, 40) })) : [],
      hard_on: String(answer.hard_on || '').slice(0, 1000),
    };
    const id = await logDecision({
      category: 'help_me_decide',
      inputContext: { question, sources: Array.isArray(b.fact_sources) ? b.fact_sources.slice(0, 20) : [] },
      // Clipped, and the model name set here: the browser's copy of the answer is not trusted as-is.
      optionsPresented: {
        weighing: Object.fromEntries(['children', 'statutory', 'fairness', 'staff', 'money']
          .map((k) => [k, String((answer.weighing && answer.weighing[k]) || '').slice(0, 1200)])),
        reasons: decisionMade.reasons,
        confidence: ['high', 'medium', 'low'].includes(answer.confidence) ? answer.confidence : null,
      },
      decisionMade,
      decidedByAiModel: sovereign.MODEL || null,
      decidedByStaffId: Number(req.user.id),
    });
    // logDecision() leaves decided_at NULL (it's the "options presented" half of
    // the library's two-phase shape) — this feature decides in the same click it
    // logs, so completeDecision() right after is the correct call, not a second
    // write: it is what stamps decided_at, which is the date the brief asks for.
    await completeDecision(id, { decisionMade, decidedByStaffId: Number(req.user.id), wasAuto: false });
    res.status(201).json({ ok: true, id });
  } catch (e) {
    console.error('[decide] confirm failed:', e.message);
    res.status(500).json({ error: 'log_failed', message: 'Could not log that decision — nothing was saved.' });
  }
});

// ── POST /skip — "Not this time": an audit row, no text, nothing more ───────
router.post('/skip', guard, async (req, res) => {
  try {
    await recordAudit({ req, action: 'view', entity_type: 'decide_skip', entity_id: null, meta: { logged: false } });
    res.json({ ok: true });
  } catch (e) {
    console.error('[decide] skip audit failed:', e.message);
    res.json({ ok: true }); // a failed audit row must not block "not this time" from closing the panel
  }
});

module.exports = router;
module.exports.__test = { tobyOnRoost, factsForUi };
