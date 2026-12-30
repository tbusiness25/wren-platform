'use strict';
/**
 * 30 Dec 2026: children.attendance_pct is the figure the school front page, the pupil lists and the school reports show. Only the demos' own seed ever filled it
 * in: a school that took its registers kept "No registers taken yet" on the front page. It is worked out again whenever a mark is saved.
 * This school year's sessions attended out of sessions possible: the same sum as GET /api/attendance-register/stats.
 */
const { PRESENT_CODES, EXCLUDED_CODES } = require('./attendance-codes');
const { academicYearOf, todayYmd } = require('./school-calendar');

/** childIds: the pupils whose marks changed, or null for everybody. Never throws: a saved mark must stay saved. */
async function refreshAttendancePct(db, childIds = null) {
  try {
    const { rowCount } = await db.query(
      `UPDATE children c SET attendance_pct = x.pct
         FROM (SELECT child_id, ROUND(100.0 * COUNT(*) FILTER (WHERE code = ANY($1::text[]))
                                      / NULLIF(COUNT(*) FILTER (WHERE code IS NOT NULL AND NOT (code = ANY($2::text[]))), 0), 1) AS pct
                 FROM attendance_register
                WHERE date >= $3::date AND ($4::int[] IS NULL OR child_id = ANY($4::int[]))
                GROUP BY child_id) x
        WHERE x.child_id = c.id AND x.pct IS NOT NULL AND c.attendance_pct IS DISTINCT FROM x.pct`,
      [[...PRESENT_CODES], [...EXCLUDED_CODES], academicYearOf(todayYmd()).slice(0, 4) + '-09-01', childIds ? childIds.map(Number) : null]);
    return rowCount;
  } catch (e) { console.warn('attendance figure not refreshed:', e.message); return 0; }
}

module.exports = { refreshAttendancePct };
