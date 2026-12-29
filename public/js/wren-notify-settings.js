/* b705 — My notifications: profiles, Always / Summary / Off (drag, or tap and choose), merged summaries, hours,
 * last week's counts. Every change saves straight away. API: /api/notifications/profiles. */
(function () {
  'use strict';
  var A = '/api/notifications/profiles';
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var said = function (e) { return (e && e.error) || 'That did not work. Try again.'; };
  var DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  var CH = ['inapp', 'push', 'email', 'telegram'];
  var COLS = [['always', 'Always', 'Straight away'], ['digest', 'Summary', 'Merged, at set times'], ['off', 'Off', 'Nothing']];

  function mount(root) {
    var S = { d: null, view: 'always', sel: 'base', q: '', open: {}, picked: {}, preview: null, previewOf: 'auto', msg: '', bad: false, summary: null };
    root.className = 'ns';

    function api(path, method, body) { return window.Wren.api(A + path, method ? { method: method, body: body ? JSON.stringify(body) : undefined } : undefined); }
    function say(t, bad) { S.msg = t; S.bad = !!bad; var m = root.querySelector('.msg'); if (m) m.innerHTML = t ? '<div class="' + (bad ? 'bad' : '') + '" role="' + (bad ? 'alert' : 'status') + '">' + esc(t) + '</div>' : ''; }
    function change(path, method, body, done) {
      return api(path, method, body).then(function (r) {
        S.d = r.overview; S.preview = null;
        var no = r.rejected && r.rejected[0];
        S.msg = no ? no.why : (done || 'Saved.'); S.bad = !!no;
        draw(); loadPreview(); return r;
      }).catch(function (e) { say(said(e), true); draw(); });
    }
    var prof = function () { return S.d.profiles.filter(function (p) { return String(p.id) === String(S.sel); })[0] || S.d.profiles[0]; };
    var base = function () { return S.d.profiles[0]; };
    var kind = function (k) { return S.d.kinds.filter(function (x) { return x.key === k; })[0]; };

    /** What happens to this kind in this profile, and why it sits there. */
    function effective(p, k) {
      var r = p.rules[k.key], from = 'chosen';
      if (!r && p.kind !== 'base' && p.other_bucket !== 'base') {
        r = k.opt_in ? { bucket: 'off', channels: [] } : { bucket: p.other_bucket, channels: p.other_bucket === 'digest' ? p.digest_channels : [] }; from = 'rest';
      }
      if (!r) { r = base().rules[k.key] || S.d.usual[k.key]; from = p.kind === 'base' ? (p.rules[k.key] ? 'chosen' : 'usual') : 'usual'; }
      var e = { bucket: r.bucket, channels: (r.channels || []).slice(), digest_id: r.digest_id || null, from: from };
      if (k.locked && e.bucket !== 'always') { e.bucket = 'always'; e.channels = ['inapp']; }
      if (k.floor) { e.bucket = 'always'; ['inapp', 'push'].forEach(function (c) { if (e.channels.indexOf(c) < 0) e.channels.push(c); }); }
      return e;
    }

    function move(keys, bucket, digestId) {
      var p = prof();
      var rules = keys.map(function (key) {
        var k = kind(key), e = effective(p, k);
        var ch = bucket === 'off' ? [] : e.channels.length ? e.channels : ['inapp'];
        return { category: key, bucket: bucket, channels: bucket === 'digest' ? ['inapp'] : ch, digest_id: digestId || null };
      });
      S.picked = {};
      change('/' + p.id + '/rules', 'PUT', { rules: rules }, keys.length === 1 ? kind(keys[0]).name + ' moved.' : keys.length + ' kinds moved.');
    }

    function chanBoxes(selected, attr, k) {
      return CH.map(function (c) {
        var st = S.d.channels[c], fixed = c === 'inapp' || (k && k.floor && c === 'push');
        if (k && k.no_telegram && c === 'telegram') return '';
        return '<label class="c" title="' + esc(st.why || '') + '"><input type="checkbox" ' + attr + ' value="' + c + '"' + (selected.indexOf(c) >= 0 || c === 'inapp' ? ' checked' : '') + (fixed ? ' disabled' : '') + '> ' + esc(st.label) + (st.ready ? '' : ' *') + '</label>';
      }).join('');
    }

    function chip(p, k) {
      var e = effective(p, k), open = !!S.open[k.key], movable = !k.locked;
      var tags = '';
      if (e.bucket === 'always') tags += e.channels.map(function (c) { return '<span class="tag">' + esc(S.d.channels[c].label) + (S.d.channels[c].ready ? '' : ' *') + '</span>'; }).join('');
      if (k.locked) tags += '<span class="tag warn">🔒 Locked</span>';
      if (k.priority === 'emergency') tags += '<span class="tag warn">Emergency</span>';
      else if (k.priority === 'important') tags += '<span class="tag">Important</span>';
      if (e.from === 'chosen') tags += '<span class="tag">Your choice</span>';
      if (k.opt_in) tags += '<span class="tag">Only if you ask</span>';
      var h = '<div class="chip' + (S.picked[k.key] ? ' picked' : '') + '" id="kind-' + esc(k.key) + '" data-kind="' + esc(k.key) + '"' + (movable ? ' draggable="true"' : '') + '>'
        + '<div class="head"><button type="button" class="name" data-open="' + esc(k.key) + '" aria-expanded="' + open + '">' + esc(k.name) + '<span class="sub">' + esc(S.d.portals[k.portal]) + '</span></button>'
        + (movable ? '<button type="button" class="btn small" data-pick="' + esc(k.key) + '" aria-pressed="' + !!S.picked[k.key] + '">' + (S.picked[k.key] ? 'Picked' : 'Move') + '</button>' : '') + '</div>'
        + '<div class="tags">' + tags + '</div>';
      if (open) {
        h += '<div class="open"><p class="muted">For example: “' + esc(k.example) + '”. Goes to: ' + esc(k.who) + '.</p>';
        if (k.locked) h += '<p class="muted">🔒 ' + esc(k.locked) + '</p>';
        if (e.bucket === 'always') h += '<div class="row" role="group" aria-label="How to send ' + esc(k.name) + '">' + chanBoxes(e.channels, 'data-ch="' + esc(k.key) + '"', k) + '</div>';
        if (p.rules[k.key]) h += '<p style="margin-top:8px"><button type="button" class="btn small" data-reset="' + esc(k.key) + '">Forget my choice here</button></p>';
        h += '</div>';
      }
      return h + '</div>';
    }

    function matches(k) {
      if (!S.q) return true;
      var q = S.q.toLowerCase();
      return (k.name + ' ' + k.example + ' ' + k.who + ' ' + S.d.portals[k.portal] + ' ' + k.key.replace(/_/g, ' ')).toLowerCase().indexOf(q) >= 0;
    }
    function grouped(p, list) {
      return Object.keys(S.d.portals).map(function (portal) {
        var in_ = list.filter(function (k) { return k.portal === portal; });
        return in_.length ? '<h3>' + esc(S.d.portals[portal]) + '</h3>' + in_.map(function (k) { return chip(p, k); }).join('') : '';
      }).join('');
    }
    function digestCard(p, d, list) {
      var id = d ? d.id : 0;
      return '<div class="digest" data-drop="digest" data-digest="' + id + '">'
        + '<div class="row"><strong>' + esc(d ? d.name : 'Usual summary') + '</strong></div>'
        + '<div class="row" style="margin-top:6px"><label class="f">At<input type="text" inputmode="numeric" size="14" data-times="' + id + '" value="' + esc((d ? d.times : p.digest_times).join(', ')) + '" aria-label="Times for ' + esc(d ? d.name : 'the usual summary') + '"></label></div>'
        + '<div class="row" style="margin:6px 0" role="group" aria-label="How to send it">' + chanBoxes(d ? d.channels : p.digest_channels, 'data-dch="' + id + '"') + '</div>'
        + (d ? '<p><button type="button" class="btn small" data-deldigest="' + id + '">Remove this merge</button></p>' : '')
        + (list.length ? grouped(p, list) : '<p class="muted">Drag kinds here, or pick them and choose “' + esc(d ? d.name : 'Summary') + '”.</p>')
        + '</div>';
    }

    function columns(p) {
      var shown = S.d.kinds.filter(matches), at = { always: [], digest: [], off: [] };
      shown.forEach(function (k) { at[effective(p, k).bucket].push(k); });
      var tabs = '<div class="coltabs" role="group" aria-label="Which column">' + COLS.map(function (c) { return '<button type="button" class="btn small" data-view="' + c[0] + '" aria-pressed="' + (S.view === c[0]) + '">' + c[1] + ' ' + at[c[0]].length + '</button>'; }).join('') + '</div>';
      return tabs + '<div class="cols">' + COLS.map(function (c) {
        var list = at[c[0]], inner;
        if (c[0] === 'digest') {
          var ids = (p.digests || []).map(function (d) { return d.id; });
          inner = (p.digests || []).map(function (d) { return digestCard(p, d, list.filter(function (k) { return effective(p, k).digest_id === d.id; })); }).join('')
            + digestCard(p, null, list.filter(function (k) { return ids.indexOf(effective(p, k).digest_id) < 0; }))
            + '<div class="row"><label class="f">New merge<input type="text" data-newname maxlength="60" placeholder="Sign-ins and outs"></label><button type="button" class="btn small" data-adddigest>Add</button></div>';
        } else inner = grouped(p, list) || '<p class="muted">' + (S.q ? 'Nothing matches.' : 'Nothing here.') + '</p>';
        return '<section class="col' + (S.view === c[0] ? ' current' : '') + '" data-drop="' + c[0] + '" aria-label="' + c[1] + '"><h2><span>' + c[1] + ' <span class="muted">' + c[2] + '</span></span><span>' + list.length + '</span></h2>' + inner + '</section>';
      }).join('') + '</div>';
    }

    function movebar(p) {
      var keys = Object.keys(S.picked);
      if (!keys.length) return '';
      return '<div class="movebar" role="group" aria-label="Move the picked kinds"><p><strong>' + keys.length + ' picked.</strong> Move to:</p><div class="row">'
        + '<button type="button" class="btn" data-to="always">Always</button><button type="button" class="btn" data-to="digest">Summary</button>'
        + (p.digests || []).map(function (d) { return '<button type="button" class="btn" data-to="digest" data-did="' + d.id + '">' + esc(d.name) + '</button>'; }).join('')
        + '<button type="button" class="btn" data-to="off">Off</button><button type="button" class="btn" data-unpick>Cancel</button></div></div>';
    }

    function settings(p) {
      if (p.kind === 'base') return '<div class="card"><h2>In nursery</h2><p class="muted">Your usual settings. It is in force whenever no other profile is. Anything you have not touched works exactly as it did before.</p></div>';
      return '<div class="card"><h2>When “' + esc(p.name) + '” is on</h2>'
        + '<div class="row"><label class="f">Name<input type="text" data-set="name" maxlength="60" value="' + esc(p.name) + '"></label>'
        + '<label class="f">From<input type="time" data-set="from_time" value="' + esc(p.from_time || '') + '"></label><label class="f">To<input type="time" data-set="to_time" value="' + esc(p.to_time || '') + '"></label>'
        + '<label class="f">First day<input type="date" data-set="date_from" value="' + esc(p.date_from || '') + '"></label><label class="f">Last day<input type="date" data-set="date_to" value="' + esc(p.date_to || '') + '"></label></div>'
        + '<div class="row" style="margin-top:8px" role="group" aria-label="Days">' + DAYS.map(function (n, i) { return '<label class="c"><input type="checkbox" data-day value="' + (i + 1) + '"' + ((p.days || []).indexOf(i + 1) >= 0 ? ' checked' : '') + '> ' + n + '</label>'; }).join('') + '</div>'
        + '<p class="muted" style="margin-top:8px">Dates win over days and hours. A “To” time earlier than “From” runs past midnight. With no days and no dates it is only on when you switch to it.</p>'
        + '<div class="row"><label class="f">Everything you have not placed<select data-set="other_bucket"><option value="base"' + (p.other_bucket === 'base' ? ' selected' : '') + '>Same as In nursery</option><option value="digest"' + (p.other_bucket === 'digest' ? ' selected' : '') + '>Goes in the summary</option><option value="off"' + (p.other_bucket === 'off' ? ' selected' : '') + '>Off</option></select></label>'
        + '<label class="c"><input type="checkbox" data-enabled' + (p.enabled ? ' checked' : '') + '> Switch on by itself</label>'
        + '<button type="button" class="btn small" data-delprofile>Delete this profile</button></div></div>';
    }

    function previewCard() {
      var v = S.preview, opts = '<option value="auto">My profiles, by their hours</option>'
        + S.d.profiles.map(function (p) { return '<option value="p:' + esc(p.id) + '">“' + esc(p.name) + '” all week</option>'; }).join('')
        + S.d.templates.map(function (t) { return '<option value="t:' + esc(t.key) + '">Ready-made “' + esc(t.name) + '” all week</option>'; }).join('');
      var h = '<div class="card" id="ns-week"><h2>Last week, and what would have been sent</h2><div class="row"><label class="f">Compare with<select data-preview>' + opts.replace('value="' + S.previewOf + '"', 'value="' + S.previewOf + '" selected') + '</select></label></div>';
      if (!v) return h + '<p class="muted" style="margin-top:8px">Counting…</p></div>';
      h += '<p class="muted" style="margin-top:8px">The last ' + v.days + ' days, counted again under ' + esc(v.label) + '.</p><div class="stats">'
        + '<div class="stat">On the bell<div class="big">' + v.before.bell + ' → ' + v.after.bell + '</div></div>'
        + '<div class="stat">Phone buzzes<div class="big">' + v.before.phone + ' → ' + v.after.phone + '</div></div>'
        + '<div class="stat">Email and Telegram<div class="big">' + v.before.other + ' → ' + v.after.other + '</div></div>'
        + '<div class="stat">Merged summaries<div class="big">' + v.after.summaries + '</div><span class="muted">holding ' + v.after.held + '; ' + v.after.off + ' off</span></div></div>';
      if (!v.kinds.length) return h + '<p class="muted">Nothing was sent to you in that week.</p></div>';
      return h + '<details><summary>By kind (' + v.kinds.length + ')</summary><div class="tablewrap"><table><thead><tr><th>Kind</th><th class="n">Got</th><th class="n">Straight away</th><th class="n">Merged</th><th class="n">Off</th></tr></thead><tbody>'
        + v.kinds.map(function (k) { return '<tr><td>' + esc(k.name) + '</td><td class="n">' + k.before + '</td><td class="n">' + k.now + '</td><td class="n">' + k.summary + '</td><td class="n">' + k.off + '</td></tr>'; }).join('') + '</tbody></table></div></details></div>';
    }
    function loadPreview() {
      var seq = S.seq = (S.seq || 0) + 1;   // only the newest count may draw
      var v = S.previewOf, q = v === 'auto' ? '' : v.indexOf('t:') === 0 ? '?template=' + encodeURIComponent(v.slice(2)) : '?profile=' + encodeURIComponent(v.slice(2));
      api('/preview' + q).then(function (r) { if (seq !== S.seq) return; S.preview = r; var c = root.querySelector('#ns-week'); if (c) { var wasOpen = !!c.querySelector('details[open]'); c.outerHTML = previewCard(); if (wasOpen) { var d = root.querySelector('#ns-week details'); if (d) d.open = true; } wire(root.querySelector('#ns-week')); } })
        .catch(function (e) { var c = root.querySelector('#ns-week p'); if (c) c.textContent = said(e); });
    }

    function summaryCard() {
      if (!S.summary) return '';
      var s = S.summary;
      return '<div class="card" id="ns-summary"><h2>' + esc(s.title) + '</h2>' + (s.items.length ? '<div class="tablewrap"><table><tbody>' + s.items.map(function (i) {
        var link = i.link && /^\/(?!\/)/.test(i.link) ? '<a href="' + esc(i.link) + '">' + esc(i.title) + '</a>' : esc(i.title);
        return '<tr><td>' + esc(i.kind) + '</td><td>' + link + '</td></tr>';
      }).join('') + '</tbody></table></div>' : '<p class="muted">Nothing to list here.</p>') + '</div>';
    }

    function draw() {
      var d = S.d, p = prof(), y = window.scrollY;
      var tops = Array.prototype.map.call(root.querySelectorAll('.col'), function (x) { return x.scrollTop; });
      var floors = d.kinds.filter(function (k) { return k.locked; });
      var notReady = CH.filter(function (c) { return !d.channels[c].ready; });
      var made = d.profiles.map(function (x) { return x.name; });
      root.innerHTML = '<h1>My notifications</h1><p class="muted">What reaches you, how, and when. Only yours: nothing here sends anything to families.</p>'
        + '<div class="msg" aria-live="polite">' + (S.msg ? '<div class="' + (S.bad ? 'bad' : '') + '">' + esc(S.msg) + '</div>' : '') + '</div>'
        + summaryCard()
        + '<div class="card"><div class="row"><span>Now on: <strong data-now>' + esc(d.active.name) + '</strong> <span class="muted">(' + (d.manual ? 'switched by you' + (d.manual.until ? ' until tonight' : '') : { dates: 'by its dates', hours: 'by its hours', default: 'nothing else applies', chosen: 'switched by you' }[d.active.why]) + ')</span></span>'
        + '<button type="button" class="btn" data-switch>Switch</button></div></div>'
        + '<div class="tabs" role="group" aria-label="Profiles">' + d.profiles.map(function (x) { return '<button type="button" class="btn" data-sel="' + esc(x.id) + '" aria-pressed="' + (String(x.id) === String(p.id)) + '">' + esc(x.name) + (String(d.active.id) === String(x.id) ? ' <span class="live">On now</span>' : '') + '</button>'; }).join('') + '</div>'
        + '<details class="card"' + (d.profiles.length === 1 ? ' open' : '') + '><summary>Add a profile</summary>'
        + d.templates.filter(function (t) { return made.indexOf(t.name) < 0; }).map(function (t) { return '<p><button type="button" class="btn" data-template="' + esc(t.key) + '">' + esc(t.name) + '</button> <span class="muted">' + esc(t.blurb) + '</span></p>'; }).join('')
        + '<div class="row"><label class="f">Or your own<input type="text" data-ownname maxlength="60" placeholder="School run"></label><button type="button" class="btn" data-addown>Add</button></div></details>'
        + settings(p)
        + '<div class="card"><label class="f">Search the kinds<input type="search" data-search value="' + esc(S.q) + '" placeholder="safeguarding, fees, sign in…"></label>'
        + '<p class="muted" style="margin-top:8px">Drag a kind between the columns, or press “Move” on as many as you like and choose where. Press a kind’s name to pick Bell, Phone, Email or Telegram.'
        + (notReady.length ? ' <br>* ' + notReady.map(function (c) { return esc(d.channels[c].label) + ': ' + esc(d.channels[c].why); }).join(' ') : '')
        + ' Email and Telegram never carry a child’s or family’s words: for those kinds they only say that something is waiting.</p></div>'
        + '<div data-columns>' + columns(p) + '</div>' + movebar(p)
        + '<div class="card" style="margin-top:12px"><h2>🔒 Cannot be switched off</h2>' + (floors.length ? '<div class="tablewrap"><table><tbody>' + floors.map(function (k) { return '<tr><td>' + esc(k.name) + '</td><td>' + esc(k.locked) + '</td></tr>'; }).join('') + '</tbody></table></div>' : '<p class="muted">None of yours are locked.</p>') + '</div>'
        + '<div class="card"><h2>Quiet hours for your phone</h2><div class="row"><label class="c"><input type="checkbox" data-qh="enabled"' + (d.quiet_hours.enabled ? ' checked' : '') + '> Hold buzzes</label><label class="f">From<input type="time" data-qh="start" value="' + esc(d.quiet_hours.start) + '"></label><label class="f">To<input type="time" data-qh="end" value="' + esc(d.quiet_hours.end) + '"></label></div><p class="muted" style="margin-top:8px">Applies in every profile. Emergency floors ignore it.</p></div>'
        + previewCard();
      wire(root);
      root.querySelectorAll('.col').forEach(function (x, i) { x.scrollTop = tops[i] || 0; });
      window.scrollTo(0, y);
    }

    function redrawColumns() {
      var c = root.querySelector('[data-columns]');
      var at = Array.prototype.map.call(c.querySelectorAll('.col'), function (x) { return x.scrollTop; });
      c.innerHTML = columns(prof()); wire(c);
      c.querySelectorAll('.col').forEach(function (x, i) { x.scrollTop = at[i] || 0; });
    }
    function on(scope, sel, ev, fn) { if (!scope) return; scope.querySelectorAll(sel).forEach(function (el) { el.addEventListener(ev, function (e) { fn(el, e); }); }); }
    function checked(sel) { return Array.prototype.map.call(root.querySelectorAll(sel + ':checked'), function (x) { return x.value; }); }
    function parseTimes(v) { return v.split(/[ ,;]+/).filter(Boolean).map(function (t) { var m = /^(\d{1,2})(?:[:.]?(\d{2}))?$/.exec(t); return m ? ('0' + m[1]).slice(-2) + ':' + (m[2] || '00') : t; }); }

    function wire(s) {
      on(s, '[data-switch]', 'click', function () { window.WrenNotifyWhy.switcher(); });
      on(s, '[data-sel]', 'click', function (b) { S.sel = b.dataset.sel; S.picked = {}; S.msg = ''; draw(); });
      on(s, '[data-template]', 'click', function (b) { api('', 'POST', { template: b.dataset.template }).then(function (r) { S.d = r.overview; S.sel = r.id; S.msg = 'Added. Check its hours or dates.'; S.bad = false; draw(); loadPreview(); }).catch(function (e) { say(said(e), true); }); });
      on(s, '[data-addown]', 'click', function () { var n = root.querySelector('[data-ownname]').value.trim(); if (!n) return say('Give it a name.', true); api('', 'POST', { name: n }).then(function (r) { S.d = r.overview; S.sel = r.id; S.msg = 'Added.'; S.bad = false; draw(); loadPreview(); }).catch(function (e) { say(said(e), true); }); });
      on(s, '[data-set]', 'change', function (el) { var b = {}; b[el.dataset.set] = el.value || null; change('/' + prof().id, 'PUT', b); });
      on(s, '[data-day]', 'change', function () { change('/' + prof().id, 'PUT', { days: checked('[data-day]').map(Number) }); });
      on(s, '[data-enabled]', 'change', function (el) { change('/' + prof().id, 'PUT', { enabled: el.checked }); });
      on(s, '[data-delprofile]', 'click', function (b) {
        if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Press again to delete'; return; }
        var id = prof().id; S.sel = 'base'; change('/' + id, 'DELETE', null, 'Profile deleted. Anything it was holding is back on your bell.');
      });
      on(s, '[data-view]', 'click', function (b) { S.view = b.dataset.view; redrawColumns(); });
      on(s, '[data-search]', 'input', function (el) { S.q = el.value.trim(); redrawColumns(); });
      on(s, '[data-open]', 'click', function (b) { var k = b.dataset.open; if (S.open[k]) delete S.open[k]; else S.open[k] = 1; redrawColumns(); var n = root.querySelector('[data-open="' + k + '"]'); if (n) n.focus(); });
      on(s, '[data-pick]', 'click', function (b) {
        var k = b.dataset.pick; if (S.picked[k]) delete S.picked[k]; else S.picked[k] = 1;
        draw(); var n = root.querySelector('[data-pick="' + k + '"]'); if (n) n.focus();
      });
      on(s, '[data-to]', 'click', function (b) { move(Object.keys(S.picked), b.dataset.to, b.dataset.did ? Number(b.dataset.did) : null); });
      on(s, '[data-unpick]', 'click', function () { S.picked = {}; draw(); });
      on(s, '[data-ch]', 'change', function (el) {
        var k = el.dataset.ch;
        change('/' + prof().id + '/rules', 'PUT', { rules: [{ category: k, bucket: 'always', channels: checked('[data-ch="' + k + '"]') }] });
      });
      on(s, '[data-reset]', 'click', function (b) { change('/' + prof().id + '/rules', 'PUT', { rules: [{ category: b.dataset.reset, reset: true }] }, 'Back to how it was.'); });
      on(s, '[data-times]', 'change', function (el) {
        var id = Number(el.dataset.times), t = parseTimes(el.value);
        if (id) change('/digests/' + id, 'PUT', { times: t }); else change('/' + prof().id, 'PUT', { digest_times: t });
      });
      on(s, '[data-dch]', 'change', function (el) {
        var id = Number(el.dataset.dch), c = checked('[data-dch="' + id + '"]');
        if (id) change('/digests/' + id, 'PUT', { channels: c }); else change('/' + prof().id, 'PUT', { digest_channels: c });
      });
      on(s, '[data-adddigest]', 'click', function () {
        var n = root.querySelector('[data-newname]').value.trim(); if (!n) return say('Give the merge a name.', true);
        change('/' + prof().id + '/digests', 'POST', { name: n, times: ['16:00'] }, 'Merge added. Now put kinds in it.');
      });
      on(s, '[data-deldigest]', 'click', function (b) { change('/digests/' + b.dataset.deldigest, 'DELETE', null, 'Removed. Its kinds are in the usual summary.'); });
      on(s, '[data-qh]', 'change', function () {
        var q = { enabled: root.querySelector('[data-qh=enabled]').checked, start: root.querySelector('[data-qh=start]').value, end: root.querySelector('[data-qh=end]').value };
        window.Wren.api('/api/notifications/my-settings', { method: 'PUT', body: JSON.stringify({ quiet_hours: q }) }).then(function () { S.d.quiet_hours = q; say('Saved.'); }).catch(function (e) { say(said(e), true); });
      });
      on(s, '[data-preview]', 'change', function (el) { S.previewOf = el.value; S.preview = null; root.querySelector('#ns-week').outerHTML = previewCard(); wire(root.querySelector('#ns-week')); loadPreview(); });
      on(s, '.chip[draggable=true]', 'dragstart', function (el, e) { e.stopPropagation(); e.dataTransfer.setData('text/plain', el.dataset.kind); e.dataTransfer.effectAllowed = 'move'; });
      on(s, '[data-drop]', 'dragover', function (el, e) { e.preventDefault(); e.stopPropagation(); el.classList.add('over'); });
      on(s, '[data-drop]', 'dragleave', function (el) { el.classList.remove('over'); });
      on(s, '[data-drop]', 'drop', function (el, e) {
        e.preventDefault(); e.stopPropagation(); el.classList.remove('over');
        var k = e.dataTransfer.getData('text/plain'); if (!kind(k)) return;
        move(S.picked[k] ? Object.keys(S.picked) : [k], el.dataset.drop, el.dataset.digest ? Number(el.dataset.digest) || null : null);
      });
    }

    function goHash() {
      var m = /^#kind-([a-z0-9_]+)/.exec(location.hash);
      if (!m || !kind(m[1])) return;
      S.open[m[1]] = 1; S.view = effective(prof(), kind(m[1])).bucket; redrawColumns();
      var el = root.querySelector('#kind-' + m[1]);
      if (el) { el.classList.add('found'); el.scrollIntoView({ block: 'center' }); }
    }

    document.addEventListener('wren:notify-profile', function (e) { if (S.d) { S.d = e.detail; S.msg = 'Switched.'; S.bad = false; S.preview = null; draw(); loadPreview(); } });
    window.addEventListener('hashchange', goHash);
    root.innerHTML = '<p class="muted">Loading…</p>';
    api('').then(function (d) {
      S.d = d; if (d.active.id !== 'base') S.sel = d.active.id;
      draw(); loadPreview(); goHash();
      var sm = /[?&]summary=(\d+)/.exec(location.search);
      if (sm) api('/summary/' + sm[1]).then(function (r) { S.summary = r; draw(); var c = root.querySelector('#ns-summary'); if (c) c.scrollIntoView(); }).catch(function (e) { say(said(e), true); });
    }).catch(function (e) { root.innerHTML = '<h1>My notifications</h1><p role="alert">' + esc(said(e)) + '</p>'; });
  }
  window.WrenNotifySettings = { mount: mount };
})();
