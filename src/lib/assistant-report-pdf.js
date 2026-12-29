'use strict';
/**
 * assistant-report-pdf.js — b657 (2026-11-26). Markdown → PDF, inside the container.
 *
 * The 26 Nov reports were turned into PDFs on the HOST with headless Chrome. A report asked for from chat has
 * to be made where the app runs, and the app image (node:20-alpine) cannot run Chromium (see plan-pdf.js for
 * the evidence). So this is pdfkit, like every other Wren PDF, with the image's DejaVu fonts.
 *
 * It renders the Markdown the local model writes for reports and no more: # / ## / ### headings, a bold line
 * on its own (the model's "**Summary**" headings), paragraphs with **bold** and _italic_, bullet and numbered
 * lists, and pipe tables (the "everyone at a glance" table is 14 columns wide, so tables size their own
 * columns and repeat the header on a new page).
 *
 * Nothing here logs. The text is staff data: it goes into the PDF and nowhere else.
 */

const fs = require('fs');
const path = require('path');
const PDFDoc = require('pdfkit');

const PW = 595.28, PH = 841.89;          // A4 portrait
const M = 45;
const CW = PW - M * 2;
const BOTTOM = PH - M - 16;              // keep clear of the footer
const INK = '#20303d', HEAD = '#1f4e6b', RULE = '#dce7ee', MUTED = '#6b7f8f', TINT = '#eef7fb';

const FONT_DIRS = ['/usr/share/fonts/dejavu', '/usr/share/fonts/truetype/dejavu', '/usr/share/fonts/TTF'];
function findFont(file) {
  for (const d of FONT_DIRS) { const p = path.join(d, file); try { if (fs.existsSync(p)) return p; } catch (_) { /* next */ } }
  return null;
}
const FONTS = { sans: findFont('DejaVuSans.ttf'), sansB: findFont('DejaVuSans-Bold.ttf'), sansI: findFont('DejaVuSans-Oblique.ttf') };
const HAS_DEJAVU = !!(FONTS.sans && FONTS.sansB);
function registerFonts(doc) {
  if (HAS_DEJAVU) {
    doc.registerFont('sans', FONTS.sans); doc.registerFont('sansB', FONTS.sansB); doc.registerFont('sansI', FONTS.sansI || FONTS.sans);
  } else {
    doc.registerFont('sans', 'Helvetica'); doc.registerFont('sansB', 'Helvetica-Bold'); doc.registerFont('sansI', 'Helvetica-Oblique');
  }
}
/** No embeddable font has colour emoji; without DejaVu only WinAnsi survives. */
function clean(s) {
  let t = String(s == null ? '' : s).replace(/[\u{1F000}-\u{1FFFF}️​-‍]/gu, '').replace(/\t/g, ' ');
  if (!HAS_DEJAVU) {
    t = t.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...')
      .replace(/ /g, ' ').replace(/[^\x09\x0A\x20-\x7E¡-ÿ]/g, '');
  }
  return t;
}

// ── parse ───────────────────────────────────────────────────────────────────
/** "a **b** _c_" → [{text,b,i}]. Links become "text (url)"; code ticks are dropped. */
function spans(text) {
  const src = clean(text).replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)').replace(/`([^`]+)`/g, '$1');
  const out = [];
  const re = /\*\*([^*]+)\*\*|(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])|(?<![*\p{L}\p{N}])\*([^*\n]+)\*(?![*\p{L}\p{N}])/gu;
  let last = 0; let m;
  while ((m = re.exec(src))) {
    if (m.index > last) out.push({ text: src.slice(last, m.index) });
    if (m[1] != null) out.push({ text: m[1], b: true }); else out.push({ text: m[2] != null ? m[2] : m[3], i: true });
    last = re.lastIndex;
  }
  if (last < src.length) out.push({ text: src.slice(last) });
  return out.filter((s) => s.text !== '');
}
const plain = (text) => spans(text).map((s) => s.text).join('');
const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l);
const isTableRule = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

