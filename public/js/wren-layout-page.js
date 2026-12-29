/* wren-layout-page.js — b684 (2026-12-01): More -> Layout. One renderer for Roost, Nest, Seed and the
 * parents app. It draws what WrenPortalMap.load() returns, which is already limited on the server to the
 * pages this person's own menu shows them:
 *   - a search box that finds pages by everyday words as you type (WrenPortalMap.rank, no AI call);
 *   - "Recently changed": old page name -> where it lives now (the map's aliases_of + changed_on);
 *   - every page, grouped, each one a big button that opens it.
 * Everything is written with textContent or escaped; links only ever point inside this site.
 *
 *   WrenLayoutPage.mount(element, { examples: ['Calpol', 'holiday'] })
 */
(function () {
  'use strict';
  var PM = window.WrenPortalMap;
  var esc = PM.esc, safe = PM.safeUrl;
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function niceDate(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ''));
    return m ? (Number(m[3]) + ' ' + MONTHS[Number(m[2]) - 1] + ' ' + m[1]) : '';
  }
  function here(url) {
    try { return location.pathname === String(url).split(/[?#]/)[0]; } catch (e) { return false; }
  }
  function tile(p, why) {
    return '<a class="wl-tile" href="' + esc(safe(p.url)) + '" data-wl-id="' + esc(p.id) + '">' +
      '<span class="wl-t">' + (p.icon ? '<span class="wl-ico" aria-hidden="true">' + esc(p.icon) + '</span>' : '') + esc(p.title) + '</span>' +
      (p.what ? '<span class="wl-w">' + esc(p.what) + '</span>' : '') +
      (why ? '<span class="wl-why">Matches: ' + esc(why) + '</span>' : '') +
      (here(p.url) ? '<span class="wl-here">You are here</span>' : '') + '</a>';
  }

  function mount(el, opts) {
    opts = opts || {};
    var ex = opts.examples || ['Calpol', 'holiday'];
    el.classList.add('wl');
    el.innerHTML =
      '<h1 id="wl-h">Layout</h1>' +
      '<p class="wl-sub" id="wl-sub">Loading…</p>' +
      '<div class="wl-search" role="search">' +
        '<input type="search" id="wl-q" inputmode="search" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" ' +
          'placeholder="Search by everyday words: try “' + esc(ex[0]) + '” or “' + esc(ex[1]) + '”" aria-label="Search every page" aria-controls="wl-results">' +
        '<p class="wl-count" id="wl-count" aria-live="polite"></p>' +
      '</div>' +
      '<section class="wl-changed" id="wl-changed" aria-labelledby="wl-changed-h" hidden></section>' +
      '<div id="wl-results" hidden></div>' +
      '<nav class="wl-jump" id="wl-jump" aria-label="Jump to a group" hidden></nav>' +
      '<div id="wl-groups"></div>';
    var q = el.querySelector('#wl-q'), count = el.querySelector('#wl-count'), results = el.querySelector('#wl-results');
    var groupsEl = el.querySelector('#wl-groups'), jump = el.querySelector('#wl-jump'), changed = el.querySelector('#wl-changed'), sub = el.querySelector('#wl-sub');

    return PM.load().then(function (m) {
      sub.textContent = 'Every page you can open in ' + m.name + ', on one screen. Tap one to go straight there, or type what you are looking for.';

      if (m.changes.length) {
        changed.hidden = false;
        changed.innerHTML = '<h2 id="wl-changed-h">Recently changed</h2>' +
          '<p>Some pages have moved together. Nothing has gone: each old page is inside the one beside it.</p><ul>' +
          m.changes.slice(0, 40).map(function (c) {
            return '<li><a href="' + esc(safe(c.url)) + '"><span class="wl-was">' + esc(c.was) + '</span>' +
              '<span class="wl-arrow" aria-hidden="true">→</span><span class="wl-sr" style="position:absolute;left:-9999px">now in</span>' +
              '<span class="wl-now">' + esc(c.now) + '</span>' +
              (c.changed_on ? '<span class="wl-date">' + esc(niceDate(c.changed_on)) + '</span>' : '') + '</a></li>';
          }).join('') + '</ul>';
      }

      var byGroup = {};
      m.pages.forEach(function (p) { (byGroup[p.group] = byGroup[p.group] || []).push(p); });
      var groups = m.groups.filter(function (g) { return byGroup[g.key] && byGroup[g.key].length; });
      groupsEl.innerHTML = groups.map(function (g) {
        return '<section class="wl-group" id="wl-g-' + esc(g.key) + '" aria-labelledby="wl-gh-' + esc(g.key) + '">' +
          '<h2 id="wl-gh-' + esc(g.key) + '">' + esc(g.label) + '</h2>' +
          (g.blurb ? '<p class="wl-blurb">' + esc(g.blurb) + '</p>' : '') +
          '<div class="wl-grid">' + byGroup[g.key].map(function (p) { return tile(p); }).join('') + '</div></section>';
      }).join('');
      if (groups.length > 3) {
        jump.hidden = false;
        jump.innerHTML = groups.map(function (g) { return '<a href="#wl-g-' + esc(g.key) + '">' + esc(g.label) + '</a>'; }).join('');
      }
      count.textContent = m.pages.length + ' pages';

      function run() {
        var v = q.value.trim();
        if (!v) {
          results.hidden = true; results.innerHTML = '';
          groupsEl.hidden = false; jump.hidden = groups.length <= 3; changed.hidden = !m.changes.length;
          count.textContent = m.pages.length + ' pages';
          return;
        }
        var hits = PM.rank(m.pages, v);
        groupsEl.hidden = true; jump.hidden = true; changed.hidden = true; results.hidden = false;
        if (!hits.length) {
          count.textContent = 'Nothing found';
          results.innerHTML = '<div class="wl-empty"><b>Nothing matches “' + esc(v) + '”.</b><br>Try a different word, or clear the box to see every page.</div>';
          return;
        }
        count.textContent = hits.length === 1 ? '1 page' : hits.length + ' pages, best match first';
        results.innerHTML = '<div class="wl-grid">' + hits.slice(0, 60).map(function (h) { return tile(h.place ? Object.assign({}, h.page, { url: h.place.url }) : h.page, h.why); }).join('') + '</div>';
      }
      q.addEventListener('input', run);
      q.addEventListener('search', run);
      q.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { var first = results.querySelector('.wl-tile'); if (first && !results.hidden) { e.preventDefault(); location.href = first.getAttribute('href'); } }
        if (e.key === 'Escape' && q.value) { q.value = ''; run(); }
      });
      // /layout?q=calpol opens with the search already run (the menu searches link here)
      try {
        var pre = new URLSearchParams(location.search).get('q');
        if (pre) { q.value = pre.slice(0, 80); run(); }
      } catch (e) {}
      el.setAttribute('data-wl-ready', '1');
      return m;
    }).catch(function () {
      sub.textContent = 'The list of pages could not be loaded. Check the connection and try again.';
      el.setAttribute('data-wl-ready', 'error');
    });
  }
  window.WrenLayoutPage = { mount: mount };
}());
