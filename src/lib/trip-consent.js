'use strict';
const crypto = require('crypto');
const { getPool } = require('../db/pool');

const SETTING = 'trip_consent_to_families';
const NOT_SENT = 'Nothing was sent. Families cannot see trip requests in their app yet. Ask them on paper, by phone or in person, and record their answers on the trip.';
const STANDING = 'outings_local_walks';
const TRAVEL = { walking: 'We will walk', minibus: 'By minibus', coach: 'By coach', public_transport: 'By public transport' };
const METHODS = { app: 'in the app', paper: 'on paper', phone: 'by phone', in_person: 'in person' };
const LABELS = {
  yes: 'Yes', no: 'No', not_answered: 'Not answered', ask_again: 'Needs asking again',
  not_agreed: 'Not agreed, ask a manager', not_asked: 'Not asked yet',
};
const TIME_GRACE_MIN = 60;   // a trip that leaves or comes back more than an hour differently is a different question

class TripError extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra || {}; }
}
const refuse = (status, code, message, extra) => { throw new TripError(status, code, message, extra); };

// ── small things ──────────────────────────────────────────────────────────────
const canon = (v) => (Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'
    : JSON.stringify(v === undefined ? null : v));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const plain = (s) => String(s == null ? '' : s).toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const lowerEmail = (s) => String(s || '').trim().toLowerCase();
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const realDay = (s) => ISO_DAY.test(String(s || '')) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const londonToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const longDay = (iso) => new Date(iso + 'T00:00:00Z').toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const mins = (t) => (t ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)) : null);
const pounds = (v) => { const n = v == null || v === '' ? 0 : Number(v); return Number.isFinite(n) && n > 0 ? n.toFixed(2) : null; };
const text = (v, max) => { const s = String(v == null ? '' : v).replace(/\r\n/g, '\n').trim(); return s ? s.slice(0, max) : null; };
const listOf = (a) => (a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]);
const isManager = (u) => require('../middleware/auth').hasRole(u, ['manager', 'deputy_manager', 'admin']);
const NO_TRIP_LISTS = new Set(['parent', 'cook', 'chef', 'accountant', 'it_support', 'it_technician']);
const maySee = (u) => !!(u && u.role && !NO_TRIP_LISTS.has(u.role));

async function switchOn(db) {
  try { const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [SETTING]); return /^(on|true|1)$/i.test(String(rows[0] && rows[0].value || '').trim()); }
  catch (_) { return false; }
}
let _ready = false;
/** Has the migration been run for this setting? Until it has, trips work as they always did and consent says it is not set up. */
async function ready(db) {
  if (_ready) return true;
  const { rows } = await db.query(`SELECT to_regclass('permission_slip_answers') IS NOT NULL AS t`);
  return (_ready = !!rows[0].t);
}
async function needReady(db) { if (!(await ready(db))) refuse(501, 'not_set_up', 'Trip consent is not set up here yet. Nothing was sent or saved.'); }

async function inOneGo(db, fn) {
  const c = await db.connect();
  try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}

// ── reading ───────────────────────────────────────────────────────────────────
const TRIP_COLS = `o.id, to_char(o.date,'YYYY-MM-DD') AS date, to_char(o.departure_time,'HH24:MI') AS time_out, to_char(o.return_time,'HH24:MI') AS time_back,
  o.destination AS place, o.transport_method AS travel, COALESCE(o.child_ids,'{}') AS child_ids, COALESCE(o.staff_ids,'{}') AS staff_ids, o.room_id, o.outing_type,
  o.risk_assessment_completed, o.cancelled_at, o.created_by,
  now() >= ((o.date + COALESCE(o.departure_time,'00:00'::time)) AT TIME ZONE 'Europe/London') AS has_left,
  now() >= ((o.date + COALESCE(o.return_time,'23:59'::time)) AT TIME ZONE 'Europe/London') AS is_over`;
const SLIP_COLS = `s.id, s.outing_id, s.title, s.description AS words, s.what_to_bring, s.cost, to_char(s.deadline,'YYYY-MM-DD') AS answer_by, s.status, s.sent_at,
  s.ask_version, s.asked_facts, s.created_by`;

const wholeNumber = (v) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : null);
async function tripRow(db, id, lock) {
  const n = wholeNumber(id);
  if (!n) refuse(404, 'no_trip', 'That trip was not found.');
  const { rows } = await db.query(`SELECT ${TRIP_COLS} FROM outings o WHERE o.id = $1 ${lock || ''}`, [n]);
  if (!rows[0]) refuse(404, 'no_trip', 'That trip was not found.');
  return rows[0];
}
async function slipRow(db, tripId, lock) {
  const { rows } = await db.query(`SELECT ${SLIP_COLS} FROM permission_slips s WHERE s.outing_id = $1 ORDER BY s.id LIMIT 1 ${lock || ''}`, [tripId]);
  return rows[0] || null;
}

const factsOf = (trip, slip) => ({ date: trip.date, time_out: trip.time_out || null, time_back: trip.time_back || null, place: trip.place || null, travel: trip.travel || null, cost: pounds(slip && slip.cost) });
const timeMoved = (a, b) => ((a == null) !== (b == null)) || (a != null && Math.abs(mins(a) - mins(b)) > TIME_GRACE_MIN);
/** What is different enough that the family has to be asked again. [] = the same question. */
function bigChanges(was, now) {
  if (!was) return [];
  const out = [];
  if (was.date !== now.date) out.push('date');
  if (plain(was.place) !== plain(now.place)) out.push('place');
  if ((was.travel || '') !== (now.travel || '')) out.push('travel');
  if ((was.cost || null) !== (now.cost || null)) out.push('cost');
  if (timeMoved(was.time_out, now.time_out)) out.push('leaving time');
  if (timeMoved(was.time_back, now.time_back)) out.push('time back');
  return out;
}

/** Everything a family reads, in the words they read it. This is what is frozen beside the answer, and what Roost previews. */
function shownFor(trip, slip, child, standingNo) {
  const f = factsOf(trip, slip), name = child.first_name;
  const times = f.time_out && f.time_back ? `Leaving at ${f.time_out}, back at ${f.time_back}` : f.time_out ? `Leaving at ${f.time_out}` : null;
  const lines = [
    ['When', f.date ? longDay(f.date) : null],
    ['Times', times],
    ['Where', f.place],
    ['Getting there', f.travel ? TRAVEL[f.travel] || String(f.travel).replace(/_/g, ' ') : null],
    ['Please bring', (slip && slip.what_to_bring) || null],
    ['Cost', f.cost ? `£${f.cost} for each child. This is so you know: nothing is paid in the app.` : 'Nothing to pay'],
    ['Please answer by', slip && slip.answer_by ? longDay(slip.answer_by) : null],
  ].filter((l) => l[1]).map(([label, t]) => ({ label, text: t }));
  const notes = [
    `This is about this trip only. It does not change anything else you have agreed with us.`,
    `If we do not hear from you, we do not take it as a yes.`,
    `If two people who look after ${name} answer differently, we will talk to you both.`,
  ];
  if (standingNo) notes.unshift(`You have told us before that you would rather ${name} did not go on outings. If you say yes here, we will talk to you first.`);
  return { v: 1, title: `Trip to ${f.place || 'be decided'}`, child: name, lines, words: (slip && slip.words) || null, question: `Can ${name} go on this trip?`, notes, facts: f };
}
const seenOf = (shown) => sha(canon(shown));
/** What a family's page hands back with an answer: this request, this child, this time of asking, and exactly these words. */
const markOf = (slip, childId, shown) => sha([slip.id, childId, slip.ask_version, seenOf(shown)].join('.'));

