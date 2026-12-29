const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');

/* ═══════════════════════════════════════════════════════════════════════════
   b556 (2026-11-05) — POST /api/vapi-actions/screen : James's screenCaller tool

   MOUNTED ABOVE `router.use(authenticate)` DELIBERATELY. Everything below that
   line needs a staff JWT, which Vapi does not have and must not have; a route
   appended to the end of this file would answer James with the auth
   middleware's 401 and the screening would silently never happen. (Exactly the
   trap b552 hit in src/routes/vapi.js — its note is worth reading.)

   THE OTHER GATE THAT HAD TO MOVE: admin.example-nursery.co.uk runs the Roost
   login gate over /api (server-unified.js), whose public prefix list covers
   '/api/vapi' but NOT '/api/vapi-actions' — so this exact path is named in
   _ADMIN_PUBLIC_EXACT there, the same way the four phone webhooks are. Without
   that, the shared-secret check below would never run, because the request
   would be refused before it reached this router.

   WHAT JAMES DOES WITH THE ANSWER, and why the request blocks: see the header of
   src/lib/phone/screening.js. In one line — the caller is on hold while a human
   presses a button, so the tool call waits up to 25 seconds and the reply is
   either {decision:"answer", destination} or {decision:"message"}.

   THIS REPLACES THE n8n SCREENER. The tool's URL moves from
   n8n /webhook/vapi-screener to here. One screening path, not two; the Telegram
   button flow (vapi-screener-decision, 0 lifetime executions) is what the card
   is replacing. The exact assistant JSON diff is in ladn-ready/logs/b556.NOTES.md.
   ═══════════════════════════════════════════════════════════════════════════ */

// Vapi's own shared secret, as set on each tool's server.headers. The same one rule as
// src/routes/vapi.js: no secret set = refused (task 1506), except on a *_dev database.
const { requireSecret: vapiOnly } = require('../lib/n8n-replace/phone-events');

/** Tool arguments, from whichever of Vapi's four shapes this call arrived in. */
function toolArgs(body) {
  const b = body || {};
  const tc = (b.message && b.message.toolCalls && b.message.toolCalls[0]) || null;
  let args = {};
  if (tc && tc.function) {
    try {
      args = typeof tc.function.arguments === 'string'
        ? JSON.parse(tc.function.arguments) : (tc.function.arguments || {});
    } catch (_) { args = {}; }
  }
  if (!Object.keys(args).length) {
    args = (b.message && b.message.functionCall && b.message.functionCall.parameters)
        || b.arguments || b.parameters || b || {};
  }
  const call = (b.message && b.message.call) || b.call || {};
  return {
    args,
    toolCallId: tc ? (tc.id || tc.toolCallId) : (b.message && b.message.toolCallId) || null,
    callId: call.id || b.callId || null,
    from: (call.customer && call.customer.number) || call.from || b.from || null,
  };
}

// The callers James deals with himself and never screens through (brief item 5).
// They are still logged, as a one-line "James handled" row, so the Phone page
// can answer "how many of today's calls were sales".
const HANDLED_TYPES = new Set(['sales', 'recruitment', 'agency', 'marketing', 'cold', 'spam', 'survey']);

