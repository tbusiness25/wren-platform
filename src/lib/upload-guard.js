'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// b580 (2026-11-10): shared upload validation. Multer's own fileFilter only ever
// sees the multipart part's HEADERS (fieldname, originalname, mimetype) — never
// the bytes — because it fires before the part's body is read. Every fileFilter
// in this codebase before this build therefore trusted the CLIENT-supplied
// Content-Type, which a request forges as easily as the filename. This module
// is the thing that actually looks at the bytes, run as a middleware AFTER
// multer has written the file (disk storage) or buffered it (memory storage),
// and before any route handler trusts it.
//
// Usage (disk storage — the common case in this codebase):
//   const { verifyUpload } = require('../lib/upload-guard');
//   router.post('/x', upload.single('file'), verifyUpload('images'), handler);
// verifyUpload deletes a rejected disk file itself; nothing else needs to.
// ─────────────────────────────────────────────────────────────────────────────
const fs = require('fs');

// Never accepted, for any purpose, regardless of what the sniff says the bytes are.
// SVG is NOT here: website-builder.js has a genuine use for it, so it gets its
// own content scan (SVG_DANGEROUS_RE below) rather than a blanket ban. Plain
// HTML has no legitimate purpose in this codebase and stays banned outright.
const DANGEROUS_EXT = new Set([
  'exe', 'dll', 'so', 'dylib', 'bat', 'cmd', 'com', 'scr', 'msi', 'msp', 'jar', 'app',
  'deb', 'rpm', 'apk', 'ps1', 'ps1xml', 'psc1', 'vbs', 'vbe', 'wsf', 'wsh', 'sh', 'bash',
  'js', 'mjs', 'cjs', 'php', 'php3', 'php4', 'php5', 'php7', 'phar', 'phtml', 'jsp', 'jspx',
  'asp', 'aspx', 'cer', 'cgi', 'pl', 'py', 'rb', 'out', 'bin', 'htaccess', 'htpasswd',
  'htm', 'html', 'xhtml', 'swf', 'dmg', 'pkg', 'gadget', 'reg', 'scpt', 'workflow',
]);

// SVG is XML, so there is no magic-byte signature — it is validated by content
// scan instead of sniff(). Catches <script>, event-handler attributes
// (onload=, onerror=, …), javascript: URIs, embedded foreignObject/iframe/
// object/embed, and external entity declarations (XXE).
const SVG_DANGEROUS_RE = /<\s*script\b|on[a-z]+\s*=|javascript\s*:|<\s*(foreignobject|iframe|embed|object)\b|<!entity|\bsystem\s+["']/i;
function isSvgSafe(buf) {
  const text = buf ? buf.toString('utf8') : '';
  if (!/<svg[\s>]/i.test(text)) return false; // doesn't even look like an SVG
  return !SVG_DANGEROUS_RE.test(text);
}

function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || '').trim());
  return m ? m[1].toLowerCase() : '';
}

// Catches "shell.php.jpg" / "evil.html.png": an EARLIER dot-suffix that is
// itself a dangerous/executable extension. Does NOT flag an ordinary filename
// with more than one dot that isn't ("photo.edited.jpg" passes).
function hasDangerousInnerExtension(name) {
  const segs = String(name || '').split('.');
  if (segs.length < 3) return false; // need at least name.inner.outer
  return segs.slice(1, -1).some((s) => DANGEROUS_EXT.has(s.toLowerCase()));
}

// Minimal magic-byte sniff — enough to tell a real image/pdf/audio/zip file
// from anything else wearing its extension. Not a full format validator.
function sniff(buf) {
  if (!buf || buf.length < 4) return null;
  const ascii = (a, b) => buf.slice(a, b).toString('ascii');
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length >= 6 && ascii(0, 3) === 'GIF' && (ascii(3, 6) === '87a' || ascii(3, 6) === '89a')) return 'gif';
  if (buf.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (buf.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
  if (buf.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 11) === 'AVI') return 'avi';
  if (ascii(0, 4) === '%PDF') return 'pdf';
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return 'mp3'; // ID3 tag
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && ((buf[1] >> 1) & 0x03) !== 0) return 'mp3'; // bare MPEG frame sync
  if (buf.length >= 8 && ascii(4, 8) === 'ftyp') return 'iso-media'; // m4a / mp4 / mov / heic share this box
  if (ascii(0, 4) === 'OggS') return 'ogg';
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm'; // EBML
  if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)) return 'zip'; // docx/xlsx/pptx container
  if (buf.length >= 8 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) return 'ole2'; // legacy .doc/.xls
  if ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)) return 'tiff';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp';
  return null;
}

