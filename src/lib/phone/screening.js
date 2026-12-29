'use strict';

const { getPool } = require('../../db/pool');

// How long James holds the caller while a human decides. The Vapi tool's
// `timeoutSeconds` must match or exceed this — see the JSON diff in
// ladn-ready/logs/b556.NOTES.md.
const DECISION_WINDOW_MS = 25000;

// What a caller says when they do not want a specific person. These are the
// only names-ish strings in the code; every actual human name comes from
// ladn.staff or ladn.phone_screen_prefs.aliases.
const IN_CHARGE = [
  'manager', 'the manager', 'management', 'someone in charge', 'somebody in charge',
  'whoever is in charge', 'whoever\'s in charge', 'person in charge', 'the boss',
  'the owner', 'owner', 'the office', 'reception', 'anyone', 'someone', 'anybody',
];

/** staffId -> Set of { res } — the open SSE streams watching for a card. */
const _subs = new Map();
/** screenId -> { resolve, timer } — the parked tool calls. */
const _waiters = new Map();
let _hbTimer = null;

// ── Table guard ──────────────────────────────────────────────────────────────
// The migration creates both tables. This is the belt: a Vapi tool call must
// never 500 because an install has not run it, so every read goes through here
// and an absent table reads as "nobody is screenable", which degrades to James
// taking a message — what he does today.
let _tablesOk = null;
async function tablesReady() {
  if (_tablesOk !== null) return _tablesOk;
  try {
    const { rows } = await getPool().query(`
      SELECT count(*)::int AS n FROM information_schema.tables
       WHERE table_schema = 'ladn' AND table_name IN ('phone_screens', 'phone_screen_prefs')`);
    _tablesOk = rows[0] && rows[0].n === 2;
  } catch (_) { _tablesOk = false; }
  return _tablesOk;
}

// ── Subscriptions ────────────────────────────────────────────────────────────

