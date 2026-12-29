'use strict';
// Wren IT (25 Dec 2026): a portal of its own for the people who look after the system. Decision: wren-docs/decisions/2026-12-25-wren-it.md
//
// One line in a server (attach) and one after it is listening (listen). Everything else lives in src/it, src/routes/it, src/lib/it and
// editions/it, so the LADN server and the school server carry the same product.
//
// How a request becomes Wren IT:
//   1. it arrives on Wren IT's own port (WREN_IT_PORT, published on the Tailscale address only). The door decides, not a header:
//      forwarding headers are dropped there, so nobody can claim another address or another portal; or
//   2. its host name starts with "it." (or ends "-it." on the school server). That way in does not exist, from anywhere, unless
//      it_public_host is switched on. The same goes for anything Cloudflare hands to Wren IT's own port.
// On this portal everything is refused unless it is on a list: the sign-in, /api/it/*, and the calls the moved Roost pages make
// (src/it/moved.js). A moved page's call is handed on as the same person's Roost request, so every Roost check still runs in full.
const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { getPool } = require('../db/pool');
const { recordAudit } = require('../utils/audit');
const sessions = require('./sessions');
const access = require('./access');
const moved = require('./moved');

const ROOT = path.join(__dirname, '../..');
const PAGES_DIR = path.join(ROOT, 'editions/it/public');
const ROOST_DIR = path.join(ROOT, 'editions/admin/public');
const SHARED_DIR = path.join(ROOT, 'public');
const ON_IT_DOOR = Symbol('wren-it-door');
const FORWARDED = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-real-ip', 'cf-connecting-ip', 'cf-ray', 'cf-ipcountry', 'cf-access-jwt-assertion', 'cf-access-authenticated-user-email', 'true-client-ip', 'x-wren-it-from'];
const SIGN_IN = new Set(['/api/auth/login', '/api/auth/totp', '/api/auth/totp/enroll/start', '/api/auth/totp/enroll/verify']);
const MINT = ['/api/auth/login', '/api/auth/totp', '/api/auth/totp/enroll/verify', '/api/auth/refresh', '/api/auth/google/exchange', '/api/auth/oidc/exchange'];
const ASSET = /\.(css|js|mjs|map|svg|png|jpe?g|webp|gif|ico|woff2?|ttf|webmanifest)$/i;

const sameOrigin = "default-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; frame-ancestors 'self'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; ";
const CSP_OWN = sameOrigin + "script-src 'self'; style-src 'self' 'unsafe-inline'";
const CSP_ROOST = sameOrigin + "script-src 'self' 'unsafe-inline'; script-src-attr 'none'; style-src 'self' 'unsafe-inline'";

const isHost = h => /^(it|[a-z0-9-]+-it)\./i.test(String(h || ''));
/** Pure: 100.64.0.0/10, the addresses Tailscale gives out. */
const tailnet = ip => { const m = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '')); return !!m && +m[1] >= 64 && +m[1] <= 127 && +m[2] < 256 && +m[3] < 256; };
const refuse = (res, code, error, message) => res.status(code).json({ error, message });
const bearer = req => { const t = sessions.tokensOf(req)[0]; if (!t) return null; try { return jwt.verify(t, process.env.JWT_SECRET); } catch { return null; } };
let publicCache = { at: 0, on: false };
async function publicOn() {
  if (Date.now() - publicCache.at > 10000) { let on = false; try { on = access.isOn(await access.setting('it_public_host')); } catch { /* shut */ } publicCache = { at: Date.now(), on }; }
  return publicCache.on;
}
const _said = new Map();   // one "refused" line per person and call every 10 seconds
function noteRefusal(req, person, why) {
  const k = `${person && person.id}|${req.method}|${req.path}`, now = Date.now();
  if (now - (_said.get(k) || 0) < 10000) return;
  if (_said.size > 500) _said.clear();
  _said.set(k, now);
  recordAudit({ req, action: 'denied', entity_type: 'it_portal', actor_type: person ? 'staff' : 'anonymous', actor_id: person ? person.id : null,
    meta: { method: req.method, path: req.path.slice(0, 200), status: 403, portal: 'it', refused: true, reason: why, outside_support: !!(person && person.role === 'it_support') } });
}

