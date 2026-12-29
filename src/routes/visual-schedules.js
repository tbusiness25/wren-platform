'use strict';
// Visual timetables, now/next & first/then boards, choice & feelings boards,
// work systems and social stories for SEN/autism support (TEACCH-style) —
// extended b610 (2026-11-20) from the original b-11jul visual timetable/
// now-next build. Symbols are Mulberry + OpenMoji (both CC BY-SA) via the
// shared lib (src/lib/symbol-library.js) — license-safe to ship; Widgit/PCS
// are deliberately NOT used (proprietary; see wren-sen-symbols-teacch-research.md).
const express = require('express');
const path = require('path');
const PDFDocument = require('pdfkit');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const symbolLib = require('../lib/symbol-library');

router.use(authenticate);

// A board's `symbol` field is either a legacy bare Mulberry filename
// ("Lunch.svg", from before OpenMoji existed) or a full vendored path
// ("/symbols/openmoji/1F600.svg"). Resolving it here means old saved boards
// keep rendering with zero migration, and new ones can point at either set.
function resolveSymbol(symbol) {
  if (!symbol) return null;
  const s = String(symbol);
  if (s.startsWith('/symbols/')) {
    const parts = s.split('/'); // '', 'symbols', <set>, <file...>
    const set = parts[2];
    const f = parts.slice(3).join('/');
    return { set, f, url: s };
  }
  return { set: 'mulberry', f: s, url: '/symbols/mulberry/' + s };
}

const KNOWN_KINDS = ['timetable', 'now_next', 'first_then', 'choice_board',
  'feelings_board', 'work_system', 'social_story'];
const TWO_SLOT_KINDS = new Set(['now_next', 'first_then']);

// Same SENCO/manager/key-person check sen.js's canAccessChild uses for a
// child's SEN plan (duplicated rather than imported — sen.js exports only its
// router, and this is the one place outside sen.js that needs it: linking a
// board to a SEN target must require the same access a reader of that target
// would need, never looser).
const MGR_ROLES = new Set(['manager', 'deputy_manager', 'admin', 'business_manager']);
async function canLinkSenTarget(req, targetId) {
  if (!targetId) return true;
  if (MGR_ROLES.has(req.user.role)) return true;
  const db = getPool();
  const { rows: t } = await db.query('SELECT child_id FROM sen_targets WHERE id = $1', [targetId]);
  if (!t.length) return false;
  const childId = t[0].child_id;
  const { rows: sencoRows } = await db.query('SELECT is_send_lead FROM staff WHERE id=$1', [req.user.id]);
  if (sencoRows[0] && sencoRows[0].is_send_lead) return true;
  const { rows: c } = await db.query('SELECT key_person_id FROM children WHERE id=$1', [childId]);
  return !!c.length && Number(c[0].key_person_id) === Number(req.user.id);
}

// GET /symbols?q=lunch&set=mulberry|openmoji — search the merged symbol library
// (alias hits first, then label, then keyword — see src/lib/symbol-library.js)
router.get('/symbols', (req, res) => {
  const q = String(req.query.q || '').trim();
  const sets = req.query.set && symbolLib.SETS.includes(req.query.set) ? [req.query.set] : symbolLib.SETS;
  if (!q) return res.json({ results: [] });
  res.json({ results: symbolLib.search(q, { sets }) });
});