// Purposes: each maps the accepted file EXTENSIONS to the sniffed byte-formats
// that extension is allowed to actually be. A file must match on both.
const PURPOSES = {
  images: {
    jpg: ['jpeg'], jpeg: ['jpeg'], png: ['png'], webp: ['webp'], gif: ['gif'],
  },
  // A drawn signature pad export (modules.js) — PNG only.
  signature: {
    png: ['png'],
  },
  // Observation media (observations.js): a photo OR a short video clip. 'video/*'
  // was accepted broadly client-side, so the extension list is generous; any
  // of these still has to sniff as the real container it claims to be.
  observation_media: {
    jpg: ['jpeg'], jpeg: ['jpeg'], png: ['png'], webp: ['webp'], gif: ['gif'],
    mp4: ['iso-media'], mov: ['iso-media'], m4v: ['iso-media'],
    '3gp': ['iso-media'], '3g2': ['iso-media'],
    webm: ['webm'], mkv: ['webm'], avi: ['avi'],
  },
  images_heic: {
    jpg: ['jpeg'], jpeg: ['jpeg'], png: ['png'], webp: ['webp'], gif: ['gif'],
    heic: ['iso-media'], heif: ['iso-media'],
  },
  pdf: {
    pdf: ['pdf'],
  },
  images_pdf: {
    jpg: ['jpeg'], jpeg: ['jpeg'], png: ['png'], webp: ['webp'], gif: ['gif'], pdf: ['pdf'],
  },
  audio: {
    mp3: ['mp3'], wav: ['wav'], m4a: ['iso-media'], mp4: ['iso-media'],
    ogg: ['ogg'], oga: ['ogg'], webm: ['webm'],
  },
  docx: {
    docx: ['zip'], doc: ['ole2'],
  },
  office_docs: {
    docx: ['zip'], doc: ['ole2'], pdf: ['pdf'], jpg: ['jpeg'], jpeg: ['jpeg'], png: ['png'],
  },
  // A CV: PDF or Word, no images (recruit-public.js).
  cv: {
    pdf: ['pdf'], doc: ['ole2'], docx: ['zip'],
  },
  // A CPD training certificate (cpd.js): PDF or photo, no Word.
  certificate: {
    pdf: ['pdf'], jpg: ['jpeg'], jpeg: ['jpeg'], png: ['png'], webp: ['webp'],
  },
  // A policy/handbook document (document-workspaces.js, handbook.js): Word, PDF
  // or plain text — never an image, never a spreadsheet.
  policy_doc: {
    docx: ['zip'], pdf: ['pdf'], md: ['text'], txt: ['text'],
  },
  // The Reading Room document store: policy/handbook-style docs plus the odd
  // spreadsheet and cover image (reading-room-catalogue.js ALLOWED_EXT).
  reading_room: {
    pdf: ['pdf'], doc: ['ole2'], docx: ['zip'], xlsx: ['zip'],
    png: ['png'], jpg: ['jpeg'], jpeg: ['jpeg'], webp: ['webp'],
  },
  // Data-import spreadsheets: parsed server-side and never served back, so the
  // XSS/execution risk is lower, but a renamed executable must still be refused.
  // csv/txt have no magic bytes to sniff — TEXT_LIKE below checks they are
  // actually text instead.
  spreadsheet: {
    xlsx: ['zip'], xls: ['ole2'], csv: ['text'], txt: ['text'],
  },
  // A MIS export (census.js parallel-diff) — read and parsed as XML text server-side.
  xml_data: {
    xml: ['text'], csv: ['text'], txt: ['text'],
  },
  // A message reply attachment (messages.js ATTACH_EXT): images or an office document.
  message_attachment: {
    jpg: ['jpeg'], jpeg: ['jpeg'], png: ['png'], webp: ['webp'], gif: ['gif'],
    pdf: ['pdf'], doc: ['ole2'], docx: ['zip'], xls: ['ole2'], xlsx: ['zip'],
  },
  // Marketing site media (website-builder.js). The only purpose that accepts
  // SVG — isSvgSafe() in checkFile() content-scans it for script.
  website_media: {
    jpg: ['jpeg'], jpeg: ['jpeg'], png: ['png'], webp: ['webp'], gif: ['gif'], svg: ['svg'],
  },
  // DfE Common Transfer File import (ctf.js): a raw XML, or a ZIP containing one.
  ctf_import: {
    xml: ['text'], zip: ['zip'],
  },
  // A plain ZIP bundle (import-wizard.js Tapestry export) — nothing inside is
  // inspected here, the importer itself unpacks and validates each entry.
  zip_bundle: {
    zip: ['zip'],
  },
  // A fit note / self-certificate (absence.js PROOF_EXT).
  proof_document: {
    pdf: ['pdf'], jpg: ['jpeg'], jpeg: ['jpeg'], png: ['png'], webp: ['webp'], heic: ['iso-media'],
  },
  // A task attachment (tasks.js ATTACH_EXT): document, spreadsheet, photo or a
  // short video clip.
  task_attachment: {
    pdf: ['pdf'], docx: ['zip'], xlsx: ['zip'], png: ['png'],
    jpg: ['jpeg'], jpeg: ['jpeg'], heic: ['iso-media'], mp4: ['iso-media'],
  },
  // An insights RAG knowledge-base document (insights.js ragUpload) — no images.
  rag_document: {
    pdf: ['pdf'], csv: ['text'], txt: ['text'], docx: ['zip'], doc: ['ole2'],
  },
  // The Wren assistant's knowledge-base upload (assistant.js extractText) — the
  // widest text-extraction purpose: anything not recognised falls back to being
  // read as plain text by extractText itself, so txt/md/json are accepted here
  // on the same basis.
  knowledge_doc: {
    pdf: ['pdf'], docx: ['zip'], csv: ['text'], xlsx: ['zip'], xls: ['ole2'],
    tsv: ['text'], txt: ['text'], md: ['text'], json: ['text'],
  },
  // The paperwork filing cabinet (paperwork.js ALLOWED_EXT) — the widest purpose
  // in this file by design: it is where every other document type in the
  // nursery ends up, deliberately, and only extracts text/stores a hash rather
  // than serving the raw bytes back as a clickable link.
  paperwork: {
    pdf: ['pdf'], png: ['png'], jpg: ['jpeg'], jpeg: ['jpeg'], webp: ['webp'],
    tif: ['tiff'], tiff: ['tiff'], bmp: ['bmp'], heic: ['iso-media'], heif: ['iso-media'],
    docx: ['zip'], txt: ['text'], md: ['text'], csv: ['text'],
  },
};
// Extensions with no magic-byte signature of their own — verified by "is this
// plausible text", not a sniff match.
const TEXT_LIKE = new Set(['csv', 'txt', 'xml', 'md', 'tsv', 'json']);
function looksLikeText(buf) {
  if (!buf || !buf.length) return true; // empty file: let size/row-count checks downstream reject it
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0) return false; // NUL byte: binary, not text
    if (b < 0x09) return false; // control chars below tab
  }
  const head = buf.slice(0, 16).toString('ascii').toLowerCase();
  if (head.startsWith('mz') || head.startsWith('\x7felf')) return false; // PE/ELF executable
  if (head.includes('<?php') || head.includes('<html') || head.includes('<!doctype') || head.includes('<script')) return false;
  return true;
}

