'use strict';
const express = require('express');
const { getPool } = require('../db/pool');
const { parentEmailOf } = require('../lib/parent-identity');

const SCHEMA = () => process.env.PG_SCHEMA || 'ladn';
const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
const notReady = e => e && (e.code === '42P01' || e.code === '42703');   // migration not run
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MEDICAL = ['none', 'pharmacist', 'gp', '111', 'hospital'];
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const londonToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });

// ═════════════════════════════════════════════════════════════════════════════
// parents — /welcome/accident/api
// ═════════════════════════════════════════════════════════════════════════════
const parentRouter = express.Router();
parentRouter.use((req, res, next) => (req._portal === 'parents' ? next() : next('router')), noStore, express.json({ limit: '16kb' }));

async function ownChildren(email) {
  const S = SCHEMA();
  const { rows } = await getPool().query(`
    SELECT c.id, c.first_name, c.last_name
      FROM ${S}.parent_portal_access pa JOIN ${S}.children c ON c.id = pa.child_id
     WHERE lower(pa.email) = $1 AND pa.is_active = true ORDER BY c.first_name`, [email]);
  return rows;
}

parentRouter.get('/list', async (req, res) => {
  const email = parentEmailOf(req);
  if (!email) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const children = await ownChildren(email);
    if (!children.length) return res.json({ children: [], reports: [] });
    const { rows } = await getPool().query(`
      SELECT id, child_id, to_char(happened_on, 'YYYY-MM-DD') AS happened_on, happened_time, what_happened, injury,
             treatment, medical_help, status, created_at, acknowledged_at
        FROM ${SCHEMA()}.parent_reported_injuries
       WHERE child_id = ANY($1::int[]) ORDER BY created_at DESC LIMIT 50`, [children.map(c => c.id)]);
    res.json({ children, reports: rows });
  } catch (e) {
    if (notReady(e)) return res.status(503).json({ error: 'not_ready' });
    console.error('[parent-injuries] list:', e.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

parentRouter.post('/report', async (req, res) => {
  const email = parentEmailOf(req);
  if (!email) return res.status(401).json({ error: 'Not authenticated' });
  const b = req.body || {};
  const childId = parseInt(b.child_id, 10);
  const happenedOn = String(b.happened_on || '');
  const happenedTime = String(b.happened_time || '').trim();
  const what = clip(b.what_happened, 1000);
  const injury = clip(b.injury, 1000);
  const treatment = clip(b.treatment, 1000);
  const medical = MEDICAL.includes(b.medical_help) ? b.medical_help : 'none';
  if (!Number.isInteger(childId)) return res.status(400).json({ error: 'Please choose which child' });
  if (!what || !injury) return res.status(400).json({ error: 'Please say what happened and what the injury looks like' });
  if (!DATE_RE.test(happenedOn)) return res.status(400).json({ error: 'Please choose the day it happened' });
  if (happenedOn > londonToday()) return res.status(400).json({ error: 'The day it happened cannot be in the future' });
  if (happenedTime && !TIME_RE.test(happenedTime)) return res.status(400).json({ error: 'Please give the time as hh:mm, or leave it blank' });
  try {
    const S = SCHEMA();
    const own = await getPool().query(
      `SELECT 1 FROM ${S}.parent_portal_access WHERE lower(email) = $1 AND child_id = $2 AND is_active = true`, [email, childId]);
    if (!own.rows.length) return res.status(403).json({ error: 'Not your child' });
    const { rows } = await getPool().query(`
      INSERT INTO ${S}.parent_reported_injuries (child_id, parent_email, happened_on, happened_time, what_happened, injury, treatment, medical_help)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, status`,
      [childId, email, happenedOn, happenedTime || null, what, injury, treatment || null, medical]);
    res.status(201).json(rows[0]);
  } catch (e) {
    if (notReady(e)) return res.status(503).json({ error: 'This form is not switched on yet — please tell a member of staff at drop-off' });
    console.error('[parent-injuries] report:', e.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// staff — /api/parent-injuries
// ═════════════════════════════════════════════════════════════════════════════
const staffRouter = express.Router();
const authenticate = require('../middleware/auth');
staffRouter.use(authenticate, noStore);
staffRouter.use((req, res, next) => (req.user && req.user.role === 'parent' ? res.status(403).json({ error: 'Staff only' }) : next()));

const STAFF_SELECT = S => `
  SELECT p.id, p.child_id, to_char(p.happened_on, 'YYYY-MM-DD') AS happened_on, p.happened_time, p.what_happened, p.injury,
         p.treatment, p.medical_help, p.status, p.created_at, p.acknowledged_at,
         COALESCE(c.preferred_name, c.first_name) || ' ' || c.last_name AS child_name,
         s.first_name || ' ' || s.last_name AS acknowledged_by_name
    FROM ${S}.parent_reported_injuries p
    JOIN ${S}.children c ON c.id = p.child_id
    LEFT JOIN ${S}.staff s ON s.id = p.acknowledged_by`;

staffRouter.get('/', async (req, res) => {
  const status = req.query.status === 'acknowledged' ? 'acknowledged' : 'submitted';
  try {
    const { rows } = await getPool().query(
      `${STAFF_SELECT(SCHEMA())} WHERE p.status = $1 ORDER BY p.created_at DESC LIMIT 200`, [status]);
    res.json(rows);
  } catch (e) {
    if (notReady(e)) return res.json([]);
    console.error('[parent-injuries] staff list:', e.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

staffRouter.get('/child/:childId', async (req, res) => {
  const childId = parseInt(req.params.childId, 10);
  if (!Number.isInteger(childId)) return res.status(400).json({ error: 'bad child id' });
  try {
    const { rows } = await getPool().query(
      `${STAFF_SELECT(SCHEMA())} WHERE p.child_id = $1 ORDER BY p.created_at DESC LIMIT 100`, [childId]);
    res.json(rows);
  } catch (e) {
    if (notReady(e)) return res.json([]);
    console.error('[parent-injuries] child:', e.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

const { hasCapability } = require('../lib/capabilities');
staffRouter.get('/home-alerts', async (req, res) => {
  const S = SCHEMA();
  const db = getPool();
  const out = { injuries: 0, medicine: null };
  try {
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM ${S}.parent_reported_injuries WHERE status = 'submitted'`);
    out.injuries = rows[0].n;
  } catch (e) {
    if (!notReady(e)) console.error('[parent-injuries] home-alerts injuries:', e.message);
  }
  try {
    if (await hasCapability(req.user, 'medicine_record')) {
      const { rows } = await db.query(`
        SELECT p.child_id, COALESCE(c.preferred_name, c.first_name) AS first_name, count(*)::int AS n
          FROM ${S}.parent_medicine_consents p
          JOIN ${S}.children c ON c.id = p.child_id
         WHERE p.status = 'submitted'
         GROUP BY p.child_id, COALESCE(c.preferred_name, c.first_name)
         ORDER BY min(p.created_at)
         LIMIT 20`);
      out.medicine = rows;
    }
  } catch (e) {
    if (!notReady(e)) console.error('[parent-injuries] home-alerts medicine:', e.message);
  }
  res.json(out);
});

staffRouter.post('/:id/acknowledge', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'bad id' });
  try {
    const { rows } = await getPool().query(`
      UPDATE ${SCHEMA()}.parent_reported_injuries
         SET status = 'acknowledged', acknowledged_by = $1, acknowledged_at = now()
       WHERE id = $2 AND status = 'submitted'
       RETURNING id, status, acknowledged_at`, [req.user.id, id]);
    if (!rows.length) return res.status(404).json({ error: 'Report not found, or already seen' });
    res.json(rows[0]);
  } catch (e) {
    console.error('[parent-injuries] acknowledge:', e.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

module.exports = { parentRouter, staffRouter };
