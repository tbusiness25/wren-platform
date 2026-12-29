'use strict';
const crypto = require('crypto');
const M = require('./more-watchers');      // 24 Dec 2026: attendance, collections, accidents, unpaid bills, room pressure, drafts
const RULES = require('./rules');           // why each rule exists, its line, and what else it might be

const THRESHOLDS = {
  same_reason_times: 3, same_reason_days: 365,
  room_cluster_days: 28, room_cluster_staff: 3, room_cluster_share: 0.4,
  lateness_days: 28, lateness_times: 3,
  expiry_days: 60,
  area_gap_days: 42, specific_from_months: 36, specific_gap_areas: 2,
  flat_fallback_days: 240,
  two_year_days: 30,
  funded_min_hours: 5, funded_share: 0.8, funded_min_weeks: 3,
  later_min_days: 7, later_min_slide: 7,
  balance_min_pence: 10000,
  supplier_up: 0.20, supplier_min_before_pence: 15000, supplier_min_rise_pence: 5000,
  funding_grace_days: 3, funding_lookback_days: 120,
  repair_days: 183, repair_times: 3,
  temp_open_days: 10, temp_missing_days: 2,
  ratio_open_days: 20, ratio_days: 3,
  enquiry_hours: 48, enquiry_lookback_days: 60,
};

const ACTIVE_STAFF = `COALESCE(s.is_active, true) AND NOT COALESCE(s.terminated, false) AND NOT COALESCE(s.is_demo, false)`;
const activeChild = (p) => `COALESCE(c.is_active, true) AND NOT COALESCE(c.is_demo, false) AND c.erased_at IS NULL
  AND (c.leave_date IS NULL OR c.leave_date > ${p}::date) AND COALESCE(c.start_date, c.created_at::date) <= ${p}::date`;

