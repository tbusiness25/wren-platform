'use strict';
/**
 * absence-leads.js — b770 (18 Dec 2026). Who is told about a staff absence, and when.
 *
 * Part of the Staff cover module (src/routes/absence-line.js, src/lib/absence-cover.js). No engine here:
 * this only answers three questions from the `absence_line` setting and the rota.
 *
 *   1. leadsFor()   the ordered people to tell for a given day. `lead_rules` holds one ordered list per weekday
 *                   (mon..fri); an entry is a staff id or the word 'senior_on_rota' ("the most senior person on
 *                   the rota that morning"). A weekday with no list falls back to `lead_ids`, the single list
 *                   b751 shipped with, so an older settings row keeps working unchanged.
 *                   A lead who is off that day (approved leave, or their own absence recorded on this line) is
 *                   skipped. So is the absent person.
 *   2. quietHold()  leads' quiet hours (default 21:00 to 06:15, London). A report that arrives in them is
 *                   recorded straight away; the lead is told when they end, unless the absence starts today.
 *   3. moduleOn()   the Staff cover module switch: feature_flags.staff_cover. A schema with no such row falls
 *                   back to "is there an absence_line settings row?", so a setting that already runs the
 *                   absence line (LADN, rc9) is not switched off by deploying this file before its migration.
 *
 * Nothing here is specific to one nursery: no staff id, room, ratio or phone number is written in this file.
 */

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'];
const SENIOR = 'senior_on_rota';
// "Most senior" for the rota option: only people who can reasonably take the decision. A day with nobody at
// room-leader level or above on the morning rota has no "senior on the rota"; the next entry in the list is used.
const SENIOR_RANK = { manager: 1, deputy_manager: 2, admin: 3, headteacher: 1, business_manager: 3, room_leader: 4, senior_practitioner: 5 };
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const LONDON = 'Europe/London';

const isoDow = ymd => { const d = new Date(String(ymd).slice(0, 10) + 'T12:00:00Z').getUTCDay(); return d === 0 ? 7 : d; };
const ymdAdd = (ymd, n) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

function londonParts(when) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-GB', { timeZone: LONDON, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(when)) p[x.type] = x.value;
  const hh = p.hour === '24' ? '00' : p.hour;
  return { ymd: `${p.year}-${p.month}-${p.day}`, hm: `${hh}:${p.minute}` };
}
/** A London wall-clock time as an instant (handles GMT and BST; an hour that does not exist lands an hour later). */
function londonInstant(ymd, hm) {
  const guess = new Date(`${ymd}T${hm}:00Z`);
  const seen = londonParts(guess);
  const drift = (new Date(`${seen.ymd}T${seen.hm}:00Z`) - guess);   // how far London's clock is ahead of UTC then
  return new Date(guess.getTime() - drift);
}

