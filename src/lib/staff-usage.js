'use strict';
/**
 * src/lib/staff-usage.js — b551 (2026-11-04)
 *
 * The maths behind "Staff usage: time & activity" — shared by two routers that
 * sit on opposite sides of the Roost gate:
 *   - src/routes/staff-analytics.js  → /usage/team, /usage/staff/:id (manager /
 *     staff.usage.view only — this path is in ROOST_ONLY_PREFIXES in
 *     server-unified.js, which blocks the WHOLE /api/staff-analytics mount for
 *     anyone not Roost-authorised, regardless of the route's own gate).
 *   - src/routes/reflections.js      → /my-time (EY "My performance" tab, own
 *     row only — NOT behind the Roost gate, same as its existing /my-stats).
 *
 * Reads ladn.staff_activity_daily, rebuilt nightly by
 * src/jobs/staff-activity-rollup.js from the b164 UI beacons already in
 * audit_log. Pure statistics — no "staffing-accountability quotas" exist
 * anywhere in this codebase to reuse (checked: no such settings keys, no such
 * table, no such memory file — see /app/ladn-ready/logs/b551.NOTES.md),
 * so "too little / too much" is computed against the TEAM MEDIAN for the
 * window, not a fixed target.
 */

const { AREAS: USAGE_AREAS } = require('./staff-activity-areas');

const USAGE_STALE_DAYS = 10;        // no activity in a team-normal area for this long → flagged
const USAGE_MEDIAN_FLOOR_H = 0.5;   // ignore areas the team barely touches at all, in either direction

