/* b719 (2026-12-08) — illness notices in the parents app. Loaded by pwa.js on every page (never inside a merged
 * page's frame). Does nothing unless GET /welcome/illnesses/api/summary says { enabled: true }.
 *
 *   - tells pwa.js to show the "Illnesses at nursery" row in More           (event lap:illness)
 *   - a card on the home screen: "No current cases" or the current notices
 *   - a pop-up, once per notice per family: "We have one case of chickenpox at nursery"; "Seen it" is recorded
 *   - on /welcome/illnesses, draws the page (#iln-root)
 *
 * Everything shown comes from the server's notice payload, which holds a condition, a count, a date and
 * sometimes a room. There is no child in it to show. Colours: css/lap-illness.css (tokens only).
 */
(function () {
  'use strict';
  if (window.LapIllnessShell) return;
  var API = '/welcome/illnesses/api';
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var niceDate = function (ymd) { return ymd ? new Date(ymd + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }) : ''; };
  var D = null;
  function css() {
    if (document.querySelector('link[href^="/css/lap-illness.css"]')) return;
    var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '/css/lap-illness.css?v=b719'; document.head.appendChild(l);
  }
  function detail(n, full) {
    var kv = function (k, v) { return v ? '<div class="iln-k">' + esc(k) + '</div><div class="iln-v">' + esc(v) + '</div>' : ''; };
    return '<div class="iln-when">Most recent case: ' + esc(niceDate(n.latest_case_on)) + '</div>' +
      kv('What to look for', n.what_to_look_for) + kv('When to keep your child at home', n.exclusion) +
      kv('If you are pregnant', n.pregnancy) + (full ? kv('If someone at home has a weakened immune system', n.immunosuppressed) : '') +
      (n.link ? '<div class="iln-v" style="margin-top:10px"><a href="' + esc(n.link) + '" target="_blank" rel="noopener">UK Health Security Agency guidance (GOV.UK)</a></div>' : '');
  }

  // ── the pop-up ────────────────────────────────────────────────────────────────────────────────
  function popup(queue) {
    var n = queue.shift(); if (!n || document.querySelector('.lap-ill-pop')) return;
    var w = document.createElement('div'); w.className = 'lap-ill-pop'; w.setAttribute('role', 'dialog'); w.setAttribute('aria-modal', 'true'); w.setAttribute('aria-labelledby', 'lap-ill-h');
    w.innerHTML = '<div class="lap-ill-card"><h2 id="lap-ill-h" tabindex="-1">' + esc(n.headline) + '</h2>' + detail(n, false) +
      '<p style="margin-top:12px">We never say who it is. If your child becomes unwell, tell us on “Report an absence”.</p>' +
      '<button type="button" class="lap-ill-btn" data-seen>Seen it</button><a class="lap-ill-more" href="/welcome/illnesses">Illnesses at nursery</a></div>';
    document.body.appendChild(w);
    try { w.querySelector('h2').focus(); } catch (e) {}
    post('/seen', { id: n.id, acknowledge: false });
    var done = function () {
      post('/seen', { id: n.id, acknowledge: true });
      w.remove();
      if (queue.length) popup(queue);
    };
    w.querySelector('[data-seen]').addEventListener('click', done);
    w.querySelector('.lap-ill-more').addEventListener('click', function () { post('/seen', { id: n.id, acknowledge: true }); });
    w.addEventListener('keydown', function (e) { if (e.key === 'Escape') done(); });
  }
  function post(path, body) {
    try { return fetch(API + path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true }).catch(function () {}); } catch (e) {}
  }

  // ── the home card ─────────────────────────────────────────────────────────────────────────────
  function homeCard() {
    if (location.pathname.replace(/\/+$/, '') !== '/welcome' || document.getElementById('lap-ill-home')) return;
    var anchor = document.getElementById('kp-card') || document.getElementById('today');
    if (!anchor || !anchor.parentNode) return;
    var a = document.createElement('a'); a.id = 'lap-ill-home'; a.className = 'lap-ill-home'; a.href = '/welcome/illnesses';
    var cur = D.current || [];
    a.innerHTML = '<span class="lap-ill-home-i" aria-hidden="true">🤒</span><span><span class="lap-ill-home-t">Illnesses at nursery</span><br><span class="lap-ill-home-s">' +
      (cur.length ? esc(cur.map(function (n) { return n.headline.replace(/^We have /, ''); }).join(' · ')) : 'No current cases. When to keep your child at home') + '</span></span>';
    anchor.parentNode.insertBefore(a, anchor);
  }

  // ── the page ──────────────────────────────────────────────────────────────────────────────────
  function page() {
    var root = document.getElementById('iln-root'); if (!root) return;
    if (!D || !D.enabled) { root.innerHTML = '<div class="iln-card"><p class="iln-v">This page is not available for your sign-in. If you think it should be, please ask the office.</p></div>'; return; }
    var h = '';
    if (!(D.current || []).length) {
      h += '<div class="iln-card iln-none"><span class="iln-none-i" aria-hidden="true">✓</span><div><h2>No current cases</h2><div class="iln-v">We will tell you here, and with a pop-up, if that changes. We never say who it is.</div></div></div>';
    } else {
      h += D.current.map(function (n) { return '<div class="iln-card" data-notice="' + n.id + '"><h2>' + esc(n.headline) + '</h2>' + detail(n, true) + '</div>'; }).join('');
      h += '<p class="iln-foot">We never say who it is. If your child becomes unwell, tell us on <a href="/welcome/absence">Report an absence</a>.</p>';
    }
    if ((D.recent || []).length) {
      h += '<div class="iln-sec">In the last 30 days</div>' + D.recent.map(function (n) {
        return '<div class="iln-card"><div class="iln-v"><strong>' + esc(n.condition_name) + '</strong>: ' + esc(n.count === 1 ? 'one case' : n.count + ' cases') + ', most recent ' + esc(niceDate(n.latest_case_on)) + '. No current cases.</div></div>';
      }).join('');
    }
    h += '<div class="iln-sec" id="keep-at-home">When to keep your child at home</div>' +
      '<input type="search" class="iln-search" id="iln-q" placeholder="Search: try “rash” or “sick”" aria-label="Search the list" autocomplete="off">' +
      '<div id="iln-list"></div>' +
      '<p class="iln-foot">This list follows the UK Health Security Agency’s guidance for nurseries and schools' + (D.source && D.source.checked_on ? ', last checked on ' + esc(niceDate(D.source.checked_on)) : '') +
      '. Where our own rule is stricter it says “our rule”. <a href="' + esc((D.source || {}).url || '#') + '" target="_blank" rel="noopener">Read the guidance on GOV.UK</a>. A child who is unwell or has a temperature should stay at home whatever the illness.</p>';
    root.innerHTML = h;
    var draw = function () {
      var q = (document.getElementById('iln-q').value || '').trim().toLowerCase();
      var rows = (D.list || []).filter(function (c) { return !q || (c.name + ' ' + (c.what_to_look_for || '') + ' ' + c.rule + ' ' + c.category).toLowerCase().indexOf(q) !== -1 || (q === 'sick' && c.category === 'gastro') || (/^d ?(&|and) ?v$/.test(q) && c.category === 'gastro'); });
      document.getElementById('iln-list').innerHTML = rows.length ? rows.map(function (c) {
        return '<details class="iln-row"><summary><span class="iln-row-t">' + esc(c.name) + (c.own_rule ? '<span class="iln-own">our rule</span>' : '') + '</span><span class="iln-row-r">' + esc(c.rule) + '</span></summary><div class="iln-row-b">' +
          (c.what_to_look_for ? '<div class="iln-k">What to look for</div><div class="iln-v">' + esc(c.what_to_look_for) + '</div>' : '') +
          (c.own_rule && c.ukhsa ? '<div class="iln-k">UK Health Security Agency says</div><div class="iln-v">' + esc(c.ukhsa) + '</div>' : '') +
          (c.pregnancy ? '<div class="iln-k">If you are pregnant</div><div class="iln-v">' + esc(c.pregnancy) + '</div>' : '') +
          (c.immunosuppressed ? '<div class="iln-k">Weakened immune system</div><div class="iln-v">' + esc(c.immunosuppressed) + '</div>' : '') + '</div></details>';
      }).join('') : '<div class="iln-card"><div class="iln-v">Nothing matches that. If you are not sure, keep your child at home and ring us.</div></div>';
    };
    document.getElementById('iln-q').addEventListener('input', draw);
    draw();
    if (location.hash === '#keep-at-home') { try { document.getElementById('keep-at-home').scrollIntoView(); } catch (e) {} }
  }

  function start() {
    fetch(API + '/summary', { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      D = d;
      page();
      if (!d || !d.enabled) return;
      css();
      try { document.dispatchEvent(new CustomEvent('lap:illness', { detail: { enabled: true } })); } catch (e) {}
      homeCard();
      var onPage = location.pathname.replace(/\/+$/, '') === '/welcome/illnesses';
      if (onPage) (d.unseen || []).forEach(function (n) { post('/seen', { id: n.id, acknowledge: true }); });   // reading the page is reading the notice
      else if ((d.unseen || []).length) popup(d.unseen.slice());
    }).catch(function () { page(); });
  }
  window.LapIllnessShell = { refresh: start };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
