'use strict';
const { hasRole } = require('../middleware/auth'); // one role rule: ROLE_SATISFIES in src/middleware/auth.js

const LAYERS = ['nursery', 'parents', 'managers'];

// Category → the colour token the UI uses. Tokens only: no hex anywhere.
const CATEGORIES = {
  // nursery
  staff_meeting: { layer: 'nursery', label: 'Staff meeting', token: '--c-blue', icon: '🧑‍🏫' },
  visit:         { layer: 'nursery', label: 'Visit',          token: '--c-blue', icon: '🚪' },
  appointment:   { layer: 'nursery', label: 'Appointment',    token: '--c-blue', icon: '📎' },
  inspection:    { layer: 'nursery', label: 'Inspection',     token: '--c-red',  icon: '📋' },
  supplier:      { layer: 'nursery', label: 'Supplier visit', token: '--c-blue', icon: '📦' },
  training:      { layer: 'nursery', label: 'Training',       token: '--c-blue', icon: '🎓' },
  birthday:      { layer: 'nursery', label: 'Birthday',       token: '--c-purple', icon: '🎂' },
  viewing:       { layer: 'nursery', label: 'Viewing',        token: '--c-blue', icon: '👋' },
  trip:          { layer: 'nursery', label: 'Trip',           token: '--c-green', icon: '🚌' },
  away:          { layer: 'nursery', label: 'Away',           token: '--c-orange', icon: '👤' },
  home_visit:    { layer: 'nursery', label: 'Home visit',     token: '--c-purple', icon: '🏠' },
  settling_in:   { layer: 'nursery', label: 'Settling-in session', token: '--c-purple', icon: '🌱' },
  // parents
  term:          { layer: 'parents', label: 'Term dates',     token: '--c-green', icon: '📅' },
  half_term:     { layer: 'parents', label: 'Half term',      token: '--c-orange', icon: '🏖️' },
  closure:       { layer: 'parents', label: 'Closure',        token: '--c-red',    icon: '🚫' },
  inset:         { layer: 'parents', label: 'Inset day',      token: '--c-orange', icon: '🧰' },
  stay_and_play: { layer: 'parents', label: 'Stay and play',  token: '--c-green',  icon: '🧸' },
  event:         { layer: 'parents', label: 'Event',          token: '--c-green',  icon: '🎉' },
  planning:      { layer: 'parents', label: 'Planning',       token: '--c-purple', icon: '🎨' },
  // managers
  manager:       { layer: 'managers', label: 'Managers',      token: '--c-purple', icon: '🔒' },
};

// Which categories a layer offers when you create something.
function categoriesFor(layer) {
  return Object.entries(CATEGORIES)
    .filter(([, v]) => v.layer === layer)
    .filter(([k]) => !['term', 'half_term', 'birthday', 'trip', 'planning', 'viewing', 'away', 'home_visit', 'settling_in'].includes(k)) // derived, not created here
    .map(([k, v]) => ({ key: k, label: v.label, icon: v.icon, token: v.token }));
}

const MGR_ROLES = ['manager', 'deputy_manager', 'admin', 'headteacher'];

