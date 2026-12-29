'use strict';
/* ===========================================================================
 * sign-off-tracker.js — b676 (2026-11-30)
 *
 * Three things on top of b661's sign-off queue (src/lib/sign-off.js):
 *
 *  1. people()    — one line per member of staff: what they still have to read
 *                   and sign, where they are with the deep dive, and the room
 *                   meetings they went to (and, for a leader, wrote up), with
 *                   the same things counted per room.
 *  2. prepared    — a sign-off that is READY but not asked (ladn.sign_off_prepared).
 *                   Nothing reaches a screen until sendPrepared() is called by a
 *                   manager, which makes the same rows POST /api/sign-off/request does.
 *  3. reminders   — the rule: someone who has had a required document waiting for
 *                   7 days gets one bell row (and a push to their own phone if they
 *                   switched pushes on). OFF until a manager switches it on.
 *                   Never email, never Telegram: this module does not call the
 *                   notification dispatcher at all, it writes the bell row and
 *                   queues the 'webpush' delivery itself.
 *
 * "Required" means the same in all three: an open ask in the queue, a must-sign
 * policy (policies.requires_acknowledgment) for the person's role that they have
 * not acknowledged at its current version, and the current staff handbook.
 *
 * It reads staff, policies, sign-offs, CPD and room-meeting tables only. No child
 * or family table is read.
 * ===========================================================================*/

const SO = require('./sign-off');

const S = SO.SCHEMA;
const TZ = SO.TZ;
const REMINDER_KEY = 'sign_off_reminders';
const REMINDER_CATEGORY = 'sign_off_reminder';
const REMINDER_DEFAULTS = Object.freeze({ enabled: false, after_days: 7, repeat_days: 7 });
const WINDOW_WEEKS = 8;

const parseJson = (v, fb) => { try { return v ? JSON.parse(v) : fb; } catch (_) { return fb; } };
const dayMs = 86400000;
const toUTC = s => Date.parse(s + 'T00:00:00Z');
const mondayOf = s => { const d = new Date(toUTC(s)); const g = (d.getUTCDay() + 6) % 7; return new Date(d.getTime() - g * dayMs); };
const iso = d => d.toISOString().slice(0, 10);

