'use strict';
/**
 * b711 — mounted inside /api/leave (see leave.js, which has already authenticated and refused parents).
 *   GET  /switch                     anyone: is holiday booked in BrightHR or Wren today
 *   GET  /cutover                    manager: the reconcile table
 *   PUT  /cutover/date               approver: the cutover date ('' clears it)
 *   POST /cutover/figure/:staffId    manager: one BrightHR figure, keyed in
 *   POST /cutover/import             manager: paste/upload the export (apply:true to save)
 *   POST /cutover/accept/:staffId    approver: accept a row
 *   POST /cutover/golive             approver: Wren takes over (refused while any row differs)
 *   POST /log                        manager: sickness or TOIL after the day (defaults to yesterday)
 *   GET/POST /patterns, POST /patterns/:id/confirm|dismiss   manager: drafts from rota history
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const C = require('../lib/leave-cutover');
const WPP = require('../lib/work-pattern-proposal');
const approvers = require('../lib/staffing-approvers');

const S = () => process.env.PG_SCHEMA || 'ladn';
const isManager = req => ['manager', 'deputy_manager', 'admin', 'owner'].includes(req.user && req.user.role);
const managerOnly = (req, res, next) => (isManager(req) ? next() : res.status(403).json({ error: 'Manager access required' }));
const approverOnly = async (req, res, next) => {
  try {
    if (isManager(req) && await approvers.isApprover(getPool(), req.user)) return next();
    res.status(403).json({ error: `Only ${await approvers.approverLabel(getPool())} can do this` });
  } catch (e) { fail(res, e); }
};
const isDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const fail = (res, e) => {
  if (e && (e.code === 'bad' || e.code === 'blocked')) return res.status(e.code === 'blocked' ? 409 : 400).json({ error: e.message, code: e.code, blocking: e.blocking });
  console.error('[leave-cutover]', e.message); res.status(500).json({ error: 'Something went wrong. Nothing was changed.' });
};
const id = req => parseInt(req.params.id, 10) || 0;
const asAtOf = async (req) => (isDate(req.body && req.body.as_at) ? req.body.as_at : C.asAtFor((await C.state(getPool())).cutover_date));

router.get('/switch', async (req, res) => {
  try {
    const on = await C.myHrOn(getPool());   // rc8 gate: the pages show My HR only when my_hr is true (on, or a manager looking ahead)
    const mgr = ['manager', 'deputy_manager', 'admin', 'owner'].includes(req.user && req.user.role);
    res.json(Object.assign(await C.state(getPool()), { my_hr: on || mgr, my_hr_enabled: on }));
  } catch (e) { fail(res, e); }
});
router.get('/cutover', managerOnly, async (req, res) => {
  try { res.set('Cache-Control', 'private, no-store'); res.json(await C.reconcile(getPool(), req.query.as_at)); } catch (e) { fail(res, e); }
});
router.put('/cutover/date', approverOnly, async (req, res) => {
  try {
    const d = String((req.body && req.body.date) || '');
    if (d && !isDate(d)) return res.status(400).json({ error: 'The date must be YYYY-MM-DD' });
    const db = getPool();
    const now = await C.state(db);
    if (now.live) return res.status(409).json({ error: 'Wren has already taken over. The date cannot be moved now.' });
    await C.setSetting(db, 'brighthr_absence_cutover_date', d, req.user.id);
    res.json(await C.state(db));
  } catch (e) { fail(res, e); }
});
router.post('/cutover/figure/:id', managerOnly, async (req, res) => {
  try {
    const b = req.body || {};
    await C.saveFigure(getPool(), { staffId: id(req), asAt: await asAtOf(req), value: b.value, unit: b.unit, toil: b.toil, carry: b.carry, by: req.user.id });
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});
router.post('/cutover/import', managerOnly, async (req, res) => {
  try {
    const b = req.body || {};
    const out = await C.importExport(getPool(), { text: b.text, unit: b.unit, asAt: await asAtOf(req), apply: b.apply === true, by: req.user.id });
    res.status(out.errors.length ? 400 : 200).json(out);
  } catch (e) { fail(res, e); }
});
router.post('/cutover/accept/:id', approverOnly, async (req, res) => {
  try { const b = req.body || {}; res.json(await C.accept(getPool(), { staffId: id(req), asAt: await asAtOf(req), note: b.note, carry: b.carry, by: req.user.id })); }
  catch (e) { fail(res, e); }
});
router.post('/cutover/golive', approverOnly, async (req, res) => { try { res.json(await C.goLive(getPool(), req.user.id)); } catch (e) { fail(res, e); } });

// ── Logging after the day — the real BrightHR habit for sickness and TOIL ────
router.post('/log', managerOnly, async (req, res) => {
  const db = getPool(), b = req.body || {};
  try {
    const staffId = parseInt(b.staff_id, 10);
    const date = isDate(b.date) ? b.date : C.addDays(C.londonToday(), -1);
    const end = isDate(b.end_date) && b.end_date >= date ? b.end_date : date;
    const note = String(b.note || '').trim().slice(0, 500) || null;
    const { rows: [who] } = await db.query(`SELECT id FROM ${S()}.staff WHERE id=$1`, [staffId]);
    if (!who) return res.status(400).json({ error: 'Choose a member of staff' });
    if (date > C.londonToday()) return res.status(400).json({ error: 'This is for days that have already happened' });
    if (b.type === 'sick') {
      const { rows: clash } = await db.query(
        `SELECT 1 FROM ${S()}.absence_requests WHERE staff_id=$1 AND request_type='sick' AND status IN ('approved','pending') AND start_date <= $3::date AND COALESCE(end_date,start_date) >= $2::date`, [staffId, date, end]);
      if (clash.length) return res.status(409).json({ error: 'Sickness is already recorded for those dates' });
      let days = 0; for (let d = date; d <= end; d = C.addDays(d, 1)) if (![0, 6].includes(new Date(d + 'T00:00:00Z').getUTCDay())) days++;
      const { rows: [r] } = await db.query(
        `INSERT INTO ${S()}.absence_requests (staff_id, start_date, end_date, request_type, absence_type, days_count, notes, status, approved_by, created_via, reported_channel, reported_to)
         VALUES ($1,$2::date,$3::date,'sick','sick',$4,$5,'approved',$6,'wren','logged_by_manager',$6) RETURNING id`, [staffId, date, end, days, note, req.user.id]);
      // The return-to-work follow-up is the existing one: it lists every approved sickness absence.
      return res.status(201).json({ ok: true, id: r.id, type: 'sick', date, end_date: end });
    }
    if (b.type === 'toil_earned' || b.type === 'toil_used') {
      const hours = Number(b.hours);
      if (!(hours > 0 && hours <= 24)) return res.status(400).json({ error: 'How many hours? (up to 24)' });
      const type = b.type === 'toil_earned' ? 'earned' : 'used';
      const T = require('./toil');
      const lock = await T.readToilLock(db);
      if (T.isEarning(type, hours) && T.lockApplies(lock, date) && !(await approvers.isApprover(db, req.user)))
        return res.status(403).json({ error: T.TOIL_LOCK_MESSAGE, code: 'toil_locked' });
      const { rows: [r] } = await db.query(
        `INSERT INTO ${S()}.toil_entries (staff_id, type, hours, occurred_on, reason, approved_by) VALUES ($1,$2,$3,$4::date,$5,$6) RETURNING id`,
        [staffId, type, hours, date, note, req.user.id]);
      return res.status(201).json({ ok: true, id: r.id, type: b.type, date, hours });
    }
    res.status(400).json({ error: 'Choose sickness, TOIL earned or TOIL used' });
  } catch (e) { fail(res, e); }
});

// ── Working patterns proposed from rota history ──────────────────────────────
router.get('/patterns', managerOnly, async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `SELECT p.id, p.staff_id, p.days, p.basis, p.status, s.first_name || ' ' || s.last_name AS name
         FROM ${S()}.work_pattern_proposals p JOIN ${S()}.staff s ON s.id=p.staff_id WHERE p.status='draft' ORDER BY p.staff_id`);
    res.json({ drafts: rows });
  } catch (e) { fail(res, e); }
});
router.post('/patterns', managerOnly, async (req, res) => { try { res.json({ drafted: await WPP.draftAll(getPool()) }); } catch (e) { fail(res, e); } });
router.post('/patterns/:id/confirm', approverOnly, async (req, res) => { try { res.json(await WPP.confirm(getPool(), id(req), req.user.id)); } catch (e) { fail(res, e); } });
router.post('/patterns/:id/dismiss', managerOnly, async (req, res) => {
  try { await getPool().query(`UPDATE ${S()}.work_pattern_proposals SET status='dismissed', decided_by=$2, decided_at=now() WHERE id=$1 AND status='draft'`, [id(req), req.user.id]); res.json({ ok: true }); }
  catch (e) { fail(res, e); }
});

module.exports = router;
