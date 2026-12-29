'use strict';
// b792 — the n8n `vapi-event-router` inside Wren. Vapi's server messages already reach
// POST /api/vapi/screen-events (src/routes/vapi.js), which forwarded them to n8n. With
// settings.n8n_replace_vapi_events = 'on' they are handled here instead and nothing is forwarded.
// The rows written are the workflow's rows: same columns, same rules (scripts/b792/side-by-side.js
// runs the workflow's own node code against this file).
const crypto = require('crypto');
const S = require('./switches');

const HANDLED = ['end-of-call-report', 'hang'];
const ROOM_NUMBERS = ['2079460162', '2079460163'];   // a transfer to a room is not the owner's to review

const payloadOf = (body) => (body && body.body) || body || {};

/** The workflow's "Extract Call Data" node. */
function extract(body, now = new Date()) {
  const msg = payloadOf(body).message || {};
  const call = msg.call || {};
  const endedReason = msg.endedReason || call.endedReason || 'unknown';
  const analysis = msg.analysis || {};
  const has = (...w) => w.some((x) => endedReason.includes(x));
  let outcome = 'completed';
  if (has('transfer', 'forward')) outcome = 'transferred';
  else if (has('voicemail', 'vm')) outcome = 'voicemail';
  else if (has('hang', 'abandon', 'silence')) outcome = 'abandoned';
  else if (has('error')) outcome = 'error';
  else if (has('misdialed')) outcome = 'missed';
  const sd = analysis.structuredData || {};
  const followUp = String(sd.follow_up_action || '').trim();
  const followUpReal = followUp.length > 0 && !/^(none|no\b|n\/a|nothing|nil)/i.test(followUp);
  let hasMessage;
  if (sd.call_type === 'spam' || sd.call_type === 'silent' || ['abandoned', 'missed', 'error'].includes(outcome)) hasMessage = false;
  else if (followUpReal || sd.urgency === 'safeguarding' || sd.urgency === 'high' || outcome === 'voicemail') hasMessage = true;
  else hasMessage = outcome !== 'transferred';
  const endedAt = call.endedAt || now.toISOString();
  const seconds = parseInt(Math.round(call.duration || 0), 10);
  // a bare millisecond timestamp would make n8n's insert fail; store the time instead of losing the call
  const str = (v) => (v === null || v === undefined ? null : typeof v === 'number' && v > 1e11 ? new Date(v).toISOString() : String(v));
  return {
    id: str(call.id || msg.callId || null),
    from_number: str((call.customer || {}).number || call.from || null),
    to_number: str(call.to || null),
    started_at: str(call.startedAt || msg.startedAt || msg.timestamp || call.createdAt || endedAt),
    ended_at: str(endedAt),
    duration_seconds: Number.isNaN(seconds) ? 0 : seconds,
    outcome,
    summary: str(analysis.summary || msg.summary || null),
    transcript: str((msg.artifact || {}).transcript || msg.transcript || null),
    urgency: str(sd.urgency || null),
    action_status: hasMessage ? 'pending' : 'no_action_needed',
    has_message: hasMessage,
    transfer_destination: (call.destination && call.destination.number) || '',
  };
}

/** The workflow's "Build Abandoned Data" node. It made a random id when Vapi sent none; a hash of the
 *  event is used here so a retry cannot write a second row. */
function extractHang(body, now = new Date()) {
  const msg = payloadOf(body).message || {};
  const call = msg.call || {};
  return {
    id: String(call.id || msg.callId || 'abandoned-' + crypto.createHash('sha256').update(JSON.stringify(msg)).digest('hex').slice(0, 24)),
    from_number: (call.customer || {}).number || call.from || null,
    to_number: call.to || null,
    started_at: call.startedAt || now.toISOString(),
    ended_at: now.toISOString(),
    duration_seconds: Math.round(call.duration || 0),
    outcome: 'abandoned',
  };
}