// ── which portal ─────────────────────────────────────────────────────────────
function detect(req, res, next) {
  if (req.socket && req.socket[ON_IT_DOOR]) {
    // The little door in front (docker/wren-it-door) says who called. It is believed for a Tailscale address only, so the audit has the right
    // address and nobody can claim to be in the building.
    const from = req.headers['x-wren-it-from'];
    req._itDoor = !(req.headers['cf-ray'] || req.headers['cf-connecting-ip']);
    for (const h of FORWARDED) delete req.headers[h];
    if (tailnet(from)) req.headers['x-forwarded-for'] = from;
    req._portal = 'it';
  }
  else if (isHost(req.hostname)) req._portal = 'it';
  next();
}

// ── a sign-in on Wren IT ends with the second step, and only for people who may come in ───────────────────────────────────────
function signInGate(req, res, next) {
  const p = req.path.toLowerCase().replace(/\/+$/, '');
  if (!MINT.includes(p)) return next();
  const send = res.json.bind(res);
  res.json = body => {
    const raw = body && (body.token || body.challenge_token || body.enroll_token);
    if (!raw || res.statusCode >= 400) return send(body);
    let dec; try { dec = jwt.verify(raw, process.env.JWT_SECRET); } catch { return send(body); }
    const refuse2 = (code, error, message) => { res.status(code); return send({ error, message }); };
    if (req._portal !== 'it') {   // an outside IT sign-in has no use anywhere else. Every sign-in token names the role, so nothing is asked of the database here
      if (dec.role !== 'it_support') return send(body);
      res.removeHeader('Set-Cookie');
      return refuse2(403, 'it_support_only', 'This sign-in works in Wren IT only.');
    }
    const finish = async () => {
      res.removeHeader('Set-Cookie');   // Wren IT never remembers a device
      const a = await access.accessFor(dec.id, { fresh: true });
      if (!a.level) { noteRefusal(req, a.person || { id: dec.id }, a.reason); return refuse2(403, 'it_restricted', a.reason === 'support_closed' ? 'Support access is closed. Ask a manager to open it.' : 'You don’t have permission to use Wren IT.'); }
      if (!body.token) return send(body);
      if (dec.mfa === 'totp') {
        recordAudit({ req, action: a.level === 'support' ? 'it_support_sign_in' : 'login', entity_type: 'it_portal', entity_id: dec.id, actor_type: 'staff', actor_id: Number(dec.id), meta: { success: true, portal: 'it', level: a.level, second_step: true } });
        return send({ token: body.token, level: a.level });
      }
      // PIN alone was enough for this role on other portals; not here.
      const kept = body.recovery_codes ? { recovery_codes: body.recovery_codes } : {};
      const sign = (scope, expiresIn) => jwt.sign({ id: a.person.id, role: a.person.role, scope }, process.env.JWT_SECRET, { expiresIn, audience: 'it' });
      return send(a.person.second_step ? { ...kept, requires_totp: true, challenge_token: sign('totp_only', '5m') } : { requires_totp_enrollment: true, enroll_token: sign('totp_enroll_required', '15m') });
    };
    finish().catch(e => { console.error('[wren-it] sign-in', e.message); refuse2(503, 'try_again', 'Wren could not check your sign-in. Please try again.'); });
    return res;
  };
  next();
}

