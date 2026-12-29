'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const tb = require('../lib/task-board');
const manual = require('../lib/manual-rag');
const sovereign = require('../lib/sovereign-model');
const taskBands = require('../lib/task-bands');

const aiModels = require('../lib/ai-models');   // b720: purpose 'task_helper'
const clip = (v, n) => String(v == null ? '' : v).slice(0, n);
const firstName = (s) => String((s && s.first_name) || '').trim() || 'Someone';

router.use(authenticate);
router.use((req, res, next) => {
  if (req.headers['x-wren-loopback']) return res.status(403).json({ error: 'not reachable from a tool' });
  if (!req.user || req.user.role === 'parent' || req.user.id == null) return res.status(403).json({ error: 'Staff only' });
  if (req._portal !== 'admin' || (req.user.aud && req.user.aud !== 'admin')) return res.status(403).json({ error: 'The task board is on Roost only' });
  next();
});

async function members(db) {
  const ids = await tb.boardStaffIds(db);
  if (!ids.length) return [];
  const { rows } = await db.query(`SELECT id, first_name, last_name FROM staff WHERE id = ANY($1::int[]) AND is_active = true`, [ids]);
  return ids.map((id) => rows.find((r) => Number(r.id) === id)).filter(Boolean)
    .map((r) => ({ id: Number(r.id), first_name: firstName(r), initials: tb.initials(r.first_name, r.last_name) }));
}

// GET /api/task-board/me — is the board mine? 200 for any Roost staff (a 403 here would be log noise on every Tasks page).
router.get('/me', async (req, res) => {
  try {
    const db = getPool();
    const ids = await tb.boardStaffIds(db);
    const me = Number(req.user.id);
    if (req.viewAs || !ids.includes(me)) return res.json({ on_board: false });
    const K = require('../lib/board-kanban');   // 24 Dec: v2 = the board an assistant can work is on, so the pages draw that one in this one's place
    res.json({ on_board: true, me, members: await members(db), columns: tb.COLUMNS, v2: (await K.settings(db)).board && await K.ready(db) });
  } catch (e) {
    console.error('[task-board] me error:', e.message);
    res.json({ on_board: false });
  }
});

// Everything below: board members only.
router.use(async (req, res, next) => {
  try {
    if (req.viewAs) return res.status(403).json({ error: 'Not available while viewing as someone else' });
    const ids = await tb.boardStaffIds(getPool());
    if (!ids.includes(Number(req.user.id))) return res.status(403).json({ error: 'not_on_board', message: 'The shared board has not been given to you.' });
    req._boardIds = ids;
    next();
  } catch (e) { res.status(500).json({ error: 'DB error' }); }
});

async function hist(db, taskId, actorId, action, detail) {
  try { await db.query(`INSERT INTO task_history (task_id, actor_id, action, detail) VALUES ($1,$2,$3,$4::jsonb)`, [taskId, actorId || null, action, detail ? JSON.stringify(detail) : null]); }
  catch (e) { /* history must not break the action it records */ }
}
async function comment(db, taskId, staff, body) {
  await db.query(`INSERT INTO task_comments (task_id, author_id, author_name, body) VALUES ($1,$2,$3,$4)`,
    [taskId, staff ? Number(staff.id) : null, staff ? [staff.first_name, staff.last_name].filter(Boolean).join(' ') : 'Wren', clip(body, 4000)]);
}
/** One in-app bell row. Deliberately NOT the dispatcher: no push, no email, no Telegram, no digest. */
async function bell(db, staffId, title, body, taskId) {
  if (!staffId) return false;
  try {
    await db.query(`INSERT INTO notifications (recipient_type, recipient_id, category, title, body, link, related_table, related_id, priority)
                    VALUES ('staff', $1, 'task_board', $2, $3, $4, 'tasks', $5, 'normal')`,
      [Number(staffId), clip(title, 200), clip(body, 500), '/task-link?task=' + taskId, taskId]);
    return true;
  } catch (e) { console.error('[task-board] bell failed:', e.message); return false; }
}
async function staffRow(db, id) {
  const { rows: [s] } = await db.query(`SELECT id, first_name, last_name, is_active, role FROM staff WHERE id = $1`, [Number(id)]);
  return s || null;
}
async function loadTask(db, id) {
  const taskId = parseInt(id, 10);
  if (!Number.isInteger(taskId) || taskId <= 0) return null;
  const { rows: [t] } = await db.query(`SELECT * FROM tasks WHERE id = $1 AND archived_at IS NULL`, [taskId]);
  return t || null;
}

