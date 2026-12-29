'use strict';

const crypto = require('crypto');
const { getPool } = require('../../db/pool');
const store = require('./store');
const presence = require('./presence');
const routing = require('./routing');

/** Live app calls, by sid. In memory on purpose — same reasoning as b552's
 *  simulator._calls: a dropped signalling channel does not need to survive a
 *  restart, and the DB row (phone_calls) is the lasting record. */
const _calls = new Map();

const MAX_RING_TOTAL_MS = 60000;      // "ringing ≤ 60s" — a hard ceiling across every step
const VOICEMAIL_WINDOW_MS = 90 * 1000; // how long a caller has to record, once offered
// b573c must-fix 3: the server must outlast (a) the mic-permission prompt,
// which can take a while on a tablet nobody has used before, (b) the
// client's own recording budget (VOICEMAIL_WINDOW_MS, minus the 5s it now
// stops early — see wren-phone.js/wren-phone-parent.js), and (c) the upload
// itself. Previously the server ended the call at EXACTLY window_ms from the
// moment it sent the prompt — before the client had even received that SSE
// event, let alone asked for the microphone — so a slow permission prompt
// alone could silently lose a full-length message.
const VOICEMAIL_PROMPT_ALLOWANCE_MS = 15 * 1000;
const VOICEMAIL_END_GRACE_MS = 30 * 1000;
const MAX_ICE_PER_SIDE = 50; // b573c should-fix: a safety cap, not a real-world ceiling

// ── ICE configuration ────────────────────────────────────────────────────────

async function mintTurnCredential(identity, secret, ttlSeconds) {
  const expiry = Math.floor(Date.now() / 1000) + (Number(ttlSeconds) || 3600);
  const username = `${expiry}:${String(identity || 'anon')}`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential };
}

async function iceServers(identity) {
  const cfg = await store.getConfig();
  const servers = Array.isArray(cfg.ice_servers) && cfg.ice_servers.length
    ? cfg.ice_servers : store.DEFAULTS.ice_servers;
  const out = servers.map(s => ({ urls: s.urls, ...(s.username ? { username: s.username } : {}),
                                   ...(s.credential ? { credential: s.credential } : {}) }));
  const turnUrls = cfg.turn_urls;
  if (turnUrls) {
    const secret = await store.getCredential('turn_secret');
    if (secret) {
      // b573c should-fix: a RANDOM per-call id, never `identity` itself — the
      // old code minted the TURN username from the browser's own (stable,
      // per-device) identity, which for a parent is a hash of their email.
      // That let a TURN server's own logs correlate every call from the same
      // parent over time; a fresh id each time a browser asks for ICE config
      // cannot be linked call to call, and the credential is just as
      // time-limited and un-forgeable either way (it is HMAC'd with a secret
      // only this server holds, not with `identity`'s secrecy).
      const { username, credential } = await mintTurnCredential(crypto.randomUUID(), secret, 3600);
      out.push({ urls: Array.isArray(turnUrls) ? turnUrls : String(turnUrls).split(',').map(s => s.trim()),
                 username, credential });
    }
  }
  return out;
}

// ── Parent safety filter ─────────────────────────────────────────────────────

/** registered_portal is set by POST /register and /heartbeat (req._portal).
 *  'admin' (Roost) and 'learning' (Nest/EY) only — never 'hr' (Seed), and never
 *  a device that registered before this build and so carries no value at all. */
function _portalSafe(device) {
  return device && (device.registered_portal === 'admin' || device.registered_portal === 'learning');
}

/** Filter a routing-engine target list down to client targets a PARENT may
 *  ring, using a devices snapshot already fetched for this step (so this does
 *  not re-query per target). Numbers (PSTN legs) are dropped outright — app
 *  calls are WebRTC-only, there is no carrier leg to dial here. */
function _filterForCaller(targets, callerKind, devicesByIdentity) {
  const clients = targets.filter(t => t.type === 'client');
  if (callerKind !== 'parent') return clients;
  return clients.filter(t => _portalSafe(devicesByIdentity.get(t.identity)));
}

