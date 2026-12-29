(function () {
  'use strict';
  var api = function (path, opt) { return window.Wren.api('/api/staff-picture' + path, opt); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var errText = function (e) { return (e && (e.message || e.error)) || 'Something went wrong. Try again.'; };
  var names = {};
  function named(t) { return esc(String(t == null ? '' : t).replace(/\b[a-z]+(?:_[a-z0-9]+)+\b/g, function (m) { return m.replace(/_/g, ' '); })).replace(/\b([Ss])taff (?:members? )?(\d+)((?:\s*(?:,|and|&amp;)\s*(?:staff )?\d+)*)/g, function (m, s, first, rest) { var ids = [first].concat((rest.match(/\d+/g) || [])); if (!ids.every(function (i) { return names[i]; })) return m; var nm = ids.map(function (i) { return esc(names[i]); }); return nm.length > 1 ? nm.slice(0, -1).join(', ') + ' and ' + nm[nm.length - 1] : nm[0]; }); }
  function when(s) { return s ? new Date(s).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }) : ''; }
  function day(s) { return new Date(String(s).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); }
  function list(title, items) { return items && items.length ? '<p class="spx-sec">' + esc(title) + '</p><ul class="spx-list">' + items.map(function (x) { return '<li>' + named(x) + '</li>'; }).join('') + '</ul>' : ''; }

  function mount(root) {
    var poll = null;
    root.innerHTML =
      '<h1>Staff picture</h1>' +
      '<p class="sl-sub">Once a month Wren\'s own model (on the nursery\'s computer, never the cloud) looks at every piece of staff data Wren holds: rotas, clock-ins, children\'s sign-ins, ratios, off-ratio time and what happens in it, observations, absence, qualifications, cost and communication.</p>' +
      '<section class="sl-card spx-warn" role="note"><p>These are patterns to talk about, not judgements. Ask first.</p>' +
      '<p class="spx-small" style="font-weight:400;margin-top:6px">Lateness, absence or quieter spells can come from caring responsibilities, health or disability. Two things changing together are happening at the same time; that does not tell you why. Nothing on this page is a warning, and Wren never creates one from it.</p></section>' +
      '<div class="spx-bar"><span class="spx-meta" id="spx-meta">Loading…</span>' +
      '<button type="button" class="sl-btn" id="spx-run">Run it again</button><button type="button" class="sl-btn primary" id="spx-pdf">Download as PDF</button></div>' +
      '<div class="sl-msg" id="spx-msg" role="status" aria-live="polite"></div>' +
      '<div id="spx-body"></div>';
    var meta = root.querySelector('#spx-meta'), msg = root.querySelector('#spx-msg'), body = root.querySelector('#spx-body');
    var runBtn = root.querySelector('#spx-run'), pdfBtn = root.querySelector('#spx-pdf');

    runBtn.addEventListener('click', function () {
      runBtn.disabled = true; msg.textContent = 'Starting…';
      api('/run', { method: 'POST' }).then(function (d) { msg.textContent = d.message || 'Started.'; watch(); })
        .catch(function (e) { runBtn.disabled = false; msg.textContent = errText(e); });
    });
    pdfBtn.addEventListener('click', function () {
      pdfBtn.disabled = true; msg.textContent = 'Making the PDF…';
      Promise.resolve(window.Wren.download('/api/staff-picture/pdf', 'staff-picture.pdf')).then(function () { msg.textContent = ''; })
        .catch(function (e) { msg.textContent = errText(e); }).then(function () { pdfBtn.disabled = false; });
    });

    function watch() {
      clearTimeout(poll);
      api('/status').then(function (d) {
        var r = (d.runs || [])[0];
        if (r && r.status === 'running') { runBtn.disabled = true; msg.textContent = 'Running on the local model (' + (r.progress || 'starting') + '). You can leave this page; it carries on.'; poll = setTimeout(watch, 8000); return; }
        runBtn.disabled = false;
        if (r && r.status === 'failed') msg.textContent = 'The last run stopped: ' + (r.error || 'unknown error') + '.';
        else if (msg.textContent.indexOf('Running') === 0 || msg.textContent.indexOf('Started') === 0) msg.textContent = 'Finished.';
        load();
      }).catch(function () { runBtn.disabled = false; });
    }

    function load() {
      api('/latest').then(function (d) {
        names = d.names || {};
        var running = (d.runs || []).some(function (r) { return r.status === 'running'; });
        if (running) watch();
        if (!d.report) { meta.textContent = 'No staff picture yet.'; pdfBtn.disabled = true; body.innerHTML = '<div class="sl-card"><p class="sl-empty">Press "Run it again" to make the first one. It takes a few minutes.</p></div>'; viewers(d); return; }
        pdfBtn.disabled = false;
        var R = d.report;
        meta.innerHTML = esc(day(R.range.from) + ' to ' + day(R.range.to)) + ' · ' + R.range.open_days + ' open days · written ' + esc(when(d.finished_at)) +
          ' by ' + esc(R.model) + ' (context ' + esc(R.num_ctx) + ', ' + Math.round((R.duration_ms || 0) / 1000) + ' s) · ' + R.model_ok + ' of ' + R.themes.length + ' themes from the model' +
          (R.scope ? ' · <strong>made-up test people only</strong>' : '');
        body.innerHTML = '';
        var heads = document.createElement('section'); heads.className = 'sl-card';
        heads.innerHTML = '<h2 style="margin-top:0">Seven headlines</h2><ol class="spx-heads">' + R.themes.map(function (t) {
          return '<li><a href="#theme-' + esc(t.key) + '">' + esc(t.title) + '</a><br>' + named(t.headline || '') + '</li>'; }).join('') + '</ol>';
        body.appendChild(heads);
        R.themes.forEach(function (t) { body.appendChild(themeCard(t, R)); });
        var how = document.createElement('details'); how.className = 'sl-card spx-more';
        how.innerHTML = '<summary>How Wren works this out, and what it used</summary><ul class="spx-list">' + (R.notes || []).map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') + '</ul>' +
          '<p class="spx-sec">Sources used</p><ul class="spx-list">' + (R.sources || []).map(function (s) { return '<li><strong>' + esc(s.name.replace(/_/g, ' ')) + '</strong>: ' + esc(s.tables.join(', ')) + ' (' + s.rows + ' rows)' + (s.note ? '. ' + esc(s.note) : '') + (s.error ? ' <em>could not be read</em>' : '') + '</li>'; }).join('') + '</ul>' +
          '<p class="spx-sec">Not held in Wren</p><ul class="spx-list">' + (R.missing || []).map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') + '</ul>';
        body.appendChild(how);
        viewers(d);
      }).catch(function (e) { meta.textContent = ''; body.innerHTML = '<div class="sl-warn">' + esc(errText(e)) + '</div>'; });
    }

    function viewers(d) {
      if (!d.can_manage) return;
      var box = document.createElement('details'); box.className = 'sl-card spx-more spx-viewers';
      box.innerHTML = '<summary>Who else can see this page</summary><p class="spx-small">Only you by default. Tick the people who may also see it (managers and admins).</p><div class="spx-v-list"><p class="sl-empty">Open to load.</p></div><div class="sl-msg" role="status"></div>';
      var loaded = false;
      box.addEventListener('toggle', function () {
        if (!box.open || loaded) return; loaded = true;
        api('/viewers').then(function (v) {
          var wrap = box.querySelector('.spx-v-list');
          if (!v.people.length) { wrap.innerHTML = '<p class="sl-empty">No managers or admins to add.</p>'; return; }
          wrap.innerHTML = v.people.map(function (p) { return '<label><input type="checkbox" value="' + p.id + '"' + (v.ids.indexOf(p.id) >= 0 ? ' checked' : '') + '> ' + esc(p.name) + ' <span class="spx-small">' + esc(p.role) + '</span></label>'; }).join('');
          wrap.addEventListener('change', function () {
            var ids = [].slice.call(wrap.querySelectorAll('input:checked')).map(function (i) { return Number(i.value); });
            api('/viewers', { method: 'PUT', body: JSON.stringify({ ids: ids }) }).then(function () { box.querySelector('.sl-msg').textContent = 'Saved.'; })
              .catch(function (e) { box.querySelector('.sl-msg').textContent = errText(e); });
          });
        }).catch(function (e) { box.querySelector('.spx-v-list').innerHTML = '<div class="sl-warn">' + esc(errText(e)) + '</div>'; });
      });
      body.appendChild(box);
    }
    load();
  }

  function themeCard(t, R) {
    var c = document.createElement('section');
    c.className = 'sl-card spx-theme'; c.id = 'theme-' + t.key;
    var h = '<h2>' + esc(t.title) + '</h2><p class="spx-head">' + named(t.headline || '') + '</p>';
    if (t.key === 'try') {
      h += (t.tries || []).map(function (x, i) { return '<div class="spx-try"><strong>' + (i + 1) + '. ' + named(x.what) + '</strong><p><span class="spx-small">Why:</span> ' + named(x.why) + '</p><p><span class="spx-small">How we\'ll know:</span> ' + named(x.how_we_know) + '</p></div>'; }).join('');
    }
    h += list('What the numbers show', t.shows) + list('What it might mean', t.might_mean) + list('What we could try', t.could_try);
    if (t.key === 'staffing') h += heatmap(R.charts && R.charts.heatmap) + scenarios(R.tables && R.tables.staffing);
    if (t.key === 'off_ratio') h += offChart(R.charts && R.charts.off_ratio, R.tables && R.tables.off_ratio);
    if (t.key === 'qualifications') h += qualChart(R.charts && R.charts.qualifications);
    if (!t.model_ok && t.model_error) h += '<p class="spx-small">The local model was not reached for this theme (' + esc(t.model_error) + '). The headline is worked out by Wren from the numbers.</p>';
    if (t.dropped && t.dropped.length) h += '<details class="spx-more"><summary>' + t.dropped.length + ' line' + (t.dropped.length === 1 ? '' : 's') + ' Wren set aside</summary><ul class="spx-list">' +
      t.dropped.map(function (x) { return '<li>' + named(x.text) + ' <span class="spx-small">(' + esc(x.why) + ')</span></li>'; }).join('') + '</ul></details>';
    c.innerHTML = h;
    return c;
  }

  function heatmap(heat) {
    if (!heat || !heat.length) return '';
    var head = '<tr><th scope="col">Room</th>' + heat[0].slots.map(function (s, i) { return '<th scope="col">' + (i % 2 ? '' : esc(s.t)) + '</th>'; }).join('') + '</tr>';
    var rows = heat.map(function (r) {
      return '<tr><th scope="row">' + esc(r.room) + '</th>' + r.slots.map(function (s) {
        var v = s.spare, cls = 'none', txt = '·';
        if (v != null && s.children) { txt = (v > 0 ? '+' : '') + v; cls = v < 0 ? 'short' : v >= 2 ? 's3' : v >= 1 ? 's2' : v >= 0.5 ? 's1' : 'met'; }
        var title = s.t + ': ' + (s.children == null ? 'no data' : s.children + ' children, need ' + s.need + ', ' + s.on + ' adults on the floor');
        return '<td class="' + cls + '" title="' + esc(title) + '" aria-label="' + esc(title) + '">' + esc(txt) + '</td>';
      }).join('') + '</tr>';
    }).join('');
    return '<p class="spx-sec">Spare or short adults, each half hour (average day)</p><div class="spx-scroll"><table class="spx-hm">' + head + rows + '</table></div>' +
      '<div class="spx-key"><span class="k-met">meets the need</span><span class="k-s1">spare</span><span class="k-s3">2 or more spare</span><span class="k-short">short</span></div>';
  }

  function scenarios(tbl) {
    if (!tbl || !tbl.rooms) return '';
    return '<p class="spx-sec">Shift patterns, priced per week</p><div class="spx-scroll"><table class="sp-abs"><thead><tr><th>Room</th><th>Today\'s pattern</th><th>8–4 / 9–5 / 10–6, to the letter</th><th>Staggered, one spare</th></tr></thead><tbody>' +
      tbl.rooms.map(function (r) {
        var f = function (x) { return x ? x.paid_floor_hours_per_week + ' h · £' + Number(x.cost_per_week).toLocaleString('en-GB') : '–'; };
        return '<tr><td>' + esc(r.room) + '</td><td>' + f(r.pattern_today) + '</td><td>' + f(r.staggered_8_4_9_5_10_6_to_the_letter) + '</td><td>' + f(r.staggered_with_one_spare) + '</td></tr>';
      }).join('') + '</tbody></table></div><p class="spx-small">Paid floor hours from clock-ins; staggered shifts are 7.5 paid hours with lunches covered over the middle of the day. Average pay rate of each room.</p>';
  }

  function offChart(rows, tbl) {
    if (!rows || !rows.length) return '';
    var max = Math.max.apply(null, rows.map(function (r) { return r.off_ratio_hours; }).concat([1]));
    var bands = tbl && tbl.by_time_of_day ? '<p class="spx-sec">Spare half hours by time of day</p><div class="spx-scroll"><table class="sp-abs"><thead><tr><th>Time</th><th>Off-ratio hours a week</th><th>Records per adult-hour</th><th>App minutes per adult-hour</th></tr></thead><tbody>' +
      tbl.by_time_of_day.map(function (b) { return '<tr><td>' + esc(b.time) + '</td><td>' + esc(b.off_ratio_hours_per_week) + '</td><td>' + esc(b.records_per_adult_hour == null ? '–' : b.records_per_adult_hour) + '</td><td>' + esc(b.app_minutes_per_adult_hour == null ? '–' : b.app_minutes_per_adult_hour) + '</td></tr>'; }).join('') + '</tbody></table></div>' : '';
    return bands + '<p class="spx-sec">Off-ratio hours in the range, per person (records saved per hour: spare / needed)</p><div class="spx-bars">' + rows.map(function (r) {
      return '<div class="spx-brow"><span class="nm">' + esc(names[r.staff_id] || ('Staff ' + r.staff_id)) + '</span><span class="spx-track"><span class="spx-fill" style="width:' + Math.round(100 * r.off_ratio_hours / max) + '%"></span></span>' +
        '<span class="spx-num">' + r.off_ratio_hours + ' h · ' + r.records_spare + ' / ' + r.records_needed + '</span></div>';
    }).join('') + '</div>';
  }

  function qualChart(rooms) {
    if (!rooms || !rooms.length) return '';
    return rooms.map(function (r) {
      if (!r.slots.length) return '';
      return '<p class="spx-sec">' + esc(r.room) + ': who is on the floor each half hour (level 3+, level 2, unqualified, not recorded)</p><div class="spx-bars">' + r.slots.map(function (s) {
        var tot = s.l3 + s.l2 + s.unqualified + s.unknown || 1;
        var seg = function (v, cls) { return v ? '<span class="spx-fill ' + cls + '" style="width:' + Math.round(100 * v / tot) + '%"></span>' : ''; };
        return '<div class="spx-brow"><span class="nm">' + esc(s.t) + '</span><span class="spx-track" role="img" aria-label="' + esc(s.t + ': ' + s.l3 + ' level 3+, ' + s.l2 + ' level 2, ' + s.unqualified + ' unqualified, ' + s.unknown + ' not recorded') + '">' +
          seg(s.l3, 'l3') + seg(s.l2, 'l2') + seg(s.unqualified, 'unq') + seg(s.unknown, 'unk') + '</span><span class="spx-num">' + s.l3 + ' / ' + s.l2 + ' / ' + s.unqualified + '</span></div>';
      }).join('') + '</div>';
    }).join('') + '<div class="spx-key"><span class="k-l3">level 3+</span><span class="k-l2">level 2</span><span class="k-unq">unqualified</span></div>';
  }

  window.WrenStaffPicture = { mount: mount };
})();