/** One child, one trip. `rows` = this child's answers for this request, oldest first. */
function stateOf({ slip, now, asked, rows, standingNo }) {
  const last = new Map();
  for (const a of rows) { last.delete(a.answerer_key); last.set(a.answerer_key, a); }   // the latest word from each person
  const all = [...last.values()];
  const counts = (a) => a.ask_version === slip.ask_version && !bigChanges(a.facts, now).length;
  const cur = all.filter(counts), old = all.filter((a) => !counts(a));
  const out = (state, why) => ({ state, label: LABELS[state], why: why || null, current: cur, earlier: old });
  if (!slip) return out('not_asked');
  const wasAsked = !!(asked && asked.asked_version != null);
  if (!cur.length) {
    if (old.length) return out('ask_again', 'The details changed after they answered, so the earlier answer no longer counts.');
    if (!wasAsked) return out('not_asked');
    if (asked.asked_version !== slip.ask_version || bigChanges(slip.asked_facts, now).length) return out('ask_again', 'The details changed after they were asked.');
    return out('not_answered');
  }
  const yes = cur.filter((a) => a.answer === 'yes'), no = cur.filter((a) => a.answer === 'no');
  if (yes.length && no.length) return out('not_agreed', 'Two people have answered differently.');
  if (no.length) return out('no');
  if (old.some((a) => a.answer === 'no')) return out('not_agreed', 'One person said no before the details changed and has not answered since.');
  if (standingNo) return out('not_agreed', 'This is a yes, but the family has said no to outings in general. Sort that out with them first.');
  return out('yes');
}

/** Everything about the children on these trips, in a handful of queries. Map trip id -> { trip, slip, kids, states } */
async function load(db, trips) {
  const out = new Map(trips.map((t) => [t.id, { trip: t, slip: null, kids: [], states: new Map() }]));
  const ids = trips.map((t) => t.id), childIds = [...new Set(trips.flatMap((t) => t.child_ids))];
  if (!ids.length) return out;
  const { rows: slips } = await db.query(`SELECT ${SLIP_COLS} FROM permission_slips s WHERE s.outing_id = ANY($1::int[]) ORDER BY s.id DESC`, [ids]);
  for (const s of slips) out.get(s.outing_id).slip = s;
  const slipIds = slips.map((s) => s.id);
  // one after another: inside a transaction there is one connection
  const kids = await db.query(`SELECT c.id, COALESCE(NULLIF(c.preferred_name,''), c.first_name) AS first_name, c.last_name, c.room_id, r.name AS room FROM children c LEFT JOIN rooms r ON r.id = c.room_id WHERE c.id = ANY($1::int[])`, [childIds]);
  const asked = await db.query(`SELECT slip_id, child_id, asked_version, notified_at, reminded_at FROM permission_slip_responses WHERE slip_id = ANY($1::int[])`, [slipIds]);
  const answers = await db.query(`SELECT * FROM permission_slip_answers WHERE slip_id = ANY($1::int[]) ORDER BY id`, [slipIds]);
  const standing = await standingNoFor(db, childIds);
  const byId = new Map(kids.rows.map((k) => [k.id, k]));
  for (const x of out.values()) {
    const now = factsOf(x.trip, x.slip), sid = x.slip && x.slip.id;
    x.now = now;
    x.kids = x.trip.child_ids.map((id) => byId.get(id)).filter(Boolean)
      .sort((a, b) => (a.first_name + ' ' + a.last_name).localeCompare(b.first_name + ' ' + b.last_name));
    for (const k of x.kids) {
      const a = asked.rows.find((r) => r.slip_id === sid && r.child_id === k.id) || null;
      const st = stateOf({ slip: x.slip, now, asked: a, rows: answers.rows.filter((r) => r.slip_id === sid && r.child_id === k.id), standingNo: standing.has(k.id) });
      st.asked = a; st.standingNo = standing.has(k.id);
      x.states.set(k.id, st);
    }
  }
  return out;
}
/** Children whose record says no to outings in general. Only a plain "no" counts; nothing recorded is the usual yes from registration. */
async function standingNoFor(db, childIds) {
  if (!childIds.length) return new Set();
  const { rows } = await db.query(`SELECT child_id FROM child_consents WHERE child_id = ANY($1::int[]) AND consent_type = $2 AND granted = false`, [childIds, STANDING]);
  return new Set(rows.map((r) => r.child_id));
}
const countsOf = (x) => { const c = { yes: 0, no: 0, not_answered: 0, ask_again: 0, not_agreed: 0, not_asked: 0, total: x.kids.length }; for (const s of x.states.values()) c[s.state]++; return c; };

// ── who can be asked, and how many families that is ──────────────────────────────────────────────
async function appPeople(db, childIds) {
  const map = new Map(childIds.map((id) => [id, []]));
  if (!childIds.length) return map;
  const { rows } = await db.query(
    `SELECT DISTINCT pa.child_id, lower(trim(pa.email)) AS email FROM parent_portal_access pa JOIN children c ON c.id = pa.child_id
      WHERE pa.child_id = ANY($1::int[]) AND pa.is_active = true AND COALESCE(c.is_active, true) = true
        AND COALESCE(pa.access_level,'full') NOT IN ('enquiry','waitlist') AND COALESCE(trim(pa.email),'') <> ''`, [childIds]);
  for (const r of rows) map.get(r.child_id).push(r.email);
  return map;
}
/** Children who share a parent are one family. { reach: families with the app, children, without: [child ids nobody can reach in the app] } */
function familiesOf(childIds, people) {
  const groups = [];
  for (const id of childIds) {
    const mails = people.get(id) || [];
    if (!mails.length) continue;
    const hit = groups.filter((g) => mails.some((m) => g.has(m)));
    const merged = new Set(mails); for (const g of hit) { for (const m of g) merged.add(m); groups.splice(groups.indexOf(g), 1); }
    groups.push(merged);
  }
  return { reach: groups.length, children: childIds.filter((id) => (people.get(id) || []).length).length, without: childIds.filter((id) => !(people.get(id) || []).length) };
}