// ── small date helpers (strings in, strings out: no timezone to get wrong) ───────────────────────────────────────
const D = (ymd) => new Date(ymd + 'T12:00:00Z');
const Y = (d) => d.toISOString().slice(0, 10);
const addDays = (ymd, n) => { const d = D(ymd); d.setUTCDate(d.getUTCDate() + n); return Y(d); };
const dow = (ymd) => D(ymd).getUTCDay();                       // 0 Sunday … 6 Saturday
const isWeekday = (ymd) => { const w = dow(ymd); return w >= 1 && w <= 5; };
const daysBetween = (a, b) => Math.round((D(b) - D(a)) / 86400000);
const mondayOf = (ymd) => addDays(ymd, -((dow(ymd) + 6) % 7));
const ymdOf = (v) => (v == null ? null : (v instanceof Date ? Y(new Date(v.getTime() + 12 * 3600000)) : String(v).slice(0, 10)));
const gbp = (p) => '£' + (Math.round(Number(p) || 0) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;
const niceDate = (ymd) => (ymd ? D(ymd).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');
const sha = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 12);

async function has(db, ctx, table) {
  ctx._has = ctx._has || {};
  if (!(table in ctx._has)) {
    const { rows } = await db.query('SELECT to_regclass($1) IS NOT NULL AS ok', [table]);
    ctx._has[table] = !!rows[0].ok;
  }
  return ctx._has[table];
}
async function closedDays(db, from, to) {
  try { return new Set([...(await require('../closures').loadClosures(db, from, to)).keys()]); } catch (_) { return new Set(); }
}
/** The last n open weekdays strictly before `today`. */
function openDaysBefore(today, n, closed) {
  const out = [];
  for (let d = addDays(today, -1), guard = 0; out.length < n && guard < n * 4 + 30; d = addDays(d, -1), guard++) {
    if (isWeekday(d) && !closed.has(d)) out.push(d);
  }
  return out;
}

// what more-watchers.js borrows from here, so there is one definition of each
const H = { ACTIVE_STAFF, activeChild, addDays, daysBetween, isWeekday, has, closedDays, sha, ymdOf };

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// STAFF
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * A review point in our own absence policy, and days off that keep falling in the same place. Both come from Staff →
 * Patterns (lib/staff-patterns.js): protected absence out, one illness counted once, weeks of illness going round left
 * out, and one false-alarm control across everybody. This watcher only carries what that page already says.
 */
async function staffSickness(db, ctx) {
  const r = await require('../staff-patterns').analyse(db, { today: ctx.today });
  if (r.errors && r.errors.absences) throw new Error('absences could not be read');     // "could not look" is not "nothing there"
  const out = [];
  for (const p of r.people) {
    const a = p.absence, ids = { staff_ids: [p.staff_id] };
    if (a.policy.reached) {
      out.push({ kind: 'staff_bradford', subject_type: 'staff', subject_id: p.staff_id, ids,
        why: { score: a.policy.score, spells: a.policy.spells, days: a.policy.days, point: a.policy.reached, of: a.policy.of, threshold: a.policy.points[a.policy.reached - 1].score,
          chats_missing: a.rtw.missing + a.rtw.waiting_for_us, weeks: 52, dates: a.spells.map(x => x.start).filter(Boolean) },
        severity: a.policy.score, worse_by: Math.max(50, Math.round(a.policy.score * 0.25)) });
    }
    const t = a.stands_out.filter(x => x.key === 'same_weekday' || x.key === 'next_to_break').sort((x, y) => x.p - y.p)[0];
    if (t) {
      out.push({ kind: 'staff_sickness_edges', subject_type: 'staff', subject_id: p.staff_id, ids,
        why: { said: t.label, by_luck: t.once_in, weeks: 52, dates: t.dates }, severity: Math.round(-Math.log10(Math.max(t.p, 1e-9)) * 10) / 10, worse_by: 1 });
    }
  }
  return out;
}

/** The same reason three or more times in a year. How often only: the reason is compared inside Postgres and never leaves it. */
async function staffSameReason(db, ctx) {
  const parts = [`SELECT a.staff_id, lower(btrim(regexp_replace(a.reason, '\\s+', ' ', 'g'))) AS reason, a.start_date AS on_date
                    FROM hr_absences a
                   WHERE a.absence_type ILIKE 'sick%' AND a.reason IS NOT NULL AND length(btrim(a.reason)) >= 3 AND NOT (a.reason ~* $4)
                     AND NOT EXISTS (SELECT 1 FROM staff_absence_protected p WHERE p.source = 'hr_absences' AND p.absence_id = a.id AND p.cleared_at IS NULL)
                     AND a.start_date BETWEEN $1::date - $2::int AND $1::date`];
  if (await has(db, ctx, 'sickness_reports')) {
    parts.push(`SELECT r.staff_id, lower(r.category), COALESCE(r.started_on, (r.reported_at AT TIME ZONE 'Europe/London')::date)
                  FROM sickness_reports r
                 WHERE r.category IS NOT NULL AND r.staff_id IS NOT NULL AND NOT (r.category ~* $4)
                   AND COALESCE(r.started_on, (r.reported_at AT TIME ZONE 'Europe/London')::date) BETWEEN $1::date - $2::int AND $1::date`);
  }
  // rows next to each other are one illness (BrightHR writes a row a day), so only a start more than 4 days after the last one counts
  const { rows } = await db.query(
    `SELECT DISTINCT ON (y.staff_id) y.staff_id, y.n::int AS n, y.last::text AS last, y.dates::text[] AS dates FROM (
       SELECT x.staff_id, x.reason, count(*) FILTER (WHERE x.fresh) AS n, max(x.on_date) AS last, array_agg(x.on_date ORDER BY x.on_date) FILTER (WHERE x.fresh) AS dates
         FROM (SELECT z.*, (z.on_date - lag(z.on_date) OVER (PARTITION BY z.staff_id, z.reason ORDER BY z.on_date)) IS NULL
                        OR (z.on_date - lag(z.on_date) OVER (PARTITION BY z.staff_id, z.reason ORDER BY z.on_date)) > 4 AS fresh
                 FROM (${parts.join(' UNION ')}) z) x JOIN staff s ON s.id = x.staff_id AND ${ACTIVE_STAFF}
        GROUP BY 1, 2) y
      WHERE y.n >= $3 ORDER BY y.staff_id, y.n DESC, y.last DESC`, [ctx.today, THRESHOLDS.same_reason_days, THRESHOLDS.same_reason_times, require('../staff-patterns').PROTECTED_RE]);
  return rows.map(r => ({ kind: 'staff_same_reason', subject_type: 'staff', subject_id: r.staff_id, ids: { staff_ids: [r.staff_id] },
    why: { times: r.n, last: r.last, days: THRESHOLDS.same_reason_days, dates: r.dates }, severity: r.n, worse_by: 1 }));
}

/** Sickness clustering in one room: three or more of a room's staff off sick inside four weeks, well above the rest. */
async function roomAbsenceCluster(db, ctx) {
  // 24 Dec 2026: absence that may be protected does not count towards "a lot of people off in one room" either
  const kept = (t, src, text) => `NOT (${text} ~* $3) AND NOT EXISTS (SELECT 1 FROM staff_absence_protected p WHERE p.source = '${src}' AND p.absence_id = ${t}.id AND p.cleared_at IS NULL)`;
  const parts = [`SELECT a.staff_id FROM hr_absences a
                   WHERE ${kept('a', 'hr_absences', "COALESCE(a.reason, '')")} AND a.absence_type ILIKE 'sick%' AND a.start_date BETWEEN $1::date - $2::int + 1 AND $1::date`];
  if (await has(db, ctx, 'absence_requests')) {
    parts.push(`SELECT q.staff_id FROM absence_requests q
                 WHERE ${kept('q', 'absence_requests', "COALESCE(q.notes, '') || ' ' || COALESCE(q.report_note, '')")} AND q.absence_type IN ('sick', 'sickness') AND COALESCE(q.status, '') <> 'rejected'
                   AND q.start_date BETWEEN $1::date - $2::int + 1 AND $1::date`);
  }
  const { rows } = await db.query(
    `WITH sick AS (SELECT DISTINCT staff_id FROM (${parts.join(' UNION ALL ')}) x)
     SELECT s.room_id, count(*)::int AS staff, count(k.staff_id)::int AS off,
            COALESCE(array_agg(k.staff_id ORDER BY k.staff_id) FILTER (WHERE k.staff_id IS NOT NULL), '{}') AS off_ids
       FROM staff s LEFT JOIN sick k ON k.staff_id = s.id
      WHERE ${ACTIVE_STAFF} GROUP BY s.room_id`, [ctx.today, THRESHOLDS.room_cluster_days, require('../staff-patterns').PROTECTED_RE]);
  const out = [];
  for (const r of rows) {
    if (r.room_id == null) continue;
    const restStaff = rows.filter(x => x !== r).reduce((a, x) => a + x.staff, 0);
    const restOff = rows.filter(x => x !== r).reduce((a, x) => a + x.off, 0);
    const share = r.off / r.staff, rest = restStaff ? restOff / restStaff : 0;
    if (r.off >= THRESHOLDS.room_cluster_staff && share >= THRESHOLDS.room_cluster_share && share >= rest * 2) {
      out.push({ kind: 'room_absence_cluster', subject_type: 'room', subject_id: r.room_id, ids: { room_ids: [r.room_id], staff_ids: r.off_ids },
        why: { off: r.off, room_staff: r.staff, rest_off: restOff, rest_staff: restStaff, days: THRESHOLDS.room_cluster_days },
        severity: r.off, worse_by: 1 });
    }
  }
  return out;
}

/** Lateness against the rota: first clock-in of the day against the planned start (lib/lateness.js does the judging). */
async function staffLateness(db, ctx) {
  if (!(await has(db, ctx, 'staff_clock_events_current')) || !(await has(db, ctx, 'rota_shifts'))) return [];
  const LATE = require('../lateness');
  const from = addDays(ctx.today, -THRESHOLDS.lateness_days), to = addDays(ctx.today, -1);
  const { rows: arrivals } = await db.query(
    `SELECT DISTINCT ON (e.staff_id, (e.event_time AT TIME ZONE 'Europe/London')::date)
            e.staff_id, (e.event_time AT TIME ZONE 'Europe/London')::date::text AS date,
            to_char(e.event_time AT TIME ZONE 'Europe/London', 'HH24:MI') AS time
       FROM staff_clock_events_current e JOIN staff s ON s.id = e.staff_id AND ${ACTIVE_STAFF}
      WHERE e.event_type = 'clock_in' AND (e.event_time AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date
      ORDER BY e.staff_id, (e.event_time AT TIME ZONE 'Europe/London')::date, e.event_time`, [from, to]);
  if (!arrivals.length) return [];
  const { rows: scheduled } = await db.query(
    `SELECT rs.staff_id, rs.shift_date::text AS date, to_char(min(rs.planned_start), 'HH24:MI') AS start
       FROM rota_shifts rs
      WHERE rs.shift_date BETWEEN $1::date AND $2::date AND rs.planned_start IS NOT NULL AND rs.staff_id IS NOT NULL
        AND COALESCE(rs.is_absent, false) = false AND COALESCE(rs.is_open, false) = false
      GROUP BY 1, 2`, [from, to]);
  let grace = 5;
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'lateness_grace_minutes'`);
    if (rows[0] && Number.isFinite(Number(rows[0].value))) grace = Number(rows[0].value);
  } catch (_) { /* default */ }
  const res = LATE.analyse({ arrivals, scheduled: scheduled.map(r => ({ ...r, source: 'rota' })), graceMinutes: grace, closedDates: await closedDays(db, from, to) });
  return res.byStaff.filter(r => r.occurrences >= THRESHOLDS.lateness_times).map(r => ({
    kind: 'staff_lateness', subject_type: 'staff', subject_id: r.staff_id, ids: { staff_ids: [r.staff_id] },
    why: { times: r.occurrences, total_minutes: r.total_minutes, worst_minutes: r.worst_minutes, judged: r.occurrences + r.on_time,
      days: THRESHOLDS.lateness_days, grace_minutes: grace },
    severity: r.occurrences, worse_by: 2 }));
}

/** Supervision overdue — the cockpit monitor's rule (src/jobs/cockpit-monitors.js), with the day passed in. */
async function staffSupervisionOverdue(db, ctx) {
  const { rows } = await db.query(
    `WITH latest AS (
       SELECT DISTINCT ON (sup.staff_id) sup.staff_id, sup.status, sup.scheduled_date, sup.next_supervision_date, sup.conducted_date
         FROM supervisions sup JOIN staff s ON s.id = sup.staff_id AND ${ACTIVE_STAFF}
        ORDER BY sup.staff_id, COALESCE(sup.conducted_date, sup.scheduled_date) DESC NULLS LAST),
     overdue AS (
       SELECT l.staff_id, l.conducted_date,
              CASE WHEN l.next_supervision_date IS NOT NULL AND l.next_supervision_date < $1::date THEN l.next_supervision_date
                   WHEN l.scheduled_date IS NOT NULL AND l.scheduled_date < $1::date
                        AND COALESCE(l.status, '') NOT IN ('completed', 'finalized', 'signed_off') THEN l.scheduled_date END AS since
         FROM latest l)
     SELECT staff_id, since::text AS since, ($1::date - since)::int AS days, conducted_date::text AS last_held
       FROM overdue WHERE since IS NOT NULL ORDER BY since`, [ctx.today]);
  return rows.map(r => ({ kind: 'staff_supervision_overdue', subject_type: 'staff', subject_id: r.staff_id, ids: { staff_ids: [r.staff_id] },
    why: { days_overdue: r.days, since: r.since, last_held: r.last_held }, severity: r.days, worse_by: 30 }));
}

/** DBS, first aid and food hygiene running out within 60 days (or already run out). The newest record of each wins. */
async function staffChecksExpiring(db, ctx) {
  const out = [];
  const push = (kind, staffId, expires) => {
    const left = daysBetween(ctx.today, expires);
    if (left > THRESHOLDS.expiry_days) return;
    out.push({ kind, subject_type: 'staff', subject_id: staffId, ids: { staff_ids: [staffId] },
      why: { expires, days_left: left, expired: left < 0 }, severity: THRESHOLDS.expiry_days - left, worse_by: 30 });
  };
  const { rows: dbs } = await db.query(
    `SELECT s.id, COALESCE(s.dbs_expiry, s.dbs_followup_date)::text AS expires FROM staff s
      WHERE ${ACTIVE_STAFF} AND COALESCE(s.dbs_expiry, s.dbs_followup_date) IS NOT NULL`);
  dbs.forEach(r => push('staff_dbs_expiring', r.id, r.expires));
  // Task 726: the Training tab's rule (src/lib/training-matrix.js) reads both training lists and lets the latest course decide.
  const { certificatesFor } = require('../training-matrix');
  const { byStaff } = await certificatesFor(db, ['paediatric_first_aid', 'food_hygiene']);
  const { rows: active } = await db.query(`SELECT s.id FROM staff s WHERE ${ACTIVE_STAFF} ORDER BY s.id`);
  for (const { id } of active) {
    const held = byStaff.get(Number(id)) || {};
    if (held.paediatric_first_aid && held.paediatric_first_aid.expires) push('staff_first_aid_expiring', id, held.paediatric_first_aid.expires);
    if (held.food_hygiene && held.food_hygiene.expires) push('staff_food_hygiene_expiring', id, held.food_hygiene.expires);
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// CHILDREN
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
const PRIME = ['Communication & Language', 'Physical Development', 'Personal, Social & Emotional Development'];
const SPECIFIC = ['Literacy', 'Mathematics', 'Understanding the World', 'Expressive Arts & Design'];

/** No observation in an EYFS area for six weeks or more. Prime areas for everyone; the four specific areas from three. */
async function childAreaGap(db, ctx) {
  const { canonicalArea } = require('../area-gather');
  const { rows } = await db.query(
    `SELECT c.id, c.room_id, c.date_of_birth::text AS dob, o.area, max(o.created_at AT TIME ZONE 'Europe/London')::date::text AS last
       FROM children c
       LEFT JOIN LATERAL (SELECT unnest(ob.eyfs_areas) AS area, ob.created_at FROM observations ob
                           WHERE ob.child_id = c.id AND ob.deleted_at IS NULL AND ob.created_at >= $1::date - 400
                             AND ob.created_at < $1::date + 1) o ON true
      WHERE ${activeChild('$1')} AND COALESCE(c.start_date, c.created_at::date) <= $1::date - $2::int
      GROUP BY 1, 2, 3, 4`, [ctx.today, THRESHOLDS.area_gap_days]);
  const kids = new Map();
  for (const r of rows) {
    const k = kids.get(r.id) || kids.set(r.id, { dob: r.dob, room_id: r.room_id, last: {}, any: null }).get(r.id);
    if (r.last && (!k.any || r.last > k.any)) k.any = r.last;       // an observation with any area, or none, still counts as "seen"
    const a = r.area ? canonicalArea(r.area) : null;
    if (a && (!k.last[a] || r.last > k.last[a])) k.last[a] = r.last;
  }
  const cutoff = addDays(ctx.today, -THRESHOLDS.area_gap_days);
  const out = [];
  // A child with no observation AT ALL in six weeks is not an "area" problem, and one finding per child would bury
  // the board (111 of them on wren_dev). Those are counted per room: one finding, the children as ids.
  const rooms = new Map();
  for (const [id, k] of kids) {
    const room = rooms.get(k.room_id) || rooms.set(k.room_id, { all: 0, none: [] }).get(k.room_id);
    room.all++;
    if (!k.any || k.any < cutoff) { room.none.push(id); k.skip = true; }
  }
  for (const [roomId, r] of rooms) {
    if (!r.none.length) continue;
    out.push({ kind: 'room_observation_gap', subject_type: 'room', subject_id: roomId, subject_key: roomId == null ? 'no-room' : String(roomId),
      ids: { room_ids: roomId == null ? [] : [roomId], child_ids: r.none.sort((a, b) => a - b) },
      why: { children: r.none.length, room_children: r.all, weeks: Math.round(THRESHOLDS.area_gap_days / 7) },
      severity: r.none.length, worse_by: Math.max(2, Math.ceil(r.none.length / 4)) });
  }
  for (const [id, k] of kids) {
    if (k.skip) continue;
    const months = k.dob ? Math.floor(daysBetween(k.dob, ctx.today) / 30.44) : null;
    const gap = (a) => !k.last[a] || k.last[a] < cutoff;
    const prime = PRIME.filter(gap);
    const specific = months != null && months >= THRESHOLDS.specific_from_months ? SPECIFIC.filter(gap) : [];
    if (!prime.length && specific.length < THRESHOLDS.specific_gap_areas) continue;
    const areas = [...prime, ...specific];
    const seen = areas.map(a => k.last[a]).filter(Boolean).sort();
    const never = areas.filter(a => !k.last[a]);
    const weeks = seen.length ? Math.floor(daysBetween(seen[0], ctx.today) / 7) : null;
    out.push({ kind: 'child_area_gap', subject_type: 'child', subject_id: id, ids: { child_ids: [id] },
      why: { areas, prime_areas: prime.length, longest_weeks: weeks, never_in_a_year: never.length, weeks: Math.round(THRESHOLDS.area_gap_days / 7) },
      severity: areas.length * 10 + Math.min(weeks == null ? 52 : weeks, 52) / 10, worse_by: 10 });
  }
  return out;
}

/** The assessment points: the end of each school term up to today (newest first). */
async function assessmentPoints(db, ctx) {
  if (!(await has(db, ctx, 'school_terms'))) return [];
  const { rows } = await db.query(
    `SELECT max(end_date)::text AS ends FROM school_terms WHERE end_date <= $1::date GROUP BY academic_year, term ORDER BY 1 DESC LIMIT 3`, [ctx.today]);
  return rows.map(r => r.ends);
}

/** Progress flat across two assessment points: nothing on the child's tracker has moved since the point before last. */
async function childProgressFlat(db, ctx) {
  const points = await assessmentPoints(db, ctx);
  const since = points.length >= 2 ? points[1] : addDays(ctx.today, -THRESHOLDS.flat_fallback_days);
  const out = [];
  const { rows } = await db.query(
    `SELECT c.id, count(*)::int AS statements,
            max(COALESCE(ft.assessed_at, ft.updated_at, ft.created_at) AT TIME ZONE 'Europe/London')::date::text AS last_moved
       FROM children c JOIN framework_tracker ft ON ft.child_id = c.id
      WHERE ${activeChild('$1')} AND COALESCE(c.start_date, c.created_at::date) <= $2::date
      GROUP BY c.id
     HAVING max(COALESCE(ft.assessed_at, ft.updated_at, ft.created_at) AT TIME ZONE 'Europe/London')::date <= $2::date`, [ctx.today, since]);
  for (const r of rows) {
    const days = daysBetween(r.last_moved, ctx.today);
    out.push({ kind: 'child_progress_flat', subject_type: 'child', subject_id: r.id, ids: { child_ids: [r.id] },
      why: { basis: 'tracker', last_moved: r.last_moved, weeks_since: Math.floor(days / 7), since_point: since, points: 2, statements: r.statements },
      severity: Math.floor(days / 7), worse_by: 12 });
  }
  // school editions keep graded assessments: the same grade or lower in every subject at the last two points
  if (await has(db, ctx, 'assessments')) {
    const { rows: a } = await db.query(
      `WITH ranked AS (
         SELECT a.child_id, a.subject, a.attainment_value AS v, a.assessment_date,
                row_number() OVER (PARTITION BY a.child_id, a.subject ORDER BY a.assessment_date DESC, a.id DESC) AS rn
           FROM assessments a JOIN children c ON c.id = a.child_id AND ${activeChild('$1')}
          WHERE a.attainment_value IS NOT NULL AND a.assessment_date <= $1::date),
       pair AS (SELECT child_id, subject, max(v) FILTER (WHERE rn = 1) AS now_v, max(v) FILTER (WHERE rn = 2) AS before_v,
                       max(assessment_date) FILTER (WHERE rn = 1) AS last_on
                  FROM ranked WHERE rn <= 2 GROUP BY 1, 2 HAVING count(*) = 2)
       SELECT child_id, count(*)::int AS subjects, count(*) FILTER (WHERE now_v <= before_v)::int AS flat, max(last_on)::text AS last_on
         FROM pair GROUP BY 1 HAVING count(*) >= 2 AND count(*) FILTER (WHERE now_v <= before_v) = count(*)`, [ctx.today]);
    const have = new Set(out.map(f => f.subject_id));
    for (const r of a) {
      if (have.has(r.child_id)) continue;
      out.push({ kind: 'child_progress_flat', subject_type: 'child', subject_id: r.child_id, ids: { child_ids: [r.child_id] },
        why: { basis: 'assessments', subjects: r.subjects, flat_subjects: r.flat, last_assessed: r.last_on, points: 2 }, severity: r.subjects, worse_by: 12 });
    }
  }
  return out;
}

/** The progress check at age two, due within 30 days and not written or started (lib/report-cycle.js decides "due"). */
async function childTwoYearCheckDue(db, ctx) {
  const RC = require('../report-cycle');
  const { rows: live } = await db.query(`SELECT c.id FROM children c WHERE ${activeChild('$1')}`, [ctx.today]);
  const ok = new Set(live.map(r => r.id));
  const schedule = await RC.buildSchedule(db, { on: ctx.today });
  const horizon = addDays(ctx.today, THRESHOLDS.two_year_days);
  const out = [];
  for (const c of schedule.children || []) {
    const childId = Number(c.child_id != null ? c.child_id : c.id);
    if (!ok.has(childId)) continue;
    const s = (c.slots || []).find(x => x.format === 'two_year_check');
    if (!s || !s.due_on || ['done', 'not_applicable', 'in_progress'].includes(s.state)) continue;
    const due = ymdOf(s.due_on);
    if (due > horizon) continue;
    const left = daysBetween(ctx.today, due);
    out.push({ kind: 'child_two_year_check_due', subject_type: 'child', subject_id: childId, ids: { child_ids: [childId] },
      why: { due_on: due, days_left: left, late: left < 0, age_months: s.age_months, window_closes: ymdOf(s.window_close_on) },
      severity: THRESHOLDS.two_year_days - left, worse_by: 30 });
  }
  return out;
}

/** A funded child coming for fewer hours than the hours claimed for them. Only judged where sign-in and out times are kept. */
async function childFundedUnderAttending(db, ctx) {
  if (!(await has(db, ctx, 'child_funding')) || !(await has(db, ctx, 'funding_terms'))) return [];
  const to = addDays(mondayOf(ctx.today), -1), from = addDays(to, -27);          // the four full weeks before this one
  const { rows } = await db.query(
    `WITH term AS (SELECT id, start_date FROM funding_terms
                    WHERE $1::date BETWEEN start_date AND end_date AND NOT COALESCE(is_archived, false)
                    ORDER BY COALESCE(is_current, false) DESC, start_date DESC, id DESC LIMIT 1),
          f AS (SELECT cf.child_id, max(COALESCE(NULLIF(cf.funded_hours_week, 0), NULLIF(cf.total_hours_week, 0),
                                               COALESCE(cf.universal_hours_week, 0) + COALESCE(cf.extended_hours_week, 0))) AS hrs
                  FROM child_funding cf JOIN term ON term.id = cf.term_id GROUP BY 1),
          a AS (SELECT at.child_id,
                       count(*) FILTER (WHERE NOT COALESCE(at.absent, false))::int AS present,
                       count(*) FILTER (WHERE NOT COALESCE(at.absent, false) AND at.sign_in_time IS NOT NULL AND at.sign_out_time IS NOT NULL)::int AS timed,
                       count(DISTINCT date_trunc('week', at.date))::int AS weeks,
                       COALESCE(sum(EXTRACT(EPOCH FROM (at.sign_out_time - at.sign_in_time)) / 3600.0)
                                FILTER (WHERE NOT COALESCE(at.absent, false) AND at.sign_in_time IS NOT NULL AND at.sign_out_time > at.sign_in_time), 0)::float AS hours
                  FROM attendance at, term
                 WHERE at.date BETWEEN GREATEST($2::date, term.start_date) AND $3::date GROUP BY 1)
     SELECT f.child_id, f.hrs::float AS hrs, a.present, a.timed, a.weeks, a.hours
       FROM f JOIN a ON a.child_id = f.child_id JOIN children c ON c.id = f.child_id AND ${activeChild('$1')}
      WHERE f.hrs >= $4`, [ctx.today, from, to, THRESHOLDS.funded_min_hours]);
  const out = [];
  for (const r of rows) {
    if (r.weeks < THRESHOLDS.funded_min_weeks) continue;
    if (r.present > 0 && r.timed / r.present < 0.8) continue;      // times are not kept well enough to judge hours
    const perWeek = r.hours / r.weeks;
    if (perWeek >= r.hrs * THRESHOLDS.funded_share) continue;
    const pct = Math.round((perWeek / r.hrs) * 100);
    out.push({ kind: 'child_funded_under_attending', subject_type: 'child', subject_id: r.child_id, ids: { child_ids: [r.child_id] },
      why: { funded_hours_week: Math.round(r.hrs * 10) / 10, attended_hours_week: Math.round(perWeek * 10) / 10, pct, weeks: r.weeks },
      severity: 100 - pct, worse_by: 15 });
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// MONEY (a family is held by the child's id; no payer name, address or bank text is read)
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════

/** A family paying later each month: the last three paid bills, each paid later against its due date than the one before. */
async function familyPayingLater(db, ctx) {
  const { rows } = await db.query(
    `SELECT x.child_id, array_agg(x.late ORDER BY x.issued_on, x.id) AS lates, array_agg(x.id ORDER BY x.issued_on, x.id) AS ids
       FROM (SELECT i.id, i.child_id, i.issued_on, (i.paid_on - COALESCE(i.due_on, i.issued_on))::int AS late,
                    row_number() OVER (PARTITION BY i.child_id ORDER BY i.issued_on DESC, i.id DESC) AS rn
               FROM invoices i JOIN children c ON c.id = i.child_id AND ${activeChild('$1')}
              WHERE i.status = 'paid' AND i.paid_on IS NOT NULL AND i.amount_pence > 0 AND i.credit_note_for_id IS NULL
                AND i.issued_on > $1::date - 200 AND i.issued_on <= $1::date AND i.paid_on <= $1::date) x
      WHERE x.rn <= 3 GROUP BY 1 HAVING count(*) = 3`, [ctx.today]);
  const out = [];
  for (const r of rows) {
    const [a, b, c] = r.lates.map(Number);
    if (!(a < b && b < c) || c < THRESHOLDS.later_min_days || c - a < THRESHOLDS.later_min_slide) continue;
    out.push({ kind: 'family_paying_later', subject_type: 'family', subject_id: r.child_id, ids: { child_ids: [r.child_id], invoice_ids: r.ids },
      why: { days_late: [a, b, c], latest_days_late: c, bills: 3 }, severity: c, worse_by: 7 });
  }
  return out;
}

/** Balances rising: what is past its due date and unpaid, today against 30 and 60 days ago. Whole bills only. */
async function familyBalanceRising(db, ctx) {
  const open = (p) => `i.due < ${p} AND (i.status IN ('sent', 'overdue') OR (i.status = 'paid' AND i.paid_on IS NOT NULL AND i.paid_on > ${p}))`;
  const { rows } = await db.query(
    `SELECT i.child_id,
            COALESCE(sum(i.amount_pence) FILTER (WHERE ${open(`($1::date - 60)`)}), 0)::bigint AS o0,
            COALESCE(sum(i.amount_pence) FILTER (WHERE ${open(`($1::date - 30)`)}), 0)::bigint AS o1,
            COALESCE(sum(i.amount_pence) FILTER (WHERE ${open(`$1::date`)}), 0)::bigint AS o2,
            count(*) FILTER (WHERE ${open(`$1::date`)})::int AS bills
       FROM (SELECT v.child_id, v.amount_pence, v.status, v.paid_on, COALESCE(v.due_on, v.issued_on + 14) AS due
               FROM invoices v
              WHERE v.status IN ('sent', 'overdue', 'paid') AND v.amount_pence > 0 AND v.credit_note_for_id IS NULL
                AND v.issued_on > $1::date - 400 AND v.issued_on <= $1::date) i
       JOIN children c ON c.id = i.child_id AND NOT COALESCE(c.is_demo, false) AND c.erased_at IS NULL
      GROUP BY 1`, [ctx.today]);
  const out = [];
  for (const r of rows) {
    const o0 = Number(r.o0), o1 = Number(r.o1), o2 = Number(r.o2);
    if (!(o1 > o0 && o2 > o1) || o2 < THRESHOLDS.balance_min_pence) continue;
    out.push({ kind: 'family_balance_rising', subject_type: 'family', subject_id: r.child_id, ids: { child_ids: [r.child_id] },
      why: { overdue_60_days_ago_pence: o0, overdue_30_days_ago_pence: o1, overdue_now_pence: o2, bills_overdue: r.bills },
      severity: Math.round(o2 / 100), worse_by: Math.max(50, Math.round(o2 / 400)) });
  }
  return out;
}

/** One family, one money finding: a balance that is rising, or else a bill more than a month late. */
async function familyBalances(db, ctx) {
  const rising = await familyBalanceRising(db, ctx);
  return rising.concat(await M.billUnpaid(db, ctx, H, new Set(rising.map(f => Number(f.subject_id)))));
}

/** Spend with a supplier up more than 20%: the last three full months against the three before (b670's figures). */
async function supplierSpendUp(db, ctx) {
  if (!(await has(db, ctx, 'supplier_spend_monthly'))) return [];
  const month = (back) => { const d = D(ctx.today.slice(0, 8) + '01'); d.setUTCMonth(d.getUTCMonth() - back); return Y(d).slice(0, 7); };
  const recent = [1, 2, 3].map(month), before = [4, 5, 6].map(month);
  const { rows } = await db.query(
    `SELECT m.supplier_id, COALESCE(sum(m.spend_pence) FILTER (WHERE m.month = ANY($1::text[])), 0)::bigint AS recent,
            COALESCE(sum(m.spend_pence) FILTER (WHERE m.month = ANY($2::text[])), 0)::bigint AS before
       FROM supplier_spend_monthly m JOIN suppliers s ON s.id = m.supplier_id
      WHERE m.month = ANY($1::text[]) OR m.month = ANY($2::text[]) GROUP BY 1`, [recent, before]);
  const out = [];
  for (const r of rows) {
    const now = Number(r.recent), was = Number(r.before);
    if (was < THRESHOLDS.supplier_min_before_pence || now - was < THRESHOLDS.supplier_min_rise_pence || now <= was * (1 + THRESHOLDS.supplier_up)) continue;
    const pct = Math.round(((now - was) / was) * 100);
    out.push({ kind: 'supplier_spend_up', subject_type: 'supplier', subject_id: r.supplier_id, ids: { supplier_ids: [r.supplier_id] },
      why: { recent_pence: now, before_pence: was, up_pct: pct, recent_months: [recent[2], recent[0]], before_months: [before[2], before[0]] },
      severity: pct, worse_by: 20 });
  }
  return out;
}

/** Funding expected but not received: a claim month whose payment date has passed with nothing matched to it (b524's tables). */
async function fundingNotReceived(db, ctx) {
  if (!(await has(db, ctx, 'funding_claim_periods')) || !(await has(db, ctx, 'funding_claim_receipts'))) return [];
  const { rows } = await db.query(
    `SELECT p.id, p.period_label, p.period_year, p.period_month, p.payment_expected::text AS expected, ($1::date - p.payment_expected)::int AS days
       FROM funding_claim_periods p
      WHERE p.payment_expected IS NOT NULL AND p.weeks_confirmed = true
        AND p.payment_expected <= $1::date - $2::int AND p.payment_expected >= $1::date - $3::int
        AND NOT EXISTS (SELECT 1 FROM funding_claim_receipts r WHERE r.claim_period_id = p.id AND NOT COALESCE(r.is_adjustment, false))
      ORDER BY p.payment_expected`, [ctx.today, THRESHOLDS.funding_grace_days, THRESHOLDS.funding_lookback_days]);
  return rows.map(r => ({ kind: 'funding_not_received', subject_type: 'claim_period', subject_id: r.id, ids: { claim_period_ids: [r.id] },
    why: { period: r.period_label || `${r.period_year}-${String(r.period_month).padStart(2, '0')}`, expected_on: r.expected, days_late: r.days },
    severity: r.days, worse_by: 14 }));
}

async function fundingGaps(db, ctx) {
  if (!(await has(db, ctx, 'funding_declarations')) || !(await has(db, ctx, 'child_funding'))) return [];
  const g = await require('../finance-ai/facts').fundingGaps(db, { today: ctx.today });
  const out = [];
  for (const d of g.declared_no_row) {
    out.push({ kind: 'funding_declared_no_record', subject_type: 'child', subject_id: d.child_id, ids: { child_ids: [d.child_id], declaration_ids: [d.declaration_id], term_ids: [d.term_id] },
      why: { signed_on: d.signed_on, hours: d.hours_here, entitlement: d.entitlement_label, days: daysBetween(d.signed_on, ctx.today) },
      severity: Math.max(1, daysBetween(d.signed_on, ctx.today)), worse_by: 14 });
  }
  for (const r of g.row_no_declaration) {
    out.push({ kind: 'funding_record_no_declaration', subject_type: 'child', subject_id: r.child_id, ids: { child_ids: [r.child_id], term_ids: [r.term_id] },
      why: { funding_type: r.funding_type, ticked_on_paper: r.ticked_on_paper }, severity: r.ticked_on_paper ? 1 : 2, worse_by: 1 });
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// PREMISES
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
const REPAIR_STOP = new Set(['the', 'and', 'for', 'not', 'needs', 'need', 'again', 'still', 'broken', 'broke', 'fix', 'fixing', 'fixed', 'repair',
  'repairs', 'working', 'work', 'please', 'with', 'from', 'has', 'have', 'been', 'room', 'new', 'old', 'our', 'that', 'this', 'into', 'off', 'out', 'are', 'was', 'its']);
const stemWord = (w) => w.replace(/(ing|ed|es|s)$/, '');
function repairKey(title, location) {
  const loc = new Set(String(location || '').toLowerCase().split(/[^a-z]+/).filter(Boolean));
  const words = [...new Set(String(title || '').toLowerCase().split(/[^a-z]+/)
    .filter(w => w.length >= 3 && !REPAIR_STOP.has(w) && !loc.has(w)).map(stemWord).filter(w => w.length >= 3))].sort();
  return words.slice(0, 3).join(' ');
}
/** The same repair three or more times in six months: the same place and the same words in the title. */
async function repairRepeat(db, ctx) {
  if (!(await has(db, ctx, 'repairs'))) return [];
  const { rows } = await db.query(
    `SELECT id, title, location, status, (reported_at AT TIME ZONE 'Europe/London')::date::text AS on_date FROM repairs
      WHERE reported_at >= $1::date - $2::int AND reported_at < $1::date + 1 ORDER BY reported_at, id`, [ctx.today, THRESHOLDS.repair_days]);
  const groups = new Map();
  for (const r of rows) {
    const what = repairKey(r.title, r.location);
    if (!what) continue;
    const place = String(r.location || '').trim();
    const key = place.toLowerCase() + '|' + what;
    const g = groups.get(key) || groups.set(key, { place, what, ids: [], open: 0, last: null }).get(key);
    g.ids.push(r.id); g.last = r.on_date;
    if (!/^(resolved|done|closed|complete|completed|fixed)$/i.test(String(r.status || ''))) g.open++;
  }
  const out = [];
  for (const [key, g] of groups) {
    if (g.ids.length < THRESHOLDS.repair_times) continue;
    out.push({ kind: 'repair_repeat', subject_type: 'place', subject_id: null, subject_key: 'repair:' + sha(key), ids: { repair_ids: g.ids },
      why: { times: g.ids.length, place: g.place.slice(0, 60) || null, what: g.what, still_open: g.open, last: g.last, months: 6 },
      severity: g.ids.length, worse_by: 1 });
  }
  return out;
}

/** Temperature logs missing: open days with no fridge or freezer reading written down (the kitchen's daily checks). */
async function tempLogsMissing(db, ctx) {
  if (!(await has(db, ctx, 'sfbb_records'))) return [];
  const TEMP = `section ILIKE 'temperature%' AND (checked IS TRUE OR NULLIF(btrim(COALESCE(value_text, '')), '') IS NOT NULL)`;
  const { rows: [any] } = await db.query(`SELECT min(date)::text AS first FROM sfbb_records WHERE ${TEMP}`);
  if (!any || !any.first) return [];                                  // the kitchen checks are not in use here: nothing to miss
  let from = any.first;
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'kitchen_checks_alert_from'`);
    if (rows[0] && /^\d{4}-\d{2}-\d{2}$/.test(String(rows[0].value || '')) && rows[0].value > from) from = rows[0].value;
  } catch (_) { /* no setting */ }
  const closed = await closedDays(db, addDays(ctx.today, -40), ctx.today);
  const days = openDaysBefore(ctx.today, THRESHOLDS.temp_open_days, closed).filter(d => d >= from);
  if (!days.length) return [];
  const { rows } = await db.query(`SELECT DISTINCT date::text AS d FROM sfbb_records WHERE ${TEMP} AND date = ANY($1::date[])`, [days]);
  const logged = new Set(rows.map(r => r.d));
  const missing = days.filter(d => !logged.has(d)).sort();
  if (missing.length < THRESHOLDS.temp_missing_days) return [];
  return [{ kind: 'temp_logs_missing', subject_type: 'setting', subject_id: null, subject_key: 'kitchen-temperatures', ids: {},
    why: { missing_days: missing.length, open_days: days.length, dates: missing, last_missing: missing[missing.length - 1] },
    severity: missing.length, worse_by: 2 }];
}

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// OPERATIONS
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════

