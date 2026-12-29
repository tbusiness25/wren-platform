/* wren-alarms.js — b616 (2026-11-23). Room alarms & timers on the Nest tablets.
 *
 * Injected by wren-app-shell.js so it runs on every Nest page (no per-page tag).
 * Polls GET /api/alarms/poll for the room(s) this tablet listens to (10 s idle, 3 s
 * while something rings). When an alarm fires it shows a full-screen card, rings
 * (WebAudio two-tone, vibrates) and keeps ringing until ONE tablet acknowledges —
 * the server row is then closed, so the next poll stops every other tablet.
 * Alarms are server rows (ladn.alarm_fires), never browser timers, so a reload does
 * not lose them. "This tablet only" timers are the one local thing: they live in
 * localStorage (end time) and survive a reload for the same reason.
 *
 * INERT without a token, and stops for good on 401/403 (e.g. a parents/HR session).
 * No microphone, no cloud. The child is named by FIRST NAME only; medicine name/dose
 * and "Done (given)" arrive only for staff holding medicine_record (server decides).
 * Not waiting on wren:ready: it is shell furniture that needs no page DOM, only <body>.
 */
;(function () {
  'use strict';
  if (window.WrenAlarms) return;

  var API = '/api/alarms';
  var IDLE_MS = 10000, RING_MS = 3000;
  var st = { stopped: false, timer: null, ringing: [], timers: [], skew: 0, audio: null, beep: null,
             vib: null, card: null, shown: '', unlocked: false, busy: false, localRing: null, chip: null };

  function token() { try { return sessionStorage.getItem('wrenToken') || localStorage.getItem('wrenToken'); } catch (e) { return null; } }
  function device() { try { return localStorage.getItem('wrenDevice') || ''; } catch (e) { return ''; } }
  function lget(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lset(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function api(path, opts) {
    opts = opts || {};
    var h = { Authorization: 'Bearer ' + token(), 'Content-Type': 'application/json' };
    if (device()) h['X-Wren-Device'] = device();
    return fetch(API + path, { method: opts.method || 'GET', headers: h, body: opts.body ? JSON.stringify(opts.body) : undefined })
      .then(function (r) {
        if (r.status === 401 || r.status === 403) { st.stopped = true; throw new Error('stop'); }
        return r.json();
      });
  }

  function rooms() { return (lget('wrenAlarmRooms') || '').split(',').filter(Boolean).join(','); }

  // ── styles (tokens only) ──────────────────────────────────────────────────
  function css() {
    if (document.getElementById('wren-alarms-css')) return;
    var s = document.createElement('style'); s.id = 'wren-alarms-css';
    s.textContent =
      '#wa-card{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:16px;' +
      'background:color-mix(in srgb,var(--c-danger) 78%,var(--c-bg));animation:wa-flash 1s steps(2) infinite}' +
      '@keyframes wa-flash{50%{background:color-mix(in srgb,var(--c-orange) 70%,var(--c-bg))}}' +
      '#wa-card .wa-in{width:100%;max-width:520px;background:var(--c-surface-solid);color:var(--c-text);border:2px solid var(--c-danger);' +
      'border-radius:20px;padding:22px 18px;text-align:center;font-family:system-ui,Arial,sans-serif}' +
      '#wa-card .wa-bell{font-size:3rem;line-height:1}' +
      '#wa-card .wa-room{font-size:.85rem;color:var(--c-muted);font-weight:700;text-transform:uppercase;letter-spacing:.05em;margin-top:6px}' +
      '#wa-card h2{font-size:1.7rem;margin:6px 0 4px;color:var(--c-text)}' +
      '#wa-card .wa-detail{font-size:1.15rem;color:var(--c-text);margin:4px 0 14px}' +
      '#wa-card .wa-note{font-size:.85rem;color:var(--c-muted);margin:0 0 12px}' +
      '#wa-card .wa-btns{display:flex;flex-direction:column;gap:10px}' +
      '#wa-card button,#wa-card a.wa-btn{min-height:56px;border-radius:14px;border:1.5px solid var(--c-border-strong);background:var(--c-surface-2);' +
      'color:var(--c-text);font-size:1.05rem;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;text-decoration:none;font-family:inherit}' +
      '#wa-card .wa-main{background:var(--c-blue);color:var(--c-on-blue);border-color:var(--c-blue)}' +
      '#wa-card .wa-sound{background:var(--c-warn-soft);color:var(--c-warn)}' +
      '#wa-chip{position:fixed;left:12px;bottom:calc(76px + env(safe-area-inset-bottom,0px));z-index:2147482000;background:var(--c-surface-solid);' +
      'color:var(--c-text);border:1.5px solid var(--c-border-strong);border-radius:999px;padding:8px 14px;font-size:.85rem;font-weight:700;font-family:system-ui,Arial,sans-serif}';
    document.head.appendChild(s);
  }

  // ── sound: loud two-tone, loops while the card is up ─────────────────────
  function ctx() {
    if (st.audio) return st.audio;
    var A = window.AudioContext || window.webkitAudioContext;
    if (!A) return null;
    try { st.audio = new A(); } catch (e) { st.audio = null; }
    return st.audio;
  }
  function unlock() {
    var c = ctx();
    // Not just 'suspended': after a call, Siri or a locked screen an iPad says 'interrupted', and the alarm stayed silent (27 Dec 2026).
    if (c && c.state !== 'running') { try { c.resume(); } catch (e) {} }
    st.unlocked = !!(c && c.state === 'running');
  }
  ['pointerdown', 'keydown', 'touchstart'].forEach(function (ev) { document.addEventListener(ev, unlock, { passive: true }); });
  function tone(freq, start, dur) {
    var c = ctx(); if (!c) return;
    var o = c.createOscillator(), g = c.createGain();
    o.type = 'square'; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, c.currentTime + start);
    g.gain.exponentialRampToValueAtTime(0.9, c.currentTime + start + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + start + dur);
    o.connect(g); g.connect(c.destination); o.start(c.currentTime + start); o.stop(c.currentTime + start + dur + 0.05);
  }
  function startRing() {
    if (st.beep) return;
    var burst = function () { tone(880, 0, 0.22); tone(1175, 0.25, 0.22); tone(880, 0.5, 0.22); tone(1175, 0.75, 0.22); };
    burst(); st.beep = setInterval(burst, 1800);
    try { if (navigator.vibrate) { navigator.vibrate([400, 200, 400, 200, 400]); st.vib = setInterval(function () { navigator.vibrate([400, 200, 400, 200, 400]); }, 2500); } } catch (e) {}
  }
  function stopRing() {
    if (st.beep) { clearInterval(st.beep); st.beep = null; }
    if (st.vib) { clearInterval(st.vib); st.vib = null; try { navigator.vibrate(0); } catch (e) {} }
  }

  // ── the card ─────────────────────────────────────────────────────────────
  function render(item) {
    var key = item.local ? 'L' + item.id : String(item.id) + ':' + (item.snoozes || 0);
    if (st.card && st.shown === key) return;
    hideCard(true);
    css();
    st.shown = key;
    var med = item.kind === 'medicine';
    var title = med ? ('Medicine due: ' + esc(item.child_first_name || 'a child')) : esc(item.label || 'Alarm');
    var detail = '';
    if (med && item.medicine_name) detail = esc(item.medicine_name) + (item.dose ? ' — ' + esc(item.dose) : '');
    var btns = '';
    if (med) {
      if (item.can_open) {
        btns += '<a class="wa-btn" href="/ey/medicine/new?child_id=' + encodeURIComponent(item.child_id || '') + '" data-a="open">Open medicine record</a>';
        btns += '<button class="wa-main" data-a="given">Done (given)</button>';
      } else {
        btns += '<button class="wa-main" data-a="dismiss">Silence — I have told a colleague</button>';
      }
      btns += '<button data-a="snooze">Snooze 5 min</button>';
    } else {
      btns += '<button class="wa-main" data-a="dismiss">Stop</button>';
      if (!item.local) btns += '<button data-a="snooze">Snooze 5 min</button>';
    }
    var el = document.createElement('div');
    el.id = 'wa-card'; el.setAttribute('role', 'alertdialog'); el.setAttribute('aria-live', 'assertive');
    el.innerHTML = '<div class="wa-in"><div class="wa-bell" aria-hidden="true">🔔</div>' +
      '<div class="wa-room">' + esc(item.room_name || 'This tablet') + '</div><h2>' + title + '</h2>' +
      (detail ? '<div class="wa-detail">' + detail + '</div>' : '') +
      (med && !item.can_open ? '<p class="wa-note">Opening the record needs the medicine permission — please fetch a colleague who has it.</p>' : '') +
      '<div class="wa-btns">' + (st.unlocked ? '' : '<button class="wa-sound" data-a="sound">🔊 Tap to turn the sound on</button>') + btns + '</div></div>';
    el.addEventListener('click', function (e) {
      var b = e.target.closest('[data-a]'); if (!b) return;
      var a = b.getAttribute('data-a');
      if (a === 'sound') { unlock(); b.remove(); return; }
      if (a === 'open') { act(item, 'dismiss', true); return; }   // follow the link; do not preventDefault
      act(item, a);
    });
    document.body.appendChild(el); st.card = el;
    try { document.title = '🔔 ' + (med ? 'Medicine due' : (item.label || 'Alarm')); } catch (e) {}
    unlock(); startRing();
  }
  function hideCard(keepRing) {
    if (st.card) { st.card.remove(); st.card = null; st.shown = ''; }
    if (!keepRing) stopRing();
  }
  function act(item, a, follow) {
    if (item.local) { removeLocal(item.id); st.localRing = null; hideCard(); return; }
    var p;
    if (a === 'snooze') p = api('/fires/' + item.id + '/snooze', { method: 'POST' });
    else p = api('/fires/' + item.id + '/ack', { method: 'POST', body: { action: a === 'given' ? 'given' : 'dismiss' } });
    if (!follow) hideCard();
    p.then(function () { schedule(300); }).catch(function () {});
  }

  // ── "this tablet" timers (localStorage end-times) ────────────────────────
  function locals() { try { return JSON.parse(lget('wrenLocalTimers') || '[]'); } catch (e) { return []; } }
  function saveLocals(a) { lset('wrenLocalTimers', JSON.stringify(a)); }
  function removeLocal(id) { saveLocals(locals().filter(function (t) { return t.id !== id; })); }
  function addLocal(minutes, label) {
    var a = locals(); a.push({ id: 't' + Date.now(), end: Date.now() + minutes * 60000, label: label || 'Timer' });
    saveLocals(a); tickChip();
  }

  function tickChip() {
    var now = Date.now() + st.skew, next = null;
    st.timers.forEach(function (t) { var e = new Date(t.ends_at).getTime(); if (!next || e < next.e) next = { e: e, label: t.label }; });
    locals().forEach(function (t) { if (!next || t.end < next.e) next = { e: t.end - st.skew, label: t.label }; });
    // a local timer finished?
    var done = locals().filter(function (t) { return t.end <= Date.now(); })[0];
    if (done && !st.localRing) { st.localRing = done; render({ id: done.id, local: true, kind: 'timer', label: done.label, room_name: 'This tablet' }); }
    if (!next) { if (st.chip) { st.chip.remove(); st.chip = null; } return; }
    css();
    if (!st.chip) { st.chip = document.createElement('div'); st.chip.id = 'wa-chip'; document.body.appendChild(st.chip); }
    var s = Math.max(0, Math.round((next.e - now) / 1000));
    st.chip.textContent = '⏱ ' + next.label + ' ' + Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }
  setInterval(function () { if (document.body && !st.stopped) tickChip(); }, 1000);

  // ── poll loop ────────────────────────────────────────────────────────────
  function schedule(ms) { if (st.stopped) return; clearTimeout(st.timer); st.timer = setTimeout(poll, ms); }
  function poll() {
    if (st.stopped) return;
    if (!token()) return schedule(IDLE_MS);
    api('/poll' + (rooms() ? '?rooms=' + encodeURIComponent(rooms()) : '')).then(function (d) {
      st.skew = (d.now || Date.now()) - Date.now();
      st.ringing = d.ringing || []; st.timers = d.timers || [];
      if (st.ringing.length) render(st.ringing[0]);
      else if (!st.localRing) hideCard();
      tickChip();
      schedule(st.ringing.length ? RING_MS : IDLE_MS);
    }).catch(function () { schedule(IDLE_MS * 2); });
  }

  window.WrenAlarms = {
    refresh: function () { schedule(50); },
    addLocalTimer: addLocal,
    getRooms: function () { return rooms(); },
    setRooms: function (csv) { lset('wrenAlarmRooms', csv || ''); schedule(50); },
  };
  // bughunt-1124: the server refuses every portal but Nest and Roost (403 forbidden_portal),
  // so on Seed (HR) each page load spent one request and printed one console error just to
  // learn that. Do not poll at all where the answer is known.
  function offPortal() { var p = document.body && document.body.dataset.portal; return p === 'hr' || p === 'parents' || /^(hr|parents)\./.test(location.hostname); }
  function go() { if (offPortal()) { st.stopped = true; return; } schedule(1500); }
  function boot() { if (document.body) go(); else document.addEventListener('DOMContentLoaded', go); }
  boot();
})();