// ── telling a family ──────────────────────────────────────────────────────────
const NOTICE = {
  ask:    ['There is a trip to say yes or no to', 'Open Trips to read about it and answer.'],
  again:  ['A trip has changed, so we need a new answer', 'Open Trips to read the new details and answer again.'],
  remind: ['A trip is waiting for your answer', 'Open Trips to read about it and say yes or no.'],
  cancel: ['A trip is not going ahead', 'Open Trips to see which one.'],
};
// A test puts its own function here, or runs its copy with TRIP_CONSENT_NOTICES=stand-in (kept in memory, nothing sent). Nothing on a page can.
let _notify = null;
const standIn = [];
function __setNotify(fn) { _notify = fn || null; }
/** Fixed words, no child's name and no place: the bell can be read on a shared phone. One notice for each person where one will do. */
function tell(kind, slipId, childIds, people) {
  const send = _notify || (process.env.TRIP_CONSENT_NOTICES === 'stand-in' ? (...a) => { standIn.push(a); console.log('[trip-consent] stand-in notice', a[0], a[2], kind); }
    : require('../services/notification-dispatcher').notify);
  const told = new Set(); let n = 0;
  const order = [...childIds].sort((x, y) => (people.get(y) || []).length - (people.get(x) || []).length);   // the child with most people first, so a brother or sister adds nothing
  for (const id of order) {
    const mails = people.get(id) || [];
    if (!mails.length || mails.every((m) => told.has(m))) continue;
    mails.forEach((m) => told.add(m)); n++;
    try { send('trip_consent', 'parent', id, NOTICE[kind][0], NOTICE[kind][1], { priority: 'normal', link: '/welcome/trips', relatedTable: 'permission_slips', relatedId: slipId }); }
    catch (e) { console.error('[trip-consent] notice:', e.message); }
  }
  return n;
}

// ── the request ───────────────────────────────────────────────────────────────
/** The request keeps a copy of the trip's own details, so the older list and the calendar file agree with it. */
const COPY = `UPDATE permission_slips s SET title = left('Trip to ' || o.destination, 200), trip_date = o.date, departure_time = to_char(o.departure_time,'HH24:MI'), return_time = to_char(o.return_time,'HH24:MI'),
  destination = o.destination, transport = o.transport_method FROM outings o WHERE o.id = s.outing_id AND s.outing_id = $1`;

async function makeSlip(c, trip, user) {
  await c.query(`INSERT INTO permission_slips (outing_id, title, created_by, status, requires_medical_confirmation, requires_photo_consent)
    VALUES ($1, left('Trip to ' || $2, 200), $3, 'draft', false, false) ON CONFLICT DO NOTHING`, [trip.id, trip.place, user.id]);
  await c.query(COPY, [trip.id]);
  return slipRow(c, trip.id, 'FOR UPDATE');
}

/** What still has to be right before a family can be asked. Plain sentences for the person sending. */
function problemsOf(trip, slip) {
  const p = [], today = londonToday();
  if (trip.cancelled_at) p.push('This trip has been called off.');
  if (!trip.child_ids.length) p.push('Choose the children who are going.');
  if (!trip.date) p.push('Give the trip a date.');
  if (!trip.time_out || !trip.time_back) p.push('Give the time you leave and the time you are back.');
  else if (mins(trip.time_back) <= mins(trip.time_out)) p.push('The time back is before the time you leave.');
  if (!trip.travel) p.push('Say how you will get there.');
  if (trip.has_left && !trip.cancelled_at) p.push('The time this trip leaves has already passed.');
  if (!slip || !slip.answer_by) p.push('Give a date to answer by.');
  else if (slip.answer_by < today) p.push('The date to answer by has passed. Choose a later one.');
  else if (slip.answer_by > trip.date) p.push('The date to answer by is after the trip.');
  return p;
}

/** Manager: write or change the request's own words. Creates it the first time. Nothing is sent. */
async function prepare(db, tripId, body, user) {
  await needReady(db);
  const b = body || {};
  if (b.cost != null && b.cost !== '' && !(Number.isFinite(Number(b.cost)) && Number(b.cost) >= 0 && Number(b.cost) < 10000)) refuse(400, 'cost', 'The cost should be a number, for example 4.50. Leave it empty if there is nothing to pay.');
  if (b.answer_by && !realDay(b.answer_by)) refuse(400, 'answer_by', 'The date to answer by is not a real date.');
  const on = await switchOn(db);
  const after = await inOneGo(db, async (c) => {
    const trip = await tripRow(c, tripId, 'FOR UPDATE OF o');
    if (trip.cancelled_at) refuse(409, 'cancelled', 'This trip has been called off, so its request cannot be changed.');
    const slip = (await slipRow(c, trip.id, 'FOR UPDATE')) || (await makeSlip(c, trip, user));
    const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
    const next = { words: has('words') ? text(b.words, 2000) : slip.words, what_to_bring: has('what_to_bring') ? text(b.what_to_bring, 400) : slip.what_to_bring,
      cost: has('cost') ? pounds(b.cost) : slip.cost, answer_by: has('answer_by') ? b.answer_by || null : slip.answer_by };
    if (next.answer_by && trip.date && next.answer_by > trip.date) refuse(400, 'answer_by', 'The date to answer by is after the trip.');
    const again = await changeCheck(c, trip, trip, slip, Object.assign({}, slip, next), { on, askAgain: b.ask_again === true, user });
    await c.query(`UPDATE permission_slips SET description = $2, what_to_bring = $3, cost = $4, deadline = $5 WHERE id = $1`, [slip.id, next.words, next.what_to_bring, next.cost, next.answer_by]);
    await c.query(COPY, [trip.id]);
    return again ? askAll(c, trip.id) : null;
  });
  if (after) tell('again', after.slipId, after.childIds, after.people);
  return board(db, tripId, user);
}

/**
 * A change to a trip or its request, before it is saved. Returns true when every family has to be asked again now (the caller saves, then askAll()).
 * Refuses, writing nothing: a big change by somebody who is not a manager; a big change nobody has said yes to asking again for.
 */
async function changeCheck(c, tripWas, tripNext, slipWas, slipNext, { on, askAgain, user }) {
  if (!slipWas) return false;
  const was = factsOf(tripWas, slipWas), now = factsOf(tripNext, slipNext), changed = bigChanges(was, now);
  if (!changed.length) return false;
  const { rows } = await c.query(`SELECT (SELECT count(*) FROM permission_slip_answers WHERE slip_id = $1)::int AS answers, (SELECT count(*) FROM permission_slip_responses WHERE slip_id = $1 AND asked_version IS NOT NULL)::int AS asked`, [slipWas.id]);
  if (!rows[0].answers && !rows[0].asked) return false;                                                                   // nobody has been asked yet: change what you like
  if (!isManager(user)) refuse(403, 'manager_only', `Families have already been asked about this trip. Only a manager can change its ${listOf(changed)}.`);
  const next = await clockOf(c, now);
  if (next.has_left) refuse(409, 'has_left', tripWas.has_left ? `This trip has already left, so its ${listOf(changed)} stays as it was. Write what happened in the notes.` : 'The new date and time have already passed.');
  const sendNow = on && slipWas.status === 'sent' && !tripWas.cancelled_at;
  const people = await appPeople(c, tripNext.child_ids), fam = familiesOf(tripNext.child_ids, people);
  if (!askAgain) {
    refuse(409, 'ask_again', sendNow
      ? `You are changing the ${listOf(changed)}. The answers so far will no longer count, and ${fam.reach} ${fam.reach === 1 ? 'family' : 'families'} will be asked again now.`
      : `You are changing the ${listOf(changed)}. The answers so far will no longer count, so the families need asking again. Nothing is sent.`,
    { changed, families: fam.reach, children: fam.children, sends: sendNow });
  }
  return sendNow;
}
async function clockOf(c, f) {
  const { rows } = await c.query(`SELECT now() >= (($1::date + COALESCE($2::time,'00:00'::time)) AT TIME ZONE 'Europe/London') AS has_left`, [f.date, f.time_out]);
  return rows[0];
}