/** Ratio near-misses at the same time of day: a room short of staff on paper in the same hour on three days or more. */
async function ratioSameTime(db, ctx) {
  if (!(await has(db, ctx, 'rota_shifts')) || !(await has(db, ctx, 'child_bookings'))) return [];
  const OFF = require('../offratio');
  const closed = await closedDays(db, addDays(ctx.today, -60), ctx.today);
  const days = openDaysBefore(ctx.today, THRESHOLDS.ratio_open_days, closed);
  const tally = new Map();                                             // room|hour → { days:Set, worst }
  for (const d of days) {
    let rooms;
    try { rooms = await OFF.ratioCheck(db, d); } catch (e) { if (ctx.strict) throw e; continue; }
    for (const room of (Array.isArray(rooms) ? rooms : (rooms && rooms.rooms) || [])) {
      if (!room.staff_rostered) continue;                              // no rota for the room that day: nothing to judge
      if (room.booking_coverage != null && room.booking_coverage < OFF.DEFAULT_MIN_BOOKING_COVERAGE) continue;
      for (const s of room.slots || []) {
        if (s.status !== 'under' || !s.children) continue;
        const hour = String(s.start).slice(0, 2);
        const key = room.room_id + '|' + hour;
        const t = tally.get(key) || tally.set(key, { room_id: room.room_id, hour, days: new Set(), worst: 0 }).get(key);
        t.days.add(d); t.worst = Math.max(t.worst, -s.delta);
      }
    }
  }
  const best = new Map();
  for (const t of tally.values()) {
    if (t.days.size < THRESHOLDS.ratio_days) continue;
    const b = best.get(t.room_id);
    if (!b || t.days.size > b.days.size) best.set(t.room_id, t);
  }
  return [...best.values()].map(t => ({ kind: 'ratio_same_time', subject_type: 'room', subject_id: t.room_id, ids: { room_ids: [t.room_id] },
    why: { days: t.days.size, of_days: days.length, time: `${t.hour}:00 to ${String(Number(t.hour) + 1).padStart(2, '0')}:00`, most_short: t.worst,
      last: [...t.days].sort().pop() },
    severity: t.days.size, worse_by: 2 }));
}