// The workflow's upsert. The one addition is the first WHEN: a call that left a message through the
// take-message tool stays 'pending' (n8n wrote nothing for that tool, so it cannot differ otherwise).
const UPSERT = `
INSERT INTO vapi_calls (id, from_number, to_number, started_at, ended_at, duration_seconds, outcome, summary, transcript, urgency, action_status, reviewed_at)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::text, CASE WHEN $11::text = 'pending' THEN NULL ELSE now() END)
ON CONFLICT (id) DO UPDATE SET
  ended_at = EXCLUDED.ended_at,
  duration_seconds = EXCLUDED.duration_seconds,
  outcome = EXCLUDED.outcome,
  summary = EXCLUDED.summary,
  transcript = EXCLUDED.transcript,
  urgency = COALESCE(EXCLUDED.urgency, vapi_calls.urgency),
  action_status = CASE WHEN vapi_calls.action_status = 'pending' AND vapi_calls.action_notes IS NOT NULL THEN 'pending'
                       WHEN vapi_calls.action_status = 'pending' THEN EXCLUDED.action_status
                       ELSE vapi_calls.action_status END,
  reviewed_at = CASE WHEN vapi_calls.action_notes IS NOT NULL THEN vapi_calls.reviewed_at
                     ELSE COALESCE(vapi_calls.reviewed_at, EXCLUDED.reviewed_at) END`;

const ABANDONED = `
INSERT INTO vapi_calls (id, from_number, to_number, started_at, ended_at, duration_seconds, outcome, action_status, reviewed_at)
VALUES ($1,$2,$3,$4,$5,$6,$7,'no_action_needed', now())
ON CONFLICT (id) DO NOTHING`;

/** Once per call. A failure releases the claim so Vapi's retry (or the next event) can finish it. */
async function once(db, kind, ref, fn) {
  if (!(await S.claim(db, kind, ref))) return false;
  try { await fn(); return true; }
  catch (e) { await S.release(db, kind, ref).catch(() => {}); console.error(`[n8n-replace] ${kind} failed:`, e.message); return false; }
}

async function toComms(callId, base) {
  const url = `${base || `http://127.0.0.1:${process.env.PORT || 3000}`}/api/vapi/calls/${encodeURIComponent(callId)}/to-comms`;
  const r = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`to-comms HTTP ${r.status}`);
}

async function handle(db, body, opts = {}) {
  const type = (payloadOf(body).message || {}).type;
  if (type === 'hang') {
    const c = extractHang(body);
    const r = await db.query(ABANDONED, [c.id, c.from_number, c.to_number, c.started_at, c.ended_at, c.duration_seconds, c.outcome]);
    if (r.rowCount) await once(db, 'call-missed', c.id, () => S.alert(`Phone: 1 missed or abandoned call (id ${c.id}).`, '/vapi-actions.html'));
    return { handled: true, id: c.id };
  }
  if (type !== 'end-of-call-report') return { handled: false };
  const c = extract(body);
  if (!c.id) return { handled: false };            // the workflow's insert fails on a NULL id too
  await db.query(UPSERT, [c.id, c.from_number, c.to_number, c.started_at, c.ended_at, c.duration_seconds,
    c.outcome, c.summary, c.transcript, c.urgency, c.action_status]);
  const review = c.has_message && !c.id.includes('smoke-test')
    && !ROOM_NUMBERS.some((n) => c.transfer_destination.includes(n));
  if (!review) return { handled: true, id: c.id };
  // n8n sent voicemails to a second workflow that writes to tables that do not exist, so they alerted
  // nobody. Here a voicemail takes the same path as any other call with a message.
  await once(db, 'call-comms', c.id, () => toComms(c.id, opts.base));
  let dnd = 'off';
  try { const { rows } = await db.query("SELECT value FROM settings WHERE key = 'dnd'"); dnd = (rows[0] && rows[0].value) || 'off'; } catch (_) {}
  if (dnd !== 'on') {
    await once(db, 'call-alert', c.id, () => S.alert(
      `Phone: 1 call to review (${c.outcome}, ${c.duration_seconds}s${c.urgency === 'safeguarding' || c.urgency === 'high' ? ', marked urgent' : ''}). Call id ${c.id}.`,
      '/vapi-actions.html'));
  }
  return { handled: true, id: c.id };
}

const md5 = (v) => (v === null || v === undefined ? null : crypto.createHash('md5').update(String(v)).digest('hex'));

/** Shadow mode: note what would have been written. n8n still does the writing. */
async function shadow(db, body) {
  const type = (payloadOf(body).message || {}).type;
  if (!HANDLED.includes(type)) return;
  const c = type === 'hang' ? extractHang(body) : extract(body);
  if (!c.id) return;
  const would = { from_md5: md5(c.from_number), outcome: c.outcome, duration_seconds: c.duration_seconds,
    summary_md5: md5(c.summary), transcript_md5: md5(c.transcript), urgency: c.urgency || null,
    action_status: c.action_status || 'no_action_needed' };
  await db.query('INSERT INTO n8n_replace_shadow (call_id, event_type, would) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
    [c.id, type, JSON.stringify(would)]);
}