const CARD_SQL = `
  SELECT t.id, t.title, t.status, t.stuck_kind, t.priority, t.due_date, t.hard_deadline, t.area, t.action_kind, t.tags,
         t.owner_staff_id, t.created_by, t.completed_at, t.updated_at, t.is_project,
         ${taskBands.bandSql('t')} AS due_band,
         (SELECT count(*)::int FROM task_comments c WHERE c.task_id = t.id) AS comment_count,
         (SELECT jsonb_build_object('total', jsonb_array_length(g.steps),
                   'done', (SELECT count(*) FROM jsonb_array_elements(g.steps) s WHERE s ? 'done_at' AND s->>'done_at' IS NOT NULL))
            FROM task_help_guides g WHERE g.task_id = t.id AND g.superseded_at IS NULL ORDER BY g.id DESC LIMIT 1) AS guide,
         COALESCE((SELECT json_agg(json_build_object('id', a.staff_id, 'first_name', s.first_name, 'last_name', s.last_name, 'assigned_by', a.assigned_by) ORDER BY a.id)
                     FROM task_assignees a JOIN staff s ON s.id = a.staff_id WHERE a.task_id = t.id AND a.status <> 'done' OR (a.task_id = t.id AND t.status = 'done')), '[]'::json) AS assignees,
         os.first_name AS owner_first, os.last_name AS owner_last
    FROM tasks t LEFT JOIN staff os ON os.id = t.owner_staff_id`;

function cardOf(r) {
  let people = (r.assignees || []).map((a) => ({ id: Number(a.id), first_name: a.first_name, initials: tb.initials(a.first_name, a.last_name) }));
  // pre-b209 rows have an owner and no task_assignees line: the owner is who has it
  if (!people.length && r.owner_staff_id) people = [{ id: Number(r.owner_staff_id), first_name: r.owner_first, initials: tb.initials(r.owner_first, r.owner_last) }];
  return {
    id: r.id, title: r.title, column: tb.columnOf(r), status: r.status, stuck_kind: r.stuck_kind,
    priority: r.priority, due_date: r.due_date, hard_deadline: r.hard_deadline, due_band: r.due_band,
    area: r.area, action_kind: r.action_kind, tags: (r.tags || []).filter((t) => t !== 'inbox' && !/^(from|for):/.test(t)),
    inbox: tb.inboxBadge(r.tags), assignees: people, created_by: r.created_by,
    comment_count: r.comment_count, guide: r.guide || null, is_project: r.is_project, completed_at: r.completed_at,
  };
}

// GET /api/task-board/cards — every card on the board; the page filters (Mine / a person / Unassigned / Stuck / Overdue / Inbox).
router.get('/cards', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(`${CARD_SQL}
      WHERE t.archived_at IS NULL AND t.parent_task_id IS NULL
        AND (t.status IN ('open','in_progress') OR (t.status = 'done' AND t.completed_at > now() - ($2 || ' days')::interval))
        AND ${tb.SCOPE_SQL}
      ORDER BY (t.created_at > now() - interval '24 hours') DESC,   -- a card made today sits at the top, so it is seen
               LEAST(t.due_date, t.hard_deadline) ASC NULLS LAST,
               (CASE t.priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END), t.id DESC
      LIMIT 3000`, [req._boardIds, String(tb.DONE_DAYS)]);
    res.json({ me: Number(req.user.id), members: await members(db), columns: tb.COLUMNS, done_days: tb.DONE_DAYS, cards: rows.map(cardOf) });
  } catch (e) {
    console.error('[task-board] cards error:', e.message);
    res.status(500).json({ error: 'DB error' });
  }
});

