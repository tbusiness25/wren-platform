/* Workflows, the Roost page. 25 Dec 2026. When → only if → then, in sentences the server writes (so the page, the log
   and the dry run can never disagree about what a workflow does). Everything here is a request; every rule that
   matters (who may, what waits for a yes, what goes out) is checked again on the server. */
(function () {
  'use strict';
  var root, D = null, CAT = null, tab = 'yours', B = null, dirty = false, backTimer = null, lastField = null, runShow = '';
  var $ = function (s, r) { return (r || root).querySelector(s); };
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var api = function (u, method, body) { return Wren.api('/api/workflows' + u, method ? { method: method, body: body || {} } : {}); };
  var oops = function (e) { Wren.toast(esc((e && e.error) || 'That did not work. Please try again.'), 'error', 6000); };
  var n = function (c, one, many) { return c + ' ' + (c === 1 ? one : many || one + 's'); };
  var day = function (d, t) { if (!d) return ''; var x = new Date(d); var o = { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Europe/London' }; if (x.getFullYear() !== new Date().getFullYear()) o.year = 'numeric'; return x.toLocaleDateString('en-GB', o) + (t ? ', ' + x.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }) : ''); };
  var opts = function (list, val) { return list.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (String(o[0]) === String(val) ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join(''); };
  var cap = function (s) { s = String(s || ''); return s.charAt(0).toUpperCase() + s.slice(1); };
  var copy = function (o) { return JSON.parse(JSON.stringify(o)); };
  var pop = function (title, html, buttons) { var o = Wren.modal(esc(title), '<div class="wf-x">' + html + '</div>', buttons || []); var c = o.querySelector('.modal-close'); if (c) c.focus(); return o; };
  var shut = function () { var c = document.querySelector('.wren-modal-overlay .modal-close'); if (c) c.click(); };
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') shut(); });

  function say(s) {
    return '<dl class="say"><dt>When</dt><dd>' + esc(s.when) + '</dd>' + (s.ifs.length ? '<dt>Only if</dt><dd>' + s.ifs.map(esc).join('<br>and ') + '</dd>' : '') +
      '<dt>Then</dt><dd>' + (s.then.length > 1 ? '<ol>' + s.then.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ol>' : esc(s.then[0] || 'Nothing yet')) + '</dd></dl>';
  }

  // ── the front page ──────────────────────────────────────────────────────────
  function load() { return api('/').then(function (d) { D = d; draw(); }).catch(function (e) { root.innerHTML = '<h1>Workflows</h1><p class="muted">' + esc((e && e.error) || 'This page could not load. Please try again.') + '</p>'; }); }
  function draw() {
    var w = D.waiting.length;
    root.innerHTML = '<div class="top"><div><h1>Workflows</h1><p class="muted" style="margin:0">When something happens, Wren does the next jobs for you. Nothing goes to a family or a member of staff until a person has read it and said yes.</p></div>' +
      '<button type="button" class="sw" role="switch" aria-checked="' + D.on + '" data-a="master"><i></i>' + (D.on ? 'Workflows are on' : 'Workflows are off') + '</button></div>' +
      (D.test ? '<p class="muted" style="margin-top:8px">This is a test system. Saying yes here sends nothing.</p>' : '') +
      '<div class="tabs" role="tablist">' + [['yours', 'Yours'], ['waiting', 'Waiting for you' + (w ? ' (' + w + ')' : '')], ['ready', 'Ready-made'], ['log', 'What it did']].map(function (t) { return '<button type="button" role="tab" aria-selected="' + (tab === t[0]) + '" data-tab="' + t[0] + '">' + t[1] + '</button>'; }).join('') + '</div><div id="wf-pane" role="tabpanel"></div>';
    ({ yours: yours, waiting: waiting, ready: ready, log: log })[tab]();
  }
  function yours() {
    var p = $('#wf-pane');
    if (!D.workflows.length) { p.innerHTML = '<div class="card"><h3>You have no workflows yet</h3><p class="muted">Start with a ready-made one. It is copied to you switched off, so you can read it and try it on real dates first.</p><div class="acts"><button type="button" class="btn go" data-tab="ready">See the ready-made ones</button><button type="button" class="btn" data-a="new">Make your own</button></div></div>'; return; }
    p.innerHTML = '<div class="acts" style="margin:0 0 14px"><button type="button" class="btn go" data-a="new">Make your own</button><button type="button" class="btn" data-tab="ready">Add a ready-made one</button></div>' + D.workflows.map(function (w) {
      var c = w.counts; var bits = [];
      if (c.going) bits.push('<span class="pill">' + n(c.going, 'under way', 'under way') + '</span>'); if (c.person) bits.push('<span class="pill warn">' + n(c.person, 'waits', 'wait') + ' for a person</span>'); if (c.stuck) bits.push('<span class="pill bad">' + c.stuck + ' stuck</span>');
      return '<section class="card' + (w.held ? ' warn' : w.problem ? ' bad' : '') + '" data-id="' + w.id + '"><div class="row"><h3>' + esc(w.name) + '</h3><button type="button" class="sw" role="switch" aria-checked="' + w.enabled + '" aria-label="' + esc(w.name) + '" data-a="flip"><i></i>' + (w.enabled ? 'On' : 'Off') + '</button></div>' + say(w.sentence) +
        (w.enabled && !D.on ? '<p class="gate">Ready, but it does nothing while Workflows are off (the switch at the top).</p>' : '') +
        (w.held ? '<p class="gate">On hold: ' + w.held + ' would start at the same moment. Look first, then let them run or switch it off.</p><div class="acts"><button type="button" class="btn go" data-a="release">Let them run</button></div>' : '') + (w.problem ? '<p class="gate">' + esc(w.problem) + '</p>' : '') + (w.clash ? '<p class="gate">' + esc(w.clash.text) + '</p>' : '') +
        '<div class="chips">' + bits.join('') + '<span class="pill">' + (c.month ? 'Ran ' + n(c.month, 'time') + ' in 30 days' : 'Not run in 30 days') + '</span></div>' +
        '<div class="acts"><button type="button" class="btn" data-a="edit">Change</button><button type="button" class="btn" data-a="try">Try it</button><button type="button" class="btn" data-a="runs">What it did</button><button type="button" class="btn quiet" data-a="del">Delete</button></div></section>';
    }).join('');
  }
  function ready() {
    var p = $('#wf-pane'); p.innerHTML = '<p class="muted">Loading…</p>';
    catalogue().then(function (c) {
      if (tab !== 'ready') return;
      p.innerHTML = '<p class="muted">Using one makes your own copy, switched off. Change any word or number in it.</p>' + c.groups.map(function (g) {
        var l = c.templates.filter(function (t) { return t.group === g.key; }); if (!l.length) return '';
        return '<h2>' + esc(g.label) + '</h2>' + l.map(function (t) { return '<button type="button" class="line" data-tpl="' + esc(t.key) + '"><b>' + esc(t.name) + (t.used ? ' <span class="pill ok">You have this</span>' : '') + '</b><span class="d">' + esc(t.what) + '</span></button>'; }).join('');
      }).join('');
    }).catch(oops);
  }
  function seeTemplate(key) {
    var t = CAT.templates.find(function (x) { return x.key === key; });
    pop(t.name, '<p class="muted">' + esc(t.what) + '</p>' + say(t.sentence) + (t.clash ? '<p class="muted" style="margin-top:10px">' + esc(t.clash.text) + '</p>' : ''), [
      { label: 'Use this one', class: 'btn-primary', close: false, action: function () { return api('/from-template/' + key, 'POST').then(function (w) { CAT = null; shut(); tab = 'yours'; Wren.toast('Added, switched off. Try it, change it, then switch it on.', 'success', 5000); return load().then(function () { focusCard(w.id); }); }); } },
      { label: 'Close' }]);
  }
  function focusCard(id) { var c = $('[data-id="' + id + '"]'); if (c) { c.scrollIntoView({ block: 'center' }); var b = c.querySelector('[data-a=try]'); if (b) b.focus({ preventScroll: true }); } }

  // ── waiting for a person ────────────────────────────────────────────────────
  function waiting() {
    var p = $('#wf-pane'); if (!D.waiting.length) { p.innerHTML = '<p class="muted">Nothing is waiting for you.</p>'; return; }
    p.innerHTML = (D.in_queue ? '<p class="muted">At this nursery, anything going out is approved in <a href="/to-review.html">To review</a>. Questions are answered here.</p>' : '') + D.waiting.map(function (a) {
      var q = a.kind === 'question'; var acts;
      if (a.status === 'sending') acts = '<p class="muted">Being sent now.</p>';
      else if (q) acts = '<div class="acts"><button type="button" class="btn go" data-ans="yes">Yes, carry on</button><button type="button" class="btn" data-ans="no">No, stop here</button></div>';
      else if (D.in_queue) acts = '<div class="acts"><a class="btn go" href="/to-review.html">Open To review</a>' + (a.kind === 'letter' ? '<button type="button" class="btn" data-ans="pdf">See the letter</button>' : '') + '</div>';
      else acts = '<div class="acts"><button type="button" class="btn go" data-ans="yes">' + (a.kind === 'letter' ? 'Approve, I will print it' : 'Approve and send') + '</button>' + (a.editable ? '<button type="button" class="btn" data-ans="edit">Change the words</button>' : '') + (a.kind === 'letter' ? '<button type="button" class="btn" data-ans="pdf">See the letter</button>' : '') + (a.kind === 'email' ? '<button type="button" class="btn" data-ans="by_hand">I sent it myself</button>' : '') + '<button type="button" class="btn" data-ans="no">Do not send</button></div>';
      return '<section class="card' + (a.status === 'failed' ? ' bad' : '') + '" data-ap="' + a.id + '"><h3>' + esc(q ? a.subject : cap(a.what) + ': ' + a.subject) + '</h3><p class="muted" style="margin:0">' + esc(a.why || '') + ' From “' + esc(a.workflow) + '”, ' + esc(day(a.made_at, true)) + '.</p>' +
        (a.kind === 'email' ? '<p style="font-size:14px;margin:8px 0 0"><b>To:</b> ' + (a.to.length ? a.to.map(esc).join(', ') : 'nobody yet, there is no email address on their record') + '</p>' : '') + (q ? '<p class="muted" style="margin:6px 0 0">For ' + esc(a.who) + '.</p>' : '<div class="words">' + esc(a.body) + '</div>') +
        (a.reason ? '<p class="gate">' + esc(a.reason) + '</p>' : '') + a.notes.map(function (x) { return '<p class="gate">' + esc(x) + '</p>'; }).join('') + acts + '</section>';
    }).join('');
  }
  function answer(a, how) {
    if (how === 'pdf') return Wren.download('/api/workflows/approvals/' + a.id + '/letter.pdf', 'letter.pdf').catch(oops);
    var send = function (body) { return api('/approvals/' + a.id + '/answer', 'POST', body).then(function (r) { shut(); Wren.toast(esc(r.message || 'Done.'), r.ok === false ? 'warning' : 'success', 6000); return load(); }); };
    if (how === 'edit') {
      pop('Change the words', '<label for="wf-es">Subject</label><input id="wf-es" maxlength="200" value="' + esc(a.subject) + '"><label for="wf-eb">Words</label><textarea id="wf-eb" class="long" maxlength="8000">' + esc(a.body) + '</textarea>' + (a.kind === 'email' ? '<label class="tick"><input type="checkbox" id="wf-er"> Use the address on their record now</label>' : ''), [
        { label: 'Save', class: 'btn-primary', close: false, action: function () { return api('/approvals/' + a.id, 'PUT', { subject: document.getElementById('wf-es').value, body: document.getElementById('wf-eb').value, readdress: !!(document.getElementById('wf-er') || {}).checked }).then(function () { shut(); return load(); }); } }, { label: 'Cancel' }]); return;
    }
    if (how === 'no') { pop(a.kind === 'question' ? 'Stop here?' : 'Do not send this?', '<p class="muted">The workflow finishes here for this one.</p><label for="wf-why">Why? (goes in the log)</label><textarea id="wf-why" maxlength="400"></textarea>', [{ label: 'Stop it here', class: 'btn-primary', close: false, action: function () { return send({ answer: 'no', reason: document.getElementById('wf-why').value, seen: a.seen }); } }, { label: 'Go back' }]); return; }
    if (how === 'yes' && a.kind !== 'question') {
      var last = a.kind === 'survey' ? 'Every family it applies to gets it now.' : a.kind === 'letter' ? 'Wren does not post letters. Print it and hand it over or post it.' : 'It goes now, to ' + (a.kind === 'app' ? 'the family in the parents’ app' : a.to.join(' and ') || 'nobody') + '. It cannot be called back.';
      pop(a.kind === 'letter' ? 'Approve this letter?' : 'Send this now?', '<p class="muted">' + esc(last) + '</p>', [{ label: a.kind === 'letter' ? 'Approve it' : 'Yes, send it', class: 'btn-primary', close: false, action: function () { return send({ answer: 'yes', seen: a.seen }); } }, { label: 'Go back' }]); return;
    }
    return send({ answer: how, seen: a.seen }).catch(oops);
  }

  // ── what it did ─────────────────────────────────────────────────────────────
  var STATE = { running: ['Starting', ''], waiting: ['Waiting for a day', ''], needs_person: ['Waiting for a person', 'warn'], failed: ['Stuck', 'bad'], done: ['Finished', 'ok'], stopped: ['Stopped', ''] }; var logFor = null;
  function log(before) {
    var p = $('#wf-pane'); if (!before) p.innerHTML = '<div class="in" style="margin-bottom:12px"><select id="wf-lw" aria-label="Which workflow"><option value="">Every workflow</option>' + opts(D.workflows.map(function (w) { return [w.id, w.name]; }), logFor) + '</select><select id="wf-ls" aria-label="Which ones">' + opts([['', 'Everything'], ['going', 'Under way'], ['person', 'Waiting for a person'], ['stuck', 'Stuck'], ['finished', 'Finished']], runShow) + '</select></div><div id="wf-runs"></div>';
    api('/runs?show=' + runShow + (logFor ? '&workflow=' + logFor : '') + (before ? '&before=' + before : '')).then(function (d) {
      var box = $('#wf-runs'); if (!box) return; var more = $('#wf-more'); if (more) more.remove();
      if (!d.runs.length && !before) { box.innerHTML = '<p class="muted">Nothing here yet. Every time a workflow starts, it is written here: why it started, and each thing it did.</p>'; return; }
      box.insertAdjacentHTML('beforeend', d.runs.map(function (r) { var s = STATE[r.status] || [r.status, '']; return '<button type="button" class="line" data-run="' + r.id + '"><b>' + esc(r.workflow) + ' <span class="pill ' + s[1] + '">' + s[0] + '</span></b><span class="d">' + esc(day(r.ran_at, true)) + '. Why: ' + esc(r.why || '') + '</span><span class="d">' + esc(r.result || r.last || '') + '</span></button>'; }).join('') + (d.runs.length === 40 ? '<button type="button" class="btn" id="wf-more" data-before="' + d.runs[39].id + '">Show older ones</button>' : ''));
    }).catch(oops);
  }
  function seeRun(id) {
    api('/runs/' + id).then(function (r) {
      var s = STATE[r.status] || [r.status, '']; var b = [];
      if (r.status === 'failed') b.push({ label: 'Try again', class: 'btn-primary', close: false, action: function () { return api('/runs/' + id + '/retry', 'POST').then(function () { shut(); Wren.toast('It will try again within a minute.', 'success'); load(); }); } });
      if (['running', 'waiting', 'needs_person', 'failed'].indexOf(r.status) >= 0) b.push({ label: 'Stop this one', close: false, action: function () { return api('/runs/' + id + '/stop', 'POST').then(function () { shut(); Wren.toast('Stopped.', 'success'); load(); }); } });
      b.push({ label: 'Close' });
      pop(r.workflow, '<p><span class="pill ' + s[1] + '">' + s[0] + '</span>' + (r.paused && ['waiting', 'needs_person', 'running'].indexOf(r.status) >= 0 ? ' <span class="pill warn">Paused, the workflow is off</span>' : '') + '</p><p class="muted"><b>Why it started:</b> ' + esc(r.why) + ' ' + esc(day(r.ran_at, true)) + '.</p><ul class="steps">' + r.log.map(function (l) {
        var open = l.approval && ['waiting', 'failed'].indexOf(l.approval.status) >= 0;
        return '<li class="' + (l.state === 'failed' ? 'bad' : open || l.state === 'open' ? 'now' : '') + '">' + esc(l.said) + (l.error ? '<small>' + esc(l.error) + '</small>' : '') + '<small>' + esc(day(l.at, true)) + '</small>' + (l.ref_type === 'task' && l.ref_id ? '<a href="/tasks.html?task=' + Number(l.ref_id) + '">Open the task</a>' : '') + (l.list ? '<button type="button" class="btn" data-list="' + r.id + '/' + l.step_no + '" style="margin-top:6px">Open the list</button>' : '') + (open ? '<button type="button" class="btn" data-go-waiting style="margin-top:6px">Answer it</button>' : '') + '</li>';
      }).join('') + (r.last_error && r.status !== 'done' ? '<li class="bad">' + esc(r.last_error) + (r.next_at && r.status !== 'failed' ? '<small>Trying again ' + esc(day(r.next_at, true)) + '</small>' : '') + '</li>' : '') + r.to_come.map(function (t) { return '<li class="next">' + esc(t) + '</li>'; }).join('') + '</ul>', b);
    }).catch(oops);
  }
  function seeList(ref) {
    api('/lists/' + ref).then(function (l) {
      var o = pop(l.title, '<div class="wf-print"><p class="muted">' + esc(day(l.from)) + ' to ' + esc(day(l.to)) + '. ' + n(l.lines.length, 'line') + '.</p>' + (l.lines.length ? '<table><thead><tr><th>Date</th><th>Who or what</th><th></th></tr></thead><tbody>' + l.lines.map(function (x) { return '<tr><td>' + esc(day(x.day)) + '</td><td>' + esc(x.who) + '</td><td>' + esc(x.what || '') + '</td></tr>'; }).join('') + '</tbody></table>' : '<p>Nothing to list.</p>') + '</div>', [{ label: 'Print', close: false, action: function () { window.print(); } }, { label: 'Close' }]); return o;
    }).catch(oops);
  }

  // ── switching on ────────────────────────────────────────────────────────────
  function flip(w) {
    if (w.enabled) { api('/' + w.id + '/off', 'POST').then(function () { Wren.toast('Switched off.' + (w.counts.going + w.counts.person ? ' ' + n(w.counts.going + w.counts.person, 'one') + ' under way will wait until you switch it on again.' : ''), 'success', 5000); return load(); }).catch(oops); return; }
    api('/' + w.id + '/if-on').then(function (x) {
      var t = '<p>' + (x.next ? 'It will next run on <b>' + esc(day(x.next, true)) + '</b>.' : x.straight_away ? '<b>' + n(x.straight_away, 'would start', 'would start') + ' straight away:</b>' : 'Nothing is due right now. It starts by itself when something comes up.') + '</p>' + (x.examples.length ? '<ul class="muted">' + x.examples.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + (x.straight_away > x.examples.length ? '<li>and ' + (x.straight_away - x.examples.length) + ' more</li>' : '') + '</ul>' : '') +
        (x.straight_away > x.storm ? '<p class="muted">That is a lot at once, so it will hold and ask you before it starts them.</p>' : '') +
        (x.already ? '<label class="tick"><input type="checkbox" id="wf-cu"> Also do the ' + x.already + ' from the last 60 days that still ' + (x.already === 1 ? 'needs' : 'need') + ' it</label>' : '') + (D.on ? '' : '<p class="muted">Workflows as a whole are off. This one waits until you switch them on at the top.</p>');
      pop('Switch on “' + w.name + '”?', say(w.sentence) + '<div style="margin-top:14px">' + t + '</div>', [{ label: 'Switch it on', class: 'btn-primary', close: false, action: function () { return api('/' + w.id + '/on', 'POST', { catch_up: !!(document.getElementById('wf-cu') || {}).checked }).then(function () { shut(); Wren.toast('Switched on.', 'success'); return load(); }); } }, { label: 'Not yet' }]);
    }).catch(oops);
  }
  function master() {
    if (D.on) { pop('Switch all workflows off?', '<p class="muted">Everything stops where it is. Nothing is lost, and it carries on from there when you switch them on again.</p>', [{ label: 'Switch them off', class: 'btn-primary', close: false, action: function () { return api('/switch', 'PUT', { on: false }).then(function () { shut(); return load(); }); } }, { label: 'Leave them on' }]); return; }
    var on = D.workflows.filter(function (w) { return w.enabled; });
    pop('Switch workflows on?', '<p class="muted">' + (on.length ? 'These are ready and will start working:</p><ul>' + on.map(function (w) { return '<li>' + esc(w.name) + '</li>'; }).join('') + '</ul>' : 'None of yours is switched on yet, so nothing will happen until you switch one on.</p>'), [{ label: 'Switch them on', class: 'btn-primary', close: false, action: function () { return api('/switch', 'PUT', { on: true }).then(function () { shut(); return load(); }); } }, { label: 'Not yet' }]);
  }

  // ── trying it on real dates ─────────────────────────────────────────────────
  function tryIt(wf, name) {
    var today = (CAT && CAT.today) || new Date().toISOString().slice(0, 10); var from = new Date(new Date(today).getTime() - 90 * 864e5).toISOString().slice(0, 10);
    pop('Try “' + (name || 'this workflow') + '”', '<p class="muted">What it would have done with your real records. Nothing is made, sent or changed.</p><div style="display:grid;grid-template-columns:1fr 1fr;gap:10px"><div><label for="wf-tf">From</label><input type="date" id="wf-tf" value="' + from + '"></div><div><label for="wf-tt">To</label><input type="date" id="wf-tt" value="' + today + '"></div></div><div class="acts"><button type="button" class="btn go" id="wf-tg">Show me</button></div><div id="wf-to" role="status" style="margin-top:14px"></div>');
    var go = function () {
      var o = document.getElementById('wf-to'); var g = document.getElementById('wf-tg'); g.disabled = true; o.innerHTML = '<p class="muted">Looking…</p>';
      api('/try', 'POST', { workflow: wf, from: document.getElementById('wf-tf').value, to: document.getElementById('wf-tt').value }).then(function (r) {
        o.innerHTML = '<p><b>' + (r.total ? 'It would have started ' + n(r.total, 'time') + '.' : 'It would not have started in those dates.') + '</b>' + (r.left_out ? ' ' + n(r.left_out, 'other') + ' left out by your “only if”.' : '') + '</p>' + (r.storm ? '<p class="muted">More than 40 at the same moment would be held until you say so.</p>' : '') + (r.shown < r.total ? '<p class="muted">The latest ' + r.shown + ' are shown.</p>' : '') +
          r.items.map(function (x) { return '<div class="card"><b>' + esc(day(x.at)) + '</b>' + (x.future ? ' <span class="pill">Still to come</span>' : x.sorted_since ? ' <span class="pill ok">Sorted since</span>' : '') + '<div class="muted" style="margin:2px 0 0">Why: ' + esc(x.why) + '</div><ul class="steps">' + x.steps.map(function (s) { return '<li>' + esc(s.says) + (s.note ? '<small>' + esc(s.note) + '</small>' : '') + '<small>' + esc(day(s.day)) + '</small></li>'; }).join('') + '</ul></div>'; }).join('') + '<p class="muted">' + esc(r.note) + '</p>';
      }).catch(function (e) { o.innerHTML = '<p class="muted">' + esc((e && (e.problems || [e.error]).join(' ')) || 'That did not work.') + '</p>'; }).then(function () { g.disabled = false; });
    };
    document.getElementById('wf-tg').addEventListener('click', go); go();
  }

  // ── the builder ─────────────────────────────────────────────────────────────
  function catalogue() { return CAT ? Promise.resolve(CAT) : api('/catalogue').then(function (c) { CAT = c; return c; }); }
  var srcOf = function (t) { return t.type === 'record' ? CAT.sources.find(function (s) { return s.key === t.source; }) : null; };
  function build(w) {
    return catalogue().then(function () { B = w; dirty = !w.id && !!w.steps.length; drawBuilder(); window.scrollTo(0, 0); var i = $('#wf-name'); if (i && !w.name) i.focus({ preventScroll: true }); }).catch(oops);
  }
  var blank = function () { return { name: '', trigger: { type: 'record', source: '' }, conditions: [], steps: [] }; };
  function drawBuilder() {
    root.innerHTML = '<button type="button" class="btn quiet" data-a="leave" style="padding-left:0">‹ Back to workflows</button><h1>' + (B.id ? 'Change this workflow' : 'Make a workflow') + '</h1><label for="wf-name">What do you call it?</label><input id="wf-name" maxlength="120" value="' + esc(B.name) + '" placeholder="For example: New starter paperwork">' +
      '<section class="card block" style="margin-top:14px"><h2>When</h2><div id="wf-when"></div></section><section class="card block" id="wf-ifb"><h2>Only if</h2><div id="wf-if"></div></section><section class="card block"><h2>Then</h2><div id="wf-then"></div></section>' +
      '<section class="card"><h3>In plain words</h3><div id="wf-say" role="status"></div></section><div class="bar"><button type="button" class="btn go" data-a="save">Save</button><button type="button" class="btn" data-a="trybuilt">Try it on real dates</button></div>';
    drawWhen(); drawIf(); drawThen(); readBack();
  }
  function drawWhen() {
    var t = B.trigger; var s = srcOf(t); var h = '<label for="wf-src">What starts it?</label><select id="wf-src"><option value="">Choose…</option><option value="@time"' + (t.type === 'time' ? ' selected' : '') + '>A set day or time</option>' + CAT.groups.map(function (g) { var l = CAT.sources.filter(function (x) { return x.group === g.key; }); return l.length ? '<optgroup label="' + esc(g.label) + '">' + opts(l.map(function (x) { return [x.key, cap(x.label)]; }), t.source) + '</optgroup>' : ''; }).join('') + '</select>';
    if (t.type === 'time') {
      h += '<label>When?</label><div class="in"><select data-t="every" aria-label="How often">' + opts([['day', 'Every day'], ['weekday', 'Every weekday'], ['week', 'Every week'], ['month', 'Every month'], ['quarter', 'Every three months'], ['year', 'Every year'], ['once', 'Once']], t.every) + '</select>' +
        (t.every === 'week' ? 'on <select class="sm" data-t="dow" aria-label="Day">' + opts([1, 2, 3, 4, 5, 6, 0].map(function (d) { return [d, CAT.days[d]]; }), t.dow == null ? 1 : t.dow) + '</select>' : '') +
        (['month', 'quarter', 'year'].indexOf(t.every) >= 0 ? 'on <select class="sm" data-t="dom" aria-label="Day of the month">' + opts(Array.from({ length: 31 }, function (_, i) { return [i + 1, 'day ' + (i + 1)]; }).concat([['last', 'the last day']]), t.dom || 1) + '</select>' : '') + (t.every === 'year' ? 'of <select class="sm" data-t="month" aria-label="Month">' + opts(CAT.months.map(function (m, i) { return [i + 1, m]; }), t.month || 1) + '</select>' : '') +
        (t.every === 'once' ? 'on <input type="date" data-t="day" aria-label="Day" value="' + esc(t.day || '') + '">' : '') + 'at <input type="time" data-t="time" aria-label="Time" value="' + esc(t.time || '08:00') + '"></div>' +
        '<label for="wf-closed">If you are closed that day</label><select id="wf-closed" data-t="if_closed">' + opts([['next_open', 'Do it the next day you are open'], ['skip', 'Skip it'], ['run', 'Do it anyway']], t.if_closed || 'next_open') + '</select>';
    } else if (s) {
      if (s.type === 'date') h += '<label>How long before or after?</label><div class="in"><input type="number" inputmode="numeric" min="0" max="365" data-t="days" aria-label="Days" value="' + Number(t.days == null ? s.days : t.days) + '"> days <select class="sm" data-t="dir" aria-label="Before or after">' + opts([['before', 'before'], ['after', 'after']], t.dir || s.dir) + '</select> at <input type="time" data-t="time" aria-label="Time" value="' + esc(t.time || '08:00') + '"></div><p class="muted" style="margin:6px 0 0">0 days means on the day.</p>';
      (s.params || []).forEach(function (p) {
        var v = (t.params || {})[p.key];
        if (p.type === 'many') h += '<label>' + esc(p.label) + '</label><p class="muted" style="margin:0">Tick none for all of them.</p><div class="many">' + p.options.map(function (o) { return '<label class="tick"><input type="checkbox" data-pm="' + esc(p.key) + '" value="' + esc(o.value) + '"' + ((v || []).indexOf(o.value) >= 0 ? ' checked' : '') + '>' + esc(o.label) + '</label>'; }).join('') + '</div>';
        else if (p.type === 'form') h += '<label for="wf-p-' + p.key + '">' + esc(p.label) + '</label><select id="wf-p-' + p.key + '" data-p="' + p.key + '"><option value="">Choose…</option>' + opts(CAT.forms.map(function (f) { return [f.id, f.name]; }), v) + '</select>' + (CAT.forms.length ? '' : '<p class="muted">You have not made any forms yet.</p>');
        else if (p.type === 'one') h += '<label for="wf-p-' + p.key + '">' + esc(p.label) + '</label><select id="wf-p-' + p.key + '" data-p="' + p.key + '">' + opts(p.options.map(function (o) { return [o.value, o.label]; }), v || p.value) + '</select>';
        else h += '<label for="wf-p-' + p.key + '">' + esc(p.label) + '</label><input type="number" id="wf-p-' + p.key + '" data-p="' + p.key + '" min="' + p.min + '" max="' + p.max + '" value="' + esc(v == null ? p.value : v) + '">';
      });
      if (s.private) h += '<p class="muted" style="margin:10px 0 0">This is private, so it can only go to the managers, the deputy or the person it is about.</p>';
    }
    $('#wf-when').innerHTML = h;
  }
  function factsOf(s) { if (!s) return []; if (!s.own_facts) return s.facts; var f = CAT.forms.find(function (x) { return x.id === Number((B.trigger.params || {}).module_id); }); return f ? f.fields.map(function (x) { return { key: x.key, label: x.label, type: 'text' }; }) : []; }
  function condRow(c, i, facts, pre) {
    var f = facts.find(function (x) { return x.key === c.fact; }) || {}; var yes = f.type === 'yesno';
    return '<div class="in" ' + pre + '="' + i + '" style="margin-bottom:8px"><select data-c="fact" aria-label="What to look at"><option value="">Choose…</option>' + opts(facts.map(function (x) { return [x.key, cap(x.label)]; }), c.fact) + '</select>' + (yes ? '<select class="sm" data-c="value" aria-label="Yes or no">' + opts([['yes', 'Yes'], ['no', 'No']], c.value) + '</select>' :
      '<select class="sm" data-c="op" aria-label="Compare">' + opts(Object.keys(CAT.ops).filter(function (k) { return f.type === 'number' || (k !== 'more' && k !== 'less'); }).map(function (k) { return [k, CAT.ops[k]]; }), c.op || 'is') + '</select><input data-c="value" aria-label="What" maxlength="120" style="flex:1 1 120px" value="' + esc(c.value) + '">') + '</div>';
  }
  function drawIf() {
    var facts = factsOf(srcOf(B.trigger)); var b = $('#wf-ifb'); b.hidden = !facts.length && !B.conditions.length; if (b.hidden) return;
    $('#wf-if').innerHTML = (B.conditions.length ? B.conditions.map(function (c, i) { return '<div style="display:flex;gap:4px;align-items:flex-start"><div style="flex:1;min-width:0">' + (i ? '<p class="muted" style="margin:0 0 4px">and</p>' : '') + condRow(c, i, facts, 'data-cond') + '</div><button type="button" class="ic" data-xcond="' + i + '" aria-label="Remove this">✕</button></div>'; }).join('') : '<p class="muted">Always. Add one if it should only happen sometimes.</p>') + (B.conditions.length < 6 ? '<button type="button" class="btn" data-a="addcond">Add an “only if”</button>' : '');
  }
  function whoPick(s, i, tell) {
    var src = srcOf(B.trigger); var isP = /^person:/.test(s.who || '');
    var l = CAT.audiences.filter(function (a) { return (tell || !a.tellOnly) && (!a.needs || (src && a.needs.indexOf(src.subject) >= 0)) && (!(src && src.private) || ['managers', 'deputy', 'them', 'person'].indexOf(a.key) >= 0); });
    return '<label for="wf-who' + i + '">Who?</label><select id="wf-who' + i + '" data-f="who">' + opts(l.map(function (a) { return [a.key, cap(a.label)]; }), isP ? 'person' : s.who) + '</select>' + (isP || s.who === 'person' ? '<select data-f="person" aria-label="Which person" style="margin-top:8px"><option value="">Choose a person…</option>' + opts(CAT.staff.map(function (p) { return ['person:' + p.id, p.name]; }), s.who) + '</select>' : '');
  }
  function fld(s, i, key, label, o) { o = o || {}; var id = 'wf-f' + i + key; return '<label for="' + id + '">' + esc(label) + '</label>' + (o.long ? '<textarea id="' + id + '" data-f="' + key + '" class="' + (o.big ? 'long' : '') + '" maxlength="' + (o.max || 2000) + '">' + esc(s[key]) + '</textarea>' : '<input id="' + id + '" data-f="' + key + '" maxlength="' + (o.max || 200) + '" value="' + esc(s[key]) + '">'); }
  var num = function (s, i, key, label, min, max) { return '<label for="wf-f' + i + key + '">' + esc(label) + '</label><input type="number" inputmode="numeric" id="wf-f' + i + key + '" data-f="' + key + '" min="' + min + '" max="' + max + '" value="' + esc(s[key]) + '" style="max-width:120px">'; };
  function stepBody(s, i) {
    var src = srcOf(B.trigger); var chips = function (fam) { return '<div class="chips"><span class="muted" style="margin:0;align-self:center">Put in:</span>' + words(src, fam).map(function (w) { return '<button type="button" class="chip" data-gap="' + esc(w[0]) + '">' + esc(w[1]) + '</button>'; }).join('') + '</div>'; };
    switch (s.kind) {
      case 'task': return fld(s, i, 'title', 'What needs doing?') + fld(s, i, 'note', 'Notes (optional)', { long: 1 }) + chips() + whoPick(s, i) + num(s, i, 'due_days', 'Days to do it', 0, 365) + '<label for="wf-pr' + i + '">How important?</label><select id="wf-pr' + i + '" data-f="priority">' + opts(CAT.priorities.map(function (p) { return [p, cap(p)]; }), s.priority) + '</select>';
      case 'tell': return fld(s, i, 'title', 'Say what?') + fld(s, i, 'text', 'More (optional)', { long: 1, max: 1000 }) + chips() + whoPick(s, i, true);
      case 'form': { var f = CAT.forms.find(function (x) { return x.id === Number(s.module_id); }); return '<label for="wf-mo' + i + '">Which form?</label><select id="wf-mo' + i + '" data-f="module_id"><option value="">Choose…</option>' + opts(CAT.forms.map(function (x) { return [x.id, x.name]; }), s.module_id) + '</select>' + (f ? '<p class="muted" style="margin:10px 0 0">Fill in what Wren should put. Leave the rest for a person.</p>' + f.fields.map(function (q, j) { return '<label for="wf-ff' + i + '-' + j + '">' + esc(q.label) + '</label><input id="wf-ff' + i + '-' + j + '" data-ff="' + esc(q.key) + '" maxlength="400" value="' + esc((s.fields || {})[q.key]) + '">'; }).join('') + chips() : ''); }
      case 'report': return '<label for="wf-rs' + i + '">A list of what?</label><select id="wf-rs' + i + '" data-f="source">' + opts(CAT.sources.filter(function (x) { return !x.own_facts; }).map(function (x) { return [x.key, cap(x.label)]; }), s.source) + '</select>' + num(s, i, 'days', 'How many days should it cover?', 1, 366);
      case 'draft': { var fam = src && ['child', 'enquiry', 'waiting list entry', 'viewing'].indexOf(src.subject) >= 0; var st = src && src.subject === 'staff'; return '<div class="in"><select class="sm" data-f="channel" aria-label="What to write">' + opts([['email', 'An email'], ['letter', 'A letter to print']].concat(src && src.subject === 'child' ? [['app', 'A message in the parents’ app']] : []), s.channel) + '</select> to <select class="sm" data-f="to" aria-label="Who to">' + opts((fam ? [['family', 'the family']] : []).concat(st ? [['them', 'the person it is about']] : [], !fam && !st ? [['', 'nobody: choose a start about a family or a member of staff']] : []), s.to) + '</select></div>' + fld(s, i, 'subject', 'Subject') + fld(s, i, 'body', 'Words', { long: 1, big: 1, max: 6000 }) + chips(true) + '<p class="gate">Nothing goes until a manager has read this one and approved it. That cannot be switched off.</p>'; }
      case 'survey': return '<p class="gate">A manager approves each run before it goes to families.</p>';
      case 'wait': return '<div class="in" style="margin-top:8px"><input type="number" inputmode="numeric" min="0" max="365" data-f="days" aria-label="Days" value="' + esc(s.days) + '"> days <select data-f="until" aria-label="Counting from">' + opts([['', 'from then']].concat(src && src.type === 'date' ? [['before', 'before the date itself'], ['after', 'after the date itself']] : []), s.until || '') + '</select></div>';
      case 'check': { var facts = factsOf(src); if (!src || (!src.still && !facts.length)) return '<p class="muted">There is nothing to look at again with this start.</p>'; return '<select data-f="mode" aria-label="What to check" style="margin-top:8px">' + (src.still ? '<option value="still"' + (s.still ? ' selected' : '') + '>' + esc(cap(src.still)) + '</option>' : '') + (facts.length ? '<option value="fact"' + (s.still ? '' : ' selected') + '>Something on the record</option>' : '') + '</select>' + (s.still ? '' : '<div style="margin-top:8px">' + condRow(s, i, facts, 'data-scond') + '</div>'); }
      case 'approve': return fld(s, i, 'question', 'What do you want to ask? (a yes or no question)', { max: 400 }) + chips() + whoPick(s, i);
      case 'assistant': return fld(s, i, 'title', 'What should it do?') + fld(s, i, 'note', 'Anything it needs to know', { long: 1 }) + chips() + num(s, i, 'days', 'Days before it goes to a person', 1, 30) + whoPick(s, i) + '<p class="muted" style="margin:8px 0 0">' + (CAT.assistant ? 'It can prepare things. It cannot send anything or mark the task done.' : 'You have no assistant switched on, so this is made as an ordinary task.') + '</p>';
      default: return '<p class="muted">Uses the AI in your own building. If there is none, this step is skipped.</p>';
    }
  }
  function words(src, fam) {
    var l = [['nursery', 'your nursery'], ['today', 'today’s date']]; if (src) { l.unshift(['who', src.subject === 'child' ? 'child number' : src.subject === 'staff' ? 'their name' : 'which ' + src.subject]); if (src.type === 'date') l.push(['date', 'the date']); factsOf(src).slice(0, 8).forEach(function (f) { if (f.type !== 'yesno') l.push([f.key, f.label]); }); }
    if (fam) l.unshift(['parent', 'parent’s first name'], ['child', 'child’s first name'], ['name', 'staff first name']); var ok = fam && src ? (src.subject === 'staff' ? ['parent', 'child'] : ['name']) : []; var seen = {}; return l.filter(function (w) { if (ok.indexOf(w[0]) >= 0 || seen[w[0]]) return false; seen[w[0]] = 1; return true; });
  }
  function drawThen() {
    $('#wf-then').innerHTML = (B.steps.length ? B.steps.map(function (s, i) { var k = CAT.steps.find(function (x) { return x.key === s.kind; }) || { label: s.kind === 'survey' ? 'Send a survey' : 'Step' }; return '<div class="step" data-step="' + i + '"><div class="hd"><b>' + (i + 1) + '. ' + esc(k.label) + '</b><button type="button" class="ic" data-mv="-1" aria-label="Move up"' + (i ? '' : ' disabled') + '>↑</button><button type="button" class="ic" data-mv="1" aria-label="Move down"' + (i < B.steps.length - 1 ? '' : ' disabled') + '>↓</button><button type="button" class="ic" data-mv="x" aria-label="Remove this step">✕</button></div>' + stepBody(s, i) + '</div>'; }).join('') : '<p class="muted">What should happen? Add the first thing, then the next.</p>') + '<button type="button" class="btn" data-a="addstep">' + (B.steps.length ? 'Then…' : 'Add the first step') + '</button>';
  }
  function addStep() {
    var src = srcOf(B.trigger); var l = CAT.steps.filter(function (k) { return !(k.form_only && B.trigger.source !== 'custom_form') && !(k.needs_forms && !CAT.forms.length) && !(k.outward && !(src && ['child', 'enquiry', 'waiting list entry', 'viewing', 'staff'].indexOf(src.subject) >= 0)) && !(k.key === 'check' && !(src && (src.still || factsOf(src).length))); });
    var o = pop('What should happen next?', l.map(function (k) { return '<button type="button" class="btn" data-kind="' + k.key + '" style="width:100%;display:block;text-align:left;margin-bottom:8px;padding:10px 14px">' + esc(k.label) + '<span class="muted" style="display:block;font-weight:400;margin:2px 0 0">' + esc(k.hint) + '</span></button>'; }).join(''));
    o.addEventListener('click', function (e) { var b = e.target.closest('[data-kind]'); if (!b) return; var k = CAT.steps.find(function (x) { return x.key === b.dataset.kind; }); var s = Object.assign({ kind: k.key }, copy(k.fresh)); if (k.key === 'draft') s.to = src && src.subject === 'staff' ? 'them' : 'family'; if (k.key === 'check' && !(src && src.still)) { delete s.still; s.fact = ''; s.op = 'is'; s.value = ''; } B.steps.push(s); shut(); touched(); drawThen(); var f = $('[data-step="' + (B.steps.length - 1) + '"] input, [data-step="' + (B.steps.length - 1) + '"] select'); if (f) f.focus(); });
  }
  function touched() { dirty = true; clearTimeout(backTimer); backTimer = setTimeout(readBack, 350); }
  function readBack() {
    var mine = B; api('/read-back', 'POST', B).then(function (r) { if (B !== mine || !$('#wf-say')) return; $('#wf-say').innerHTML = say(r.sentence) + (r.problems.length ? '<p class="muted" style="margin:12px 0 4px">Still to do:</p><ul class="probs">' + r.problems.map(function (p) { return '<li>' + esc(p) + '</li>'; }).join('') + '</ul>' : ''); }).catch(function () {});
  }
  function onField(e) {
    var t = e.target; if (!B) return; var redraw = e.type === 'change';
    if (t.id === 'wf-name') { B.name = t.value; return touched(); }
    if (t.id === 'wf-src') { if (!redraw) return; var had = B.trigger; if (t.value === '@time') B.trigger = { type: 'time', every: 'week', dow: 1, time: '08:00', if_closed: 'next_open' }; else { var s = CAT.sources.find(function (x) { return x.key === t.value; }); B.trigger = s ? { type: 'record', source: s.key, params: {}, days: s.days, dir: s.dir, time: '08:00' } : { type: 'record', source: '' }; if (s) (s.params || []).forEach(function (p) { if (p.value != null) B.trigger.params[p.key] = p.value; }); } if (had.source !== B.trigger.source) B.conditions = []; touched(); drawWhen(); drawIf(); drawThen(); return; }
    var d = t.dataset; var step = t.closest('[data-step]'); var st = step ? B.steps[Number(step.dataset.step)] : null;
    if (d.t) { B.trigger[d.t] = ['days', 'dow', 'month'].indexOf(d.t) >= 0 || (d.t === 'dom' && t.value !== 'last') ? Number(t.value) : t.value; touched(); if (redraw && d.t === 'every') drawWhen(); return; }
    if (d.p) { B.trigger.params = B.trigger.params || {}; B.trigger.params[d.p] = t.type === 'number' || d.p === 'module_id' ? Number(t.value) : t.value; touched(); if (redraw && d.p === 'module_id') { B.conditions = []; drawIf(); drawThen(); } return; }
    if (d.pm) { B.trigger.params = B.trigger.params || {}; B.trigger.params[d.pm] = Array.from(root.querySelectorAll('[data-pm="' + d.pm + '"]:checked')).map(function (x) { return x.value; }); return touched(); }
    if (d.c) { var cr = t.closest('[data-cond]'); var c = cr ? B.conditions[Number(cr.dataset.cond)] : st; if (!c) return; c[d.c] = t.value; if (d.c === 'fact' && redraw) { var f = factsOf(srcOf(B.trigger)).find(function (x) { return x.key === t.value; }) || {}; c.op = 'is'; c.value = f.type === 'yesno' ? 'yes' : ''; if (cr) drawIf(); else drawThen(); } return touched(); }
    if (!st) return;
    if (d.ff) { st.fields = st.fields || {}; st.fields[d.ff] = t.value; return touched(); }
    if (d.f === 'mode') { if (t.value === 'still') { st.still = true; delete st.fact; delete st.op; delete st.value; } else { delete st.still; st.fact = ''; st.op = 'is'; st.value = ''; } touched(); if (redraw) drawThen(); return; }
    if (d.f === 'person') { st.who = t.value || 'person'; return touched(); }
    if (d.f) { st[d.f] = t.type === 'number' ? (t.value === '' ? '' : Number(t.value)) : t.value; if (d.f === 'until' && !t.value) delete st.until; if (d.f === 'module_id') { st.module_id = Number(t.value) || null; st.fields = {}; } touched(); if (redraw && (d.f === 'who' || d.f === 'module_id')) drawThen(); }
  }
  function save() {
    var b = $('[data-a=save]'); b.disabled = true;
    api(B.id ? '/' + B.id : '/', B.id ? 'PUT' : 'POST', B).then(function (w) { dirty = false; B = null; tab = 'yours'; location.hash = ''; Wren.toast(w.enabled ? 'Saved. It is on.' : 'Saved, switched off. Switch it on when you are ready.', 'success', 5000); return load().then(function () { focusCard(w.id); }); })
      .catch(function (e) { b.disabled = false; oops({ error: e && e.problems ? e.problems.join(' ') : e && e.error }); readBack(); });
  }
  function leave() { var go = function () { B = null; dirty = false; history.replaceState(null, '', location.pathname); load(); }; if (!dirty) return go(); pop('Leave without saving?', '<p class="muted">What you have changed will be lost.</p>', [{ label: 'Leave', class: 'btn-primary', action: go }, { label: 'Stay here' }]); }

  // ── wiring ──────────────────────────────────────────────────────────────────
  function click(e) {
    var t = e.target.closest('button, a'); if (!t) return; var d = t.dataset;
    if (d.tab) { tab = d.tab; if (tab === 'log') logFor = null; return draw(); }
    if (d.tpl) return seeTemplate(d.tpl); if (d.run) return seeRun(d.run); if (d.before) return log(d.before);
    if (d.gap) { var f = lastField && root.contains(lastField) && t.closest('.step').contains(lastField) ? lastField : t.closest('.step').querySelector('textarea, input:not([type=number])'); if (!f) return; var at = f.selectionStart == null ? f.value.length : f.selectionStart; f.value = f.value.slice(0, at) + '{' + d.gap + '}' + f.value.slice(f.selectionEnd == null ? at : f.selectionEnd); f.focus(); f.setSelectionRange(at + d.gap.length + 2, at + d.gap.length + 2); f.dispatchEvent(new Event('input', { bubbles: true })); return; }
    if (d.xcond) { B.conditions.splice(Number(d.xcond), 1); touched(); return drawIf(); }
    if (d.mv) { var i = Number(t.closest('[data-step]').dataset.step); if (d.mv === 'x') B.steps.splice(i, 1); else { var s = B.steps.splice(i, 1)[0]; B.steps.splice(i + Number(d.mv), 0, s); } touched(); return drawThen(); }
    if (d.ans) { var ap = D.waiting.find(function (x) { return String(x.id) === t.closest('[data-ap]').dataset.ap; }); return answer(ap, d.ans); }
    var card = t.closest('[data-id]'); var w = card && D.workflows.find(function (x) { return String(x.id) === card.dataset.id; });
    switch (d.a) {
      case 'master': return master(); case 'new': return build(blank()); case 'leave': return leave(); case 'save': return save(); case 'addstep': return addStep();
      case 'addcond': B.conditions.push({ fact: '', op: 'is', value: '' }); touched(); return drawIf();
      case 'trybuilt': return tryIt(B, B.name); case 'flip': return flip(w); case 'try': return tryIt(w, w.name); case 'edit': return build(copy(w));
      case 'runs': tab = 'log'; logFor = w.id; return draw();
      case 'release': return api('/' + w.id + '/release', 'POST').then(function () { Wren.toast('Started.', 'success'); return load(); }).catch(oops);
      case 'del': return pop('Delete “' + w.name + '”?', '<p class="muted">It stops for good. Its log is kept.</p>', [{ label: 'Delete it', class: 'btn-primary', close: false, action: function () { return api('/' + w.id, 'DELETE').then(function () { CAT = null; shut(); return load(); }); } }, { label: 'Keep it' }]);
    }
  }
  function fromHash() {
    var h = location.hash; var m;
    if ((m = /^#run-(\d+)$/.exec(h))) return load().then(function () { seeRun(m[1]); });
    if ((m = /^#w-(\d+)$/.exec(h))) return load().then(function () { focusCard(m[1]); });
    if ((m = /^#new-form-(\d+)$/.exec(h))) return load().then(function () { var b = blank(); b.trigger = { type: 'record', source: 'custom_form', params: { module_id: Number(m[1]) } }; return build(b); });
    if (/^#(waiting|ready|log)$/.test(h)) tab = h.slice(1); return load();
  }
  document.addEventListener('wren:ready', function () {
    root = document.getElementById('wf'); if (!root || root.dataset.up) return; root.dataset.up = '1';
    root.addEventListener('click', click); root.addEventListener('input', onField); root.addEventListener('change', function (e) { if (e.target.id === 'wf-lw' || e.target.id === 'wf-ls') { logFor = Number($('#wf-lw').value) || null; runShow = $('#wf-ls').value; $('#wf-runs').innerHTML = ''; return log(); } onField(e); });
    root.addEventListener('focusin', function (e) { if (e.target.matches('input:not([type=number]), textarea')) lastField = e.target; });
    document.addEventListener('click', function (e) { var b = e.target.closest('[data-list]'); if (b) return seeList(b.dataset.list); if (e.target.closest('[data-go-waiting]')) { shut(); tab = 'waiting'; load(); } });
    window.addEventListener('beforeunload', function (e) { if (dirty && B) { e.preventDefault(); e.returnValue = ''; } });
    window.addEventListener('hashchange', function () { if (!B && location.hash) fromHash(); });
    fromHash();
  });
})();
