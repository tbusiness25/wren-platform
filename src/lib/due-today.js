'use strict';
/**
 * due-today.js (27 Dec 2026): when is each person due in on one day, once time off and the rota are taken into account?
 *
 * No new opinion about who is away. It asks the lists that already answer that:
 *   - rota-absence-sync.absenceDaysInRange(): approved time off, from both absence tables. The rota's own list.
 *   - absence_cover_plans, not cancelled: an absence reported on the absence line. Staff cover's own list (absence-leads.offOn).
 *   - sickness reported and waiting for a manager to confirm it. Sickness always waits, so this is most people on the morning they are ill.
 *   - TOIL being taken today, and a rota shift marked away.
 * Then the hours: the published rota where it covers the person this week, otherwise their usual pattern.
 *
 * It returns times only. It never reads or passes on a reason, a type or a note.
 */
const { absenceDaysInRange } = require('./rota-absence-sync');
const { absentWindow } = require('./absence-cover');

const toMin = t => { const m = /^(\d{1,2}):(\d{2})/.exec(String(t == null ? '' : t)); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const hm = n => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
const optional = async q => { try { return (await q).rows; } catch (e) { if (['42P01', '42703'].includes(e.code)) return []; throw e; } };   // an edition without that table

/** One absence row on one day: 'all', 'am', 'pm', { hours } (no times recorded). */
function partOf(p) {
  if (p.start !== p.end) return 'all';      // the forms and BrightHR put the half at different ends of a longer booking, so its edges count as away
  const h = String(p.half || '').trim().toLowerCase();
  if (h && !['all', 'none', 'no', 'false', 'f', '0'].includes(h)) return /^(first|am|morning)/.test(h) ? 'am' : 'pm';
  const part = p.days != null ? p.days < 1 : false;
  if (Number(p.hours) > 0 && (part || p.days == null)) return { hours: Number(p.hours) };
  return part ? 'am' : 'all';               // half a day, nobody recorded which: judged on the later start
}

/**
 * Pure. The hours one person is due, or null when they are not due at all.
 * @param usual  { start, end } from their usual pattern
 * @param rota   undefined (nothing published for them this week) | null (published, and not working today) | { start, end }
 * @param parts  what partOf() gave for each absence today
 * @returns null | { start, end, part }  'HH:MM'; part = true when only some of the day
 */
function dueHours(usual, rota, parts) {
  if (rota === null) return null;
  const base = rota || usual, uS = toMin(usual.start), uE = toMin(usual.end);
  let s = toMin(base.start), e = toMin(base.end);
  if (s == null) return null;
  if (e == null || e <= s) e = uE != null && uE > s ? uE : 18 * 60;
  const rotaDiffers = !!rota && (s !== uS || e !== uE);
  let off = 0;
  for (const p of parts || []) {
    if (p === 'all') return null;
    if (p === 'am') s = Math.max(s, absentWindow('am')[1]);
    else if (p === 'pm') e = Math.min(e, absentWindow('pm')[0]);
    else off += Math.round(p.hours * 60);
  }
  if (off) {
    // Hours with no times: a rota that differs already shows what is left; otherwise go by the latest they could be due.
    const lunch = e - s > 360 ? 60 : 0;
    if (off >= 360 || off >= e - s - lunch) return null;
    if (!rotaDiffers) s += off;
  }
  return e > s ? { start: hm(s), end: hm(e), part: (parts || []).length > 0 } : null;
}

/** Everything about one day, read once: due(staffId, usual) -> dueHours(). Throws if time off cannot be read. */
async function loadDay(db, ymd) {
  const parts = new Map();
  const add = (id, p) => { const k = Number(id); if (!parts.has(k)) parts.set(k, []); parts.get(k).push(p); };

  for (const [id, days] of await absenceDaysInRange(db, ymd, ymd)) {
    const d = days.get(ymd);
    if (d) for (const p of d.parts) add(id, partOf(p));
  }
  for (const r of await optional(db.query(
    `SELECT staff_id, date_from::text AS start, date_to::text AS "end", part_day AS half
       FROM absence_cover_plans WHERE status <> 'cancelled' AND date_from <= $1::date AND date_to >= $1::date`, [ymd]))) add(r.staff_id, partOf(r));
  for (const r of await optional(db.query(
    `SELECT staff_id, start_date::text AS start, COALESCE(end_date, start_date)::text AS "end", half_day AS half,
            COALESCE(days_count, duration_days)::float AS days, duration_hours::float AS hours
       FROM absence_requests
      WHERE status = 'pending' AND request_type = 'sick' AND COALESCE(created_via, '') <> 'absence-line' AND staff_id IS NOT NULL
        AND start_date <= $1::date AND COALESCE(end_date, start_date) >= $1::date`, [ymd]))) add(r.staff_id, partOf(r));
  for (const r of await optional(db.query(
    `SELECT staff_id, sum(hours)::float AS hours FROM toil_entries WHERE type = 'used' AND occurred_on = $1::date GROUP BY staff_id`, [ymd])))
    if (r.hours > 0) add(r.staff_id, { hours: r.hours });

  // The published rota for the week. An away mark counts even in a draft week: the absence is real either way.
  const rota = new Map();
  for (const r of await optional(db.query(
    `SELECT rs.staff_id, to_char(rs.planned_start, 'HH24:MI') AS start, to_char(rs.planned_end, 'HH24:MI') AS "end",
            rs.shift_date = $1::date AS today, COALESCE(rs.is_absent, false) AS away, rw.published_at IS NOT NULL AS published
       FROM rota_shifts rs JOIN rota_weeks rw ON rw.id = rs.rota_week_id
      WHERE rs.staff_id IS NOT NULL AND rs.shift_date BETWEEN date_trunc('week', $1::date)::date AND date_trunc('week', $1::date)::date + 6
        AND NOT COALESCE(rs.is_open, false) AND NOT COALESCE(rs.is_meeting, false)`, [ymd]))) {
    const id = Number(r.staff_id), o = rota.get(id) || { published: false, away: false, start: null, end: null };
    if (r.published) o.published = true;
    if (r.today && r.away) { o.away = true; if (r.published && r.start) o.was = { start: r.start, end: r.end }; }
    else if (r.today && r.published && r.start) {
      if (!o.start || r.start < o.start) o.start = r.start;
      if (r.end && (!o.end || r.end > o.end)) o.end = r.end;
    }
    rota.set(id, o);
  }
  return {
    due(staffId, usual) {
      const id = Number(staffId), o = rota.get(id);
      let r;
      const mine = parts.get(id) || [];
      if (o && o.start) r = { start: o.start, end: o.end };
      // Approving a half day marks the whole shift away (rota-absence-sync), so then the half decides, not the mark.
      else if (o && o.away && mine.length && !mine.includes('all')) r = o.was;
      else if (o && (o.away || o.published)) r = null;
      return dueHours(usual, r, mine);
    },
  };
}

module.exports = { loadDay, dueHours, partOf };
