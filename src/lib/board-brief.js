'use strict';
/**
 * board-brief.js — 24 Dec 2026. Reading the brief on a card. Kept apart from board-signoff.js so that the assistant's side can read a brief
 * without loading a single action.
 */
const AUDIENCES = { families: 'a family', staff: 'the team', council: 'the council or Ofsted', supplier: 'a supplier', internal: 'nobody: it is for our own use' };
const TO_REVIEW = new Set(['families', 'staff', 'council', 'supplier']);

async function latestBrief(db, taskId) {
  const { rows: [b] } = await db.query('SELECT id, task_id, run_id, version, what_this_is, background, rules, options, drafts, missing, question, model, private_to, made_by, mark, mark_note, marked_at, created_at FROM task_briefs WHERE task_id = $1 ORDER BY version DESC LIMIT 1', [taskId]);
  return b || null;
}
const maySeeBrief = (b, staffId) => !b || b.private_to == null || Number(b.private_to) === Number(staffId);

module.exports = { AUDIENCES, TO_REVIEW, latestBrief, maySeeBrief };