/** managersHubIds(db) — the three. Setting first, else every ACTIVE role='manager'. */
async function managersHubIds(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key='managers_hub_staff_ids'`);
    if (rows.length && rows[0].value) {
      const ids = JSON.parse(rows[0].value);
      if (Array.isArray(ids) && ids.length) return ids.map(Number).filter(Number.isInteger);
    }
  } catch (_) { /* unset or not valid JSON — fall through to the role */ }
  try {
    const { rows } = await db.query(`SELECT id FROM staff WHERE is_active = true AND role = 'manager' ORDER BY id`);
    return rows.map(r => r.id);
  } catch (_) { return [1]; }
}

async function inManagersHub(db, user) {
  if (!user || !user.id) return false;
  const ids = await managersHubIds(db);
  return ids.includes(Number(user.id));
}

function canEditNursery(user) {
  return !!user && hasRole(user, MGR_ROLES);
}
function canEditParents(user) {
  return !!user && (hasRole(user, MGR_ROLES) || user.role === 'room_leader');
}

/** The layers where this person still sees an event that was taken off the calendar: the ones they can put it back on. */
const draftLayers = (user) => [...(canEditNursery(user) ? ['nursery', 'managers'] : []), ...(canEditParents(user) ? ['parents'] : [])];

/** Which layers this viewer may read at all. */
async function readableLayers(db, user, portal) {
  if (portal === 'parents' || (user && user.role === 'parent')) return ['parents'];
  const out = ['nursery', 'parents'];
  if (await inManagersHub(db, user)) out.push('managers');
  return out;
}

const ymd = (d) => {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

function mondayOf(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

function weeksBetween(from, to) {
  const out = [];
  let w = mondayOf(from);
  const end = new Date(to + 'T00:00:00Z');
  for (let i = 0; i < 60; i++) {
    const d = new Date(w + 'T00:00:00Z');
    if (d > end) break;
    out.push(w);
    d.setUTCDate(d.getUTCDate() + 7);
    w = d.toISOString().slice(0, 10);
  }
  return out;
}

/**
 * A booked viewing is about another family: its row holds the child's and the parent's
 * names. The calendar goes to phones and calendar feeds, so it says "Viewing" and the
 * time only; the names stay on the Viewings page. It is never for parents.
 */
const VIEWING_SOURCES = ['viewings', 'waiting_list'];
const isViewing = (r) => VIEWING_SOURCES.includes(r.source_table);

/**
 * The layer a row really belongs to. Rows marked audience 'staff' were being filed on the
 * parents layer by its column default (viewings, Ealing courses), so 'staff' wins here,
 * whatever the column says.
 */
const LAYER_SQL = `CASE WHEN COALESCE(to_jsonb(e)->>'layer', 'parents') = 'parents' AND lower(COALESCE(e.audience, 'all')) = 'staff'
                        THEN 'nursery' ELSE COALESCE(to_jsonb(e)->>'layer', 'parents') END`;

/** The same answer as LAYER_SQL for a row already read. */
const shownLayer = (r) => ((r.layer || 'parents') === 'parents' && String(r.audience || 'all').toLowerCase() === 'staff' ? 'nursery' : r.layer || 'parents');

/**
 * ONE rule for which events a family sees. Every page, list, reply and phone file that shows events to a family uses it:
 * published, on the parents' layer, never a viewing, and for everybody or for a room one of their children is in.
 * `e` is the table's alias; `rooms` the placeholder of a text[] from familyRooms(). Read through to_jsonb where a school
 * edition's older table may not have the column.
 */
const familyEventSql = (e, rooms) => `(${e}.is_published = true
  AND COALESCE(to_jsonb(${e})->>'layer', 'parents') = 'parents'
  AND COALESCE(to_jsonb(${e})->>'source_table', '') NOT IN ('viewings', 'waiting_list')
  AND (lower(COALESCE(NULLIF(${e}.audience, ''), 'all')) IN ('all', 'parents') OR ${e}.audience = ANY(${rooms}::text[])))`;

/** A child who is here, or has a place and has not started yet. Not one who has left. */
const stillOursSql = (c) => `(COALESCE(to_jsonb(${c})->>'enrolment_status', '') <> 'left'
  AND COALESCE((to_jsonb(${c})->>'leave_date')::date >= CURRENT_DATE, true)
  AND (${c}.is_active = true OR COALESCE((to_jsonb(${c})->>'start_date')::date >= CURRENT_DATE, false)))`;

/** The rooms these children are in today, as the text a room event carries. A child who has left opens no room. */
async function familyRooms(db, childIds) {
  const ids = (childIds || []).map(Number).filter(Number.isInteger);
  if (!ids.length) return [];
  try {
    const { rows } = await db.query(
      `SELECT DISTINCT c.room_id::text AS room FROM children c WHERE c.id = ANY($1::int[]) AND c.room_id IS NOT NULL AND ${stillOursSql('c')}`, [ids]);
    return rows.map(r => r.room);
  } catch (e) { if (e.code === '42703') return []; throw e; }   // a school edition without rooms: whole-setting events only
}

async function viewingRule(db, row) {
  if (!isViewing(row)) return null;
  if (row.source_table !== 'viewings') return 'move';
  const { rows } = await db.query('SELECT 1 FROM viewings WHERE event_id = $1 OR id = $2 LIMIT 1', [row.id, row.source_id]);
  return rows.length ? 'page' : 'move';
}
const VIEWING_MOVES = ['event_date', 'end_date', 'start_time', 'end_time', 'all_day', 'location', 'is_published'];
const VIEWING_PAGE = { error: 'This viewing is changed on the Viewings page, so the family’s details stay with it.', edit_href: '/admin/viewings' };

/** events rows → calendar items */
function eventItem(r) {
  const viewing = isViewing(r);
  const cat = viewing ? 'viewing' : r.category || (r.source_table === 'ealing_cpd_sessions' ? 'training' : null) || (r.layer === 'managers' ? 'manager' : r.layer === 'nursery' ? 'appointment' : 'event');
  const meta = CATEGORIES[cat] || CATEGORIES.event;
  return {
    key: 'event:' + r.id,
    source: 'events',
    id: r.id,
    layer: r.layer,
    category: cat,
    category_label: meta.label,
    icon: meta.icon,
    token: meta.token,
    title: viewing ? 'Viewing' : r.title,
    description: viewing ? null : r.description || null,
    date: ymd(r.event_date),
    end_date: ymd(r.end_date) || null,
    start_time: r.start_time || null,
    end_time: r.end_time || null,
    all_day: !!r.all_day || (!r.start_time && !r.end_time),
    location: r.location || null,
    audience: r.audience || null,
    room_name: r.room_name || null,
    rsvp_required: !!r.rsvp_required,
    capacity: r.capacity == null ? null : Number(r.capacity),
    is_published: r.is_published !== false,
    staff_ids: Array.isArray(r.staff_ids) ? r.staff_ids : null,
    editable: r.source_table !== 'viewings',
    ...(r.source_table === 'viewings' ? { edit_href: '/admin/viewings' } : {}),
    ...(r.source_table === 'waiting_list' ? { move_only: true } : {}),   // its day, time and place, not its words
    message_count: r.message_count == null ? undefined : Number(r.message_count),
  };
}

/**
 * collect(db, opts) — the unified item list.
 * opts: { from, to, layers[], portal, user, includePlanning (default true), roomId, publicView,
 *         rooms[] (publicView: the family's own rooms, from familyRooms), everyRoom (publicView for staff: all of them) }
 */
async function collect(db, opts = {}) {
  const from = ymd(opts.from) || ymd(new Date());
  const to   = ymd(opts.to)   || from;
  const allowed = await readableLayers(db, opts.user, opts.portal);
  const want = (Array.isArray(opts.layers) && opts.layers.length ? opts.layers : allowed)
    .filter(l => allowed.includes(l));
  // publicView forces the parent-facing rules on (published rows only, published
  // term plans only) even when the caller could read more — the parents iCal feed
  // and the parents-portal API both set it, so neither can leak a draft.
  const forParent = opts.publicView === true
    || (want.length === 1 && want[0] === 'parents' && allowed.length === 1);
  const items = [];

  // ── ladn.events, by layer ──────────────────────────────────────────────────
  if (want.length) {
    const params = [want, from, to];
    let pubClause;
    if (forParent && !opts.everyRoom) {   // no rooms handed over = whole-nursery events only
      params.push((opts.rooms || []).map(String)); pubClause = `AND ${familyEventSql('e', '$4')}`;
    } else if (forParent) pubClause = `AND e.is_published = true AND lower(COALESCE(e.audience, 'all')) <> 'staff'`;
    else {
      // Taken off the calendar: still there for whoever may put it back, for nobody else, and never on a phone link.
      params.push(opts.portal === 'feed' ? [] : [...draftLayers(opts.user), ...(want.includes('managers') ? ['managers'] : [])]);
      pubClause = `AND (e.is_published IS NOT FALSE OR ${LAYER_SQL} = ANY($4::text[]))`;
    }
    const { rows } = await db.query(`
      SELECT e.*, ${LAYER_SQL} AS shown_layer, r.name AS room_name,
             (SELECT count(*) FROM manager_hub_messages m
               WHERE m.event_id = e.id AND m.deleted_at IS NULL)::int AS message_count
        FROM events e
        LEFT JOIN rooms r ON r.id::text = e.audience
       WHERE ${LAYER_SQL} = ANY($1::text[])
         AND COALESCE(e.end_date, e.event_date) >= $2::date
         AND e.event_date <= $3::date
         ${pubClause}
       ORDER BY e.event_date, e.start_time NULLS FIRST, e.id`, params);
    for (const r of rows) {
      if (forParent && isViewing(r)) continue;
      r.layer = r.shown_layer;
      const it = eventItem(r);
      // A parent-facing answer carries nothing internal. staff_ids is WHO IS
      // EXPECTED TO BE THERE (b184) — a staff roster for the event — and the
      // sandbox probe caught it reaching the parents payload. Dropped here, with
      // the other staff-side fields, rather than per caller, so every parent
      // surface (the portal API and the iCal feed) gets the same answer.
      if (forParent) { delete it.staff_ids; delete it.audience; delete it.message_count; delete it.editable; }
      items.push(it);
    }
  }

  // ── Term and half-term dates: ladn.school_terms (parents layer) ────────────
  if (want.includes('parents')) {
    try {
      const { rows } = await db.query(
        `SELECT id, name, start_date, end_date FROM school_terms
          WHERE end_date >= $1::date AND start_date <= $2::date ORDER BY start_date`, [from, to]);
      for (const t of rows) {
        items.push({
          key: 'term:' + t.id, source: 'school_terms', id: t.id, layer: 'parents',
          category: 'term', category_label: 'Term dates', icon: CATEGORIES.term.icon, token: CATEGORIES.term.token,
          title: t.name, description: null,
          date: ymd(t.start_date), end_date: ymd(t.end_date),
          all_day: true, span: true, editable: false,
          edit_href: '/admin/events-calendar/term-dates',
        });
      }
    } catch (e) { if (e.code !== '42P01') throw e; }
  }

  // ── Trips: ladn.outings (nursery layer; destination only, never a child) ───
  if (want.includes('nursery')) {
    try {
      const { rows } = await db.query(
        `SELECT o.id, o.date, o.destination, o.outing_type, o.departure_time, o.return_time,
                r.name AS room_name
           FROM outings o LEFT JOIN rooms r ON r.id = o.room_id
          WHERE o.date BETWEEN $1::date AND $2::date ORDER BY o.date`, [from, to]);
      for (const o of rows) {
        items.push({
          key: 'outing:' + o.id, source: 'outings', id: o.id, layer: 'nursery',
          category: 'trip', category_label: 'Trip', icon: CATEGORIES.trip.icon, token: CATEGORIES.trip.token,
          title: 'Trip: ' + o.destination,
          description: o.outing_type || null,
          date: ymd(o.date), end_date: null,
          start_time: o.departure_time ? String(o.departure_time).slice(0, 5) : null,
          end_time: o.return_time ? String(o.return_time).slice(0, 5) : null,
          all_day: !o.departure_time,
          room_name: o.room_name || null,
          editable: false, edit_href: '/admin/curriculum/trips',
        });
      }
    } catch (e) { if (e.code !== '42P01') throw e; }
  }

  // ── Staff birthdays, OPT IN (nursery layer). Day and month only, never a year ──
  if (want.includes('nursery')) {
    try {
      const { rows } = await db.query(
        `SELECT id, first_name, preferred_name, date_of_birth FROM staff
          WHERE is_active = true AND birthday_on_calendar = true AND date_of_birth IS NOT NULL`);
      const y0 = Number(from.slice(0, 4)), y1 = Number(to.slice(0, 4));
      for (const s of rows) {
        const dob = ymd(s.date_of_birth);
        for (let y = y0; y <= y1; y++) {
          const d = y + dob.slice(4);
          if (d < from || d > to) continue;
          items.push({
            key: `birthday:${s.id}:${y}`, source: 'staff', id: s.id, layer: 'nursery',
            category: 'birthday', category_label: 'Birthday',
            icon: CATEGORIES.birthday.icon, token: CATEGORIES.birthday.token,
            title: `${s.preferred_name || s.first_name}’s birthday`,
            description: null, date: d, end_date: null, all_day: true,
            editable: false, edit_href: '/admin/staff/list',
          });
        }
      }
    } catch (e) { if (e.code !== '42P01' && e.code !== '42703') throw e; }
  }

  // ── For signed-in staff only: who is away, home visits, settling-in. Not on a phone link ──
  if (want.includes('nursery') && !forParent && opts.portal !== 'feed') {
    items.push(...await awayDays(db, from, to));
    items.push(...await firstVisits(db, from, to, opts.user));
  }

  // ── The weekly planning overlay (parents layer) ────────────────────────────
  if (want.includes('parents') && opts.includePlanning !== false) {
    items.push(...await planningOverlay(db, from, to, { parentsOnly: forParent, roomId: opts.roomId }));
  }

  const last = (i) => (i.category === 'away' ? 1 : 0);   // under the day's events, so it never pushes one out of a full square
  items.sort((a, b) => (a.date === b.date
    ? last(a) - last(b) || String(a.start_time || '').localeCompare(String(b.start_time || '')) || a.key.localeCompare(b.key)
    : a.date.localeCompare(b.date)));
  return items;
}

const quiet = async (p) => { try { return (await p).rows; } catch (e) { if (e.code === '42P01' || e.code === '42703') return []; throw e; } };

/**
 * Who is away, one line a day: "Away: the deputy, a practitioner (afternoon)". The same absences the rota uses (rota-absence-sync), and
 * only the fact: no kind of leave, no reason, no note, for managers too. Days the nursery is shut are left out.
 */
async function awayDays(db, from, to) {
  const span = (new Date(to + 'T00:00:00Z') - new Date(from + 'T00:00:00Z')) / 864e5;
  if (!(span >= 0)) return [];
  if (span > 400) to = new Date(Date.parse(from + 'T00:00:00Z') + 400 * 864e5).toISOString().slice(0, 10);
  let byStaff;
  try { byStaff = await require('./rota-absence-sync').absenceDaysInRange(db, from, to); }
  catch (e) { if (e.code === '42P01' || e.code === '42703') return []; throw e; }
  if (!byStaff.size) return [];
  const CLO = require('./closures'), shut = await CLO.loadClosures(db, from, to);
  const people = await quiet(db.query(
    `SELECT s.id, COALESCE(NULLIF(trim(s.preferred_name), ''), s.first_name) AS name, left(s.last_name, 1) AS initial
       FROM staff s WHERE s.id = ANY($1::int[]) AND s.is_active = true AND COALESCE((to_jsonb(s)->>'is_demo')::boolean, false) = false
      ORDER BY 2, s.id`, [[...byStaff.keys()]]));
  const same = {}; for (const p of people) same[p.name] = (same[p.name] || 0) + 1;
  const days = new Map();
  for (const p of people) for (const [date, d] of byStaff.get(p.id)) {
    if (CLO.isClosedOn(shut, date)) continue;
    const halves = [...new Set((d.parts || []).map(x => (x.half ? (/^(first|am|morning)/i.test(x.half) ? 'morning' : 'afternoon') : 'day')))];
    const part = halves.length === 1 && halves[0] !== 'day' ? ` (${halves[0]})` : '';
    if (!days.has(date)) days.set(date, []);
    days.get(date).push(p.name + (same[p.name] > 1 && p.initial ? ' ' + p.initial : '') + part);
  }
  return [...days].map(([date, names]) => ({
    key: 'away:' + date, source: 'away', id: null, layer: 'nursery',
    category: 'away', category_label: CATEGORIES.away.label, icon: CATEGORIES.away.icon, token: CATEGORIES.away.token,
    title: 'Away: ' + names.join(', '), description: null, date, end_date: null, all_day: true, editable: false,
  }));
}

/**
 * Home visits and settling-in sessions. Every member of staff sees that there is one and when. The child's first name is
 * there for those who need it: managers and deputies, the child's own room, and whoever is making the visit. Never a
 * surname, an address or a note.
 */
async function firstVisits(db, from, to, user) {
  const named = (roomId, staffId) => hasRole(user, MGR_ROLES)
    || (roomId != null && user && user.room_id != null && Number(user.room_id) === Number(roomId))
    || (staffId != null && user && Number(user.id) === Number(staffId));
  const item = (key, cat, r, extra) => ({
    key, source: cat, id: r.id, layer: 'nursery', category: cat, category_label: CATEGORIES[cat].label,
    icon: CATEGORIES[cat].icon, token: CATEGORIES[cat].token,
    title: named(r.room_id, r.staff_id) && r.first_name ? `${cat === 'home_visit' ? 'Home visit' : 'Settling in'}: ${r.first_name}` : CATEGORIES[cat].label,
    description: null, end_date: null, room_name: r.room_name || null, editable: false, ...extra,
  });
  const hm = (t) => (/^\d{2}:\d{2}/.test(String(t || '')) ? String(t).slice(0, 5) : null);
  const out = [];
  for (const v of await quiet(db.query(
    `SELECT hv.id, hv.scheduled_date, hv.scheduled_time::text AS at, hv.staff_id, c.first_name, c.room_id, r.name AS room_name,
            COALESCE(NULLIF(trim(s.preferred_name), ''), s.first_name) AS visitor
       FROM home_visits hv JOIN children c ON c.id = hv.child_id
       LEFT JOIN rooms r ON r.id = c.room_id LEFT JOIN staff s ON s.id = hv.staff_id
      WHERE hv.status IN ('booked', 'completed') AND hv.scheduled_date BETWEEN $1::date AND $2::date AND ${stillOursSql('c')}`, [from, to]))) {
    out.push(item('home:' + v.id, 'home_visit', v, { date: ymd(v.scheduled_date), start_time: hm(v.at), end_time: null, all_day: !hm(v.at),
      description: v.visitor ? 'With ' + v.visitor : null }));
  }
  for (const p of await quiet(db.query(
    `SELECT sp.id, x.n, x.s->>'date' AS day, x.s->>'start' AS st, x.s->>'end' AS en, NULL::int AS staff_id, c.first_name, c.room_id, r.name AS room_name
       FROM settling_in_plans sp JOIN children c ON c.id = sp.child_id LEFT JOIN rooms r ON r.id = c.room_id
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sp.sessions) = 'array' THEN sp.sessions ELSE '[]'::jsonb END) WITH ORDINALITY AS x(s, n)
      WHERE COALESCE(sp.is_active, true) AND x.s->>'date' BETWEEN $1 AND $2 AND ${stillOursSql('c')}`, [from, to]))) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(p.day)) continue;
    out.push(item(`settling:${p.id}:${p.n}`, 'settling_in', p, { date: p.day, start_time: hm(p.st), end_time: hm(p.en), all_day: !hm(p.st) }));
  }
  return out;
}

const DAY_INDEX = { monday: 0, tuesday: 1, wednesday: 2, thursday: 3, friday: 4 };

/**
 * planningOverlay — per day, the activities and resources, and the theme of the week.
 * Rendered FROM weekly_plans (and published ladn.termly_plan_days), never copied.
 * No child name, no child id and no staff name is ever put on an overlay item.
 */
async function planningOverlay(db, from, to, opts = {}) {
  const out = [];
  const weeks = weeksBetween(from, to);
  if (!weeks.length) return out;
  const roomFilter = opts.roomId ? ' AND room_id = $2::int' : '';
  const params = opts.roomId ? [weeks, Number(opts.roomId)] : [weeks];
  let rows = [];
  try {
    ({ rows } = await db.query(
      `SELECT wp.room_id, wp.week_commencing, wp.theme, wp.day, wp.activity_title, wp.activity_type,
              wp.resources, wp.eyfs_areas, r.name AS room_name
         FROM weekly_plans wp LEFT JOIN rooms r ON r.id = wp.room_id
        WHERE wp.week_commencing = ANY($1::date[])${roomFilter}
        ORDER BY wp.week_commencing, wp.room_id, wp.id`, params));
  } catch (e) { if (e.code !== '42P01') throw e; return out; }

  // Published termly plan days, which is where a room that uses the termly planner keeps its days.
  let tpd = [];
  try {
    ({ rows: tpd } = await db.query(
      `SELECT w.room_id, w.week_commencing, d.weekday, d.title, d.category_slug, r.name AS room_name,
              p.status, p.theme
         FROM termly_plan_weeks w
         JOIN term_plans p ON p.id = w.plan_id
         JOIN termly_plan_days d ON d.plan_id = w.plan_id AND d.week_no = w.week_no AND d.room_id = w.room_id
         LEFT JOIN rooms r ON r.id = w.room_id
        WHERE w.week_commencing = ANY($1::date[])${opts.roomId ? ' AND w.room_id = $2::int' : ''}
        ORDER BY w.week_commencing, w.room_id, d.weekday`, params));
  } catch (e) { if (e.code !== '42P01' && e.code !== '42703') { /* shape differs on demos */ } }

  const dayDate = (week, day) => {
    const i = DAY_INDEX[String(day || '').toLowerCase()];
    if (i == null) return null;
    const d = new Date(ymd(week) + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + i);
    return d.toISOString().slice(0, 10);
  };

  // group by (room, date) so a day is ONE calendar chip listing its activities
  const buckets = new Map();
  const put = (roomId, roomName, week, date, theme, activity, resources) => {
    if (!date || date < from || date > to) return;
    const k = `${roomId || 0}|${date}`;
    if (!buckets.has(k)) buckets.set(k, { roomId, roomName, week: ymd(week), date, theme: theme || null, activities: [], resources: [] });
    const b = buckets.get(k);
    if (!b.theme && theme) b.theme = theme;
    if (activity) b.activities.push(activity);
    if (resources) b.resources.push(resources);
  };

  for (const r of rows) put(r.room_id, r.room_name, r.week_commencing, dayDate(r.week_commencing, r.day), r.theme, r.activity_title, r.resources);
  for (const d of tpd) {
    if (opts.parentsOnly && d.status !== 'published') continue;   // b290 — drafts stop here
    put(d.room_id, d.room_name, d.week_commencing, dayDate(d.week_commencing, ['monday','tuesday','wednesday','thursday','friday'][(d.weekday || 1) - 1]), d.theme, d.title, null);
  }

  for (const b of buckets.values()) {
    const acts = [...new Set(b.activities)].filter(Boolean);
    const res  = [...new Set(b.resources)].filter(Boolean);
    out.push({
      key: `planning:${b.roomId || 0}:${b.date}`,
      source: 'weekly_plans', id: null, layer: 'parents',
      category: 'planning', category_label: 'Planning',
      icon: CATEGORIES.planning.icon, token: CATEGORIES.planning.token,
      title: b.theme ? `Theme: ${b.theme}` : 'Planned activities',
      theme: b.theme, activities: acts, resources: res,
      room_id: b.roomId, room_name: b.roomName || null,
      date: b.date, end_date: null, all_day: true, overlay: true, editable: false,
      week_commencing: b.week,
      edit_href: `/admin/curriculum/planning?room=${b.roomId || ''}&week=${b.week}`,
    });
  }
  return out;
}

module.exports = {
  LAYERS, CATEGORIES, MGR_ROLES, categoriesFor,
  managersHubIds, inManagersHub, readableLayers,
  canEditNursery, canEditParents, draftLayers, LAYER_SQL,
  familyEventSql, familyRooms, stillOursSql, shownLayer, viewingRule, VIEWING_MOVES, VIEWING_PAGE,
  collect, planningOverlay, eventItem, ymd, mondayOf, weeksBetween,
};
