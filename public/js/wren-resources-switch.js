/* Wren — the Wren Resources switch, browser side (b579, 2026-11-12)
 *
 * ONE switch: ladn.settings.wren_resources_links_enabled, read on the server by
 * src/lib/wren-resources.js and handed to staff pages as `wren_resources_links_enabled` on
 * GET /api/features/public (same map Fledge rides on — see wren-fledge.js). This file is the
 * only browser code on the STAFF side that fetches it.
 *
 *   WrenResourcesSwitch.enabled()  → boolean now (false until the answer arrives — FAIL CLOSED)
 *   WrenResourcesSwitch.ready()    → Promise<boolean>, resolves once the server has answered
 *   document event 'wren:resources' (detail: {enabled}) fires when the answer lands
 *
 * Markup: anything carrying a `data-wren-resources` attribute is hidden unless the switch is
 * on (<html class="wren-resources-on">). Hidden, never deleted. Load this file WITHOUT defer
 * (in <head>) on a page that has such markup, so the rule is in place before anything paints —
 * same contract as wren-fledge.js.
 *
 * 1428 (25 Dec 2026): <a data-wren-resources data-wren-resources-home target="_blank" rel="noopener"> is a link to the
 * resources site itself. Its address is ladn.settings.wren_resources_base_url, filled in here once the server has
 * answered (WrenResourcesSwitch.url holds it too).
 */
(function () {
  'use strict';
  if (window.WrenResourcesSwitch) return;

  var root = document.documentElement;
  var CK = 'wrenResourcesOn';

  try {
    var st = document.createElement('style');
    st.id = 'wren-resources-css';
    st.textContent = 'html:not(.wren-resources-on) [data-wren-resources]{display:none !important}';
    (document.head || root).appendChild(st);
  } catch (_) { /* styling only */ }

  var on = false;
  try { on = sessionStorage.getItem(CK) === '1'; } catch (_) { on = false; }
  if (on) root.classList.add('wren-resources-on');

  function apply(v) {
    on = !!v;
    root.classList.toggle('wren-resources-on', on);
    try { sessionStorage.setItem(CK, on ? '1' : '0'); } catch (_) {}
    try { document.dispatchEvent(new CustomEvent('wren:resources', { detail: { enabled: on } })); } catch (_) {}
    return on;
  }

  function home(url) {
    if (!/^https?:\/\//.test(url || '')) return;
    window.WrenResourcesSwitch.url = url;
    function fill() { [].forEach.call(document.querySelectorAll('a[data-wren-resources-home]'), function (a) { a.href = url; }); }
    fill();
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fill);
  }

  var p = null;
  function ready() {
    if (p) return p;
    var token = null, device = '';
    try { token = sessionStorage.getItem('wrenToken'); } catch (_) {}
    try { device = localStorage.getItem('wrenDevice') || ''; } catch (_) {}
    if (!token) { p = Promise.resolve(apply(false)); return p; }
    var h = { Authorization: 'Bearer ' + token };
    if (device) h['X-Wren-Device'] = device;
    /* Raw fetch, not Wren.api: a 401 here must not log anybody out. */
    p = fetch('/api/features/public', { headers: h, credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (f) { home(f && f.wren_resources_url); return apply(!!(f && f.wren_resources_links_enabled === true)); })
      .catch(function () { return apply(false); });
    return p;
  }

  window.WrenResourcesSwitch = { enabled: function () { return on; }, ready: ready };
  ready();
})();