async function oneCard(db, id) {
  const { rows: [r] } = await db.query(`${CARD_SQL} WHERE t.id = $1`, [id]);
  return r ? cardOf(r) : null;
}

/** Replace who has the card with one person (or nobody). Done lines are kept, as in tasks.js setAssignees. */
async function assignTo(db, task, staffId, byId) {
  if (staffId) {
    await db.query(`INSERT INTO task_assignees (task_id, staff_id, assigned_by, via) VALUES ($1,$2,$3,'person')
                    ON CONFLICT (task_id, staff_id) DO UPDATE SET assigned_by = EXCLUDED.assigned_by`, [task.id, staffId, byId]);
    await db.query(`DELETE FROM task_assignees WHERE task_id = $1 AND staff_id <> $2 AND status <> 'done'`, [task.id, staffId]);
  } else {
    await db.query(`DELETE FROM task_assignees WHERE task_id = $1 AND status <> 'done'`, [task.id]);
  }
  await db.query(`UPDATE tasks SET owner_staff_id = $2, updated_at = now() WHERE id = $1`, [task.id, staffId || null]);
}

/** Move a card. Returns { from, to } or { error }. Used by POST /:id/move and by the helper's "too hard" button. */
async function moveCard(db, req, task, column, opts = {}) {
  const target = tb.targetOf(column);
  if (!target) return { status: 400, error: `column must be one of: ${tb.COLUMN_KEYS.join(', ')}` };
  const from = tb.columnOf(task);
  if (from === null) return { status: 409, error: 'A cancelled task is not on the board' };
  const me = await staffRow(db, req.user.id);
  const note = clip(String(opts.note || '').trim(), 1000);
  if (from === column && !note) return { from, to: column, unchanged: true };

  const sets = ['status = $2', 'stuck_kind = $3', 'updated_at = now()'];
  const vals = [task.id, target.status, target.stuck_kind];
  if (target.stuck_kind) { sets.push('stuck_at = now()'); vals.push(Number(req.user.id)); sets.push(`stuck_by = $${vals.length}`); }
  if (column === 'done') sets.push('completed_at = now()');
  else if (task.status === 'done') sets.push('completed_at = NULL');
  await db.query(`UPDATE tasks SET ${sets.join(', ')} WHERE id = $1`, vals);

  if (column === 'done') {       // same as PUT /api/tasks/:id {status:'done'}: close everyone's line, stop the reminders
    await db.query(`UPDATE task_assignees SET status = 'done', completed_at = COALESCE(completed_at, now()) WHERE task_id = $1 AND status <> 'done'`, [task.id]).catch(() => {});
    await db.query(`UPDATE task_reminders SET status = 'skipped', fired_at = now() WHERE task_id = $1 AND kind = 'lead' AND status = 'scheduled'`, [task.id]).catch(() => {});
  } else if (task.status === 'done') {
    await db.query(`UPDATE task_assignees SET status = 'open', completed_at = NULL WHERE task_id = $1`, [task.id]).catch(() => {});
  }
  // "I'm working on it" on a card nobody has = it is mine now.
  let took = false;
  if (column === 'doing') {
    const { rows: [has] } = await db.query(`SELECT 1 AS x FROM task_assignees WHERE task_id = $1 AND status <> 'done' LIMIT 1`, [task.id]);
    if (!has && !task.owner_staff_id) { await assignTo(db, task, Number(req.user.id), Number(req.user.id)); took = true; }
  }

  if (from !== column) {
    await comment(db, task.id, me, `${firstName(me)} moved this to ${tb.labelOf(column)}${note ? `: ${note}` : ''}`);
    await hist(db, task.id, req.user.id, 'board_moved', { from, to: column, took });
  } else {
    await comment(db, task.id, me, note);
  }

  const notified = [];
  if (tb.isStuck(column) && from !== column) {
    const { rows } = await db.query(`SELECT DISTINCT assigned_by FROM task_assignees WHERE task_id = $1 AND assigned_by IS NOT NULL`, [task.id]);
    const who = new Set(rows.map((r) => Number(r.assigned_by)));
    if (!who.size && task.created_by) who.add(Number(task.created_by));
    if (opts.tellOwner && req._boardIds && req._boardIds.length) who.add(req._boardIds[0]);
    who.delete(Number(req.user.id));
    for (const sid of who) {
      const ok = await bell(db, sid, `A card is ${tb.labelOf(column)}`,
        `${firstName(me)} moved task #${task.id} to ${tb.labelOf(column)}. Open it to see their note.`, task.id);
      if (ok) notified.push(sid);
    }
    if (notified.length) await hist(db, task.id, req.user.id, 'stuck_notified', { staff_ids: notified, channel: 'bell' });
  }
  return { from, to: column, notified, took };
}

