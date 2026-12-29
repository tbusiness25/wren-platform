/* wren-phone-parent.js — b573 (2026-11-09). "Call the nursery" — app-to-app
 * (WebRTC) calling from the parents portal.
 *
 * Injected by editions/parents/public/pwa.js the same way wren-phone.js is
 * injected into the staff shells: unconditionally appended as a <script>, and
 * INERT until GET /api/parents/call/targets says the feature is switched on
 * (phone_config.app_calls_parents). With that switch off this file renders
 * nothing — no button, no DOM, no SSE connection — so the build ships dark.
 *
 * Reuses public/css/wren-phone.css (same --c-* tokens, already loaded on
 * every portal) for the call card and the target rows; adds only the
 * floating "Call the nursery" button in a small sibling stylesheet.
 *
 * WHY THE SSE STREAM OPENS EAGERLY, NOT JUST WHEN CALLING
 * "Staff -> parent" only rings this family if the parents app is OPEN, which
 * the server decides from whether this identity holds a live subscription
 * (src/lib/phone/presence.js isConnected()). So this file opens its stream as
 * soon as the feature is known to be on, not only when the parent taps Call —
 * otherwise a parent who never opened the dial sheet could never be rung at
 * all, defeating the whole point of item 5 in the b573 brief.
 */