// GET / — list schedules (optional ?child_id=, ?kind=)
router.get('/', async (req, res) => {
  const { child_id, kind } = req.query;
  const db = getPool();
  let sql = `
    SELECT vs.*, c.first_name || ' ' || c.last_name AS child_name,
           s.first_name || ' ' || s.last_name AS created_by_name
    FROM visual_schedules vs
    LEFT JOIN children c ON c.id = vs.child_id
    LEFT JOIN staff s ON s.id = vs.created_by
    WHERE 1=1`;
  const params = [];
  if (child_id) { params.push(child_id); sql += ` AND vs.child_id = $${params.length}`; }
  if (kind)     { params.push(kind);     sql += ` AND vs.kind = $${params.length}`; }
  sql += ' ORDER BY vs.updated_at DESC LIMIT 200';
  try { const { rows } = await db.query(sql, params); res.json(rows); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /:id
router.get('/:id', async (req, res) => {
  try {
    const { rows } = await getPool().query(`
      SELECT vs.*, c.first_name || ' ' || c.last_name AS child_name
      FROM visual_schedules vs LEFT JOIN children c ON c.id = vs.child_id
      WHERE vs.id = $1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// `text` (up to 500 chars) is only used by social_story pages — a sentence is
// longer than the single-word labels every other kind uses.
function normItems(items, kind) {
  if (!Array.isArray(items)) return [];
  const cap = TWO_SLOT_KINDS.has(kind) ? 2 : 40;
  return items.slice(0, cap).map(it => ({
    symbol: String(it.symbol || '').slice(0, 200),
    label:  String(it.label || '').slice(0, 80),
    time:   it.time ? String(it.time).slice(0, 10) : null,
    text:   it.text ? String(it.text).slice(0, 500) : null
  })).filter(it => it.symbol || it.label || it.text);
}

// meta is per-kind free-form (work_system's four questions, a choice board's
// prompt, a social story's title — see the migration's §1 comment). Capped so
// a client bug can't grow a row without bound.
function normMeta(meta) {
  if (!meta || typeof meta !== 'object') return {};
  const s = JSON.stringify(meta);
  return s.length > 4000 ? {} : meta;
}

function validKind(kind) {
  return KNOWN_KINDS.includes(kind) ? kind : null;
}

// POST / — create
router.post('/', async (req, res) => {
  const { child_id, title, kind, items, orientation, finished_pocket, meta, sen_target_id } = req.body;
  if (!title || !String(title).trim()) return res.status(400).json({ error: 'title required' });
  const k = validKind(kind) || 'timetable';
  const targetId = sen_target_id ? Number(sen_target_id) : null;
  try {
    if (targetId && !(await canLinkSenTarget(req, targetId))) {
      return res.status(403).json({ error: "Forbidden — SENCO/manager or this child's key person only" });
    }
    const { rows } = await getPool().query(`
      INSERT INTO visual_schedules
        (child_id, title, kind, items, orientation, finished_pocket, meta, sen_target_id, created_by, created_at, updated_at)
      VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb, $8, $9, NOW(), NOW()) RETURNING *`,
      [child_id || null, String(title).trim(), k, JSON.stringify(normItems(items, k)),
       orientation === 'vertical' ? 'vertical' : 'horizontal', !!finished_pocket,
       JSON.stringify(normMeta(meta)), targetId, req.user.id]);
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /:id — update
router.put('/:id', async (req, res) => {
  const { child_id, title, kind, items, orientation, finished_pocket, meta, sen_target_id } = req.body;
  const k = kind === undefined ? undefined : validKind(kind);
  if (kind !== undefined && !k) return res.status(400).json({ error: 'kind must be one of: ' + KNOWN_KINDS.join(', ') });
  const targetId = sen_target_id === undefined ? undefined : (sen_target_id ? Number(sen_target_id) : null);
  try {
    if (targetId && !(await canLinkSenTarget(req, targetId))) {
      return res.status(403).json({ error: "Forbidden — SENCO/manager or this child's key person only" });
    }
    const { rows } = await getPool().query(`
      UPDATE visual_schedules SET
        child_id        = $1,
        title           = COALESCE($2, title),
        kind            = COALESCE($3, kind),
        items           = COALESCE($4::jsonb, items),
        orientation     = COALESCE($5, orientation),
        finished_pocket = COALESCE($6, finished_pocket),
        meta            = COALESCE($7::jsonb, meta),
        sen_target_id   = CASE WHEN $8 THEN sen_target_id ELSE $9 END,
        updated_at = NOW()
      WHERE id = $10 RETURNING *`,
      [child_id || null, title ? String(title).trim() : null, k || null,
       items ? JSON.stringify(normItems(items, k)) : null,
       orientation === undefined ? null : (orientation === 'vertical' ? 'vertical' : 'horizontal'),
       finished_pocket === undefined ? null : !!finished_pocket,
       meta === undefined ? null : JSON.stringify(normMeta(meta)),
       targetId === undefined, targetId === undefined ? null : targetId,
       req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /:id
router.delete('/:id', async (req, res) => {
  try {
    const { rowCount } = await getPool().query('DELETE FROM visual_schedules WHERE id = $1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Slot wording per kind, shared by the HTML print window and the PDF ───────
function slotLabel(kind, i, timetableSlot) {
  if (kind === 'now_next') return i === 0 ? 'NOW' : 'NEXT';
  if (kind === 'first_then') return i === 0 ? 'FIRST' : 'THEN';
  return timetableSlot;
}

// GET /:id/pdf — a printable export, pdfkit-only (no Chromium inside the Wren
// image — reference_puppeteer_cannot_run_in_wren_image.md). pdfkit cannot draw
// SVG, so every cell uses the pre-rasterized PNG counterpart
// (symbol-library.pngPathFor) rather than the on-screen SVG. This is the file
// a "share to family" action attaches to a /api/sent-home item (b607) — the
// client fetches this, then POSTs it there itself; this route does not call
// sent-home and sends nothing on its own.
router.get('/:id/pdf', async (req, res) => {
  try {
    const { rows } = await getPool().query(`
      SELECT vs.*, c.first_name || ' ' || c.last_name AS child_name
      FROM visual_schedules vs LEFT JOIN children c ON c.id = vs.child_id
      WHERE vs.id = $1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const board = rows[0];

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${board.title.replace(/[^a-z0-9-]+/gi, '_')}.pdf"`);
    const doc = new PDFDocument({ margin: 36, size: 'A4', bufferPages: true });
    doc.pipe(res);

    doc.fontSize(20).fillColor('#0f172a').text(board.title, { align: 'center' });
    const sub = [board.child_name, { timetable: 'Visual timetable', now_next: 'Now & Next',
      first_then: 'First & Then', choice_board: 'Choice board', feelings_board: 'Feelings board',
      work_system: 'Work system', social_story: 'My story' }[board.kind] || board.kind]
      .filter(Boolean).join(' · ');
    doc.fontSize(11).fillColor('#64748b').text(sub, { align: 'center' }).moveDown(1);

    const items = board.items || [];
    const cellW = 150, cellH = 170, gap = 14;
    const cols = TWO_SLOT_KINDS.has(board.kind) ? 2 : (board.orientation === 'vertical' ? 1 : 3);
    let x = doc.page.margins.left, y = doc.y, col = 0;

    function drawCell(sym, label, slot, text) {
      if (x + cellW > doc.page.width - doc.page.margins.right) { x = doc.page.margins.left; y += cellH + gap; col = 0; }
      if (y + cellH > doc.page.height - doc.page.margins.bottom) { doc.addPage(); y = doc.page.margins.top; }
      doc.roundedRect(x, y, cellW, cellH, 10).stroke('#0f172a');
      if (slot) doc.fontSize(13).fillColor('#0f172a').text(String(slot), x, y + 6, { width: cellW, align: 'center' });
      const resolved = resolveSymbol(sym);
      const png = resolved && symbolLib.pngPathFor(resolved.set, resolved.f);
      if (png) {
        try { doc.image(png, x + (cellW - 90) / 2, y + 26, { width: 90, height: 90 }); } catch (e) { /* skip a bad image rather than abort the whole PDF */ }
      }
      if (label) doc.fontSize(11).fillColor('#0f172a').text(label, x + 6, y + 122, { width: cellW - 12, align: 'center' });
      if (text) doc.fontSize(9).fillColor('#334155').text(text, x + 6, y + 138, { width: cellW - 12, align: 'center' });
      x += cellW + gap; col++;
      if (col >= cols) { x = doc.page.margins.left; y += cellH + gap; col = 0; }
    }

    if (board.kind === 'work_system') {
      const meta = board.meta || {};
      items.forEach((it, i) => drawCell(it.symbol, it.label, i + 1));
      doc.moveDown(2);
      [['How much?', meta.how_much_text], ["How do I know I'm finished?", meta.finished_text]]
        .forEach(([q, a]) => { if (a) doc.fontSize(11).fillColor('#0f172a').text(q + ' ', { continued: true }).fillColor('#334155').text(a); });
      if (meta.next && meta.next.label) drawCell(meta.next.symbol, 'Then: ' + meta.next.label, null);
    } else if (board.kind === 'social_story') {
      items.forEach((it) => {
        doc.addPage();
        const resolved = resolveSymbol(it.symbol);
        const png = resolved && symbolLib.pngPathFor(resolved.set, resolved.f);
        if (png) { try { doc.image(png, doc.page.width / 2 - 70, doc.y + 10, { width: 140, height: 140 }); doc.moveDown(10); } catch (e) {} }
        doc.fontSize(16).fillColor('#0f172a').text(it.text || it.label || '', { align: 'center' });
      });
    } else {
      items.forEach((it, i) => drawCell(it.symbol, it.label, slotLabel(board.kind, i, it.time || (i + 1))));
      if (board.finished_pocket) drawCell(null, 'Finished', 'DONE');
    }

    // Attribution footer — margins.bottom=0 for the duration, otherwise pdfkit
    // auto-paginates a blank page per footer draw (reference_pdfkit_footer_
    // adds_blank_pages.md). doc.page.margins is PER-PAGE: zeroing it before the
    // loop only touches whichever page was current at that moment (the last
    // one), so every earlier page still had its real bottom margin and still
    // triggered the blank-page bug when switchToPage()'d back to — the fix has
    // to re-zero it after EVERY switchToPage, not once outside the loop.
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