async function _devicesByIdentity() {
  const devices = await presence.listDevices();
  return new Map(devices.map(d => [d.identity, d]));
}

// ── Target resolution: build the ordered chain of "sources" to try ──────────
/**
 * A source is either:
 *   {kind:'group', slug}                      — walk that group's OWN step chain
 *                                                 (routing.planForStep), unchanged.
 *   {kind:'direct', label, resolve: fn}        — one ring step this file resolves
 *                                                 itself, via routing.resolveMember().
 * Returns {ok:true, chain, voicemailOnExhaust, label} or {ok:false, reason, message}.
 */
async function resolveChain(target, ctx = {}) {
  const t = target || {};
  const timeout = Number(await store.getConfigValue('app_call_ring_timeout_s', 25)) || 25;

  if (t.type === 'group') {
    const g = await routing.getGroup(t.slug);
    if (!g || !g.active) return { ok: false, reason: 'no_such_group', message: 'That is not a call target.' };
    return { ok: true, label: g.name, voicemailOnExhaust: true, chain: [{ kind: 'group', slug: g.slug }] };
  }

  if (t.type === 'staff') {
    const { rows } = await getPool().query(
      `SELECT id, first_name || ' ' || last_name AS name FROM staff WHERE id=$1 AND is_active`, [Number(t.staff_id)]);
    if (!rows[0]) return { ok: false, reason: 'no_such_staff', message: 'That person is not on the staff list.' };
    const staffId = rows[0].id;
    return {
      ok: true, label: rows[0].name, voicemailOnExhaust: true,
      chain: [{
        kind: 'direct', label: rows[0].name,
        resolve: async () => {
          const devices = await presence.listDevices();
          const raw = await routing.resolveMember({ member_type: 'staff', staff_id: staffId }, devices);
          const byId = new Map(devices.map(d => [d.identity, d]));
          return { targets: _filterForCaller(raw, ctx.callerKind, byId), timeout_s: timeout };
        },
      }],
    };
  }

  if (t.type === 'device') {
    const { rows } = await getPool().query(
      `SELECT id, label, identity FROM phone_devices WHERE id=$1 AND retired_at IS NULL`, [Number(t.device_id)]);
    if (!rows[0]) return { ok: false, reason: 'no_such_device', message: 'That device is not registered.' };
    const dev = rows[0];
    return {
      ok: true, label: dev.label || dev.identity, voicemailOnExhaust: true,
      chain: [{
        kind: 'direct', label: dev.label || dev.identity,
        resolve: async () => {
          const devices = await presence.listDevices();
          const raw = await routing.resolveMember({ member_type: 'device', device_id: dev.id }, devices);
          const byId = new Map(devices.map(d => [d.identity, d]));
          return { targets: _filterForCaller(raw, ctx.callerKind, byId), timeout_s: timeout };
        },
      }],
    };
  }

  // ── Parent-only targets ────────────────────────────────────────────────────
  if (t.type === 'room') {
    const g = await routing.groupForRoom(t.room_id);
    if (!g) return { ok: false, reason: 'no_such_room', message: 'That room has no phone set up.' };
    // The room group's OWN chain already is room (tablets+staff) -> office ->
    // voicemail (the b552 migration's seeded steps), so "room, then office" is
    // already what this one source walks — see the file header.
    return { ok: true, label: g.name, voicemailOnExhaust: true, chain: [{ kind: 'group', slug: g.slug }] };
  }

  if (t.type === 'office') {
    const g = await routing.getGroup('office');
    if (!g) return { ok: false, reason: 'no_office_group', message: 'The office line is not set up.' };
    return { ok: true, label: g.name, voicemailOnExhaust: true, chain: [{ kind: 'group', slug: g.slug }] };
  }

  if (t.type === 'keyperson') {
    const { rows } = await getPool().query(
      `SELECT id, first_name || ' ' || last_name AS name FROM staff WHERE id=$1 AND is_active`, [Number(t.staff_id)]);
    if (!rows[0]) return { ok: false, reason: 'no_key_person', message: 'This child has no key person set.' };
    const roomGroup = await routing.groupForRoom(t.room_id);
    const staffId = rows[0].id;
    const chain = [{
      kind: 'direct', label: rows[0].name,
      resolve: async () => {
        const devices = await presence.listDevices();
        const raw = await routing.resolveMember({ member_type: 'staff', staff_id: staffId }, devices);
        const byId = new Map(devices.map(d => [d.identity, d]));
        return { targets: _filterForCaller(raw, ctx.callerKind, byId), timeout_s: timeout };
      },
    }];
    // Falls through to the child's room (which itself falls through to the
    // office, then voicemail) — see file header. If there is no room group,
    // the key person's own step is still tried before the final voicemail.
    if (roomGroup) chain.push({ kind: 'group', slug: roomGroup.slug });
    return { ok: true, label: `${rows[0].name} (key person)`, voicemailOnExhaust: true, chain };
  }

  // ── Staff → parent ──────────────────────────────────────────────────────────
  // Rings EVERY device that parent currently has open, same as any other
  // target — resolved at ring time via presence.identitiesForParentEmail(),
  // because the identity itself carries a per-device suffix minted in the
  // parent's own browser that a member of staff has no way to know (see that
  // function's header). `identity` (a single, already-known identity) still
  // works too — kept for a caller that already has one in hand.
  if (t.type === 'parent') {
    if (!t.email && !t.identity) return { ok: false, reason: 'no_such_parent', message: 'No parent given.' };
    const label = t.label || 'Parent';
    return {
      ok: true, label, voicemailOnExhaust: false,
      chain: [{
        kind: 'direct', label,
        resolve: async () => {
          // b573c should-fix: re-check the parent's access is still live EVERY
          // time this step is tried, not just once when the staff member
          // picked them from search — access can be revoked mid-call. A
          // revoked parent is simply not reachable, same as an app that is
          // closed; there is still no voicemail for this direction.
          if (t.email) {
            const { rows } = await getPool().query(
              `SELECT 1 FROM parent_portal_access WHERE lower(email)=lower($1) AND is_active=true LIMIT 1`,
              [t.email]);
            if (!rows.length) return { targets: [], timeout_s: timeout };
          }
          const identities = t.email ? presence.identitiesForParentEmail(t.email) : [t.identity];
          return { targets: identities.map(identity => ({ type: 'client', identity, label })), timeout_s: timeout };
        },
      }],
    };
  }

  return { ok: false, reason: 'unknown_target', message: 'Unrecognised call target.' };
}

