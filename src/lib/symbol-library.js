'use strict';
// b610 (2026-11-20) — shared symbol search across every vendored picture-symbol
// set. Both public/symbols/<set>-index.json files share one shape: {set,
// licence, attribution, count, base, symbols:[{f,l,w}], aliases?}. Started as
// a single Mulberry-only index inlined in visual-schedules.js (b-11jul); pulled
// out here so visual-schedules.js, symbol-text.js and any future tool search
// the SAME merged library instead of three divergent copies.
//
// Sets are license-safe to ship (CC BY-SA, commercial use allowed with
// attribution — see MULBERRY-LICENCE.txt / OPENMOJI-LICENCE.txt). Widgit/PCS
// are proprietary and deliberately NOT vendored — see
// wren-docs/wren-sen-symbols-teacch-research.md.

const fs = require('fs');
const path = require('path');

const SETS = ['mulberry', 'openmoji'];
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');

let _loaded = null;
function load() {
  if (_loaded) return _loaded;
  _loaded = {};
  for (const set of SETS) {
    try {
      const p = path.join(PUBLIC_DIR, 'symbols', set + '-index.json');
      _loaded[set] = JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
      _loaded[set] = { base: `/symbols/${set}/`, attribution: '', symbols: [], aliases: {} };
    }
  }
  return _loaded;
}

function baseFor(set) {
  const data = load()[set];
  return data ? data.base : `/symbols/${set}/`;
}

// The attribution lines a printout footer must carry — every set in use, in
// the rights-holder's own wording (b256-style licence discipline).
function attributions() {
  const idx = load();
  return SETS.map(s => idx[s].attribution).filter(Boolean);
}

// Search one or all sets by free text. Alias hits first (curated UK nursery/
// EYFS terms), then label starts-with, then label contains, then keyword
// contains — the ordering the original Mulberry-only search used.
function search(q, { sets = SETS, limit = 60 } = {}) {
  const idx = load();
  const needle = String(q || '').trim().toLowerCase();
  if (!needle) return [];
  const out = [];
  const seen = new Set();
  const push = (set, f, l) => {
    const key = set + ':' + f;
    if (f && !seen.has(key)) { seen.add(key); out.push({ set, f, l, url: baseFor(set) + f }); }
  };
  for (const set of sets) {
    const data = idx[set];
    if (!data) continue;
    for (const [term, file] of Object.entries(data.aliases || {})) {
      if (term.includes(needle)) {
        const s = (data.symbols || []).find(x => x.f === file);
        push(set, file, s ? s.l : term);
      }
    }
  }
  const starts = [], contains = [], kw = [];
  for (const set of sets) {
    const data = idx[set];
    if (!data) continue;
    for (const s of (data.symbols || [])) {
      const l = (s.l || '').toLowerCase();
      if (l === needle || l.startsWith(needle + ' ') || l.startsWith(needle)) starts.push([set, s]);
      else if (l.includes(needle)) contains.push([set, s]);
      else if ((s.w || []).some(w => w.includes(needle))) kw.push([set, s]);
    }
  }
  [...starts, ...contains, ...kw].forEach(([set, s]) => push(set, s.f, s.l));
  return out.slice(0, limit);
}

// Single best match for one word — the symbol-supported text maker needs
// exactly one picture per word or none (b610 item 2: "unknown words show text
// only"), not a result list.
function bestMatchForWord(word) {
  const needle = String(word || '').trim().toLowerCase();
  if (!needle) return null;
  const idx = load();
  for (const set of SETS) {
    const data = idx[set];
    const file = data && data.aliases && data.aliases[needle];
    if (file) {
      const s = (data.symbols || []).find(x => x.f === file);
      return { set, f: file, l: s ? s.l : needle, url: baseFor(set) + file };
    }
  }
  for (const set of SETS) {
    const data = idx[set];
    if (!data) continue;
    const exact = (data.symbols || []).find(s => (s.l || '').toLowerCase() === needle);
    if (exact) return { set, f: exact.f, l: exact.l, url: baseFor(set) + exact.f };
  }
  // Weak singular fallback: no real stemmer, just one trailing-'s' strip so
  // "snacks"/"hands" still hit "snack"/"hand" without a false-positive on
  // short words ("bus", "yes").
  if (needle.length > 3 && needle.endsWith('s')) {
    return bestMatchForWord(needle.slice(0, -1));
  }
  for (const set of SETS) {
    const data = idx[set];
    if (!data) continue;
    const kwHit = (data.symbols || []).find(s => (s.w || []).includes(needle));
    if (kwHit) return { set, f: kwHit.f, l: kwHit.l, url: baseFor(set) + kwHit.f };
  }
  return null;
}

// Resolve a {set,f} pair to its pre-rasterized PNG on disk, for pdfkit (which
// cannot draw SVG and must not shell out to Chromium inside the Wren image —
// see reference_puppeteer_cannot_run_in_wren_image.md). Every vendored symbol
// was rasterized at vendor time (scripts/b610-rasterize-symbols note in NOTES);
// null only if a symbol is added later without re-running that step.
function pngPathFor(set, f) {
  if (!set || !f) return null;
  const png = String(f).replace(/\.svg$/i, '.png');
  const p = path.join(PUBLIC_DIR, 'symbols-png', set, png);
  return fs.existsSync(p) ? p : null;
}

module.exports = { search, bestMatchForWord, pngPathFor, attributions, baseFor, SETS };
