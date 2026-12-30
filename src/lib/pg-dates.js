'use strict';
/**
 * 30 Dec 2026: a DATE column is a day, not a moment. The database driver turns it into midnight on the computer's own clock. On a nursery's
 * server that clock is UTC, so the text a page gets is "2023-07-10T00:00:00.000Z" and cutting off the time gives the right day. An installed Wren
 * runs on London time: in summer midnight is 11pm the evening before in UTC, so the same cut gave 9 July. More than half of all dates of birth
 * showed a day early in the edit forms, and Save would have kept them.
 *
 * So a DATE now writes itself out the same way whatever the clock says. It is still a Date, so everything that reads it as one carries on working.
 * On a UTC computer nothing changes at all. Loaded by src/db/connection.js, so every part of the program gets it.
 */
const { types } = require('pg');
const two = (n) => String(n).padStart(2, '0');
class Day extends Date {
  toISOString() { return isNaN(this) ? super.toISOString() : `${String(this.getFullYear()).padStart(4, '0')}-${two(this.getMonth() + 1)}-${two(this.getDate())}T00:00:00.000Z`; }
  toJSON() { return isNaN(this) ? null : this.toISOString(); }
}
const DATE = 1082, before = types.getTypeParser(DATE, 'text');
if (!before.wrenDay) {
  const parse = (v) => { const d = before(v); return d instanceof Date ? new Day(d.getTime()) : d; };
  parse.wrenDay = true;
  types.setTypeParser(DATE, 'text', parse);
}
module.exports = { Day };
