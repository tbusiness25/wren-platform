'use strict';
const C = require('../chance');

const T = {
  reg_days: 56, reg_window: 28, reg_min: 6, reg_share: 0.30, reg_rise: 0.20, reg_p: 0.05, reg_luck: 0.05, reg_no_reason: 2, reg_room_taken: 0.7,
  unexplained_run: 2, unexplained_28: 3, unexplained_share: 0.2, away_days: 8, away_booked: 3,
  late_days: 28, late_times: 3, late_grace_min: 10, late_same_minute: 4, closing: '18:00',
  acc_days: 42, acc_hist: 182, acc_hist_min: 20, acc_child: 4, acc_luck: 0.1, acc_group: 4, acc_p: 0.05, acc_window_h: 2,
  bill_days: 30, bill_min_pence: 2000,
  room_open_days: 20, room_thin_share: 0.4, room_thin_days: 2,
  draft_days: 14, draft_min: 10,
};

const num = (v) => Number(v) || 0;

// ── the register, one line per child per booked day ─────────────────────────────────────────────────────────────
/**
 * What each day was: 'came', 'holiday', 'explained' (away with a reason somebody wrote or the family reported),
 * 'unexplained' (marked away, no reason anywhere) or 'unmarked' (booked, and the register says nothing at all).
 * A day is only 'unmarked' if the rest of the room's register was taken, and if nobody wrote a diary or observation
 * for the child that day: a missing tick is usually a missing tick. The reason itself is never read, only whether
 * there is one, and whether it says holiday.
 */
