/* wren-diary-outbox.js
 * Offline-first outbox for EY diary group entries (food/sleep/nappy etc.).
 * Same pattern as wren-obs-outbox.js: tries online first, queues on failure.
 *
 * Exposes: window.WrenDiaryOutbox  { queue, flush, remove, retryNow, list }
 * Task 1581 (26 Dec 2026): also { spill, unspill }. spill() writes to localStorage in one step, so it works while the
 * page is closing (IndexedDB does not); the next page that loads this file moves it into the queue and sends it. Every
 * copy carries its own number (client_key) and how long ago it was typed (entered_ago_ms), so the server stores it once
 * and never puts it over something newer (src/lib/diary-merge.js).
 * 28 Dec 2026: an entry goes as soon as there is a connection, whoever is signed in, and is recorded under the person who made it: it is
 * sealed as it is kept (wren-off-wifi.js, loaded before this file). An entry from the older page has no maker and goes as before.
 * DOM events on window:
 *   'wren:diary-outbox-changed'  detail:{ pending, failed, error }
 *   'wren:diary-outbox-synced'   detail:{ uuid, created }
 */
(function () {
  'use strict';
  if (window.WrenDiaryOutbox) return;     // the shell brings it to every tablet page; a page may also name it itself

  var DB_NAME    = 'wren-diary-outbox';
  var DB_VERSION = 1;
  var STORE      = 'queue';
  var MAX_RETRIES   = 8;
  var BASE_BACKOFF  = 15000;          // 15s
  var MAX_BACKOFF   = 30 * 60000;     // 30 min
  var SYNC_INTERVAL = 60000;          // 60s poll
  var STALE_SYNCING = 5 * 60000;      // a 'syncing' item older than this is a stray
  var SPILL         = 'wren-diary-spill';

  var _dbPromise = null;
  var _flushing  = false;

  /* ── UUID ────────────────────────────────────────────────────────────────── */
  function uuid() {
    if (window.crypto && crypto.randomUUID) {
      try { return crypto.randomUUID(); } catch (_) {}
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.floor(Math.random() * 16);
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  /* ── IndexedDB ───────────────────────────────────────────────────────────── */
  function _open() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise(function (resolve, reject) {
      if (!('indexedDB' in window)) { reject(new Error('no IDB')); return; }
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains(STORE)) {
          var os = db.createObjectStore(STORE, { keyPath: 'uuid' });
          os.createIndex('status', 'status', { unique: false });
        }
      };
      req.onsuccess = function (e) { resolve(e.target.result); };
      req.onerror   = function ()  { reject(req.error); };
    });
    return _dbPromise;
  }

  function _tx(mode) {
    return _open().then(function (db) { return db.transaction(STORE, mode).objectStore(STORE); });
  }

  function _p(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); };
      req.onerror   = function () { reject(req.error); };
    });
  }

  function _put(entry) { return _tx('readwrite').then(function (os) { return _p(os.put(entry)); }); }
  function _del(id)    { return _tx('readwrite').then(function (os) { return _p(os.delete(id)); }); }

  function _all() {
    return _tx('readonly').then(function (os) { return _p(os.getAll()); });
  }

  function _emit() {
    _all().catch(function () { return []; }).then(function (items) {
      var pending = items.filter(function (i) { return i.status === 'pending' || i.status === 'syncing'; }).length;
      var failed  = items.filter(function (i) { return i.status === 'failed'; }).length;
      var why = items.map(function (i) { return i.said; }).filter(Boolean)[0] || null;   // the server's own words, if it refused one
      window.dispatchEvent(new CustomEvent('wren:diary-outbox-changed', { detail: { pending: pending, failed: failed, error: why } }));
    });
  }

  /* ── Who made it ─────────────────────────────────────────────────────────── */
  function _token() { try { return sessionStorage.getItem('wrenToken') || sessionStorage.getItem('wren_token') || ''; } catch (_) { return ''; } }
  function _made(payload, id, when) {
    var p = payload && payload.url ? payload : { url: '/api/diary/group', body: payload };
    try { return window.WrenOffWifi ? WrenOffWifi.made(p.method || 'POST', p.url, p.body, id, when) : null; } catch (_) { return null; }
  }

  /* ── Sync one entry ──────────────────────────────────────────────────────── */
  function _syncEntry(entry) {
    var token = _token();

    // Support {url, body} wrapper (correct shape); fall back to legacy plain payload
    var url  = (entry.payload && entry.payload.url)            ? entry.payload.url  : '/api/diary/group';
    var body = (entry.payload && entry.payload.body !== undefined) ? entry.payload.body : entry.payload;

    var method = (entry.payload && entry.payload.method) || 'POST';
    if (body && typeof body === 'object') {
      body = Object.assign({ client_key: entry.uuid }, body, { entered_ago_ms: Math.max(0, Date.now() - (entry.created_at || Date.now())) });
    }

    var made = entry.made || (window.WrenOffWifi ? WrenOffWifi.unsaid(entry.uuid) : null);
    return fetch(url, {
      method: method,
      headers: Object.assign(made ? { 'X-Wren-Made': made } : {}, {
        'Content-Type': 'application/json',
        'Authorization': token ? 'Bearer ' + token : '',
        // b330: the device gate needs this; the replay used to send none.
        'X-Wren-Device': (function () { try { return localStorage.getItem('wrenDevice') || ''; } catch (_) { return ''; } })(),
      }),
      body: method === 'DELETE' ? undefined : JSON.stringify(body),
    }).then(function (r) {
      if (method === 'DELETE' && r.status === 404) return {};      // already gone
      if (!r.ok) return r.json().catch(function () { return {}; }).then(function (d) {
        var e = new Error('HTTP ' + r.status);
        e.wait = r.status === 401 || r.status === 503;      // signed out, or being saved this second: not a refusal
        if (r.status >= 400 && r.status < 500 && r.status !== 401 && d && d.error && / /.test(d.error)) e.said = d.error;
        throw e;
      });
      return r.json();
    }).then(function (data) {
      data = data || {};
      return _del(entry.uuid).then(function () {
        _tellKept(data);
        window.dispatchEvent(new CustomEvent('wren:diary-outbox-synced', { detail: { uuid: entry.uuid, created: data.created } }));
        _emit();
      });
    }).catch(function (err) {
      if (err.wait || err instanceof TypeError) {            // no connection is not a failed try: go again as soon as there is one
        return _put(Object.assign({}, entry, { status: 'pending', next_retry: Date.now() + BASE_BACKOFF, last_error: err.message })).then(_emit);
      }
      var retries = (entry.retries || 0) + 1;
      var backoff  = Math.min(BASE_BACKOFF * Math.pow(2, retries - 1), MAX_BACKOFF);
      return _put(Object.assign({}, entry, {
        status:       retries >= MAX_RETRIES ? 'failed' : 'pending',
        retries:      retries,
        next_retry:   Date.now() + backoff,
        last_error:   err.message,
        said:         err.said || null,
      })).then(_emit);
    });
  }

  // Something was typed later on another tablet than on this one: say what was kept, never drop it in silence.
  function _tellKept(d) {
    if (!window.Wren || !Wren.toast) return;
    var n = (d.kept_newer || []).length;
    if (n) Wren.toast('A meal saved on this tablet while it was offline had already been changed on another one for ' + n + ' child' + (n === 1 ? '' : 'ren') + '. The newer amount was kept. Please check it.', 'warning', 9000);
    if (d.kept_both) Wren.toast('Somebody else had changed the same entry, so both were kept. Please check the diary and remove the wrong one.', 'warning', 9000);
  }

  /* ── Spill: one-step save for a page that is closing ─────────────────────── */
  function _readSpill() { try { return JSON.parse(localStorage.getItem(SPILL) || '[]') || []; } catch (_) { return []; } }
  function _writeSpill(a) { try { if (a.length) localStorage.setItem(SPILL, JSON.stringify(a)); else localStorage.removeItem(SPILL); } catch (_) {} }
  function spill(payload, key) {
    var id = key || uuid();
    _writeSpill(_readSpill().filter(function (e) { return e.uuid !== id; }).concat([{ uuid: id, payload: payload, status: 'pending', retries: 0, created_at: payload.typed_at || Date.now(), next_retry: 0, made: _made(payload, id, payload.typed_at) }]));
    return id;
  }
  function unspill(id) { _writeSpill(_readSpill().filter(function (e) { return e.uuid !== id; })); }
  function _adoptSpill() {
    var a = _readSpill();
    return a.reduce(function (p, e) { return p.then(function () { return _put(e); }).then(function () { unspill(e.uuid); }); }, Promise.resolve()).catch(function () {});
  }

  /* ── Flush pending ───────────────────────────────────────────────────────── */
  function flush() {
    if (_flushing || !_token()) return Promise.resolve();
    _flushing = true;
    return _adoptSpill().then(_all).then(function (items) {
      var now     = Date.now();
      // 'failed' (MAX_RETRIES exhausted) used to be stranded forever: flush only ever
      // looked at 'pending', and no page offered a retry. That is how four weeks of EY
      // diary entries sat unrecoverable in IndexedDB while prod was missing
      // diary_entries.cream_applied (2026-07-30 -> 2026-08-27). Failed items are retried
      // again now, never more often than MAX_BACKOFF, so a genuinely bad payload cannot
      // hammer the server. A 'syncing' item is a stray from a tab closed mid-flush.
      var pending = items.filter(function (i) {
        var due = !i.next_retry || i.next_retry <= now;
        if (i.status === 'pending' || i.status === 'failed') return due;
        if (i.status === 'syncing') return i.syncing_at ? (now - i.syncing_at > STALE_SYNCING) : due;
        return false;
      });
      if (!pending.length) { _flushing = false; return; }

      // One at a time, oldest first: two changes to the same entry must arrive in the order they were made.
      pending.sort(function (a, b) { return (a.created_at || 0) - (b.created_at || 0); });
      return pending.reduce(function (p, e) {
        return p.then(function () { return _put(Object.assign({}, e, { status: 'syncing', syncing_at: Date.now() })); })
          .then(function () { return _syncEntry(e); });
      }, Promise.resolve()).then(function () { _flushing = false; }, function () { _flushing = false; });
    }).catch(function () { _flushing = false; });
  }

  /* ── Public API ──────────────────────────────────────────────────────────── */
  function queue(payload, key) {
    var id = key || uuid();
    var entry = {
      uuid:       id,
      made:       _made(payload, id),
      payload:    payload,
      status:     'pending',
      retries:    0,
      created_at: Date.now(),
      next_retry: 0,
    };
    return _put(entry).then(function () {
      _emit();
      if (navigator.onLine) flush();
      return entry.uuid;
    });
  }

  function remove(id) {
    return _del(id).then(_emit);
  }

  function retryNow(id) {
    return _all().then(function (items) {
      var e = items.filter(function (i) { return i.uuid === id; })[0];
      if (!e) return;
      return _put(Object.assign({}, e, { status: 'pending', next_retry: 0 })).then(function () {
        return _syncEntry(e);
      });
    });
  }

  function list() { return _all(); }

  // Emit the current counts on demand — a page that wants to show a backlog badge has
  // no other way to get them before the first queue()/flush() writes something.
  function refresh() { _emit(); }

  /* ── Auto-sync ───────────────────────────────────────────────────────────── */
  window.addEventListener('online', _now);
  setInterval(function () { if (navigator.onLine) flush(); }, SYNC_INTERVAL);
  // Back on Wi-Fi, or a page opened by whoever signed in next: what was only waiting for a connection goes now, not at its next turn.
  function _now() {
    return _all().then(function (a) {
      return Promise.all(a.filter(function (i) { return i.status === 'pending' && i.next_retry > Date.now() && !(i.retries > 0); }).map(function (i) { return _put(Object.assign({}, i, { next_retry: 0 })); }));
    }).catch(function () {}).then(function () { if (navigator.onLine) return flush(); });
  }
  setTimeout(_now, 1500);

  window.WrenDiaryOutbox = { queue: queue, flush: flush, remove: remove, retryNow: retryNow, list: list, refresh: refresh, spill: spill, unspill: unspill, newKey: uuid };
}());
