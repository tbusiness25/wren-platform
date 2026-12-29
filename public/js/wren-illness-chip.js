/* b719 (8 Dec 2026) — Nest register: an "Off until Mon 14 Dec (illness)" chip on a child who has an open
 * infectious-illness case. Read only; inert when the illness tracker is off (the API answers 404).
 * The register redraws its cards, so the chip is put back whenever the list changes. */
(function () {
  'use strict';
  var MAP = null, D = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function day(ymd) { var p = ymd.split('-').map(Number); return D[new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay()] + ' ' + p[2] + ' ' + M[p[1] - 1]; }
  function paint() {
    if (!MAP) return;
    document.querySelectorAll('#reg-list .reg-card[data-child]').forEach(function (card) {
      var k = MAP[card.getAttribute('data-child')], have = card.querySelector('.il-chip');
      if (!k) { if (have) have.remove(); return; }
      if (have) return;
      var c = document.createElement('div'); c.className = 'il-chip';
      c.textContent = (k.until ? 'Off until ' + day(k.until) : 'Off, return date to confirm') + ' (illness)';
      c.title = k.condition || '';
      card.appendChild(c);
    });
  }
  function start() {
    var list = document.getElementById('reg-list');
    if (!list || !window.Wren || !Wren.api) return;
    Wren.api('/api/infection/off-now').then(function (rows) {
      MAP = {}; (rows || []).forEach(function (r) { MAP[String(r.child_id)] = r; });
      if (!document.querySelector('link[href^="/css/wren-illness.css"]')) { var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '/css/wren-illness.css?v=b719'; document.head.appendChild(l); }
      paint();
      new MutationObserver(function () { paint(); }).observe(list, { childList: true, subtree: false });
    }).catch(function () { /* module off: no chip */ });
  }
  document.addEventListener('wren:ready', start);
})();