/** Ask every child on the trip (first time, or again). Inside a transaction; the caller tells the families after it has been kept. */
async function askAll(c, tripId, { first = false } = {}) {
  const trip = await tripRow(c, tripId), slip = await slipRow(c, tripId, 'FOR UPDATE');
  // a trip that moved can leave the "answer by" date behind: the day before the trip, or today if that has gone
  if (!first && slip.answer_by && (slip.answer_by < londonToday() || slip.answer_by > trip.date)) {
    const d = addDays(trip.date, -1); slip.answer_by = d < londonToday() ? londonToday() : d;
    await c.query(`UPDATE permission_slips SET deadline = $2 WHERE id = $1`, [slip.id, slip.answer_by]);
  }
  const p = problemsOf(trip, slip);
  if (p.length) refuse(409, 'not_ready', p.join(' '), { problems: p });
  const v = first ? slip.ask_version : slip.ask_version + 1;
  const people = await appPeople(c, trip.child_ids), ids = trip.child_ids.filter((id) => (people.get(id) || []).length);
  await c.query(`UPDATE permission_slips SET status = 'sent', sent_at = now(), ask_version = $2, asked_facts = $3 WHERE id = $1`, [slip.id, v, JSON.stringify(factsOf(trip, slip))]);
  await markAsked(c, slip.id, ids, v);
  await copyAll(c, trip);
  return { slipId: slip.id, childIds: ids, people };
}
async function markAsked(c, slipId, childIds, version) {
  await c.query(`INSERT INTO permission_slip_responses (slip_id, child_id, response, asked_version, notified_at) SELECT $1, x, 'pending', $3, now() FROM unnest($2::int[]) x
    ON CONFLICT (slip_id, child_id) DO UPDATE SET response = 'pending', asked_version = EXCLUDED.asked_version, notified_at = now(), reminded_at = NULL`, [slipId, childIds, version]);
}

/**
 * Manager: send the request to families, or to the ones not asked yet, or open a closed one again.
 * confirm_families must be the number of families this will reach, so nobody sends without having seen it.
 */
async function ask(db, tripId, body, user) {
  await needReady(db);
  if (!(await switchOn(db))) refuse(501, 'off', NOT_SENT);
  const done = await inOneGo(db, async (c) => {
    const trip = await tripRow(c, tripId, 'FOR UPDATE OF o'), slip = await slipRow(c, trip.id, 'FOR UPDATE');
    if (!slip) refuse(409, 'no_request', 'Prepare the request first, so you can see what families will read.');
    const p = problemsOf(trip, slip);
    if (p.length) refuse(409, 'not_ready', p.join(' '), { problems: p });
    const sentBefore = !!slip.asked_facts, again = sentBefore && bigChanges(slip.asked_facts, factsOf(trip, slip)).length > 0;
    const to = await whoToAsk(c, trip, slip, again || !sentBefore);
    if (!to.ids.length && slip.status === 'sent') refuse(409, 'nobody_left', to.fam.without.length ? 'Everybody who uses the app has been asked. Ask the others yourself and record their answers.' : 'Everybody has been asked already.');
    if (!to.ids.length && !sentBefore) refuse(409, 'nobody_left', 'Nobody on this trip has a family using the app. Ask them yourself and record their answers.');
    const n = body && body.confirm_families;
    if (!Number.isInteger(n) || n !== to.fam.reach) refuse(409, 'confirm', `This goes to ${to.fam.reach} ${to.fam.reach === 1 ? 'family' : 'families'}. Please check and confirm.`, { families: to.fam.reach, children: to.ids.length });
    if (again || !sentBefore) { const r = await askAll(c, trip.id, { first: !sentBefore }); return Object.assign(r, { kind: again ? 'again' : 'ask' }); }
    await c.query(`UPDATE permission_slips SET status = 'sent' WHERE id = $1`, [slip.id]);
    await markAsked(c, slip.id, to.ids, slip.ask_version);
    await copyAll(c, trip);
    return { slipId: slip.id, childIds: to.ids, people: to.people, kind: 'ask' };
  });
  tell(done.kind, done.slipId, done.childIds, done.people);
  return { asked: done.childIds.length, kind: done.kind, board: await board(db, tripId, user) };
}
async function whoToAsk(c, trip, slip, everybody) {
  const people = await appPeople(c, trip.child_ids);
  let ids = trip.child_ids;
  if (!everybody) {
    const { rows } = await c.query(`SELECT child_id FROM permission_slip_responses WHERE slip_id = $1 AND asked_version = $2`, [slip.id, slip.ask_version]);
    const asked = new Set(rows.map((r) => r.child_id)); ids = ids.filter((id) => !asked.has(id));
  }
  const fam = familiesOf(ids, people);
  return { ids: ids.filter((id) => (people.get(id) || []).length), fam, people };
}

const REMIND_GAP_H = 20;
/** Manager: one more notice to families who were asked and have not answered. At most one a day for each child. */
async function remind(db, tripId, body, user) {
  await needReady(db);
  if (!(await switchOn(db))) refuse(501, 'off', NOT_SENT);
  const done = await inOneGo(db, async (c) => {
    const trip = await tripRow(c, tripId, 'FOR UPDATE OF o'), slip = await slipRow(c, trip.id, 'FOR UPDATE');
    if (!slip || slip.status !== 'sent') refuse(409, 'not_sent', 'This request has not been sent, or is closed, so there is nobody to remind.');
    if (trip.cancelled_at || trip.has_left) refuse(409, 'has_left', trip.cancelled_at ? 'This trip has been called off.' : 'This trip has already left.');
    if (bigChanges(slip.asked_facts, factsOf(trip, slip)).length) refuse(409, 'ask_again', 'The trip has changed since families were asked. Ask them again instead.');
    const x = (await load(c, [trip])).get(trip.id), people = await appPeople(c, trip.child_ids);
    const due = remindable(x, people), fam = familiesOf(due, people);
    if (!due.length) refuse(409, 'nobody_left', 'Nobody is due a reminder. Each family gets at most one a day.');
    const n = body && body.confirm_families;
    if (!Number.isInteger(n) || n !== fam.reach) refuse(409, 'confirm', `This reminds ${fam.reach} ${fam.reach === 1 ? 'family' : 'families'}. Please check and confirm.`, { families: fam.reach, children: due.length });
    await c.query(`UPDATE permission_slip_responses SET reminded_at = now() WHERE slip_id = $1 AND child_id = ANY($2::int[])`, [slip.id, due]);
    return { slipId: slip.id, childIds: due, people };
  });
  tell('remind', done.slipId, done.childIds, done.people);
  return { reminded: done.childIds.length, board: await board(db, tripId, user) };
}
/** Asked in the app at the current asking, no answer that counts, and not told or reminded in the last 20 hours. */
function remindable(x, people) {
  const ago = Date.now() - REMIND_GAP_H * 36e5;
  return x.kids.filter((k) => { const s = x.states.get(k.id); return s.asked && s.asked.asked_version === x.slip.ask_version && !s.current.length && (people.get(k.id) || []).length
    && !(s.asked.reminded_at && new Date(s.asked.reminded_at) > ago) && !(s.asked.notified_at && new Date(s.asked.notified_at) > ago); }).map((k) => k.id);
}