router.post('/screen', vapiOnly, async (req, res) => {

  const screening = require('../lib/phone/screening');
  const { args, toolCallId, callId, from } = toolArgs(req.body);
  const reply = (result, extra) => {
    // Vapi reads `results[0].result` for a function tool; the flat fields are
    // for a tool configured to read the body directly, and for our own fixtures.
    const payload = Object.assign({ results: [{ toolCallId, result: result.say }] }, result, extra || {});
    delete payload.say;
    payload.result = result.say;
    res.json(payload);
  };

  try {
    const callerType = String(args.caller_type || args.type || '').toLowerCase();
    if (HANDLED_TYPES.has(callerType)) {
      // Never interrupts anybody. One row, closed, for the log.
      await screening.logHandled({
        vapi_call_id: callId, caller_number: from,
        caller_name: args.caller_name || args.name || null,
        reason: [callerType, args.reason].filter(Boolean).join(' — '),
        person: args.person || null,
      });
      return reply({ decision: 'handled',
        say: 'Noted — this is not one to put through. Deal with it yourself, take a message only if they insist, and end the call politely.' });
    }

    const opened = await screening.open({
      vapi_call_id: callId,
      caller_number: from || args.caller_number || null,
      caller_name: args.caller_name || args.name || null,
      reason: args.reason || null,
      urgency: args.urgency || 'normal',
      person: args.person || args.wanted || args.who || null,
    });

    if (!opened.ok || !opened.screen) {
      return reply({ decision: 'message', reason: opened.reason || 'not_available',
        say: 'Nobody is free to take the call. Say they are with a child or in a meeting, and take a message.' });
    }

    // Lines James spoke before the tool call belong to this screen.
    try { await screening.drainEarly(callId, opened.screen.id); } catch (_) {}

    const outcome = await screening.waitForDecision(opened.screen.id);

    if (outcome.decision === 'answer') {
      const d = outcome.destination || {};
      return reply({
        decision: 'answer',
        destination: d.number ? { type: 'number', number: d.number } : null,
        callback_url: d.callback_url || null,
        say: 'They will take the call. Say "putting you through now" and transfer them.',
      }, { screen_id: Number(opened.screen.id) });
    }

    const mins = outcome.callback_minutes;
    return reply({
      decision: 'message',
      callback_minutes: mins || null,
      say: mins
        ? `They cannot take it now but will call back in about ${mins} minutes. Say so, take their best number, and record the message.`
        : 'They are with a child or in a meeting. Say so, take a message with their name, number and what it is about, and tell them it will be passed on.',
    }, { screen_id: Number(opened.screen.id) });

  } catch (err) {
    console.error('vapi-actions screen error:', err.message);
    // 200 with a usable instruction: a 500 here would leave James mid-sentence
    // with a caller on the line.
    return reply({ decision: 'message', reason: 'error',
      say: 'Take a message — the office system did not answer.' });
  }
});

/* ═══════════════════════════════════════════════════════════════════════════
   b667 (2026-11-28) — POST /api/vapi-actions/staff-sickness : James's
   staffSickness tool. A member of staff rings in sick; James asks the reasons
   template and calls this twice: step "check" (does this caller need an
   identity check?) and step "report" (log it). All the work is in
   src/lib/sickness-line.js.

   ABOVE `router.use(authenticate)` for the same reason as /screen, and named in
   the same two gates in server-unified.js (_ADMIN_PUBLIC_EXACT and the device
   gate exemption). Those are EXACT paths: nothing else under /api/vapi-actions
   was opened.

   THE SECRET FAILS CLOSED, here and on /screen (task 1506). This endpoint
   writes staff health information, so with no secret set it refuses — except
   on a database whose name ends in _dev, which is how the dev container (no
   secret in its environment) is tested with synthetic calls.

   JAMES IS TOLD NOTHING ABOUT THE CALLER. The reply is an instruction and the
   setting's rules. It never carries a name, a date of birth or a record, and a
   failed check and an unknown name are the same answer.

   Nothing about anybody's health is logged: errors log the message only.
   ═══════════════════════════════════════════════════════════════════════════ */
function sicknessSecretOk(req) {
  const s = process.env.VAPI_WEBHOOK_SECRET;
  if (!s) return /_dev$/.test(String(process.env.PG_DB || process.env.PG_DATABASE || ''));
  const got = String(req.headers['x-vapi-secret'] || '');
  const a = Buffer.from(got), b = Buffer.from(s);
  return a.length === b.length && require('crypto').timingSafeEqual(a, b);
}