(function () {
  'use strict';

  if (window.WrenPhoneParent) return;
  if (/\/login\.html$/.test(location.pathname)) return;

  var CSS_HREF = '/css/wren-phone.css?v=b573';
  var CSS2_HREF = '/css/wren-phone-parent.css?v=b573';

  var state = {
    ready: false,
    targets: null,
    sse: null,
    appCall: null, // {sid, pc, role:'caller'|'callee', stream, audioEl, label}
  };

  function token() {
    try { return sessionStorage.getItem('wrenToken') || ''; } catch (e) { return ''; }
  }
  function deviceId() {
    try {
      var d = localStorage.getItem('wrenDevice');
      if (!d) { d = 'parent-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); localStorage.setItem('wrenDevice', d); }
      return d;
    } catch (e) { return ''; }
  }
  function headers(extra) {
    var h = { 'Content-Type': 'application/json' };
    var t = token();
    if (t) h.Authorization = 'Bearer ' + t;
    // FIX (2026-11-12): without this, every POST (/call/start, /answer, /ice,
    // /hangup) computed a DIFFERENT server-side identity from /call/stream's
    // ?device=, because src/routes/parents.js's _parentIdentity() hashes
    // whichever device value it is given and falls back to a fixed 'nodev'
    // suffix when none is sent at all — these calls sent none. The caller's
    // own identity then never matched the one its SSE stream was subscribed
    // under, so app_call_answered/ICE/ended never reached this browser even
    // though the call itself started and the other side answered correctly.
    // Same header name and same deviceId() value wren-phone.js already uses
    // for exactly this reason on the staff side.
    h['X-Wren-Device'] = deviceId();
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
  function loadCss(href, attr) {
    if (document.querySelector('link[' + attr + ']')) return;
    var l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = href; l.setAttribute(attr, '1');
    document.head.appendChild(l);
  }
  function toast(msg, tone) {
    var t = document.querySelector('.wpp-toast');
    if (t) t.remove();
    t = el('div', 'wph-toast wpp-toast', msg);
    t.dataset.tone = tone || 'info';
    t.setAttribute('role', 'status');
    document.body.appendChild(t);
    setTimeout(function () { if (t.parentNode) t.remove(); }, 7000);
  }

  // ── SSE: this family's own ring channel ──────────────────────────────────
  // b573c should-fix ("token in the URL"): a single-use, 20s ticket from an
  // authenticated POST replaces carrying this parent's real bearer token in
  // the EventSource URL — nginx access logs and browser history would
  // otherwise hold a usable token indefinitely. EventSource still cannot set
  // an Authorization header, so SOMETHING has to go in the query string; the
  // ticket is useless the moment this one connection attempt has happened.
  function openStream() {
    if (state.sse || !window.EventSource) return;
    var t = token();
    if (!t) return;
    api('/api/parents/call/stream-ticket', { method: 'POST', body: {} }).then(function (d) {
      if (!d || !d.ticket || state.sse) return;
      var es = new EventSource('/api/parents/call/stream?ticket=' + encodeURIComponent(d.ticket) + '&device=' + encodeURIComponent(deviceId()));
      state.sse = es;
      _wireStream(es);
    }).catch(function () { /* stays closed; boot() retries are not wired here, matching prior behaviour */ });
  }

  function _wireStream(es) {
    es.addEventListener('app_call_incoming', function (ev) { showIncoming(JSON.parse(ev.data)); });
    es.addEventListener('app_call_cancelled', function (ev) {
      var d = JSON.parse(ev.data);
      if (state.appCall && state.appCall.sid === d.sid && state.appCall.role === 'callee') { closeCard(); _teardown(); }
    });
    es.addEventListener('app_call_answered', function (ev) {
      var d = JSON.parse(ev.data);
      var c = state.appCall;
      if (!c || c.sid !== d.sid || c.role !== 'caller' || !c.pc) return;
      c.pc.setRemoteDescription(d.answer).then(function () { showLive(d.answered_label || c.label); })
        .catch(function () { toast('That call could not be connected.', 'bad'); hangup(); });
    });
    es.addEventListener('app_ice_candidate', function (ev) {
      var d = JSON.parse(ev.data);
      var c = state.appCall;
      if (c && c.sid === d.sid && c.pc && d.candidate) c.pc.addIceCandidate(d.candidate).catch(function () {});
    });
    es.addEventListener('app_ice_candidates_bulk', function (ev) {
      var d = JSON.parse(ev.data);
      var c = state.appCall;
      if (c && c.sid === d.sid && c.pc && Array.isArray(d.candidates)) d.candidates.forEach(function (cd) { c.pc.addIceCandidate(cd).catch(function () {}); });
    });
    es.addEventListener('app_call_voicemail_prompt', function (ev) {
      var d = JSON.parse(ev.data);
      showVoicemailPrompt(d.sid, d.window_ms);
    });
    es.addEventListener('app_call_ended', function (ev) {
      var d = JSON.parse(ev.data);
      if (state.appCall && state.appCall.sid === d.sid) { closeCard(); _teardown(); toast('Call ended.', 'info'); }
    });
    // A single-use ticket means native EventSource reconnection (which just
    // re-requests the SAME url) cannot work any more — the ticket is already
    // spent, so that retry would 401 and EventSource would give up for good.
    // Mint a fresh ticket and reopen by hand whenever the connection actually
    // closes (not on a transient error with the stream still open).
    es.onerror = function () {
      if (es.readyState === EventSource.CLOSED) {
        if (state.sse === es) state.sse = null;
        setTimeout(openStream, 3000);
      }
    };
  }

  function iceServers() {
    return api('/api/parents/call/ice-servers').then(function (d) {
      return (d && d.iceServers) || [{ urls: 'stun:stun.l.google.com:19302' }];
    }).catch(function () { return [{ urls: 'stun:stun.l.google.com:19302' }]; });
  }

  function _teardown() {
    var c = state.appCall;
    if (!c) return;
    try { if (c.recorder && c.recorder.state !== 'inactive') c.recorder.stop(); } catch (e) {}
    try { if (c.stream) c.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    try { if (c.pc) c.pc.close(); } catch (e) {}
    try { if (c.audioEl) { c.audioEl.srcObject = null; c.audioEl.remove(); } } catch (e) {}
    state.appCall = null;
  }
  function closeCard() {
    var s = document.querySelector('.wpp-scrim');
    if (s) s.remove();
  }
  function _card(opts) {
    closeCard();
    var scrim = el('div', 'wph-scrim wpp-scrim');
    var card = el('div', 'wph-card');
    card.dataset.state = opts.state;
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
    return { scrim: scrim, sub: sub, actions: actions };
  }

  // ── Incoming: a member of staff is calling this family ───────────────────
  function showIncoming(call) {
    if (state.appCall) return;
    var ui = _card({ state: 'ringing', kicker: 'Incoming call', who: call.from_label || 'Your Nursery', sub: 'via Wren' });
    var answer = el('button', 'wph-btn wph-btn-answer', 'Answer');
    var decline = el('button', 'wph-btn wph-btn-decline', 'Decline');
    ui.actions.appendChild(answer); ui.actions.appendChild(decline);
    state.appCall = { sid: call.sid, role: 'callee', pendingOffer: call.offer, label: call.from_label };

    answer.addEventListener('click', function () {
      answer.disabled = true; decline.disabled = true;
      navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
        return iceServers().then(function (ice) {
          var c = state.appCall;
          if (!c || c.sid !== call.sid) return;
          var pc = new RTCPeerConnection({ iceServers: ice });
          c.pc = pc; c.stream = stream;
          stream.getTracks().forEach(function (t) { pc.addTrack(t, stream); });
          pc.onicecandidate = function (ev) {
            if (ev.candidate) api('/api/parents/call/' + encodeURIComponent(call.sid) + '/ice', { method: 'POST', body: { candidate: ev.candidate.toJSON() } }).catch(function () {});
          };
          var audioEl = el('audio'); audioEl.autoplay = true; audioEl.style.display = 'none';
          document.body.appendChild(audioEl);
          c.audioEl = audioEl;
          pc.ontrack = function (ev) { audioEl.srcObject = ev.streams[0]; };
          return pc.setRemoteDescription(call.offer)
            .then(function () { return pc.createAnswer(); })
            .then(function (ans) { return pc.setLocalDescription(ans).then(function () { return ans; }); })
            .then(function (ans) {
              return api('/api/parents/call/' + encodeURIComponent(call.sid) + '/answer',
                { method: 'POST', body: { answer: { type: ans.type, sdp: ans.sdp } } });
            });
        });
      }).then(function () { showLive(call.from_label); })
        .catch(function () { toast('Could not open the microphone.', 'bad'); closeCard(); _teardown(); });
    });
    decline.addEventListener('click', function () {
      api('/api/parents/call/' + encodeURIComponent(call.sid) + '/hangup', { method: 'POST', body: {} }).catch(function () {});
      closeCard(); state.appCall = null;
    });
  }

  function showCalling(label) {
    var ui = _card({ state: 'ringing', kicker: 'Calling the nursery…', who: label, sub: 'Ringing — someone will answer shortly.' });
    var cancel = el('button', 'wph-btn wph-btn-decline', 'Cancel');
    ui.actions.appendChild(cancel);
    cancel.addEventListener('click', hangup);
  }

  function showLive(label) {
    closeCard();
    var ui = _card({ state: 'connected', kicker: 'On a call', who: label || 'Your Nursery' });
    var startedAt = Date.now();
    var mute = el('button', 'wph-btn wph-btn-sm', 'Mute');
    mute.setAttribute('aria-pressed', 'false');
    var end = el('button', 'wph-btn wph-btn-decline', 'End call');
    ui.actions.appendChild(mute); ui.actions.appendChild(end);
    var timer = setInterval(function () {
      var s = Math.floor((Date.now() - startedAt) / 1000);
      ui.sub.textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
    }, 1000);
    state._timer = timer;
    mute.addEventListener('click', function () {
      var c = state.appCall;
      if (!c || !c.stream) return;
      var muted = mute.getAttribute('aria-pressed') === 'true';
      c.stream.getAudioTracks().forEach(function (t) { t.enabled = muted; });
      mute.setAttribute('aria-pressed', muted ? 'false' : 'true');
      mute.textContent = muted ? 'Mute' : 'Unmute';
    });
    end.addEventListener('click', hangup);
  }

  function hangup() {
    if (state._timer) { clearInterval(state._timer); state._timer = null; }
    var c = state.appCall;
    closeCard();
    if (c && c.sid) api('/api/parents/call/' + encodeURIComponent(c.sid) + '/hangup', { method: 'POST', body: {} }).catch(function () {});
    _teardown();
  }

  function showVoicemailPrompt(sid, windowMs) {
    var c = state.appCall;
    if (!c || c.sid !== sid || !c.stream) { hangup(); return; }
    closeCard();
    var ui = _card({ state: 'voicemail', kicker: 'Nobody could take your call', who: 'Leave a message', sub: 'Recording…' });
    var done = false, chunks = [], recorder;
    // b573c must-fix 3: see wren-phone.js's twin fix for the measurement —
    // an uncapped recording came out around 1.3MB raw for ~85s, well past
    // this route's own 900KB cap AND the parents portal's nginx limit (1MB).
    // 24kbps opus is a normal voice-call rate for a message, not music.
    try { recorder = new MediaRecorder(c.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 24000 }); }
    catch (e) { toast('This browser cannot record a voice message.', 'bad'); hangup(); return; }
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
        api('/api/parents/call/' + encodeURIComponent(sid) + '/voicemail', { method: 'POST', body: { audio_b64: b64, duration_s: durationS } })
          .then(function () { toast('Message sent — someone will call you back.', 'good'); })
          .catch(function () { toast('Could not send that message.', 'bad'); });
        _teardown();
      };
      reader.readAsDataURL(blob);
    };
    recorder.start();
    // b573c must-fix 3: stop 5s before the server's own window closes, so the
    // upload below has time to land before the server's grace period runs
    // out too.
    var budget = Math.max(5000, (windowMs || 90000) - 5000);
    var maxTimer = setTimeout(function () { try { recorder.stop(); } catch (e) {} }, budget);
    stopBtn.addEventListener('click', function () { clearTimeout(maxTimer); try { recorder.stop(); } catch (e) {} closeCard(); });
  }

  /** Record a message with NO active ringing call at all (nursery closed, or
   *  the "leave a message" choice from the sheet directly). Starts the call
   *  row server-side with skipRinging — see src/routes/parents.js. */
  function startDirectVoicemail(sid, windowMs) {
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      state.appCall = { sid: sid, role: 'caller', stream: stream };
      showVoicemailPrompt(sid, windowMs);
    }).catch(function () { toast('Could not open the microphone.', 'bad'); });
  }

  // ── Outgoing: "Call the nursery" ─────────────────────────────────────────
  function startCall(target, label) {
    if (state.appCall) { toast('Already on a call.', 'info'); return; }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      return iceServers().then(function (ice) {
        var pc = new RTCPeerConnection({ iceServers: ice });
        state.appCall = { sid: null, role: 'caller', pc: pc, stream: stream, label: label };
        stream.getTracks().forEach(function (t) { pc.addTrack(t, stream); });
        var audioEl = el('audio'); audioEl.autoplay = true; audioEl.style.display = 'none';
        document.body.appendChild(audioEl);
        state.appCall.audioEl = audioEl;
        pc.ontrack = function (ev) { audioEl.srcObject = ev.streams[0]; };
        // b573c should-fix ("early ICE"): buffer candidates gathered before
        // the sid is known, same fix and same reason as wren-phone.js's
        // startAppCall — they used to be dropped outright.
        pc.onicecandidate = function (ev) {
          if (!ev.candidate) return;
          var c = state.appCall;
          if (!c) return;
          if (c.sid) {
            api('/api/parents/call/' + encodeURIComponent(c.sid) + '/ice', { method: 'POST', body: { candidate: ev.candidate.toJSON() } }).catch(function () {});
          } else {
            (c.pendingIce = c.pendingIce || []).push(ev.candidate.toJSON());
          }
        };
        return pc.createOffer()
          .then(function (offer) { return pc.setLocalDescription(offer).then(function () { return offer; }); })
          .then(function (offer) {
            return api('/api/parents/call/start', { method: 'POST', body: { target: target, offer: { type: offer.type, sdp: offer.sdp } } });
          });
      });
    }).then(function (d) {
      if (!state.appCall) return;
      state.appCall.sid = d.sid;
      if (state.appCall.pendingIce && state.appCall.pendingIce.length) {
        state.appCall.pendingIce.forEach(function (cand) {
          api('/api/parents/call/' + encodeURIComponent(d.sid) + '/ice', { method: 'POST', body: { candidate: cand } }).catch(function () {});
        });
        state.appCall.pendingIce = [];
      }
      showCalling(label);
    }).catch(function (e) {
      if (e && e.__status === 409 && e.error === 'nursery_closed' && e.sid) {
        _teardown();
        toast('The nursery is closed.', 'info');
        startDirectVoicemail(e.sid, 90000);
        return;
      }
      if (e && e.__status === 429) { toast('Too many call attempts — please try again shortly.', 'bad'); _teardown(); return; }
      toast((e && e.message) || 'Could not start that call.', 'bad');
      _teardown();
    });
  }

  // ── The "Call the nursery" button + target sheet ─────────────────────────
  // b573 item 6: "outside isOpen() a parent's call button says the nursery is
  // closed and offers leave a voice message only" — `t.open` (fresh from the
  // server each time the sheet opens, not the boot-time cache) decides which
  // of the two bodies below renders. Either way /call/start re-checks hours
  // itself, so this is what makes the SHEET say so up front, not the only
  // place that enforces it.
  function openSheet(t) {
    var scrim = el('div', 'wph-scrim wpp-scrim');
    var card = el('div', 'wph-card wph-app-body');
    card.setAttribute('role', 'dialog');
    var kicker = el('div', 'wph-kicker');
    kicker.appendChild(el('span', null, 'Call the nursery'));
    card.appendChild(kicker);
    var list = el('div', 'wph-app-targets');
    card.appendChild(list);
    var close = el('button', 'wph-btn wph-btn-sm', 'Close');
    var actions = el('div', 'wph-actions');
    actions.appendChild(close);
    card.appendChild(actions);
    close.addEventListener('click', function () { scrim.remove(); });
    scrim.appendChild(card);
    document.body.appendChild(scrim);

    function row(label, sub, onClick) {
      var r = el('button', 'wph-app-row');
      r.type = 'button';
      r.appendChild(el('span', 'wph-app-dot', null));
      var text = el('span', 'wph-app-row-text');
      text.appendChild(el('span', 'wph-app-row-label', label));
      if (sub) text.appendChild(el('span', 'wph-app-row-sub', sub));
      r.appendChild(text);
      r.addEventListener('click', function () { scrim.remove(); onClick(); });
      return r;
    }

    if (t.open === false) {
      list.appendChild(el('div', 'wph-app-loading', 'The nursery is closed right now.'));
      list.appendChild(row('Leave a voice message', 'Someone will call you back', function () {
        startCall({ type: 'office' }, 'The office');
      }));
      return;
    }

    (t.rooms || []).forEach(function (rm) {
      list.appendChild(row(rm.room_name, rm.child_first_name + "'s room",
        function () { startCall({ type: 'room', room_id: rm.room_id }, rm.room_name); }));
    });
    if (t.office) list.appendChild(row('The office', null, function () { startCall({ type: 'office' }, 'The office'); }));
    (t.keyperson || []).forEach(function (kp) {
      list.appendChild(row(kp.name + ' (key person)', kp.child_first_name + "'s key person",
        function () { startCall({ type: 'keyperson', child_id: kp.child_id }, kp.name); }));
    });
  }

  function button() {
    var b = document.querySelector('.wpp-call-btn');
    if (b) return b;
    b = el('button', 'wpp-call-btn');
    b.type = 'button';
    b.setAttribute('aria-label', 'Call the nursery');
    b.textContent = '☎ Call the nursery';
    b.addEventListener('click', function () {
      api('/api/parents/call/targets').then(function (d) {
        state.targets = d;
        openSheet(d);
      }).catch(function () { openSheet(state.targets || { rooms: [], keyperson: [] }); });
    });
    document.body.appendChild(b);
    return b;
  }

  function boot() {
    if (state.ready) return;
    if (!token()) return;
    api('/api/parents/call/targets').then(function (d) {
      if (!d || !d.enabled) return; // switch off — render nothing at all
      state.ready = true;
      state.targets = d;
      loadCss(CSS_HREF, 'data-wren-phone');
      loadCss(CSS2_HREF, 'data-wren-phone-parent');
      button();
      openStream();
    }).catch(function () { /* 404 (switch off) or no access — stay silent */ });
  }

  window.WrenPhoneParent = { boot: boot, startCall: startCall, state: function () {
    return { ready: state.ready, appCall: state.appCall ? { sid: state.appCall.sid, role: state.appCall.role } : null };
  },
    // Exposed for the Puppeteer harness, same reason and same shape as
    // wren-phone.js's own _appPc() — getStats() on the real RTCPeerConnection,
    // not a UI-state guess.
    _appPc: function () { return state.appCall && state.appCall.pc; },
  };

  if (document.readyState !== 'loading') setTimeout(boot, 0);
  else document.addEventListener('DOMContentLoaded', function () { setTimeout(boot, 0); });
})();
