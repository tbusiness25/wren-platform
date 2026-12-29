/* wren-core.js v20260515
 * Shared Wren API — loaded by wren-app-shell.js and (future) wren-shell-v2.js.
 * Defines window.Wren: api, toast, modal, confirm, drawer, actionSheet, logout, etc.
 * No shell chrome here — only helpers shared across all shell variants.
 */
;(function () {
  'use strict';

  window.Wren = window.Wren || {};
  const W = window.Wren;

  const TOKEN_KEY = 'wrenToken';
  const USER_KEY  = 'wrenUser';

  // which screens were open and what failed, kept in this tab for a bug report (wren-trail.js says exactly what)
  if (!window.WrenTrail && !document.querySelector('script[src^="/js/wren-trail.js"]')) {
    const _tr = document.createElement('script'); _tr.src = '/js/wren-trail.js?v=1224'; (document.head || document.documentElement).appendChild(_tr);
  }

  // a file saved from inside a frame, on an iPhone: the outer page does it (wren-frame-saves.js says why)
  if (window.self !== window.top && !window.__wrenFrameSaves && !document.querySelector('script[src^="/js/wren-frame-saves.js"]')) {
    const _fs = document.createElement('script'); _fs.src = '/js/wren-frame-saves.js?v=1'; (document.head || document.documentElement).appendChild(_fs);
  }

  W.edition   = document.querySelector('meta[name="wren-edition"]')?.content || 'ladn';
  W.TOKEN_KEY = TOKEN_KEY;
  W.USER_KEY  = USER_KEY;


  // ── device_required — make the silent 403 impossible to miss ─────────────────
  // The EY portal gates the WHOLE /api prefix on an enrolment token
  // (server-unified.js `app.use('/api', _deviceGate(...))`). Until 2026-09-04
  // nothing in the frontend looked at that 403, so a tablet whose token had been
  // cleared just... stopped working: pages rendered empty, diary entries looked
  // saved and were not, photos vanished after upload. Five tablets sat like that
  // for five weeks and it was reported as "diaries not saving".
  // A save that is not happening must never look like a save that happened.
  function wrenShowDeviceBlocked() {
    if (document.getElementById('wren-device-blocked')) return;   // once per page
    var bar = document.createElement('div');
    bar.id = 'wren-device-blocked';
    bar.setAttribute('role', 'alert');
    bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;' +
      'background:#b91c1c;color:#fff;padding:14px 18px;font:600 15px/1.45 system-ui,sans-serif;' +
      'box-shadow:0 2px 12px rgba(0,0,0,.35);display:flex;gap:14px;align-items:center;' +
      'flex-wrap:wrap;justify-content:center;text-align:center';
    bar.innerHTML =
      '<span>⚠️ This device is not set up for Wren — <u>nothing you save here is being kept</u>.</span>' +
      '<a href="/ey/enrol-device" style="background:#fff;color:#b91c1c;padding:7px 14px;' +
      'border-radius:8px;text-decoration:none;font-weight:700;white-space:nowrap">Set this device up</a>' +
      '<span style="font-weight:400;opacity:.9">A manager or deputy needs to sign in on this device.</span>';
    (document.body || document.documentElement).appendChild(bar);
    try {
      var pad = parseInt(getComputedStyle(document.body).paddingTop, 10) || 0;
      document.body.style.paddingTop = (pad + bar.offsetHeight) + 'px';
    } catch (_) { /* styling only */ }
  }

  // ── stop asking once told (24 Dec 2026, reports 72, 108 to 110, 115 to 120) ──
  // On a device that is not set up, every page kept asking the same questions in the background (unread count, messages,
  // the doorbell, the usage beacon): dozens of refusals a day, filed as ten separate faults. Once an address has answered
  // "device_required", the same background question gets that same answer here for five minutes, without asking the
  // server. The red bar above still tells the person. Asked again at once when the device is set up or somebody else
  // signs in. A save is NEVER answered here: only GETs and the usage beacon, which holds nothing anyone typed.
  const DEV_NO = 'wrenDeviceNo', DEV_NO_MS = 5 * 60000;
  function _devWho() { let d = '', u = ''; try { d = localStorage.getItem('wrenDevice') || ''; } catch (_) {} try { u = (JSON.parse(sessionStorage.getItem(USER_KEY) || '{}') || {}).id || ''; } catch (_) {} return d.slice(-8) + '/' + u; }
  function _devNo() { try { const n = JSON.parse(sessionStorage.getItem(DEV_NO) || 'null'); return n && n.who === _devWho() ? n : { who: _devWho(), at: {} }; } catch (_) { return { who: '', at: {} }; } }
  if (window.fetch && !window.fetch._devQuiet) {
    const _ask = window.fetch;
    const quiet = function (input, init) {
      let path = '', method = 'GET';
      try {
        const u = new URL(typeof input === 'string' ? input : (input && input.url) || String(input), location.href);
        method = String((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
        if (u.origin === location.origin && u.pathname.indexOf('/api/') === 0 && u.pathname.indexOf('/api/auth/') !== 0 && (method === 'GET' || u.pathname === '/api/audit/beacon')) path = method + ' ' + u.pathname;
      } catch (_) {}
      if (!path) return _ask.apply(this, arguments);
      const at = _devNo().at[path];
      if (at && Date.now() - at < DEV_NO_MS) return Promise.resolve(new Response(JSON.stringify({ error: 'device_required', message: 'This device is not set up for Wren.' }), { status: 403, headers: { 'Content-Type': 'application/json' } }));
      const who = _devWho();     // who asked: an answer that comes back after the device was set up must not count against it
      return _ask.apply(this, arguments).then(function (r) {
        if (r.status === 403) r.clone().json().then(function (d) {
          if (!d || d.error !== 'device_required' || who !== _devWho()) return;
          const n = _devNo(); n.at[path] = Date.now(); try { sessionStorage.setItem(DEV_NO, JSON.stringify(n)); } catch (_) {}
        }).catch(function () {});
        return r;
      });
    };
    quiet._devQuiet = true; window.fetch = quiet;
  }

  // ── totp_required — same flood as device_required, different gate ────────────
  // weeklybugs-20261030: mirrors wrenShowDeviceBlocked for the two-factor scope gate
  // (server-unified.js b491) — a 'totp_only'/'totp_enroll_required' token 403s every
  // /api call outside /api/auth/*, so W.api callers need the same "once per page" banner.
  // See the fuller comment on wrenShowTotpRequired in wren-shell-v2.js.
  function wrenShowTotpRequired(d) {
    if (document.getElementById('wren-totp-required')) return;
    var bar = document.createElement('div');
    bar.id = 'wren-totp-required';
    bar.setAttribute('role', 'alert');
    bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;' +
      'background:#b45309;color:#fff;padding:14px 18px;font:600 15px/1.45 system-ui,sans-serif;' +
      'box-shadow:0 2px 12px rgba(0,0,0,.35);display:flex;gap:14px;align-items:center;' +
      'flex-wrap:wrap;justify-content:center;text-align:center';
    bar.innerHTML =
      '<span>' + ((d && d.message) || 'Finish two-factor sign-in before continuing.') + '</span>' +
      '<a href="/totp-setup.html" style="background:#fff;color:#b45309;padding:7px 14px;' +
      'border-radius:8px;text-decoration:none;font-weight:700;white-space:nowrap">Finish set-up</a>';
    (document.body || document.documentElement).appendChild(bar);
    try {
      var pad = parseInt(getComputedStyle(document.body).paddingTop, 10) || 0;
      document.body.style.paddingTop = (pad + bar.offsetHeight) + 'px';
    } catch (_) { /* styling only */ }
  }

  // ── authHeaders — the ONE place Authorization + X-Wren-Device get built ───────
  // b495: raw fetch() calls across ~30 EY-loaded files each rolled their own
  // Authorization-only header object, so none of them sent X-Wren-Device — on an
  // enrolled tablet every one of those calls 403'd with device_required (silently,
  // since only W.api knew to show wrenShowDeviceBlocked()). Anything that can't go
  // through W.api (FormData uploads, blob/image fetches, non-JSON responses) should
  // call Wren.authHeaders() instead of hand-building headers.
  W.authHeaders = function (extra) {
    const token = sessionStorage.getItem(TOKEN_KEY);
    const deviceToken = localStorage.getItem('wrenDevice') || '';
    return Object.assign({},
      token ? { Authorization: 'Bearer ' + token } : {},
      deviceToken ? { 'X-Wren-Device': deviceToken } : {},
      extra || {});
  };

  // b582 (2026-11-11): a device token within 21 days of its own 90-day expiry
  // comes back with a fresh one in this response header (editions/ladn/
  // server-unified.js's _deviceOk) — store it over the old one so a tablet that
  // keeps being used never actually reaches its expiry. Silent; no UI, no retry
  // needed, because the OLD token the request was just sent with is still valid.
  function _storeRenewedDevice(r) {
    try {
      const fresh = r && r.headers && r.headers.get && r.headers.get('X-Wren-Device-Renewed');
      if (fresh) localStorage.setItem('wrenDevice', fresh);
    } catch (e) { /* localStorage can throw in some contexts — never block on it */ }
  }

  // ── api — JSON fetch with Bearer token, device token, 401 → logout ────────────────
  // b591b (2026-11-12): /ey/evacuation can be opened with nobody signed in (the fire-
  // exit button on the Nest sign-in screen, or a cold-offline reload that has neither
  // a network response nor a cached page). A 401 from ITS OWN roster call, or from any
  // background poll that happens to fire on the same page (notifications, the evac
  // cache refresher, the doorbell watcher, etc.), must never bounce this one page back
  // to /login.html — that would throw away the whole reason it works with no sign-in.
  // Every other page keeps the exact previous behaviour.
  W.api = function (url, opts = {}) {
    opts.headers = Object.assign({}, opts.headers, { 'Content-Type': 'application/json' }, W.authHeaders());
    if (opts.body && typeof opts.body !== 'string') opts.body = JSON.stringify(opts.body);
    return fetch(url, opts).then(r => {
      _storeRenewedDevice(r);
      if (r.status === 401) {
        if (location.pathname !== '/ey/evacuation') { W.logout(); return; }
        return Promise.reject({ status: 401 });
      }
      if (!r.ok) return r.json().catch(() => ({})).then(d => {
        if (r.status === 403 && d && d.error === 'device_required') wrenShowDeviceBlocked();
        if (r.status === 403 && d && d.error === 'totp_required') wrenShowTotpRequired(d);
        // 27 Dec 2026: the server says why in `error`; most pages print `message`, and showed "Failed: undefined". Both now carry the words.
        return Promise.reject(Object.assign({}, d, { status: r.status }, d && !d.message && typeof d.error === 'string' ? { message: d.error } : null));
      });
      return r.json();
    });
  };

  // ── download — fetch an AUTHENTICATED file (PDF etc.) and save it ─────────────
  // bughunt-1124: Nest pages (termly update, two-year check + review) call
  // Wren.download(), but it only existed in wren-shell-v2.js (Roost), so on every
  // EY page the PDF button threw "Wren.download is not a function" and did nothing.
  // Same shape as shell-v2's: Bearer + X-Wren-Device headers, server names the file.
  if (typeof W.download !== 'function') W.download = function (url, filename) {
    return fetch(url, { headers: W.authHeaders() }).then(function (r) {
      _storeRenewedDevice(r);
      if (r.status === 401) { W.logout(); return Promise.reject({ error: 'Unauthorised' }); }
      if (!r.ok) {
        return r.json().catch(function () { return { error: 'That file could not be produced (' + r.status + ').' }; })
          .then(function (d) {
            if (r.status === 403 && d && d.error === 'device_required') wrenShowDeviceBlocked();
            return Promise.reject(d);
          });
      }
      var name = filename || 'download';
      var cd = r.headers.get('Content-Disposition') || '';
      var m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
      if (m) { try { name = decodeURIComponent(m[1]); } catch (e) { name = m[1]; } }
      return r.blob().then(function (blob) {
        var href = URL.createObjectURL(blob);
        // 27 Dec 2026: from inside a frame Safari saves nothing and says nothing (its frame rule): ask from the outer page.
        var d = document; try { if (window.top.document.body) d = window.top.document; } catch (e) { /* framed by another site */ }
        var a = d.createElement('a');
        a.href = href; a.download = name; a.rel = 'noopener';
        d.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(href); }, 30000);
      });
    });
  };

  // ── purgeOldIDBDays — one shared "keep only today" helper ─────────────────────
  // b591c (2026-11-12): wren-register-cache, wren-nappy-cache and wren-evac kept
  // every day's saved copy forever (new day = new key, old ones never cleaned up).
  // Every IndexedDB store this touches is keyed by a plain YYYY-MM-DD `date`
  // string (see evacuation.html, register.html, diary.html, wren-evac-cache.js) —
  // one generic cursor sweep works for all of them. Opens its own connection
  // (version must match whatever created the DB) and resolves once every named
  // store has been swept; never throws.
  W.purgeOldIDBDays = function (dbName, version, storeNames, todayKey) {
    return new Promise(function (resolve) {
      if (!('indexedDB' in window)) { resolve(); return; }
      var req;
      try { req = indexedDB.open(dbName, version); } catch (e) { resolve(); return; }
      // Whichever of this helper or the page's own open() runs first creates the
      // stores — IndexedDB only fires onupgradeneeded once per version. Every
      // store this helper is used for is keyPath:'date' (see callers), so
      // creating it here if missing is exactly what the page's own open() would
      // have done; nothing to purge the first time either way.
      req.onupgradeneeded = function (e) {
        var db = e.target.result;
        (storeNames || []).forEach(function (name) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'date' });
        });
      };
      req.onsuccess = function (e) {
        var db = e.target.result;
        var names = (storeNames || []).filter(function (n) { return db.objectStoreNames.contains(n); });
        Promise.all(names.map(function (name) {
          return new Promise(function (res) {
            try {
              var store = db.transaction(name, 'readwrite').objectStore(name);
              var cReq = store.openCursor();
              cReq.onsuccess = function (ev) {
                var cur = ev.target.result;
                if (!cur) { res(); return; }
                if (cur.key !== todayKey) cur.delete();
                cur.continue();
              };
              cReq.onerror = function () { res(); };
            } catch (_) { res(); }
          });
        })).then(function () { db.close(); resolve(); });
      };
      req.onerror = function () { resolve(); };
    });
  };

  // ── Token / user storage ──────────────────────────────────────────────────────
  W.showDeviceBlocked = wrenShowDeviceBlocked;

  W.getToken = function () { return sessionStorage.getItem(TOKEN_KEY); };
  W.getUser  = function () {
    try { return JSON.parse(sessionStorage.getItem(USER_KEY)) || null; }
    catch { return null; }
  };
  W.setUser  = function (u) { sessionStorage.setItem(USER_KEY, JSON.stringify(u)); };
  W.logout   = function () {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(USER_KEY);
    sessionStorage.removeItem('wrenOffWifi');   // the key that seals what is kept off Wi-Fi goes with the sign-in (wren-off-wifi.js)
    const ret = encodeURIComponent(location.pathname + location.search);
    location.href = '/login.html?return=' + ret;
  };
  // ── confirmLogout — USER-INITIATED sign out (EyLog parity, 2026-07-29) ─────────
  // Signing out is deliberate: always confirm first so a stray tap / Back press
  // can't drop a shared tablet back to the PIN screen. AUTOMATIC logouts (a 401 in
  // W.api, the idle-timeout in the app shell) must keep calling W.logout() directly —
  // do NOT route those through here (nobody is present to click "Yes").
  W.confirmLogout = function (message) {
    return W.confirm(message || 'Are you sure you want to log out?').then(function (ok) {
      if (ok) W.logout();
      return ok;
    });
  };

  // ── navigate — MPA path navigation (consistent cross-shell API) ───────────────
  W.navigate = function (path) { location.href = path; };

  // ── toast — lightweight stacked notification ──────────────────────────────────
  // Verbatim from wren-shell-v2.js
  W.toast = function (message, type = 'info', duration = 3500) {
    let container = document.getElementById('wren-toasts');
    if (!container) {
      container = document.createElement('div');
      container.id = 'wren-toasts';
      document.body.appendChild(container);
    }
    const icons = { success: '✓', error: '✕', warning: '⚠', info: 'ℹ' };
    const toast = document.createElement('div');
    toast.className = `wren-toast wren-toast-${type}`;
    toast.innerHTML = `<span class="toast-icon">${icons[type] || 'ℹ'}</span><span>${message}</span>`;
    container.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('visible'));
    setTimeout(() => {
      toast.classList.remove('visible');
      setTimeout(() => toast.remove(), 300);
    }, duration);
  };

  W.modal = function (title, content, buttons = [], opts = {}) {
    return new Promise(resolve => {
      if (!opts.over) document.querySelectorAll('.wren-modal-overlay').forEach(el => el.remove());
      const overlay = document.createElement('div');
      overlay.className = 'wren-modal-overlay';
      const btnHtml = buttons.map((b, i) =>
        `<button class="btn ${b.class || 'btn-ghost'}" data-idx="${i}">${b.label}</button>`
      ).join('');
      overlay.innerHTML = `
        <div class="wren-modal" role="dialog" aria-modal="true" aria-labelledby="wren-modal-title">
          <div class="modal-header">
            <span class="modal-title" id="wren-modal-title">${title}</span>
            <button class="modal-close" aria-label="Close">✕</button>
          </div>
          <div class="modal-body">${typeof content === 'string' ? content : ''}</div>
          ${buttons.length ? `<div class="modal-footer">${btnHtml}</div>` : ''}
        </div>`;
      if (typeof content !== 'string' && content instanceof Element) {
        overlay.querySelector('.modal-body').appendChild(content);
      }
      document.body.appendChild(overlay);
      requestAnimationFrame(() => overlay.classList.add('open'));

      function _close(idx) {
        overlay.classList.remove('open');
        setTimeout(() => overlay.remove(), 200);
        resolve(idx == null ? null : idx);
      }

      overlay.querySelector('.modal-close').onclick = () => _close(null);
      overlay.addEventListener('click', e => { if (e.target === overlay) _close(null); });
      buttons.forEach((b, i) => {
        const _btn = overlay.querySelector(`[data-idx="${i}"]`);
        _btn.onclick = () => {
          /* bughunt2-1124: an async action (close:false) keeps its button disabled until it settles — a double tap on Save made two enquiries — and a rejected action says so instead of failing silently. */
          if (_btn.disabled) return;
          const _r = typeof b.action === 'function' ? b.action() : null;
          if (_r && typeof _r.then === 'function') {
            _btn.disabled = true;
            _r.then(null, (err) => { try { window.Wren && Wren.toast && Wren.toast((err && (err.error || err.message)) || 'That did not save — please try again', 'error'); } catch (_) {} })
              .then(() => { _btn.disabled = false; });
          }
          if (b.close !== false) _close(i);
        };
      });
    });
  };

  // ── confirm — convenience wrapper ─────────────────────────────────────────────
  W.confirm = function (message) {
    return W.modal('Confirm', message, [
      { label: 'Cancel' },
      { label: 'Yes', class: 'btn-primary' },
    ]).then(i => i === 1);
  };

  // ── drawer — open a slide-in drawer built by app-shell ────────────────────────
  // App-shell creates #wren-app-drawer-left (and -right if needed).
  // Core only opens/closes them by toggling .open class.
  W.drawer = function (side, content) {
    const drawer   = document.getElementById(`wren-app-drawer-${side}`);
    const backdrop = document.getElementById('wren-app-drawer-backdrop');
    if (!drawer) return;
    if (content) {
      const body = drawer.querySelector('.wren-app-drawer-body') || drawer;
      if (typeof content === 'string') body.innerHTML = content;
      else if (content instanceof Element) body.appendChild(content);
    }
    requestAnimationFrame(() => {
      if (backdrop) backdrop.classList.add('open');
      drawer.classList.add('open');
      drawer.setAttribute('aria-hidden', 'false');
    });
  };

  W.closeDrawer = function (side) {
    const sel = side ? `#wren-app-drawer-${side}` : '.wren-app-drawer';
    document.querySelectorAll(sel).forEach(d => {
      d.classList.remove('open');
      d.setAttribute('aria-hidden', 'true');
    });
    const backdrop = document.getElementById('wren-app-drawer-backdrop');
    if (backdrop) backdrop.classList.remove('open');
  };

  // ── actionSheet — open bottom sheet built by app-shell ───────────────────────
  // items: [{icon, label, onClick}]
  W.actionSheet = function (items) {
    const sheet    = document.getElementById('wren-action-sheet');
    const grid     = document.getElementById('wren-action-sheet-grid');
    const backdrop = document.getElementById('wren-action-sheet-backdrop');
    if (!sheet) return;
    if (grid && Array.isArray(items)) {
      grid.innerHTML = items.map((item, i) =>
        `<button class="wren-app-action-sheet-item" data-as-idx="${i}">
          <span class="wren-app-action-sheet-item-icon" aria-hidden="true" data-wren-icon="${(window.WrenIcons && WrenIcons.keyFor(item.label)) || ''}">${item.icon || ''}</span>
          <span>${item.label}</span>
        </button>`
      ).join('');
      if (window.WrenIcons) WrenIcons.hydrate(grid);
      grid.querySelectorAll('[data-as-idx]').forEach(btn => {
        const idx = parseInt(btn.dataset.asIdx, 10);
        btn.addEventListener('click', () => {
          W.closeActionSheet();
          if (typeof items[idx]?.onClick === 'function') items[idx].onClick();
        });
      });
    }
    requestAnimationFrame(() => {
      if (backdrop) backdrop.classList.add('open');
      sheet.classList.add('open');
      sheet.setAttribute('aria-hidden', 'false');
    });
  };

  W.closeActionSheet = function () {
    const sheet    = document.getElementById('wren-action-sheet');
    const backdrop = document.getElementById('wren-action-sheet-backdrop');
    if (sheet)    { sheet.classList.remove('open');    sheet.setAttribute('aria-hidden', 'true'); }
    if (backdrop) backdrop.classList.remove('open');
  };

  // ── Device helpers ────────────────────────────────────────────────────────────
  W.isMobile = function () { return window.matchMedia('(max-width: 767px)').matches; };
  W.isTablet = function () { return window.matchMedia('(min-width: 768px) and (max-width: 1023px)').matches; };

})();

