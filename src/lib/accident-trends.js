'use strict';

const T = require('./lookback-terms');

// ── type classification ───────────────────────────────────────────────────────
// Read from the real distinct values on prod/dev (2026-11-16): 'Accident',
// 'Incident', 'Minor accident', 'Minor incident', 'accident', 'minor_injury'.
// An injury of any severity is an ACCIDENT; a behaviour/other event is an
// INCIDENT. Classify by matching the word itself, never a hard-coded list of
// the exact strings seen today — a new value added later still lands somewhere
// sensible instead of silently falling into "other".
function classifyType(incidentType) {
  const s = String(incidentType || '').toLowerCase();
  if (/accident|injury/.test(s)) return 'accident';
  if (/incident/.test(s)) return 'incident';
  return 'other';
}

const AGE_BANDS = [
  { max: 11, label: '0–11m' },
  { max: 23, label: '12–23m' },
  { max: 35, label: '24–35m' },
  { max: 47, label: '36–47m' },
  { max: 59, label: '48–59m' },
  { max: Infinity, label: '60m+' },
];
function ageBandOf(months) {
  if (months == null || months < 0) return 'Unknown';
  return (AGE_BANDS.find(b => months <= b.max) || AGE_BANDS[AGE_BANDS.length - 1]).label;
}

function pad(n) { return String(n).padStart(2, '0'); }

/** incident_time (pg TIME, 'HH:MM:SS' or null) → a 30-minute bucket label. */
function hourBucket(timeStr) {
  if (!timeStr) return 'Not recorded';
  const m = /^(\d{1,2}):(\d{2})/.exec(String(timeStr));
  if (!m) return 'Not recorded';
  const h = Math.min(23, parseInt(m[1], 10));
  const half = parseInt(m[2], 10) >= 30 ? 30 : 0;
  return `${pad(h)}:${pad(half)}`;
}

/** incident_date (YYYY-MM-DD) → 'Mon'..'Sun'. */
function dowOf(dateYmd) {
  if (!dateYmd) return 'Not recorded';
  return new Date(dateYmd + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' });
}

function pct(n, total) { return total > 0 ? Math.round((n / total) * 1000) / 10 : null; }

/** b595 review: re-sort a bucket list, keeping 'Not recorded' last. */
function inOrder(list, cmp) {
  const miss = list.filter(x => x.key === 'Not recorded');
  return list.filter(x => x.key !== 'Not recorded').sort(cmp).concat(miss);
}
function dowRank(k) {
  const i = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].indexOf(String(k || '').slice(0, 3).toLowerCase());
  return i < 0 ? 99 : i;
}

function bucketCounts(rows, keyFn, labelForMissing) {
  const map = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    const key = (k == null || k === '') ? (labelForMissing || 'Not recorded') : k;
    map.set(key, (map.get(key) || 0) + 1);
  }
  const total = rows.length;
  return [...map.entries()]
    .map(([key, count]) => ({ key, count, pct: pct(count, total) }))
    .sort((a, b) => b.count - a.count);
}

// ── term / half-term window resolution ────────────────────────────────────────