async function register(db, ctx, H) {
  if (ctx._register) return ctx._register;
  const from = H.addDays(ctx.today, -T.reg_days), to = H.addDays(ctx.today, -1);
  const seenOn = [];
  if (await H.has(db, ctx, 'daily_diary')) seenOn.push(`EXISTS (SELECT 1 FROM daily_diary x WHERE x.child_id = r.child_id AND x.date = r.d)`);
  if (await H.has(db, ctx, 'diary_entries')) seenOn.push(`EXISTS (SELECT 1 FROM diary_entries x WHERE x.child_id = r.child_id AND x.deleted_at IS NULL AND (x.occurred_at AT TIME ZONE 'Europe/London')::date = r.d)`);
  const hol = (await H.has(db, ctx, 'child_holidays')) ? `EXISTS (SELECT 1 FROM child_holidays h WHERE h.child_id = r.child_id AND h.date = r.d)` : 'false';
  const told = (await H.has(db, ctx, 'parent_reported_absences'))
    ? (extra) => `EXISTS (SELECT 1 FROM parent_reported_absences p WHERE p.child_id = r.child_id AND r.d BETWEEN p.start_date AND COALESCE(p.end_date, p.start_date)
        AND lower(COALESCE(p.status, '')) NOT IN ('rejected', 'cancelled', 'declined')${extra})` : () => 'false';
  const { rows } = await db.query(
    `WITH r AS (
       SELECT x.child_id, x.d, bool_or(x.came) AS came, bool_and(x.away) AS away, bool_or(x.reason) AS reason, bool_or(x.hol) AS hol
         FROM (SELECT a.child_id, a.date AS d, a.sign_in_time IS NOT NULL AND NOT COALESCE(a.absent, false) AS came, COALESCE(a.absent, false) AS away,
                      length(btrim(COALESCE(a.absence_reason, ''))) > 0 AS reason, COALESCE(a.absence_reason, '') ~* 'holiday|annual leave|vacation' AS hol
                 FROM attendance a WHERE a.date BETWEEN $1::date AND $2::date
               UNION ALL
               SELECT b.child_id, g.d::date, false, false, false, false
                 FROM generate_series($1::date, $2::date, interval '1 day') g(d)
                 JOIN child_bookings b ON b.is_active = true AND g.d::date BETWEEN b.start_date AND COALESCE(b.end_date, DATE '2100-01-01')
                  AND CASE EXTRACT(DOW FROM g.d)::int WHEN 1 THEN b.mon WHEN 2 THEN b.tue WHEN 3 THEN b.wed WHEN 4 THEN b.thu WHEN 5 THEN b.fri ELSE false END
                WHERE NOT EXISTS (SELECT 1 FROM attendance a WHERE a.child_id = b.child_id AND a.date = g.d::date)
                  -- somebody booked and never once on the register in eight weeks is an out-of-date booking, not an absence
                  AND EXISTS (SELECT 1 FROM attendance a WHERE a.child_id = b.child_id AND a.date BETWEEN $1::date AND $2::date AND (a.sign_in_time IS NOT NULL OR a.absent))) x
        GROUP BY 1, 2)
     SELECT r.child_id, r.d::text AS d, c.room_id, r.came, r.away, r.reason, (r.hol OR ${hol} OR ${told(` AND COALESCE(p.absence_type, '') ~* 'holiday'`)}) AS hol,
            ${told('')} AS told, ${seenOn.length ? `(NOT r.came AND NOT r.away AND (${seenOn.join(' OR ')}))` : 'false'} AS seen
       FROM r JOIN children c ON c.id = r.child_id AND ${H.activeChild('$3')}
      WHERE COALESCE(c.start_date, c.created_at::date) <= r.d ORDER BY r.child_id, r.d`, [from, to, ctx.today]);
  const closed = await H.closedDays(db, from, to);
  const roomDay = new Map();
  for (const r of rows) {
    const k = r.room_id + '|' + r.d, g = roomDay.get(k) || roomDay.set(k, { n: 0, marked: 0 }).get(k);
    g.n++; if (r.came || r.away || r.seen) g.marked++;
  }
  const by = new Map();
  for (const r of rows) {
    if (closed.has(r.d) || !H.isWeekday(r.d)) continue;
    let state = r.came || r.seen ? 'came' : r.hol ? 'holiday' : (r.reason || r.told) ? 'explained' : r.away ? 'unexplained' : 'unmarked';
    if (state === 'unmarked') { const g = roomDay.get(r.room_id + '|' + r.d); if (g.marked / g.n < T.reg_room_taken) continue; }
    if (!by.has(r.child_id)) by.set(r.child_id, []);
    by.get(r.child_id).push({ d: r.d, state });
  }
  return (ctx._register = by);
}

/**
 * Attendance dropping: the share of booked days missed in the last four weeks against the four before. DSL only.
 * One child in fifty has a run of colds that looks like a drop, so a drop where the family gave the reasons has to
 * stand out among all the children compared; two or more days nobody can explain need only be unlikely by themselves.
 * A week in bed is one thing happening, not five: the days are counted in spells before luck is worked out. (Tuned
 * 24 Dec 2026 with scripts/insight/month-test.js: before that, this rule alone asked about a cold every three weeks.)
 */
async function childAttendanceDropping(db, ctx, H) {
  const cut = H.addDays(ctx.today, -T.reg_window), tests = [];
  for (const [child, days] of await register(db, ctx, H)) {
    const use = days.filter(x => x.state !== 'holiday');
    const now = use.filter(x => x.d >= cut), was = use.filter(x => x.d < cut);
    if (now.length < T.reg_min || was.length < T.reg_min) continue;
    const miss = (l) => l.filter(x => x.state !== 'came').length;
    const a = miss(now), b = miss(was);
    const big = a / now.length >= T.reg_share && a / now.length - b / was.length >= T.reg_rise;
    const spells = (l) => l.filter((x, i) => x.state !== 'came' && (!i || l[i - 1].state === 'came')).length;
    const len = Math.max(1, (a + b) / Math.max(1, spells(now) + spells(was))), r = (x) => Math.round(x / len);
    tests.push({ p: C.fisherTail(r(a), r(now.length), r(b), r(was.length)), big, no_reason: now.filter(x => x.state === 'unexplained' || x.state === 'unmarked').length, f: { kind: 'child_attendance_dropping', subject_type: 'child', subject_id: child, ids: { child_ids: [child] },
      why: { missed: a, booked: now.length, missed_pct: Math.round(a / now.length * 100), missed_before: b, booked_before: was.length,
        missed_before_pct: Math.round(b / was.length * 100), with_reason: now.filter(x => x.state === 'explained').length, weeks: T.reg_window / 7, dates: now.filter(x => x.state !== 'came').map(x => x.d) },
      severity: Math.round(a / now.length * 100), worse_by: 15 } });
  }
  C.standsOut(tests, T.reg_luck);
  return tests.filter(t => t.big && (t.stands_out || (t.no_reason >= T.reg_no_reason && t.p <= T.reg_p))).map(t => t.f);
}