// ── b164 (2026-07-27): activity beacons — page views, clicks, session end ─────
// Feeds POST /api/audit/beacon so the manager's audit/usage page can answer
// "how long are staff using it, and are they using it correctly?". Batched
// (15s / 20 events / pagehide), fire-and-forget, no-ops when signed out.
(function () {
  var q = [], t0 = Date.now(), flushTimer = null;
  // 2026-10-29 (log-watch 8/9): a view-as session is read-only and a two-factor set-up or
  // challenge token only reaches /api/auth/*, so both get a 403 here by design — and the
  // clicks aren't the signed-in person's to record. Don't send for either.
  function tok() {
    var t = null;
    try { t = sessionStorage.getItem('wrenToken'); } catch (e) { return null; }
    if (!t || (window.__wrenViewAs && window.__wrenViewAs.active)) return null;
    try {
      var p = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      if (p && (p.vas || p.scope === 'totp_only' || p.scope === 'totp_enroll_required')) return null;
    } catch (e) { /* not a JWT we can read — send as before */ }
    return t;
  }
  function flush() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    var t = tok();
    if (!q.length || !t) { q = []; return; }
    var events = q.splice(0, 50);
    try {
      var dev = (function () { try { return localStorage.getItem('wrenDevice') || ''; } catch (e) { return ''; } })();
      fetch('/api/audit/beacon', {
        method: 'POST', keepalive: true,
        headers: Object.assign({ 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + t }, dev ? { 'X-Wren-Device': dev } : {}),
        body: JSON.stringify({ events: events })
      }).catch(function () {});
    } catch (e) { /* never break the page */ }
  }
  function push(ev) {
    if (!tok()) return;
    q.push(ev);
    if (q.length >= 20) flush();
    else if (!flushTimer) flushTimer = setTimeout(flush, 15000);
  }
  push({ t: 'page_view', page: location.pathname });
  document.addEventListener('wren:section-loaded', function (e) {
    push({ t: 'page_view', page: '/admin/' + ((e.detail && e.detail.section) || '') });
  });
  document.addEventListener('click', function (e) {
    var el = e.target && e.target.closest && e.target.closest('a,button,[role="button"],[role="tab"]');
    if (!el) return;
    // b345: anything inside [data-no-audit] is never recorded. The anonymous "tell management"
    // card uses it — a click label logged against the signed-in person would name the writer.
    if (el.closest('[data-no-audit]')) return;
    var label = (el.getAttribute('aria-label') || el.title || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 48);
    if (!label) label = el.id || (el.className && String(el.className).slice(0, 30)) || '?';
    push({ t: 'click', label: label, page: location.pathname });
  }, true);
  window.addEventListener('pagehide', function () {
    push({ t: 'session_end', page: location.pathname, dur_s: (Date.now() - t0) / 1000 });
    flush();
  });

  // ── b551 (2026-11-04): accuracy heartbeat for the staff-usage rollup — one 'ui'
  // event per 60s while the tab is VISIBLE and there was input in the last 2 minutes,
  // so time-on-page isn't idle-capped away between navigation/clicks. Counts only:
  // path + timestamp — never a keystroke, field value or any page content.
  var _lastInput = Date.now();
  ['keydown', 'mousedown', 'touchstart', 'scroll'].forEach(function (evt) {
    document.addEventListener(evt, function () { _lastInput = Date.now(); }, { passive: true, capture: true });
  });
  setInterval(function () {
    if (document.visibilityState !== 'visible') return;
    if (Date.now() - _lastInput > 120000) return;
    push({ t: 'heartbeat', page: location.pathname });
  }, 60000);
})();

