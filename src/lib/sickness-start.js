'use strict';
/**
 * A fresh start for sickness scores (question 10, 27 Dec 2026).
 *
 * settings.sickness_scores_from = 'YYYY-MM-DD'. A score never looks back past that day, on any screen, in the warning ladder or in
 * the review points. Empty, missing or not a date = as before (the last 52 weeks, or the stage's own weeks).
 * Until the day arrives nothing changes, so it can be set early. The absences themselves are never touched: records, sick pay,
 * return-to-work forms and the plain counts of days off still show everything.
 */
const KEY = 'sickness_scores_from';
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s)) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;

async function startDate(db, schema = process.env.PG_SCHEMA || 'ladn') {
  try {
    const { rows } = await db.query(`SELECT value FROM ${schema}.settings WHERE key = $1`, [KEY]);
    const v = rows.length ? String(rows[0].value || '').trim() : '';
    return isDate(v) ? v : null;
  } catch (_) { return null; }
}
/** The first day a score for `from`..`to` looks at. An illness that began before the start day is not counted at all. */
const floor = (from, to, start) => (start && start > from && start <= to ? start : from);

module.exports = { KEY, isDate, startDate, floor };
