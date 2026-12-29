'use strict';
/**
 * photo-sizes.js — b662 (2026-11-27). Small copies of observation photos.
 *
 * The wren-thumbs container (docker/wren-thumbs) writes, next to each original:
 *   thumb/<name>.webp   480 px long edge (and a poster frame for a video)
 *   medium/<name>.webp  1600 px long edge (only when that is a real saving)
 * This file only FINDS a copy. It never makes one, and a missing copy is normal: the caller
 * then serves the original, exactly as before b662.
 */
const fs = require('fs');
const path = require('path');

const SIZES = new Set(['thumb', 'medium']);
const VIDEO_RE = /\.(mp4|mov|m4v|3gp|3g2|webm|mkv|avi)$/i;
// The copies never change once written, so the browser may keep them for a day.
const COPY_CACHE = 'private, max-age=86400, immutable';

/** '?size=' from a request → 'thumb' | 'medium' | null (anything else is ignored, never an error). */
function wanted(q) {
  const s = String((q && q.size) || '').toLowerCase();
  return SIZES.has(s) ? s : null;
}

/** The copy of `full` (an original's full path) at `size`, or null when there is none. */
function copyOf(full, size) {
  if (!SIZES.has(size) || !full) return null;
  const p = path.join(path.dirname(full), size, path.basename(full) + '.webp');
  try { return fs.statSync(p).isFile() ? p : null; } catch (_) { return null; }
}

const isVideoName = (name) => VIDEO_RE.test(String(name || ''));

module.exports = { wanted, copyOf, isVideoName, COPY_CACHE, SIZES };
