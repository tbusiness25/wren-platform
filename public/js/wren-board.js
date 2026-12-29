/* wren-board.js — b690 (2026-12-02). Draws a room board from its layout and its data.
 *
 * One drawing routine, used in two places so they can never drift apart:
 *   /board                              the wall page (editions/ladn/public/board.html)
 *   Roost → Settings → Room boards      the preview beside the layout editor
 *
 *   WrenBoard.render(el, { board, layout, catalogue, data, page, imageUrl })   draw one page
 *   WrenBoard.detail(type, { board, catalogue, data, imageUrl })               { title, html } for the pop-up
 *
 * Everything shown was already cut to the board's privacy level on the server
 * (src/lib/room-boards.js). This file only lays it out. No colours here: tokens in wren-board.css.
 */
(function (root) {
  'use strict';
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  function d8(s) { var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '')); return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12)) : null; }
  function niceDate(s, long) { var d = d8(s); if (!d) return ''; return (long ? DAYS[d.getUTCDay()] + ' ' : DAYS[d.getUTCDay()].slice(0, 3) + ' ') + d.getUTCDate() + ' ' + (long ? MONTHS[d.getUTCMonth()] : MONTHS[d.getUTCMonth()].slice(0, 3)); }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }
  function line(icon, text, right, cls) {
    return '<div class="wb-line' + (cls ? ' ' + cls : '') + '"><span class="i" aria-hidden="true">' + icon + '</span><span class="x">' + text + '</span>' +
      (right != null && right !== '' ? '<span class="r">' + right + '</span>' : '') + '</div>';
  }
  function capped(items, max, total) {
    var n = total == null ? items.length : total;
    if (items.length <= max) return items.join('');
    var keep = Math.max(1, max - 1);
    return items.slice(0, keep).join('') + '<div class="wb-more">and ' + (n - keep) + ' more. Tap to see all.</div>';
  }
  function empty(t) { return '<div class="wb-empty">' + esc(t) + '</div>'; }

  // ── How "Room now" reads ─────────────────────────────────────────────────
  function ratio(r) {
    if (r.state === 'empty') return { cls: 'none', w: '', text: 'No children in' };
    if (r.state === 'short') return { cls: 'bad', w: 'is-bad', text: 'Short by ' + r.short_by };
    if (r.state === 'tight') return { cls: 'warn', w: 'is-warn', text: 'In ratio, at the limit' };
    return { cls: 'ok', w: 'is-ok', text: 'In ratio' };
  }
  function dueCounts(d) {
    var over = 0, n = 0;
    (d.sleep || []).concat(d.nappies || []).forEach(function (x) { n++; if (x.over_mins > 0) over++; });
    return { n: n, over: over };
  }

  // ── Tiles: what each widget shows on the grid. c = { w, h, lines, board } ──
  var TILE = {
    clock: function (d, c) {
      return '<div class="wb-big" data-wb-clock>' + esc(c.time || '') + '</div>' +
        '<div class="wb-mid" data-wb-date>' + esc(niceDate(c.date, c.w >= 3)) + '</div>' +
        (c.h >= 2 && c.w >= 3 ? '<div class="wb-sub">' + esc(d.board || '') + '</div>' : '');
    },
    room_now: function (d, c) {
      var rooms = d.rooms || [];
      if (!rooms.length) return empty('No room to show.');
      var cols = rooms.map(function (r) {
        var q = ratio(r), names = r.staff.map(function (s) { return '<span class="wb-chip' + (s.counts ? '' : ' dim') + '">' + esc(s.name) + '</span>'; });
        return '<div>' + (rooms.length > 1 ? '<div class="wb-sec">' + esc(r.room) + '</div>' : '') +
          '<div class="wb-big">' + r.children_in + '<small> of ' + r.children_expected + (rooms.length > 1 ? ' in' : ' children in') + '</small></div>' +
          (r.reported_off ? '<div class="wb-sub">' + r.reported_off + ' reported off, still counted as expected</div>' : '') +
          '<div class="wb-pill ' + q.cls + '">' + esc(q.text) + '</div>' +
          '<div class="wb-sub">' + r.staff_counting + ' staff counting, ' + r.staff_needed + ' needed' + (r.staff_source === 'rota' ? ' (by the rota)' : '') + '</div>' +
          (c.h >= 3 ? '<div class="wb-chips">' + (names.length ? names.join('') : '<span class="wb-empty">Nobody tapped in</span>') + '</div>' : '') +
          (r.next_break && c.h >= 3 ? line('☕', (rooms.length > 1 ? 'Break: ' : 'Next break: ') + esc(r.next_break.name), esc(r.next_break.at)) : '') + '</div>';
      });
      return '<div class="wb-two">' + cols.join('') + '</div>';
    },
    due_soon: function (d, c) {
      var L = [], named = !!(d.sleep || []).concat(d.nappies || []).some(function (x) { return x.name; });
      if (named) {
        (d.sleep || []).forEach(function (s) { L.push(line('😴', esc(s.name) + ' · sleep check', esc(s.due), s.over_mins > 0 ? 'bad' : '')); });
        (d.nappies || []).forEach(function (s) { L.push(line('🧷', esc(s.name) + ' · nappy', esc(s.due), s.over_mins > 0 ? 'bad' : '')); });
      } else {
        if ((d.sleep || []).length) L.push(line('😴', plural(d.sleep.length, 'child', 'children') + ' asleep · next check', esc(d.sleep[0].due), d.sleep[0].over_mins > 0 ? 'bad' : ''));
        if ((d.nappies || []).length) L.push(line('🧷', plural(d.nappies.length, 'nappy', 'nappies') + ' due', esc(d.nappies[0].due), d.nappies[0].over_mins > 0 ? 'bad' : ''));
      }
      (d.meals || []).forEach(function (m) {
        L.push(line('🍽️', esc(m.label) + ' ' + esc(m.at) + (m.done ? ' · all written up' : ' · ' + m.written + ' of ' + m.total + ' written up'), m.done ? '✓' : '', m.done ? '' : 'warn'));
      });
      if (d.medicine) L.push(line('💊', 'Medicine today (' + d.medicine.children + ')', d.medicine.given_today ? d.medicine.given_today + ' given' : ''));
      if (d.reports) {
        var t = d.reports.two_year, o = d.reports.other;
        if (t.due + t.overdue) L.push(line('📝', '2-year checks due', (t.due + t.overdue) + (t.overdue ? ' (' + t.overdue + ' late)' : ''), t.overdue ? 'warn' : ''));
        if (o.due + o.overdue) L.push(line('📄', 'Reports due', (o.due + o.overdue) + (o.overdue ? ' (' + o.overdue + ' late)' : ''), o.overdue ? 'warn' : ''));
      }
      return L.length ? capped(L, c.lines) : empty('Nothing due right now.');
    },
    today: function (d, c) {
      var L = [];
      if (d.menu) {
        if (d.menu.lunch) L.push(line('🍽️', esc(d.menu.lunch)));
        if (d.menu.pudding) L.push(line('🍮', esc(d.menu.pudding)));
      }
      if (d.swaps && d.swaps.count) L.push(line('⚠️', 'Allergy swaps today', String(d.swaps.count), 'warn'));
      (d.outings || []).forEach(function (o) { L.push(line('🚌', 'Outing: ' + esc(o.where), esc(o.leave || ''))); });
      (d.viewings || []).forEach(function (v) { L.push(line('🏠', 'Viewing' + (v.room && c.board.kind === 'office' ? ' · ' + esc(v.room) : '') + (v.confirmed ? '' : ' (not confirmed)'), esc(v.at))); });
      if (d.visitors_here) L.push(line('🧑‍💼', plural(d.visitors_here, 'visitor') + ' in the building'));
      (d.activities || []).forEach(function (a) { L.push(line('🎨', esc(a.title), esc(a.slot || ''))); });
      return L.length ? capped(L, c.lines) : empty('Nothing on the list for today.');
    },
    notices: function (d, c) {
      var n = d.notices || [];
      if (!n.length) return empty('No notices.');
      // One notice at a time when it has a picture and the tile is big enough to show it.
      var first = n[0];
      if (first.has_image && c.h >= 3 && c.imageUrl) {
        return '<div class="wb-notice-title' + (first.pinned ? ' pin' : '') + '">' + esc(first.title) + '</div>' +
          '<img class="wb-img" alt="" src="' + esc(c.imageUrl(first)) + '">' + (n.length > 1 ? '<div class="wb-more">and ' + (n.length - 1) + ' more. Tap to read.</div>' : '');
      }
      var per = c.w >= 4 ? 2 : 1;
      var items = n.map(function (x) {
        return '<div><div class="wb-line"><span class="x wb-notice-title' + (x.pinned ? ' pin' : '') + '">' + esc(x.title) + '</span></div>' +
          (per === 2 && x.body ? '<div class="wb-line"><span class="x wrap wb-sub">' + esc(x.body.slice(0, 160)) + '</span></div>' : '') + '</div>';
      });
      return capped(items, Math.max(1, Math.floor(c.lines / (per === 2 ? 3.1 : 1.15))));
    },
    rota: function (d, c) {
      var groups = (d.groups || []).filter(function (g) { return g.staff.length; });
      if (!groups.length && !(d.off || []).length) return empty('No rota for today.');
      var room = Math.max(1, c.lines - ((d.off || []).length ? 1 : 0) - (groups.length > 1 ? 1 : 0));
      var cols = groups.map(function (g) {
        var L = g.staff.map(function (s) { return line('', esc(s.name), esc(s.from + '–' + s.to)).replace('<span class="i" aria-hidden="true"></span>', ''); });
        return '<div>' + (groups.length > 1 ? '<div class="wb-sec">' + esc(g.room) + '</div>' : '') + capped(L, room) + '</div>';
      });
      return (cols.length ? '<div class="wb-two">' + cols.join('') + '</div>' : '') +
        ((d.off || []).length ? '<div class="wb-sub">Off today: ' + esc(d.off.join(', ')) + '</div>' : '');
    },
    sign_week: function (d, c) {
      if (!d.sign) return empty('No sign chosen this week.');
      return '<div class="wb-mid">' + esc(d.sign.word) + '</div>' + (d.sign.how && c.h >= 2 ? '<div class="wb-line"><span class="x wrap wb-sub" style="-webkit-line-clamp:' + Math.max(2, c.lines - 2) + '">' + esc(d.sign.how) + '</span></div>' : '');
    },
    birthdays: function (d, c) {
      var L = [];
      (d.today || []).forEach(function (p) { L.push(line('🎂', esc(p.name) + (p.age ? ' is ' + p.age + ' today' : '’s birthday today'))); });
      (d.week || []).forEach(function (p) { L.push(line('🎈', esc(p.name), esc(p.day))); });
      return L.length ? capped(L, c.lines) : empty('No birthdays this week.');
    },
    weather: function (d, c) {
      if (d.off) return empty('Weather is switched off.');
      return '<div class="wb-big">' + esc(d.icon) + ' ' + d.temp + '°</div>' +
        '<div class="wb-sub">' + esc(d.text) + ' · ' + d.min + '° to ' + d.max + '°' + (d.rain >= 30 ? ' · rain ' + d.rain + '%' : '') + '</div>' +
        (c.h >= 2 ? '<div class="wb-line"><span class="x wrap">' + esc((d.tips || [])[0] || '') + '</span></div>' : '');
    },
    fire_drill: function (d) {
      if (d.state === 'none') return '<div class="wb-mid wb-warn">No fire drill on record</div>';
      var cls = d.state === 'overdue' ? 'wb-bad' : (d.state === 'soon' ? 'wb-warn' : '');
      return '<div class="wb-mid ' + cls + '">' + (d.days < 0 ? 'Overdue by ' + plural(-d.days, 'day') : (d.days === 0 ? 'Due today' : 'Due in ' + plural(d.days, 'day'))) + '</div>' +
        '<div class="wb-sub">Next: ' + esc(niceDate(d.due)) + ' · last: ' + esc(niceDate(d.last)) + '</div>';
    },
    kitchen_checks: function (d) {
      if (d.closed) return empty('Kitchen closed today.');
      function one(name, x) {
        return line(x.done ? '✅' : (x.late ? '⚠️' : '⏳'), name + (x.done ? ' done' + (x.at ? ' ' + esc(x.at) : '') : (x.late ? ' not done (was due ' + esc(x.due_by) + ')' : ' by ' + esc(x.due_by))),
          x.problems ? x.problems + ' to fix' : '', x.done ? (x.problems ? 'warn' : '') : (x.late ? 'bad' : ''));
      }
      return one('Opening checks', d.opening) + one('Closing checks', d.closing);
    },
    whats_new: function (d, c) {
      if (!d.update) return empty('Nothing new.');
      return '<div class="wb-line"><span class="x wrap" style="font-weight:800;-webkit-line-clamp:' + Math.max(2, c.lines - 1) + '">' + esc(d.update.title) + '</span></div><div class="wb-sub">' + esc(niceDate(d.update.day)) + '</div>';
    },
    gate_times: function (d, c) {
      var t = d.today || {};
      var head = '<div class="wb-mid">' + (t.first ? 'Today ' + esc(t.first) + ' to ' + esc(t.last) : 'Nothing from the gate yet today') + '</div>';
      if (c.h < 3) return head;
      var rows = (d.week || []).map(function (x, i, a) {
        return '<tr' + (i === a.length - 1 ? ' class="now"' : '') + '><td>' + esc(x.name) + '</td><td>' + esc(x.first || '–') + '</td><td>' + esc(x.last || '–') + '</td><td>' + x.openings + '</td></tr>';
      });
      return head + '<table class="wb-table"><tr><th>This week</th><th>First</th><th>Last</th><th>Openings</th></tr>' + rows.join('') + '</table>';
    },
    enquiries: function (d, c) {
      var L = (d.viewings || []).map(function (v) {
        var st = { requested: ' · to confirm', confirmed: '', attended: ' · came', no_show: ' · did not come' }[v.status] || '';
        return line('🏠', 'Viewing' + (v.room ? ' · ' + esc(v.room) : '') + st, esc(v.at), v.status === 'requested' ? 'warn' : '');
      });
      if (!L.length) L.push(empty('No viewings today.'));
      L.push(line('✉️', 'New enquiries today', String(d.new_today || 0)));
      L.push(line('🗓️', 'New this week', String(d.new_week || 0)));
      return capped(L, c.lines);
    },
    absences: function (d, c) {
      var L = (d.today || []).map(function (a) { return line('🌴', esc(a.name) + ' · ' + esc(a.what) + (a.half_day ? ' (half day)' : ''), a.to > a.from ? 'to ' + esc(niceDate(a.to)) : 'today'); });
      if (!L.length) L.push(empty('Nobody is off today.'));
      (d.later || []).forEach(function (a) { L.push(line('📅', esc(a.name) + ' · ' + esc(a.what), esc(niceDate(a.from)))); });
      return capped(L, c.lines);
    },
    tasks_due: function (d) {
      return '<div class="wb-big">' + (d.today || 0) + '<small> due today</small></div>' +
        '<div class="wb-sub">' + (d.overdue ? '<span class="wb-warn">' + d.overdue + ' overdue</span> · ' : '') + (d.done_today || 0) + ' done today</div>';
    },
  };

  // Which border a tile wears (the at-a-glance signal from across the room).
  function tone(type, d) {
    if (!d || d.unavailable) return '';
    if (type === 'room_now') {
      var worst = '';
      (d.rooms || []).forEach(function (r) { var w = ratio(r).w; if (w === 'is-bad' || (w === 'is-warn' && worst !== 'is-bad') || (!worst && w)) worst = w; });
      return worst;
    }
    if (type === 'due_soon') { var k = dueCounts(d); return k.over ? 'is-bad' : ''; }
    if (type === 'fire_drill') return d.state === 'overdue' ? 'is-bad' : (d.state === 'soon' || d.state === 'none' ? 'is-warn' : '');
    if (type === 'kitchen_checks' && !d.closed) return (d.opening.late || d.closing.late) ? 'is-bad' : '';
    return '';
  }

  function render(el, s) {
    var layout = s.layout || { pages: [] };
    var page = layout.pages[Math.min(s.page || 0, layout.pages.length - 1)] || { widgets: [] };
    var data = (s.data && s.data.widgets) || {};
    var html = page.widgets.map(function (w) {
      var def = (s.catalogue || {})[w.type] || { label: w.type, icon: '' };
      var d = data[w.type];
      // About 3.4 lines of text per grid row, less the tile's title.
      var c = { w: w.w, h: w.h, lines: Math.max(1, Math.floor(w.h * 3.45 - 1.7)), board: s.board || {}, date: s.data && s.data.date, time: s.data && s.data.time, imageUrl: s.imageUrl };
      var body;
      if (!d) body = empty('Loading…');
      else if (d.unavailable) body = empty('Not available on this Wren yet.');
      else { try { body = TILE[w.type](d, c); } catch (e) { body = empty('Could not show this.'); } }
      return '<div class="wb-w wb-' + esc(w.type) + ' ' + tone(w.type, d) + (w.w <= 2 || w.h <= 2 ? ' sm' : '') + '" role="button" tabindex="0" data-wb-type="' + esc(w.type) + '" data-wb-id="' + esc(w.id || '') + '"' +
        ' style="grid-column:' + (w.x + 1) + ' / span ' + w.w + ';grid-row:' + (w.y + 1) + ' / span ' + w.h + '">' +
        '<div class="wb-h"><span aria-hidden="true">' + esc(def.icon) + '</span><span class="t">' + esc(def.label) + '</span></div>' +
        '<div class="wb-b">' + body + '</div></div>';
    }).join('');
    el.classList.add('wb');
    el.innerHTML = html;
  }

  // ── The pop-up: the whole list, bigger, and the two things that can be ticked ──
  function rowHtml(main, sub, right) {
    return '<div class="wb-row"><div class="x"><b>' + main + '</b>' + (sub ? '<span>' + sub + '</span>' : '') + '</div>' + (right || '') + '</div>';
  }
  var DETAIL = {
    room_now: function (d) {
      return (d.rooms || []).map(function (r) {
        var q = ratio(r);
        return '<h3>' + esc(r.room) + '</h3>' +
          (r.reported_off ? rowHtml(r.reported_off + ' reported off', 'Reported off by a parent or on holiday. They are still counted as expected until signed out, in case they come in.') : '') +
          rowHtml(r.children_in + ' of ' + r.children_expected + ' children in', plural(r.staff_counting, 'member of staff', 'staff') + ' counting in ratio, ' + r.staff_needed + ' needed' +
            (r.staff_source === 'rota' ? '. This room has no fob reader, so staff are taken from the rota and who has clocked in.' : ''), '<span class="wb-pill ' + q.cls + '">' + esc(q.text) + '</span>') +
          r.staff.map(function (s) { return rowHtml(esc(s.name), s.counts ? '' : 'Here, but not counted in ratio'); }).join('') +
          (r.next_break ? rowHtml('Next break: ' + esc(r.next_break.name), esc(r.next_break.at) + (r.next_break.mins ? ' for ' + r.next_break.mins + ' minutes' : '')) : '');
      }).join('');
    },
    due_soon: function (d) {
      var h = '', tick = d.can_tick;
      function btn(kind, s, label, extra) {
        return tick && s.child_id ? '<button type="button" class="wb-btn' + (extra ? '' : ' primary') + '" data-wb-tick="' + kind + '" data-child="' + s.child_id + '" data-name="' + esc(s.name) + '"' + (extra || '') + '>' + label + '</button>' : '';
      }
      h += '<h3>Sleep checks (every ' + (d.sleep_every || 10) + ' minutes)</h3>';
      if (!(d.sleep || []).length) h += '<p class="wb-empty">Nobody is down as asleep. The first check of a nap is made on a tablet; after that it shows here.</p>';
      (d.sleep || []).forEach(function (s) {
        h += rowHtml(s.name ? esc(s.name) : 'A child asleep', 'Last check ' + esc(s.last) + ' · next due ' + esc(s.due) + (s.over_mins > 0 ? ' · <span class="wb-bad">' + s.over_mins + ' min late</span>' : ''),
          btn('sleep_check', s, 'Checked') + btn('sleep_awake', s, 'Awake', ' data-quiet="1"'));
      });
      h += '<h3>Nappies (every ' + (d.nappy_hours || 3) + ' hours)</h3>';
      if (!(d.nappies || []).length) h += '<p class="wb-empty">No nappies due in the next half hour.</p>';
      (d.nappies || []).forEach(function (s) {
        h += rowHtml(s.name ? esc(s.name) : 'A nappy', (s.last ? 'Last change ' + esc(s.last) : 'No change written down yet today') + ' · due ' + esc(s.due) + (s.over_mins > 0 ? ' · <span class="wb-bad">' + s.over_mins + ' min late</span>' : ''),
          btn('nappy', s, 'Wet', ' data-state="wet"') + btn('nappy', s, 'Soiled', ' data-state="soiled"') + btn('nappy', s, 'Dry', ' data-state="clean"'));
      });
      if (!tick && ((d.sleep || []).length || (d.nappies || []).length)) h += '<p class="wb-sub">This board shows numbers only, so checks are ticked on a tablet.</p>';
      if ((d.meals || []).length) {
        h += '<h3>Meals</h3>';
        d.meals.forEach(function (m) { h += rowHtml(esc(m.label) + ' ' + esc(m.at), m.done ? 'Written up for everyone' : m.written + ' of ' + m.total + ' children written up in the diary'); });
      }
      if (d.medicine) {
        h += '<h3>Medicine</h3>' + rowHtml(plural(d.medicine.children, 'child has', 'children have') + ' medicine here today', d.medicine.given_today + ' given so far. Times and doses are on the medicine form on the tablet.');
        (d.medicine.names || []).forEach(function (n) { h += rowHtml(esc(n), ''); });
      }
      if (d.reports) {
        h += '<h3>2-year checks and reports</h3>';
        if ((d.reports.list || []).length) d.reports.list.forEach(function (r) { h += rowHtml(esc(r.name), esc(r.what) + ' · ' + (r.state === 'overdue' ? '<span class="wb-bad">late</span>' : 'due') + ' ' + esc(niceDate(r.due_on))); });
        else h += rowHtml((d.reports.two_year.due + d.reports.two_year.overdue) + ' 2-year checks, ' + (d.reports.other.due + d.reports.other.overdue) + ' reports', 'Names are on the tablets.');
      }
      return h;
    },
    today: function (d, c) {
      var h = '';
      if (d.menu) {
        h += '<h3>Menu</h3>' + (d.menu.lunch ? rowHtml(esc(d.menu.lunch), 'Lunch') : '') + (d.menu.pudding ? rowHtml(esc(d.menu.pudding), 'Pudding') : '');
        if (d.menu.other_room) h += rowHtml(esc(d.menu.other_room.lunch || ''), 'Baby Room lunch' + (d.menu.other_room.pudding ? ' · pudding: ' + esc(d.menu.other_room.pudding) : ''));
      }
      if (d.swaps) {
        h += '<h3>Allergy swaps</h3>' + rowHtml(plural(d.swaps.count, 'child needs', 'children need') + ' a different plate today', 'Who and what is on the kitchen’s allergy board and the tablets.');
        (d.swaps.rooms || []).forEach(function (r) { h += rowHtml(esc(r.room), plural(r.count, 'swap')); });
        (d.swaps.names || []).forEach(function (n) { h += rowHtml(esc(n), ''); });
      }
      if ((d.outings || []).length) { h += '<h3>Outings</h3>'; d.outings.forEach(function (o) { h += rowHtml(esc(o.where), (o.leave ? 'Leaves ' + esc(o.leave) : '') + (o.back ? ' · back ' + esc(o.back) : '') + ' · ' + plural(o.children, 'child', 'children') + ', ' + o.staff + ' staff'); }); }
      if ((d.viewings || []).length || d.visitors_here) {
        h += '<h3>Visitors</h3>';
        (d.viewings || []).forEach(function (v) { h += rowHtml('Viewing at ' + esc(v.at), (v.room ? esc(v.room) + ' · ' : '') + (v.confirmed ? 'confirmed' : 'not confirmed yet')); });
        if (d.visitors_here) h += rowHtml(plural(d.visitors_here, 'visitor') + ' signed in', 'On the visitor log now');
      }
      if ((d.activities || []).length) { h += '<h3>Activities</h3>'; d.activities.forEach(function (a) { h += rowHtml(esc(a.title), esc(a.slot || '')); }); }
      return h || '<p class="wb-empty">Nothing on the list for today.</p>';
    },
    notices: function (d, c) {
      var n = d.notices || [];
      if (!n.length) return '<p class="wb-empty">No notices.</p>';
      return n.map(function (x) {
        return '<h3 class="wb-notice-title' + (x.pinned ? ' pin' : '') + '">' + esc(x.title) + '</h3>' + (x.body ? '<p>' + esc(x.body) + '</p>' : '') +
          (x.has_image && c.imageUrl ? '<img alt="" src="' + esc(c.imageUrl(x)) + '">' : '');
      }).join('');
    },
    rota: function (d) {
      var h = '';
      (d.groups || []).forEach(function (g) {
        h += '<h3>' + esc(g.room) + '</h3>';
        if (!g.staff.length) h += '<p class="wb-empty">Nobody on the rota.</p>';
        g.staff.forEach(function (s) { h += rowHtml(esc(s.name), esc(s.from + ' to ' + s.to) + (s.label ? ' · ' + esc(s.label) : '')); });
      });
      if ((d.off || []).length) h += '<h3>Off today</h3>' + rowHtml(esc(d.off.join(', ')), '');
      return h || '<p class="wb-empty">No rota for today.</p>';
    },
    sign_week: function (d) {
      if (!d.sign) return '<p class="wb-empty">No sign chosen this week.</p>';
      return '<h3>' + (d.room ? esc(d.room) + ': ' : '') + 'this week’s sign</h3><p class="wb-mid">' + esc(d.sign.word) + '</p>' +
        (d.sign.how ? '<h3>How</h3><p>' + esc(d.sign.how) + '</p>' : '') + (d.sign.when ? '<h3>When to use it</h3><p>' + esc(d.sign.when) + '</p>' : '') + (d.sign.tip ? '<h3>Tip</h3><p>' + esc(d.sign.tip) + '</p>' : '') +
        '<p class="wb-sub">The video is in Nest → Wren Signing.</p>';
    },
    birthdays: function (d) {
      var h = '';
      (d.today || []).forEach(function (p) { h += rowHtml('🎂 ' + esc(p.name), p.age ? p.age + ' today' : 'Birthday today'); });
      (d.week || []).forEach(function (p) { h += rowHtml(esc(p.name), esc(p.day)); });
      return (h || '<p class="wb-empty">No birthdays this week.</p>') + (d.children_counted ? '<p class="wb-sub">This board shows numbers only, so children’s birthdays are left off.</p>' : '');
    },
    weather: function (d) {
      if (d.off) return '<p class="wb-empty">Weather is switched off.</p>';
      return '<p class="wb-mid">' + esc(d.icon) + ' ' + d.temp + '° now, feels like ' + d.feels + '°</p>' +
        rowHtml(esc(d.text || 'Today'), d.min + '° to ' + d.max + '° · chance of rain ' + d.rain + '% · UV ' + d.uv + ' · wind ' + d.wind + ' km/h') +
        '<h3>Outdoors</h3>' + (d.tips || []).map(function (t) { return rowHtml(esc(t), ''); }).join('') +
        (d.sunset ? '<p class="wb-sub">Sunrise ' + esc(d.sunrise) + ' · sunset ' + esc(d.sunset) + ' · Ealing, from Open-Meteo</p>' : '');
    },
    fire_drill: function (d) { return '<p>' + TILE.fire_drill(d) + '</p><p class="wb-sub">A drill is due every three months. Record it in Roost, in Quality and inspection → Health and safety.</p>'; },
    kitchen_checks: function (d) {
      if (d.closed) return '<p class="wb-empty">Kitchen closed today.</p>';
      function one(n, x) { return rowHtml(n, (x.done ? 'Done' + (x.at ? ' at ' + esc(x.at) : '') : (x.late ? '<span class="wb-bad">Not done. It was due by ' + esc(x.due_by) + '</span>' : 'Due by ' + esc(x.due_by))) + ' · ' + x.answered + ' of ' + x.total + ' answered' + (x.problems ? ' · ' + plural(x.problems, 'thing') + ' to fix' : '')); }
      return one('Opening checks', d.opening) + one('Closing checks', d.closing) + '<p class="wb-sub">The checks are filled in on the kitchen tablet.</p>';
    },
    whats_new: function (d) { return d.update ? '<h3>' + esc(niceDate(d.update.day, true)) + '</h3><p class="wb-mid">' + esc(d.update.title) + '</p>' + (d.update.summary ? '<p>' + esc(d.update.summary) + '</p>' : '') + '<p class="wb-sub">The full update is in Nest → What’s new.</p>' : '<p class="wb-empty">Nothing new.</p>'; },
    gate_times: function (d) { return TILE.gate_times(d, { h: 8 }) + '<p class="wb-sub">Copied from the gate once a night' + (d.copied_to ? ' (latest: ' + esc(d.copied_to) + ')' : '') + ', so today fills in tomorrow. An opening is a code or fob, the exit button, or a remote unlock.</p>'; },
    enquiries: function (d) { return TILE.enquiries(d, { lines: 99 }); },
    absences: function (d) { return TILE.absences(d, { lines: 99 }); },
    tasks_due: function (d) { return TILE.tasks_due(d) + '<p class="wb-sub">The tasks themselves are in Roost → Tasks.</p>'; },
    clock: function (d, c) { return '<p class="wb-mid">' + esc(d.board || '') + '</p><p>' + esc(niceDate(c.date, true)) + '</p>'; },
  };
  function detail(type, s) {
    var def = (s.catalogue || {})[type] || { label: type, icon: '' };
    var d = s.data && s.data.widgets && s.data.widgets[type];
    var html;
    if (!d || d.unavailable) html = '<p class="wb-empty">Not available right now.</p>';
    else { try { html = DETAIL[type](d, { board: s.board || {}, date: s.data.date, imageUrl: s.imageUrl }); } catch (e) { html = '<p class="wb-empty">Could not show this.</p>'; } }
    return { title: (def.icon ? def.icon + ' ' : '') + def.label, html: html };
  }

  root.WrenBoard = { render: render, detail: detail, esc: esc, niceDate: niceDate };
})(window);
