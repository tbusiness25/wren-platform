'use strict';
/**
 * phone.js — b552 (2026-11-04). Wren Phone's authenticated API.
 *
 * Everything in this file needs a Wren staff token. The four endpoints a
 * carrier calls are in a separate file (src/routes/phone-webhooks.js), mounted
 * ahead of this one, precisely so that "public" is a property of four named
 * paths rather than of a prefix.
 *
 * TWO CAPABILITIES, and the split is the point:
 *   phone.use     answer a ringing call, dial out, register this device.
 *                 Granted to everybody who is in the building, because the
 *                 whole idea is that the nearest person picks up.
 *   phone.manage  the Roost Phone page: ring groups, hours, the call log,
 *                 voicemails and their transcripts, recording policy, the
 *                 carrier connection. Office and leadership.
 * Both are in MATRIX_REQUIRED_CAPS, so a revoke on the Permissions screen is
 * real rather than decorative (the b505 lesson).
 *
 * CALLER ID AND THE NO-NEW-DATA-PATH RULE
 * A ringing banner shows a matched contact name ONLY by asking the endpoints
 * that already answer "who is this number" for THIS user — see /caller-lookup
 * below, which proxies src/routes/contacts.js over loopback with the caller's
 * own token and never queries a child or a parent table itself. If that
 * endpoint would refuse them, the banner shows the number. A softphone is not
 * a reason to open a second door onto the family record.
 */

const express = require('express');
const router = express.Router();
const http = require('http');
const crypto = require('crypto');

const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { hasCapability, requireCapability } = require('../lib/capabilities');

const phone = require('../lib/phone');
const store = phone.store;
const routing = phone.routing;
const presence = phone.presence;
const emergency = phone.emergency;
const limits = phone.limits;
const voicemail = phone.voicemail;
const appCalls = phone.appCalls;   // b573 (2026-11-09) — app-to-app WebRTC calls

const SDK_PATH = '/vendor/twilio-voice-2.18.5/twilio-voice.min.js';

// ── EventSource cannot set headers ───────────────────────────────────────────
// The SSE stream is the one route that has to take its token in the query
// string, because the browser EventSource API has no way to send an
// Authorization header. Scoped to this single path: the shim runs before
// authenticate() and only for /stream, so no other route gains a ?token= door
// it did not have. (The Roost gate already accepts ?token= for the same
// reason signed media URLs do.)
// b556 adds /screens/stream, the screening card's channel — same reason, same
// narrow scope: an exact list of two SSE paths, so no other route gains a
// ?token= door it did not have.
const _SSE_PATHS = new Set(['/stream', '/screens/stream']);
router.use((req, res, next) => {
  if (_SSE_PATHS.has(req.path) && req.query && req.query.token && !req.headers.authorization) {
    req.headers['x-wren-token'] = String(req.query.token);
  }
  next();
});

// b573c should-fix: the whole-router bump to 2mb (b573) is dropped — raising
// every route's body limit for the sake of ONE of them (the voicemail
// upload) widens what a cheap handler like /heartbeat will accept from
// anybody holding a staff token, for no reason that handler needs. Only
// POST .../voicemail actually carries a base64 recording (capped at 1.5MB
// raw, ~2MB once base64-encoded), so only that one path gets the larger
// parser; everything else in this router stays at the original 64kb.
const _jsonSmall = express.json({ limit: '64kb' });
const _jsonVoicemail = express.json({ limit: '2mb' });
const _VOICEMAIL_PATH = /^\/app\/calls\/[^/]+\/voicemail$/;
router.use((req, res, next) => (_VOICEMAIL_PATH.test(req.path) ? _jsonVoicemail : _jsonSmall)(req, res, next));
router.use(authenticate);

// A parent token must never reach any of this. server-unified.js refuses
// /api/phone on the parents host too (PARENT_DENY); this is the layer that does
// not depend on that one being right.
router.use((req, res, next) => {
  if (!req.user || req.user.role === 'parent') {
    return res.status(403).json({ error: 'staff_only' });
  }
  next();
});

const requireUse = requireCapability('phone.use');

/**
 * The management half — the call log, voicemails and their transcripts, the ring
 * groups, the carrier connection — is ROOST ONLY, as well as phone.manage.
 *
 * Two reasons, and the second is the load-bearing one:
 *   1. The only screens that call these are /phone.html and /phone-connect.html,
 *      which are Roost pages. Nothing on Nest or Seed asks for them.
 *   2. A VOICEMAIL TRANSCRIPT IS A PARENT TALKING. It can name a child and say
 *      something medical. Seed (HR) is explicitly the portal with no child data
 *      on it, and Nest is tablets in rooms. So "which portal is this?" has to be
 *      part of the answer, not just "which capability do you hold?" — a manager
 *      signed in on Seed should still not be reading messages families left.
 *
 * Deliberately checked HERE rather than relying on the HR allow-list in
 * server-unified.js: that list is per top-level segment, and /api/phone has to
 * be open on Seed for the answering half to work at all.
 */
function _roostOnly(req, res, next) {
  if (req._portal !== 'admin') {
    return res.status(403).json({
      error: 'roost_only',
      message: 'The phone settings, call log and voicemails are on Roost.',
    });
  }
  next();
}
const requireManage = [_roostOnly, requireCapability('phone.manage')];

// ── Identity ─────────────────────────────────────────────────────────────────

/**
 * The client identity for this request's device. This is the string
 * <Dial><Client> targets, so it decides whose tablet rings — which means the
 * browser is NOT allowed to choose it freely.
 *
 *   a signed-in member of staff  → 'staff-<id>-<device hash>'
 *   a shared room tablet         → 'tablet-<enrolled device uuid hash>'
 *
 * The device half comes from the X-Wren-Device header the shells already send
 * (localStorage 'wrenDevice'), hashed so a device id is not sprayed through the
 * call log, and truncated to keep the identity inside Twilio's 121-character
 * client-name limit. A browser can change its own device id and get a new
 * identity for itself; it can never mint somebody else's, because the staff id
 * comes from the verified token.
 */
function identityFor(req) {
  // ?device= is read as well as the header because EventSource CANNOT SET
  // HEADERS. Without it the /stream request arrived with no X-Wren-Device,
  // resolved to `staff-<id>-nodev`, and subscribed under an identity that
  // nothing else in the system used — so presence said the device was offline,
  // the routing engine skipped it, and a simulated call rang zero devices while
  // every API test passed. The browser already chooses its own device id (it is
  // localStorage['wrenDevice']), so taking it from the query string here is no
  // weaker than taking it from the header: the STAFF half of the identity comes
  // from the verified token either way, so nobody can mint somebody else's.
  const raw = String(
    req.headers['x-wren-device'] || req.body?.device || (req.query && req.query.device) || ''
  ).trim();
  const h = raw ? crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12) : 'nodev';
  return `staff-${Number(req.user.id)}-${h}`;
}

// ── GET /state — what the softphone needs before it does anything ────────────
// Cheap, called on every shell page load by every signed-in member of staff, so
// it must stay a handful of reads and must never 500 the shell.
router.get('/state', async (req, res) => {
  try {
    const cfg = await store.getConfig();
    const canUse = await hasCapability(req.user, 'phone.use');
    // AND the portal, for the same reason _roostOnly exists: a manager signed in
    // on Nest or Seed holds phone.manage but the management routes will refuse
    // them there, so saying "you can manage" would be a lie the softphone then
    // acts on (it uses this to decide whether to show voicemail toasts).
    const canManage = (req._portal === 'admin') && await hasCapability(req.user, 'phone.manage');
    const provider = await phone.activeProvider();
    const identity = identityFor(req);
    let groups = [];
    if (canUse) {
      groups = (await routing.listGroups())
        .filter(g => g.active)
        .map(g => ({ slug: g.slug, name: g.name, room_id: g.room_id }));
    }
    res.json({
      enabled: Boolean(cfg.enabled),
      provider: provider.name,
      transport: provider.name === 'twilio' ? 'twilio_sdk' : 'sse',
      sdk_path: provider.name === 'twilio' ? SDK_PATH : null,
      identity,
      can_use: canUse,
      can_manage: canManage,
      outbound: canUse && cfg.outbound && cfg.outbound.enabled !== false,
      emergency_notice: emergency.EMERGENCY_NOTICE,
      groups,
      presence_window_s: cfg.presence_window_s || 75,
      recording: { enabled: Boolean(cfg.recording && cfg.recording.enabled) },
    });
  } catch (e) {
    console.error('[phone] /state failed:', e.message);
    res.json({ enabled: false, provider: 'simulator', transport: 'sse', can_use: false,
               can_manage: false, groups: [], error: 'state_unavailable' });
  }
});

