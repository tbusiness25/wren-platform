'use strict';
/* supervision-cycle-pdf.js — b730f (2026-12-10)
 * The supervision record for one person, as a PDF for the staff file or an inspector.
 * pdfkit, like every other Wren report. One section per chat. Each prints the words that
 * were pinned when the manager signed (supervisions.record_text), who signed and when,
 * the fingerprint of those words, and any change logged after the record locked.
 * Nothing is read here that the record does not already hold: no salary, no HR warning. */

const PDFDoc = require('pdfkit');
const SO = require('./sign-off');
const SC = require('./supervision-cycle');

// colour-ok: a printed page is always black on white, whatever theme the screen is in.
const INK = '#0f172a', MUTED = '#64748b', RULE = '#e2e8f0', BRAND = '#4a9abf';

// pdfkit's built-in fonts are WinAnsi: emoji and arrows come out as noise. Spell out or drop.
const UNRENDERABLE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{2190}-\u{21FF}\u{25A0}-\u{25FF}]/gu;
const safe = v => String(v == null ? '' : v)
  .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/•/g, '-').replace(/…/g, '...')
  .replace(/→/g, ' > ').replace(UNRENDERABLE, '');
const when = d => d ? new Date(d).toLocaleString('en-GB', { timeZone: SO.TZ, day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
const day = d => d ? new Date(d).toLocaleDateString('en-GB', { timeZone: SO.TZ, day: 'numeric', month: 'long', year: 'numeric' }) : '';

/** Everything the PDF prints. Only reviews that belong to staffId and have been written up are returned. */
async function load(db, staffId, reviewIds) {
  const s = SC.S();
  const ids = (reviewIds || []).map(n => parseInt(n, 10)).filter(Number.isInteger);
  const staff = await SC.staffRow(db, staffId);
  if (!staff || !ids.length) return { staff, reviews: [], nursery: '' };
  const { rows: reviews } = await db.query(
    `SELECT sv.id, sv.status, to_char(sv.period_start,'YYYY-MM') AS from_month, to_char(sv.period_end,'YYYY-MM') AS to_month,
            sv.record_text, sv.record_hash, sv.locked_at, sv.manager_signature_at, sv.staff_signature_at,
            to_char(sv.next_supervision_date,'YYYY-MM-DD') AS next_date,
            TRIM(COALESCE(m.first_name,'') || ' ' || COALESCE(m.last_name,'')) AS supervisor_name
       FROM ${s}.supervisions sv LEFT JOIN ${s}.staff m ON m.id = sv.supervisor_id
      WHERE sv.staff_id = $1 AND sv.mode = 'cycle' AND sv.record_text IS NOT NULL AND sv.id = ANY($2::int[])
      ORDER BY sv.period_end, sv.id`, [staffId, ids]);
  const have = reviews.map(r => r.id);
  const sigs = have.length ? (await db.query(
    `SELECT subject_id, staff_id, signed_at, signature_name, content_hash
       FROM ${s}.document_signatures
      WHERE subject_kind = $1 AND subject_id = ANY($2::int[]) AND revoked_at IS NULL AND signed_at IS NOT NULL
      ORDER BY id`, [SC.SIGN_KIND, have])).rows : [];
  const amends = have.length ? (await db.query(
    `SELECT a.supervision_id, a.field, a.old_value, a.new_value, a.reason, a.amended_at,
            TRIM(COALESCE(st.first_name,'') || ' ' || COALESCE(st.last_name,'')) AS by_name
       FROM ${s}.supervision_amendments a LEFT JOIN ${s}.staff st ON st.id = a.amended_by
      WHERE a.supervision_id = ANY($1::int[]) ORDER BY a.id`, [have])).rows : [];
  let nursery = '';
  try { nursery = ((await db.query(`SELECT value FROM ${s}.settings WHERE key = 'nursery_name'`)).rows[0] || {}).value || ''; } catch (_) { /* a heading, not a need */ }
  reviews.forEach(r => {
    r.label = SC.monthLabel(r.from_month) + (r.from_month !== r.to_month ? ' to ' + SC.monthLabel(r.to_month) : '');
    // Only a signature on the words printed here counts. An older one on words since taken back is not shown.
    const mine = sigs.filter(x => x.subject_id === r.id && x.content_hash === r.record_hash);
    r.staff_sig = mine.find(x => x.staff_id === staffId) || null;
    r.manager_sig = mine.find(x => x.staff_id !== staffId) || null;
    r.amendments = amends.filter(a => a.supervision_id === r.id);
  });
  return { staff, reviews, nursery };
}

const FIELD_LABEL = { manager_feedback: "Manager's feedback changed", target: 'Target changed', note: 'Note added' };

/** data: what load() returns. Resolves to a Buffer. */
function render(data) {
  return new Promise((resolve, reject) => {
    try {
      const { staff, reviews, nursery } = data;
      const M = 50;
      const doc = new PDFDoc({ size: 'A4', margin: M, bufferPages: true,
        info: { Title: safe(`Supervision record: ${staff.name}`), Author: safe(nursery || 'Wren') } });
      const chunks = [];
      doc.on('data', c => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      const W = doc.page.width - M * 2;
      const room = h => { if (doc.y > doc.page.height - M - h) doc.addPage(); };
      const line = (k, v) => {
        if (v == null || v === '') return;
        room(30);
        const y = doc.y;
        doc.font('Helvetica').fontSize(9.5).fillColor(MUTED).text(k, M, y, { width: 140 });
        doc.font('Helvetica').fontSize(10.5).fillColor(INK).text(safe(v), M + 145, y, { width: W - 145 });
        doc.moveDown(0.35);
      };
      const rule = () => { doc.moveDown(0.3); doc.moveTo(M, doc.y).lineTo(M + W, doc.y).lineWidth(0.7).strokeColor(RULE).stroke(); doc.moveDown(0.6); };
      const para = (t, opt) => doc.font((opt && opt.bold) ? 'Helvetica-Bold' : 'Helvetica').fontSize((opt && opt.size) || 10).fillColor((opt && opt.muted) ? MUTED : INK)
        .text(safe(t), M + ((opt && opt.indent) || 0), doc.y, { width: W - ((opt && opt.indent) || 0), lineGap: 1.5 });

      // ── front of the record ──
      doc.fillColor(BRAND).font('Helvetica-Bold').fontSize(10).text(safe(nursery || ''), M, M);
      doc.fillColor(INK).font('Helvetica-Bold').fontSize(18).text('Supervision record');
      doc.moveDown(0.3);
      doc.font('Helvetica-Bold').fontSize(13).text(safe(staff.name), { width: W });
      doc.moveDown(0.5);
      line('Role', (staff.job_title || String(staff.role || '').replace(/_/g, ' ')) + (staff.room_name ? ' · ' + staff.room_name : ''));
      line('Staff number', String(staff.id));
      line('Chats in this record', String(reviews.length));
      if (reviews.length) line('Covers', reviews[0].label + (reviews.length > 1 ? ' through to ' + reviews[reviews.length - 1].label : ''));
      line('Printed', when(new Date()));
      doc.moveDown(0.2);
      para('Each month the member of staff writes their own notes. Every one or two months they go through them with their manager in a short chat. '
        + 'The manager adds ratings, feedback and targets, both sign, and the record locks. Anything changed after that is listed under the record it belongs to. '
        + 'A safeguarding worry is never written here: it goes on the safeguarding route.', { size: 9, muted: true });

      reviews.forEach((r, idx) => {
        if (idx === 0) rule(); else doc.addPage();
        doc.font('Helvetica-Bold').fontSize(14).fillColor(INK).text(safe(`Chat ${idx + 1} of ${reviews.length}: ${r.label}`), M, doc.y, { width: W });
        doc.moveDown(0.4);
        line('Supervisor', (r.manager_sig && r.supervisor_name) || r.supervisor_name);
        line('Manager signed', r.manager_sig ? `${when(r.manager_sig.signed_at)}, name typed: ${r.manager_sig.signature_name || ''}` : 'Not signed');
        line(`${staff.first_name || 'Staff member'} signed`, r.staff_sig ? `${when(r.staff_sig.signed_at)}, name typed: ${r.staff_sig.signature_name || ''}` : 'Not signed yet');
        line('Locked', r.locked_at ? when(r.locked_at) : 'Not yet. It locks when both have signed.');
        line('Next chat due by', r.next_date ? SO.fmtDate(r.next_date) : '');
        doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(safe(`Record ${r.id} · fingerprint (sha256): ${r.record_hash || SO.sha(r.record_text)}`), M, doc.y, { width: W });
        doc.moveDown(0.7);

        // The pinned words. '## ' is a heading, '**x**' a label, '- ' a list line.
        for (const block of String(r.record_text || '').split(/\n\s*\n/)) {
          const lines = block.split('\n').map(x => x.replace(/\s+$/, '')).filter(x => x.trim());
          for (const ln of lines) {
            const h = ln.match(/^#{1,6}\s+(.*)$/);
            if (h) { room(60); doc.moveDown(0.3); para(h[1], { bold: true, size: 11.5 }); doc.moveDown(0.15); continue; }
            const lab = ln.match(/^\*\*(.+?)\*\*\s*(.*)$/);
            if (lab) {
              room(36);
              para(lab[1], { bold: true });
              if (lab[2]) para(lab[2].replace(/\*\*/g, ''));
              continue;
            }
            const li = ln.match(/^-\s+(.*)$/);
            if (li) { para('-  ' + li[1].replace(/\*\*/g, ''), { indent: 10 }); continue; }
            para(ln.replace(/\*\*/g, ''));
          }
          doc.moveDown(0.5);
        }

        if (r.amendments.length) {
          room(80);
          doc.moveDown(0.2);
          para('Changes made after this record was locked', { bold: true, size: 11.5 });
          doc.moveDown(0.2);
          r.amendments.forEach(a => {
            room(50);
            para(`${day(a.amended_at)}, ${a.by_name || 'a manager'}: ${FIELD_LABEL[a.field] || 'Changed'}`, { bold: true, size: 9.5 });
            if (a.old_value) para('Was: ' + a.old_value, { size: 9.5, indent: 10 });
            if (a.new_value) para((a.field === 'note' ? 'Note: ' : 'Now: ') + a.new_value, { size: 9.5, indent: 10 });
            para('Why: ' + a.reason, { size: 9.5, indent: 10, muted: true });
            doc.moveDown(0.35);
          });
        }
      });

      // Footer on every page. Margins are PER PAGE: zero them inside the loop or pdfkit adds a blank page per footer.
      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        const bm = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(
          safe(`Supervision record · ${staff.name} · page ${i - range.start + 1} of ${range.count} · made by Wren`),
          M, doc.page.height - 32, { width: W, align: 'center', lineBreak: false });
        doc.page.margins.bottom = bm;
      }
      doc.end();
    } catch (e) { reject(e); }
  });
}

async function forReviews(db, staffId, reviewIds) {
  const data = await load(db, staffId, reviewIds);
  if (!data.staff) throw new Error('no such staff member');
  if (!data.reviews.length) throw new Error('nothing has been written up');
  return render(data);
}

module.exports = { forReviews, load, render };