// ── the outside IT role on every other portal ────────────────────────────────
function elsewhere(req, res, next) {
  if (req._portal === 'it' || !/^\/api(\/|$)/i.test(req.path)) return next();
  for (const t of sessions.tokensOf(req)) {
    const d = sessions.peek(t);   // no signature check needed: saying this about yourself only gets you refused
    if (d && (d.role === 'it_support' || d.aud === 'it')) return refuse(res, 403, 'it_support_only', 'This sign-in works in Wren IT only.');
  }
  next();
}

// ── everything on Wren IT ────────────────────────────────────────────────────
function portal(router, opts) {
  const send = (dir, file, csp) => (req, res) => { headers(res, csp); res.sendFile(file, { root: dir, dotfiles: 'deny' }, e => { if (e && !res.headersSent) notFound(req, res); }); };
  const headers = (res, csp) => { res.set({ 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'no-referrer', 'X-Wren-Edition': 'it', 'Cache-Control': 'no-store' }); res.removeHeader('X-Powered-By'); };
  const notFound = (req, res) => { headers(res, CSP_OWN); res.status(404).type('text').send('Not found'); };
  const html = moved.htmlFiles(), spa = moved.spaRoutes();
  const serverPages = new Set(moved.PAGES.filter(p => p.serverPage).map(p => p.src));
  const sections = new Set([...spa].map(s => s.split('/')[2]));

  return async (req, res, next) => {
    if (req._portal !== 'it') return next();
    try {
      if (!req._itDoor && !(await publicOn())) return notFound(req, res);
      const p = req.path.toLowerCase().replace(/\/+$/, '') || '/';
      if (p === '/health') return res.json({ ok: true, portal: 'it' });

      if (!/^\/api(\/|$)/.test(p)) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(res, 405, 'not_allowed', 'Not allowed.');
        let file; try { file = path.posix.normalize(decodeURIComponent(req.path)); } catch { return notFound(req, res); }
        if (file.includes('\0') || file.includes('..')) return notFound(req, res);
        const inDir = d => { try { return file !== '/' && fs.statSync(path.join(d, file)).isFile(); } catch { return false; } };
        if (inDir(PAGES_DIR)) return send(PAGES_DIR, file.slice(1), CSP_OWN)(req, res);
        if (serverPages.has(p)) { if (!opts.devicesPage) return notFound(req, res); headers(res, CSP_ROOST); req._portal = 'admin'; req._viaPortal = 'it'; return next(); }
        if (html.has(p) && inDir(ROOST_DIR)) return send(ROOST_DIR, file.slice(1), CSP_ROOST)(req, res);
        if (spa.has(p)) return send(ROOST_DIR, 'app.html', CSP_ROOST)(req, res);
        const m = /^\/sections\/([a-z-]+)\.html$/.exec(p);
        if (m) return sections.has(m[1]) && inDir(ROOST_DIR) ? send(ROOST_DIR, file.slice(1), CSP_ROOST)(req, res) : notFound(req, res);
        if (ASSET.test(p)) return inDir(ROOST_DIR) ? send(ROOST_DIR, file.slice(1), CSP_OWN)(req, res) : inDir(SHARED_DIR) ? send(SHARED_DIR, file.slice(1), CSP_OWN)(req, res) : notFound(req, res);
        if (/\.[a-z0-9]{2,5}$/.test(p) || p.startsWith('/admin')) return notFound(req, res);
        return send(PAGES_DIR, 'index.html', CSP_OWN)(req, res);          // the pages of the portal itself
      }

      if (SIGN_IN.has(p)) return next();
      const dec = bearer(req);
      if (!access.goodToken(dec) || router.isSignedOut(dec)) { res.set('X-Wren-Login', 'required'); return refuse(res, 401, 'login_required', 'Please sign in.'); }
      const a = await access.accessFor(dec.id);
      if (!a.level) { noteRefusal(req, a.person || { id: dec.id }, a.reason); return refuse(res, 403, 'it_restricted', a.reason === 'support_closed' ? 'Support access is closed. Ask a manager to open it.' : 'You don’t have permission to use Wren IT.'); }
      req.user = { ...dec, role: a.person.role }; req.it = { level: a.level, person: a.person };
      if (p === '/api/it' || p.startsWith('/api/it/')) {
        if (a.level === 'support' && !access.supportMay(req.method, p.slice(7) || '/')) { noteRefusal(req, a.person, 'outside_support'); return refuse(res, 403, 'not_for_support', 'Outside IT support can’t open this.'); }
        res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Wren-Edition': 'it' });
        req.url = req.url.replace(/^\/api\/it/i, '') || '/';
        return router(req, res, () => refuse(res, 404, 'not_found', 'Not found.'));
      }
      if (a.level === 'support' && p.startsWith('/api/appearance')) return refuse(res, 403, 'not_for_support', 'Not for outside support.');   // the colour script asks on every page: not worth a log line
      if (a.level !== 'admin' || !moved.apiAllowed(req.method, p)) { if (a.level !== 'admin' || !moved.quiet(req.method, p)) noteRefusal(req, a.person, 'not_in_it'); return refuse(res, 403, 'not_in_wren_it', 'Wren IT doesn’t open this. Use Roost.'); }
      // Hand it on as this person's own Roost request, for two minutes. The token never leaves the server.
      const { id, name, role, room_id, scope, scope_value } = dec;
      const t = jwt.sign({ id, name, role, room_id, scope, scope_value, mfa: 'totp' }, process.env.JWT_SECRET, { audience: 'admin', expiresIn: '2m' });
      req.headers.authorization = 'Bearer ' + t; delete req.headers['x-wren-token'];
      if (/[?&]token=/.test(req.url)) req.url = req.url.replace(/([?&]token=)[^&]*/g, '$1' + t);
      req.user = undefined; req._portal = 'admin'; req._viaPortal = 'it';
      next();
    } catch (e) {
      console.error('[wren-it]', e.message);
      if (!res.headersSent) refuse(res, 503, 'try_again', 'Wren IT could not check that. Please try again.');
    }
  };
}

