'use strict';
// 30 Dec 2026: the two narrow sign-in tokens open nothing but the sign-in itself. The rule is editions/ht/server-unified.js's own (b491), as a file, for the
// secondary school's server, which had none: a head's PIN alone opened the whole school there.
//   totp_only             five minutes, between the PIN and the code from the phone
//   totp_enroll_required  a quarter of an hour, for someone who must have a second step and has not set it up yet
const jwt = require('jsonwebtoken');
const MAY = {
  totp_enroll_required: /^\/auth\/(me|logout|refresh|totp\/status|totp\/enroll\/start|totp\/enroll\/verify|google\/config|oidc\/config)\/?$/,
  totp_only: /^\/auth\/(totp|logout)\/?$/,
};
// Every place signed-in-only.js accepts a sign-in from is looked at, not the first one only: a half-finished sign-in given as ?t=, or as x-wren-token
// behind a nonsense Authorization line, used to open the 38 addresses that leave the whole question to that file.
const { given, HALF } = require('./signed-in-only');
module.exports = function twoFactorGate(req, res, next) {   // mount on /api, before any route
  const narrow = given(req).map((t) => { try { return jwt.verify(t, process.env.JWT_SECRET); } catch { return null; } })   // not ours, or too old: the routes refuse it themselves
    .find((d) => d && MAY[d.scope] && !MAY[d.scope].test(req.path));
  if (!narrow) return next();
  const d = narrow;
  res.status(403).json({ error: 'totp_required', message: HALF[d.scope] });
};
