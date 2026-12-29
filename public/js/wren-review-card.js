/* wren-review-card.js — b717 (2026-12-03). "To review" as a small card, for Cockpit and the Today view.
 *   WrenReviewCard.mount(el)   draws it into el, or leaves el empty when nothing waits for this person
 *                              (or the queue is not theirs / not on this system). Roost only.
 * Data: GET /api/review-queue/summary. Calm on purpose: no red, three titles at most. */
(function () {
  'use strict';
  function css() {
    if (document.getElementById('wrc-style')) return;
    var s = document.createElement('style'); s.id = 'wrc-style';
    s.textContent = '.wrc{background:var(--c-surface);border:1px solid var(--c-border);border-radius:12px;padding:12px 14px;margin:0 0 14px;color:var(--c-text)}'
      + '.wrc h2{margin:0 0 4px;font-size:15px}.wrc p{margin:0 0 6px;font-size:13px;color:var(--c-muted)}.wrc ul{list-style:none;margin:0;padding:0}'
      + '.wrc li a{display:flex;gap:8px;align-items:center;min-height:40px;color:var(--c-text);text-decoration:none;font-size:14px;border-top:1px solid var(--c-border);overflow-wrap:anywhere}'
      + '.wrc li a span{margin-left:auto;color:var(--c-muted);font-size:12px;white-space:nowrap}.wrc .wrc-all{display:inline-flex;align-items:center;min-height:40px;color:var(--c-blue);font-weight:700;font-size:13.5px;text-decoration:none}';
    document.head.appendChild(s);
  }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; }
  function mount(into) {
    if (!into || !window.Wren || typeof Wren.api !== 'function') return Promise.resolve();
    return Wren.api('/api/review-queue/summary').then(function (d) {
      into.textContent = '';
      if (!d || !d.count) return;
      css();
      var c = el('section', 'wrc'); c.setAttribute('aria-label', 'To review');
      c.appendChild(el('h2', '', 'To review'));
      c.appendChild(el('p', '', (d.count === 1 ? 'One thing is waiting for your yes.' : d.count + ' things are waiting for your yes.') + (d.next_goes_out ? ' The next is due ' + d.next_goes_out + '.' : '')));
      var ul = el('ul');
      (d.first || []).forEach(function (i) {
        var li = el('li'), a = el('a', '', i.title); a.href = i.url;
        if (i.goes_out_when) a.appendChild(el('span', '', i.goes_out_when));
        li.appendChild(a); ul.appendChild(li);
      });
      c.appendChild(ul);
      var all = el('a', 'wrc-all', 'Open the review queue →'); all.href = '/to-review.html'; c.appendChild(all);
      into.appendChild(c);
    }).catch(function () { into.textContent = ''; });
  }
  window.WrenReviewCard = { mount: mount };
})();
