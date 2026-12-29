'use strict';
/**
 * b760 (16 Dec 2026) — what a BrightHR absence is called in Wren.
 *
 * BrightHR's API sends every bank holiday as a "Holiday" absence for each person. Stored as holiday, it was
 * counted against annual leave a second time (the leave engine adds its own bank-holiday rows) and the old
 * payroll page took it off pay. A one-day "Holiday" that falls on an England-and-Wales bank holiday is
 * therefore stored as 'public_holiday': leave ignores it (it only reads request_type = 'holiday') and
 * payroll treats it as paid (payroll-file.js classify() -> 'closure').
 *
 * Used by scripts/brighthr-sync.js (new rows) and scripts/b760/reclassify-bank-holidays.js (rows already synced).
 */
const { isBankHoliday } = require('./uk-bank-holidays');

const ABS_TYPE_MAP = { holiday: 'holiday', sickness: 'sick', toil: 'toil', other: 'other' };
const PUBLIC_HOLIDAY = 'public_holiday';

/** True for a one-day booking that sits on a bank holiday. A longer booking that merely spans one is real leave. */
function isBankHolidayBooking(start, end) {
  const s = String(start || '').slice(0, 10), e = String(end || start || '').slice(0, 10);
  return !!s && s === e && isBankHoliday(s);
}

/** BrightHR's $type (Holiday | Sickness | Toil | Other) and the booking's dates -> Wren's absence_type. */
function wrenType(brightHrType, start, end) {
  const t = ABS_TYPE_MAP[String(brightHrType || '').toLowerCase().trim()] || 'other';
  return t === 'holiday' && isBankHolidayBooking(start, end) ? PUBLIC_HOLIDAY : t;
}

module.exports = { ABS_TYPE_MAP, PUBLIC_HOLIDAY, isBankHolidayBooking, wrenType };
