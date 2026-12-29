'use strict';
/**
 * simulator.js — b552 (2026-11-04). The provider that lets the whole phone be
 * tested without a carrier.
 *
 * WHY THIS EXISTS AND WHAT MAKES IT HONEST
 * A simulator that invents its own call model proves nothing. This one:
 *   - asks src/lib/phone/routing.js for the SAME plan a Twilio call gets,
 *   - renders the SAME TwiML through src/lib/phone/twiml.js (and keeps it on
 *     the call record, so what the browser rang and what Twilio would have been
 *     told can be compared side by side),
 *   - then additionally walks the plan itself on a timer, ringing real browsers
 *     over the SSE channel, so answer / no-answer / voicemail can be clicked
 *     through on :3015.
 * The only thing it fakes is the carrier and the audio.
 *
 * Its "webhooks" are signed the same way too — HMAC over the form body with a
 * per-install secret — so the signature-verification code path in
 * routes/phone-webhooks.js is exercised for real rather than skipped on dev.
 *
 * It is also the DEFAULT provider: Wren Phone ships with provider='simulator'
 * and enabled=false, so a fresh install dials nothing and rings nobody until
 * somebody connects a carrier on purpose.
 */

const crypto = require('crypto');
const { getPool } = require('../../db/pool');
const store = require('./store');
const presence = require('./presence');
const routing = require('./routing');
const twiml = require('./twiml');

/** Live simulated calls, by provider_sid. In memory on purpose: a simulated
 *  call does not need to survive a restart, and a timer in a table is a cron
 *  job pretending to be a phone. */
const _calls = new Map();

async function _secret() {
  let s = await store.getCredential('simulator_secret');
  if (!s) {
    s = crypto.randomBytes(24).toString('hex');
    await store.setCredential('simulator_secret', s);
  }
  return s;
}

// ── Interface: validate / provisionPlan / applyPlan ──────────────────────────

async function validate() {
  await _secret();
  return {
    ok: true,
    account: { sid: 'SIMULATOR', friendly_name: 'Wren Phone simulator', status: 'active', type: 'Simulator' },
    numbers: [{ sid: 'PNSIMULATOR', phone_number: '+442079460000', friendly_name: 'Simulated nursery line',
                voice_url: null, voice_method: 'POST', voice_fallback_url: null, status_callback: null }],
    applications: [],
  };
}

function provisionPlan(account, opts = {}) {
  const base = String(opts.baseUrl || '').replace(/\/+$/, '') || '(this Wren)';
  return {
    ok: true, errors: [], provider: 'simulator', account: account && account.account,
    base_url: base,
    steps: [{
      action: 'no_change', resource: 'Simulator', name: 'Wren Phone simulator', changes: [],
      explain: 'The simulator needs no provisioning. "Simulate an incoming call" on the Phone page '
             + 'runs the real routing engine and rings real browsers; nothing is created anywhere, '
             + 'and no carrier is contacted.',
    }],
    intent: { app: null, number: null },
  };
}

async function applyPlan() {
  return { ok: true, applied: [{ resource: 'Simulator', action: 'no_change' }] };
}

// ── Interface: accessToken ───────────────────────────────────────────────────

/**
 * The simulator has no carrier to authenticate against, so the "token" is just
 * the identity plus the presence window — the softphone uses it to know it
 * should listen on the SSE channel rather than boot the Twilio SDK. Deliberately
 * NOT a JWT: nothing verifies it, and minting a signed thing that proves
 * nothing invites somebody later to treat it as proof.
 */
async function accessToken(identity) {
  return {
    token: null, identity: String(identity), expires_in: 3600,
    provider: 'simulator', transport: 'sse',
  };
}

// ── Interface: validateWebhook ───────────────────────────────────────────────

/** HMAC-SHA256 over url + sorted form pairs, hex, in x-wren-sim-signature. */
async function signRequest(url, params) {
  const secret = await _secret();
  let data = String(url);
  for (const k of Object.keys(params || {}).sort()) data += k + String(params[k] == null ? '' : params[k]);
  return crypto.createHmac('sha256', secret).update(Buffer.from(data, 'utf8')).digest('hex');
}