/** Enquiries not followed up within 48 hours (the last 60 days only: older ones are a backlog, not a pattern). */
async function enquiriesNotFollowedUp(db, ctx) {
  if (!(await has(db, ctx, 'enquiries'))) return [];
  const replies = (await has(db, ctx, 'enquiry_replies')) ? `AND NOT EXISTS (SELECT 1 FROM enquiry_replies r WHERE r.enquiry_id = e.id)` : '';
  const { rows: [r] } = await db.query(
    `SELECT count(*)::int AS n, COALESCE(array_agg(e.id ORDER BY e.created_at), '{}') AS ids,
            COALESCE(max(EXTRACT(EPOCH FROM ($1::timestamptz - e.created_at)) / 86400.0), 0)::int AS oldest_days
       FROM enquiries e
      WHERE e.created_at < $1::timestamptz - ($2::int * interval '1 hour') AND e.created_at >= $1::timestamptz - ($3::int * interval '1 day')
        AND e.replied_at IS NULL AND e.last_contact_at IS NULL
        AND COALESCE(e.status, 'new') NOT IN ('lost', 'closed', 'archived', 'spam')
        AND COALESCE(e.stage, 'new') IN ('new', 'enquiry') ${replies}`, [ctx.now.toISOString(), THRESHOLDS.enquiry_hours, THRESHOLDS.enquiry_lookback_days]);
  if (!r || !r.n) return [];
  return [{ kind: 'enquiries_not_followed_up', subject_type: 'setting', subject_id: null, subject_key: 'enquiries', ids: { enquiry_ids: r.ids },
    why: { waiting: r.n, oldest_days: r.oldest_days, hours: THRESHOLDS.enquiry_hours }, severity: r.n, worse_by: 2 }];
}

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// THE REGISTRY
// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
const CATEGORIES = {
  staff:      { label: 'Staff',      one: 'staff pattern',        many: 'staff patterns' },
  children:   { label: 'Children',   one: 'child to look at',     many: 'children to look at' },
  money:      { label: 'Money',      one: 'money trend',          many: 'money trends' },
  premises:   { label: 'Premises',   one: 'premises pattern',     many: 'premises patterns' },
  operations: { label: 'Operations', one: 'operations pattern',   many: 'operations patterns' },
};