// ── DB logging ───────────────────────────────────────────────────────────────

async function _logCall({ sid, fromIdentity, toTarget, outcome }) {
  const { rows } = await getPool().query(`
    INSERT INTO phone_calls
      (provider, provider_sid, direction, channel, from_identity, to_target, started_at, outcome, step_reached)
    VALUES ('app', $1, 'outbound', 'app', $2, $3, now(), $4, 0)
    RETURNING id
  `, [sid, fromIdentity || null, toTarget || null, outcome || 'ringing']);
  return rows[0].id;
}

async function _logStep(callId, stepNo, kind, targets) {
  const rang = (targets || []).map(t => ({ type: t.type, identity: t.identity || null, label: t.label, online: true }));
  const { rows } = await getPool().query(`
    INSERT INTO phone_call_steps (call_id, step_no, kind, rang, started_at)
    VALUES ($1,$2,$3,$4::jsonb, now()) RETURNING id
  `, [callId, stepNo, kind, JSON.stringify(rang)]);
  await getPool().query(`UPDATE phone_calls SET step_reached=$2 WHERE id=$1`, [callId, stepNo]);
  return rows[0].id;
}

function _targetDescriptor(target) {
  const t = target || {};
  if (t.type === 'group') return `group:${t.slug}`;
  if (t.type === 'staff') return `staff:${t.staff_id}`;
  if (t.type === 'device') return `device:${t.device_id}`;
  if (t.type === 'room') return `room:${t.room_id}`;
  if (t.type === 'office') return 'office';
  if (t.type === 'keyperson') return `keyperson:${t.staff_id}`;
  // b573c small fix: t.identity is undefined on the (now normal) by-email
  // path, which used to log the literal string "parent:undefined" on every
  // staff -> parent call. Prefer the already-human label (set by the search
  // picker) over the raw email, so the call log never needs a parent's
  // address just to say who was rung.
  if (t.type === 'parent') return `parent:${t.label || t.email || t.identity || 'unknown'}`;
  return 'unknown';
}