async function validateWebhook(req, opts = {}) {
  const sig = req.headers['x-wren-sim-signature'];
  if (!sig) return { ok: false, reason: 'no_signature' };
  const url = opts.url || _publicUrlFor(req, opts.baseUrl);
  const expected = await signRequest(url, req.body && typeof req.body === 'object' ? req.body : {});
  const a = Buffer.from(String(sig));
  const b = Buffer.from(expected);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  return ok ? { ok: true } : { ok: false, reason: 'signature_mismatch' };
}

function _publicUrlFor(req, baseUrl) {
  const path = req.originalUrl || req.url || '';
  if (baseUrl) return String(baseUrl).replace(/\/+$/, '') + path;
  const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || req.protocol || 'http';
  const host = (req.headers['x-forwarded-host'] || '').split(',')[0].trim() || req.headers.host || '';
  return `${proto}://${host}${path}`;
}

// ── Interface: buildRouting / callStatus ─────────────────────────────────────

/** The same TwiML Twilio would be sent — kept so the two can be compared. */
function buildRouting(plan, ctx = {}) {
  return require('./twilio').buildRouting(plan, ctx);
}

async function callStatus(sid) {
  const c = _calls.get(sid);
  if (!c) return null;
  return { sid, status: c.status, duration: c.duration_s || null, from: c.from, to: c.to };
}

// ── The simulated call engine ────────────────────────────────────────────────

/**
 * Tell the devices this call was ringing that something changed.
 *
 * Addressed to the identities that were ringing, not broadcast to everyone: a
 * laptop in the office does not need "the Baby Room's call went to voicemail"
 * on its screen. The one genuinely building-wide event — a voicemail arriving —
 * goes through presence.sendAll() at its own call site.
 */
function _emit(call, event, data) {
  const targets = call && call.ringing ? call.ringing : [];
  if (call && call.answered_identity && targets.indexOf(call.answered_identity) < 0) {
    targets.push(call.answered_identity);
  }
  if (!targets.length) return 0;
  return presence.broadcast(targets, event, data);
}

async function _logCall(row) {
  const { rows } = await getPool().query(`
    INSERT INTO phone_calls
      (provider, provider_sid, direction, from_number, to_number, group_id, started_at, outcome, step_reached)
    VALUES ('simulator', $1, $2, $3, $4, $5, now(), 'ringing', 0)
    ON CONFLICT (provider_sid) DO UPDATE SET outcome='ringing'
    RETURNING id
  `, [row.provider_sid, row.direction, row.from_number, row.to_number, row.group_id || null]);
  return rows[0].id;
}

async function _logStep(callId, plan) {
  const rang = (plan.targets || []).map(t => ({
    type: t.type, identity: t.identity || null, number: t.number ? 'held' : null,
    label: t.label, online: true,
  }));
  const { rows } = await getPool().query(`
    INSERT INTO phone_call_steps (call_id, step_no, kind, rang, started_at)
    VALUES ($1,$2,$3,$4::jsonb, now()) RETURNING id
  `, [callId, plan.step_no || 0, plan.kind, JSON.stringify(rang)]);
  await getPool().query(`UPDATE phone_calls SET step_reached=$2 WHERE id=$1`,
    [callId, plan.step_no || 0]);
  return rows[0].id;
}

/**
 * Start a simulated inbound call and walk the chain.
 *
 * @param {object} o {from, to, groupSlug, ignoreHours, startedBy}
 * @returns {Promise<object>} the call record
 */
