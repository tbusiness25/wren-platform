'use strict';

// Never operates the door, whatever else the lists say. Checked first.
const DENY_ROLES = new Set([
  'apprentice',          // the owner, 2026-09-04 — the point of this build
  'parent',              // not staff
  'cook', 'chef',        // already blocked by COOK_ALLOW; unchanged, stated here
  'student', 'volunteer', // on placement, unsupervised door release is not theirs
]);

// Practitioner and everything above it. b271 renamed the top of the tree
// (staff.role 'manager' → 'admin', 'deputy_manager' → 'manager'), so BOTH the
// pre- and post-rename spellings are listed: prod is still on the old ones.
const DOOR_OPEN_ROLES = new Set([
  'practitioner', 'senior_practitioner',
  'room_leader', 'room-leader',
  'deputy', 'deputy_manager',
  'manager',
  'admin', 'owner', 'headteacher',
]);

/** The role string to gate on, honouring auth.js's headteacher rewrite. */
function _roleOf(user) {
  if (!user) return '';
  return String(user.role_original || user.role || '');
}

/**
 * May this user operate the front door (release it / answer the intercom)?
 * Fails closed: unknown or missing role → false.
 * @param {object} user  req.user
 */
function canOperateDoor(user) {
  const role = _roleOf(user);
  if (!role) return false;
  if (DENY_ROLES.has(role)) return false;
  return DOOR_OPEN_ROLES.has(role);
}

/**
 * Express middleware. 403s with the same shape door.js has always returned, so
 * the EY door console's existing error handling keeps working unchanged.
 */
/** The same test as src/routes/door.js: the nursery's own address, this machine, a private address or Tailscale. */
function isOnSite(req) {
  const ip = (String(req.headers['cf-connecting-ip'] || '').trim() || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || String(req.ip || '')).replace('::ffff:', '').trim();
  if (!ip) return false;
  if (ip === process.env.NURSERY_PUBLIC_IP || ip === '::1' || /^(127|10|192\.168)\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  const m = /^100\.(\d+)\./.exec(ip); return !!m && +m[1] >= 64 && +m[1] <= 127;
}

function requireDoorRole(req, res, next) {
  if (canOperateDoor(req.user)) {
    // 25 Dec 2026: only from the nursery's own network, the rule /api/door/open always had. The two older ways in did not ask.
    if (isOnSite(req)) return next();
    return res.status(403).json({ error: 'off_site', message: 'The door can only be released from the nursery network.' });
  }
  return res.status(403).json({
    error: 'role_not_permitted',
    message: 'Your role cannot release the front door.',
  });
}

module.exports = { DOOR_OPEN_ROLES, DENY_ROLES, canOperateDoor, requireDoorRole, isOnSite };
