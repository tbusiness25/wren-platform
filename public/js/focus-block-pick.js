/* focus-block-pick.js — 26 December 2026 (task 767, N2-128).
 * The focus block used to ask for a statement by its number ("see Trackers for ids") and had no way at all to choose a resource card.
 * This is one search box over the lists that already exist: /api/observations/statements and /api/resource-cards.
 * Used by both copies of the page: editions/ladn/public/ey/focus-block.html and editions/admin/public/focus-block.html.
 *   FocusPick.statement({ framework, onPick }) → onPick({ id, area, statement_text, … })
 *   FocusPick.card({ onPick })                 → onPick({ slug, title, … })
 */
(function () {
  'use strict';
  var CSS = '.fbp{margin:auto;border:1px solid var(--c-border);background:var(--c-surface);color:var(--c-text);border-radius:14px;padding:14px;width:min(560px,calc(100vw - 24px));max-height:min(80vh,640px);box-sizing:border-box}' +
    '.fbp::backdrop{background:color-mix(in srgb,var(--c-bg) 70%,transparent)}.fbp[open]{display:flex;flex-direction:column;gap:10px}' +
    '.fbp h2{margin:0;font-size:1rem}.fbp-top{display:flex;justify-content:space-between;align-items:center;gap:8px}' +
    '.fbp input{width:100%;box-sizing:border-box;min-height:46px;border:1px solid var(--c-border);background:var(--c-bg);color:var(--c-text);border-radius:10px;padding:9px 12px;font:inherit}' +
    '.fbp button{min-height:44px;border:1px solid var(--c-border);background:var(--c-bg);color:var(--c-text);border-radius:10px;padding:8px 12px;font:inherit;cursor:pointer}' +
    '.fbp-list{overflow:auto;display:flex;flex-direction:column;gap:7px;min-height:120px}.fbp-list button{text-align:left;line-height:1.4;font-size:.88rem}' +
    '.fbp-list button:hover,.fbp-list button:focus-visible{border-color:var(--c-blue)}.fbp-list small{display:block;color:var(--c-muted);font-size:.74rem;margin-top:2px}.fbp-note{color:var(--c-muted);font-size:.82rem;margin:0}';
  var dlg, timer, run = 0, cards;

  function open(title, hint, search, onPick) {
    if (!document.getElementById('fbp-css')) { var st = document.createElement('style'); st.id = 'fbp-css'; st.textContent = CSS; document.head.appendChild(st); }
    if (dlg) dlg.remove();
    dlg = document.createElement('dialog'); dlg.className = 'fbp'; dlg.setAttribute('aria-label', title);
    var top = document.createElement('div'); top.className = 'fbp-top';
    var h = document.createElement('h2'); h.textContent = title;
    var x = document.createElement('button'); x.type = 'button'; x.textContent = 'Close'; x.addEventListener('click', function () { dlg.close(); });
    top.append(h, x);
    var q = document.createElement('input'); q.type = 'search'; q.placeholder = hint; q.setAttribute('aria-label', hint);
    var list = document.createElement('div'); list.className = 'fbp-list';
    dlg.append(top, q, list); document.body.appendChild(dlg);
    function note(t) { list.textContent = ''; var p = document.createElement('p'); p.className = 'fbp-note'; p.textContent = t; list.appendChild(p); }
    function go() {
      var mine = ++run; note('Looking…');
      Promise.resolve(search(q.value.trim())).then(function (rows) {
        if (mine !== run) return;
        if (!rows.length) { note('Nothing found. Try one plain word, like “story” or “balance”.'); return; }
        list.textContent = '';
        rows.forEach(function (r) {
          var b = document.createElement('button'); b.type = 'button'; b.textContent = r.text;
          var s = document.createElement('small'); s.textContent = r.sub; b.appendChild(s);
          b.addEventListener('click', function () { dlg.close(); onPick(r.row); }); list.appendChild(b);
        });
      }).catch(function () { if (mine === run) note('The list could not be loaded. Check the connection and try again.'); });
    }
    q.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(go, 250); });
    dlg.showModal(); q.focus(); go();
  }

  window.FocusPick = {
    statement: function (o) {
      open('Choose a statement', 'Search: a word from the statement or its area', function (q) {
        return Wren.api('/api/observations/statements?limit=40' + (o.framework ? '&framework=' + encodeURIComponent(o.framework) : '') + (q ? '&q=' + encodeURIComponent(q) : ''))
          .then(function (rows) { return rows.map(function (s) { return { row: s, text: s.statement_text, sub: [s.area, s.aspect, s.age_range].filter(Boolean).join(' · ') }; }); });
      }, o.onPick);
    },
    card: function (o) {
      open('Choose a resource card', 'Search: a name, an area or a kind of play', function (q) {
        return (cards ? Promise.resolve(cards) : Wren.api('/api/resource-cards').then(function (d) { return (cards = d.cards || d); })).then(function (all) {
          var words = q.toLowerCase().split(/\s+/).filter(Boolean);
          return all.filter(function (c) { var t = [c.title, c.strapline, (c.category || '').replace(/_/g, ' '), (c.aspects || []).join(' ')].join(' ').toLowerCase(); return words.every(function (w) { return t.indexOf(w) >= 0; }); })
            .slice(0, 60).map(function (c) { return { row: c, text: c.title, sub: c.strapline || '' }; });
        });
      }, o.onPick);
    },
  };
})();
