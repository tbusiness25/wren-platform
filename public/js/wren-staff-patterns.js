/* b754 (15 Dec 2026) — Roost → Staff → Patterns. Changes in a person's own usual that are worth a supportive
   check-in. API /api/staff-patterns (managers only, Roost only). Nothing here creates a warning, an HR letter or a
   performance flag: the only writes are "add to their next supervision" and "this absence is protected". */
(function () {
  'use strict';
  var api = function (path, opt) { return window.Wren.api('/api/staff-patterns' + path, opt); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var errText = function (e) { return (e && (e.message || e.error)) || 'Something went wrong. Try again.'; };
  var AREA = { late: 'Arriving', early: 'Leaving', absence: 'Absence', observations: 'Observations' };
  var CAT = { sick: 'Sick', family: 'Family', other: 'Other', protected: 'Protected', compassionate: 'Compassionate' };
  function fmtDay(ymd) { var d = new Date(String(ymd).slice(0, 10) + 'T12:00:00Z'); return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); }

  function mount(root) {
    var want = (location.hash.match(/staff=([\d,]+)/) || [])[1] || '';
    var showAll = /all=1/.test(location.hash);
    root.innerHTML =
      '<h1>Patterns</h1>' +
      '<p class="sl-sub">Changes in someone\'s own usual that may be worth a kind word: arriving late, leaving early, absence patterns, and observations. Each person is compared with themselves, not with colleagues. Managers only.</p>' +
      '<section class="sl-card sp-fair" aria-label="Before you act"><p><strong>Ask first, and offer support.</strong> Lateness, absence or lower output can come from caring responsibilities, health or disability. Two things changing together are happening at the same time; that does not tell you why.</p>' +
      '<p>Nothing here is a warning, and Wren never creates one from this page. Absence that may be protected (disability, pregnancy, bereavement, medical appointments, dependants\' leave, maternity, paternity and parental leave) is left out of every count.</p></section>' +
      '<div id="sp-team"></div>' +
      '<div class="sp-bar"><button type="button" class="sl-btn small" id="sp-toggle"></button><span class="sp-count" id="sp-count"></span></div>' +
      '<div id="sp-list"><p class="sl-empty">Working it out…</p></div>' +
      '<details class="sl-card sp-more"><summary>How Wren works this out</summary><ul class="sp-notes" id="sp-notes"></ul></details>';
    var toggle = root.querySelector('#sp-toggle');
    function setToggle() { toggle.textContent = want ? 'Show everyone with a change' : (showAll ? 'Only people with a change' : 'Show everyone'); }
    toggle.addEventListener('click', function () { if (want) { want = ''; history.replaceState(null, '', '#'); } else showAll = !showAll; setToggle(); load(); });
    setToggle();

    function load() {
      var list = root.querySelector('#sp-list');
      list.innerHTML = '<p class="sl-empty">Working it out…</p>';
      var q = want ? '?ids=' + encodeURIComponent(want) : (showAll ? '?all=1' : '');
      api('/' + q).then(function (d) {
        root.querySelector('#sp-count').textContent = d.with_changes + ' of ' + d.counted + ' people have a change worth a look' + (d.policy_asks ? '; our absence policy asks us for a conversation with ' + d.policy_asks : '') + (d.supervisions_overdue ? '; ' + d.supervisions_overdue + ' supervisions overdue' : '') + '.';
        root.querySelector('#sp-notes').innerHTML = (d.notes || []).concat(['Windows: last 4 weeks, last 12 weeks, and their usual (weeks 5 to 26 before today). Absence patterns look at 12 months.', 'Chance figures say how often it would happen if days off fell at random on the days they work.']).map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('');
        root.querySelector('#sp-team').innerHTML = want ? '' : team(d.team);
        list.innerHTML = '';
        if (!d.people.length) { list.innerHTML = '<div class="sl-card"><p class="sl-empty">Nothing worth a look right now.</p></div>'; return; }
        d.people.forEach(function (p) { list.appendChild(card(p)); });
      }).catch(function (e) { list.innerHTML = '<div class="sl-warn">' + esc(errText(e)) + '</div>'; });
    }
    load();
  }

  // 24 Dec 2026 — the whole team before any one person: the time of year, the rooms, and the chats we owe people.
  function team(t) {
    if (!t) return '';
    var s = t.season || {}, h = '<section class="sl-card sp-team"><h2>The team first</h2>';
    if (s.text) {
      h += '<p>' + esc(s.text) + '</p>';
      var max = Math.max.apply(null, s.by_month.map(function (m) { return m.usual; }).concat([1])), now = s.month;
      h += '<div class="sp-year" role="img" aria-label="Usual sickness spells in each month: ' + esc(s.by_month.map(function (m) { return m.month + ' ' + m.usual; }).join(', ')) + '">' +
        s.by_month.map(function (m) { return '<span class="sp-mo' + (m.month === now ? ' now' : '') + '"><b>' + Math.round(m.usual) + '</b><i style="height:' + Math.max(3, Math.round(m.usual / max * 56)) + 'px"></i><small>' + esc(m.month.slice(0, 3)) + '</small></span>'; }).join('') + '</div>' +
        '<p class="sl-note">Usual number of spells of sickness starting in each month, over the last ' + s.years + ' years. This month is outlined.</p>';
    } else h += '<p>Not enough history yet to say what is usual for the time of year.</p>';
    if (t.rooms && t.rooms.length) h += '<h3>By room</h3><ul class="sp-facts">' + t.rooms.map(function (r) { return '<li' + (r.going_round ? ' class="sp-look"' : '') + '><strong>' + esc(r.room || 'Room ' + r.room_id) + ':</strong> ' + esc(r.text) + '</li>'; }).join('') + '</ul>';
    if (t.chats && t.chats.text) h += '<h3>Return-to-work chats</h3><p>' + esc(t.chats.text) + ' <a href="/sickness-line.html">Open the sickness line</a></p>';
    if (t.waves && t.waves.length) h += '<details class="sp-more"><summary>Weeks when illness was going round (' + t.waves.length + ')</summary><ul class="sp-facts">' + t.waves.map(function (w) { return '<li>' + esc(w.text) + '</li>'; }).join('') + '</ul></details>';
    return h + '<p class="sl-note">' + esc((t.checked || {}).text || '') + '</p></section>';
  }

  // Absence for one person. The innocent explanations are drawn first, always open; the dates come last.
  function absence(a) {
    if (!a || !a.spells.length) return '';
    var li = function (x) { return '<li>' + esc(x) + '</li>'; };
    return '<div class="sp-abs-read">' +
      '<h3>Read this first</h3><ul class="sp-innocent">' + a.innocent.map(li).join('') + '</ul>' +
      (a.stands_out.length ? '<h3>What luck does not explain</h3><ul class="sp-facts">' + a.stands_out.map(function (t) { return '<li>' + esc(t.label) + '. By luck: ' + esc(t.once_in) + '.' + (t.dates && t.dates.length ? ' <span class="sp-dates">The dates: ' + esc(t.dates.map(function (d) { return new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); }).join(', ')) + '.</span>' : '') + '</li>'; }).join('') + '</ul>' : '') +
      (a.could_be_chance.length ? '<details class="sp-more"><summary>Looked at, and could easily be chance (' + a.could_be_chance.length + ')</summary><ul class="sp-facts">' + a.could_be_chance.map(function (t) { return li(t.label); }).join('') + '</ul></details>' : '') +
      (a.steps.length ? '<h3>What to do</h3><ol class="sl-steps sp-todo">' + a.steps.map(li).join('') + '</ol>' : '') +
      (a.openers.length ? '<details class="sp-more"><summary>Ways to open the conversation</summary><ul class="sp-facts">' + a.openers.map(li).join('') + '</ul></details>' : '') +
      '<details class="sp-more"><summary>Each spell, newest first (' + a.spells.length + ')</summary><ul class="sp-facts">' + a.spells.map(function (s) {
        return '<li>' + esc(s.start === s.end ? fmtDay(s.start) : fmtDay(s.start) + ' to ' + fmtDay(s.end)) + ' (' + s.days + ' working day' + (s.days === 1 ? '' : 's') + ')' +
          (s.several_off ? ': several people were ill that week' : (s.next_to.length ? ': next to ' + esc(s.next_to.join(', ')) : '')) + '</li>'; }).join('') + '</ul></details></div>';
  }

  function card(p) {
    var c = document.createElement('section');
    c.className = 'sl-card sp-person';
    c.id = 'staff-' + p.staff_id;
    var flags = p.flags.map(function (f) {
      var label = f.label;
      if (f.with_staff_id && f.with_name) label = label.replace('staff ' + f.with_staff_id, f.with_name);
      return '<li><span class="sp-area">' + esc(AREA[f.area] || f.area) + '</span>' + esc(label) + '</li>';
    }).join('');
    c.innerHTML =
      '<h2>' + esc(p.name) + ' <span class="sp-role">' + esc((p.role || '').replace(/_/g, ' ')) + '</span></h2>' +
      (flags ? '<ul class="sp-flags">' + flags + '</ul>' : '<p class="sl-empty">No pattern worth a look.</p>') +
      absence(p.absence) +
      (p.together ? '<p class="sp-together">' + esc(p.together) + '</p>' : '') +
      (p.suggested_step ? '<p class="sp-step">Suggested next step: ' + esc(p.suggested_step) + '</p>' : '') +
      '<details class="sp-more"><summary>The facts</summary><ul class="sp-facts">' +
        p.facts.concat(p.context).map(function (t) { return '<li>' + esc(t) + '</li>'; }).join('') + '</ul></details>' +
      '<details class="sp-more sp-absences"><summary>Their absences (mark protected ones)</summary><div class="sp-abs-box"><p class="sl-empty">Open to load.</p></div></details>' +
      '<div class="sp-btns">' +
        (p.flags.length ? '<button type="button" class="sl-btn primary small" data-act="agenda">Add to their next supervision</button>' : '') +
        (p.agenda_points_waiting ? '<span class="sl-pill ok">' + p.agenda_points_waiting + ' point' + (p.agenda_points_waiting === 1 ? '' : 's') + ' waiting for their next supervision</span>' : '') +
      '</div><div class="sl-msg" role="status" aria-live="polite"></div>';
    var msg = c.querySelector('.sl-msg');
    var btn = c.querySelector('[data-act="agenda"]');
    if (btn) btn.addEventListener('click', function () {
      btn.disabled = true;
      var detail = p.flags.map(function (f) { return f.label; }).join('. ') + '. Talk it through; ask if anything has changed for them, and what would help.';
      api('/' + p.staff_id + '/agenda', { method: 'POST', body: { title: 'Check-in: how are things going?', detail: detail } })
        .then(function (r) { msg.className = 'sl-msg ok'; msg.textContent = r.existed ? 'Already on their next supervision.' : (r.message || 'Added.'); btn.textContent = 'On their next supervision'; })
        .catch(function (e) { btn.disabled = false; msg.className = 'sl-msg err'; msg.textContent = errText(e); });
    });
    var det = c.querySelector('.sp-absences');
    det.addEventListener('toggle', function () { if (det.open && !det._loaded) { det._loaded = true; absences(p, det.querySelector('.sp-abs-box')); } });
    return c;
  }

  function absences(p, box) {
    box.innerHTML = '<p class="sl-empty">Loading…</p>';
    api('/' + p.staff_id + '/absences').then(function (d) {
      if (!d.absences.length) { box.innerHTML = '<p class="sl-empty">No unplanned absence in the last 12 months.</p>'; return; }
      box.innerHTML = '<p class="sl-note">Category only. Mark an absence protected if it was disability-related, pregnancy-related or dependants\' leave; it then leaves every count.</p>' +
        '<table class="sp-abs"><thead><tr><th scope="col">Dates</th><th scope="col">Category</th><th scope="col">From</th><th scope="col">Protected</th></tr></thead><tbody>' +
        d.absences.map(function (a, i) {
          var dates = a.start_date === a.end_date ? fmtDay(a.start_date) : fmtDay(a.start_date) + ' to ' + fmtDay(a.end_date);
          var sel = a.protected_by_type ? 'Yes: this kind of leave is always left out' : '<select aria-label="Protected reason for ' + esc(dates) + '" data-i="' + i + '">' +
            [['', 'No'], ['disability', 'Disability-related'], ['pregnancy', 'Pregnancy-related'], ['dependants', 'Dependants\' leave']].map(function (o) {
              return '<option value="' + o[0] + '"' + ((a.protected_reason || '') === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>';
          return '<tr><td>' + esc(dates) + '</td><td>' + esc(CAT[a.category] || a.category) + '</td><td>' + (a.source === 'hr_absences' ? 'BrightHR' : 'Wren') + '</td><td>' + sel + '</td></tr>';
        }).join('') + '</tbody></table><div class="sl-msg" role="status" aria-live="polite"></div>';
      var m = box.querySelector('.sl-msg');
      box.querySelectorAll('select').forEach(function (s) {
        s.addEventListener('change', function () {
          var a = d.absences[Number(s.getAttribute('data-i'))];
          api('/protected', { method: 'POST', body: { source: a.source, absence_id: a.id, reason: s.value || null } })
            .then(function () { m.className = 'sl-msg ok'; m.textContent = 'Saved. Reload the page to see the counts without it.'; })
            .catch(function (e) { m.className = 'sl-msg err'; m.textContent = errText(e); });
        });
      });
    }).catch(function (e) { box.innerHTML = '<div class="sl-warn">' + esc(errText(e)) + '</div>'; });
  }

  window.WrenStaffPatterns = { mount: mount };
})();