const HEAD_BYTES = 512; // magic bytes need <16; the text-likeness scan wants a bigger sample
function readHead(file) {
  if (file.buffer) return file.buffer.slice(0, HEAD_BYTES);
  if (file.path) {
    const fd = fs.openSync(file.path, 'r');
    try {
      const b = Buffer.alloc(HEAD_BYTES);
      const n = fs.readSync(fd, b, 0, HEAD_BYTES, 0);
      return b.slice(0, n);
    } finally { fs.closeSync(fd); }
  }
  return null;
}

// 24 Dec 2026 (report 84): photos were refused 18 times in one day and nothing said why. One line per refusal: what the file
// claimed to be, what its bytes are, how big. Never its name (a photo's name can be a child's).
function logRefused(purposeKey, file, why) {
  let bytes = null; try { bytes = sniff(readHead(file)); } catch (_) { /* unreadable */ }
  const ext = extOf(file && file.originalname);
  console.warn(`[upload] refused ${purposeKey}: ext=${/^[a-z0-9]{1,5}$/.test(ext) ? ext : '?'} type=${String((file && file.mimetype) || '?').replace(/[^\w/+.-]/g, '').slice(0, 40)} bytes=${bytes || 'unknown'} size=${(file && file.size) || 0} (${why})`);
}