function parse(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let para = null; let list = null;
  const flush = () => { para = null; list = null; };
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n].replace(/\s+$/, '');
    if (!line.trim()) { flush(); continue; }
    let m;
    if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) { flush(); blocks.push({ t: 'h' + Math.min(3, m[1].length), text: plain(m[2]) }); continue; }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flush(); blocks.push({ t: 'rule' }); continue; }
    if (isTableRow(line) && n + 1 < lines.length && isTableRule(lines[n + 1])) {
      flush();
      const head = cells(line).map(plain); const rows = [];
      n += 2;
      while (n < lines.length && isTableRow(lines[n])) { rows.push(cells(lines[n]).map(plain)); n++; }
      n--;
      blocks.push({ t: 'table', head, rows });
      continue;
    }
    // A bold line on its own is how the model writes a heading ("**Summary**").
    if ((m = /^\s*\*\*([^*]{2,90})\*\*:?\s*$/.exec(line))) { flush(); blocks.push({ t: 'h3', text: clean(m[1]) }); continue; }
    if ((m = /^(\s*)(?:([-*•])|(\d+)[.)])\s+(.*)$/.exec(line))) {
      const ordered = m[3] != null;
      if (!list || list.ordered !== ordered) { list = { t: 'list', ordered, items: [] }; blocks.push(list); }
      list.items.push({ label: ordered ? `${m[3]}.` : '•', spans: spans(m[4]), deep: m[1].length >= 2 });
      para = null; continue;
    }
    if (list && /^\s{2,}\S/.test(line) && list.items.length) {     // a wrapped list line
      const it = list.items[list.items.length - 1]; it.spans = it.spans.concat([{ text: ' ' }], spans(line.trim())); continue;
    }
    list = null;
    if (!para) { para = { t: 'p', spans: [] }; blocks.push(para); } else para.spans.push({ text: ' ' });
    para.spans = para.spans.concat(spans(line.trim()));
  }
  return blocks;
}

// ── draw ───────────────────────────────────────────────────────────────────
function rich(doc, sp, x, y, width, size, colour) {
  doc.fontSize(size).fillColor(colour || INK);
  if (!sp.length) return;
  sp.forEach((s, i) => {
    doc.font(s.b ? 'sansB' : s.i ? 'sansI' : 'sans');
    const o = { width, lineGap: 1.6, continued: i < sp.length - 1 };
    if (i === 0) doc.text(s.text, x, y, o); else doc.text(s.text, o);
  });
}
function richHeight(doc, sp, width, size) {
  // Measured in the regular face; bold runs are a touch wider, so allow a little.
  doc.font('sans').fontSize(size);
  return doc.heightOfString(sp.map((s) => s.text).join('') || ' ', { width, lineGap: 1.6 }) + 1;
}
function room(doc, need) { if (doc.y + need > BOTTOM) doc.addPage(); }

function drawTable(doc, b) {
  const cols = Math.max(b.head.length, ...b.rows.map((r) => r.length), 1);
  const size = cols > 10 ? 6.2 : cols > 6 ? 7.4 : 8.6;
  const pad = cols > 10 ? 2.5 : 4;
  const head = Array.from({ length: cols }, (_, i) => String(b.head[i] || '').replace(/_/g, ' '));
  const rows = b.rows.map((r) => Array.from({ length: cols }, (_, i) => (r[i] == null ? '' : String(r[i]))));
  // Column widths: as wide as the widest cell wants (capped), then scaled to the page.
  doc.font('sansB').fontSize(size);
  const longestWord = (s) => Math.max(0, ...String(s).split(/\s+/).map((w) => doc.widthOfString(w)));
  const want = head.map((h, i) => {
    let w = Math.max(longestWord(h), 14);
    doc.font('sans');
    for (const r of rows) w = Math.max(w, Math.min(doc.widthOfString(r[i]), cols > 8 ? 70 : 150));
    doc.font('sansB');
    return w + pad * 2;
  });
  const total = want.reduce((a, c) => a + c, 0);
  const widths = want.map((w) => (w / total) * CW);
  const rowHeight = (cellsIn, font) => {
    doc.font(font).fontSize(size);
    return Math.max(...cellsIn.map((c, i) => doc.heightOfString(c || ' ', { width: widths[i] - pad * 2, lineGap: 0.8 }))) + pad * 2;
  };
  const drawRow = (cellsIn, font, fill) => {
    const h = rowHeight(cellsIn, font);
    const y = doc.y; let x = M;
    if (fill) doc.save().rect(M, y, CW, h).fill(fill).restore();
    cellsIn.forEach((c, i) => {
      doc.save().lineWidth(0.5).strokeColor(RULE).rect(x, y, widths[i], h).stroke().restore();
      doc.font(font).fontSize(size).fillColor(INK).text(c || '', x + pad, y + pad, { width: widths[i] - pad * 2, lineGap: 0.8 });
      x += widths[i];
    });
    doc.x = M; doc.y = y + h;
  };
  room(doc, rowHeight(head, 'sansB') + (rows[0] ? rowHeight(rows[0], 'sans') : 0) + 4);
  drawRow(head, 'sansB', TINT);
  for (const r of rows) {
    if (doc.y + rowHeight(r, 'sans') > BOTTOM) { doc.addPage(); drawRow(head, 'sansB', TINT); }
    drawRow(r, 'sans', null);
  }
  doc.y += 8;
}

