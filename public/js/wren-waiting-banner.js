(function () {
  'use strict';
  if (window.__wrenWaitingBanner) return; window.__wrenWaitingBanner = true;
  var LINK = '/roost/admissions.html#tab=waiting/manage';

  function mount() {
    if (document.getElementById('wren-waiting-banner')) return;
    var host = document.getElementById('wren-content') || document.body;
    if (!host) return;
    var b = document.createElement('div');
    b.id = 'wren-waiting-banner';
    b.setAttribute('role', 'note');
    b.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin:0 0 12px;' +
      'padding:10px 14px;border-radius:12px;border:1px solid var(--c-warn);' +
      'background:var(--c-warn-soft);color:var(--c-text);font-size:.85rem;line-height:1.4';
    b.innerHTML = '<span aria-hidden="true">🕰️</span>' +
      '<span><b>This is an older page.</b> The waiting list is in ' +
      '<b>Admissions → Waiting list</b> (<span data-wl-n>…</span>).</span>' +
      '<a href="' + LINK + '" target="_top" style="margin-left:auto;font-weight:700;color:var(--c-text);' +
      'text-decoration:underline;min-height:32px;display:inline-flex;align-items:center">Open the waiting list →</a>';
    host.insertBefore(b, host.firstChild);
    fill(b, 0);
  }

  function fill(b, tries) {
    var n = b.querySelector('[data-wl-n]');
    if (!(window.Wren && typeof window.Wren.api === 'function')) {
      if (tries < 40) return setTimeout(function () { fill(b, tries + 1); }, 150);
      n.textContent = 'see the count there'; return;
    }
    window.Wren.api('/api/admissions-engine/waiting-source').then(function (d) {
      var c = d && typeof d.count === 'number' ? d.count : null;
      n.textContent = c == null ? 'see the count there' : (c + (c === 1 ? ' family' : ' families'));
      b.setAttribute('data-count', c == null ? '' : String(c));
    }).catch(function () { n.textContent = 'see the count there'; });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