// One line per watcher run: which kinds it owns (so a watcher that failed resolves nothing of its own).
const WATCHERS = [
  { name: 'staff-sickness',        category: 'staff',      kinds: ['staff_bradford', 'staff_sickness_edges'], run: staffSickness },
  { name: 'staff-same-reason',     category: 'staff',      kinds: ['staff_same_reason'], run: staffSameReason },
  { name: 'room-absence-cluster',  category: 'staff',      kinds: ['room_absence_cluster'], run: roomAbsenceCluster },
  { name: 'staff-lateness',        category: 'staff',      kinds: ['staff_lateness'], run: staffLateness },
  { name: 'staff-supervision',     category: 'staff',      kinds: ['staff_supervision_overdue'], run: staffSupervisionOverdue },
  { name: 'staff-checks',          category: 'staff',      kinds: ['staff_dbs_expiring', 'staff_first_aid_expiring', 'staff_food_hygiene_expiring'], run: staffChecksExpiring },
  { name: 'child-area-gap',        category: 'children',   kinds: ['child_area_gap', 'room_observation_gap'], run: childAreaGap },
  { name: 'child-progress-flat',   category: 'children',   kinds: ['child_progress_flat'], run: childProgressFlat },
  { name: 'child-two-year-check',  category: 'children',   kinds: ['child_two_year_check_due'], run: childTwoYearCheckDue },
  { name: 'child-attendance',      category: 'children',   kinds: ['child_attendance_dropping'], run: (db, ctx) => M.childAttendanceDropping(db, ctx, H) },
  { name: 'child-absence',         category: 'children',   kinds: ['child_absence_unexplained'], run: (db, ctx) => M.childAbsenceUnexplained(db, ctx, H) },
  { name: 'repeat-accidents',      category: 'children',   kinds: ['child_repeat_accidents', 'place_repeat_accidents', 'accident_time_cluster'], run: (db, ctx) => M.accidents(db, ctx, H) },
  { name: 'child-funded-hours',    category: 'children',   kinds: ['child_funded_under_attending'], run: childFundedUnderAttending },
  { name: 'family-paying-later',   category: 'money',      kinds: ['family_paying_later'], run: familyPayingLater },
  { name: 'family-balance-rising', category: 'money',      kinds: ['family_balance_rising', 'family_bill_unpaid'], run: familyBalances },
  { name: 'supplier-spend-up',     category: 'money',      kinds: ['supplier_spend_up'], run: supplierSpendUp },
  { name: 'funding-not-received',  category: 'money',      kinds: ['funding_not_received'], run: fundingNotReceived },
  { name: 'funding-gaps',          category: 'money',      kinds: ['funding_declared_no_record', 'funding_record_no_declaration'], run: fundingGaps },   // b674
  { name: 'repair-repeat',         category: 'premises',   kinds: ['repair_repeat'], run: repairRepeat },
  { name: 'temp-logs-missing',     category: 'premises',   kinds: ['temp_logs_missing'], run: tempLogsMissing },
  { name: 'ratio-same-time',       category: 'operations', kinds: ['ratio_same_time'], run: ratioSameTime },
  { name: 'enquiries',             category: 'operations', kinds: ['enquiries_not_followed_up'], run: enquiriesNotFollowedUp },
  { name: 'late-collections',      category: 'operations', kinds: ['family_late_collection'], run: (db, ctx) => M.lateCollections(db, ctx, H) },
  { name: 'room-pressure',         category: 'operations', kinds: ['room_pressure'], run: (db, ctx) => M.roomPressure(db, ctx, H) },
  { name: 'drafts',                category: 'operations', kinds: ['drafts_piling_up'], run: (db, ctx) => M.draftsStock(db, ctx, H) },
];