// ── GET /token — the provider credential for this device ─────────────────────
router.get('/token', requireUse, async (req, res) => {
  try {
    if (!(await phone.isEnabled())) return res.status(409).json({ error: 'phone_disabled' });
    const provider = await phone.activeProvider();
    const identity = identityFor(req);
    const t = await provider.accessToken(identity, { ttlSeconds: 3600 });
    res.json({ ...t, sdk_path: provider.name === 'twilio' ? SDK_PATH : null });
  } catch (e) {
    if (e.code === 'not_configured') {
      return res.status(409).json({ error: 'provider_not_configured',
        message: 'No phone provider is connected yet. The office connects one on the Phone page.' });
    }
    console.error('[phone] /token failed:', e.message);
    res.status(500).json({ error: 'token_failed' });
  }
});

// ── Device registration + presence ───────────────────────────────────────────

router.post('/register', requireUse, async (req, res) => {
  try {
    const identity = identityFor(req);
    const b = req.body || {};
    const patch = {
      kind: ['tablet', 'laptop', 'mobile_web', 'browser'].includes(b.kind) ? b.kind : 'browser',
      sdk_registered: b.sdk_registered === undefined ? undefined : Boolean(b.sdk_registered),
      on_duty: b.on_duty === undefined ? undefined : Boolean(b.on_duty),
      user_agent: req.headers['user-agent'] || null,
      staff_id: Number(req.user.id),
      enrolled_device_uuid: req.headers['x-wren-device'] ? String(req.headers['x-wren-device']).slice(0, 120) : undefined,
      // b573: which portal this device registered from. The parent-call safety
      // filter (app-calls.js _portalSafe) refuses to ring anything that is not
      // 'admin' or 'learning' — a device that only ever registers from 'hr' is,
      // by construction, a member of staff's own phone on Seed.
      registered_portal: req._portal || undefined,
    };
    // Room, label and "is office" are a MANAGER's decision — they decide whose
    // phone rings for the Baby Room. A device may name itself only if nobody
    // has named it yet, which is how a brand-new tablet arrives with a sensible
    // label instead of a hash.
    const { rows: [existing] } = await getPool().query(
      `SELECT id, label, room_id, is_office FROM phone_devices WHERE identity=$1`, [identity]);
    if (!existing || !existing.label) {
      if (b.label) patch.label = String(b.label).slice(0, 80);
    }
    if (!existing && b.room_id && /^\d+$/.test(String(b.room_id))) patch.room_id = Number(b.room_id);

    const row = await presence.upsertDevice(identity, patch);
    res.json({ ok: true, identity, device_id: row.id, label: row.label,
               room_id: row.room_id, is_office: row.is_office, on_duty: row.on_duty });
  } catch (e) {
    console.error('[phone] /register failed:', e.message);
    res.status(500).json({ error: 'register_failed' });
  }
});

router.post('/heartbeat', requireUse, async (req, res) => {
  try {
    const identity = identityFor(req);
    const b = req.body || {};
    await presence.upsertDevice(identity, {
      staff_id: Number(req.user.id),
      sdk_registered: b.sdk_registered === undefined ? undefined : Boolean(b.sdk_registered),
      on_duty: b.on_duty === undefined ? undefined : Boolean(b.on_duty),
      registered_portal: req._portal || undefined,
    });
    res.json({ ok: true, identity, at: new Date().toISOString() });
  } catch (e) {
    res.status(500).json({ error: 'heartbeat_failed' });
  }
});

router.post('/off-duty', requireUse, async (req, res) => {
  try {
    await presence.markOffline(identityFor(req));
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'off_duty_failed' });
  }
});

// ── GET /stream — the ring channel (SSE) ─────────────────────────────────────
router.get('/stream', requireUse, async (req, res) => {
  const identity = identityFor(req);
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Connection', 'keep-alive');
  // nginx buffers a proxied response by default, which would hold a ring event
  // until the buffer filled. nginx honours this header per-response, so the
  // stream works through the reverse proxy with no nginx config change.
  res.setHeader('X-Accel-Buffering', 'no');
  if (res.flushHeaders) res.flushHeaders();

  const detach = presence.subscribe(identity, res, { staffId: Number(req.user.id) });
  try { await presence.upsertDevice(identity, { staff_id: Number(req.user.id) }); } catch (_) {}
  res.write(`event: hello\ndata: ${JSON.stringify({ identity, at: Date.now() })}\n\n`);

  req.on('close', () => { detach(); });
});

// ── Caller lookup — through the existing permission-checked endpoint only ────
/**
 * The banner's "who is this?". It does NOT query contacts, children or parents.
 * It calls the route that already owns that question, over loopback, forwarding
 * the caller's OWN Authorization and Host headers — so the answer is exactly
 * what this person would get by opening that screen, including a 403.
 *
 * fetch() drops the Host header, and the portal is derived from the hostname,
 * so this uses http.request (the same lesson as b505's aggregator).
 */
function _loopback(req, path) {
  return new Promise((resolve) => {
    const opts = {
      host: '127.0.0.1',
      port: Number(process.env.PORT) || 3000,
      path,
      method: 'GET',
      headers: {
        Host: req.headers.host || 'localhost',
        Authorization: req.headers.authorization || '',
        'x-wren-token': req.headers['x-wren-token'] || '',
        'x-wren-device': req.headers['x-wren-device'] || '',
        Accept: 'application/json',
      },
      timeout: 4000,
    };
    const r = http.request(opts, (resp) => {
      let body = '';
      resp.on('data', c => { body += c; if (body.length > 200000) resp.destroy(); });
      resp.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (_) { json = null; }
        resolve({ status: resp.statusCode, json });
      });
    });
    r.on('timeout', () => { r.destroy(); resolve({ status: 504, json: null }); });
    r.on('error', () => resolve({ status: 502, json: null }));
    r.end();
  });
}

router.get('/caller-lookup', requireUse, async (req, res) => {
  const num = String(req.query.number || '').trim();
  if (!num) return res.json({ number: null, match: null });
  const e164 = emergency.normalise(num) || num;

  // GET /api/contacts?q= matches primary_phone with a LIKE, and a number is
  // stored however it was typed — so try E.164 and then the national form
  // ("020 7946 0000" will not LIKE-match "+442079460000"). Two reads of the same
  // permission-checked endpoint, not a new query against contacts.
  const forms = [e164];
  if (e164.startsWith('+44')) forms.push('0' + e164.slice(3));

  let refused = false;
  for (const form of forms) {
    const out = await _loopback(req, `/api/contacts?q=${encodeURIComponent(form)}&limit=1`);
    if (out.status === 403 || out.status === 401) { refused = true; break; }
    const first = out.json && (Array.isArray(out.json) ? out.json[0]
      : (Array.isArray(out.json.contacts) ? out.json.contacts[0]
      : (Array.isArray(out.json.rows) ? out.json.rows[0] : null)));
    if (first) {
      return res.json({
        number: e164,
        match: {
          // Only ever a display name and what kind of contact it is. No child id,
          // no address, no notes — a ringing banner is read by whoever happens to
          // be standing in front of the tablet.
          name: first.display_name || first.full_name || first.name || null,
          kind: first.status || 'contact',
        },
      });
    }
  }
  if (refused) {
    // The right answer. They may not see the family record, so they see the
    // number — which is all a practitioner needs to decide whether to pick up.
    return res.json({ number: e164, match: null, reason: 'not_permitted_for_you' });
  }
  res.json({ number: e164, match: null });
});

// ── Outbound ─────────────────────────────────────────────────────────────────

