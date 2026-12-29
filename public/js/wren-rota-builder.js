/* b712 — Roost → Rota → "Build next week". Self-contained panel: build a draft to the statutory ratios,
 * read the half-hour check, change a shift (and say why), see what Wren learnt, publish.
 * Adds itself to rota.html through #btn-build-next and #rb-panel; changes nothing else on the page. */
(function () {
  'use strict';
  var panel, btn, ws = null, view = null, openDay = null, busy = false;
  var DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  var WORD = { met: 'Met', tight: 'Tight', short: 'SHORT', unknown: 'Not known', closed: 'Closed', unchecked: 'Not known', none: '' };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var iso = function (d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  var monday = function (d, weeks) { var x = new Date(d); x.setHours(12, 0, 0, 0); x.setDate(x.getDate() - ((x.getDay() + 6) % 7) + 7 * (weeks || 0)); return iso(x); };
  var nice = function (d) { return new Date(d + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }); };
  var msg = function (e) { return (e && (e.message || e.error)) || 'Something went wrong'; };

  var CSS = '#rb-panel{background:var(--c-surface);border:1px solid var(--c-border);border-radius:14px;padding:16px;margin-bottom:16px;color:var(--c-text);min-width:0}'
    + '#rb-panel h3{margin:18px 0 8px;font-size:14px}#rb-panel .rb-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}'
    + '#rb-panel .rb-muted{color:var(--c-muted);font-size:12px;line-height:1.5}'
    + '#rb-panel button.rb{min-height:36px;padding:6px 12px;border-radius:9px;border:1px solid var(--c-border);background:var(--c-surface);color:var(--c-text);cursor:pointer;font-size:13px;font-weight:600}'
    + '#rb-panel button.rb.main{border-color:var(--c-blue);border-width:2px}#rb-panel button.rb:disabled{opacity:.5;cursor:default}'
    + '#rb-panel input,#rb-panel select{min-height:34px;border-radius:8px;border:1px solid var(--c-border);background:var(--c-surface);color:var(--c-text);padding:4px 8px;font-size:13px;max-width:100%}'
    + '#rb-panel .pill{display:inline-block;padding:2px 9px;border-radius:99px;font-size:11px;font-weight:800;border:1px solid var(--c-border);color:var(--c-text);white-space:nowrap}'
    + '#rb-panel .v-met{background:color-mix(in srgb,var(--c-ok) 22%,var(--c-surface))}#rb-panel .v-tight{background:color-mix(in srgb,var(--c-warn) 24%,var(--c-surface))}'
    + '#rb-panel .v-short{background:color-mix(in srgb,var(--c-danger) 28%,var(--c-surface));border-color:var(--c-danger)}'
    + '#rb-panel .v-unknown,#rb-panel .v-unchecked{background:repeating-linear-gradient(45deg,var(--c-surface),var(--c-surface) 4px,color-mix(in srgb,var(--c-muted) 18%,var(--c-surface)) 4px,color-mix(in srgb,var(--c-muted) 18%,var(--c-surface)) 8px)}'
    + '#rb-panel details.day{border:1px solid var(--c-border);border-radius:10px;margin-bottom:8px;padding:0 12px}#rb-panel details.day>summary{cursor:pointer;padding:10px 0;display:flex;gap:10px;align-items:center;flex-wrap:wrap;font-weight:700}'
    + '#rb-panel .scroll{overflow-x:auto;max-width:100%}#rb-panel table{border-collapse:collapse;font-size:12px}#rb-panel th,#rb-panel td{border:1px solid var(--c-border);padding:4px 6px;text-align:left;color:var(--c-text)}'
    + '#rb-panel table.strip td{text-align:center;min-width:36px;font-variant-numeric:tabular-nums}#rb-panel table.strip th{white-space:nowrap}'
    + '#rb-panel ul.facts{margin:8px 0;padding-left:18px;font-size:13px;line-height:1.55}#rb-panel li.l-short{font-weight:700}'
    + '#rb-panel .note{border-left:4px solid var(--c-blue);padding:8px 12px;margin:10px 0;font-size:13px}';

  function api(method, path, body) {
    var o = { method: method };
    if (body !== undefined) o.body = JSON.stringify(body);
    return Wren.api('/api/rota' + path, o);
  }
  function say(t, bad) { if (typeof showToast === 'function') showToast(t, bad); else if (window.Wren && Wren.toast) Wren.toast(t, bad ? 'error' : 'success'); }
  function gridTo(week) { try { if (typeof loadWeek === 'function') { weekStart = week; loadWeek(); } } catch (e) { /* page without the grid */ } }

  async function load() {
    panel.querySelector('#rb-body').innerHTML = '<div class="rb-muted">Checking the week…</div>';
    try { view = await api('GET', '/builder/week/' + ws); render(); }
    catch (e) { panel.querySelector('#rb-body').innerHTML = '<div class="note">' + esc(msg(e)) + '</div>'; }
  }

  async function build(replace) {
    if (busy) return; busy = true;
    var b = panel.querySelector('#rb-build'); b.disabled = true; b.textContent = 'Building…';
    try {
      var r = await api('POST', '/builder/week/' + ws + '/build', { replace: !!replace });
      say('Draft built: ' + r.shifts_created + ' shifts. Nothing is published.');
      gridTo(ws); await load();
    } catch (e) {
      if (e && e.error === 'rota_exists' && confirm('There is already a draft for the week of ' + nice(ws) + '.\nReplace it? (The old shifts are kept with the build.)')) { busy = false; return build(true); }
      if (!(e && e.error === 'rota_exists')) say(msg(e), true);
    } finally { busy = false; b = panel.querySelector('#rb-build'); if (b) { b.disabled = false; b.textContent = 'Build the week of ' + nice(ws); } }
  }

  function strip(d) {
    if (!d.rooms.length) return '';
    var head = '<tr><th>Room</th>' + d.firstAid.map(function (s) { return '<th>' + (s.t.slice(3) === '00' ? esc(s.t.slice(0, 2)) : '·') + '</th>'; }).join('') + '</tr>';
    var rows = d.rooms.map(function (r) {
      return '<tr><th>' + esc(r.name) + '</th>' + r.slots.map(function (s) {
        var cls = s.qual === 'fail' ? 'short' : s.status;
        var mark = s.status === 'none' ? '' : s.on + '/' + s.required;
        var flag = s.qual === 'fail' ? ' Q' : s.qual === 'unknown' ? ' ?' : s.status === 'short' ? ' !' : s.status === 'tight' ? ' =' : '';
        var tip = r.name + ' ' + s.t + ': ' + s.children + ' children (' + s.bands.under2 + ' under 2, ' + s.bands.two + ' aged 2, ' + s.bands.threePlus + ' 3+), ' + s.on + ' staff, ' + s.required + ' needed. ' + WORD[s.status] + (s.qual === 'fail' ? '. Qualifications not met' : s.qual === 'unknown' ? '. Qualifications not known' : '') + (s.ratio13 ? '. 1:13 applied' : '');
        return '<td class="' + (cls === 'none' ? '' : 'v-' + cls) + '" title="' + esc(tip) + '" aria-label="' + esc(tip) + '" data-status="' + s.status + '">' + mark + flag + '</td>';
      }).join('') + '</tr>';
    }).join('');
    var fa = '<tr><th>Paediatric first aid</th>' + d.firstAid.map(function (s) {
      return '<td class="' + (s.state === 'pass' ? 'v-met' : s.state === 'fail' ? 'v-short' : s.state === 'unknown' ? 'v-unknown' : '') + '">' + (s.state === 'pass' ? '✓' : s.state === 'fail' ? '✗' : s.state === 'unknown' ? '?' : '') + '</td>';
    }).join('') + '</tr>';
    return '<div class="scroll"><table class="strip">' + head + rows + fa + '</table></div><div class="rb-muted">Staff in the room / staff needed. ! short · = exactly the minimum · Q qualification rule not met · ? not known.</div>';
  }

  function shiftEditor(d, locked) {
    if (!d.shifts || !d.shifts.length) return '';
    var rooms = view.report.rooms;
    var rows = d.shifts.map(function (s) {
      var dis = locked ? ' disabled' : '';
      return '<tr data-shift="' + s.id + '"><td>' + esc(s.name) + (s.counts ? '' : ' <span class="rb-muted">(not in ratio)</span>') + '</td>'
        + '<td><select data-f="room_id" aria-label="Room for ' + esc(s.name) + '"' + dis + '><option value="">—</option>' + rooms.map(function (r) { return '<option value="' + r.id + '"' + (r.id === s.room_id ? ' selected' : '') + '>' + esc(r.name) + '</option>'; }).join('') + '</select></td>'
        + '<td><input type="time" data-f="planned_start" value="' + esc(s.start) + '" aria-label="Start"' + dis + '></td><td><input type="time" data-f="planned_end" value="' + esc(s.end) + '" aria-label="Finish"' + dis + '></td>'
        + '<td><input type="time" data-f="lunch" value="' + esc(s.lunch || '') + '" aria-label="Lunch starts"' + dis + '></td>'
        + '<td>' + s.covers.map(function (c) { var r = rooms.find(function (x) { return x.id === c.room_id; }); return esc((r ? r.name : '') + ' ' + c.from + '–' + c.to); }).join('<br>') + '</td>'
        + '<td><input data-f="reason" placeholder="Why? (optional)" aria-label="Why this change" maxlength="300"' + dis + '></td>'
        + '<td><button type="button" class="rb" data-act="save-shift"' + dis + '>Save</button></td></tr>';
    }).join('');
    return '<div class="scroll"><table><tr><th>Who</th><th>Room</th><th>Start</th><th>Finish</th><th>Lunch</th><th>Covers</th><th>Why</th><th></th></tr>' + rows + '</table></div>';
  }

  function render() {
    var r = view.report, wk = view.week, b = view.build, s = view.settings;
    var locked = !!(wk && wk.published);
    var has = view.has_shifts;
    var html = '<div class="rb-row"><strong>Week of ' + esc(nice(ws)) + '</strong> '
      + (has ? '<span class="pill v-' + r.verdict + '" id="rb-verdict">' + WORD[r.verdict] + '</span>' : '<span class="pill">No rota yet</span>')
      + ' <span class="pill">' + (locked ? 'Published, version ' + wk.version : wk && wk.version ? 'Being edited (staff see version ' + wk.version + ')' : has ? 'Draft: staff cannot see it' : 'Not built') + '</span></div>';
    html += '<div class="rb-muted">Ratios used: under 2 1:' + r.ratios.under2 + ', aged 2 1:' + r.ratios.two + ', 3 and over 1:' + r.ratios.threePlus + (r.ratio13_staff_id ? ' (1:13 where the named teacher is in the room)' : '') + '. Checked every half hour, 08:00–18:00, lunches included.</div>';
    if (b && b.summary) {
      if (b.summary.note) html += '<div class="note"><strong>Wren’s note (local model)</strong><br>' + esc(b.summary.note) + '</div>';
      if ((b.summary.habits || []).length) html += '<div class="rb-muted">Habits used: ' + b.summary.habits.map(esc).join('; ') + '.</div>';
      if ((b.summary.habits_dropped || []).length) html += '<div class="rb-muted">Habits set aside because they would have cost a ratio: ' + b.summary.habits_dropped.map(esc).join(', ') + '.</div>';
    }
    if (r.warnings.length) html += '<details><summary class="rb-muted">' + r.warnings.length + ' thing(s) Wren could not be sure of</summary><ul class="facts">' + r.warnings.map(function (w) { return '<li>' + esc(w) + '</li>'; }).join('') + '</ul></details>';

    html += '<h3>Day by day</h3>';
    r.days.forEach(function (d) {
      var v = d.closed ? 'closed' : has ? d.verdict : 'unknown';
      var open = openDay === d.date || (openDay === null && has && v === 'short');
      html += '<details class="day" data-day="' + d.date + '"' + (open ? ' open' : '') + '><summary>' + esc(d.label) + ' <span class="pill v-' + v + '">' + (has || d.closed ? WORD[v] : 'Not built') + '</span></summary>';
      if (d.closed) html += '<p class="rb-muted">' + esc(d.closed) + '</p>';
      else {
        html += (d.lines.length ? '<ul class="facts">' + d.lines.map(function (l) { return '<li class="l-' + l.level + '">' + esc(l.text) + '</li>'; }).join('') + '</ul>' : '<p class="rb-muted">Every rule met, with someone spare.</p>')
          + (d.suggestions || []).map(function (x) { return '<p class="rb-muted">' + esc(x) + '</p>'; }).join('')
          + ((d.away || []).length ? '<p class="rb-muted">Away: ' + d.away.map(function (a) { return esc(a.name + ' (' + a.why + ')'); }).join(', ') + '</p>' : '')
          + strip(d) + '<div style="margin:10px 0">' + shiftEditor(d, locked) + '</div>';
      }
      html += '</details>';
    });

    if (r.staff.length) {
      var pay = r.total_cost !== undefined;
      html += '<h3>Hours against contract</h3><div class="scroll"><table id="rb-hours"><tr><th>Who</th><th>Rostered</th><th>Contract</th><th>Difference</th><th>Days away</th>' + (pay ? '<th>Cost</th>' : '') + '</tr>'
        + r.staff.map(function (p) { return '<tr><td>' + esc(p.name) + '</td><td>' + p.hours + ' h</td><td>' + (p.contract == null ? 'not known' : p.contract + ' h') + '</td><td>' + (p.difference == null ? '—' : (p.difference > 0 ? '+' : '') + p.difference + ' h') + '</td><td>' + p.absent_days + '</td>' + (pay ? '<td>' + (p.cost == null ? 'no rate' : '£' + p.cost.toFixed(2)) + '</td>' : '') + '</tr>'; }).join('')
        + '<tr><th>Total</th><th>' + r.total_hours + ' h</th><th></th><th></th><th></th>' + (pay ? '<th>£' + r.total_cost.toFixed(2) + (r.staff_without_a_rate ? ' + ' + r.staff_without_a_rate + ' without a rate' : '') + '</th>' : '') + '</tr></table></div>';
    }

    if (view.edits.length) {
      html += '<h3>Your changes to the built draft</h3><div class="scroll"><table>' + view.edits.slice(0, 12).map(function (e) {
        return '<tr data-edit="' + e.id + '"><td>' + esc(e.name) + '</td><td>' + esc(e.shift_date) + '</td><td>' + esc(e.field + ': ' + e.old_text + ' → ' + e.new_text) + '</td><td>' + (e.reason ? esc(e.reason) : '<input placeholder="Why? Wren will learn it" aria-label="Why this change" maxlength="300"> <button type="button" class="rb" data-act="why">Save</button>') + '</td></tr>';
      }).join('') + '</table></div>';
    }

    html += '<h3>Wren learnt</h3>' + (view.learnt.length ? '<ul class="facts" id="rb-learnt">' + view.learnt.map(function (l) {
      return '<li data-pref="' + l.id + '">' + (l.source === 'manual' ? 'You told Wren: ' : 'Wren learnt: ') + esc(l.text) + ' <button type="button" class="rb" data-act="forget">Delete</button></li>';
    }).join('') + '</ul>' : '<p class="rb-muted">Nothing yet. The same change in two weeks, or one change with a reason, is remembered.</p>');
    html += '<details><summary class="rb-muted">Add availability or a preference</summary><div class="rb-row" style="margin:8px 0" id="rb-add">'
      + '<select data-f="staff_id" aria-label="Who">' + view.staff_choices.map(function (p) { return '<option value="' + p.id + '">' + esc(p.name) + '</option>'; }).join('') + '</select>'
      + '<select data-f="day_of_week" aria-label="Day">' + DAYS.map(function (n, i) { return '<option value="' + i + '">' + n + '</option>'; }).join('') + '</select>'
      + '<select data-f="kind" aria-label="What"><option value="off">Not available</option><option value="times">Hours (HH:MM-HH:MM)</option><option value="lunch">Lunch at (HH:MM)</option><option value="room">Room (number)</option></select>'
      + '<input data-f="value" placeholder="Value" aria-label="Value"><button type="button" class="rb" data-act="add">Add</button></div></details>';

    html += '<h3>Publishing</h3><p class="rb-muted">Staff have been told it is out by 6 pm every Friday. Publishing locks the week; to change it, unlock, edit and publish again, and only the people affected are told.</p>';
    if (view.changes.length) html += '<ul class="facts" id="rb-changes">' + view.changes.map(function (c) { return '<li>' + esc(c.name + ', ' + c.shift_date) + ': ' + esc(c.old) + ' → ' + esc(c.new) + '</li>'; }).join('') + '</ul>';
    html += '<div class="rb-row">' + (locked ? '<button type="button" class="rb" data-act="unlock">Unlock to change</button>'
      : '<button type="button" class="rb main" data-act="publish"' + (has ? '' : ' disabled') + '>Publish this week</button><button type="button" class="rb" data-act="cover"' + (has ? '' : ' disabled') + '>Re-plan lunches and cover</button>'
        + (wk && wk.version ? '<label class="rb-muted"><input type="checkbox" id="rb-urgent"> Urgent: tell people tonight</label>' : '')) + '</div>';
    var dis = s.can_change ? '' : ' disabled';
    html += '<h3>Settings</h3><div class="rb-row"><label><input type="checkbox" data-set="publish_push"' + (s.publish_push ? ' checked' : '') + dis + '> Send each person their own shifts to their phone when I publish (none between 20:00 and 07:00)</label></div>'
      + '<div class="rb-row"><label><input type="checkbox" data-set="publish_reminder"' + (s.publish_reminder ? ' checked' : '') + dis + '> Remind me at 2 pm on Friday if next week is not published</label></div>'
      + '<div class="rb-row"><label for="rb-13">1:13 for three and over, with this teacher in the room</label><select id="rb-13" data-set="ratio_13_staff_id"' + dis + '><option value="">Off (1:8)</option>' + s.ratio_13_candidates.map(function (c) { return '<option value="' + c.id + '"' + (c.id === s.ratio_13_staff_id ? ' selected' : '') + '>' + esc(c.name) + '</option>'; }).join('') + '</select></div>'
      + (s.can_change ? '' : '<p class="rb-muted">Only the rota approver can change these.</p>');
    panel.querySelector('#rb-body').innerHTML = html;
  }

  async function act(el) {
    var a = el.getAttribute('data-act'), day = el.closest('details.day');
    if (day) openDay = day.getAttribute('data-day');
    try {
      if (a === 'save-shift') {
        var tr = el.closest('tr'), body = {};
        tr.querySelectorAll('[data-f]').forEach(function (i) { body[i.getAttribute('data-f')] = i.value; });
        el.disabled = true;
        var r = await api('POST', '/builder/shift/' + tr.getAttribute('data-shift'), body);
        say(r.unchanged ? 'Nothing changed' : 'Saved. The check has been run again.');
        gridTo(ws); return load();
      }
      if (a === 'why') { var row = el.closest('tr'); var t = row.querySelector('input').value.trim(); if (!t) return; await api('POST', '/builder/edit/' + row.getAttribute('data-edit') + '/reason', { reason: t }); return load(); }
      if (a === 'forget') { await api('DELETE', '/builder/preferences/' + el.closest('li').getAttribute('data-pref')); return load(); }
      if (a === 'add') { var f = {}; panel.querySelectorAll('#rb-add [data-f]').forEach(function (i) { f[i.getAttribute('data-f')] = i.value; }); await api('POST', '/builder/preferences', f); return load(); }
      if (a === 'cover') { el.disabled = true; await api('POST', '/builder/week/' + ws + '/cover', {}); say('Lunches and cover planned again.'); gridTo(ws); return load(); }
      if (a === 'unlock') { if (!confirm('Unlock this week? Staff keep seeing the published version until you publish again.')) return; await api('POST', '/week/' + ws + '/unlock', {}); gridTo(ws); return load(); }
      if (a === 'publish') {
        var v = view.report.verdict;
        var warn = v === 'short' ? 'This week is SHORT somewhere.\n\n' : v === 'unknown' ? 'Some rules cannot be confirmed this week.\n\n' : '';
        if (!confirm(warn + 'Publish the rota for the week of ' + nice(ws) + '?' + (view.settings.publish_push ? ' Each person gets their own shifts.' : ' Staff see it in Seed.'))) return;
        el.disabled = true;
        var u = panel.querySelector('#rb-urgent');
        var p = await api('PUT', '/weeks/' + view.week.id + '/publish', { urgent: !!(u && u.checked) });
        say(p.publication ? 'Published, version ' + p.publication.version + '. ' + p.publication.told.length + ' told.' : 'Published.');
        gridTo(ws); return load();
      }
    } catch (e) {
      el.disabled = false;
      if (e && e.code === 'over_cap') return say('Over a room limit: publish from the button above the grid to ask or give a reason.', true);
      say(msg(e), true);
    }
  }

  function show() {
    if (!panel.hidden) { panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); return; }
    panel.hidden = false; btn.setAttribute('aria-expanded', 'true');
    if (typeof switchTab === 'function') switchTab('active');
    if (!ws) ws = monday(new Date(), 1);
    frame(); load();
  }
  function frame() {
    panel.innerHTML = '<div class="rb-row"><button type="button" class="rb" id="rb-prev" aria-label="Previous week">←</button>'
      + '<button type="button" class="rb main" id="rb-build">Build the week of ' + esc(nice(ws)) + '</button>'
      + '<button type="button" class="rb" id="rb-next" aria-label="Next week">→</button><span class="rb-muted">Makes a draft only. It never publishes.</span></div><div id="rb-body" style="margin-top:12px"></div>';
    panel.querySelector('#rb-build').addEventListener('click', function () { build(false); });
    panel.querySelector('#rb-prev').addEventListener('click', function () { move(-1); });
    panel.querySelector('#rb-next').addEventListener('click', function () { move(1); });
  }
  function move(n) { ws = monday(new Date(ws + 'T12:00:00'), n); openDay = null; frame(); load(); }

  function init() {
    btn = document.getElementById('btn-build-next'); panel = document.getElementById('rb-panel');
    if (!btn || !panel || btn.dataset.ready) return;
    if (!window.Wren || !Wren.user || ['manager', 'deputy_manager', 'admin'].indexOf(Wren.user.role) < 0) return;
    btn.dataset.ready = '1';
    // rc8 gate: the button appears only when the rota builder is switched on (settings.rota_builder_enabled).
    Wren.api('/api/rota/builder-status').then(function (r) { if (r && r.on) { window.__rotaBuilderOn = true; btn.hidden = false; } }).catch(function () {});
    var st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    btn.addEventListener('click', show);
    panel.addEventListener('click', function (e) { var el = e.target.closest('[data-act]'); if (el) act(el); });
    panel.addEventListener('change', async function (e) {
      var el = e.target.closest('[data-set]'); if (!el) return;
      var body = {}; body[el.getAttribute('data-set')] = el.type === 'checkbox' ? el.checked : el.value;
      try { await api('POST', '/builder/settings', body); say('Saved'); load(); } catch (err) { say(msg(err), true); load(); }
    });
    if (new URLSearchParams(location.search).get('build') === '1') show();
  }
  document.addEventListener('wren:ready', init);
  window.addEventListener('load', init);
})();
