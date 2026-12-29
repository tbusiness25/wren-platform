'use strict';
/* b711 — the one line that says where holiday is booked. Fills every [data-leave-switch] element:
 *   data-leave-switch="booking"  (request forms)  the "keep booking in BrightHR until …" line, then the 14-day banner
 *   data-leave-switch="home"     (HR Home)        the 14-day banner only
 * If the answer cannot be fetched the element keeps whatever it already said. */
(function (w) {
  var done = false;
  function run() {
    var els = document.querySelectorAll('[data-leave-switch], [data-my-hr]');
    if (!els.length || !w.Wren || done) return;
    done = true;
    w.Wren.api('/api/leave/switch').then(function (s) {
      // rc8 — the My HR card on Home appears only once My HR is switched on (it is drawn hidden).
      if (s.my_hr === true) document.querySelectorAll('[data-my-hr]').forEach(function (el) { el.hidden = false; el.style.display = 'flex'; });
      els.forEach(function (el) {
        if (!el.hasAttribute('data-leave-switch')) return;   // rc8: the My HR card is handled above
        var show = el.dataset.leaveSwitch === 'home' ? s.banner : !!s.message;
        el.hidden = !show; el.style.display = show ? '' : 'none';
        if (show) el.textContent = s.message;
      });
    }).catch(function () { done = false; });
  }
  document.addEventListener('wren:ready', run);
  if (document.readyState === 'complete') run(); else w.addEventListener('load', run);
})(window);