/**
 * Ask permission to dial. The browser does the dialling (the Voice SDK opens
 * the leg), so this is the gate rather than the dialler: it refuses emergency
 * numbers, destinations outside the allow-list, a user over their hourly rate
 * and a day over its cap, and it logs the attempt either way.
 *
 * An emergency number is refused HERE as well as in the dial pad, because a
 * check that lives only in the browser is a styling choice.
 */
router.post('/dial', requireUse, async (req, res) => {
  const raw = String((req.body && req.body.to) || '').trim();
  const identity = identityFor(req);
  try {
    const verdict = await limits.canDial(raw, Number(req.user.id));
    if (!verdict.ok) {
      // A blocked emergency attempt is logged on purpose: if somebody tried to
      // dial 999 from a tablet in a crisis, the manager needs to know the
      // refusal happened and that they were told to use a mobile.
      await getPool().query(`
        INSERT INTO phone_calls
          (provider, provider_sid, direction, from_number, to_number, started_at, ended_at, outcome, notes)
        VALUES ($1,$2,'outbound',$3,$4, now(), now(), 'blocked', $5)
      `, [(await phone.activeProvider()).name, 'blocked-' + crypto.randomUUID(),
          identity, emergency.normalise(raw) || raw, verdict.reason]);
      return res.status(verdict.reason === 'emergency_number' ? 451 : 403).json(verdict);
    }

    if (!(await phone.isEnabled())) {
      return res.status(409).json({ ok: false, reason: 'phone_disabled',
        message: 'Wren Phone is not switched on yet.' });
    }
    const provider = await phone.activeProvider();
    if (provider.name === 'simulator') {
      return res.status(409).json({ ok: false, reason: 'simulator_cannot_dial_out',
        message: 'The simulator cannot place a real call. Connect a phone provider on the Phone page first.' });
    }

    const { rows: [call] } = await getPool().query(`
      INSERT INTO phone_calls
        (provider, provider_sid, direction, from_number, to_number, started_at, outcome, answered_by)
      VALUES ($1,$2,'outbound',$3,$4, now(), 'ringing', $5)
      RETURNING id, provider_sid
    `, [provider.name, 'pending-' + crypto.randomUUID(), identity, verdict.e164, Number(req.user.id)]);

    res.json({ ok: true, to: verdict.e164, kind: verdict.kind, call_id: call.id,
               spend: verdict.spend, rate: verdict.rate });
  } catch (e) {
    console.error('[phone] /dial failed:', e.message);
    res.status(500).json({ ok: false, error: 'dial_check_failed' });
  }
});

// ── Live-call actions (simulator transport) ──────────────────────────────────
// On Twilio these happen inside the SDK in the browser (device.accept() etc.);
// the simulator has no SDK, so the same four verbs are served here. The Phone
// page calls whichever the active provider says to.

function _sim() { return require('../lib/phone/simulator'); }

router.post('/calls/:sid/answer', requireUse, async (req, res) => {
  const r = await _sim().answer(req.params.sid, { staffId: Number(req.user.id), identity: identityFor(req) });
  res.status(r.ok ? 200 : 409).json(r);
});

router.post('/calls/:sid/decline', requireUse, async (req, res) => {
  const r = await _sim().decline(req.params.sid, { identity: identityFor(req) });
  res.status(r.ok ? 200 : 409).json(r);
});

router.post('/calls/:sid/transfer', requireUse, async (req, res) => {
  const r = await _sim().transfer(req.params.sid, {
    groupSlug: String((req.body && req.body.group) || ''), identity: identityFor(req) });
  res.status(r.ok ? 200 : 409).json(r);
});

router.post('/calls/:sid/hangup', requireUse, async (req, res) => {
  const r = await _sim().hangup(req.params.sid, { identity: identityFor(req) });
  res.status(r.ok ? 200 : 409).json(r);
});

router.post('/calls/:sid/voicemail', requireUse, async (req, res) => {
  const r = await _sim().leaveVoicemail(req.params.sid, { seconds: req.body && req.body.seconds });
  res.status(r.ok ? 200 : 409).json(r);
});

// ── Simulate an incoming call (the end-to-end test) ─────────────────────────
/**
 * Runs the REAL routing engine and rings REAL browsers. Manager-only, because
 * it makes every tablet in the building ring.
 *
 * `ignore_hours` exists because the honest thing to test at 10pm is the chain,
 * not the clock — and because without it the only way to test routing out of
 * hours would be to edit the opening hours, which is a configuration change to
 * run a test.
 */
router.post('/simulate', requireManage, async (req, res) => {
  try {
    const b = req.body || {};
    const call = await _sim().startInbound({
      from: String(b.from || '+447700900123').slice(0, 24),
      to: String(b.to || '+442079460000').slice(0, 24),
      groupSlug: b.group ? String(b.group) : null,
      ignoreHours: b.ignore_hours !== false,
      startedBy: Number(req.user.id),
    });
    res.json({ ok: true, call });
  } catch (e) {
    console.error('[phone] /simulate failed:', e.message);
    res.status(500).json({ error: 'simulate_failed', message: e.message });
  }
});

router.get('/simulate/live', requireManage, (req, res) => {
  res.json({ calls: _sim().liveCalls() });
});

// ── Devices (manage) ─────────────────────────────────────────────────────────

router.get('/devices', requireManage, async (req, res) => {
  try {
    const devices = await presence.listDevices({ includeRetired: req.query.all === '1' });
    const win = await presence.presenceWindow();
    const open = await routing.isOpen();
    // The alert the research asks for: a room tablet that has gone dark during
    // opening hours is the failure mode that makes step 1 miss, so it is a
    // first-class fact on this response rather than something a screen derives.
    const alerts = open.open
      ? devices.filter(d => d.room_id && !d.online && !d.retired_at)
          .map(d => ({ identity: d.identity, label: d.label, room_name: d.room_name,
                       last_seen_at: d.last_seen_at,
                       message: `${d.label || d.identity} in ${d.room_name || 'a room'} is not online — calls will skip it.` }))
      : [];
    res.json({ devices, presence_window_s: win, open, alerts });
  } catch (e) {
    console.error('[phone] /devices failed:', e.message);
    res.status(500).json({ error: 'devices_failed' });
  }
});

router.patch('/devices/:id', requireManage, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'bad_id' });
  const b = req.body || {};
  const sets = [];
  const vals = [id];
  const push = (sql, v) => { vals.push(v); sets.push(`${sql}=$${vals.length}`); };
  if (b.label !== undefined)     push('label', b.label ? String(b.label).slice(0, 80) : null);
  if (b.room_id !== undefined)   push('room_id', b.room_id ? Number(b.room_id) : null);
  if (b.kind !== undefined && ['tablet', 'laptop', 'mobile_web', 'browser'].includes(b.kind)) push('kind', b.kind);
  if (b.is_office !== undefined) push('is_office', Boolean(b.is_office));
  if (b.retired !== undefined)   sets.push(`retired_at=${b.retired ? 'now()' : 'NULL'}`);
  if (!sets.length) return res.status(400).json({ error: 'nothing_to_change' });
  try {
    const { rows } = await getPool().query(
      `UPDATE phone_devices SET ${sets.join(', ')} WHERE id=$1 RETURNING *`, vals);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true, device: rows[0] });
  } catch (e) {
    console.error('[phone] PATCH /devices failed:', e.message);
    res.status(500).json({ error: 'update_failed' });
  }
});

// ── Ring groups (manage) ─────────────────────────────────────────────────────

router.get('/groups', requireManage, async (req, res) => {
  try {
    const groups = await routing.listGroups();
    const detail = [];
    for (const g of groups) detail.push(await routing.groupDetail(g.slug));
    res.json({ groups: detail });
  } catch (e) {
    console.error('[phone] /groups failed:', e.message);
    res.status(500).json({ error: 'groups_failed' });
  }
});

router.get('/groups/:slug', requireManage, async (req, res) => {
  const g = await routing.groupDetail(req.params.slug);
  if (!g) return res.status(404).json({ error: 'not_found' });
  res.json(g);
});

/** What would happen if the phone rang right now — the same resolution a live
 *  call gets, so the screen cannot flatter the configuration. */
