'use strict';
/**
 * bughunt2-1124 roles — who is "the deputy" when routing a notification / task / escalation.
 *
 * Code all over Wren looks for staff.role = 'deputy_manager'. Other editions and the demos
 * use that role, but LADN prod has NOBODY in it: the deputy manager (the deputy) is role
 * 'room_leader' with job_title 'Deputy Manager'. So every "tell the deputy" lookup on prod
 * reached nobody, or only the manager.
 *
 * Rule (same in SQL and JS):
 *   1. anyone active with role = 'deputy_manager'  (unchanged behaviour where the role is used)
 *   2. only if there is nobody in that role: active staff whose job title says
 *      "Deputy Manager" / "Deputy Head".
 *
 * This is ROUTING only. It grants nothing — permission gates still read staff.role.
 * job_title is read via to_jsonb(row) so the fragment works on schemas without that column
 * (demo_primary / demo_secondary).
 */

const TITLE_RE = 'deputy[[:space:]]*(manager|head)';

/** SQL boolean for "row `alias` is the deputy". Uses the unqualified `staff` table (search_path). */
function deputyWhere(alias = 'staff') {
  return `(${alias}.role = 'deputy_manager' OR (
            NOT EXISTS (SELECT 1 FROM staff dep0 WHERE dep0.is_active = true AND dep0.role = 'deputy_manager')
            AND (to_jsonb(${alias}) ->> 'job_title') ~* '${TITLE_RE}'))`;
}

/** Active deputy staff ids, lowest id first. `except` = ids to leave out (e.g. the person themself). */
async function deputyIds(db, { except = [] } = {}) {
  try {
    const { rows } = await db.query(
      `SELECT s.id FROM staff s
        WHERE s.is_active = true AND ${deputyWhere('s')}
          AND NOT (s.id = ANY($1::int[]))
        ORDER BY s.id`, [except.map(Number)]);
    return rows.map(r => Number(r.id));
  } catch (_) {
    return [];
  }
}

module.exports = { deputyWhere, deputyIds, TITLE_RE };
