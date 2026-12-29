/* wren-cal-event.js (24 Dec 2026, INSET feedback 23) — tapping an event on the staff calendars (Nest week, Seed month)
 * did nothing, so nobody could read what it said. One pop-up for both. Shows only what the calendar already sent. */
(function () {
  'use strict';
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function day(d) { return new Date(String(d).slice(0, 10) + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }); }
  function when(i) {
    var end = i.end_date && i.end_date !== i.date ? ' to ' + day(i.end_date) : '';
    return day(i.date) + end + (i.start_time ? ', ' + String(i.start_time).slice(0, 5) + (i.end_time ? ' to ' + String(i.end_time).slice(0, 5) : '') : '');
  }
  function show(i) {
    if (!i || !window.Wren || !Wren.modal) return;
    var row = function (l, v) { return v ? '<p style="margin:0 0 10px"><strong style="display:block;font-size:.85rem;color:var(--c-muted)">' + l + '</strong>' + v + '</p>' : ''; };
    return Wren.modal(esc((i.icon ? i.icon + ' ' : '') + (i.title || 'Event')),
      '<div style="font-size:1rem;line-height:1.5;color:var(--c-text);overflow-wrap:anywhere">' + row('When', esc(when(i))) + row('Where', esc(i.location || '')) + row('Room', esc(i.room_name || '')) +
      row('What', esc(i.category_label || '')) + row('Details', esc(i.description || '').replace(/\n/g, '<br>')) +
      (i.description ? '' : '<p style="margin:0;color:var(--c-muted)">Nothing more has been written about this one.</p>') + '</div>', [{ label: 'Close', class: 'btn-primary' }]);
  }
  /** Everything on one day, for a month square that has no room for it all. */
  function list(items, title) {
    var box = document.createElement('div');
    items.forEach(function (i) {
      var b = document.createElement('button'); b.type = 'button'; b.className = 'btn btn-ghost'; b.style.cssText = 'display:block;width:100%;min-height:44px;margin:0 0 8px;text-align:left;white-space:normal';
      b.textContent = (i.start_time ? String(i.start_time).slice(0, 5) + ' ' : '') + (i.icon ? i.icon + ' ' : '') + i.title; b.addEventListener('click', function () { show(i); }); box.appendChild(b);
    });
    return Wren.modal(esc(title), box, [{ label: 'Close' }]);
  }
  /** Any element inside `root` with data-ev="n" opens items[n]; keyboard too. */
  function wire(root, get) {
    root.addEventListener('click', function (e) {
      var el = e.target.closest('[data-ev],[data-evs]'); if (!el || !root.contains(el)) return;
      if (el.dataset.evs) return list(el.dataset.evs.split(',').map(get), el.dataset.day || 'On this day');
      show(get(el.dataset.ev));
    });
  }
  window.WrenCalEvent = { show: show, list: list, wire: wire };
})();
