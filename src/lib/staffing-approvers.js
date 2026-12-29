'use strict';

const DEFAULT_APPROVERS = [1];
const SETTING_KEY = 'staffing_approver_ids';

function _parse(raw) {
  if (raw == null || raw === '') return null;
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch (_) { return null; }
  }
  if (!Array.isArray(parsed)) return null;
  const ids = parsed.map(Number).filter(n => Number.isInteger(n) && n > 0);
  return ids.length ? [...new Set(ids)] : null;
}

/** The approver staff ids. Always at least one id — falls back to [1]. */
async function approverIds(db) {
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [SETTING_KEY]);
    const ids = rows.length ? _parse(rows[0].value) : null;
    if (ids) return ids;
  } catch (_) { /* settings unavailable — fail CLOSED, to the owner */ }
  return [...DEFAULT_APPROVERS];
}

/** Is this user (req.user, or a bare staff id) allowed to authorise an extra? */
async function isApprover(db, user) {
  const id = (user && typeof user === 'object') ? Number(user.id) : Number(user);
  if (!Number.isInteger(id)) return false;
  return (await approverIds(db)).includes(id);
}

/** Approvers with their names, for a UI list and for notification wording. */
async function approvers(db) {
  const ids = await approverIds(db);
  try {
    const { rows } = await db.query(
      `SELECT id, first_name, last_name, role FROM staff WHERE id = ANY($1::int[]) ORDER BY id`, [ids]);
    // An id in the setting with no staff row is still an approver id — report it
    // rather than dropping it, so a stale setting is visible instead of silent.
    const found = new Set(rows.map(r => r.id));
    const out = rows.map(r => ({
      id: r.id, name: [r.first_name, r.last_name].filter(Boolean).join(' ') || `Staff #${r.id}`,
      role: r.role, missing: false,
    }));
    for (const id of ids) if (!found.has(id)) out.push({ id, name: `Staff #${id}`, role: null, missing: true });
    return out;
  } catch (_) {
    return ids.map(id => ({ id, name: `Staff #${id}`, role: null, missing: true }));
  }
}

async function approverLabel(db) {
  const list = await approvers(db);
  const names = list.map(a => (a.name || '').split(' ')[0]).filter(Boolean);
  if (!names.length) return 'a manager';
  if (names.length === 1) return names[0];
  return names.slice(0, -1).join(', ') + ' or ' + names[names.length - 1];
}

/** Save the list (callers must already have checked the caller IS an approver). */
async function setApproverIds(db, ids, byStaffId) {
  const clean = (Array.isArray(ids) ? ids : []).map(Number)
    .filter(n => Number.isInteger(n) && n > 0);
  const uniq = [...new Set(clean)];
  // An empty list would lock everyone out of their own setting. Refuse it.
  if (!uniq.length) {
    const e = new Error('At least one approver is needed — an empty list would leave nobody able to agree extra hours.');
    e.code = 'approvers_empty';
    throw e;
  }
  await db.query(
    `INSERT INTO settings (key, value, updated_by, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=NOW()`,
    [SETTING_KEY, JSON.stringify(uniq), byStaffId || null]);
  return uniq;
}

module.exports = {
  DEFAULT_APPROVERS, SETTING_KEY,
  approverIds, isApprover, approvers, approverLabel, setApproverIds,
};