// ── The call engine ──────────────────────────────────────────────────────────

function _touch(call) { call.lastActivityAt = Date.now(); }

/**
 * @param {object} o {fromIdentity, fromLabel, callerKind:'staff'|'parent', portal, target, offer, meta,
 *                     skipRinging?: true — go straight to the voicemail prompt, no ringing attempted
 *                     at all (the nursery-closed case: the caller should not hear ringing that was
 *                     never going to be answered, and this reuses the SAME record-a-message path
 *                     that an exhausted chain uses, rather than a second one-shot voicemail route)}
 */
async function startCall(o = {}) {
  const resolved = await resolveChain(o.target, { callerKind: o.callerKind });
  if (!resolved.ok) return resolved;

  const sid = 'app-' + crypto.randomUUID();
  const call = {
    sid, channel: 'app',
    fromIdentity: o.fromIdentity, fromLabel: o.fromLabel || o.fromIdentity, callerKind: o.callerKind || 'staff',
    portal: o.portal || null,
    targetLabel: resolved.label,
    chain: resolved.chain, chainIdx: 0, groupStepNo: null,
    voicemailOnExhaust: resolved.voicemailOnExhaust !== false,
    offer: o.offer || null,
    status: 'ringing',
    ringing: [], answeredIdentity: null, answeredLabel: null,
    stepRowId: null,
    callerCandidates: [], calleeCandidates: new Map(),
    createdAt: Date.now(), lastActivityAt: Date.now(),
    timer: null,
    events: [],
    meta: o.meta || {},
  };
  call.dbId = await _logCall({ sid, fromIdentity: o.fromIdentity, toTarget: _targetDescriptor(o.target), outcome: 'ringing' });
  _calls.set(sid, call);

  if (o.skipRinging) {
    await _exhausted(sid);
  } else {
    await _tryNextSource(sid);
  }
  return { ok: true, sid, status: call.status, label: resolved.label, ringing: call.ringing.length };
}

/** Walk to the next source in the chain, or to voicemail/ended if exhausted. */
async function _tryNextSource(sid) {
  const call = _calls.get(sid);
  if (!call || call.status === 'ended') return;
  if (call.timer) { clearTimeout(call.timer); call.timer = null; }

  if (Date.now() - call.createdAt > MAX_RING_TOTAL_MS) {
    return _exhausted(sid);
  }
  if (call.chainIdx >= call.chain.length) {
    return _exhausted(sid);
  }

  const source = call.chain[call.chainIdx];
  if (source.kind === 'group') return _advanceGroup(sid, source);
  return _advanceDirect(sid, source);
}

