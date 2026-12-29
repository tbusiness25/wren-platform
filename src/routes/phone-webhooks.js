'use strict';
/**
 * phone-webhooks.js — b552 (2026-11-04). The four PUBLIC endpoints the carrier
 * calls, and the only part of Wren Phone that is reachable without a Wren login.
 *
 *   POST /api/phone/incoming    a call arrived      → TwiML for step 1
 *   POST /api/phone/step        the last step ended → TwiML for the next step
 *   POST /api/phone/status      a call's final state (duration, outcome)
 *   POST /api/phone/voicemail   a message was recorded
 *
 * ── HOW THESE ARE GUARDED ───────────────────────────────────────────────────
 * By the provider's own signature, verified on EVERY request, and nothing else.
 * There is no JWT, because Twilio cannot send one.
 *
 * It FAILS CLOSED. No signature header, no stored auth token, a mismatch — all
 * 401. A public endpoint that accepts an unsigned POST because the integration
 * "is not configured yet" is how somebody else's script gets to decide where
 * the nursery's phone rings, and the voice URL is discoverable the moment a
 * number is pointed at it.
 *
 * ── WHY THEY ARE EXEMPT FROM THE PORTAL GATES, AND HOW ──────────────────────
 * The 28 Oct / 31 Oct work put a Wren-login gate in front of every /api route
 * on admin.* and a device gate in front of child data on learning.*. A carrier
 * has neither a staff token nor a device token, so these four paths are named
 * EXACTLY (not by prefix) in `_ADMIN_PUBLIC_EXACT` and in the `_deviceGate`
 * exemption list in editions/ladn/server-unified.js, with the reasoning
 * written there beside the clock-in webhook that has the same shape.
 *
 * Exempting the PREFIX would have been wrong: /api/phone also carries the
 * authenticated routes (the access token, the dial pad, the call log), and a
 * prefix exemption would have put all of them on the public internet. Four
 * paths, named, is the whole exemption.
 *
 * ── NO CHILD DATA PASSES THROUGH HERE ───────────────────────────────────────
 * By construction: the request bodies are carrier call metadata (a CallSid, two
 * phone numbers, a duration) and the responses are TwiML naming ring groups and
 * device identities. Nothing in this file selects a child, a parent or an
 * observation, so the device gate's purpose is unaffected by the exemption.
 */

const express = require('express');
const router = express.Router();

const { getPool } = require('../db/pool');
const phone = require('../lib/phone');
const store = phone.store;
const routing = phone.routing;
const limits = phone.limits;
const twimlLib = phone.twiml;

// Carrier webhooks are form-encoded. Mounted here rather than globally so the
// body shape is the one validateWebhook() signs over.
router.use(express.urlencoded({ extended: false, limit: '64kb' }));
router.use(express.json({ limit: '64kb' }));

const XML = 'text/xml; charset=utf-8';

function sendTwiml(res, xml) {
  res.setHeader('Content-Type', XML);
  res.setHeader('Cache-Control', 'no-store');
  return res.send(xml);
}

/**
 * Verify the signature with the ACTIVE provider. A 401 here is a real refusal,
 * not a redirect: there is no login for a telephone exchange.
 *
 * The reason is logged but never returned — "no_auth_token_stored" tells an
 * attacker which half of the setup is missing.
 */
async function verified(req, res) {
  const provider = await phone.activeProvider();
  const cfg = await store.getConfig();
  let r;
  try {
    r = await provider.validateWebhook(req, { baseUrl: cfg.public_base_url || null });
  } catch (e) {
    console.error('[phone-webhook] verify threw:', e.message);
    r = { ok: false, reason: 'verify_error' };
  }
  if (!r.ok) {
    console.warn(`[phone-webhook] REFUSED ${req.method} ${req.path} provider=${provider.name} reason=${r.reason}`);
    res.status(401).json({ error: 'unauthorised' });
    return null;
  }
  return { provider, cfg };
}

/** The base URL to put in the TwiML we hand back, so the next hop comes home. */
function baseFor(req, cfg) {
  if (cfg.public_base_url) return String(cfg.public_base_url).replace(/\/+$/, '');
  const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || req.protocol || 'https';
  const host = (req.headers['x-forwarded-host'] || '').split(',')[0].trim() || req.headers.host || '';
  return `${proto}://${host}`;
}