router.get('/groups/:slug/preview', requireManage, async (req, res) => {
  try {
    const chain = await routing.previewChain(req.params.slug,
      { ignoreHours: req.query.ignore_hours === '1' });
    res.json(chain);
  } catch (e) {
    console.error('[phone] group preview failed:', e.message);
    res.status(500).json({ error: 'preview_failed' });
  }
});

/**
 * Replace a group's steps and members.
 *
 * Done in a transaction, and the steps are rewritten rather than diffed: a ring
 * chain is a short ordered list that is edited as a whole on one screen, and a
 * partial save would leave a chain that rings nobody. The GROUP row itself is
 * patched, never replaced, so slug and room survive.
 */
router.put('/groups/:slug', requireManage, async (req, res) => {
  const db = getPool();
  const client = await db.connect();
  try {
    const g = await routing.getGroup(req.params.slug);
    if (!g) return res.status(404).json({ error: 'not_found' });
    const b = req.body || {};
    if (!Array.isArray(b.steps) || !b.steps.length) {
      return res.status(400).json({ error: 'steps_required',
        message: 'A ring group needs at least one step.' });
    }
    if (b.steps.length > 6) {
      return res.status(400).json({ error: 'too_many_steps',
        message: 'Six steps is the most Wren will chain — a caller should not wait longer than that.' });
    }

    await client.query('BEGIN');
    if (b.name !== undefined || b.greeting !== undefined || b.active !== undefined) {
      await client.query(`
        UPDATE phone_ring_groups
           SET name = COALESCE($2, name),
               greeting = COALESCE($3, greeting),
               active = COALESCE($4, active)
         WHERE id = $1`, [g.id,
           b.name ? String(b.name).slice(0, 80) : null,
           b.greeting === undefined ? null : (b.greeting ? String(b.greeting).slice(0, 500) : null),
           b.active === undefined ? null : Boolean(b.active)]);
    }
    await client.query(`DELETE FROM phone_ring_steps WHERE group_id=$1`, [g.id]);

    let n = 0;
    for (const s of b.steps) {
      n++;
      const kind = s.kind === 'voicemail' ? 'voicemail' : 'ring';
      const { rows: [step] } = await client.query(`
        INSERT INTO phone_ring_steps (group_id, step_no, label, timeout_s, kind)
        VALUES ($1,$2,$3,$4,$5) RETURNING id
      `, [g.id, n, s.label ? String(s.label).slice(0, 80) : null,
          Math.max(5, Math.min(60, Number(s.timeout_s) || 20)), kind]);
      if (kind === 'voicemail') continue;
      let order = 0;
      for (const m of (Array.isArray(s.members) ? s.members : [])) {
        order += 10;
        const type = String(m.member_type || '');
        if (!['room_tablets', 'room_staff', 'office_devices', 'staff', 'device', 'number'].includes(type)) continue;
        let numberE164 = null;
        if (type === 'number') {
          const cls = emergency.classify(m.number_e164 || m.number || '',
            ['uk_landline', 'uk_mobile', 'uk_freephone', 'uk_other']);
          if (!cls.ok) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'bad_number', detail: cls,
              message: cls.message || 'That number cannot be used as a ring target.' });
          }
          numberE164 = cls.e164;
        }
        await client.query(`
          INSERT INTO phone_ring_step_members
            (step_id, member_type, room_id, staff_id, device_id, number_e164, sort_order)
          VALUES ($1,$2,$3,$4,$5,$6,$7)
        `, [step.id, type,
            m.room_id ? Number(m.room_id) : null,
            m.staff_id ? Number(m.staff_id) : null,
            m.device_id ? Number(m.device_id) : null,
            numberE164, order]);
      }
    }
    await client.query('COMMIT');
    res.json({ ok: true, group: await routing.groupDetail(g.slug) });
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('[phone] PUT /groups failed:', e.message);
    res.status(500).json({ error: 'save_failed', message: e.message });
  } finally {
    client.release();
  }
});

// ── Settings (manage) ────────────────────────────────────────────────────────

router.get('/settings', requireManage, async (req, res) => {
  try {
    res.json({
      config: await store.getConfig(),
      credentials: await store.credentialStatus(),
      providers: phone.providerCatalogue(),
      spend_today: await limits.todaySpend(),
      sdk_path: SDK_PATH,
    });
  } catch (e) {
    console.error('[phone] /settings failed:', e.message);
    res.status(500).json({ error: 'settings_failed' });
  }
});

router.put('/settings', requireManage, async (req, res) => {
  const b = req.body || {};
  const written = [];
  try {
    for (const key of Object.keys(b)) {
      if (!store.CONFIG_KEYS.includes(key)) continue;

      // RECORDING IS THE ONE SETTING WITH A PRECONDITION (research §6 item 4).
      // Turning it on without an announcement and a retention period is not a
      // configuration mistake, it is an unlawful recording. So the server
      // refuses it rather than the form merely discouraging it.
      if (key === 'recording') {
        const r = b.recording || {};
        if (r.enabled) {
          const ann = String(r.announcement || '').trim();
          const days = Number(r.retention_days);
          if (ann.length < 15) {
            return res.status(400).json({ error: 'recording_needs_announcement',
              message: 'Call recording cannot be switched on without the sentence every caller will hear. '
                     + 'UK law expects callers to be told at the start of the call.' });
          }
          if (!Number.isInteger(days) || days < 1 || days > 365) {
            return res.status(400).json({ error: 'recording_needs_retention',
              message: 'Call recording needs a retention period in days (1–365). Recordings cannot be kept indefinitely.' });
          }
          await store.setConfigValue('recording', {
            enabled: true, announcement: ann, retention_days: days,
            turned_on_by: Number(req.user.id), turned_on_at: new Date().toISOString(),
          }, req.user.id);
          written.push(key);
          continue;
        }
      }

      if (key === 'caller_id' && b.caller_id) {
        const cls = emergency.classify(b.caller_id, ['uk_landline', 'uk_mobile', 'uk_freephone', 'uk_other']);
        if (!cls.ok) return res.status(400).json({ error: 'bad_caller_id', detail: cls });
        await store.setConfigValue('caller_id', cls.e164, req.user.id);
        written.push(key);
        continue;
      }

      await store.setConfigValue(key, b[key], req.user.id);
      written.push(key);
    }
    res.json({ ok: true, written, config: await store.getConfig() });
  } catch (e) {
    console.error('[phone] PUT /settings failed:', e.message);
    res.status(500).json({ error: 'save_failed', message: e.message });
  }
});

// ── Provider connection (manage) ─────────────────────────────────────────────

/** Store credentials. Never echoes a value back — only the mask. */
router.post('/provider/credentials', requireManage, async (req, res) => {
  const b = req.body || {};
  const written = [];
  try {
    for (const key of Object.keys(b)) {
      if (!store.CREDENTIAL_KEYS.includes(key)) continue;
      const v = b[key];
      if (v === null || v === '') { await store.setCredential(key, null); written.push(key); continue; }
      if (typeof v !== 'string' || v.length > 200) continue;
      // Never store the mask the page showed back as the real value.
      if (/^•+/.test(v)) continue;
      await store.setCredential(key, v.trim());
      written.push(key);
    }
    res.json({ ok: true, written, credentials: await store.credentialStatus() });
  } catch (e) {
    console.error('[phone] credentials failed:', e.message);
    res.status(500).json({ error: 'save_failed' });
  }
});

/** Read-only: does the credential work, and what is already on the account? */
router.post('/provider/validate', requireManage, async (req, res) => {
  try {
    const name = String((req.body && req.body.provider) || await store.getConfigValue('provider', 'simulator'));
    const provider = phone.getProvider(name);
    if (provider.implemented === false) {
      return res.status(501).json({ ok: false, error: 'provider_not_implemented',
        message: `${provider.displayName} is not built yet — see src/lib/phone/telnyx.js.` });
    }
    const creds = await store.getCredentials(provider.name);
    const out = await provider.validate(creds);
    res.json(out);
  } catch (e) {
    console.error('[phone] validate failed:', e.message);
    res.status(500).json({ ok: false, error: 'validate_failed', message: e.message });
  }
});

