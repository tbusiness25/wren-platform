'use strict';
/**
 * presence.js — b552 (2026-11-04). Which devices are awake, and the channel
 * that tells a browser its phone is ringing.
 *
 * TRANSPORT: Server-Sent Events, not a WebSocket. Two reasons, and the first
 * one is not a preference:
 *
 *   1. src/routes/intercom.js attaches an `upgrade` listener to the SAME http
 *      server that destroys the socket with a 404 for any path it does not
 *      recognise. Node calls every 'upgrade' listener, so a second WebSocket
 *      server on this process would be racing a handler that hangs up on it.
 *      Changing intercom's handler to cooperate would mean editing a working
 *      door-entry feature to add a phone, which is the wrong trade.
 *   2. The ring signal is one-way (server → device). The audio does not come
 *      through here at all: on Twilio the media is the Voice SDK's own
 *      WebSocket to Twilio, and the simulator has no media. So a full duplex
 *      channel would be carrying nothing in one direction.
 *
 * Device actions (heartbeat, answer, decline) are ordinary authenticated POSTs.
 *
 * NOTE for the prod deploy: nginx buffers proxied responses by default, which
 * would hold ring events until the buffer filled. The stream sets
 * `X-Accel-Buffering: no`, which nginx honours per-response, so no nginx config
 * change is needed. Verify it on the first real ring anyway.
 */

const { getPool } = require('../../db/pool');
const store = require('./store');

/** identity -> Set of { res, staffId, deviceId } */
const _subs = new Map();
let _hbTimer = null;

function _key(identity) { return String(identity || ''); }

// ── Subscriptions ────────────────────────────────────────────────────────────

/**
 * Attach an SSE response to an identity. Returns a detach function.
 * Several tabs on one identity are normal (a laptop with Nest and Roost open);
 * all of them ring, and whichever answers first wins.
 */
function subscribe(identity, res, meta = {}) {
  const k = _key(identity);
  if (!_subs.has(k)) _subs.set(k, new Set());
  const entry = { res, ...meta, at: Date.now() };
  _subs.get(k).add(entry);

  if (!_hbTimer) {
    // A comment line every 25s keeps proxies and phones from closing an idle
    // stream. Deliberately shorter than the 75s presence window, so a device
    // that is actually connected never looks offline.
    _hbTimer = setInterval(() => {
      for (const set of _subs.values()) {
        for (const e of set) { try { e.res.write(': keep-alive\n\n'); } catch (_) { /* dropped below */ } }
      }
    }, 25000);
    if (_hbTimer.unref) _hbTimer.unref();
  }

  return function detach() {
    const s = _subs.get(k);
    if (!s) return;
    s.delete(entry);
    if (!s.size) _subs.delete(k);
    if (!_subs.size && _hbTimer) { clearInterval(_hbTimer); _hbTimer = null; }
  };
}

/** Is this identity holding an open stream right now? */
function isConnected(identity) {
  const s = _subs.get(_key(identity));
  return Boolean(s && s.size);
}

function connectedIdentities() {
  return [..._subs.keys()];
}

/** b573 — which identities hold an open /call/stream right now for this
 *  parent email. A parent's identity carries a per-device suffix minted
 *  CLIENT-SIDE (see public/js/wren-phone-parent.js deviceId()) — random and
 *  never sent anywhere else — so a staff member who only knows the parent's
 *  email cannot construct it. src/routes/parents.js's /call/stream passes
 *  {parentEmail} as subscribe() meta for exactly this lookup; app-calls.js's
 *  'parent' target resolves through this, not a stored identity, so it rings
 *  EVERY device that parent currently has the app open on, same as any other
 *  target in this file. */
function identitiesForParentEmail(email) {
  const e = String(email || '').toLowerCase().trim();
  if (!e) return [];
  const out = [];
  for (const [identity, set] of _subs) {
    for (const entry of set) {
      if (entry.parentEmail && String(entry.parentEmail).toLowerCase().trim() === e) { out.push(identity); break; }
    }
  }
  return out;
}

/** Push one event to one identity. Returns how many streams took it. */
function send(identity, event, data) {
  const s = _subs.get(_key(identity));
  if (!s || !s.size) return 0;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  let n = 0;
  for (const e of s) {
    try { e.res.write(payload); n++; } catch (_) { /* the detach handler will clean up */ }
  }
  return n;
}

