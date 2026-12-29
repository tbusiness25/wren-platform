'use strict';
/**
 * read-document-worker.js — 26 Dec 2026. Reads the words out of a file somebody dropped in, in a thread of its own with a memory limit; the
 * caller stops it after a set time. Files are untrusted: a zip is unpacked on paper first (bounded), no macro or formula is run, nothing is
 * written to disk. Word, PDF and text go through send-extract.js, the reader Wren already has. Started only by hide-names.js readDocument().
 */
const { parentPort, workerData } = require('worker_threads');
const path = require('path'), zlib = require('zlib');
const MAX_OPEN = 60 * 1024 * 1024, MAX_ENTRIES = 3000;
const SHEETS = new Set(['.xlsx', '.xls', '.csv', '.tsv']);
const say = (status, message) => { const e = new Error(message); e.status = status; e.plain = true; return e; };

/** A small file can unpack to gigabytes. Unpack every part against one allowance and throw the result away before any reader sees it. */
function checkZip(buf) {
  const AdmZip = require('adm-zip'); let entries;
  try { entries = new AdmZip(buf).getEntries(); } catch (_) { throw say(422, 'That file could not be opened. Save it again and try once more.'); }
  if (entries.length > MAX_ENTRIES) throw say(413, 'That file has too many parts to open safely.');
  let left = MAX_OPEN;
  for (const e of entries) {
    if (e.isDirectory) continue;
    const raw = e.getCompressedData();
    try { left -= e.header.method === 0 ? raw.length : zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, left) }).length; }
    catch (err) { if (err && err.code === 'ERR_BUFFER_TOO_LARGE') left = -1; else throw say(422, 'That file is damaged. Save it again and try once more.'); }
    if (left < 0) throw say(413, 'That file unpacks to far more than its size, so it was not opened.');
  }
}

(async () => {
  try {
    const buf = Buffer.from(workerData.buf), ext = path.extname(String(workerData.name || '')).toLowerCase();
    if (!buf.length) throw say(400, 'That file is empty.');
    if (buf.slice(0, 2).toString('latin1') === 'PK') checkZip(buf);
    let text;
    if (SHEETS.has(ext)) {
      if (ext === '.xlsx' && buf.slice(0, 2).toString('latin1') !== 'PK') throw say(422, 'That does not look like a spreadsheet.');
      const XLSX = require('xlsx'); let wb;
      const plain = ext === '.csv' || ext === '.tsv';
      try { wb = plain ? null : XLSX.read(buf, { type: 'buffer', cellFormula: false, cellHTML: false, cellStyles: false, bookVBA: false, sheetRows: 5000 }); }
      catch (_) { throw say(422, 'That spreadsheet could not be read. If it has a password, save an open copy and try again.'); }
      text = plain ? buf.toString('utf8').replace(/^\ufeff/, '') : wb.SheetNames.slice(0, 40).map(n => (wb.SheetNames.length > 1 ? n + '\n' : '') + XLSX.utils.sheet_to_csv(wb.Sheets[n], { FS: '\t', blankrows: false })).join('\n\n');
      text = text.replace(/\u0000/g, '').replace(/\r\n?/g, '\n').replace(/\t+$/gm, '').trim();
      if (!text) throw say(422, 'There are no words in that spreadsheet.');
    } else {
      try { text = (await require('./send-extract').extract(buf, workerData.name)).text; }
      catch (e) { throw e && e.status ? (e.status === 415 ? say(415, 'Use a Word document (.docx), a PDF, a spreadsheet (.xlsx, .xls or .csv) or a text file. Save an old .doc file as .docx first.') : say(e.status, e.message)) : say(422, 'That file could not be read.'); }
    }
    parentPort.postMessage({ ok: true, text: text.slice(0, workerData.max), cut: text.length > workerData.max });
  } catch (e) { parentPort.postMessage(e && e.plain ? { ok: false, status: e.status, message: e.message } : { ok: false, status: 422, message: 'That file could not be read.' }); }
})();
