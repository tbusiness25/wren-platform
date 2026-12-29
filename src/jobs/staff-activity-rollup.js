'use strict';
/**
 * src/jobs/staff-activity-rollup.js — b551 (2026-11-04)
 *
 * Staff usage: time & activity. Rebuilds ladn.staff_activity_daily (staff_id, day, area,
 * active_seconds, page_views, actions) from the b164 UI beacons already in ladn.audit_log
 * (entity_type='ui', action IN page_view/click/session_end/heartbeat).
 *
 * SESSIONISING, per staff per day, events ordered by occurred_at:
 *   - page_view / click / heartbeat: the gap to the NEXT event counts toward the area of
 *     THIS event, capped at 5 minutes (IDLE_CAP_S) — a longer gap means they went idle or
 *     closed the tab without the pagehide beacon firing, so nothing is added for it.
 *   - session_end: closes the session using its own meta.dur_s (the time the tab actually
 *     had focus, measured client-side since page load) rather than a gap to the next event,
 *     capped the same way so one stuck tab can't inflate a day. No gap is propagated FROM a
 *     session_end to whatever comes next — that gap is the start of a new, unrelated session.
 *   - The LAST event of a staff's day, if not a session_end (pagehide never fired — tab killed,
 *     laptop closed), contributes no trailing time. Undercounting here is deliberate: never
 *     invent time nobody is evidenced to have spent.
 *
 * heartbeat events (added by this build to public/js/wren-core.js + wren-shell-v2.js, one per
 * 60s while the tab is visible AND there was input in the last 2 minutes) exist to make the
 * 5-minute idle cap matter less in practice — a genuinely active person now leaves a trail of
 * points roughly 60s apart, not just on navigation/click, so real usage is rarely idle-capped
 * away. They do NOT count toward page_views or actions — only toward active_seconds.
 *
 * page_views = count of 'page_view' events. actions = count of 'click' events. Per-type action
 * breakdowns (what did they click) are read live from audit_log by the usage/team and
 * usage/staff/:id routes in staff-analytics.js — never persisted here, so this table never
 * carries click-label text.
 *
 * Idempotent: DELETE WHERE day=$x, then re-INSERT — safe to re-run after an area-map fix
 * (src/lib/staff-activity-areas.js) without a backfill window drifting from a live one.
 *
 * Wired (one appended line) in editions/ladn/server-unified.js, same pattern as
 * src/jobs/kitchen-watch.js / access-list-sync.js — runs nightly at 02:40 Europe/London
 * (rolls up YESTERDAY, once audit_log for that day is complete) inside the app process,
 * no new crontab line needed.
 */

const { getPool } = require('../db/pool');
const { areaForPath } = require('../lib/staff-activity-areas');

const IDLE_CAP_S = 5 * 60;        // a gap longer than this is idle, not active time
const SESSION_END_CAP_S = 60 * 60; // defensive ceiling on a single session_end's dur_s

function dayBounds(dayStr) {
  return { from: `${dayStr}T00:00:00Z`, to: `${dayStr}T00:00:00Z` }; // `to` used as day+1 via SQL interval below
}