function usageWeekStart(dayStr) {
  const d = new Date(dayStr + 'T00:00:00Z');
  const dow = d.getUTCDay();
  d.setUTCDate(d.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
  return d.toISOString().slice(0, 10);
}

async function usageActiveStaff(db) {
  const { rows } = await db.query(`
    SELECT id, first_name || ' ' || last_name AS name, role
    FROM staff WHERE is_active = true AND COALESCE(is_demo, false) = false ORDER BY first_name, last_name`);
  return rows;
}

/** Load staff_activity_daily rows for [fromStr, toStr] and fold into a per-staff structure. */
async function usageLoadRange(db, fromStr, toStr) {
  const { rows } = await db.query(`
    SELECT staff_id, day::text AS day, area, active_seconds, page_views, actions
    FROM staff_activity_daily WHERE day >= $1 AND day <= $2`, [fromStr, toStr]);

  const perStaff = new Map(); // staff_id -> { byArea: Map(area -> {hours,last_day,page_views,actions}), weekly: Map(week_start -> Map(area->hours)) }
  for (const r of rows) {
    if (!perStaff.has(r.staff_id)) perStaff.set(r.staff_id, { byArea: new Map(), weekly: new Map() });
    const rec = perStaff.get(r.staff_id);
    const hrs = Number(r.active_seconds) / 3600;

    if (!rec.byArea.has(r.area)) rec.byArea.set(r.area, { hours: 0, last_day: null, page_views: 0, actions: 0 });
    const a = rec.byArea.get(r.area);
    a.hours += hrs; a.page_views += r.page_views; a.actions += r.actions;
    if (!a.last_day || r.day > a.last_day) a.last_day = r.day;

    const wk = usageWeekStart(r.day);
    if (!rec.weekly.has(wk)) rec.weekly.set(wk, new Map());
    const wkMap = rec.weekly.get(wk);
    wkMap.set(r.area, (wkMap.get(r.area) || 0) + hrs);
  }
  return perStaff;
}

function usageMedianByArea(staffList, perStaff) {
  const out = {};
  for (const area of USAGE_AREAS) {
    const vals = staffList
      .map(s => { const rec = perStaff.get(s.id); return rec && rec.byArea.has(area) ? rec.byArea.get(area).hours : 0; })
      .sort((a, b) => a - b);
    const n = vals.length;
    out[area] = n ? (n % 2 ? vals[(n - 1) / 2] : (vals[n / 2 - 1] + vals[n / 2]) / 2) : 0;
  }
  return out;
}

function usageFlagsFor(rec, medianByArea, toStr) {
  const flags = [];
  for (const area of USAGE_AREAS) {
    const median = medianByArea[area] || 0;
    if (median < USAGE_MEDIAN_FLOOR_H) continue; // the team barely uses this area — nothing to flag against
    const a = rec && rec.byArea.get(area);
    const hours = a ? a.hours : 0;
    const lastDay = a ? a.last_day : null;
    const daysSince = lastDay ? Math.round((new Date(toStr) - new Date(lastDay)) / 86400000) : null;
    if (daysSince === null || daysSince > USAGE_STALE_DAYS) {
      flags.push({
        type: 'stale', area, days_since: daysSince,
        detail: daysSince == null ? `No ${area} activity recorded in this window` : `No ${area} activity in ${daysSince} days`,
      });
    }
    if (hours >= median * 2) {
      const ratio = Math.round((hours / median) * 10) / 10;
      flags.push({ type: 'high', area, ratio, detail: `${ratio}× the team median on ${area}` });
    }
  }
  return flags;
}

function usageWeeklySeries(rec, weeks, toStr) {
  const out = [];
  const to = new Date(toStr + 'T00:00:00Z');
  for (let i = weeks - 1; i >= 0; i--) {
    const wk = usageWeekStart(new Date(to.getTime() - i * 7 * 86400000).toISOString().slice(0, 10));
    const byArea = {};
    let total = 0;
    const wkMap = rec && rec.weekly.get(wk);
    for (const area of USAGE_AREAS) {
      const h = wkMap ? (wkMap.get(area) || 0) : 0;
      if (h) byArea[area] = Math.round(h * 100) / 100;
      total += h;
    }
    out.push({ week_start: wk, total_hours: Math.round(total * 100) / 100, by_area: byArea });
  }
  return out;
}

async function usageClockedHours(db, staffId, fromStr, toStr) {
  try {
    const { rows } = await db.query(`
      SELECT event_type, event_time FROM staff_clock_events
      WHERE staff_id = $1 AND event_time >= $2::date AND event_time < $3::date + interval '1 day'
      ORDER BY event_time`, [staffId, fromStr, toStr]);
    let total = 0, openIn = null;
    for (const r of rows) {
      if (r.event_type === 'clock_in') openIn = new Date(r.event_time);
      else if (r.event_type === 'clock_out' && openIn) { total += (new Date(r.event_time) - openIn) / 3600000; openIn = null; }
    }
    return Math.round(total * 10) / 10;
  } catch (e) { return null; }
}

async function usageActionsByType(db, staffId, fromStr, toStr) {
  const { rows } = await db.query(`
    SELECT COALESCE(meta->>'label', '(unlabelled)') AS label, count(*)::int AS n
    FROM audit_log
    WHERE entity_type = 'ui' AND action = 'click' AND actor_id = $1
      AND occurred_at >= $2::date AND occurred_at < $3::date + interval '1 day'
    GROUP BY 1 ORDER BY n DESC LIMIT 15`, [staffId, fromStr, toStr]);
  return rows;
}

function usageRangeFor(weeks) {
  const to = new Date();
  const toStr = to.toISOString().slice(0, 10);
  const fromStr = new Date(to.getTime() - weeks * 7 * 86400000).toISOString().slice(0, 10);
  return { fromStr, toStr };
}

/** Full detail for ONE person — used by /usage/me, /usage/staff/:id and reflections' /my-time. */
async function computePersonUsage(db, staffId, weeks) {
  const { fromStr, toStr } = usageRangeFor(weeks);
  const staffList = await usageActiveStaff(db);
  const subject = staffList.find(s => s.id === staffId);
  const perStaff = await usageLoadRange(db, fromStr, toStr);
  const rec = perStaff.get(staffId);
  const medianByArea = usageMedianByArea(staffList, perStaff);

  const byArea = {};
  let totalHours = 0;
  for (const area of USAGE_AREAS) {
    const a = rec && rec.byArea.get(area);
    if (!a) continue;
    byArea[area] = {
      hours: Math.round(a.hours * 100) / 100,
      page_views: a.page_views,
      actions: a.actions,
      last_active: a.last_day,
      team_median_hours: Math.round((medianByArea[area] || 0) * 100) / 100,
    };
    totalHours += a.hours;
  }

  const [actionsByType, clockedHours] = await Promise.all([
    usageActionsByType(db, staffId, fromStr, toStr),
    usageClockedHours(db, staffId, fromStr, toStr),
  ]);

  return {
    subject: subject ? { staff_id: subject.id, name: subject.name, role: subject.role } : { staff_id: staffId },
    range: { from: fromStr, to: toStr, weeks },
    total_hours: Math.round(totalHours * 100) / 100,
    by_area: byArea,
    weekly: usageWeeklySeries(rec, weeks, toStr),
    flags: usageFlagsFor(rec, medianByArea, toStr),
    actions_by_type: actionsByType,
    time_in_wren_vs_clocked: {
      wren_hours: Math.round(totalHours * 100) / 100,
      clocked_hours: clockedHours,
      note: '"Time in Wren" is active screen time in the app, not a timesheet — it will never equal clocked hours.',
    },
  };
}

/** Team heatmap + flags + movers — used by /usage/team. */
async function computeTeamUsage(db, weeks) {
  const { fromStr, toStr } = usageRangeFor(weeks);
  const staffList = await usageActiveStaff(db);
  const perStaff = await usageLoadRange(db, fromStr, toStr);
  const medianByArea = usageMedianByArea(staffList, perStaff);

  const byStaff = staffList.map(s => {
    const rec = perStaff.get(s.id);
    const byArea = {};
    let totalHours = 0;
    for (const area of USAGE_AREAS) {
      const a = rec && rec.byArea.get(area);
      const hours = a ? a.hours : 0;
      byArea[area] = Math.round(hours * 100) / 100;
      totalHours += hours;
    }
    return {
      staff_id: s.id, name: s.name, role: s.role,
      total_hours: Math.round(totalHours * 100) / 100,
      by_area: byArea,
      flags: usageFlagsFor(rec, medianByArea, toStr),
    };
  }).sort((a, b) => b.total_hours - a.total_hours);

  // Biggest movers: most-recent 4 weeks vs the 4 weeks before that, per staff per area.
  const movers = [];
  for (const s of staffList) {
    const rec = perStaff.get(s.id);
    if (!rec) continue;
    const wks = [...rec.weekly.keys()].sort();
    const recentWks = wks.slice(-4), priorWks = wks.slice(-8, -4);
    const sumArea = (wkList, area) => wkList.reduce((acc, w) => acc + (rec.weekly.get(w).get(area) || 0), 0);
    for (const area of USAGE_AREAS) {
      const recentH = sumArea(recentWks, area), priorH = sumArea(priorWks, area);
      const delta = recentH - priorH;
      if (Math.abs(delta) < 0.5) continue;
      movers.push({
        staff_id: s.id, name: s.name, area,
        recent_4w_hours: Math.round(recentH * 100) / 100,
        prior_4w_hours: Math.round(priorH * 100) / 100,
        delta_hours: Math.round(delta * 100) / 100,
      });
    }
  }
  movers.sort((a, b) => Math.abs(b.delta_hours) - Math.abs(a.delta_hours));

  const medianRounded = {};
  for (const area of USAGE_AREAS) medianRounded[area] = Math.round((medianByArea[area] || 0) * 100) / 100;

  return {
    range: { from: fromStr, to: toStr, weeks },
    areas: USAGE_AREAS,
    team_median_by_area: medianRounded,
    by_staff: byStaff,
    biggest_movers: movers.slice(0, 10),
    note: 'Comparisons are against the TEAM MEDIAN for this window — there is no separate staffing-accountability quota set in Wren to compare against.',
  };
}

module.exports = { computePersonUsage, computeTeamUsage, USAGE_AREAS, USAGE_STALE_DAYS, USAGE_MEDIAN_FLOOR_H };
