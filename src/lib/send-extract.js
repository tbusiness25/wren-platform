'use strict';
/**
 * send-extract.js — b722. Read the words out of a document someone dropped into the Send module.
 * .docx (mammoth), .pdf (pdf-parse), .txt, .md. Nothing leaves the server: no cloud, no OCR service.
 * A scanned PDF has no words to read; the caller is told so plainly rather than given an empty draft.
 */
const path = require('path');

const MAX_BYTES = 10 * 1024 * 1024;
const KINDS = Object.freeze({
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
});

function bad(status, message) { const e = new Error(message); e.status = status; return e; }

function tidy(text) {
  return String(text || '')
    .replace(/\u0000/g, '').replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// The fallback the brief names: a .docx is a zip; word/document.xml holds the words.
function docxByHand(buf) {
  const AdmZip = require('adm-zip');
  const entry = new AdmZip(buf).getEntry('word/document.xml');
  if (!entry) throw bad(422, 'That Word file could not be read. Save it again as .docx and try once more.');
  return entry.getData().toString('utf8')
    .replace(/<w:tab\/>/g, '\t').replace(/<w:br\/>/g, '\n').replace(/<\/w:p>/g, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

function pdftotext(buf) {
  return new Promise((resolve, reject) => {
    const child = require('child_process').execFile('pdftotext', ['-layout', '-', '-'], { maxBuffer: 20 * 1024 * 1024, timeout: 30000, encoding: 'utf8' },
      (err, stdout) => (err ? reject(err) : resolve(stdout)));
    child.stdin.on('error', () => {});
    child.stdin.end(buf);
  });
}

/**
 * @param {Buffer} buf  @param {string} filename
 * @returns {Promise<{text:string, kind:string, mime:string, words:number, method:string}>}
 */
async function extract(buf, filename) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw bad(400, 'That file is empty.');
  if (buf.length > MAX_BYTES) throw bad(413, 'That file is over 10 MB. Use a smaller file, or paste the words in.');
  const ext = path.extname(String(filename || '')).toLowerCase();
  const mime = KINDS[ext];
  if (!mime) throw bad(415, 'Use a Word document (.docx), a PDF, or a text file (.txt or .md). Old .doc files need saving as .docx first.');
  let text = ''; let method = 'text';
  if (ext === '.docx') {
    if (buf.slice(0, 2).toString('latin1') !== 'PK') throw bad(422, 'That does not look like a Word .docx file.');
    try { text = (await require('mammoth').extractRawText({ buffer: buf })).value; method = 'mammoth'; }
    catch (_) { text = docxByHand(buf); method = 'docx-xml'; }
  } else if (ext === '.pdf') {
    if (buf.slice(0, 5).toString('latin1') !== '%PDF-') throw bad(422, 'That does not look like a PDF.');
    // Same order as the Paperwork store (services/paperwork-pipeline.js): pdf-parse is a very old pdf.js and
    // gives up ("bad XRef entry") on PDFs that poppler reads without trouble, so pdftotext is asked second.
    try { text = (await require('pdf-parse')(buf)).text; method = 'pdf-parse'; }
    catch (_) {
      try { text = await pdftotext(buf); method = 'pdftotext'; }
      catch (__) { throw bad(422, 'That PDF could not be read. If it is password-protected, save an open copy and try again.'); }
    }
    if (tidy(text).length < 40) throw bad(422, 'That PDF is a scan (a picture of a page), so there are no words to read. Paste the words in, or use the Word file.');
  } else {
    if (buf.includes(0)) throw bad(422, 'That file is not plain text.');
    text = buf.toString('utf8');
  }
  text = tidy(text);
  if (!text) throw bad(422, 'No words were found in that file.');
  return { text, kind: ext.slice(1), mime, words: text.split(/\s+/).length, method };
}

module.exports = { extract, KINDS, MAX_BYTES, tidy };
