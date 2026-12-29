'use strict';
// portal-map.js — b684 (2026-12-01). ONE source for "what pages exist" on each portal.
//
// src/content/portal-map/{roost,nest,seed,parents}.json lists every page a person can open on that
// portal: title, URL, group, who may see it, a one-line "what it's for", the everyday words people
// use for it (keywords), and the old pages that now live there (aliases_of + changed_on).
// More -> Layout and the keyword search on every portal read it through this module, and nothing
// else: the browser never receives a page this person's menu would not show them.
//
// The "who may see it" rules are the SAME ones each menu applies today, read here on the server:
//   Roost    roles 'manager' (the shell's manager tier) or a named role list (owner always),
//            a capability, the Fledge switch, and the nav_layout show/hide rows (edition 'admin')
//   Nest     the More page's rule: managers see every tile; otherwise role list + capability
//            ('a|b' = either), nav_layout edition 'ladn-more'
//   Seed     the item's role list (exact), the away-assistant allow-list, nav_layout edition 'hr'
//   Parents  the five switches the More sheet asks about, and enquiry mode's allow-list
// A rule this module cannot evaluate fails CLOSED (the page is left out).
const fs = require('fs');
const path = require('path');
const http = require('http');

const DIR = path.join(__dirname, '..', 'content', 'portal-map');
const PORTALS = ['roost', 'nest', 'seed', 'parents'];
// req._portal -> map name
const BY_PORTAL = { admin: 'roost', learning: 'nest', ey: 'nest', ladn: 'nest', hr: 'seed', parents: 'parents' };
const NAV_EDITION = { roost: 'admin', nest: 'ladn-more', seed: 'hr' };
// wren-shell-v2.js: isMgr
const ROOST_MANAGER_TIER = ['manager', 'deputy_manager', 'admin', 'headteacher', 'business_manager'];

const _cache = new Map();   // name -> { mtimeMs, map }
function load(name) {
  if (!PORTALS.includes(name)) throw new Error('unknown portal map: ' + name);
  const file = path.join(DIR, name + '.json');
  const st = fs.statSync(file);
  const hit = _cache.get(name);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.map;
  const map = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(map.pages) || !Array.isArray(map.groups)) throw new Error('portal map ' + name + ': pages and groups are required');
  _cache.set(name, { mtimeMs: st.mtimeMs, map });
  return map;
}

const normRole = r => String(r || '').toLowerCase().replace(/-/g, '_');
const roleList = v => (Array.isArray(v) ? v : String(v || '').split(',')).map(x => normRole(x.trim())).filter(Boolean);

// A GET to this same server as this same person, for the gates that live inside other routers
// (the parents' switches, the away-assistant allow-list). Loopback only; the caller's own sign-in
// headers are passed through so the answer is exactly the one their menu gets. Never throws.
function selfGet(req, urlPath, timeoutMs = 4000) {
  return new Promise(resolve => {
    try {
      const headers = {};
      for (const k of ['host', 'cookie', 'authorization', 'x-wren-token', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-for', 'user-agent']) {
        if (req.headers[k]) headers[k] = req.headers[k];
      }
      headers.accept = 'application/json';
      const r = http.request({ host: '127.0.0.1', port: req.socket.localPort, path: urlPath, method: 'GET', headers, timeout: timeoutMs }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', c => { if (body.length < 65536) body += c; });
        res.on('end', () => { let json = null; try { json = JSON.parse(body); } catch (_) {} resolve({ status: res.statusCode, json }); });
      });
      r.on('timeout', () => { r.destroy(); resolve({ status: 0, json: null }); });
      r.on('error', () => resolve({ status: 0, json: null }));
      r.end();
    } catch (_) { resolve({ status: 0, json: null }); }
  });
}

// nav_layout rows for this person: the same three layers GET /api/nav-layout/resolved folds
// ('*', the role row, then 'staff-<id>'), reduced to the set of hidden keys.
async function hiddenNavKeys(db, edition, user) {
  try {
    const { navRoleKey } = require('../routes/nav-layout');
    let roleKey = navRoleKey(user && user.role);
    try { if (require('./capabilities').isOwnerRole(user)) roleKey = 'manager'; } catch (_) {}
    const personKey = user && Number.isInteger(Number(user.id)) ? `staff-${Number(user.id)}` : null;
    const { rows } = await db.query(
      `SELECT role, section_id, hidden FROM nav_layout WHERE edition = $1 AND role IN ($2, '*', $3)`,
      [edition, roleKey || '*', personKey || '*']);
    const eff = {};
    rows.filter(r => r.role === '*').forEach(r => { eff[r.section_id] = r.hidden; });
    rows.filter(r => r.role !== '*' && r.role !== personKey).forEach(r => { eff[r.section_id] = r.hidden; });
    rows.filter(r => r.role === personKey).forEach(r => { eff[r.section_id] = r.hidden; });
    return new Set(Object.keys(eff).filter(k => eff[k] === true));
  } catch (_) { return new Set(); }
}