async function _advanceGroup(sid, source) {
  const call = _calls.get(sid);
  if (!call) return;
  // b573c should-fix: this cap used to be checked only in _tryNextSource, so
  // a group that fell through several of its OWN steps (each resolved by
  // calling _advanceGroup directly, from the "nobody reachable" 150ms retry
  // and from _ring's onNoAnswer) never passed back through there — a chain
  // with 4+ ring-group steps could ring well past 60s in total. Checked again
  // here, every time this group is re-entered, so the cap holds across a
  // group's own steps, not only between chain sources.
  if (Date.now() - call.createdAt > MAX_RING_TOTAL_MS) return _exhausted(sid);
  if (call.groupStepNo == null) {
    const { rows } = await getPool().query(
      `SELECT min(step_no) AS n FROM phone_ring_steps WHERE group_id = (SELECT id FROM phone_ring_groups WHERE slug=$1)`,
      [source.slug]);
    call.groupStepNo = (rows[0] && rows[0].n) || 1;
  }
  const plan = await routing.planForStep(source.slug, call.groupStepNo, { ignoreHours: true });

  if (plan.kind === 'voicemail' || plan.kind === 'ended' || plan.kind === 'closed') {
    // This source is exhausted — move to the NEXT chain source (e.g. key
    // person -> room), not straight to voicemail, unless this was the last one.
    call.chainIdx++; call.groupStepNo = null;
    return _tryNextSource(sid);
  }

  const devices = await _devicesByIdentity();
  const targets = _filterForCaller(plan.targets || [], call.callerKind, devices);
  if (!targets.length) {
    // Nobody reachable at this step of the group — try the group's own next
    // step immediately rather than burn the ring timer on silence.
    call.groupStepNo = plan.step_no + 1;
    call.timer = setTimeout(() => _advanceGroup(sid, source).catch(() => {}), 150);
    if (call.timer.unref) call.timer.unref();
    return;
  }
  await _ring(sid, targets, plan.timeout_s || 20, async () => {
    call.groupStepNo = plan.step_no + 1;
    return _advanceGroup(sid, source);
  });
}

async function _advanceDirect(sid, source) {
  const call = _calls.get(sid);
  if (!call) return;
  const { targets, timeout_s } = await source.resolve();
  if (!targets.length) {
    call.chainIdx++;
    call.timer = setTimeout(() => _tryNextSource(sid).catch(() => {}), 150);
    if (call.timer.unref) call.timer.unref();
    return;
  }
  await _ring(sid, targets, timeout_s, async () => {
    call.chainIdx++;
    return _tryNextSource(sid);
  });
}

/** Ring a set of client identities for `timeoutS`; `onNoAnswer` is called if
 *  nobody picks up in time. The one place that actually sends the SSE event
 *  and starts the timer, shared by both the group walk and the direct walk. */
async function _ring(sid, targets, timeoutS, onNoAnswer) {
  const call = _calls.get(sid);
  if (!call) return;
  const stepNo = call.chainIdx * 100 + (call.groupStepNo || 1); // log-friendly, unique-enough per chain position
  call.stepRowId = await _logStep(call.dbId, stepNo, 'ring', targets);
  call.ringing = targets.map(t => t.identity);
  call.status = 'ringing';
  _touch(call);

  presence.broadcast(call.ringing, 'app_call_incoming', {
    sid, offer: call.offer, from_label: call.fromLabel, caller_kind: call.callerKind,
    timeout_s: timeoutS, meta: call.meta,
  });
  call.events.push({ at: Date.now(), event: 'ringing', targets: call.ringing.length });

  call._onNoAnswer = onNoAnswer;
  const wait = Math.max(5, Number(timeoutS) || 20) * 1000;
  call.timer = setTimeout(() => {
    _noAnswer(sid).catch(e => console.error('[app-calls] step advance failed:', e.message));
  }, wait);
  if (call.timer.unref) call.timer.unref();
}

async function _noAnswer(sid) {
  const call = _calls.get(sid);
  if (!call || call.status !== 'ringing') return;
  if (call.stepRowId) {
    await getPool().query(`UPDATE phone_call_steps SET ended_at=now(), result='no_answer' WHERE id=$1`, [call.stepRowId]);
  }
  presence.broadcast(call.ringing || [], 'app_call_cancelled', { sid, reason: 'no_answer' });
  call.events.push({ at: Date.now(), event: 'no_answer' });
  const next = call._onNoAnswer;
  call._onNoAnswer = null;
  if (next) await next();
}

/** Chain exhausted: offer the CALLER a voicemail, or just end the call
 *  (staff -> parent never offers one — see resolveChain). The audio is
 *  recorded in the CALLER's browser; the server only stores what is uploaded
 *  to /voicemail, so "exhausted" alone does not create a voicemail row. */
