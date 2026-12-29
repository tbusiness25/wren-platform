'use strict';
const STATUSES = ['triage', 'todo', 'scheduled', 'ready', 'running', 'blocked', 'review'];
const COLUMNS = [
  { key: 'sort',      label: 'To sort',                     hint: 'No area or no kind yet. Say what it is and it moves on.' },
  { key: 'todo',      label: 'To do',                       hint: 'Yours or the team\'s to do.' },
  { key: 'assistant', label: 'Assistant working',           hint: 'Waiting for the assistant, or being prepared now.' },
  { key: 'signoff',   label: 'Ready for you to sign off',   hint: 'Prepared. Nothing goes out until you say so.' },
  { key: 'waiting',   label: 'Waiting on someone',          hint: 'Stopped until somebody answers, or until a date.' },
  { key: 'done',      label: 'Done',                        hint: 'Finished in the last fortnight.' },
];
const COLUMN_KEYS = COLUMNS.map((c) => c.key);
const OF_STATUS = { triage: 'sort', todo: 'todo', scheduled: 'waiting', ready: 'assistant', running: 'assistant', blocked: 'waiting', review: 'signoff', done: 'done' };
const labelOf = (key) => (COLUMNS.find((c) => c.key === key) || {}).label || key;
const DONE_DAYS = 14;
const BOARD_KINDS = ['can_do', 'can_prepare', 'person_only'];
const BLOCK_KINDS = ['dependency', 'needs_input', 'capability', 'transient'];
const AREAS = ['Money', 'Staff & HR', 'Children & families', 'Compliance & safeguarding', 'Building & kit', 'Wren product', 'getwren learning', 'Sales & demos', 'IT & security', 'Admin'];
const ACTION_KINDS = ['do', 'decide', 'waiting', 'claude'];

/** Tasks other parts of Wren make when something is prepared and only a yes is missing. */
const YES_SOURCES = new Set(['review', 'signoff']);

/**
 * The Hermes status of a task, worked out from what is already on the row. null = not on the board (cancelled, archived).
 * The order matters: what a person did last wins over what the assistant left behind.
 */
function statusOf(t, now = new Date()) {
  if (!t || t.archived_at || t.status === 'cancelled') return null;
  if (t.status === 'done') return 'done';
  const b = t.board_status || null;
  if (b === 'running' || b === 'ready' || b === 'review') return b;
  if (t.claude_state === 'ready_to_review') return 'review';                       // Claude's build jobs come back the same way
  if (t.status === 'in_progress') return 'todo';                                   // a person has started: it is not waiting on anybody
  if (t.stuck_kind) return 'blocked';                                              // the older board's two Stuck columns
  if (b === 'scheduled') return t.board_wake_at && new Date(t.board_wake_at) <= now ? 'todo' : 'scheduled';
  if (b) return b;
  if (t.pending_yes) return 'review';                                              // a cover plan is waiting for a yes right now
  if (YES_SOURCES.has(t.source) || (Array.isArray(t.tags) && t.tags.includes('review'))) return 'review';
  if (t.action_kind === 'waiting') return 'blocked';
  if (!t.area || !t.action_kind) return 'triage';
  return 'todo';
}
const columnOf = (t, now) => { const s = statusOf(t, now); return s ? OF_STATUS[s] : null; };

/** Where a person may put a card. The sign-off column is filled by work being ready, never by hand. */
function canPlace(from, to, { assistantOn = false } = {}) {
  if (!COLUMN_KEYS.includes(to)) return { ok: false, why: 'There is no such column.' };
  if (to === 'signoff') return { ok: false, why: 'Cards arrive here when something is ready for you. You cannot put one here by hand.' };
  if (to === 'assistant' && !assistantOn) return { ok: false, why: 'The assistant is switched off.' };
  return { ok: true };
}

const isOn = (v) => ['on', 'true', '1', 'yes'].includes(String(v == null ? '' : v).replace(/"/g, '').trim().toLowerCase());
const KEYS = { board: 'task_board_v2_enabled', assistant: 'task_board_assistant_enabled', picks: 'task_board_assistant_picks',
  daily_max: 'task_board_assistant_daily_max', quiet_minutes: 'task_board_assistant_quiet_minutes', web: 'task_board_assistant_web' };
/** Every switch, read fresh. Anything missing or unreadable is off. */
async function settings(db) {
  let rows = [];
  try { rows = (await db.query('SELECT key, value FROM settings WHERE key = ANY($1::text[])', [Object.values(KEYS)])).rows; } catch (_) { rows = []; }
  const v = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const num = (k, d, lo, hi) => { const n = parseInt(String(v[k] == null ? '' : v[k]).replace(/"/g, ''), 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const board = isOn(v[KEYS.board]);
  return { board, assistant: board && isOn(v[KEYS.assistant]), picks: v[KEYS.picks] == null ? true : isOn(v[KEYS.picks]),
    daily_max: num(KEYS.daily_max, 40, 0, 500), quiet_minutes: num(KEYS.quiet_minutes, 3, 0, 120), web: isOn(v[KEYS.web]) };
}
/** Is the migration in? Every route answers "not set up" rather than failing when it is not. */
async function ready(db) {
  try {
    const { rows: [r] } = await db.query(`SELECT to_regclass('task_briefs') IS NOT NULL AS briefs, to_regclass('task_board_runs') IS NOT NULL AS runs,
      EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('tasks') AND attname = 'board_status' AND NOT attisdropped) AS col`);
    return !!(r && r.briefs && r.runs && r.col);
  } catch (_) { return false; }
}

const hist = async (db, taskId, actorId, action, detail) => {
  try { await db.query('INSERT INTO task_history (task_id, actor_id, action, detail) VALUES ($1,$2,$3,$4::jsonb)', [taskId, actorId || null, action, detail ? JSON.stringify(detail) : null]); } catch (_) { /* history never breaks the act */ }
};
const say = (db, taskId, who, body) => db.query('INSERT INTO task_comments (task_id, author_id, author_name, body) VALUES ($1,$2,$3,$4)',
  [taskId, who && who.id ? Number(who.id) : null, (who && who.name) || 'The assistant', String(body || '').slice(0, 4000)]);

/** A person moved or answered the card while the assistant had it: its claim ends, so what it hands back later is refused. */
async function takeBack(db, taskId, why) {
  const { rowCount } = await db.query(`UPDATE task_board_runs SET status = 'ended', ended_at = now(), outcome = 'taken_back', summary = $2 WHERE task_id = $1 AND ended_at IS NULL`, [taskId, why || null]);
  return rowCount > 0;
}

module.exports = { STATUSES, COLUMNS, COLUMN_KEYS, OF_STATUS, DONE_DAYS, BOARD_KINDS, BLOCK_KINDS, AREAS, ACTION_KINDS, KEYS,
  statusOf, columnOf, labelOf, canPlace, settings, ready, isOn, hist, say, takeBack };
