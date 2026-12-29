'use strict';

/** The number a child row was given automatically (>= 249) can be replaced by the waiting-list one. */
function _autoAssigned(ref) {
  const m = /^LA(\d+)CD$/.exec(String(ref || ''));
  return !ref || (m && Number(m[1]) >= 249);
}

async function adoptWaitlistNumber(db, childId, waitingListId) {
  if (!childId || !waitingListId) return null;
  try {
    const { rows: [w] } = await db.query(`SELECT ey_number FROM waiting_list WHERE id = $1`, [waitingListId]);
    if (!w || !w.ey_number) return null;
    const { rows: [c] } = await db.query(`SELECT eylog_ref FROM children WHERE id = $1`, [childId]);
    if (!c || c.eylog_ref === w.ey_number || !_autoAssigned(c.eylog_ref)) return c ? c.eylog_ref : null;
    await db.query(`UPDATE children SET eylog_ref = $2, updated_at = now() WHERE id = $1`, [childId, w.ey_number]);
    return w.ey_number;
  } catch (e) {
    console.error('[ey-number] adopt', e.message);
    return null;
  }
}

module.exports = { adoptWaitlistNumber };