async function _exhausted(sid) {
  const call = _calls.get(sid);
  if (!call) return;
  if (!call.voicemailOnExhaust) {
    // Staff -> parent, and the parent's app was never open (or closed while
    // ringing): there is no voicemail for a parent (see resolveChain), so
    // this is the ONLY event the caller gets. Without it the caller's own
    // client just sits on "Calling..." forever — nothing else here ever
    // tells them the call went nowhere.
    presence.send(call.fromIdentity, 'app_call_unavailable', { sid, label: call.targetLabel });
    return _end(sid, 'missed', {});
  }
  call.status = 'awaiting_voicemail';
  await getPool().query(`UPDATE phone_calls SET outcome='voicemail' WHERE id=$1`, [call.dbId]);
  presence.send(call.fromIdentity, 'app_call_voicemail_prompt', { sid, window_ms: VOICEMAIL_WINDOW_MS });
  call.events.push({ at: Date.now(), event: 'exhausted_offering_voicemail' });
  // b573c must-fix 3: the clock the CLIENT works to (window_ms, above) starts
  // only once its MediaRecorder actually starts, which is after the mic
  // permission prompt (and, for a fresh browser, after the user clicks
  // Allow). The server's own clock started the instant this function ran —
  // before the event above has even reached the browser — so it must run
  // longer than window_ms by enough to cover that prompt, plus a grace
  // period for the upload after recording stops, or a slow permission
  // prompt alone could end the call before a word was ever recorded.
  call.timer = setTimeout(() => { _end(sid, 'voicemail', {}).catch(() => {}); },
    VOICEMAIL_WINDOW_MS + VOICEMAIL_PROMPT_ALLOWANCE_MS + VOICEMAIL_END_GRACE_MS);
  if (call.timer.unref) call.timer.unref();
}

/** A device answered. First one wins — the rest are told and torn down,
 *  exactly like b552's simulator.answer(). */
async function answer(sid, { identity, label, answer: answerSdp } = {}) {
  const call = _calls.get(sid);
  if (!call) return { ok: false, error: 'no_such_call' };
  if (call.status === 'answered') return { ok: false, error: 'already_answered', by: call.answeredLabel || null };
  if (call.status === 'ended') return { ok: false, error: 'call_ended' };
  if (!identity || call.ringing.indexOf(identity) < 0) return { ok: false, error: 'not_ringing_here' };
  if (call.timer) { clearTimeout(call.timer); call.timer = null; }
  call._onNoAnswer = null;

  call.status = 'answered';
  call.answeredIdentity = identity;
  call.answeredLabel = label || identity;
  _touch(call);

  let deviceId = null;
  try {
    const { rows } = await getPool().query(`SELECT id, staff_id FROM phone_devices WHERE identity=$1`, [identity]);
    if (rows[0]) deviceId = rows[0].id;
  } catch (_) { /* best effort for the log row */ }

  await getPool().query(`
    UPDATE phone_calls SET answered_at=now(), answered_device=$2, outcome='answered' WHERE id=$1`,
    [call.dbId, deviceId]);
  if (call.stepRowId) {
    await getPool().query(`UPDATE phone_call_steps SET ended_at=now(), result='answered' WHERE id=$1`, [call.stepRowId]);
  }

  const others = call.ringing.filter(i => i !== identity);
  presence.broadcast(others, 'app_call_cancelled', { sid, reason: 'answered_elsewhere', by: call.answeredLabel });

  presence.send(call.fromIdentity, 'app_call_answered', { sid, answer: answerSdp, answered_label: call.answeredLabel });
  if (call.callerCandidates.length) {
    presence.send(identity, 'app_ice_candidates_bulk', { sid, candidates: call.callerCandidates });
  }
  const buffered = call.calleeCandidates.get(identity);
  if (buffered && buffered.length) {
    presence.send(call.fromIdentity, 'app_ice_candidates_bulk', { sid, candidates: buffered });
  }
  call.events.push({ at: Date.now(), event: 'answered', identity });
  return { ok: true, sid };
}

async function decline(sid, { identity } = {}) {
  const call = _calls.get(sid);
  if (!call) return { ok: false, error: 'no_such_call' };
  call.ringing = (call.ringing || []).filter(i => i !== identity);
  call.events.push({ at: Date.now(), event: 'declined', identity });
  if (!call.ringing.length && call.status === 'ringing') {
    if (call.timer) { clearTimeout(call.timer); call.timer = null; }
    await _noAnswer(sid);
  }
  return { ok: true, sid };
}

