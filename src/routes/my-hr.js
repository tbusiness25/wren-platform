'use strict';
const fs = require('fs');
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const LHS = require('../services/leave-hours-service');
const LES = require('../services/leave-entitlement-service');
const C = require('../lib/leave-cutover');

const S = () => process.env.PG_SCHEMA || 'ladn';
const isManager = req => ['manager', 'deputy_manager', 'admin', 'owner'].includes(req.user && req.user.role);
router.use(authenticate);
router.use((req, res, next) => {
  const me = parseInt(req.user && req.user.id, 10);
  if (!me || req.user.role === 'parent' || req.user.parent_id) return res.status(403).json({ error: 'Staff only' });
  if (req._portal === 'learning') return res.status(403).json({ error: 'hr_only', message: 'Only available on the HR portal.' });
  req.me = me; res.set('Cache-Control', 'private, no-store'); next();
});
// rc8 gate: until settings.my_hr_enabled = 'true', only managers may open My HR (to look before switching it on).
router.use(async (req, res, next) => {
  if (isManager(req) || await C.myHrOn(getPool())) return next();
  res.status(403).json({ error: 'not_enabled', message: 'My HR is not switched on yet.' });
});
const fail = (res, e) => { console.error('[my-hr]', e.message); res.status(500).json({ error: 'Could not load this just now.' }); };
const safe = async (label, fn, fallback) => { try { return await fn(); } catch (e) { console.error(`[my-hr] ${label}:`, e.message); return fallback; } };
const addDays = C.addDays;
const monday = d => addDays(d, -((new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7));
const ID_DOCS = () => { try { return require('../lib/id-documents').CATEGORIES; } catch (_) { return []; } };

function service(start, today) {
  if (!start || start > today) return null;
  const a = new Date(start + 'T00:00:00Z'), b = new Date(today + 'T00:00:00Z');
  let m = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth() - (b.getUTCDate() < a.getUTCDate() ? 1 : 0);
  const y = Math.floor(m / 12); m %= 12;
  const p = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  return y ? (m ? `${p(y, 'year')}, ${p(m, 'month')}` : p(y, 'year')) : (m ? p(m, 'month') : 'under a month');
}

async function leaveFor(db, staffId, on) {
  const c = await LHS.allowanceFor(db, staffId, { on });
  return { year: c.year.label, year_start: c.year.yearStart, year_end: c.year.yearEnd, model: c.model || 'inclusive', buckets: c.buckets, floor: c.floor,
    balance: c.balance, allowance: { weekly_hours: c.allowance.weeklyHours, workings: c.allowance.workings, bank_holidays: c.allowance.bankHolidaysInYear,
      holiday_hours: c.allowance.allowanceHours, bank_holiday_hours: c.allowance.bankHolidayAllowanceHours,
      parts: c.allowance.parts ? c.allowance.parts.map(p => ({ from: p.from, to: p.to, weekly_hours: p.weeklyHours, hours: p.holidayHours })) : null },
    carry_over: c.carry_over && c.carry_over.left_over_hours > 0 ? { left_over_hours: c.carry_over.left_over_hours, applied_hours: c.carry_over.applied_hours, not_carried_hours: c.carry_over.not_carried_hours, limit_days: c.carry_over.limit_days,
      agreed_by: c.carry_over.exception ? c.carry_over.exception.by_name || 'a manager' : null } : null,
    ledger: (c.ledger || []).map(l => ({ kind: l.kind, date: l.entry_date, end: l.end_date || l.entry_date, hours: l.hours, label: l.label, status: l.status || 'approved',
      is_void: !!l.is_void, why: l.is_void ? l.void_reason : l.detail })) };
}

async function record(db, id) {
  const today = C.londonToday();
  const { rows: [s] } = await db.query(
    `SELECT s.id, s.first_name, s.last_name, s.role, to_jsonb(s)->>'job_title' AS job_title, s.contract_start::text AS contract_start,
            s.contracted_hours, s.room_id, r.name AS room
       FROM ${S()}.staff s LEFT JOIN ${S()}.rooms r ON r.id=s.room_id WHERE s.id=$1`, [id]);
  if (!s) return null;
  const bhr = await safe('directory', async () => (await db.query(
    `SELECT job_title, start_date::text AS start_date FROM ${S()}.brighthr_employees WHERE staff_id=$1 AND NOT COALESCE(is_terminated,false) ORDER BY imported_at DESC LIMIT 1`, [id])).rows[0], null);
  const start = s.contract_start || (bhr && bhr.start_date) || null;

  const pattern = await safe('pattern', () => LES.workPatternFor(db, id), { dayHours: null });
  const policy = await LHS.hoursPolicy(db);
  const now = await safe('leave', () => leaveFor(db, id, today), null);
  const nextOn = `${Number(today.slice(0, 4)) + 1}-06-15`;
  const next = await safe('next year', () => leaveFor(db, id, nextOn), null);

  const toil = await safe('toil', async () => {
    const T = require('./toil'); const inc = await T.includeHistoricalToil(db);
    const { rows: [b] } = await db.query(`SELECT ${T.BALANCE_SQL('t', inc)} AS b FROM ${T.TOIL_LEDGER} t WHERE staff_id=$1`, [id]);
    const { rows } = await db.query(`SELECT type, hours, occurred_on::text AS date, reason FROM ${T.TOIL_LEDGER} t WHERE staff_id=$1 AND ($2 OR source <> 'brighthr-historical') ORDER BY occurred_on DESC LIMIT 20`, [id, inc]);
    return { balance_hours: Math.round((Number(b.b) || 0) * 100) / 100, entries: rows.map(r => ({ ...r, hours: Number(r.hours) })) };
  }, null);

  const rota = await safe('rota', async () => {
    const from = monday(today), to = addDays(from, 13);
    const { rows } = await db.query(
      `SELECT rs.shift_date::text AS date, to_char(rs.planned_start,'HH24:MI') AS start, to_char(rs.planned_end,'HH24:MI') AS "end",
              COALESCE(rs.break_mins,0) AS break_mins, COALESCE(rs.is_absent,false) AS is_absent, r.name AS room
         FROM ${S()}.rota_shifts rs JOIN ${S()}.rota_weeks rw ON rw.id=rs.rota_week_id LEFT JOIN ${S()}.rooms r ON r.id=rs.room_id
        WHERE rs.staff_id=$1 AND rs.shift_date BETWEEN $2::date AND $3::date AND rw.published_at IS NOT NULL AND NOT COALESCE(rs.is_open,false)
        ORDER BY rs.shift_date, rs.planned_start`, [id, from, to]);
    const m = t => { const [h, n] = String(t || '0:0').split(':').map(Number); return h * 60 + n; };
    const items = rows.map(r => ({ ...r, hours: r.start && r.end && !r.is_absent ? Math.round(Math.max(0, m(r.end) - m(r.start) - Number(r.break_mins)) / 60 * 100) / 100 : 0 }));
    return [0, 7].map(off => { const a = addDays(from, off), z = addDays(a, 6); const sh = items.filter(i => i.date >= a && i.date <= z);
      return { label: off ? 'Next week' : 'This week', from: a, to: z, shifts: sh, hours: Math.round(sh.reduce((n, i) => n + i.hours, 0) * 100) / 100 }; });
  }, []);

  const sickness = await safe('sickness', async () => {
    const { rows } = await db.query(
      `SELECT r.id, r.start_date::text AS start, COALESCE(r.end_date,r.start_date)::text AS "end", COALESCE(r.days_count,r.duration_days)::float AS days,
              f.returned_on::text AS returned_on, f.fit_to_work, f.adjustments_needed, f.adjustments, f.staff_comment, f.staff_signed_at, f.manager_signed_at, f.id AS form_id,
              r.rtw_form_at, r.rtw_interview_at
         FROM ${S()}.absence_requests r LEFT JOIN LATERAL (SELECT * FROM ${S()}.return_to_work_forms f WHERE f.absence_request_id=r.id AND f.staff_id=r.staff_id ORDER BY f.id DESC LIMIT 1) f ON true
        WHERE r.staff_id=$1 AND (r.request_type='sick' OR r.absence_type='sick') AND r.status='approved' AND r.start_date >= $2::date
        ORDER BY r.start_date DESC`, [id, addDays(today, -730)]);
    const old = await safe('old sickness', async () => (await db.query(
      `SELECT h.start_date::text AS start, COALESCE(h.end_date,h.start_date)::text AS "end", h.duration_days::float AS days FROM ${S()}.hr_absences h
        WHERE h.staff_id=$1 AND lower(h.absence_type) LIKE 'sick%' AND h.start_date >= $2::date
          AND NOT EXISTS (SELECT 1 FROM ${S()}.absence_requests r WHERE r.staff_id=h.staff_id AND r.start_date=h.start_date) ORDER BY h.start_date DESC`, [id, addDays(today, -730)])).rows, []);
    const all = [...rows, ...old].sort((a, b) => b.start.localeCompare(a.start));
    const year = all.filter(a => a.start >= addDays(today, -365));
    return { occasions_12m: year.length, days_12m: Math.round(year.reduce((n, a) => n + (a.days || 0), 0) * 10) / 10, items: all };
  }, null);

  const contracts = await safe('contracts', async () => (await db.query(
    `SELECT id, job_title, start_date::text AS start_date, contracted_hours::float AS contracted_hours, status, staff_signature_at, signed_pdf_path IS NOT NULL AS has_signed,
            (signed_pdf_path IS NOT NULL OR generated_pdf_path IS NOT NULL) AS has_pdf
       FROM ${S()}.staff_contracts WHERE staff_id=$1 AND COALESCE(status,'') NOT IN ('draft','cancelled','void') ORDER BY start_date DESC NULLS LAST, id DESC`, [id])).rows, []);
  const documents = await safe('documents', async () => (await db.query(
    `SELECT id, title, category, filename, uploaded_at FROM ${S()}.person_documents
      WHERE subject_type='staff' AND subject_id=$1 AND NOT COALESCE(deleted,false) AND file_deleted_at IS NULL AND visibility <> 'confidential' AND NOT (category = ANY($2::text[]))
      ORDER BY (category='contract') DESC, uploaded_at DESC`, [id, ID_DOCS()])).rows, []);
  const signed = await safe('signed', async () => (await db.query(
    `SELECT id, document_title AS title, signed_at FROM ${S()}.document_signatures WHERE staff_id=$1 AND signed_at IS NOT NULL AND revoked_at IS NULL ORDER BY signed_at DESC LIMIT 50`, [id])).rows, []);
  const raised = await safe('raised', async () => (await db.query(
    `SELECT id, status, created_at, completion_note FROM ${S()}.tasks WHERE source='my-hr' AND source_ref LIKE $1 ORDER BY id DESC LIMIT 10`, [`staff:${id}:%`])).rows, []);

  const weekly = pattern.weeklyHours || null;
  return {
    today, staff_id: id,
    person: { first_name: s.first_name, last_name: s.last_name, job_title: (bhr && bhr.job_title) || s.job_title || String(s.role || '').replace(/_/g, ' '), room: s.room,
      start_date: start, service: service(start, today), contracted_hours: s.contracted_hours != null ? Number(s.contracted_hours) : null },
    pattern: { set: !!pattern.dayHours, note: pattern.note, weekly_hours: weekly, days_per_week: pattern.daysPerWeek || null, day_hours: pattern.dayHours || null,
      average_day: weekly && pattern.daysPerWeek ? Math.round(weekly / pattern.daysPerWeek * 100) / 100 : null },
    switch: await safe('switch', () => C.state(db), null),
    new_rule_from: policy.split ? policy.split.effectiveFrom : null,
    leave: { now, next: next && next.year_start !== (now && now.year_start) ? next : null },
    toil, rota, sickness, contracts, documents, signed, raised,
  };
}

router.get('/', async (req, res) => { try { res.json(await record(getPool(), req.me)); } catch (e) { fail(res, e); } });
router.get('/staff/:id', async (req, res) => {
  if (!isManager(req)) return res.status(403).json({ error: 'Manager access required' });
  try { const r = await record(getPool(), parseInt(req.params.id, 10) || 0); r ? res.json(r) : res.status(404).json({ error: 'Not found' }); } catch (e) { fail(res, e); }
});

router.get('/contract/:id/pdf', async (req, res) => {
  try {
    const { rows: [c] } = await getPool().query(`SELECT staff_id, status, signed_pdf_path, generated_pdf_path FROM ${S()}.staff_contracts WHERE id=$1`, [parseInt(req.params.id, 10) || 0]);
    if (!c || (c.staff_id !== req.me && !isManager(req)) || ['draft', 'cancelled', 'void'].includes(c.status)) return res.status(404).json({ error: 'Not found' });
    const p = [c.signed_pdf_path, c.generated_pdf_path].find(x => x && fs.existsSync(x));
    if (!p) return res.status(404).json({ error: 'There is no copy of this contract on file yet. Ask the owner.' });
    res.type('application/pdf').sendFile(p);
  } catch (e) { fail(res, e); }
});

const TOPICS = { holiday: 'holiday hours', bank_holiday: 'bank-holiday hours', toil: 'TOIL', rota: 'rota or hours', contract: 'contract or pattern', sickness: 'sickness record', documents: 'documents', other: 'something else' };
router.post('/wrong', async (req, res) => {
  const db = getPool(), b = req.body || {};
  try {
    if (req.user.view_as) return res.status(403).json({ error: 'Not while viewing as somebody else' });
    const topic = TOPICS[b.topic] ? b.topic : 'other';
    const message = String(b.message || '').trim().slice(0, 1000);
    if (message.length < 5) return res.status(400).json({ error: 'Say a little about what looks wrong' });
    const { rows: [n] } = await db.query(`SELECT count(*)::int AS n FROM ${S()}.tasks WHERE source='my-hr' AND source_ref LIKE $1 AND status IN ('open','in_progress')`, [`staff:${req.me}:%`]);
    if (n.n >= 5) return res.status(429).json({ error: 'You already have five open notes. the owner will work through them.' });
    const { rows: [t] } = await db.query(
      `INSERT INTO ${S()}.tasks (title, description, status, priority, due_date, owner_staff_id, created_by, source, source_ref, area, action_kind, category)
       VALUES ($1,$2,'open','medium',CURRENT_DATE + 3,1,$3,'my-hr',$4,'staff','do','nursery') RETURNING id`,
      [`My HR: staff #${req.me} says their ${TOPICS[topic]} looks wrong`, `${message}\n\nSee their page: Roost → Time off → one person (staff #${req.me}).`, req.me, `staff:${req.me}:${Date.now()}`]);
    res.status(201).json({ ok: true, id: t.id });
  } catch (e) { fail(res, e); }
});

module.exports = router;
module.exports.record = record;
module.exports.service = service;
