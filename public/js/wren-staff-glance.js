/* 774 (N4-016): one member of staff on one screen, for a deputy or manager on Seed. Opened by "View" on the staff list, or /seed/team.html?staff=ID.
 * Reads only what the person signed in may already read, from the same routes the full pages use, and links to those pages for changes.
 * A part they may not see, or that fails, says so in its own card; the rest still shows. */
(function () {
  'use strict';
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var london = function (d) { return (d || new Date()).toLocaleDateString('en-CA', { timeZone: 'Europe/London' }); };
  // a DATE arrives either as '2026-12-26' or as a timestamp for that midnight: read the day in London either way
  var ymd = function (v) { if (!v) return ''; var s = String(v); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : london(new Date(s)); };
  var day = function (v, o) { var y = ymd(v); return y ? new Date(y + 'T12:00:00Z').toLocaleDateString('en-GB', Object.assign({ timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }, o)) : ''; };
  var add = function (y, n) { var d = new Date(y + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  var num = function (n) { return String(Math.round(Number(n || 0) * 100) / 100); };
  var n = function (c, one, many) { return c + ' ' + (c === 1 ? one : many || one + 's'); };
  var hm = function (t) { return String(t || '').slice(0, 5); };
  var TYPE = { annual_leave: 'Annual leave', holiday: 'Annual leave', sickness: 'Sick', sick: 'Sick', toil: 'Time off in lieu', unpaid: 'Unpaid leave', unpaid_leave: 'Unpaid leave', appointment: 'Appointment', training: 'Training' };
  var kind = function (t) { return TYPE[t] || String(t || 'Away').replace(/_/g, ' ').replace(/^./, function (c) { return c.toUpperCase(); }); };
  var row = function (k, v, tone) { return '<div class="sg-row"><span>' + esc(k) + '</span><b' + (tone ? ' class="' + tone + '"' : '') + '>' + v + '</b></div>'; };
  var none = function (t) { return '<p class="sg-none">' + esc(t) + '</p>'; };

  var CSS = '.sg-head{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:0 0 14px}.sg-head h2{margin:0;font-size:1.25rem;flex:1 1 220px}.sg-head small{display:block;font-size:.84rem;font-weight:400;color:var(--c-muted)}'
    + '.sg-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr));gap:12px}.sg-card{background:var(--c-surface);border:1px solid var(--c-border);border-radius:14px;padding:14px;min-width:0}'
    + '.sg-card h3{margin:0 0 8px;font-size:1rem}.sg-row{display:flex;justify-content:space-between;gap:12px;padding:5px 0;border-top:1px solid var(--c-border);font-size:.9rem}.sg-row:first-of-type{border-top:0}.sg-row span{color:var(--c-muted)}.sg-row b{font-weight:600;text-align:right;overflow-wrap:anywhere}'
    + '#staff-glance .sg-head .btn{min-height:44px;display:inline-flex;align-items:center}.sg-head h2:focus{outline:none}.sg-none{margin:4px 0;color:var(--c-muted);font-size:.9rem}.sg-card a.sg-more{display:inline-flex;align-items:center;min-height:44px;font-size:.88rem;font-weight:600}.sg-bad{color:color-mix(in srgb,var(--c-red) 78%,var(--c-text))}.sg-warn{color:color-mix(in srgb,var(--c-amber) 60%,var(--c-text))}.sg-head .btn{min-height:44px}';

  var CARDS = [
    { t: 'This week and next', more: ['Rota', '/rota'], get: function (id) {
        var mon = london(); mon = add(mon, -((new Date(mon + 'T12:00:00Z').getUTCDay() + 6) % 7));
        return Promise.all([Wren.api('/api/rota/week/' + mon), Wren.api('/api/rota/week/' + add(mon, 7)), Wren.api('/api/absence/all')]).then(function (r) {
          var away = (r[2] || []).filter(function (a) { return a.staff_id === id && a.status === 'approved'; });
          var shifts = [].concat(r[0].shifts || [], r[1].shifts || []).filter(function (s) { return s.staff_id === id; }), h = '', any = false;
          for (var i = 0; i < 14; i++) { var d = add(mon, i); if (i % 7 > 4) continue;
            var s = shifts.filter(function (x) { return ymd(x.shift_date) === d && !x.is_absent && !x.is_open; }), a = away.filter(function (x) { return ymd(x.start_date) <= d && ymd(x.end_date || x.start_date) >= d; })[0];
            if (s.length || a) any = true;
            h += row(day(d, { weekday: 'short', year: undefined }), a ? esc(kind(a.absence_type)) + (a.half_day ? ' (half day)' : '') : s.length ? s.map(function (x) { return esc(hm(x.planned_start) + ' to ' + hm(x.planned_end)); }).join('<br>') : '<span style="color:var(--c-muted);font-weight:400">Not on the rota</span>', a ? 'sg-warn' : ''); }
          return any ? h : none('Nothing on the rota for these two weeks yet.'); }); } },
    { t: 'Leave', more: ['Leave and absence', '/absence-mgmt'], get: function (id) { return Wren.api('/api/absence/entitlement/' + id).then(function (e) {
        if (e.not_set) return none(e.not_set_reason || 'Their leave entitlement is not set yet.');
        return row('Left to take', num(e.remaining_days) + ' of ' + n(Number(num(e.total_available_days || e.entitlement_days)), 'day'), Number(e.remaining_days) < 0 ? 'sg-bad' : '') + row('Taken', num(e.taken_days)) + row('Booked', num(e.upcoming_days)) + (Number(e.awaiting_approval_days) ? row('Waiting for an answer', num(e.awaiting_approval_days), 'sg-warn') : '') + row('Leave year ends', day(e.year_end)); }); } },
    { t: 'Sickness, last 12 months', more: ['Leave and absence', '/absence-mgmt'], get: function (id) { return Wren.api('/api/absence/bradford/' + id).then(function (b) {
        return row('Bradford score', esc(b.score), b.rag === 'red' ? 'sg-bad' : b.rag === 'amber' ? 'sg-warn' : '') + row('Times off', b.instances) + row('Days', num(b.days_total))
          + (b.detail || []).slice().sort(function (x, y) { return ymd(x.start) < ymd(y.start) ? 1 : -1; }).slice(0, 4).map(function (d) { return row(day(d.start) + (ymd(d.end) && ymd(d.end) !== ymd(d.start) ? ' to ' + day(d.end, { year: undefined }) : ''), n(Number(num(d.days)), 'day')); }).join(''); }); } },
    { t: 'Training', more: ['CPD matrix', '/seed/team.html?wm=records/cpd-matrix'], get: function (id) { return Wren.api('/api/cpd?staff_id=' + id).then(function (rows) {
        var now = london(), soon = add(now, 60), latest = {};   // the newest certificate for each course decides whether it is in date
        rows = (rows || []).filter(function (r) { return r.staff_id === id; });
        rows.forEach(function (r) { var k = String(r.course_name || '').trim().toLowerCase(), o = latest[k]; if (!o || ymd(r.completion_date) > ymd(o.completion_date)) latest[k] = r; });
        var all = Object.keys(latest).map(function (k) { return latest[k]; }).filter(function (r) { return r.completion_date || r.expiry_date; });
        if (!all.length) return none('No training recorded.');
        var out = all.filter(function (r) { return r.expiry_date && ymd(r.expiry_date) < now; }), due = all.filter(function (r) { return r.expiry_date && ymd(r.expiry_date) >= now && ymd(r.expiry_date) <= soon; });
        return row('Courses', all.length) + out.map(function (r) { return row(r.course_name, 'Ran out ' + esc(day(r.expiry_date)), 'sg-bad'); }).join('') + due.map(function (r) { return row(r.course_name, 'Runs out ' + esc(day(r.expiry_date)), 'sg-warn'); }).join('') + (out.length || due.length ? '' : row('Running out in the next 60 days', 'None')); }); } },
    { t: 'Supervision', more: ['Supervisions', '/supervisions'], get: function (id) { return Wren.api('/api/supervisions?staff_id=' + id).then(function (rows) {
        rows = (rows || []).filter(function (r) { return r.staff_id === id && r.status !== 'cancelled'; });
        var held = rows.filter(function (r) { return r.conducted_date; }).sort(function (a, b) { return ymd(a.conducted_date) < ymd(b.conducted_date) ? 1 : -1; })[0];
        var next = rows.filter(function (r) { return !r.conducted_date && r.status === 'scheduled' && r.scheduled_date; }).sort(function (a, b) { return ymd(a.scheduled_date) > ymd(b.scheduled_date) ? 1 : -1; })[0];
        var due = next ? ymd(next.scheduled_date) : held && ymd(held.next_supervision_date);
        return row('Last one', held ? esc(day(held.conducted_date)) : 'None recorded') + row(next ? 'Booked for' : 'Next due', due ? esc(day(due)) : 'Not set', due && due < london() ? 'sg-bad' : '') + (held && Number(held.outstanding_targets) ? row('Targets still open', Number(held.outstanding_targets)) : ''); }); } },
    { t: 'Time off in lieu', more: ['Time off in lieu', '/toil'], get: function (id) { return Promise.all([Wren.api('/api/toil/all'), Wren.api('/api/toil/staff/' + id)]).then(function (r) {
        var b = (r[0] || []).filter(function (x) { return x.id === id; })[0];
        return row('Balance', b ? n(Number(num(b.balance)), 'hour') : 'Not known', b && Number(b.balance) < 0 ? 'sg-bad' : '') + (r[1] || []).slice(0, 3).map(function (e) { return row(day(e.occurred_on), esc(num(e.hours) + ' h ' + String(e.type || '').replace(/_/g, ' '))); }).join(''); }); } },
    { t: 'Documents', more: ['Documents', '/documents'], get: function (id) { return Wren.api('/api/person-documents?subject_type=staff&subject_id=' + id).then(function (d) {
        var docs = Array.isArray(d) ? d : d.documents || []; if (!docs.length) return none('No documents on file.');
        return docs.slice(0, 6).map(function (x) { return row(x.title || 'Document', x.expires_on || x.expiry_date ? 'Until ' + esc(day(x.expires_on || x.expiry_date)) : esc(day(x.created_at || x.uploaded_at))); }).join('') + (docs.length > 6 ? none('and ' + (docs.length - 6) + ' more') : ''); }); } },
    { t: 'Work details', get: function (id, s) {
        var gone = function (v) { return v && ymd(v) < london() ? 'sg-bad' : ''; };
        return Promise.resolve(row('Contracted hours', s.contracted_hours || s.hours_per_week ? num(s.contracted_hours || s.hours_per_week) + ' a week' : 'Not set') + row('Started', s.contract_start ? esc(day(s.contract_start)) : 'Not set') + (s.contract_end ? row('Contract ends', esc(day(s.contract_end)), gone(s.contract_end)) : '')
          + row('DBS check runs to', s.dbs_expiry ? esc(day(s.dbs_expiry)) : 'Not set', gone(s.dbs_expiry)) + (s.right_to_work_expiry_date ? row('Right to work runs to', esc(day(s.right_to_work_expiry_date)), gone(s.right_to_work_expiry_date)) : '') + row('Qualification', esc(s.qualification || (s.qualification_level ? 'Level ' + s.qualification_level : 'Not set')))
          + ([s.is_dsl && 'Safeguarding lead', s.is_deputy_dsl && 'Deputy safeguarding lead', s.is_first_aider && 'First aider', s.is_send_lead && 'SENCO'].filter(Boolean).map(function (x) { return row('Also', x); }).join(''))); } }
  ];

  var openFor = 0;
  async function open(box, id, onClose) {
    id = Number(id); if (!Number.isInteger(id) || id < 1) return;
    var mine = ++openFor;
    if (!document.getElementById('sg-css')) { var st = document.createElement('style'); st.id = 'sg-css'; st.textContent = CSS; document.head.appendChild(st); }
    box.hidden = false; box.innerHTML = '<p class="sg-none">Loading…</p>';
    var s; try { s = await Wren.api('/api/staff/' + id); } catch (e) { if (mine === openFor) box.innerHTML = '<p class="sg-none">That person could not be loaded.</p>'; return; }
    if (mine !== openFor) return;
    var name = ((s.preferred_name || s.first_name || '') + ' ' + (s.last_name || '')).trim();
    box.innerHTML = '<div class="sg-head"><button class="btn btn-ghost" type="button" data-sg-close>← All staff</button><h2 tabindex="-1">' + esc(name) + '<small>' + esc(s.job_title || String(s.role || '').replace(/_/g, ' ').replace(/^./, function (c) { return c.toUpperCase(); })) + (s.is_active === false ? ' · left' : '') + '</small></h2>'
      + '<a class="btn btn-ghost" href="/seed/team.html?wm=records/performance&staff=' + id + '" target="_top">Performance</a></div><div class="sg-grid">' + CARDS.map(function (c, i) { return '<section class="sg-card" data-c="' + i + '"><h3>' + esc(c.t) + '</h3><div aria-live="polite"><p class="sg-none">Loading…</p></div>' + (c.more ? '<a class="sg-more" href="' + c.more[1] + '" target="_top">' + esc(c.more[0]) + ' →</a>' : '') + '</section>'; }).join('') + '</div>';
    box.querySelector('[data-sg-close]').addEventListener('click', function () { openFor++; box.hidden = true; box.innerHTML = ''; if (onClose) onClose(); });
    box.querySelector('h2').focus({ preventScroll: true }); box.scrollIntoView({ block: 'start' });
    CARDS.forEach(function (c, i) {
      var put = function (h) { if (mine === openFor) box.querySelector('[data-c="' + i + '"] div').innerHTML = h; };
      Promise.resolve().then(function () { return c.get(id, s); }).then(put, function (e) { put(none(e && (e.status === 403 || /forbidden|manager|not allowed/i.test(e.error || e.message || '')) ? 'You do not have access to this part.' : 'This part could not be loaded. Try again in a moment.')); });
    });
  }
  window.WrenStaffGlance = { open: open };
})();