/**
 * The PREVIEW. Pure: computes the diff from what validate() found and returns a
 * confirm token that is the hash of the plan. Apply will only act on a plan
 * whose token it is given, so the thing applied is the thing that was read.
 */
const _previews = new Map();     // token -> {plan, at, by}

router.post('/provider/preview', requireManage, async (req, res) => {
  try {
    const name = String((req.body && req.body.provider) || await store.getConfigValue('provider', 'simulator'));
    const provider = phone.getProvider(name);
    if (provider.implemented === false) {
      return res.status(501).json({ ok: false, error: 'provider_not_implemented' });
    }
    const cfg = await store.getConfig();
    let account;
    if (req.body && req.body.account) {
      // A supplied account object is how this is tested without a carrier (and
      // how the Phone page shows an example before anything is connected). It
      // only ever feeds the pure diff; it can never cause a write.
      account = req.body.account;
    } else {
      const creds = await store.getCredentials(provider.name);
      account = await provider.validate(creds);
      if (!account.ok) {
        return res.status(400).json({ ok: false, error: 'validate_first', detail: account });
      }
    }
    const plan = provider.provisionPlan(account, {
      baseUrl: (req.body && req.body.base_url) || cfg.public_base_url,
      numberSid: req.body && req.body.number_sid,
      managerMobile: cfg.manager_mobile,
    });
    const token = crypto.createHash('sha256')
      .update(JSON.stringify(plan.intent) + '|' + provider.name).digest('hex').slice(0, 32);
    _previews.set(token, { plan, provider: provider.name, at: Date.now(), by: Number(req.user.id) });
    // Preview tokens are short-lived: a diff computed an hour ago may not
    // describe the account any more.
    for (const [k, v] of _previews) if (Date.now() - v.at > 15 * 60 * 1000) _previews.delete(k);
    res.json({ ...plan, confirm_token: token, expires_in_s: 900, simulated_account: Boolean(req.body && req.body.account) });
  } catch (e) {
    console.error('[phone] preview failed:', e.message);
    res.status(500).json({ ok: false, error: 'preview_failed', message: e.message });
  }
});

/**
 * APPLY — the only call in Wren Phone that changes anything on a carrier
 * account. Four conditions, all of them required:
 *   phone.manage, an owner/manager role, a confirm token matching a preview
 *   this same person generated in the last fifteen minutes, and a stored
 *   credential. A preview built from a supplied `account` object cannot be
 *   applied at all.
 */
router.post('/provider/apply', requireManage, async (req, res) => {
  try {
    if (!hasRole(req.user, 'manager', 'admin', 'owner')) {
      return res.status(403).json({ error: 'manager_only' });
    }
    const token = String((req.body && req.body.confirm_token) || '');
    const entry = _previews.get(token);
    if (!entry) {
      return res.status(409).json({ error: 'no_matching_preview',
        message: 'Read the preview again before applying — Wren only applies a plan it has just shown you.' });
    }
    if (entry.by !== Number(req.user.id)) {
      return res.status(403).json({ error: 'preview_belongs_to_someone_else' });
    }
    if (Date.now() - entry.at > 15 * 60 * 1000) {
      _previews.delete(token);
      return res.status(409).json({ error: 'preview_expired' });
    }
    if (entry.plan.simulated_account) {
      return res.status(400).json({ error: 'cannot_apply_example' });
    }
    const provider = phone.getProvider(entry.provider);
    const creds = await store.getCredentials(provider.name);
    const out = await provider.applyPlan(creds, entry.plan);
    _previews.delete(token);
    await store.setConfigValue('provider', provider.name, req.user.id);
    res.json(out);
  } catch (e) {
    console.error('[phone] apply failed:', e.message);
    res.status(500).json({ ok: false, error: 'apply_failed', message: e.message });
  }
});

router.get('/provider/fallback-twiml', requireManage, async (req, res) => {
  const cfg = await store.getConfig();
  res.type('text/plain').send(phone.twiml.staticFallback(cfg.manager_mobile || null));
});

// ── Call log + voicemails (manage) ───────────────────────────────────────────

router.get('/calls', requireManage, async (req, res) => {
  try {
    const limit = Math.min(200, Number(req.query.limit) || 50);
    const outcome = req.query.outcome ? String(req.query.outcome) : null;
    const { rows } = await getPool().query(`
      SELECT c.*, g.name AS group_name,
             s.first_name || ' ' || s.last_name AS answered_by_name,
             d.label AS answered_device_label,
             (SELECT count(*) FROM phone_call_steps st WHERE st.call_id=c.id) AS steps
        FROM phone_calls c
        LEFT JOIN phone_ring_groups g ON g.id = c.group_id
        LEFT JOIN staff s ON s.id = c.answered_by
        LEFT JOIN phone_devices d ON d.id = c.answered_device
       WHERE ($1::text IS NULL OR c.outcome = $1)
       ORDER BY c.started_at DESC
       LIMIT $2
    `, [outcome, limit]);
    const { rows: [stats] } = await getPool().query(`
      SELECT count(*) AS total,
             count(*) FILTER (WHERE outcome='answered' OR outcome='completed') AS answered,
             count(*) FILTER (WHERE outcome='missed')   AS missed,
             count(*) FILTER (WHERE outcome='voicemail') AS voicemail,
             count(*) FILTER (WHERE outcome='blocked')  AS blocked,
             count(*) FILTER (WHERE step_reached >= 2)  AS reached_step_2
        FROM phone_calls
       WHERE started_at > now() - interval '30 days'
    `);
    res.json({ calls: rows, stats });
  } catch (e) {
    console.error('[phone] /calls failed:', e.message);
    res.status(500).json({ error: 'calls_failed' });
  }
});

router.get('/calls/:id/steps', requireManage, async (req, res) => {
  const { rows } = await getPool().query(
    `SELECT * FROM phone_call_steps WHERE call_id=$1 ORDER BY step_no`, [Number(req.params.id)]);
  res.json({ steps: rows });
});

router.get('/voicemails', requireManage, async (req, res) => {
  try {
    res.json({ voicemails: await voicemail.list({
      unheardOnly: req.query.unheard === '1', limit: req.query.limit }) });
  } catch (e) {
    console.error('[phone] /voicemails failed:', e.message);
    res.status(500).json({ error: 'voicemails_failed' });
  }
});

router.post('/voicemails/:id/heard', requireManage, async (req, res) => {
  const row = await voicemail.markHeard(Number(req.params.id), Number(req.user.id));
  if (!row) return res.status(404).json({ error: 'not_found' });
  res.json({ ok: true, voicemail: row });
});

/** Re-run the local transcription (whisper was down, or it came back empty). */
router.post('/voicemails/:id/transcribe', requireManage, async (req, res) => {
  try {
    const text = await voicemail.transcribe(Number(req.params.id), null);
    res.json({ ok: true, transcript: text == null ? null : text });
  } catch (e) {
    res.status(502).json({ ok: false, error: 'transcribe_failed', message: e.message });
  }
});

/** Stream the recording audio. Proxied with the stored carrier credentials so
 *  the recording URL (which is credential-protected) never reaches a browser. */
router.get('/voicemails/:id/audio', requireManage, async (req, res) => {
  try {
    const { rows: [vm] } = await getPool().query(
      `SELECT * FROM phone_voicemails WHERE id=$1 AND deleted_at IS NULL`, [Number(req.params.id)]);
    if (!vm) return res.status(404).json({ error: 'not_found' });
    if (vm.provider === 'simulator') {
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(voicemail.syntheticWav(vm.duration_s || 5));
    }
    const buf = await voicemail.fetchRecording(vm);
    if (!buf) return res.status(404).json({ error: 'no_audio' });
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'no-store');
    res.send(buf);
  } catch (e) {
    console.error('[phone] voicemail audio failed:', e.message);
    res.status(502).json({ error: 'audio_failed' });
  }
});

