'use strict';
/* ===========================================================================
 * sign-off-tracker.js — b676 (2026-11-30)   mounted at /api/sign-off-tracker
 *
 * MANAGERS ONLY, every route. Reached from Roost → Staff → Sign-offs.
 * It is deliberately NOT on the Seed (HR) or cook allow-lists: nothing here is
 * for a member of staff to call.
 *
 *   GET  /people                    one line per person: unsigned documents, deep dive, room meetings; per-room counts
 *   GET  /prepared                  sign-offs that are ready but not asked
 *   POST /prepared/:id/send         ask now  { confirm:true }   <- the moment it reaches staff screens
 *   POST /prepared/:id/cancel       remove a prepared sign-off that was never sent
 *   GET  /absence-policy            the draft, its words, and what to check before approving
 *   POST /absence-policy/approve    make the draft the policy  { confirm:true }  (asks nobody to sign)
 *   GET  /reminders                 the reminder rule and who it would remind today (counts)
 *   PUT  /reminders                 { enabled:true|false }
 *
 * Sending and approving need { confirm:true } in the body, so a stray request cannot put
 * a document in front of the whole staff team.
 * ===========================================================================*/

const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const SO = require('../lib/sign-off');
const T = require('../lib/sign-off-tracker');
const AP = require('../lib/absence-policy');

const isManager = req => SO.MANAGER_ROLES.includes(req.user && req.user.role);
const intId = v => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const fail = (res, e, where) => { console.error(`[sign-off-tracker/${where}]`, e.message); res.status(500).json({ error: 'Something went wrong. Nothing was changed.' }); };
async function audit(db, req, action, entityId, meta) {
  try {
    await db.query(
      `INSERT INTO ${SO.SCHEMA()}.audit_log (actor_type, actor_id, action, entity_type, entity_id, meta)
       VALUES ('staff', $1, $2, 'sign_off', $3, $4)`, [req.user.id, action, String(entityId), JSON.stringify(meta || {})]);
  } catch (_) { /* the audit table differs between editions; the rows themselves carry who and when */ }
}

router.use(authenticate);
router.use((req, res, next) => {
  if (!req.user || !req.user.id || !isManager(req)) return res.status(403).json({ error: 'Only a manager can do this.' });
  res.set('Cache-Control', 'private, no-store');
  next();
});

router.get('/people', async (req, res) => {
  try { res.json(await T.people(getPool())); } catch (e) { fail(res, e, 'people'); }
});

router.get('/prepared', async (req, res) => {
  try { res.json({ prepared: await T.listPrepared(getPool()) }); } catch (e) { fail(res, e, 'prepared'); }
});

router.post('/prepared/:id/send', async (req, res) => {
  const id = intId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad id' });
  if ((req.body || {}).confirm !== true) return res.status(400).json({ error: 'Confirm that you want to send this to staff.' });
  try {
    const db = getPool();
    const out = await T.sendPrepared(db, id, req.user.id);
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    await audit(db, req, 'sign_off_prepared_sent', id, { batch_key: out.batch_key, asked: out.asked, due_date: out.due_date });
    res.status(201).json(out);
  } catch (e) { fail(res, e, 'prepared-send'); }
});

router.post('/prepared/:id/cancel', async (req, res) => {
  const id = intId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad id' });
  try {
    const out = await T.cancelPrepared(getPool(), id, req.user.id);
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    res.json(out);
  } catch (e) { fail(res, e, 'prepared-cancel'); }
});

router.get('/absence-policy', async (req, res) => {
  try {
    const db = getPool();
    const st = await AP.status(db);
    if (!st.installed) return res.json(st);
    const pol = await AP.policyRow(db);
    // The words, as the sign-off pop-up will show them (escaped, light markdown).
    res.json(Object.assign(st, { html: SO.textToHtml(pol.content) }));
  } catch (e) { fail(res, e, 'absence-policy'); }
});

router.post('/absence-policy/approve', async (req, res) => {
  if ((req.body || {}).confirm !== true) return res.status(400).json({ error: 'Confirm that you have read the policy and approve its wording.' });
  try {
    const db = getPool();
    const out = await AP.approve(db, { by: req.user.id, byName: req.user.name || null });
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    await audit(db, req, 'absence_policy_approved', out.policy.id, { version: out.policy.version });
    res.json(out);
  } catch (e) { fail(res, e, 'absence-policy-approve'); }
});

router.get('/reminders', async (req, res) => {
  try {
    const db = getPool();
    const cfg = await T.getReminderConfig(db);
    const found = await T.reminderCandidates(db, cfg);
    res.json({ enabled: cfg.enabled, after_days: cfg.after_days, repeat_days: cfg.repeat_days, switched_at: cfg.at,
      would_remind: found.candidates.length, people_waiting: found.people_waiting, reminded_recently: found.reminded_recently });
  } catch (e) { fail(res, e, 'reminders'); }
});

router.put('/reminders', async (req, res) => {
  const b = req.body || {};
  if (typeof b.enabled !== 'boolean') return res.status(400).json({ error: 'Say whether the reminders are on or off.' });
  try {
    const db = getPool();
    const cfg = await T.setReminderConfig(db, { enabled: b.enabled }, req.user.id);
    await audit(db, req, b.enabled ? 'sign_off_reminders_on' : 'sign_off_reminders_off', T.REMINDER_KEY, {});
    res.json({ ok: true, enabled: cfg.enabled, after_days: cfg.after_days, repeat_days: cfg.repeat_days });
  } catch (e) { fail(res, e, 'reminders-set'); }
});

module.exports = router;
