/* wren-phone.js — b552 (2026-11-04). The softphone that lives in the Wren shell.
 *
 * Loaded by BOTH shells (public/js/wren-app-shell.js for Nest and Seed,
 * public/js/wren-shell-v2.js for Roost), so a member of staff who is signed in
 * anywhere in Wren can be rung there. It adds nothing to a page until
 * GET /api/phone/state says the phone is on and this person holds phone.use —
 * so on an install with no carrier connected it is inert, and on a page
 * belonging to somebody without the capability it never appears.
 *
 * ── WHAT RINGS WHERE ───────────────────────────────────────────────────────
 * Two transports, chosen by the server, not the browser:
 *
 *   provider 'twilio'    → the vendored Voice JS SDK (public/vendor/
 *                          twilio-voice-2.18.5/) opens its own WebSocket to
 *                          Twilio and carries the audio. Wren's SSE channel
 *                          runs alongside it for the banner, so the screen
 *                          looks the same either way.
 *   provider 'simulator' → the SSE channel alone. No audio; answer / decline /
 *                          transfer / voicemail all work, so the whole routing
 *                          chain can be clicked through with no carrier.
 *
 * ── THE TAP THAT MATTERS ───────────────────────────────────────────────────
 * Chrome will not play a sound until the user has interacted with the page
 * (developer.chrome.com/blog/autoplay), and getUserMedia needs a permission
 * grant. So "Tap to go on duty" is not a nicety: without it the first call of
 * the day rings silently on a tablet nobody has touched since the morning.
 *
 * ── WHAT IT WILL NOT DO ────────────────────────────────────────────────────
 * 999, 112, 101, 111 and the relay/test codes are refused in the pad, and
 * refused AGAIN by POST /api/phone/dial, because a check that lives only here
 * is a styling choice. The reason is in src/lib/phone/emergency.js: Twilio's UK
 * emergency calling is not offered on the Voice SDK, so the call would fail or
 * arrive with no address, from a building full of children.
 */
