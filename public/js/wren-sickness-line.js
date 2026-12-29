/* b667 (28 Nov 2026) — the sickness line.
 *
 *   WrenSickness.staffPage(el)    Seed → "Being off sick": the rules, my own reports, a form to sign.
 *   WrenSickness.managerPage(el)  Roost only (b703) → "Sickness line": who has rung in, cover, return to work,
 *                                 Who Wren tells, James's script, rules, who has looked.
 *   mineCard / tellsPage / alertPage / helpPage — b703.
 *
 * One file for both portals, because not every manager is on the Roost list: the deputy works on Seed.
 * Everything is built with DOM nodes and textContent, so nothing a caller said can become markup.
 * Colours come from tokens (public/css/wren-sickness-line.css). No colour literal in this file.
 */
(function () {
  'use strict';

  function h(tag, attrs, kids) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    });
    (Array.isArray(kids) ? kids : kids === undefined ? [] : [kids]).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    });
    return el;
  }
  function api(path, opt) {
    return window.Wren.api('/api/sickness-line' + path, opt);
  }
  function errText(e) { return (e && (e.error || e.message)) || 'Something went wrong. Try again.'; }
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function day(ymd) {
    if (!ymd) return 'not known';
    var p = String(ymd).slice(0, 10).split('-').map(Number);
    var d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    return DAYS[d.getUTCDay()] + ' ' + p[2] + ' ' + MONTHS[p[1] - 1];
  }
  function clock(iso) {
    if (!iso) return '';
    try { return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }); } catch (e) { return ''; }
  }
  function when(iso) {
    if (!iso) return '';
    try { return new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Europe/London' }) + ' at ' + clock(iso); } catch (e) { return ''; }
  }
  function range(a, b) { return !b || a === b ? day(a) : day(a) + ' to ' + day(b); }
  function pill(text, kind) { return h('span', { class: 'sl-pill' + (kind ? ' ' + kind : ''), text: text }); }
  function yn(v) { return v === true ? 'Yes' : v === false ? 'No' : 'Not said'; }
  function dl(pairs) {
    var el = h('dl', { class: 'sl-dl' });
    pairs.forEach(function (p) { if (p) { el.appendChild(h('dt', { text: p[0] })); el.appendChild(h('dd', null, p[1])); } });
    return el;
  }
  function dialog(title, body, buttons) {
    var d = h('dialog', { class: 'sl-dialog', 'aria-label': title });
    var msg = h('div', { class: 'sl-msg', role: 'status', 'aria-live': 'polite' });
    var foot = h('div', { class: 'sl-dialog-foot' });
    function close() { try { d.close(); } catch (e) {} d.remove(); }
    (buttons || []).forEach(function (b) {
      var btn = h('button', { type: 'button', class: 'sl-btn' + (b.primary ? ' primary' : ''), text: b.label });
      btn.addEventListener('click', function () {
        if (!b.run) return close();
        btn.disabled = true; msg.className = 'sl-msg'; msg.textContent = 'Working…';
        Promise.resolve().then(function () { return b.run(); }).then(function (keep) { if (keep !== true) close(); else { btn.disabled = false; msg.textContent = ''; } })
          .catch(function (e) { btn.disabled = false; msg.className = 'sl-msg err'; msg.textContent = errText(e); });
      });
      foot.appendChild(btn);
    });
    foot.appendChild(h('button', { type: 'button', class: 'sl-btn', text: 'Close', onclick: close }));
    d.appendChild(h('h2', { text: title })); d.appendChild(body); d.appendChild(msg); d.appendChild(foot);
    d.addEventListener('cancel', function () { setTimeout(function () { d.remove(); }, 0); });
    document.body.appendChild(d);
    if (d.showModal) d.showModal(); else d.setAttribute('open', '');
    return { el: d, close: close, msg: msg };
  }
  function field(label, input, hint) {
    var id = 'sl-' + Math.random().toString(36).slice(2, 9);
    input.id = id;
    return h('div', { class: 'sl-f' }, [h('label', { for: id, text: label }), input, hint ? h('div', { class: 'sl-hint', text: hint }) : null]);
  }
  function yesNo(name, value) {
    var wrap = h('div', { class: 'sl-yn', role: 'radiogroup' });
    [['yes', 'Yes'], ['no', 'No']].forEach(function (o) {
      var inp = h('input', { type: 'radio', name: name, value: o[0] });
      if ((value === true && o[0] === 'yes') || (value === false && o[0] === 'no')) inp.checked = true;
      wrap.appendChild(h('label', null, [inp, o[1]]));
    });
    wrap.value = function () { var c = wrap.querySelector('input:checked'); return c ? c.value === 'yes' : null; };
    return wrap;
  }

  // ════════════════════════════════════════════════════════════════════════════════════════════
  // Staff: "Being off sick"
  // ════════════════════════════════════════════════════════════════════════════════════════════
  function rulesCards(r) {
    var number = r.sickness_number || 'the nursery number';
    var steps = h('ol', { class: 'sl-steps' }, [
      h('li', null, ['Ring ', h('span', { class: 'sl-big', text: number }),
        r.sickness_number ? ' and choose "' + r.menu_option + '".' : ' and say you are staff ringing in sick.',
        r.james_number ? ' Or ring James direct on ' + r.james_number + '.' : '',
        ' Ring yourself. A text, or a message through a colleague, does not count.']),
      h('li', null, ['Ring by ', h('span', { class: 'sl-big', text: r.call_by }), ' on the day',
        r.call_by_prev_evening ? ', or by ' + r.call_by_prev_evening + ' the night before' : '', '.',
        r.hour_before_shift ? ' If your shift starts early, ring at least an hour before it starts, if that is earlier.' : '',
        ' Ringing early is what lets us cover your room before the doors open.']),
      h('li', { text: 'James answers. He will ask which shift you were due to work, whether you can say briefly what the illness is (general terms are fine, and you can say you would rather not), when it started, when you expect to be back, whether it is sickness or diarrhoea or anything catching, whether you have seen a doctor, whether it is connected with work or an injury at work, and whether there is anything we need to know today (keys, a planned activity, a parent meeting). Please do not name a child on the phone.' }),
      h('li', { text: 'If you ring from a number we do not hold, James will ask your name and either your date of birth or the last three digits of your payroll number. He will not read anything back to you.' }),
      h('li', { text: 'That is it. The manager on duty is told straight away, and it goes on your absence record.' }),
    ]);
    var off = h('ul', { class: 'sl-steps' }, [
      r.daily_contact_by ? h('li', { text: 'Ring by ' + r.daily_contact_by + ' each day you are off, to say whether you will be in the next day.' }) : null,
      h('li', { text: 'Sickness or diarrhoea: stay off until you have been clear for ' + r.dv_clear_hours + ' hours. That is ' + r.dv_clear_hours + ' hours after the last time you were ill, not after you started to feel better.' }),
      h('li', { text: 'You can sign yourself off for up to ' + r.self_cert_days + ' days, counting weekends. After that you need a fit note from your doctor. Add it under My Holiday & Absence.' }),
    ]);
    return [
      h('div', { class: 'sl-card' }, [h('h2', { text: 'If you are too unwell to work' }), steps]),
      h('div', { class: 'sl-card' }, [h('h2', { text: 'While you are off' }), off]),
      h('div', { class: 'sl-card' }, [h('h2', { text: 'When you come back' }),
        h('p', { text: 'Your manager will have a short return-to-work conversation with you: are you fit to work, and does anything need to change for a while. They fill in a form, and you sign it here to say you have read it.' }),
        h('p', { class: 'sl-note', text: 'Where these rules come from: ' + r.sources.call_by + '. ' + r.sources.dv }),
      ]),
    ];
  }

  function staffPage(root) {
    root.className = 'sl-page';
    root.textContent = '';
    root.appendChild(h('h1', { text: 'Being off sick' }));
    root.appendChild(h('p', { class: 'sl-sub', text: 'What to do if you are too unwell to work, and what happens next.' }));
    var rulesBox = h('div', null, h('div', { class: 'sl-card' }, h('p', { class: 'sl-empty', text: 'Loading…' })));
    var signBox = h('div');
    var mineBox = h('div');
    var alertBox = h('div'), backBox = h('div');
    root.appendChild(alertBox); root.appendChild(backBox); root.appendChild(signBox); root.appendChild(rulesBox); root.appendChild(mineBox);
    root.appendChild(h('p', { class: 'sl-note' }, h('a', { href: '/absence-help.html', text: 'Staff absence: where things are' })));
    alertsBox(alertBox);

    api('/rules').then(function (d) {
      rulesBox.textContent = '';
      if (!d.rules.enabled) rulesBox.appendChild(h('div', { class: 'sl-warn', text: 'The phone sickness line is switched off at the moment. Ring the nursery and speak to the manager on duty.' }));
      rulesCards(d.rules).forEach(function (c) { rulesBox.appendChild(c); });
    }).catch(function (e) { rulesBox.textContent = ''; rulesBox.appendChild(h('div', { class: 'sl-card' }, h('p', { class: 'sl-msg err', text: errText(e) }))); });

    function loadMine() {
      api('/mine').then(function (d) {
        signBox.textContent = ''; mineBox.textContent = '';
        comingBack(backBox, d, loadMine);
        var waiting = d.forms.filter(function (f) { return !f.staff_signed_at; });
        if (waiting.length) {
          var card = h('div', { class: 'sl-card' }, h('h2', { text: 'A return-to-work form is waiting for you to sign' }));
          waiting.forEach(function (f) {
            card.appendChild(h('div', { class: 'sl-row' }, [
              h('div', null, [h('div', { class: 'sl-row-t', text: 'Off ' + range(f.start_date, f.end_date) }),
                h('div', { class: 'sl-row-m', text: 'Filled in by ' + (f.manager_signed_name || 'your manager') + ' on ' + when(f.manager_signed_at) })]),
              h('div', { class: 'sl-row-a' }, h('button', { type: 'button', class: 'sl-btn primary small', text: 'Read and sign', onclick: function () { openMyForm(f); } })),
            ]));
          });
          signBox.appendChild(card);
        }
        var list = h('div', { class: 'sl-card' }, h('h2', { text: 'Your sickness reports' }));
        if (!d.reports.length) list.appendChild(h('p', { class: 'sl-empty', text: 'Nothing here. A call to the sickness line shows up here once it is logged.' }));
        d.reports.forEach(function (r) {
          var bits = ['Rang ' + when(r.reported_at)];
          if (r.status === 'closed') bits.push('Back at work ' + day(r.returned_on));
          else bits.push('Expected back: ' + (r.expected_back ? day(r.expected_back) : 'not known yet'));
          var pills = [];
          if (r.is_late) pills.push(pill('Rang after the call-by time', 'warn'));
          if (r.is_dv && r.earliest_return && r.status !== 'closed') pills.push(pill('Earliest back ' + day(r.earliest_return), 'warn'));
          if (r.absence_status === 'pending') pills.push(pill('Waiting for a manager to confirm'));
          if (r.has_fit_note) pills.push(pill('Fit note on file', 'ok'));
          list.appendChild(h('div', { class: 'sl-row' }, [h('div', null, [
            h('div', { class: 'sl-row-t', text: 'Off ' + range(r.start_date, r.end_date) }),
            h('div', { class: 'sl-row-m', text: bits.join(' · ') }), h('div', null, pills)]),
            h('div', { class: 'sl-row-a' }, btn('Open', function () { openMine(r, d.kept); }))]));
        });
        mineBox.appendChild(list);
        var done = d.forms.filter(function (f) { return f.staff_signed_at; });
        if (done.length) {
          var past = h('div', { class: 'sl-card' }, h('h2', { text: 'Your signed return-to-work forms' }));
          done.forEach(function (f) {
            past.appendChild(h('div', { class: 'sl-row' }, [
              h('div', null, [h('div', { class: 'sl-row-t', text: 'Off ' + range(f.start_date, f.end_date) }), h('div', { class: 'sl-row-m', text: 'You signed on ' + when(f.staff_signed_at) })]),
              h('div', { class: 'sl-row-a' }, h('button', { type: 'button', class: 'sl-btn small', text: 'Read', onclick: function () { openMyForm(f); } })),
            ]));
          });
          mineBox.appendChild(past);
        }
      }).catch(function () { /* the rules still show; the lists stay empty */ });
    }
    function openMyForm(f) {
      var comment = h('textarea', { maxlength: '2000' });
      var body = h('div', null, [
        dl([
          ['Off', range(f.start_date, f.end_date)],
          ['Back at work', day(f.returned_on)],
          ['Fit to work', yn(f.fit_to_work)],
          f.fit_notes ? ['Notes', f.fit_notes] : null,
          ['Anything changed for now', f.adjustments_needed ? (f.adjustments || 'Yes') : 'No'],
          f.pattern_notes ? ['About your attendance', f.pattern_notes] : null,
          ['Signed by', (f.manager_signed_name || 'Manager') + ', ' + when(f.manager_signed_at)],
          f.staff_signed_at ? ['Signed by you', when(f.staff_signed_at)] : null,
          f.staff_signed_at && f.staff_comment ? ['Your comment', f.staff_comment] : null,
        ]),
        f.staff_signed_at ? null : field('Anything you want to add (you can leave this empty)', comment),
        f.staff_signed_at ? null : h('p', { class: 'sl-note', text: 'Signing says you have read this and it is a fair record of what was said. If it is not, speak to your manager before you sign.' }),
      ]);
      dialog('Return-to-work form', body, f.staff_signed_at ? [] : [{ label: 'Sign', primary: true, run: function () {
        return api('/rtw/' + f.id + '/sign', { method: 'POST', body: { comment: comment.value } }).then(loadMine);
      } }]);
    }
    loadMine();
  }

  // ════════════════════════════════════════════════════════════════════════════════════════════
  // Managers: "Sickness line"
  // ════════════════════════════════════════════════════════════════════════════════════════════
  function managerPage(root) {
    root.className = 'sl-page';
    root.textContent = '';
    root.appendChild(h('h1', { text: 'Sickness line' }));
    root.appendChild(h('p', { class: 'sl-sub', text: 'Staff ring James when they are unwell. He asks the questions, Wren logs the call here and tells the manager on duty. A return-to-work form closes it. Nothing is sent to staff from this page.' }));
    var tabs = h('div', { class: 'sl-tabs', role: 'tablist' });
    var pane = h('div'), alertBox = h('div');
    root.appendChild(alertBox); root.appendChild(tabs); root.appendChild(pane);
    root.appendChild(h('p', { class: 'sl-note' }, h('a', { href: '/absence-help.html', text: 'Staff absence: where things are' })));
    alertsBox(alertBox);
    var TABS = [['off', 'Off sick'], ['cover', 'Cover'], ['rtw', 'Return to work'], ['tells', 'Who Wren tells'], ['script', 'James’s script'], ['rules', 'Rules'], ['james', 'James setup'], ['views', 'Who has looked']];
    var buttons = {}, current = null;
    TABS.forEach(function (t) {
      var b = h('button', { type: 'button', class: 'sl-tab', role: 'tab', 'aria-selected': 'false', text: t[1], onclick: function () { show(t[0]); } });
      buttons[t[0]] = b; tabs.appendChild(b);
    });
    function show(key) {
      current = key;
      Object.keys(buttons).forEach(function (k) { buttons[k].setAttribute('aria-selected', k === key ? 'true' : 'false'); });
      pane.textContent = '';
      loading(pane);
      var own = h('div');   // each tab draws into its own box, so a slow answer cannot land on the next tab
      ({ off: drawOff, rtw: drawRtw, rules: drawRules, james: drawJames,
        cover: function () { put(pane, own); drawCover(own); }, tells: function () { put(pane, own); drawTells(own); },
        script: function () { put(pane, own); drawScript(own); }, views: function () { put(pane, own); drawViews(own); } })[key]();
    }
    function fill(nodes) { pane.textContent = ''; (Array.isArray(nodes) ? nodes : [nodes]).forEach(function (n) { if (n) pane.appendChild(n); }); }
    function failed(e) { fill(h('div', { class: 'sl-card' }, h('p', { class: 'sl-msg err', text: errText(e) }))); }

    // ── Off sick ────────────────────────────────────────────────────────────────────────────
    function coverText(r) {
      var gap = (r.rota_gap || []).length
        ? 'Rota gap ' + r.rota_gap.map(function (g) { return g.start + '–' + g.end + (g.room ? ' in ' + g.room : ''); }).join(', ')
        : 'No shift on the rota for the first day';
      return gap;
    }
    function ratioPill(r) {
      var s = r.ratio && r.ratio.state;
      // the whole-nursery count for the day; the room-by-room gap is the pill beside it (b703)
      if (s === 'short') return pill('Whole nursery: ratio short', 'bad');
      if (s === 'no_spare') return pill('Whole nursery: ratio OK, no spare', 'warn');
      if (s === 'ok') return pill('Whole nursery: ratio OK', 'ok');
      return pill('Ratio not checked');
    }
    function drawOff() {
      api('/reports').then(function (d) {
        var open = d.reports.filter(function (r) { return r.status === 'reported'; });
        var unmatched = d.reports.filter(function (r) { return r.status === 'unverified'; });
        var closed = d.reports.filter(function (r) { return r.status === 'closed'; });
        var out = [];
        if (unmatched.length) {
          var u = h('div', { class: 'sl-card' }, [h('h2', { text: 'Callers James could not match' }),
            h('p', { class: 'sl-note', text: 'Somebody rang the sickness line and their details did not match a member of staff. Nothing was logged as an absence. Ring them back.' })]);
          unmatched.forEach(function (r) {
            u.appendChild(h('div', { class: 'sl-row' }, [
              h('div', null, [h('div', { class: 'sl-row-t', text: 'Rang ' + when(r.reported_at) })]),
              h('div', { class: 'sl-row-a' }, [
                h('button', { type: 'button', class: 'sl-btn small primary', text: 'Open', onclick: function () { openReport(r.id); } }),
                h('button', { type: 'button', class: 'sl-btn small', text: 'Dealt with', onclick: function () { api('/reports/' + r.id + '/dismiss', { method: 'POST', body: {} }).then(drawOff).catch(failed); } }),
              ]),
            ]));
          });
          out.push(u);
        }
        var card = h('div', { class: 'sl-card' }, h('h2', { text: 'Off sick now' }));
        if (!open.length) card.appendChild(h('p', { class: 'sl-empty', text: 'Nobody has rung in sick.' }));
        open.forEach(function (r) {
          var pills = [ratioPill(r)];
          if (r.rooms_short) pills.push(pill(r.rooms_short + ' short without them', 'bad'));
          if (r.is_late) pills.push(pill('Rang ' + clock(r.reported_at) + ', after the call-by time (' + clock(r.call_by) + ')', 'warn'));
          if (r.is_dv) pills.push(pill('Sickness or diarrhoea: earliest back ' + day(r.earliest_return), 'warn'));
          if (r.work_related) pills.push(pill('Said it is work-related', 'warn'));
          if (r.work_injury) pills.push(pill('Injury at work: accident and RIDDOR check', 'bad'));
          if (r.has_cover_needs) pills.push(pill('Something needs covering', 'warn'));
          if (r.absence_status === 'pending') pills.push(pill('Not confirmed yet'));
          if (r.identified_by && r.identified_by !== 'phone') pills.push(pill('Number not on file: checked by ' + (r.identified_by === 'dob' ? 'date of birth' : 'payroll number')));
          var acts = [h('button', { type: 'button', class: 'sl-btn small primary', text: 'Open', onclick: function () { openReport(r.id); } })];
          if (r.absence_status === 'pending') acts.push(h('button', { type: 'button', class: 'sl-btn small', text: 'Confirm absence', onclick: function () {
            window.Wren.api('/api/absence/' + r.absence_request_id + '/approve', { method: 'PUT', body: {} }).then(drawOff).catch(failed);
          } }));
          acts.push(btn('Cover', function () { openCover(r.id, null, drawOff); }, true));
          acts.push(h('button', { type: 'button', class: 'sl-btn small', text: 'Back at work', onclick: function () { backAtWork(r); } }));
          acts.push(h('button', { type: 'button', class: 'sl-btn small', text: 'Still off', onclick: function () { stillOff(r); } }));
          card.appendChild(h('div', { class: 'sl-row', id: 'report-' + r.id }, [
            h('div', null, [
              h('div', { class: 'sl-row-t', text: (r.staff_name || 'Staff #' + r.staff_id) }),
              h('div', { class: 'sl-row-m', text: 'Off ' + range(r.start_date, r.end_date) + ' · expected back ' + (r.expected_back ? day(r.expected_back) : (r.expected_back_words ? '"' + r.expected_back_words + '"' : 'not known')) + ' · rang ' + when(r.reported_at) }),
              h('div', { class: 'sl-row-m', text: coverText(r) }),
              h('div', null, pills),
            ]),
            h('div', { class: 'sl-row-a' }, acts),
          ]));
        });
        out.push(card);
        if (closed.length) {
          var c = h('div', { class: 'sl-card' }, h('h2', { text: 'Back in the last two weeks' }));
          closed.forEach(function (r) {
            var pills = [];
            if (!r.form_id || !r.manager_signed_at) pills.push(pill('Return-to-work form to do', 'warn'));
            else if (!r.staff_signed_at) pills.push(pill('Form waiting for them to sign'));
            else pills.push(pill('Form signed by both', 'ok'));
            c.appendChild(h('div', { class: 'sl-row' }, [
              h('div', null, [h('div', { class: 'sl-row-t', text: r.staff_name || 'Staff #' + r.staff_id }),
                h('div', { class: 'sl-row-m', text: 'Off ' + range(r.start_date, r.end_date) + ' · back ' + day(r.returned_on) }), h('div', null, pills)]),
              h('div', { class: 'sl-row-a' }, [
                h('button', { type: 'button', class: 'sl-btn small', text: 'Open', onclick: function () { openReport(r.id); } }),
                h('button', { type: 'button', class: 'sl-btn small' + (r.manager_signed_at ? '' : ' primary'), text: r.manager_signed_at ? 'See form' : 'Do the form', onclick: function () { openForm(r.absence_request_id); } }),
              ]),
            ]));
          });
          out.push(c);
        }
        fill(out);
        var want = /^#report-(\d+)$/.exec(location.hash || '');
        if (want) { history.replaceState(null, '', location.pathname + location.search); openReport(Number(want[1])); }
      }).catch(failed);
    }
    function openReport(id) {
      api('/reports/' + id).then(function (d) {
        var r = d.report;
        var summary = h('div');
        function drawSummary() {
          summary.textContent = '';
          if (r.status === 'unverified') return;
          summary.appendChild(h('h3', { text: 'Write-up' }));
          if (r.summary_status === 'done' && r.summary) {
            summary.appendChild(h('pre', { class: 'sl-pre', text: r.summary }));
            summary.appendChild(h('p', { class: 'sl-note', text: 'Written by Wren\'s own model on the nursery\'s machine (' + (r.summary_model || 'local model') + '). Check it against what they said below.' }));
          } else {
            summary.appendChild(h('p', { class: 'sl-note', text: r.summary_status === 'failed'
              ? 'There is no write-up yet: the nursery\'s own model did not answer. Nothing was sent anywhere else. Wren tries again by itself.'
              : 'The write-up is being written. It takes about a minute.' }));
            summary.appendChild(h('button', { type: 'button', class: 'sl-btn small', text: 'Try again now', onclick: function (ev) {
              ev.target.disabled = true;
              api('/reports/' + id + '/summarise', { method: 'POST', body: {} }).then(function () { return api('/reports/' + id); }).then(function (x) { r = x.report; drawSummary(); })
                .catch(function (e) { ev.target.disabled = false; summary.appendChild(h('p', { class: 'sl-msg err', text: errText(e) })); });
            } }));
          }
        }
        drawSummary();
        var body = h('div', null, [
          dl([
            ['Who', r.staff_name || 'Not matched to a member of staff'],
            r.status === 'unverified' ? ['Number they rang from', r.caller_number || 'withheld'] : null,
            r.status === 'unverified' && r.answers_callback ? ['Ring back on', r.answers_callback] : null,
            ['Rang', when(r.reported_at) + (r.is_late ? ' — after the call-by time (' + clock(r.call_by) + (r.call_by_basis === 'shift' ? ', an hour before their shift' : '') + ')' : r.call_by ? ' — before the call-by time (' + clock(r.call_by) + ')' : '')],
            r.start_date ? ['Off', range(r.start_date, r.end_date)] : null,
            ['What is wrong', r.what_wrong || 'Not said'],
            r.status !== 'unverified' ? ['Started', r.started_on ? day(r.started_on) : 'Not said'] : null,
            r.status !== 'unverified' ? ['Expects to be back', r.expected_back ? day(r.expected_back) : (r.expected_back_words || 'Not known')] : null,
            r.shift_words ? ['Shift they said', r.shift_words] : null,
            r.illness_declined ? ['The illness', 'They preferred not to say'] : null,
            r.status !== 'unverified' && r.work_injury != null ? ['Injury at work', yn(r.work_injury)] : null,
            r.status !== 'unverified' ? ['Sickness or diarrhoea', yn(r.is_dv) + (r.is_dv && r.earliest_return ? ' — earliest back ' + day(r.earliest_return) : '')] : null,
            r.status !== 'unverified' ? ['Catching', yn(r.is_infectious)] : null,
            r.status !== 'unverified' ? ['Seen a doctor', yn(r.seen_doctor)] : null,
            r.status !== 'unverified' ? ['To do with work', yn(r.work_related)] : null,
            r.status !== 'unverified' ? ['Needs covering', r.cover_needs || 'Nothing mentioned'] : null,
          ]),
          summary,
          r.transcript ? h('h3', { text: 'What was said on the call' }) : null,
          r.transcript ? h('pre', { class: 'sl-pre', text: r.transcript }) : null,
          note('This is health information about a member of staff. Managers on Roost only. Opening it is recorded. ' + (d.kept || '')),
          (d.views || []).length ? h('details', null, [h('summary', { class: 'sl-note', text: 'Who has opened this report' })].concat(d.views.map(function (v) { return h('div', { class: 'sl-row-m', text: v.viewer + ', ' + when(v.viewed_at) }); }))) : null,
        ]);
        dialog(r.status === 'unverified' ? 'A caller James could not match' : 'Sickness report', body, []);
      }).catch(function (e) { dialog('Sickness report', h('p', { class: 'sl-msg err', text: errText(e) }), []); });
    }
    function backAtWork(r) {
      var input = h('input', { type: 'date', value: (r.expected_back && r.expected_back > r.start_date) ? r.expected_back : '' });
      var body = h('div', null, [h('p', { text: 'When did they come back, or when are they coming back? Their absence ends on the working day before, and a return-to-work form is put on your list.' }), field('First day back', input)]);
      dialog('Back at work', body, [{ label: 'Save', primary: true, run: function () {
        if (!input.value) throw new Error('Pick the first day back.');
        return api('/absences/' + r.absence_request_id + '/back', { method: 'POST', body: { returned_on: input.value } }).then(function () { show('off'); });
      } }]);
    }
    function stillOff(r) {
      var input = h('input', { type: 'date', value: '' });
      var body = h('div', null, [h('p', { text: 'What is the last day you now expect them to be off? You can move it again.' }), field('Last day off', input)]);
      dialog('Still off', body, [{ label: 'Save', primary: true, run: function () {
        if (!input.value) throw new Error('Pick the last day off.');
        return api('/absences/' + r.absence_request_id + '/extend', { method: 'POST', body: { end_date: input.value } }).then(function () { show(current || 'off'); });
      } }]);
    }

    function selfBlock(f) {
      var a = f.self_answers;
      if (!a) return note(f.self_requested_at ? 'Their own form is waiting for them in Seed.' : 'They have not been asked to fill in their own part.');
      return h('div', null, [h('h3', { text: 'What they filled in, ' + when(f.self_filled_at) }), dl([['Well enough to work', yn(a.fit_now)], a.anything_to_know ? ['Anything to know', a.anything_to_know] : null,
        a.changes_wanted ? ['Changes they would like', a.changes_wanted] : null, ['Connected with work', yn(a.work_related)], ['Wants a conversation', yn(a.wants_conversation)]])]);
    }
    function bookInterview(absenceId) {
      api('/rtw-rules').then(function (d) {
        var whenIn = h('input', { type: 'datetime-local' });
        var who = h('select', null, [h('option', { value: '', text: 'Me' })].concat(d.managers.map(function (m) { return h('option', { value: m.id, text: m.name }); })));
        dialog('Book the return-to-work interview', h('div', null, [field('When', whenIn), field('Held by', who), note('This puts a task on that manager’s list. The member of staff sees the time in Seed; Wren does not message them.')]), [{ label: 'Book it', primary: true, run: function () {
          if (!whenIn.value) throw new Error('Pick a day and a time.');
          return api('/rtw/' + absenceId + '/book', { method: 'POST', body: { when: whenIn.value, manager_id: who.value || null } }).then(function () { show(current || 'rtw'); });
        } }]);
      });
    }

    // ── Return to work ──────────────────────────────────────────────────────────────────────
    function drawRtw() {
      api('/rtw').then(function (d) {
        var todo = d.forms.filter(function (f) { return !f.manager_signed_at; });
        var waiting = d.forms.filter(function (f) { return f.manager_signed_at && !f.staff_signed_at; });
        var done = d.forms.filter(function (f) { return f.manager_signed_at && f.staff_signed_at; });
        function block(title, list, empty, btn) {
          var c = h('div', { class: 'sl-card' }, h('h2', { text: title }));
          if (!list.length) c.appendChild(h('p', { class: 'sl-empty', text: empty }));
          list.forEach(function (f) {
            c.appendChild(h('div', { class: 'sl-row' }, [
              h('div', null, [h('div', { class: 'sl-row-t', text: f.staff_name }), h('div', { class: 'sl-row-m', text: 'Off ' + range(f.start_date, f.end_date) + ' · back ' + day(f.returned_on) })]),
              h('div', { class: 'sl-row-a' }, [
                h('button', { type: 'button', class: 'sl-btn small' + (btn === 'Do the form' ? ' primary' : ''), text: btn, onclick: function () { openForm(f.absence_request_id); } }),
                btn === 'Do the form' ? h('button', { type: 'button', class: 'sl-btn small', text: 'Still off', onclick: function () { stillOff({ absence_request_id: f.absence_request_id }); } }) : null,
              ]),
            ]));
          });
          return c;
        }
        fill([
          block('Forms to do', todo, 'No return-to-work form is waiting for you.', 'Do the form'),
          block('Waiting for the member of staff to sign', waiting, 'None.', 'See form'),
          done.length ? block('Signed by both (last 90 days)', done, '', 'See form') : null,
        ]);
      }).catch(failed);
    }
    function openForm(absenceId) {
      api('/rtw/' + absenceId).then(function (d) {
        var f = d.form, p = d.pattern || {}, signed = !!f.manager_signed_at;
        var back = h('input', { type: 'date', value: f.returned_on || '' });
        var fit = yesNo('sl-fit', f.fit_to_work), fitNotes = h('textarea', { maxlength: '2000' }); fitNotes.value = f.fit_notes || '';
        var adj = yesNo('sl-adj', f.adjustments_needed), adjText = h('textarea', { maxlength: '2000' }); adjText.value = f.adjustments || '';
        var pat = h('textarea', { maxlength: '2000' }); pat.value = f.pattern_notes || '';
        var days = h('div', { class: 'sl-days' });
        ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].forEach(function (k) { days.appendChild(h('div', { class: 'sl-day' }, [h('b', { text: String((p.weekdays || {})[k] || 0) }), h('span', { text: k })])); });
        var patternBox = h('div', null, [
          h('h3', { text: 'Their sickness in ' + (p.window || 'the last 52 weeks') + (signed ? ' (as it stood when you signed)' : '') }),
          dl([
            ['Times off sick', String(p.spells != null ? p.spells : 'not known')],
            ['Working days off sick', String(p.days != null ? p.days : 'not known')],
            ['Bradford factor', String(p.bradford != null ? p.bradford : 'not known')],
            ['This absence', d.working_days + ' working day' + (d.working_days === 1 ? '' : 's') + (f.report_timeliness === 'late' ? ' · rang after the call-by time' : '') + (d.reports.some(function (x) { return x.is_dv; }) ? ' · sickness or diarrhoea' : '') + (f.has_fit_note ? ' · fit note on file' : '')],
          ]),
          h('div', { class: 'sl-l', text: 'Sick days by day of the week' }), days,
          h('p', { class: 'sl-note', text: p.note || 'A Bradford score is a prompt for a conversation, not a finding.' }),
        ]);
        var body;
        if (signed) {
          body = h('div', null, [
            dl([['Who', f.staff_name], ['Off', range(f.start_date, f.end_date)], ['Back at work', day(f.returned_on)], ['Fit to work', yn(f.fit_to_work)],
              f.fit_notes ? ['Notes', f.fit_notes] : null, ['Adjustments', f.adjustments_needed ? (f.adjustments || 'Yes') : 'None'],
              f.pattern_notes ? ['Pattern notes', f.pattern_notes] : null,
              f.interview_booked_for ? ['Interview', when(f.interview_booked_for)] : null,
              ['Signed by the manager', (f.manager_signed_name || '') + ', ' + when(f.manager_signed_at)],
              ['Signed by them', f.staff_signed_at ? (f.staff_signed_name || '') + ', ' + when(f.staff_signed_at) : 'Not yet. It is waiting for them in Seed → Being off sick.'],
              f.staff_comment ? ['Their comment', f.staff_comment] : null]),
            f.self_answers ? selfBlock(f) : null,
            patternBox,
          ]);
          return dialog('Return-to-work form', body, []);
        }
        body = h('div', null, [
          dl([['Who', f.staff_name], ['Off', range(f.start_date, f.end_date)]]),
          selfBlock(f),
          h('h3', { text: 'Interview' }),
          h('p', { text: f.interview_offered ? 'Offered. ' + (f.interview_reasons || []).join(' ') : 'The rules do not call for one.' }),
          f.interview_booked_for ? note('Booked for ' + when(f.interview_booked_for) + '.') : null,
          btn(f.interview_booked_for ? 'Change the booking' : 'Book the interview', function () { bookInterview(absenceId); }),
          field('First day back', back),
          h('div', { class: 'sl-f', style: 'margin:12px 0' }, [h('div', { class: 'sl-l', text: 'Are they fit to work?' }), fit]),
          field('Anything to note about that (you can leave this empty)', fitNotes),
          h('div', { class: 'sl-f', style: 'margin:12px 0' }, [h('div', { class: 'sl-l', text: 'Does anything need to change for now (hours, duties, lifting, breaks)?' }), adj]),
          field('What will change, and until when', adjText),
          patternBox,
          field('What you said about the pattern, if anything', pat, 'They will read this when they sign.'),
          h('p', { class: 'sl-note', text: 'Save keeps it as a draft only you and other managers can see. Sign locks it and puts it in front of them to sign in Seed. Wren does not message them: tell them it is there.' }),
        ]);
        function payload(sign) { return { returned_on: back.value || null, fit_to_work: fit.value(), fit_notes: fitNotes.value, adjustments_needed: adj.value(), adjustments: adjText.value, pattern_notes: pat.value, sign: sign }; }
        function done() { show(current || 'rtw'); }
        dialog('Return-to-work form', body, [
          { label: 'Save draft', run: function () { return api('/rtw/' + absenceId, { method: 'PUT', body: payload(false) }).then(done); } },
          { label: 'Sign', primary: true, run: function () { return api('/rtw/' + absenceId, { method: 'PUT', body: payload(true) }).then(done); } },
        ]);
      }).catch(function (e) { dialog('Return-to-work form', h('p', { class: 'sl-msg err', text: errText(e) }), []); });
    }

    // ── Rules ───────────────────────────────────────────────────────────────────────────────
    function drawRules() {
      api('/rules').then(function (d) {
        var r = d.rules;
        var on = h('input', { type: 'checkbox' }); on.checked = r.enabled;
        var callBy = h('input', { type: 'time', value: r.call_by, required: true });
        var prev = h('input', { type: 'time', value: r.call_by_prev_evening || '' });
        var to = h('input', { type: 'text', value: r.report_to || '', maxlength: '80' });
        var hour = h('input', { type: 'checkbox' }); hour.checked = r.hour_before_shift;
        var daily = h('input', { type: 'time', value: r.daily_contact_by || '' });
        var self = h('input', { type: 'number', min: '1', max: '28', step: '1', value: String(r.self_cert_days) });
        var dv = h('input', { type: 'number', min: '24', max: '168', step: '1', value: String(r.dv_clear_hours) });
        var num = h('input', { type: 'tel', value: r.sickness_number || '', maxlength: '30' });
        var jnum = h('input', { type: 'tel', value: r.james_number || '', maxlength: '30' });
        var menu = h('input', { type: 'text', value: r.menu_option || '', maxlength: '60' });
        var auto = h('input', { type: 'checkbox' }); auto.checked = r.rtw_auto_task === true;
        var interviews = h('div'); interviewRules(interviews);
        var msg = h('div', { class: 'sl-msg', role: 'status', 'aria-live': 'polite' });
        var save = h('button', { type: 'button', class: 'sl-btn primary', text: 'Save the rules' });
        save.addEventListener('click', function () {
          save.disabled = true; msg.className = 'sl-msg'; msg.textContent = 'Saving…';
          api('/rules', { method: 'PUT', body: { enabled: on.checked, call_by: callBy.value, call_by_prev_evening: prev.value, report_to: to.value, hour_before_shift: hour.checked,
            daily_contact_by: daily.value, self_cert_days: Number(self.value), dv_clear_hours: Number(dv.value), sickness_number: num.value, james_number: jnum.value,
            menu_option: menu.value, rtw_auto_task: auto.checked } })
            .then(function () { save.disabled = false; msg.className = 'sl-msg ok'; msg.textContent = 'Saved. Staff see the new rules in Seed → Being off sick straight away. James\'s instruction has to be applied again (James setup).'; })
            .catch(function (e) { save.disabled = false; msg.className = 'sl-msg err'; msg.textContent = errText(e); });
        });
        fill([
          (r.policy_gaps || []).length ? h('div', { class: 'sl-warn' }, r.policy_gaps.map(function (g) { return h('div', { text: g }); })) : null,
          h('div', { class: 'sl-card' }, [
            h('h2', { text: 'Ringing in' }),
            h('label', { class: 'sl-check' }, [on, 'The sickness line is switched on. Off means James takes an ordinary message instead.']),
            h('div', { class: 'sl-grid' }, [
              field('Ring by, on the day', callBy, r.sources.call_by),
              field('Or by, the night before', prev, 'Leave empty if there is no night-before time.'),
              field('Sickness line number', num, 'Shown to staff. Empty means the main nursery number.'),
              field('What to choose or say', menu, 'For example: staff sickness.'),
              field('James\'s direct number, if he has one', jnum),
              field('Who the handbook says to tell', to),
            ]),
            h('label', { class: 'sl-check' }, [hour, 'Or an hour before your shift starts, if that is earlier. A call after the earlier of the two is marked "after the call-by time". It is recorded, not judged.']),
          ]),
          h('div', { class: 'sl-card' }, [
            h('h2', { text: 'While they are off, and coming back' }),
            h('div', { class: 'sl-grid' }, [
              field('Ring each day by', daily, 'Leave empty if staff do not have to ring every day.'),
              field('Sickness or diarrhoea: hours clear before coming back', dv, r.sources.dv),
              field('Days they can sign themselves off', self, r.sources.self_cert),
            ]),
            h('label', { class: 'sl-check' }, [auto, 'On the return date, put a return-to-work form in front of the person in Seed and on the manager\'s list. Off until you turn it on. Nothing is sent to them.']),
            h('p', { class: 'sl-note', text: 'The ring-by times and the self-certify days are the same rules the handbook checks use (Staff → Handbook & Rules). Changing them here changes them there. If you change a rule, the handbook wording needs to say the same.' }),
            save, msg,
          ]),
          interviews,
        ]);
      }).catch(failed);
    }

    // ── James setup ─────────────────────────────────────────────────────────────────────────
    function drawJames() {
      api('/james').then(function (d) {
        function copyBtn(getText) {
          return h('button', { type: 'button', class: 'sl-btn small', text: 'Copy', onclick: function (ev) {
            var t = ev.target;
            navigator.clipboard.writeText(getText()).then(function () { t.textContent = 'Copied'; setTimeout(function () { t.textContent = 'Copy'; }, 1500); }).catch(function () { t.textContent = 'Select the text and copy it'; });
          } });
        }
        var toolText = JSON.stringify(d.tool, null, 2);
        var m = d.write_up_model || {};
        fill([
          h('div', { class: 'sl-card' }, [
            h('h2', { text: 'What to add to James' }),
            h('p', { text: 'Wren does not change James itself. Somebody adds these two things to the assistant by hand: the tool, and the prompt section. Both are filled in with this setting\'s name and rules. If you change a rule, copy the prompt section again.' }),
            h('h3', { text: '1. The prompt section' }), h('pre', { class: 'sl-pre', text: d.prompt }), copyBtn(function () { return d.prompt; }),
            h('h3', { text: '2. The tool' }), h('pre', { class: 'sl-pre mono', text: toolText }), copyBtn(function () { return toolText; }),
            h('p', { class: 'sl-note', text: 'The x-vapi-secret value is the one the other Wren tools already use. It is not shown here.' }),
          ]),
          h('div', { class: 'sl-card' }, [
            h('h2', { text: 'Where the write-up is made' }),
            h('p', { text: m.error ? 'The write-up is switched off: ' + m.error : 'On the nursery\'s own model: ' + m.host + ' (' + m.model + '). Wren refuses to send a sickness call anywhere that is not on the nursery\'s own network, and there is no fallback.' }),
          ]),
        ]);
      }).catch(failed);
    }

    var start = /^#(off|cover|rtw|tells|script|rules|james|views)$/.exec(location.hash || '');
    show(start ? start[1] : 'off');
  }

  // ════════════════════════════════════════════════════════════════════════════════════════════
  // b703: alerts ("I've got this"), the person's own record and form, Who Wren tells, cover,
  // James's script, interview rules, who has looked, and "where things are".
  // ════════════════════════════════════════════════════════════════════════════════════════════
  var OUTCOME = { sent: 'sent', queued: 'on its way', test_only: 'not sent (test system)', switched_off: 'not sent (switched off)', unavailable: 'could not be sent', failed: 'failed' };
  var CHANNEL = { bell: 'Wren bell', push: 'Phone notification', telegram: 'Telegram', sms: 'Text', call: 'Phone call', email: 'Email' };
  var STATE = { open: 'Still looking for somebody', acknowledged: 'Taken on', exhausted: 'Wren stopped trying', closed: 'Closed', nobody_listed: 'Nobody is on the list' };
  var DOWS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  function card(title, kids) { return h('div', { class: 'sl-card' }, [title ? h('h2', { text: title }) : null].concat(kids || [])); }
  function note(text) { return h('p', { class: 'sl-note', text: text }); }
  function btn(text, run, primary) { return h('button', { type: 'button', class: 'sl-btn small' + (primary ? ' primary' : ''), text: text, onclick: run }); }
  function row(title, lines, pills, actions, id) {
    return h('div', { class: 'sl-row', id: id || null }, [
      h('div', null, [h('div', { class: 'sl-row-t', text: title })].concat((lines || []).filter(Boolean).map(function (l) { return h('div', { class: 'sl-row-m', text: l }); }), [h('div', null, pills || [])])),
      h('div', { class: 'sl-row-a' }, (actions || []).filter(Boolean))]);
  }
  function check(label, on) { var i = h('input', { type: 'checkbox' }); i.checked = !!on; var l = h('label', { class: 'sl-check' }, [i, label]); l.input = i; return l; }
  function say(el, text, kind) { el.className = 'sl-msg' + (kind ? ' ' + kind : ''); el.textContent = text; }
  function loading(el) { el.textContent = ''; el.appendChild(card(null, [h('p', { class: 'sl-empty', text: 'Loading…' })])); }
  function put(el, nodes) { el.textContent = ''; [].concat(nodes).forEach(function (n) { if (n) el.appendChild(n); }); }
  function oops(el) { return function (e) { put(el, card(null, [h('p', { class: 'sl-msg err', text: errText(e) })])); }; }

  /** "Somebody has rung in": names, dates and shifts only. `quiet` draws nothing when there is nothing. */
  function alertsBox(box, opt) {
    opt = opt || {};
    function draw() {
      api('/alerts').then(function (d) {
        var open = d.alerts.filter(function (a) { return a.state === 'open' || a.state === 'exhausted' || a.state === 'nobody_listed'; });
        var list = opt.all ? d.alerts : open;
        if (!list.length) { put(box, opt.all ? card(null, [h('p', { class: 'sl-empty', text: d.listed || d.alerts.length ? 'No absence call is waiting for anybody.' : 'There is nothing here for you. You are not on the list of people Wren tells.' })]) : []); return; }
        var c = card(open.length ? 'Somebody has rung in: who is taking it on?' : 'Recent absence calls', []);
        list.forEach(function (a) {
          var mine = a.state === 'open' || a.state === 'exhausted' || a.state === 'nobody_listed';
          var tries = a.attempts.length ? h('details', null, [h('summary', { class: 'sl-note', text: 'Who has been told (' + a.attempts.length + ' tries)' })].concat(a.attempts.map(function (t) {
            return h('div', { class: 'sl-row-m', text: clock(t.attempted_at) + ' ' + t.name + ': ' + (CHANNEL[t.channel] || t.channel) + ', ' + (OUTCOME[t.outcome] || t.outcome) + (t.note ? '. ' + t.note : '') });
          }))) : null;
          var el = row(a.who || 'A caller Wren could not match', [
            a.start_date ? 'Off ' + range(a.start_date, a.end_date) + ' · shift ' + a.shifts : 'Ring them back.',
            'Rang ' + when(a.created_at),
            a.acknowledged_by ? 'Taken on by ' + a.acknowledged_by + ' at ' + clock(a.acknowledged_at) : null,
          ], [pill(STATE[a.state] || a.state, a.state === 'acknowledged' ? 'ok' : mine ? 'warn' : '')], [
            mine ? btn('I’ve got this', function (ev) {
              ev.target.disabled = true;
              api('/alerts/' + a.id + '/ack', { method: 'POST', body: {} }).then(draw).catch(function (e) { ev.target.disabled = false; dialog('Absence call', h('p', { class: 'sl-msg err', text: errText(e) }), []); });
            }, true) : null,
          ], 'alert-' + a.id);
          if (tries) el.firstChild.appendChild(tries);
          c.appendChild(el);
        });
        put(box, c);
      }).catch(function (e) { if (opt.all) oops(box)(e); });
    }
    draw();
  }
  function alertPage(root) {
    root.className = 'sl-page'; root.textContent = '';
    root.appendChild(h('h1', { text: 'Absence calls' }));
    root.appendChild(h('p', { class: 'sl-sub', text: 'Press “I’ve got this” if you are arranging the cover. Wren then stops telling the others.' }));
    var box = h('div'); root.appendChild(box); alertsBox(box, { all: true });
  }

  // ── the person's own record ─────────────────────────────────────────────────
  var CATS = { cold_flu: 'Cold or flu', stomach: 'Stomach', headache_migraine: 'Headache or migraine', injury: 'Injury', back_muscle: 'Back or muscle', mental_health: 'Mental health', chest_breathing: 'Chest or breathing', infection: 'Infection', pregnancy_related: 'Pregnancy related', hospital_or_operation: 'Hospital or operation', other: 'Something else', prefer_not_to_say: 'Preferred not to say' };
  function openMine(r, kept) {
    var body = h('div', null, [
      dl([
        ['Rang', when(r.reported_at)],
        ['Off', range(r.start_date, r.end_date)],
        r.shift_words ? ['Shift you said', r.shift_words] : null,
        ['The illness', r.illness_declined ? 'You preferred not to say' : (r.what_wrong || 'Not said') + (r.category && CATS[r.category] ? ' (' + CATS[r.category] + ')' : '')],
        ['Started', r.started_on ? day(r.started_on) : 'Not said'],
        ['Expected back', r.expected_back ? day(r.expected_back) : (r.expected_back_words || 'Not known')],
        r.work_injury ? ['Injury at work', 'Yes'] : r.work_related ? ['Connected with work', 'Yes'] : null,
        r.cover_needs ? ['Something to pick up', r.cover_needs] : null,
        r.returned_on ? ['Back at work', day(r.returned_on)] : null,
      ]),
      r.summary ? h('h3', { text: 'The write-up (made on the nursery’s own machine)' }) : null,
      r.summary ? h('pre', { class: 'sl-pre', text: r.summary }) : null,
      r.transcript ? h('h3', { text: 'What was said on the call' }) : null,
      r.transcript ? h('pre', { class: 'sl-pre', text: r.transcript }) : null,
      note('Managers can see this too, and every time one opens it that is written down. ' + (kept || '') + ' If something is wrong, tell your manager.'),
    ]);
    dialog('Your sickness report', body, []);
  }
  function openSelf(f, done) {
    var a = f.self_answers || {};
    var fit = yesNo('sl-sfit', a.fit_now), work = yesNo('sl-swork', a.work_related), talk = yesNo('sl-stalk', a.wants_conversation);
    var know = h('textarea', { maxlength: '2000' }); know.value = a.anything_to_know || '';
    var change = h('textarea', { maxlength: '2000' }); change.value = a.changes_wanted || '';
    var ok = check('I confirm I was unfit for work from ' + day(f.start_date) + ' to ' + day(f.end_date) + '.', a.confirm_dates);
    function q(label, el) { return h('div', { class: 'sl-f', style: 'margin:12px 0' }, [h('div', { class: 'sl-l', text: label }), el]); }
    var body = h('div', null, [
      ok, q('Are you well enough to be at work?', fit), field('Anything we should know (you can leave this empty)', know, 'You do not have to give details about your health.'),
      field('Is there anything you would like changed for a while? (hours, duties, lifting, breaks)', change),
      q('Was it connected with work?', work), q('Would you like a conversation with your manager?', talk),
      note('More than 7 calendar days off needs a fit note: add it under your holiday and absence page.'),
    ]);
    dialog('Your return-to-work form', body, [{ label: 'Send to my manager', primary: true, run: function () {
      return api('/rtw/' + f.id + '/self', { method: 'POST', body: { confirm_dates: ok.input.checked, fit_now: fit.value(), anything_to_know: know.value, changes_wanted: change.value, work_related: work.value(), wants_conversation: talk.value() } }).then(done);
    } }]);
  }
  function comingBack(box, d, reload) {
    var list = (d.coming_back || []);
    if (!list.length) { put(box, []); return; }
    var c = card('Coming back to work', []);
    list.forEach(function (f) {
      var booked = f.interview_booked_for ? 'Your return-to-work conversation is booked for ' + when(f.interview_booked_for) + '.' : f.interview_offered ? 'You will be offered a return-to-work conversation.' : null;
      var todo = f.self_requested_at && !f.self_filled_at;
      c.appendChild(row('Off ' + range(f.start_date, f.end_date), [
        todo ? 'Please fill in your return-to-work form.' : f.self_filled_at ? 'You sent your form on ' + when(f.self_filled_at) + '. Your manager will finish it.' : null, booked,
      ], todo ? [pill('To fill in', 'warn')] : [], [f.self_requested_at ? btn(todo ? 'Fill in the form' : 'Change my answers', function () { openSelf(f, reload); }, todo) : null]));
    });
    put(box, c);
  }
  /** Seed → My Record: their own sickness calls and anything to fill in or sign. */
  function mineCard(box) {
    function load() {
      api('/mine').then(function (d) {
        var top = h('div'), c = card('My sickness calls', []);
        if (!d.reports.length) c.appendChild(h('p', { class: 'sl-empty', text: 'No call to the sickness line is on your record.' }));
        d.reports.slice(0, 10).forEach(function (r) {
          c.appendChild(row('Off ' + range(r.start_date, r.end_date), ['Rang ' + when(r.reported_at)], [], [btn('Open', function () { openMine(r, d.kept); })]));
        });
        c.appendChild(h('p', { class: 'sl-note' }, [h('a', { href: '/being-off-sick.html', text: 'Being off sick' }), ' · ', h('a', { href: '/absence-help.html', text: 'Staff absence: where things are' })]));
        comingBack(top, d, load);
        put(box, [top, d.to_sign ? card(null, [h('p', null, [h('a', { href: '/being-off-sick.html', text: 'A return-to-work form is waiting for your signature.' })])]) : null, c]);
        box.className = 'sl-page';
      }).catch(function () { put(box, []); });
    }
    load();
  }

  // ── Who Wren tells ──────────────────────────────────────────────────────────
  function drawTells(pane) {
    loading(pane);
    api('/contacts').then(function (d) {
      var list = d.contacts.map(function (c) { return Object.assign({}, c); });
      var box = h('div'), msg = h('div', { class: 'sl-msg', role: 'status', 'aria-live': 'polite' });
      var send = check('Send outside Wren too (Telegram, text, phone call, email). While this is off, only the bell and phone notifications are used.', d.send_outside);
      function person(c, i) {
        var who = h('select', null, [h('option', { value: '', text: 'Choose…' })].concat(d.staff.map(function (s) { return h('option', { value: s.id, text: s.name }); })));
        who.value = c.staff_id || '';
        who.addEventListener('change', function () { c.staff_id = Number(who.value) || null; });
        var chans = h('div', { class: 'sl-yn' }, d.channels.map(function (k) {
          var inp = h('input', { type: 'checkbox' }); inp.checked = c.channels.indexOf(k) >= 0;
          inp.addEventListener('change', function () { c.channels = c.channels.filter(function (x) { return x !== k; }).concat(inp.checked ? [k] : []); });
          return h('label', null, [inp, CHANNEL[k]]);
        }));
        var days = h('div', { class: 'sl-yn' }, DOWS.map(function (n, k) {
          var inp = h('input', { type: 'checkbox' }); inp.checked = c.days.indexOf(k + 1) >= 0;
          inp.addEventListener('change', function () { c.days = c.days.filter(function (x) { return x !== k + 1; }).concat(inp.checked ? [k + 1] : []); });
          return h('label', null, [inp, n]);
        }));
        function bound(type, key, attrs) { var i2 = h('input', Object.assign({ type: type, value: c[key] == null ? '' : c[key] }, attrs || {})); i2.addEventListener('input', function () { c[key] = type === 'number' ? Number(i2.value) : i2.value; }); return i2; }
        var keep = check('Keep trying them until somebody presses “I’ve got this”', c.keep_trying);
        keep.input.addEventListener('change', function () { c.keep_trying = keep.input.checked; });
        var gaps = [];
        if (c.staff_id) {
          if (c.channels.indexOf('push') >= 0 && !c.phones_signed_up) gaps.push(pill('No phone has notifications turned on', 'warn'));
          if (c.channels.indexOf('telegram') >= 0 && !c.has_telegram) gaps.push(pill('No Telegram linked', 'warn'));
          if ((c.channels.indexOf('sms') >= 0 || c.channels.indexOf('call') >= 0) && !c.has_phone && !c.phone) gaps.push(pill('No phone number', 'warn'));
        }
        return card((i + 1) + '. ' + (c.name || 'New person'), [
          h('div', null, gaps),
          h('div', { class: 'sl-grid' }, [field('Who', who), field('Phone number (empty = the one on their record)', bound('tel', 'phone')),
            field('From', bound('time', 'from_time')), field('Until', bound('time', 'to_time')),
            field('Wait this many minutes before telling the next person', bound('number', 'wait_minutes', { min: '2', max: '120' }))]),
          h('div', { class: 'sl-f', style: 'margin:8px 0' }, [h('div', { class: 'sl-l', text: 'How to reach them (the Wren bell is always used)' }), chans]),
          h('div', { class: 'sl-f', style: 'margin:8px 0' }, [h('div', { class: 'sl-l', text: 'On these days' }), days]),
          keep,
          h('div', { class: 'sl-row-a', style: 'justify-content:flex-start' }, [
            i > 0 ? btn('Move up', function () { list.splice(i - 1, 0, list.splice(i, 1)[0]); draw(); }) : null,
            i < list.length - 1 ? btn('Move down', function () { list.splice(i + 1, 0, list.splice(i, 1)[0]); draw(); }) : null,
            btn('Take off the list', function () { list.splice(i, 1); draw(); })]),
        ]);
      }
      function draw() {
        put(box, list.length ? list.map(person) : card(null, [h('p', { class: 'sl-empty', text: 'Nobody is on the list yet. A call is still logged and managers get the usual Wren bell, but nobody is chased.' })]));
      }
      var save = h('button', { type: 'button', class: 'sl-btn primary', text: 'Save the list' });
      save.addEventListener('click', function () {
        save.disabled = true; say(msg, 'Saving…');
        api('/contacts', { method: 'PUT', body: { contacts: list, send_outside: send.input.checked } })
          .then(function (x) { list = x.contacts; save.disabled = false; draw(); say(msg, 'Saved.', 'ok'); })
          .catch(function (e) { save.disabled = false; say(msg, errText(e), 'err'); });
      });
      draw();
      put(pane, [
        d.test_system ? h('div', { class: 'sl-warn', text: 'This is a test system: nothing is ever texted, rung, emailed or sent to Telegram from here.' }) : null,
        card('How it works', [h('p', { text: 'When somebody rings in sick, Wren tells the first person on this list who is within their hours. If nobody presses “I’ve got this” in time, it tells the next, then goes round again through the people marked “keep trying”, for up to 24 hours. It is a priority notification: quiet hours do not hold it back. Messages outside Wren carry no name and nothing about health.' })]),
        box,
        card(null, [h('div', { class: 'sl-row-a', style: 'justify-content:flex-start' }, [btn('Add a person', function () { list.push({ staff_id: null, channels: ['push'], days: [1, 2, 3, 4, 5], from_time: '06:00', to_time: '18:00', keep_trying: true, wait_minutes: 10 }); draw(); })]), send, save, msg]),
      ]);
    }).catch(oops(pane));
  }
  function tellsPage(root) {
    root.className = 'sl-page'; root.textContent = '';
    root.appendChild(h('h1', { text: 'Who Wren tells' }));
    root.appendChild(h('p', { class: 'sl-sub', text: 'The people to notify when somebody rings in sick, in order.' }));
    var pane = h('div'); root.appendChild(pane); drawTells(pane);
  }

  // ── Cover ───────────────────────────────────────────────────────────────────
  function openCover(reportId, date, done) {
    api('/cover/' + reportId + (date ? '?date=' + date : '')).then(function (d) {
      var dateIn = h('input', { type: 'date', value: d.date, min: d.start_date, max: d.end_date });
      var other = h('div', { class: 'sl-row-a', style: 'justify-content:flex-start' }, [field('Day', dateIn), btn('Show that day', function () { dlg.close(); openCover(reportId, dateIn.value, done); })]);
      var parts = [d.start_date !== d.end_date ? other : null];
      var dlg;
      if (d.closed) { dlg = dialog('Cover: ' + d.staff_name, h('div', null, parts.concat([h('p', { text: d.closed })])), []); return; }
      var row0 = d.decision, g = row0.gap || {};
      var gapLines = (g.rooms || []).map(function (r) {
        return r.room + ': ' + (r.short.length ? 'short ' + r.short.join(', ') + (r.most_missing ? ' (up to ' + r.most_missing + ' missing)' : '') : '') + (r.qualifications.length ? (r.short.length ? '; ' : '') + 'qualifications not met ' + r.qualifications.join(', ') : '');
      }).concat((g.first_aid || []).length ? ['No paediatric first aider on site ' + g.first_aid.join(', ')] : []);
      parts.push(h('h3', { text: 'The gap on ' + day(d.date) }));
      parts.push(dl([['Their shift', (g.their_shift || []).length ? g.their_shift.map(function (s) { return s.start + '–' + s.end + (s.room ? ' ' + s.room : ''); }).join(', ') : 'No shift found for them'],
        ['Ratios without them', gapLines.length ? h('div', null, gapLines.map(function (l) { return h('div', { text: l }); })) : 'Every ratio Wren can check is still met']]));
      if (g.already_short_before) parts.push(note('Some of this was short before they rang.'));
      if (g.unknown) parts.push(note('Some checks are “not known” because Wren is missing data (a lunch time or a qualification).'));
      if (g.source === 'pattern') parts.push(note('There is no rota stored for that day, so this is from working patterns.'));
      (g.warnings || []).slice(0, 4).forEach(function (w) { parts.push(note(w)); });
      if (d.decided) {
        parts.push(h('h3', { text: 'Decided' }));
        parts.push(dl([['Chosen', row0.chosen ? row0.chosen.text : ''], ['Same as Wren’s suggestion', yn(row0.matched)], row0.reason ? ['Why', row0.reason] : null, row0.applied_note ? ['Rota', row0.applied_note] : null]));
        dlg = dialog('Cover: ' + d.staff_name, h('div', null, parts), [{ label: 'Share the new rota with staff', run: function () { setTimeout(function () { openShare(Number(row0.id), done); }, 0); } }]);
        return;
      }
      var picks = h('div');
      var all = (row0.options || []).map(function (o, i) { return { key: o.key, text: o.text, why: o.why, closes: o.closes, suggested: i === 0, applies: o.changes.length > 0 }; })
        .concat([{ key: 'other', text: 'Something else (agency, I cover, rooms combined…)', why: [], closes: null }]);
      all.forEach(function (o) {
        var inp = h('input', { type: 'radio', name: 'sl-opt', value: o.key });
        if (o.suggested) inp.checked = true;
        picks.appendChild(h('label', { class: 'sl-check sl-opt' }, [inp, h('span', null, [
          h('div', { class: 'sl-row-t', text: o.text }),
          h('div', null, [o.suggested ? pill('Wren suggests', 'ok') : null, o.closes === false ? pill('Does not close the whole gap', 'warn') : null]),
        ].concat((o.why || []).map(function (w) { return h('div', { class: 'sl-row-m', text: w }); })))]));
      });
      parts.push(h('h3', { text: 'Who could cover' }));
      if (!(row0.options || []).length) parts.push(h('p', { text: 'Nobody Wren can see would close the gap.' }));
      parts.push(picks);
      if ((d.away || []).length) parts.push(note('Also away that day: ' + d.away.map(function (a) { return a.name; }).join(', ') + '.'));
      var otherText = h('textarea', { maxlength: '500' }), reason = h('textarea', { maxlength: '1000' });
      var tags = h('div', { class: 'sl-yn' }, d.reasons.map(function (t) { return h('label', null, [h('input', { type: 'checkbox', value: t }), t]); }));
      var apply = check('Also make this change on the rota now (nobody is told until you share it)', false);
      parts.push(field('If something else: what you did', otherText), h('div', { class: 'sl-f', style: 'margin:12px 0' }, [h('div', { class: 'sl-l', text: 'Why (tick any)' }), tags]), field('Why, in your words', reason, 'This is what Wren learns from.'), apply);
      parts.push(note('You make the choice. Wren writes down what it suggested, what you chose and why. Learnt from ' + d.learnt_from + ' earlier choice(s).'));
      dlg = dialog('Cover: ' + d.staff_name, h('div', null, parts), [{ label: 'Record my choice', primary: true, run: function () {
        var sel = picks.querySelector('input:checked');
        if (!sel) throw new Error('Pick one.');
        var t = Array.prototype.map.call(tags.querySelectorAll('input:checked'), function (x) { return x.value; });
        return api('/cover/' + reportId + '/choose', { method: 'POST', body: { date: d.date, key: sel.value, other_text: otherText.value, reason: reason.value, tags: t, apply: apply.input.checked } })
          .then(function (x) { if (done) done(); if (x.applied_note) setTimeout(function () { dialog('Recorded', h('p', { text: x.applied_note }), []); }, 0); });
      } }]);
    }).catch(function (e) { dialog('Cover', h('p', { class: 'sl-msg err', text: errText(e) }), []); });
  }
  function openShare(decisionId, done) {
    api('/cover-share/' + decisionId).then(function (d) {
      if (!d.can) return dialog('Share the new rota', h('p', { text: d.why }), []);
      var urgent = check('Urgent: send even between 8pm and 7am', false);
      var body = h('div', null, [h('p', { text: 'These are the changes since the week was last shared. Only the people listed are told.' })].concat(d.changes.map(function (c) {
        return row(c.name + ', ' + day(c.date), ['Was: ' + c.was, 'Now: ' + c.now]);
      }), [note(d.phone_push ? 'Each person gets their own change on their phone and in Wren.' : 'Each person gets a Wren notification. Rota pushes with shift details are switched off (Rota settings).'), urgent]));
      dialog('Share the new rota with staff', body, [{ label: 'Share', primary: true, run: function () {
        return api('/cover-share/' + decisionId, { method: 'POST', body: { confirm: true, urgent: urgent.input.checked } }).then(function () { if (done) done(); });
      } }]);
    }).catch(function (e) { dialog('Share the new rota', h('p', { class: 'sl-msg err', text: errText(e) }), []); });
  }
  function drawCover(pane) {
    loading(pane);
    api('/cover').then(function (d) {
      var s = d.stats, auto = check('Let Wren do it. Wren may then apply its own suggestion to the rota when it needs nobody’s agreement (no change, or moving people already working). It never asks anybody in and never shares a rota.', d.auto);
      var msg = h('div', { class: 'sl-msg', role: 'status' });
      auto.input.addEventListener('change', function () {
        var on = auto.input.checked;
        function send() { return api('/cover-auto', { method: 'PUT', body: { on: on, confirm: true } }).then(function () { say(msg, on ? 'On.' : 'Off.', 'ok'); }); }
        if (!on) return send().catch(function (e) { say(msg, errText(e), 'err'); });
        auto.input.checked = false;
        dialog('Let Wren do it?', h('p', { text: 'Wren has matched your choice ' + (s.rate == null ? 'no times yet' : s.rate + '% of the time (' + s.matched + ' of ' + s.decided + ')') + '. Turn this on only when you trust it.' }),
          [{ label: 'Turn it on', primary: true, run: function () { return send().then(function () { auto.input.checked = true; }); } }]);
      });
      var open = card('To arrange', d.open.length ? [] : [h('p', { class: 'sl-empty', text: 'Nobody who has rung in needs cover.' })]);
      d.open.forEach(function (r) { open.appendChild(row(r.staff_name, ['Off ' + range(r.start_date, r.end_date)], [r.days_decided ? pill(r.days_decided + ' day(s) decided', 'ok') : pill('Not decided', 'warn')], [btn('Cover', function () { openCover(r.report_id, null, function () { drawCover(pane); }); }, true)])); });
      var lg = card('Cover log', d.log.filter(function (l) { return l.decided_at; }).length ? [] : [h('p', { class: 'sl-empty', text: 'No choices recorded yet.' })]);
      d.log.filter(function (l) { return l.decided_at; }).forEach(function (l) {
        var r = row(l.absent_name + ', ' + day(l.date), ['Wren suggested: ' + l.suggested, 'Chosen by ' + l.decided_by + ': ' + l.chosen, (l.tags && l.tags.length) || l.reason ? 'Why: ' + [].concat(l.tags || []).join(', ') + (l.reason ? '. ' + l.reason : '') : null, l.applied_note, l.shared_at ? 'Shared ' + when(l.shared_at) + ' with ' + (l.shared ? l.shared.told : 0) + ' people' : null],
          [l.decided_by === 'Wren' ? pill('Wren did it') : pill(l.matched ? 'Matched' : 'Different', l.matched ? 'ok' : 'warn')], [btn('Share the new rota with staff', function () { openShare(l.id, function () { drawCover(pane); }); })]);
        if (l.rota_changed_since.length) r.firstChild.appendChild(h('details', null, [h('summary', { class: 'sl-note', text: 'What changed on the rota afterwards' })].concat(l.rota_changed_since.map(function (c) { return h('div', { class: 'sl-row-m', text: c.name + ': ' + c.was + ' → ' + c.now }); }))));
        lg.appendChild(r);
      });
      put(pane, [open, card('How often Wren agreed with you', [
        h('p', null, [h('span', { class: 'sl-big', text: s.rate == null ? 'No choices yet' : s.rate + '%' }), s.rate == null ? '' : ' matched: ' + s.matched + ' of ' + s.decided + (s.rate_30 == null ? '' : ' · last 30 days ' + s.rate_30 + '%')]),
        s.months.length ? h('div', { class: 'sl-days' }, s.months.slice().reverse().map(function (m) { return h('div', { class: 'sl-day' }, [h('b', { text: m.matched + '/' + m.decided }), h('span', { text: MONTHS[Number(m.month.slice(5)) - 1] })]); })) : null,
        auto, msg]), lg]);
    }).catch(oops(pane));
  }

  // ── James's script, interview rules, who has looked ─────────────────────────
  function drawScript(pane) {
    loading(pane);
    api('/script').then(function (d) {
      var words = card('What James says, word for word (script ' + d.version + ', ' + day(d.dated) + ')', [h('div', { class: 'sl-warn', text: d.status })]);
      d.steps.forEach(function (s, i) { words.appendChild(row((i + 1) + '. ' + (s.say ? '“' + s.say + '”' : '(nothing to say)'), [s.then ? s.then.replace(/the sickness tool/g, 'the sickness tool') : null])); });
      put(pane, [words, card('What James never does', [h('ul', { class: 'sl-steps' }, d.never.map(function (n) { return h('li', { text: n }); }))]),
        card('Where it comes from', [h('ul', { class: 'sl-steps' }, d.sources.map(function (s) { return h('li', null, [h('a', { href: s.url, target: '_blank', rel: 'noopener noreferrer', text: s.title }), ': ' + s.point]); })), note('Pages checked 3 December 2026. Acas does not publish a list of questions for a sick call: these support the self-certificate rule, contact while off, health information and the return-to-work meeting.')]),
        card('The whole instruction James is given', [h('pre', { class: 'sl-pre', text: d.prompt })])]);
    }).catch(oops(pane));
  }
  function interviewRules(host) {
    api('/rtw-rules').then(function (d) {
      var r = d.rules, msg = h('div', { class: 'sl-msg', role: 'status' });
      var every = check('After every absence (what the absence policy says, section 5)', r.every_absence), work = check('It was connected with work, or an injury at work', r.work_related), asks = check('They ask for one', r.staff_asks);
      function num(v) { return h('input', { type: 'number', min: '0', value: v == null ? '' : String(v) }); }
      var days = num(r.min_calendar_days), brad = num(r.bradford_min), spells = num(r.spells), weeks = num(r.spells_weeks);
      var save = h('button', { type: 'button', class: 'sl-btn primary', text: 'Save the interview rules' });
      save.addEventListener('click', function () {
        save.disabled = true;
        api('/rtw-rules', { method: 'PUT', body: { every_absence: every.input.checked, work_related: work.input.checked, staff_asks: asks.input.checked, min_calendar_days: Number(days.value || 0), bradford_min: brad.value === '' ? null : Number(brad.value), spells: Number(spells.value || 0), spells_weeks: Number(weeks.value || 13) } })
          .then(function () { save.disabled = false; say(msg, 'Saved.', 'ok'); }).catch(function (e) { save.disabled = false; say(msg, errText(e), 'err'); });
      });
      put(host, card('When a return-to-work interview is offered', [every, work, asks, h('div', { class: 'sl-grid' }, [
        field('Off for this many calendar days or more (0 = ignore)', days), field('Bradford factor of this or more', brad, r.policy_bradford ? 'Empty = the policy’s first trigger, ' + r.policy_bradford + '.' : 'Empty = not used.'),
        field('This many separate spells (0 = ignore)', spells), field('…within this many weeks', weeks)]),
        note('Pregnancy-related sickness never counts towards a pattern.'), save, msg]));
    }).catch(oops(host));
  }
  function drawViews(pane) {
    loading(pane);
    api('/access-log').then(function (d) {
      var c = card('Who has looked at sickness information', d.views.length ? [] : [h('p', { class: 'sl-empty', text: 'Nobody yet.' })]);
      var WHAT = { list: 'the list', report: 'a report', form: 'a return-to-work form', timeline: 'a timeline', cover: 'a cover screen' };
      d.views.forEach(function (v) { c.appendChild(row(v.viewer + ' opened ' + (WHAT[v.what] || v.what) + (v.about ? ' about ' + v.about : ''), [when(v.viewed_at)])); });
      put(pane, c);
    }).catch(oops(pane));
  }

  // ── Where things are ────────────────────────────────────────────────────────
  function helpPage(root, portal) {
    var roost = portal === 'roost';
    root.className = 'sl-page'; root.textContent = '';
    root.appendChild(h('h1', { text: 'Staff absence: where things are' }));
    root.appendChild(h('p', { class: 'sl-sub', text: 'One page that points to everything about being off sick.' }));
    function item(title, text, links) { return card(title, [h('p', { text: text }), links && links.length ? h('div', { class: 'sl-row-a', style: 'justify-content:flex-start' }, links.map(function (l) { return h('a', { class: 'sl-btn small', href: l[1], text: l[0] }); })) : null]); }
    var cards = [
      item('The policy', 'The Absence Management Policy and the Employee Handbook say how absence is reported, evidence, sick pay and what happens if it keeps happening. The policy shows once it has been approved.', roost ? [['Handbook & Rules', '/roost/handbook.html'], ['Sign-offs (policy draft)', '/staff/sign-offs.html']] : [['Policies', '/policies.html'], ['Employee Handbook', '/handbook.html']]),
      item('How to ring in', 'Ring the sickness line yourself, before the call-by time. James asks a few questions and the right people are told. The exact times and the number are on “Being off sick”.', roost ? [['James’s script', '/sickness-line.html#script'], ['Rules', '/sickness-line.html#rules']] : [['Being off sick', '/being-off-sick.html']]),
      item('My Record', 'Your own sickness calls, the write-up, return-to-work forms, absence history, holiday and TOIL.', roost ? [] : [['My Record', '/my-time.html'], ['My HR', '/my-hr.html']]),
    ];
    if (roost) cards.push(
      item('Roost → Staff → Absence', 'Who is off now, requests, warnings and Bradford factor. Calls to the sickness line are under Sickness line.', [['Sickness line', '/sickness-line.html'], ['Time off', '/roost/time-off.html']]),
      item('Who Wren tells', 'The ordered list of people told when somebody rings in sick, and how. Anybody on it can press “I’ve got this”.', [['Who Wren tells', '/who-wren-tells.html'], ['Absence calls', '/absence-alert.html']]),
      item('The cover log', 'What Wren suggested, what was chosen and why, how often they matched, and sharing a changed rota.', [['Cover', '/sickness-line.html#cover'], ['Rota', '/roost/rota-hours.html']]),
      item('Return-to-work forms', 'The form to fill in and sign, the person’s own answers, whether an interview is offered, and booking it.', [['Return to work', '/sickness-line.html#rtw']]),
      item('Who has looked', 'Sickness information is about health. Managers on Roost only, and every look is recorded.', [['Who has looked', '/sickness-line.html#views']]));
    else cards.push(
      item('Return-to-work forms', 'When you come back your form may appear on “Being off sick” and My Record. Your manager finishes it and you sign it.', [['Being off sick', '/being-off-sick.html']]),
      item('Told that somebody has rung in?', 'If you are on the list of people Wren tells, press “I’ve got this” there.', [['Absence calls', '/absence-alert.html']]),
      item('For managers', 'Reports, cover, Who Wren tells and return-to-work forms are on Roost only.', []));
    cards.forEach(function (c) { root.appendChild(c); });
  }

  window.WrenSickness = { staffPage: staffPage, managerPage: managerPage, mineCard: mineCard, tellsPage: tellsPage, alertPage: alertPage, helpPage: helpPage };
})();