async function tableExists(db, name) {
  const { rows } = await db.query(`SELECT to_regclass($1) AS t`, [`${S()}.${name}`]);
  return !!rows[0].t;
}
async function londonToday(db) {
  const { rows } = await db.query(`SELECT to_char((now() AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS d,
    extract(isodow FROM now() AT TIME ZONE '${TZ}')::int AS dow, extract(hour FROM now() AT TIME ZONE '${TZ}')::int AS hour`);
  return rows[0];
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. THE TRACKER
// ═══════════════════════════════════════════════════════════════════════════

/** Everything each active person still has to read and sign. Map staff_id -> [{type,title,since,due_date,overdue,…}] */
async function outstanding(db, today) {
  const s = S();
  const by = new Map();
  const push = (sid, item) => { if (!by.has(sid)) by.set(sid, []); by.get(sid).push(item); };
  const waited = since => (since ? Math.max(0, Math.floor((toUTC(today) - toUTC(since)) / dayMs)) : null);

  // a) asks made through the queue (the ones that pop up)
  const { rows: asks } = await db.query(`
    SELECT ds.id, ds.staff_id, ds.subject_kind, ds.subject_id, ds.document_title, ds.batch_key,
           to_char(ds.due_date, 'YYYY-MM-DD') AS due_date,
           to_char((ds.created_at AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS since
      FROM ${s}.document_signatures ds
     WHERE ds.batch_key IS NOT NULL AND ds.revoked_at IS NULL AND ds.signed_at IS NULL AND ds.read_at IS NULL`);
  const askedPolicy = new Set(), askedHandbook = new Set();
  for (const a of asks) {
    if (a.subject_kind === 'policy') askedPolicy.add(a.staff_id + ':' + a.subject_id);
    if (a.subject_kind === 'handbook') askedHandbook.add(a.staff_id);
    push(a.staff_id, { type: 'ask', kind: a.subject_kind, kind_label: (SO.KINDS[a.subject_kind] || {}).label || 'Document',
      title: a.document_title, ask_id: a.id, batch_key: a.batch_key, since: a.since, days_waiting: waited(a.since),
      due_date: a.due_date, overdue: !!(a.due_date && a.due_date < today) });
  }

  // b) must-sign policies for the person's role, not acknowledged at the current version
  const { rows: pol } = await db.query(`
    SELECT st.id AS staff_id, p.id, p.title, p.version,
           to_char((COALESCE(p.published_at, p.created_at) AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS since
      FROM ${s}.policies p
      JOIN ${s}.staff st ON st.is_active = true AND COALESCE(st.terminated,false) = false AND st.role = ANY(p.required_roles)
      LEFT JOIN ${s}.policy_acknowledgments pa ON pa.policy_id = p.id AND pa.staff_id = st.id AND pa.policy_version = p.version
     WHERE p.is_active = true AND p.requires_acknowledgment = true AND pa.id IS NULL`);
  for (const p of pol) {
    if (askedPolicy.has(p.staff_id + ':' + p.id)) continue;      // already counted as the ask
    push(p.staff_id, { type: 'policy', kind: 'policy', kind_label: 'Policy', title: p.title, policy_id: p.id, version: p.version,
      since: p.since, days_waiting: waited(p.since), due_date: null, overdue: false });
  }

  // c) the current staff handbook
  let handbook = null;
  try {
    const { rows } = await db.query(`
      SELECT id, version, title, to_char((COALESCE(published_at, created_at) AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS since
        FROM ${s}.staff_handbook_versions
       WHERE is_current = true AND source_slug IS NOT NULL AND requires_ack IS NOT FALSE
       ORDER BY version DESC LIMIT 1`);
    handbook = rows[0] || null;
  } catch (_) { handbook = null; }
  if (handbook) {
    const { rows } = await db.query(`
      SELECT st.id AS staff_id FROM ${s}.staff st
       WHERE st.is_active = true AND COALESCE(st.terminated,false) = false AND st.role NOT IN ('accountant','it_support')
         AND NOT EXISTS (SELECT 1 FROM ${s}.handbook_acknowledgements a WHERE a.version_id = $1 AND a.staff_id = st.id)`, [handbook.id]);
    for (const r of rows) {
      if (askedHandbook.has(r.staff_id)) continue;
      push(r.staff_id, { type: 'handbook', kind: 'handbook', kind_label: 'Staff handbook', title: `${handbook.title || 'Staff handbook'} (version ${handbook.version})`,
        since: handbook.since, days_waiting: waited(handbook.since), due_date: null, overdue: false });
    }
  }
  return by;
}

/** The half-term theme that is running (or the last one that ran) and the one before it. */
async function deepDiveFrame(db, today) {
  const s = S();
  if (!(await tableExists(db, 'cpd_themes')) || !(await tableExists(db, 'school_terms'))) return { current: null, previous: null };
  const { rows } = await db.query(`
    SELECT th.id, th.title, t.name AS term_name, to_char(t.start_date,'YYYY-MM-DD') AS start_date, to_char(t.end_date,'YYYY-MM-DD') AS end_date
      FROM ${s}.cpd_themes th
      JOIN ${s}.school_terms t ON t.academic_year = th.academic_year AND t.term = th.term AND t.half::text = th.half::text
     WHERE th.active = true AND t.start_date <= ($1::date + 6)
     ORDER BY t.start_date DESC LIMIT 2`, [today]);
  if (!rows.length) return { current: null, previous: null };
  const wk = mondayOf(today);
  const shape = r => {
    const base = mondayOf(r.start_date), last = mondayOf(r.end_date);
    const total = Math.round((last - base) / (7 * dayMs)) + 1;
    const weekNo = Math.round((wk - base) / (7 * dayMs)) + 1;
    const ended = wk > last;
    return { theme_id: r.id, title: r.title, term_name: r.term_name, start_date: r.start_date, end_date: r.end_date,
      total_weeks: total, week_no: ended ? total : Math.max(1, weekNo), ended };
  };
  const first = shape(rows[0]);
  // If the newest theme has itself ended (school holidays), it is the one whose sign-off is now due.
  if (first.ended) return { current: null, previous: first };
  return { current: first, previous: rows[1] ? shape(rows[1]) : null };
}

/**
 * The tracker. { today, window_weeks, deep_dive:{current,previous}, people:[…], rooms:[…], totals:{…} }
 * Manager-only data (names of staff and what each still owes); the route enforces that.
 */
async function people(db) {
  const s = S();
  const { d: today } = await londonToday(db);
  const { rows: staff } = await db.query(`
    SELECT st.id, TRIM(COALESCE(st.first_name,'') || ' ' || COALESCE(st.last_name,'')) AS name, st.role, st.room_id, rm.name AS room_name,
           to_char(st.contract_start, 'YYYY-MM-DD') AS started
      FROM ${s}.staff st LEFT JOIN ${s}.rooms rm ON rm.id = st.room_id
     WHERE st.is_active = true AND COALESCE(st.terminated,false) = false AND st.role NOT IN ('accountant','it_support')
     ORDER BY rm.name NULLS LAST, st.first_name, st.last_name`);
  const ids = staff.map(r => r.id);
  const owed = await outstanding(db, today);

  const count = async (sql, params) => new Map((await db.query(sql, params)).rows.map(r => [r.staff_id, r]));
  const signed = await count(`
    SELECT staff_id, COUNT(*)::int AS n FROM ${s}.document_signatures
     WHERE batch_key IS NOT NULL AND revoked_at IS NULL AND (signed_at IS NOT NULL OR read_at IS NOT NULL) AND staff_id = ANY($1::int[])
     GROUP BY staff_id`, [ids]);

  // ── deep dives ──
  const frame = await deepDiveFrame(db, today);
  let reads = new Map(), signoffs = new Set(), articlesDue = 0;
  if (frame.current || frame.previous) {
    const themeIds = [frame.current, frame.previous].filter(Boolean).map(t => t.theme_id);
    const { rows: so } = await db.query(`SELECT theme_id, staff_id FROM ${s}.cpd_theme_signoffs WHERE theme_id = ANY($1::int[])`, [themeIds]);
    signoffs = new Set(so.map(r => r.theme_id + ':' + r.staff_id));
    if (frame.current) {
      const { rows: av } = await db.query(
        `SELECT COUNT(*)::int AS n FROM ${s}.cpd_theme_articles WHERE theme_id=$1 AND status='published' AND week_no <= $2`,
        [frame.current.theme_id, frame.current.week_no]);
      articlesDue = av[0].n;
      reads = await count(`
        SELECT r.staff_id, COUNT(DISTINCT r.article_id)::int AS n
          FROM ${s}.cpd_article_reads r JOIN ${s}.cpd_theme_articles a ON a.id = r.article_id
         WHERE a.theme_id=$1 AND a.status='published' AND a.week_no <= $2 GROUP BY r.staff_id`,
        [frame.current.theme_id, frame.current.week_no]);
      frame.current.articles_due = articlesDue;
    }
  }

  // ── room meetings, last 8 weeks ──
  const from = iso(new Date(toUTC(today) - (7 * WINDOW_WEEKS - 1) * dayMs));
  let att = new Map(), led = new Map(), roomMeet = new Map(), meetingsOn = false;
  if (await tableExists(db, 'cpd_room_meetings')) {
    meetingsOn = true;
    att = await count(`
      SELECT x.staff_id, COUNT(*)::int AS expected, COUNT(*) FILTER (WHERE x.attended)::int AS attended
        FROM ${s}.cpd_room_meeting_attendees x JOIN ${s}.cpd_room_meetings m ON m.id = x.meeting_id
       WHERE m.status IN ('held','minutes_written') AND m.meeting_date >= $1::date AND m.meeting_date <= $2::date
       GROUP BY x.staff_id`, [from, today]);
    led = await count(`
      SELECT m.led_by AS staff_id,
             COUNT(*) FILTER (WHERE m.status = 'minutes_written')::int AS written,
             COUNT(*) FILTER (WHERE m.status = 'held')::int AS minutes_outstanding,
             COUNT(*) FILTER (WHERE m.status = 'planned' AND m.meeting_date < $2::date AND m.cancelled_at IS NULL)::int AS not_held
        FROM ${s}.cpd_room_meetings m
       WHERE m.led_by IS NOT NULL AND m.meeting_date >= $1::date AND m.meeting_date <= $2::date
       GROUP BY m.led_by`, [from, today]);
    const { rows: rmRows } = await db.query(`
      SELECT m.room_id,
             COUNT(*) FILTER (WHERE m.status IN ('held','minutes_written'))::int AS held,
             COUNT(*) FILTER (WHERE m.status = 'minutes_written')::int AS written,
             COUNT(*) FILTER (WHERE m.status = 'held')::int AS minutes_outstanding,
             COUNT(*) FILTER (WHERE m.status = 'planned' AND m.meeting_date < $2::date AND m.cancelled_at IS NULL)::int AS not_held,
             to_char(MAX(m.meeting_date) FILTER (WHERE m.status IN ('held','minutes_written')), 'YYYY-MM-DD') AS last_held
        FROM ${s}.cpd_room_meetings m
       WHERE m.meeting_date >= $1::date AND m.meeting_date <= $2::date
       GROUP BY m.room_id`, [from, today]);
    roomMeet = new Map(rmRows.map(r => [r.room_id, r]));
  }

  const out = staff.map(p => {
    const items = (owed.get(p.id) || []).slice().sort((a, b) => (b.overdue - a.overdue) || ((b.days_waiting || 0) - (a.days_waiting || 0)));
    // The deep dive. A person who joined after a half-term ended is not chased for it.
    const cur = frame.current, prev = frame.previous;
    const prevExpected = !!prev && (!p.started || p.started <= prev.end_date);
    const prevSigned = !!prev && signoffs.has(prev.theme_id + ':' + p.id);
    const read = cur ? ((reads.get(p.id) || {}).n || 0) : 0;
    const curSigned = !!cur && signoffs.has(cur.theme_id + ':' + p.id);
    let state = 'none';
    if (cur || prev) {
      if (prevExpected && !prevSigned) state = 'due';                 // last half-term's sign-off is still owed
      else if (cur && read < articlesDue) state = 'behind';           // articles published so far, not all read
      else state = cur ? (curSigned ? 'done' : 'on_track') : 'done';
    }
    const a = att.get(p.id), l = led.get(p.id);
    return {
      staff_id: p.id, name: p.name, role: p.role, role_label: (SO.ROLE_LABEL[p.role] || p.role || '').replace(/s$/, ''),
      room_id: p.room_id, room_name: p.room_name || null,
      unsigned: items, unsigned_count: items.length, overdue_count: items.filter(i => i.overdue).length,
      oldest_days: items.reduce((m, i) => Math.max(m, i.days_waiting || 0), 0),
      signed_count: (signed.get(p.id) || {}).n || 0,
      deep_dive: {
        state,
        articles_read: cur ? read : null, articles_due: cur ? articlesDue : null, current_signed_off: cur ? curSigned : null,
        previous_signed_off: prev ? (prevExpected ? prevSigned : null) : null,
      },
      meetings: {
        expected: a ? a.expected : 0, attended: a ? a.attended : 0,
        written: l ? l.written : 0, minutes_outstanding: l ? l.minutes_outstanding : 0, not_held: l ? l.not_held : 0,
        leads: p.role === 'room_leader' || !!l,
      },
    };
  });

  // ── per room ──
  const { rows: roomRows } = await db.query(`SELECT id, name FROM ${s}.rooms ORDER BY name`);
  const roomOf = list => {
    const withUnsigned = list.filter(x => x.unsigned_count > 0);
    const exp = list.reduce((n, x) => n + x.meetings.expected, 0), got = list.reduce((n, x) => n + x.meetings.attended, 0);
    return {
      staff: list.length,
      people_with_unsigned: withUnsigned.length,
      unsigned_total: list.reduce((n, x) => n + x.unsigned_count, 0),
      overdue_total: list.reduce((n, x) => n + x.overdue_count, 0),
      all_signed: list.length - withUnsigned.length,
      deep_dive_due: list.filter(x => x.deep_dive.state === 'due').length,
      deep_dive_behind: list.filter(x => x.deep_dive.state === 'behind').length,
      deep_dive_ok: list.filter(x => x.deep_dive.state === 'done' || x.deep_dive.state === 'on_track').length,
      attendance_pct: exp ? Math.round(100 * got / exp) : null,
    };
  };
  const rooms = roomRows.map(r => {
    const m = roomMeet.get(r.id) || {};
    return Object.assign({ room_id: r.id, room_name: r.name }, roomOf(out.filter(x => x.room_id === r.id)), {
      meetings_held: m.held || 0, minutes_written: m.written || 0, minutes_outstanding: m.minutes_outstanding || 0,
      meetings_not_held: m.not_held || 0, last_held: m.last_held || null,
    });
  });
  const noRoom = out.filter(x => !x.room_id || !roomRows.some(r => r.id === x.room_id));
  if (noRoom.length) {
    rooms.push(Object.assign({ room_id: null, room_name: 'No room (office, kitchen, managers)' }, roomOf(noRoom), {
      meetings_held: null, minutes_written: null, minutes_outstanding: null, meetings_not_held: null, last_held: null }));
  }

  return {
    today, window_weeks: WINDOW_WEEKS, window_from: from, meetings_on: meetingsOn,
    deep_dive: frame,
    people: out,
    rooms,
    totals: Object.assign(roomOf(out), {
      meetings_held: rooms.reduce((n, r) => n + (r.meetings_held || 0), 0),
      minutes_outstanding: rooms.reduce((n, r) => n + (r.minutes_outstanding || 0), 0),
    }),
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. READY TO SEND
// ═══════════════════════════════════════════════════════════════════════════

async function listPrepared(db) {
  const s = S();
  const { rows } = await db.query(`
    SELECT sp.id, sp.subject_kind, sp.subject_id, sp.title, sp.requirement, sp.audience, sp.due_days, sp.note,
           sp.prepared_at, sp.sent_at, sp.sent_batch_key, sp.sent_asked, sp.cancelled_at,
           p.is_active AS policy_active, p.version AS policy_version, p.version_label AS policy_label
      FROM ${s}.sign_off_prepared sp
      LEFT JOIN ${s}.policies p ON sp.subject_kind = 'policy' AND p.id = sp.subject_id
     WHERE sp.cancelled_at IS NULL AND (sp.sent_at IS NULL OR sp.sent_at > now() - interval '30 days')
     ORDER BY (sp.sent_at IS NULL) DESC, sp.id DESC`);
  const out = [];
  for (const r of rows) {
    let people = null;
    if (!r.sent_at) {
      const snap = r.subject_kind === 'policy' ? { required_roles: [] } : null;
      try { people = (await SO.resolveAudience(db, r.audience, snap)).ids.length; } catch (_) { people = null; }
    }
    out.push({
      id: r.id, kind: r.subject_kind, kind_label: (SO.KINDS[r.subject_kind] || {}).label || r.subject_kind, subject_id: r.subject_id,
      title: r.title, requirement: r.requirement, audience: r.audience, due_days: r.due_days, note: r.note,
      prepared_at: r.prepared_at, sent_at: r.sent_at, sent_batch_key: r.sent_batch_key, sent_asked: r.sent_asked,
      people,
      blocked: r.subject_kind === 'policy' && r.policy_active === false
        ? 'The policy is still a draft. Approve the wording first.' : null,
    });
  }
  return out;
}

/**
 * Send a prepared sign-off: this is the moment it reaches people's screens.
 * Returns { ok, …createAsk result } or { ok:false, status, error } with nothing asked.
 */
async function sendPrepared(db, id, by) {
  const s = S();
  const { rows } = await db.query(`SELECT * FROM ${s}.sign_off_prepared WHERE id=$1`, [id]);
  const row = rows[0];
  if (!row || row.cancelled_at) return { ok: false, status: 404, error: 'Not found' };
  if (row.sent_at) return { ok: false, status: 409, error: 'This has already been sent.' };
  if (row.subject_kind === 'policy') {
    const { rows: p } = await db.query(`SELECT is_active FROM ${s}.policies WHERE id=$1`, [row.subject_id]);
    if (!p.length) return { ok: false, status: 404, error: 'The policy no longer exists.' };
    if (!p[0].is_active) return { ok: false, status: 409, error: 'The policy is still a draft. Approve the wording first.' };
  }
  // Claim it first, so two presses cannot both send.
  const { rows: claim } = await db.query(
    `UPDATE ${s}.sign_off_prepared SET sent_at = now(), sent_by = $2 WHERE id=$1 AND sent_at IS NULL AND cancelled_at IS NULL RETURNING id`, [id, by || null]);
  if (!claim.length) return { ok: false, status: 409, error: 'This has already been sent.' };
  const release = () => db.query(`UPDATE ${s}.sign_off_prepared SET sent_at = NULL, sent_by = NULL WHERE id=$1`, [id]).catch(() => {});
  try {
    const { rows: d } = await db.query(
      `SELECT to_char(((now() AT TIME ZONE '${TZ}')::date + $1::int), 'YYYY-MM-DD') AS due`, [row.due_days]);
    const out = await SO.createAsk(db, { kind: row.subject_kind, subject_id: row.subject_id, requirement: row.requirement,
      due_date: d[0].due, audience: row.audience, requested_by: by });
    if (!out.ok) { await release(); return out; }
    await db.query(`UPDATE ${s}.sign_off_prepared SET sent_batch_key = $2, sent_asked = $3 WHERE id=$1`, [id, out.batch_key, out.asked]);
    return out;
  } catch (e) { await release(); throw e; }
}

async function cancelPrepared(db, id, by) {
  const { rows } = await db.query(
    `UPDATE ${S()}.sign_off_prepared SET cancelled_at = now(), cancelled_by = $2 WHERE id=$1 AND sent_at IS NULL AND cancelled_at IS NULL RETURNING id`,
    [id, by || null]);
  return rows.length ? { ok: true } : { ok: false, status: 409, error: 'This has already been sent or removed.' };
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. THE REMINDER RULE
// ═══════════════════════════════════════════════════════════════════════════

async function getReminderConfig(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM ${S()}.settings WHERE key=$1`, [REMINDER_KEY]);
    const v = parseJson(rows[0] && rows[0].value, {}) || {};
    const n = (x, fb) => (Number.isInteger(Number(x)) && Number(x) >= 1 && Number(x) <= 60 ? Number(x) : fb);
    return { enabled: v.enabled === true, after_days: n(v.after_days, REMINDER_DEFAULTS.after_days),
      repeat_days: n(v.repeat_days, REMINDER_DEFAULTS.repeat_days), by: v.by || null, at: v.at || null };
  } catch (_) { return Object.assign({}, REMINDER_DEFAULTS); }
}

async function setReminderConfig(db, patch, staffId) {
  const cur = await getReminderConfig(db);
  const next = { enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
    after_days: cur.after_days, repeat_days: cur.repeat_days, by: staffId || null, at: new Date().toISOString() };
  await db.query(
    `INSERT INTO ${S()}.settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now())
     ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=now()`,
    [REMINDER_KEY, JSON.stringify(next), staffId || null]);
  return getReminderConfig(db);
}

/** Who the rule would remind today: [{ staff_id, count, overdue }]. Ids and counts only. */
async function reminderCandidates(db, cfg) {
  const s = S();
  const { d: today } = await londonToday(db);
  const owed = await outstanding(db, today);
  const { rows: active } = await db.query(
    `SELECT id FROM ${s}.staff WHERE is_active = true AND COALESCE(terminated,false) = false AND role NOT IN ('accountant','it_support')`);
  const ok = new Set(active.map(r => r.id));
  const { rows: recent } = await db.query(
    `SELECT DISTINCT recipient_id FROM ${s}.notifications
      WHERE category = $1 AND recipient_type = 'staff' AND created_at > now() - ($2::int * interval '1 day')`,
    [REMINDER_CATEGORY, cfg.repeat_days]);
  const told = new Set(recent.map(r => r.recipient_id));
  const out = [];
  let waiting = 0, recently = 0;
  for (const [sid, items] of owed) {
    if (!ok.has(sid)) continue;
    const late = items.filter(i => (i.days_waiting || 0) >= cfg.after_days);
    if (!late.length) continue;
    waiting++;
    if (told.has(sid)) { recently++; continue; }
    out.push({ staff_id: sid, count: late.length, overdue: late.filter(i => i.overdue).length });
  }
  return { today, candidates: out, people_waiting: waiting, reminded_recently: recently };
}

let _lastSweep = 0;
/**
 * The sweep. Called by the notification poller every 30 s; does its work at most once an hour,
 * Monday to Friday 08:00–18:00 London, and only when a manager has switched the rule on.
 * opts (tests only): { force, ignoreClock, onlyStaffIds, allowPushInDev }.
 * One bell row per person per repeat_days. The words carry a count and nothing else: no document
 * title (a typed notice's title could name somebody), so the row is safe on Seed and on a lock screen.
 */
async function runReminders(db, opts = {}) {
  const cfg = await getReminderConfig(db);
  if (!cfg.enabled && !opts.force) return { skipped: 'off' };
  let isDev = true;
  try { isDev = require('./notifications').isDevEnvironment(); } catch (_) { isDev = true; }
  // A dev database holds copies of real staff. The sweep never runs there by itself, even switched on;
  // the test suite calls it with force and a list of synthetic staff ids.
  if (isDev && !opts.force) return { skipped: 'dev' };
  if (!opts.ignoreClock) {
    if (Date.now() - _lastSweep < 3600 * 1000) return { skipped: 'throttle' };
    const now = await londonToday(db);
    if (now.dow > 5 || now.hour < 8 || now.hour >= 18) return { skipped: 'out_of_hours' };
    _lastSweep = Date.now();
  }
  const s = S();
  const found = await reminderCandidates(db, cfg);
  const only = Array.isArray(opts.onlyStaffIds) ? new Set(opts.onlyStaffIds) : null;
  let reminded = 0, pushed = 0;
  for (const c of found.candidates) {
    if (only && !only.has(c.staff_id)) continue;
    const title = c.count === 1 ? 'You have a document to read and sign' : `You have ${c.count} documents to read and sign`;
    const body = (c.count === 1 ? 'It has' : 'They have') + ` been waiting more than ${cfg.after_days} days. `
      + 'Open Policies in Wren to read and sign. It takes a few minutes.';
    const { rows } = await db.query(
      `INSERT INTO ${s}.notifications (recipient_type, recipient_id, category, title, body, link, related_table, priority)
       VALUES ('staff', $1, $2, $3, $4, '/policies.html', 'document_signatures', $5) RETURNING id`,
      [c.staff_id, REMINDER_CATEGORY, title, body, c.overdue ? 'high' : 'normal']);
    reminded++;
    // The push goes to the person's own subscribed phone or tablet, through Wren's own web-push queue.
    // A dev database never pushes: its subscriptions are copies of real phones.
    if (!isDev || opts.allowPushInDev) {
      const { rows: sub } = await db.query(`SELECT 1 FROM ${s}.push_subscriptions WHERE staff_id=$1 LIMIT 1`, [c.staff_id]);
      if (sub.length) {
        await db.query(
          `INSERT INTO ${s}.notification_deliveries (notification_id, recipient_id, channel, status, attempted_at)
           VALUES ($1,$2,'webpush','queued',now())`, [rows[0].id, c.staff_id]);
        pushed++;
      }
    }
  }
  return { reminded, pushed, people_waiting: found.people_waiting, reminded_recently: found.reminded_recently };
}

module.exports = {
  REMINDER_KEY, REMINDER_CATEGORY, REMINDER_DEFAULTS, WINDOW_WEEKS,
  outstanding, deepDiveFrame, people,
  listPrepared, sendPrepared, cancelPrepared,
  getReminderConfig, setReminderConfig, reminderCandidates, runReminders,
};
