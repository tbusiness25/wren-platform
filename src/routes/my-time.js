'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const PF = require('../lib/payroll-file');

router.use(authenticate);
router.use((req, res, next) => {
  const me = parseInt(req.user && req.user.id, 10);
  if (!me || (req.user.role === 'parent') || req.user.parent_id) return res.status(403).json({ error: 'Staff only' });
  req.me = me;
  next();
});
const fail = (res, where, e) => { console.error(`[my-time] ${where}:`, e.message); res.status(500).json({ error: 'Could not load this just now.' }); };
const londonToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const hhmm = t => (t ? String(t).slice(0, 5) : null);
const mins = t => { const [h, m] = String(t || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };

async function person(db, me) {
  const { rows: [s] } = await db.query(
    `SELECT id, COALESCE(hours_per_week, contracted_hours) AS hours_week, contract_start::text AS start FROM staff WHERE id=$1`, [me]);
  const { rows: pattern } = await db.query(
    `SELECT day_of_week, shift_start::text AS shift_start, shift_end::text AS shift_end, COALESCE(is_off,false) AS is_off,
            COALESCE(lunch_break_minutes,0) AS lunch_break_minutes, room,
            COALESCE(effective_from::text,'2000-01-01') AS effective_from, COALESCE(effective_to::text,'9999-12-31') AS effective_to
       FROM staff_work_patterns WHERE staff_id=$1 ORDER BY day_of_week`, [me]).catch(() => ({ rows: [] }));
  return { id: me, hoursWeek: s && s.hours_week != null ? Number(s.hours_week) : null, start: s ? s.start : null, pattern };
}

/** Every absence on record for one person, newest first. A Wren-era row wins over the old import for the same start day. */
async function absences(db, p) {
  const { rows } = await db.query(
    `SELECT 'wren' AS source, id, start_date::text AS start, COALESCE(end_date, start_date)::text AS "end",
            COALESCE(NULLIF(request_type,''), absence_type) AS type, status, COALESCE(days_count, duration_days) AS days, duration_hours AS hours, half_day,
            CASE WHEN notes ~* 'reason:' THEN substring(notes from '(?i)reason:\\s*(.{1,60})') END AS reason
       FROM absence_requests WHERE staff_id=$1
     UNION ALL
     SELECT 'history' AS source, h.id, h.start_date::text, COALESCE(h.end_date, h.start_date)::text, h.absence_type, 'approved', h.duration_days, h.duration_hours, NULL, NULL
       FROM hr_absences h
      WHERE h.staff_id=$1 AND NOT EXISTS (SELECT 1 FROM absence_requests r WHERE r.staff_id=h.staff_id AND r.start_date=h.start_date)
      ORDER BY 3 DESC, 2 DESC`, [p.id]);
  return rows.map(r => {
    const kind = PF.classify(r.type, r.reason);
    // The payroll file's own rule: recorded hours win (capped at the contracted day, since a clock span includes the
    // break); with only days on record the hours come from their working pattern or weekly hours.
    const recorded = r.hours != null && Number(r.hours) > 0 ? Number(r.hours) : null;
    const h = PF.absenceHours(p, { start: r.start, end: r.end, hours: recorded, days: r.days, half_day: r.half_day }, r.start, r.end);
    const hours = h.hours > 0 ? h.hours : recorded, worked = recorded == null && h.hours > 0;
    return { id: `${r.source === 'wren' ? 'r' : 'h'}${r.id}`, kind, type: PF.KIND_LABEL[kind], start: r.start, end: r.end,
      days: r.days != null ? Number(r.days) : null, hours, hours_worked_out: worked, status: r.status, from_brighthr_history: r.source === 'history' };
  });
}

async function shifts(db, me) {
  const today = londonToday();
  const from = PF.addDays(today, -28), to = PF.addDays(today, 28);
  // Published weeks only, and only this person's rows: never an open shift, a colleague or a draft.
  const { rows } = await db.query(
    `SELECT rs.id, rs.shift_date::text AS date, rs.planned_start::text AS s, rs.planned_end::text AS e, COALESCE(rs.break_mins,0) AS break_mins,
            COALESCE(rs.is_absent,false) AS is_absent, r.name AS room
       FROM rota_shifts rs JOIN rota_weeks rw ON rw.id = rs.rota_week_id LEFT JOIN rooms r ON r.id = rs.room_id
      WHERE rs.staff_id=$1 AND rs.shift_date BETWEEN $2::date AND $3::date AND rw.published_at IS NOT NULL AND COALESCE(rs.is_open,false)=false
      ORDER BY rs.shift_date, rs.planned_start`, [me, from, to]);
  const items = rows.map(r => ({ id: r.id, date: r.date, start: hhmm(r.s), end: hhmm(r.e), break_mins: Number(r.break_mins),
    hours: r.s && r.e ? PF.r2(Math.max(0, mins(r.e) - mins(r.s) - Number(r.break_mins)) / 60) : null, room: r.room || null, absent: r.is_absent, past: r.date < today }));
  return { from, to, today, items };
}

function pattern(p) {
  const today = londonToday();
  const live = p.pattern.filter(x => x.effective_from <= today && x.effective_to >= today);
  const days = DAYS.slice(0, 5).map((name, i) => {
    const row = live.find(x => Number(x.day_of_week) === i);
    if (!row || row.is_off) return { day: name, working: false };
    return { day: name, working: true, start: hhmm(row.shift_start), end: hhmm(row.shift_end), break_mins: Number(row.lunch_break_minutes),
      hours: PF.r2(Math.max(0, mins(row.shift_end) - mins(row.shift_start) - Number(row.lunch_break_minutes)) / 60), room: row.room || null };
  });
  const total = PF.r2(days.reduce((n, d) => n + (d.hours || 0), 0));
  return { set: live.length > 0, days: live.length ? days : [], pattern_hours: live.length ? total : null, contracted_hours: p.hoursWeek };
}

async function holiday(db, me) {
  try {
    const a = await require('../services/leave-hours-service').allowanceFor(db, me, {});
    const b = a.balance || {};
    return { set: !!b.set, not_set_reason: b.notSetReason || null, year: a.year || null,
      allowance_hours: a.allowance ? a.allowance.allowanceHours : null, total_available_hours: b.totalAvailableHours ?? null,
      taken_hours: b.takenHours ?? null, booked_hours: b.bookedHours ?? null, pending_hours: b.pendingHours ?? null,
      bank_holiday_hours: b.bankHolidayHours ?? null, remaining_hours: b.remainingHours ?? null, in_days: a.in_days || null,
      model: a.model || null, buckets: a.buckets || null };   // b711 — two separate buckets from 2027
  } catch (e) { console.error('[my-time] holiday:', e.message); return { set: false, not_set_reason: 'The holiday figure could not be worked out just now.' }; }
}

async function toil(db, me) {
  const T = require('./toil');
  const inc = await T.includeHistoricalToil(db);
  const { rows: [r] } = await db.query(
    `SELECT ${T.BALANCE_SQL('t', inc)} AS balance,
            COALESCE(json_agg(json_build_object('type', type, 'hours', hours, 'date', occurred_on, 'reason', reason, 'source', source) ORDER BY occurred_on DESC)
                     FILTER (WHERE id IS NOT NULL), '[]') AS entries
       FROM ${T.TOIL_LEDGER} t WHERE staff_id=$1`, [me]);
  const entries = (r.entries || []).map(e => ({ type: e.type, hours: Number(e.hours), date: String(e.date).slice(0, 10), reason: e.reason || null,
    from_brighthr_history: e.source === 'brighthr-historical', counts_in_balance: e.source !== 'brighthr-historical' || inc }));
  return { balance_hours: Number(r.balance) || 0, history_counts_in_balance: inc, entries };
}

router.get('/', async (req, res) => {
  const db = getPool();
  try {
    const p = await person(db, req.me);
    const [abs, sh, hol, tl] = await Promise.all([absences(db, p), shifts(db, req.me), holiday(db, req.me), toil(db, req.me)]);
    res.set('Cache-Control', 'private, no-store');
    res.json({ staff_id: req.me, absences: abs, holiday: hol, toil: tl, shifts: sh, pattern: pattern(p) });
  } catch (e) { fail(res, 'all', e); }
});
router.get('/absences', async (req, res) => {
  const db = getPool();
  try { res.set('Cache-Control', 'private, no-store'); res.json({ staff_id: req.me, absences: await absences(db, await person(db, req.me)) }); }
  catch (e) { fail(res, 'absences', e); }
});
router.get('/shifts', async (req, res) => {
  try { res.set('Cache-Control', 'private, no-store'); res.json({ staff_id: req.me, ...(await shifts(getPool(), req.me)) }); }
  catch (e) { fail(res, 'shifts', e); }
});

// GET /api/my-time/wren?weeks=12 — 24 Dec 2026: my own time in Wren since the staff notice was agreed, who has looked at it and
// why, and the notice. Exactly what a manager can open. { on: false } until the owner has agreed the notice.
router.get('/wren', async (req, res) => {
  try {
    const db = getPool(), N = require('../lib/staff-usage-notice'), from = await N.personFrom(db);
    if (!from) return res.json({ on: false });
    const mine = await require('../lib/staff-usage-own').computePersonUsage(db, req.me, Math.min(26, Math.max(1, parseInt(req.query.weeks, 10) || 12)), { from });
    res.json({ on: true, mine, from, notice: N.NOTICE, looks: await N.looks(db, req.me) });
  } catch (e) { fail(res, 'wren', e); }
});

module.exports = router;
