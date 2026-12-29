'use strict';
/**
 * workflows/clock.js — 24 Dec 2026. Times for the workflow engine, always London wall-clock time.
 *
 * A nursery thinks in "Monday at 8", never in UTC, and the server runs in UTC. The old automations used the
 * server's own clock, so every time was an hour out from March to October. Everything here takes and gives
 * plain days ('2027-03-28') and times ('08:00') and only turns them into an instant at the very end.
 *
 * The two odd nights of the year, decided once here:
 *   · clocks go forward (01:00 to 02:00 does not exist): a job set for 01:30 runs at 02:30 that morning. Once.
 *   · clocks go back (01:00 to 02:00 happens twice): a job set for 01:30 runs the first time round. Once,
 *     because its key is the DAY it was for, not the instant it ran.
 */
const TZ = 'Europe/London';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const _ymd = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const _hm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const _long = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

const isDay = (s) => typeof s === 'string' && DAY.test(s) && !isNaN(new Date(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const isTime = (s) => typeof s === 'string' && TIME.test(s);
const dayOf = (d) => _ymd.format(d);
const timeOf = (d) => _hm.format(d);
const addDays = (day, n) => { const d = new Date(day + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + Number(n)); return d.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
const dowOf = (day) => new Date(day + 'T00:00:00Z').getUTCDay();   // 0 = Sunday
const lastOfMonth = (day) => { const [y, m] = day.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
const longDay = (day) => (isDay(day) ? _long.format(new Date(day + 'T00:00:00Z')).replace(',', '') : '');

/** London day + time → the real instant. */
function at(day, time) {
  const guess = new Date(`${day}T${time}:00Z`);
  for (const mins of [60, 0]) {                 // summer first, so a doubled time is its first pass
    const t = new Date(guess.getTime() - mins * 60000);
    if (dayOf(t) === day && timeOf(t) === time) return t;
  }
  return guess;                                  // the hour that does not exist: 01:30 → 02:30 summer time
}

const EVERY = ['day', 'weekday', 'week', 'month', 'quarter', 'year', 'once'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const nth = (n) => n + (n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th');

/** Is this plain day one the schedule names? The 31st in a 30-day month means the last day of it. */
function names(s, day) {
  const [, m, d] = day.split('-').map(Number);
  const dom = () => d === Math.min(s.dom === 'last' ? 31 : Number(s.dom) || 1, lastOfMonth(day));
  switch (s.every) {
    case 'day': return true;
    case 'weekday': { const w = dowOf(day); return w > 0 && w < 6; }
    case 'week': return dowOf(day) === (Number.isInteger(s.dow) ? s.dow : 1);
    case 'month': return dom();
    case 'quarter': return [1, 4, 7, 10].includes(m) && dom();
    case 'year': return m === (Number(s.month) || 1) && dom();
    case 'once': return day === s.day;
    default: return false;
  }
}

/**
 * Every time this schedule falls in (from, to], oldest first.
 * closed(day) says whether the nursery is shut. if_closed: 'run' | 'next_open' | 'skip'.
 * A daily job never moves to the next open day (it would run twice there): it skips.
 */
function occurrences(s, from, to, closed = () => false) {
  const time = isTime(s.time) ? s.time : '08:00';
  const daily = s.every === 'day' || s.every === 'weekday';
  const rule = s.if_closed || 'next_open';
  const out = [];
  let day = addDays(dayOf(from), rule === 'next_open' && !daily ? -31 : -1);
  const end = dayOf(to);
  for (let i = 0; day <= end && i < 4000; i++, day = addDays(day, 1)) {
    if (!names(s, day)) continue;
    let run = day;
    if (rule !== 'run' && closed(day)) {
      if (rule === 'skip' || daily) continue;
      let n = 0;
      while (closed(run) && n++ < 31) run = addDays(run, 1);
      if (n > 31) continue;
    }
    const when = at(run, time);
    if (when > from && when <= to) out.push({ key: 'time:' + day, day: run, for_day: day, at: when });
  }
  return out;
}

/** "every Monday at 08:00" */
function say(s) {
  const t = isTime(s.time) ? s.time : '08:00';
  const dom = s.dom === 'last' ? 'last day' : nth(Number(s.dom) || 1);
  const what = {
    day: 'every day', weekday: 'every weekday', week: 'every ' + DAY_NAMES[Number.isInteger(s.dow) ? s.dow : 1],
    month: `on the ${dom} of every month`, quarter: `on the ${dom} of January, April, July and October`,
    year: `every year on ${s.dom === 'last' ? 'the last day of ' : (Number(s.dom) || 1) + ' '}${MONTHS[(Number(s.month) || 1) - 1]}`,
    once: 'once, on ' + longDay(s.day),
  }[s.every] || 'at a set time';
  return `${what} at ${t}`;
}

module.exports = { TZ, EVERY, DAY_NAMES, MONTHS, isDay, isTime, dayOf, timeOf, addDays, daysBetween, dowOf, longDay, at, occurrences, say, nth };
