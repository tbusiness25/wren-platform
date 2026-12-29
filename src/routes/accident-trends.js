'use strict';
/**
 * accident-trends.js — b595 (2026-11-16). Mounted at /api/accident-trends.
 *
 * Manager-only (same gate as GET /api/incidents/by-practitioner). The stored
 * report (ladn.reports, report_type='accident_trends') never carries a child's
 * name — src/lib/accident-trends.js guarantees that. This route is the ONE
 * place names are joined back onto repeat_children, and only for a manager-tier
 * viewer, exactly as the brief asks.
 *
 *   GET  /windows            every term + half-term, which already have a report
 *   GET  /report?window_key= the stored report for one of those windows
 *   GET  /report/:id         the stored report by id
 *   POST /generate           ad hoc range — { from, to, label? } — always a new row
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const AT = require('../lib/accident-trends');

router.use(authenticate);
router.use((req, res, next) => {
  if (!hasRole(req.user, ['manager', 'deputy_manager', 'admin'])) {
    return res.status(403).json({ error: 'Manager only' });
  }
  if (req._portal !== 'admin') return res.status(403).json({ error: 'roost_only', message: 'Accident trends open in Roost only.' });
  next();
});

/** Join full names onto repeat_children, in place, for this manager-tier viewer only. */
async function withNames(db, report) {
  const ids = (report.current && report.current.repeat_children || []).map(c => c.child_id);
  const prevIds = (report.previous && report.previous.repeat_children || []).map(c => c.child_id);
  const allIds = [...new Set([...ids, ...prevIds])];
  if (!allIds.length) return report;
  const { rows } = await db.query(
    `SELECT id, first_name || ' ' || last_name AS name FROM children WHERE id = ANY($1::int[])`, [allIds]);
  const nameOf = new Map(rows.map(r => [r.id, r.name]));
  for (const side of [report.current, report.previous]) {
    if (side && side.repeat_children) {
      side.repeat_children = side.repeat_children.map(c => ({ ...c, name: nameOf.get(c.child_id) || null }));
    }
  }
  return report;
}

// GET /windows — every term + half-term school_terms knows about, with whether it's been generated
router.get('/windows', async (req, res) => {
  try {
    const db = getPool();
    const windows = await AT.termWindows(db);
    const { rows: existing } = await db.query(
      `SELECT id, content->>'window_key' AS window_key FROM reports WHERE report_type='accident_trends' AND content->>'window_key' IS NOT NULL`);
    const reportOf = new Map(existing.map(r => [r.window_key, r.id]));
    const annotate = w => ({ ...w, report_id: reportOf.get(w.key) || null });
    res.json({ terms: windows.terms.map(annotate), halves: windows.halves.map(annotate) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /report?window_key=term:2026-2027:Autumn
router.get('/report', async (req, res) => {
  const windowKey = req.query.window_key;
  if (!windowKey) return res.status(400).json({ error: 'window_key required' });
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT id, content, ai_generated, created_at FROM reports
        WHERE report_type='accident_trends' AND content->>'window_key'=$1
        ORDER BY created_at DESC LIMIT 1`, [windowKey]);
    if (!rows.length) return res.status(404).json({ error: 'No report generated for this window yet' });
    const report = await withNames(db, rows[0].content);
    res.json({ id: rows[0].id, created_at: rows[0].created_at, ai_generated: rows[0].ai_generated, ...report,
      summary: rows[0].content.summary || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /report/:id
router.get('/report/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT id, content, ai_generated, created_at FROM reports WHERE id=$1 AND report_type='accident_trends'`, [id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const report = await withNames(db, rows[0].content);
    res.json({ id: rows[0].id, created_at: rows[0].created_at, ai_generated: rows[0].ai_generated, ...report,
      summary: rows[0].content.summary || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /generate — ad hoc range, e.g. { from, to, compare_from, compare_to, label }. Always creates a new row.
router.post('/generate', async (req, res) => {
  const { from, to, compare_from, compare_to, label } = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '') || from > to) {
    return res.status(400).json({ error: 'from and to must be YYYY-MM-DD, with from <= to' });
  }
  try {
    const db = getPool();
    const report = await AT.buildReport(db, {
      from, to,
      compareFrom: /^\d{4}-\d{2}-\d{2}$/.test(compare_from || '') ? compare_from : null,
      compareTo: /^\d{4}-\d{2}-\d{2}$/.test(compare_to || '') ? compare_to : null,
      label: label || `${from} to ${to}`, windowKey: null, scope: 'custom',
    });
    report.summary = await AT.generateSummary(report).catch(() => null);
    const { rows } = await db.query(
      `INSERT INTO reports (report_type, content, ai_generated, created_at)
       VALUES ('accident_trends', $1::jsonb, $2, NOW()) RETURNING id, created_at`,
      [JSON.stringify(report), !!report.summary]);
    res.status(201).json({ id: rows[0].id, created_at: rows[0].created_at, ai_generated: !!report.summary, ...report });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
