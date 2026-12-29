'use strict';
/**
 * ask-wren-admin.js — b549 (2026-11-04). The Roost-side settings API behind the
 * new "Ask Wren" settings page (editions/admin/public/ask-wren-settings.html).
 *
 * Manager-only, Roost portal only. Backs:
 *   GET  /api/ask-wren-admin/layers            every layer, enabled + the
 *                                               capability that governs it +
 *                                               ingest status (points/last run)
 *   POST /api/ask-wren-admin/layers/:key        { enabled } — the master
 *                                               kill-switch per layer
 *   GET  /api/ask-wren-admin/settings           prompt addenda + starter
 *                                               questions, per audience/role
 *   POST /api/ask-wren-admin/settings           update them
 *   POST /api/ask-wren-admin/test               preview which layers a role
 *                                               holds and what each would
 *                                               retrieve for a sample question
 *                                               — NOT a live model call (no
 *                                               Ollama round trip), so it is
 *                                               fast and safe to click
 *                                               repeatedly while tuning layers
 *
 * Settings are stored as JSON strings in the existing generic `settings`
 * key/value table (src/routes/admin.js's GET/POST /api/admin/settings
 * convention — the same table 'ask_wren_enabled' and
 * 'away_assistant_office_manager_ids' already use), under the
 * `ask_wren_settings.*` key prefix, so there is one settings mechanism, not two.
 */

const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { requireRole } = require('../middleware/auth');
const knowledgeLayers = require('../lib/knowledge-layers');

router.use(authenticate, requireRole('manager'));

// Only reachable on Roost — mirrors every other Roost-only settings route.
router.use((req, res, next) => {
  if (req._portal !== 'admin') return res.status(404).json({ error: 'Not found' });
  next();
});

const SETTINGS_PREFIX = 'ask_wren_settings.';
const DEFAULTS = {
  prompt_addendum: { staff: '', parents: '' },
  starters: {
    staff_default: [
      'What should I observe next for my key children?',
      'Who is in my room today?',
      'How do I record a nappy change?',
      'What does the EYFS say about schemas?',
      'Does anyone in my room have an allergy?',
    ],
    staff_apprentice: [
      'How do I write an observation?',
      'What does the EYFS say about the characteristics of effective learning?',
      'Who is in my room today?',
      'What does our nappy changing policy say?',
      'Where do I find my shifts?',
    ],
    staff_leader_extra: ['Are we in ratio today?', 'Who is off this week?'],
    hr_default: [
      'When am I in next week?',
      'Who is off this week?',
      'How do I book holiday in Wren?',
      'What does our sickness policy say about phoning in?',
      "What's new in Wren?",
    ],
    hr_leader_extra: ['How do I approve an absence request?'],
    parents: [
      'What age-appropriate activities can I do at home?',
      'How can I support my child with starting nursery?',
      'What should my child be able to do by now?',
      'How do I prepare my child for school?',
    ],
  },
  parent_topics_avoid: [],
};

async function readSetting(db, key, fallback) {
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [SETTINGS_PREFIX + key]);
    if (!rows.length) return fallback;
    return JSON.parse(rows[0].value);
  } catch (_) { return fallback; }
}

async function writeSetting(db, key, value, staffId) {
  await db.query(
    `INSERT INTO settings(key, value, updated_by, updated_at) VALUES ($1,$2,$3,NOW())
     ON CONFLICT(key) DO UPDATE SET value=$2, updated_by=$3, updated_at=NOW()`,
    [SETTINGS_PREFIX + key, JSON.stringify(value), staffId]);
}

// ── GET /layers ──────────────────────────────────────────────────────────────
router.get('/layers', async (req, res) => {
  const db = getPool();
  try {
    const { rows } = await db.query(
      'SELECT key, label, description, audience, collection, capability, enabled, sort_order FROM knowledge_layers ORDER BY sort_order');
    const status = await knowledgeLayers.ingestStatus(db).catch(() => []);
    const byKey = new Map(status.map((s) => [s.key, s]));
    res.json({
      layers: rows.map((r) => ({ ...r, ingest: byKey.get(r.key) || null })),
      note: 'toby_history has no capability — it is gated in code to staff id 1, Roost + HR only, and cannot be widened from here.',
    });
  } catch (e) {
    if (e.code === '42P01') return res.json({ layers: [], note: 'the b549 migration has not been applied' });
    res.status(500).json({ error: 'DB error' });
  }
});

// ── POST /layers/:key ────────────────────────────────────────────────────────
router.post('/layers/:key', async (req, res) => {
  const key = String(req.params.key || '');
  const enabled = !!(req.body && req.body.enabled);
  try {
    const { rowCount } = await getPool().query(
      'UPDATE knowledge_layers SET enabled=$1, updated_at=now() WHERE key=$2', [enabled, key]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    knowledgeLayers.invalidateCache();
    res.json({ ok: true, key, enabled });
  } catch (e) { res.status(500).json({ error: 'DB error' }); }
});

// ── GET /settings ────────────────────────────────────────────────────────────
router.get('/settings', async (req, res) => {
  const db = getPool();
  const out = {};
  for (const key of Object.keys(DEFAULTS)) out[key] = await readSetting(db, key, DEFAULTS[key]);
  res.json({ settings: out, defaults: DEFAULTS });
});

// ── POST /settings ───────────────────────────────────────────────────────────
// Body: { key: 'prompt_addendum'|'starters'|'parent_topics_avoid', value: ... }
router.post('/settings', async (req, res) => {
  const { key, value } = req.body || {};
  if (!Object.prototype.hasOwnProperty.call(DEFAULTS, key)) {
    return res.status(400).json({ error: 'unknown_setting', message: `"${key}" is not a setting this page manages.` });
  }
  try {
    await writeSetting(getPool(), key, value, req.user.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'DB error' }); }
});

// ── POST /test — preview, no model call ─────────────────────────────────────
router.post('/test', async (req, res) => {
  const db = getPool();
  const b = req.body || {};
  const portal = ['learning', 'hr', 'admin', 'parents'].includes(b.portal) ? b.portal : 'learning';
  const role = String(b.role || 'practitioner');
  const question = String(b.question || 'What does the EYFS say about schemas?').slice(0, 500);
  const asToby = Number(req.user && req.user.id) === 1 && portal !== 'learning' && portal !== 'parents' && b.as_toby === true;
  const user = portal === 'parents'
    ? { role: 'parent' }
    : { id: asToby ? 1 : 0, role };
  try {
    const layers = await knowledgeLayers.layersFor(user, portal, db);
    const preview = [];
    for (const l of layers) {
      let sample = null;
      try {
        const ctx = { pool: db, req: { headers: {} }, portal, question, user };
        const r = await knowledgeLayers.retrieveLayer(l.key, ctx, question);
        sample = r.chunks.slice(0, 2).map((c) => ({ source: c.source_label, text: c.text.slice(0, 300) }));
      } catch (e) { sample = { error: e.message }; }
      preview.push({ key: l.key, label: l.label, sample });
    }
    res.json({
      portal, role, as_toby: asToby, question,
      layers_held: layers.map((l) => l.key),
      preview,
      note: 'This previews which layers this role/portal combination holds and what each would retrieve for the sample question. It does not call the AI model — it is a permissions + retrieval preview, not a live chat.',
    });
  } catch (e) {
    res.status(500).json({ error: 'preview_failed', message: e.message });
  }
});

module.exports = router;
