'use strict';
// b610 (2026-11-20) — symbol-supported text maker: type a sentence, get a
// picture symbol above each word (Widgit's "smart symbolising" pattern, but
// built on open symbols — see wren-sen-symbols-teacch-research.md for why
// Widgit itself is off the table). A staff-editable override list
// (ladn.symbol_word_overrides) lets a practitioner fix a wrong match for
// everyone, permanently; a saved document (ladn.symbol_text_documents) stores
// only the raw text, so a later override fix improves it automatically rather
// than needing every old document re-saved.
const express = require('express');
const router = express.Router();
const PDFDocument = require('pdfkit');
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const symbolLib = require('../lib/symbol-library');

router.use(authenticate);

// Split into alternating word/whitespace tokens, keeping whitespace runs so
// the original line breaks and spacing are reproducible on screen and in the
// PDF. `core` strips leading/trailing punctuation for matching only — the
// token itself (with punctuation) is what's shown as the word's text.
function tokenize(text) {
  return String(text || '').split(/(\s+)/).filter((t) => t !== '');
}
function coreWord(tok) {
  return tok.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, '');
}

// Closed-class "glue" words: real symbol-support software (Widgit/PCS) leaves
// these as plain text too — picturing "to"/"the"/"a" adds noise, not meaning,
// and without this list a bare-substring library search WILL match one (e.g.
// "to" hits every Mulberry "<verb> , to" entry, "the" hits "country The
// Azores") — a wrong, distracting symbol for a word nobody needed pictured.
// Staff can still force one via the override list; this only skips the
// AUTOMATIC library fallback.
const GLUE_WORDS = new Set(['a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'for',
  'with', 'is', 'are', 'was', 'were', 'am', 'be', 'been', 'and', 'or', 'but',
  'so', 'if', 'as', 'by', 'it', 'its', 'this', 'that', 'these', 'those',
  'i', 'we', 'you', 'he', 'she', 'they', 'my', 'your', 'his', 'her', 'their',
  'do', 'does', 'did', 'has', 'have', 'had', 'will', 'would', 'can', 'could']);

async function overrideFor(db, word) {
  if (!word) return null;
  const { rows } = await db.query(
    'SELECT symbol_set, symbol_file FROM symbol_word_overrides WHERE word = $1',
    [word.toLowerCase()]);
  if (!rows.length) return null;
  const { symbol_set: set, symbol_file: f } = rows[0];
  return { set, f, l: word, url: symbolLib.baseFor(set) + f, overridden: true };
}

// Builds [{token, isSpace, match}] for a block of text — the shape both the
// live preview and the saved-document reader return.
async function buildMapping(db, text) {
  const tokens = tokenize(text);
  const out = [];
  for (const tok of tokens) {
    if (/^\s+$/.test(tok)) { out.push({ token: tok, isSpace: true, match: null }); continue; }
    const core = coreWord(tok);
    let match = core ? await overrideFor(db, core) : null;
    if (!match && core && !GLUE_WORDS.has(core.toLowerCase())) {
      const hit = symbolLib.bestMatchForWord(core);
      if (hit) match = { ...hit, overridden: false };
    }
    out.push({ token: tok, isSpace: false, match: match || null });
  }
  return out;
}

