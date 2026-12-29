/* wren-screen-time.js (24 Dec 2026, night build "insight").
 *
 *   WrenScreenTime.team(el)   Roost → Staff performance → Time in Wren. The team, nobody named; then the notice and the
 *                             assessment for the owner to agree; then one person, for a stated reason.
 *   WrenScreenTime.mine(el)   Seed → My record. My own time, who looked at it and why, and the notice.
 *
 * One hue for every bar and square: these are amounts, not categories, and a person is never a colour. Every chart has
 * its numbers as text beside it or in a table under it. */
(function () {
  'use strict';
  if (window.WrenScreenTime) return;
  if (!document.querySelector('link[href^="/css/wren-screen-time.css"]')) { var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '/css/wren-screen-time.css?v=ins1224'; document.head.appendChild(l); }
  var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function api(p, o) { return window.Wren.api(p, o); }
  function post(p, b) { return api(p, { method: 'POST', body: JSON.stringify(b || {}) }); }
  function err(e) { return (e && (e.error || e.message)) || 'That did not load just now.'; }
  function day(v, y) { var d = new Date(String(v).length === 10 ? v + 'T12:00:00Z' : v); return d.toLocaleDateString('en-GB', y ? { day: 'numeric', month: 'long', year: 'numeric' } : { day: 'numeric', month: 'short' }); }
  function hrs(h) { if (!h) return '0'; if (h < 1) return Math.max(1, Math.round(h * 60)) + ' min'; return (Math.round(h * 10) / 10) + ' h'; }
  function hour(h) { return h === 0 ? 'midnight' : h === 12 ? 'noon' : h < 12 ? h + 'am' : (h - 12) + 'pm'; }
  function n(x, one, many) { return x + ' ' + (x === 1 ? one : many || one + 's'); }
  function than(now, was) { if (now == null || was == null || !was) return ''; var d = Math.round((now - was) / was * 100); return Math.abs(d) < 10 ? 'about the same as before' : (d > 0 ? 'up ' : 'down ') + Math.abs(d) + '%'; }
  function bars(rows) {
    var max = Math.max.apply(null, rows.map(function (r) { return r.v; }).concat([0.01]));
    return '<div class="st-bars">' + rows.map(function (r) {
      return '<div class="st-bar" title="' + esc(r.name + ': ' + r.text) + '"><span class="n">' + esc(r.name) + '</span><span class="t"><i style="width:' + Math.max(1, Math.round(r.v / max * 100)) + '%"></i></span><span class="v">' + esc(r.text) + '</span></div>';
    }).join('') + '</div>';
  }
  function card(title, body, sub) { return '<section class="st-card"><h2>' + esc(title) + '</h2>' + (sub ? '<p class="st-sub">' + esc(sub) + '</p>' : '') + body + '</section>'; }

  // ── the team ──────────────────────────────────────────────────────────────────────────────────────────────────
  function slow(d) {
    if (!d.slow.length) return card('Where Wren slows people down', '<p class="st-none">Nothing stands out in these ' + d.weeks + ' weeks. A slow spot needs to have caught at least four different people.</p>');
    return card('Where Wren slows people down', '<ol class="st-slow">' + d.slow.map(function (s) {
      return '<li><p class="w">' + esc(s.text) + '.</p><p class="m">' + n(s.people, 'person', 'people') + ', ' + n(s.times, 'time') + ' in ' + n(d.weeks, 'week') + '</p><p class="s"><strong>Worth trying:</strong> ' + esc(s.try) + '</p></li>';
    }).join('') + '</ol>', 'Things to fix in Wren, not in people. Nothing here says who.');
  }
  function load(d) {
    var t = '<div class="st-tiles"><div><b>' + d.minutes_each_day + ' min</b><span>each person, each open day' + (d.before ? ', ' + than(d.minutes_each_day, d.before.minutes_each_day) : '') + '</span></div>'
      + '<div><b>' + hrs(d.hours) + '</b><span>the whole team, ' + n(d.people, 'person', 'people') + ', ' + n(d.days, 'open day') + '</span></div>'
      + '<div><b>' + (d.outside.few ? 'Very little' : d.outside.share + '%') + '</b><span>outside ' + esc(d.outside.open) + ' to ' + esc(d.outside.close) + (d.outside.few ? '' : ': ' + hrs(d.outside.hours) + ', ' + n(d.outside.people, 'person', 'people')) + '</span></div></div>';
    if (!d.outside.few && d.outside.share >= 5) t += '<p class="st-flag">⚠️ Work is spilling into evenings or weekends. Ask the team what could wait, or who needs time off the floor.</p>';
    return card('How much, and when', t + week(d));
  }
  function week(d) {
    var hs = d.week.map(function (c) { return c.h; }), max = Math.max.apply(null, d.week.map(function (c) { return c.minutes || 0; }).concat([1]));
    if (!hs.length) return '';
    var lo = Math.min.apply(null, hs), hi = Math.max.apply(null, hs), at = {};
    d.week.forEach(function (c) { at[c.dow + '|' + c.h] = c; });
    var h = '<h3>Across the week</h3><div class="st-week" style="--cols:' + (hi - lo + 1) + '" role="group" aria-label="Minutes in Wren by weekday and hour"><span></span>';
    for (var x = lo; x <= hi; x++) h += '<span class="h">' + (x > 12 ? x - 12 : x) + '</span>';
    [1, 2, 3, 4, 5, 6, 0].forEach(function (dow) {
      if (dow === 6 || dow === 0) { if (!d.week.some(function (c) { return c.dow === dow; })) return; }
      h += '<span class="d">' + DAYS[dow].slice(0, 3) + '</span>';
      for (var y = lo; y <= hi; y++) {
        var c = at[dow + '|' + y], say = DAYS[dow] + ', ' + hour(y) + ' to ' + hour((y + 1) % 24) + ': ' + (!c ? 'none' : c.few ? 'one or two people, so no figure' : 'about ' + n(c.minutes, 'minute') + ' between everybody');
        h += '<button type="button" class="c' + (c && c.few ? ' few' : '') + '" data-say="' + esc(say) + '" aria-label="' + esc(say) + '" title="' + esc(say) + '"' + (c && c.minutes ? ' style="--v:' + Math.round(12 + c.minutes / max * 88) + '%"' : '') + '></button>';
      }
    });
    return h + '</div><p class="st-say" aria-live="polite">Minutes for the whole team on a usual day. Darker is more. Press a square to read it.</p>';
  }
  function where(d) {
    return card('Where the time goes', bars(d.by_area.filter(function (a) { return a.hours > 0; }).map(function (a) { return { name: a.area, v: a.hours, text: hrs(a.hours) + ', ' + a.share + '%' }; }))
      + (d.jobs.length ? '<h3>How long the forms take</h3><div class="st-scroll"><table class="st-table"><thead><tr><th>Form</th><th>Opened</th><th>Usually</th><th>One in four takes over</th></tr></thead><tbody>'
        + d.jobs.map(function (j) { return '<tr><td>' + esc(j.name.replace(/^the /, '').replace(/^./, function (c) { return c.toUpperCase(); })) + '</td><td>' + n(j.times, 'time') + '</td><td>' + j.usual_minutes + ' min</td><td>' + j.long_minutes + ' min</td></tr>'; }).join('') + '</tbody></table></div>' : ''));
  }
  function groups(d) {
    var one = function (title, list) {
      if (!list.length) return '';
      return '<h3>' + title + '</h3>' + bars(list.map(function (g) { return { name: g.name + ' (' + g.people + ')', v: g.minutes_each_day, text: g.minutes_each_day + ' min' }; }))
        + '<ul class="st-most">' + list.map(function (g) { return '<li><strong>' + esc(g.name) + ':</strong> ' + g.most.map(function (m) { return esc(m.area) + ' ' + m.share + '%'; }).join(', ') + '</li>'; }).join('') + '</ul>';
    };
    var h = one('By room', d.by_room) + one('By role', d.by_role);
    return h ? card('Rooms and roles', h, 'Minutes each person, each open day. The number in brackets is how many people. Fewer than ' + d.min_people + ' are added to another group.') : '';
  }
  function got(d) {
    var a = d.finished, b = d.finished_before || {}, li = [];
    var row = function (v, was, one, many, extra) { if (v == null) return; li.push('<li><b>' + v + '</b> ' + esc(v === 1 ? one : many) + (extra ? ', ' + esc(extra) : '') + (was ? '<span> (' + was + ' in the ' + n(d.weeks, 'week') + ' before)</span>' : '') + '</li>'); };
    row(a.observations, b.observations, 'observation finished', 'observations finished', d.minutes_per_observation ? 'about ' + d.minutes_per_observation + ' minutes of the team\'s time each, with reading and next steps' : '');
    row(a.next_steps, b.next_steps, 'next step closed', 'next steps closed');
    row(a.diary, b.diary, 'diary entry', 'diary entries', a.diary_soon != null ? a.diary_soon + '% written within two hours' : '');
    row(a.reports, b.reports, 'report sent', 'reports sent');
    if (a.drafts != null) li.push('<li><b>' + a.drafts + '</b> ' + (a.drafts === 1 ? 'draft' : 'drafts') + ' started and not finished' + (a.drafts_old ? ', ' + a.drafts_old + ' of them older than two weeks' : '') + '</li>');
    return card('What got finished', '<ul class="st-got">' + li.join('') + '</ul>', 'Counts of finished things in the same weeks. More is not better: one good observation beats five thin ones.');
  }
  function trend(d) {
    var w = (d.trend || []).filter(function (x) { return !x.few; });
    if (w.length < 3) return '';
    return card('Week by week', bars(w.map(function (x) { return { name: day(x.week), v: x.hours / x.people, text: Math.round(x.hours / x.people * 60) + ' min, ' + n(x.people, 'person', 'people') }; })), 'Minutes in the week for each person who used Wren.');
  }
  function limits(d) { return '<section class="st-card st-limits"><h2>What this can and cannot tell you</h2><ul>' + d.limits.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></section>'; }

  function team(el) {
    var weeks = 4;
    el.classList.add('st');
    function draw(d) {
      if (!d.on) {
        el.innerHTML = '<section class="st-card"><h2>Time in Wren</h2><p>This shows where Wren slows the team down, when it is used and what gets finished. Nobody is named, and no group is smaller than four people. It is switched off.</p>' + (d.agreed ? '<button type="button" class="st-btn primary" data-on>Switch on the team view</button>' : '<p>It can be switched on once the staff notice below is agreed.</p>') + '</section><div data-notice></div>';
        if (d.agreed) el.querySelector('[data-on]').addEventListener('click', function () { post('/api/staff-analytics/usage/team-view', { on: true }).then(load_).catch(function (e) { alertIn(el, e); }); });
        return notice(el.querySelector('[data-notice]'));
      }
      var h = '<div class="st-top"><label>Last <select data-weeks>' + [2, 4, 8, 12].map(function (w) { return '<option value="' + w + '"' + (w === weeks ? ' selected' : '') + '>' + w + ' weeks</option>'; }).join('') + '</select></label><button type="button" class="st-link" data-off>Switch off</button></div>';
      if (!d.enough) h += '<section class="st-card"><p class="st-none">Fewer than four people used Wren in these weeks, so there is nothing to show without pointing at somebody.</p></section>';
      else h += limits(d) + slow(d) + load(d) + where(d) + got(d) + groups(d) + trend(d);
      el.innerHTML = h + '<div data-notice></div>';
      el.querySelector('[data-weeks]').addEventListener('change', function (e) { weeks = Number(e.target.value); load_(); });
      el.querySelector('[data-off]').addEventListener('click', function () { post('/api/staff-analytics/usage/team-view', { on: false }).then(load_).catch(function (e) { alertIn(el, e); }); });
      var say = el.querySelector('.st-say');
      el.querySelectorAll('.st-week .c').forEach(function (c) { ['click', 'mouseenter', 'focus'].forEach(function (ev) { c.addEventListener(ev, function () { say.textContent = c.dataset.say; }); }); });
      notice(el.querySelector('[data-notice]'));
    }
    function load_() { el.innerHTML = '<p class="st-none">Adding it up…</p>'; return api('/api/staff-analytics/usage/overview?weeks=' + weeks).then(draw).catch(function (e) { el.innerHTML = '<p class="st-none">' + esc(err(e)) + '</p>'; }); }
    return load_();
  }
  function alertIn(el, e) { var p = document.createElement('p'); p.className = 'st-flag'; p.setAttribute('role', 'alert'); p.textContent = err(e); el.appendChild(p); }

  // ── the notice, the assessment and the owner's yes ────────────────────────────────────────────────────────────
  function doc(d) {
    return (d.intro ? '<p>' + esc(d.intro) + '</p>' : '') + d.sections.map(function (s) {
      return '<h3>' + esc(s.h) + '</h3>' + (s.p || []).map(function (p) { return '<p>' + esc(p) + '</p>'; }).join('')
        + (s.list ? '<ol>' + s.list.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ol>' : '')
        + (s.table ? '<div class="st-scroll"><table class="st-table"><thead><tr>' + s.table[0].map(function (c) { return '<th>' + esc(c) + '</th>'; }).join('') + '</tr></thead><tbody>' + s.table.slice(1).map(function (r) { return '<tr>' + r.map(function (c) { return '<td>' + esc(c) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div>' : '')
        + (s.links ? '<ul>' + s.links.map(function (x) { return '<li><a href="' + esc(x[1]) + '" target="_blank" rel="noopener">' + esc(x[0]) + '</a></li>'; }).join('') + '</ul>' : '');
    }).join('');
  }
  function notice(el) {
    return api('/api/staff-analytics/usage/notice').then(function (d) {
      var h = '<section class="st-card"><h2>One person\'s time</h2>';
      if (d.approved) h += '<p>Agreed on ' + esc(day(d.from, true)) + '. It covers days from then on. Pick a reason first: the person sees that you looked, and why.</p><div class="st-pick"><label>Who<select data-who><option value="">Choose…</option></select></label><label>Why<select data-why><option value="">Choose…</option>'
        + Object.keys(d.reasons).map(function (k) { return '<option value="' + k + '">' + esc(d.reasons[k]) + '</option>'; }).join('') + '</select></label><button type="button" class="st-btn primary" data-open>Open</button></div><div data-person aria-live="polite"></div>';
      else h += '<p><strong>Closed.</strong> ' + (d.out_of_date ? 'The notice has changed since it was agreed, so it needs agreeing again.' : 'Staff have to be told before anybody looks at one person\'s time. The notice and the assessment below are drafts.') + '</p>';
      h += '<details class="st-doc"><summary>Read the notice for staff</summary><div class="st-paper"><h3 class="t">' + esc(d.notice.title) + '</h3>' + doc(d.notice) + '</div></details>'
        + '<details class="st-doc"><summary>Read the impact assessment</summary><div class="st-paper"><h3 class="t">' + esc(d.assessment.title) + '</h3>' + doc(d.assessment) + '</div></details>';
      if (!d.approved && d.is_owner) h += '<form class="st-agree"><label><input type="checkbox" data-heard> Staff have seen the notice, and I have heard what they think</label><label class="block">What they said, and what changed (optional)<textarea rows="2" maxlength="600" data-note></textarea></label><label><input type="checkbox" data-read> I have read the impact assessment and agree with it</label><button type="submit" class="st-btn primary">Agree both, and open one person\'s view from today</button><p class="st-sub">The notice then shows in everybody\'s Seed, on My record. No email or message is sent. The Time &amp; activity table closes the same day, because the notice promises that names are only opened one at a time, with a reason.</p><p class="st-flag" hidden role="alert"></p></form>';
      else if (!d.approved) h += '<p class="st-sub">Only the owner can agree it.</p>';
      if (d.approved && d.is_owner) h += '<button type="button" class="st-link" data-stop>Close it again</button>';
      el.innerHTML = h + '</section>';
      var f = el.querySelector('.st-agree');
      if (f) f.addEventListener('submit', function (e) {
        e.preventDefault(); var bad = f.querySelector('[role=alert]'); bad.hidden = true;
        post('/api/staff-analytics/usage/notice', { heard: f.querySelector('[data-heard]').checked, read: f.querySelector('[data-read]').checked, note: f.querySelector('[data-note]').value }).then(function () { location.reload(); }).catch(function (x) { bad.textContent = err(x); bad.hidden = false; });
      });
      var stop = el.querySelector('[data-stop]'); if (stop) stop.addEventListener('click', function () { post('/api/staff-analytics/usage/notice', { withdraw: true }).then(function () { location.reload(); }).catch(function (x) { alertIn(el, x); }); });
      if (!d.approved) return;
      var who = el.querySelector('[data-who]'), out = el.querySelector('[data-person]');
      api('/api/staff-analytics/usage/people').then(function (p) { who.insertAdjacentHTML('beforeend', p.people.map(function (x) { return '<option value="' + x.id + '">' + esc(x.name) + '</option>'; }).join('')); });
      el.querySelector('[data-open]').addEventListener('click', function () {
        var why = el.querySelector('[data-why]').value;
        if (!who.value || !why) { out.innerHTML = '<p class="st-flag">Choose who, and why.</p>'; return; }
        out.innerHTML = '<p class="st-none">Opening…</p>';
        api('/api/staff-analytics/usage/one/' + who.value + '?weeks=12&reason=' + encodeURIComponent(why)).then(function (m) { out.innerHTML = '<h3>' + esc(m.subject.name) + '</h3>' + person(m); }).catch(function (x) { out.innerHTML = '<p class="st-flag">' + esc(err(x)) + '</p>'; });
      });
    }).catch(function () { el.innerHTML = ''; });
  }

  // ── one person: the same picture for them and for a manager ───────────────────────────────────────────────────
  function person(m) {
    var areas = Object.keys(m.by_area).filter(function (a) { return m.by_area[a].hours > 0; }).sort(function (a, b) { return m.by_area[b].hours - m.by_area[a].hours; });
    if (!areas.length) return '<p class="st-none">Nothing recorded since ' + esc(day(m.range.from)) + '.</p>';
    var f = m.finished || {}, bits = [];
    if (f.observations) bits.push(n(f.observations, 'observation') + ' finished'); if (f.diary) bits.push(n(f.diary, 'diary entry', 'diary entries')); if (f.next_steps) bits.push(n(f.next_steps, 'next step') + ' closed'); if (f.reports) bits.push(n(f.reports, 'report') + ' sent'); if (f.drafts) bits.push(n(f.drafts, 'draft') + ' waiting to be finished');
    return '<p>' + hrs(m.total_hours) + ' in Wren over ' + n(m.days_used, 'day') + ', ' + esc(day(m.range.from)) + ' to ' + esc(day(m.range.to)) + '.' + (bits.length ? ' In that time: ' + esc(bits.join(', ')) + '.' : '') + '</p>'
      + bars(areas.map(function (a) { return { name: a, v: m.by_area[a].hours, text: hrs(m.by_area[a].hours) }; }))
      + '<details class="st-doc"><summary>Week by week</summary>' + bars(m.weekly.map(function (w) { return { name: day(w.week_start), v: w.total_hours, text: hrs(w.total_hours) }; })) + '</details><p class="st-sub">' + esc(m.note) + '</p>';
  }
  function mine(el) {
    el.classList.add('st');
    return api('/api/my-time/wren').then(function (d) {
      if (!d.on) return;                                       // the staff notice is not agreed: nothing is shown at all
      var all = document.getElementById('mt-wren-all'); if (all) all.hidden = false;
      el.innerHTML = '<section class="st-card">' + person(d.mine)
        + '<h3>Who has looked</h3>' + (d.looks.length ? '<ul class="st-looks">' + d.looks.map(function (x) { return '<li>' + esc(x.who) + ', ' + esc(day(x.at, true)) + ': ' + esc(x.why.toLowerCase()) + '</li>'; }).join('') + '</ul>' : '<p class="st-sub">Nobody but you.</p>')
          + '<details class="st-doc"><summary>How this is recorded, and your rights</summary><div class="st-paper">' + doc(d.notice) + '</div></details></section>';
    }).catch(function () { /* the rest of the page does not depend on this */ });
  }
  // Roost → Staff performance. The tab shows itself only to somebody who has something to do or see in it: the owner while the
  // notice waits to be read, every manager once it is agreed. Then today's named table steps aside.
  function tab(btn, el) {
    if (!btn || !el) return;
    api('/api/staff-analytics/usage/notice').then(function (d) {
      if (!d.approved && !d.is_owner) return;
      if (!d.approved) btn.textContent = 'Staff notice (draft)';
      else { var old = document.querySelector('.sp-tab[data-sptab="usage"]'); if (old) old.style.display = 'none'; }
      btn.style.display = '';
      var shown = false; btn.addEventListener('click', function () { if (!shown) { shown = true; team(el); } });
      if (/wrentime/.test(location.hash)) btn.click();
    }).catch(function () { /* no permission, or not set up: the page is as it was */ });
  }
  window.WrenScreenTime = { team: team, mine: mine, tab: tab };
})();
