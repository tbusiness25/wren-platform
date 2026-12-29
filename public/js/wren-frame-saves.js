/* wren-frame-saves.js (28 Dec 2026) — saving a file from a page that sits in a frame, on an iPhone or iPad.
 *
 * Many Roost, Nest and Seed pages open inside a frame, make a file (a list for Excel, a PDF) and save it with a hidden link:
 * a.download = 'name'; a.href = 'blob:…'; a.click(). Safari does nothing there and says nothing, because our security rule lets a
 * frame show no made-up (blob: or data:) address. Rather than loosen that rule, the outer page is asked to save the file.
 * wren-core.js and wren-shell-v2.js load this; a page needs nothing else. Outside a frame it does nothing at all.
 */
(function () {
  'use strict';
  if (window.__wrenFrameSaves || window.self === window.top) return;
  var outer; try { outer = window.top.document; if (!outer.body) return; } catch (e) { return; }   // framed by another site: leave it alone
  window.__wrenFrameSaves = true;

  var ours = function (a) { return a && a.hasAttribute('download') && /^(blob|data):/i.test(a.href || ''); };
  function save(a) {
    var b = outer.createElement('a');
    b.href = a.href; b.download = a.getAttribute('download') || ''; b.rel = 'noopener'; b.style.display = 'none';
    outer.body.appendChild(b); b.click(); b.remove();
  }

  // a link made and pressed by the page's own script, whether or not it was put on the page
  var press = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { return ours(this) ? save(this) : press.apply(this, arguments); };
  // a link somebody taps
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a[download]');
    if (!ours(a) || e.defaultPrevented || !e.isTrusted) return;
    e.preventDefault(); save(a);
  });

  // Some pages let go of the file straight after pressing; the outer page may not have picked it up yet
  var letGo = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = function (u) { setTimeout(function () { letGo(u); }, 60000); };
})();
