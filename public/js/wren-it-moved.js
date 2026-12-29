/* Wren IT (25 Dec 2026): Roost with its technical pages moved. Loaded by wren-shell-v2.js ONLY when the server says it_portal_moved is on.
 * Hides the menu rows and cards of the moved pages, leaves one "Wren IT" link in their place, and puts a line on top of a moved page that
 * somebody opens by its old address. The pages themselves stay where they were and still work: switch it off and everything is back. */
(function () {
  if (window.__wrenItMovedRan) return; window.__wrenItMovedRan = true;
  window.wrenItMoved().then(function (m) {
    if (!m) return;
    var url = /^https?:\/\//.test(m.url || '') ? m.url : '', css = [], q = function (s) { return String(s).replace(/["\\]/g, ''); };
    (m.sections || []).forEach(function (id) {
      css.push('#wren-sidebar li:has(>[data-section="' + q(id) + '"])', '#section-content .v2-gp-card[data-section="' + q(id) + '"]', '.set-tabbtn[data-tab="' + q(id) + '"]');
    });
    (m.paths || []).forEach(function (p) { css.push('#wren-sidebar li:has(>a[href="' + q(p) + '"])', '#section-content a.v2-gp-card[href="' + q(p) + '"]'); });
    var st = document.createElement('style'); st.textContent = css.map(function (s) { return s + '{display:none!important}'; }).join('\n') +
      '\n.wren-it-row a{display:flex;align-items:center;gap:.6rem;min-height:44px;padding:.35rem .9rem;color:var(--c-text);text-decoration:none;font-weight:600}.wren-it-row a:hover{background:var(--c-surface-2)}' +
      '\n.wren-it-line{margin:0 0 12px;padding:10px 14px;border:1px solid var(--c-border-strong);border-radius:10px;background:var(--c-surface-solid);color:var(--c-text)}.wren-it-line a{color:var(--c-blue);font-weight:700}';
    document.head.appendChild(st);
    function link(text) { var a = document.createElement('a'); a.textContent = text; if (url) { a.href = url; a.target = '_blank'; a.rel = 'noopener'; } a.setAttribute('data-wren-it', '1'); return a; }
    function draw() {
      var list = document.querySelector('#wren-sidebar .v2-section-list');
      if (list && !document.querySelector('#wren-sidebar .wren-it-row')) { var li = document.createElement('li'); li.className = 'wren-it-row'; li.appendChild(link('Wren IT (technical pages)')); var lists = document.querySelectorAll('#wren-sidebar .v2-section-list'); lists[lists.length - 1].appendChild(li); }
      var set = document.querySelector('a.set-tablink'); if (set && !set.parentNode.querySelector('[data-wren-it]')) { var s = link('Technical pages: Wren IT'); s.className = 'set-tablink'; set.parentNode.appendChild(s); }
    }
    draw(); var side = document.getElementById('wren-sidebar'); if (side) new MutationObserver(draw).observe(side, { childList: true, subtree: true });
    var top = true; try { top = window.self === window.top; } catch (e) { top = false; }
    if (top && (m.paths || []).indexOf(location.pathname.replace(/\/+$/, '')) !== -1) {
      var line = document.createElement('p'); line.className = 'wren-it-line'; line.appendChild(document.createTextNode('This page has moved to ')); line.appendChild(link('Wren IT')); line.appendChild(document.createTextNode('. It still works here for now.'));
      var main = document.getElementById('wren-main') || document.body; main.insertBefore(line, main.firstChild);
    }
  });
})();
