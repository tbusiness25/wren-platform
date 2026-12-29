'use strict';
/**
 * supervision-subject.js (25 Dec 2026) — the one rule for what somebody may read of a supervision that is ABOUT them.
 * Used by /api/supervisions; anything else that hands a supervision row to the person it is about should use it too.
 *
 * Held back always:            manager_notes (the box Roost calls "Manager notes (private)").
 * Held back until it is sent:  the manager's ratings, feedback and record of a review still being written.
 * The person is told nothing is there only by its absence: `private_notes_held: true` says the field was left out, never
 * whether anything is in it.
 */
const SENT = ['awaiting_signatures', 'completed'];   // the same two as reviewForCaller in src/routes/supervision-cycle.js

const isSubject = (row, user) => !!(row && user && user.id != null && Number(row.staff_id) === Number(user.id));

function forSubject(row, user) {
  if (!isSubject(row, user)) return row;
  const out = { ...row, private_notes_held: true };
  delete out.manager_notes;
  if (!SENT.includes(out.status) && !out.locked_at) { delete out.manager_ratings; delete out.manager_feedback; delete out.record_text; }
  return out;
}

module.exports = { forSubject, isSubject };
