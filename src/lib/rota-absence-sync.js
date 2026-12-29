'use strict';
/**
 * rota-absence-sync — b546 (2026-11-02): an approved absence marks the rota shift absent.
 *
 * WHY THIS EXISTS. `POST /api/rota/auto-generate` read `absence_requests` once, at the
 * moment it generated the week, and nothing has ever touched `rota_shifts.is_absent`
 * again. So:
 *   * An absence approved AFTER the week was generated left the person on the rota, and
 *     — because src/lib/offratio.js and rota.js's windowPresence() both count a shift
 *     unless `is_absent` — counted them in ratio on a day they were not in the building.
 *     That is the ratio figure being wrong in the direction that matters.
 *   * `ladn.hr_absences` was never read by the rota at all. That is the BrightHR table
 *     (2,944 rows back to 2018, 16 BrightHR type strings) and the one the nightly
 *     BrightHR sync and the b546 absence importer write to. Only 174 of those rows have
 *     a matching `absence_requests` row, so the rota was blind to most booked leave.
 *
 * THE TWO TABLES AND THEIR PRECEDENCE. Wren keeps absence in two places and they are not
 * reconciled (see memory project-brighthr-completeness-b229). `absence_requests` is the
 * operational table — a request someone made in Wren, with a status. `hr_absences` is the
 * BrightHR record. Where both describe the same (staff_id, start_date), the Wren request
 * wins: it is the one a manager acted on. That is the SAME precedence as
 * `/api/absence/all` and services/bradford-factor.js, deliberately — three different
 * answers to "was this person off" is how the gatekeeper and the rota end up disagreeing.
 *
 * WHAT IT WILL NOT DO. It only ever SETS is_absent = true. It never clears one, because a
 * manager marking someone absent on the grid is a fact this module does not know about
 * and must not overwrite. A cancelled absence is therefore un-marked by hand, on purpose.
 */

// BrightHR's absence_type strings → whether the person is out of the building.
// Everything in hr_absences means "not at work" except the ones that explicitly do not:
// a public holiday is handled by the rota's own bank-holiday path (with the staff member's
// work_patterns.public_holiday_handling), so double-counting it here would mark a shift
// absent on a day the pattern says they work.
const NOT_AN_ABSENCE = new Set(['public holiday', 'bank holiday']);

/**
 * Every (staff_id, date) that an approved/recorded absence covers in [from, to].
 * Returns Map<staff_id, Map<'YYYY-MM-DD', { type, table, parts }>>. parts: [{ start, end, half, days, hours }].
 * Counts and dates only — no `reason`, no `notes`, no `description` is read.
 */
async function absenceDaysInRange(db, fromIso, toIso) {
  const { rows } = await db.query(
    `SELECT staff_id, absence_type, start_date::text AS start_date,
            COALESCE(end_date, start_date)::text AS end_date, 'request' AS src,
            half_day, COALESCE(days_count, duration_days)::float AS days, duration_hours::float AS hours
       FROM absence_requests
      WHERE status = 'approved' AND staff_id IS NOT NULL
        AND start_date <= $2::date AND COALESCE(end_date, start_date) >= $1::date
      UNION ALL
     SELECT h.staff_id, h.absence_type, h.start_date::text,
            COALESCE(h.end_date, h.start_date)::text, 'brighthr',
            NULL::text, h.duration_days::float, h.duration_hours::float
       FROM hr_absences h
      WHERE h.staff_id IS NOT NULL
        AND h.start_date <= $2::date AND COALESCE(h.end_date, h.start_date) >= $1::date
        AND NOT EXISTS (
          SELECT 1 FROM absence_requests a
           WHERE a.staff_id = h.staff_id AND a.start_date = h.start_date
             AND a.status = 'approved')`,
    [fromIso, toIso]
  );

  const byStaff = new Map();
  for (const r of rows) {
    if (NOT_AN_ABSENCE.has(String(r.absence_type || '').trim().toLowerCase())) continue;
    if (!byStaff.has(r.staff_id)) byStaff.set(r.staff_id, new Map());
    const m = byStaff.get(r.staff_id);
    // Clamp to the window before walking, so a year-long maternity row does not
    // iterate 365 times for a one-week question.
    let cur = r.start_date > fromIso ? r.start_date : fromIso;
    const end = r.end_date < toIso ? r.end_date : toIso;
    while (cur <= end) {
      // A Wren request overwrites a BrightHR row for the same day (precedence above).
      if (r.src === 'request' || !m.has(cur)) {
        // `parts` (27 Dec 2026): every row of the winning table for that day, so a half day can be told from a whole one.
        const had = m.get(cur);
        const parts = had && had.table === r.src ? had.parts : [];
        parts.push({ start: r.start_date, end: r.end_date, half: r.half_day || null, days: r.days ?? null, hours: r.hours ?? null });
        m.set(cur, { type: r.absence_type, table: r.src, parts });
      }
      const d = new Date(cur + 'T00:00:00Z');
      d.setUTCDate(d.getUTCDate() + 1);
      cur = d.toISOString().slice(0, 10);
    }
  }
  return byStaff;
}

/**
 * Mark every rota shift in [fromIso, toIso] absent where an absence covers it.
 * Returns { checked, marked, staff_affected } — counts only.
 */
async function syncAbsences(db, fromIso, toIso) {
  const byStaff = await absenceDaysInRange(db, fromIso, toIso);
  if (!byStaff.size) return { checked: 0, marked: 0, staff_affected: 0 };

  // One statement per staff member, their dates as an array. Cheaper than a row-per-day
  // UPDATE and it keeps the "only ever set true" guard visible in the WHERE clause.
  let marked = 0, affected = 0;
  for (const [staffId, days] of byStaff) {
    const dates = [...days.keys()];
    if (!dates.length) continue;
    const { rowCount } = await db.query(
      `UPDATE rota_shifts
          SET is_absent = true,
              notes = COALESCE(NULLIF(notes, ''), 'Absent (' || $3 || ')')
        WHERE staff_id = $1
          AND shift_date = ANY($2::date[])
          AND COALESCE(is_absent, false) = false`,
      [staffId, dates, days.get(dates[0]).type || 'leave']
    );
    if (rowCount) { marked += rowCount; affected++; }
  }
  return { checked: byStaff.size, marked, staff_affected: affected };
}

/** The Monday of the ISO week containing `dateIso`, then Monday..Sunday as a range. */
function weekRange(dateIso) {
  const d = new Date(dateIso + 'T00:00:00Z');
  const dow = d.getUTCDay();                       // 0=Sun
  d.setUTCDate(d.getUTCDate() - ((dow + 6) % 7));  // back to Monday
  const from = d.toISOString().slice(0, 10);
  d.setUTCDate(d.getUTCDate() + 6);
  return { from, to: d.toISOString().slice(0, 10) };
}

/** Sync just the week containing `dateIso`. Used on the rota week load. */
async function syncWeek(db, dateIso) {
  const { from, to } = weekRange(dateIso);
  return syncAbsences(db, from, to);
}

module.exports = { absenceDaysInRange, syncAbsences, syncWeek, weekRange, NOT_AN_ABSENCE };