/** Find or create the call row for a provider CallSid. */
async function _callRow(sid, patch = {}) {
  const db = getPool();
  const { rows } = await db.query(`
    INSERT INTO phone_calls
      (provider, provider_sid, direction, from_number, to_number, group_id, started_at, outcome)
    VALUES ($1,$2,$3,$4,$5,$6, now(), 'ringing')
    ON CONFLICT (provider_sid) DO UPDATE SET
      from_number = COALESCE(ladn.phone_calls.from_number, EXCLUDED.from_number),
      to_number   = COALESCE(ladn.phone_calls.to_number,   EXCLUDED.to_number),
      group_id    = COALESCE(EXCLUDED.group_id, ladn.phone_calls.group_id)
    RETURNING *
  `, [patch.provider || 'twilio', sid, patch.direction || 'inbound',
      patch.from_number || null, patch.to_number || null, patch.group_id || null]);
  return rows[0];
}

async function _logStep(callId, plan) {
  const rang = (plan.targets || []).map(t => ({
    type: t.type,
    identity: t.identity || null,
    // A staff mobile is a real person's number. The call log keeps it on the
    // call row where it belongs; the per-step blob records only that a PSTN leg
    // was tried, so the step history is not a second copy of staff numbers.
    number: t.number ? 'pstn' : null,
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
 * "Call waiting — tap to answer" to the staff this step is aimed at who have
 * nothing ringing. A NUDGE, not a ringer: src/lib/phone/push.js explains why a
 * web push cannot be promised as a ring, and why the dependable path to a staff
 * phone is the PSTN leg in step 2. Fire and forget — a push that fails must
 * never hold up or fail a call, and a carrier webhook must never wait on one.
 */
function _nudge(plan, sid, from) {
  const ids = plan && plan.nudge_staff_ids;
  if (!ids || !ids.length) return;
  require('../lib/phone/push').callWaiting(ids, {
    sid, from, group_name: plan.group ? plan.group.name : null,
  }).catch(e => console.error('[phone-webhook] push nudge failed:', e.message));
}

/** The recording-announcement sentence, when recording is on. Research §6 item 4:
 *  if it is on, every caller is told, every call, with no exception. */
function announcement(cfg) {
  if (!cfg.recording || !cfg.recording.enabled) return null;
  return cfg.recording.announcement
      || 'This call may be recorded for training and safeguarding purposes.';
}

function ringCtx(req, cfg, group) {
  return {
    baseUrl: baseFor(req, cfg),
    groupSlug: group ? group.slug : null,
    callerId: cfg.caller_id || null,
    record: Boolean(cfg.recording && cfg.recording.enabled),
    recordingAnnouncement: announcement(cfg),
    recordingCallback: `${baseFor(req, cfg)}/api/phone/status`,
  };
}

// ── POST /incoming ───────────────────────────────────────────────────────────
// Twilio posts CallSid, From, To, CallStatus, Direction, plus the Dial result
// fields on later hops. ?group= is how James's hand-off (and the number map)
// names a destination.
router.post('/incoming', async (req, res) => {
  const v = await verified(req, res);
  if (!v) return;
  const { provider, cfg } = v;

  try {
    const b = req.body || {};
    const sid = b.CallSid || b.call_sid || ('unknown-' + Date.now());
    const group = await routing.resolveGroup({ group: req.query.group || b.group, to: b.To });
    const call = await _callRow(sid, {
      provider: provider.name, direction: 'inbound',
      from_number: b.From || null, to_number: b.To || null,
      group_id: group ? group.id : null,
    });

    const firstStep = await _firstStepNo(group);
    const plan = await routing.planForStep(group ? group.slug : null, firstStep);
    await _logStep(call.id, plan);
    if (cfg.recording && cfg.recording.enabled) {
      await getPool().query(`UPDATE phone_calls SET recorded=true WHERE id=$1`, [call.id]);
    }

    // Light up the badge on every device this step is ringing, so a tablet shows
    // the caller before the SDK's own incoming event lands. Belt and braces, and
    // it is what makes the simulator and the carrier look the same on screen.
    if (plan.kind === 'ring') {
      phone.presence.broadcast(
        (plan.targets || []).filter(t => t.type === 'client').map(t => t.identity),
        'incoming_call',
        { sid, from: b.From || null, to: b.To || null, group: group && group.slug,
          group_name: group && group.name, step: plan.step_no, timeout_s: plan.timeout_s,
          simulated: false });
      _nudge(plan, sid, b.From || null);
    }

    return sendTwiml(res, provider.buildRouting(plan, ringCtx(req, cfg, group)));
  } catch (e) {
    console.error('[phone-webhook] /incoming failed:', e.message);
    // NEVER answer a carrier with a 500: Twilio then plays its own error
    // message to a parent. Say something human and hang up.
    return sendTwiml(res, twimlLib.doc(
      twimlLib.say('Sorry, we cannot take your call at the moment. Please try again shortly.')
      + twimlLib.hangup()));
  }
});

async function _firstStepNo(group) {
  if (!group) return 1;
  const { rows } = await getPool().query(
    `SELECT min(step_no) AS n FROM phone_ring_steps WHERE group_id=$1`, [group.id]);
  return (rows[0] && rows[0].n) || 1;
}

// ── POST /step ───────────────────────────────────────────────────────────────
// The action URL of a <Dial>. Twilio posts DialCallStatus: 'completed' means
// somebody answered and the call is now over, anything else means fall through.
router.post('/step', async (req, res) => {
  const v = await verified(req, res);
  if (!v) return;
  const { provider, cfg } = v;

  try {
    const b = req.body || {};
    const sid = b.CallSid || b.call_sid || '';
    const stepNo = Number(req.query.step || b.step || 1);
    const groupSlug = req.query.group || b.group || null;
    const dialStatus = String(b.DialCallStatus || '').toLowerCase();

    const db = getPool();
    const { rows: [call] } = await db.query(
      `SELECT * FROM phone_calls WHERE provider_sid=$1`, [sid]);

    // Close off the step that just ended.
    if (call) {
      await db.query(`
        UPDATE phone_call_steps SET ended_at=now(), result=$3
         WHERE call_id=$1 AND step_no=$2 AND ended_at IS NULL
      `, [call.id, stepNo - 1, dialStatus === 'completed' ? 'answered'
            : dialStatus === 'no-answer' ? 'no_answer'
            : dialStatus ? dialStatus.replace(/-/g, '_') : 'no_answer']);
    }

    // Answered: the two legs were bridged and have now hung up. Nothing more to do.
    if (dialStatus === 'completed') {
      if (call) {
        await db.query(`
          UPDATE phone_calls
             SET outcome='answered', answered_at=COALESCE(answered_at, now())
           WHERE id=$1 AND outcome IN ('ringing')`, [call.id]);
      }
      phone.presence.sendAll('call_ended', { sid, outcome: 'answered' });
      return sendTwiml(res, twimlLib.doc(twimlLib.hangup()));
    }

    const plan = await routing.planForStep(groupSlug, stepNo);
    if (call) await _logStep(call.id, plan);

    if (plan.kind === 'ring') {
      phone.presence.broadcast(
        (plan.targets || []).filter(t => t.type === 'client').map(t => t.identity),
        'incoming_call',
        { sid, from: call && call.from_number, group: groupSlug, step: plan.step_no,
          timeout_s: plan.timeout_s, simulated: false });
      _nudge(plan, sid, call && call.from_number);
    }
    const group = plan.group || await routing.getGroup(groupSlug);
    return sendTwiml(res, provider.buildRouting(plan, ringCtx(req, cfg, group)));
  } catch (e) {
    console.error('[phone-webhook] /step failed:', e.message);
    return sendTwiml(res, twimlLib.doc(
      twimlLib.say('Sorry, we could not connect you. Please call back shortly.') + twimlLib.hangup()));
  }
});

// ── POST /status ─────────────────────────────────────────────────────────────
// The call's final state, and (when recording is on) the recording callback.
// Not TwiML — Twilio ignores the body; a 204 is the polite answer.
router.post('/status', async (req, res) => {
  const v = await verified(req, res);
  if (!v) return;

  try {
    const b = req.body || {};
    const sid = b.CallSid || b.call_sid || '';
    const status = String(b.CallStatus || '').toLowerCase();
    const duration = b.CallDuration != null ? Number(b.CallDuration) : null;
    const db = getPool();

    if (sid) {
      const outcome = status === 'completed' ? 'completed'
        : status === 'busy' || status === 'no-answer' ? 'missed'
        : status === 'failed' || status === 'canceled' ? 'failed'
        : null;
      // Every parameter is cast explicitly. Without the ::text on $3 Postgres
      // cannot infer a type for it inside the CASE (it appears first in an
      // `IS NOT NULL`, which constrains nothing) and the whole statement fails
      // with "could not determine data type of parameter $3" — which, because
      // this handler answers 204 whatever happens so a carrier is never given a
      // 500, failed silently until the harness checked the row.
      await db.query(`
        UPDATE phone_calls
           SET ended_at = CASE WHEN $3::text IS NOT NULL THEN now() ELSE ended_at END,
               duration_s = COALESCE($2::integer, duration_s),
               outcome = CASE
                 -- a voicemail that was left stays a voicemail, whatever the
                 -- carrier calls the leg afterwards
                 WHEN outcome = 'voicemail' THEN 'voicemail'
                 WHEN outcome = 'answered' AND $3::text = 'completed' THEN 'completed'
                 WHEN $3::text IS NOT NULL THEN $3::text
                 ELSE outcome END
         WHERE provider_sid = $1::text
      `, [sid, duration, outcome]);

      if (duration && duration > 0) {
        const { rows: [c] } = await db.query(
          `SELECT direction, to_number FROM phone_calls WHERE provider_sid=$1`, [sid]);
        if (c) {
          const kind = c.direction === 'outbound'
            ? (phone.emergency.classify(c.to_number, ['uk_landline', 'uk_mobile', 'uk_freephone', 'uk_other']).kind || 'uk_mobile')
            : 'inbound';
          await limits.recordSpend(kind, duration);
        }
      }
    }

    // The recording callback arrives on this same URL when <Dial record=…> or
    // <Record recordingStatusCallback=…> finishes.
    if (b.RecordingSid && b.RecordingUrl) {
      const { rows: [call] } = await db.query(
        `SELECT id, from_number, group_id FROM phone_calls WHERE provider_sid=$1`, [sid]);
      // Only file it as a VOICEMAIL when the call never got answered. A recorded
      // conversation is not a message somebody left.
      const { rows: [state] } = await db.query(
        `SELECT outcome FROM phone_calls WHERE provider_sid=$1`, [sid]);
      if (call && state && (state.outcome === 'voicemail' || state.outcome === 'missed')) {
        const rec = await phone.voicemail.store({
          call_id: call.id, provider: v.provider.name,
          recording_sid: b.RecordingSid, recording_url: b.RecordingUrl,
          from_number: call.from_number, group_id: call.group_id,
          duration_s: b.RecordingDuration ? Number(b.RecordingDuration) : null,
        });
        await db.query(`UPDATE phone_calls SET voicemail_id=$2 WHERE id=$1`, [call.id, rec.id]);
      }
    }
    return res.status(204).end();
  } catch (e) {
    console.error('[phone-webhook] /status failed:', e.message);
    return res.status(204).end();
  }
});

// ── POST /voicemail ──────────────────────────────────────────────────────────
// The action URL of a <Record>. Twilio posts RecordingUrl, RecordingSid and
// RecordingDuration, and expects TwiML for what to do next.
router.post('/voicemail', async (req, res) => {
  const v = await verified(req, res);
  if (!v) return;

  try {
    const b = req.body || {};
    const sid = b.CallSid || b.call_sid || '';
    const db = getPool();
    const { rows: [call] } = await db.query(
      `SELECT * FROM phone_calls WHERE provider_sid=$1`, [sid]);

    if (call && b.RecordingSid) {
      const rec = await phone.voicemail.store({
        call_id: call.id, provider: v.provider.name,
        recording_sid: b.RecordingSid, recording_url: b.RecordingUrl || null,
        from_number: call.from_number, group_id: call.group_id,
        duration_s: b.RecordingDuration ? Number(b.RecordingDuration) : null,
      });
      await db.query(`
        UPDATE phone_calls SET voicemail_id=$2, outcome='voicemail', ended_at=now()
         WHERE id=$1`, [call.id, rec.id]);
      phone.presence.sendAll('voicemail_arrived',
        { sid, voicemail_id: rec.id, from: call.from_number });
    } else if (call) {
      // They rang off without speaking. A missed call, not a voicemail — the
      // distinction is what makes the "missed calls" list on the Phone page worth
      // looking at.
      await db.query(
        `UPDATE phone_calls SET outcome='missed', ended_at=now() WHERE id=$1`, [call.id]);
    }

    return sendTwiml(res, twimlLib.doc(
      twimlLib.say('Thank you. We have your message and will call you back. Goodbye.')
      + twimlLib.hangup()));
  } catch (e) {
    console.error('[phone-webhook] /voicemail failed:', e.message);
    return sendTwiml(res, twimlLib.doc(twimlLib.hangup()));
  }
});

module.exports = router;
module.exports.PUBLIC_PATHS = [
  '/api/phone/incoming', '/api/phone/step', '/api/phone/status', '/api/phone/voicemail',
];