// ── Rooms + staff pickers for the group editor ──────────────────────────────
router.get('/pickers', requireManage, async (req, res) => {
  try {
    const db = getPool();
    const { rows: rooms } = await db.query(
      `SELECT id, name FROM rooms ORDER BY id`);
    // Names and ids only — this feeds two <select>s. No contact details.
    const { rows: staff } = await db.query(
      `SELECT id, first_name || ' ' || last_name AS name, role, room_id
         FROM staff WHERE is_active ORDER BY first_name, last_name`);
    const devices = (await presence.listDevices()).map(d => ({
      id: d.id, identity: d.identity, label: d.label, room_id: d.room_id, online: d.online,
    }));
    res.json({ rooms, staff, devices });
  } catch (e) {
    console.error('[phone] /pickers failed:', e.message);
    res.status(500).json({ error: 'pickers_failed' });
  }
});

/* ═══════════════════════════════════════════════════════════════════════════
   b556 (2026-11-05) — James screening: the card, and the decision.

   The library is src/lib/phone/screening.js; this is its staff-facing half.

   WHY THESE ROUTES DO NOT REQUIRE phone.use. A screened call is a decision
   about whether to be interrupted, not an audio leg — it has to work on an
   install where Wren Phone is switched off entirely (which is how b552 ships:
   provider 'simulator', enabled false). Requiring the softphone capability
   would mean a revoked phone.use silently stopped James from reaching anybody.

   WHAT GATES THEM INSTEAD, and it is a stronger gate: MEMBERSHIP. Every read
   and every write is scoped to `$me = ANY(wanted_staff_ids)` inside the
   library, so a practitioner's own token returns an empty list and a decision
   on somebody else's screen is 403 — there is no "all screens" endpoint on this
   half at all. The ANSWER to "a practitioner never sees the card" is this, not
   a role check that would have to be kept in step with the Permissions screen.

   The MANAGEMENT half (who is screenable, quiet hours, the log) is
   requireManage: Roost only, plus phone.manage, exactly like the call log —
   and for the same reason, because a screened-call log is a list of adults'
   names, numbers and what they wanted.
   ═══════════════════════════════════════════════════════════════════════════ */
const screening = phone.screening;

/** GET /screens — what is ringing for me. The 2-second poll's answer. */
router.get('/screens', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const screens = await screening.openForStaff(req.user.id);
    res.json({ screens, now: new Date().toISOString() });
  } catch (e) {
    console.error('[phone] /screens failed:', e.message);
    res.json({ screens: [], error: 'unavailable' });
  }
});

/** GET /screens/stream — the same thing, pushed. */
router.get('/screens/stream', async (req, res) => {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Connection', 'keep-alive');
  // nginx buffers a proxied response by default; it honours this per-response,
  // so the card appears when James calls the tool and not when a buffer fills.
  res.setHeader('X-Accel-Buffering', 'no');
  if (res.flushHeaders) res.flushHeaders();

  const detach = screening.subscribe(Number(req.user.id), res);
  res.write(`event: hello\ndata: ${JSON.stringify({ staff_id: Number(req.user.id), at: Date.now() })}\n\n`);

  // Anything already ringing, so a page opened mid-screen shows the card.
  try {
    for (const card of await screening.openForStaff(req.user.id)) {
      res.write(`event: screen_open\ndata: ${JSON.stringify(card)}\n\n`);
    }
  } catch (_) { /* the poll fallback will find it */ }

  req.on('close', () => { detach(); });
});

/** GET /screens/:id — one card, for a push that was tapped. */
router.get('/screens/:id', async (req, res) => {
  try {
    const card = await screening.getForStaff(req.params.id, req.user.id);
    if (!card) return res.status(404).json({ error: 'not_found' });
    res.json(card);
  } catch (e) {
    res.status(500).json({ error: 'failed' });
  }
});

/**
 * POST /screens/:id/decide {decision, minutes}
 *   answer   → James is told to transfer, and where to
 *   message  → "Not now" — James takes a message
 *   callback → "I'll call back in N minutes" — James says so, then takes one
 *
 * First press wins; the losers get 409 and their card closes with who took it.
 */
router.post('/screens/:id/decide', async (req, res) => {
  const decision = String((req.body && req.body.decision) || '').toLowerCase();
  try {
    const out = await screening.decide(req.params.id, req.user.id, decision,
      { minutes: req.body && req.body.minutes });
    if (!out.ok) return res.status(out.status || 400).json(out);
    res.json({
      ok: true, decision, status: out.screen.status,
      destination: out.answer.destination ? out.answer.destination.number : null,
      destination_type: out.answer.destination ? out.answer.destination.type : null,
      callback_minutes: out.answer.callback_minutes || null,
      // Honest about whether James is still on the line to hear it. A decision
      // taken after the window has closed is recorded but changes nothing.
      reached_james: Boolean(out.parked),
    });
  } catch (e) {
    console.error('[phone] /screens decide failed:', e.message);
    res.status(500).json({ error: 'decide_failed' });
  }
});

/** GET /screening/me — my own switches, for the card's "I'm not available" hint. */
router.get('/screening/me', async (req, res) => {
  try {
    const mine = (await screening.people()).find(p => Number(p.staff_id) === Number(req.user.id)) || null;
    res.json({ screening: mine ? {
      screenable: mine.screenable, available: mine.available, destination: mine.destination,
      in_quiet_hours: mine.in_quiet_hours, can_be_rung: mine.can_be_rung,
    } : null });
  } catch (e) { res.json({ screening: null }); }
});

/**
 * PUT /screening/me — a person's OWN availability switch, without phone.manage.
 * Deliberately narrow: `available` only. Who is screenable at all, their quiet
 * hours and their destination stay a manage-level decision, so somebody cannot
 * quietly add themselves to the list of people James interrupts.
 */
router.put('/screening/me', async (req, res) => {
  try {
    const { rows } = await getPool().query(`
      UPDATE phone_screen_prefs
         SET available = $2, updated_at = now(), updated_by = $1
       WHERE staff_id = $1 RETURNING staff_id, available`,
      [Number(req.user.id), Boolean(req.body && req.body.available)]);
    if (!rows[0]) return res.status(404).json({ error: 'not_on_the_screening_list' });
    res.json({ ok: true, available: rows[0].available });
  } catch (e) {
    res.status(500).json({ error: 'save_failed' });
  }
});

// ── Management (Roost + phone.manage) ───────────────────────────────────────

router.get('/screening/people', requireManage, async (req, res) => {
  try {
    const people = await screening.people();
    res.json({
      people,
      decision_window_ms: screening.DECISION_WINDOW_MS,
      // Honest state for the page's banner: can an answered call actually be
      // put through to a softphone yet, or only to a mobile?
      wren_phone_live: Boolean(await phone.isEnabled()) && Boolean((await store.getConfig()).caller_id),
      push_configured: phone.push.isConfigured(),
    });
  } catch (e) {
    console.error('[phone] /screening/people failed:', e.message);
    res.status(500).json({ error: 'failed' });
  }
});