/** Put this straight after the server's own portal detection, before any router. */
function attach(app, opts = {}) {
  const router = require('../routes/it');
  app.set('wren_devices_page', !!opts.devicesPage);
  if (process.env.WREN_SESSION_GATE !== 'off') { sessions.start(); app.use(sessions.gate); }
  app.use(detect, elsewhere, signInGate, portal(router, opts));
  // Roost asks this when it draws its menu: which pages have moved, and where to. Names of pages only.
  app.get('/api/it-portal/moved', async (req, res, next) => {
    if (req._portal !== 'admin') return next();
    if (req._viaPortal === 'it') return res.json({ moved: false });   // a Roost page framed inside Wren IT shows everything
    const dec = bearer(req);
    if (!dec || dec.aud !== 'admin' || dec.role === 'parent' || dec.id == null) return refuse(res, 401, 'login_required', 'Please sign in.');
    try {
      const [on, url] = await Promise.all([access.setting('it_portal_moved'), access.setting('it_portal_url')]);
      const ok = access.isOn(on);
      res.set('Cache-Control', 'no-store').json(ok ? { moved: true, url: /^https?:\/\//.test(url || '') ? url : '', ...moved.forRoost() } : { moved: false });
    } catch { res.json({ moved: false }); }
  });
}

/** Wren IT's own port. Off unless WREN_IT_PORT is set; publish it on the Tailscale address only. */
function listen(app, port = process.env.WREN_IT_PORT) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1) return null;
  const srv = http.createServer(app);
  srv.on('connection', s => { s[ON_IT_DOOR] = true; });
  srv.on('error', e => console.error('[wren-it] own port not opened:', e.message));
  srv.listen(n, () => console.log(`Wren IT on its own port :${n}`));
  return srv;
}

module.exports = { attach, listen, _test: { detect, elsewhere, signInGate, isHost, ON_IT_DOOR, tailnet } };
