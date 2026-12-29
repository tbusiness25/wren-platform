'use strict';

const COLUMNS = [
  { key: 'todo',                  label: 'To do' },
  { key: 'doing',                 label: 'Doing' },
  { key: 'stuck_too_hard',        label: 'Stuck: too hard' },
  { key: 'stuck_dont_understand', label: "Stuck: don't understand" },
  { key: 'done',                  label: 'Done' },
];
const COLUMN_KEYS = COLUMNS.map((c) => c.key);
const STUCK_KINDS = ['too_hard', 'dont_understand'];
const DONE_DAYS = 14;   // the Done column shows the last fortnight

/**
 * Which column a task sits in. `in_progress` wins over a stuck reason on purpose: anything that
 * starts the work again (`inbox start`, a tick on Nest, another screen) moves the card to Doing
 * without that code knowing the board exists.
 * @returns {string|null} a COLUMN key, or null for a cancelled task (not on the board)
 */
function columnOf(task) {
  const s = task && task.status;
  if (s === 'done') return 'done';
  if (s === 'in_progress') return 'doing';
  if (s === 'open') {
    if (task.stuck_kind === 'too_hard') return 'stuck_too_hard';
    if (task.stuck_kind === 'dont_understand') return 'stuck_dont_understand';
    return 'todo';
  }
  return null;
}

/** What moving a card INTO a column writes. @returns {{status:string, stuck_kind:string|null}|null} */
function targetOf(column) {
  switch (column) {
    case 'todo':                  return { status: 'open',        stuck_kind: null };
    case 'doing':                 return { status: 'in_progress', stuck_kind: null };
    case 'stuck_too_hard':        return { status: 'open',        stuck_kind: 'too_hard' };
    case 'stuck_dont_understand': return { status: 'open',        stuck_kind: 'dont_understand' };
    case 'done':                  return { status: 'done',        stuck_kind: null };
    default: return null;
  }
}
const labelOf = (column) => (COLUMNS.find((c) => c.key === column) || {}).label || column;
const isStuck = (column) => column === 'stuck_too_hard' || column === 'stuck_dont_understand';

/** Parse the settings value: a JSON array of staff ids. Anything else = nobody (fail closed). */
function parseIds(raw) {
  try {
    const v = JSON.parse(String(raw == null ? '' : raw));
    if (!Array.isArray(v)) return [];
    const out = [];
    for (const x of v) { const n = Number(x); if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n); }
    return out;
  } catch (_) { return []; }
}

let _cache = { at: 0, ids: [] };
/** The staff ids who have the board. Read every 30s, so adding someone needs no restart. */
async function boardStaffIds(db, opts = {}) {
  const now = Date.now();
  if (!opts.fresh && now - _cache.at < 30000) return _cache.ids;
  let ids = [];
  try {
    const { rows: [r] } = await db.query(`SELECT value FROM settings WHERE key = 'task_board_staff_ids'`);
    ids = parseIds(r && r.value);
  } catch (e) { ids = []; }   // no settings row / no table (demo and school editions): nobody has the board
  _cache = { at: now, ids };
  return ids;
}
function _resetCache() { _cache = { at: 0, ids: [] }; }

/** The inbox badge for a card, from its tags. null when the task is not an inbox item. */
function inboxBadge(tags) {
  const t = Array.isArray(tags) ? tags : [];
  if (!t.includes('inbox')) return null;
  const pick = (p) => { const x = t.find((v) => typeof v === 'string' && v.startsWith(p)); return x ? x.slice(p.length) : null; };
  return { from: pick('from:'), for: pick('for:') };
}

/** A dev-labelled task: the helper may also use the developer guide for these. */
function isDevTask(task) {
  const tags = Array.isArray(task && task.tags) ? task.tags : [];
  return tags.some((t) => /^(dev|developer|build|bug)\b/i.test(String(t))) || task.area === 'Wren product' || task.action_kind === 'claude';
}

/**
 * Which tasks are on the board (SQL on alias t; $1 = int[] of board staff ids).
 * A board member's task (owner, assignee or the person who set it), anything nobody has, and every inbox item.
 * Routine staff tasks set and done by practitioners stay on the Staff Tasks board.
 */
const SCOPE_SQL = `(
     t.owner_staff_id = ANY($1::int[]) OR t.created_by = ANY($1::int[])
  OR EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.staff_id = ANY($1::int[]))
  OR (t.owner_staff_id IS NULL AND NOT EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id))
  OR 'inbox' = ANY(t.tags)
)`;

function initials(first, last) {
  const a = String(first || '').trim(), b = String(last || '').trim();
  return ((a[0] || '') + (b[0] || '')).toUpperCase() || '?';
}

module.exports = { COLUMNS, COLUMN_KEYS, STUCK_KINDS, DONE_DAYS, columnOf, targetOf, labelOf, isStuck, parseIds,
  boardStaffIds, inboxBadge, isDevTask, SCOPE_SQL, initials, _resetCache };