// POST /analyze — live preview, no save. body: { text }
router.post('/analyze', async (req, res) => {
  try {
    const mapping = await buildMapping(getPool(), req.body.text || '');
    res.json({ mapping });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Override list — any signed-in staff member can fix a match; nothing here
// touches child data, so this is not gated beyond authenticate (same stance
// src/routes/sen-toolkit.js takes on READING its library).
router.get('/overrides', async (req, res) => {
  try {
    const { rows } = await getPool().query(
      'SELECT * FROM symbol_word_overrides ORDER BY word');
    res.json(rows.map((r) => ({ ...r, url: symbolLib.baseFor(r.symbol_set) + r.symbol_file })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/overrides', async (req, res) => {
  const word = String(req.body.word || '').trim().toLowerCase();
  const set = req.body.symbol_set;
  const f = String(req.body.symbol_file || '').trim();
  if (!word) return res.status(400).json({ error: 'word required' });
  if (!symbolLib.SETS.includes(set) || !f) return res.status(400).json({ error: 'symbol_set/symbol_file required' });
  try {
    const { rows } = await getPool().query(`
      INSERT INTO symbol_word_overrides (word, symbol_set, symbol_file, created_by, created_at, updated_at)
      VALUES ($1, $2, $3, $4, NOW(), NOW())
      ON CONFLICT (word) DO UPDATE SET symbol_set = $2, symbol_file = $3, updated_at = NOW()
      RETURNING *`, [word, set, f, req.user.id]);
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/overrides/:id', async (req, res) => {
  try {
    const { rowCount } = await getPool().query('DELETE FROM symbol_word_overrides WHERE id = $1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Saved documents ───────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  const { child_id } = req.query;
  const db = getPool();
  let sql = `
    SELECT d.*, c.first_name || ' ' || c.last_name AS child_name,
           s.first_name || ' ' || s.last_name AS created_by_name
    FROM symbol_text_documents d
    LEFT JOIN children c ON c.id = d.child_id
    LEFT JOIN staff s ON s.id = d.created_by
    WHERE 1=1`;
  const params = [];
  if (child_id) { params.push(child_id); sql += ` AND d.child_id = $${params.length}`; }
  sql += ' ORDER BY d.updated_at DESC LIMIT 200';
  try { const { rows } = await db.query(sql, params); res.json(rows); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT d.*, c.first_name || ' ' || c.last_name AS child_name
      FROM symbol_text_documents d LEFT JOIN children c ON c.id = d.child_id
      WHERE d.id = $1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const mapping = await buildMapping(db, rows[0].body_text);
    res.json({ ...rows[0], mapping });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', async (req, res) => {
  const { title, child_id, body_text } = req.body;
  if (!title || !String(title).trim()) return res.status(400).json({ error: 'title required' });
  if (!body_text || !String(body_text).trim()) return res.status(400).json({ error: 'body_text required' });
  try {
    const { rows } = await getPool().query(`
      INSERT INTO symbol_text_documents (title, child_id, body_text, created_by, created_at, updated_at)
      VALUES ($1, $2, $3, $4, NOW(), NOW()) RETURNING *`,
      [String(title).trim(), child_id || null, String(body_text).slice(0, 8000), req.user.id]);
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id', async (req, res) => {
  const { title, child_id, body_text } = req.body;
  try {
    const { rows } = await getPool().query(`
      UPDATE symbol_text_documents SET
        title = COALESCE($1, title),
        child_id = $2,
        body_text = COALESCE($3, body_text),
        updated_at = NOW()
      WHERE id = $4 RETURNING *`,
      [title ? String(title).trim() : null, child_id || null,
       body_text ? String(body_text).slice(0, 8000) : null, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', async (req, res) => {
  try {
    const { rowCount } = await getPool().query('DELETE FROM symbol_text_documents WHERE id = $1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /:id/pdf — pdfkit export, word-wrapped, symbol above each matched word.
// Same no-Chromium / pre-rasterized-PNG reasoning as visual-schedules.js's
// /:id/pdf (reference_puppeteer_cannot_run_in_wren_image.md).
router.get('/:id/pdf', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query('SELECT * FROM symbol_text_documents WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const doc_ = rows[0];
    const mapping = await buildMapping(db, doc_.body_text);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${doc_.title.replace(/[^a-z0-9-]+/gi, '_')}.pdf"`);
    const doc = new PDFDocument({ margin: 40, size: 'A4', bufferPages: true });
    doc.pipe(res);

    doc.fontSize(18).fillColor('#0f172a').text(doc_.title);
    doc.moveDown(1);

    const SYM = 54, GAP_X = 10, LINE_GAP = 18;
    let x = doc.page.margins.left, y = doc.y;
    const maxX = doc.page.width - doc.page.margins.right;

    for (const unit of mapping) {
      if (unit.isSpace) {
        if (/\n/.test(unit.token)) { x = doc.page.margins.left; y += SYM + LINE_GAP; }
        else { x += 8; }
        continue;
      }
      const w = Math.max(SYM, doc.widthOfString(unit.token, { fontSize: 13 }) + 6);
      if (x + w > maxX) { x = doc.page.margins.left; y += SYM + LINE_GAP; }
      if (y + SYM + LINE_GAP > doc.page.height - doc.page.margins.bottom) { doc.addPage(); x = doc.page.margins.left; y = doc.page.margins.top; }
      if (unit.match) {
        const png = symbolLib.pngPathFor(unit.match.set, unit.match.f);
        if (png) { try { doc.image(png, x + (w - SYM) / 2, y, { width: SYM, height: SYM }); } catch (e) {} }
      }
      doc.fontSize(13).fillColor('#0f172a').text(unit.token, x, y + SYM + 2, { width: w, align: 'center' });
      x += w + GAP_X;
    }

    // Per-page margin reset — see the comment on the equivalent loop in
    // visual-schedules.js's /:id/pdf for why this must happen inside the loop.
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const bm = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.fontSize(7).fillColor('#94a3b8')
        .text(symbolLib.attributions().join(' · ') + ' · Made with Wren',
          doc.page.margins.left, doc.page.height - 24,
          { width: doc.page.width - doc.page.margins.left - doc.page.margins.right, align: 'center' });
      doc.page.margins.bottom = bm;
    }
    doc.end();
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

module.exports = router;
