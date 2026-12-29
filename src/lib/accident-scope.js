'use strict';
const { hasCapability } = require('./capabilities');

const OWN_ONLY_ROLES = new Set(['apprentice']);
const READS_THE_REST = ['accidents.edit', 'accidents.sign-off'];

/** true = only their own forms and unfiled drafts; false = as before. */
async function ownAccidentsOnly(user) {
  if (!user || !OWN_ONLY_ROLES.has(String(user.role || ''))) return false;
  for (const cap of READS_THE_REST) if (await hasCapability(user, cap)) return false;
  return true;
}

/** Is this row theirs to read when they read only their own? Needs reported_by and status. */
function isOwnOrDraft(user, row) {
  if (!row) return false;
  if (row.status === 'draft') return true;
  const me = Number(user && user.id);
  return me > 0 && Number(row.reported_by) === me;
}

/** The same thing in SQL: alias of the incidents table, and the number of the parameter that holds the person's id. */
function ownOrDraftSql(alias, paramNo) {
  return `(${alias}.reported_by=$${Number(paramNo)} OR ${alias}.status='draft')`;
}

/** One form: may they read it? The caller has already checked "file an accident" (accidents.create). */
async function mayReadAccident(user, row) {
  return !(await ownAccidentsOnly(user)) || isOwnOrDraft(user, row);
}

const REFUSED = 'You can open the accident forms you filled in yourself. For this one, please ask your room leader.';

module.exports = { ownAccidentsOnly, isOwnOrDraft, ownOrDraftSql, mayReadAccident, REFUSED };
