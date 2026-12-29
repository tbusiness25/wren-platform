'use strict';
/* 27 Dec 2026 (question 13): training that somebody adds for themselves counts on the Single Central Record, or as in date anywhere,
 * only when a manager has confirmed it. What was on file before that day counts as it did (migrations/2026-12-27-training-confirm.sql).
 *
 *   waits     a record a person writes or changes about themselves. Not one a manager writes, and not a course passed in Wren (Wren marked it).
 *   confirmed one tap by a manager on the Training tab or the Single Central Record. Nobody confirms their own.
 *
 * trainingRecords() in training-matrix.js leaves the waiting ones out of every sum and hands them over as `waiting`. */
const SOURCES = { cpd_records: 'cpd_records', mandatory_training: 'mandatory_training' };
/** For a WHERE or a SELECT: is this row waiting? Reads false where the migration has not been run (another edition, or a release before its migration). */
const waitingSql = alias => `COALESCE((to_jsonb(${alias})->>'awaiting_confirmation')::boolean, false)`;

let there = false;
async function ready(db) {
  if (there) return true;
  const { rows } = await db.query(`SELECT count(*)::int AS n FROM information_schema.columns
    WHERE table_schema = current_schema() AND column_name = 'awaiting_confirmation' AND table_name IN ('cpd_records', 'mandatory_training')`);
  return (there = rows[0].n === 2);
}
/** Mark a record as waiting. `db` may be the client of an open transaction. */
async function wait(db, source, id) {
  if (!SOURCES[source] || !(await ready(db))) return false;
  await db.query(`UPDATE ${SOURCES[source]} SET awaiting_confirmation = true, confirmed_by = NULL, confirmed_at = NULL WHERE id = $1`, [id]);
  return true;
}
/** A manager says it is right. → { ok } or { error, status } */
async function confirm(db, source, id, by) {
  if (!SOURCES[source] || !Number.isInteger(id) || id < 1) return { status: 400, error: 'Say which record.' };
  if (!(await ready(db))) return { status: 409, error: 'This copy of Wren does not keep confirmations yet.' };
  const { rows } = await db.query(`SELECT staff_id, awaiting_confirmation AS waiting FROM ${SOURCES[source]} WHERE id = $1`, [id]);
  if (!rows.length) return { status: 404, error: 'That record is no longer there.' };
  if (Number(rows[0].staff_id) === Number(by)) return { status: 403, error: 'Somebody else has to confirm your own training.' };
  if (!rows[0].waiting) return { ok: true, already: true, staff_id: rows[0].staff_id };
  await db.query(`UPDATE ${SOURCES[source]} SET awaiting_confirmation = false, confirmed_by = $2, confirmed_at = now() WHERE id = $1 AND awaiting_confirmation`, [id, by]);
  return { ok: true, staff_id: rows[0].staff_id };
}
module.exports = { waitingSql, ready, wait, confirm, SOURCES };
