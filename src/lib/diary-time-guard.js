'use strict';
const { londonParts } = require('./employment-rules');

const EARLIEST_HOUR = 6;    // a sleep may start from 06:00
const LATEST_HOUR = 20;     // and before 20:00 (the nursery is open 08:00 to 18:00)

/** null when fine; otherwise { error, code } for a 400. Only for sleep entries with a time. */
function sleepTimeProblem(occurredAt, ctx) {
  if (!occurredAt) return null;
  const d = new Date(occurredAt);
  if (Number.isNaN(d.getTime())) return null;      // a bad date is another check's job
  const p = londonParts(d);
  if (p.hh >= EARLIEST_HOUR && p.hh < LATEST_HOUR) return null;
  // times, ids and the route only: no names
  console.warn('[diary] sleep time refused', JSON.stringify(Object.assign({ sent: String(occurredAt), london: p.hm }, ctx || {})));
  return {
    error: `A sleep cannot start at ${p.hm}. Check AM or PM on the clock and set the time again.`,
    code: 'sleep_time_outside_hours',
  };
}

module.exports = { sleepTimeProblem, EARLIEST_HOUR, LATEST_HOUR };