/** Away with nobody knowing why, or away a long time whatever the reason. DSL only. */
async function childAbsenceUnexplained(db, ctx, H) {
  const cut = H.addDays(ctx.today, -T.reg_window), out = [];
  const none = (x) => x.state === 'unexplained' || x.state === 'unmarked';
  for (const [child, days] of await register(db, ctx, H)) {
    const use = days.filter(x => x.state !== 'holiday');
    if (!use.length) continue;
    let run = 0, away = 0;
    for (let i = use.length - 1; i >= 0 && none(use[i]); i--) run++;
    for (let i = use.length - 1; i >= 0 && use[i].state !== 'came'; i--) away++;
    const last28 = use.filter(x => x.d >= cut), n = last28.filter(none).length;
    const often = n >= T.unexplained_28 && n / last28.length >= T.unexplained_share;
    // a long time, whatever the reason: more than a week from the first day missed, so a week with a cold is not one
    const gone = use.slice(use.length - away), long = away >= T.away_booked && H.daysBetween(gone[0].d, gone[away - 1].d) + 1 >= T.away_days;
    if (run < T.unexplained_run && !often && !long) continue;
    out.push({ kind: 'child_absence_unexplained', subject_type: 'child', subject_id: child, ids: { child_ids: [child] },
      why: { run_no_reason: run, no_reason: n, booked: last28.length, unmarked: last28.filter(x => x.state === 'unmarked').length, away_run: away, long, weeks: T.reg_window / 7,
        last_seen: (use.filter(x => x.state === 'came').pop() || {}).d || null, dates: [...new Set([...last28.filter(none), ...(long ? gone : [])].map(x => x.d))].sort() },
      severity: run * 10 + away * 2 + n, worse_by: 10 });
  }
  return out;
}