/** Push to several identities at once. */
function broadcast(identities, event, data) {
  let n = 0;
  for (const id of identities) n += send(id, event, data);
  return n;
}

/** Push to every open stream — used for "a call was answered elsewhere, stop ringing". */
function sendAll(event, data) {
  return broadcast(connectedIdentities(), event, data);
}

// ── Device registry ──────────────────────────────────────────────────────────

// b573c must-fix 5: whether ladn.phone_devices.registered_portal exists yet.
// Checked once (cached), not on every call — so presence.js works whichever
// order the migration and this code land in on prod: code-before-migration
// does not 500 every /register and /heartbeat on an undefined column, it
// just can't set registered_portal until the migration runs. Deploy order is
// still migration-then-code (see NOTES) — this is the belt, not the plan.
let _registeredPortalChecked = false;
let _hasRegisteredPortalColumn = true;
async function _supportsRegisteredPortal() {
  if (_registeredPortalChecked) return _hasRegisteredPortalColumn;
  try {
    const { rows } = await getPool().query(`
      SELECT 1 FROM information_schema.columns
       WHERE table_schema='ladn' AND table_name='phone_devices' AND column_name='registered_portal'`);
    _hasRegisteredPortalColumn = rows.length > 0;
  } catch (_) {
    _hasRegisteredPortalColumn = false;
  }
  _registeredPortalChecked = true;
  return _hasRegisteredPortalColumn;
}

/**
 * Register or refresh a device. One row per identity; the identity is what
 * <Dial><Client> targets, so it is minted server-side and never taken from the
 * browser unchanged for a staff device (see routes/phone.js identityFor()).
 */
async function upsertDevice(identity, patch = {}) {
  const db = getPool();
  const hasPortal = await _supportsRegisteredPortal();
  const params = [
    identity,
    patch.label === undefined ? null : patch.label,
    patch.kind === undefined ? null : patch.kind,
    patch.room_id === undefined ? null : patch.room_id,
    patch.staff_id === undefined ? null : patch.staff_id,
    patch.enrolled_device_uuid === undefined ? null : patch.enrolled_device_uuid,
    patch.is_office === undefined ? null : patch.is_office,
    patch.on_duty === undefined ? null : patch.on_duty,
    patch.sdk_registered === undefined ? null : patch.sdk_registered,
    patch.user_agent === undefined ? null : String(patch.user_agent).slice(0, 300),
  ];
  let portalInsertCol = '', portalInsertVal = '', portalUpdateLine = '';
  if (hasPortal) {
    // b573: which portal this device last registered/heartbeat from — the
    // parent-call safety filter in app-calls.js's _portalSafe() reads this.
    params.push(patch.registered_portal === undefined ? null : patch.registered_portal);
    portalInsertCol = ', registered_portal';
    portalInsertVal = ', $11';
    portalUpdateLine = 'registered_portal    = COALESCE($11, ladn.phone_devices.registered_portal),\n      ';
  }

  const { rows } = await db.query(`
    INSERT INTO phone_devices
      (identity, label, kind, room_id, staff_id, enrolled_device_uuid, is_office,
       on_duty, sdk_registered, user_agent${portalInsertCol}, last_seen_at)
    VALUES ($1,$2,COALESCE($3,'browser'),$4,$5,$6,COALESCE($7,false),
            COALESCE($8,false),COALESCE($9,false),$10${portalInsertVal}, now())
    ON CONFLICT (identity) DO UPDATE SET
      label                = COALESCE($2, ladn.phone_devices.label),
      kind                 = COALESCE($3, ladn.phone_devices.kind),
      room_id              = COALESCE($4, ladn.phone_devices.room_id),
      staff_id             = COALESCE($5, ladn.phone_devices.staff_id),
      enrolled_device_uuid = COALESCE($6, ladn.phone_devices.enrolled_device_uuid),
      is_office            = COALESCE($7, ladn.phone_devices.is_office),
      on_duty              = COALESCE($8, ladn.phone_devices.on_duty),
      sdk_registered       = COALESCE($9, ladn.phone_devices.sdk_registered),
      user_agent           = COALESCE($10, ladn.phone_devices.user_agent),
      ${portalUpdateLine}last_seen_at         = now(),
      retired_at           = NULL
    RETURNING *
  `, params);
  return rows[0];
}

