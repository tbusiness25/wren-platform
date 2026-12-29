'use strict';
/**
 * routing.js — b552 (2026-11-04). WHO rings, in what order, and when to stop.
 *
 * This is the part that is Wren's rather than the carrier's. The carrier is
 * told the answer; it never decides it. That is the whole architectural point
 * of research §2.1: because Wren owns the decision, routing can read the
 * nursery's own rooms, staff allocations and device presence, and a call can
 * skip a sleeping tablet instead of ringing nothing for twenty seconds.
 *
 * A step's members are resolved AT CALL TIME, never frozen into the group:
 * 'room_tablets' means "whichever tablets are online in that room right now".
 * Add a tablet to the Baby Room and it rings on the next call with nobody
 * editing anything. That is also why the default groups seeded by the migration
 * contain member TYPES and not a list of people.
 *
 * Hours come from phone_config.hours (London). Out of hours a call goes
 * straight to the message-taking step — a nursery phone ringing in an empty
 * building at nine at night is not a feature.
 */

const { getPool } = require('../../db/pool');
const store = require('./store');
const presence = require('./presence');

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

// ── Hours ────────────────────────────────────────────────────────────────────

/** Europe/London wall clock for "now", as {dayKey, minutes}. */
function _londonNow(at) {
  const d = at ? new Date(at) : new Date();
  // en-GB + timeZone gives the London wall clock without pulling in a tz library;
  // the same technique the notification dispatcher's quiet-hours check uses.
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d);
  const get = t => (parts.find(p => p.type === t) || {}).value || '';
  const wd = get('weekday').toLowerCase().slice(0, 3);
  const h = Number(get('hour'));
  const m = Number(get('minute'));
  return { dayKey: DAY_KEYS.includes(wd) ? wd : 'mon', minutes: (h % 24) * 60 + m };
}