async function startInbound(o = {}) {
  const group = await routing.resolveGroup({ group: o.groupSlug, to: o.to });
  const sid = 'sim-' + crypto.randomUUID();
  const call = {
    provider_sid: sid,
    direction: 'inbound',
    from: o.from || '+447700900123',
    to: o.to || '+442079460000',
    group_slug: group ? group.slug : null,
    group_id: group ? group.id : null,
    status: 'ringing',
    step_no: 0,
    started_at: Date.now(),
    started_by: o.startedBy || null,
    ignoreHours: Boolean(o.ignoreHours),
    timer: null,
    twiml: [],
    events: [],
  };
  call.db_id = await _logCall({
    provider_sid: sid, direction: 'inbound',
    from_number: call.from, to_number: call.to, group_id: call.group_id,
  });
  _calls.set(sid, call);

  const first = await _firstStepNo(group);
  await _advance(sid, first);
  return publicView(sid);
}

async function _firstStepNo(group) {
  if (!group) return 1;
  const { rows } = await getPool().query(
    `SELECT min(step_no) AS n FROM phone_ring_steps WHERE group_id=$1`, [group.id]);
  return (rows[0] && rows[0].n) || 1;
}

/** Move the call to a step: ring it, or take a message, or end. */
async function _advance(sid, stepNo) {
  const call = _calls.get(sid);
  if (!call || call.status === 'ended') return;
  if (call.timer) { clearTimeout(call.timer); call.timer = null; }

  const plan = await routing.planForStep(call.group_slug, stepNo, { ignoreHours: call.ignoreHours });
  call.step_no = plan.step_no != null ? plan.step_no : stepNo;
  call.last_plan = plan;

  const cfg = await store.getConfig();
  const base = cfg.public_base_url || '';
  // Record the TwiML this step WOULD have returned to Twilio. Not used to drive
  // anything here — kept so the Phone page can show it and the two paths can be
  // compared without a carrier.
  call.twiml.push({
    step: call.step_no, kind: plan.kind,
    xml: buildRouting(plan, { baseUrl: base, groupSlug: call.group_slug, callSid: sid }),
  });

  if (plan.kind === 'ended') {
    await _end(sid, 'completed', { message: plan.message });
    _emit(call, 'call_ended', { sid, outcome: 'completed', message: plan.message });
    return;
  }

  if (plan.kind === 'closed' || plan.kind === 'voicemail') {
    await _logStep(call.db_id, plan);
    call.status = 'voicemail';
    _emit(call, 'call_voicemail', { sid, greeting: plan.greeting });
    // A real caller speaks for a while; the simulator waits, then files the
    // message, so the voicemail path completes on its own exactly as it would
    // when the caller hangs up.
    call.timer = setTimeout(() => { leaveVoicemail(sid, {}).catch(() => {}); }, 4000);
    if (call.timer.unref) call.timer.unref();
    return;
  }

  // kind === 'ring'
  const stepRowId = await _logStep(call.db_id, plan);
  call.step_row_id = stepRowId;
  call.status = 'ringing';
  call.ringing = (plan.targets || []).filter(t => t.type === 'client').map(t => t.identity);
  call.ringing_numbers = (plan.targets || []).filter(t => t.type === 'number').length;

  const payload = {
    sid,
    from: call.from,
    to: call.to,
    group: call.group_slug,
    group_name: plan.group ? plan.group.name : null,
    step: call.step_no,
    step_label: plan.label || null,
    timeout_s: plan.timeout_s,
    simulated: true,
    pstn_legs: call.ringing_numbers,
  };
  presence.broadcast(call.ringing, 'incoming_call', payload);
  call.events.push({ at: Date.now(), event: 'ringing', step: call.step_no,
                     targets: call.ringing.length, pstn: call.ringing_numbers });

  // "Call waiting — tap to answer" to the staff this step is aimed at who have
  // nothing ringing. A nudge, not a ringer — see src/lib/phone/push.js. Fire and
  // forget: a push that fails must never hold up or fail a call.
  if ((plan.nudge_staff_ids || []).length) {
    require('./push').callWaiting(plan.nudge_staff_ids, {
      sid, from: call.from, group_name: plan.group ? plan.group.name : null,
    }).catch(() => {});
  }

  // Nothing to ring at all — fall through immediately rather than burning the
  // caller's patience on silence.
  const nothingToRing = !call.ringing.length && !call.ringing_numbers;
  const wait = nothingToRing ? 150 : (plan.timeout_s || 20) * 1000;
  call.timer = setTimeout(() => {
    _noAnswer(sid).catch(e => console.error('[phone-sim] step advance failed:', e.message));
  }, wait);
  if (call.timer.unref) call.timer.unref();
}

