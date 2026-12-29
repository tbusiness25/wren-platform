'use strict';
/**
 * 29 Dec 2026, for the nursery, primary and secondary editions: nothing under /api answers somebody who is not signed in, except the short
 * list below. Each of those is a way of signing in, a page meant for the public, or a machine that brings its own proof.
 * Many routes check the sign-in themselves; several (points, clubs, trips, planning, the calendar, who is in today) did not.
 * Any sign-in of ours opens this door (staff, parent, pupil). What each may then read is decided after it: school-parent-guard.js for
 * parents, and the route's own checks for everybody.
 */
const jwt = require('jsonwebtoken');
const media = require('../lib/media-url');

const OPEN = [
  /^\/auth(\/|$)/, /^\/public(\/|$)/, /^\/setup(\/|$)/,              // signing in; public pages; the first-run wizard (shuts itself after)
  /^\/(menus|food-menus)\/public(\/|$)/, /^\/(edition|build|frameworks)$/, /^\/push\/vapid-public-key$/,
  // links sent out, each with its own code in it, which the route checks: a form to sign, a phone's calendar, a survey
  /^\/survey\/(open\/[^/]+|active|permanent|render\/[^/]+|submit|submit-template)(\/|$)/, /^\/permission-slips\/sign\/[^/]+$/,
  /^\/incidents\/sign\/[^/]+$/, /^\/doc-signing\/public\/[^/]+(\/(content|read|sign))?$/, /^\/funding\/declarations\/sign\/[^/]+$/,
  /^\/contracts\/\d+\/sign$/, /^\/supervisions\/form\/[^/]+$/, /^\/calendar\/(child|class|family|school|staff)\/[^/]{16,}$/,
  /^\/secondary-parent\/(parent-login|parent-otp|parent-otp-verify)$/, /^\/secondary-student\/student-login$/,
  /^\/childrens-area(\/|$)/,   // a parent's link, then the child's PIN: its own two headers, checked on every route
  /^\/view-as\/(redeem|exit)$/,
  /^\/(analytics|audit)\/beacon$/, /^\/security-alert$/,
  /^\/(stripe|gocardless)\/webhook$/, /^\/(finance\/xero|open-banking|google-cal)\/callback$/,
  /^\/vapi(\/|$)/, /^\/phone\/(incoming|step|status|voicemail)$/, /^\/clockin\/(dahua-webhook|tap)$/, /^\/vapi-actions\/(screen|staff-sickness)$/,   // machines: a known reader, a shared secret
];

module.exports = function signedInOnly(req, res, next) {
  const p = req.path.length > 1 ? req.path.replace(/\/$/, '') : req.path;
  if (req.method === 'OPTIONS' || OPEN.some((re) => re.test(p))) return next();
  const internal = req.headers['x-wren-internal'];
  if (internal && process.env.WREN_INTERNAL_TOKEN && internal === process.env.WREN_INTERNAL_TOKEN) return next();
  if (req.query.sig && media.verify(req).ok) return next();   // a signed address for a picture or a track. Checked here: many routes never look, so any made-up sig used to open them
  const ticket = [req.query.token, req.query.k].find((x) => typeof x === 'string' && x.startsWith('mt_'));   // five minutes, one file, given to somebody signed in (src/lib/media-url.js)
  if (ticket && (p === '/parents/oral-health/file' ? media.verifySessionToken(ticket, 'parents', 'oral:' + String(req.query.path || ''))
    : media.SESSION_TOKEN_PATH_RE.test('/api' + p) && media.verifySessionToken(ticket, null, req.originalUrl))) return next();
  const h = String(req.headers.authorization || '');
  for (const t of [h.startsWith('Bearer ') ? h.slice(7) : null, req.headers['x-wren-token'], req.query.token, req.query.t]) {
    if (!t || typeof t !== 'string') continue;
    try { const d = jwt.verify(t, process.env.JWT_SECRET); if (d && d.scope !== 'totp_only') return next(); } catch { /* not a sign-in of ours */ }
  }
  res.status(401).json({ error: 'login_required', login: '/login.html' });
};
module.exports.OPEN = OPEN;