function cleanup(file) {
  if (file && file.path) { try { fs.unlinkSync(file.path); } catch (_) { /* already gone */ } }
}

// The SVG scan needs the WHOLE file, not just the head — a script tag could
// sit after padding designed to dodge a head-only check. SVGs are always
// small relative to the route's own size cap, so this is cheap.
function readAll(file) {
  if (file.buffer) return file.buffer;
  if (file.path) { try { return fs.readFileSync(file.path); } catch (_) { return null; } }
  return null;
}

/** One file against one purpose. Returns an error string, or null if it's fine. */
function checkFile(file, purposeKey) {
  const purpose = PURPOSES[purposeKey];
  if (!purpose) return `Unknown upload purpose: ${purposeKey}`;
  const name = file.originalname || '';
  const ext = extOf(name);
  if (hasDangerousInnerExtension(name)) return 'That file name is not allowed';
  if (ext && DANGEROUS_EXT.has(ext)) return 'That file type is not allowed';
  const allowedSniffs = purpose[ext];
  if (ext === 'svg') {
    if (!allowedSniffs) return 'That file type is not allowed';
    return isSvgSafe(readAll(file)) ? null : 'That SVG could not be accepted — it contains script or an embedded element that is not allowed';
  }
  const head = readHead(file);
  if (allowedSniffs) {
    if (TEXT_LIKE.has(ext)) {
      return looksLikeText(head) ? null
        : 'The file does not look like a real ' + ext.toUpperCase() + ' — it may be mislabelled';
    }
    const detected = sniff(head);
    // Port to release (10 Nov): a benign format wearing ANOTHER benign format's
    // extension is accepted if this purpose allows the bytes at all — a PNG
    // screenshot saved as .jpg, or Safari's MediaRecorder output (audio/mp4)
    // that Roost's supervisions/assistant pages always name "*.webm". Refusing
    // those protects nothing (the bytes are still a real image/audio container,
    // never script) and would break live uploads. What stays refused: bytes
    // that sniff as nothing this purpose accepts (an executable, HTML, a
    // script) whatever the extension says.
    const anyAllowedHere = new Set(Object.values(purpose).flat());
    return (detected && (allowedSniffs.includes(detected) || anyAllowedHere.has(detected))) ? null
      : 'The file does not look like a real ' + ext.toUpperCase() + ' — it may be mislabelled';
  }
  // No extension, or one this purpose doesn't name by that key: fall back to
  // pure content sniffing, accepting if the bytes match ANY format this
  // purpose allows under a DIFFERENT extension. Covers browser blob uploads
  // (voice recordings, camera captures) that often arrive with a vague or
  // missing filename — without this, a real webm recording named "blob" would
  // be rejected on the name alone. An executable/HTML file still sniffs to
  // nothing this purpose allows, so it is still refused.
  const detected = sniff(head);
  const anyAllowed = new Set(Object.values(purpose).flat());
  if (detected && anyAllowed.has(detected)) return null;
  return 'That file type is not allowed';
}

/** Express middleware factory. Run it AFTER the multer middleware. Handles
 *  .single (req.file), .array/.fields (req.files, either an array or a map of
 *  arrays), deleting any disk file(s) it rejects. */
function verifyUpload(purposeKey) {
  return (req, res, next) => {
    try {
      const files = req.file ? [req.file]
        : Array.isArray(req.files) ? req.files
          : req.files ? Object.values(req.files).flat()
            : [];
      for (const f of files) {
        const err = checkFile(f, purposeKey);
        if (err) {
          logRefused(purposeKey, f, err);
          files.forEach(cleanup);
          return res.status(400).json({ error: err });
        }
      }
      next();
    } catch (e) {
      try { (req.file ? [req.file] : Array.isArray(req.files) ? req.files : []).forEach(cleanup); } catch (_) {}
      res.status(400).json({ error: 'Could not read the uploaded file' });
    }
  };
}

module.exports = { logRefused, verifyUpload, checkFile, sniff, extOf, hasDangerousInnerExtension, DANGEROUS_EXT, PURPOSES };