async function _noAnswer(sid) {
  const call = _calls.get(sid);
  if (!call || call.status !== 'ringing') return;
  await getPool().query(
    `UPDATE phone_call_steps SET ended_at=now(), result=$2 WHERE id=$1`,
    [call.step_row_id, (call.ringing && call.ringing.length) ? 'no_answer' : 'skipped_offline']);
  presence.broadcast(call.ringing || [], 'call_cancelled', { sid, reason: 'no_answer' });
  call.events.push({ at: Date.now(), event: 'no_answer', step: call.step_no });
  await _advance(sid, call.step_no + 1);
}

/** A browser answered. First one wins; the rest stop ringing. */
async function answer(sid, { staffId, identity } = {}) {
  const call = _calls.get(sid);
  if (!call) return { ok: false, error: 'no_such_call' };
  if (call.status === 'answered') return { ok: false, error: 'already_answered', by: call.answered_label || null };
  if (call.status === 'ended') return { ok: false, error: 'call_ended' };
  if (call.timer) { clearTimeout(call.timer); call.timer = null; }

  let deviceId = null;
  if (identity) {
    const { rows } = await getPool().query(
      `SELECT id, label FROM phone_devices WHERE identity=$1`, [identity]);
    if (rows[0]) { deviceId = rows[0].id; call.answered_label = rows[0].label || identity; }
  }
  call.status = 'answered';
  call.answered_at = Date.now();
  call.answered_identity = identity || null;

  await getPool().query(`
    UPDATE phone_calls
       SET answered_at=now(), answered_by=$2, answered_device=$3, outcome='answered'
     WHERE id=$1`, [call.db_id, staffId || null, deviceId]);
  if (call.step_row_id) {
    await getPool().query(
      `UPDATE phone_call_steps SET ended_at=now(), result='answered' WHERE id=$1`, [call.step_row_id]);
  }

  // Everyone else stops.
  const others = (call.ringing || []).filter(i => i !== identity);
  presence.broadcast(others, 'call_cancelled', { sid, reason: 'answered_elsewhere',
                                                 by: call.answered_label || 'a colleague' });
  presence.send(identity, 'call_connected', { sid, simulated: true, from: call.from });
  call.events.push({ at: Date.now(), event: 'answered', identity });
  return { ok: true, sid, connected: true, simulated: true };
}

/** This device declines. The others keep ringing; the step is not abandoned. */
async function decline(sid, { identity } = {}) {
  const call = _calls.get(sid);
  if (!call) return { ok: false, error: 'no_such_call' };
  call.ringing = (call.ringing || []).filter(i => i !== identity);
  presence.send(identity, 'call_cancelled', { sid, reason: 'declined_here' });
  call.events.push({ at: Date.now(), event: 'declined', identity });
  if (!call.ringing.length && !call.ringing_numbers && call.status === 'ringing') {
    if (call.timer) { clearTimeout(call.timer); call.timer = null; }
    await _noAnswer(sid);
  }
  return { ok: true, sid };
}

/** Move an answered call to another ring group — a warm hand-off. */
async function transfer(sid, { groupSlug, identity } = {}) {
  const call = _calls.get(sid);
  if (!call) return { ok: false, error: 'no_such_call' };
  const g = await routing.getGroup(groupSlug);
  if (!g) return { ok: false, error: 'no_such_group' };
  presence.send(identity, 'call_cancelled', { sid, reason: 'transferred' });
  call.group_slug = g.slug;
  call.group_id = g.id;
  call.status = 'ringing';
  call.answered_identity = null;
  await getPool().query(`UPDATE phone_calls SET group_id=$2, outcome='ringing' WHERE id=$1`,
    [call.db_id, g.id]);
  call.events.push({ at: Date.now(), event: 'transferred', to: g.slug, by: identity });
  await _advance(sid, await _firstStepNo(g));
  return { ok: true, sid, group: g.slug };
}