const expiryText = (what) => (w) => (w.expired
  ? `{who}'s ${what} ran out on ${niceDate(w.expires)} (${plural(-w.days_left, 'day')} ago).`
  : `{who}'s ${what} runs out on ${niceDate(w.expires)}, in ${plural(w.days_left, 'day')}.`);

/**
 * What each kind says, suggests and links to. text(why) is the sentence a person reads, with {who} for the subject;
 * it is also the fallback when the local model is not reachable. link(finding) is the record in Roost.
 */
const KINDS = {
  staff_bradford: { category: 'staff', title: 'Absence policy: time for a conversation',
    text: w => `{who}'s record has reached review point ${w.point} of ${w.of} in our absence policy: ${plural(w.spells, 'spell')} and ${plural(w.days, 'day')} in the last ${w.weeks} weeks, a Bradford factor of ${w.score}.${w.chats_missing ? ` ${plural(w.chats_missing, 'return-to-work chat is', 'return-to-work chats are')} not written down.` : ''}`,
    action: 'Read the dates first and ask about protected reasons. Then a relaxed conversation: how are they, and what would help? A review point is a prompt to talk, never a decision.',
    link: f => `/staff-patterns.html#staff=${f.subject_id}` },
  staff_sickness_edges: { category: 'staff', title: 'Days off that keep falling in the same place',
    text: w => `{who}: ${w.said}. By luck: ${w.by_luck}.`,
    action: 'This is a pattern in the dates, not a reason. Ask how things are at the next return-to-work chat or supervision, and whether anything would help.',
    link: f => `/staff-patterns.html#staff=${f.subject_id}` },
  staff_same_reason: { category: 'staff', title: 'The same reason for sickness',
    text: w => `{who} has given the same reason for sickness ${w.times} times in the last 12 months, most recently on ${niceDate(w.last)}.`,
    action: 'Ask privately whether an adjustment, a GP note or occupational health would help. If it is a long-term condition, mark those absences protected.',
    link: f => `/staff-patterns.html#staff=${f.subject_id}` },
  room_absence_cluster: { category: 'staff', title: 'Sickness clustering in one room',
    text: w => `${w.off} of the ${w.room_staff} staff in {who} have been off sick in the last ${w.days} days, against ${w.rest_off} of ${w.rest_staff} in the rest of the nursery.`,
    action: 'Check for an infection going round the room, and for workload or morale in that team.',
    link: () => `/absences.html` },
  staff_lateness: { category: 'staff', title: 'Lateness against the rota',
    text: w => `{who} clocked in late ${w.times} times in the last ${w.days} days (${w.total_minutes} minutes in total, ${w.worst_minutes} at worst), out of ${plural(w.judged, 'arrival')} that could be checked against the rota.`,
    action: 'Check the rota start time is right for them, then have a quiet word and note it.',
    link: f => `/staff/lateness.html` },
  staff_supervision_overdue: { category: 'staff', title: 'Supervision overdue',
    text: w => `{who}'s supervision has been overdue since ${niceDate(w.since)} (${plural(w.days_overdue, 'day')}).`,
    action: 'Book the supervision and record it.',
    link: f => `/supervisions.html?staff_id=${f.subject_id}` },
  staff_dbs_expiring: { category: 'staff', title: 'DBS check running out', text: expiryText('DBS check'),
    action: 'Start the renewal or the update-service check now, and record the new date.',
    link: f => `/staff-profile.html?id=${f.subject_id}#compliance` },
  staff_first_aid_expiring: { category: 'staff', title: 'First aid running out', text: expiryText('paediatric first aid certificate'),
    action: 'Book the refresher course, and check the rota still has a first aider on every day.',
    link: f => `/staff-profile.html?id=${f.subject_id}#training` },
  staff_food_hygiene_expiring: { category: 'staff', title: 'Food hygiene running out', text: expiryText('food hygiene certificate'),
    action: 'Book the refresher course.',
    link: f => `/staff-profile.html?id=${f.subject_id}#training` },
  child_area_gap: { category: 'children', title: 'No observation in an area',
    text: w => `{who} has had no observation in ${plural(w.areas.length, 'area')} for ${w.weeks} weeks or more: ${w.areas.join(', ')}.`,
    action: 'Ask the key person to plan an observation in each missing area this fortnight.',
    link: f => `/child-profile.html?id=${f.subject_id}#observations` },
  room_observation_gap: { category: 'children', title: 'Children with no observation',
    text: w => `${plural(w.children, 'child has', 'children have')} had no observation at all in ${w.weeks} weeks in {who} (of ${w.room_children} who have been here that long).`,
    action: 'Open the list and share it with the room leader: each key person plans one observation per child this fortnight.',
    link: () => `/observations.html` },
  child_progress_flat: { category: 'children', title: 'Progress flat',
    text: w => (w.basis === 'assessments'
      ? `{who}'s assessments are the same or lower in all ${w.subjects} subjects across the last two assessment points.`
      : `Nothing on {who}'s tracker has moved since ${niceDate(w.last_moved)} (${w.weeks_since} weeks), which spans two assessment points.`),
    action: 'Ask the key person whether the tracker is behind or progress has stalled, and agree next steps.',
    link: f => `/child-profile.html?id=${f.subject_id}#tracker` },
  child_two_year_check_due: { category: 'children', title: 'Two-year check due',
    text: w => (w.late
      ? `{who}'s progress check at age two was due on ${niceDate(w.due_on)} (${plural(-w.days_left, 'day')} ago) and has not been started.`
      : `{who}'s progress check at age two is due on ${niceDate(w.due_on)}, in ${plural(w.days_left, 'day')}, and has not been started.`),
    action: 'Ask the key person to start the check. It can only be written before the child is three.',
    link: f => `/child-profile.html?id=${f.subject_id}#reports` },
  child_attendance_dropping: { category: 'children', audience: 'dsl', title: 'Attendance dropping',
    text: w => `{who} missed ${w.missed} of ${w.booked} booked days in the last ${w.weeks} weeks (${w.missed_pct}%), up from ${w.missed_before} of ${w.booked_before} (${w.missed_before_pct}%) in the ${w.weeks} weeks before. A reason is written down for ${w.with_reason} of them.`,
    action: 'Read the reasons given, then ask the family if everything is all right. Put it next to anything else you know, and follow the safeguarding policy if it adds up to a concern.',
    link: f => `/child-profile.html?id=${f.subject_id}#attendance` },
  child_absence_unexplained: { category: 'children', audience: 'dsl', title: 'Away more than we would expect',
    text: w => (w.run_no_reason >= 2 ? `{who} has missed the last ${w.run_no_reason} booked days with no reason written down.` : w.no_reason >= 3 ? `{who} has been away with no reason written down on ${w.no_reason} of ${w.booked} booked days in ${w.weeks} weeks.` : `{who} has been away for ${w.away_run} booked days in a row, more than a week. The family has given a reason.`)
      + (w.long && (w.run_no_reason >= 2 || w.no_reason >= 3) ? ` They have been away for ${w.away_run} booked days in a row.` : '') + (w.last_seen ? ` Last here on ${niceDate(w.last_seen)}.` : '')
      + (w.unmarked ? ` The register was left blank on ${plural(w.unmarked, 'day')}.` : ''),
    action: 'Ring the family today to ask how they are, then the other emergency contacts if there is no answer, and write down what they say. Follow the safeguarding policy if nobody can be reached.',
    link: f => `/child-profile.html?id=${f.subject_id}#attendance` },
  child_repeat_accidents: { category: 'children', title: 'Repeated accidents',
    text: w => `{who} has had ${w.times} accidents recorded in the last ${w.weeks} weeks, the latest on ${niceDate(w.last)}. Children in the same room usually have about ${w.room_usual}.`,
    action: 'Read the forms together: same time of day, same activity, same place? Review the risk assessment and talk to the family.',
    link: f => `/child-profile.html?id=${f.subject_id}#incidents` },
  place_repeat_accidents: { category: 'children', title: 'Accidents in one place',
    text: w => `${w.times} accidents were recorded ${w.place ? `at “${w.place}”` : 'in {who}'} in the last ${w.weeks} weeks, involving ${plural(w.children, 'child', 'children')}${w.usual == null ? '' : w.usual < 1 ? '. That place is usually quiet' : `. About ${Math.round(w.usual)} would be usual`}.`,
    action: 'Walk the area and review its risk assessment.',
    link: () => `/accident-trends.html` },
  accident_time_cluster: { category: 'children', title: 'Accidents at the same time of day',
    text: w => `${w.times} of ${w.of} accidents ${w.place ? `at “${w.place}”` : 'in {who}'} in the last ${w.weeks} weeks happened between ${w.time}. Usually about ${w.usual_in_ten} in 10 do.`,
    action: 'Watch the room at that time: handover, tidy-up, tired or hungry children? Try one change, such as staggering breaks, for a fortnight.',
    link: () => `/accident-trends.html` },
  child_funded_under_attending: { category: 'children', title: 'Funded hours not being used',
    text: w => `{who} is claimed for ${w.funded_hours_week} funded hours a week and attended about ${w.attended_hours_week} a week over the last ${w.weeks} weeks (${w.pct}%).`,
    action: 'Check the booked sessions against the claim before the next headcount, and talk to the family.',
    link: f => `/child-profile.html?id=${f.subject_id}#funding` },
  family_paying_later: { category: 'money', title: 'Paying later each month',
    text: w => `The family of {who} paid their last three bills ${w.days_late[0]}, ${w.days_late[1]} and ${w.days_late[2]} days after the due date: later each time.`,
    action: 'A friendly call before the next bill is due. Offer a payment plan or a change of payment date.',
    link: f => `/admin/finance?statement_child=${f.subject_id}` },
  family_balance_rising: { category: 'money', title: 'Balance rising',
    text: w => `The family of {who} owes ${gbp(w.overdue_now_pence)} past its due date, up from ${gbp(w.overdue_30_days_ago_pence)} a month ago and ${gbp(w.overdue_60_days_ago_pence)} two months ago.`,
    action: 'Check the statement is right, then agree a payment plan before the next bill is added.',
    link: f => `/admin/finance?statement_child=${f.subject_id}` },
  family_bill_unpaid: { category: 'money', title: 'A bill more than a month late',
    text: w => `The family of {who} owes ${gbp(w.balance_pence)}. The oldest bill is ${plural(w.days_overdue, 'day')} past its due date.`,
    action: 'Check nothing is waiting to be matched, then a friendly call. Ask if there is a question about the bill, and offer a plan.',
    link: f => `/admin/finance?statement_child=${f.subject_id}` },
  supplier_spend_up: { category: 'money', title: 'Supplier spend up',
    text: w => `Spend with {who} was ${gbp(w.recent_pence)} over the last three full months, up ${w.up_pct}% on ${gbp(w.before_pence)} in the three before.`,
    action: 'Check the invoices for a price rise or a duplicate, and whether the contract is due for renewal.',
    link: f => `/supplier-directory.html?supplier=${f.subject_id}` },
  funding_not_received: { category: 'money', title: 'Funding not received',
    text: w => `The funding payment for ${w.period} was expected on ${niceDate(w.expected_on)} and nothing has been matched to it ${plural(w.days_late, 'day')} later.`,
    action: 'Check the bank feed for the payment, then ask the council.',
    link: () => `/admin/accounts/funding` },
  funding_declared_no_record: { category: 'money', title: 'Declaration signed, no funding entered',   // b674
    text: w => `{who}'s family signed a ${w.hours ? w.hours + '-hour ' : ''}funding declaration on ${niceDate(w.signed_on)} (${plural(w.days, 'day')} ago), but no funding record has been entered for the term, so their bills carry no funding.`,
    action: 'Enter the funding on the child\'s Funding tab, then re-issue any bill raised without it. Both change what the family owes, so both are yours to press.',
    link: f => `/child-profile.html?id=${f.subject_id}#funding` },
  funding_record_no_declaration: { category: 'money', title: 'Funded with no signed declaration',   // b674
    text: w => (w.ticked_on_paper
      ? `{who} has a funding record ticked "declaration signed", but no declaration signed in Wren. Check the paper copy is on file.`
      : `{who} has a funding record for the term and no signed declaration at all. The council can ask to see one.`),
    action: 'Send the declaration from Finance → Funding; the family signs it in the parents\' app.',
    link: f => `/child-profile.html?id=${f.subject_id}#funding` },
  repair_repeat: { category: 'premises', title: 'The same repair again',
    text: w => `The same repair has been reported ${w.times} times in ${w.months} months${w.place ? ` at “${w.place}”` : ''} (“${w.what}”), ${w.still_open ? `${w.still_open} still open` : 'none open now'}.`,
    action: 'A patch is not holding. Get a quote for a proper fix or a replacement.',
    link: () => `/repairs.html` },
  temp_logs_missing: { category: 'premises', title: 'Temperature logs missing',
    text: w => `No fridge or freezer temperature was written down on ${w.missing_days} of the last ${w.open_days} open days (most recently ${niceDate(w.last_missing)}).`,
    action: 'Ask who is doing the opening checks on those days. The record is a legal requirement.',
    link: () => `/kitchen-sfbb-review.html` },
  ratio_same_time: { category: 'operations', title: 'Short on ratio at the same time',
    text: w => `{who} was short of staff on the rota between ${w.time} on ${w.days} of the last ${w.of_days} open days (by up to ${w.most_short}).`,
    action: 'Look at breaks and shift start times around that hour on the rota.',
    link: () => `/rota.html` },
  enquiries_not_followed_up: { category: 'operations', title: 'Enquiries waiting',
    text: w => `${plural(w.waiting, 'enquiry has', 'enquiries have')} had no reply for more than ${w.hours} hours. The oldest has waited ${plural(w.oldest_days, 'day')}.`,
    action: 'Reply today: a family that hears nothing in two days books somewhere else.',
    link: () => `/admin/admissions/enquiries` },
  family_late_collection: { category: 'operations', title: 'Collected late',
    text: w => `{who} was collected late ${w.times} times in the last ${w.weeks} weeks, out of ${plural(w.days, 'day')} (usually about ${w.usual_minutes} minutes after the booked finish, ${w.most_minutes} at most).`,
    action: 'Check with whoever was closing that the times are right. Then ask the family kindly whether the booked hours still work for them.',
    link: f => `/child-profile.html?id=${f.subject_id}#attendance` },
  room_pressure: { category: 'operations', title: 'A tight few weeks in one room',
    text: w => [w.over_days ? `{who} has more children booked than it holds (${w.holds}) on ${w.over_days} of the next ${w.of_days} open days, ${w.most_children} at most.` : '',
      w.thin_days ? `{who} is full with up to ${w.most_off} of its ${w.room_staff} staff on leave on ${plural(w.thin_days, 'day')}.` : ''].filter(Boolean).join(' ') + ` The first is ${niceDate(w.first)}.`,
    action: 'Look at the bookings for that date first: is everyone still coming? Then move leave, a session or a start date while there is time.',
    link: () => `/rota.html` },
  drafts_piling_up: { category: 'operations', title: 'Work started and not finished',
    text: w => `${w.total} things are waiting that were started more than ${w.days} days ago: ${plural(w.drafts, 'observation draft')}, ${plural(w.waiting, 'observation')} waiting for a check and ${plural(w.reports, 'report')}. The oldest is ${w.oldest_days} days old.`,
    action: 'Give people a protected hour to finish or bin them, and share out the checking. Ask what gets in the way.',
    link: () => `/observations.html` },
};
/** Kinds only the safeguarding leads may see. */
const DSL_KINDS = Object.keys(KINDS).filter(k => KINDS[k].audience === 'dsl');

