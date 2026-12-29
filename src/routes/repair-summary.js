'use strict';
/**
 * b710 — Repairs → "Summary". Mounted at /api/repair-summary (its own file: GET /api/repairs/:id would
 * swallow a /summary added to repairs.js). Staff only; never the parents portal.
 *   GET  /                 open repairs, whatever guides are ready, the combined shopping list, what is on order
 *   POST /:id              { again } write (or fetch) the guide for one repair; local model
 *   GET  /:id              one repair's guide, if ready
 *   POST /order            { items:[{name,qty,unit}] }  onto the order list (managers, deputies, room leaders)
 *   PATCH /order/:id       { status: ordered | delivered }
 * Nothing is bought and nothing is sent to anybody outside Wren.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { requireRole } = require('../middleware/auth');
const G = require('../lib/repair-guide');

router.use(authenticate);
router.use((req, res, next) => {
  if (req._portal === 'parents' || (req.user && req.user.aud === 'parents')) return res.status(403).json({ error: 'Staff only' });
  next();
});
const wrap = (fn) => (req, res) => fn(req, res, getPool()).catch((e) => {
  if (e.code === '42P01') return res.status(503).json({ error: 'not_ready', message: 'The repair summary has not been set up on this system yet.' });
  if (/unreachable|fetch failed|timeout|abort|refus/i.test(e.message || '') || e.name === 'TimeoutError') return res.status(502).json({ error: 'model', message: 'The nursery’s own AI cannot be reached just now. Try again in a few minutes.' });
  console.error('[repair-summary]', e.message); res.status(e.status || 500).json({ error: 'server', message: e.status ? e.message : 'Something went wrong.' });
});

const OPEN = `SELECT id, title, description, location, category, severity, status, priority FROM repairs
  WHERE status IN ('reported','in_progress') AND COALESCE(category,'') <> 'wanted'
  ORDER BY CASE severity WHEN 'safety-critical' THEN 1 WHEN 'urgent' THEN 2 WHEN 'normal' THEN 3 ELSE 4 END, reported_at DESC LIMIT 60`;
const job = (r, x) => ({ id: r.id, title: r.title, location: r.location, severity: r.severity, status: r.status, guide: x.guide, made_at: x.made_at });
const oneRepair = async (db, id) => {
  const n = parseInt(id, 10);
  const { rows: [r] } = Number.isFinite(n) ? await db.query('SELECT id, title, description, location, category, severity, status FROM repairs WHERE id = $1', [n]) : { rows: [] };
  if (!r) { const e = new Error('No such repair.'); e.status = 404; throw e; }
  return r;
};
const ORDERS = `SELECT id, status, items_json, ordered_by, created_at FROM shopping_lists
  WHERE source = 'repairs' AND (status <> 'delivered' OR created_at > now() - interval '14 days') ORDER BY created_at DESC LIMIT 10`;

router.get('/', wrap(async (req, res, db) => {
  const { rows } = await db.query(OPEN);
  const have = await G.cached(db, rows.map((r) => r.id));
  const jobs = rows.map((r) => job(r, G.ready(r, have.get(r.id))));
  const { rows: [w] } = await db.query(`SELECT count(*)::int AS n FROM repairs WHERE status IN ('reported','in_progress') AND category = 'wanted'`);
  res.json({ jobs, waiting: jobs.filter((j) => !j.guide).map((j) => j.id), wanted: w.n, shopping: G.combine(jobs), orders: (await db.query(ORDERS)).rows });
}));

router.post('/order', ...requireRole('manager', 'deputy_manager', 'room_leader'), wrap(async (req, res, db) => {
  const seen = new Set(), items = [];
  for (const it of Array.isArray(req.body && req.body.items) ? req.body.items.slice(0, 80) : []) {
    const name = String((it && it.name) || '').replace(/\s+/g, ' ').trim().slice(0, 90), qty = Math.min(Math.max(parseInt(it && it.qty, 10) || 1, 1), 99);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase()); items.push({ name, qty, unit: it.unit ? String(it.unit).slice(0, 30) : null, favourite_id: null });
  }
  if (!items.length) return res.status(400).json({ error: 'empty', message: 'Tick something to order first.' });
  // a double press adds nothing: the same list sent in the last ten minutes is returned as it is
  const { rows: [same] } = await db.query(`SELECT id FROM shopping_lists WHERE source = 'repairs' AND status = 'sent' AND items_json = $1::jsonb AND created_at > now() - interval '10 minutes' LIMIT 1`, [JSON.stringify(items)]);
  if (same) return res.json({ id: same.id, count: items.length, already: true });
  const who = (await db.query('SELECT first_name FROM staff WHERE id = $1', [req.user.id])).rows[0];
  const { rows: [l] } = await db.query(`INSERT INTO shopping_lists (week_start_date, room, items_json, status, supplier, ordered_by, source, sent_by_id, note)
    VALUES (date_trunc('week', (now() AT TIME ZONE 'Europe/London'))::date, 'all', $1::jsonb, 'sent', 'Hardware', $2, 'repairs', $3, 'From Repairs: Summary') RETURNING id`,
  [JSON.stringify(items), (who && who.first_name) || null, req.user.id]);
  const { rows: [t] } = await db.query(`INSERT INTO tasks (title, description, status, priority, owner_staff_id, created_by, source, source_ref, tags)
    VALUES ($1,$2,'open','medium',1,$3,'repair-order',$4,ARRAY['repairs']) RETURNING id`,
  [`Order repair materials: ${items.length} item${items.length === 1 ? '' : 's'}`, items.map((i) => `${i.qty} × ${i.name}${i.unit ? ' (' + i.unit + ')' : ''}`).join('\n') + '\n\nThe list: Repairs → Summary → On the order list.', req.user.id, `shopping:${l.id}`]);
  res.status(201).json({ id: l.id, count: items.length, task_id: t.id });
}));

router.patch('/order/:id', ...requireRole('manager', 'deputy_manager', 'room_leader'), wrap(async (req, res, db) => {
  const status = String((req.body && req.body.status) || ''), id = parseInt(req.params.id, 10);
  if (!['ordered', 'delivered'].includes(status) || !Number.isFinite(id)) return res.status(400).json({ error: 'bad_request', message: 'status is ordered or delivered' });
  const { rowCount } = await db.query(`UPDATE shopping_lists SET status = $2::text, ordered_at = CASE WHEN $2::text = 'ordered' THEN now() ELSE ordered_at END,
    delivered_at = CASE WHEN $2::text = 'delivered' THEN now() ELSE delivered_at END WHERE id = $1 AND source = 'repairs'`, [id, status]);
  if (!rowCount) return res.status(404).json({ error: 'not_found' });
  await db.query(`UPDATE tasks SET status = 'done', completed_at = now(), updated_at = now(), completion_note = $2 WHERE source = 'repair-order' AND source_ref = $1 AND status IN ('open','in_progress')`, [`shopping:${id}`, `Marked ${status} in Repairs.`]);
  res.json({ ok: true });
}));

router.get('/:id', wrap(async (req, res, db) => {
  const r = await oneRepair(db, req.params.id);
  const x = G.ready(r, (await G.cached(db, [r.id])).get(r.id));
  res.json(Object.assign({ job: job(r, x) }, { shopping: G.combine([job(r, x)]) }));
}));
router.post('/:id', wrap(async (req, res, db) => {
  const r = await oneRepair(db, req.params.id);
  const x = await G.make(db, r, req.user.id, { again: !!(req.body && req.body.again) });
  res.json({ job: job(r, x), shopping: G.combine([job(r, x)]), from_cache: x.from_cache });
}));

module.exports = router;