/** The same family collecting after the booked finish, three times in four weeks. */
async function lateCollections(db, ctx, H) {
  const { rows } = await db.query(
    `WITH o AS (
       SELECT a.child_id, a.date AS d, max(a.sign_out_time AT TIME ZONE 'Europe/London') AS out_at
         FROM attendance a WHERE a.date >= $1::date - $2::int AND a.date < $1::date AND a.sign_out_time IS NOT NULL AND NOT COALESCE(a.absent, false) GROUP BY 1, 2),
          m AS (SELECT o.*, count(*) OVER (PARTITION BY o.d, date_trunc('minute', o.out_at)) AS same_minute FROM o)
     SELECT m.child_id, m.d::text AS d, m.same_minute::int AS same_minute,
            (EXTRACT(EPOCH FROM (m.out_at::time - COALESCE(max(b.finish_time), $3::time))) / 60)::int AS late
       FROM m JOIN children c ON c.id = m.child_id AND ${H.activeChild('$1')}
       LEFT JOIN child_bookings b ON b.child_id = m.child_id AND b.is_active = true AND m.d BETWEEN b.start_date AND COALESCE(b.end_date, DATE '2100-01-01')
         AND CASE EXTRACT(DOW FROM m.d)::int WHEN 1 THEN b.mon WHEN 2 THEN b.tue WHEN 3 THEN b.wed WHEN 4 THEN b.thu WHEN 5 THEN b.fri ELSE false END
      GROUP BY 1, 2, 3, m.out_at ORDER BY 1, 2`, [ctx.today, T.late_days, T.closing]);
  const by = new Map();
  for (const r of rows) {
    if (!by.has(r.child_id)) by.set(r.child_id, { days: 0, late: [], on: [] });
    const g = by.get(r.child_id); g.days++;
    // several children signed out in the very same minute is somebody closing the register, not the pick-up time
    if (r.late >= T.late_grace_min && r.same_minute < T.late_same_minute) { g.late.push(r.late); g.on.push(r.d); }
  }
  const out = [];
  for (const [child, g] of by) {
    if (g.late.length < T.late_times) continue;
    out.push({ kind: 'family_late_collection', subject_type: 'family', subject_id: child, ids: { child_ids: [child] },
      why: { times: g.late.length, days: g.days, most_minutes: Math.max(...g.late), usual_minutes: [...g.late].sort((x, y) => x - y)[Math.floor(g.late.length / 2)], weeks: T.late_days / 7, grace: T.late_grace_min, dates: g.on },
      severity: g.late.length, worse_by: 2 });
  }
  return out;
}

/**
 * Accidents: for one child, in one place, and at one time of day, each against what is usual.
 *   child  four or more in six weeks AND more than children in the same room usually have
 *   place  four or more in six weeks AND more than that place had in the half year before
 *   time   four or more in the same two hours in one place or room, against the usual spread over the day
 * Where the form has no place written on it, the child's room is used.
 */
