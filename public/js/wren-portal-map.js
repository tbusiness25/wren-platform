/* wren-portal-map.js — b684 (2026-12-01): "what pages exist" for the person in front of the screen,
 * and a search over it that knows everyday words.
 *
 * ONE source: src/content/portal-map/<portal>.json, filtered on the server by the menu's own role rules
 * (src/lib/portal-map.js). This file fetches that answer once per page load and ranks it:
 *
 *   WrenPortalMap.load()            -> Promise<{ portal, name, layout_url, groups, pages, changes }>
 *   WrenPortalMap.search(q, limit)  -> Promise<[{ page, score, why }]>   best first
 *   WrenPortalMap.rank(pages, q)    -> the same, on a list you already hold (no fetch)
 *
 * The match is plain and local (no AI call): titles, everyday keywords, old page names, tab names and
 * the one-line description; whole words beat the start of a word beat the middle of one; plurals and
 * one mistyped letter are forgiven. Every word typed has to match something, so "sick child" is narrower
 * than "sick".
 *
 * Staff portals send the staff token; the parents app sends its session cookie to its own address,
 * which only ever answers with the parents' pages. Also loadable in Node (the tests rank with it).
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.WrenPortalMap = api;
}(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  function norm(s) {
    s = String(s == null ? '' : s).toLowerCase();
    try { s = s.normalize('NFKD').replace(/[̀-ͯ]/g, ''); } catch (e) {}
    return s.replace(/['’`]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  }
  // "nappies" -> "nappy", "bruises" -> "bruise", "fees" -> "fee"
  function stem(w) {
    if (w.length > 4 && /ies$/.test(w)) return w.slice(0, -3) + 'y';
    if (w.length > 4 && /(ches|shes|sses|xes)$/.test(w)) return w.slice(0, -2);
    if (w.length > 3 && /s$/.test(w) && !/ss$/.test(w)) return w.slice(0, -1);
    return w;
  }
  // one letter wrong, missing or extra (only tried on words of five letters or more)
  function near(a, b) {
    var la = a.length, lb = b.length;
    if (Math.abs(la - lb) > 1) return false;
    if (la === lb) {                                   // two neighbouring letters swapped ("brusie")
      for (var x = 0; x < la - 1; x++) {
        if (a.charCodeAt(x) !== b.charCodeAt(x)) {
          if (a.charCodeAt(x) === b.charCodeAt(x + 1) && a.charCodeAt(x + 1) === b.charCodeAt(x) && a.slice(x + 2) === b.slice(x + 2)) return true;
          break;
        }
      }
    }
    var i = 0, j = 0, edits = 0;
    while (i < la && j < lb) {
      if (a.charCodeAt(i) === b.charCodeAt(j)) { i++; j++; continue; }
      if (++edits > 1) return false;
      if (la > lb) i++; else if (lb > la) j++; else { i++; j++; }
    }
    return edits + (la - i) + (lb - j) <= 1;
  }

  // a page, prepared once: every searchable phrase with the weight a whole-word match on it earns
  function prepare(p) {
    if (p._wpm) return p._wpm;
    var fields = [];
    var add = function (text, weight, label) {
      var n = norm(text);
      if (n) fields.push({ n: n, raw: n.split(' '), words: n.split(' ').map(stem), w: weight, label: label, deep: weight >= 70 });
    };
    add(p.title, 100, '');
    // a page's own words come first in its list, the shared subject words after: earlier counts a little more
    (p.keywords || []).forEach(function (k, i) { add(k, 90 - Math.min(i, 15), k); });
    (p.aliases_of || []).forEach(function (a) { add(a && a.title, 85, a && a.title ? 'was ' + a.title : ''); });
    (p.tabs || []).forEach(function (t) { add(t, 70, t); });
    add(p.what, 40, '');
    // places: the exact tab a word means ("fire" -> Routines, Headcounts). A little above the page's own words.
    (p.places || []).forEach(function (x) {
      (x.words || []).concat(x.title).forEach(function (k) { var n0 = fields.length; add(k, 92, x.title); if (fields.length > n0) fields[n0].place = x; });
    });
    p._wpm = fields;
    return fields;
  }
  function scoreToken(fields, tok) {
    var st = stem(tok), best = 0, why = '', place = null;
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i], s = 0;
      for (var j = 0; j < f.words.length; j++) {
        var w = f.words[j], rw = f.raw[j];
        if (w === st || rw === tok) { s = Math.max(s, f.w); break; }
        // the start of a word, as typed (so "fees" does not find "feedback", and "calp" finds "calpol")
        if (rw.indexOf(tok) === 0 || (st.length >= 4 && w.indexOf(st) === 0)) s = Math.max(s, f.w * 0.8);
        // the middle of a word, or one letter out: titles, keywords and tabs only, never the description
        else if (f.deep && tok.length >= 4 && rw.indexOf(tok) > 0) s = Math.max(s, f.w * 0.5);
        else if (f.deep && st.length >= 5 && w.length >= 4 && near(w, st)) s = Math.max(s, f.w * 0.4);
      }
      if (s > best) { best = s; why = f.label; place = f.place || null; }
    }
    return { s: best, why: why, place: place };
  }
  function rank(pages, q, limit) {
    var nq = norm(q);
    if (!nq) return [];
    var toks = nq.split(' ');
    var out = [];
    for (var i = 0; i < pages.length; i++) {
      var p = pages[i], fields = prepare(p), total = 0, why = '', ok = true, place = null;
      for (var t = 0; t < toks.length; t++) {
        var r = scoreToken(fields, toks[t]);
        if (!r.s) { ok = false; break; }
        total += r.s;
        if (r.why && !why) why = r.why;
        if (r.place && !place) place = r.place;
      }
      if (!ok) continue;
      // the whole phrase, word for word, in the title or a keyword: lift it above scattered matches
      if (toks.length > 1) for (var k = 0; k < fields.length; k++) {
        if (fields[k].w >= 85 && (' ' + fields[k].n + ' ').indexOf(' ' + nq + ' ') !== -1) { total += 60; if (fields[k].place) { place = fields[k].place; why = fields[k].label; } break; }
      }
      // the very words of a place ("holiday", not "summer holidays"): a little ahead of a part match
      var snq = toks.map(stem).join(' ');
      for (var e = 0, own = 0; e < fields.length; e++) {
        if (fields[e].n !== nq && fields[e].words.join(' ') !== snq) continue;
        if (fields[e].place) { total += 6 - own; place = fields[e].place; why = fields[e].label; break; }
        if (!own && fields[e].w >= 85) { own = 5; total += own; }   // the page's own word: "sick" is Time off before it is Pay's "sick pay"
      }
      // place: { title, url } when the words mean one tab of the page; open that, not the page's first tab
      out.push({ page: p, score: Math.round(total), why: why, place: place });
    }
    out.sort(function (a, b) { return b.score - a.score || a.page.title.length - b.page.title.length || a.page.title.localeCompare(b.page.title); });
    return limit ? out.slice(0, limit) : out;
  }

  // ── fetch, once per page load ──────────────────────────────────────────────
  var _p = null;
  function isParents() {
    try { return /^\/welcome(\/|$)/.test(location.pathname); } catch (e) { return false; }
  }
  function load() {
    if (_p) return _p;
    var parents = isParents();
    var url = parents ? '/welcome/layout/api/map' : '/api/portal-map';
    var opts = { credentials: 'same-origin', headers: { Accept: 'application/json' } };
    if (!parents) {
      var tok = '';
      try { tok = sessionStorage.getItem('wrenToken') || localStorage.getItem('wrenToken') || ''; } catch (e) {}
      if (tok) opts.headers.Authorization = 'Bearer ' + tok;
      // weeklybugs-1205 (manual:111): Nest's device gate refuses /api/portal-map without the tablet's
      // device token, so on every enrolled tablet this fetch was a 403 and the everyday-word search was dead.
      var dev = '';
      try { dev = localStorage.getItem('wrenDevice') || ''; } catch (e) {}
      if (dev) opts.headers['X-Wren-Device'] = dev;
    }
    _p = fetch(url, opts).then(function (r) {
      if (!r.ok) throw new Error('portal map ' + r.status);
      return r.json();
    }).then(function (m) {
      m.pages = Array.isArray(m.pages) ? m.pages : [];
      m.groups = Array.isArray(m.groups) ? m.groups : [];
      m.changes = Array.isArray(m.changes) ? m.changes : [];
      return m;
    });
    _p.catch(function () { _p = null; });      // a failed fetch may be tried again
    return _p;
  }
  function search(q, limit) {
    return load().then(function (m) { return rank(m.pages, q, limit); });
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  // only ever link to a page on this site
  function safeUrl(u) { u = String(u || ''); return /^\/(?!\/)/.test(u) ? u : '#'; }

  return { load: load, search: search, rank: rank, norm: norm, esc: esc, safeUrl: safeUrl };
}));
