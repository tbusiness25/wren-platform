/* b712 — Seed: "My shifts" (own next two weeks), "Whole rota" (read only), add to calendar, and the
 * phone opt-in. Mounts into #rota-mine (data-whole="1" adds the whole-rota view). Published rotas only. */
(function () {
  'use strict';
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var day = function (d) { return new Date(d + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }); };
  var iso = function (d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  var shiftDays = function (d, n) { var x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return iso(x); };
  var plus = function (t, m) { var p = t.split(':'), x = Number(p[0]) * 60 + Number(p[1]) + m; return String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0'); };

  var CSS = '.rs{color:var(--c-text);min-width:0}.rs h2{margin:0;font-size:1rem}.rs .rs-muted{color:var(--c-muted);font-size:.82rem;line-height:1.45}'
    + '.rs ul{list-style:none;margin:8px 0;padding:0}.rs li{padding:9px 0;border-top:1px solid var(--c-border);display:flex;gap:12px}'
    + '.rs .rs-day{min-width:92px;font-weight:700;font-size:.86rem}.rs .rs-what{flex:1;min-width:0;overflow-wrap:anywhere}.rs .rs-time{font-weight:700}'
    + '.rs .rs-flag{display:inline-block;font-size:.7rem;font-weight:800;border:2px solid var(--c-warn);border-radius:6px;padding:0 6px;margin-right:6px;color:var(--c-text)}'
    + '.rs .rs-acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}.rs button{min-height:44px;padding:8px 14px;border-radius:10px;border:1px solid var(--c-border);background:var(--c-surface);color:var(--c-text);font-weight:700;font-size:.86rem;cursor:pointer}'
    + '.rs a.rs-link{min-height:44px;display:inline-flex;align-items:center;padding:8px 14px;border-radius:10px;border:1px solid var(--c-border);color:var(--c-text);font-weight:700;font-size:.86rem;text-decoration:none}'
    + '.rs button[aria-pressed="true"]{border:2px solid var(--c-blue)}.rs .rs-me{background:color-mix(in srgb,var(--c-blue) 14%,var(--c-surface));border-radius:8px;padding:2px 6px}'
    + '.rs .rs-room{margin:10px 0 2px;font-weight:800;font-size:.86rem}.rs .rs-p{font-size:.86rem;padding:3px 0;overflow-wrap:anywhere}';

  function shiftLine(s) {
    var what;
    if (s.removed) what = '<span class="rs-time">Not working</span>';
    else if (s.away) what = '<span class="rs-time">Away</span>';
    else {
      what = '<span class="rs-time">' + esc(s.start) + '–' + esc(s.end) + '</span> · ' + esc(s.room || 'Room to be confirmed')
        + '<div class="rs-muted">' + (s.lunch ? 'Lunch ' + esc(s.lunch) + '–' + plus(s.lunch, s.lunch_mins) : s.lunch_mins ? s.lunch_mins + ' minute break' : 'No break')
        + (s.covers || []).map(function (c) { return ' · ' + esc(c.room) + ' ' + esc(c.from) + '–' + esc(c.to); }).join('') + '</div>';
    }
    var ch = s.changed ? '<div class="rs-muted"><span class="rs-flag">Changed</span>' + esc(s.changed.old) + ' → ' + esc(s.changed.new) + '</div>' : '';
    return '<li data-date="' + esc(s.date) + '"><span class="rs-day">' + esc(day(s.date)) + '</span><span class="rs-what">' + what + ch + '</span></li>';
  }

  async function calendar(btn) {
    btn.disabled = true;
    try {
      var token = (Wren.getToken && Wren.getToken()) || sessionStorage.getItem('wrenToken') || localStorage.getItem('wrenToken');
      var r = await fetch('/api/rota/staff-view/mine.ics', { headers: { Authorization: 'Bearer ' + token } });
      if (!r.ok) throw new Error('Could not make the calendar file');
      var a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = 'my-shifts.ics';
      document.body.appendChild(a); a.click(); a.remove();
    } catch (e) { alert(e.message); }
    btn.disabled = false;
  }

  var canPush = function () { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; };
  var b64 = function (s) { var pad = '='.repeat((4 - s.length % 4) % 4); var raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, function (c) { return c.charCodeAt(0); }); };
  async function pushState(el) {
    var note = el.querySelector('[data-push-note]'), btn = el.querySelector('[data-rs="push"]');
    if (!note) return;
    if (!canPush()) { btn.hidden = true; note.textContent = 'To get rota messages on this phone, add Seed to the home screen first and open it from there.'; return; }
    if (Notification.permission === 'denied') { btn.hidden = true; note.textContent = 'Notifications are blocked for Seed in this phone’s settings.'; return; }
    try {
      var reg = Notification.permission === 'granted' ? await navigator.serviceWorker.getRegistration('/') : null;
      if (reg && await reg.pushManager.getSubscription()) { btn.hidden = true; note.textContent = 'This device is set up for notifications from Seed.'; }
    } catch (e) { /* leave the button */ }
  }
  async function subscribe(el, btn) {
    var note = el.querySelector('[data-push-note]');
    btn.disabled = true;
    try {
      await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      if ((await Notification.requestPermission()) !== 'granted') { note.textContent = 'Notifications were not allowed.'; btn.disabled = false; return; }
      var reg = await navigator.serviceWorker.ready;
      var sub = await reg.pushManager.getSubscription();
      if (!sub) {
        var k = await Wren.api('/api/notifications/vapid-public-key');
        if (!k || !k.key) throw new Error('Notifications are not set up on this server.');
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(k.key) });
      }
      await Wren.api('/api/notifications/push-subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub, user_agent: navigator.userAgent }) });
      btn.hidden = true; note.textContent = 'This device is set up for notifications from Seed.';
    } catch (e) { note.textContent = (e && (e.message || e.error)) || 'That did not work.'; btn.disabled = false; }
  }

  async function whole(el, week) {
    var box = el.querySelector('[data-whole]');
    box.innerHTML = '<p class="rs-muted">Loading…</p>';
    try {
      var d = await Wren.api('/api/rota/staff-view/whole' + (week ? '?week=' + week : ''));
      var nav = '<div class="rs-acts"><button type="button" data-rs="week" data-week="' + shiftDays(d.week_start, -7) + '" aria-label="Previous week">←</button>'
        + '<strong style="align-self:center">Week of ' + esc(day(d.week_start)) + '</strong>'
        + '<button type="button" data-rs="week" data-week="' + shiftDays(d.week_start, 7) + '" aria-label="Next week">→</button></div>';
      if (!d.published) { box.innerHTML = nav + '<p class="rs-muted">This week is not published yet. Rotas are out by 6 pm on the Friday before.</p>'; return; }
      box.innerHTML = nav + (d.being_edited ? '<p class="rs-muted">Being changed: this is the last published version.</p>' : '')
        + d.days.map(function (x) {
          return '<ul><li><span class="rs-day">' + esc(day(x.date)) + '</span><span class="rs-what">' + (x.closed ? esc(x.closed) : x.rooms.map(function (r) {
            return '<div class="rs-room">' + esc(r.room) + '</div>' + (r.people.length ? r.people.map(function (p) {
              return '<div class="rs-p"><span' + (p.me ? ' class="rs-me"' : '') + '>' + esc(p.me ? 'You' : p.name) + '</span> ' + esc(p.start) + '–' + esc(p.end) + (p.lunch ? ' · lunch ' + esc(p.lunch) : '')
                + p.covers.map(function (c) { return ' · ' + esc(c.room) + ' ' + esc(c.from) + '–' + esc(c.to); }).join('') + '</div>';
            }).join('') : '<div class="rs-muted">Nobody listed</div>');
          }).join('')) + '</span></li></ul>';
        }).join('');
    } catch (e) { box.innerHTML = '<p class="rs-muted">The rota could not be loaded.</p>'; }
  }

  async function mount() {
    var el = document.getElementById('rota-mine');
    if (!el || el.dataset.ready || !window.Wren || !Wren.api) return;
    el.dataset.ready = '1';
    if (!document.getElementById('rs-css')) { var st = document.createElement('style'); st.id = 'rs-css'; st.textContent = CSS; document.head.appendChild(st); }
    var d;
    try { d = await Wren.api('/api/rota/staff-view/mine'); }
    catch (e) { el.hidden = true; el.style.display = 'none'; return; }
    var full = el.dataset.whole === '1' && d.whole === true;   // staff see their own hours unless the office shares the whole rota (1827)
    var waiting = d.weeks.filter(function (w) { return !w.published && w.week_start >= d.from; });
    el.classList.add('rs'); el.hidden = false; el.style.display = '';
    el.innerHTML = '<h2>My shifts</h2><div class="rs-muted">The next two weeks, from the published rota.</div>'
      + (full ? '<div class="rs-acts" role="group" aria-label="Which rota"><button type="button" data-rs="tab" data-tab="mine" aria-pressed="true">My shifts</button><button type="button" data-rs="tab" data-tab="whole" aria-pressed="false">Whole rota</button></div>' : '')
      + '<div data-mine>' + (d.shifts.length ? '<ul>' + d.shifts.map(shiftLine).join('') + '</ul>' : '<p class="rs-muted">No published shifts in the next two weeks.</p>')
      + (d.weeks.some(function (w) { return w.being_edited; }) ? '<p class="rs-muted">A week is being changed: you are seeing the last published version.</p>' : '')
      + (waiting.length ? '<p class="rs-muted">Not published yet: ' + waiting.map(function (w) { return 'week of ' + esc(day(w.week_start)); }).join(', ') + '.</p>' : '')
      + '<div class="rs-acts">' + (full || d.whole !== true ? '' : '<a class="rs-link" href="/my-shifts.html?whole=1">Whole rota</a>')
      + '<button type="button" data-rs="ics">Add to my calendar</button><button type="button" data-rs="push">Notify this phone</button></div>'
      + '<p class="rs-muted">' + (d.push_on ? 'When the rota is published you get your own shifts on your phone.' : 'Rota messages with your shifts are not switched on yet. You can set this phone up now.') + '</p>'
      + '<p class="rs-muted" data-push-note></p></div>'
      + (full ? '<div data-whole hidden></div>' : '');
    el.addEventListener('click', function (e) {
      var b = e.target.closest('[data-rs]'); if (!b) return;
      var a = b.dataset.rs;
      if (a === 'ics') calendar(b);
      else if (a === 'push') subscribe(el, b);
      else if (a === 'week') whole(el, b.dataset.week);
      else if (a === 'tab') {
        var w = b.dataset.tab === 'whole';
        el.querySelectorAll('[data-rs="tab"]').forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); });
        el.querySelector('[data-mine]').hidden = w; el.querySelector('[data-whole]').hidden = !w;
        if (w) whole(el);
      }
    });
    pushState(el);
    if (full && new URLSearchParams(location.search).get('whole') === '1') el.querySelector('[data-tab="whole"]').click();
  }
  document.addEventListener('wren:ready', mount);
  window.addEventListener('load', mount);
})();
