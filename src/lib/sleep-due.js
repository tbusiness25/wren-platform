'use strict';
/* Task 638 — who is asleep and when their next check is due. One answer, for the room boards and for the
 * sleep chart in Nest. Reads only: a sleep check is a statutory record and nothing here writes or changes one.
 *
 * A child is asleep from the first check of a nap until someone records them awake (a check marked awake,
 * or the nap in the diary with its end), and drops off by themselves 90 minutes after the last check.
 * How often a check is due is the nursery's own setting (Roost, Room boards): board_sleep_check_minutes. */
const TZ = 'Europe/London';
const DROP_OFF_MIN = 90;

const londonDate = now => now.toLocaleDateString('en-CA', { timeZone: TZ });
const hhmm = d => d.toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

async function setting(db, key, dflt) {
  const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows.length && rows[0].value != null && rows[0].value !== '' ? rows[0].value : dflt;
}

/** Minutes between checks. Never under 5, as on the boards. */
async function every(db) { return Math.max(5, Number(await setting(db, 'board_sleep_check_minutes', '10')) || 10); }

/** The on-screen reminder in Nest: settings.sleep_overdue_reminder, off unless it says 'on'. */
async function reminderOn(db) { return (await setting(db, 'sleep_overdue_reminder', 'off')) === 'on'; }

/**
 * @param {object} db
 * @param {object} [o]
 * @param {number[]|null} [o.childIds]  only these children; null for the whole nursery
 * @returns {Promise<Array<{child_id:number,last:string,due:string,over_mins:number}>>} soonest due first
 */
async function sleeping(db, { childIds = null, now = new Date(), everyMin = null } = {}) {
  if (childIds && !childIds.length) return [];
  const step = everyMin || await every(db);
  const day = londonDate(now);
  const { rows: last } = await db.query(
    `SELECT DISTINCT ON (child_id) child_id, COALESCE(checked_at, check_time) AS at, COALESCE(is_sleeping, true) AS asleep
       FROM sleep_checks
      WHERE ($1::int[] IS NULL OR child_id = ANY($1::int[]))
        AND (COALESCE(checked_at, check_time) AT TIME ZONE '${TZ}')::date = $2::date
      ORDER BY child_id, COALESCE(checked_at, check_time) DESC, id DESC`, [childIds, day]);
  const open = last.filter(c => c.asleep && now - new Date(c.at) <= DROP_OFF_MIN * 60000);
  if (!open.length) return [];
  const { rows: naps } = await db.query(
    `SELECT child_id, max(occurred_at + make_interval(mins => COALESCE(duration_minutes, 0))) AS ended
       FROM diary_entries
      WHERE child_id = ANY($1::int[]) AND entry_type = 'sleep' AND deleted_at IS NULL AND duration_minutes IS NOT NULL
        AND (occurred_at AT TIME ZONE '${TZ}')::date = $2::date
      GROUP BY child_id`, [open.map(c => c.child_id), day]);
  const ended = new Map(naps.map(n => [n.child_id, new Date(n.ended)]));
  return open
    .filter(c => !(ended.has(c.child_id) && ended.get(c.child_id) >= new Date(c.at)))
    .map(c => {
      const at = new Date(c.at), due = new Date(at.getTime() + step * 60000);
      return { child_id: c.child_id, last: hhmm(at), due: hhmm(due), over_mins: Math.max(0, Math.round((now - due) / 60000)), t: due.getTime() };
    })
    .sort((a, b) => a.t - b.t)
    .map(({ t, ...c }) => c);
}

module.exports = { every, reminderOn, sleeping };