/** One weekday's list, cleaned: staff ids and the word 'senior_on_rota', no repeats, at most 6. */
function cleanList(list) {
  const out = [];
  for (const v of Array.isArray(list) ? list : []) {
    const item = v === SENIOR ? SENIOR : (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
    if (item && !out.includes(item)) out.push(item);
    if (out.length >= 6) break;
  }
  return out;
}
/** lead_rules as stored -> { mon: [...], ... } with only the weekdays that have a list; null when there is none. */
function cleanRules(v) {
  if (!v || typeof v !== 'object') return null;
  const out = {};
  for (const d of WEEKDAYS) { const l = cleanList(v[d]); if (l.length) out[d] = l; }
  return Object.keys(out).length ? out : null;
}
function cleanQuiet(v) {
  const q = v && typeof v === 'object' ? v : {};
  return { on: q.on !== false, from: HM.test(q.from || '') ? q.from : '21:00', to: HM.test(q.to || '') ? q.to : '06:15' };
}
/** Every staff id named anywhere in the settings as a lead (for "may this person open Absences today?"). */
function allLeadIds(st) {
  const ids = new Set((st.lead_ids || []).map(Number));
  for (const d of WEEKDAYS) for (const v of ((st.lead_rules || {})[d] || [])) if (v !== SENIOR) ids.add(Number(v));
  return ids;
}

/** The weekday whose rule applies: the first day of the absence, or today if it has already started. A weekend
 *  day (a report on Saturday about "today") uses the next Monday's list. */
function ruleDay(firstDay, today) {
  let d = String(firstDay || today).slice(0, 10);
  if (d < today) d = today;
  while (isoDow(d) > 5) d = ymdAdd(d, 1);
  return d;
}

/** Staff who are off on `ymd`: approved leave, or an absence recorded on this line (not cancelled). */
async function offOn(db, ymd) {
  const off = new Set();
  try {
    const { rows } = await db.query(
      `SELECT DISTINCT staff_id FROM absence_requests WHERE status = 'approved' AND start_date <= $1::date AND end_date >= $1::date`, [ymd]);
    rows.forEach(r => off.add(Number(r.staff_id)));
  } catch (_) { /* no such table in this schema: nobody is known to be on leave */ }
  try {
    const { rows } = await db.query(
      `SELECT DISTINCT staff_id FROM absence_cover_plans WHERE status <> 'cancelled' AND date_from <= $1::date AND date_to >= $1::date`, [ymd]);
    rows.forEach(r => off.add(Number(r.staff_id)));
  } catch (_) { /* as above */ }
  return off;
}

/** The most senior person on that morning's rota (a shift starting before midday), not off and not `exclude`. */
async function seniorOnRota(db, ymd, exclude) {
  try {
    const { rows } = await db.query(
      `SELECT rs.staff_id, s.role, min(rs.planned_start) AS starts
         FROM rota_shifts rs JOIN staff s ON s.id = rs.staff_id
        WHERE rs.shift_date = $1::date AND rs.staff_id IS NOT NULL AND s.is_active
          AND COALESCE(rs.is_absent,false) = false AND COALESCE(rs.is_open,false) = false AND COALESCE(rs.is_meeting,false) = false
          AND (rs.planned_start IS NULL OR rs.planned_start < TIME '12:00')
          AND s.role = ANY($2::text[])
        GROUP BY rs.staff_id, s.role`, [ymd, Object.keys(SENIOR_RANK)]);
    const ok = rows.filter(r => !exclude.has(Number(r.staff_id)));
    ok.sort((a, b) => (SENIOR_RANK[a.role] - SENIOR_RANK[b.role]) || String(a.starts || '').localeCompare(String(b.starts || '')) || (a.staff_id - b.staff_id));
    return ok[0] ? Number(ok[0].staff_id) : null;
  } catch (_) { return null; }
}

/**
 * The ordered leads for an absence.
 * @param st       settings (lead_ids, lead_rules)
 * @param o.day    the rule day (see ruleDay)
 * @param o.absent the absent person's staff id (never their own lead)
 * @param o.skip   ids already tried (escalation)
 * @returns {{ids:number[], day:string, weekday:string, from:'lead_rules'|'lead_ids'|'none', skipped:Array}}
 */
async function leadsFor(db, st, o) {
  const day = o.day;
  const weekday = WEEKDAYS[isoDow(day) - 1] || 'mon';
  const rule = st.lead_rules && st.lead_rules[weekday];
  const list = rule && rule.length ? rule : (st.lead_ids || []);
  const from = rule && rule.length ? 'lead_rules' : (list.length ? 'lead_ids' : 'none');
  const off = await offOn(db, day);
  const tried = new Set((o.skip || []).map(Number));
  const absent = Number(o.absent) || 0;
  const ids = [], skipped = [];
  for (const item of list) {
    let id = item;
    if (item === SENIOR) {
      // one person per day: when escalating, the same senior is found again and skipped as "already asked",
      // so the list moves on to its next entry instead of working down the room leaders
      id = await seniorOnRota(db, day, new Set([...off, absent, ...ids]));
      if (!id) { skipped.push({ item: SENIOR, why: 'nobody at room-leader level or above is on that morning\'s rota' }); continue; }
    }
    id = Number(id);
    if (id === absent) { skipped.push({ id, why: 'is the person who is off' }); continue; }
    if (off.has(id)) { skipped.push({ id, why: 'is off that day' }); continue; }
    if (tried.has(id)) { skipped.push({ id, why: 'already asked' }); continue; }
    if (!ids.includes(id)) ids.push(id);
  }
  return { ids, day, weekday, from, skipped };
}

/**
 * Quiet hours. Returns the instant the lead should be told, or null for "now".
 * A report that lands in the quiet hours is held to their end, unless the absence starts today (London).
 */
function quietHold(st, firstDay, now) {
  const q = st.quiet || cleanQuiet(null);
  if (!q.on || q.from === q.to) return null;
  const n = londonParts(now || new Date());
  const overnight = q.from > q.to;
  const inQuiet = overnight ? (n.hm >= q.from || n.hm < q.to) : (n.hm >= q.from && n.hm < q.to);
  if (!inQuiet) return null;
  if (String(firstDay).slice(0, 10) <= n.ymd) return null;       // the absence is for today (or already running): tell them now
  const endDay = (overnight && n.hm >= q.from) ? ymdAdd(n.ymd, 1) : n.ymd;
  return londonInstant(endDay, q.to);
}

// ── the module switch ───────────────────────────────────────────────────────────────────────────
const _flag = new Map();   // schema-less cache: one process serves one schema
async function moduleOn(db, opts) {
  const hit = _flag.get('v');
  if (hit && hit.until > Date.now() && !(opts && opts.fresh)) return hit.on;
  let on = false;
  try {
    const { rows } = await db.query(`SELECT is_enabled FROM feature_flags WHERE key = 'staff_cover'`);
    // b782: a missing flag row means OFF (the b770 migration seeds it). The old fallback switched the module on
    // when code reached a database before its migration did. Order: migrate, then deploy.
    on = !!rows[0] && rows[0].is_enabled === true;
  } catch (_) { on = false; }
  _flag.set('v', { on, until: Date.now() + 15000 });
  return on;
}
function forgetModule() { _flag.clear(); }

/* ── b774: Staff cover on a phone through Nest ─────────────────────────────────────────────────────────────────
   The two Staff cover kinds go to a lead's Nest (EY) or Roost sign-up only if that person holds the permission
   staff_cover_lead (managers always do). Seed phones keep b770's rule (Seed's own category list). */
const COVER_CATEGORIES = new Set(['staff_sick_priority', 'staff_cover_fyi']);
const MANAGER_ROLES = ['manager', 'deputy_manager', 'admin'];
async function holdsLead(db, staffId) {
  const { rows } = await db.query(
    `SELECT 1 FROM staff s WHERE s.id = $1 AND s.is_active AND (s.role = ANY($2::text[])
        OR EXISTS (SELECT 1 FROM staff_capabilities sc JOIN capabilities c ON c.id = sc.capability_id WHERE sc.staff_id = s.id AND c.key = 'staff_cover_lead'))`,
    [staffId, MANAGER_ROLES]);
  return rows.length > 0;
}
/** Which of a person's push sign-ups may carry a Staff cover notification. Pure: the proof prints its decisions. */
function coverPushFilter(subs, holds) {
  return (subs || []).filter(s => !s.portal || s.portal === 'hr' || holds === true);
}

module.exports = { WEEKDAYS, SENIOR, SENIOR_RANK, cleanList, cleanRules, cleanQuiet, allLeadIds, ruleDay, offOn, seniorOnRota,
  leadsFor, quietHold, londonParts, londonInstant, moduleOn, forgetModule, COVER_CATEGORIES, holdsLead, coverPushFilter };
