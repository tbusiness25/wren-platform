'use strict';
/* b782 — a child reported off (parent report, booked holiday) or marked away is SIGNED IN.
   The ratio exclusion of b770 is only a forecast: the moment the child is in the room they count again, so the
   cover plans Wren closed as "no cover needed" because of that child are worked out again in the same request,
   and the lead is told if the room is now short. Nothing here throws into the sign-in route. */
const OFF = require('./offratio');

async function afterSignIn(db, childId, opts) {
  try {
    if (!(await OFF.staffCoverOn(db))) return { checked: false, why: 'module off' };
    const LEADS = require('./absence-leads');
    const today = (opts && opts.today) || LEADS.londonParts(new Date()).ymd;   // opts.today: the tests' day
    const off = await OFF.childrenOffOn(db, today);
    if (!off.has(Number(childId)) && !(opts && opts.wasAway)) return { checked: false, why: 'not reported off' };
    const changed = await require('../routes/absence-line').recheckToday(db, opts && opts.today);
    return { checked: true, reopened: changed };
  } catch (e) {
    console.error('[off-arrival] check failed (the sign-in itself is done):', e.message);
    return { checked: false, error: true };
  }
}
module.exports = { afterSignIn };
