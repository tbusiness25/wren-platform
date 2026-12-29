/* b750 (2026-12-15) — the notification centre. One component, two pages:
 *   Roost  /notification-centre.html      (Settings → Notifications, and Help and settings in the nav)
 *   Nest   /ey/my-notifications.html      (the phone / EY app: Settings → My notifications)
 * API: /api/notification-rules (your own rules only). Every change saves at once and offers Undo.
 * Mount after wren:ready:  WrenNotifyCentre.mount(el)
 */
(function () {
  'use strict';
  var API = '/api/notification-rules';
  var S = { cat: null, mine: null, area: '', q: '', open: {}, preview: null };
  var root;

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function api(path, opts) {
    opts = opts || {};
    return window.Wren.api(API + path, opts).then(function (d) { return d; }, function (e) {
      // Wren.api rejects with the body on a non-2xx answer (a 422 still carries refused[]).
      if (e && (e.refused || e.saved)) return e;
      throw e;
    });
  }

  // ── toast with Undo ────────────────────────────────────────────────────────────
  var toastTimer;
  function toast(text, batch, bad) {
    var old = document.querySelector('.nc-toast'); if (old) old.remove();
    clearTimeout(toastTimer);
    var t = document.createElement('div');
    t.className = 'nc-toast' + (bad ? ' bad' : '');
    t.setAttribute('role', 'status');
    t.innerHTML = '<span>' + esc(text) + '</span>' + (batch ? '<button type="button">Undo</button>' : '');
    document.body.appendChild(t);
    if (batch) t.querySelector('button').onclick = function () {
      t.remove();
      api('/undo', { method: 'POST', body: { batch: batch } }).then(function (r) { toast('Undone' + (r.restored ? ': your earlier rules are back' : '')); return reload(); })
        .catch(function () { toast('Could not undo', null, true); });
    };
    toastTimer = setTimeout(function () { t.remove(); }, batch ? 12000 : 4000);
  }

  // ── what applies to one kind, worked out the same way the server does ──────────
  function ruleFor(scope, target) {
    return (S.mine.rules || []).find(function (r) { return r.scope === scope && r.target === (target || ''); });
  }
  function effective(t) {
    var r = ruleFor('type', t.key), from = 'its own rule';
    if (!r && S.area && S.area === areaOfKindForChip(t)) { r = ruleFor('area', S.area); from = 'the area rule'; }
    if (!r) { r = ruleFor('group', t.grp); from = 'the group rule'; }
    if (!r) { r = ruleFor('all', ''); from = 'your “everything else” rule'; }
    var d = r ? r.delivery : null;
    if (!d) { d = (t.default_channels || []).indexOf('push') >= 0 ? 'push' : 'inbox_only'; from = S.mine.has_rules ? 'its usual setting' : 'its usual setting (no rules yet)'; }
    if (t.locked === 'ring') return { d: 'ring', from: 'locked' };
    if (t.locked === 'list' && (d === 'off' || d.indexOf('digest_') === 0)) return { d: 'inbox_only', from: 'locked: can’t be off' };
    return { d: d, from: from, own: !!ruleFor('type', t.key) };
  }
  function areaOfKindForChip(t) {
    if (!S.area) return '';
    if (S.area === 'building') return t.area_kind === 'building' ? 'building' : '';
    if (S.area === 'office') return t.area_kind === 'office' ? 'office' : '';
    return t.area_kind === 'room' ? S.area : '';
  }
  function matchesArea(t) {
    if (!S.area) return true;
    return !!areaOfKindForChip(t);
  }

  var SHORT = { ring: 'Ring', push: 'Buzz', inbox_only: 'Quiet', digest_hourly: 'Hourly', digest_daily: 'Daily', off: 'Off' };
  function delLabel(k) { var d = (S.cat.deliveries || []).find(function (x) { return x.key === k; }); return d ? d.label : k; }
  function selectHtml(cur, opts) {
    opts = opts || {};
    var h = '<select ' + (opts.attrs || '') + (opts.disabled ? ' disabled' : '') + '>';
    if (opts.inherit) h += '<option value=""' + (cur ? '' : ' selected') + '>' + esc(opts.inherit) + '</option>';
    S.cat.deliveries.forEach(function (d) {
      if (opts.allow && opts.allow.indexOf(d.key) < 0) return;
      h += '<option value="' + d.key + '"' + (cur === d.key ? ' selected' : '') + '>' + esc(d.label) + '</option>';
    });
    return h + '</select>';
  }

  // ── saving ─────────────────────────────────────────────────────────────────────
  function save(rules, msg) {
    return api('/rules', { method: 'POST', body: { rules: rules } }).then(function (r) {
      if (r.refused && r.refused.length && !(r.saved && r.saved.length)) { toast(r.refused[0].reason, null, true); return reload(); }
      toast(msg || 'Saved', r.batch);
      return reload();
    }).catch(function (e) { toast((e && (e.message || e.error)) || 'Could not save', null, true); });
  }
  function removeRule(id, msg) {
    return api('/rules/' + id + '/remove', { method: 'POST', body: {} }).then(function (r) { toast(msg || 'Removed', r.batch); return reload(); })
      .catch(function () { toast('Could not remove', null, true); });
  }

  // ── render ─────────────────────────────────────────────────────────────────────
  function render() {
    var m = S.mine, c = S.cat;
    var devices = (m.push_devices || []).reduce(function (s, d) { return s + d.n; }, 0);
    var h = '';
    h += '<h1>' + (document.body.getAttribute('data-nc-title') || 'Notifications') + '</h1>';
    h += '<p class="muted">What buzzes your phone, what waits quietly in your list, and what comes as a summary. Calls, safeguarding concerns, fire and lockdown always get through. Nothing is ever removed from your list.</p>';

    // phone
    h += '<div class="card"><div class="row" style="justify-content:space-between"><div style="flex:1;min-width:220px"><h2 style="margin:0">This phone</h2>'
      + '<p class="muted" style="margin:4px 0 0">' + (devices ? devices + ' device' + (devices === 1 ? '' : 's') + ' can buzz for you.' : 'No device can buzz for you yet.')
      + ' Calls ring on their own line; nothing here can silence a ringing call.</p></div>'
      + '<button type="button" class="btn primary" data-act="push">Turn on notifications on this phone</button></div></div>';

    // presets
    h += '<div class="card"><h2>Start from</h2><div class="presets">';
    var notes = (m.rules || []).map(function (r) { return r.source === 'preset' ? r.note : null; });
    var current = notes.length && notes.every(function (n) { return n && n === notes[0]; }) ? String(notes[0]).replace(/^Preset: /, '') : '';
    c.presets.forEach(function (p) {
      var on = current === p.label;
      h += '<button type="button" class="preset' + (on ? ' on' : '') + '" aria-pressed="' + on + '" data-preset="' + p.key + '"><b>' + (on ? '✓ ' : '') + esc(p.label) + '</b><span>' + esc(p.blurb) + '</span></button>';
    });
    h += '</div><p class="muted" style="margin:8px 0 0">One tap replaces your rules with the preset’s. Undo puts them back.</p></div>';

    // words
    h += '<div class="card"><h2><label for="nc-words">Tell Wren (or Hermes) what you want</label></h2>'
      + '<textarea id="nc-words" placeholder="e.g. don’t tell me about sign-ins or observations, but ring me when a parent sends an urgent message"></textarea>'
      + '<div class="row" style="margin-top:8px"><button type="button" class="btn primary" data-act="words">Turn into rules</button><span class="muted" id="nc-words-state"></span></div>'
      + '<div id="nc-drafts"></div>'
      + '<p class="muted" style="margin:8px 0 0">Wren’s own model reads this, on our own computer. Nothing changes until you press Save. You can also say it to Hermes on Telegram; his rules show below as “added by Hermes”.</p></div>';

    // my rules
    h += '<div class="card"><h2>Your rules</h2>';
    if (!m.rules.length) h += '<p class="muted">No rules yet: your notifications behave as they always have.</p>';
    else {
      h += '<p class="muted">The most specific rule wins: one kind, then an area, then a group, then everything else.</p><ul class="rules">';
      var order = { type: 0, area: 1, group: 2, all: 3 };
      m.rules.slice().sort(function (a, b) { return order[a.scope] - order[b.scope]; }).forEach(function (r) {
        var src = r.source === 'hermes' ? '<span class="tag hermes">added by Hermes</span>' : r.source === 'words' ? '<span class="tag">from your words</span>' : r.source === 'preset' ? '<span class="tag">preset</span>' : '';
        h += '<li><span class="w">' + esc(r.words) + ' ' + src + '</span><button type="button" class="btn small" data-remove="' + r.id + '">Remove</button></li>';
      });
      h += '</ul>';
    }
    h += '</div>';

    // preview
    h += '<div class="card"><h2>Last 7 days</h2><div id="nc-preview"><p class="muted">Counting…</p></div></div>';

    // grouped list
    h += '<div class="card"><h2>Every notification, by group</h2>'
      + '<input type="search" id="nc-q" placeholder="Search, e.g. doorbell, sign in, invoice" value="' + esc(S.q) + '" aria-label="Search notifications">'
      + '<div class="chips" role="group" aria-label="Area">'
      + '<button type="button" class="chip" data-area="" aria-pressed="' + (!S.area) + '">All areas</button>';
    c.areas.forEach(function (a) { h += '<button type="button" class="chip" data-area="' + esc(a.key) + '" aria-pressed="' + (S.area === a.key) + '">' + esc(a.label) + '</button>'; });
    h += '</div>';
    if (S.area) {
      var ar = ruleFor('area', S.area), al = (c.areas.find(function (a) { return a.key === S.area; }) || {}).label;
      h += '<div class="areabar"><b>Anything about ' + esc(al) + ':</b>' + selectHtml(ar ? ar.delivery : '', { inherit: 'Follow the groups', attrs: 'data-area-rule="' + esc(S.area) + '" aria-label="Rule for ' + esc(al) + '"' })
        + '<span class="muted">A rule for one kind still beats this.</span></div>';
    }
    var q = S.q.trim().toLowerCase();
    c.groups.forEach(function (g) {
      var kinds = c.types.filter(function (t) { return t.grp === g.key && matchesArea(t) && (!q || (t.label + ' ' + t.description + ' ' + t.key).toLowerCase().indexOf(q) >= 0); });
      if (!kinds.length) return;
      var gr = ruleFor('group', g.key);
      var buzz = kinds.filter(function (t) { var e = effective(t); return e.d === 'ring' || e.d === 'push'; }).length;
      var open = q ? ' open' : (S.open[g.key] ? ' open' : '');
      var locked = g.key === 'alarms';
      h += '<details class="grp" data-g="' + g.key + '"' + open + '><summary><span><span class="t">' + esc(g.label) + '</span><span class="cnt">' + kinds.length + ' kind' + (kinds.length === 1 ? '' : 's') + ' · ' + buzz + ' buzz</span></span>'
        + '<span class="gctl">Whole group ' + (locked ? '<span class="tag lock">always rings</span>'
          : selectHtml(gr ? gr.delivery : '', { inherit: ruleFor('all', '') ? 'Follow “everything else”' : 'Usual settings', attrs: 'data-group-rule="' + g.key + '" aria-label="Rule for ' + esc(g.label) + '"' })) + '</span></summary><div class="items">';
      kinds.forEach(function (t) {
        var e = effective(t), r = ruleFor('type', t.key);
        var tags = (t.importance === 'urgent' ? '<span class="tag urgent">urgent</span>' : '') + (t.locked !== 'no' ? '<span class="tag lock" title="' + esc(t.locked_why || '') + '">🔒 ' + (t.locked === 'ring' ? 'always rings' : 'can’t be off') + '</span>' : '');
        var allow = t.locked === 'list' ? ['ring', 'push', 'inbox_only'] : null;
        h += '<div class="item"><div class="l"><b>' + esc(t.label) + tags + '</b>' + (t.description ? '<small>' + esc(t.description) + '</small>' : '')
          + '<span class="from">' + esc(delLabel(e.d)) + ' — ' + esc(e.from) + '</span></div>'
          + (t.locked === 'ring' ? '<select disabled aria-label="' + esc(t.label) + '"><option>Ring (locked)</option></select>'
            : selectHtml(r ? r.delivery : '', { inherit: 'Group: ' + SHORT[effectiveWithout(t)], allow: allow, attrs: 'data-type-rule="' + t.key + '" aria-label="' + esc(t.label) + '"' }))
          + '</div>';
      });
      h += '</div></details>';
    });
    var older = document.body.getAttribute('data-nc-older');
    h += '<p class="muted" style="margin-top:8px">Where you have no rules at all, ' + (older ? '<a href="' + esc(older) + '">your older settings (profiles and channels)</a>' : 'your older settings') + ' still apply.</p></div>';

    root.innerHTML = '<div class="nc">' + h + '</div>';
    renderPreview();
  }
  function effectiveWithout(t) {
    var keep = S.mine.rules; S.mine.rules = keep.filter(function (r) { return !(r.scope === 'type' && r.target === t.key); });
    var e = effective(t); S.mine.rules = keep; return e.d;
  }
  function renderPreview() {
    var el = root.querySelector('#nc-preview'); if (!el) return;
    if (!S.preview) { el.innerHTML = '<p class="muted">Counting…</p>'; return; }
    var p = S.preview;
    var h = '<p><b>' + p.totals.after + '</b> buzz' + (p.totals.after === 1 ? '' : 'es') + ' under your rules, against <b>' + p.totals.before + '</b> with the usual settings, from ' + p.totals.total + ' notifications'
      + (p.totals.summaries ? ', plus ' + p.totals.summaries + ' summar' + (p.totals.summaries === 1 ? 'y' : 'ies') : '') + '.</p>';
    h += '<div class="tablewrap"><table><thead><tr><th>Group</th><th class="n">All</th><th class="n" title="Buzzed with the usual settings">Buzzed before</th><th class="n" title="Buzz under your rules">Now</th><th class="n">Summary</th><th class="n">Quiet</th></tr></thead><tbody>';
    p.groups.filter(function (g) { return g.total; }).forEach(function (g) {
      h += '<tr><td>' + esc(g.label) + '</td><td class="n">' + g.total + '</td><td class="n">' + g.before + '</td><td class="n">' + g.after + '</td><td class="n">' + g.summarised + '</td><td class="n">' + (g.quiet + g.off) + '</td></tr>';
    });
    h += '</tbody></table></div><p class="muted" style="margin:6px 0 0">' + esc(p.note) + '</p>';
    el.innerHTML = h;
  }

  // ── words ──────────────────────────────────────────────────────────────────────
  var lastDrafts = null;
  function renderDrafts(r) {
    var el = root.querySelector('#nc-drafts');
    lastDrafts = r;
    if (!r) { el.innerHTML = ''; return; }
    var h = '<div class="drafts">';
    if (r.drafts.length) {
      h += '<h2>I’ll do this:</h2>';
      r.drafts.forEach(function (d, i) { h += '<label><input type="checkbox" checked data-draft="' + i + '"><span>' + esc(d.words) + '</span></label>'; });
    }
    (r.refused || []).forEach(function (x) { h += '<div class="refused">Can’t do: ' + esc(x.reason) + '</div>'; });
    (r.caveats || []).forEach(function (x) { h += '<p class="caveat">' + esc(x) + '</p>'; });
    h += '<div class="row" style="margin-top:8px">' + (r.drafts.length ? '<button type="button" class="btn primary" data-act="save-drafts">Save</button>' : '')
      + '<button type="button" class="btn" data-act="clear-drafts">' + (r.drafts.length ? 'Cancel' : 'Close') + '</button></div></div>';
    el.innerHTML = h;
  }

  // ── events ─────────────────────────────────────────────────────────────────────
  function wire() {
    root.addEventListener('click', function (e) {
      var b = e.target.closest('button'); if (!b || !root.contains(b)) return;
      if (b.dataset.preset) {
        var label = b.querySelector('b').textContent;
        api('/preset', { method: 'POST', body: { name: b.dataset.preset } }).then(function (r) { toast('“' + label + '” is on', r.batch); return reload(); })
          .catch(function () { toast('Could not apply the preset', null, true); });
      } else if (b.dataset.remove) {
        removeRule(Number(b.dataset.remove), 'Rule removed');
      } else if (b.dataset.area != null) {
        S.area = b.dataset.area; render();
      } else if (b.dataset.act === 'push') {
        if (window.Wren && Wren.enablePush) { Promise.resolve(Wren.enablePush()).then(function () { setTimeout(reload, 1500); }); }
        else toast('This page can’t ask for notifications. Open Wren from your home screen and try again.', null, true);
      } else if (b.dataset.act === 'words') {
        var text = root.querySelector('#nc-words').value.trim();
        if (!text) { root.querySelector('#nc-words').focus(); return; }
        var st = root.querySelector('#nc-words-state'); st.textContent = 'Reading… (can take up to half a minute)'; b.disabled = true;
        api('/from-words', { method: 'POST', body: { text: text } }).then(function (r) { st.textContent = ''; renderDrafts(r); })
          .catch(function () { st.textContent = 'Wren could not read that just now. Try again, or set it in the list below.'; })
          .then(function () { b.disabled = false; });
      } else if (b.dataset.act === 'save-drafts' && lastDrafts) {
        var picked = [].slice.call(root.querySelectorAll('[data-draft]')).filter(function (x) { return x.checked; }).map(function (x) { return lastDrafts.drafts[Number(x.dataset.draft)].rule; });
        if (!picked.length) { renderDrafts(null); return; }
        api('/rules', { method: 'POST', body: { rules: picked, source: 'words' } }).then(function (r) {
          renderDrafts(null); root.querySelector('#nc-words').value = '';
          toast('Saved ' + r.saved.length + ' rule' + (r.saved.length === 1 ? '' : 's'), r.batch); return reload();
        }).catch(function () { toast('Could not save', null, true); });
      } else if (b.dataset.act === 'clear-drafts') renderDrafts(null);
    });
    root.addEventListener('change', function (e) {
      var s = e.target; if (s.tagName !== 'SELECT') return;
      var v = s.value;
      var scope = s.dataset.typeRule ? 'type' : s.dataset.groupRule ? 'group' : s.dataset.areaRule ? 'area' : null;
      if (!scope) return;
      var target = s.dataset.typeRule || s.dataset.groupRule || s.dataset.areaRule;
      var cur = ruleFor(scope, target);
      if (!v) { if (cur) removeRule(cur.id, 'Back to following the ' + (scope === 'type' ? 'group' : 'groups')); return; }
      save([{ scope: scope, target: target, delivery: v }], 'Saved: ' + delLabel(v));
    });
    root.addEventListener('toggle', function (e) { var d = e.target; if (d.classList && d.classList.contains('grp')) S.open[d.dataset.g] = d.open; }, true);
    root.addEventListener('input', function (e) {
      if (e.target.id !== 'nc-q') return;
      S.q = e.target.value; clearTimeout(wire._t);
      wire._t = setTimeout(function () { var pos = e.target.selectionStart; render(); var q = root.querySelector('#nc-q'); q.focus(); try { q.setSelectionRange(pos, pos); } catch (_) {} }, 250);
    });
  }

  function reload() {
    return Promise.all([api('/mine'), api('/preview')]).then(function (r) {
      S.mine = r[0]; S.preview = r[1];
      var words = root.querySelector('#nc-words'), keep = words ? words.value : '';
      render();
      if (keep) root.querySelector('#nc-words').value = keep;
      if (lastDrafts) renderDrafts(lastDrafts);
    });
  }

  window.WrenNotifyCentre = {
    mount: function (el) {
      root = el; wire();
      root.innerHTML = '<div class="nc"><p class="muted">Loading…</p></div>';
      return api('/catalogue').then(function (c) { S.cat = c; return reload(); })
        .catch(function (e) { root.innerHTML = '<div class="nc"><div class="card"><p>Notifications could not load' + (e && e.error === 'not_installed' ? ': the notification rules are not installed on this server yet.' : '.') + '</p></div></div>'; });
    },
  };
})();
