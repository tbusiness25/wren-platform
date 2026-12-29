'use strict';
/**
 * twilio.js — b552 (2026-11-04). The Twilio provider adapter.
 *
 * Implements the Wren Phone provider interface (see src/lib/phone/index.js):
 *   validate, provisionPlan, applyPlan, accessToken, validateWebhook,
 *   buildRouting, callStatus.
 *
 * NO npm `twilio` DEPENDENCY. Everything here is `crypto`, `fetch` and
 * `jsonwebtoken`, all of which Wren already has. The twilio helper library is
 * 90-odd transitive packages to do three things — Basic auth, an HMAC and a
 * JWT — and this image is deployed into a nursery, so the smaller the supply
 * chain the better.
 *
 * ── WHAT THIS FILE NEVER DOES ON ITS OWN ────────────────────────────────────
 * applyPlan() is the ONLY mutating call, and it is reachable from exactly one
 * place: POST /api/phone/provider/apply, which requires phone.manage, an
 * explicit confirm token matching the preview it is applying, and a stored
 * credential. With no credential stored (the state this build ships in) every
 * function here either returns a dry-run object computed locally or throws
 * 'not_configured'. Nothing in this build calls Twilio at all.
 *
 * Docs read for this: https://www.twilio.com/docs/voice/twiml
 *                     https://www.twilio.com/docs/usage/security (signatures)
 *                     https://www.twilio.com/docs/iam/access-tokens
 *                     https://www.twilio.com/docs/voice/sdks/javascript
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const store = require('./store');
const twiml = require('./twiml');

const API = 'https://api.twilio.com/2010-04-01';
const TIMEOUT_MS = 12000;

// ── Low-level REST ───────────────────────────────────────────────────────────

/**
 * Twilio REST with the API Key pair as Basic auth (SK…:secret). An API key can
 * be revoked in the console without changing the account's auth token, which is
 * why the Connect page asks for one instead of the auth token.
 */
async function _rest(creds, method, path, form) {
  if (!creds || !creds.account_sid || !creds.api_key_sid || !creds.api_key_secret) {
    const e = new Error('not_configured'); e.code = 'not_configured'; throw e;
  }
  const auth = Buffer.from(`${creds.api_key_sid}:${creds.api_key_secret}`).toString('base64');
  const init = {
    method,
    headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  };
  if (form) {
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = new URLSearchParams(form).toString();
  }
  const r = await fetch(`${API}${path}`, init);
  const text = await r.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch (_) { body = { raw: text }; }
  if (!r.ok) {
    const e = new Error((body && body.message) || `twilio_http_${r.status}`);
    e.status = r.status; e.twilio = body;
    throw e;
  }
  return body;
}

// ── validate ─────────────────────────────────────────────────────────────────

/**
 * Read-only. GETs the account and its incoming numbers so the Connect page can
 * say "these are the numbers on this account" before anything is changed.
 *
 * @param {object} creds {account_sid, api_key_sid, api_key_secret}
 * @returns {Promise<{ok:boolean, account?:object, numbers?:Array, error?:string}>}
 */
async function validate(creds) {
  try {
    const acct = await _rest(creds, 'GET', `/Accounts/${encodeURIComponent(creds.account_sid)}.json`);
    let numbers = [];
    try {
      const n = await _rest(creds, 'GET',
        `/Accounts/${encodeURIComponent(creds.account_sid)}/IncomingPhoneNumbers.json?PageSize=50`);
      numbers = (n && n.incoming_phone_numbers) || [];
    } catch (_) { numbers = []; }
    let apps = [];
    try {
      const a = await _rest(creds, 'GET',
        `/Accounts/${encodeURIComponent(creds.account_sid)}/Applications.json?PageSize=50`);
      apps = (a && a.applications) || [];
    } catch (_) { apps = []; }
    return {
      ok: true,
      account: {
        sid: acct.sid, friendly_name: acct.friendly_name, status: acct.status, type: acct.type,
      },
      numbers: numbers.map(n => ({
        sid: n.sid, phone_number: n.phone_number, friendly_name: n.friendly_name,
        voice_url: n.voice_url, voice_method: n.voice_method,
        voice_fallback_url: n.voice_fallback_url,
        voice_application_sid: n.voice_application_sid,
        status_callback: n.status_callback,
      })),
      applications: apps.map(a => ({
        sid: a.sid, friendly_name: a.friendly_name, voice_url: a.voice_url,
        voice_fallback_url: a.voice_fallback_url, status_callback: a.status_callback,
      })),
    };
  } catch (e) {
    if (e.code === 'not_configured') return { ok: false, error: 'not_configured' };
    return { ok: false, error: e.message, status: e.status || null, detail: e.twilio || null };
  }
}

