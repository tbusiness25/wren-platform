'use strict';
/* wren-extension.js — b726 (9 Dec 2026). ONE Wren browser extension, and one place that knows about its package.
 *
 * The extension (extensions/wren-assistant, named "Wren") now holds the chat side panel, "Do it for me" and the
 * council funding portal filler that used to be its own extension (extensions/funding-portal). Two routers hand
 * out the package and answer "is my copy out of date?": /api/assistant-browser (Roost sign-in) and
 * /api/funding-portal (Roost sign-in or the funding token). Both ask here, so they cannot disagree.
 *
 *   A built image has extensions/ baked in: the zip is made from source.
 *   wren-ladn-dev does not mount extensions/: it serves the zip that extensions/wren-assistant/build.js wrote
 *   into the data folder (ASSISTANT_EXT_DIR, default /app/data/assistant-ext).
 */
const fs = require('fs');
const path = require('path');

const EXT_DIR = path.join(__dirname, '../../extensions/wren-assistant');
const prebuilt = () => path.join(process.env.ASSISTANT_EXT_DIR || '/app/data/assistant-ext', 'wren-assistant.zip');
const SKIP = new Set(['dist', 'node_modules', 'tests', 'build.js', 'PROVENANCE.md']);

let cache = null;   // { key, pkg }

function fromSource() {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  let newest = 0;
  (function walk(dir, rel) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (SKIP.has(name) || name.startsWith('.') || /\.bak-/.test(name) || /\.(zip|crx|pem|sig|sha256)$/.test(name)) continue;
      const fp = path.join(dir, name);
      const st = fs.statSync(fp);
      if (st.isDirectory()) walk(fp, rel ? `${rel}/${name}` : name);
      else { zip.addLocalFile(fp, rel); if (st.mtimeMs > newest) newest = st.mtimeMs; }
    }
  })(EXT_DIR, '');
  return { buffer: zip.toBuffer(), version: manifest.version, name: manifest.name, from: 'source', stamp: newest };
}

/** The package this server hands out, or null when there is none. Cached until the files change. */
function pkg() {
  try {
    if (fs.existsSync(path.join(EXT_DIR, 'manifest.json'))) {
      const key = 'src:' + fs.statSync(path.join(EXT_DIR, 'manifest.json')).mtimeMs;
      if (cache && cache.key === key) return cache.pkg;
      const p = fromSource(); cache = { key, pkg: p }; return p;
    }
  } catch (e) { console.error('[wren-extension] zip build failed:', e.message); }
  try {
    const file = prebuilt();
    const st = fs.statSync(file);
    const key = 'pre:' + st.mtimeMs + ':' + st.size;
    if (cache && cache.key === key) return cache.pkg;
    const buffer = fs.readFileSync(file);
    let version = null; let name = 'Wren';
    try { const AdmZip = require('adm-zip'); const m = JSON.parse(new AdmZip(buffer).readAsText('manifest.json')); version = m.version; name = m.name || name; } catch (_) { /* unknown */ }
    const p = { buffer, version, name, from: 'prebuilt', stamp: st.mtimeMs };
    cache = { key, pkg: p }; return p;
  } catch (_) { return null; }
}

/** "1.2.10" against "1.3": -1, 0 or 1. Anything that is not a version counts as 0.0.0. */
function cmp(a, b) {
  const parts = (v) => String(v == null ? '' : v).trim().split('.').map((n) => (/^\d+$/.test(n) ? Number(n) : 0));
  const x = parts(a); const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length, 3); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
const isVersion = (v) => /^\d+(\.\d+){0,3}$/.test(String(v == null ? '' : v).trim());

/**
 * What to tell a copy of the extension that says it is version `have`.
 *   out_of_date   this server has a newer one
 *   must_update   older than the oldest this server will work with (setting `extension_min_version`, optional)
 * `minVersion` is passed in by the route (it reads the settings row); this file touches no database.
 */
function check(have, minVersion) {
  const p = pkg();
  const latest = p ? p.version : null;
  const known = isVersion(have);
  const out = !!(latest && known && cmp(have, latest) < 0);
  const must = !!(known && isVersion(minVersion) && cmp(have, minVersion) < 0);
  let message = '';
  if (!latest) message = 'This Wren server has no extension to offer yet.';
  else if (!known) message = `The newest Wren extension is ${latest}.`;
  else if (must) message = `Your Wren extension (${have}) is too old to use. Download ${latest} from Roost and load it again.`;
  else if (out) message = `Your Wren extension is out of date. You have ${have}; the newest is ${latest}. Download it from Roost and press the reload arrow on the extension's card.`;
  else message = `Your Wren extension is up to date (${have}).`;
  return { have: known ? String(have).trim() : null, latest, min_version: isVersion(minVersion) ? String(minVersion).trim() : null, out_of_date: out || must, must_update: must, message };
}

module.exports = { pkg, cmp, check, isVersion, EXT_DIR };
