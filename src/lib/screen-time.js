'use strict';
/**
 * screen-time.js (24 Dec 2026, night build "insight") — turning screen beacons into minutes, once and in one place.
 * Used by staff-workload.js (the team, nobody named), staff-usage-own.js (one person, after the notice) and ahead.
 *   the gap from an event to the next counts for that event when it is 5 minutes or less; longer means the tablet was put down
 *   closing a page adds nothing; the last event of a day adds nothing: never invent time
 */
const IDLE_CAP_S = 5 * 60;

/**
 * PURE. Events of any number of people, sorted by person then time, into one row per event:
 *   { actor_id, action, page, label, at (ms), seconds }   seconds = active time credited to that event.
 * A page view repeated within a second is a page that loads both copies of the beacon: the twin is dropped.
 * Times are when the server got the event (the browser sends them in batches of up to 15 seconds), so they are good
 * for minutes, not for seconds.
 */
function sessionise(events) {
  const out = [];
  const lastView = new Map();
  let who = null;
  for (const e of events) {
    if (e.actor_id !== who) { who = e.actor_id; lastView.clear(); }
    const at = new Date(e.occurred_at).getTime();
    if (e.action === 'page_view') {
      const prev = lastView.get(e.page);
      lastView.set(e.page, at);
      if (prev != null && at - prev < 1000) continue;
    }
    out.push({ actor_id: e.actor_id, action: e.action, page: e.page || '', label: e.label || '', at, seconds: 0 });
  }
  for (let i = 0; i < out.length - 1; i++) {
    const e = out[i], n = out[i + 1];
    if (e.action === 'session_end' || n.actor_id !== e.actor_id) continue;
    const gap = (n.at - e.at) / 1000;
    if (gap > 0 && gap <= IDLE_CAP_S) e.seconds = gap;
  }
  return out;
}

module.exports = { sessionise, IDLE_CAP_S };
