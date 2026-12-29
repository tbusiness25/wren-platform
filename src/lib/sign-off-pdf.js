'use strict';
/* sign-off-pdf.js — b661 (2026-11-27)
 * The signed record for one person and one document, as a PDF an inspector can be handed.
 * pdfkit, like every other Wren report. It prints the pinned words the person was shown
 * (document_signatures.body_text) and their sha256, never the document as it reads today. */

const PDFDoc = require('pdfkit');
const SO = require('./sign-off');

const INK = '#0f172a', MUTED = '#64748b', RULE = '#e2e8f0', BRAND = '#4a9abf';

// pdfkit's built-in fonts are WinAnsi: emoji and arrows come out as noise. Spell out or drop.
const UNRENDERABLE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{2190}-\u{21FF}\u{25A0}-\u{25FF}]/gu;
const safe = v => String(v == null ? '' : v)
  .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/•/g, '-')
  .replace(/→/g, ' > ').replace(UNRENDERABLE, '');

const when = d => d ? new Date(d).toLocaleString('en-GB', { timeZone: SO.TZ, day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

/**
 * rec: { row (document_signatures.*), staff_name, staff_role, requested_by_name, nursery_name }
 * Resolves to a Buffer.
 */
function render(rec) {
  return new Promise((resolve, reject) => {
    try {
      const row = rec.row;
      const M = 50;
      const doc = new PDFDoc({ size: 'A4', margin: M, bufferPages: true,
        info: { Title: safe(`Signed record: ${row.document_title}`), Author: safe(rec.nursery_name || 'Wren') } });
      const chunks = [];
      doc.on('data', c => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      const W = doc.page.width - M * 2;

      doc.fillColor(BRAND).font('Helvetica-Bold').fontSize(10).text(safe(rec.nursery_name || ''), M, M);
      doc.fillColor(INK).font('Helvetica-Bold').fontSize(18).text(row.signed_at ? 'Signed record' : 'Acknowledgement record');
      doc.moveDown(0.3);
      doc.font('Helvetica-Bold').fontSize(13).text(safe(row.document_title || 'Document'), { width: W });
      doc.moveDown(0.6);

      const line = (k, v) => {
        if (v == null || v === '') return;
        const y = doc.y;
        doc.font('Helvetica').fontSize(9.5).fillColor(MUTED).text(k, M, y, { width: 140 });
        doc.font('Helvetica').fontSize(10.5).fillColor(INK).text(safe(v), M + 145, y, { width: W - 145 });
        doc.moveDown(0.35);
      };
      const rule = () => { doc.moveDown(0.3); doc.moveTo(M, doc.y).lineTo(M + W, doc.y).lineWidth(0.7).strokeColor(RULE).stroke(); doc.moveDown(0.6); };

      line('Kind of document', (SO.KINDS[row.subject_kind] || {}).label || row.subject_kind);
      line('Version', row.version_ref);
      line('Asked by', rec.requested_by_name);
      line('Asked on', when(row.sent_at || row.created_at));
      line('Who was asked', row.audience_label);
      line('To be signed by', row.due_date ? SO.fmtDate(row.due_date) : 'No date set');
      rule();

      doc.font('Helvetica-Bold').fontSize(12).fillColor(INK).text(row.signed_at ? 'Signature' : 'Acknowledgement', M);
      doc.moveDown(0.4);
      line('Name on the staff record', rec.staff_name);
      line('Role', rec.staff_role);
      line('Staff number', String(row.staff_id));
      line('Statement', 'I have read and understood this.');
      if (row.signed_at) {
        line('Signed on', when(row.signed_at));
        line('Name typed', row.signature_name);
      } else {
        line('Confirmed read on', when(row.read_at));
      }
      line('First opened', when(row.opened_at));
      line('"Later" chosen', row.later_count ? `${row.later_count} time${row.later_count === 1 ? '' : 's'}` : 'Never');
      line('Connection (hashed)', row.ip_hash);
      line('Device', row.user_agent ? String(row.user_agent).slice(0, 160) : '');

      if (row.signature_data && /^data:image\/(png|jpe?g);base64,/.test(row.signature_data)) {
        try {
          const buf = Buffer.from(row.signature_data.split(',')[1], 'base64');
          if (doc.y > doc.page.height - M - 130) doc.addPage();
          doc.font('Helvetica').fontSize(9.5).fillColor(MUTED).text('Signature drawn on the screen', M);
          const y = doc.y + 4;
          doc.rect(M, y, 260, 96).lineWidth(0.7).strokeColor(RULE).stroke();
          doc.image(buf, M + 6, y + 6, { fit: [248, 84] });
          doc.y = y + 104;
        } catch (_) { line('Signature drawn on the screen', 'Stored, but the image could not be drawn here.'); }
      }
      rule();

      doc.font('Helvetica-Bold').fontSize(12).fillColor(INK).text('The document as it was shown', M);
      doc.font('Helvetica').fontSize(8.5).fillColor(MUTED)
        .text(safe(`Fingerprint (sha256): ${row.content_hash || SO.sha(row.body_text)}`), { width: W });
      doc.moveDown(0.6);
      const text = SO.bodyPlain(row).replace(/\*\*(.+?)\*\*/g, '$1');
      for (const para of text.split(/\n\s*\n/)) {
        const p = para.trim(); if (!p) continue;
        const h = p.match(/^#{1,6}\s+(.*)$/);
        if (h && !p.includes('\n')) doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(safe(h[1]), M, doc.y, { width: W });
        else doc.font('Helvetica').fontSize(10).fillColor(INK).text(safe(p.replace(/^#{1,6}\s+/gm, '')), M, doc.y, { width: W, lineGap: 1.5 });
        doc.moveDown(0.55);
      }

      // Footer on every page. margins are PER PAGE: zero them inside the loop or pdfkit adds a blank page per footer.
      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        const bm = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(
          safe(`Record ${row.id} · ${rec.staff_name || ''} · page ${i - range.start + 1} of ${range.count} · made by Wren`),
          M, doc.page.height - 32, { width: W, align: 'center', lineBreak: false });
        doc.page.margins.bottom = bm;
      }
      doc.end();
    } catch (e) { reject(e); }
  });
}

module.exports = { render };
