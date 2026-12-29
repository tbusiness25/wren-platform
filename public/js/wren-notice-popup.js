(function () {
  'use strict';
  if (window.WrenNoticePopup) return;
  window.WrenNoticePopup = true;

  var API = '/api/staff-noticeboard';
  var stopped = false, showing = null, dismissedThisSession = {};

  function token() { try { return sessionStorage.getItem('wrenToken') || localStorage.getItem('wrenToken'); } catch (e) { return null; } }
  function device() { try { return localStorage.getItem('wrenDevice') || ''; } catch (e) { return ''; } }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function api(path, method) {
    var h = { Authorization: 'Bearer ' + token() };
    if (device()) h['X-Wren-Device'] = device();
    return fetch(API + path, { method: method || 'GET', headers: h }).then(function (r) {
      if (r.status === 401 || r.status === 403) { stopped = true; throw new Error('stop'); }
      return r.json();
    });
  }

  function style() {
    if (document.getElementById('wnp-style')) return;
    var s = document.createElement('style'); s.id = 'wnp-style';
    s.textContent =
      '#wnp{position:fixed;inset:0;z-index:9990;display:flex;align-items:center;justify-content:center;padding:16px;' +
      'background:color-mix(in srgb,var(--c-bg,#fff) 30%,rgba(0,0,0,.55))}' +
      '#wnp .in{width:100%;max-width:560px;max-height:86vh;overflow:auto;background:var(--c-surface-solid,#fff);color:var(--c-text,#111);' +
      'border-radius:16px;padding:22px 22px 18px;box-shadow:0 18px 50px rgba(0,0,0,.35)}' +
      '#wnp .k{font-size:.78rem;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--c-muted,#666)}' +
      '#wnp h2{font-size:1.45rem;line-height:1.25;margin:6px 0 12px;color:var(--c-text,#111)}' +
      '#wnp .b{white-space:pre-wrap;font-size:1rem;line-height:1.55}' +
      '#wnp .row{display:flex;gap:10px;justify-content:flex-end;margin-top:18px;flex-wrap:wrap}' +
      '#wnp button{font:inherit;font-weight:700;border-radius:10px;padding:12px 18px;min-height:48px;cursor:pointer;border:2px solid var(--c-primary,#0f6b5c)}' +
      '#wnp .ok{background:var(--c-primary,#0f6b5c);color:var(--c-on-primary,#fff)}' +
      '#wnp .later{background:transparent;color:var(--c-primary,#0f6b5c)}';
    document.head.appendChild(s);
  }

  function show(p) {
    if (showing) return;
    style(); showing = p.id;
    var d = document.createElement('div'); d.id = 'wnp';
    d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-labelledby', 'wnp-h');
    d.innerHTML = '<div class="in"><div class="k">📌 Notice from the office</div><h2 id="wnp-h">' + esc(p.title) +
      '</h2><div class="b">' + esc(p.body) + '</div><div class="row">' +
      '<button type="button" class="later">Remind me later</button><button type="button" class="ok">Got it</button></div></div>';
    document.body.appendChild(d);
    var ok = d.querySelector('.ok'); ok.focus();
    ok.onclick = function () {
      ok.disabled = true;
      api('/' + p.id + '/read', 'POST').catch(function () {}).then(function () { close(); setTimeout(check, 500); });
    };
    d.querySelector('.later').onclick = function () { dismissedThisSession[p.id] = Date.now(); close(); };
  }
  function close() { var d = document.getElementById('wnp'); if (d) d.remove(); showing = null; }

  function check() {
    if (stopped || showing || !token() || document.hidden) return;
    api('').then(function (j) {
      var posts = (j && j.posts) || [];
      var now = Date.now();
      var next = posts.filter(function (p) {
        return p.pinned && !p.read && !(dismissedThisSession[p.id] && now - dismissedThisSession[p.id] < 30 * 60 * 1000);
      })[0];
      if (next) show(next);
    }).catch(function () {});
  }

  function start() { setTimeout(check, 2500); setInterval(check, 120000); document.addEventListener('visibilitychange', check); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
