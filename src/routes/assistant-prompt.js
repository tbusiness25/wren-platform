'use strict';
// Roost Settings → Assistant (Hermes). 14 Dec 2026. The Hermes system prompt as ordered sections:
// edit, enable/disable (not the locked rules), reorder, preview, history. Roost only, and only staff in
// settings.assistant_prompt_editors (default '1'). The prompt reaches Hermes via scripts/hermes/prompt-sync.sh.
// There is no delete route: a section is switched off, never removed.
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const ap = require('../lib/assistant-prompt');

const ASSISTANT = 'hermes-work';
// b755: a second list on the same page, the rules Qwen checks messages against (src/lib/review-queue/qwen-check.js).
// Pick it with ?assistant=message-review (or body.assistant). Any other value is Hermes.
const ASSISTANTS = { 'hermes-work': 'Hermes', 'message-review': 'Rules Qwen checks messages against' };
const which = (req) => { const a = String((req.query && req.query.assistant) || (req.body && req.body.assistant) || ''); return ASSISTANTS[a] ? a : ASSISTANT; };

router.use(authenticate);
router.use(async (req, res, next) => {
  if (!req.user || req.user.role === 'parent') return res.status(403).json({ error: 'Staff only' });
  if (req._portal && req._portal !== 'admin') return res.status(403).json({ error: 'The assistant prompt is on Roost only' });
  try {
    const { rows } = await getPool().query("SELECT value FROM settings WHERE key='assistant_prompt_editors'");
    const raw = rows[0] ? String(rows[0].value) : '1';
    let ids; try { const p = JSON.parse(raw); ids = Array.isArray(p) ? p : [p]; } catch { ids = raw.split(','); }
    ids = ids.map((x) => Number(String(x).trim())).filter(Number.isFinite);
    if (!ids.length) ids = [1];
    if (!ids.includes(Number(req.user.id))) return res.status(403).json({ error: 'You are not set up to edit the assistant prompt' });
    next();
  } catch (e) {
    console.error('[assistant-prompt] gate:', e.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

const COLS = 'id, key, title, body, position, enabled, locked, updated_by, updated_at';
async function list(db, assistant = ASSISTANT) {
  const { rows } = await db.query(`SELECT ${COLS} FROM assistant_prompt_sections WHERE assistant=$1 ORDER BY position, id`, [assistant]);
  return rows;
}
async function promptTitle(db) {
  const { rows } = await db.query("SELECT value FROM settings WHERE key='assistant_prompt_title'");
  return rows[0] ? rows[0].value : 'Hermes';
}

router.get('/', async (req, res) => {
  try { res.json({ assistant: which(req), assistants: ASSISTANTS, sections: await list(getPool(), which(req)) }); }
  catch (e) { console.error('[assistant-prompt] list:', e.message); res.status(500).json({ error: 'Internal error' }); }
});

router.get('/preview', async (req, res) => {
  try {
    const db = getPool();
    const on = (await list(db, which(req))).filter((s) => s.enabled);
    const text = ap.compose(which(req) === ASSISTANT ? await promptTitle(db) : ASSISTANTS[which(req)], on);
    res.json({ text, sections: on.length, characters: text.length });
  } catch (e) { console.error('[assistant-prompt] preview:', e.message); res.status(500).json({ error: 'Internal error' }); }
});

router.get('/history/:id', async (req, res) => {
  try {
    const { rows } = await getPool().query(
      'SELECT id, section_id, old_body, new_body, changed_by, changed_at, change FROM assistant_prompt_history WHERE section_id=$1 ORDER BY changed_at DESC, id DESC LIMIT 50', [Number(req.params.id)]);
    res.json({ history: rows });
  } catch (e) { console.error('[assistant-prompt] history:', e.message); res.status(500).json({ error: 'Internal error' }); }
});

// Edit one section: title, body, enabled. Locked sections can be edited but not switched off.
router.put('/sections/:id', async (req, res) => {
  const db = getPool();
  try {
    const id = Number(req.params.id);
    const { rows } = await db.query('SELECT * FROM assistant_prompt_sections WHERE id=$1 AND assistant=$2', [id, which(req)]);
    const cur = rows[0];
    if (!cur) return res.status(404).json({ error: 'No such section' });
    const b = req.body || {};
    const title = b.title != null ? String(b.title).trim() : cur.title;
    const body = b.body != null ? String(b.body) : cur.body;
    const enabled = b.enabled != null ? !!b.enabled : cur.enabled;
    if (!title) return res.status(400).json({ error: 'A section needs a title.' });
    if (cur.locked && !enabled) return res.status(400).json({ error: 'This is a safety rule. You can reword it but not switch it off.' });
    if (cur.locked && !body.trim()) return res.status(400).json({ error: 'A safety rule cannot be left empty.' });
    const bad = ap.scanForSecrets(title + '\n' + body);
    if (bad) return res.status(400).json({ error: 'Not saved. ' + bad });
    const changes = [];
    if (body !== cur.body) changes.push('body');
    if (title !== cur.title) changes.push('title');
    if (enabled !== cur.enabled) changes.push(enabled ? 'enabled' : 'disabled');
    if (!changes.length) return res.json({ section: cur, unchanged: true });
    await db.query('BEGIN');
    try {
      const up = await db.query(
        `UPDATE assistant_prompt_sections SET title=$1, body=$2, enabled=$3, updated_by=$4, updated_at=now() WHERE id=$5 RETURNING ${COLS}`,
        [title, body, enabled, req.user.id, id]);
      await db.query('INSERT INTO assistant_prompt_history(section_id, old_body, new_body, changed_by, change) VALUES ($1,$2,$3,$4,$5)',
        [id, cur.body, body, req.user.id, changes.join(',')]);
      await db.query('COMMIT');
      res.json({ section: up.rows[0] });
    } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; }
  } catch (e) { console.error('[assistant-prompt] save:', e.message); res.status(500).json({ error: 'Internal error' }); }
});

// Add a section (never a locked one).
router.post('/sections', async (req, res) => {
  try {
    const b = req.body || {};
    const title = String(b.title || '').trim(); const body = String(b.body || '');
    if (!title) return res.status(400).json({ error: 'A section needs a title.' });
    const bad = ap.scanForSecrets(title + '\n' + body);
    if (bad) return res.status(400).json({ error: 'Not saved. ' + bad });
    const db = getPool();
    const key = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'section';
    const { rows } = await db.query(
      `INSERT INTO assistant_prompt_sections(assistant,key,title,body,position,enabled,locked,updated_by)
       VALUES ($1, $2 || '-' || (SELECT COALESCE(MAX(id),0)+1 FROM assistant_prompt_sections), $3, $4,
               (SELECT COALESCE(MAX(position),0)+10 FROM assistant_prompt_sections WHERE assistant=$1), true, false, $5) RETURNING ${COLS}`,
      [which(req), key, title, body, req.user.id]);
    await db.query('INSERT INTO assistant_prompt_history(section_id, old_body, new_body, changed_by, change) VALUES ($1,NULL,$2,$3,$4)', [rows[0].id, body, req.user.id, 'created']);
    res.json({ section: rows[0] });
  } catch (e) { console.error('[assistant-prompt] create:', e.message); res.status(500).json({ error: 'Internal error' }); }
});

// Reorder: body { ids: [every section id, in the new order] }. The locked rules stay together at the top.
router.put('/order', async (req, res) => {
  const db = getPool();
  try {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(Number) : [];
    const cur = await list(db, which(req));
    if (ids.length !== cur.length || new Set(ids).size !== ids.length || !cur.every((s) => ids.includes(s.id))) return res.status(400).json({ error: 'The order must list every section once.' });
    const lockedIds = new Set(cur.filter((s) => s.locked).map((s) => s.id));
    let seenOpen = false;
    for (const id of ids) { if (!lockedIds.has(id)) seenOpen = true; else if (seenOpen) return res.status(400).json({ error: 'The safety rules stay together at the top. They can be reordered among themselves.' }); }
    await db.query('BEGIN');
    try {
      for (let i = 0; i < ids.length; i++) await db.query('UPDATE assistant_prompt_sections SET position=$1, updated_by=$2, updated_at=now() WHERE id=$3 AND position IS DISTINCT FROM $1', [(i + 1) * 10, req.user.id, ids[i]]);
      await db.query('COMMIT');
    } catch (e) { await db.query('ROLLBACK').catch(() => {}); throw e; }
    res.json({ sections: await list(db, which(req)) });
  } catch (e) { console.error('[assistant-prompt] order:', e.message); res.status(500).json({ error: 'Internal error' }); }
});

module.exports = router;
