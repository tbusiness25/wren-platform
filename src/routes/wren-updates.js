'use strict';

const express = require('express');
const router  = express.Router();
const { getPool }  = require('../db/pool');
const authenticate = require('../middleware/auth');
const { renderUpdate } = require('../lib/wren-update-render');
const { hasRole } = require('../middleware/auth'); // one role rule: ROLE_SATISFIES in src/middleware/auth.js

const MGR_ROLES = ['manager', 'deputy_manager', 'admin'];
const managerOnly = (req, res, next) => {
  if (!req.user || !(hasRole(req.user, MGR_ROLES) || Number(req.user.id) === 1))
    return res.status(403).json({ error: 'Manager only' });
  next();
};

const clean = (v, max) => {
  const s = String(v == null ? '' : v).trim();
  return s.length > max ? s.slice(0, max) : s;
};

router.use(authenticate, managerOnly);

// GET / — every update that isn't archived, newest first, with who has read it.
router.get('/', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT u.id, u.title, u.summary, u.body, u.published_at, u.updated_at,
             COALESCE(NULLIF(s.preferred_name, ''), s.first_name) AS created_by_name,
             COALESCE((
               SELECT json_agg(json_build_object(
                        'staff_id', r.staff_id,
                        'name', COALESCE(NULLIF(rs.preferred_name, ''), rs.first_name),
                        'read_at', r.read_at) ORDER BY r.read_at)
                 FROM wren_update_reads r
                 JOIN staff rs ON rs.id = r.staff_id
                WHERE r.update_id = u.id), '[]') AS reads
        FROM wren_updates u
        LEFT JOIN staff s ON s.id = u.created_by
       WHERE u.archived_at IS NULL
       ORDER BY u.published_at DESC, u.id DESC`);
    res.json({
      me: Number(req.user.id),
      updates: rows.map(r => ({ ...r, html: renderUpdate(r.body) })),
    });
  } catch (e) {
    console.error('[wren-updates] list failed:', e.message);
    res.status(500).json({ error: 'Could not load the updates' });
  }
});

// POST / — write a new update.
router.post('/', async (req, res) => {
  const title   = clean(req.body && req.body.title, 200);
  const summary = clean(req.body && req.body.summary, 400);
  const body    = clean(req.body && req.body.body, 30000);
  if (!title) return res.status(400).json({ error: 'Give the update a title' });
  if (!body)  return res.status(400).json({ error: 'The update has nothing in it yet' });
  try {
    const { rows } = await getPool().query(
      `INSERT INTO wren_updates (title, summary, body, created_by)
       VALUES ($1, NULLIF($2, ''), $3, $4) RETURNING id`,
      [title, summary, body, req.user.id]);
    res.json({ ok: true, id: rows[0].id });
  } catch (e) {
    console.error('[wren-updates] create failed:', e.message);
    res.status(500).json({ error: 'Could not save the update' });
  }
});

// PUT /:id — correct an update.
router.put('/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const title   = clean(req.body && req.body.title, 200);
  const summary = clean(req.body && req.body.summary, 400);
  const body    = clean(req.body && req.body.body, 30000);
  if (!id) return res.status(400).json({ error: 'Which update?' });
  if (!title || !body) return res.status(400).json({ error: 'An update needs a title and some words' });
  try {
    const { rowCount } = await getPool().query(
      `UPDATE wren_updates SET title = $1, summary = NULLIF($2, ''), body = $3, updated_at = now()
        WHERE id = $4 AND archived_at IS NULL`, [title, summary, body, id]);
    if (!rowCount) return res.status(404).json({ error: 'That update no longer exists' });
    res.json({ ok: true });
  } catch (e) {
    console.error('[wren-updates] edit failed:', e.message);
    res.status(500).json({ error: 'Could not save the change' });
  }
});

// POST /:id/read — the first time someone opens an update.
router.post('/:id/read', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'Which update?' });
  try {
    await getPool().query(
      `INSERT INTO wren_update_reads (update_id, staff_id)
       SELECT $1, $2 WHERE EXISTS (SELECT 1 FROM wren_updates WHERE id = $1)
       ON CONFLICT DO NOTHING`, [id, req.user.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error('[wren-updates] read failed:', e.message);
    res.status(500).json({ error: 'Could not record that' });
  }
});

// POST /:id/archive — take an update off the page. Kept, never deleted.
router.post('/:id/archive', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'Which update?' });
  try {
    await getPool().query(
      `UPDATE wren_updates SET archived_at = now() WHERE id = $1 AND archived_at IS NULL`, [id]);
    res.json({ ok: true });
  } catch (e) {
    console.error('[wren-updates] archive failed:', e.message);
    res.status(500).json({ error: 'Could not archive it' });
  }
});

// ── b683 (2026-12-01): GET /ideas — "Ideas from staff and families" ──────────
// What people typed into the "Ideas to make this better?" box on a What's new pop-up
// (src/routes/whats-new.js, ladn.wren_update_ideas). Managers only (the gate above). A staff idea
// carries who wrote it; a family's idea was stored with no identity, so there is none to show.
// ?audience=staff|parents filters. Also lists the surveys the pop-ups point at, so the page can
// link to their results on the existing survey screens. Read-only.
router.get('/ideas', async (req, res) => {
  const audience = ['staff', 'parents'].includes(req.query.audience) ? req.query.audience : null;
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT i.id, i.update_id, i.audience, i.portal, i.text, i.created_at,
             u.title AS update_title,
             COALESCE(NULLIF(s.preferred_name, ''), s.first_name) AS staff_name
        FROM wren_update_ideas i
        JOIN wren_updates u ON u.id = i.update_id
        LEFT JOIN staff s ON s.id = i.staff_id
       WHERE ($1::text IS NULL OR i.audience = $1)
       ORDER BY i.created_at DESC, i.id DESC
       LIMIT 500`, [audience]);
    const counts = await db.query(
      `SELECT audience, count(*)::int AS n FROM wren_update_ideas GROUP BY audience`);
    const surveys = await db.query(`
      SELECT t.id, t.name, t.slug, t.audience, t.active,
             (SELECT count(*)::int FROM survey_responses r WHERE r.template_id = t.id) AS responses
        FROM survey_templates t
       WHERE t.slug IN (SELECT survey_slug FROM wren_updates WHERE survey_slug IS NOT NULL)
          OR t.slug LIKE '%-what-would-help-%'
       ORDER BY t.id`);
    const n = a => (counts.rows.find(r => r.audience === a) || { n: 0 }).n;
    res.json({ ideas: rows, counts: { staff: n('staff'), parents: n('parents') }, surveys: surveys.rows });
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') return res.json({ ideas: [], counts: { staff: 0, parents: 0 }, surveys: [], not_migrated: true });
    console.error('[wren-updates] ideas failed:', e.message);
    res.status(500).json({ error: 'Could not load the ideas' });
  }
});

module.exports = router;