/** PUT /screening/people/:staffId — screenable, available, destination, quiet hours, aliases. */
router.put('/screening/people/:staffId', requireManage, async (req, res) => {
  const id = Number(req.params.staffId);
  if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: 'bad_staff_id' });
  const b = req.body || {};

  const dest = b.destination === undefined ? null : String(b.destination);
  if (dest !== null && !['mobile', 'wren_phone'].includes(dest)) {
    return res.status(400).json({ error: 'bad_destination' });
  }
  const t = (v) => {
    if (v === undefined) return undefined;
    if (v === null || v === '') return null;
    return /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(v)) ? String(v) : false;
  };
  const qf = t(b.quiet_from), qt = t(b.quiet_to);
  if (qf === false || qt === false) return res.status(400).json({ error: 'bad_quiet_hours' });

  // A number typed here is dialled by James. Normalise it and refuse anything
  // the emergency guard refuses, so the screening page cannot become a way to
  // make the nursery's phone line dial a premium-rate number.
  let num = b.destination_number === undefined ? undefined
          : (b.destination_number ? emergency.normalise(b.destination_number) : null);
  if (num) {
    const chk = emergency.check(num);
    if (chk && chk.ok === false) return res.status(400).json({ error: 'blocked_number', reason: chk.reason });
  }

  try {
    const { rows } = await getPool().query(`
      INSERT INTO phone_screen_prefs
        (staff_id, screenable, available, destination, destination_number,
         quiet_from, quiet_to, aliases, updated_at, updated_by)
      VALUES ($1, COALESCE($2, false), COALESCE($3, true), COALESCE($4, 'mobile'),
              $5, $6::time, $7::time, COALESCE($8::text[], '{}'::text[]), now(), $9)
      ON CONFLICT (staff_id) DO UPDATE SET
        screenable         = COALESCE($2, ladn.phone_screen_prefs.screenable),
        available          = COALESCE($3, ladn.phone_screen_prefs.available),
        destination        = COALESCE($4, ladn.phone_screen_prefs.destination),
        destination_number = CASE WHEN $10::boolean THEN $5 ELSE ladn.phone_screen_prefs.destination_number END,
        quiet_from         = CASE WHEN $11::boolean THEN $6::time ELSE ladn.phone_screen_prefs.quiet_from END,
        quiet_to           = CASE WHEN $12::boolean THEN $7::time ELSE ladn.phone_screen_prefs.quiet_to END,
        aliases            = COALESCE($8::text[], ladn.phone_screen_prefs.aliases),
        updated_at         = now(),
        updated_by         = $9
      RETURNING staff_id
    `, [
      id,
      b.screenable === undefined ? null : Boolean(b.screenable),
      b.available === undefined ? null : Boolean(b.available),
      dest,
      num === undefined ? null : num,
      qf === undefined ? null : qf,
      qt === undefined ? null : qt,
      b.aliases === undefined ? null
        : (Array.isArray(b.aliases) ? b.aliases : String(b.aliases).split(','))
            .map(x => String(x).trim().toLowerCase()).filter(Boolean).slice(0, 8),
      Number(req.user.id),
      num !== undefined, qf !== undefined, qt !== undefined,
    ]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    const people = await screening.people();
    res.json({ ok: true, person: people.find(p => Number(p.staff_id) === id) || null });
  } catch (e) {
    console.error('[phone] /screening/people PUT failed:', e.message);
    res.status(500).json({ error: 'save_failed' });
  }
});

/** GET /screening/log — who called, why, who decided, how long they waited. */
router.get('/screening/log', requireManage, async (req, res) => {
  try {
    res.json({ rows: await screening.log({ days: req.query.days }) });
  } catch (e) {
    console.error('[phone] /screening/log failed:', e.message);
    res.status(500).json({ error: 'failed' });
  }
});

/**
 * POST /screening/simulate — the end-to-end test, the same shape as
 * /simulate for a ringing call. It opens a REAL screen on the caller's own
 * card (never anybody else's) so the whole path can be driven from Roost
 * without Vapi: the card, the transcript, the buttons and the 25-second
 * timeout. No tool call is parked, so a decision has nobody to tell — the
 * response says so.
 */
router.post('/screening/simulate', requireManage, async (req, res) => {
  try {
    const b = req.body || {};
    const out = await screening.open({
      vapi_call_id: 'sim-' + crypto.randomBytes(6).toString('hex'),
      caller_number: b.from ? (emergency.normalise(b.from) || b.from) : '+447700900123',
      caller_name: b.caller_name || 'Test caller',
      reason: b.reason || 'Testing the screening card',
      urgency: b.urgency || 'normal',
      // Always this person, whatever was typed — a test must not ring a colleague.
      person: null,
    });
    if (out.screen && out.staff_ids.length && !out.staff_ids.map(Number).includes(Number(req.user.id))) {
      // The resolver rang the screenable group, which this person may not be in.
      // Narrow the row to them so the test is about their own card.
      await getPool().query(
        `UPDATE phone_screens SET wanted_staff_ids = $2 WHERE id = $1`,
        [out.screen.id, [Number(req.user.id)]]);
      screening.broadcast([Number(req.user.id)], 'screen_open',
        await screening.cardFor({ ...out.screen, wanted_staff_ids: [Number(req.user.id)] }));
    }
    res.json({ ok: Boolean(out.screen), screen_id: out.screen ? Number(out.screen.id) : null,
               reason: out.reason || null, watchers: out.watchers || 0 });
  } catch (e) {
    console.error('[phone] /screening/simulate failed:', e.message);
    res.status(500).json({ error: 'simulate_failed' });
  }
});

/** POST /screening/simulate/transcript — push a line onto a simulated screen. */
router.post('/screening/simulate/transcript', requireManage, async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `SELECT vapi_call_id FROM phone_screens WHERE id=$1`, [Number(req.body && req.body.screen_id)]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    const out = await screening.appendTranscript(rows[0].vapi_call_id, {
      role: (req.body && req.body.role) || 'james',
      text: (req.body && req.body.text) || 'Can I ask what it is about?',
    });
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: 'failed' });
  }
});

/* ═══════════════════════════════════════════════════════════════════════════
   b573 (2026-11-09) — app-to-app (WebRTC) calls. Staff half.

   Wren is the signalling relay only — see src/lib/phone/app-calls.js's header
   for the full design. These routes do the four things a browser-to-browser
   call needs that this file's existing routes do not already cover: who may
   I call (/app/targets), start a call with my offer SDP, answer/decline/ICE/
   hangup, and leave a voicemail when nobody picked up.

   Gated on phone.use (requireUse, already defined above) AND on
   phone_config.app_calls_enabled, which ships OFF — with it off, /app/calls
   refuses with 409 (the same convention /dial already uses for
   phone_disabled) and /app/targets reports enabled:false so the softphone
   never renders the tab at all. No new door opens by just reading this file.
   ═══════════════════════════════════════════════════════════════════════════ */

// b573c should-fix: read every one of these three switches with === true,
// never Boolean(value) — phone_config values come back from jsonb exactly
// as stored, and Boolean('false') is true. A config value should only ever
// be the real boolean true/false, but === true is what actually enforces
// that rather than hoping nothing ever writes the string by mistake.
async function _appCallsEnabled() {
  try { return (await store.getConfigValue('app_calls_enabled', false)) === true; } catch (_) { return false; }
}
async function _appCallsParentsEnabled() {
  try { return (await store.getConfigValue('app_calls_parents', false)) === true; } catch (_) { return false; }
}

// b573c must-fix 4: short-lived, single-use ids for /app/parent-search
// results, so the parent's EMAIL never has to leave this server at all — the
// browser gets back an opaque id and a display label; POST /app/calls turns
// the id back into the real target (email) server-side. 10 minutes is long
// enough to open the Wren tab, search, and tap a result; an id is deleted
// the moment it is used (or expires), so a leaked id from, say, a browser
// history entry is useless afterwards.
const _parentSearchTokens = new Map(); // id -> {email, label, expiresAt}
function _mintParentSearchId(email, label) {
  const id = crypto.randomUUID();
  _parentSearchTokens.set(id, { email, label, expiresAt: Date.now() + 10 * 60 * 1000 });
  return id;
}
function _resolveParentSearchId(id) {
  const rec = _parentSearchTokens.get(String(id || ''));
  if (!rec) return null;
  _parentSearchTokens.delete(id);
  if (Date.now() > rec.expiresAt) return null;
  return rec;
}
setInterval(() => {
  const now = Date.now();
  for (const [id, rec] of _parentSearchTokens) if (now > rec.expiresAt) _parentSearchTokens.delete(id);
}, 5 * 60 * 1000).unref?.();

// 20 lookups/minute/staff member — a family search is a more sensitive read
// than most of this router (it is how a member of staff finds a specific
// parent to ring), so it gets its own tighter throttle rather than relying
// on phone.use alone.
const _parentSearchRateBuckets = new Map(); // staffId -> {count, resetAt}
function _checkParentSearchRate(staffId) {
  const key = String(staffId || 'anon');
  const now = Date.now();
  let b = _parentSearchRateBuckets.get(key);
  if (!b || now > b.resetAt) { b = { count: 0, resetAt: now + 60000 }; _parentSearchRateBuckets.set(key, b); }
  if (b.count >= 20) return false;
  b.count++;
  return true;
}

/** Who this signed-in person may call: ring groups (already in /state), every
 *  OTHER active member of staff (for "staff person"), and every named tablet
 *  (for "tablet to tablet"). Names and online state only — no contact details,
 *  same restraint as the existing /pickers endpoint. */
