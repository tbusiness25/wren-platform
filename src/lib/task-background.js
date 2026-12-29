'use strict';
/**
 * task-background.js — b598. One task's 2-4 sentence background note.
 *
 * Written ONLY by the local model, through sovereign-model.js — the same module
 * b235 uses to read nursery correspondence, which makes a cloud fallback
 * structurally impossible (assertLocalHost), not merely a policy choice. There is
 * no other model call anywhere in this file.
 *
 * "No invented facts": the prompt is built entirely from this task's own columns,
 * its parent/children, its linked record's type+ref, and titles of open tasks in
 * the same area that read as near-duplicates (reusing task-duplicates.js's own
 * embedding comparison — not a second implementation of "looks like a dupe").
 * The model is told to say "Not much background recorded." when that is thin.
 *
 * A task is only re-written when its SOURCE CONTENT actually changed: the hash in
 * background_source_hash is of the exact text handed to the model, so an edit to
 * any ingredient (title, tags, a sub-task renamed, a new duplicate appearing)
 * invalidates it, and an unrelated column changing does not.
 */
const crypto = require('crypto');
const sovereign = require('./sovereign-model');
const taskDuplicates = require('./task-duplicates');

const NOT_MUCH = 'Not much background recorded.';
const SIBLING_SEARCH_LIMIT = 40;

function hashOf(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

/** Open tasks in the same area that embed as a likely duplicate of this one — titles only. */
async function findSiblingTitles(db, task) {
  if (!task.area) return [];
  const { rows: others } = await db.query(
    `SELECT id, title, description, area, created_at, updated_at FROM tasks
      WHERE area = $1 AND id <> $2 AND status IN ('open','in_progress') AND archived_at IS NULL
        -- b598 review (17 Nov): the note is shown to everyone who can see THIS task, so it may only name
        -- tasks those people could see anyway: the same owner's own tasks, and only when nobody else is
        -- assigned to this one. Otherwise no "possible duplicate" line at all.
        AND owner_staff_id IS NOT DISTINCT FROM $4
        AND NOT EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = $2 AND a.staff_id IS DISTINCT FROM $4)
      ORDER BY id DESC LIMIT $3`,
    [task.area, task.id, SIBLING_SEARCH_LIMIT, task.owner_staff_id == null ? null : Number(task.owner_staff_id)]);
  if (!others.length) return [];
  try {
    const pairs = await taskDuplicates.findDuplicatePairs([task, ...others]);
    return pairs
      .filter((p) => p.a.id === task.id || p.b.id === task.id)
      .map((p) => (p.a.id === task.id ? p.b.title : p.a.title));
  } catch (e) {
    // The embedding model answering a different question than the one background.js is asking
    // (down, or just slow) must never block the background note itself — go without siblings.
    console.error('[task-background] sibling lookup failed:', e.message);
    return [];
  }
}

/** Everything the prompt is allowed to know about this task. No row content beyond this. */
async function gatherContext(db, task) {
  const [parent, children, siblings] = await Promise.all([
    task.parent_task_id
      ? db.query(`SELECT id, title FROM tasks WHERE id=$1`, [task.parent_task_id]).then((r) => r.rows[0] || null)
      : Promise.resolve(null),
    db.query(`SELECT id, title, status FROM tasks WHERE parent_task_id=$1 ORDER BY id`, [task.id]).then((r) => r.rows),
    findSiblingTitles(db, task),
  ]);
  return { task, parent, children, siblings };
}

/** The deterministic text the hash is taken over, and what the model actually sees. */
function sourceInputText(ctx) {
  const t = ctx.task;
  const lines = [`Title: ${t.title || ''}`];
  if (t.description) lines.push(`Description: ${t.description}`);
  if (t.completion_note) lines.push(`Completion note so far: ${t.completion_note}`);
  if ((t.tags || []).length) lines.push(`Labels: ${t.tags.join(', ')}`);
  if (t.area) lines.push(`Area: ${t.area}`);
  if (t.action_kind) lines.push(`Kind: ${t.action_kind}`);
  if (t.due_date) lines.push(`Due date: ${String(t.due_date).slice(0, 10)}`);
  if (t.hard_deadline) lines.push(`Real (external) deadline: ${String(t.hard_deadline).slice(0, 10)}`);
  if (t.source) lines.push(`Source: ${t.source}${t.source_ref ? ` (${t.source_ref})` : ''}`);
  if (t.relevant_kind) lines.push(`Relevant to: ${t.relevant_kind}${t.relevant_ref ? ` — ${t.relevant_ref}` : ''}`);
  if (t.linked_to) lines.push(`Linked record: ${t.linked_to}${t.linked_id != null ? ` #${t.linked_id}` : ''}`);
  if (ctx.parent) lines.push(`Part of project: ${ctx.parent.title}`);
  if (ctx.children.length) lines.push(`Sub-tasks: ${ctx.children.map((c) => `${c.title} (${c.status})`).join('; ')}`);
  if (ctx.siblings.length) lines.push(`Possible duplicate of: ${ctx.siblings.join('; ')}`);
  return lines.join('\n');
}

function buildPrompt(ctx) {
  return [
    "You write a short background note on a nursery manager's task list, so he can open a task and immediately see why it exists and what to do.",
    'Using ONLY the facts given below, write 2 to 4 short plain-English sentences covering: why this task exists, what "done" looks like, and the first concrete step.',
    `Do not invent facts that are not stated below. If there is very little to go on, reply with exactly: "${NOT_MUCH}"`,
    '',
    'Facts:',
    sourceInputText(ctx),
  ].join('\n');
}

/**
 * Write (or skip) one task's background.
 * @param {object} opts
 * @param {boolean} [opts.force] write even if the source hash is unchanged
 * @returns {Promise<{ok:true, skipped:'unchanged'}|{ok:true, text:string, hash:string, model:string}|{ok:false, error:string, unavailable?:boolean}>}
 */
async function writeBackground(db, taskId, opts = {}) {
  const { rows: [task] } = await db.query(`SELECT * FROM tasks WHERE id=$1`, [taskId]);
  if (!task) return { ok: false, error: 'not_found' };

  const ctx = await gatherContext(db, task);
  const inputText = sourceInputText(ctx);
  const hash = hashOf(inputText);
  if (!opts.force && task.background_source_hash && task.background_source_hash === hash) {
    return { ok: true, skipped: 'unchanged' };
  }

  let text;
  try {
    text = (await sovereign.generate({ prompt: buildPrompt(ctx), numPredict: 220, temperature: 0.2 })).trim();
  } catch (e) {
    // "Ollama unreachable writes nothing" — no UPDATE below, the stale/absent
    // background (and its hash) are left exactly as they were, so the next
    // sweep or button-press retries from scratch rather than from a half state.
    return { ok: false, error: e.message, unavailable: /REFUSED|unreachable|not installed/.test(e.message) };
  }
  if (!text) text = NOT_MUCH;

  await db.query(
    `UPDATE tasks SET background=$2, background_generated_at=now(), background_source_hash=$3 WHERE id=$1`,
    [taskId, text.slice(0, 2000), hash]);
  return { ok: true, text, hash, model: sovereign.MODEL };
}

module.exports = { writeBackground, gatherContext, sourceInputText, hashOf, findSiblingTitles, NOT_MUCH };