// ── fledge-off (2026-10-26): the Fledge switch on every page this core serves ──
// public/js/wren-fledge.js is the one browser reader of ladn.settings.fledge_enabled
// (via /api/features/public). Pages with Fledge markup load it in <head> themselves so
// it is in place before paint; this makes sure every other page has it too.
;(function () {
  if (window.WrenFledge || document.getElementById('wren-fledge-js')) return;
  var s = document.createElement('script');
  s.id = 'wren-fledge-js';
  s.src = '/js/wren-fledge.js?v=fledgeoff1';
  (document.head || document.documentElement).appendChild(s);
})();

// ── b576 (2026-11-10, staff feedback #59) — spellcheck + predictive text on
// every free-text box. Audited: 231 textarea/text-input fields across the EY
// portal (observations, accident/incident forms, etc.) and exactly ONE already
// had spellcheck/autocorrect/autocapitalize set. None were blocked by a custom
// widget suppressing the Android keyboard (no inputmode="none", no
// contenteditable, no readonly-as-trick anywhere) — the gap was simply that
// nobody had set the attributes. Fixed once, here, instead of in ~20 HTML
// files. A field opts out with data-no-spellcheck (a short code/reference box
// — car registration, a police/fire reference — where autocorrect would only
// get in the way); a genuinely readonly field (e.g. the b576 clock-picker's
// own display input) is skipped automatically. A MutationObserver covers
// fields a page builds after load — most of this portal's own forms do.
;(function () {
  function wire(el) {
    if (!el || el.getAttribute('data-spellcheck-wired')) return;
    var isTextarea = el.tagName === 'TEXTAREA';
    var isTextInput = el.tagName === 'INPUT' && (el.type === 'text' || el.type === 'search');
    if (!isTextarea && !isTextInput) return;
    if (el.hasAttribute('data-no-spellcheck') || el.readOnly) return;
    el.setAttribute('data-spellcheck-wired', '1');
    el.setAttribute('spellcheck', 'true');
    if (!el.hasAttribute('autocorrect'))    el.setAttribute('autocorrect', 'on');
    if (!el.hasAttribute('autocapitalize')) el.setAttribute('autocapitalize', 'sentences');
    if (!el.hasAttribute('lang'))           el.setAttribute('lang', 'en-GB');
  }
  function sweep(root) {
    try { (root || document).querySelectorAll('textarea, input[type="text"], input[type="search"]').forEach(wire); }
    catch (e) {}
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { sweep(document); });
  } else {
    sweep(document);
  }
  try {
    new MutationObserver(function (muts) {
      muts.forEach(function (m) {
        (m.addedNodes || []).forEach(function (n) {
          if (n.nodeType !== 1) return;
          if (n.tagName === 'TEXTAREA' || n.tagName === 'INPUT') wire(n);
          if (n.querySelectorAll) sweep(n);
        });
      });
    }).observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) { /* older webview — the DOMContentLoaded sweep above still covers the static markup */ }
})();