/** Run every watcher (or the ones named). A watcher that throws is reported and its kinds are left alone. */
async function runAll(db, ctx = {}) {
  const c = { ...ctx };
  c.today = c.today || new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(c.now || new Date());
  c.now = c.now || new Date();
  const findings = [], ran = [], failed = [];
  for (const w of WATCHERS) {
    if (c.only && !c.only.includes(w.name)) continue;
    try {
      // a savepoint, so one watcher's SQL error cannot poison a caller's transaction
      if (c.savepoints) await db.query('SAVEPOINT pw_watcher');
      const got = await w.run(db, c);
      if (c.savepoints) await db.query('RELEASE SAVEPOINT pw_watcher');
      for (const f of got) {
        f.category = KINDS[f.kind].category;
        f.subject_key = f.subject_key || String(f.subject_id);
        findings.push(f);
      }
      ran.push(w.name);
    } catch (e) {
      if (c.savepoints) await db.query('ROLLBACK TO SAVEPOINT pw_watcher').catch(() => {});
      failed.push({ watcher: w.name, error: String(e.message).slice(0, 200) });
    }
  }
  return { today: c.today, findings, ran, failed };
}

module.exports = {
  THRESHOLDS: { ...THRESHOLDS, ...M.T }, WATCHERS, KINDS, DSL_KINDS, RULES, CATEGORIES, runAll, repairKey,
  addDays, daysBetween, mondayOf, dow, isWeekday, niceDate, gbp, plural, ymdOf,
};
