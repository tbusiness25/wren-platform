// b572 — the ONE place a task's due band is worked out. A band is based on the EARLIER of due_date
// ("your date") and hard_deadline (the real external deadline) — Postgres LEAST() already ignores
// NULLs and only returns NULL when both are absent, so this is exactly LEAST(due_date, hard_deadline).
// Every route that needs a band (facets, the list a page reads) uses bandSql() so the server and the
// page it feeds never disagree. There is no client-side re-implementation of this rule anywhere —
// pages read `due_band` off the API response instead of recomputing it.
'use strict';

const TZ = 'Europe/London';
const BANDS = ['overdue', 'today', 'this_week', 'next_week', 'this_month', 'later', 'none'];

/** The date a task is actually judged against: the earlier of due_date / hard_deadline, or whichever one is set. */
function effectiveDateSql(alias) {
  return `LEAST(${alias}.due_date, ${alias}.hard_deadline)`;
}

/**
 * SQL CASE expression (Europe/London "today") classifying a task row's due band.
 * "This week" / "next week" both end on a Sunday — today itself is its own band, never folded into "this week".
 */
function bandSql(alias) {
  const d = effectiveDateSql(alias);
  const today = `(now() AT TIME ZONE '${TZ}')::date`;
  const thisWeekEnd = `(${today} + (7 - EXTRACT(ISODOW FROM ${today})::int))`;
  const nextWeekEnd = `(${thisWeekEnd} + 7)`;
  const monthEnd = `((date_trunc('month', ${today}) + interval '1 month - 1 day')::date)`;
  return `(CASE
    WHEN ${d} IS NULL THEN 'none'
    WHEN ${d} < ${today} THEN 'overdue'
    WHEN ${d} = ${today} THEN 'today'
    WHEN ${d} <= ${thisWeekEnd} THEN 'this_week'
    WHEN ${d} <= ${nextWeekEnd} THEN 'next_week'
    WHEN ${d} <= ${monthEnd} THEN 'this_month'
    ELSE 'later'
  END)`;
}

module.exports = { TZ, BANDS, effectiveDateSql, bandSql };
