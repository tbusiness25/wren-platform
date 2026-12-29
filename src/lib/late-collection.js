'use strict';
const { closingTimeSetting } = require('./child-day-gate');

const SWITCHES = { enabled: 'late_collection_enabled', slip: 'late_slip_enabled', tell: 'collector_notice_enabled' };

// Terms and Conditions 2026 v1.1, "Late collection charges". Minutes after closing, up to and including → pence.
const BANDS = [[5, 1000], [15, 1500], [30, 2000], [45, 2500]];
const QUARTER = 500, CAP = 5000;

/** What the Terms say for this many minutes after closing. 0 or less = nothing. */
function chargePence(minutes) {
  const m = Math.floor(Number(minutes));
  if (!(m > 0)) return 0;
  const band = BANDS.find(([upTo]) => m <= upTo);
  if (band) return band[1];
  return Math.min(CAP, BANDS[BANDS.length - 1][1] + Math.ceil((m - 45) / 15) * QUARTER);
}

/** 'HH:MM' → minutes since midnight, or null when it is not a time. */
function toMin(hhmm) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** The clock on the wall in London, 'HH:MM'. */
function londonTime(d = new Date()) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
}

async function switches(db) {
  const { rows } = await db.query('SELECT key, value FROM settings WHERE key = ANY($1)', [Object.values(SWITCHES)]);
  const on = (k) => rows.some((r) => r.key === k && String(r.value).trim() === 'true');
  const enabled = on(SWITCHES.enabled);
  return { enabled, slip: enabled && on(SWITCHES.slip), tell: on(SWITCHES.tell) };
}

/** The office has just confirmed somebody new to collect: tell the staff, naming nobody. The names are on the register, at sign-out. */
async function newCollector(db) {
  try {
    if (!(await switches(db)).tell) return false;
    require('../services/notification-dispatcher').notify('parent_change_request', 'all-staff', null, 'Somebody new may collect a child',
      'The office has confirmed a new person for one of the children. Check the names on the register when you sign a child out.', { link: '/ey/register' });
    return true;
  } catch (e) { console.error('[late-collection] notice:', e.message); return false; }
}

/** What sign-out adds to its answer: {} unless the switch is on and it is past closing. Never stops a child being signed out. */
async function afterSignOut(db) {
  try {
    if (!(await switches(db)).enabled) return {};
    const closing = await closingTimeSetting(db), now = londonTime();
    const minutes = toMin(now) - toMin(closing);
    return minutes > 0 ? { late: { minutes, closing, now } } : {};
  } catch (e) { console.error('[late-collection]', e.message); return {}; }
}

module.exports = { SWITCHES, chargePence, toMin, londonTime, switches, afterSignOut, newCollector };
