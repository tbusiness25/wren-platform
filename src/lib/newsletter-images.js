'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const IMAGE_DIR = process.env.NEWSLETTER_IMAGE_DIR || '/app/uploads/newsletter-images';
const URL_PREFIX = '/newsletter-images/';
const FILE_RE = /^[a-f0-9]{32}\.jpg$/;
const MAX_EDGE = 1600;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const WEB_TTL_SECONDS = 600;
const EMAIL_TTL_DAYS = 400;
const JPEG_QUALITY = 82;

function _key() {
  const k = process.env.MEDIA_URL_KEY;
  if (!k) throw new Error('newsletter-images: MEDIA_URL_KEY is not set');
  return k;
}
function _sig(pathOnly, exp) {
  return crypto.createHmac('sha256', _key()).update(`nl-img|${pathOnly}|${exp}`).digest('hex');
}

function signPath(fileName, ttlSeconds) {
  const p = URL_PREFIX + fileName;
  const exp = Math.floor(Date.now() / 1000) + Math.max(1, Number(ttlSeconds) || WEB_TTL_SECONDS);
  return `${p}?exp=${exp}&sig=${_sig(p, exp)}`;
}

function verifyRequest(req) {
  const { exp, sig } = req.query || {};
  const file = req.params && req.params.file;
  if (!file || !FILE_RE.test(file)) return { ok: false, status: 404, reason: 'not_found' };
  if (!exp || !sig) return { ok: false, status: 401, reason: 'missing_params' };
  const expNum = parseInt(exp, 10);
  if (!Number.isFinite(expNum)) return { ok: false, status: 401, reason: 'missing_params' };
  if (Math.floor(Date.now() / 1000) > expNum) return { ok: false, status: 403, reason: 'expired' };
  let expected;
  try { expected = _sig(URL_PREFIX + file, expNum); } catch { return { ok: false, status: 500, reason: 'no_key' }; }
  let a, b;
  try { a = Buffer.from(String(sig), 'hex'); b = Buffer.from(expected, 'hex'); } catch { return { ok: false, status: 403, reason: 'bad_signature' }; }
  if (a.length !== b.length || !a.length || !crypto.timingSafeEqual(a, b)) return { ok: false, status: 403, reason: 'bad_signature' };
  return { ok: true, file, filePath: path.join(IMAGE_DIR, file) };
}

// ── decoding / resizing / re-encoding ────────────────────────────────────────

function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'png';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'webp';
  const brand = buf.slice(4, 12).toString('latin1');
  if (/^ftyp(heic|heix|hevc|heim|heis|mif1|msf1|avif)/.test(brand)) return 'heic';
  if (buf.slice(0, 6).toString('latin1').startsWith('GIF8')) return 'gif';
  return null;
}

// EXIF Orientation (tag 0x0112) from a JPEG's APP1 segment. 1 when absent.
function jpegOrientation(buf) {
  try {
    let off = 2;
    while (off + 4 < buf.length) {
      if (buf[off] !== 0xFF) return 1;
      const marker = buf[off + 1];
      if (marker === 0xDA || marker === 0xD9) return 1; // start of scan: no more headers
      const len = buf.readUInt16BE(off + 2);
      if (marker === 0xE1 && buf.slice(off + 4, off + 10).toString('latin1') === 'Exif\0\0') {
        const t = off + 10;
        const le = buf.slice(t, t + 2).toString('latin1') === 'II';
        const r16 = o => le ? buf.readUInt16LE(o) : buf.readUInt16BE(o);
        const r32 = o => le ? buf.readUInt32LE(o) : buf.readUInt32BE(o);
        const ifd = t + r32(t + 4);
        const n = r16(ifd);
        for (let i = 0; i < n; i++) {
          const e = ifd + 2 + i * 12;
          if (r16(e) === 0x0112) { const v = r16(e + 8); return v >= 1 && v <= 8 ? v : 1; }
        }
        return 1;
      }
      off += 2 + len;
    }
  } catch (_) { /* unreadable EXIF → treat as upright */ }
  return 1;
}

// Area-average downscale of an RGBA buffer (good quality for big reductions).
function downscale(src, sw, sh, dw, dh) {
  if (dw === sw && dh === sh) return src;
  const out = Buffer.alloc(dw * dh * 4);
  const xr = sw / dw, yr = sh / dh;
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * yr), y1 = Math.max(y0 + 1, Math.min(sh, Math.floor((y + 1) * yr)));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * xr), x1 = Math.max(x0 + 1, Math.min(sw, Math.floor((x + 1) * xr)));
      let r = 0, g = 0, b = 0, a = 0, c = 0;
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * sw + x0) * 4;
        for (let xx = x0; xx < x1; xx++, i += 4) { r += src[i]; g += src[i + 1]; b += src[i + 2]; a += src[i + 3]; c++; }
      }
      const o = (y * dw + x) * 4;
      out[o] = r / c; out[o + 1] = g / c; out[o + 2] = b / c; out[o + 3] = a / c;
    }
  }
  return out;
}

// Apply EXIF orientation 2..8 to an RGBA buffer.
function orient(src, w, h, o) {
  if (o === 1) return { data: src, width: w, height: h };
  const swap = o >= 5;
  const dw = swap ? h : w, dh = swap ? w : h;
  const out = Buffer.alloc(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      let sx, sy;
      switch (o) {
        case 2: sx = w - 1 - x; sy = y; break;
        case 3: sx = w - 1 - x; sy = h - 1 - y; break;
        case 4: sx = x; sy = h - 1 - y; break;
        case 5: sx = y; sy = x; break;
        case 6: sx = y; sy = h - 1 - x; break;
        case 7: sx = w - 1 - y; sy = h - 1 - x; break;
        case 8: sx = w - 1 - y; sy = x; break;
        default: sx = x; sy = y;
      }
      src.copy(out, (y * dw + x) * 4, (sy * w + sx) * 4, (sy * w + sx) * 4 + 4);
    }
  }
  return { data: out, width: dw, height: dh };
}