/** All term + half windows school_terms knows about, chronological. Read-only. */
async function termWindows(db) {
  const { rows } = await db.query(
    `SELECT academic_year, term, half, name, start_date, end_date
       FROM school_terms ORDER BY start_date`);
  const halves = rows.map(r => ({
    type: 'half',
    key: `half:${r.academic_year}:${r.term}:${r.half}`,
    label: `${r.name || (r.term + ' ' + r.half)} (${r.academic_year})`,
    academic_year: r.academic_year, term: r.term, half: r.half,
    start: T.ymd(r.start_date), end: T.ymd(r.end_date),
    source: 'ladn.school_terms',
  }));
  const byTerm = new Map();
  for (const h of halves) {
    const tk = `${h.academic_year}:${h.term}`;
    if (!byTerm.has(tk)) byTerm.set(tk, { academic_year: h.academic_year, term: h.term, start: h.start, end: h.end });
    const cur = byTerm.get(tk);
    if (h.start < cur.start) cur.start = h.start;
    if (h.end > cur.end) cur.end = h.end;
  }
  const terms = [...byTerm.values()]
    .map(t => ({
      type: 'term',
      key: `term:${t.academic_year}:${t.term}`,
      label: `${t.term} (${t.academic_year})`,
      academic_year: t.academic_year, term: t.term,
      start: t.start, end: t.end,
      source: 'ladn.school_terms (both halves)',
    }))
    .sort((a, b) => a.start < b.start ? -1 : 1);
  if (!terms.length) {
    // No school_terms data at all on this edition — fall back to the fixed
    // statutory boundaries so the feature still works, just without halves.
    const today = T.todayYmd();
    const span = T.termSpine(today.slice(0, 4) + '-09-01', today);
    for (const t of span) {
      terms.push({
        type: 'term', key: `term:${t.academic_year}:${t.term}`, label: t.label,
        academic_year: t.academic_year, term: t.term, start: t.start, end: t.end,
        source: 'statutory term boundaries (no ladn.school_terms rows)',
      });
    }
  }
  return { terms, halves };
}

/** The window immediately before `windowKey` in its own list (term or half), or null. */
function previousWindow(list, windowKey) {
  const i = list.findIndex(w => w.key === windowKey);
  if (i <= 0) return null;
  return list[i - 1];
}

/** Find a term or half window by its exact key, across both lists. */
function findWindow(windows, key) {
  return windows.terms.find(t => t.key === key) || windows.halves.find(h => h.key === key) || null;
}

// ── the stats engine, for one date range ──────────────────────────────────────

/**
 * @param {object} db
 * @param {string} from  'YYYY-MM-DD' inclusive
 * @param {string} to    'YYYY-MM-DD' inclusive
 * @returns {Promise<object>} the full stats object for that window — no names.
 */
