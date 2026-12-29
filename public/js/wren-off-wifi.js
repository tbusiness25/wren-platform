/* wren-off-wifi.js (28 Dec 2026)
 * What a tablet keeps while the Wi-Fi is off goes the moment it is back, whoever is signed in, in the name of the person who made it.
 *
 * window.WrenOffWifi.made(method, url, body, number, when)
 *     The line that says who made an entry and proves it, worked out as the entry is kept. It is a seal over that one entry, made with a
 *     key this page was given while that person was signed in. The key signs nobody in, is held in the page and this tab's session only,
 *     and goes at sign-out: what stays on the tablet with the entry is the seal. The server's half is src/lib/off-wifi.js.
 * window.WrenRegOutbox  { add, list, remove, flush, tooOld }
 *     The register's taps (in, out, absent), sent from any tablet page, not only the register. Same store as before (wren-reg-outbox),
 *     which the fire sheet reads too. A tap Wren refuses stays, with Wren's reason.
 * Events: 'wren:reg-outbox-changed', 'wren:reg-outbox-sent' detail { item, row }
 */
;(function () {
  'use strict';
  if (window.WrenOffWifi) return;

  /* ── HMAC-SHA-256 in one step. crypto.subtle answers later, and a page that is closing has no later. ── */
  var K = [], H0 = [];
  (function () {
    for (var n = 2; K.length < 64; n++) {
      for (var p = true, d = 2; d * d <= n; d++) if (n % d === 0) { p = false; break; }
      if (!p) continue;
      if (H0.length < 8) H0.push((Math.sqrt(n) % 1) * 4294967296 | 0);
      K.push((Math.cbrt(n) % 1) * 4294967296 | 0);
    }
  }());
  function sha(bytes) {
    var len = bytes.length, m = new Uint8Array(((len + 72) >> 6) << 6), v = new DataView(m.buffer), h = H0.slice(), w = new Int32Array(64);
    m.set(bytes); m[len] = 128; v.setUint32(m.length - 8, Math.floor(len / 536870912)); v.setUint32(m.length - 4, (len << 3) >>> 0);
    for (var o = 0; o < m.length; o += 64) {
      for (var i = 0; i < 64; i++) {
        if (i < 16) w[i] = v.getInt32(o + i * 4);
        else { var x = w[i - 15], y = w[i - 2]; w[i] = (w[i - 16] + w[i - 7] + ((x >>> 7 | x << 25) ^ (x >>> 18 | x << 14) ^ x >>> 3) + ((y >>> 17 | y << 15) ^ (y >>> 19 | y << 13) ^ y >>> 10)) | 0; }
      }
      var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], q = h[7];
      for (i = 0; i < 64; i++) {
        var t = (q + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
        var u = (((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        q = g; g = f; f = e; e = (d + t) | 0; d = c; c = b; b = a; a = (t + u) | 0;
      }
      h = [a, b, c, d, e, f, g, q].map(function (z, j) { return (z + h[j]) | 0; });
    }
    var out = new Uint8Array(32), ov = new DataView(out.buffer); h.forEach(function (z, j) { ov.setInt32(j * 4, z); }); return out;
  }
  function join(a, b) { var r = new Uint8Array(a.length + b.length); r.set(a); r.set(b, a.length); return r; }
  function hmac(key, text) {
    var e = new TextEncoder(), k = e.encode(key), i = new Uint8Array(64), o = new Uint8Array(64); if (k.length > 64) k = sha(k);
    for (var n = 0; n < 64; n++) { i[n] = (k[n] || 0) ^ 54; o[n] = (k[n] || 0) ^ 92; }
    return Array.prototype.map.call(sha(join(o, sha(join(i, e.encode(text))))), function (b) { return (b + 256).toString(16).slice(1); }).join('');
  }

  /* ── Who is signed in on this page, and their key. Read as the page opens: signing out empties the session before the page closes. ── */
  var KEY = 'wrenOffWifi', AGAIN = 30 * 60000;
  function token() { try { return sessionStorage.getItem('wrenToken') || ''; } catch (e) { return ''; } }
  function claims(t) { try { return JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) || {}; } catch (e) { return {}; } }
  function idOf(t) { return Number(claims(t).id) || 0; }
  var me = idOf(token()), key = null, asking = null;
  try {
    key = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    if (key && (key.id !== me || key.iat < (claims(token()).iat || 0) * 1000)) { key = null; sessionStorage.removeItem(KEY); }      // somebody else's, or from an earlier sign-in
  } catch (e) { key = null; }
  function headers(extra) {
    var h = {}, t = token(), d = ''; try { d = localStorage.getItem('wrenDevice') || ''; } catch (e) { /* none */ }
    if (t) h.Authorization = 'Bearer ' + t; if (d) h['X-Wren-Device'] = d;
    return Object.assign(h, extra || {});
  }
  function getKey() {
    if (!me) me = idOf(token());
    if (asking || !me || !navigator.onLine || !token() || (key && Date.now() - key.got < AGAIN)) return asking || Promise.resolve();
    asking = fetch('/api/attendance/off-wifi-key', { headers: headers() }).then(function (r) { return r.ok ? r.json() : null; }).then(function (k) {
      if (!k || k.id !== me || idOf(token()) !== me) return;                      // somebody else signed in meanwhile
      k.got = Date.now(); k.ahead = k.iat - k.got;                                // how far this tablet's clock is from Wren's
      key = k; try { sessionStorage.setItem(KEY, JSON.stringify(k)); } catch (e) { /* memory will do */ }
    }).catch(function () { /* no connection: the key in hand is still good */ }).then(function () { asking = null; });
    return asking;
  }
  var ADDED = ['client_key', 'entered_ago_ms', 'tapped_ago_ms'];                   // put in when it is sent, so left out of the seal
  function made(method, url, body, number, when) {
    var at = (when || Date.now()) + (key ? key.ahead : 0), text = '';
    if (!me) return 'v1.0.0.0.' + at + '.' + number + '.-';
    if (!key) return 'v1.' + me + '.0.0.' + at + '.' + number + '.-';               // signed in, and the Wi-Fi went before the key came
    if (method !== 'DELETE') { var b = Object.assign({}, body); ADDED.forEach(function (k) { delete b[k]; }); text = JSON.stringify(b); }
    return ['v1', me, key.iat, key.until, at, number, hmac(key.key, ['v1', method, url.split('?')[0], at, number, text].join('\n'))].join('.');
  }
  /** For an entry kept by the older page: its number, and nobody's name. */
  function unsaid(number) { return 'v1.0.0.0.0.' + number + '.-'; }
  function newNumber() {
    try { if (crypto.randomUUID) return crypto.randomUUID(); } catch (e) { /* older tablet, or not https */ }
    var r = crypto.getRandomValues(new Uint8Array(16)); return Array.prototype.map.call(r, function (x) { return (x + 256).toString(16).slice(1); }).join('');
  }
  window.WrenOffWifi = { made: made, unsaid: unsaid, headers: headers, newNumber: newNumber, ready: getKey, _hmac: hmac };
  getKey(); window.addEventListener('online', getKey); setInterval(getKey, 60000);
  // The Back button can bring a page back whole, with the key of somebody who has signed out since: start again from who is signed in now.
  window.addEventListener('pageshow', function (e) { if (!e.persisted) return; me = idOf(token()); if (!me || (key && key.id !== me)) key = null; getKey(); });

  /* ── The register's taps ── */
  var ST = 'queue', dbp = null, flushing = false, soon = null;
  function store(mode, act) {
    dbp = dbp || new Promise(function (res, rej) {
      if (!('indexedDB' in window)) { rej(new Error('no IDB')); return; }
      var r = indexedDB.open('wren-reg-outbox', 1);
      r.onupgradeneeded = function (e) { if (!e.target.result.objectStoreNames.contains(ST)) e.target.result.createObjectStore(ST, { keyPath: 'id', autoIncrement: true }); };
      r.onsuccess = function (e) { res(e.target.result); }; r.onerror = function () { rej(r.error); };
    });
    return dbp.then(function (db) { return new Promise(function (res, rej) { var q = act(db.transaction(ST, mode).objectStore(ST)); q.onsuccess = function () { res(q.result); }; q.onerror = function () { rej(q.error); }; }); });
  }
  function list() { return store('readonly', function (s) { return s.getAll(); }); }
  function put(item) { return store('readwrite', function (s) { return s.put(item); }); }
  function changed() { window.dispatchEvent(new CustomEvent('wren:reg-outbox-changed')); }
  function remove(id) { return store('readwrite', function (s) { return s.delete(id); }).then(changed); }
  function dayOf(ms) { return new Date(ms).toLocaleDateString('en-CA'); }
  // 27 Dec 2026: a tap waits with the moment it was made (tapped) and is sent with how long ago that was, so the server writes the real time
  // on the real day. A tap that cannot be placed (kept by an older page with only its day, or two weeks old) is never sent as if it had
  // happened today: the register names its day, and it goes after a month.
  function tooOld(item) { return item.tapped ? Date.now() - item.tapped > 14 * 864e5 - 36e5 : item.date !== dayOf(Date.now()); }
  function add(url, body) {
    var now = Date.now(), number = newNumber();
    return store('readwrite', function (s) { return s.add({ url: url, body: body, date: dayOf(now), tapped: now, number: number, made: made('POST', url, body, number, now) }); }).then(changed);
  }
  function again(ms) { if (!soon) soon = setTimeout(function () { soon = null; flush(); }, ms); }

  // One after another, in the order they were tapped: sent together, a sign-out could arrive before its own sign-in.
  function send(item) {
    if (tooOld(item)) return (Date.now() - new Date((item.date || '2026-01-01') + 'T12:00:00').getTime() > 31 * 864e5 ? remove(item.id) : Promise.resolve()).then(function () { return true; });
    if (item.said && item.said_to === me && Date.now() < item.ask_again) return Promise.resolve(true);       // refused: not asked every minute, but as soon as somebody else signs in
    var kept = item.number ? Promise.resolve() : put(Object.assign(item, { number: newNumber() }));      // from the older page: a number of its own, so it is stored once
    return kept.then(function () {
      return fetch(item.url, { method: 'POST', headers: headers({ 'Content-Type': 'application/json', 'X-Wren-Made': item.made || unsaid(item.number) }),
        body: JSON.stringify(Object.assign({}, item.body, item.tapped ? { tapped_ago_ms: Math.max(0, Date.now() - item.tapped) } : {})) });
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (r.ok) return remove(item.id).then(function () { window.dispatchEvent(new CustomEvent('wren:reg-outbox-sent', { detail: { item: item, row: d } })); return true; });
        if (r.status === 401 || r.status >= 500) return false;                                          // signed out, or Wren is not well: keep them all, in order
        var said = [d.error, d.message].filter(function (x) { return typeof x === 'string' && / /.test(x); })[0] || 'It was not accepted (' + r.status + ').';
        return put(Object.assign(item, { said: said, said_to: me, ask_again: Date.now() + 30 * 60000 })).then(changed).then(function () { return true; });
      });
    }, function () { return false; });
  }
  function flush() {
    if (flushing || !navigator.onLine || !token()) return Promise.resolve();
    flushing = true;
    var go = function () {
      return list().then(function (items) {
        return items.reduce(function (before, item) { return before.then(function (on) { return on ? send(item) : false; }); }, Promise.resolve(true))
          .then(function (all) { if (!all) again(15000); });
      });
    };
    // two tablet pages open side by side take turns
    var turn = navigator.locks && navigator.locks.request ? navigator.locks.request('wren-reg-outbox', { ifAvailable: true }, function (l) { return l ? go() : again(5000); }) : go();
    return Promise.resolve(turn).catch(function () { /* tried again in a minute */ }).then(function () { flushing = false; });
  }
  window.WrenRegOutbox = { add: add, list: list, remove: remove, flush: flush, tooOld: tooOld };
  window.addEventListener('online', flush);
  // Weak Wi-Fi can lose a tap without the tablet ever going 'offline', and then no 'online' comes: look again every minute.
  setInterval(flush, 60000);
  setTimeout(flush, 1200);
}());
