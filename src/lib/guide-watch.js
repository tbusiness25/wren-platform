'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASES = {
  roost: 'editions/admin/public',
  nest: 'editions/ladn/public',
  seed: 'editions/hr/public',
  parents: 'editions/parents/welcome',
};

/** Which portal a guide's address belongs to, when the guide does not say. */
function portalOf(url) {
  if (/^\/ey(\/|$)/.test(url)) return 'nest';
  if (/^\/welcome(\/|$)/.test(url)) return 'parents';
  if (/^\/seed\//.test(url)) return 'seed';
  return 'roost';
}

/** Reads the working tree. gitIo(root, ref) reads the same paths as they were at a git revision. */
function fsIo(root) {
  return {
    isFile: (rel) => { try { return fs.statSync(path.join(root, rel)).isFile(); } catch (_) { return false; } },
    read: (rel) => fs.readFileSync(path.join(root, rel), 'utf8'),
  };
}
function gitIo(root, ref) {
  const { execFileSync } = require('child_process');
  const cache = new Map();
  const get = (rel) => {
    if (!cache.has(rel)) {
      let v = null;
      try { v = execFileSync('git', ['-C', root, 'show', `${ref}:${rel}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch (_) { v = null; }
      cache.set(rel, v);
    }
    return cache.get(rel);
  };
  return { isFile: (rel) => get(rel) !== null, read: (rel) => get(rel) || '' };
}
const ioOf = (root) => (root && typeof root === 'object' ? root : fsIo(root));

/** The source file behind an address, or null. Never leaves the portal's own folder. `root` is a folder or a reader. */
function resolveFile(root, portal, url) {
  const io = ioOf(root);
  const base = BASES[portal];
  if (!base) return null;
  const p = String(url || '').split(/[?#]/)[0].replace(/\/+$/, '') || '/';
  if (p.includes('..')) return null;
  const tries = [];
  if (/\.html$/.test(p)) tries.push(p);
  else if (portal === 'roost') {
    const m = /^\/admin\/([a-z0-9-]+)(?:\/([a-z0-9-]+))?/.exec(p);
    if (m) { if (m[2]) tries.push(`/sections/${m[1]}-${m[2]}.html`); tries.push(`/sections/${m[1]}.html`); }
    tries.push(p + '.html');
  } else if (portal === 'nest') {
    const rest = p.replace(/^\/ey\/?/, '');
    if (!rest) tries.push('/ey/index.html');
    else tries.push(`/ey/${rest.replace(/\//g, '-')}.html`, `/ey/${rest}.html`, `/ey/${rest.split('/')[0]}.html`);
  } else if (portal === 'parents') {
    const rest = p.replace(/^\/welcome\/?/, '');
    if (!rest) tries.push('/index.html', '/home.html');
    else tries.push(`/${rest}.html`, `/${rest.replace(/\//g, '-')}.html`, `/${rest.split('/').pop()}.html`);
  } else tries.push(p === '/' ? '/index.html' : p + '.html');
  for (const t of tries) {
    const rel = path.join(base, t);
    if (io.isFile(rel)) return rel;
  }
  return null;
}

const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&rarr;': '→', '&middot;': '·', '&hellip;': '…', '&rsquo;': '’', '&lsquo;': '‘', '&ndash;': '–', '&mdash;': '—', '&pound;': '£' };
function tidy(s) {
  let t = String(s || '').replace(/\$\{[^}]*\}/g, ' ').replace(/<[^>]*>/g, ' ').replace(/&[a-z#0-9]+;/gi, (e) => (e in ENT ? ENT[e] : ' ')).replace(/\\n|\\'/g, ' ').replace(/\s+/g, ' ').trim();
  t = t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}?)]+$/gu, '').trim();
  return t;
}
const keep = (t) => t.length >= 2 && t.length <= 90 && /\p{L}{2}/u.test(t) && !/[{}<>=;]|\+\s|function|=>|^\w+\.\w+\(|^(true|false|null|undefined)$|['"`]\s*[:?)(,+]|[:?(,+]\s*['"`]/i.test(t);

/**
 * The words a person sees on a page, from its source: title, headings, tab and field labels, buttons,
 * table headings, placeholders. Sorted and de-duplicated. Text built from data at run time is not in
 * the source, so it is (rightly) not part of the signature.
 */
function signature(html) {
  const src = String(html || '').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const out = new Set();
  const grab = (re, group = 1) => { let m; while ((m = re.exec(src))) { const t = tidy(m[group]); if (keep(t)) out.add(t); } };
  grab(/<title[^>]*>([\s\S]{1,200}?)<\/title>/gi);
  grab(/<(h[1-4]|label|button|th|summary|legend|option)\b[^>]*>([\s\S]{1,200}?)<\/\1>/gi, 2);
  grab(/\b(?:placeholder|aria-label)=["']([^"']{2,90})["']/gi);
  grab(/<a\b[^>]*\b(?:role=["']tab["']|class=["'][^"']*\b(?:tab|btn)\b[^"']*["'])[^>]*>([\s\S]{1,120}?)<\/a>/gi);
  // pages that build their screen in script: { text: '…' }, label: '…', "label": "…", h('button', …, 'Save')
  grab(/\b(?:text|label|title|placeholder)\s*:\s*'((?:[^'\\\n]|\\.){2,90})'/g);
  grab(/"(?:label|title|placeholder)"\s*:\s*"((?:[^"\\\n]|\\.){2,90})"/g);
  grab(/\bh\(\s*'(?:h[1-4]|button|th|label|legend|summary)'\s*,\s*(?:null|\{[^}]{0,200}\})\s*,\s*'((?:[^'\\\n]|\\.){2,90})'/g);
  return [...out].sort((a, b) => a.localeCompare(b));
}
const hashOf = (items) => crypto.createHash('sha1').update(items.join('\n')).digest('hex').slice(0, 16);

