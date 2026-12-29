/* wren-terms.js — 26 December 2026 (task 767 / 766, N2-077).
 * Term pickers had the school years typed into the page and opened on "Summer 1, 2025–2026", so in Roost this year's plans could not be opened
 * at all. This fills a half-term and a year picker from the term calendar (/api/planning/calendar/current) and opens them on today's half term:
 * last year, this year, next year. In a holiday it opens on the half term just gone, like the Termly page.
 *   WrenTerms.fill({ term: selectEl, year: selectEl })  → Promise (never rejects); either may be left out. Fills once per picker.
 *   WrenTerms.years('id' or selectEl, back, ahead)       → school years worked out from today's date alone, open on this one (27 December 2026).
 */
(function () {
  'use strict';
  var NAMES = ['Autumn 1', 'Autumn 2', 'Spring 1', 'Spring 2', 'Summer 1', 'Summer 2'], asked;
  function yearOf(d) { var y = d.getFullYear(), from = d.getMonth() >= 8 ? y : y - 1; return from + '-' + (from + 1); }
  function put(sel, list, value) {
    sel.textContent = '';
    list.forEach(function (x) { var o = document.createElement('option'); o.value = x[0]; o.textContent = x[1]; sel.appendChild(o); });
    sel.value = value; if (sel.selectedIndex < 0) sel.selectedIndex = 0;
  }
  function now() {
    asked = asked || Wren.api('/api/planning/calendar/current').then(function (d) {
      var at = d && d.open_on; return { year: (at && at.academic_year) || (d && d.academic_year) || yearOf(new Date()), term: at && at.term && at.half ? at.term + ' ' + at.half : (at && at.name) || null };
    }).catch(function () { asked = null; return { year: yearOf(new Date()), term: null }; });
    return asked;
  }
  function span(from, back, ahead) { var out = []; for (var y = from + ahead; y >= from - back; y--) out.push([y + '-' + (y + 1), y + '–' + (y + 1)]); return out; }
  window.WrenTerms = {
    years: function (sel, back, ahead) {
      sel = typeof sel === 'string' ? document.getElementById(sel) : sel; if (!sel) return;
      var now = yearOf(new Date()); put(sel, span(parseInt(now, 10), back, ahead), now);
    },
    fill: function (o) {
      if ((o.year || o.term).dataset.wrenTerms) return Promise.resolve();
      return now().then(function (n) {
        (o.year || o.term).dataset.wrenTerms = '1';
        var from = parseInt(n.year, 10) || new Date().getFullYear();
        if (o.year) put(o.year, [-1, 0, 1].map(function (i) { return [(from + i) + '-' + (from + i + 1), (from + i) + '–' + (from + i + 1)]; }), n.year);
        if (o.term && NAMES.indexOf(n.term) >= 0) o.term.value = n.term;
      });
    },
  };
})();