async function computeWindowStats(db, from, to) {
  const { rows } = await db.query(`
    SELECT i.id, i.child_id, i.incident_date::text AS incident_date, i.incident_time::text AS incident_time,
           i.incident_type, i.location, i.body_map_area, i.injury_nature,
           i.specified_injury, i.specified_injury_type, i.hospital_transfer,
           i.manager_reviewed_at, i.manager_sign_off_at,
           i.parent_signature_requested, i.parent_signed_at, i.created_at,
           c.date_of_birth::text AS date_of_birth,
           UPPER(LEFT(c.first_name,1)) || '.' || UPPER(LEFT(c.last_name,1)) || '.' AS initials,
           COALESCE(
             (SELECT b.room_id FROM child_bookings b
                WHERE b.child_id = i.child_id AND b.is_active = true
                  AND b.start_date <= i.incident_date
                  AND (b.end_date IS NULL OR b.end_date >= i.incident_date)
                ORDER BY b.start_date DESC, b.id DESC LIMIT 1),
             c.room_id
           ) AS derived_room_id,
           (SELECT 1 FROM child_bookings b
              WHERE b.child_id = i.child_id AND b.is_active = true
                AND b.start_date <= i.incident_date
                AND (b.end_date IS NULL OR b.end_date >= i.incident_date)
              LIMIT 1) IS NULL AS used_current_room
      FROM incidents i
      JOIN children c ON c.id = i.child_id
     WHERE i.incident_date BETWEEN $1 AND $2
  `, [from, to]);

  const { rows: roomRows } = await db.query(`SELECT id, name FROM rooms`);
  const roomName = new Map(roomRows.map(r => [r.id, r.name]));

  const { rows: attRows } = await db.query(
    `SELECT count(*)::int AS n FROM attendance WHERE date BETWEEN $1 AND $2 AND absent IS NOT TRUE`, [from, to]);
  const attendanceDays = attRows[0].n;

  const total = rows.length;
  const typeOf = r => classifyType(r.incident_type);
  const accidents = rows.filter(r => typeOf(r) === 'accident').length;
  const incidentsN = rows.filter(r => typeOf(r) === 'incident').length;
  const other = total - accidents - incidentsN;

  const headInjuryRows = rows.filter(r =>
    // b595 review: 'headache' is not a head injury; 'forehead' / 'back of head' are.
    [r.body_map_area, r.specified_injury_type].some(v => /head/i.test(v || '') && !/headache/i.test(v || '')));
  const needingDoctorOrHospital = rows.filter(r => r.hospital_transfer === true || r.specified_injury === true);

  const unsignedForms = rows.filter(r => r.parent_signature_requested === true && !r.parent_signed_at);

  const signOffHours = rows
    .filter(r => r.parent_signed_at && r.created_at)
    .map(r => (new Date(r.parent_signed_at) - new Date(r.created_at)) / 3600000)
    .filter(h => Number.isFinite(h) && h >= 0)
    .sort((a, b) => a - b);
  const avgSignOffHours = signOffHours.length
    ? Math.round((signOffHours.reduce((a, b) => a + b, 0) / signOffHours.length) * 10) / 10 : null;
  const medianSignOffHours = signOffHours.length
    ? Math.round(signOffHours[Math.floor(signOffHours.length / 2)] * 10) / 10 : null;

  const repeatMap = new Map();
  for (const r of rows) {
    if (!repeatMap.has(r.child_id)) repeatMap.set(r.child_id, { child_id: r.child_id, initials: r.initials, count: 0 });
    repeatMap.get(r.child_id).count++;
  }
  const repeatChildren = [...repeatMap.values()].filter(c => c.count >= 3).sort((a, b) => b.count - a.count);

  const usedCurrentRoomCount = rows.filter(r => r.used_current_room).length;

  const missingLocation = rows.filter(r => !r.location).length;
  const missingBodyArea = rows.filter(r => !r.body_map_area).length;
  const missingInjuryNature = rows.filter(r => !r.injury_nature).length;

  return {
    totals: {
      count: total,
      accidents, incidents: incidentsN, other,
      attendance_days: attendanceDays,
      rate_per_100: (total > 0 && attendanceDays > 0) ? Math.round((total / attendanceDays) * 1000) / 10 : null,
    },
    // b595 review (17 Nov): "Accident" and "accident" are one type; hours and days read in order.
    by_type: bucketCounts(rows, r => { const t = String(r.incident_type || '').trim().replace(/_/g, ' ').toLowerCase(); return t ? t.charAt(0).toUpperCase() + t.slice(1) : null; }),
    by_hour: inOrder(bucketCounts(rows, r => hourBucket(r.incident_time)), (a, b) => String(a.key).localeCompare(String(b.key))),
    by_dow: inOrder(bucketCounts(rows, r => dowOf(r.incident_date)), (a, b) => dowRank(a.key) - dowRank(b.key)),
    by_room: bucketCounts(rows, r => roomName.get(r.derived_room_id) || 'Unknown room'),
    by_location: bucketCounts(rows, r => r.location),
    by_body_area: bucketCounts(rows, r => r.body_map_area),
    by_age_band: bucketCounts(rows, r => ageBandOf(T.ageMonthsOn(r.date_of_birth, r.incident_date))),
    repeat_children: repeatChildren,
    head_injuries: { count: headInjuryRows.length, needing_doctor_or_hospital: needingDoctorOrHospital.length },
    unsigned_parent_forms: { count: unsignedForms.length },
    sign_off_time: { avg_hours: avgSignOffHours, median_hours: medianSignOffHours, n: signOffHours.length },
    data_quality: {
      total,
      missing_location_pct: pct(missingLocation, total),
      missing_body_area_pct: pct(missingBodyArea, total),
      missing_injury_nature_pct: pct(missingInjuryNature, total),
      room_derived_from_current_profile_only_pct: pct(usedCurrentRoomCount, total),
    },
  };
}