/** Roll up ONE calendar day (UTC date, 'YYYY-MM-DD'). Idempotent. */
async function rollupDay(db, dayStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dayStr)) throw new Error(`rollupDay: bad date "${dayStr}"`);

  const { rows: events } = await db.query(
    `SELECT actor_id, action, occurred_at,
            COALESCE(meta->>'page', '') AS page,
            (meta->>'dur_s')::numeric AS dur_s
       FROM audit_log
      WHERE entity_type = 'ui'
        AND action IN ('page_view', 'click', 'session_end', 'heartbeat')
        AND actor_id IS NOT NULL
        AND occurred_at >= $1::date AND occurred_at < $1::date + interval '1 day'
      ORDER BY actor_id, occurred_at`,
    [dayStr]
  );

  // staff_id -> area -> { active_seconds, page_views, actions }
  const totals = new Map();
  const bump = (staffId, area, field, amount) => {
    if (!totals.has(staffId)) totals.set(staffId, new Map());
    const byArea = totals.get(staffId);
    if (!byArea.has(area)) byArea.set(area, { active_seconds: 0, page_views: 0, actions: 0 });
    byArea.get(area)[field] += amount;
  };

  // 24 Dec 2026 (insight): a session_end adds its own dur_s ON TOP of the gaps already counted inside the same page, so much
  // of the time is counted twice (1 to 23 December on live: 107 hours by the gaps, 233 as stored). Left exactly as it is
  // until settings.staff_usage_count_once is 'true'; then run backfill() once so past days match.
  const once = await require('../lib/signoff').isOn(db, 'staff_usage_count_once').catch(() => false);
  if (once) for (const e of require('../lib/screen-time').sessionise(events)) {
    const area = areaForPath(e.page);
    if (e.action === 'page_view') bump(e.actor_id, area, 'page_views', 1);
    if (e.action === 'click') bump(e.actor_id, area, 'actions', 1);
    if (e.seconds) bump(e.actor_id, area, 'active_seconds', e.seconds);
  }

  let i = once ? events.length : 0;
  while (i < events.length) {
    const e = events[i];
    const next = events[i + 1];
    const area = areaForPath(e.page);

    if (e.action === 'page_view') bump(e.actor_id, area, 'page_views', 1);
    if (e.action === 'click') bump(e.actor_id, area, 'actions', 1);

    if (e.action === 'session_end') {
      const dur = Math.max(0, Math.min(Number(e.dur_s) || 0, SESSION_END_CAP_S));
      bump(e.actor_id, area, 'active_seconds', dur);
      // No gap to `next` propagated — the session is closed.
    } else if (next && next.actor_id === e.actor_id) {
      const gapS = (new Date(next.occurred_at) - new Date(e.occurred_at)) / 1000;
      if (gapS > 0 && gapS <= IDLE_CAP_S) bump(e.actor_id, area, 'active_seconds', gapS);
      // gap > cap, or <= 0 (clock skew) — idle, nothing added.
    }
    // last event of the day for this staff member, not a session_end — no trailing time.

    i++;
  }

  await db.query('DELETE FROM staff_activity_daily WHERE day = $1', [dayStr]);

  const rows = [];
  for (const [staffId, byArea] of totals) {
    for (const [area, t] of byArea) {
      if (!t.active_seconds && !t.page_views && !t.actions) continue;
      rows.push([staffId, dayStr, area, Math.round(t.active_seconds), t.page_views, t.actions]);
    }
  }
  if (rows.length) {
    const values = [];
    const params = [];
    rows.forEach((r, idx) => {
      const base = idx * 6;
      values.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6})`);
      params.push(...r);
    });
    await db.query(
      `INSERT INTO staff_activity_daily (staff_id, day, area, active_seconds, page_views, actions)
       VALUES ${values.join(',')}`,
      params
    );
  }

  return { day: dayStr, staff_count: totals.size, rows_written: rows.length, events_seen: events.length };
}

function* dateRange(fromStr, toStr) {
  let d = new Date(fromStr + 'T00:00:00Z');
  const end = new Date(toStr + 'T00:00:00Z');
  while (d <= end) {
    yield d.toISOString().slice(0, 10);
    d = new Date(d.getTime() + 86400000);
  }
}

/** Roll up every day in [fromStr, toStr] inclusive, sequentially. */
async function backfill(db, fromStr, toStr) {
  const results = [];
  for (const day of dateRange(fromStr, toStr)) {
    results.push(await rollupDay(db, day));
  }
  return results;
}

function londonYesterday() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date()).map(p => [p.type, p.value]));
  const todayLondon = new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00Z`);
  return new Date(todayLondon.getTime() - 86400000).toISOString().slice(0, 10);
}

/**
 * The staff notice promises that a person's daily totals go after 12 months (settings.staff_usage_keep_months, 1 to 24).
 * Until the owner has agreed that notice nothing is removed. Only this derived table is touched, never the audit trail.
 */
async function purgeOld(db, today) {
  if (!(await require('../lib/staff-usage-notice').personFrom(db))) return { removed: 0, waiting: 'the notice is not agreed' };
  const n = parseInt(await require('../lib/signoff').getSetting(db, 'staff_usage_keep_months', '12'), 10), months = n >= 1 && n <= 24 ? n : 12;
  const r = await db.query(`DELETE FROM staff_activity_daily WHERE day < $1::date - make_interval(months => $2::int)`, [today, months]);
  return { months, removed: r.rowCount };
}

/** CLI / cron entrypoint: roll up yesterday (London). */
async function run() {
  const db = getPool();
  const day = londonYesterday();
  const r = await rollupDay(db, day);
  await purgeOld(db, day).catch(e => console.error('[staff-activity-rollup] purge failed:', e.message));
  console.log(`[staff-activity-rollup] ${r.day}: ${r.staff_count} staff, ${r.rows_written} area-rows, ${r.events_seen} events`);
  return r;
}

/** Wired into server-unified.js: fire once a day at 02:40 Europe/London. */
function startStaffActivityRollup() {
  let lastFired = null;
  setInterval(() => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London', hour: 'numeric', minute: 'numeric', hour12: false,
    }).formatToParts(new Date()).map(p => [p.type, p.value]));
    const today = new Date().toDateString();
    if (parseInt(parts.hour, 10) === 2 && parseInt(parts.minute, 10) === 40 && lastFired !== today) {
      lastFired = today;
      run().catch(e => console.error('[staff-activity-rollup] nightly run failed:', e.message));
    }
  }, 60 * 1000);
}

module.exports = { rollupDay, backfill, run, purgeOld, startStaffActivityRollup, IDLE_CAP_S };

if (require.main === module) {
  run().then(() => process.exit(0)).catch(e => { console.error('[staff-activity-rollup] fatal:', e.message); process.exit(2); });
}
