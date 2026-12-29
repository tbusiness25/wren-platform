'use strict';

const DEFAULT_BASE_URL = 'http://your-server:8212';
const FLAG_TTL_MS = 30 * 1000;
const CATALOGUE_TTL_MS = 60 * 60 * 1000;

// getwren-learn's own stage vocabulary (units/schema/unit.schema.json). LADN is EYFS-only
// (birth–5), so the real target is always 'EY' — but the catalogue has no EY units yet
// (checked 2026-11-11: only Y1–Y6/KS3/KS4 exist), so a nursery child would get nothing until
// that content ships. Falling forward to the nearest year group gives the feature something
// to show now, and naturally stops mattering once EY units exist (they are checked first).
const STAGE_ORDER = ['EY', 'Y1', 'Y2', 'Y3', 'Y4', 'Y5', 'Y6', 'KS3', 'KS4'];

// EYFS area name (as used throughout ladn.* — see learning.html's EYFS_COLORS) -> keywords
// that stand in for it when matching against a unit's title/intention text. Free text (a
// next-step description) is tokenised directly; an area name is expanded through this map
// because "Mathematics" alone would never overlap with a unit's own wording.
const AREA_KEYWORDS = {
  'Communication and Language': ['listen', 'listening', 'talk', 'talking', 'speak', 'speaking', 'vocabulary', 'story', 'stories', 'language', 'discuss', 'discussing'],
  'Physical Development': ['move', 'movement', 'motor', 'coordination', 'balance', 'handwriting', 'pencil', 'gross', 'fine'],
  'Personal, Social and Emotional Development': ['share', 'sharing', 'turn', 'feelings', 'friendship', 'emotional', 'social', 'confidence'],
  'Personal Social and Emotional': ['share', 'sharing', 'turn', 'feelings', 'friendship', 'emotional', 'social', 'confidence'],
  'Literacy': ['read', 'reading', 'write', 'writing', 'letter', 'letters', 'sound', 'sounds', 'phonic', 'phonics', 'spelling', 'book', 'books'],
  'Mathematics': ['number', 'numbers', 'count', 'counting', 'shape', 'shapes', 'measure', 'measuring', 'pattern', 'patterns', 'calculate', 'addition', 'subtraction'],
  'Understanding the World': ['world', 'nature', 'seasons', 'community', 'technology', 'people', 'places'],
  'Expressive Arts and Design': ['art', 'design', 'music', 'imagine', 'imaginative', 'creative', 'draw', 'drawing', 'paint', 'painting'],
};

const STOPWORDS = new Set([
  'the', 'a', 'an', 'to', 'of', 'and', 'in', 'on', 'for', 'with', 'is', 'are', 'we', 'our',
  'their', 'this', 'that', 'at', 'as', 'by', 'be', 'it', 'its', 'they', 'them', 'your', 'you',
  'will', 'can', 'has', 'have', 'into', 'from', 'about', 'more', 'than', 'using', 'use',
]);

let _flagCache = { at: 0, on: false };
let _catalogue = { at: 0, baseUrl: null, units: [] };

function _pool(db) {
  if (db && typeof db.query === 'function') return db;
  return require('../db/pool').getPool();
}

function _parseBool(v) {
  return /^(true|1|on|yes)$/i.test(String(v == null ? '' : v).trim());
}

/** true only when ladn.settings.wren_resources_links_enabled says so. Never throws (fails OFF). */
async function isResourceLinksEnabled(db) {
  const now = Date.now();
  if (now - _flagCache.at < FLAG_TTL_MS) return _flagCache.on;
  let on = false;
  try {
    const { rows } = await _pool(db).query(
      `SELECT value FROM settings WHERE key = 'wren_resources_links_enabled' LIMIT 1`);
    on = !!(rows[0] && _parseBool(rows[0].value));
  } catch (_) { on = false; }
  _flagCache = { at: now, on };
  return on;
}

