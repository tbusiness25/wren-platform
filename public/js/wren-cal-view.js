/* wren-cal-view.js (26 Dec 2026, task 768) — how a calendar looks, once, for the parents' What's on, Nest and Seed:
 * today first, then what is next, then a month that can be read and tapped. It draws the items it is given (the shape
 * src/lib/calendar-layers.js sends) and decides nothing about who may see what: the server has done that.
 *
 *   WrenCalView.today(el, { items, onOpen, next })        today's things, or "Nothing on today" and the next one
 *   WrenCalView.coming(el, { items, onOpen, count })      the next few, soonest first
 *   WrenCalView.month(el, { load(from,to), onOpen })      → { reload(), clear() }
 *   WrenCalView.runs(items)                               the same thing on days in a row becomes one, with an end
 *   WrenCalView.onNewDay(fn)                              a tablet is left open overnight: draw again when the day changes
 * onOpen(item): rows become buttons. Without it a row shows its words where it is. */
(function () {
  'use strict';
  var CSS = '.wcv{--v-ink:var(--c-text,var(--text));--v-mut:var(--c-muted,var(--text-m));--v-line:var(--c-border,var(--border));--v-hi:var(--c-blue,var(--lap-ink,var(--green)));--v-lift:var(--c-surface-2,var(--cream-d));color:var(--v-ink)}' +
    '.wcv h2{font-size:1.1rem;line-height:1.3;margin:0 0 8px;color:var(--v-ink)}.wcv h3{font-size:1rem;margin:0 0 6px;color:var(--v-ink)}' +
    '.wcv p{margin:0}.wcv-mut{color:var(--v-mut);font-size:.9rem}' +
    '.wcv-it{display:block;width:100%;box-sizing:border-box;text-align:left;font:inherit;color:var(--v-ink);background:none;border:0;border-left:4px solid var(--tone);padding:6px 10px;margin:0 0 8px;border-radius:0 8px 8px 0;overflow-wrap:anywhere}' +
    '.wcv-it:last-child{margin-bottom:0}button.wcv-it{min-height:44px;cursor:pointer}button.wcv-it:hover{background:var(--v-lift)}' +
    '.wcv-it b{display:block;font-size:.95rem;line-height:1.35}.wcv-it small{display:block;color:var(--v-mut);font-size:.82rem;line-height:1.45}.wcv-it p{font-size:.88rem;margin-top:4px}.wcv-it ul{margin:4px 0 0 18px;padding:0;font-size:.86rem}' +
    '.wcv-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;margin-bottom:8px}.wcv-head h2{margin:0}' +
    '.wcv-nav{display:flex;gap:6px}.wcv-nav button,.wcv-btn{min-width:44px;min-height:44px;box-sizing:border-box;padding:0 12px;border:1px solid var(--v-line);border-radius:10px;background:var(--v-lift);color:var(--v-ink);font:inherit;font-weight:700;font-size:.9rem;cursor:pointer}' +
    '.wcv-key{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:.8rem;color:var(--v-mut);margin-bottom:8px}.wcv-dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--tone);flex:none}.wcv-key .wcv-dot{margin-right:5px}' +
    'table.wcv-grid{width:100%;border-collapse:collapse;table-layout:fixed;margin:0}.wcv-grid th{font-size:.75rem;font-weight:700;color:var(--v-mut);padding:4px 0;text-align:center;border:0;background:none;text-transform:none;letter-spacing:0}' +
    '.wcv-grid td{border:1px solid var(--v-line);padding:0;height:1px;vertical-align:top;background:none}' +
    '.wcv-d{display:flex;flex-direction:column;align-items:stretch;width:100%;height:100%;min-height:52px;box-sizing:border-box;border:0;margin:0;padding:4px;background:none;color:var(--v-ink);font:inherit;text-align:left;cursor:pointer;border-radius:0;min-width:0}' +
    '.wcv-d:hover{background:var(--v-lift)}.wcv-d:focus-visible,.wcv-it:focus-visible,.wcv-nav button:focus-visible,.wcv-btn:focus-visible{outline:3px solid var(--v-hi);outline-offset:-3px}' +
    '.wcv-n{font-size:.88rem;font-weight:700;line-height:1.35}.out .wcv-n{color:var(--v-mut);font-weight:400}.out .wcv-dots,.out .wcv-ts{opacity:.55}' +
    '.wcv-grid .shut .wcv-d{background:color-mix(in srgb,var(--c-red,var(--no)) 13%,transparent)}.wcv-grid .now .wcv-d{box-shadow:inset 0 0 0 2px var(--v-hi)}.now .wcv-n{color:var(--v-hi)}.wcv-grid .sel .wcv-d{background:var(--v-lift);box-shadow:inset 0 0 0 3px var(--v-hi)}' +
    '.wcv-dots{display:flex;flex-wrap:wrap;gap:3px;margin-top:3px}.wcv-ts{display:none}' +
    '.wcv-day{margin-top:12px;border-top:1px solid var(--v-line);padding-top:12px}' +
    '@media(min-width:700px){.wcv-d{min-height:88px;padding:5px}.wcv-dots{display:none}.wcv-ts{display:block;min-width:0}.wcv-t{display:block;font-size:.78rem;line-height:1.3;border-left:3px solid var(--tone);padding-left:5px;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.wcv-more{display:block;font-size:.76rem;color:var(--v-mut);margin-top:3px}}';
  if (!document.getElementById('wcv-css')) { var st = document.createElement('style'); st.id = 'wcv-css'; st.textContent = CSS; document.head.appendChild(st); }

  // The colour names the server sends, as each app has them (the parents' app has its own few).
  var TONE = { '--c-green': 'var(--c-green,var(--green))', '--c-ok': 'var(--c-ok,var(--ok,var(--green)))', '--c-orange': 'var(--c-orange,var(--orange))', '--c-red': 'var(--c-red,var(--no))', '--c-purple': 'var(--c-purple,var(--orange-d))', '--c-blue': 'var(--c-blue,var(--lap-ink,var(--green)))' };
  function tone(i) { return '--tone:' + (TONE[i.token] || TONE['--c-blue']); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function p2(n) { return String(n).padStart(2, '0'); }
  function ymd(d) { return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()); }   // the day on this clock, never UTC's
  function at(k) { return new Date(k + 'T12:00:00'); }
  function plus(k, n) { var d = at(k); d.setDate(d.getDate() + n); return ymd(d); }
  function say(k, o) { return at(k).toLocaleDateString('en-GB', o || { weekday: 'long', day: 'numeric', month: 'long' }); }
  function end(i) { return i.end_date || i.date; }
  function time(i) { return i.start_time ? String(i.start_time).slice(0, 5) + (i.end_time ? ' to ' + String(i.end_time).slice(0, 5) : '') : ''; }
  function when(i) { return say(i.date) + (end(i) !== i.date ? ' to ' + say(end(i)) : '') + (time(i) ? ', ' + time(i) : ''); }
  function late(i) { return i.category === 'away' ? 1 : 0; }   // under the day's events
  function order(a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : late(a) - late(b) || String(a.start_time || '').localeCompare(String(b.start_time || '')); }

  function runs(items) {
    var out = [];
    items.slice().sort(order).forEach(function (i) {
      var p = !i.start_time && !i.overlay && out.filter(function (o) { return !o.start_time && !o.overlay && o.title === i.title && o.layer === i.layer && (o.description || '') === (i.description || '') && plus(end(o), 1) === i.date; })[0];
      if (p) p.end_date = end(i); else out.push(Object.assign({}, i));
    });
    return out;
  }
  // A term runs for weeks and is not something "on" each day of them: it counts on its first and its last day.
  function on(items, k) {
    return items.filter(function (i) { return i.date <= k && k <= end(i) && (i.category !== 'term' || k === i.date || k === end(i)); }).map(function (i) {
      return i.category === 'term' && end(i) !== i.date ? Object.assign({}, i, { title: i.title + ' term: ' + (k === i.date ? 'first day' : 'last day'), date: k, end_date: k }) : i; }).sort(order);
  }
  function row(i, n, o, k) {
    var bits, inner;
    if (i.overlay) {
      inner = '<b>' + esc(i.theme ? 'Theme: ' + i.theme : 'Planned activities') + (i.room_name ? ', ' + esc(i.room_name) : '') + '</b>' + (i.activities && i.activities.length ? '<ul>' + i.activities.map(function (a) { return '<li>' + esc(a) + '</li>'; }).join('') + '</ul>' : '') +
        (i.resources && i.resources.length ? '<small>Resources: ' + esc(i.resources.join('; ')) + '</small>' : '');
      return '<div class="wcv-it" style="' + tone(i) + '">' + inner + '</div>';
    }
    bits = [k ? time(i) : when(i), k && end(i) > k ? 'until ' + say(end(i)) : '', i.location, i.room_name, i.category_label && i.category_label !== 'Event' ? i.category_label : '', i.is_published === false ? 'not published' : ''].filter(Boolean);
    inner = '<b>' + (i.icon ? esc(i.icon) + ' ' : '') + esc(i.title) + '</b>' + (bits.length ? '<small>' + bits.map(esc).join(' · ') + '</small>' : '');
    return o.onOpen ? '<button type="button" class="wcv-it" data-n="' + n + '" style="' + tone(i) + '">' + inner + '</button>' : '<div class="wcv-it" style="' + tone(i) + '">' + inner + (i.description ? '<p>' + esc(i.description).replace(/\n/g, '<br>') + '</p>' : '') + '</div>';
  }
  function rows(el, list, o, k) {
    el.insertAdjacentHTML('beforeend', list.map(function (i, n) { return row(i, n, o, k); }).join(''));
    if (o.onOpen) el.querySelectorAll('button.wcv-it').forEach(function (b) { b.addEventListener('click', function () { o.onOpen(list[+b.dataset.n]); }); });
  }
  function after(items, k) { return runs(items).filter(function (i) { return !i.overlay && i.date > k && i.category !== 'term' && i.category !== 'away'; }); }   // who is away is said on the day, not as something coming up

  function today(el, o) {
    var k = ymd(new Date()), all = runs(o.items || []), mine = on(all, k), next = after(o.items || [], k)[0];
    el.classList.add('wcv'); el.innerHTML = '<h2>Today, ' + esc(say(k)) + '</h2>';
    if (mine.length) return rows(el, mine, o, k);
    el.insertAdjacentHTML('beforeend', '<p>Nothing on today.</p>' + (o.next === false || !next ? '' : '<p class="wcv-mut">Next: ' + esc(next.title) + ', ' + esc(when(next)) + '.</p>'));
  }
  function coming(el, o) {
    var list = after(o.items || [], ymd(new Date())).slice(0, o.count || 5);
    el.classList.add('wcv'); el.innerHTML = '<h2>Coming up</h2>';
    if (!list.length) return el.insertAdjacentHTML('beforeend', '<p class="wcv-mut">Nothing else in the calendar for the next ' + esc(o.span || 'few weeks') + '.</p>');
    rows(el, list, o);
  }

  function month(el, o) {
    var now = new Date(), y = now.getFullYear(), m = now.getMonth(), sel = null, seen = {}, asked = 0;   // year and month, not a date: "31 March, back one" is not a day
    el.classList.add('wcv');
    el.innerHTML = '<div class="wcv-head"><h2 aria-live="polite"></h2><div class="wcv-nav"><button type="button" data-go="-1" aria-label="Previous month">‹</button><button type="button" data-go="0">Today</button><button type="button" data-go="1" aria-label="Next month">›</button></div></div><div class="wcv-key"></div><div class="wcv-g"></div><div class="wcv-day" hidden></div>';
    var title = el.querySelector('h2'), key = el.querySelector('.wcv-key'), grid = el.querySelector('.wcv-g'), box = el.querySelector('.wcv-day'), items = [];
    function first() { var d = new Date(y, m, 1, 12); d.setDate(1 - ((d.getDay() + 6) % 7)); return ymd(d); }
    function draw() {
      var f = first(), t = ymd(new Date()), html = '', kinds = {}, all = runs(items);
      for (var w = 0; w < 6; w++) {
        if (w && at(plus(f, w * 7)).getMonth() !== m) break;   // no row of nothing but next month
        html += '<tr>';
        for (var d = 0; d < 7; d++) {
          var k = plus(f, w * 7 + d), list = on(all, k), out = at(k).getMonth() !== m, shut = list.some(function (i) { return i.category === 'closure'; });
          var things = list.filter(function (i) { return !i.overlay; }), show = things.length ? things : list; if (!out) list.forEach(function (i) { kinds[i.category_label || 'Event'] = i; });
          html += '<td class="' + [out && 'out', k === t && 'now', k === sel && 'sel', shut && 'shut'].filter(Boolean).join(' ') + '"><button type="button" class="wcv-d" data-k="' + k + '" aria-pressed="' + (k === sel) + '"' + (k === t ? ' aria-current="date"' : '') + ' aria-label="' + esc(say(k)) + (k === t ? ', today' : '') + ', ' + (list.length ? list.length + (list.length === 1 ? ' thing' : ' things') + ' on' : 'nothing on') + (shut ? ', closed' : '') + '"><span class="wcv-n">' + at(k).getDate() + '</span>' +
            '<span class="wcv-dots">' + list.slice(0, 4).map(function (i) { return '<span class="wcv-dot" style="' + tone(i) + '"></span>'; }).join('') + '</span>' +
            '<span class="wcv-ts">' + show.slice(0, 3).map(function (i) { return '<span class="wcv-t" style="' + tone(i) + '">' + (i.start_time ? esc(String(i.start_time).slice(0, 5)) + ' ' : '') + esc(i.overlay ? (i.theme || 'Planned activities') : i.title) + '</span>'; }).join('') + (list.length > Math.min(3, show.length) ? '<span class="wcv-more">+' + (list.length - Math.min(3, show.length)) + ' more</span>' : '') + '</span></button></td>';
        }
        html += '</tr>';
      }
      grid.innerHTML = '<table class="wcv-grid"><thead><tr>' + ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(function (x) { return '<th scope="col">' + x + '</th>'; }).join('') + '</tr></thead><tbody>' + html + '</tbody></table>';
      var byTone = {}; Object.keys(kinds).forEach(function (x) { var t = tone(kinds[x]); (byTone[t] = byTone[t] || []).push(x); });   // two kinds in one colour share a dot
      key.innerHTML = Object.keys(byTone).map(function (t) { return '<span><span class="wcv-dot" style="' + t + '"></span>' + esc(byTone[t].join(', ')) + '</span>'; }).join('') || '<span>Nothing in the calendar this month.</span>';
      if (sel) day(); else box.hidden = true;
    }
    function day() { var list = on(runs(items), sel); box.hidden = false; box.innerHTML = '<h3>' + esc(say(sel)) + '</h3>' + (list.length ? '' : '<p class="wcv-mut">Nothing on this day.</p>'); rows(box, list, o, sel); }
    function load() {
      var f = first(), mine = ++asked; title.textContent = new Date(y, m, 1, 12).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
      if (seen[f]) { items = seen[f]; return draw(); }
      items = []; draw(); key.innerHTML = '<span>Loading…</span>';
      Promise.resolve(o.load(f, plus(f, 41))).then(function (r) { seen[f] = r || []; if (mine === asked) { items = seen[f]; draw(); } }).catch(function () {
        if (mine !== asked) return; key.innerHTML = '';
        grid.innerHTML = '<p>The calendar could not be loaded, so this is not an empty month.</p><p style="margin-top:8px"><button type="button" class="wcv-btn">Try again</button></p>'; grid.querySelector('button').addEventListener('click', load); });
    }
    el.addEventListener('click', function (e) {
      var g = e.target.closest('[data-go]'), c = e.target.closest('.wcv-d');
      if (g) { var n = +g.dataset.go, t = new Date(); if (n) { var x = new Date(y, m + n, 1, 12); y = x.getFullYear(); m = x.getMonth(); sel = null; } else { y = t.getFullYear(); m = t.getMonth(); sel = ymd(t); } load(); }
      if (c) { sel = c.dataset.k; draw(); var again = grid.querySelector('[data-k="' + sel + '"]'); if (again) again.focus({ preventScroll: true }); box.scrollIntoView({ block: 'nearest' }); }
    });
    grid.addEventListener('keydown', function (e) {
      var c = e.target.closest('.wcv-d'), n = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key]; if (!c || !n) return;
      var to = grid.querySelector('[data-k="' + plus(c.dataset.k, n) + '"]'); if (to) { e.preventDefault(); to.focus(); } });
    load();
    return { reload: load, clear: function () { seen = {}; load(); } };
  }

  function onNewDay(fn) { var k = ymd(new Date()); function look() { var n = ymd(new Date()); if (n !== k) { k = n; fn(); } } setInterval(look, 5 * 60000); document.addEventListener('visibilitychange', function () { if (!document.hidden) look(); }); }

  window.WrenCalView = { today: today, coming: coming, month: month, runs: runs, on: on, onNewDay: onNewDay, ymd: ymd, plus: plus, say: say, when: when };
})();