async function accidents(db, ctx, H) {
  const { rows } = await db.query(
    `SELECT i.id, i.child_id, i.incident_date::text AS d, to_char(i.incident_time, 'HH24:MI') AS t, c.room_id,
            NULLIF(lower(btrim(i.location)), '') AS place_key, NULLIF(btrim(i.location), '') AS place, (${H.activeChild('$1')}) AS here
       FROM incidents i LEFT JOIN children c ON c.id = i.child_id
      WHERE i.incident_type ~* 'accident|injur' AND i.incident_date > $1::date - $2::int AND i.incident_date <= $1::date
      ORDER BY i.incident_date, i.id`, [ctx.today, T.acc_days + T.acc_hist]);
  const cut = H.addDays(ctx.today, -T.acc_days);
  const recent = rows.filter(r => r.d > cut), before = rows.filter(r => r.d <= cut);
  const weeks = T.acc_days / 7, scale = T.acc_days / T.acc_hist, known = before.length >= T.acc_hist_min;
  const out = [];

  // ── one child, against the other children in the room
  const { rows: sizes } = await db.query(`SELECT c.room_id, count(*)::int AS n FROM children c WHERE ${H.activeChild('$1')} GROUP BY 1`, [ctx.today]);
  const size = new Map(sizes.map(r => [r.room_id, r.n]));
  const kids = new Map();
  recent.forEach(r => { if (r.child_id && r.here) (kids.get(r.child_id) || kids.set(r.child_id, []).get(r.child_id)).push(r); });
  const tests = [];
  for (const [child, l] of kids) {
    const room = l[0].room_id, peers = Math.max(1, (size.get(room) || 1) - 1);
    const usual = recent.filter(r => r.room_id === room && r.child_id !== child && r.here).length / peers;
    tests.push({ p: C.poissonTail(l.length, Math.max(0.3, usual)), n: l.length, f: { kind: 'child_repeat_accidents', subject_type: 'child', subject_id: child, ids: { child_ids: [child], incident_ids: l.map(r => r.id) },
      why: { times: l.length, last: l[l.length - 1].d, weeks, room_usual: Math.round(usual * 10) / 10, dates: [...new Set(l.map(r => r.d))] }, severity: l.length, worse_by: 1 } });
  }
  // every child here was compared, including the ones with no accident at all: in a big enough group somebody always has five
  for (let i = [...size.values()].reduce((x, y) => x + y, 0) - tests.length; i > 0; i--) tests.push({ p: 1, n: 0 });
  C.standsOut(tests, T.acc_luck);
  tests.filter(t => t.stands_out && t.n >= T.acc_child).forEach(t => out.push(t.f));

  // ── groups: a place somebody wrote down, or the child's room when nobody did
  const keyOf = (r) => (r.place_key ? 'place:' + H.sha(r.place_key) : (r.room_id != null ? 'room:' + r.room_id : null));
  const groups = new Map();
  recent.forEach(r => { const k = keyOf(r); if (k) (groups.get(k) || groups.set(k, []).get(k)).push(r); });
  const old = new Map(); before.forEach(r => { const k = keyOf(r); if (k) (old.get(k) || old.set(k, []).get(k)).push(r); });
  const big = [...groups].filter(([, l]) => l.length >= T.acc_group);
  const subject = (k, l) => (k.startsWith('room:') ? { subject_type: 'room', subject_id: l[0].room_id } : { subject_type: 'place', subject_id: null });
  const idsOf = (l) => ({ incident_ids: l.map(r => r.id), child_ids: [...new Set(l.map(r => r.child_id).filter(Boolean))] });
  for (const [k, l] of big) {
    const was = (old.get(k) || []).length, usual = was * scale;
    // no half year behind us: the plain count stands for a written place; a whole room is not called unusual blind
    if (!known && k.startsWith('room:')) continue;
    // one child counts twice at most here: a child who keeps falling is the rule above, not the place
    const per = new Map(); l.forEach(r => per.set(r.child_id, (per.get(r.child_id) || 0) + 1));
    const n = [...per.values()].reduce((a, x) => a + Math.min(2, x), 0);
    if (n < T.acc_group) continue;
    // of all this place's accidents, how many would fall in the last six weeks by luck? (the half year before is a small sample too)
    if (known && C.binomTail(n + was, n, T.acc_days / (T.acc_days + T.acc_hist)) * big.length >= T.acc_p) continue;
    const place = l[0].place ? l[0].place.slice(0, 60) : null;
    out.push({ kind: 'place_repeat_accidents', ...subject(k, l), subject_key: k, ids: idsOf(l),
      why: { ...(place ? { place } : {}), times: l.length, children: new Set(l.map(r => r.child_id)).size, weeks, usual: known ? Math.round(usual * 10) / 10 : null, dates: [...new Set(l.map(r => r.d))] }, severity: l.length, worse_by: 2 });
  }

  // ── the same two hours. Usual = how the half year before was spread over the day (or, with little history, evenly over ten hours)
  const hour = (r) => (r.t ? Number(r.t.slice(0, 2)) + Number(r.t.slice(3, 5)) / 60 : null);
  const inW = (h, w) => h != null && h >= w && h < w + T.acc_window_h;
  const hist = before.map(hour).filter(h => h != null);
  const starts = []; for (let w = 7; w <= 17; w++) starts.push(w);
  const share = (w) => (hist.length >= 30 ? (hist.filter(h => inW(h, w)).length + 1) / (hist.length + 5) : T.acc_window_h / 10);
  const timed = big.filter(([, l]) => l.filter(r => r.t).length >= T.acc_group);
  for (const [k, l] of timed) {
    const all = l.filter(r => r.t);
    let best = null;
    for (const w of starts) {
      const hit = all.filter(r => inW(hour(r), w));
      if (hit.length < T.acc_group) continue;
      const p = C.binomTail(all.length, hit.length, share(w)) * starts.length * timed.length;   // eleven windows in each group were looked at
      if (p < T.acc_p && (!best || p < best.p)) best = { w, hit, p, usual: share(w) };
    }
    if (!best) continue;
    const place = l[0].place ? l[0].place.slice(0, 60) : null, two = (h) => String(h).padStart(2, '0') + ':00';
    out.push({ kind: 'accident_time_cluster', ...subject(k, l), subject_key: k, ids: idsOf(best.hit),
      why: { ...(place ? { place } : {}), times: best.hit.length, of: all.length, time: `${two(best.w)} and ${two(best.w + T.acc_window_h)}`, usual_in_ten: Math.max(1, Math.round(best.usual * 10)), weeks, dates: [...new Set(best.hit.map(r => r.d))] },
      severity: best.hit.length, worse_by: 2 });
  }
  return out;
}