// ── provisionPlan (DRY RUN — the preview) ────────────────────────────────────

/**
 * Compute, locally, exactly what Apply would create or change. Takes an account
 * object (the shape validate() returns, real or faked for a test) and returns a
 * diff — never a side effect.
 *
 * Twilio's model: a TwiML Application holds the voice URL and the status
 * callback and is what a Voice SDK access token grants outgoing rights to; the
 * number points at Wren's /incoming so Wren owns the fallback chain too. One
 * number has exactly one voice URL, which is why Wren-first and Vapi-first are
 * mutually exclusive (research §2.1, phase 1b).
 *
 * @param {object} account   from validate(): {account, numbers, applications}
 * @param {object} opts      {baseUrl, numberSid?, appFriendlyName?, managerMobile?}
 */
function provisionPlan(account, opts = {}) {
  const base = String(opts.baseUrl || '').replace(/\/+$/, '');
  const errors = [];
  if (!base) errors.push('No public base URL set — Wren does not know what address to give Twilio.');
  if (!/^https:\/\//.test(base)) errors.push('The public base URL must be https — Twilio will not post to http.');

  const appName = opts.appFriendlyName || 'Wren Phone';
  const voiceUrl = `${base}/api/phone/incoming`;
  const statusUrl = `${base}/api/phone/status`;
  const fallbackNote = 'a TwiML Bin holding the static fallback document below';

  const existingApp = (account.applications || []).find(a => a.friendly_name === appName);
  const numbers = account.numbers || [];
  const number = opts.numberSid
    ? numbers.find(n => n.sid === opts.numberSid)
    : (numbers.length === 1 ? numbers[0] : null);

  const steps = [];

  if (existingApp) {
    const changes = [];
    if (existingApp.voice_url !== voiceUrl) changes.push({ field: 'Voice URL', from: existingApp.voice_url || '(none)', to: voiceUrl });
    if (existingApp.status_callback !== statusUrl) changes.push({ field: 'Status callback', from: existingApp.status_callback || '(none)', to: statusUrl });
    steps.push({
      action: changes.length ? 'update' : 'no_change',
      resource: 'TwiML Application',
      name: appName, sid: existingApp.sid, changes,
      explain: changes.length
        ? `The "${appName}" app already exists on this Twilio account. Apply would repoint it at this Wren.`
        : `The "${appName}" app already points at this Wren. Nothing to change.`,
    });
  } else {
    steps.push({
      action: 'create',
      resource: 'TwiML Application',
      name: appName,
      changes: [
        { field: 'Friendly name', from: '(none)', to: appName },
        { field: 'Voice URL', from: '(none)', to: voiceUrl },
        { field: 'Voice method', from: '(none)', to: 'POST' },
        { field: 'Status callback', from: '(none)', to: statusUrl },
      ],
      explain: 'A TwiML Application is the thing a tablet’s access token is allowed to dial out '
             + 'through, and it holds the webhook Twilio calls when a call comes in.',
    });
  }

  if (!number) {
    steps.push({
      action: 'blocked', resource: 'Phone number', name: '(none chosen)', changes: [],
      explain: numbers.length === 0
        ? 'This Twilio account has no phone numbers yet. Buy or port one first — see the three number paths on this page.'
        : `This account has ${numbers.length} numbers. Choose which one should ring in Wren before applying.`,
    });
  } else {
    const changes = [];
    if (number.voice_url !== voiceUrl) changes.push({ field: 'Voice URL', from: number.voice_url || '(none)', to: voiceUrl });
    if (number.voice_method !== 'POST') changes.push({ field: 'Voice method', from: number.voice_method || '(none)', to: 'POST' });
    if (number.status_callback !== statusUrl) changes.push({ field: 'Status callback', from: number.status_callback || '(none)', to: statusUrl });
    if (!number.voice_fallback_url) changes.push({ field: 'Fallback URL', from: '(none)', to: `(you set this by hand: ${fallbackNote})` });
    steps.push({
      action: changes.length ? 'update' : 'no_change',
      resource: 'Phone number', name: number.phone_number, sid: number.sid, changes,
      explain: number.voice_url && number.voice_url !== voiceUrl
        ? `⚠ This number currently answers at ${number.voice_url}. If that is James (Vapi), applying this `
          + 'puts Wren in front of James — read the James hand-off note in the build notes before you do it.'
        : 'The number’s voice URL is what makes a real call arrive in Wren.',
    });
  }

  steps.push({
    action: 'manual', resource: 'Fallback TwiML', name: 'TwiML Bin', changes: [],
    explain: 'Twilio’s API cannot create a TwiML Bin, so this one step is yours: paste the document '
           + 'below into a new TwiML Bin and set it as the number’s "Primary handler fails" URL. '
           + 'It is what answers the phone when wren-server is off.',
    payload: twiml.staticFallback(opts.managerMobile || null),
  });

  return {
    ok: errors.length === 0,
    errors,
    provider: 'twilio',
    account: account.account || null,
    base_url: base,
    steps,
    // What Apply will actually send, so the preview and the action cannot diverge.
    intent: {
      app: { friendly_name: appName, voice_url: voiceUrl, voice_method: 'POST', status_callback: statusUrl,
             sid: existingApp ? existingApp.sid : null },
      number: number ? { sid: number.sid, phone_number: number.phone_number,
                         voice_url: voiceUrl, voice_method: 'POST', status_callback: statusUrl } : null,
    },
  };
}

// ── applyPlan (the only mutating path) ───────────────────────────────────────

async function applyPlan(creds, plan) {
  if (!plan || !plan.intent) throw new Error('apply: no plan');
  const acct = encodeURIComponent(creds.account_sid);
  const done = [];

  // 1. TwiML Application
  let appSid = plan.intent.app.sid;
  if (appSid) {
    const r = await _rest(creds, 'POST', `/Accounts/${acct}/Applications/${encodeURIComponent(appSid)}.json`, {
      VoiceUrl: plan.intent.app.voice_url,
      VoiceMethod: 'POST',
      StatusCallback: plan.intent.app.status_callback,
      StatusCallbackMethod: 'POST',
    });
    done.push({ resource: 'TwiML Application', action: 'updated', sid: r.sid });
  } else {
    const r = await _rest(creds, 'POST', `/Accounts/${acct}/Applications.json`, {
      FriendlyName: plan.intent.app.friendly_name,
      VoiceUrl: plan.intent.app.voice_url,
      VoiceMethod: 'POST',
      StatusCallback: plan.intent.app.status_callback,
      StatusCallbackMethod: 'POST',
    });
    appSid = r.sid;
    done.push({ resource: 'TwiML Application', action: 'created', sid: r.sid });
  }
  await store.setCredential('twilio_twiml_app_sid', appSid);

  // 2. The number
  if (plan.intent.number) {
    const n = plan.intent.number;
    const r = await _rest(creds, 'POST',
      `/Accounts/${acct}/IncomingPhoneNumbers/${encodeURIComponent(n.sid)}.json`, {
        VoiceUrl: n.voice_url,
        VoiceMethod: 'POST',
        StatusCallback: n.status_callback,
        StatusCallbackMethod: 'POST',
      });
    await store.setCredential('twilio_phone_sid', r.sid);
    done.push({ resource: 'Phone number', action: 'repointed', sid: r.sid, number: r.phone_number });
  }

  return { ok: true, applied: done };
}

// ── accessToken (what a browser needs to register and ring) ──────────────────

/**
 * A Twilio Access Token: a JWT signed with the API key SECRET, with the API key
 * SID as `iss` and the kid header, carrying a Voice grant.
 * https://www.twilio.com/docs/iam/access-tokens
 *
 * `identity` is the client name <Dial><Client> targets, so it is the one string
 * the routing engine and the browser must agree on. ttlSeconds is short (one
 * hour) and the softphone refreshes — a token lying around in a tablet's
 * localStorage for a week is a free phone line.
 */
async function accessToken(identity, opts = {}) {
  const creds = await store.getCredentials('twilio');
  if (!creds.account_sid || !creds.api_key_sid || !creds.api_key_secret) {
    const e = new Error('not_configured'); e.code = 'not_configured'; throw e;
  }
  const appSid = creds.twiml_app_sid || await store.getCredential('twilio_twiml_app_sid');
  const ttl = Math.min(3600, Math.max(300, Number(opts.ttlSeconds) || 3600));
  const now = Math.floor(Date.now() / 1000);
  const voiceGrant = { incoming: { allow: true } };
  if (appSid) voiceGrant.outgoing = { application_sid: appSid };

  const token = jwt.sign({
    jti: `${creds.api_key_sid}-${now}`,
    iss: creds.api_key_sid,
    sub: creds.account_sid,
    iat: now,
    exp: now + ttl,
    grants: { identity: String(identity), voice: voiceGrant },
  }, creds.api_key_secret, {
    algorithm: 'HS256',
    header: { cty: 'twilio-fpa;v=1', typ: 'JWT', alg: 'HS256', kid: creds.api_key_sid },
  });
  return { token, identity: String(identity), expires_in: ttl, provider: 'twilio' };
}

// ── validateWebhook ──────────────────────────────────────────────────────────

/**
 * X-Twilio-Signature: base64(HMAC-SHA1(authToken, fullUrl + sorted(k+v) of the
 * POST body)). For a JSON body Twilio instead appends ?bodySHA256= and signs the
 * URL; Wren's webhooks are all form-encoded, so the form branch is what runs,
 * and the JSON branch is here so a future JSON webhook cannot silently skip the
 * check.
 *
 * SIGNED WITH THE ACCOUNT AUTH TOKEN, NOT THE API KEY SECRET. That is why
 * twilio_auth_token is on the credential list even though every REST call uses
 * the API key: signature verification has no other key. Twilio documents this.
 * https://www.twilio.com/docs/usage/security
 *
 * Returns false whenever it cannot prove the request — no auth token stored, no
 * signature header, a malformed body. Fails CLOSED: an unverifiable webhook can
 * make the nursery's phone ring wherever an attacker likes, and a public
 * endpoint that accepts anything because it is not configured yet is the worst
 * of both.
 */
async function validateWebhook(req, opts = {}) {
  const sig = req.headers['x-twilio-signature'];
  if (!sig) return { ok: false, reason: 'no_signature' };
  const authToken = opts.authToken || await store.getCredential('twilio_auth_token');
  if (!authToken) return { ok: false, reason: 'no_auth_token_stored' };

  const url = opts.url || publicUrlFor(req, opts.baseUrl);
  let data = url;
  const bodySha = req.query && req.query.bodySHA256;
  if (bodySha) {
    // JSON-body form: the URL (which already carries bodySHA256) is what is signed.
    const expectedBody = crypto.createHash('sha256')
      .update(typeof req.rawBody === 'string' ? req.rawBody : JSON.stringify(req.body || {})).digest('hex');
    if (expectedBody !== bodySha) return { ok: false, reason: 'body_hash_mismatch' };
  } else {
    const params = req.body && typeof req.body === 'object' ? req.body : {};
    for (const key of Object.keys(params).sort()) {
      const v = params[key];
      data += key + (Array.isArray(v) ? v.join('') : (v == null ? '' : String(v)));
    }
  }
  const expected = crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
  const a = Buffer.from(String(sig));
  const b = Buffer.from(expected);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  return ok ? { ok: true } : { ok: false, reason: 'signature_mismatch' };
}

/**
 * The URL Twilio signed. It has to be the PUBLIC url, byte for byte, including
 * the query string — and behind nginx + a Cloudflare tunnel req.protocol and
 * req.host are the internal ones. So the configured public base URL wins when
 * there is one, and the forwarded headers are the fallback.
 */
function publicUrlFor(req, baseUrl) {
  const path = req.originalUrl || req.url || '';
  if (baseUrl) return String(baseUrl).replace(/\/+$/, '') + path;
  const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || req.protocol || 'https';
  const host = (req.headers['x-forwarded-host'] || '').split(',')[0].trim() || req.headers.host || '';
  return `${proto}://${host}${path}`;
}

// ── buildRouting ─────────────────────────────────────────────────────────────

/**
 * Render a routing-engine plan as TwiML. The engine decided WHO rings; this
 * decides what the carrier is told.
 *
 * @param {object} plan from src/lib/phone/routing.js planForStep()
 * @param {object} ctx  {baseUrl, callSid, groupSlug, stepNo, callerId, record, recordingCallback}
 */
function buildRouting(plan, ctx = {}) {
  const base = String(ctx.baseUrl || '').replace(/\/+$/, '');
  const q = (extra) => {
    const p = new URLSearchParams({ group: ctx.groupSlug || '', step: String(extra.step) });
    return `${base}/api/phone/${extra.path}?${p.toString()}`;
  };

  if (plan.kind === 'closed') {
    return twiml.doc(twiml.say(plan.greeting || 'We are closed at the moment.')
      + twiml.recordVoicemail({ actionUrl: q({ path: 'voicemail', step: plan.step_no || 0 }),
                                maxLength: 120,
                                recordingStatusCallback: ctx.recordingCallback || undefined }));
  }
  if (plan.kind === 'voicemail') {
    return twiml.doc((plan.greeting ? twiml.say(plan.greeting) : '')
      + twiml.recordVoicemail({ actionUrl: q({ path: 'voicemail', step: plan.step_no }),
                                maxLength: 120,
                                recordingStatusCallback: ctx.recordingCallback || undefined }));
  }
  if (plan.kind === 'ring') {
    const targets = plan.targets.map(t => (t.type === 'number'
      ? { kind: 'number', value: t.number }
      : { kind: 'client', value: t.identity }));
    if (!targets.length) {
      // Nothing online for this step. Do not ring nothing for 20 seconds —
      // fall straight through to the next step.
      return twiml.doc(twiml.redirect(q({ path: 'step', step: plan.step_no + 1 })));
    }
    return twiml.doc(
      (plan.greeting ? twiml.say(plan.greeting) : '')
      + (ctx.recordingAnnouncement ? twiml.say(ctx.recordingAnnouncement) : '')
      + twiml.dialStep(targets, {
          timeout: plan.timeout_s,
          actionUrl: q({ path: 'step', step: plan.step_no + 1 }),
          callerId: ctx.callerId || undefined,
          record: Boolean(ctx.record),
          recordingStatusCallback: ctx.recordingCallback || undefined,
        })
    );
  }
  if (plan.kind === 'ended') {
    return twiml.doc(twiml.say(plan.message || 'Thank you for calling. Goodbye.') + twiml.hangup());
  }
  return twiml.doc(twiml.say('Sorry, something went wrong. Please call back.') + twiml.hangup());
}

// ── callStatus ───────────────────────────────────────────────────────────────

async function callStatus(sid) {
  const creds = await store.getCredentials('twilio');
  const r = await _rest(creds, 'GET',
    `/Accounts/${encodeURIComponent(creds.account_sid)}/Calls/${encodeURIComponent(sid)}.json`);
  return { sid: r.sid, status: r.status, duration: r.duration ? Number(r.duration) : null,
           from: r.from, to: r.to, start_time: r.start_time, end_time: r.end_time };
}

// ── b703 (3 Dec 2026): one text, or one call that reads a sentence — used only by the sickness alerts, which
// refuse to call either on a test system or until "send outside Wren" is switched on.
async function sendText(creds, { from, to, body }) {
  return _rest(creds, 'POST', `/Accounts/${encodeURIComponent(creds.account_sid)}/Messages.json`, { From: from, To: to, Body: String(body).slice(0, 320) });
}
async function ringAndSay(creds, { from, to, text }) {
  const say = String(text).replace(/[<>&"']/g, ' ').slice(0, 400);
  return _rest(creds, 'POST', `/Accounts/${encodeURIComponent(creds.account_sid)}/Calls.json`,
    { From: from, To: to, Twiml: `<Response><Say language="en-GB">${say}</Say><Pause length="1"/><Say language="en-GB">${say}</Say></Response>` });
}

module.exports = {
  sendText, ringAndSay,
  name: 'twilio',
  displayName: 'Twilio Programmable Voice',
  credentialFields: [
    { key: 'twilio_account_sid',    label: 'Account SID',    hint: 'Starts AC… — Twilio Console home', secret: false },
    { key: 'twilio_api_key_sid',    label: 'API Key SID',    hint: 'Starts SK… — Account → API keys & tokens → Create API key (Standard)', secret: false },
    { key: 'twilio_api_key_secret', label: 'API Key Secret', hint: 'Shown once, when you create the key', secret: true },
    { key: 'twilio_auth_token',     label: 'Auth Token',     hint: 'Console home. Only used to check that an incoming webhook really came from Twilio.', secret: true },
  ],
  validate, provisionPlan, applyPlan, accessToken, validateWebhook, buildRouting, callStatus,
  publicUrlFor, staticFallback: twiml.staticFallback,
};
