/* wren-pattern-watch.js — b671 (28 Nov 2026). The Pattern watch section on Today and the Cockpit.
 *
 *   WrenPatternWatch.mount(element, { compact: false })
 *
 * Reads GET /api/pattern-watch. Each finding is one sentence worked out from the records, a suggested action, a link
 * to the record, and buttons: Make it a task (one click, one ladn.tasks row), Seen, I'm on it, Dismiss (asks why; away
 * for 60 days unless it gets worse). Nothing on
 * this section sends anything to anybody. If the API is not there (a deploy without b671) the section stays empty.
 */
(function () {
  'use strict';
  if (window.WrenPatternWatch) return;
  var CSS = '/css/wren-pattern-watch.css?v=ins1224';
  if (!document.querySelector('link[href^="/css/wren-pattern-watch.css"]')) {
    var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = CSS; document.head.appendChild(l);
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
  function shortDate(v) { if (!v) return ''; var d = new Date(v); return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); }
  function api(path, opts) { return window.Wren.api(path, opts); }
  function toast(msg, kind) { if (window.Wren && window.Wren.toast) window.Wren.toast(msg, kind || 'success', 2600); }
  var ORDER = ['staff', 'children', 'money', 'premises', 'operations'];
  var STATE = { 'new': 'New', seen: 'Seen', acting: 'Being dealt with', dismissed: 'Dismissed', resolved: 'Gone' };
  var PER_CATEGORY = 5;

  function mount(el, opts) {
    opts = opts || {};
    var state = { show: 'open', data: null, more: {} };
    el.classList.add('pw-host');

    function chips(counts) {
      return ORDER.filter(function (k) { return counts[k] && counts[k].open; }).map(function (k) {
        var c = counts[k];
        return '<span class="pw-chip' + (c['new'] ? ' has-new' : '') + '">' + c.open + ' ' + esc((state.data.categories[k] || k).toLowerCase()) + '</span>';
      }).join('');
    }
    function card(f, manage) {
      var since = f.first_seen ? 'first seen ' + shortDate(f.first_seen) : '';
      var back = f.reopened_reason === 'worse' ? ' · back because it got worse' : f.reopened_reason === 'sixty_days' ? ' · back after 60 days' : f.reopened_reason === 'came_back' ? ' · it has come back' : '';
      var h = '<article class="pw-card" data-id="' + f.id + '" data-kind="' + esc(f.kind) + '" data-status="' + esc(f.status) + '">'
        + '<div class="pw-top"><span class="pw-kind">' + esc(f.title) + '</span><span class="pw-state is-' + esc(f.status) + '">' + esc(STATE[f.status] || f.status) + '</span>'
        + '<span class="pw-since">' + esc(since + (f.status === 'new' ? back : '')) + '</span></div>'
        + '<p class="pw-text">' + esc(f.text) + '</p>'
        + (f.rests_on ? '<p class="pw-dates"><strong>Rests on:</strong> ' + esc(f.rests_on) + '.</p>' : '');
      if (f.status === 'dismissed') {
        h += '<p class="pw-action"><strong>Dismissed:</strong> ' + esc(f.dismiss_reason || '') + (f.suppressed_until ? ' · away until ' + esc(shortDate(f.suppressed_until + 'T12:00:00')) + ' unless it gets worse' : '') + '</p>';
      } else if (f.action) {
        h += '<p class="pw-action"><strong>Suggested:</strong> ' + esc(f.action) + '</p>' + (f.ask ? '<p class="pw-ask"><strong>You could ask:</strong> ' + esc(f.ask) + '</p>' : '');
      }
      // 24 Dec 2026: what else it might be is part of the finding, not an extra; the rule itself is one tap away
      if (f.status !== 'dismissed' && f.innocent && f.innocent.length) h += '<p class="pw-other"><strong>It could simply be:</strong> ' + esc(f.innocent.map(function (x) { return x.replace(/\.$/, ''); }).join('. ')) + '.</p>';
      if (f.because) h += '<details class="pw-why"><summary>Why Wren looks at this</summary><p>' + esc(f.because) + '</p><p><strong>The line:</strong> ' + esc(f.line || '') + '</p></details>';
      if (f.safeguarding) h += '<p class="pw-lock">🔒 Only the safeguarding leads can see this one.</p>';
      h += '<div class="pw-actions">';
      if (f.link) h += '<a class="pw-btn" href="' + esc(f.link) + '">Open the record</a>';
      if (manage && f.status !== 'resolved') {
        if (f.status === 'dismissed') h += '<button type="button" class="pw-btn" data-act="new">Bring it back</button>';
        else {
          if (!f.safeguarding) h += f.task_id ? '<button type="button" class="pw-btn" data-act="open-task" data-task="' + f.task_id + '">Open its task</button>'
            : '<button type="button" class="pw-btn primary" data-act="task">Make it a task</button>';
          if (f.status === 'new') h += '<button type="button" class="pw-btn" data-act="seen">Seen</button>';
          if (f.status !== 'acting') h += '<button type="button" class="pw-btn" data-act="acting">I\'m on it</button>';
          h += '<button type="button" class="pw-btn" data-act="dismiss-open">Dismiss…</button>';
        }
      }
      h += '</div>';
      if (manage) {
        h += '<form class="pw-dismiss" hidden><label for="pw-why-' + f.id + '">Why is this one not worth acting on?</label>'
          + '<input id="pw-why-' + f.id + '" type="text" maxlength="300" autocomplete="off" placeholder="For example: already known, a one-off, being handled elsewhere">'
          + '<div class="pw-actions"><button type="submit" class="pw-btn primary">Dismiss for ' + (state.data.suppress_days || 60) + ' days</button>'
          + '<button type="button" class="pw-btn" data-act="dismiss-cancel">Cancel</button></div>'
          + '<p class="pw-hint">It stays away for ' + (state.data.suppress_days || 60) + ' days, and comes back sooner only if it gets worse.</p></form>';
      }
      return h + '</article>';
    }
    function render() {
      var d = state.data;
      if (!d || d.available === false) { el.innerHTML = ''; el.hidden = true; return; }
      var manage = !!d.can_manage, list = d.findings || [];
      if (!manage && !list.length) { el.innerHTML = ''; el.hidden = true; return; }
      el.hidden = false;
      var counts = d.counts || {};
      var total = ORDER.reduce(function (a, k) { return a + (counts[k] ? counts[k].open : 0); }, 0);
      var looked = d.last_run ? 'Last looked ' + shortDate(d.last_run.ran_at) + '.' : (manage ? 'Wren has not looked yet.' : '');
      var h = '<div class="pw-head"><h2 class="pw-title">🔎 Pattern watch</h2>' + (state.show === 'open' ? chips(counts) : '')
        + (manage ? '<button type="button" class="pw-btn pw-run" data-act="run">Look now</button>' : '') + '</div>'
        + '<p class="pw-sub">Things worth a look that nobody would spot from one screen. Worked out from the records, not guessed. ' + esc(looked) + '</p>';
      if (manage && d.enabled === false) {
        h += '<div class="pw-off"><span>The nightly look and Friday\'s message to the owner are switched off.</span>'
          + '<button type="button" class="pw-btn" data-act="enable">Switch on</button></div>';
      }
      if (manage && d.no_dsl) h += '<div class="pw-off"><span>' + esc(d.no_dsl) + '</span></div>';
      if (state.show !== 'open') h += '<p class="pw-back"><button type="button" class="pw-link" data-show="open">← Back to what is open</button> · showing ' + esc(state.show) + '</p>';
      if (!list.length) {
        h += '<div class="pw-empty">' + (state.show === 'open' ? (d.last_run ? 'Nothing to look at. Wren looks again each night.' : 'Nothing yet. Press “Look now” for a first look.') : 'Nothing here.') + '</div>';
      }
      ORDER.forEach(function (k) {
        var mine = list.filter(function (f) { return f.category === k; });
        if (!mine.length) return;
        var all = state.more[k] || mine.length <= PER_CATEGORY;
        h += '<div class="pw-cat" data-category="' + k + '"><h3>' + esc(d.categories[k] || k) + ' · ' + mine.length + '</h3>'
          + (all ? mine : mine.slice(0, PER_CATEGORY)).map(function (f) { return card(f, f.safeguarding ? !!d.safeguarding_lead : manage); }).join('')
          + (all ? '' : '<button type="button" class="pw-link" data-more="' + k + '">Show ' + (mine.length - PER_CATEGORY) + ' more</button>') + '</div>';
      });
      if (manage && state.show === 'open') {
        h += '<p class="pw-foot">' + (d.dismissed ? '<button type="button" class="pw-link" data-show="dismissed">Dismissed (' + d.dismissed + ')</button> · ' : '')
          + '<button type="button" class="pw-link" data-act="digest">What Friday\'s message would say</button></p><p class="pw-digest" hidden></p>';
      }
      if (opts.compact) {
        var open = el.querySelector('details.pw-compact') ? el.querySelector('details.pw-compact').open : false;
        el.innerHTML = '<details class="pw-compact"' + (open ? ' open' : '') + '><summary>🔎 Pattern watch: '
          + (total ? ORDER.filter(function (k) { return counts[k] && counts[k].open; }).map(function (k) { return counts[k].open + ' ' + esc((d.categories[k] || k).toLowerCase()); }).join(' · ') : 'nothing to look at')
          + '</summary><div class="pw" id="pattern-watch">' + h + '</div></details>';
      } else {
        el.innerHTML = '<section class="pw" id="pattern-watch" aria-label="Pattern watch">' + h + '</section>';
      }
    }
    function load() {
      return api('/api/pattern-watch?show=' + encodeURIComponent(state.show)).then(function (d) { state.data = d; render(); })
        .catch(function () { state.data = null; render(); });
    }
    function post(path, body) { return api(path, { method: 'POST', body: JSON.stringify(body || {}) }); }
    function failed(e) { toast((e && e.error) || 'That did not save', 'error'); }

    el.addEventListener('click', function (e) {
      var t = e.target.closest('[data-act],[data-show],[data-more]');
      if (!t || !el.contains(t)) return;
      if (t.dataset.more) { state.more[t.dataset.more] = true; render(); return; }
      if (t.dataset.show) { state.show = t.dataset.show; load(); return; }
      var cardEl = t.closest('.pw-card'), id = cardEl ? cardEl.dataset.id : null, act = t.dataset.act;
      if (act === 'dismiss-open') { var f = cardEl.querySelector('.pw-dismiss'); f.hidden = false; f.querySelector('input').focus(); return; }
      if (act === 'dismiss-cancel') { cardEl.querySelector('.pw-dismiss').hidden = true; return; }
      if (act === 'run') {
        t.disabled = true; t.textContent = 'Looking…';
        post('/api/pattern-watch/run').then(function (r) {
          toast(r.counts.created ? r.counts.created + ' new to look at' : 'Looked: nothing new'); return load();
        }).catch(function (x) { t.disabled = false; t.textContent = 'Look now'; failed(x); });
        return;
      }
      if (act === 'enable') { post('/api/pattern-watch/enabled', { on: true }).then(function () { toast('Switched on'); return load(); }).catch(failed); return; }
      if (act === 'digest') {
        api('/api/pattern-watch/digest').then(function (r) { var p = el.querySelector('.pw-digest'); p.textContent = r.text + ' (' + r.sends + ')'; p.hidden = false; }).catch(failed);
        return;
      }
      if (id && act === 'task') {
        t.disabled = true; t.textContent = 'Making…';
        post('/api/pattern-watch/' + id + '/task').then(function (r) { toast(r.created ? 'Task made: it is on your list' : 'It already has a task'); return load(); })
          .catch(function (x) { t.disabled = false; t.textContent = 'Make it a task'; failed(x); });
        return;
      }
      if (act === 'open-task') {
        var taskId = Number(t.dataset.task);
        var show = function () { window.WrenTaskDetail.open(taskId, { onChange: load }); };
        if (window.WrenTaskDetail) return show();
        var sc = document.createElement('script'); sc.src = '/js/wren-task-detail.js?v=b501'; sc.onload = show;
        sc.onerror = function () { location.href = '/tasks.html'; };
        document.head.appendChild(sc);
        return;
      }
      if (id && (act === 'seen' || act === 'acting' || act === 'new')) {
        t.disabled = true;
        post('/api/pattern-watch/' + id + '/status', { status: act }).then(function () { return load(); }).catch(function (x) { t.disabled = false; failed(x); });
      }
    });
    el.addEventListener('submit', function (e) {
      var form = e.target.closest('.pw-dismiss');
      if (!form) return;
      e.preventDefault();
      var cardEl = form.closest('.pw-card'), input = form.querySelector('input'), why = input.value.trim();
      if (why.length < 3) { input.focus(); toast('Say why, in a few words', 'error'); return; }
      post('/api/pattern-watch/' + cardEl.dataset.id + '/dismiss', { reason: why })
        .then(function () { toast('Dismissed for ' + ((state.data && state.data.suppress_days) || 60) + ' days'); return load(); }).catch(failed);
    });

    var handle = { load: load, element: el };
    el.__patternWatch = handle;
    load();
    return handle;
  }

  window.WrenPatternWatch = { mount: mount };
})();
