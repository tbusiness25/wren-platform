'use strict';
const express = require('express');
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const P = require('../lib/staff-picture');
const A = require('../lib/staff-picture/analyse');

const OWNER = 1;
const intOf = v => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };

async function viewerIds(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'staff_picture_viewer_ids'`);
    const v = rows[0] ? JSON.parse(rows[0].value) : [];
    return Array.isArray(v) ? v.map(Number).filter(Boolean) : [];
  } catch (_) { return []; }
}
async function ready(db) {
  const { rows } = await db.query(`SELECT to_regclass('staff_picture_reports') IS NOT NULL AS ok`);
  return rows[0] && rows[0].ok;
}
async function namesFor(db, ids) {
  if (!ids || !ids.length) return {};
  const { rows } = await db.query(`SELECT id, first_name, last_name, preferred_name FROM staff WHERE id = ANY($1::int[])`, [ids.map(Number)]);
  const out = {}; rows.forEach(r => { out[r.id] = `${r.preferred_name || r.first_name || ''} ${r.last_name || ''}`.trim() || `Staff ${r.id}`; });
  return out;
}

const router = express.Router();
router.use(authenticate);
// 25 Dec 2026 — the menu asks this first, so the row shows only for the people who can open the page. Always 200: a refusal
// here would put a 403 in the log every time a manager opened Roost. Says yes or no and nothing else.
router.get('/access', async (req, res) => {
  try {
    if (!req.user || req.user.role === 'parent' || (req._portal && req._portal !== 'admin')) return res.json({ access: false });
    const id = Number(req.user.id);
    res.json({ access: id === OWNER || (await viewerIds(getPool())).includes(id) });
  } catch (_) { res.json({ access: false }); }
});
router.use(async (req, res, next) => {
  if (!req.user || req.user.role === 'parent') return res.status(403).json({ error: 'not_allowed' });
  if (req._portal && req._portal !== 'admin') return res.status(403).json({ error: 'roost_only', message: 'The staff picture is on Roost only.' });
  const db = getPool();
  if (!(await ready(db))) return res.status(503).json({ error: 'not_installed', message: 'Run migrations/2026-12-15-b757-staff-picture.sql first.' });
  if (Number(req.user.id) === OWNER) return next();
  if ((await viewerIds(db)).includes(Number(req.user.id))) return next();
  return res.status(403).json({ error: 'not_allowed', message: 'The staff picture is for the owner, and the people he adds.' });
});

router.get('/latest', async (req, res) => {
  try {
    const db = getPool();
    const row = await P.latest(db, intOf(req.query.id));
    const runs = await P.status(db);
    if (!row || !row.report) return res.json({ report: null, runs, can_manage: Number(req.user.id) === OWNER });
    const r = row.report;
    const ids = new Set(r.staff_ids || []);
    JSON.stringify(r.themes).replace(/\b[Ss]taff (?:members? )?(\d+)((?:\s*(?:,|and|&)\s*(?:staff )?\d+)*)/g, (m, a, rest) => { [a, ...((rest || '').match(/\d+/g) || [])].forEach(x => ids.add(Number(x))); return m; });
    res.json({ id: row.id, created_at: row.created_at, finished_at: row.finished_at, trigger: row.trigger, report: r, names: await namesFor(db, [...ids]), runs,
      can_manage: Number(req.user.id) === OWNER, warning: 'These are patterns to talk about, not judgements. Ask first.' });
  } catch (e) { console.error('[staff-picture] latest', e.message); res.status(500).json({ error: 'failed' }); }
});

router.get('/status', async (req, res) => {
  try { res.json({ runs: await P.status(getPool()) }); } catch (e) { res.status(500).json({ error: 'failed' }); }
});

router.post('/run', async (req, res) => {
  try {
    const r = await P.start(getPool(), { trigger: 'manual', startedBy: Number(req.user.id) });
    res.status(r.already ? 200 : 202).json({ id: r.id, already: !!r.already, message: r.already ? 'A run is already going.' : 'Started. It takes a few minutes on the local model.' });
  } catch (e) { console.error('[staff-picture] run', e.message); res.status(500).json({ error: 'failed' }); }
});

router.get('/pdf', async (req, res) => {
  try {
    const db = getPool();
    const row = await P.latest(db, intOf(req.query.id));
    if (!row || !row.report) return res.status(404).json({ error: 'no_report' });
    const ids = new Set(row.report.staff_ids || []);
    JSON.stringify(row.report.themes).replace(/\b[Ss]taff (?:members? )?(\d+)((?:\s*(?:,|and|&)\s*(?:staff )?\d+)*)/g, (m, a, rest) => { [a, ...((rest || '').match(/\d+/g) || [])].forEach(x => ids.add(Number(x))); return m; });
    const buf = await require('../lib/staff-picture/pdf').render(row, await namesFor(db, [...ids]));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="staff-picture-${row.report.range.from}-to-${row.report.range.to}.pdf"`);
    res.setHeader('Cache-Control', 'no-store');
    res.end(buf);
  } catch (e) { console.error('[staff-picture] pdf', e.message); res.status(500).json({ error: 'pdf_failed' }); }
});

router.get('/viewers', async (req, res) => {
  if (Number(req.user.id) !== OWNER) return res.status(403).json({ error: 'owner_only' });
  try {
    const db = getPool();
    const ids = await viewerIds(db);
    const { rows } = await db.query(`SELECT id, first_name, last_name, preferred_name, role FROM staff
      WHERE is_active AND COALESCE(is_demo, false) = false AND id <> $1 AND role IN ('admin', 'manager', 'owner') ORDER BY first_name, last_name`, [OWNER]);
    res.json({ ids, people: rows.map(r => ({ id: r.id, name: `${r.preferred_name || r.first_name || ''} ${r.last_name || ''}`.trim(), role: r.role })) });
  } catch (e) { res.status(500).json({ error: 'failed' }); }
});
router.put('/viewers', async (req, res) => {
  if (Number(req.user.id) !== OWNER) return res.status(403).json({ error: 'owner_only' });
  const ids = [...new Set((Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(intOf).filter(Boolean))].filter(i => i !== OWNER).slice(0, 10);
  try {
    await getPool().query(`INSERT INTO settings (key, value) VALUES ('staff_picture_viewer_ids', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(ids)]);
    res.json({ ids });
  } catch (e) { res.status(500).json({ error: 'failed' }); }
});

// ── machine: Hermes ─────────────────────────────────────────────────────────────────────────────
const machine = express.Router();
machine.get('/summary', async (req, res) => {
  const t = req.headers['x-wren-internal'] || '';
  if (!t || !process.env.WREN_INTERNAL_TOKEN || t !== process.env.WREN_INTERNAL_TOKEN) return res.status(403).json({ error: 'machine_only' });
  try {
    const db = getPool();
    if (!(await ready(db))) return res.status(503).json({ error: 'not_installed' });
    const row = await P.latest(db);
    if (!row || !row.report) return res.json({ report_id: null, headlines: [] });
    res.json({ report_id: row.id, range: { from: row.report.range.from, to: row.report.range.to }, finished_at: row.finished_at, model: row.report.model,
      headlines: A.headlines(row.report), note: 'Staff ids only. Patterns to talk about, not judgements. Ask first. Full report: Roost → Staff → Staff picture.' });
  } catch (e) { console.error('[staff-picture] summary', e.message); res.status(500).json({ error: 'failed' }); }
});

module.exports = router;
module.exports.machine = machine;