// ── who may see what ─────────────────────────────────────────────────────────
async function staffPages(name, req, db) {
  const map = load(name);
  const user = req.user || {};
  const role = normRole(user.role);
  const caps = require('./capabilities'), cook = require('./cook-on-seed');
  const owner = caps.isOwnerRole(user);
  const capCache = new Map();
  const holds = async key => {
    if (!capCache.has(key)) capCache.set(key, caps.hasCapability(user, key).catch(() => false));
    return capCache.get(key);
  };
  const anyCap = async spec => { for (const k of String(spec).split('|')) if (await holds(k.trim())) return true; return false; };
  let fledge = null;
  const fledgeOn = async () => {
    if (fledge === null) { try { fledge = await require('./fledge-switch').isFledgeEnabled(db); } catch (_) { fledge = false; } }
    return fledge;
  };
  let resLinks = null;
  const resourceLinksOn = async () => {
    if (resLinks === null) { try { resLinks = await require('./wren-resources').isResourceLinksEnabled(db); } catch (_) { resLinks = false; } }
    return resLinks;
  };
  const gates = new Map();
  const yes = async p => { const r = await selfGet(req, p); return r.status === 200 && !!(r.json && r.json.access); };   // /access routes answer 200 either way (lib/yes-no.js)
  const gateOpen = async gate => {
    if (!gates.has(gate)) {
      gates.set(gate, (async () => {
        if (gate === 'away-api') return yes('/api/away-assistant/access');
        if (gate === 'handover-api') return yes('/api/handover/access');   // b699: two named people
        if (gate === 'review-api') return yes('/api/review-queue/access');   // b717: the owner and the office manager
        if (gate === 'needs-you-api') return yes('/api/needs-you/access');   // b791: managers, only while the switch is on
        if (gate === 'writing-style-api') return yes('/api/writing-style/access');   // b709: the owner only
        if (gate === 'hide-names-api') return yes('/api/hide-names/access');   // 26 Dec 2026: the owner, then managers if he opens it
        if (gate === 'no-hide-names') return !(await gateOpen('hide-names-api'));   // the older page, for those who cannot open the new one
        if (gate === 'my-hr-api') { const r = await selfGet(req, '/api/leave/switch'); return r.status === 200 && !!r.json && r.json.my_hr === true; }   // rc8: b711's off switch
        if (gate === 'infection-api') { const r = await selfGet(req, '/api/infection/access'); return r.status === 200 && !!r.json && r.json.enabled === true; }   // b719: the module switch
        if (gate === 'ask-history-api') return yes('/api/ask-history/access');   // b707: two named people
        return false;                                  // an unknown gate stays shut
      })());
    }
    return gates.get(gate);
  };
  const nestManager = owner || role === 'manager' || role === 'admin';
  const hidden = await hiddenNavKeys(db, NAV_EDITION[name], user);

  const out = [];
  for (const p of map.pages) {
    let ok = true;
    if (p.flag === 'fledge' && !(await fledgeOn())) ok = false;
    else if (p.flag === 'wren-resources' && !(await resourceLinksOn())) ok = false;
    else if (p.flag && p.flag !== 'fledge' && p.flag !== 'wren-resources') ok = false;   // an unknown switch stays off
    if (ok && name === 'roost') {
      if (p.roles === 'manager') ok = ROOST_MANAGER_TIER.includes(role);
      else if (p.roles) ok = Number(user.id) === 1 || roleList(p.roles).includes(role);
      if (ok && p.capability) ok = await anyCap(p.capability);
    } else if (ok && name === 'nest') {
      if (!nestManager) {
        if (p.capability) ok = await anyCap(p.capability);
        if (ok && p.roles) ok = roleList(p.roles).includes(role);
      }
    } else if (ok && name === 'seed') {
      if (p.roles) ok = roleList(p.roles).includes(role);
      if (ok && p.capability) ok = await anyCap(p.capability);
    }
    if (ok && name === 'seed' && cook.isCook(user.role)) ok = cook.showsPage(p.url);   // question 26: the pages that work for a cook
    if (ok && p.gate) ok = await gateOpen(p.gate);
    if (ok) out.push(p);
  }
  // A saved layout that hides everything is treated as broken and ignored, as every menu does.
  // b685 — a merged page has a new menu key no saved row knows. It is hidden when a row hides its own
  // key, or (no row of its own) when EVERY page it replaced is hidden for this person: the same rule
  // wren-shell-v2.js applies to the sidebar (_mergedHiddenByLayout).
  const isHidden = p => {
    if (!p.nav_key) return false;
    if (hidden.has(p.nav_key)) return true;
    const was = Array.isArray(p.nav_replaces) ? p.nav_replaces : [];
    return was.length > 0 && was.every(k => hidden.has(k));
  };
  const shown = out.filter(p => !isHidden(p));
  return { map, pages: shown.length ? shown : out };
}

