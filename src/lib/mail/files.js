'use strict';
/* b706 — what may come through Wren as an attachment. */
const MAX_FILE = 10 * 1024 * 1024;     // one uploaded file
const MAX_TOTAL = 18 * 1024 * 1024;    // all files on one draft (Gmail stops at 25 MB after encoding)
const MAX_DOWNLOAD = 30 * 1024 * 1024;
const BLOCKED = new Set(('exe bat cmd com js jse vbs vbe ws wsf scr msi msp jar ps1 psm1 sh app apk iso img dmg dll sys lnk reg hta cpl pif ' +
  'docm xlsm pptm html htm xhtml svg').split(' '));
const INLINE = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'text/plain': 'txt' };

const clean = (name) => String(name || '').replace(/[\x00-\x1f\x7f"\\/<>:|?*]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(-150) || 'attachment';
const ext = (name) => (/\.([A-Za-z0-9]{1,8})$/.exec(clean(name)) || [])[1]?.toLowerCase() || '';

/** What the first bytes say it is, for the few types shown in the browser. */
function sniff(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf.slice(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (buf.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 4).toString() === 'GIF8') return 'image/gif';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}
const isProgram = (buf) => !!buf && buf.length > 3 && (buf.slice(0, 2).toString() === 'MZ' || buf.slice(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) || buf.slice(0, 2).toString() === '#!');

/** @returns {string|null} why this upload is refused */
function refuse(name, buf, alreadyBytes = 0) {
  if (!buf || !buf.length) return 'That file is empty.';
  if (buf.length > MAX_FILE) return 'One file can be up to 10 MB.';
  if (buf.length + alreadyBytes > MAX_TOTAL) return 'The files on one email can be up to 18 MB together.';
  if (BLOCKED.has(ext(name)) || isProgram(buf)) return 'That kind of file cannot be sent (programs, scripts, web pages and macro documents are refused).';
  return null;
}
/** Headers for a download. Shown in the browser only when the bytes agree with the type. */
function serve(res, name, declared, buf, wantInline) {
  const real = sniff(buf) || (declared === 'text/plain' && !isProgram(buf) ? 'text/plain' : null);
  const inline = wantInline && real && INLINE[real] && !BLOCKED.has(ext(name));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Content-Type', inline ? real : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(clean(name))}`);
  res.send(buf);
}
module.exports = { MAX_FILE, MAX_TOTAL, MAX_DOWNLOAD, BLOCKED, INLINE, clean, ext, sniff, refuse, serve };