class ImageError extends Error {}

/**
 * Buffer in → { buffer (fresh JPEG, no metadata), width, height } out.
 * Throws ImageError with a sentence a manager can act on.
 */
function processUpload(buf) {
  if (!buf || !buf.length) throw new ImageError('No picture was received.');
  if (buf.length > MAX_UPLOAD_BYTES) throw new ImageError('That picture is over 8MB.');
  const kind = sniff(buf);
  if (kind === 'webp' || kind === 'heic' || kind === 'gif') {
    throw new ImageError(`This browser could not convert that ${kind.toUpperCase()} picture. Save it as a JPG or PNG and try again.`);
  }
  if (kind !== 'jpeg' && kind !== 'png') throw new ImageError('Only JPG, PNG, WebP or HEIC pictures can be added.');

  let w, h, rgba, orientation = 1;
  try {
    if (kind === 'jpeg') {
      const jpeg = require('jpeg-js');
      const d = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 60, maxMemoryUsageInMB: 768 });
      w = d.width; h = d.height; rgba = Buffer.from(d.data.buffer, d.data.byteOffset, d.data.byteLength);
      orientation = jpegOrientation(buf);
    } else {
      const { PNG } = require('pngjs');
      const d = PNG.sync.read(buf);
      w = d.width; h = d.height; rgba = d.data;
    }
  } catch (e) {
    throw new ImageError('That picture could not be read. Try saving it again as a JPG.');
  }
  if (!w || !h) throw new ImageError('That picture could not be read.');

  const scale = Math.min(1, MAX_EDGE / Math.max(w, h));
  const dw = Math.max(1, Math.round(w * scale)), dh = Math.max(1, Math.round(h * scale));
  let px = downscale(rgba, w, h, dw, dh);
  const o = orient(px, dw, dh, orientation);

  // Flatten any transparency onto white — a JPEG has no alpha, and a newsletter
  // background is cream, so black (the default) would look broken.
  const d = o.data;
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3];
    if (a !== 255) {
      const f = a / 255;
      d[i] = d[i] * f + 255 * (1 - f); d[i + 1] = d[i + 1] * f + 255 * (1 - f); d[i + 2] = d[i + 2] * f + 255 * (1 - f); d[i + 3] = 255;
    }
  }
  const jpeg = require('jpeg-js');
  const enc = jpeg.encode({ data: d, width: o.width, height: o.height }, JPEG_QUALITY);
  return { buffer: enc.data, width: o.width, height: o.height };
}

function newFileName() { return crypto.randomBytes(16).toString('hex') + '.jpg'; }

function saveFile(fileName, buffer) {
  fs.mkdirSync(IMAGE_DIR, { recursive: true });
  fs.writeFileSync(path.join(IMAGE_DIR, fileName), buffer, { mode: 0o640 });
}
function removeFile(fileName) {
  if (!FILE_RE.test(fileName || '')) return;
  try { fs.unlinkSync(path.join(IMAGE_DIR, fileName)); } catch (_) { /* already gone */ }
}

/**
 * Attach signed picture URLs to each section as section._images, for the
 * renderer. mode 'web' → relative 10-minute URLs (same-origin page or iframe);
 * mode 'email' → absolute long-lived URLs on the parents host (or opts.base).
 * A tenant without the table just renders with no pictures.
 */
async function attachImages(db, sections, opts = {}) {
  const list = sections || [];
  if (!list.length) return list;
  const ids = list.map(s => s.id).filter(Boolean);
  let rows = [];
  try {
    ({ rows } = await db.query(
      `SELECT id, section_id, file_name, alt_text, width, height
         FROM newsletter_images WHERE section_id = ANY($1::int[]) AND no_children_confirmed
        ORDER BY sort_order, id`, [ids]));
  } catch (e) {
    if (e && (e.code === '42P01' || e.code === '42703')) return list;
    throw e;
  }
  if (!rows.length) return list;
  const email = opts.mode === 'email';
  const base = email
    ? String(opts.base || process.env.PARENTS_PUBLIC_URL || process.env.PARENTS_BASE_URL || 'https://parents.example-nursery.co.uk').replace(/\/+$/, '')
    : '';
  const ttl = email ? EMAIL_TTL_DAYS * 86400 : WEB_TTL_SECONDS;
  const bySection = new Map();
  for (const r of rows) {
    let url;
    try { url = base + signPath(r.file_name, ttl); } catch (_) { continue; } // no key → no pictures, not a broken render
    if (!bySection.has(r.section_id)) bySection.set(r.section_id, []);
    bySection.get(r.section_id).push({ id: r.id, url, alt: r.alt_text || '', width: r.width, height: r.height });
  }
  return list.map(s => bySection.has(s.id) ? Object.assign({}, s, { _images: bySection.get(s.id) }) : s);
}

module.exports = {
  IMAGE_DIR, URL_PREFIX, FILE_RE, MAX_EDGE, MAX_UPLOAD_BYTES, WEB_TTL_SECONDS, EMAIL_TTL_DAYS,
  ImageError, processUpload, newFileName, saveFile, removeFile, signPath, verifyRequest, attachImages,
  _internals: { sniff, jpegOrientation, downscale, orient },
};