router.post('/staff-sickness', async (req, res) => {
  if (!sicknessSecretOk(req)) return res.status(401).json({ error: 'unauthorised' });
  const { args, toolCallId, callId, from } = toolArgs(req.body);
  const reply = (out) => {
    const payload = Object.assign({ results: [{ toolCallId, result: out.say }] }, out);
    delete payload.say;
    payload.result = out.say;
    res.json(payload);
  };
  try {
    const SL = require('../lib/sickness-line');
    // `toolArgs` falls back to the whole body when there are no arguments; a body that is only Vapi's
    // envelope must not be read as answers.
    const clean = (args && typeof args === 'object' && !args.message) ? args : {};
    // TEST HOOK, dev databases only: a synthetic call can say what time it is, so "rang after the call-by
    // time" can be proved without waiting for 06:31. Ignored on any database whose name does not end _dev.
    let now;
    if (/_dev$/.test(String(process.env.PG_DB || process.env.PG_DATABASE || '')) && req.headers['x-b667-now']) {
      const t = new Date(String(req.headers['x-b667-now']));
      if (!Number.isNaN(t.getTime())) now = t;
    }
    reply(await SL.handleToolCall(getPool(), { args: clean, callId, from, body: req.body, now }));
  } catch (err) {
    console.error('vapi-actions staff-sickness error:', err.message);
    // 200 with something James can say: a 500 would leave him silent with an unwell caller on the line.
    reply({ decision: 'error', say: 'The office system did not answer. Tell them you have noted it and a manager will ring them back, and take their name and number as an ordinary message.' });
  }
});

router.use(authenticate);

// GET / — list pending/in_progress actions, sorted by urgency + recency
router.get('/', async (req, res) => {
  const status = req.query.status || null;
  const db = getPool();
  try {
    const { rows } = await db.query(`
      SELECT id, started_at, ended_at, from_number, to_number,
             summary, action_status, action_summary, action_notes,
             action_completed_at, urgency, outcome, reviewed_by, reviewed_at
      FROM vapi_calls
      WHERE ($1::text IS NULL OR action_status = $1)
        AND (action_status IS NULL OR action_status NOT IN ('archived','no_action_needed') OR $1 IS NOT NULL)
      ORDER BY
        CASE urgency WHEN 'urgent' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
        started_at DESC
      LIMIT 100
    `, [status]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /:id — full detail including transcript
router.get('/:id', async (req, res) => {
  const db = getPool();
  try {
    const { rows } = await db.query(
      'SELECT * FROM vapi_calls WHERE id=$1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /:id — update action_status or action_notes
router.patch('/:id', async (req, res) => {
  const { action_status, action_notes } = req.body;
  const validStatuses = ['pending','in_progress','done','no_action_needed','archived'];
  if (action_status && !validStatuses.includes(action_status)) {
    return res.status(400).json({ error: 'Invalid action_status' });
  }
  const db = getPool();
  try {
    const completedAt = action_status === 'done' ? 'now()' : 'action_completed_at';
    const { rows } = await db.query(`
      UPDATE vapi_calls SET
        action_status = COALESCE($1, action_status),
        action_notes  = COALESCE($2, action_notes),
        action_completed_at = CASE WHEN $1 = 'done' THEN now() ELSE action_completed_at END,
        reviewed_by   = COALESCE(reviewed_by, $3),
        reviewed_at   = COALESCE(reviewed_at, now())
      WHERE id = $4 RETURNING id, action_status, action_notes, action_completed_at
    `, [action_status||null, action_notes||null, req.user.id, req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /:id/archive
router.post('/:id/archive', async (req, res) => {
  const db = getPool();
  try {
    const { rows } = await db.query(
      "UPDATE vapi_calls SET action_status='archived' WHERE id=$1 RETURNING id",
      [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /stats/summary — counts for header badges
router.get('/stats/summary', async (req, res) => {
  const db = getPool();
  try {
    const { rows } = await db.query(`
      SELECT
        COUNT(*) FILTER (WHERE action_status = 'pending' OR action_status IS NULL)    AS pending,
        COUNT(*) FILTER (WHERE action_status = 'in_progress')   AS in_progress,
        COUNT(*) FILTER (WHERE action_status = 'done' AND action_completed_at::date = CURRENT_DATE) AS done_today
      FROM vapi_calls
      WHERE started_at > now() - interval '30 days'
    `);
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