const PARENT_SWITCH = {
  phonics:      '/api/phonics/parent/switch',
  'next-steps': '/api/parents/next-steps/switch',
  resources:    '/api/parents/wren-resources/switch',
  signing:      '/welcome/signing/api/switch',
  appeal:       '/welcome/fundraising/api/switch/appeal',   // b689: only while an appeal is open
  shop:         '/welcome/fundraising/api/switch/shop',     // b689: only when a cause link is saved
  leaving:      '/welcome/keepsake/api/visible',
  illness:      '/welcome/illnesses/api/switch',            // b719: module on and a current child
};
async function parentPages(req, db) {
  const map = load('parents');
  // enquiry mode: only what src/lib/parent-enquiry-mode.js lets that family open. If the question
  // cannot be answered (no identity, a database error) the family gets the SHORT list: fail closed.
  let enquiry = true;
  try {
    const ident = require('./parent-identity');
    let email = ident.parentEmailOf(req);
    if (!email) { const r = await ident.resolveParentIdentity(req); if (r && r.ok) email = r.email; }
    if (email) enquiry = await require('./enquiry-access').isEnquiryModeEmail(db, email);
  } catch (_) { enquiry = true; }
  const { ALLOWED_WELCOME_FEATURES } = require('./parent-enquiry-mode');
  const enquiryAllowed = url => {
    const p = String(url).split(/[?#]/)[0];
    if (p === '/welcome') return true;
    const m = /^\/welcome\/([^/]+)/.exec(p);
    return !!(m && ALLOWED_WELCOME_FEATURES.has(m[1]));
  };
  const need = [...new Set(map.pages.map(p => p.gate).filter(Boolean))];
  const open = {};
  await Promise.all(need.map(async g => {
    const url = PARENT_SWITCH[g];
    if (!url) { open[g] = false; return; }
    const r = await selfGet(req, url);
    open[g] = r.status === 200 && !!r.json && (r.json.enabled === true || r.json.visible === true);
  }));
  // b687 (2026-12-01): a merged page (/welcome/app/<name>) is listed for an enquiry family only when one of the
  // old pages in its tabs is allowed (enquiry_urls). Planning and the baby log keep an entry of their own for
  // enquiry families only (enquiry_only): for everyone else they are tabs of Journey and Diary.
  const pages = map.pages.filter(p => (!p.gate || open[p.gate]) && (!p.enquiry_only || enquiry)
    && (!enquiry || (Array.isArray(p.enquiry_urls) ? p.enquiry_urls.some(enquiryAllowed) : enquiryAllowed(p.url))));
  return { map, pages };
}

// What the browser gets: no role lists, no gate names, no menu keys.
function publicPage(p) {
  const o = { id: p.id, title: p.title, url: p.url, group: p.group, what: p.what || '', keywords: p.keywords || [] };
  if (p.icon) o.icon = p.icon;
  if (Array.isArray(p.places) && p.places.length) o.places = p.places.map(x => ({ title: x.title, url: x.url, words: x.words || [] }));   // the exact tab a word means
  if (Array.isArray(p.tabs) && p.tabs.length) o.tabs = p.tabs;
  if (Array.isArray(p.aliases_of) && p.aliases_of.length) {
    o.aliases_of = p.aliases_of.map(a => (typeof a === 'string' ? { url: a } : { title: a.title || '', url: a.url || '' }));
    if (p.changed_on) o.changed_on = p.changed_on;
  }
  return o;
}
// "Recently changed": every old page that now lives inside a page this person can open.
function changesOf(pages) {
  const out = [];
  for (const p of pages) {
    if (!Array.isArray(p.aliases_of) || !p.aliases_of.length) continue;
    for (const a of p.aliases_of) {
      const old = typeof a === 'string' ? { url: a } : a;
      out.push({ was: old.title || old.url || '', was_url: old.url || '', now: p.title, url: p.url, changed_on: old.changed_on || p.changed_on || null });
    }
  }
  out.sort((a, b) => String(b.changed_on || '').localeCompare(String(a.changed_on || '')) || a.was.localeCompare(b.was));
  return out;
}
function respond(name, map, pages) {
  const used = new Set(pages.map(p => p.group));
  return {
    portal: name, name: map.name, layout_url: map.layout_url || null,
    groups: map.groups.filter(g => used.has(g.key)).map(g => ({ key: g.key, label: g.label, blurb: g.blurb || '', icon: g.icon || '' })),
    pages: pages.map(publicPage),
    changes: changesOf(pages),
  };
}

module.exports = { PORTALS, BY_PORTAL, load, staffPages, parentPages, respond, publicPage, changesOf, selfGet, DIR };
