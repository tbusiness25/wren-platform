/* wren-trail.js (24 Dec 2026) — what a bug report needs and nobody can remember.
 *
 * 68 of the 102 reports staff ever sent say they came from "More", because that is where the report button is: the
 * screen that was actually wrong was lost, and none of them carried an error, because the recorder in
 * wren-feedback.js starts again on every page. "Cannot reproduce" was usually this.
 *
 * Keeps, in THIS TAB only (sessionStorage), the last screens opened, the last requests Wren refused or failed, and
 * the last script errors. Nothing is sent anywhere until somebody presses Send on a report, and then only what
 * context() returns: addresses with numbers and values taken out, a method, a status and a short error code.
 * Never a name, never what was typed, never an answer's text. Starts again when a different person signs in.
 * Loaded by wren-app-shell.js (Nest, Seed), wren-shell-v2.js (Roost) and pwa.js (parents). Runs inside tabbed
 * pages' frames too (same tab, same store), so a report from a merged page still names the tab's own page. */
(function () {
  'use strict';
  if (window.WrenTrail) return;
  var KEY = 'wrenTrail', MAX_P = 12, MAX_F = 12, MAX_E = 8;
  var framed = window.self !== window.top;
  function who() { try { return String((JSON.parse(sessionStorage.getItem('wrenUser') || '{}') || {}).id || ''); } catch (e) { return ''; } }
  function read() {
    var d = null; try { d = JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch (e) {}
    var u = who();
    if (!d || (d.u && u && d.u !== u)) d = { u: u, p: [], f: [], e: [] };
    if (!d.u) d.u = u;
    return d;
  }
  function write(d) { try { sessionStorage.setItem(KEY, JSON.stringify(d)); } catch (e) {} }
  function clean(path) {   // which page or address, never which child or what was searched for
    path = String(path || '');
    var hash = /#(tab=[\w/-]{1,40}|[a-z][\w-]{0,30})$/i.exec(path);
    return path.split(/[?#]/)[0].replace(/\/\d+(?=\/|$|\.)/g, '/:id').replace(/\/[0-9a-f-]{12,}(?=\/|$|\.)/gi, '/:id').slice(0, 160) + (hash ? '#' + hash[1] : '');
  }
  function here() { return location.pathname + location.search + location.hash; }
  function visit() {
    if (/^\/(login|totp)/.test(location.pathname)) return;
    var d = read(), h = here(), last = null;
    for (var i = d.p.length - 1; i >= 0; i--) if (!!d.p[i].fr === framed) { last = d.p[i]; break; }
    if (last && last.h.split('#')[0] === h.split('#')[0]) { last.h = h; last.at = Date.now(); } else d.p.push(framed ? { h: h, at: Date.now(), fr: 1 } : { h: h, at: Date.now() });
    while (d.p.length > MAX_P) d.p.shift();
    write(d);
  }
  function failed(method, url, status, code) {
    var u; try { u = new URL(url, location.href); } catch (e) { return; }
    if (u.origin !== location.origin || status === 401) return;
    var d = read(), row = { m: String(method || 'GET').toUpperCase().slice(0, 7), p: clean(u.pathname), s: status, on: clean(location.pathname), at: Date.now() };
    if (/^[a-z][a-z0-9_]{2,40}$/.test(String(code || ''))) row.c = code;   // a code like device_required, never a sentence
    var l = d.f[d.f.length - 1];
    if (l && l.m === row.m && l.p === row.p && l.s === row.s) { l.n = (l.n || 1) + 1; l.at = row.at; } else d.f.push(row);
    while (d.f.length > MAX_F) d.f.shift();
    write(d);
  }
  function error(msg) {
    msg = String(msg || 'error').slice(0, 160); var d = read(), l = d.e[d.e.length - 1];
    if (l && l.t === msg) { l.n = (l.n || 1) + 1; l.at = Date.now(); } else d.e.push({ t: msg, on: clean(location.pathname), at: Date.now() });
    while (d.e.length > MAX_E) d.e.shift();
    write(d);
  }

  try {
    var real = window.fetch;
    if (real) window.fetch = function (input, init) {
      var m = (init && init.method) || (input && input.method) || 'GET', u = typeof input === 'string' ? input : (input && input.url) || String(input);
      return real.apply(this, arguments).then(function (r) {
        try {
          if (r.status >= 400) {
            if (/json/.test(r.headers.get('content-type') || '')) r.clone().json().then(function (j) { failed(m, u, r.status, j && j.error); }, function () { failed(m, u, r.status); });
            else failed(m, u, r.status);
          }
        } catch (e) {}
        return r;
      }, function (e) { try { if (!e || e.name !== 'AbortError') failed(m, u, 0); } catch (_) {} throw e; });
    };
    window.addEventListener('error', function (e) { if (e && e.message) error(e.message); });
    window.addEventListener('unhandledrejection', function (e) { var r = e && e.reason; if (r && (r instanceof Error)) error('promise: ' + r.message); });
    window.addEventListener('hashchange', visit); window.addEventListener('popstate', visit);
    ['pushState', 'replaceState'].forEach(function (k) {   // Roost moves between screens without loading a page
      var f = history[k]; history[k] = function () { var x = f.apply(this, arguments); try { visit(); } catch (e) {} return x; };
    });
    visit();
    // refusals from before this file loaded: the browser keeps the status of each request (not the method)
    var early = window.performance && performance.getEntriesByType ? performance.getEntriesByType('resource') : [];
    early.forEach(function (x) { if (x.responseStatus >= 400 && x.initiatorType === 'fetch') failed('?', x.name, x.responseStatus); });
  } catch (e) {}

  function ago(at) { return Math.max(0, Math.round((Date.now() - at) / 1000)); }
  window.WrenTrail = {
    clean: clean,
    /** The last screens (not frames), newest first: [{ href, page, secs }]. href stays in this tab. */
    screens: function () { return read().p.filter(function (x) { return !x.fr; }).reverse().map(function (x) { return { href: x.h, page: clean(x.h), secs: ago(x.at) }; }); },
    /** What a report sends. No name, no value, no free text. */
    context: function () {
      var d = read();
      return { trail: d.p.slice(-8).map(function (x) { return { page: clean(x.h), secs: ago(x.at), tab: x.fr ? 1 : undefined }; }),
        failed: d.f.map(function (x) { return { m: x.m, p: x.p, s: x.s, c: x.c, n: x.n, on: x.on, secs: ago(x.at) }; }),
        errors: d.e.map(function (x) { return { t: x.t, n: x.n, on: x.on, secs: ago(x.at) }; }),
        online: navigator.onLine !== false,
        installed: !!(window.matchMedia && matchMedia('(display-mode: standalone)').matches),
        theme: document.documentElement.getAttribute('data-theme') || document.documentElement.getAttribute('data-lap-theme') || null };
    },
  };
})();