/** Relay an ICE candidate to the other party; buffer it if the other party is
 *  not resolved yet (the caller has an open leg before anyone has answered).
 *  b573c must-fix 2 / should-fix: ONLY the caller, the device that answered,
 *  or a device still ringing on this call may submit a candidate at all —
 *  anybody else (a bystander with nothing more than the sid) is refused
 *  outright, not quietly buffered under their own made-up identity. Each
 *  side's buffer is capped (MAX_ICE_PER_SIDE) as a safety backstop against a
 *  runaway sender, not a limit real ICE gathering is expected to reach. */
async function ice(sid, { identity, candidate } = {}) {
  const call = _calls.get(sid);
  if (!call || !candidate) return { ok: false, error: 'no_such_call' };
  if (!identity) return { ok: false, error: 'identity_required' };
  const isCaller = identity === call.fromIdentity;
  const isAnswerer = call.answeredIdentity === identity;
  const isRinging = call.ringing.indexOf(identity) >= 0;
  if (!isCaller && !isAnswerer && !isRinging) return { ok: false, error: 'not_a_party' };
  _touch(call);

  if (isCaller) {
    if (call.answeredIdentity) presence.send(call.answeredIdentity, 'app_ice_candidate', { sid, candidate });
    else if (call.callerCandidates.length < MAX_ICE_PER_SIDE) call.callerCandidates.push(candidate);
    return { ok: true };
  }
  if (isAnswerer) {
    presence.send(call.fromIdentity, 'app_ice_candidate', { sid, candidate });
    return { ok: true };
  }
  // Still ringing, not yet answered — buffer it for if/when THIS device
  // is the one that answers (see answer(), which flushes this buffer).
  if (!call.calleeCandidates.has(identity)) call.calleeCandidates.set(identity, []);
  const buf = call.calleeCandidates.get(identity);
  if (buf.length < MAX_ICE_PER_SIDE) buf.push(candidate);
  return { ok: true };
}

/** b573c must-fix 2: hang-up is accepted only from the call's two real
 *  parties (whoever placed it, whoever answered it). A device that is still
 *  ringing — rung, but never answered — is not a party yet: its "hang up"
 *  can only mean "stop ringing me", so it is turned into a decline for that
 *  device alone rather than ending the call for everybody else. Anyone with
 *  neither role (a bystander who only has the sid) is refused outright. */
async function hangup(sid, { identity } = {}) {
  const call = _calls.get(sid);
  if (!call) return { ok: false, error: 'no_such_call' };
  if (!identity) return { ok: false, error: 'identity_required' };
  if (identity !== call.fromIdentity && identity !== call.answeredIdentity) {
    if (call.ringing.indexOf(identity) >= 0) return decline(sid, { identity });
    return { ok: false, error: 'not_a_party' };
  }
  const outcome = call.status === 'answered' ? 'completed' : (call.status === 'awaiting_voicemail' ? 'voicemail' : 'missed');
  const targets = new Set([...(call.ringing || []), call.fromIdentity, call.answeredIdentity].filter(Boolean));
  targets.delete(identity);
  await _end(sid, outcome, {});
  presence.broadcast([...targets], 'app_call_ended', { sid, outcome });
  return { ok: true, sid, outcome };
}

/** Force-end a call with no party check at all — for the SYSTEM only (the
 *  idle sweep below), never reachable from a route. hangup() above is the
 *  party-checked public entry point everything else must go through. */
async function _forceEnd(sid, outcome) {
  const call = _calls.get(sid);
  if (!call) return;
  const targets = new Set([...(call.ringing || []), call.fromIdentity, call.answeredIdentity].filter(Boolean));
  await _end(sid, outcome, {});
  presence.broadcast([...targets], 'app_call_ended', { sid, outcome });
}