/** Manager: stop taking answers in the app. The answers so far still count. */
async function close(db, tripId, user) {
  await needReady(db);
  await inOneGo(db, async (c) => {
    const trip = await tripRow(c, tripId, 'FOR UPDATE OF o'), slip = await slipRow(c, trip.id, 'FOR UPDATE');
    if (!slip || slip.status !== 'sent') refuse(409, 'not_sent', 'This request is not open, so there is nothing to close.');
    await c.query(`UPDATE permission_slips SET status = 'closed' WHERE id = $1`, [slip.id]);
  });
  return board(db, tripId, user);
}

/** Manager: call the trip off. Everything families answered is kept. Families who were asked in the app are told, if the switch is on. */
async function cancel(db, tripId, user) {
  await needReady(db);
  const on = await switchOn(db);
  const done = await inOneGo(db, async (c) => {
    const trip = await tripRow(c, tripId, 'FOR UPDATE OF o'), slip = await slipRow(c, trip.id, 'FOR UPDATE');
    if (trip.cancelled_at) refuse(409, 'cancelled', 'This trip has already been called off.');
    if (trip.has_left) refuse(409, 'has_left', 'This trip has already left, so it cannot be called off. Write what happened in the notes.');
    await c.query(`UPDATE outings SET cancelled_at = now(), cancelled_by = $2 WHERE id = $1`, [trip.id, user.id]);
    if (!slip) return null;
    const { rows } = await c.query(`SELECT child_id FROM permission_slip_responses WHERE slip_id = $1 AND asked_version = $2`, [slip.id, slip.ask_version]);
    await c.query(`UPDATE permission_slips SET status = 'cancelled' WHERE id = $1`, [slip.id]);
    const ids = rows.map((r) => r.child_id).filter((id) => trip.child_ids.includes(id));
    return { slipId: slip.id, childIds: ids, people: await appPeople(c, ids) };
  });
  const told = on && done ? tell('cancel', done.slipId, done.childIds, done.people) : 0;
  return { told, board: await board(db, tripId, user) };
}

// ── answers ───────────────────────────────────────────────────────────────────
/** The people whose answer can be recorded for this child: the two parents on the record, contacts with parental responsibility, and app sign-ins. */
async function peopleFor(db, childId) {
  const { rows: [c] } = await db.query(`SELECT parent_1_name, lower(trim(parent_1_email)) AS e1, parent_2_name, lower(trim(parent_2_email)) AS e2 FROM children WHERE id = $1`, [childId]);
  const { rows: cts } = await db.query(`SELECT id, full_name, lower(trim(primary_email)) AS email FROM contacts WHERE $1 = ANY(child_ids) AND parental_responsibility = true AND archived_at IS NULL ORDER BY id`, [childId]).catch(() => ({ rows: [] }));
  const app = await appPeople(db, [childId]);
  const out = [];
  const add = (ref, name, email) => {
    name = text(name, 120); email = lowerEmail(email) || null;
    if (!name && !email) return;
    if (out.some((p) => name && plain(p.name) === plain(name))) return;                      // the same person twice on the record
    if (!name && out.some((p) => p.email === email)) return;
    out.push({ ref, name, email });
  };
  if (c) { add('p1', c.parent_1_name, c.e1); add('p2', c.parent_2_name, c.e2); }
  for (const t of cts) add('c' + t.id, t.full_name, t.email);
  for (const e of app.get(childId) || []) add('a' + sha(e).slice(0, 10), null, e);
  // Two answers are one person's when the key is the same. An address two named people share gets the name added, so each is heard.
  for (const p of out) p.key = p.email ? 'e:' + p.email + (p.name && out.filter((q) => q.email === p.email && q.name).length > 1 ? '#' + plain(p.name) : '') : 'n:' + plain(p.name);
  return out;
}

/** The list behind "Who told you?". Email addresses only for a manager. */
async function peopleChoices(db, tripId, childId, user) {
  await needReady(db);
  const trip = await tripRow(db, tripId), id = wholeNumber(childId);
  if (!id || !trip.child_ids.includes(id)) refuse(404, 'not_on_trip', 'That child is not on this trip.');
  const mgr = isManager(user);
  return (await peopleFor(db, id)).map((p) => ({ ref: p.ref, name: p.name || (mgr ? p.email : 'A parent who uses the app') }));
}

const rowForHash = (a) => canon({ slip_id: a.slip_id, child_id: a.child_id, ask_version: a.ask_version, answer: a.answer, answered_by: a.answered_by, answerer_key: a.answerer_key,
  source: a.source, method: a.method, recorded_by: a.recorded_by || null, note: a.note || null, shown_hash: a.shown_hash, created_at: new Date(a.created_at).toISOString() });
/** Add one answer. The request's row is locked by the caller, so the chain cannot fork. */
async function addAnswer(c, a) {
  const { rows: [prev] } = await c.query(`SELECT hash_self FROM permission_slip_answers WHERE slip_id = $1 ORDER BY id DESC LIMIT 1`, [a.slip_id]);
  a.created_at = new Date().toISOString(); a.hash_previous = prev ? prev.hash_self : null; a.hash_self = sha((a.hash_previous || '') + rowForHash(a));
  const { rows: [r] } = await c.query(
    `INSERT INTO permission_slip_answers (slip_id, child_id, ask_version, answer, answered_by, answerer_key, source, method, recorded_by, note, facts, shown, shown_hash, created_at, hash_previous, hash_self)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id, created_at`,
    [a.slip_id, a.child_id, a.ask_version, a.answer, a.answered_by, a.answerer_key, a.source, a.method, a.recorded_by || null, a.note || null, JSON.stringify(a.facts), JSON.stringify(a.shown), a.shown_hash, a.created_at, a.hash_previous, a.hash_self]);
  return r;
}
/** The older list and its counts read permission_slip_responses.response: keep it in step. */
const OLD_WORD = { yes: 'approved', no: 'declined', not_agreed: 'not_agreed' };
async function copyAll(c, trip) {
  const { rows } = await c.query(`SELECT r.child_id FROM permission_slip_responses r JOIN permission_slips s ON s.id = r.slip_id WHERE s.outing_id = $1`, [trip.id]);
  for (const r of rows) if (trip.child_ids.includes(r.child_id)) await copyState(c, trip, r.child_id);
}
async function copyState(c, trip, childId) {
  const x = (await load(c, [trip])).get(trip.id), s = x.states.get(childId), last = s.current[s.current.length - 1];
  await c.query(`INSERT INTO permission_slip_responses (slip_id, child_id, response, parent_name, signed_at) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (slip_id, child_id) DO UPDATE SET response = EXCLUDED.response, parent_name = EXCLUDED.parent_name, signed_at = EXCLUDED.signed_at`,
  [x.slip.id, childId, OLD_WORD[s.state] || 'pending', last ? last.answered_by : null, last ? last.created_at : null]);
  return s;
}