/** Called by /api/vapi/screen-events in place of the old unconditional forward. */
async function route(db, body, headers, forward, opts = {}) {
  const mode = await S.mode(db, 'vapi_events');
  // never take the calls over without a secret: the old route is open when none is set
  if (mode === 'on' && process.env.VAPI_WEBHOOK_SECRET) return handle(db, body, opts);
  if (mode === 'on') console.error('[n8n-replace] vapi_events is on but VAPI_WEBHOOK_SECRET is not set: still forwarding to n8n');
  forward(body, headers);
  if (mode === 'shadow') await shadow(db, body);
  return { handled: false };
}

// ── the take-message tool (n8n `vapi-screener-message`) ───────────────────────
function toolArgs(body) {
  const b = payloadOf(body);
  const msg = b.message || b;
  const call = msg.call || {};
  const tc = (msg.toolCallList || msg.toolCalls || [])[0] || {};
  let a = (tc.function && tc.function.arguments) || tc.arguments || {};
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch (_) { a = {}; } }
  return {
    toolCallId: tc.id || tc.toolCallId || '',
    callId: call.id || msg.callId || null,
    startedAt: call.startedAt || call.createdAt || null,
    fromNumber: (call.customer || {}).number || (msg.customer || {}).number || null,
    name: a.name || a.callerName || 'Unknown caller',
    company: a.company || '',
    message: a.message || a.content || a.text || 'No message provided',
  };
}

/** n8n only sent this to Telegram. Wren's alerts carry no names, so the words are kept on the call. */
async function takeMessage(db, body) {
  const a = toolArgs(body);
  const id = a.callId || (a.toolCallId ? `msg-${a.toolCallId}` : null);
  if (!id) throw new Error('no call id on the tool call');
  const words = `Message left: from ${a.name}${a.company ? ` (${a.company})` : ''}: ${a.message}`.slice(0, 4000);
  const ref = a.toolCallId || crypto.createHash('sha256').update(id + words).digest('hex');
  if (await S.claim(db, 'call-message', ref)) {
    try {
      await db.query(
        `INSERT INTO vapi_calls (id, from_number, started_at, action_status, action_notes)
         VALUES ($1,$2,COALESCE($3::timestamptz, now()),'pending',$4)
         ON CONFLICT (id) DO UPDATE SET action_notes = concat_ws(E'\\n', vapi_calls.action_notes, EXCLUDED.action_notes),
           action_status = 'pending', reviewed_at = NULL`,
        [id, a.fromNumber, a.startedAt, words]);
    } catch (e) { await S.release(db, 'call-message', ref).catch(() => {}); throw e; }
    S.alert(`Phone: 1 message left for you. Call id ${id}.`, '/vapi-actions.html');
  }
  return { results: [{ toolCallId: a.toolCallId, result: 'Message recorded and sent to the owner. Tell the caller he will be in touch soon.' }] };
}

/** Constant-time shared-secret check. `required`: refuse when no secret is configured. */
function secretOk(req, required) {
  const s = process.env.VAPI_WEBHOOK_SECRET;
  // Task 1506: no secret set used to mean "let everybody in", so a new install with the phone
  // assistant's addresses open would have believed anyone. Only a *_dev test database is let off now.
  if (!s) return !required && require('../dograh-secret').isDevDb();
  const h = (v) => crypto.createHash('sha256').update(String(v || '')).digest();
  return crypto.timingSafeEqual(h(req.headers['x-vapi-secret']), h(s));
}

/**
 * Express middleware for every address the phone assistant calls: 503 when this install has no
 * shared secret (nobody can be recognised), 401 when the caller's is wrong or missing.
 */
function requireSecret(req, res, next) {
  if (secretOk(req, false)) return next();
  if (!process.env.VAPI_WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'not_set_up', message: 'The phone assistant is not set up here: no shared secret is set.' });
  }
  return res.status(401).json({ error: 'unauthorised' });
}

module.exports = { requireSecret, HANDLED, extract, extractHang, handle, shadow, route, takeMessage, toolArgs, secretOk };