async function _end(sid, outcome, extra) {
  const call = _calls.get(sid);
  if (!call) return;
  if (call.timer) { clearTimeout(call.timer); call.timer = null; }
  call.status = 'ended';
  const answeredAt = call.events.find(e => e.event === 'answered');
  const dur = answeredAt ? Math.round((Date.now() - answeredAt.at) / 1000) : null;
  await getPool().query(`UPDATE phone_calls SET ended_at=now(), duration_s=$2, outcome=$3 WHERE id=$1`,
    [call.dbId, dur, outcome]);
  call.events.push({ at: Date.now(), event: 'ended', outcome, ...extra });
  setTimeout(() => _calls.delete(sid), 120000).unref?.();
}

/** The caller recorded a message after the chain was exhausted. Reuses the
 *  SAME voicemail store b552 built — one voicemail list, one transcription
 *  path, whatever the call's channel was.
 *  b573c must-fix 2: only the call's CALLER may upload one (nobody else ever
 *  gets offered voicemail — see resolveChain/_exhausted), and only while the
 *  call is actually in the awaiting-voicemail state a prior upload, a
 *  hang-up, or a call that was never offered one in the first place all
 *  refuse cleanly rather than filing a message nobody asked for. */
async function leaveVoicemail(sid, { identity, audio, durationS, fromLabel } = {}) {
  const call = _calls.get(sid);
  if (!call) return { ok: false, error: 'no_such_call' };
  if (!identity || identity !== call.fromIdentity) return { ok: false, error: 'not_the_caller' };
  if (call.status !== 'awaiting_voicemail') {
    return { ok: false, error: call.status === 'ended' ? 'call_ended' : 'not_awaiting_voicemail' };
  }
  if (call.timer) { clearTimeout(call.timer); call.timer = null; }
  const vm = require('./voicemail');
  const rec = await vm.store({
    call_id: call.dbId, provider: 'app', recording_sid: null, recording_url: null,
    from_number: fromLabel || call.fromLabel || call.fromIdentity, group_id: null,
    duration_s: Math.max(1, Math.min(120, Number(durationS) || 10)), audio,
  });
  await getPool().query(`UPDATE phone_calls SET voicemail_id=$2 WHERE id=$1`, [call.dbId, rec.id]);
  await _end(sid, 'voicemail', { voicemail_id: rec.id });
  return { ok: true, voicemail_id: rec.id };
}

function publicView(sid) {
  const c = _calls.get(sid);
  if (!c) return null;
  return {
    sid: c.sid, channel: 'app', from: c.fromLabel, status: c.status,
    ringing: c.ringing.length, started_at: c.createdAt, events: c.events,
  };
}
function liveCalls() { return [..._calls.keys()].map(publicView).filter(Boolean); }

// ── Idle sweep ───────────────────────────────────────────────────────────────
// b573c must-fix 1: this USED to end any answered call after 2 minutes with
// no signalling (ICE, mostly) — but once two peers reach `connected` there is
// no reason for either side to send anything else, ever, for a call that is
// perfectly healthy. A real call was being cut off at ~2-2.5 minutes because
// nothing "touches" lastActivityAt once ICE has settled. The only thing that
// actually means a live call has gone wrong is one of its two PARTIES no
// longer being there at all — presence.isConnected() is exactly that check
// (the same one that already decides whether a device can be rung in the
// first place), so this sweep now asks that instead of watching a clock.
let _sweepTimer = setInterval(() => {
  for (const [sid, call] of _calls) {
    if (call.status !== 'answered') continue;
    const callerGone = !presence.isConnected(call.fromIdentity);
    const answererGone = !call.answeredIdentity || !presence.isConnected(call.answeredIdentity);
    if (callerGone || answererGone) _forceEnd(sid, 'completed').catch(() => {});
  }
}, 30000);
if (_sweepTimer.unref) _sweepTimer.unref();

module.exports = {
  iceServers, mintTurnCredential,
  resolveChain, startCall, answer, decline, hangup, ice, leaveVoicemail,
  publicView, liveCalls,
  _portalSafe, // exported for the harness
};