/** Staff: write down an answer given on paper, by phone or in person. */
async function record(db, tripId, body, user) {
  await needReady(db);
  const b = body || {}, childId = wholeNumber(b.child_id);
  if (!childId) refuse(400, 'child', 'Choose the child.');
  if (!['yes', 'no'].includes(b.answer)) refuse(400, 'answer', 'Choose yes or no.');
  if (!['paper', 'phone', 'in_person'].includes(b.method)) refuse(400, 'method', 'Say how they told you: on paper, by phone or in person.');
  const other = text(b.other_name, 80);
  if (!b.who || (b.who === 'other' && (!other || plain(other).length < 2))) refuse(400, 'who', 'Say who gave the answer.');
  const note = text(b.note, 500);
  const out = await inOneGo(db, async (c) => {
    const trip = await tripRow(c, tripId, 'FOR UPDATE OF o');
    if (!trip.child_ids.includes(childId)) refuse(404, 'not_on_trip', 'That child is not on this trip.');
    if (trip.cancelled_at) refuse(409, 'cancelled', 'This trip has been called off.');
    if (trip.is_over) refuse(409, 'is_over', 'This trip is over, so its answers cannot be changed.');
    const slip = (await slipRow(c, trip.id, 'FOR UPDATE')) || (await makeSlip(c, trip, user));
    const x = (await load(c, [trip])).get(trip.id), was = x.states.get(childId);
    if (!was) refuse(404, 'not_on_trip', 'That child is not on this trip.');
    if (b.answer === 'yes' && ['no', 'not_agreed'].includes(was.state) && !isManager(user)) refuse(403, 'manager_only', 'Somebody has said no for this child. Only a manager can record a yes now.');
    const people = await peopleFor(c, childId);
    let who;
    if (b.who === 'other') { const same = people.find((p) => plain(p.name) === plain(other)); who = same || { name: other, key: 'n:' + plain(other) }; }
    else who = people.find((p) => p.ref === b.who);
    if (!who) refuse(400, 'who', 'Say who gave the answer.');
    const kid = x.kids.find((k) => k.id === childId), shown = shownFor(trip, slip, kid, was.standingNo);
    await addAnswer(c, { slip_id: slip.id, child_id: childId, ask_version: slip.ask_version, answer: b.answer, answered_by: who.name || 'A parent who uses the app', answerer_key: who.key,
      source: 'staff', method: b.method, recorded_by: user.id, note, facts: shown.facts, shown, shown_hash: seenOf(shown) });
    const s = await copyState(c, trip, childId);
    return { slip_id: slip.id, child_id: childId, state: s.state };
  });
  return Object.assign(out, { board: await board(db, tripId, user) });
}

// ── what staff see ────────────────────────────────────────────────────────────
async function staffNames(db, ids) {
  const want = [...new Set(ids.filter(Boolean))];
  if (!want.length) return new Map();
  const { rows } = await db.query(`SELECT id, first_name, last_name FROM staff WHERE id = ANY($1::int[])`, [want]);
  return new Map(rows.map((r) => [r.id, `${r.first_name} ${r.last_name || ''}`.trim()]));
}
/** One line for each child. Below a manager: the answer and any note, but not who disagrees with whom. */
function childLines(x, names, mgr) {
  return x.kids.map((k) => {
    const s = x.states.get(k.id), hide = s.state === 'not_agreed' && !mgr;
    const line = (a, counts) => ({ name: a.answered_by, answer: a.answer, how: METHODS[a.method], at: a.created_at, took_by: a.recorded_by ? names.get(a.recorded_by) || 'a member of staff' : null, note: a.note, counts });
    return { id: k.id, name: `${k.first_name} ${k.last_name || ''}`.trim(), first_name: k.first_name, room: k.room || null, state: s.state, label: s.label, why: hide ? null : s.why,
      standing_no: s.standingNo, asked_at: s.asked && s.asked.asked_version != null ? s.asked.notified_at : null, reminded_at: s.asked ? s.asked.reminded_at : null,
      answers: hide ? [] : [...s.current.map((a) => line(a, true)), ...(mgr ? s.earlier.map((a) => line(a, false)) : [])] };
  });
}

/** The whole picture for one trip, for the Roost trip page and the tablets. */
async function board(db, tripId, user) {
  await needReady(db);
  const mgr = isManager(user), trip = await tripRow(db, tripId), on = await switchOn(db);
  const x = (await load(db, [trip])).get(trip.id), slip = x.slip, people = await appPeople(db, trip.child_ids);
  const names = await staffNames(db, [...x.states.values()].flatMap((s) => [...s.current, ...s.earlier].map((a) => a.recorded_by)));
  const sentBefore = !!(slip && slip.asked_facts), again = sentBefore ? bigChanges(slip.asked_facts, x.now) : [];
  const out = {
    switch_on: on, may_manage: mgr,
    trip: { id: trip.id, title: `Trip to ${trip.place}`, date: trip.date, date_words: trip.date ? longDay(trip.date) : null, time_out: trip.time_out, time_back: trip.time_back, place: trip.place,
      travel: trip.travel, travel_words: TRAVEL[trip.travel] || null, risk_assessed: !!trip.risk_assessment_completed, cancelled: !!trip.cancelled_at, has_left: trip.has_left, is_over: trip.is_over },
    counts: countsOf(x),
    children: childLines(x, names, mgr).map((k) => Object.assign(k, { has_app: (people.get(k.id) || []).length > 0 })),
  };
  if (!mgr) return out;
  const everybody = !sentBefore || again.length > 0;
  const to = slip ? await whoToAsk(db, trip, slip, everybody) : { ids: [], fam: familiesOf(trip.child_ids, people) };
  const due = slip && slip.status === 'sent' && !again.length && !trip.cancelled_at && !trip.has_left ? remindable(x, people) : [];
  out.request = slip ? { id: slip.id, status: slip.status, words: slip.words, what_to_bring: slip.what_to_bring, cost: pounds(slip.cost), answer_by: slip.answer_by, sent_at: slip.sent_at, times_asked: sentBefore ? slip.ask_version : 0 } : null;
  out.problems = problemsOf(trip, slip);
  out.changed_since_asked = again;
  out.send = { families: to.fam.reach, children: to.ids.length, without_app: to.fam.without.map((id) => (x.kids.find((k) => k.id === id) || {}).first_name).filter(Boolean),
    kind: again.length ? 'again' : !sentBefore ? 'first' : slip && slip.status === 'closed' ? 'reopen' : to.ids.length ? 'rest' : 'done' };
  out.reminder = { families: familiesOf(due, people).reach, children: due.length };
  // Exactly what the first child's family reads. The name is the only thing that differs from one family to the next.
  const k = x.kids[0];
  out.preview = slip ? shownFor(trip, slip, k || { first_name: 'your child' }, false) : null;
  return out;
}

/** Counts only, for a list of trips: { tripId: { status, sent, counts } } */
async function summaries(db, tripIds) {
  if (!(await ready(db)) || !tripIds.length) return {};
  const { rows } = await db.query(`SELECT ${TRIP_COLS} FROM outings o WHERE o.id = ANY($1::int[])`, [tripIds]);
  const all = await load(db, rows), out = {};
  for (const [id, x] of all) out[id] = { request: x.slip ? x.slip.status : null, counts: countsOf(x), cancelled: !!x.trip.cancelled_at };
  return out;
}