/**
 * @param {string} markdown
 * @param {{title?:string, footer?:string}} [opts]  footer: the line at the bottom left of every page
 * @returns {Promise<{buffer:Buffer, pages:number}>}
 */
function markdownToPdf(markdown, opts = {}) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDoc({ size: 'A4', margins: { top: M, bottom: M, left: M, right: M }, bufferPages: true,
        info: { Title: clean(opts.title || 'Report'), Author: 'Wren (the nursery\'s own AI model)', Creator: 'Wren Assistant' } });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('error', reject);
      registerFonts(doc);
      const blocks = parse(markdown);
      let first = true;
      for (const b of blocks) {
        switch (b.t) {
          case 'h1':
            if (!first) { room(doc, 60); doc.y += 6; }
            doc.font('sansB').fontSize(19).fillColor(HEAD).text(b.text, M, doc.y, { width: CW, lineGap: 2 });
            doc.y += 5; break;
          case 'h2':
            room(doc, 64); doc.y += first ? 0 : 10;
            doc.font('sansB').fontSize(13).fillColor(HEAD).text(b.text, M, doc.y, { width: CW, lineGap: 1.5 });
            doc.save().lineWidth(0.8).strokeColor(RULE).moveTo(M, doc.y + 2).lineTo(M + CW, doc.y + 2).stroke().restore();
            doc.y += 8; break;
          case 'h3':
            room(doc, 46); doc.y += first ? 0 : 4;
            doc.font('sansB').fontSize(10.6).fillColor(INK).text(b.text, M, doc.y, { width: CW, lineGap: 1.5 });
            doc.y += 3; break;
          case 'rule':
            room(doc, 12);
            doc.save().lineWidth(0.6).strokeColor(RULE).moveTo(M, doc.y + 3).lineTo(M + CW, doc.y + 3).stroke().restore();
            doc.y += 9; break;
          case 'p': {
            const allItalic = b.spans.length && b.spans.every((s) => s.i);
            room(doc, Math.min(richHeight(doc, b.spans, CW, 10), 40));
            rich(doc, b.spans, M, doc.y, CW, allItalic ? 8.8 : 10, allItalic ? MUTED : INK);
            doc.y += 6; break;
          }
          case 'list':
            for (const it of b.items) {
              const indent = it.deep ? 28 : 14;
              room(doc, Math.min(richHeight(doc, it.spans, CW - indent, 10), 30));
              const y = doc.y;
              doc.font('sans').fontSize(10).fillColor(MUTED).text(it.label, M + indent - 14, y, { width: 14, lineBreak: false });
              rich(doc, it.spans, M + indent, y, CW - indent, 10, INK);
              doc.y += 2.5;
            }
            doc.x = M; doc.y += 4; break;
          case 'table': drawTable(doc, b); break;
          default: break;
        }
        doc.x = M; first = false;
      }
      // Footer on every page. margins are per page, and text below the bottom margin adds a page, so the
      // margin is dropped inside the loop (reference: pdfkit footers add blank pages).
      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        const bm = doc.page.margins.bottom; doc.page.margins.bottom = 0;
        doc.font('sans').fontSize(7.5).fillColor(MUTED);
        doc.text(clean(opts.footer || ''), M, PH - M + 6, { width: CW - 80, lineBreak: false });
        doc.text(`Page ${i - range.start + 1} of ${range.count}`, M + CW - 80, PH - M + 6, { width: 80, align: 'right', lineBreak: false });
        doc.page.margins.bottom = bm;
      }
      const pages = range.count;
      doc.on('end', () => resolve({ buffer: Buffer.concat(chunks), pages }));
      doc.end();
    } catch (e) { reject(e); }
  });
}

module.exports = { markdownToPdf, parse, spans, HAS_DEJAVU };
