/* b774 (20 Dec 2026) — nestPage (the lead's Staff cover in Nest), codePage (My absence line code, Nest and Seed), and on the
   Roost settings page: who holds the Staff cover permission, the codes (reset only), and the code settings.
   b770 (18 Dec 2026) — Staff cover: the module switch, leads by day, quiet hours, "Record an absence" and Seed's
   "Report that I'm off" (seedPage) were added to this file. One script for the module's three screens.
   b751 (15 Dec 2026) — James as the staff absence line: Roost "Absences today" and "Absence line settings".
   API /api/absence-line (absence leads and managers only). Tokens only: the classes come from
   wren-sickness-line.css plus wren-absence-line.css. Nothing here sends anything: the lead's approval asks the
   server to carry out the plan, and the server holds every message on dev. */
(function () {
  'use strict';
  var api = function (path, opt) { return window.Wren.api('/api/absence-line' + path, opt); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var errText = function (e) { return (e && (e.error || e.message)) || 'Something went wrong. Try again.'; };
  var REASON = { sick: 'Unwell', family: 'Family', other: 'Something else' };
  var PART = { all: 'all day', am: 'morning', pm: 'afternoon' };
  var STATUS = {
    recorded: ['Recorded', ''], planned: ['Plan ready', 'warn'], waiting_lead: ['Waiting for the absence lead', 'warn'],
    approved: ['Approved', 'ok'], changed: ['Changed and approved', 'ok'], lead_sorting: ['Lead is sorting it', ''],
    done: ['Done: cover on the rota', 'ok'], no_cover_needed: ['No cover needed', 'ok'], cancelled: ['Cancelled', '']
  };
  var CHANNEL = { james: 'Rang the phone line', roost: 'Recorded in Roost', seed: 'Reported in Seed' };   // b770
  var KIND = { rota_move: 'Rota: move', rota_extend: 'Rota: longer day', rota_add: 'Rota: extra shift', message: 'Message',
    agency_email: 'Agency email', agency_call: 'Agency phone script', bank_request: 'Bank text', network_request: 'Staff network' };
  var ASTATUS = { proposed: 'waiting for you to confirm', confirmed: 'on the rota', declined: 'not used', held_dev: 'held (dev: nothing is sent)',
    sent: 'sent', prepared: 'ready, not sent' };
  function fmtDay(ymd) {
    var d = new Date(String(ymd).slice(0, 10) + 'T12:00:00Z');
    return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  }
  function fmtWhen(ts) { if (!ts) return ''; var d = new Date(ts); return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); }

  // ── Absences today ───────────────────────────────────────────────────────────────────────────
  function todayPage(root) { moduleGate(root, 'Absences today', function (m) { todayPageOn(root, m); }); }
  // b774: the lead's own page in Nest. Same API, same cards; no link to Roost's settings.
  function nestPage(root) { moduleGate(root, 'Staff cover', function (m) { todayPageOn(root, m, true); }); }
  function todayPageOn(root, mod, nest) {
    var day = (location.hash.match(/date=(\d{4}-\d{2}-\d{2})/) || [])[1] || new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
    root.innerHTML =
      '<h1>' + (nest ? 'Staff cover' : 'Absences today') + '</h1>' +
      '<p class="sl-sub">Who is off, whether cover is needed, and what was decided. Staff report an absence in Seed' + (mod.phone_connected ? ', by ringing ' + esc(mod.phone) : '') + ', or you record it here. The reason is kept as a category only. Absence leads and managers only.</p>' +
      '<div class="al-bar"><label class="sl-l" for="al-day">Day</label><input id="al-day" type="date" value="' + esc(day) + '"> ' +
      '<button type="button" class="sl-btn primary" id="al-rec">Record an absence</button> ' +
      (nest ? '' : '<a class="sl-btn" href="/absence-settings.html">Settings</a>') + '</div>' +
      '<div id="al-recform"></div>' +
      '<div id="al-dev"></div><div id="al-today"></div><h2 class="al-h">' + (nest ? 'Next 7 days and earlier' : 'Coming up and history') + '</h2><div id="al-hist"></div>';
    var input = root.querySelector('#al-day');
    input.addEventListener('change', function () { day = input.value; load(); });
    root.querySelector('#al-rec').onclick = function () { recordForm(root.querySelector('#al-recform'), day, load); };
    function load() {
      root.querySelector('#al-today').innerHTML = '<p class="sl-empty">Loading…</p>';
      api('/today?date=' + encodeURIComponent(day)).then(function (d) {
        root.querySelector('#al-dev').innerHTML = d.dev ? '<div class="sl-warn">Dev: Wren sends nothing from here. Messages are held; emails and phone scripts are prepared only.</div>' : '';
        var t = root.querySelector('#al-today');
        t.innerHTML = d.today.length ? '' : '<div class="sl-card"><p class="sl-empty">Nobody is off on ' + esc(fmtDay(day)) + '.</p></div>';
        d.today.forEach(function (p) { t.appendChild(card(p, load)); });
        var h = root.querySelector('#al-hist');
        h.innerHTML = d.history.length ? '' : '<p class="sl-empty">Nothing else in the last 30 days or coming up.</p>';
        d.history.forEach(function (p) { h.appendChild(card(p, load, true)); });
        var want = (location.hash.match(/plan-(\d+)/) || [])[1];
        if (want) { var el = root.querySelector('#plan-' + want); if (el) el.scrollIntoView({ block: 'start' }); }
      }).catch(function (e) { root.querySelector('#al-today').innerHTML = '<div class="sl-warn">' + esc(errText(e)) + '</div>'; });
    }
    load();
  }

  // b770 — "Record an absence": a lead took a call or a text themselves. Same record, same plan, same leads.
  function reasonFields(prefix, day) {
    return '<div class="sl-grid">' +
      '<div class="sl-f"><label for="' + prefix + '-from">First day off</label><input type="date" id="' + prefix + '-from" value="' + esc(day) + '"></div>' +
      '<div class="sl-f"><label for="' + prefix + '-to">Last day off</label><input type="date" id="' + prefix + '-to" value="' + esc(day) + '"></div>' +
      '<div class="sl-f"><label for="' + prefix + '-part">How much of the day</label><select id="' + prefix + '-part"><option value="all">The whole day</option><option value="am">The morning only</option><option value="pm">The afternoon only</option></select></div>' +
      '<div class="sl-f"><label for="' + prefix + '-why">Roughly why</label><select id="' + prefix + '-why"><option value="">Choose…</option><option value="sick">Unwell</option><option value="family">Family</option><option value="other">Something else</option></select></div>' +
      '<div class="sl-f"><label for="' + prefix + '-back">Expected back (if known)</label><input type="date" id="' + prefix + '-back"></div>' +
      '</div>' +
      '<div class="sl-f"><label for="' + prefix + '-note">Note (optional, 140 characters)</label><input type="text" id="' + prefix + '-note" maxlength="140" autocomplete="off"></div>';
  }
  function readReason(box, prefix) {
    var v = function (s) { return box.querySelector('#' + prefix + '-' + s).value; };
    return { date_from: v('from'), date_to: v('to') || v('from'), part_day: v('part'), reason_category: v('why'), expected_return: v('back') || null, note: v('note') || null };
  }
  function recordForm(box, day, reload) {
    if (box.firstChild) { box.innerHTML = ''; return; }
    box.innerHTML = '<section class="sl-card al-form"><h2>Record an absence</h2>' +
      '<p class="sl-note">For when somebody rang or texted you. Wren works out cover and tells the lead for that day, exactly as if they had reported it themselves.</p>' +
      '<div class="sl-f"><label for="rf-who">Who is off</label><select id="rf-who"><option value="">Loading…</option></select></div>' +
      reasonFields('rf', day) +
      '<div class="al-btns"><button type="button" class="sl-btn primary" id="rf-save">Record it</button><button type="button" class="sl-btn" id="rf-cancel">Cancel</button></div><div class="sl-msg" role="status"></div></section>';
    var sel = box.querySelector('#rf-who'), msg = box.querySelector('.sl-msg');
    api('/staff').then(function (d) {
      sel.innerHTML = '<option value="">Choose…</option>' + d.staff.map(function (s) { return '<option value="' + s.id + '">' + esc(s.first_name) + ' ' + esc(s.last_name || '') + '</option>'; }).join('');
    }).catch(function (e) { msg.className = 'sl-msg err'; msg.textContent = errText(e); });
    box.querySelector('#rf-cancel').onclick = function () { box.innerHTML = ''; };
    box.querySelector('#rf-save').onclick = function () {
      var body = readReason(box, 'rf'); body.staff_id = +sel.value;
      if (!body.staff_id) { msg.className = 'sl-msg err'; msg.textContent = 'Choose who is off.'; return; }
      if (!body.reason_category) { msg.className = 'sl-msg err'; msg.textContent = 'Choose roughly why: unwell, family or something else.'; return; }
      msg.className = 'sl-msg'; msg.textContent = 'Recording and working out cover…';
      api('/record', { method: 'POST', body: body }).then(function (r) {
        msg.className = 'sl-msg ok';
        msg.textContent = r.held ? 'Recorded. The lead will be told when quiet hours end.'
          : r.auto_closed ? 'Recorded. No cover is needed, so Wren has closed it and let the lead know.'
          : r.needs_cover ? 'Recorded. Cover is needed: the plan is below and the lead has been told.' : 'Recorded.';
        setTimeout(function () { box.innerHTML = ''; reload(); }, 1200);
      }).catch(function (e) { msg.className = 'sl-msg err'; msg.textContent = errText(e); });
    };
    box.scrollIntoView({ block: 'nearest' });
  }

  // ── b770: Seed, "Report that I'm off" ────────────────────────────────────────────────────────
  // The person reports for themselves. Nothing about cover or colleagues is shown here.
  var STAGE = { recorded: 'Recorded', waiting_morning: 'Recorded: your manager will see it first thing in the morning', seen: 'Your manager has it', cancelled: 'Cancelled' };
  function seedPage(root) {
    var today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
    api('/module').then(function (m) {
      if (!m.on || !m.line_on) {
        root.innerHTML = '<h1>Report that I\'m off</h1><section class="sl-card"><p>You cannot report an absence here yet. Ring the nursery and speak to your manager.</p></section>';
        return;
      }
      root.innerHTML = '<h1>Report that I\'m off</h1>' +
        '<p class="sl-sub">Tell us you will not be in. It goes straight to the person who sorts absences. You do not need to ring as well' + (m.phone_connected ? ' (you can ring ' + esc(m.phone) + ' instead if you would rather).' : '.') + '</p>' +
        '<section class="sl-card">' + reasonFields('me', today) +
        '<p class="sl-note">You only need to say roughly why. Please do not write anything about your health in the note. Only the people who sort absences see the reason.</p>' +
        '<div class="al-btns"><button type="button" class="sl-btn primary" id="me-send">Tell the nursery I\'m off</button></div><div class="sl-msg" role="status"></div></section>' +
        '<h2 class="al-h">What I have reported</h2><div id="me-list"></div>' +
        '<p class="sl-note">If you are unwell, <a href="/being-off-sick.html">Being off sick</a> explains what happens next, such as coming back and fit notes.</p>';
      var box = root, msg = root.querySelector('.sl-msg'), btn = root.querySelector('#me-send');
      box.querySelector('#me-from').min = today;
      box.querySelector('#me-from').addEventListener('change', function (e) { var t = box.querySelector('#me-to'); if (!t.value || t.value < e.target.value) t.value = e.target.value; });
      btn.onclick = function () {
        var body = readReason(box, 'me');
        if (!body.reason_category) { msg.className = 'sl-msg err'; msg.textContent = 'Choose roughly why: unwell, family or something else.'; return; }
        btn.disabled = true; msg.className = 'sl-msg'; msg.textContent = 'Sending…';
        api('/mine', { method: 'POST', body: body }).then(function (r) {
          msg.className = 'sl-msg ok'; msg.textContent = r.words || 'Recorded.'; list();
        }).catch(function (e) { btn.disabled = false; msg.className = 'sl-msg err'; msg.textContent = errText(e); });
      };
      function list() {
        api('/mine').then(function (d) {
          var el = root.querySelector('#me-list');
          el.innerHTML = d.reports.length ? '' : '<p class="sl-empty">Nothing in the last 30 days.</p>';
          d.reports.forEach(function (p) {
            var dates = p.date_from === p.date_to ? fmtDay(p.date_from) : fmtDay(p.date_from) + ' to ' + fmtDay(p.date_to);
            var row = document.createElement('div'); row.className = 'sl-card';
            row.innerHTML = '<div class="sl-row-t">' + esc(dates) + ', ' + esc(PART[p.part_day] || p.part_day) + '</div>' +
              '<span class="sl-pill">' + esc(REASON[p.reason_category] || p.reason_category) + '</span><span class="sl-pill ok">' + esc(STAGE[p.stage] || p.stage) + '</span>' +
              (p.note ? '<div class="sl-note">Your note: ' + esc(p.note) + '</div>' : '');
            el.appendChild(row);
          });
        }).catch(function () { /* the form still works without the list */ });
      }
      list();
    }).catch(function (e) {
      root.innerHTML = '<h1>Report that I\'m off</h1><section class="sl-card"><p>' + esc(e && e.module_off ? 'You cannot report an absence here yet. Ring the nursery and speak to your manager.' : errText(e)) + '</p></section>';
    });
  }

  function card(p, reload, compact) {
    var c = document.createElement('section');
    c.className = 'sl-card al-plan';
    c.id = 'plan-' + p.id;
    var st = STATUS[p.status] || [p.status, ''];
    // b770: no room went under ratio, so Wren closed it and the lead only got an FYI
    if (p.auto_closed && p.status === 'no_cover_needed') st = ['No cover needed: closed by Wren', 'ok'];
    var dates = p.date_from === p.date_to ? fmtDay(p.date_from) : fmtDay(p.date_from) + ' to ' + fmtDay(p.date_to);
    var html =
      '<div class="sl-row"><div><div class="sl-row-t">' + esc(p.first_name) + ' ' + esc(p.last_name || '') + '</div>' +
      '<div class="sl-row-m">' + esc(dates) + ', ' + esc(PART[p.part_day] || p.part_day) + (p.expected_return ? ' · expects to be back ' + esc(fmtDay(p.expected_return)) : '') + '</div>' +
      '<span class="sl-pill">' + esc(REASON[p.reason_category] || p.reason_category) + '</span>' +
      '<span class="sl-pill">' + esc(CHANNEL[p.channel] || p.channel) + '</span>' +
      '<span class="sl-pill ' + st[1] + '">' + esc(st[0]) + '</span>' +
      (p.note ? '<div class="sl-note">Note: ' + esc(p.note) + '</div>' : '') +
      '</div></div>';
    if (p.plan_text && !compact) {
      html += '<h3>Wren\'s plan</h3><div class="al-plan-text">' + esc(p.plan_text).replace(/\n/g, '<br>') + '</div>';
    } else if (p.plan_text) {
      html += '<details class="al-more"><summary>Plan</summary><div class="al-plan-text">' + esc(p.plan_text).replace(/\n/g, '<br>') + '</div></details>';
    }
    if (p.plan && p.plan.network) html += '<p class="sl-note">Ask the local staff network (coming): not switched on yet.</p>';
    var who = [];
    if (p.lead_name) who.push((p.auto_closed ? 'Let ' + esc(p.lead_name) + ' know' : 'Told ' + esc(p.lead_name)) + (p.lead_told_at ? ' at ' + esc(fmtWhen(p.lead_told_at)) : ''));
    else if (p.lead_due_at) who.push('Reported in quiet hours: the lead will be told at ' + esc(fmtWhen(p.lead_due_at)));
    if (p.lead_rule && p.lead_rule.skipped && p.lead_rule.skipped.length) who.push(p.lead_rule.skipped.length + ' on the list skipped (off that day, or already asked)');
    if (p.decided_name) who.push(esc({ approve: 'Approved', change: 'Changed', sort_myself: 'Taken on' }[p.decision] || 'Decided') + ' by ' + esc(p.decided_name) + ' at ' + esc(fmtWhen(p.decided_at)));
    if (who.length) html += '<p class="sl-note">' + who.join(' · ') + '</p>';
    html += '<div class="al-actions"></div><div class="al-decide"></div><div class="sl-msg" role="status"></div>';
    c.innerHTML = html;

    var msg = c.querySelector('.sl-msg');
    var acts = c.querySelector('.al-actions');
    if (p.actions && p.actions.length) {
      acts.innerHTML = '<h3>What Wren is doing</h3>';
      p.actions.forEach(function (a) {
        var row = document.createElement('div');
        row.className = 'sl-row';
        row.innerHTML = '<div><div class="sl-row-t">' + esc(KIND[a.kind] || a.kind) + (a.staff_name ? ': ' + esc(a.staff_name) : '') + '</div>' +
          '<div class="sl-row-m">' + esc(a.words || '') + '</div><span class="sl-pill' + (a.status === 'proposed' ? ' warn' : a.status === 'confirmed' ? ' ok' : '') + '">' + esc(ASTATUS[a.status] || a.status) + '</span>' +
          (a.kind === 'agency_email' && a.payload ? '<details class="al-more"><summary>Email draft</summary><pre class="al-pre">' + esc('To: ' + (a.payload.to || '') + '\nSubject: ' + a.payload.subject + '\n\n' + a.payload.body) + '</pre></details>' : '') +
          (a.kind === 'agency_call' && a.payload ? '<details class="al-more"><summary>James\'s phone script</summary><pre class="al-pre">' + esc(a.payload.script) + '</pre><p class="sl-note">James does not ring out yet: this is ready for when he does.</p></details>' : '') +
          '</div><div class="sl-row-a"></div>';
        if (a.status === 'proposed') {
          var box = row.querySelector('.sl-row-a');
          var yes = button('Put on the rota', 'primary small'), no = button('Not this one', 'small');
          yes.onclick = function () { act(a.id, 'confirm'); };
          no.onclick = function () { act(a.id, 'decline'); };
          box.appendChild(yes); box.appendChild(no);
        }
        acts.appendChild(row);
      });
    }
    function act(id, what) {
      msg.className = 'sl-msg'; msg.textContent = 'Saving…';
      api('/actions/' + id + '/' + what, { method: 'POST', body: {} }).then(reload).catch(function (e) { msg.className = 'sl-msg err'; msg.textContent = errText(e); });
    }

    if (['planned', 'waiting_lead', 'no_cover_needed', 'recorded'].indexOf(p.status) >= 0 && p.plan && !p.auto_closed) {
      var dz = c.querySelector('.al-decide');
      var bar = document.createElement('div'); bar.className = 'al-btns';
      var ok = button(p.needs_cover ? 'Approve plan' : 'Approve: tell the room', 'primary');
      var ch = button('Change', ''), mine = button('I\'ll sort it', '');
      ok.onclick = function () { decide({ decision: 'approve' }); };
      mine.onclick = function () { decide({ decision: 'sort_myself' }); };
      ch.onclick = function () { changePanel(dz, p, decide); };
      if (p.needs_cover) bar.appendChild(ok); else bar.appendChild(ok);
      bar.appendChild(ch); bar.appendChild(mine);
      // b770: children reported off (or in after all) since the plan was made? Work it out again.
      var again = button('Check again', '');
      again.onclick = function () {
        msg.className = 'sl-msg'; msg.textContent = 'Checking the rota and the register…';
        api('/plans/' + p.id + '/recheck', { method: 'POST', body: {} }).then(function (r) {
          msg.className = 'sl-msg ok'; msg.textContent = r.changed ? (r.needs_cover ? 'Cover is needed now.' : 'No cover is needed any more.') : 'Nothing has changed.';
          setTimeout(reload, 900);
        }).catch(function (e) { msg.className = 'sl-msg err'; msg.textContent = errText(e); });
      };
      bar.appendChild(again);
      dz.appendChild(bar);
    }
    function decide(body) {
      msg.className = 'sl-msg'; msg.textContent = 'Saving…';
      api('/plans/' + p.id + '/decide', { method: 'POST', body: body }).then(function (r) {
        msg.className = 'sl-msg ok'; msg.textContent = r.sent ? 'Done. On dev nothing was sent.' : 'Done.';
        setTimeout(reload, 400);
      }).catch(function (e) { msg.className = 'sl-msg err'; msg.textContent = errText(e); });
    }
    return c;
  }

  function changePanel(dz, p, decide) {
    var old = dz.querySelector('.al-change'); if (old) { old.remove(); return; }
    var box = document.createElement('div'); box.className = 'al-change';
    var html = '<h3>Choose a different option</h3>';
    (p.plan.days || []).forEach(function (d, di) {
      (d.steps || []).forEach(function (s, si) {
        var alt = (d.alternatives || [])[si]; if (!alt) return;
        var g = alt.gap;
        html += '<fieldset class="al-fs"><legend>' + esc(fmtDay(d.date)) + ': ' + esc(g.room) + ' ' + esc(g.start) + '–' + esc(g.end) + ' (' + g.short + ' short)</legend>';
        alt.options.forEach(function (o, oi) {
          var chosen = s.kind === o.kind && s.name === o.name;
          html += '<label class="al-opt' + (o.fixes ? '' : ' al-no') + '"><input type="radio" name="g' + di + '-' + si + '" value="' + oi + '"' + (chosen ? ' checked' : '') + (o.fixes ? '' : ' disabled') + '> ' +
            '<span><b>' + esc(KIND[o.kind] || o.kind) + '</b> ' + esc(o.name) + (o.fixes ? '' : ': ' + esc(o.why_not)) + '</span></label>';
        });
        html += '<label class="al-opt"><input type="radio" name="g' + di + '-' + si + '" value="skip"> <span>Nothing: I will sort this gap myself</span></label></fieldset>';
      });
    });
    html += '<div class="sl-f"><label for="al-cnote-' + p.id + '">Note (optional)</label><input type="text" id="al-cnote-' + p.id + '" maxlength="300"></div>';
    box.innerHTML = html;
    var go = button('Approve with these changes', 'primary');
    go.onclick = function () {
      var picks = [];
      box.querySelectorAll('fieldset').forEach(function (fs) {
        var r = fs.querySelector('input:checked'); if (!r) return;
        var m = r.name.match(/^g(\d+)-(\d+)$/);
        picks.push({ day: +m[1], step: +m[2], option: r.value === 'skip' ? 'skip' : +r.value });
      });
      decide({ decision: 'change', picks: picks, note: box.querySelector('input[type=text]').value });
    };
    box.appendChild(go);
    dz.appendChild(box);
  }

  function button(label, cls) { var b = document.createElement('button'); b.type = 'button'; b.className = 'sl-btn ' + (cls || ''); b.textContent = label; return b; }

  // ── b770: is the Staff cover module on here? ─────────────────────────────────────────────────
  // Every page starts with this. Off = one plain card (and, for a manager, the switch); never an error.
  function moduleGate(root, title, then) {
    api('/module').then(function (m) {
      if (m.on) { then(m); return; }
      root.innerHTML = '<h1>' + esc(title) + '</h1><section class="sl-card"><h2>Staff cover is not switched on</h2>' +
        '<p class="sl-note">Staff cover lets staff tell Wren they are off (in Seed, or by phone), works out from the rota and the children who are in whether cover is needed, and tells the right person for that day.</p>' +
        (m.can_switch ? '<button type="button" class="sl-btn primary" id="al-mod-on">Switch on Staff cover</button><div class="sl-msg" role="status"></div>'
          : '<p class="sl-note">A manager can switch it on in Roost, under Staff cover settings.</p>') + '</section>';
      var b = root.querySelector('#al-mod-on');
      if (b) b.onclick = function () {
        var msg = root.querySelector('.sl-msg'); msg.className = 'sl-msg'; msg.textContent = 'Switching on…';
        api('/module', { method: 'PUT', body: { on: true } }).then(function () { moduleGate(root, title, then); })
          .catch(function (e) { msg.className = 'sl-msg err'; msg.textContent = errText(e); });
      };
    }).catch(function (e) {
      root.innerHTML = '<h1>' + esc(title) + '</h1><div class="sl-warn">' + esc(e && e.module_off ? 'Staff cover is not switched on.' : errText(e)) + '</div>';
    });
  }

  // ── Settings: the module, who is told by day, quiet hours, what Wren decides, cover contacts ──────
  var DAYNAME = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday' };
  function settingsPage(root) {
    moduleGate(root, 'Staff cover', function (m) {
      root.innerHTML =
        '<h1>Staff cover</h1>' +
        '<p class="sl-sub">Staff tell Wren they are off. Wren works out from the rota and the children who are in whether cover is needed, and tells the right person for that day. <a href="/absences-today.html">Absences today</a></p>' +
        '<section class="sl-card"><h2>The module</h2>' +
        '<p><span class="sl-pill ok">Staff cover is on</span> <span class="sl-pill' + (m.phone_connected ? ' ok' : '') + '">' + esc(m.phone_words) + '</span></p>' +
        '<p class="sl-note">Three ways to report an absence, all making the same record: staff tap <b>Report that I\'m off</b> in Seed; a lead uses <b>Record an absence</b> on Absences today; or staff ring the phone line' +
        (m.phone_connected ? ' on ' + esc(m.phone) + '.' : ' (not connected yet: the module works without it).') + '</p>' +
        (m.can_switch ? '<button type="button" class="sl-btn" id="al-mod-off">Switch Staff cover off</button><div class="sl-msg" role="status" id="al-mod-msg"></div>' : '') +
        '</section>' +
        '<section class="sl-card"><h2>Who can work Staff cover in Nest</h2><div id="al-perm"></div></section>' +
        '<section class="sl-card"><h2>Who is told</h2><div id="al-leads"></div></section>' +
        '<section class="sl-card"><h2>The absence line code</h2><div id="al-codes"></div></section>' +
        '<section class="sl-card"><h2>Cover contacts</h2><p class="sl-note">Bank staff, agencies and other settings Wren can suggest when nobody inside is free. Agencies are always the last choice.</p><div id="al-contacts"></div></section>';
      var off = root.querySelector('#al-mod-off');
      if (off) off.onclick = function () {
        if (!window.confirm('Switch Staff cover off? Staff will not be able to report an absence in Seed, and nobody will be told. Nothing is deleted.')) return;
        api('/module', { method: 'PUT', body: { on: false } }).then(function () { settingsPage(root); })
          .catch(function (e) { var x = root.querySelector('#al-mod-msg'); x.className = 'sl-msg err'; x.textContent = errText(e); });
      };
      loadPerm(root.querySelector('#al-perm'), function () { loadLeads(root.querySelector('#al-leads')); });
      loadLeads(root.querySelector('#al-leads'));
      loadCodes(root.querySelector('#al-codes'));
      loadContacts(root.querySelector('#al-contacts'));
    });
  }

  function loadLeads(el) {
    api('/settings').then(function (d) {
      var st = d.settings, SENIOR = d.senior_word || 'senior_on_rota';
      var people = {};
      (d.candidates || []).forEach(function (c) { people[c.id] = { id: c.id, name: (c.first_name + ' ' + (c.last_name || '')).trim() }; });
      (d.people || []).forEach(function (l) {
        people[l.id] = { id: l.id, name: ((l.preferred_name || l.first_name) + ' ' + (l.last_name || '')).trim(), has_phone: l.has_phone, roost_ok: l.roost_ok, holds: l.holds,
          phones_roost: l.phones_roost, phones_nest: l.phones_nest, phones_seed: l.phones_seed, known: true };
      });
      var every = (st.lead_ids || []).slice();
      var byDay = {}; (d.weekdays || []).forEach(function (k) { byDay[k] = ((st.lead_rules || {})[k] || []).slice(); });
      var perDay = (d.weekdays || []).some(function (k) { return byDay[k].length; });

      function label(item) {
        if (item === SENIOR) return '<b>The most senior person on the rota that morning</b>';
        var p = people[item] || { name: 'Staff ' + item };
        var s = esc(p.name);
        if (p.known) {
          if (p.holds === false) s += ' <span class="sl-pill warn">needs the Staff cover permission</span>';
          else s += ' <span class="sl-pill ok">has Nest access + permission</span>';
          if (!p.phones_nest && !p.phones_roost && !p.phones_seed) s += ' <span class="sl-pill warn">no phone signed up: Nest bell only</span>';
          else s += ' <span class="sl-pill ok">phone signed up' + (p.phones_nest ? ' (Nest)' : p.phones_roost ? ' (Roost)' : ' (Seed)') + '</span>';
        }
        return s;
      }
      function listHtml(key, items, allowSenior) {
        var h = '<ol class="al-leads" data-list="' + key + '">';
        items.forEach(function (it, i) {
          h += '<li><span>' + label(it) + '</span><span class="al-btns">' +
            '<button type="button" class="sl-btn small" data-up="' + key + ':' + i + '"' + (i ? '' : ' disabled') + ' aria-label="Move up">↑</button>' +
            '<button type="button" class="sl-btn small" data-rm="' + key + ':' + i + '">Remove</button></span></li>';
        });
        h += '</ol>';
        var opts = (d.candidates || []).filter(function (c) { return items.indexOf(c.id) < 0 && c.holds; })
          .map(function (c) { return '<option value="' + c.id + '">' + esc(c.first_name) + ' ' + esc(c.last_name || '') + '</option>'; }).join('');
        if (allowSenior && items.indexOf(SENIOR) < 0) opts += '<option value="' + SENIOR + '">The most senior person on the rota that morning</option>';
        h += '<div class="sl-f"><label for="al-add-' + key + '">Add</label><select id="al-add-' + key + '" data-add="' + key + '"><option value="">Choose…</option>' + opts + '</select></div>';
        return h;
      }
      function listOf(key) { return key === 'every' ? every : byDay[key]; }

      function draw() {
        var html = '<p class="sl-note">In order: Wren tells the first person (in the app and on their phone), and the next one if nobody answers in time. Somebody who is off that day themselves is skipped.</p>' +
          '<h3>Every day</h3>' + listHtml('every', every, true) +
          (every.length ? '' : '<p class="sl-empty">Nobody yet: Wren tells a manager instead.</p>') +
          '<div class="sl-f"><label class="al-check"><input type="checkbox" id="al-perday"' + (perDay ? ' checked' : '') + '> Different people on different days</label></div>';
        if (perDay) {
          html += '<p class="sl-note">A day with nobody listed uses the "Every day" list.</p>';
          (d.weekdays || []).forEach(function (k) { html += '<h3>' + DAYNAME[k] + '</h3>' + listHtml(k, byDay[k], true); });
        }
        html += '<h3>When</h3><div class="sl-grid">' +
          '<div class="sl-f"><label for="al-esc">Ask the next person after (minutes)</label><input type="number" id="al-esc" min="5" max="120" value="' + esc(st.escalate_after_min) + '"></div>' +
          '<div class="sl-f"><label for="al-qf">Quiet hours start</label><input type="time" id="al-qf" value="' + esc(st.quiet.from) + '"></div>' +
          '<div class="sl-f"><label for="al-qt">Quiet hours end</label><input type="time" id="al-qt" value="' + esc(st.quiet.to) + '"></div></div>' +
          '<div class="sl-f"><label class="al-check"><input type="checkbox" id="al-qon"' + (st.quiet.on ? ' checked' : '') + '> Keep quiet hours: an absence reported overnight is recorded, and the lead is told when quiet hours end (straight away if the absence is for today)</label></div>' +
          '<h3>When no cover is needed</h3>' +
          '<div class="sl-f"><label class="al-check"><input type="checkbox" id="al-auto"' + (st.auto_when_no_cover ? ' checked' : '') + '> Wren closes it and just lets the lead know (no task, nothing to approve)</label></div>' +
          '<p class="sl-note">When cover is needed the lead always decides: Wren never moves people by itself.</p>' +
          '<p><span class="sl-pill' + (st.send_to_staff ? ' ok' : '') + '">Messages to colleagues: ' + (st.send_to_staff ? 'on' : 'off') + '</span> ' +
          '<span class="sl-note">' + (st.send_to_staff ? 'The room is told in the app when a colleague is off.' : 'Wren shows what it would say to colleagues but sends nothing. The owner switches this on.') + (d.dev ? ' On dev nothing is ever sent.' : '') + '</span></p>' +
          '<div class="sl-f"><label class="al-check"><input type="checkbox" id="al-on"' + (st.enabled ? ' checked' : '') + '> Staff can report an absence (Seed and the phone line)</label></div>' +
          (d.can_edit ? '<button type="button" class="sl-btn primary" id="al-save">Save</button>' : '<p class="sl-note">Only a manager can change these.</p>') + '<div class="sl-msg" role="status"></div>';
        el.innerHTML = html;
        el.querySelectorAll('[data-up]').forEach(function (b) { b.onclick = function () { var p = b.dataset.up.split(':'), l = listOf(p[0]), i = +p[1]; var t = l[i - 1]; l[i - 1] = l[i]; l[i] = t; keep(); draw(); }; });
        el.querySelectorAll('[data-rm]').forEach(function (b) { b.onclick = function () { var p = b.dataset.rm.split(':'); listOf(p[0]).splice(+p[1], 1); keep(); draw(); }; });
        el.querySelectorAll('[data-add]').forEach(function (s) { s.onchange = function () {
          if (!s.value) return;
          listOf(s.dataset.add).push(s.value === SENIOR ? SENIOR : +s.value); keep(); draw();
        }; });
        el.querySelector('#al-perday').onchange = function (e) {
          perDay = e.target.checked; keep(); draw();
        };
        var save = el.querySelector('#al-save');
        if (save) save.onclick = function () {
          var m = el.querySelector('.sl-msg'); m.className = 'sl-msg'; m.textContent = 'Saving…';
          keep();
          // "the most senior person on the rota" in the every-day list is saved as each weekday's own rule
          // (the single list holds people only, so an older Wren still reads it)
          var rules = {}, senior = every.indexOf(SENIOR) >= 0;
          (d.weekdays || []).forEach(function (k) { if (perDay && byDay[k].length) rules[k] = byDay[k]; else if (senior) rules[k] = every.slice(); });
          api('/settings', { method: 'PUT', body: { lead_ids: every.filter(function (x) { return x !== SENIOR; }), lead_rules: rules, enabled: st.enabled,
            escalate_after_min: st.escalate_after_min, quiet: st.quiet, auto_when_no_cover: st.auto_when_no_cover } })
            .then(function () { m.className = 'sl-msg ok'; m.textContent = 'Saved.'; setTimeout(function () { loadLeads(el); }, 500); })
            .catch(function (e) { m.className = 'sl-msg err'; m.textContent = errText(e); });
        };
      }
      // carry what is typed in the form across a redraw
      function keep() {
        var g = function (id) { return el.querySelector(id); };
        if (!g('#al-esc')) return;
        st.escalate_after_min = +g('#al-esc').value || st.escalate_after_min;
        st.quiet = { on: g('#al-qon').checked, from: g('#al-qf').value || st.quiet.from, to: g('#al-qt').value || st.quiet.to };
        st.auto_when_no_cover = g('#al-auto').checked;
        st.enabled = g('#al-on').checked;
      }
      draw();
    }).catch(function (e) { el.innerHTML = '<div class="sl-warn">' + esc(errText(e)) + '</div>'; });
  }

  var CKIND = { bank_staff: 'Bank staff', agency: 'Agency', other_setting: 'Another setting' };
  function loadContacts(el) {
    api('/contacts').then(function (d) {
      var roomName = function (id) { var r = d.rooms.find(function (x) { return x.id === id; }); return r ? r.name : 'room ' + id; };
      var html = d.contacts.length ? '' : '<p class="sl-empty">None yet.</p>';
      d.contacts.forEach(function (c) {
        html += '<div class="sl-row' + (c.active ? '' : ' al-off') + '"><div><div class="sl-row-t">' + esc(c.name) + '</div>' +
          '<div class="sl-row-m">' + esc(CKIND[c.kind]) + ' · ' + esc(c.room_ids && c.room_ids.length ? c.room_ids.map(roomName).join(', ') : 'any room') +
          (c.ages ? ' · ' + esc(c.ages) : '') + (c.qualification_level != null ? ' · level ' + esc(c.qualification_level) : '') +
          (c.cost_per_hour != null ? ' · £' + Number(c.cost_per_hour).toFixed(2) + '/h' : '') + '</div>' +
          '<div class="sl-row-m">' + esc([c.phone, c.email].filter(Boolean).join(' · ')) + '</div>' +
          (c.notes ? '<div class="sl-note">' + esc(c.notes) + '</div>' : '') + (c.active ? '' : '<span class="sl-pill">not active</span>') +
          '</div><div class="sl-row-a"><button type="button" class="sl-btn small" data-edit="' + c.id + '">Edit</button></div></div>';
      });
      html += '<button type="button" class="sl-btn primary" id="al-new">Add a contact</button><div id="al-form"></div>';
      el.innerHTML = html;
      el.querySelector('#al-new').onclick = function () { form(null); };
      el.querySelectorAll('[data-edit]').forEach(function (b) { b.onclick = function () { form(d.contacts.find(function (x) { return x.id === +b.dataset.edit; })); }; });
      function form(c) {
        c = c || { kind: 'bank_staff', room_ids: [], active: true };
        var f = el.querySelector('#al-form');
        f.innerHTML = '<div class="sl-card al-form"><h3>' + (c.id ? 'Edit contact' : 'New contact') + '</h3>' +
          '<div class="sl-grid"><div class="sl-f"><label for="cf-kind">Kind</label><select id="cf-kind">' +
          Object.keys(CKIND).map(function (k) { return '<option value="' + k + '"' + (c.kind === k ? ' selected' : '') + '>' + CKIND[k] + '</option>'; }).join('') + '</select></div>' +
          '<div class="sl-f"><label for="cf-name">Name</label><input type="text" id="cf-name" value="' + esc(c.name || '') + '"></div>' +
          '<div class="sl-f"><label for="cf-phone">Phone</label><input type="tel" id="cf-phone" value="' + esc(c.phone || '') + '"></div>' +
          '<div class="sl-f"><label for="cf-email">Email</label><input type="text" id="cf-email" inputmode="email" value="' + esc(c.email || '') + '"></div>' +
          '<div class="sl-f"><label for="cf-ages">Ages they can work with</label><input type="text" id="cf-ages" value="' + esc(c.ages || '') + '"></div>' +
          '<div class="sl-f"><label for="cf-lvl">Qualification level</label><input type="number" id="cf-lvl" min="0" max="8" value="' + esc(c.qualification_level == null ? '' : c.qualification_level) + '"></div>' +
          '<div class="sl-f"><label for="cf-cost">Cost per hour (£)</label><input type="number" id="cf-cost" min="0" step="0.01" value="' + esc(c.cost_per_hour == null ? '' : c.cost_per_hour) + '"></div>' +
          '<div class="sl-f"><span class="sl-l">Rooms (none ticked = any)</span>' + d.rooms.map(function (r) {
            return '<label class="al-check"><input type="checkbox" class="cf-room" value="' + r.id + '"' + ((c.room_ids || []).indexOf(r.id) >= 0 ? ' checked' : '') + '> ' + esc(r.name) + '</label>';
          }).join('') + '</div></div>' +
          '<div class="sl-f"><label for="cf-notes">Notes</label><textarea id="cf-notes" rows="2">' + esc(c.notes || '') + '</textarea></div>' +
          '<div class="sl-f"><label class="al-check"><input type="checkbox" id="cf-active"' + (c.active ? ' checked' : '') + '> Active</label></div>' +
          '<div class="al-btns"><button type="button" class="sl-btn primary" id="cf-save">Save</button><button type="button" class="sl-btn" id="cf-cancel">Cancel</button></div><div class="sl-msg" role="status"></div></div>';
        f.querySelector('#cf-cancel').onclick = function () { f.innerHTML = ''; };
        f.querySelector('#cf-save').onclick = function () {
          var m = f.querySelector('.sl-msg'); m.className = 'sl-msg'; m.textContent = 'Saving…';
          var body = { kind: f.querySelector('#cf-kind').value, name: f.querySelector('#cf-name').value, phone: f.querySelector('#cf-phone').value,
            email: f.querySelector('#cf-email').value, ages: f.querySelector('#cf-ages').value, qualification_level: f.querySelector('#cf-lvl').value,
            cost_per_hour: f.querySelector('#cf-cost').value, notes: f.querySelector('#cf-notes').value, active: f.querySelector('#cf-active').checked,
            room_ids: Array.prototype.map.call(f.querySelectorAll('.cf-room:checked'), function (x) { return +x.value; }) };
          api('/contacts' + (c.id ? '/' + c.id : ''), { method: c.id ? 'PUT' : 'POST', body: body })
            .then(function () { loadContacts(el); }).catch(function (e) { m.className = 'sl-msg err'; m.textContent = errText(e); });
        };
        f.scrollIntoView({ block: 'nearest' });
      }
    }).catch(function (e) { el.innerHTML = '<div class="sl-warn">' + esc(errText(e)) + '</div>'; });
  }


  // ── b774: who may work Staff cover in Nest (a per-staff permission), and the absence-line codes ─────────────
  function loadPerm(el, changed) {
    api('/settings').then(function (d) {
      var named = {}; (d.settings.lead_ids || []).forEach(function (i) { named[i] = 1; });
      Object.keys(d.settings.lead_rules || {}).forEach(function (k) { (d.settings.lead_rules[k] || []).forEach(function (i) { named[i] = 1; }); });
      var holders = (d.candidates || []).filter(function (c) { return c.holds; });
      var rest = (d.candidates || []).filter(function (c) { return !c.holds; });
      el.innerHTML = '<p class="sl-note">Leads work Staff cover from <b>Nest</b> (More, then Staff cover): who is off, the plan, Approve or Change. They need Nest access and this permission; they do not need Roost. Managers always have it. Only people who hold it can be chosen as a lead below.</p>' +
        '<ul class="al-perm">' + holders.map(function (c) {
          var mgr = ['manager', 'deputy_manager', 'admin'].indexOf(c.role) >= 0;
          return '<li><span>' + esc(c.first_name) + ' ' + esc(c.last_name || '') + (mgr ? ' <span class="sl-pill">manager: always</span>' : '') + (c.has_pin ? '' : ' <span class="sl-pill warn">no Nest sign-in yet</span>') + '</span>' +
            (!mgr && d.can_edit ? '<button type="button" class="sl-btn small" data-revoke="' + c.id + '"' + (named[c.id] ? ' disabled title="Take them off the leads first"' : '') + '>Remove</button>' : '') + '</li>';
        }).join('') + '</ul>' +
        (d.can_edit ? '<div class="sl-f"><label for="al-grant">Give the permission to</label><select id="al-grant"><option value="">Choose…</option>' + rest.map(function (c) { return '<option value="' + c.id + '">' + esc(c.first_name) + ' ' + esc(c.last_name || '') + '</option>'; }).join('') + '</select></div>' : '') +
        '<div class="sl-msg" role="status"></div>';
      var msg = el.querySelector('.sl-msg');
      function send(id, grant) {
        api('/lead-permission', { method: 'POST', body: { staff_id: id, grant: grant } })
          .then(function () { loadPerm(el, changed); if (changed) changed(); })
          .catch(function (e) { msg.className = 'sl-msg err'; msg.textContent = errText(e); });
      }
      el.querySelectorAll('[data-revoke]').forEach(function (b) { b.onclick = function () { send(+b.dataset.revoke, false); }; });
      var g = el.querySelector('#al-grant'); if (g) g.onchange = function () { if (g.value) send(+g.value, true); };
    }).catch(function (e) { el.innerHTML = '<div class="sl-warn">' + esc(errText(e)) + '</div>'; });
  }

  function loadCodes(el) {
    Promise.all([api('/settings'), api('/codes')]).then(function (r) {
      var d = r[0], c = r[1].codes || [], st = d.settings;
      var set = c.filter(function (x) { return x.is_set; }).length;
      el.innerHTML = '<p class="sl-note">Staff ring the nursery number and say <b>"' + esc(st.james_phrase) + '"</b>. James asks for their name and their own ' + esc(st.code_length) + '-digit code. Only a correct code lets him record an absence. Each person sets their own in <b>Nest, More, My absence line code</b>. You cannot see a code; the only thing you can do is reset one, and the person sets a new one.</p>' +
        '<p><span class="sl-pill ' + (st.vapi_enabled ? 'ok' : '') + '">Phone: ' + (st.vapi_enabled ? 'James may record absences' : 'James cannot record absences yet') + '</span> <span class="sl-pill">' + set + ' of ' + c.length + ' staff have a code</span></p>' +
        '<div class="sl-grid">' +
        '<div class="sl-f"><label for="al-cl">Code length</label><select id="al-cl">' + [4, 5, 6].map(function (n) { return '<option' + (n === st.code_length ? ' selected' : '') + '>' + n + '</option>'; }).join('') + '</select></div>' +
        '<div class="sl-f"><label for="al-mc">Wrong tries on one call before James stops</label><input type="number" id="al-mc" min="2" max="5" value="' + esc(st.max_wrong_per_call) + '"></div>' +
        '<div class="sl-f"><label for="al-md">Wrong tries in a day before the code locks</label><input type="number" id="al-md" min="3" max="10" value="' + esc(st.max_wrong_per_day) + '"></div>' +
        '<div class="sl-f"><label for="al-ph">What staff say to James</label><input type="text" id="al-ph" maxlength="40" value="' + esc(st.james_phrase) + '"></div></div>' +
        (d.can_edit ? '<button type="button" class="sl-btn" id="al-cs">Save code settings</button> ' : '') + '<div class="sl-msg" role="status" id="al-cm"></div>' +
        '<ul class="al-perm">' + c.map(function (x) {
          return '<li><span>' + esc(x.first_name) + ' ' + esc(x.last_name || '') + ' ' +
            (x.locked ? '<span class="sl-pill warn">locked</span>' : x.is_set ? '<span class="sl-pill ok">code set</span>' : '<span class="sl-pill">no code</span>') + '</span>' +
            (d.can_edit && (x.is_set || x.locked) ? '<button type="button" class="sl-btn small" data-reset="' + x.id + '">Reset</button>' : '') + '</li>';
        }).join('') + '</ul>';
      var msg = el.querySelector('#al-cm');
      el.querySelectorAll('[data-reset]').forEach(function (b) { b.onclick = function () {
        if (!window.confirm('Clear this code? They will have to set a new one before James can take an absence from them.')) return;
        api('/codes/' + b.dataset.reset + '/reset', { method: 'POST', body: {} }).then(function () { loadCodes(el); })
          .catch(function (e) { msg.className = 'sl-msg err'; msg.textContent = errText(e); });
      }; });
      var save = el.querySelector('#al-cs');
      if (save) save.onclick = function () {
        api('/settings', { method: 'PUT', body: { code_length: +el.querySelector('#al-cl').value, max_wrong_per_call: +el.querySelector('#al-mc').value,
          max_wrong_per_day: +el.querySelector('#al-md').value, james_phrase: el.querySelector('#al-ph').value } })
          .then(function () { msg.className = 'sl-msg ok'; msg.textContent = 'Saved. People who already have a code keep it, whatever the length.'; })
          .catch(function (e) { msg.className = 'sl-msg err'; msg.textContent = errText(e); });
      };
    }).catch(function (e) { el.innerHTML = '<div class="sl-warn">' + esc(errText(e)) + '</div>'; });
  }

  // ── b774: My absence line code (Nest, More; and Seed, My details) ─────────────────────────────────────────
  function codePage(root) {
    api('/code').then(function (c) {
      var n = c.length || 4;
      root.innerHTML = '<h1>My absence line code</h1>' +
        '<p class="sl-sub">When you ring the nursery to say you are off, say <b>"' + esc(c.phrase || 'absence line') + '"</b>. James asks for your name and this code, so only you can report your own absence. Nobody can see your code, not even a manager.</p>' +
        '<section class="sl-card"><p><span class="sl-pill ' + (c.locked ? 'warn' : c.is_set ? 'ok' : '') + '">' + (c.locked ? 'Locked: ask a manager to reset it' : c.is_set ? 'Your code is set' : 'No code yet') + '</span>' +
        (c.set_at ? ' <span class="sl-note">Set ' + esc(fmtWhen(c.set_at)) + '</span>' : '') + '</p>' +
        '<form id="ac-form" autocomplete="off">' +
        '<div class="sl-f"><label for="ac-pin">Your usual PIN (to check it is you)</label><input type="password" id="ac-pin" inputmode="numeric" autocomplete="off" maxlength="8"></div>' +
        '<div class="sl-f"><label for="ac-code">New ' + n + '-digit code</label><input type="password" id="ac-code" inputmode="numeric" pattern="[0-9]*" autocomplete="off" maxlength="' + n + '"></div>' +
        '<div class="sl-f"><label for="ac-code2">The same code again</label><input type="password" id="ac-code2" inputmode="numeric" pattern="[0-9]*" autocomplete="off" maxlength="' + n + '"></div>' +
        '<p class="sl-note">Not your PIN, not a run like 1234, not one number repeated, not your birth year.</p>' +
        '<button type="submit" class="sl-btn primary">' + (c.is_set ? 'Change my code' : 'Set my code') + '</button><div class="sl-msg" role="status" id="ac-msg"></div></form></section>' +
        '<section class="sl-card"><h2>You can also</h2><p class="sl-note">Report that you are off in Seed ("Report that I\'m off"). No code is needed there, because you are already signed in.</p></section>';
      root.querySelector('#ac-form').onsubmit = function (ev) {
        ev.preventDefault();
        var m = root.querySelector('#ac-msg'); m.className = 'sl-msg'; m.textContent = 'Saving…';
        api('/code', { method: 'PUT', body: { pin: root.querySelector('#ac-pin').value, code: root.querySelector('#ac-code').value, code_again: root.querySelector('#ac-code2').value } })
          .then(function (r) { m.className = 'sl-msg ok'; m.textContent = r.words; setTimeout(function () { codePage(root); }, 1800); })
          .catch(function (e) { m.className = 'sl-msg err'; m.textContent = errText(e); });
      };
    }).catch(function (e) { root.innerHTML = '<div class="sl-warn">' + esc(errText(e)) + '</div>'; });
  }

  window.WrenAbsenceLine = { todayPage: todayPage, nestPage: nestPage, settingsPage: settingsPage, seedPage: seedPage, codePage: codePage };
})();