/** A family with a bill more than 30 days past its due date. The balance is finance-ai's (siblings once, credit and Direct Debit counted). */
async function billUnpaid(db, ctx, H, already) {
  if (!(await H.has(db, ctx, 'invoices'))) return [];
  const r = await require('../finance-ai/facts').unpaid(db, { minDays: T.bill_days, now: ctx.now });
  return r.families.filter(f => f.balance_pence >= T.bill_min_pence && !f.child_ids.some(id => already.has(Number(id)))).map(f => {
    const child = Math.min(...f.child_ids.map(Number));
    return { kind: 'family_bill_unpaid', subject_type: 'family', subject_id: child, ids: { child_ids: f.child_ids.map(Number), invoice_ids: f.invoices.map(i => i.invoice_id) },
      why: { balance_pence: f.balance_pence, days_overdue: f.days_overdue, bills: f.invoices.length, dates: f.invoices.map(i => H.ymdOf(i.due_on || i.issued_on)).filter(Boolean).sort() }, severity: f.days_overdue, worse_by: 30 };
  });
}

/** The next four weeks: more children booked than a room holds, or a full room with much of its team on leave. */
async function roomPressure(db, ctx, H) {
  if (!(await H.has(db, ctx, 'child_bookings'))) return [];
  const end = H.addDays(ctx.today, 45), closed = await H.closedDays(db, ctx.today, end);
  const days = []; for (let d = H.addDays(ctx.today, 1); days.length < T.room_open_days && d <= end; d = H.addDays(d, 1)) if (H.isWeekday(d) && !closed.has(d)) days.push(d);
  if (!days.length) return [];
  const { rows: rooms } = await db.query(
    `SELECT id, COALESCE((to_jsonb(r)->>'legal_capacity')::int, capacity, (to_jsonb(r)->>'target_capacity')::int) AS holds,
            COALESCE((to_jsonb(r)->>'target_capacity')::int, capacity) AS aim FROM rooms r`);
  const { rows: kids } = await db.query(
    `SELECT COALESCE(b.room_id, c.room_id) AS room_id, g.d::date::text AS d, count(DISTINCT c.id)::int AS n
       FROM unnest($1::date[]) g(d) JOIN child_bookings b ON b.is_active = true AND g.d BETWEEN b.start_date AND COALESCE(b.end_date, DATE '2100-01-01')
        AND CASE EXTRACT(DOW FROM g.d)::int WHEN 1 THEN b.mon WHEN 2 THEN b.tue WHEN 3 THEN b.wed WHEN 4 THEN b.thu WHEN 5 THEN b.fri ELSE false END
       JOIN children c ON c.id = b.child_id AND COALESCE(c.is_active, true) AND NOT COALESCE(c.is_demo, false) AND c.erased_at IS NULL
        AND (c.leave_date IS NULL OR c.leave_date >= g.d) AND COALESCE(c.start_date, g.d) <= g.d
       ${(await H.has(db, ctx, 'child_holidays')) ? 'WHERE NOT EXISTS (SELECT 1 FROM child_holidays h WHERE h.child_id = c.id AND h.date = g.d)' : ''}
      GROUP BY 1, 2`, [days]);
  const { rows: team } = await db.query(`SELECT s.room_id, count(*)::int AS n FROM staff s WHERE ${H.ACTIVE_STAFF} AND s.room_id IS NOT NULL GROUP BY 1`);
  const { rows: off } = (await H.has(db, ctx, 'absence_requests')) ? await db.query(
    `SELECT s.room_id, g.d::date::text AS d, count(DISTINCT s.id)::int AS n
       FROM unnest($1::date[]) g(d) JOIN absence_requests a ON a.status = 'approved' AND g.d BETWEEN a.start_date AND COALESCE(a.end_date, a.start_date)
       JOIN staff s ON s.id = a.staff_id AND ${H.ACTIVE_STAFF} AND s.room_id IS NOT NULL GROUP BY 1, 2`, [days]) : { rows: [] };
  const at = (l, room, d) => (l.find(x => x.room_id === room && x.d === d) || { n: 0 }).n;
  const out = [];
  for (const r of rooms) {
    if (!r.holds) continue;
    const staff = (team.find(t => t.room_id === r.id) || { n: 0 }).n;
    const over = days.filter(d => at(kids, r.id, d) > r.holds);
    const thin = staff >= 3 ? days.filter(d => at(kids, r.id, d) >= r.aim && at(off, r.id, d) / staff >= T.room_thin_share) : [];
    if (!over.length && thin.length < T.room_thin_days) continue;
    const both = [...new Set([...over, ...thin])].sort();
    out.push({ kind: 'room_pressure', subject_type: 'room', subject_id: r.id, ids: { room_ids: [r.id] },
      why: { over_days: over.length, most_children: Math.max(...both.map(d => at(kids, r.id, d))), holds: r.holds, thin_days: thin.length, room_staff: staff,
        most_off: Math.max(...both.map(d => at(off, r.id, d))), first: both[0], of_days: days.length, dates: both },
      severity: over.length * 3 + thin.length, worse_by: 3 });
  }
  return out;
}

