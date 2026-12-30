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
  /^\/contracts\/\d+\/(sign|pdf-public)$/, /^\/supervisions\/form\/[^/]+$/, /^\/calendar\/(child|class|family|school|staff)\/[^/]{16,}$/,
  /^\/secondary-parent\/(parent-login|parent-otp|parent-otp-verify)$/, /^\/secondary-student\/student-login$/,
  /^\/childrens-area(\/|$)/,   // a parent's link, then the child's PIN: its own two headers, checked on every route
  /^\/view-as\/(redeem|exit)$/,
  /^\/(analytics|audit)\/beacon$/, /^\/security-alert$/,
  /^\/(stripe|gocardless)\/webhook$/, /^\/(finance\/xero|open-banking|google-cal)\/callback$/,
  /^\/vapi(\/|$)/, /^\/phone\/(incoming|step|status|voicemail)$/, /^\/clockin\/(dahua-webhook|tap)$/, /^\/vapi-actions\/(screen|staff-sickness)$/,   // machines: a known reader, a shared secret
];

// every place a sign-in may be given in, not only the first one filled in. The two guards beside this file look in the same places
const given = (req) => { const h = String(req.headers.authorization || ''), q = req.query || {};
  return [h.startsWith('Bearer ') ? h.slice(7) : h, req.headers['x-wren-token'], q.token, q.t].flat().filter((t) => t && typeof t === 'string'); };
// 30 Dec 2026: a person who has finished signing in. The same key also signs a link to one supervision form (good for a year), a ticket for one picture,
// and the half of a sign-in before the phone's code: none of those is a sign-in, and each used to open the pages that leave the question to this file.
const isSignIn = (d, p) => Boolean(d) && (d.scope === 'setting-media' ? /^\/setting-content(\/|$)/.test(p) : Boolean(d.role || d.type === 'student') && !/^totp_/.test(String(d.scope || '')));

const HALF = { totp_only: 'Type the code from your phone first.', totp_enroll_required: 'Set up the code on your phone first.' };

module.exports = function signedInOnly(req, res, next) {
  const p = req.path.length > 1 ? req.path.replace(/\/$/, '') : req.path;
  if (req.method === 'OPTIONS') return next();
  if (OPEN.some((re) => re.test(p))) {
    // the phone service's own door also holds the office's list of calls, and that list asks only for a token signed here. So a token of ours has to be a sign-in
    const ours = !/^\/vapi(\/|$)/.test(p) ? [] : given(req).map((t) => { try { return jwt.verify(t, process.env.JWT_SECRET); } catch { return null; } }).filter(Boolean);
    return ours.length && !ours.some((d) => isSignIn(d, p)) ? res.status(403).json({ error: 'totp_required', message: HALF[ours[0].scope] || 'Please sign in.' }) : next();
  }
  const internal = req.headers['x-wren-internal'];
  if (internal && process.env.WREN_INTERNAL_TOKEN && internal === process.env.WREN_INTERNAL_TOKEN) return next();
  if (req.query.sig && media.verify(req).ok) return next();   // a signed address for a picture or a track. Checked here: many routes never look, so any made-up sig used to open them
  const ticket = [req.query.token, req.query.k].find((x) => typeof x === 'string' && x.startsWith('mt_'));   // five minutes, one file, given to somebody signed in (src/lib/media-url.js)
  if (ticket && (p === '/parents/oral-health/file' ? media.verifySessionToken(ticket, 'parents', 'oral:' + String(req.query.path || ''))
    : media.SESSION_TOKEN_PATH_RE.test('/api' + p) && media.verifySessionToken(ticket, null, req.originalUrl))) return next();
  let half = null;
  for (const t of given(req)) { try { const d = jwt.verify(t, process.env.JWT_SECRET); if (isSignIn(d, p)) return next(); if (HALF[d.scope]) half = d.scope; } catch { /* not a sign-in of ours */ } }
  // the words matter: on "login_required" the pages go back to the sign-in page, so a head setting up the code from their phone went round in circles
  if (half) return res.status(403).json({ error: 'totp_required', message: HALF[half] });
  res.status(401).json({ error: 'login_required', login: '/login.html' });
};
module.exports.OPEN = OPEN;
module.exports.given = given;
module.exports.HALF = HALF;
