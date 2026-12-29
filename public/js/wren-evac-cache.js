;(function () {
  'use strict';
  if (window.WrenEvacCache) return;
  window.WrenEvacCache = true;

  if (!document.body || document.body.getAttribute('data-portal') !== 'ey') return;

  var INTERVAL_MS = 5 * 60 * 1000;
  var DB_NAME = 'wren-evac', DB_VER = 1;
  var _disabledToday = null; // YYYY-MM-DD the route last 404'd on, or null

  function _todayStr() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function _isEnrolledDevice() {
    try { return !!localStorage.getItem('wrenDevice'); } catch (_) { return false; }
  }

  function _getSavedRoster() {
    return new Promise(function (resolve) {
      if (!('indexedDB' in window)) { resolve(null); return; }
      var req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains('roster')) db.createObjectStore('roster', { keyPath: 'date' });
        if (!db.objectStoreNames.contains('ticks'))  db.createObjectStore('ticks',  { keyPath: 'date' });
      };
      req.onsuccess = function (e) {
        var db = e.target.result;
        try {
          var r = db.transaction('roster', 'readonly').objectStore('roster').get(_todayStr());
          r.onsuccess = function () { resolve(r.result || null); };
          r.onerror   = function () { resolve(null); };
        } catch (_) { resolve(null); }
      };
      req.onerror = function () { resolve(null); };
    });
  }

  function _putRoster(data) {
    if (!_isEnrolledDevice()) return; // b591c: an un-enrolled device never gets a saved copy
    if (!('indexedDB' in window)) return;
    var req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = function (e) {
      var db = e.target.result;
      if (!db.objectStoreNames.contains('roster')) db.createObjectStore('roster', { keyPath: 'date' });
      if (!db.objectStoreNames.contains('ticks'))  db.createObjectStore('ticks',  { keyPath: 'date' });
    };
    req.onsuccess = function (e) {
      var db = e.target.result;
      try {
        db.transaction('roster', 'readwrite').objectStore('roster')
          .put({ date: _todayStr(), fetched_at: data.generated_at, data: data });
      } catch (_) { /* a page already mid-upgrade — skip this tick, try again in 5 min */ }
    };
    req.onerror = function () {};
  }

  function _isFresh(fetchedAtIso) {
    if (!fetchedAtIso) return false;
    var age = Date.now() - new Date(fetchedAtIso).getTime();
    return age >= 0 && age < INTERVAL_MS;
  }

  function _refresh() {
    if (document.visibilityState === 'hidden' || !navigator.onLine) return;
    if (!window.Wren || !Wren.api) return;
    if (!_isEnrolledDevice()) return; // b591d: only an enrolled tablet polls (it's the only one that saves)
    if (_disabledToday === _todayStr()) return; // got a 404 already today — this edition has no such route
    // b591b: nobody is signed in on this tablet right now (e.g. the sign-in screen's
    // own fire-exit button opened /ey/evacuation) — there is no session to poll with,
    // so leave the saved copy exactly as it is rather than firing a call that can only 401.
    try { if (!sessionStorage.getItem('wrenToken')) return; } catch (_) {}
    _getSavedRoster().then(function (saved) {
      if (saved && _isFresh(saved.fetched_at)) return; // already warm — don't poll for nothing
      return Wren.api('/api/evacuation/roster').then(function (data) {
        if (data) _putRoster(data);
      }).catch(function (e) {
        if (e && e.status === 404) _disabledToday = _todayStr();
      });
    });
  }

  function _start() {
    if (window.Wren && Wren.purgeOldIDBDays) Wren.purgeOldIDBDays(DB_NAME, DB_VER, ['roster', 'ticks'], _todayStr());
    _refresh();
    setInterval(_refresh, INTERVAL_MS);
  }

  // This script loads async (appendChild'd by wren-app-shell.js), so 'wren:ready'
  // may have already fired by the time it runs — the same timing hazard the shell's
  // own tail IIFE documents. Poll instead of trusting the event alone.
  function _whenReady(tries) {
    if (window.Wren && Wren.api) { _start(); return; }
    if (tries < 20) setTimeout(function () { _whenReady(tries + 1); }, 500);
  }
  _whenReady(0);
})();
