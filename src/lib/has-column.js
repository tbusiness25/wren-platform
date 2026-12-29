'use strict';
// rc3 (1 Dec 2026) — "does this database have that column yet?", cached for a minute.
//
// On dev this question is answered by src/lib/bank-match-evidence.js (b543). b543 has
// not shipped, so release carries only this one function of it, for b659: code that
// names a column the migration has not added yet must behave as it did before, not fail.
// The schema argument is kept so the calls read the same as dev's; the lookup itself uses
// the connection's own schema, like every other query in these files.
const _cache = new Map();
async function hasColumn(db, schema, table, column) {
  const key = `${table}.${column}`;
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.v;
  try {
    const { rows: [r] } = await db.query(
      `SELECT 1 AS ok FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
      [table, column]);
    const v = !!r;
    _cache.set(key, { v, at: Date.now() });
    return v;
  } catch (_) { return false; }
}
module.exports = { hasColumn };
