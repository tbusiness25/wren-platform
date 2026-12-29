'use strict';
/**
 * away.js (27 Dec 2026) — one answer to "is the manager away today?".
 * Away mode is a switch and a day back. The switch used to be asked on its own, so it went on saying "on annual leave" after the day
 * back until somebody remembered to turn it off. Away = the switch is on AND today, in London, is before the day back (or there is none).
 * notification-rules.js (awayStaffIds) asks the same question inside its own query.
 */
const AWAY_SQL = (a = 'away_mode') => `(${a}.active AND (${a}.return_date IS NULL OR (now() AT TIME ZONE 'Europe/London')::date < ${a}.return_date))`;

/** true or false. Never throws: anything unreadable means "not away". */
async function awayToday(db) {
  try {
    const { rows } = await db.query(`SELECT ${AWAY_SQL()} AS away FROM away_mode WHERE id = 1`);
    return !!(rows[0] && rows[0].away);
  } catch (e) { return false; }
}

/** The first moment of a day in London, in milliseconds: when an automatic reply should stop. */
function londonMidnight(ymd) {
  const utc = Date.parse(ymd + 'T00:00:00Z');
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23' }).format(utc));
  return utc - hour * 3600000;   // 01:00 in summer time means London's midnight was an hour earlier
}

/** Today in London, 'YYYY-MM-DD'. */
const londonToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(now);

module.exports = { AWAY_SQL, awayToday, londonMidnight, londonToday };
