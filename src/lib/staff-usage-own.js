'use strict';
/**
 * staff-usage-own.js (24 Dec 2026, night build "insight") — ONE person's time in Wren, by part of the app, for the days since
 * the staff notice was agreed. The same answer goes to the person (Seed, My record) and to a manager who has given a
 * reason (staff-usage-notice.js). Before the notice is agreed neither can open it.
 *
 * The table managers have today (b551: staff-usage.js, Staff performance → Time & activity) is a separate thing and is left as
 * it is. Left out of THIS view on purpose: colleagues' averages, "no activity in 12 days", what somebody pressed most (a
 * button's words can hold a child's name), and screen hours beside clocked hours.
 */
const { AREAS_IN_DETAIL: USAGE_AREAS, areaInDetail } = require('./staff-activity-areas');
const { sessionise } = require('./screen-time');
const S = require('./signoff');
const r2 = (x) => Math.round(x * 100) / 100;
const NOTE = '"Time in Wren" is time on a screen in the app. It is not a timesheet and it is not a measure of work: most of the job happens away from a screen.';

const weekStart = (ymd) => S.addDays(ymd, -((new Date(ymd + 'T00:00:00Z').getUTCDay() + 6) % 7));

/** opts.from: the first day it may cover (the day the notice was agreed, for a manager). The person's own view has none. */
async function computePersonUsage(db, staffId, weeks, opts = {}) {
  const to = S.addDays(opts.today || S.londonYmd(new Date()), -1);
  let from = S.addDays(weekStart(to), -7 * (weeks - 1));
  if (opts.from && opts.from > from) from = opts.from;
  const { rows: [who] } = await db.query(`SELECT id, btrim(concat_ws(' ', first_name, last_name)) AS name, role FROM staff WHERE id = $1`, [staffId]);
  const { rows: seen } = from > to ? { rows: [] } : await db.query(
    `SELECT actor_id, action, COALESCE(meta->>'page', '') AS page, occurred_at, (occurred_at AT TIME ZONE 'Europe/London')::date::text AS day FROM audit_log
      WHERE entity_type = 'ui' AND action IN ('page_view', 'click', 'session_end', 'heartbeat') AND actor_id = $1
        AND occurred_at >= ($2::date::timestamp AT TIME ZONE 'Europe/London') AND occurred_at < (($3::date + 1)::timestamp AT TIME ZONE 'Europe/London') ORDER BY occurred_at, id`, [staffId, from, to]);
  const london = new Map(seen.map(e => [new Date(e.occurred_at).getTime(), e.day]));
  const rows = sessionise(seen).filter(e => e.seconds).map(e => ({ day: london.get(e.at), area: areaInDetail(e.page), s: e.seconds }));
  const area = {}, week = new Map(), days = new Set();
  for (const r of rows) {
    const h = Number(r.s) / 3600; if (!h) continue;
    days.add(r.day);
    const a = area[r.area] = area[r.area] || { hours: 0, last_active: null }; a.hours += h; if (!a.last_active || r.day > a.last_active) a.last_active = r.day;
    const w = weekStart(r.day), m = week.get(w) || week.set(w, {}).get(w); m[r.area] = (m[r.area] || 0) + h;
  }
  const total = Object.values(area).reduce((x, a) => x + a.hours, 0);
  const by_area = {}; for (const a of USAGE_AREAS) if (area[a]) by_area[a] = { hours: r2(area[a].hours), last_active: area[a].last_active };
  const weekly = []; for (let w = weekStart(from); w <= to; w = S.addDays(w, 7)) { const m = week.get(w) || {}; weekly.push({ week_start: w, total_hours: r2(Object.values(m).reduce((x, h) => x + h, 0)), by_area: Object.fromEntries(Object.entries(m).map(([a, h]) => [a, r2(h)])) }); }
  return {
    subject: who ? { staff_id: who.id, name: who.name, role: who.role } : { staff_id: staffId },
    range: { from, to, weeks }, days_used: days.size, total_hours: r2(total), by_area, weekly,
    finished: from > to ? null : await require('./staff-workload').finished(db, from, to, staffId),
    note: NOTE,
  };
}

module.exports = { computePersonUsage, USAGE_AREAS, NOTE };
