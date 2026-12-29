'use strict';
/**
 * request-audit.js (b164, 2026-07-27) — automatic per-request activity logging.
 *
 * Hooked from src/middleware/auth.js (authenticate), so EVERY authenticated API
 * request on every portal lands in ladn.audit_log with no per-route wiring:
 * who, what (view/create/update/delete/download), which entity, status, duration.
 * Client-side page_view/click/session_end events arrive separately via
 * POST /api/audit/beacon (src/routes/audit.js).
 *
 * Design constraints:
 *  - fire-and-forget (recordAudit never throws) — cannot break a request.
 *  - skip-list for machine polling so the log stays human-meaningful.
 *  - 10s in-memory throttle per (actor, method, path) to absorb parallel fetches
 *    from a single screen render.
 */
const { recordAudit } = require('./audit');

// Polling / self-noise endpoints — never logged.
const SKIP = [
  /^\/api\/notifications/, /^\/api\/audit(\/|$)/, /^\/api\/assistant\/health/,
  /^\/api\/devices\/status/, /^\/api\/auth\/(me|refresh|heartbeat)/, /^\/api\/health/,
  /^\/api\/away-mode\/status/, /^\/api\/state\//,
  // b591c (2026-11-12): wren-evac-cache.js polls this every 5 minutes on every open
  // Nest page to keep the fire evacuation sheet's offline copy warm — a background
  // refresh, not a staff member doing anything, so it does not belong in the log.
  /^\/api\/evacuation\/roster/,
  // 28 Dec 2026: every tablet page asks for its off-Wi-Fi sealing key by itself (src/lib/off-wifi.js).
  /^\/api\/attendance\/off-wifi-key/,
  // b345 (2026-09-21): the anonymous "tell management" box. This is NOT noise-suppression, it is
  // the anonymity guarantee: a logged POST here would put the writer's staff id, ip, user agent
  // and a millisecond timestamp in audit_log next to the comment's arrival. The route writes its
  // own actor-less, day-stamped line instead (src/routes/staff-voice.js). Only /speak-up — the
  // named entries and the manager's /inbox reads are logged like everything else.
  /^\/api\/staff-voice\/speak-up(\/|$)/,
  // b356 (2026-09-24): the same anonymity guarantee, for parents — genuinely anonymous feedback
  // and answers on the current-parent side of the question board. Both handlers in
  // src/routes/parent-voice.js never read req.user; a logged POST here would put the parent's
  // id, ip, user agent and a millisecond timestamp next to a submission that promises none of
  // that. Reads (/inbox, /questions/admin) are NOT skipped.
  /^\/api\/parent-voice\/feedback(\/|$)/,
  /^\/api\/parent-voice\/questions\/[^/]+\/answer$/,
];

const DOWNLOAD_RX = /export|download|\.csv|\.pdf|\.xlsx|\/print(\/|$)/i;

const ACTION_BY_METHOD = { GET: 'view', HEAD: 'view', POST: 'create', PUT: 'update', PATCH: 'update', DELETE: 'delete' };

// (actorId|method|path) -> last log epoch-ms. Swept lazily.
const _recent = new Map();
const THROTTLE_MS = 10000;
let _lastSweep = 0;

function _throttled(key, now) {
  if (now - _lastSweep > 60000) {
    for (const [k, t] of _recent) if (now - t > THROTTLE_MS) _recent.delete(k);
    _lastSweep = now;
  }
  const last = _recent.get(key);
  _recent.set(key, now);
  return last != null && (now - last) < THROTTLE_MS;
}

function classify(method, path) {
  if (DOWNLOAD_RX.test(path)) return 'download';
  return ACTION_BY_METHOD[method] || method.toLowerCase();
}

function entityOf(path) {
  // /api/<entity>/<maybe-id>/...  → entity_type + numeric entity_id when present
  const m = path.match(/^\/api\/([a-z0-9-]+)(?:\/([a-z0-9-]+))?/i);
  if (!m) return { entity_type: 'api', entity_id: null };
  const seg2 = m[2] && /^\d+$/.test(m[2]) ? m[2] : null;
  return { entity_type: m[1], entity_id: seg2 };
}