/** Today's trips, for the tablets: who may go, at a glance. */
async function today(db, user) {
  if (!(await ready(db))) return { date: londonToday(), trips: [] };
  const { rows } = await db.query(`SELECT ${TRIP_COLS} FROM outings o WHERE o.date = (now() AT TIME ZONE 'Europe/London')::date ORDER BY o.departure_time NULLS LAST, o.id`);
  const out = [];
  for (const t of rows) out.push(await board(db, t.id, user));
  return { date: londonToday(), trips: out };
}

// ── what a family sees ────────────────────────────────────────────────────────
/** This parent's own children, read again on every call. Never an enquiry, never a child who has left. */
async function ownChildren(db, email) {
  const e = lowerEmail(email);
  if (!e) return [];
  const { rows } = await db.query(
    `SELECT DISTINCT c.id, COALESCE(NULLIF(c.preferred_name,''), c.first_name) AS first_name, c.last_name FROM parent_portal_access pa JOIN children c ON c.id = pa.child_id
      WHERE lower(trim(pa.email)) = $1 AND pa.is_active = true AND COALESCE(pa.access_level,'full') NOT IN ('enquiry','waitlist') AND COALESCE(c.is_active, true) = true ORDER BY c.id`, [e]);
  return rows;
}
/** Who this sign-in is, for this child: [] = not on the record (they type their name), 1 = known, 2 = an address two people share (they say which). */
const namesFor = (people, email) => people.filter((p) => p.email === lowerEmail(email) && p.name);

function whyNot({ trip, slip, asked, now, onTrip }) {
  if (trip.cancelled_at) return ['cancelled', 'This trip is not going ahead.'];
  if (!onTrip) return ['not_on_trip', 'Your child is not on the list for this trip now. Please ask us if you expected them to be.'];
  if (trip.has_left) return ['has_left', 'This trip has left, so answers are closed.'];
  if (slip.status !== 'sent') return ['closed', 'We are not taking answers in the app for this trip any more. Please speak to us.'];
  if (asked.asked_version !== slip.ask_version || bigChanges(slip.asked_facts, now).length) return ['changing', 'We are changing this trip. We will ask you again when the details are settled.'];
  return null;
}

/** Every request for this parent's own children. { on, waiting: [], answered: [], past: [] } */
async function forFamily(db, email) {
  if (!(await ready(db)) || !(await switchOn(db))) return { on: false, waiting: [], answered: [], past: [] };
  const kids = await ownChildren(db, email), out = { on: true, waiting: [], answered: [], past: [] };
  if (!kids.length) return out;
  const ids = kids.map((k) => k.id);
  const { rows: asked } = await db.query(
    `SELECT r.slip_id, r.child_id, r.asked_version, s.outing_id FROM permission_slip_responses r JOIN permission_slips s ON s.id = r.slip_id JOIN outings o ON o.id = s.outing_id
      WHERE r.child_id = ANY($1::int[]) AND r.asked_version IS NOT NULL AND s.status IN ('sent','closed','cancelled') AND o.date >= (now() AT TIME ZONE 'Europe/London')::date - 92`, [ids]);
  if (!asked.length) return out;
  const { rows: trips } = await db.query(`SELECT ${TRIP_COLS} FROM outings o WHERE o.id = ANY($1::int[])`, [[...new Set(asked.map((a) => a.outing_id))]]);
  const { rows: slips } = await db.query(`SELECT ${SLIP_COLS} FROM permission_slips s WHERE s.id = ANY($1::int[])`, [[...new Set(asked.map((a) => a.slip_id))]]);
  const { rows: answers } = await db.query(`SELECT * FROM permission_slip_answers WHERE slip_id = ANY($1::int[]) AND child_id = ANY($2::int[]) ORDER BY id`, [slips.map((s) => s.id), ids]);
  const standing = await standingNoFor(db, ids), people = new Map();
  for (const k of kids) people.set(k.id, await peopleFor(db, k.id));
  for (const a of asked) {
    const trip = trips.find((t) => t.id === a.outing_id), slip = slips.find((s) => s.id === a.slip_id), kid = kids.find((k) => k.id === a.child_id), now = factsOf(trip, slip);
    const shown = shownFor(trip, slip, kid, standing.has(kid.id)), who = namesFor(people.get(kid.id), email);
    const mineRows = answers.filter((r) => r.slip_id === slip.id && r.child_id === kid.id && isMine(r.answerer_key, email));     // only this parent's own words, never the other's
    const last = mineRows[mineRows.length - 1] || null, counts = !!last && last.ask_version === slip.ask_version && !bigChanges(last.facts, now).length;
    const no = whyNot({ trip, slip, asked: a, now, onTrip: trip.child_ids.includes(kid.id) });
    const item = { request_id: slip.id, child_id: kid.id, child_name: kid.first_name, shown, seen: markOf(slip, kid.id, shown), can_answer: !no, status: no ? no[0] : 'open', why_not: no ? no[1] : null,
      names: who.map((p) => ({ ref: p.ref, name: p.name })), asked_again: slip.ask_version > 1,
      mine: last ? { answer: last.answer, at: last.created_at, by: last.answered_by, how: METHODS[last.method], in_app: last.source === 'app', note: last.note, counts, same_words: last.shown_hash === seenOf(shown), read: last.shown } : null };
    if (no && no[0] !== 'changing' && no[0] !== 'closed') { if (last || no[0] !== 'not_on_trip') out.past.push(item); } else if (counts || no) out.answered.push(item); else out.waiting.push(item);
  }
  const by = (x, y) => (x.shown.facts.date + x.child_name).localeCompare(y.shown.facts.date + y.child_name);
  out.waiting.sort(by); out.answered.sort(by); out.past.sort((x, y) => by(y, x));
  return out;
}
const isMine = (key, email) => { const e = 'e:' + lowerEmail(email); return key === e || String(key).startsWith(e + '#'); };

/** The home page's "To do" card: one line for each child still to answer for. */
async function waitingForFamily(db, email) {
  const l = await forFamily(db, email);
  return l.waiting.map((w) => ({ child_id: w.child_id, child_name: w.child_name, code: 'trip_answer', label: w.mine ? w.shown.title + ' has changed: please answer again' : w.shown.title + ': yes or no', href: '/welcome/trips' }));
}