router.get('/app/targets', requireUse, async (req, res) => {
  try {
    const enabled = await _appCallsEnabled();
    if (!enabled) return res.json({ enabled: false, groups: [], staff: [], devices: [] });
    const groups = (await routing.listGroups()).filter(g => g.active)
      .map(g => ({ slug: g.slug, name: g.name, room_id: g.room_id }));
    const devices = await presence.listDevices();
    const onlineByStaff = new Set(devices.filter(d => d.online && d.staff_id).map(d => Number(d.staff_id)));
    const { rows: staffRows } = await getPool().query(`
      SELECT id, first_name || ' ' || last_name AS name FROM staff
       WHERE is_active AND id != $1 ORDER BY first_name, last_name`, [Number(req.user.id)]);
    const staffOut = staffRows.map(s => ({ id: s.id, name: s.name, online: onlineByStaff.has(Number(s.id)) }));
    const deviceOut = devices.filter(d => d.kind === 'tablet' || d.kind === 'laptop')
      .map(d => ({ id: d.id, identity: d.identity, label: d.label || d.identity, room_name: d.room_name, online: d.online }));
    res.json({ enabled: true, groups, staff: staffOut, devices: deviceOut, identity: identityFor(req) });
  } catch (e) {
    console.error('[phone] /app/targets failed:', e.message);
    res.json({ enabled: false, groups: [], staff: [], devices: [], error: 'targets_unavailable' });
  }
});

router.get('/app/parent-search', requireUse, async (req, res) => {
  try {
    if (req._portal === 'hr') {
      return res.status(403).json({ enabled: false, results: [],
        error: 'hr_portal_refused', message: 'Family search is not available on Seed.' });
    }
    if (!(await _appCallsEnabled()) || !(await _appCallsParentsEnabled())) {
      return res.json({ enabled: false, results: [] });
    }
    if (!_checkParentSearchRate(req.user.id)) {
      return res.status(429).json({ enabled: true, results: [], error: 'rate_limited' });
    }
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ enabled: true, results: [] });
    const { rows } = await getPool().query(`
      SELECT c.id AS child_id, c.first_name AS child_first_name, pa.email,
             ct.full_name, ct.relationship
        FROM children c
        JOIN parent_portal_access pa ON pa.child_id = c.id AND pa.is_active
        LEFT JOIN contacts ct ON lower(ct.primary_email) = lower(pa.email) AND c.id = ANY(ct.child_ids)
       WHERE c.is_active AND c.first_name ILIKE $1
       ORDER BY c.first_name LIMIT 8`, [q + '%']);
    const results = rows.map(r => {
      const label = `${r.full_name || 'Parent'} — ${r.child_first_name}'s ${r.relationship || 'parent/carer'}`;
      return {
        id: _mintParentSearchId(r.email, label),
        child_first_name: r.child_first_name,
        label,
        online: presence.identitiesForParentEmail(r.email).length > 0,
      };
    });
    res.json({ enabled: true, results });
  } catch (e) {
    console.error('[phone] /app/parent-search failed:', e.message);
    res.json({ enabled: true, results: [] });
  }
});

/** GET /app/ice-servers — what this browser should hand RTCPeerConnection.
 *  b573c should-fix: honours app_calls_enabled like every other /app/* route
 *  — minting a (possibly TURN) credential for a switched-off feature was the
 *  one /app/* endpoint that did not check. The client already falls back to
 *  plain STUN on any non-200, so this costs it nothing. */
router.get('/app/ice-servers', requireUse, async (req, res) => {
  try {
    if (!(await _appCallsEnabled())) return res.status(409).json({ error: 'app_calls_disabled' });
    res.json({ iceServers: await appCalls.iceServers(identityFor(req)) });
  } catch (e) {
    res.json({ iceServers: (await store.getConfig()).ice_servers || store.DEFAULTS.ice_servers });
  }
});

/** POST /app/calls — start a call. Body: {target:{type,...}, offer}.
 *  b573c must-fix 4: a `type:'parent'` target must arrive as {search_id} —
 *  the id GET /app/parent-search minted — never a client-supplied email.
 *  Resolved here, server-side only, into the real {email, label} the call
 *  engine needs; a stale/foreign/reused id is refused before anything rings. */
router.post('/app/calls', requireUse, async (req, res) => {
  if (!(await _appCallsEnabled())) {
    return res.status(409).json({ ok: false, reason: 'app_calls_disabled',
      message: 'App-to-app calling is not switched on yet.' });
  }
  const b = req.body || {};
  if (!b.offer || typeof b.offer !== 'object') {
    return res.status(400).json({ ok: false, error: 'offer_required' });
  }
  try {
    let target = b.target;
    if (target && target.type === 'parent') {
      // must-fix 4, closed properly: a bare email/identity on this PUBLIC
      // route would let any staff client bypass /app/parent-search's own
      // throttle, portal restriction and "must match a real child" scoping
      // by just guessing addresses here instead — so search_id is the ONLY
      // way in from outside. (The engine's resolveChain() still accepts a
      // raw email/identity — other internal callers may still have one in
      // hand — but that is no longer reachable from this request body.)
      if (!target.search_id) return res.status(400).json({ ok: false, error: 'search_id_required' });
      const rec = _resolveParentSearchId(target.search_id);
      if (!rec) return res.status(400).json({ ok: false, error: 'search_id_expired' });
      target = { type: 'parent', email: rec.email, label: rec.label };
    }
    const out = await appCalls.startCall({
      fromIdentity: identityFor(req), fromLabel: req.user.name || `Staff ${req.user.id}`,
      callerKind: 'staff', portal: req._portal, target, offer: b.offer,
    });
    if (!out.ok) return res.status(400).json(out);
    res.json(out);
  } catch (e) {
    console.error('[phone] /app/calls failed:', e.message);
    res.status(500).json({ ok: false, error: 'start_failed' });
  }
});

router.post('/app/calls/:sid/answer', requireUse, async (req, res) => {
  const out = await appCalls.answer(req.params.sid,
    { identity: identityFor(req), label: req.user.name || null, answer: req.body && req.body.answer });
  res.status(out.ok ? 200 : 409).json(out);
});

router.post('/app/calls/:sid/decline', requireUse, async (req, res) => {
  const out = await appCalls.decline(req.params.sid, { identity: identityFor(req) });
  res.status(out.ok ? 200 : 409).json(out);
});

router.post('/app/calls/:sid/ice', requireUse, async (req, res) => {
  const out = await appCalls.ice(req.params.sid, { identity: identityFor(req), candidate: req.body && req.body.candidate });
  res.status(out.ok ? 200 : 409).json(out);
});

router.post('/app/calls/:sid/hangup', requireUse, async (req, res) => {
  const out = await appCalls.hangup(req.params.sid, { identity: identityFor(req) });
  res.status(out.ok ? 200 : 409).json(out);
});

/** The caller (whoever placed this app call) leaves a message after nobody
 *  answered. Body: {audio_b64, duration_s}. Small — the browser records a few
 *  seconds to a couple of minutes of opus/webm, not a carrier-length call.
 *  b573c must-fix 2: identity now goes to leaveVoicemail() too, which refuses
 *  anybody but the call's own caller. */
router.post('/app/calls/:sid/voicemail', requireUse, async (req, res) => {
  const b = req.body || {};
  if (!b.audio_b64) return res.status(400).json({ ok: false, error: 'audio_required' });
  let buf;
  try { buf = Buffer.from(String(b.audio_b64), 'base64'); } catch (e) { return res.status(400).json({ ok: false, error: 'bad_audio' }); }
  if (buf.length > 1.5 * 1024 * 1024) return res.status(413).json({ ok: false, error: 'audio_too_large' });
  try {
    const out = await appCalls.leaveVoicemail(req.params.sid,
      { identity: identityFor(req), audio: buf, durationS: b.duration_s, fromLabel: req.user.name || null });
    res.status(out.ok ? 200 : 409).json(out);
  } catch (e) {
    console.error('[phone] app voicemail failed:', e.message);
    res.status(500).json({ ok: false, error: 'voicemail_failed' });
  }
});

module.exports = router;
