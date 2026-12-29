/* wren-ahead.js (24 Dec 2026, night build "insight") — what is coming in the office, and what to prepare.
 *
 *   WrenAhead.mount(el)        the whole list, in time order, each with its source (Roost → Tasks → Routines → Rhythm, #ahead)
 *   WrenAhead.line(el, line)   today's one line (Roost → Tasks → Today)
 *
 * Reads GET /api/ahead (managers only). It suggests; it sends nothing. While the switch is off it draws one quiet row. */
(function () {
  'use strict';
  if (window.WrenAhead) return;
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
  function api(p, body) { return window.Wren.api(p, body ? { method: 'POST', body: JSON.stringify(body) } : undefined); }
  function err(e) { return (e && (e.error || e.message)) || 'That did not save. Try again.'; }
  function d(v, o) { return new Date(v + 'T12:00:00Z').toLocaleDateString('en-GB', Object.assign({ timeZone: 'UTC' }, o)); }
  function cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : ''; }
  var STATE = { passed: 'The date has gone', going: 'Started', soon: 'Now', coming: 'Coming up' };

  function item(x) {
    var ready = x.steps.filter(function (s) { return s.ok; }), todo = x.steps.filter(function (s) { return !s.ok; });
    var li = function (s) { return '<li>' + (s.link ? '<a target="_top" href="' + esc(s.link) + '">' + esc(cap(s.text)) + '</a>' : esc(cap(s.text))) + '</li>'; };
    var h = '<li class="ah-item" data-slug="' + esc(x.slug) + '" data-period="' + esc(x.period) + '" data-state="' + esc(x.state) + '">'
      + '<div class="ah-date"><b>' + esc(d(x.expected_on, { day: 'numeric' })) + '</b><span>' + esc(d(x.expected_on, { month: 'short' })) + '</span><small>' + esc(d(x.expected_on, { weekday: 'short' })) + '</small></div>'
      + '<div class="ah-body"><div class="ah-top"><h3>' + esc(x.title) + '</h3><span class="ah-state is-' + esc(x.state) + '">' + esc(x.state === 'late' ? (x.basis === 'habit' ? 'Later than usual' : x.basis === 'rhythm' ? 'Later than planned' : 'Not done yet') : STATE[x.state] || '') + '</span></div>'
      + '<p class="ah-lead">' + esc(x.lead) + (x.last ? ' Last time was ' + esc(x.last.words) + (x.last.took ? ', with about ' + esc(x.last.took) + ' on screen' : '') + '.' : '') + '</p>'
      + (todo.length ? '<h4>To prepare</h4><ul>' + todo.map(li).join('') + '</ul>' : '')
      + (ready.length ? '<h4>Ready</h4><ul class="ah-ok">' + ready.map(li).join('') + '</ul>' : '')
      + (x.screens.length ? '<p class="ah-small">You usually open ' + esc(x.screens.map(function (s) { return s.name; }).join(', ')) + ' first. Not opened yet this time.</p>' : '')
      + (x.snoozed_until ? '<p class="ah-small">Put off until ' + esc(d(x.snoozed_until, { day: 'numeric', month: 'long' })) + '.</p>' : '')
      + '<p class="ah-small"><strong>From:</strong> ' + esc(x.source) + '.</p><div class="ah-acts">'
      + (x.link ? '<a class="ah-btn go" target="_top" href="' + esc(x.link) + '">Open</a>' : '');
    if (x.state !== 'coming') h += [['done', 'Done'], ['later', 'Later'], ['too_early', 'Too early'], ['not_useful', 'Not useful']].map(function (a) { return '<button type="button" class="ah-btn" data-answer="' + a[0] + '">' + a[1] + '</button>'; }).join('');
    return h + '</div></div></li>';
  }
  function mount(el) {
    if (!el) return;
    el.classList.add('ah');
    function off() {
      el.innerHTML = '<div class="ah-off"><p><strong>Ahead is off.</strong> It learns when you usually do the bills, payroll, headcount and other regular jobs, and lists what is coming and what to prepare. It only suggests. It sends nothing.</p><button type="button" class="ah-btn go" data-on>Switch on</button></div><p class="ah-err" role="alert" hidden></p>';
      el.querySelector('[data-on]').addEventListener('click', function (e) { set(e.target, true); });
    }
    function say(x) { var p = el.querySelector('.ah-err'); if (p) { p.textContent = err(x); p.hidden = false; } }
    function set(btn, on) { btn.disabled = true; api('/api/ahead/enabled', { on: on }).then(load).catch(function (x) { btn.disabled = false; say(x); }); }
    function draw(v) {
      if (v.available === false) { el.innerHTML = ''; el.hidden = true; return; }
      if (!v.enabled) return off();
      el.innerHTML = '<p class="ah-err" role="alert" hidden></p>'
        + (v.items.length ? '<ol class="ah-list">' + v.items.map(item).join('') + '</ol>' : '<p class="ah-none">Nothing is coming up in the next few weeks that Wren knows about.</p>')
        + (v.noticed.length ? '<h3 class="ah-h">Also noticed</h3><ul class="ah-plain">' + v.noticed.map(function (n) { return '<li>' + esc(n.text || n) + '</li>'; }).join('') + '</ul>' : '')
        + '<details class="ah-more"><summary>What Wren has learnt about each job</summary><ul class="ah-plain">' + v.learnt.map(function (l) {
          return '<li data-slug="' + esc(l.slug) + '"><strong>' + esc(l.thing) + '.</strong> ' + esc(l.words) + (l.muted ? ' You said it was not useful twice, so Wren keeps quiet about it. <button type="button" class="ah-link" data-again>Show it again</button>' : '') + '</li>'; }).join('')
        + '</ul><p class="ah-small">Dates only, for the office as a whole. It does not record who did what.</p></details>'
        + '<p class="ah-small">It only suggests: nothing is sent and nothing is done for you. <button type="button" class="ah-link" data-off>Switch Ahead off</button></p>';
      el.querySelector('[data-off]').addEventListener('click', function (e) { set(e.target, false); });
    }
    function load() { return api('/api/ahead').then(draw).catch(function (x) { el.innerHTML = '<p class="ah-none">' + esc(err(x)) + '</p>'; }); }
    el.addEventListener('click', function (e) {
      var b = e.target.closest('[data-answer],[data-again]'); if (!b) return;
      var li = b.closest('[data-slug]'); b.disabled = true;
      api('/api/ahead/answer', { slug: li.dataset.slug, period: li.dataset.period || '', answer: b.dataset.answer || 'show_again' }).then(load).catch(function (x) { b.disabled = false; say(x); });
    });
    el.innerHTML = '<p class="ah-none">Looking…</p>';
    return load().then(function () { if (location.hash === '#ahead' || new URLSearchParams(location.search).get('at') === 'ahead') el.scrollIntoView({ block: 'start' }); });
  }
  function line(el, l) {
    if (!el) return;
    el.hidden = !l;
    el.innerHTML = l ? '<span>' + esc(l.text) + '</span> <a target="_top" href="/roost/tasks.html#tab=routines/rhythm">See what is coming</a>' : '';
  }
  window.WrenAhead = { mount: mount, line: line };
})();