/**
 * The full report for one window, current vs its previous equivalent.
 * @param {object} opts { from, to, compareFrom, compareTo, label, windowKey, scope }
 */
async function buildReport(db, opts) {
  const { from, to, compareFrom, compareTo, label, windowKey, scope } = opts;
  const current = await computeWindowStats(db, from, to);
  const previous = (compareFrom && compareTo) ? await computeWindowStats(db, compareFrom, compareTo) : null;
  const changePct = (previous && previous.totals.count > 0)
    ? Math.round(((current.totals.count - previous.totals.count) / previous.totals.count) * 1000) / 10
    : null;
  return {
    // Top-level, not just meta.window_key — this is what the unique index
    // (migrations/2026-11-16-b595-accident-trends.sql) and every lookup query
    // (content->>'window_key') key off. null for an ad hoc "Generate now" range,
    // which the partial index deliberately never dedupes against.
    window_key: windowKey || null,
    meta: {
      window_key: windowKey || null,
      scope: scope || 'custom',
      label: label || `${from} to ${to}`,
      from, to,
      compare_from: compareFrom || null, compare_to: compareTo || null,
      generated_at: new Date().toISOString(),
    },
    current, previous,
    change_pct: changePct,
  };
}

function halfTermIsAlarming(report) {
  const cur = report.current.totals.count;
  const prev = report.previous ? report.previous.totals.count : null;
  const headInj = report.current.head_injuries.count;
  if (headInj >= 3) return true;
  if (prev == null) return false;
  if (prev === 0) return cur > 0;
  return cur >= prev * 1.5;
}

/** A plain-English 5-line summary from the local model only. Null if unavailable. */
async function generateSummary(report) {
  let sovereign;
  try { sovereign = require('./sovereign-model'); } catch (_) { return null; }
  try {
    await sovereign.assertSovereign();
  } catch (e) {
    console.warn('[accident-trends] local model unavailable, skipping summary:', e.message);
    return null;
  }
  const c = report.current, p = report.previous;
  const facts = {
    period: report.meta.label,
    total_accidents_and_incidents: c.totals.count,
    accidents: c.totals.accidents, incidents: c.totals.incidents,
    rate_per_100_attendance_days: c.totals.rate_per_100,
    previous_period_total: p ? p.totals.count : null,
    change_pct: report.change_pct,
    top_types: c.by_type.slice(0, 3),
    top_rooms: c.by_room.slice(0, 3),
    head_injuries: c.head_injuries,
    repeat_children_count: c.repeat_children.length,
    unsigned_parent_forms: c.unsigned_parent_forms.count,
    data_quality: c.data_quality,
  };
  const prompt = `You write short, plain-English summaries of a nursery's accident and incident log for its managers. `
    + `No names are in this data and none should appear in your answer. Here are the aggregate figures for ${facts.period}, as JSON:\n\n`
    + JSON.stringify(facts, null, 2)
    + `\n\nWrite exactly 5 short lines (no more, no bullet symbols needed beyond a leading dash), covering: `
    + `the headline total and how it compares to the previous period; the most common type and where; `
    + `anything about timing (room, time of day or day of week) worth a manager's attention; `
    + `anything about head injuries, repeat children or unsigned parent forms worth flagging; `
    + `and one line on data quality if anything is missing. Plain text only, no markdown.`;
  try {
    const text = await sovereign.generate({ prompt, temperature: 0.2, numPredict: 350 });
    return text && text.trim() ? text.trim() : null;
  } catch (e) {
    console.warn('[accident-trends] summary generation failed:', e.message);
    return null;
  }
}

module.exports = {
  classifyType, ageBandOf, hourBucket, dowOf,
  termWindows, previousWindow, findWindow,
  computeWindowStats, buildReport, halfTermIsAlarming, generateSummary,
};