/* photo-refresh-20261126 (bug report 78) — a photo link is signed for 10 minutes. On a page left open longer
   (a tablet on the register all morning) the next photo load fails with 403. When a signed image fails, ask
   POST /api/media/refresh for a fresh link (only ever for a link this server signed for this person) and retry once. */
(function () {
  if (window.__wrenPhotoRefresh) return; window.__wrenPhotoRefresh = true;
  var pending = {}, timer = null;
  function flush() {
    timer = null;
    var urls = Object.keys(pending); if (!urls.length || !window.Wren || !window.Wren.api) return;
    var imgs = pending; pending = {};
    window.Wren.api('/api/media/refresh', { method: 'POST', body: JSON.stringify({ urls: urls }) }).then(function (r) {
      var map = (r && r.urls) || {};
      urls.forEach(function (u) { var n = map[u]; if (n) imgs[u].forEach(function (img) { img.src = n; }); });
    }).catch(function () {});
  }
  document.addEventListener('error', function (e) {
    var img = e.target;
    if (!img || img.tagName !== 'IMG' || img.dataset.wrenRefreshed) return;
    var src = img.getAttribute('src') || '';
    if (src.indexOf('sig=') === -1 || src.indexOf('exp=') === -1) return;
    var m = /[?&]exp=(\d+)/.exec(src); if (!m || Number(m[1]) * 1000 > Date.now()) return;   // only links that have expired
    img.dataset.wrenRefreshed = '1';
    var rel = src.replace(/^https?:\/\/[^/]+/, '');
    (pending[rel] = pending[rel] || []).push(img);
    if (!timer) timer = setTimeout(flush, 150);
  }, true);
})();