/** The staging/public base URL to link against. Never throws (falls back to the default). */
async function getBaseUrl(db) {
  try {
    const { rows } = await _pool(db).query(
      `SELECT value FROM settings WHERE key = 'wren_resources_base_url' LIMIT 1`);
    const v = rows[0] && String(rows[0].value || '').trim();
    return v || DEFAULT_BASE_URL;
  } catch (_) { return DEFAULT_BASE_URL; }
}

/** Forget cached flag/catalogue (after a settings write, and in tests). */
function clearResourceCache() {
  _flagCache = { at: 0, on: false };
  _catalogue = { at: 0, baseUrl: null, units: [] };
}

function _tokens(text) {
  const words = String(text || '').toLowerCase().match(/[a-z]+/g) || [];
  return words.filter(w => w.length > 2 && !STOPWORDS.has(w));
}

async function _loadCatalogue(db) {
  const baseUrl = await getBaseUrl(db);
  const now = Date.now();
  if (_catalogue.baseUrl === baseUrl && now - _catalogue.at < CATALOGUE_TTL_MS) return _catalogue.units;
  let units = _catalogue.baseUrl === baseUrl ? _catalogue.units : []; // keep stale on a transient failure
  try {
    const res = await fetch(baseUrl.replace(/\/+$/, '') + '/assets/search-index.json',
      { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) {
        units = data.filter(x => x && x.type === 'unit' && x.url && x.stage);
      }
    }
  } catch (_) { /* keep whatever we had */ }
  _catalogue = { at: now, baseUrl, units };
  return units;
}

function _scoreUnit(queryTokens, unit) {
  const unitTokens = new Set(_tokens((unit.title || '') + ' ' + (unit.sub || '')));
  let hits = 0;
  for (const t of queryTokens) if (unitTokens.has(t)) hits++;
  return hits;
}

function _stageChain(stage) {
  const i = STAGE_ORDER.indexOf(stage);
  return i === -1 ? STAGE_ORDER : STAGE_ORDER.slice(i);
}

/**
 * Match a stage + free text / EYFS areas against the catalogue. Returns [] whenever the
 * switch is off, the catalogue is unreachable, or nothing scores — never throws, and never
 * accepts or echoes back anything but the unit's own public link.
 *   opts.text  — free text to tokenise (e.g. a next-step description)
 *   opts.areas — EYFS area name(s), expanded via AREA_KEYWORDS
 *   opts.stage — getwren-learn stage to start from (default 'EY')
 *   opts.limit — max results (default 3, capped at 10)
 */
async function findResources(db, opts) {
  opts = opts || {};
  if (!await isResourceLinksEnabled(db)) return [];

  let queryTokens = _tokens(opts.text);
  const areas = Array.isArray(opts.areas) ? opts.areas : (opts.areas ? [opts.areas] : []);
  for (const a of areas) queryTokens = queryTokens.concat(AREA_KEYWORDS[a] || _tokens(a));
  queryTokens = [...new Set(queryTokens)];
  if (!queryTokens.length) return [];

  const units = await _loadCatalogue(db);
  if (!units.length) return [];

  const baseUrl = await getBaseUrl(db);
  const limit = Math.max(1, Math.min(10, Number(opts.limit) || 3));

  for (const stage of _stageChain(opts.stage || 'EY')) {
    const pool = units.filter(u => u.stage === stage);
    if (!pool.length) continue;
    const scored = pool
      .map(u => ({ u, score: _scoreUnit(queryTokens, u) }))
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score);
    if (scored.length) {
      return scored.slice(0, limit).map(x => ({
        title: x.u.title,
        programme: x.u.programme,
        stage: x.u.stage,
        url: baseUrl.replace(/\/+$/, '') + '/' + String(x.u.url).replace(/^\/+/, ''),
      }));
    }
  }
  return [];
}

module.exports = {
  DEFAULT_BASE_URL,
  isResourceLinksEnabled,
  getBaseUrl,
  clearResourceCache,
  findResources,
};