(function () {
  'use strict';

  if (window.WrenPhone) return;                       // one per page
  if (/\/login\.html$/.test(location.pathname)) return;

  var CSS_HREF = '/css/wren-phone.css?v=b761';
  var HEARTBEAT_MS = 30000;                           // presence window is 75s
  var TOKEN_REFRESH_MS = 50 * 60 * 1000;              // token ttl is 60 min

  var state = {
    ready: false,
    cfg: null,
    device: null,          // Twilio.Device
    conn: null,            // the active Twilio Call
    sse: null,
    call: null,            // {sid, from, group, step, simulated, match}
    live: null,            // an answered call: {sid, startedAt, muted, held}
    onDuty: false,
    audioCtx: null,
    ringing: false,
    wakeLock: null,
    timers: {},
    // b573 (2026-11-09) — app-to-app (WebRTC) calls. Kept entirely separate
    // from the PSTN/Twilio state above: this is a second, independent call
    // type, not a variant of the first. Only one of state.live / state.appCall
    // is ever active at a time (each path refuses to start a second call).
    appTargets: null,      // cached GET /api/phone/app/targets
    appCall: null,         // {sid, pc, role:'caller'|'callee', stream, audioEl, label, recorder}
  };

  // ── Small helpers ─────────────────────────────────────────────────────────

  function token() {
    try { return sessionStorage.getItem('wrenToken') || ''; } catch (e) { return ''; }
  }
  function deviceId() {
    try { return localStorage.getItem('wrenDevice') || ''; } catch (e) { return ''; }
  }
  function headers(extra) {
    var h = { 'Content-Type': 'application/json' };
    var t = token();
    if (t) h.Authorization = 'Bearer ' + t;
    var d = deviceId();
    if (d) h['X-Wren-Device'] = d;
    if (extra) for (var k in extra) h[k] = extra[k];
    return h;
  }
  function api(path, opts) {
    opts = opts || {};
    opts.headers = headers(opts.headers);
    if (opts.body && typeof opts.body !== 'string') opts.body = JSON.stringify(opts.body);
    return fetch(path, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) { d.__status = r.status; return Promise.reject(d); }
        return d;
      });
    });
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function loadCss() {
    if (document.querySelector('link[data-wren-phone]')) return;
    var l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = CSS_HREF; l.setAttribute('data-wren-phone', '1');
    document.head.appendChild(l);
  }
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var existing = document.querySelector('script[data-wren-phone-sdk]');
      if (existing) { existing.addEventListener('load', resolve); existing.addEventListener('error', reject); return; }
      var s = document.createElement('script');
      s.src = src; s.async = true; s.setAttribute('data-wren-phone-sdk', '1');
      s.onload = resolve;
      s.onerror = function () { reject(new Error('sdk_load_failed')); };
      document.head.appendChild(s);
    });
  }

  /** A UK number, printed the way a person reads it. */
  function prettyNumber(n) {
    if (!n) return 'Withheld number';
    var s = String(n);
    var m = /^\+44(\d+)$/.exec(s);
    if (!m) return s;
    var d = m[1];
    if (/^7\d{9}$/.test(d)) return '0' + d.slice(0, 4) + ' ' + d.slice(4, 7) + ' ' + d.slice(7);
    if (/^20\d{8}$/.test(d)) return '020 ' + d.slice(2, 6) + ' ' + d.slice(6);
    return '0' + d;
  }

  // ── Emergency rules, mirrored from src/lib/phone/emergency.js ────────────
  // Duplicated here deliberately, and the server copy is the one that decides:
  // this exists so the pad refuses before anything is dialled, and the
  // comment is here so nobody "tidies" one copy without the other.
  var BLOCKED = ['999', '112', '911', '101', '111', '18000', '18001999', '18002',
                 '18001112', '116000', '116123', '933', '9330', '9331', '000', '110', '119', '122'];
  function emergencyBlocked(raw) {
    var digits = String(raw || '').replace(/[^\d]/g, '');
    if (!digits) return false;
    var bare = digits.replace(/^44/, '').replace(/^0/, '');
    if (BLOCKED.indexOf(digits) >= 0 || BLOCKED.indexOf(bare) >= 0) return true;
    if (/^\d{3,6}$/.test(digits) && (digits.indexOf('118') === 0 || digits.indexOf('116') === 0)) return true;
    return false;
  }

  // ── Ring tone: WebAudio, no asset ────────────────────────────────────────
  // A UK ring cadence (two short bursts, then a pause) built from oscillators,
  // so there is no audio file to ship, cache-bust or 404. It cannot start until
  // the duty tap has resumed the AudioContext, which is the whole reason the
  // duty tap exists.
  function ensureAudio() {
    if (state.audioCtx) return state.audioCtx;
    var Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    try { state.audioCtx = new Ctx(); } catch (e) { return null; }
    return state.audioCtx;
  }
  function startRing() {
    if (state.ringing) return;
    var ctx = ensureAudio();
    if (!ctx) return;
    if (ctx.state !== 'running') { try { ctx.resume(); } catch (e) {} }   // an iPhone also says 'interrupted'
    state.ringing = true;
    var stopped = false;
    function burst(at, len) {
      [400, 450].forEach(function (f) {
        var o = ctx.createOscillator();
        var g = ctx.createGain();
        o.type = 'sine'; o.frequency.value = f;
        g.gain.setValueAtTime(0, at);
        g.gain.linearRampToValueAtTime(0.18, at + 0.02);
        g.gain.setValueAtTime(0.18, at + len - 0.03);
        g.gain.linearRampToValueAtTime(0, at + len);
        o.connect(g); g.connect(ctx.destination);
        o.start(at); o.stop(at + len + 0.02);
      });
    }
    function cadence() {
      if (stopped || !state.ringing) return;
      var t = ctx.currentTime;
      burst(t, 0.4);
      burst(t + 0.6, 0.4);
      state.timers.ring = setTimeout(cadence, 2600);
    }
    cadence();
    state.stopRing = function () {
      stopped = true; state.ringing = false;
      if (state.timers.ring) { clearTimeout(state.timers.ring); state.timers.ring = null; }
    };
    // Vibrate where the platform allows it — a tablet in a noisy room.
    try { if (navigator.vibrate) navigator.vibrate([400, 200, 400, 1600]); } catch (e) {}
  }
  function stopRing() {
    if (state.stopRing) state.stopRing();
    state.ringing = false;
    try { if (navigator.vibrate) navigator.vibrate(0); } catch (e) {}
  }

  // ── Screen Wake Lock (room tablets) ──────────────────────────────────────
  // A hidden tab is the one case Chrome throttles, and a sleeping tablet is the
  // commonest reason step 1 misses (research §5.3). Best-effort by design: the
  // API is unavailable on some platforms and was broken on iOS home-screen apps
  // until 18.4, so a failure is silent and the kiosk setting is the real answer.
  function requestWakeLock() {
    if (!('wakeLock' in navigator) || state.wakeLock) return;
    navigator.wakeLock.request('screen').then(function (lock) {
      state.wakeLock = lock;
      lock.addEventListener('release', function () { state.wakeLock = null; });
    }).catch(function () { /* not available — the kiosk app handles it */ });
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && state.onDuty) requestWakeLock();
  });

  // ── UI: the duty pill ─────────────────────────────────────────────────────

  function dutyPill() {
    var pill = document.querySelector('.wph-duty');
    if (pill) return pill;
    pill = el('button', 'wph-duty');
    pill.type = 'button';
    pill.setAttribute('aria-live', 'polite');
    pill.appendChild(el('span', 'wph-dot'));
    pill.appendChild(el('span', 'wph-label', 'Tap to go on duty'));
    pill.addEventListener('click', function () {
      if (state.onDuty) openPad();
      else goOnDuty();
    });
    document.body.appendChild(pill);
    keepClear(pill);
    return pill;
  }
  function keepClear(pill) {
    function bar() {
      var r = pill.getBoundingClientRect(), top = null;
      [[r.left + 4, r.bottom - 3], [r.right - 4, r.bottom - 3], [r.left + r.width / 2, r.top + r.height / 2], [r.right - 4, r.top + 3]].forEach(function (p) {
        (document.elementsFromPoint(p[0], p[1]) || []).forEach(function (n) {
          for (; n && n !== document.body && n.nodeType === 1; n = n.parentElement) {
            if (n === pill) return;
            var pos = getComputedStyle(n).position; if (pos !== 'fixed' && pos !== 'sticky') continue;
            var b = n.getBoundingClientRect();
            if (b.height < innerHeight * 0.4 && b.bottom > innerHeight - 140 && b.width > innerWidth * 0.5) top = top === null ? b.top : Math.min(top, b.top);
            return;
          }
        });
      });
      return top;
    }
    function place() {
      if (pill.hidden || document.visibilityState === 'hidden') return;
      pill.style.bottom = '';                                   // from its usual place each time, so a lift never adds up
      for (var i = 0; i < 3; i++) { var t = bar(); if (t === null) return; pill.style.bottom = Math.round(innerHeight - t + 8) + 'px'; }
    }
    var due = null; function soon() { clearTimeout(due); due = setTimeout(place, 150); }
    window.addEventListener('resize', soon); window.addEventListener('scroll', soon, { passive: true, capture: true });
    [0, 600, 2000].forEach(function (ms) { setTimeout(place, ms); }); document.addEventListener('click', soon);
  }
  function paintPill() {
    var pill = dutyPill();
    pill.dataset.on = state.onDuty ? '1' : '0';
    var label = pill.querySelector('.wph-label');
    if (state.onDuty) {
      label.textContent = state.cfg && state.cfg.outbound ? 'Phone · on duty' : 'On duty';
      pill.title = 'This device will ring. Tap to open the dial pad.';
    } else {
      label.textContent = 'Tap to go on duty';
      pill.title = 'Until you tap, this device cannot play a ring tone (the browser blocks it).';
    }
  }

  function goOnDuty() {
    var ctx = ensureAudio();
    if (ctx && ctx.state !== 'running') { try { ctx.resume(); } catch (e) {} }
    state.onDuty = true;
    paintPill();
    requestWakeLock();
    // One short confirmation blip, which also proves audio is unlocked.
    if (ctx) {
      try {
        var o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = 660; g.gain.value = 0.06;
        o.connect(g); g.connect(ctx.destination);
        o.start(); o.stop(ctx.currentTime + 0.12);
      } catch (e) {}
    }
    api('/api/phone/register', { method: 'POST', body: {
      kind: guessKind(), on_duty: true, sdk_registered: !!state.device, label: suggestLabel(),
    } }).catch(function () {});
    if (state.cfg && state.cfg.provider === 'twilio') bootTwilio();
    toast('You are on duty. Calls for your room will ring on this device.', 'good');
  }

  function guessKind() {
    var ua = navigator.userAgent || '';
    if (/iPad|Tablet|Android(?!.*Mobile)/i.test(ua)) return 'tablet';
    if (/Mobile|iPhone|Android/i.test(ua)) return 'mobile_web';
    return 'laptop';
  }
  function suggestLabel() {
    // Only used the first time a device registers, and only if nobody has named
    // it — the office renames devices on the Phone page.
    var k = guessKind();
    return k === 'tablet' ? 'Tablet' : k === 'mobile_web' ? 'Phone' : 'Laptop';
  }

  // ── UI: toast ─────────────────────────────────────────────────────────────

  function toast(msg, tone) {
    var t = document.querySelector('.wph-toast');
    if (t) t.remove();
    t = el('div', 'wph-toast', msg);
    t.dataset.tone = tone || 'info';
    t.setAttribute('role', 'status');
    document.body.appendChild(t);
    setTimeout(function () { if (t.parentNode) t.remove(); }, 7000);
  }

  // ── UI: the incoming-call banner ─────────────────────────────────────────

  function closeBanner() {
    stopRing();
    var s = document.querySelector('.wph-scrim');
    if (s) s.remove();
  }

  function showIncoming(call) {
    closeBanner();
    state.call = call;

    var scrim = el('div', 'wph-scrim');
    var card = el('div', 'wph-card');
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-label', 'Incoming call');
    card.dataset.state = 'ringing';

    var kicker = el('div', 'wph-kicker');
    kicker.appendChild(el('span', 'wph-pulse'));
    kicker.appendChild(el('span', null, call.group_name ? ('Call for ' + call.group_name) : 'Incoming call'));
    if (call.simulated) kicker.appendChild(el('span', 'wph-sim', 'Simulated'));
    card.appendChild(kicker);

    var who = el('div', 'wph-who', prettyNumber(call.from));
    card.appendChild(who);
    var sub = el('div', 'wph-sub', '');
    card.appendChild(sub);

    var meta = el('div', 'wph-meta',
      'Step ' + (call.step || 1) + (call.step_label ? ' · ' + call.step_label : '') +
      (call.timeout_s ? ' · rings for ' + call.timeout_s + 's' : ''));
    card.appendChild(meta);

    var actions = el('div', 'wph-actions');
    var answer = el('button', 'wph-btn wph-btn-answer', 'Answer');
    answer.type = 'button';
    var decline = el('button', 'wph-btn wph-btn-decline', 'Decline');
    decline.type = 'button';
    actions.appendChild(answer);
    actions.appendChild(decline);
    card.appendChild(actions);

    scrim.appendChild(card);
    document.body.appendChild(scrim);
    startRing();

    // Caller ID. Asked for ONLY through /api/phone/caller-lookup, which proxies
    // the contacts route this person already has (or does not have) access to.
    // A 403 there is the right answer and shows the number, not an error.
    api('/api/phone/caller-lookup?number=' + encodeURIComponent(call.from || ''))
      .then(function (d) {
        if (!state.call || state.call.sid !== call.sid) return;
        if (d && d.match && d.match.name) {
          who.textContent = d.match.name;
          sub.textContent = prettyNumber(call.from);
        }
      }).catch(function () { /* the number is already on screen */ });

    answer.addEventListener('click', function () { doAnswer(call); });
    decline.addEventListener('click', function () { doDecline(call); });
  }

  function doAnswer(call) {
    stopRing();
    if (state.conn && typeof state.conn.accept === 'function') {
      try { state.conn.accept(); } catch (e) { toast('Could not open the microphone.', 'bad'); }
      showLive(call);
      return;
    }
    api('/api/phone/calls/' + encodeURIComponent(call.sid) + '/answer', { method: 'POST', body: {} })
      .then(function () { showLive(call); })
      .catch(function (d) {
        closeBanner();
        toast(d && d.by ? (d.by + ' answered it first.') : 'That call has gone.', 'info');
      });
  }

  function doDecline(call) {
    stopRing();
    if (state.conn && typeof state.conn.reject === 'function') {
      try { state.conn.reject(); } catch (e) {}
      state.conn = null;
      closeBanner();
      return;
    }
    api('/api/phone/calls/' + encodeURIComponent(call.sid) + '/decline', { method: 'POST', body: {} })
      .catch(function () {});
    closeBanner();
  }

  // ── UI: a live call ──────────────────────────────────────────────────────

  function showLive(call) {
    closeBanner();
    state.live = { sid: call.sid, startedAt: Date.now(), muted: false, held: false, from: call.from };

    var scrim = el('div', 'wph-scrim');
    var card = el('div', 'wph-card');
    card.dataset.state = 'connected';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Call in progress');

    var kicker = el('div', 'wph-kicker');
    kicker.appendChild(el('span', null, 'On a call'));
    if (call.simulated) kicker.appendChild(el('span', 'wph-sim', 'Simulated · no audio'));
    card.appendChild(kicker);
    card.appendChild(el('div', 'wph-who', prettyNumber(call.from)));
    var timer = el('div', 'wph-sub', '00:00');
    card.appendChild(timer);

    var row = el('div', 'wph-actions');
    var mute = el('button', 'wph-btn wph-btn-sm', 'Mute');
    mute.type = 'button'; mute.setAttribute('aria-pressed', 'false');
    var hold = el('button', 'wph-btn wph-btn-sm', 'Hold');
    hold.type = 'button'; hold.setAttribute('aria-pressed', 'false');
    var end = el('button', 'wph-btn wph-btn-decline', 'End call');
    end.type = 'button';
    row.appendChild(mute); row.appendChild(hold); row.appendChild(end);
    card.appendChild(row);

    // Transfer to another ring group — the office hand-off.
    var groups = (state.cfg && state.cfg.groups) || [];
    if (groups.length) {
      var tr = el('div', 'wph-transfer');
      var sel = el('select', 'wph-select');
      sel.setAttribute('aria-label', 'Transfer this call to');
      sel.appendChild(el('option', null, 'Transfer to…'));
      sel.firstChild.value = '';
      groups.forEach(function (g) {
        var o = el('option', null, g.name);
        o.value = g.slug;
        sel.appendChild(o);
      });
      var go = el('button', 'wph-btn wph-btn-sm', 'Transfer');
      go.type = 'button';
      go.addEventListener('click', function () {
        if (!sel.value) return;
        api('/api/phone/calls/' + encodeURIComponent(state.live.sid) + '/transfer',
            { method: 'POST', body: { group: sel.value } })
          .then(function () { endLive('Transferred.'); })
          .catch(function (d) { toast((d && d.message) || 'Could not transfer that call.', 'bad'); });
      });
      tr.appendChild(sel); tr.appendChild(go);
      card.appendChild(tr);
    }

    scrim.appendChild(card);
    document.body.appendChild(scrim);

    state.timers.live = setInterval(function () {
      if (!state.live) return;
      var s = Math.floor((Date.now() - state.live.startedAt) / 1000);
      timer.textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
    }, 1000);

    mute.addEventListener('click', function () {
      state.live.muted = !state.live.muted;
      mute.setAttribute('aria-pressed', state.live.muted ? 'true' : 'false');
      mute.textContent = state.live.muted ? 'Unmute' : 'Mute';
      if (state.conn && typeof state.conn.mute === 'function') {
        try { state.conn.mute(state.live.muted); } catch (e) {}
      } else if (call.simulated) {
        toast(state.live.muted ? 'Muted (simulated).' : 'Unmuted (simulated).', 'info');
      }
    });

    hold.addEventListener('click', function () {
      state.live.held = !state.live.held;
      hold.setAttribute('aria-pressed', state.live.held ? 'true' : 'false');
      hold.textContent = state.live.held ? 'Resume' : 'Hold';
      // Hold on the Voice SDK is "stop sending and receiving audio on this leg".
      // The caller hears nothing rather than music: hold music needs a <Conference>
      // and a second call leg, which is phase 2. Say so rather than imply music.
      if (state.conn && typeof state.conn.mute === 'function') {
        try { state.conn.mute(state.live.held || state.live.muted); } catch (e) {}
      }
      toast(state.live.held
        ? 'On hold. They cannot hear you — there is no hold music yet.'
        : 'Back on the call.', 'info');
    });

    end.addEventListener('click', function () {
      if (state.conn && typeof state.conn.disconnect === 'function') {
        try { state.conn.disconnect(); } catch (e) {}
      }
      api('/api/phone/calls/' + encodeURIComponent(state.live.sid) + '/hangup',
          { method: 'POST', body: {} }).catch(function () {});
      endLive('Call ended.');
    });
  }

  function endLive(msg) {
    if (state.timers.live) { clearInterval(state.timers.live); state.timers.live = null; }
    state.live = null;
    state.conn = null;
    closeBanner();
    if (msg) toast(msg, 'info');
  }

  // ── b573 — app-to-app (WebRTC) calls ────────────────────────────────────
  // Wren is the signalling relay only: an offer/answer/ICE-candidate/hang-up
  // are small authenticated POSTs; the audio never touches the server. See
  // src/lib/phone/app-calls.js for the design this mirrors on the server side.

  function appIceServers() {
    if (state.appTargets && state.appTargets._ice) return Promise.resolve(state.appTargets._ice);
    return api('/api/phone/app/ice-servers').then(function (d) {
      var ice = (d && d.iceServers) || [{ urls: 'stun:stun.l.google.com:19302' }];
      if (state.appTargets) state.appTargets._ice = ice;
      return ice;
    }).catch(function () { return [{ urls: 'stun:stun.l.google.com:19302' }]; });
  }

  function fetchAppTargets() {
    return api('/api/phone/app/targets').then(function (d) {
      state.appTargets = d;
      return d;
    }).catch(function () { return { enabled: false, groups: [], staff: [], devices: [] }; });
  }

  /** Tear down whichever RTCPeerConnection/stream/recorder this call was using. */
  function _teardownAppCall() {
    var c = state.appCall;
    if (!c) return;
    try { if (c.recorder && c.recorder.state !== 'inactive') c.recorder.stop(); } catch (e) {}
    try { if (c.stream) c.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    try { if (c.pc) c.pc.close(); } catch (e) {}
    try { if (c.audioEl) { c.audioEl.srcObject = null; c.audioEl.remove(); } } catch (e) {}
    state.appCall = null;
  }

  function _appScrim() { return document.querySelector('.wph-app-scrim'); }
  function closeAppBanner() {
    stopRing();
    var s = _appScrim();
    if (s) s.remove();
  }

  function _newAppPc() {
    return appIceServers().then(function (iceServers) {
      return new RTCPeerConnection({ iceServers: iceServers });
    });
  }

  function _sendIce(sid, candidate, path) {
    if (!candidate) return;
    api('/api/phone/app/calls/' + encodeURIComponent(sid) + '/ice', { method: 'POST', body: { candidate: candidate } })
      .catch(function () {});
  }

  /** Render the "ringing / connected" card for an app call — caller or callee,
   *  the states that differ are just the label and which buttons show. */
  function _appCard(opts) {
    closeAppBanner();
    var scrim = el('div', 'wph-scrim wph-app-scrim');
    var card = el('div', 'wph-card');
    card.dataset.state = opts.state;
    card.setAttribute('role', opts.state === 'ringing' ? 'alertdialog' : 'dialog');
    var kicker = el('div', 'wph-kicker');
    kicker.appendChild(el('span', 'wph-pulse'));
    kicker.appendChild(el('span', null, opts.kicker));
    card.appendChild(kicker);
    card.appendChild(el('div', 'wph-who', opts.who));
    var sub = el('div', 'wph-sub', opts.sub || '');
    card.appendChild(sub);
    var actions = el('div', 'wph-actions');
    card.appendChild(actions);
    scrim.appendChild(card);
    document.body.appendChild(scrim);
    return { scrim: scrim, card: card, sub: sub, actions: actions };
  }

  /** Incoming app call — a ring group, a colleague, or a parent, ringing this
   *  device. Offer is already in `call.offer`; Answer mints the SDP answer. */
  function showAppIncoming(call) {
    if (state.live || state.appCall) return; // already on a call — this device cannot take two
    var ui = _appCard({
      state: 'ringing',
      kicker: call.caller_kind === 'parent' ? 'Call from a parent' : 'Wren call',
      who: call.from_label || 'Unknown',
      sub: 'Via Wren — ' + (call.caller_kind === 'parent' ? 'the parents app' : 'the Wren app'),
    });
    startRing();
    var answer = el('button', 'wph-btn wph-btn-answer', 'Answer');
    var decline = el('button', 'wph-btn wph-btn-decline', 'Decline');
    ui.actions.appendChild(answer); ui.actions.appendChild(decline);

    state.appCall = { sid: call.sid, role: 'callee', pendingOffer: call.offer, label: call.from_label };

    answer.addEventListener('click', function () {
      stopRing();
      answer.disabled = true; decline.disabled = true;
      navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
        return _newAppPc().then(function (pc) {
          var c = state.appCall;
          if (!c || c.sid !== call.sid) return; // the call moved on while the mic prompt was open
          c.pc = pc; c.stream = stream;
          stream.getTracks().forEach(function (t) { pc.addTrack(t, stream); });
          pc.onicecandidate = function (ev) { if (ev.candidate) _sendIce(call.sid, ev.candidate.toJSON()); };
          var audioEl = el('audio'); audioEl.autoplay = true; audioEl.style.display = 'none';
          document.body.appendChild(audioEl);
          c.audioEl = audioEl;
          pc.ontrack = function (ev) { audioEl.srcObject = ev.streams[0]; };
          return pc.setRemoteDescription(call.offer)
            .then(function () { return pc.createAnswer(); })
            .then(function (ans) { return pc.setLocalDescription(ans).then(function () { return ans; }); })
            .then(function (ans) {
              return api('/api/phone/app/calls/' + encodeURIComponent(call.sid) + '/answer',
                { method: 'POST', body: { answer: { type: ans.type, sdp: ans.sdp } } });
            });
        });
      }).then(function () {
        showAppLive({ sid: call.sid, label: call.from_label, role: 'callee' });
      }).catch(function (e) {
        toast('Could not open the microphone for that call.', 'bad');
        closeAppBanner(); _teardownAppCall();
      });
    });
    decline.addEventListener('click', function () {
      stopRing();
      api('/api/phone/app/calls/' + encodeURIComponent(call.sid) + '/decline', { method: 'POST', body: {} }).catch(function () {});
      closeAppBanner(); state.appCall = null;
    });
  }

  /** The caller's own "ringing…" card, shown the moment startAppCall() has
   *  placed the offer — there is no separate "dialling" step to wait through. */
  function showAppCalling(sid, label) {
    var ui = _appCard({ state: 'ringing', kicker: 'Calling…', who: label, sub: 'Ringing — first to answer gets the call.' });
    var cancel = el('button', 'wph-btn wph-btn-decline', 'Cancel');
    ui.actions.appendChild(cancel);
    cancel.addEventListener('click', function () { hangupAppCall(); });
  }

  function showAppLive(opts) {
    closeAppBanner();
    var ui = _appCard({ state: 'connected', kicker: 'On a Wren call', who: opts.label || 'Call' });
    var startedAt = Date.now();
    var mute = el('button', 'wph-btn wph-btn-sm', 'Mute');
    mute.setAttribute('aria-pressed', 'false');
    var end = el('button', 'wph-btn wph-btn-decline', 'End call');
    ui.actions.appendChild(mute); ui.actions.appendChild(end);
    state.timers.appLive = setInterval(function () {
      var s = Math.floor((Date.now() - startedAt) / 1000);
      ui.sub.textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
    }, 1000);
    mute.addEventListener('click', function () {
      var c = state.appCall;
      if (!c || !c.stream) return;
      var muted = mute.getAttribute('aria-pressed') === 'true';
      c.stream.getAudioTracks().forEach(function (t) { t.enabled = muted; });
      mute.setAttribute('aria-pressed', muted ? 'false' : 'true');
      mute.textContent = muted ? 'Mute' : 'Unmute';
    });
    end.addEventListener('click', function () { hangupAppCall(); });
  }

  function hangupAppCall() {
    if (state.timers.appLive) { clearInterval(state.timers.appLive); state.timers.appLive = null; }
    var c = state.appCall;
    closeAppBanner();
    if (c && c.sid) {
      api('/api/phone/app/calls/' + encodeURIComponent(c.sid) + '/hangup', { method: 'POST', body: {} }).catch(function () {});
    }
    _teardownAppCall();
  }

  /** The chain was exhausted — offer a recording, caller side only. */
  function showAppVoicemailPrompt(sid, windowMs) {
    var c = state.appCall;
    if (!c || c.sid !== sid || !c.stream) { hangupAppCall(); return; }
    closeAppBanner();
    var ui = _appCard({ state: 'voicemail', kicker: 'Nobody answered', who: 'Leave a message', sub: 'Recording…' });
    var done = false;
    var chunks = [];
    var recorder;
    // b573c must-fix 3: without a bitrate cap, a real ~90s recording came out
    // around 1.3MB raw (~1.8MB base64) in testing — well past this route's
    // own size cap AND the parents portal's nginx body limit. 24kbps opus is
    // a normal voice-call rate (this is somebody leaving a message, not
    // recording music) and brings a full 90s clip to well under 300KB raw.
    try { recorder = new MediaRecorder(c.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 24000 }); }
    catch (e) { toast('This browser cannot record a voice message.', 'bad'); hangupAppCall(); return; }
    c.recorder = recorder;
    recorder.ondataavailable = function (ev) { if (ev.data && ev.data.size) chunks.push(ev.data); };
    var startedAt = Date.now();
    var stopBtn = el('button', 'wph-btn wph-btn-decline', 'Stop & send');
    ui.actions.appendChild(stopBtn);
    recorder.onstop = function () {
      if (done) return; done = true;
      var durationS = Math.round((Date.now() - startedAt) / 1000);
      var blob = new Blob(chunks, { type: 'audio/webm' });
      var reader = new FileReader();
      reader.onload = function () {
        var b64 = String(reader.result).split(',')[1] || '';
        api('/api/phone/app/calls/' + encodeURIComponent(sid) + '/voicemail',
          { method: 'POST', body: { audio_b64: b64, duration_s: durationS } })
          .then(function () { toast('Message sent.', 'good'); })
          .catch(function () { toast('Could not send that message.', 'bad'); });
        _teardownAppCall();
      };
      reader.readAsDataURL(blob);
    };
    recorder.start();
    // b573c must-fix 3: stop 5s before the server's own window closes, so the
    // upload (FileReader + the POST below) has time to land before the
    // server's grace period runs out too — recording right up to the wire
    // left no room for that round trip.
    var budget = Math.max(5000, (windowMs || 90000) - 5000);
    var maxTimer = setTimeout(function () { try { recorder.stop(); } catch (e) {} }, budget);
    stopBtn.addEventListener('click', function () { clearTimeout(maxTimer); try { recorder.stop(); } catch (e) {} closeAppBanner(); });
  }

  /** Start an app call to a target: {type:'group'|'staff'|'device', …}. */
  function startAppCall(target, label) {
    if (state.live || state.appCall) { toast('Already on a call.', 'info'); return; }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      return _newAppPc().then(function (pc) {
        state.appCall = { sid: null, role: 'caller', pc: pc, stream: stream, label: label };
        stream.getTracks().forEach(function (t) { pc.addTrack(t, stream); });
        var audioEl = el('audio'); audioEl.autoplay = true; audioEl.style.display = 'none';
        document.body.appendChild(audioEl);
        state.appCall.audioEl = audioEl;
        pc.ontrack = function (ev) { audioEl.srcObject = ev.streams[0]; };
        // b573c should-fix ("early ICE"): candidates can start arriving the
        // moment setLocalDescription() resolves, below — well before the
        // POST /app/calls response comes back with a sid. Before this fix
        // those were just dropped (sid was still null), silently losing
        // whichever candidates gathered fastest (often the best local ones).
        // Buffered here, flushed once the sid is known, same pattern as
        // app-calls.js already uses server-side for the same reason.
        pc.onicecandidate = function (ev) {
          if (!ev.candidate) return;
          var c = state.appCall;
          if (!c) return;
          if (c.sid) _sendIce(c.sid, ev.candidate.toJSON());
          else (c.pendingIce = c.pendingIce || []).push(ev.candidate.toJSON());
        };
        return pc.createOffer()
          .then(function (offer) { return pc.setLocalDescription(offer).then(function () { return offer; }); })
          .then(function (offer) {
            return api('/api/phone/app/calls', { method: 'POST', body: { target: target, offer: { type: offer.type, sdp: offer.sdp } } });
          });
      });
    }).then(function (d) {
      if (!state.appCall) return; // hung up/cancelled while the offer was being built
      state.appCall.sid = d.sid;
      if (state.appCall.pendingIce && state.appCall.pendingIce.length) {
        state.appCall.pendingIce.forEach(function (cand) { _sendIce(d.sid, cand); });
        state.appCall.pendingIce = [];
      }
      showAppCalling(d.sid, label);
    }).catch(function (e) {
      toast((e && e.message) || 'Could not start that call.', 'bad');
      _teardownAppCall();
    });
  }

  // ── UI: the dial pad ─────────────────────────────────────────────────────

  /** Build the "Wren" tab's body: rooms/groups, staff, tablets — fetched
   *  fresh each time the tab is opened, since who is online changes by the
   *  minute. Clicking a row starts the call directly; there is no second
   *  "are you sure" step, matching the dial pad's own directness. */
  function _buildAppTabBody(onClose) {
    var body = el('div', 'wph-app-body');
    var list = el('div', 'wph-app-targets');
    list.appendChild(el('div', 'wph-app-loading', 'Loading…'));
    body.appendChild(list);

    function row(label, sub, online, onClick) {
      var r = el('button', 'wph-app-row');
      r.type = 'button';
      var dot = el('span', 'wph-app-dot');
      dot.dataset.online = online ? '1' : '0';
      r.appendChild(dot);
      var text = el('span', 'wph-app-row-text');
      text.appendChild(el('span', 'wph-app-row-label', label));
      if (sub) text.appendChild(el('span', 'wph-app-row-sub', sub));
      r.appendChild(text);
      r.addEventListener('click', function () { onClose(); startAppCall(onClick.target, label); });
      return r;
    }

    fetchAppTargets().then(function (d) {
      list.textContent = '';
      if (!d.enabled) {
        list.appendChild(el('div', 'wph-app-loading', 'App-to-app calling is not switched on.'));
        return;
      }
      if (d.groups && d.groups.length) {
        list.appendChild(el('div', 'wph-app-section', 'Rooms'));
        d.groups.forEach(function (g) {
          list.appendChild(row(g.name, null, true, { target: { type: 'group', slug: g.slug } }));
        });
      }
      if (d.staff && d.staff.length) {
        list.appendChild(el('div', 'wph-app-section', 'People'));
        d.staff.forEach(function (s) {
          list.appendChild(row(s.name, s.online ? 'Online' : 'Not online — will still try', s.online,
            { target: { type: 'staff', staff_id: s.id } }));
        });
      }
      if (d.devices && d.devices.length) {
        list.appendChild(el('div', 'wph-app-section', 'Tablets & laptops'));
        d.devices.forEach(function (dv) {
          list.appendChild(row(dv.label, dv.room_name || null, dv.online,
            { target: { type: 'device', device_id: dv.id } }));
        });
      }
      if (!list.children.length) list.appendChild(el('div', 'wph-app-loading', 'Nobody to call yet.'));
    });

    // b573 — "Family": ring a parent directly, found by their child's name.
    // There is nowhere else in this build a staff member picks WHICH parent —
    // this is that picker. Rings EVERY device that parent currently has the
    // app open on (app-calls.js's 'parent' target, by email); "online" here is
    // a snapshot from the search itself, not a live dot, since presence can
    // change between keystrokes.
    body.appendChild(el('div', 'wph-app-section', 'Family'));
    var searchWrap = el('div', 'wph-app-search-wrap');
    var searchInput = el('input', 'wph-app-search');
    searchInput.type = 'search';
    searchInput.placeholder = 'Find a parent by their child’s name…';
    searchInput.setAttribute('aria-label', 'Find a parent by their child’s name');
    searchWrap.appendChild(searchInput);
    body.appendChild(searchWrap);
    var familyResults = el('div', 'wph-app-targets');
    body.appendChild(familyResults);

    var searchTimer = null;
    searchInput.addEventListener('input', function () {
      clearTimeout(searchTimer);
      var q = searchInput.value.trim();
      if (q.length < 2) { familyResults.textContent = ''; return; }
      searchTimer = setTimeout(function () {
        api('/api/phone/app/parent-search?q=' + encodeURIComponent(q)).then(function (d) {
          familyResults.textContent = '';
          if (!d.results || !d.results.length) {
            familyResults.appendChild(el('div', 'wph-app-loading', 'No match.'));
            return;
          }
          d.results.forEach(function (p) {
            // b573c must-fix 4: the server now returns an opaque, single-use
            // id, never the parent's email — search_id is turned back into
            // the real target server-side by POST /app/calls.
            familyResults.appendChild(row(p.label, p.online ? 'In the app now' : 'Rings only if they have the app open', p.online,
              { target: { type: 'parent', search_id: p.id } }));
          });
        }).catch(function () {});
      }, 300);
    });

    return body;
  }

  function openPad() {
    closeBanner();
    var scrim = el('div', 'wph-scrim');
    var card = el('div', 'wph-card wph-pad');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Dial a number');

    var kicker = el('div', 'wph-kicker');
    kicker.appendChild(el('span', null, 'Call'));
    card.appendChild(kicker);

    var dialBody = el('div', 'wph-pad-dial-body');
    card.appendChild(dialBody);

    var display = el('input', 'wph-pad-display');
    display.type = 'tel';
    display.setAttribute('aria-label', 'Number to dial');
    display.setAttribute('inputmode', 'tel');
    display.placeholder = '020 7946 0000';   // a number Ofcom keeps for examples
    dialBody.appendChild(display);

    var warn = el('div', 'wph-pad-warn');
    warn.hidden = true;
    warn.setAttribute('role', 'alert');
    dialBody.appendChild(warn);

    dialBody.appendChild(el('div', 'wph-pad-note',
      (state.cfg && state.cfg.emergency_notice) ||
      'Wren cannot call 999, 112, 101 or 111. Use your mobile or a landline.'));

    var keys = el('div', 'wph-keys');
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '⌫', '0', '+'].forEach(function (k) {
      var b = el('button', 'wph-key', k);
      b.type = 'button';
      b.addEventListener('click', function () {
        if (k === '⌫') display.value = display.value.slice(0, -1);
        else display.value += k;
        check();
        display.focus();
      });
      keys.appendChild(b);
    });
    dialBody.appendChild(keys);

    var actions = el('div', 'wph-actions');
    var callBtn = el('button', 'wph-btn wph-btn-answer', 'Call');
    callBtn.type = 'button';
    var close = el('button', 'wph-btn wph-btn-sm', 'Close');
    close.type = 'button';
    actions.appendChild(callBtn); actions.appendChild(close);
    dialBody.appendChild(actions);

    // The "Wren" tab — rooms, people, tablets. Built and inserted only once
    // GET /app/targets says it is switched on, so an install with the switch
    // off never shows a tab that would just say "not switched on" — see the
    // boot-time prefetch below, which is what makes this synchronous most of
    // the time rather than flashing the dial pad alone first.
    var appBody = null;
    if (state.appTargets && state.appTargets.enabled) {
      var tabs = el('div', 'wph-tabs');
      var dialTab = el('button', 'wph-tab', 'Dial');
      var wrenTab = el('button', 'wph-tab', 'Rooms & people');
      dialTab.type = 'button'; wrenTab.type = 'button';
      dialTab.setAttribute('aria-pressed', 'true');
      tabs.appendChild(dialTab); tabs.appendChild(wrenTab);
      card.insertBefore(tabs, dialBody);
      appBody = _buildAppTabBody(function () { scrim.remove(); });
      appBody.hidden = true;
      card.appendChild(appBody);
      dialTab.addEventListener('click', function () {
        dialTab.setAttribute('aria-pressed', 'true'); wrenTab.setAttribute('aria-pressed', 'false');
        dialBody.hidden = false; appBody.hidden = true;
      });
      wrenTab.addEventListener('click', function () {
        dialTab.setAttribute('aria-pressed', 'false'); wrenTab.setAttribute('aria-pressed', 'true');
        dialBody.hidden = true; appBody.hidden = false;
      });
    }

    function check() {
      var blocked = emergencyBlocked(display.value);
      if (blocked) {
        warn.hidden = false;
        warn.textContent = 'Use your mobile or a landline to call 999. Wren cannot place emergency '
                         + 'calls — they would not carry this building’s address.';
      } else {
        warn.hidden = true;
      }
      callBtn.disabled = blocked || !display.value.replace(/[^\d]/g, '');
      return !blocked;
    }
    display.addEventListener('input', check);
    check();

    callBtn.addEventListener('click', function () {
      if (!check()) return;
      callBtn.disabled = true;
      api('/api/phone/dial', { method: 'POST', body: { to: display.value } })
        .then(function (d) {
          scrim.remove();
          if (state.device && typeof state.device.connect === 'function') {
            state.device.connect({ params: { To: d.to } }).then(function (conn) {
              state.conn = conn;
              showLive({ sid: 'outbound', from: d.to, simulated: false });
            }).catch(function () { toast('The call could not be opened on this device.', 'bad'); });
          } else {
            toast('Allowed, but there is no phone line connected yet, so nothing was dialled.', 'info');
          }
        })
        .catch(function (d) {
          callBtn.disabled = false;
          warn.hidden = false;
          warn.textContent = (d && d.message) || 'That call was refused.';
        });
    });
    close.addEventListener('click', function () { scrim.remove(); });

    scrim.appendChild(card);
    document.body.appendChild(scrim);
    display.focus();
  }

  // ── The SSE channel ──────────────────────────────────────────────────────

  function openStream() {
    if (state.sse) return;
    if (!window.EventSource) return;
    var t = token();
    if (!t) return;
    // EventSource cannot set headers — which is why /stream accepts BOTH the
    // token and the device id on the query string. The device id matters as much
    // as the token: without it the server resolves this connection to a
    // different client identity from the one the device registered under, and
    // then presence reports the device offline and the routing engine skips it.
    // (That was a real bug, caught only by driving a browser: every API test
    // passed while a call rang nothing.)
    //
    // weeklybugs-20261106 (manual:50): `device=` is only Wren Phone's own routing
    // identity — it is NOT the param name server-unified.js's EY device gate reads
    // (that one checks the X-Wren-Device header or ?dev=, see _deviceTokenOf).
    // EventSource can't send the header, and this URL never sent ?dev= either, so
    // on an EY tablet with device enforcement on, the gate 403'd every stream
    // connection before phone.js ever saw the request. Same localStorage value,
    // just also under the name the gate actually looks for.
    var es = new EventSource('/api/phone/stream?token=' + encodeURIComponent(t)
      + (deviceId() ? '&device=' + encodeURIComponent(deviceId()) + '&dev=' + encodeURIComponent(deviceId()) : ''));
    state.sse = es;
    // b685 (2026-12-01) — let go of the stream when the page is left. Measured on :3015: the stream of
    // every page opened in a tab stayed connected after the next page loaded, and a browser allows six
    // connections to one host, so the seventh full page load in a row hung for 40 s. If the page comes
    // back from the back/forward cache the stream is opened again.
    if (!openStream._leaveWired) {
      openStream._leaveWired = true;
      window.addEventListener('pagehide', function () { try { if (state.sse) state.sse.close(); } catch (e) {} state.sse = null; });
      window.addEventListener('pageshow', function (ev) { if (ev.persisted && !state.sse) { try { openStream(); } catch (e) {} } });
    }

    es.addEventListener('incoming_call', function (ev) {
      var d = JSON.parse(ev.data);
      // On Twilio the SDK's own 'incoming' event carries the audio leg; this
      // banner is the same screen either way, so a tablet shows the caller even
      // if the SDK event is a beat behind.
      if (state.live) return;                 // already on a call
      showIncoming(d);
    });
    es.addEventListener('call_cancelled', function (ev) {
      var d = JSON.parse(ev.data);
      if (state.call && state.call.sid === d.sid) {
        closeBanner();
        state.call = null;
        if (d.reason === 'answered_elsewhere') toast((d.by || 'A colleague') + ' answered that call.', 'info');
        else if (d.reason === 'no_answer') toast('That call moved on to the next step.', 'info');
      }
    });
    es.addEventListener('call_connected', function () { /* showLive already ran */ });
    es.addEventListener('call_ended', function (ev) {
      var d = JSON.parse(ev.data);
      if (state.live && state.live.sid === d.sid) endLive(null);
      if (state.call && state.call.sid === d.sid) { closeBanner(); state.call = null; }
    });
    es.addEventListener('call_voicemail', function (ev) {
      var d = JSON.parse(ev.data);
      if (state.call && state.call.sid === d.sid) { closeBanner(); state.call = null; }
    });
    es.addEventListener('voicemail_arrived', function (ev) {
      var d = JSON.parse(ev.data);
      if (state.cfg && state.cfg.can_manage) {
        toast('New voicemail from ' + prettyNumber(d.from) + '. Open Phone to hear it.', 'info');
      }
    });

    // b573 — app-to-app call signalling, over this SAME stream (no new
    // transport). Each event carries {sid, …}; a stray event for a call this
    // device is no longer party to is simply ignored.
    es.addEventListener('app_call_incoming', function (ev) {
      var d = JSON.parse(ev.data);
      showAppIncoming(d);
    });
    es.addEventListener('app_call_answered', function (ev) {
      var d = JSON.parse(ev.data);
      var c = state.appCall;
      if (!c || c.sid !== d.sid || c.role !== 'caller' || !c.pc) return;
      c.pc.setRemoteDescription(d.answer).then(function () {
        showAppLive({ sid: d.sid, label: d.answered_label || c.label, role: 'caller' });
      }).catch(function () { toast('That call could not be connected.', 'bad'); hangupAppCall(); });
    });
    es.addEventListener('app_ice_candidate', function (ev) {
      var d = JSON.parse(ev.data);
      var c = state.appCall;
      if (c && c.sid === d.sid && c.pc && d.candidate) c.pc.addIceCandidate(d.candidate).catch(function () {});
    });
    es.addEventListener('app_ice_candidates_bulk', function (ev) {
      var d = JSON.parse(ev.data);
      var c = state.appCall;
      if (c && c.sid === d.sid && c.pc && Array.isArray(d.candidates)) {
        d.candidates.forEach(function (cand) { c.pc.addIceCandidate(cand).catch(function () {}); });
      }
    });
    es.addEventListener('app_call_cancelled', function (ev) {
      var d = JSON.parse(ev.data);
      var c = state.appCall;
      if (!c || c.sid !== d.sid) return;
      if (c.role === 'callee') { closeAppBanner(); state.appCall = null; }
      // A caller's own call simply keeps ringing the next step — nothing to do.
    });
    es.addEventListener('app_call_voicemail_prompt', function (ev) {
      var d = JSON.parse(ev.data);
      showAppVoicemailPrompt(d.sid, d.window_ms);
    });
    es.addEventListener('app_call_unavailable', function (ev) {
      var d = JSON.parse(ev.data);
      var c = state.appCall;
      if (!c || c.sid !== d.sid || c.role !== 'caller') return;
      closeAppBanner();
      toast((d.label || 'They') + " isn’t in the app right now.", 'info');
      _teardownAppCall();
    });
    es.addEventListener('app_call_ended', function (ev) {
      var d = JSON.parse(ev.data);
      var c = state.appCall;
      if (c && c.sid === d.sid) { closeAppBanner(); _teardownAppCall(); toast('Call ended.', 'info'); }
    });

    es.onerror = function () {
      // EventSource reconnects on its own; a persistent failure just means no
      // banner until it comes back, and the Twilio SDK leg is unaffected.
    };
  }

  // ── Twilio SDK ───────────────────────────────────────────────────────────

  function bootTwilio() {
    if (state.device) return Promise.resolve(state.device);
    var sdkPath = (state.cfg && state.cfg.sdk_path) || '/vendor/twilio-voice-2.18.5/twilio-voice.min.js';
    return loadScript(sdkPath)
      .then(function () { return api('/api/phone/token'); })
      .then(function (t) {
        if (!window.Twilio || !window.Twilio.Device) throw new Error('sdk_missing');
        var device = new window.Twilio.Device(t.token, {
          codecPreferences: ['opus', 'pcmu'],
          // The SDK logs a lot at default level; a nursery tablet's console is
          // not a debugging surface.
          logLevel: 'error',
        });
        state.device = device;

        device.on('registered', function () {
          api('/api/phone/heartbeat', { method: 'POST', body: { sdk_registered: true, on_duty: state.onDuty } })
            .catch(function () {});
        });
        device.on('error', function (e) {
          console.warn('[wren-phone] twilio device error', e && e.message);
          // 31205 = token expired. Refresh rather than go dark.
          if (e && (e.code === 31205 || e.code === 20104)) refreshToken();
        });
        device.on('incoming', function (conn) {
          state.conn = conn;
          var p = (conn.parameters || {});
          if (!state.call) {
            showIncoming({ sid: p.CallSid || 'twilio', from: p.From || null,
                           group: null, step: 1, simulated: false });
          }
          conn.on('disconnect', function () { endLive(null); });
          conn.on('cancel', function () { closeBanner(); state.call = null; state.conn = null; });
        });
        return device.register().then(function () { return device; });
      })
      .catch(function (e) {
        console.warn('[wren-phone] twilio boot failed:', e && (e.message || e.error));
        toast('This device cannot register with the phone line yet.', 'bad');
      });
  }

  function refreshToken() {
    if (!state.device) return;
    api('/api/phone/token').then(function (t) {
      if (t && t.token) state.device.updateToken(t.token);
    }).catch(function () {});
  }

  // ── Boot ─────────────────────────────────────────────────────────────────

  function heartbeat() {
    api('/api/phone/heartbeat', { method: 'POST', body: {
      on_duty: state.onDuty, sdk_registered: !!state.device,
    } }).catch(function () {});
  }

  /* bugs-1124 (manual:71): a "View as" session is read-only — every POST 403s by design
     (view_as_read_only), so the 30-second heartbeat filled the log with 403s (34 on HR
     /my-cpd.html, 23 Nov, all view-as) and a 2FA set-up token can only reach /api/auth/*.
     Neither can carry a phone line, so the phone doesn't start for them. Same test as the
     click-audit beacon in wren-core.js. */
  function readOnlyToken(t) {
    if (window.__wrenViewAs && window.__wrenViewAs.active) return true;
    try {
      var p = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      return !!(p && (p.vas || p.scope === 'totp_only' || p.scope === 'totp_enroll_required'));
    } catch (e) { return false; }
  }

  function boot() {
    if (state.ready) return;
    if (!token()) return;
    if (readOnlyToken(token())) return;   // bugs-1124 (manual:71)
    api('/api/phone/state').then(function (cfg) {
      state.cfg = cfg;
      if (!cfg || !cfg.can_use) return;      // no capability → nothing is added to the page
      // bughunt-1124: Seed is staff's own phones. While the phone line is switched off there is nothing
      // to answer, and the pill sat over every Seed page (and the install bar's button). Stay out of the way.
      if (!cfg.enabled && document.body && document.body.dataset.portal === 'hr') return;
      state.ready = true;
      loadCss();
      paintPill();
      openStream();
      api('/api/phone/register', { method: 'POST', body: {
        kind: guessKind(), label: suggestLabel(), sdk_registered: false, on_duty: false,
      } }).catch(function () {});
      state.timers.hb = setInterval(heartbeat, HEARTBEAT_MS);
      state.timers.tok = setInterval(refreshToken, TOKEN_REFRESH_MS);
      // b573: prefetch once so the pad's "Rooms & people" tab is there the
      // FIRST time it is opened, not just from the second time onward. With
      // the switch off this resolves {enabled:false} and the tab never shows.
      fetchAppTargets();
      // The phone can be configured and switched off; the pill still shows so a
      // manager can see the device registered, but nothing boots the carrier.
      if (cfg.enabled && cfg.provider === 'twilio' && cfg.transport === 'twilio_sdk') {
        // Not until the duty tap: Twilio's register() asks for the microphone,
        // and a permission prompt nobody triggered is a prompt that gets denied.
      }
    }).catch(function (e) {
      if (e && e.__status === 403) return;   // no capability; stay silent
      console.warn('[wren-phone] state unavailable', e && (e.error || e.message));
    });
  }

  // ── Public surface ───────────────────────────────────────────────────────
  window.WrenPhone = {
    boot: boot,
    openPad: openPad,
    goOnDuty: goOnDuty,
    state: function () {
      return { ready: state.ready, onDuty: state.onDuty, provider: state.cfg && state.cfg.provider,
               enabled: state.cfg && state.cfg.enabled, ringing: !!state.call, live: !!state.live,
               appCall: state.appCall ? { sid: state.appCall.sid, role: state.appCall.role } : null };
    },
    // Exposed for the Roost Phone page's "simulate a call" button and for tests.
    _showIncoming: showIncoming,
    _emergencyBlocked: emergencyBlocked,
    _prettyNumber: prettyNumber,
    // b573 — exposed so the Puppeteer harness can drive app-to-app calls
    // without clicking through the pad UI (it still exercises the real
    // getUserMedia/RTCPeerConnection/signalling code, just from a function
    // call instead of a click).
    startAppCall: startAppCall,
    _appPc: function () { return state.appCall && state.appCall.pc; },
  };

  // Both shells dispatch wren:ready at the end of buildShell(); the shell may
  // also already have fired by the time this file loads (it is injected with a
  // created <script>, so it can lose the race), hence both paths.
  if (window.__wrenShellReady) boot();
  document.addEventListener('wren:ready', boot);
  // Last resort for a page with no shell at all: the Phone page itself.
  if (document.readyState !== 'loading') setTimeout(boot, 0);
  else document.addEventListener('DOMContentLoaded', function () { setTimeout(boot, 0); });
})();