/** A parent answers in the app. `seen` is the fingerprint of what was on their screen: if anything on it has changed since, they are shown it again. */
async function answerFromFamily(db, email, body) {
  await needReady(db);
  if (!(await switchOn(db))) refuse(404, 'off', 'There is nothing to answer here.');
  const b = body || {}, childId = wholeNumber(b.child_id), slipId = wholeNumber(b.request_id), notYours = [404, 'not_found', 'We could not find that request. Please open Trips again.'];
  if (!childId || !slipId) refuse(...notYours);
  if (!['yes', 'no'].includes(b.answer)) refuse(400, 'answer', 'Please choose yes or no.');
  const kid = (await ownChildren(db, email)).find((k) => k.id === childId);
  if (!kid) refuse(...notYours);
  const note = text(b.note, 500);
  return inOneGo(db, async (c) => {
    const { rows: [s0] } = await c.query(`SELECT outing_id FROM permission_slips WHERE id = $1`, [slipId]);
    if (!s0 || !s0.outing_id) refuse(...notYours);
    const trip = await tripRow(c, s0.outing_id, 'FOR UPDATE OF o'), slip = await slipRow(c, trip.id, 'FOR UPDATE'), now = factsOf(trip, slip);
    if (slip.id !== slipId) refuse(...notYours);
    const { rows: [asked] } = await c.query(`SELECT asked_version FROM permission_slip_responses WHERE slip_id = $1 AND child_id = $2 AND asked_version IS NOT NULL`, [slipId, childId]);
    if (!asked || slip.status === 'draft') refuse(...notYours);
    const no = whyNot({ trip, slip, asked, now, onTrip: trip.child_ids.includes(childId) });
    if (no) refuse(409, no[0], no[1]);
    const standingNo = (await standingNoFor(c, [childId])).has(childId), shown = shownFor(trip, slip, kid, standingNo), hash = seenOf(shown);
    if (b.seen !== markOf(slip, childId, shown)) refuse(409, 'changed', 'Something on this page has just changed. Please read it again, then answer.');
    const known = namesFor(await peopleFor(c, childId), email);
    let who;
    if (known.length > 1) who = known.find((p) => p.ref === b.who); else if (known.length === 1) who = known[0];
    else { const typed = text(b.name, 80); if (typed && plain(typed).length >= 2) who = { name: typed, key: 'e:' + lowerEmail(email) }; }
    if (!who) refuse(400, 'who', known.length > 1 ? 'Please say which of you is answering.' : 'Please type your name.');
    const { rows: [last] } = await c.query(`SELECT * FROM permission_slip_answers WHERE slip_id = $1 AND child_id = $2 AND answerer_key = $3 ORDER BY id DESC LIMIT 1`, [slipId, childId, who.key]);
    if (last && last.source === 'app' && last.ask_version === slip.ask_version && last.answer === b.answer && last.shown_hash === hash && (last.note || null) === note) return { id: last.id, child_id: childId, repeat: true };   // pressed twice
    const r = await addAnswer(c, { slip_id: slipId, child_id: childId, ask_version: slip.ask_version, answer: b.answer, answered_by: who.name, answerer_key: who.key, source: 'app', method: 'app', recorded_by: null, note, facts: shown.facts, shown, shown_hash: hash });
    await copyState(c, trip, childId);
    return { id: r.id, child_id: childId };
  });
}

/** Has anybody altered an answer behind Wren's back? Works through one request's answers in order. */
async function checkChain(db, slipId) {
  await needReady(db);
  const { rows } = await db.query(`SELECT * FROM permission_slip_answers WHERE slip_id = $1 ORDER BY id`, [wholeNumber(slipId) || 0]);
  let prev = null, intact = true;
  const list = rows.map((a) => { const good = a.hash_previous === prev && a.hash_self === sha((prev || '') + rowForHash(a)) && a.shown_hash === seenOf(a.shown); if (!good) intact = false; prev = a.hash_self; return { id: Number(a.id), child_id: a.child_id, at: a.created_at, good }; });
  return { chain_intact: intact, answers: list.length, rows: list };
}

// ── the trip's own page ───────────────────────────────────────────────────────
/** Before a trip is saved in Roost. `set` = the new values, by column. Returns { again } for saveTrip() below. */
async function saveTrip(db, tripId, set, { askAgain, user }) {
  const cols = Object.keys(set);
  const run = async (c, consent) => {
    const { rows } = await c.query(`UPDATE outings SET ${cols.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${cols.length + 1} RETURNING *`, [...cols.map((k) => set[k]), tripId]);
    if (rows[0] && consent) await c.query(COPY, [tripId]);
    return rows[0] || null;
  };
  if (!(await ready(db))) return run(db, false);
  const on = await switchOn(db);
  const out = await inOneGo(db, async (c) => {
    const trip = await tripRow(c, tripId, 'FOR UPDATE OF o'), slip = await slipRow(c, trip.id, 'FOR UPDATE');
    if (trip.cancelled_at) refuse(409, 'cancelled', 'This trip has been called off, so it cannot be changed. Make a new one.');
    const pick = (col, was) => (Object.prototype.hasOwnProperty.call(set, col) ? set[col] || null : was), hm = (v) => (v ? String(v).slice(0, 5) : null);
    const next = Object.assign({}, trip, { date: pick('date', trip.date), place: pick('destination', trip.place), travel: pick('transport_method', trip.travel), time_out: hm(pick('departure_time', trip.time_out)), time_back: hm(pick('return_time', trip.time_back)),
      child_ids: Object.prototype.hasOwnProperty.call(set, 'child_ids') ? set.child_ids || [] : trip.child_ids });
    const again = await changeCheck(c, trip, next, slip, slip, { on, askAgain, user });
    const row = await run(c, true);
    return { row, asked: again ? await askAll(c, trip.id) : null };
  });
  if (out.asked) tell('again', out.asked.slipId, out.asked.childIds, out.asked.people);
  return Object.assign(out.row, { asked_again: out.asked ? out.asked.childIds.length : 0 });
}

/** A trip families have been asked about is called off, not deleted: their answers are kept. */
async function removeTrip(db, tripId) {
  if (!(await ready(db))) { await db.query('DELETE FROM outings WHERE id = $1', [tripId]); return; }
  await inOneGo(db, async (c) => {
    const trip = await tripRow(c, tripId, 'FOR UPDATE OF o'), slip = await slipRow(c, trip.id, 'FOR UPDATE');
    if (slip) {
      const { rows: [n] } = await c.query(`SELECT (SELECT count(*) FROM permission_slip_answers WHERE slip_id = $1)::int + (SELECT count(*) FROM permission_slip_responses WHERE slip_id = $1 AND asked_version IS NOT NULL)::int AS n`, [slip.id]);
      if (n.n) refuse(409, 'has_answers', 'Families have been asked about this trip, so it cannot be deleted. Call it off instead and their answers are kept.');
      await c.query('DELETE FROM permission_slips WHERE id = $1', [slip.id]);
    }
    await c.query('DELETE FROM outings WHERE id = $1', [trip.id]);
  });
}

/** Turn anything thrown here into an answer. Unknown errors keep their detail in the log, not on the screen. */
function send(res, e, where) {
  if (e instanceof TripError) return res.status(e.status).json(Object.assign({ error: e.message, reason: e.code }, e.extra));
  console.error(`[trip-consent] ${where || ''}:`, e.message);
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
}

module.exports = { SETTING, NOT_SENT, LABELS, METHODS, TripError, switchOn, ready, isManager, maySee, wholeNumber, realDay, bigChanges, stateOf, shownFor, seenOf, familiesOf, factsOf,
  prepare, ask, remind, close, cancel, record, board, summaries, today, peopleFor, peopleChoices, forFamily, waitingForFamily, answerFromFamily, checkChain, saveTrip, removeTrip, send, __setNotify, standIn, getPool };