/** The tab list of a merged page (window.WREN_MERGE = {...}), or null. */
function mergeCard(html) {
  const m = /window\.WREN_MERGE\s*=\s*(\{[\s\S]*?\n\s*\});?\s*<\/script>/.exec(String(html || ''));
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch (_) { return null; }
}
/** [{ label: 'Funding → Funding claims', src }] for every framed page; `focus` (a tab or view name) narrows it. */
function framed(card, focus) {
  const all = [];
  for (const tab of (card && card.tabs) || []) {
    if (tab.src) all.push({ tab: tab.label, view: null, label: tab.label, src: tab.src });
    for (const v of tab.views || []) if (v.src) all.push({ tab: tab.label, view: v.label, label: `${tab.label} → ${v.label}`, src: v.src });
  }
  // the last name wins: "Funding → Funding claims" is the view "Funding claims"; failing that, the tab it names
  const want = (focus || []).map((s) => String(s).toLowerCase());
  for (let i = want.length - 1; i >= 0; i--) {
    const byView = all.filter((x) => x.view && x.view.toLowerCase() === want[i]);
    if (byView.length) return byView;
    const byTab = all.filter((x) => String(x.tab).toLowerCase() === want[i]);
    if (byTab.length) return byTab;
  }
  return all;
}

/**
 * What one page a guide describes looks like today.
 *   ref = { url, portal?, label? }   label like "Money → Funding → Funding claims" narrows a merged page to that tab
 * Returns { url, file, hash, items, parts: [{ label, file }] } or { url, file: null } when no source file is found.
 */
function pageNow(root, ref) {
  const io = ioOf(root);
  root = io;
  const portal = ref.portal || portalOf(ref.url);
  const file = resolveFile(root, portal, ref.url);
  if (!file) return { url: ref.url, file: null };
  const html = io.read(file);
  const items = new Set(signature(html)), parts = [];
  const card = mergeCard(html);
  if (card) {
    const focus = ref.label ? String(ref.label).split('→').map((s) => s.trim()).filter(Boolean).slice(1) : [];
    for (const f of framed(card, focus)) {
      const sub = resolveFile(root, portal, f.src) || resolveFile(root, portalOf(f.src), f.src);
      if (!sub || sub === file) continue;
      parts.push({ label: f.label, file: sub });
      for (const t of signature(io.read(sub))) items.add(t);
    }
  }
  const list = [...items].sort((a, b) => a.localeCompare(b));
  return { url: ref.url, file, hash: hashOf(list), items: list, parts };
}

/** What changed between the words a guide was written against and the words on the page now. */
function diff(then, now) {
  const a = new Set((then && then.items) || []), b = new Set((now && now.items) || []);
  return { added: [...b].filter((x) => !a.has(x)), removed: [...a].filter((x) => !b.has(x)) };
}

/** Every source file a set of page refs depends on (for "which guides does this deploy touch?"). */
function filesOf(root, refs) {
  const out = new Set();
  for (const r of refs) { const n = pageNow(root, r); if (n.file) { out.add(n.file); for (const p of n.parts) out.add(p.file); } }
  return [...out];
}

module.exports = { BASES, fsIo, gitIo, portalOf, resolveFile, signature, hashOf, mergeCard, framed, pageNow, diff, filesOf };
