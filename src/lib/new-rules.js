'use strict';
/**
 * new-rules.js — 26 Dec 2026. Three changes that alter a rule, a bill or what families are told. Each is OFF until a manager turns it on in
 * Roost → Settings → New rules. No row, or anything but 'on', means the old behaviour.
 */
const RULES = {
  rule_planner_closed_days: 'Occupancy planner: a bank holiday or closure day has no children and needs no staff (task 787)',
  rule_move_ignores_old_leave: 'Room moves: ignore a leaving date earlier than the move, so the child stays booked in (task 787)',
  rule_birthdays_started: 'Newsletter birthdays: only children who have started, for that week (task 787)',
};
async function ruleOn(db, key) {
  if (!RULES[key]) throw new Error('unknown rule ' + key);
  const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
  return !!rows[0] && String(rows[0].value).trim().toLowerCase() === 'on';
}
module.exports = { RULES, ruleOn };