/**
 * The window, from config. A device is online if it heartbeat inside it.
 * `sdk_registered` is ANDed for a Twilio call because a tablet whose SDK has
 * not registered cannot be reached by <Client> however alive its heartbeat is
 * (research §2.1: the parked-call note — <Client> to an unregistered client is
 * UNVERIFIED behaviour, so never rely on it).
 */
async function presenceWindow() {
  const n = Number(await store.getConfigValue('presence_window_s', 75));
  return Number.isFinite(n) && n >= 20 && n <= 600 ? n : 75;
}

/**
 * Every live device, with an `online` flag. The Roost page shows all of them;
 * the routing engine only rings the online ones.
 */
async function listDevices(opts = {}) {
  const win = await presenceWindow();
  const db = getPool();
  const { rows } = await db.query(`
    SELECT d.*, r.name AS room_name,
           s.first_name || ' ' || s.last_name AS staff_name,
           (d.last_seen_at IS NOT NULL AND d.last_seen_at > now() - ($1 || ' seconds')::interval) AS heartbeat_ok
      FROM phone_devices d
      LEFT JOIN rooms r ON r.id = d.room_id
      LEFT JOIN staff s ON s.id = d.staff_id
     WHERE ($2::boolean IS TRUE OR d.retired_at IS NULL)
     ORDER BY (d.room_id IS NULL), r.name NULLS LAST, d.label NULLS LAST, d.identity
  `, [String(win), Boolean(opts.includeRetired)]);
  return rows.map(r => ({
    ...r,
    connected: isConnected(r.identity),
    online: Boolean(r.heartbeat_ok) && (r.sdk_registered || isConnected(r.identity)),
  }));
}

/** Just the identities that may be rung right now. */
async function onlineIdentities() {
  const all = await listDevices();
  return all.filter(d => d.online).map(d => d.identity);
}

/** b573c should-fix: how many open /call/stream subscriptions this parent
 *  email currently holds — used to cap at 2 (one phone, one tablet, say) so
 *  an endlessly-reopened tab cannot pile up SSE connections forever. */
function countStreamsForParentEmail(email) {
  const e = String(email || '').toLowerCase().trim();
  if (!e) return 0;
  let n = 0;
  for (const set of _subs.values()) {
    for (const entry of set) {
      if (entry.parentEmail && String(entry.parentEmail).toLowerCase().trim() === e) n++;
    }
  }
  return n;
}

/** b573c should-fix: force-close every open stream for this parent email —
 *  for whoever revokes a parent's portal access elsewhere in the codebase to
 *  call, so a call-stream subscription does not quietly outlive the access
 *  row it depended on. Not wired into every revocation path in this build
 *  (see the b573c NOTES) — /call/stream itself re-checks access on connect,
 *  and app-calls.js re-checks it on every ring, which is what actually stops
 *  a revoked parent being reached; this is the belt for that braces. */
function disconnectParentEmail(email) {
  const e = String(email || '').toLowerCase().trim();
  if (!e) return 0;
  let n = 0;
  for (const [identity, set] of _subs) {
    for (const entry of [...set]) {
      if (entry.parentEmail && String(entry.parentEmail).toLowerCase().trim() === e) {
        try { entry.res.end(); } catch (_) { /* detach() below still runs via 'close' */ }
        set.delete(entry);
        n++;
      }
    }
    if (!set.size) _subs.delete(identity);
  }
  return n;
}

/** Mark a device as gone (sign-out / "go off duty"). Never deletes the row —
 *  the call log references it. */
async function markOffline(identity) {
  await getPool().query(
    `UPDATE phone_devices SET sdk_registered=false, on_duty=false WHERE identity=$1`, [identity]);
}

module.exports = {
  subscribe, isConnected, connectedIdentities, identitiesForParentEmail, send, broadcast, sendAll,
  countStreamsForParentEmail, disconnectParentEmail,
  upsertDevice, listDevices, onlineIdentities, markOffline, presenceWindow,
};