/** 25 Dec 2026 (Wren IT): the child a request was about, when the address says so, so "who has looked at child X" can be answered later. */
function childOf(path, query) {
  const m = /\/(?:child|children)\/(\d{1,9})(?:\/|$)/i.exec(path);
  const v = m ? m[1] : query && (query.child_id || query.childId);
  return typeof v === 'string' && /^\d{1,9}$/.test(v) ? v : null;
}

const isWrite = method => method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';

/**
 * The address with everything particular taken out: '/api/children/:id/notes'. Express knows the
 * route's own pattern once one has matched. When none has (a wrong address), only plain lower-case
 * words from the first two steps are kept, and anything else becomes ':x'.
 */
function pathPattern(req) {
  const base = String(req.baseUrl || '');
  const route = req.route && typeof req.route.path === 'string' ? req.route.path : null;
  const clean = p => p.split('/').map((s) => (!s || /^:[\w?()\\+*]+$/.test(s) || /^[a-z][a-z-]*$/.test(s) ? s : ':x')).join('/');
  if (route != null && base.startsWith('/api')) return clean((base + (route === '/' ? '' : route)).slice(0, 200));
  if (route != null && route.startsWith('/api')) return clean(route.slice(0, 200));
  const parts = String(req.originalUrl || req.url || '').split('?')[0].split('/').slice(0, 12);
  return parts.map((s, i) => (i <= 2 && /^[a-z][a-z-]*$/.test(s)) || !s ? s : ':x').join('/').slice(0, 200);
}

function logFailedWrite(req, method, status) {
  const path = pathPattern(req);
  const user = req.user || {};
  // A page that retries a failing save makes one row every 10 seconds, not hundreds.
  if (_throttled('failed|' + (user.id ?? 'anon') + '|' + method + '|' + path + '|' + status, Date.now())) return;
  recordAudit({
    // Only who and which edition: no headers, so no address or browser either.
    req: { user: req.user, app: req.app, viewAs: req.viewAs, offWifi: req.offWifi },
    ...(user.role === 'parent' ? { actor_email: 'parent' } : {}),   // recordAudit would write the parent's name here
    action: 'failed', entity_type: entityOf(path).entity_type,
    meta: { method, path, status, auto: true },
  });
}

function logRequest(req, res) {
  const path = (req.originalUrl || req.url || '').split('?')[0];
  if (!path.startsWith('/api/')) return;
  for (const rx of SKIP) if (rx.test(path)) return;
  const method = (req.method || 'GET').toUpperCase();
  // Views are throttled; mutations always log.
  const action = classify(method, path);
  const actorId = req.user?.id ?? 'anon';
  if (action === 'view' && _throttled(actorId + '|' + method + '|' + path, Date.now())) return;
  const started = Date.now();
  res.on('finish', () => {
    try {
      const sc = res.statusCode;
      const refused = sc === 401 || sc === 403;
      // Task 1238 (25 Dec 2026): a save that fails is logged too, as action 'failed'. On 30 Oct a
      // tracking save failed for a day and left no trace. Kept to the least that helps: method, the
      // address as a PATTERN (no ids, names or question-mark part), status, and the staff member's id.
      if (sc >= 400 && !refused && isWrite(method)) return logFailedWrite(req, method, sc);
      if (sc >= 400 && sc !== 404 && !refused) return;
      // A screen that retries a refused save must not flood the log: one row per
      // (actor, method, path, status) every 10 seconds.
      if (refused && _throttled('refused|' + actorId + '|' + method + '|' + path + '|' + sc, Date.now())) return;
      const { entity_type, entity_id } = entityOf(path);
      const meta = {
        method, path, status: sc,
        ms: Date.now() - started, portal: req._viaPortal || req._portal || null, auto: true,
      };
      const child = childOf(path, req.query);
      if (child) meta.child_id = child;
      if (refused) { meta.refused = true; meta.attempted = action; }
      recordAudit({
        req, action: refused ? 'denied' : action, entity_type, entity_id, meta,
      });
    } catch { /* never throw */ }
  });
}

module.exports = { logRequest, childOf, pathPattern };