/** Attach an SSE response for one member of staff. Returns a detach function. */
function subscribe(staffId, res) {
  const k = Number(staffId);
  if (!_subs.has(k)) _subs.set(k, new Set());
  const entry = { res, at: Date.now() };
  _subs.get(k).add(entry);

  if (!_hbTimer) {
    _hbTimer = setInterval(() => {
      for (const set of _subs.values()) {
        for (const e of set) { try { e.res.write(': keep-alive\n\n'); } catch (_) { /* detached below */ } }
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

function send(staffId, event, data) {
  const s = _subs.get(Number(staffId));
  if (!s || !s.size) return 0;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  let n = 0;
  for (const e of s) { try { e.res.write(payload); n++; } catch (_) { /* cleaned up on close */ } }
  return n;
}

function broadcast(staffIds, event, data) {
  let n = 0;
  for (const id of [...new Set((staffIds || []).map(Number).filter(Boolean))]) n += send(id, event, data);
  return n;
}

function watcherCount(staffIds) {
  let n = 0;
  for (const id of [...new Set((staffIds || []).map(Number).filter(Boolean))]) {
    const s = _subs.get(id);
    if (s) n += s.size;
  }
  return n;
}

// ── Who can be screened to ───────────────────────────────────────────────────

/**
 * The configured list, joined to the staff record. `can_be_rung` is the honest
 * answer to "would a call reach this person right now" — screenable, available,
 * and not inside their own quiet hours.
 */
async function people(opts = {}) {
  if (!(await tablesReady())) return [];
  const { rows } = await getPool().query(`
    SELECT p.staff_id, p.screenable, p.available, p.destination, p.destination_number,
           p.quiet_from, p.quiet_to, p.aliases, p.sort_order, p.updated_at,
           s.first_name, s.last_name, s.preferred_name, s.role,
           (s.phone IS NOT NULL AND s.phone <> '') AS has_staff_phone
      FROM phone_screen_prefs p
      JOIN staff s ON s.id = p.staff_id
     WHERE ($1::boolean IS NOT TRUE OR p.screenable IS TRUE)
       AND s.is_active IS TRUE
     ORDER BY p.sort_order, s.first_name NULLS LAST, p.staff_id
  `, [Boolean(opts.screenableOnly)]);

  return rows.map(r => ({
    ...r,
    display_name: [r.preferred_name || r.first_name, r.last_name].filter(Boolean).join(' ') || ('Staff ' + r.staff_id),
    in_quiet_hours: inQuietHours(r.quiet_from, r.quiet_to),
    can_be_rung: Boolean(r.screenable) && Boolean(r.available) && !inQuietHours(r.quiet_from, r.quiet_to),
  }));
}

/**
 * Quiet hours, evaluated in the nursery's own clock rather than the server's.
 * A window that wraps midnight (18:30 → 08:00) is the normal case, so the
 * comparison has both branches.
 */
function inQuietHours(from, to, now = new Date()) {
  if (!from || !to) return false;
  const hhmm = (v) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(v));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const a = hhmm(from), b = hhmm(to);
  if (a == null || b == null) return false;
  const uk = new Date(now.toLocaleString('en-US', { timeZone: 'Europe/London' }));
  const cur = uk.getHours() * 60 + uk.getMinutes();
  return a <= b ? (cur >= a && cur < b) : (cur >= a || cur < b);
}

/**
 * Turn what the caller said into the people to ring.
 *
 * "manager" / "someone in charge" → everybody who can be rung.
 * A name → the person whose first name, preferred name, surname or configured
 *          alias matches. Matching is done in JS over the (tiny) configured
 *          list rather than as a SQL LIKE, so there is no pattern injection and
 *          no accidental match against the 70-row staff table.
 * Nothing recognised → everybody who can be rung, with matched:false recorded,
 *          because a human deciding is better than a caller hitting a dead end.
 */
async function resolvePerson(spoken) {
  const all = await people({ screenableOnly: true });
  const avail = all.filter(p => p.can_be_rung);
  const raw = String(spoken == null ? '' : spoken).trim().toLowerCase().replace(/[^a-z\s']/g, ' ').replace(/\s+/g, ' ').trim();

  if (!raw || IN_CHARGE.includes(raw)) {
    return { staff_ids: avail.map(p => p.staff_id), matched: Boolean(raw), group: true, people: avail };
  }
  // "can i speak to clare please" — look for a configured person's name inside it.
  const hit = avail.filter((p) => {
    const names = [p.first_name, p.preferred_name, p.last_name, ...(p.aliases || [])]
      .filter(Boolean).map(s => String(s).toLowerCase());
    return names.some(n => n.length > 1 && (raw === n || new RegExp('(^|\\s)' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|\\s)').test(raw)));
  });
  if (hit.length) return { staff_ids: hit.map(p => p.staff_id), matched: true, group: false, people: hit };

  if (IN_CHARGE.some(w => raw.includes(w))) {
    return { staff_ids: avail.map(p => p.staff_id), matched: true, group: true, people: avail };
  }
  return { staff_ids: avail.map(p => p.staff_id), matched: false, group: true, people: avail };
}

// ── Where an answered call goes ──────────────────────────────────────────────

/**
 * The transfer destination for one person. Today that is their mobile, because
 * no carrier is connected (b552 ships with provider='simulator', enabled=false).
 * Once Twilio is live and this person's row says 'wren_phone', it is the
 * nursery's own number with their ring group on the callback query string —
 * the same shape /api/vapi/transfer-destination already returns, so James's
 * transferCall behaves identically either way.
 */
async function destinationFor(staffId) {
  const emergency = require('./emergency');
  const db = getPool();
  let row = null;
  try {
    const { rows } = await db.query(`
      SELECT p.destination, p.destination_number, s.phone
        FROM phone_screen_prefs p
        JOIN staff s ON s.id = p.staff_id
       WHERE p.staff_id = $1`, [Number(staffId)]);
    row = rows[0] || null;
  } catch (_) { row = null; }
  if (!row) return { ok: false, reason: 'no_screen_pref' };

  if (row.destination === 'wren_phone') {
    try {
      const phone = require('./index');
      const cfg = await phone.store.getConfig();
      if ((await phone.isEnabled()) && cfg.caller_id) {
        // A per-person group if one has been made ('person-<id>'), else the
        // default group, which is the Office. resolveGroup() falls back to the
        // default on its own for an unknown slug.
        const group = await phone.routing.resolveGroup({ group: 'person-' + Number(staffId) });
        const base = String(cfg.public_base_url || '').replace(/\/+$/, '');
        return {
          ok: true, type: 'wren_phone', number: cfg.caller_id,
          callback_url: group && base ? `${base}/api/phone/incoming?group=${encodeURIComponent(group.slug)}` : null,
          group: group ? group.slug : null,
        };
      }
    } catch (_) { /* fall through to the mobile */ }
    // Configured for Wren Phone but it is not live. The mobile is the honest
    // answer rather than a destination that drops the caller into silence.
  }

  const num = emergency.normalise(row.destination_number || row.phone || '');
  if (!num) return { ok: false, reason: 'no_number_on_record' };
  const chk = emergency.check ? emergency.check(num) : { ok: true };
  if (chk && chk.ok === false) return { ok: false, reason: chk.reason || 'blocked_number' };
  return { ok: true, type: 'mobile', number: num, callback_url: null, group: null };
}

// ── Opening a screen ─────────────────────────────────────────────────────────

/**
 * Open a screen and push the card. Returns the row, or {ok:false} with a reason
 * James can act on — which is always "take a message", never an error he has to
 * explain to a caller.
 */
async function open(input = {}) {
  if (!(await tablesReady())) return { ok: false, reason: 'not_configured', screen: null, staff_ids: [] };
  const resolved = await resolvePerson(input.person);
  const urgency = ['low', 'normal', 'urgent'].includes(String(input.urgency || '').toLowerCase())
    ? String(input.urgency).toLowerCase() : 'normal';

  if (!resolved.staff_ids.length) {
    // Nobody is screenable, available, or out of quiet hours. Log it as handled
    // so the Phone page can show that the call came and why nobody was rung.
    const row = await _insert({ ...input, urgency, wanted_staff_ids: [], status: 'handled',
      decision: 'message', closed: true });
    return { ok: false, reason: 'nobody_available', screen: row, staff_ids: [] };
  }

  const row = await _insert({ ...input, urgency, wanted_staff_ids: resolved.staff_ids, status: 'ringing' });
  const card = await cardFor(row);
  broadcast(resolved.staff_ids, 'screen_open', card);

  // The nudge for a closed app. Fire-and-forget: a push that has not left by the
  // time the decision window closes is a push that should not arrive.
  try {
    require('./push').screenWaiting(resolved.staff_ids, card);
  } catch (e) { console.error('[screening] push failed:', e.message); }

  return { ok: true, screen: row, staff_ids: resolved.staff_ids, resolved,
           watchers: watcherCount(resolved.staff_ids) };
}

async function _insert(o) {
  const { rows } = await getPool().query(`
    INSERT INTO phone_screens
      (vapi_call_id, caller_number, caller_name, reason, urgency, wanted_person,
       wanted_staff_ids, status, decision, closed_at, transcript)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,
            CASE WHEN $10::boolean THEN now() ELSE NULL END,
            COALESCE($11::jsonb, '[]'::jsonb))
    RETURNING *
  `, [
    o.vapi_call_id || null,
    o.caller_number || null,
    o.caller_name ? String(o.caller_name).slice(0, 120) : null,
    o.reason ? String(o.reason).slice(0, 1000) : null,
    o.urgency || 'normal',
    o.person ? String(o.person).slice(0, 120) : null,
    o.wanted_staff_ids || [],
    o.status || 'ringing',
    o.decision || null,
    Boolean(o.closed),
    o.transcript ? JSON.stringify(o.transcript) : null,
  ]);
  // A screen that arrived while an earlier one for the same call is still open
  // would leave two cards on screen for one caller. Close the older one.
  if ((o.status || 'ringing') === 'ringing' && o.vapi_call_id) {
    try {
      const { rows: stale } = await getPool().query(`
        UPDATE phone_screens SET status='timed_out', closed_at=now()
         WHERE vapi_call_id=$1 AND id <> $2 AND status='ringing'
         RETURNING id, wanted_staff_ids`, [o.vapi_call_id, rows[0].id]);
      for (const s of stale) broadcast(s.wanted_staff_ids, 'screen_close', { id: Number(s.id), reason: 'superseded' });
    } catch (_) { /* a stale card closes on its own when its poll 404s */ }
  }
  return rows[0];
}

/** What the card renders. Never more than the screen row itself holds. */
async function cardFor(row) {
  return {
    id: Number(row.id),
    vapi_call_id: row.vapi_call_id,
    caller_number: row.caller_number,
    caller_name: row.caller_name,
    reason: row.reason,
    urgency: row.urgency,
    wanted_person: row.wanted_person,
    wanted_staff_ids: (row.wanted_staff_ids || []).map(Number),
    status: row.status,
    transcript: Array.isArray(row.transcript) ? row.transcript : [],
    created_at: row.created_at,
    decision_window_ms: DECISION_WINDOW_MS,
    expires_at: new Date(new Date(row.created_at).getTime() + DECISION_WINDOW_MS).toISOString(),
  };
}

// ── The decision ─────────────────────────────────────────────────────────────

/**
 * Park the tool call until somebody decides or the window closes. Resolves to
 * {decision, ...} — never rejects, because the caller is on the line and an
 * exception here would leave James with nothing to say.
 */
function waitForDecision(screenId, ms = DECISION_WINDOW_MS) {
  const id = Number(screenId);
  return new Promise((resolve) => {
    const done = (v) => {
      const w = _waiters.get(id);
      if (w) { clearTimeout(w.timer); _waiters.delete(id); }
      resolve(v);
    };
    const timer = setTimeout(async () => {
      _waiters.delete(id);
      let row = null;
      try {
        const { rows } = await getPool().query(`
          UPDATE phone_screens
             SET status='timed_out', decision='message', closed_at=now(),
                 waited_ms=GREATEST(0, (EXTRACT(EPOCH FROM (now() - created_at)) * 1000)::int)
           WHERE id=$1 AND status='ringing'
           RETURNING *`, [id]);
        row = rows[0] || null;
      } catch (e) { console.error('[screening] timeout update failed:', e.message); }
      if (row) broadcast(row.wanted_staff_ids, 'screen_close', { id, reason: 'timed_out' });
      resolve({ decision: 'message', reason: 'timed_out' });
    }, ms);
    if (timer.unref) timer.unref();
    _waiters.set(id, { resolve: done, timer });
  });
}

/**
 * Record a human's decision and hand it to the parked tool call.
 * First press wins: the UPDATE is conditional on status='ringing', so two people
 * pressing Answer at the same moment cannot both transfer the caller.
 */
async function decide(screenId, staffId, decision, opts = {}) {
  const id = Number(screenId);
  const valid = ['answer', 'message', 'callback'];
  if (!valid.includes(decision)) return { ok: false, error: 'bad_decision' };

  const { rows: pre } = await getPool().query(
    `SELECT * FROM phone_screens WHERE id=$1`, [id]);
  const row = pre[0];
  if (!row) return { ok: false, error: 'not_found', status: 404 };
  if (!(row.wanted_staff_ids || []).map(Number).includes(Number(staffId))) {
    return { ok: false, error: 'not_for_you', status: 403 };
  }
  if (row.status !== 'ringing') {
    return { ok: false, error: 'already_decided', status: 409, decided_status: row.status,
             decided_by: row.decided_by };
  }

  let dest = null;
  if (decision === 'answer') {
    dest = await destinationFor(staffId);
    if (!dest.ok) {
      // Nothing to transfer to. Do NOT consume the screen — the other people it
      // is ringing may have a number on record, and James should still be able
      // to put the caller through to one of them.
      return { ok: false, error: 'no_destination', status: 422, reason: dest.reason };
    }
  }

  const status = decision === 'answer' ? 'answered'
               : decision === 'callback' ? 'message' : 'declined';
  const mins = decision === 'callback'
    ? Math.max(1, Math.min(240, Number(opts.minutes) || 15)) : null;

  const { rows } = await getPool().query(`
    UPDATE phone_screens
       SET status=$2, decision=$3, decided_by=$4, decided_at=now(), closed_at=now(),
           callback_minutes=$5, destination=$6,
           waited_ms=GREATEST(0, (EXTRACT(EPOCH FROM (now() - created_at)) * 1000)::int)
     WHERE id=$1 AND status='ringing'
     RETURNING *`,
    [id, status, decision, Number(staffId), mins, dest && dest.ok ? dest.number : null]);
  if (!rows[0]) {
    const { rows: now } = await getPool().query(`SELECT status, decided_by FROM phone_screens WHERE id=$1`, [id]);
    return { ok: false, error: 'already_decided', status: 409,
             decided_status: now[0] && now[0].status, decided_by: now[0] && now[0].decided_by };
  }

  // Everybody else's card closes.
  broadcast(rows[0].wanted_staff_ids, 'screen_close', {
    id, reason: decision, by: Number(staffId),
  });

  const answer = decision === 'answer'
    ? { decision: 'answer', destination: dest, by: Number(staffId) }
    : decision === 'callback'
      ? { decision: 'message', callback_minutes: mins, by: Number(staffId) }
      : { decision: 'message', by: Number(staffId) };

  const w = _waiters.get(id);
  if (w) w.resolve(answer);

  return { ok: true, screen: rows[0], answer, parked: Boolean(w) };
}

// ── The live transcript ──────────────────────────────────────────────────────

/**
 * Append James's lines to whatever screen is open for this call, and stream them
 * to the card. Called from /api/vapi/screen-events, which James's serverMessages
 * reach for 'transcript', 'status-update' and 'end-of-call-report'.
 *
 * Lines that arrived BEFORE the tool call are not lost: a transcript message for
 * a call with no open screen is held in _early (capped, short-lived) and folded
 * in when the screen opens. That is the "if the caller is still talking, earlier
 * lines from the same call fill in" half of the brief.
 */
const _early = new Map();   // vapi_call_id -> [{at, role, text}]
const EARLY_MAX = 40;

function _normaliseLines(input) {
  const out = [];
  const push = (role, text) => {
    const t = String(text == null ? '' : text).trim();
    if (!t) return;
    out.push({ at: new Date().toISOString(), role: role === 'user' || role === 'customer' ? 'caller' : 'james',
               text: t.slice(0, 600) });
  };
  if (Array.isArray(input)) {
    for (const l of input) {
      if (typeof l === 'string') push('james', l);
      else if (l) push(l.role || l.speaker, l.text || l.message || l.transcript);
    }
  } else if (input && typeof input === 'object') {
    push(input.role || input.speaker, input.text || input.message || input.transcript);
  } else if (typeof input === 'string') {
    // An end-of-call transcript is one blob of "AI: …\nUser: …" lines.
    for (const line of input.split('\n')) {
      const m = /^\s*(AI|Assistant|James|User|Customer|Caller)\s*:\s*(.*)$/i.exec(line);
      if (m) push(/^(user|customer|caller)$/i.test(m[1]) ? 'caller' : 'james', m[2]);
      else push('james', line);
    }
  }
  return out;
}

async function appendTranscript(vapiCallId, input) {
  const lines = _normaliseLines(input);
  if (!lines.length) return { ok: true, appended: 0, screen_id: null };
  const callId = String(vapiCallId || '').trim();
  if (!callId) return { ok: true, appended: 0, screen_id: null };
  if (!(await tablesReady())) return { ok: true, appended: 0, screen_id: null };

  let row = null;
  try {
    const { rows } = await getPool().query(`
      UPDATE phone_screens
         SET transcript = transcript || $2::jsonb
       WHERE id = (SELECT id FROM phone_screens
                    WHERE vapi_call_id = $1 AND status = 'ringing'
                    ORDER BY created_at DESC LIMIT 1)
       RETURNING id, wanted_staff_ids, transcript`, [callId, JSON.stringify(lines)]);
    row = rows[0] || null;
  } catch (e) {
    console.error('[screening] transcript append failed:', e.message);
    return { ok: false, appended: 0, screen_id: null };
  }

  if (!row) {
    // No screen open yet. Hold the lines for the tool call that is about to come.
    const held = (_early.get(callId) || []).concat(lines).slice(-EARLY_MAX);
    _early.set(callId, held);
    // Never grow without bound — a day of calls is a few dozen keys, but a
    // misconfigured webhook is not.
    if (_early.size > 200) for (const k of [..._early.keys()].slice(0, 100)) _early.delete(k);
    return { ok: true, appended: 0, held: held.length, screen_id: null };
  }

  broadcast(row.wanted_staff_ids, 'screen_transcript', { id: Number(row.id), lines });
  return { ok: true, appended: lines.length, screen_id: Number(row.id) };
}

/** Fold any lines that arrived before the tool call into a freshly opened screen. */
async function drainEarly(vapiCallId, screenId) {
  const callId = String(vapiCallId || '').trim();
  if (!callId) return 0;
  const held = _early.get(callId);
  if (!held || !held.length) return 0;
  _early.delete(callId);
  try {
    const { rows } = await getPool().query(`
      UPDATE phone_screens SET transcript = $2::jsonb || transcript
       WHERE id = $1 RETURNING id, wanted_staff_ids`, [Number(screenId), JSON.stringify(held)]);
    if (rows[0]) broadcast(rows[0].wanted_staff_ids, 'screen_transcript', { id: Number(screenId), lines: held, prepend: true });
  } catch (e) { console.error('[screening] drainEarly failed:', e.message); }
  return held.length;
}

/** Close whatever is open for a call that has ended. */
async function closeForCall(vapiCallId, reason = 'call_ended') {
  const callId = String(vapiCallId || '').trim();
  if (!callId || !(await tablesReady())) return 0;
  try {
    const { rows } = await getPool().query(`
      UPDATE phone_screens
         SET status='timed_out', decision=COALESCE(decision,'message'), closed_at=now()
       WHERE vapi_call_id=$1 AND status='ringing'
       RETURNING id, wanted_staff_ids`, [callId]);
    for (const r of rows) {
      broadcast(r.wanted_staff_ids, 'screen_close', { id: Number(r.id), reason });
      const w = _waiters.get(Number(r.id));
      if (w) w.resolve({ decision: 'message', reason });
    }
    return rows.length;
  } catch (e) { console.error('[screening] closeForCall failed:', e.message); return 0; }
}

// ── Reads for the card and the log ───────────────────────────────────────────

/** The screens ringing for this person right now. The 2-second poll's answer. */
async function openForStaff(staffId) {
  if (!(await tablesReady())) return [];
  const { rows } = await getPool().query(`
    SELECT * FROM phone_screens
     WHERE status = 'ringing'
       AND $1 = ANY(wanted_staff_ids)
       AND created_at > now() - ($2 || ' milliseconds')::interval
     ORDER BY (urgency = 'urgent') DESC, created_at DESC
     LIMIT 3`, [Number(staffId), String(DECISION_WINDOW_MS + 5000)]);
  return Promise.all(rows.map(cardFor));
}

/** One screen, if it is addressed to this person. */
async function getForStaff(screenId, staffId) {
  if (!(await tablesReady())) return null;
  const { rows } = await getPool().query(
    `SELECT * FROM phone_screens WHERE id=$1 AND $2 = ANY(wanted_staff_ids)`,
    [Number(screenId), Number(staffId)]);
  return rows[0] ? cardFor(rows[0]) : null;
}

/** The screened-call log for the Roost page. */
async function log(opts = {}) {
  if (!(await tablesReady())) return [];
  const days = Math.max(1, Math.min(90, Number(opts.days) || 30));
  const { rows } = await getPool().query(`
    SELECT ps.id, ps.vapi_call_id, ps.caller_number, ps.caller_name, ps.reason, ps.urgency,
           ps.wanted_person, ps.wanted_staff_ids, ps.status, ps.decision, ps.callback_minutes,
           ps.waited_ms, ps.created_at, ps.decided_at, ps.closed_at,
           s.first_name || ' ' || s.last_name AS decided_by_name,
           jsonb_array_length(ps.transcript) AS transcript_lines
      FROM phone_screens ps
      LEFT JOIN staff s ON s.id = ps.decided_by
     WHERE ps.created_at > now() - ($1 || ' days')::interval
     ORDER BY ps.created_at DESC
     LIMIT 200`, [String(days)]);
  return rows;
}

/** "James handled it" — a sales or recruitment call that was never screened. */
async function logHandled(input = {}) {
  if (!(await tablesReady())) return null;
  const row = await _insert({ ...input, urgency: 'low', wanted_staff_ids: [],
    status: 'handled', decision: 'message', closed: true });
  return row;
}

module.exports = {
  DECISION_WINDOW_MS, IN_CHARGE,
  subscribe, send, broadcast, watcherCount,
  people, inQuietHours, resolvePerson, destinationFor,
  open, waitForDecision, decide, cardFor,
  appendTranscript, drainEarly, closeForCall,
  openForStaff, getForStaff, log, logHandled, tablesReady,
};