function _hhmmToMinutes(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * Are we inside opening hours?
 *
 * FAILS OPEN (returns true) when the configuration cannot be read. The opposite
 * default would send a parent calling at 9am to voicemail because a JSONB row
 * was malformed — a silent failure that looks exactly like a closed nursery.
 * An out-of-hours call reaching a ringing tablet is a nuisance; an in-hours
 * call reaching voicemail is a missed child-collection problem.
 */
async function isOpen(at) {
  let hours;
  try { hours = await store.getConfigValue('hours'); } catch (_) { return { open: true, reason: 'config_unreadable' }; }
  if (!hours || typeof hours !== 'object') return { open: true, reason: 'no_hours_set' };
  const { dayKey, minutes } = _londonNow(at);
  const today = hours[dayKey];
  if (today === null) return { open: false, reason: 'closed_today', day: dayKey };
  if (!Array.isArray(today) || today.length !== 2) return { open: true, reason: 'day_unreadable', day: dayKey };
  const from = _hhmmToMinutes(today[0]);
  const to = _hhmmToMinutes(today[1]);
  if (from == null || to == null) return { open: true, reason: 'day_unreadable', day: dayKey };
  return { open: minutes >= from && minutes < to, reason: 'hours', day: dayKey, from: today[0], to: today[1] };
}

// ── Groups ───────────────────────────────────────────────────────────────────

async function listGroups() {
  const { rows } = await getPool().query(`
    SELECT g.*, r.name AS room_name
      FROM phone_ring_groups g
      LEFT JOIN rooms r ON r.id = g.room_id
     ORDER BY g.sort_order, g.name
  `);
  return rows;
}

async function getGroup(slugOrId) {
  const byId = /^\d+$/.test(String(slugOrId));
  const { rows } = await getPool().query(
    `SELECT g.*, r.name AS room_name FROM phone_ring_groups g
       LEFT JOIN rooms r ON r.id = g.room_id
      WHERE ${byId ? 'g.id=$1' : 'g.slug=$1'} LIMIT 1`,
    [byId ? Number(slugOrId) : String(slugOrId)]);
  return rows[0] || null;
}

/** The ring group seeded for a room (b552's migration makes one per room,
 *  slugged from the room name) — b573's reuse point for "a parent calling
 *  their child's room IS a call to that room's existing ring group", so a
 *  parent-originated call walks the exact same fall-through chain a PSTN call
 *  to that room already does, rather than a second routing concept. */
async function groupForRoom(roomId) {
  const { rows } = await getPool().query(
    `SELECT g.*, r.name AS room_name FROM phone_ring_groups g
       JOIN rooms r ON r.id = g.room_id
      WHERE g.room_id = $1 AND g.active LIMIT 1`, [Number(roomId)]);
  return rows[0] || null;
}

async function defaultGroup() {
  const { rows } = await getPool().query(
    `SELECT g.*, r.name AS room_name FROM phone_ring_groups g
       LEFT JOIN rooms r ON r.id = g.room_id
      WHERE g.active AND g.is_default ORDER BY g.sort_order LIMIT 1`);
  if (rows[0]) return rows[0];
  const { rows: any } = await getPool().query(
    `SELECT g.*, NULL::text AS room_name FROM phone_ring_groups g
      WHERE g.active ORDER BY g.sort_order LIMIT 1`);
  return any[0] || null;
}

/** A group with its steps and each step's member rows — what the editor reads. */
async function groupDetail(slugOrId) {
  const g = await getGroup(slugOrId);
  if (!g) return null;
  const { rows: steps } = await getPool().query(
    `SELECT * FROM phone_ring_steps WHERE group_id=$1 ORDER BY step_no`, [g.id]);
  const { rows: members } = await getPool().query(`
    SELECT m.*, r.name AS room_name, s.first_name || ' ' || s.last_name AS staff_name,
           d.label AS device_label, d.identity AS device_identity
      FROM phone_ring_step_members m
      JOIN phone_ring_steps st ON st.id = m.step_id
      LEFT JOIN rooms r ON r.id = m.room_id
      LEFT JOIN staff s ON s.id = m.staff_id
      LEFT JOIN phone_devices d ON d.id = m.device_id
     WHERE st.group_id = $1
     ORDER BY st.step_no, m.sort_order, m.id
  `, [g.id]);
  return {
    ...g,
    steps: steps.map(s => ({ ...s, members: members.filter(m => m.step_id === s.id) })),
  };
}

// ── Member resolution ────────────────────────────────────────────────────────

/**
 * Turn one member row into zero or more ring targets, using live presence.
 *
 * A target is either {type:'client', identity, label, online} — a browser — or
 * {type:'number', number, label} — a PSTN leg to a staff mobile. The number
 * legs are the fallback the research insists on (§5.4 item 2): we never promise
 * that a closed PWA rings, so step 2 dials the mobile for real.
 */
async function _resolveMember(m, devices) {
  const live = devices.filter(d => d.online);
  switch (m.member_type) {
    case 'room_tablets':
      return live
        .filter(d => d.room_id === m.room_id && (d.kind === 'tablet' || d.kind === 'browser'))
        .map(d => ({ type: 'client', identity: d.identity, label: d.label || d.identity,
                     device_id: d.id, room_id: d.room_id }));
    case 'room_staff': {
      // The staff allocated to that room today, and only the devices they are
      // actually signed in on. staff_room_allocations is the rota-level truth;
      // staff.room_id is the fallback for staff with no allocation row.
      const { rows } = await getPool().query(`
        SELECT DISTINCT s.id
          FROM staff s
          LEFT JOIN staff_room_allocations a
            ON a.staff_id = s.id AND a.room_id = $1
           AND a.effective_from <= CURRENT_DATE
           AND (a.effective_to IS NULL OR a.effective_to >= CURRENT_DATE)
         WHERE s.is_active AND (a.id IS NOT NULL OR s.room_id = $1)
      `, [m.room_id]);
      const ids = new Set(rows.map(r => r.id));
      return live
        .filter(d => d.staff_id && ids.has(d.staff_id))
        .map(d => ({ type: 'client', identity: d.identity, label: d.label || d.staff_name || d.identity,
                     device_id: d.id, staff_id: d.staff_id }));
    }
    case 'office_devices':
      return live.filter(d => d.is_office)
        .map(d => ({ type: 'client', identity: d.identity, label: d.label || d.identity, device_id: d.id }));
    case 'staff':
      return live.filter(d => d.staff_id === m.staff_id)
        .map(d => ({ type: 'client', identity: d.identity, label: d.label || d.staff_name || d.identity,
                     device_id: d.id, staff_id: d.staff_id }));
    case 'device': {
      // b573 fix: ladn.phone_devices.id is bigint, which pg returns as a JS
      // string — `x.id === Number(m.device_id)` never matched, so a
      // 'device' ring-group member always resolved to nobody. Pre-existing
      // since b552; surfaced by b573's app-calls.js reusing this resolver
      // for a direct device target ("tablet to tablet").
      const d = devices.find(x => Number(x.id) === Number(m.device_id));
      if (!d) return [];
      if (!d.online) return [];
      return [{ type: 'client', identity: d.identity, label: d.label || d.identity, device_id: d.id }];
    }
    case 'number':
      if (!m.number_e164) return [];
      return [{ type: 'number', number: m.number_e164, label: 'Mobile' }];
    default:
      return [];
  }
}

/**
 * Build the plan for one step of one group.
 *
 * Contract (consumed by twilio.buildRouting and by the simulator engine):
 *   {kind:'ring',      step_no, timeout_s, targets:[…], greeting?, skipped:[…]}
 *   {kind:'voicemail', step_no, greeting?}
 *   {kind:'closed',    greeting?}
 *   {kind:'ended',     message}
 *
 * Twilio caps a <Dial> at 10 <Client> children, so targets are truncated with
 * the skipped ones reported rather than silently dropped — if a nursery ever
 * has eleven online devices in one room, somebody needs to see that.
 */
async function planForStep(groupSlugOrId, stepNo, opts = {}) {
  const group = (await getGroup(groupSlugOrId)) || (await defaultGroup());
  if (!group) return { kind: 'ended', message: 'This phone is not set up yet. Please call back.' };

  if (!opts.ignoreHours) {
    const open = await isOpen(opts.at);
    if (!open.open) {
      const ooh = await store.getConfigValue('out_of_hours');
      if (ooh && ooh.mode === 'hangup') {
        return { kind: 'ended', group, message: ooh.greeting || 'Sorry, we are closed. Please call back during opening hours.' };
      }
      return { kind: 'closed', group, hours: open, greeting: (ooh && ooh.greeting) || null, step_no: 0 };
    }
  }

  const { rows: steps } = await getPool().query(
    `SELECT * FROM phone_ring_steps WHERE group_id=$1 ORDER BY step_no`, [group.id]);
  if (!steps.length) {
    return { kind: 'ended', group, message: 'This phone has no ring groups set up yet. Please call back.' };
  }
  const step = steps.find(s => s.step_no === Number(stepNo));
  if (!step) {
    // Past the last step: take a message if the group has a voicemail step
    // anywhere, otherwise say goodbye. Never loop.
    const vm = steps.find(s => s.kind === 'voicemail');
    if (vm && Number(stepNo) > vm.step_no) {
      return { kind: 'ended', group, message: 'Thank you for calling. Goodbye.' };
    }
    if (vm) return { kind: 'voicemail', group, step_no: vm.step_no, greeting: _vmGreeting(group) };
    return { kind: 'ended', group, message: 'Thank you for calling. Goodbye.' };
  }

  if (step.kind === 'voicemail') {
    return { kind: 'voicemail', group, step_no: step.step_no, greeting: _vmGreeting(group) };
  }

  const { rows: members } = await getPool().query(
    `SELECT * FROM phone_ring_step_members WHERE step_id=$1 ORDER BY sort_order, id`, [step.id]);
  const devices = await presence.listDevices();

  const seen = new Set();
  let targets = [];
  for (const m of members) {
    for (const t of await _resolveMember(m, devices)) {
      const k = t.type === 'number' ? `n:${t.number}` : `c:${t.identity}`;
      if (seen.has(k)) continue;        // a laptop can be both "room staff" and "office"
      seen.add(k);
      targets.push(t);
    }
  }

  const skipped = [];
  const clientCount = targets.filter(t => t.type === 'client').length;
  if (clientCount > 10) {
    let kept = 0;
    const trimmed = [];
    for (const t of targets) {
      if (t.type === 'client') {
        if (kept >= 10) { skipped.push({ ...t, why: 'twilio_client_limit_10' }); continue; }
        kept++;
      }
      trimmed.push(t);
    }
    targets = trimmed;
  }

  // Which devices this step WOULD have rung but could not — the number that
  // answers "is step 1 missing because the tablet was asleep, or because
  // nobody was free?" (research §5.4 item 4).
  const offline = devices.filter(d => !d.online);

  // Staff this step is aimed at who have NOTHING ringing — nobody on duty on a
  // laptop, no tablet awake in their room. These are the only people a "call
  // waiting" push helps: a push to somebody whose tablet is already ringing in
  // front of them is noise. src/lib/phone/push.js takes it from here, and is
  // careful never to promise that a phone will ring.
  const ringingStaff = new Set(targets.filter(t => t.staff_id).map(t => Number(t.staff_id)));
  const nudge = [...(await _stepStaffIds(members))].filter(id => !ringingStaff.has(id));

  return {
    kind: 'ring',
    group,
    step_no: step.step_no,
    label: step.label,
    timeout_s: step.timeout_s,
    targets,
    skipped,
    offline_devices: offline.map(d => ({ identity: d.identity, label: d.label, room_id: d.room_id,
                                         last_seen_at: d.last_seen_at })),
    nudge_staff_ids: nudge,
    greeting: Number(stepNo) === steps[0].step_no ? (group.greeting || null) : null,
  };
}

/** Every member of staff a step's members name, online or not. */
async function _stepStaffIds(members) {
  const out = new Set();
  for (const m of members) {
    if (m.member_type === 'staff' && m.staff_id) { out.add(Number(m.staff_id)); continue; }
    if (m.member_type !== 'room_staff' || !m.room_id) continue;
    const { rows } = await getPool().query(`
      SELECT DISTINCT s.id
        FROM staff s
        LEFT JOIN staff_room_allocations a
          ON a.staff_id = s.id AND a.room_id = $1
         AND a.effective_from <= CURRENT_DATE
         AND (a.effective_to IS NULL OR a.effective_to >= CURRENT_DATE)
       WHERE s.is_active AND (a.id IS NOT NULL OR s.room_id = $1)
    `, [m.room_id]);
    for (const r of rows) out.add(Number(r.id));
  }
  return out;
}

function _vmGreeting(group) {
  return group && group.room_name
    ? `Sorry, nobody is free in ${group.room_name} right now. Please leave a message and we will call you back.`
    : 'Sorry, nobody is free to take your call. Please leave a message and we will call you back.';
}

/**
 * The whole chain for a group, with nothing ringing — what the Phone page shows
 * as "this is what would happen if the phone rang now", and what the dry-run
 * preview is built from. Identical resolution to a live call, so the screen
 * cannot flatter the configuration.
 */
async function previewChain(groupSlugOrId, opts = {}) {
  const group = (await getGroup(groupSlugOrId)) || (await defaultGroup());
  if (!group) return { group: null, steps: [] };
  const { rows: steps } = await getPool().query(
    `SELECT step_no FROM phone_ring_steps WHERE group_id=$1 ORDER BY step_no`, [group.id]);
  const out = [];
  for (const s of steps) out.push(await planForStep(group.slug, s.step_no, opts));
  const open = await isOpen(opts.at);
  return { group, open, steps: out };
}

/**
 * Which group a call should land on. Phase 1: the dialled number, then an
 * explicit ?group=, then the default. James's hand-off posts the group slug, so
 * "press 1 for Baby Room" resolves here and nowhere else.
 */
async function resolveGroup({ group, to }) {
  if (group) {
    const g = await getGroup(group);
    if (g && g.active) return g;
  }
  if (to) {
    const { rows } = await getPool().query(
      `SELECT value FROM phone_config WHERE key='number_groups'`).catch(() => ({ rows: [] }));
    const map = rows[0] && rows[0].value;
    if (map && typeof map === 'object' && map[to]) {
      const g = await getGroup(map[to]);
      if (g && g.active) return g;
    }
  }
  return defaultGroup();
}

module.exports = {
  isOpen, listGroups, getGroup, groupDetail, defaultGroup, groupForRoom,
  planForStep, previewChain, resolveGroup,
  // b573: exported so src/lib/phone/app-calls.js can resolve a direct 'staff' or
  // 'device' target (ring THIS person/THIS tablet, not a stored group) with the
  // SAME presence/online logic a group's own 'staff'/'device' step member uses —
  // one resolver, not a second one that could drift from this one's rules.
  resolveMember: _resolveMember,
};