/** Work started and not finished: drafts, observations waiting for a check, and reports waiting to go. Never whose. */
async function draftsStock(db, ctx, H) {
  const old = `$1::date - ${T.draft_days}`, n = async (table, sql) => ((await H.has(db, ctx, table)) ? (await db.query(sql, [ctx.today])).rows[0] : { n: 0, oldest: 0 });
  const drafts = await n('observation_drafts', `SELECT count(*)::int AS n, COALESCE(max($1::date - created_at::date), 0)::int AS oldest FROM observation_drafts WHERE updated_at < ${old} AND created_at > $1::date - 365`);
  const waiting = await n('observations', `SELECT count(*)::int AS n, COALESCE(max($1::date - created_at::date), 0)::int AS oldest FROM observations
      WHERE deleted_at IS NULL AND NOT COALESCE(dsl_only, false) AND review_status IN ('draft', 'pending_review', 'returned') AND created_at < ${old} AND created_at > $1::date - 365`);
  const reports = await n('reports', `SELECT count(*)::int AS n, COALESCE(max($1::date - created_at::date), 0)::int AS oldest FROM reports r
      WHERE status IN ('draft', 'in_progress', 'awaiting_review') AND created_at < ${old} AND created_at > $1::date - 365 AND (to_jsonb(r)->>'duplicate_of') IS NULL`);
  const total = num(drafts.n) + num(waiting.n) + num(reports.n);
  if (total < T.draft_min) return [];
  return [{ kind: 'drafts_piling_up', subject_type: 'setting', subject_id: null, subject_key: 'drafts', ids: {},
    why: { total, drafts: drafts.n, waiting: waiting.n, reports: reports.n, oldest_days: Math.max(drafts.oldest, waiting.oldest, reports.oldest), days: T.draft_days }, severity: total, worse_by: Math.max(5, Math.round(total * 0.25)) }];
}

module.exports = { T, register, childAttendanceDropping, childAbsenceUnexplained, lateCollections, accidents, billUnpaid, roomPressure, draftsStock };