/** The caller hung up, or a staff member ended the call. */
async function hangup(sid, { identity } = {}) {
  const call = _calls.get(sid);
  if (!call) return { ok: false, error: 'no_such_call' };
  const outcome = call.status === 'answered' ? 'completed'
    : call.status === 'voicemail' ? 'voicemail' : 'missed';
  await _end(sid, outcome, {});
  presence.broadcast([...(call.ringing || []), identity].filter(Boolean), 'call_ended',
    { sid, outcome });
  return { ok: true, sid, outcome };
}

async function _end(sid, outcome, extra) {
  const call = _calls.get(sid);
  if (!call) return;
  if (call.timer) { clearTimeout(call.timer); call.timer = null; }
  call.status = 'ended';
  call.outcome = outcome;
  const dur = call.answered_at ? Math.round((Date.now() - call.answered_at) / 1000) : null;
  call.duration_s = dur;
  await getPool().query(`
    UPDATE phone_calls
       SET ended_at=now(), duration_s=$2, outcome=$3
     WHERE id=$1`, [call.db_id, dur, outcome]);
  call.events.push({ at: Date.now(), event: 'ended', outcome, ...extra });
  // Keep the record around briefly so the UI can read the final state, then let
  // it go — the DB row is the lasting one.
  setTimeout(() => _calls.delete(sid), 120000).unref?.();
}

/**
 * File a simulated voicemail. The audio is a short synthetic WAV so the whole
 * voicemail path — store, transcribe with the local wren-whisper, notify the
 * office — runs end to end without a carrier. Whisper on near-silence returns
 * empty text, which the voicemail module records honestly as such rather than
 * inventing a transcript.
 */
async function leaveVoicemail(sid, { seconds } = {}) {
  const call = _calls.get(sid);
  if (!call || call.status === 'ended') return { ok: false, error: 'no_such_call' };
  const vm = require('./voicemail');
  const secs = Math.max(1, Math.min(20, Number(seconds) || 5));
  const rec = await vm.store({
    call_id: call.db_id,
    provider: 'simulator',
    recording_sid: 'RE' + crypto.randomBytes(8).toString('hex'),
    recording_url: null,
    from_number: call.from,
    group_id: call.group_id,
    duration_s: secs,
    audio: vm.syntheticWav(secs),
  });
  await getPool().query(`UPDATE phone_calls SET voicemail_id=$2 WHERE id=$1`, [call.db_id, rec.id]);
  await _end(sid, 'voicemail', { voicemail_id: rec.id });
  presence.sendAll('voicemail_arrived', { sid, voicemail_id: rec.id, from: call.from });
  return { ok: true, voicemail_id: rec.id };
}

/** Everything the UI is allowed to see about a live simulated call. */
function publicView(sid) {
  const c = _calls.get(sid);
  if (!c) return null;
  return {
    sid: c.provider_sid, direction: c.direction, from: c.from, to: c.to,
    group: c.group_slug, status: c.status, step: c.step_no,
    ringing: (c.ringing || []).length, pstn_legs: c.ringing_numbers || 0,
    started_at: c.started_at, events: c.events, twiml: c.twiml,
    simulated: true,
  };
}

function liveCalls() {
  return [..._calls.keys()].map(publicView).filter(Boolean);
}

module.exports = {
  name: 'simulator',
  displayName: 'Wren Phone simulator (no carrier)',
  credentialFields: [],
  validate, provisionPlan, applyPlan, accessToken, validateWebhook, buildRouting, callStatus,
  // simulator-only
  signRequest, startInbound, answer, decline, transfer, hangup, leaveVoicemail,
  publicView, liveCalls,
  staticFallback: twiml.staticFallback,
};