// POST /api/task-board/:id/move { column, note? }
router.post('/:id/move', async (req, res) => {
  try {
    const db = getPool();
    const task = await loadTask(db, req.params.id);
    if (!task) return res.status(404).json({ error: 'Not found' });
    const r = await moveCard(db, req, task, String((req.body && req.body.column) || ''), { note: req.body && req.body.note, tellOwner: !!(req.body && req.body.tell_owner) });
    if (r.error) return res.status(r.status || 400).json({ error: r.error });
    res.json({ ok: true, from: r.from, to: r.to, notified: (r.notified || []).length, card: await oneCard(db, task.id) });
  } catch (e) {
    console.error('[task-board] move error:', e.message);
    res.status(500).json({ error: 'DB error' });
  }
});

// POST /api/task-board/:id/assign { staff_id }   — "Take it" sends my own id; null = nobody
router.post('/:id/assign', async (req, res) => {
  try {
    const db = getPool();
    const task = await loadTask(db, req.params.id);
    if (!task) return res.status(404).json({ error: 'Not found' });
    const raw = req.body ? req.body.staff_id : undefined;
    const me = await staffRow(db, req.user.id);
    let to = null;
    if (raw !== null && raw !== '' && raw !== undefined) {
      to = await staffRow(db, parseInt(raw, 10));
      if (!to || !to.is_active || to.role === 'parent') return res.status(400).json({ error: 'That person is not active staff' });
    } else if (raw === undefined) return res.status(400).json({ error: 'staff_id required (null for nobody)' });
    await assignTo(db, task, to ? Number(to.id) : null, Number(req.user.id));
    const mine = to && Number(to.id) === Number(req.user.id);
    await comment(db, task.id, me, !to ? `${firstName(me)} took everyone off this (unassigned)` : mine ? `${firstName(me)} took this` : `${firstName(me)} gave this to ${firstName(to)}`);
    await hist(db, task.id, req.user.id, 'assigned', { staff_ids: to ? [Number(to.id)] : [], via: 'board' });
    let notified = 0;
    if (to && !mine) notified = (await bell(db, to.id, 'A task has been given to you', `${firstName(me)} gave you task #${task.id}. It is on the shared board.`, task.id)) ? 1 : 0;
    res.json({ ok: true, notified, card: await oneCard(db, task.id) });
  } catch (e) {
    console.error('[task-board] assign error:', e.message);
    res.status(500).json({ error: 'DB error' });
  }
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
// "Help me do this" — numbered steps for one task, from the Wren manuals, by the local model.
// ═════════════════════════════════════════════════════════════════════════════════════════════
async function helperModel(db) {
  // b720: settings local_model_task_helper, then local_model_default, then the older task_helper_model row,
  // then the default in ai-models.js. A model NAME only; the host is always OLLAMA_HOST.
  try { await aiModels.ready(db); } catch (_) { /* settings unreadable: env or the default */ }
  return aiModels.modelFor('task_helper');
}
async function currentGuide(db, taskId) {
  const { rows: [g] } = await db.query(`SELECT * FROM task_help_guides WHERE task_id = $1 AND superseded_at IS NULL ORDER BY id DESC LIMIT 1`, [taskId]);
  return g || null;
}
const publicGuide = (g) => g && ({ id: g.id, task_id: g.task_id, summary: g.summary, steps: g.steps, sources: g.sources, qa: g.qa, model: g.model, created_at: g.created_at });

const HELPER_SYSTEM = `You are the Wren helper. Wren is the nursery's own management system: Roost (managers), Nest (staff tablets), Egg (parents' app), Seed (staff HR app).
A manager has a task on the task board and does not know how to do it. Write the steps for THEM to do it, one small action per step.

Rules:
- Use ONLY the MANUAL text you are given. Name the portal, the menu and the page, and the exact buttons to press, as the manual writes them.
- Give a page path only if that exact path is in the MANUAL text. Never invent a page, a button or a path.
- If the manual does not cover part of the task, say so in a step ("The manual does not cover this part") and mark it needs_toby.
- Mark needs_toby true for any step the manual says needs the owner, and for anything about sign-in secrets, payments runs, deleting data, or deploying code.
- You cannot do anything yourself and you cannot send anything. If the task needs a message to families or staff, the step is to write it as a draft on the page the manual names; the person reads it and sends it themselves.
- Plain English, short sentences, UK spelling. 3 to 12 steps. Do not repeat the task back.
- Never put a child's, parent's or staff member's name in a step.

Reply with one JSON object only:
{"summary":"one sentence: what doing this task involves","steps":[{"text":"…","page":"/path-or-empty","needs_toby":false}],"covered":true}
Set "covered" to false when the manual has nothing useful for this task.`;

function manualBlock(chunks) {
  return chunks.map((c, i) => `[M${i + 1}] ${c.doc === 'dev' ? 'Developer guide' : 'User manual'} — ${c.heading_path}\n${clip(c.text, 1900)}`).join('\n\n');
}
/** Keep a step's page only when the manual text really names it. */
function cleanSteps(raw, chunks) {
  const known = new Set();
  for (const c of chunks) for (const p of (c.pages && c.pages.length ? c.pages : manual.pagesIn(c.text))) known.add(p);
  const out = [];
  for (const s of Array.isArray(raw) ? raw : []) {
    const text = clip(String((s && (s.text || s.step)) || (typeof s === 'string' ? s : '')).replace(/^\s*\d+[.)]\s*/, '').trim(), 600);
    if (!text) continue;
    const page = String((s && s.page) || '').trim();
    out.push({ n: out.length + 1, text, page: known.has(page) ? page : null, needs_toby: !!(s && s.needs_toby) });
    if (out.length >= 14) break;
  }
  return out;
}
async function taskContext(db, task) {
  const { rows: comments } = await db.query(`SELECT author_name, body FROM task_comments WHERE task_id = $1 ORDER BY created_at DESC, id DESC LIMIT 12`, [task.id]);
  const labels = (task.tags || []).filter((t) => t !== 'inbox' && !/^(from|for):/.test(t));
  return `TASK\nTitle: ${clip(task.title, 300)}\n` +
    (task.description ? `Description: ${clip(task.description, 1500)}\n` : '') +
    (task.area ? `Area: ${task.area}\n` : '') + (labels.length ? `Labels: ${labels.join(', ')}\n` : '') +
    (comments.length ? `Notes so far (newest first):\n${comments.map((c) => `- ${clip(c.body, 300)}`).join('\n')}\n` : '');
}

// GET /api/task-board/:id/help — the saved guide, if there is one (no model call)
router.get('/:id/help', async (req, res) => {
  try {
    const db = getPool();
    const task = await loadTask(db, req.params.id);
    if (!task) return res.status(404).json({ error: 'Not found' });
    res.json({ task: { id: task.id, title: task.title, column: tb.columnOf(task) }, guide: publicGuide(await currentGuide(db, task.id)), model: await helperModel(db) });
  } catch (e) { res.status(500).json({ error: 'DB error' }); }
});

// POST /api/task-board/:id/help { refresh? } — write the guide (or return the saved one)
router.post('/:id/help', async (req, res) => {
  const db = getPool();
  try {
    const task = await loadTask(db, req.params.id);
    if (!task) return res.status(404).json({ error: 'Not found' });
    const existing = await currentGuide(db, task.id);
    if (existing && !(req.body && req.body.refresh)) return res.json({ guide: publicGuide(existing), reused: true });

    const model = await helperModel(db);
    try { await sovereign.assertSovereign(model); }
    catch (e) { return res.status(503).json({ error: 'model_unavailable', message: 'The local model is not answering right now. Nothing was sent anywhere else. Try again in a minute.' }); }

    const docs = tb.isDevTask(task) ? ['user', 'dev'] : ['user'];
    const chunks = await manual.search(`${task.title}\n${clip(task.description, 500)}`, { docs, limit: 7 });
    if (!chunks.length) return res.status(503).json({ error: 'manual_unavailable', message: 'The Wren manual is not indexed or could not be reached, so there are no steps to give. Nothing was guessed.' });

    const r = await sovereign.generateJSON({ model, system: HELPER_SYSTEM, numPredict: 1400, temperature: 0.1, timeoutMs: 150000,
      prompt: `${await taskContext(db, task)}\nMANUAL\n${manualBlock(chunks)}\n\nWrite the steps as the JSON object described.` });
    if (!r.ok) return res.status(502).json({ error: 'helper_failed', message: 'The helper could not write the steps this time. Try again.' });
    const steps = cleanSteps(r.value.steps, chunks);
    if (!steps.length) return res.status(502).json({ error: 'helper_failed', message: 'The helper could not write the steps this time. Try again.' });
    const sources = chunks.slice(0, 5).map((c) => ({ doc: c.doc, heading: c.heading_path }));
    const summary = clip(r.value.summary, 400) || null;

    await db.query(`UPDATE task_help_guides SET superseded_at = now() WHERE task_id = $1 AND superseded_at IS NULL`, [task.id]);
    const { rows: [g] } = await db.query(
      `INSERT INTO task_help_guides (task_id, steps, summary, sources, model, created_by) VALUES ($1,$2::jsonb,$3,$4::jsonb,$5,$6) RETURNING *`,
      [task.id, JSON.stringify(steps), summary, JSON.stringify(sources), model, Number(req.user.id)]);
    const me = await staffRow(db, req.user.id);
    await comment(db, task.id, me, `${firstName(me)} asked the Wren helper for steps (${steps.length} steps${steps.some((s) => s.needs_toby) ? ', some need the owner' : ''}).`);
    await hist(db, task.id, req.user.id, 'help_written', { guide_id: g.id, steps: steps.length, model, covered: r.value.covered !== false });
    res.json({ guide: publicGuide(g), covered: r.value.covered !== false });
  } catch (e) {
    console.error('[task-board] help error:', e.message);
    if (/REFUSED|unreachable|not installed/.test(e.message)) return res.status(503).json({ error: 'model_unavailable', message: 'The local model is not answering right now. Nothing was sent anywhere else.' });
    res.status(500).json({ error: 'Could not write the steps' });
  }
});

// POST /api/task-board/:id/help/tick { step, done } — each tick is also a comment, so the next person sees how far it got
router.post('/:id/help/tick', async (req, res) => {
  try {
    const db = getPool();
    const task = await loadTask(db, req.params.id);
    if (!task) return res.status(404).json({ error: 'Not found' });
    const g = await currentGuide(db, task.id);
    if (!g) return res.status(404).json({ error: 'No steps yet' });
    const n = parseInt(req.body && req.body.step, 10);
    const done = !(req.body && req.body.done === false);
    const steps = Array.isArray(g.steps) ? g.steps : [];
    const step = steps.find((s) => Number(s.n) === n);
    if (!step) return res.status(400).json({ error: 'No such step' });
    if (!!step.done_at === done) return res.json({ guide: publicGuide(g), unchanged: true });
    const me = await staffRow(db, req.user.id);
    if (done) { step.done_at = new Date().toISOString(); step.done_by = Number(req.user.id); step.done_by_name = firstName(me); }
    else { delete step.done_at; delete step.done_by; delete step.done_by_name; }
    const { rows: [g2] } = await db.query(`UPDATE task_help_guides SET steps = $2::jsonb, updated_at = now() WHERE id = $1 RETURNING *`, [g.id, JSON.stringify(steps)]);
    const doneCount = steps.filter((s) => s.done_at).length;
    await comment(db, task.id, me, done
      ? `✓ Step ${n} of ${steps.length} done: ${clip(step.text, 160)}`
      : `Step ${n} of ${steps.length} un-ticked: ${clip(step.text, 160)}`);
    await hist(db, task.id, req.user.id, done ? 'help_step_done' : 'help_step_undone', { step: n, of: steps.length });
    // The first tick on a To do card means someone has started: move it to Doing.
    let moved = null;
    if (done && tb.columnOf(task) === 'todo') { const r = await moveCard(db, req, task, 'doing'); moved = r.to || null; }
    res.json({ guide: publicGuide(g2), done: doneCount, total: steps.length, moved });
  } catch (e) {
    console.error('[task-board] tick error:', e.message);
    res.status(500).json({ error: 'DB error' });
  }
});

/** Did the person just say it is beyond them? Then the page offers the Stuck button; the helper never moves a card itself. */
function stuckOffer(text) {
  const t = String(text || '').toLowerCase();
  if (/(too hard|too difficult|can'?t do (this|it)|cannot do (this|it)|beyond me|out of my depth|give up)/.test(t)) return 'stuck_too_hard';
  if (/(don'?t understand|do not understand|makes? no sense|confus|no idea what)/.test(t)) return 'stuck_dont_understand';
  return null;
}

// POST /api/task-board/:id/help/ask { question } — a follow-up on the steps, same knowledge, no tools
router.post('/:id/help/ask', async (req, res) => {
  const db = getPool();
  try {
    const task = await loadTask(db, req.params.id);
    if (!task) return res.status(404).json({ error: 'Not found' });
    const question = clip(String((req.body && req.body.question) || '').trim(), 1500);
    if (!question) return res.status(400).json({ error: 'question required' });
    const offer = stuckOffer(question);
    const model = await helperModel(db);
    try { await sovereign.assertSovereign(model); }
    catch (e) { return res.status(503).json({ error: 'model_unavailable', message: 'The local model is not answering right now. Nothing was sent anywhere else.', offer_stuck: offer }); }
    const g = await currentGuide(db, task.id);
    const docs = tb.isDevTask(task) ? ['user', 'dev'] : ['user'];
    const chunks = await manual.search(`${question}\n${task.title}`, { docs, limit: 6 });
    const stepsText = g ? (g.steps || []).map((s) => `${s.n}. ${s.text}${s.done_at ? ' (done)' : ''}`).join('\n') : '(no steps written yet)';
    const answer = await sovereign.generate({ model, temperature: 0.2, numPredict: 700, timeoutMs: 120000,
      system: HELPER_SYSTEM.split('Reply with one JSON object only')[0] + 'Answer the question in plain text, briefly. If numbered steps help, use them.',
      prompt: `${await taskContext(db, task)}\nSTEPS ALREADY GIVEN\n${stepsText}\n\nMANUAL\n${chunks.length ? manualBlock(chunks) : '(nothing in the manual matched)'}\n\nQUESTION FROM THE MANAGER\n${question}` });
    const text = clip(String(answer || '').trim(), 4000) || 'I could not answer that from the manual.';
    if (g) {
      const qa = (Array.isArray(g.qa) ? g.qa : []).concat([{ q: question, a: text, by: Number(req.user.id), at: new Date().toISOString() }]).slice(-20);
      await db.query(`UPDATE task_help_guides SET qa = $2::jsonb, updated_at = now() WHERE id = $1`, [g.id, JSON.stringify(qa)]);
    }
    res.json({ answer: text, sources: chunks.slice(0, 4).map((c) => ({ doc: c.doc, heading: c.heading_path })), offer_stuck: offer });
  } catch (e) {
    console.error('[task-board] ask error:', e.message);
    if (/REFUSED|unreachable|not installed/.test(e.message)) return res.status(503).json({ error: 'model_unavailable', message: 'The local model is not answering right now. Nothing was sent anywhere else.' });
    res.status(500).json({ error: 'Could not answer' });
  }
});

// board-20261224: the board an assistant can work, on the same rows. Shipped off (settings.task_board_v2_enabled); off, nothing above changes.
try { require('./task-board-v2')(router, { members, oneCard, moveCard, comment, staffRow, firstName }); } catch (e) { console.error('task-board v2:', e.message); }

module.exports = router;
module.exports._test = { cleanSteps, stuckOffer };
