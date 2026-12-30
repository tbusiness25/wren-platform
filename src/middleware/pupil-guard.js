'use strict';
/**
 * 30 Dec 2026: a pupil's sign-in opens the pupils' own pages (/api/secondary-student, which answers from the pupil named in the sign-in) and what a stranger
 * may see. Nothing else. Some shared pages ask only "is somebody signed in?": with a pupil's own sign-in, the whole school's detentions, points and exam
 * entries could be read by typing the address. The parents' version of this is school-parent-guard.js.
 */
const jwt = require('jsonwebtoken');
const { given, OPEN } = require('./signed-in-only');
const OWN = /^\/secondary-student\/(student(\/|$)|student-login$)/;

module.exports = function pupilGuard(req, res, next) {   // mount on /api, after signed-in-only
  const pupil = given(req).some((t) => { try { return jwt.verify(t, process.env.JWT_SECRET).type === 'student'; } catch { return false; } });
  const p = req.path.length > 1 ? req.path.replace(/\/$/, '') : req.path;
  if (!pupil || req.method === 'OPTIONS' || OWN.test(p) || OPEN.some((re) => re.test(p))) return next();
  res.status(403).json({ error: 'not_for_pupils', message: 'A pupil sign-in can only be used for your own pages.' });
};
