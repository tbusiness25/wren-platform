;(function () {
  'use strict';
  if (window.WrenScreening) return;

  var API       = '/api/phone';
  var POLL_MS   = 2000;
  var CSS_HREF  = '/css/wren-screening.css?v=b556';

  var state = {
    on: false,            // this person is on the screening list
    card: null,           // the live DOM node
    screen: null,         // the screen it is showing
    sse: null,
    streamOk: false,
    poll: null,
    tick: null,
    deciding: false,
    mine: null,           // a screen id THIS browser decided — see screen_close
    audio: null,
    seen: {},             // id -> true, so a closed card is not reopened by the poll
  };

  // ── Plumbing ─────────────────────────────────────────────────────────────

  function token() {
    try { return sessionStorage.getItem('wrenToken') || localStorage.getItem('wrenToken'); }
    catch (e) { return null; }
  }
  function deviceId() {
    try { return localStorage.getItem('wrenDevice') || ''; } catch (e) { return ''; }
  }
  function headers() {
    var h = { Authorization: 'Bearer ' + token(), 'Content-Type': 'application/json' };
    var d = deviceId();
    if (d) h['X-Wren-Device'] = d;
    return h;
  }
  function api(path, opts) {
    opts = opts || {};
    return fetch(path, {
      method: opts.method || 'GET',
      headers: headers(),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store',
    }).then(function (r) {
      return r.text().then(function (t) {
        var d = null;
        try { d = t ? JSON.parse(t) : null; } catch (e) { d = null; }
        if (!r.ok) {
          // Wren.api rejects with the body, so e.message is undefined — keep the
          // same habit here and read the fields, not .message.
          var err = d || {}; err.__status = r.status; throw err;
        }
        return d;
      });
    });
  }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function loadCss() {
    if (document.getElementById('wren-screening-css')) return;
    var l = document.createElement('link');
    l.id = 'wren-screening-css';
    l.rel = 'stylesheet';
    l.href = CSS_HREF;
    document.head.appendChild(l);
  }
  function prettyNumber(n) {
    if (!n) return 'Number withheld';
    var m = /^\+44(\d+)$/.exec(String(n));
    if (!m) return String(n);
    var d = m[1];
    if (/^7\d{9}$/.test(d)) return '0' + d.slice(0, 4) + ' ' + d.slice(4, 7) + ' ' + d.slice(7);
    if (/^20\d{8}$/.test(d)) return '020 ' + d.slice(2, 6) + ' ' + d.slice(6);
    return '0' + d;
  }

  /* A short double chirp, not a ring tone. Chrome will not play audio before the
     page has been interacted with (developer.chrome.com/blog/autoplay), so this
     is allowed to fail silently — the card is the signal, the sound is the
     nudge, and the web push covers the closed app. */
  function chirp() {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!state.audio) state.audio = new Ctx();
      var ctx = state.audio;
      if (ctx.state !== 'running' && ctx.resume) ctx.resume();   // an iPad also says 'interrupted'
      [0, 0.22].forEach(function (offset) {
        var o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'sine';
        o.frequency.value = 880;
        g.gain.value = 0;
        o.connect(g); g.connect(ctx.destination);
        var t0 = ctx.currentTime + offset;
        g.gain.setValueAtTime(0, t0);
        g.gain.linearRampToValueAtTime(0.16, t0 + 0.02);
        g.gain.linearRampToValueAtTime(0, t0 + 0.17);
        o.start(t0); o.stop(t0 + 0.2);
      });
    } catch (e) { /* no sound is survivable; a wrong card is not */ }
  }

  // ── The card ─────────────────────────────────────────────────────────────

  function close(reason, note) {
    if (state.tick) { clearInterval(state.tick); state.tick = null; }
    if (state.card) {
      if (note) {
        // Leave the outcome on screen for a beat so a decision is not silent.
        var msg = state.card.querySelector('.wsc-msg');
        if (msg) { msg.textContent = note; msg.dataset.tone = 'ok'; }
        var actions = state.card.querySelector('.wsc-actions');
        if (actions) actions.remove();
        var cb = state.card.querySelector('.wsc-cb-row');
        if (cb) cb.remove();
        var node = state.card;
        setTimeout(function () { if (node && node.parentNode) node.remove(); }, 3200);
      } else {
        state.card.remove();
      }
    }
    state.card = null;
    state.screen = null;
    state.deciding = false;
    state.mine = null;
  }

  function render(s) {
    if (!s || !s.id) return;
    if (state.screen && state.screen.id === s.id) { paintTranscript(s.transcript); return; }
    if (state.seen[s.id]) return;              // already decided on this one
    close();
    state.screen = s;
    state.seen[s.id] = true;
    loadCss();

    var card = el('div', 'wsc-card');
    card.id = 'wren-screening-card';
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-live', 'assertive');
    card.setAttribute('aria-label', 'James has a call for you');
    card.dataset.urgency = s.urgency || 'normal';

    var inner = el('div', 'wsc-inner');

    var kicker = el('div', 'wsc-kicker');
    kicker.appendChild(el('span', 'wsc-dot'));
    kicker.appendChild(el('span', null, '📞 James has a call for you'));
    if (s.urgency === 'urgent') kicker.appendChild(el('span', 'wsc-tag', 'Urgent'));
    var count = el('span', 'wsc-count', '');
    kicker.appendChild(count);
    inner.appendChild(kicker);

    var who = el('div', 'wsc-who', s.caller_name || prettyNumber(s.caller_number));
    inner.appendChild(who);
    var sub = el('div', 'wsc-sub', s.caller_name ? prettyNumber(s.caller_number) : '');
    inner.appendChild(sub);

    if (s.reason) inner.appendChild(el('div', 'wsc-reason', s.reason));
    if (s.wanted_person) inner.appendChild(el('div', 'wsc-for', 'They asked for: ' + s.wanted_person));

    var tx = el('div', 'wsc-tx');
    tx.setAttribute('aria-label', 'Live transcript');
    inner.appendChild(tx);

    var actions = el('div', 'wsc-actions');
    var bAnswer = el('button', 'wsc-btn wsc-btn-answer', 'Answer');
    var bLater  = el('button', 'wsc-btn wsc-btn-later', 'Not now — James takes a message');
    var bCb     = el('button', 'wsc-btn wsc-btn-cb', 'I’ll call back in…');
    [bAnswer, bLater, bCb].forEach(function (b) { b.type = 'button'; actions.appendChild(b); });
    inner.appendChild(actions);

    var cbRow = el('div', 'wsc-cb-row');
    cbRow.hidden = true;
    [5, 10, 15, 30, 60].forEach(function (m) {
      var b = el('button', 'wsc-btn', m + ' min');
      b.type = 'button';
      b.addEventListener('click', function () { decide('callback', m); });
      cbRow.appendChild(b);
    });
    inner.appendChild(cbRow);

    inner.appendChild(el('div', 'wsc-msg', ''));

    var bar = el('div', 'wsc-bar');
    bar.appendChild(document.createElement('i'));
    inner.appendChild(bar);

    card.appendChild(inner);
    document.body.insertBefore(card, document.body.firstChild);
    state.card = card;

    bAnswer.addEventListener('click', function () { decide('answer'); });
    bLater.addEventListener('click',  function () { decide('message'); });
    bCb.addEventListener('click',     function () { cbRow.hidden = !cbRow.hidden; });

    paintTranscript(s.transcript);
    chirp();
    countdown(s);

    /* Who is this, really? Asked ONLY through /api/phone/caller-lookup, which
       proxies the contacts route with this person's own token — so a reader who
       may not see the family record keeps seeing the bare number, and a 403
       there is the right answer rather than an error. On Seed that proxy is
       refused by the portal gate and this quietly does nothing, which is the
       correct degradation. */
    if (s.caller_number) {
      api(API + '/caller-lookup?number=' + encodeURIComponent(s.caller_number))
        .then(function (d) {
          if (!state.screen || state.screen.id !== s.id) return;
          if (d && d.match && d.match.name) {
            // James's own "who are you" answer is what the caller SAID; a Wren
            // contact match is who Wren thinks they are. Show both, James's first.
            sub.textContent = prettyNumber(s.caller_number) +
              (s.caller_name && d.match.name !== s.caller_name ? ' · Wren has this number as ' + d.match.name : '');
            if (!s.caller_name) who.textContent = d.match.name;
          }
        }).catch(function () { /* the number is already on screen */ });
    }
  }

  function paintTranscript(lines) {
    if (!state.card) return;
    var tx = state.card.querySelector('.wsc-tx');
    if (!tx) return;
    tx.textContent = '';
    if (!lines || !lines.length) {
      tx.appendChild(el('div', 'wsc-tx-empty', 'Listening… what James and the caller say will appear here.'));
      return;
    }
    lines.forEach(function (l) {
      var row = el('div', 'wsc-tx-line');
      row.dataset.role = l.role === 'caller' ? 'caller' : 'james';
      row.appendChild(el('span', 'wsc-tx-who', l.role === 'caller' ? 'Caller' : 'James'));
      row.appendChild(el('span', 'wsc-tx-text', l.text || ''));
      tx.appendChild(row);
    });
    tx.scrollTop = tx.scrollHeight;
  }

  function appendTranscript(d) {
    if (!state.screen || !state.card || state.screen.id !== d.id) return;
    var have = state.screen.transcript || [];
    state.screen.transcript = d.prepend ? (d.lines || []).concat(have) : have.concat(d.lines || []);
    paintTranscript(state.screen.transcript);
  }

  /* How long James will hold. The bar is the honest version of "decide now":
     when it runs out the tool call has already returned 'message' and the
     buttons stop meaning anything, so they are disabled rather than left
     looking live. */
  function countdown(s) {
    if (state.tick) clearInterval(state.tick);
    var ends = s.expires_at ? new Date(s.expires_at).getTime()
                            : Date.now() + (s.decision_window_ms || 25000);
    var total = Math.max(1000, ends - new Date(s.created_at || Date.now()).getTime());
    state.tick = setInterval(function () {
      if (!state.card) { clearInterval(state.tick); state.tick = null; return; }
      var left = ends - Date.now();
      var bar = state.card.querySelector('.wsc-bar > i');
      var count = state.card.querySelector('.wsc-count');
      if (bar) bar.style.transform = 'scaleX(' + Math.max(0, Math.min(1, left / total)) + ')';
      if (count) count.textContent = left > 0 ? Math.ceil(left / 1000) + 's to decide' : 'James has taken a message';
      if (left <= 0) {
        clearInterval(state.tick); state.tick = null;
        Array.prototype.forEach.call(state.card.querySelectorAll('button'), function (b) { b.disabled = true; });
        var msg = state.card.querySelector('.wsc-msg');
        if (msg) { msg.textContent = 'Too late — James is taking a message. It will be in your messages.'; msg.dataset.tone = ''; }
        var node = state.card;
        setTimeout(function () { if (node === state.card) close(); }, 4000);
      }
    }, 250);
  }

  function decide(decision, minutes) {
    if (!state.screen || state.deciding) return;
    state.deciding = true;
    // The server broadcasts screen_close to EVERYBODY the screen was ringing,
    // and that includes whoever just pressed the button — so without this the
    // decider's own card said "a colleague took that one." about their own
    // press, because the SSE event wins the race against the HTTP response.
    // The response path owns the message for the screen this browser decided.
    state.mine = state.screen.id;
    var card = state.card;
    if (card) Array.prototype.forEach.call(card.querySelectorAll('button'), function (b) { b.disabled = true; });
    var msg = card && card.querySelector('.wsc-msg');
    if (msg) { msg.dataset.tone = ''; msg.textContent = 'Telling James…'; }

    api(API + '/screens/' + state.screen.id + '/decide', {
      method: 'POST', body: { decision: decision, minutes: minutes },
    }).then(function (d) {
      if (decision === 'answer') {
        close('answer', d.reached_james
          ? 'Putting them through to ' + prettyNumber(d.destination) + ' now.'
          : 'Too late — James had already taken a message.');
      } else if (decision === 'callback') {
        close('callback', d.reached_james
          ? 'James will say you’ll call back in ' + (d.callback_minutes || minutes) + ' minutes.'
          : 'Too late — James had already taken a message.');
      } else {
        close('message', 'James is taking a message.');
      }
    }).catch(function (e) {
      state.deciding = false;
      if (e && e.__status === 409) {
        close('taken', 'A colleague took that one.');
        return;
      }
      if (card) Array.prototype.forEach.call(card.querySelectorAll('button'), function (b) { b.disabled = false; });
      if (msg) {
        msg.dataset.tone = 'bad';
        msg.textContent = (e && e.error === 'no_destination')
          ? 'There is no mobile number on your staff record, so there is nowhere to put the call through to. Add one on the Phone page.'
          : 'Could not reach James. Try again, or let it time out and he will take a message.';
      }
    });
  }

  // ── Channels ─────────────────────────────────────────────────────────────

  function openStream() {
    if (state.sse || !window.EventSource) return;
    var t = token();
    if (!t) return;
    // EventSource cannot set headers — hence ?token=, which /screens/stream
    // accepts for that one path only (src/routes/phone.js _SSE_PATHS).
    // bughunt-1124: EventSource can't send X-Wren-Device either, so on an enrolled
    // Nest tablet (device_enforce_ey=on) the gate 403'd the stream; send ?dev= too
    // (same fix wren-phone.js got in weeklybugs-20261106).
    var es = new EventSource(API + '/screens/stream?token=' + encodeURIComponent(t)
      + (deviceId() ? '&dev=' + encodeURIComponent(deviceId()) : ''));
    state.sse = es;

    es.addEventListener('hello', function () {
      state.streamOk = true;
      if (state.poll) { clearInterval(state.poll); state.poll = null; }
    });
    es.addEventListener('screen_open', function (ev) {
      try { render(JSON.parse(ev.data)); } catch (e) {}
    });
    es.addEventListener('screen_transcript', function (ev) {
      try { appendTranscript(JSON.parse(ev.data)); } catch (e) {}
    });
    es.addEventListener('screen_close', function (ev) {
      var d = {};
      try { d = JSON.parse(ev.data); } catch (e) {}
      if (!state.screen || state.screen.id !== d.id) return;
      if (state.mine === d.id) return;             // our own press; decide() will say what happened
      if (d.reason === 'answer' || d.reason === 'message' || d.reason === 'callback') {
        close(d.reason, 'A colleague took that one.');
      } else if (d.reason === 'transferred') {
        close(d.reason, 'That call has been put through.');
      } else {
        close(d.reason);
      }
    });
    es.onerror = function () {
      // EventSource reconnects on its own. Start the poll meanwhile so a
      // screen is not missed while it is down.
      state.streamOk = false;
      startPoll();
    };
  }

  function startPoll() {
    if (state.poll) return;
    state.poll = setInterval(function () {
      if (state.streamOk) { clearInterval(state.poll); state.poll = null; return; }
      if (!token()) return;
      api(API + '/screens').then(function (d) {
        var list = (d && d.screens) || [];
        if (!list.length) return;
        var s = list[0];
        if (state.screen && state.screen.id === s.id) {
          state.screen.transcript = s.transcript;
          paintTranscript(s.transcript);
        } else {
          render(s);
        }
      }).catch(function () { /* next tick */ });
    }, POLL_MS);
  }

  // ── Boot ─────────────────────────────────────────────────────────────────

  /* Nest is excluded: a room tablet must not be told who is on the phone and
     why. Seed and Roost are in. */
  function portalAllowed() {
    try {
      if (document.body && document.body.dataset.portal === 'ey') return false;
      var m = document.querySelector('meta[name="wren-edition"]');
      var ed = (window.WREN_EDITION || (m && m.content) || '').toLowerCase();
      // 'ladn' and 'eyfs' are the Nest/EY editions.
      if (ed === 'ladn' || ed === 'eyfs' || ed === 'primary' || ed === 'secondary') return false;
      return true;
    } catch (e) { return false; }
  }

  function boot() {
    if (state.on || !token() || !portalAllowed()) return;
    api(API + '/screening/me').then(function (d) {
      if (!d || !d.screening || !d.screening.screenable) return;   // not on the list: stay inert
      state.on = true;
      loadCss();
      openStream();
      if (!window.EventSource) startPoll();
      // A tapped push lands on /admin/phone?screen=<id> — show that card at once
      // rather than waiting for the next event.
      try {
        var want = new URLSearchParams(location.search).get('screen');
        if (want) api(API + '/screens/' + encodeURIComponent(want)).then(render).catch(function () {});
      } catch (e) {}
    }).catch(function () { /* 403/404: not on the list, or the feature is not migrated */ });
  }

  window.WrenScreening = {
    boot: boot,
    state: function () {
      return { on: state.on, stream: state.streamOk, polling: !!state.poll,
               showing: state.screen ? state.screen.id : null };
    },
    // For the Roost Phone page's "test the card" button and for driven tests.
    _render: render,
    _close: close,
  };

  // Both shells dispatch wren:ready at the end of buildShell(), and the shell
  // may already have fired by the time this file loads (it is injected with a
  // created <script>, so it can lose the race) — hence all three paths.
  if (window.__wrenShellReady) boot();
  document.addEventListener('wren:ready', boot);
  if (document.readyState !== 'loading') setTimeout(boot, 0);
  else document.addEventListener('DOMContentLoaded', function () { setTimeout(boot, 0); });
})();
