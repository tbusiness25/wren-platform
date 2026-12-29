'use strict';
/**
 * b757 — the staff picture as a PDF (Roost → Staff → Staff picture → Download as PDF). pdfkit, not Chromium
 * (Puppeteer cannot run in the Wren image). Names appear here only because the page shows them; the stored report
 * holds staff ids. No footer is drawn near the bottom margin (pdfkit adds a blank page when you do).
 */
const PDFDoc = require('pdfkit');

const INK = '#0f172a', MUTED = '#64748b', RULE = '#e2e8f0', BRAND = '#4a9abf', SHORT = '#c2410c', SPARE = '#2563eb', OK = '#16a34a';
const UNRENDERABLE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{2190}-\u{21FF}\u{25A0}-\u{25FF}]/gu;
const safe = v => String(v == null ? '' : v).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/•/g, '-').replace(/→/g, ' > ').replace(/≈/g, '~').replace(UNRENDERABLE, '');

function withNames(text, names) {
  return String(text || '').replace(/\b[Ss]taff (?:members? )?(\d+)((?:\s*(?:,|and|&)\s*(?:staff )?\d+)*)/g, (m, first, rest) => {
    const ids = [first, ...((rest || '').match(/\d+/g) || [])];
    if (!ids.every(i => names[i])) return m;
    const nm = ids.map(i => names[i]);
    return nm.length > 1 ? `${nm.slice(0, -1).join(', ')} and ${nm[nm.length - 1]}` : nm[0];
  });
}

function render(row, names) {
  const R = row.report;
  return new Promise((resolve, reject) => {
    try {
      const M = 46;
      const doc = new PDFDoc({ size: 'A4', margin: M, bufferPages: true, info: { Title: safe(`Staff picture ${R.range.from} to ${R.range.to}`), Author: 'Wren' } });
      const chunks = [];
      doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
      const W = doc.page.width - M * 2;
      const para = (t, o = {}) => doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(o.size || 10).fillColor(o.color || INK).text(safe(withNames(t, names)), { width: W, ...(o.opts || {}) });
      const room = need => { if (doc.y + need > doc.page.height - M) doc.addPage(); };

      doc.font('Helvetica-Bold').fontSize(20).fillColor(INK).text('The staff picture', { width: W });
      para(`${R.range.from} to ${R.range.to} (${R.range.open_days} open days). Written by ${R.model} on the nursery's own computer (context ${R.num_ctx}). Run ${new Date(row.finished_at || row.created_at).toLocaleString('en-GB', { timeZone: 'Europe/London' })}.`, { color: MUTED });
      doc.moveDown(0.5);
      doc.rect(M, doc.y, W, 30).fillColor('#fff7ed').fill();
      doc.fillColor(INK).font('Helvetica-Bold').fontSize(11).text('These are patterns to talk about, not judgements. Ask first.', M + 8, doc.y + 9, { width: W - 16 });
      doc.y += 14; doc.x = M;
      doc.moveDown(0.6);

      for (const t of R.themes) {
        room(90);
        doc.moveTo(M, doc.y).lineTo(M + W, doc.y).strokeColor(RULE).stroke(); doc.moveDown(0.4);
        para(t.title, { bold: true, size: 13, color: BRAND });
        para(t.headline, { bold: true, size: 10.5 });
        doc.moveDown(0.3);
        if (t.key === 'try') {
          (t.tries || []).forEach((x, i) => { room(60); para(`${i + 1}. ${x.what}`, { bold: true }); para(`Why: ${x.why}`, { color: MUTED }); para(`How we'll know: ${x.how_we_know}`); doc.moveDown(0.3); });
        }
        for (const [label, list] of [['What the numbers show', t.shows], ['What it might mean', t.might_mean], ['What we could try', t.could_try]]) {
          if (!list || !list.length) continue;
          room(40); para(label, { bold: true, size: 10, color: MUTED });
          list.forEach(x => { room(24); para(`- ${x}`, { opts: { indent: 6 } }); });
          doc.moveDown(0.2);
        }
        if (!t.model_ok && t.model_error) para(`The local model was not reached for this theme (${t.model_error}); the headline is worked out by Wren.`, { color: MUTED, size: 9 });
        if (t.key === 'staffing' && R.charts && R.charts.heatmap) heatmap(doc, R.charts.heatmap, M, W, room);
        doc.moveDown(0.5);
      }
      room(80);
      para('How this was worked out', { bold: true, size: 12, color: BRAND });
      (R.notes || []).forEach(n => para(`- ${n}`, { size: 9 }));
      doc.moveDown(0.3);
      para('Not held in Wren: ' + (R.missing || []).join('; ') + '.', { size: 9, color: MUTED });
      doc.end();
    } catch (e) { reject(e); }
  });
}

function heatmap(doc, heat, M, W, room) {
  const cellW = (W - 70) / 20, cellH = 14;
  room(30 + heat.length * (cellH + 4) + 20);
  doc.moveDown(0.3);
  doc.font('Helvetica').fontSize(8).fillColor(MUTED).text('Spare (blue) or short (orange) adults per half hour, average day. Grey = no children.', M, doc.y, { width: W });
  let y = doc.y + 4;
  heat[0].slots.forEach((s, i) => { if (i % 2 === 0) doc.fontSize(6.5).fillColor(MUTED).text(s.t, M + 70 + i * cellW, y, { width: cellW * 2, lineBreak: false }); });
  y += 10;
  for (const r of heat) {
    doc.fontSize(8).fillColor(INK).text(safe(r.room), M, y + 3, { width: 66, lineBreak: false });
    r.slots.forEach((s, i) => {
      const v = s.spare;
      const col = v == null || !s.children ? RULE : v < 0 ? SHORT : v >= 0.5 ? SPARE : OK;
      const op = v == null || !s.children ? 1 : Math.min(1, 0.3 + Math.abs(v) / 3);
      doc.save().fillOpacity(op).rect(M + 70 + i * cellW, y, cellW - 1, cellH).fill(col).restore();
      if (v != null && s.children) doc.fontSize(6).fillColor(INK).text(String(v), M + 70 + i * cellW, y + 4, { width: cellW - 1, align: 'center', lineBreak: false });
    });
    y += cellH + 4;
  }
  doc.x = M; doc.y = y + 4;
}

module.exports = { render, withNames };
