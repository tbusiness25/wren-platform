'use strict';
/* safeguarding-write.js — who may WRITE on a safeguarding concern (25 Dec 2026).
 * Any member of staff in the nursery could change one by its number, add or tick off its actions and draw on its body map, and the answer to a change was
 * the whole record, confidential or not. The rule is the one the list of concerns already uses for reading (safeguarding.js, q02): the leads for
 * safeguarding, the person who reported it, and a room leader when it is not confidential.
 * It is written into the statement's own WHERE, so there is no gap between asking and changing.
 *   n = the first free $ number, t = the name the concerns table has in the statement */
const { hasRole } = require('../middleware/auth');

function mayWrite(req, n, t) {
  return {
    sql: ` AND ($${n}::boolean OR ${t}.reported_by = $${n + 1}::int OR ($${n + 2}::boolean AND ${t}.is_confidential = false))`,
    params: [hasRole(req.user, ['manager', 'deputy_manager', 'admin', 'headteacher']), Number(req.user.id) || 0, hasRole(req.user, ['room_leader'])],
  };
}

module.exports = { mayWrite };
