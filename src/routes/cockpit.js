'use strict';
// cockpit.js — the Management Cockpit API (Roost admin portal + Hermes agent surface).
//
// Powers the owner's "cockpit": a kanban task board, an at-a-glance nursery health panel,
// an upcoming-events timeline, and a SWOT note board — backed by a clean REST surface so the
// Hermes agent can programmatically add cards,
// read health, and post findings.
//
// AUTH — two ways in:
//   1. Human (Roost UI): JWT bearer, manager/deputy_manager/admin only (req.user.role).
//   2. Machine (Hermes / n8n / monitor bots): header  X-Wren-Internal: <WREN_INTERNAL_TOKEN>
//      (same internal-service pattern as finance-xero.js). Machine callers are treated as a
//      manager-equivalent service principal (req.machine = true, no req.user).
//
// Cards created by Hermes carry source='hermes'; absence/performance monitor bots POST with
// source='hermes' (or 'auto') and land in the kanban for the manager to action.
//
// DATA REUSE: the health panel and timeline reuse EXISTING tables (children/rooms, invoices,
// compliance_events, supervisions, mandatory_training, hr_absences, inspection_modes,
// funding_terms) — nothing is recomputed that Wren already exposes. Honest empty states where
// a metric has no data (e.g. DBS expiry is unpopulated → shown as 'no data', not fabricated).

const express = require('express');
const router  = express.Router();
const { getPool } = require('../db/pool');
const jwt = require('jsonwebtoken');
const fs   = require('fs');
const path = require('path');
const { logDecision } = require('../lib/decision-log');
const taskBands = require('../lib/task-bands'); // b586 — the one place a task's due band is worked out

// 2026-07-08: deputy_manager REMOVED — cockpit surfaces confidential owner emails / SWOT.
// Deputies (the deputy) get child-data + operational access elsewhere, not the cockpit. Manager/owner only.
const MGR_ROLES = ['manager', 'admin'];
const COLUMNS   = ['backlog', 'this_week', 'in_progress', 'done'];
const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
const SOURCES   = ['manual', 'hermes', 'auto'];

// ── b307 — this board is about the NURSERY ───────────────────────────────────
// tasks.category splits the setting's own work ('nursery') from work on Wren
// itself ('platform'). The cockpit shows nursery work; platform work lives on
// the Wren To Do List (/launch-prep.html) and is counted here, never hidden.
//
// Detected rather than assumed: on a deploy where the b307 migration has not
// run yet the column is absent, and the honest fallback is the pre-b307
// behaviour (show every task, report 0 Wren tasks) rather than an empty board.
let _taskCategoryCol = null;   // null = not yet checked
// b501 (Tasks v2): a project's sub-tasks live inside the project's detail, not on the board as cards of their own. Same guard as category: an edition
// without the b501 column just keeps showing everything (nothing vanishes).
let _taskParentCol = null;
async function hasTaskParent(db) {
  if (_taskParentCol !== null) return _taskParentCol;
  try {
    const { rows } = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'tasks' AND column_name = 'parent_task_id'`);
    _taskParentCol = rows.length > 0;
  } catch { _taskParentCol = false; }
  return _taskParentCol;
}
async function hasTaskCategory(db) {
  if (_taskCategoryCol !== null) return _taskCategoryCol;
  try {
    const { rows } = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'tasks' AND column_name = 'category'`);
    _taskCategoryCol = rows.length > 0;
  } catch { _taskCategoryCol = false; }
  return _taskCategoryCol;
}
/** Count of open PLATFORM tasks — the "N Wren tasks →" line under the board. */
async function wrenTaskCount(db) {
  if (!await hasTaskCategory(db)) return 0;
  try {
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM tasks
        WHERE category = 'platform' AND status IN ('open','in_progress')`);
    return rows[0] ? rows[0].n : 0;
  } catch { return 0; }
}

// ── Dual auth gate ────────────────────────────────────────────────────────────
// Accepts EITHER a manager JWT (human, Roost UI) OR the internal service token (machine: Hermes).
router.use((req, res, next) => {
  // Machine path — X-Wren-Internal token (Hermes / n8n / monitor bots)
  const internal = req.headers['x-wren-internal'] || '';
  if (internal && process.env.WREN_INTERNAL_TOKEN && internal === process.env.WREN_INTERNAL_TOKEN) {
    req.machine = true;
    req.user = { id: null, role: 'service', name: 'hermes-service' };
    return next();
  }
  // Human path — JWT bearer, must be a manager-class role
  const header = req.headers['authorization'] || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : (req.headers['x-wren-token'] || '');
  if (!token) return res.status(401).json({ error: 'Unauthorised' });
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const expectedAud = req._portal || 'learning';
    if (!decoded.aud || decoded.aud !== expectedAud) {
      return res.status(401).json({ error: 'Invalid token audience' });
    }
    if (!MGR_ROLES.includes(decoded.role)) {
      return res.status(403).json({ error: 'Manager only' });
    }
    req.user = decoded;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  KANBAN CARDS
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/cards', async (req, res) => {
  try {
    const db = getPool();
    const { rows: cards } = await db.query(`
        SELECT c.id, c.title, c.detail,
             -- b572 review: a card moved into Tasks counts as open while its task is open and as done once the
             -- task is closed, so the monitors' tag dedupe (cockpit-monitors.js openCards) neither re-raises a
             -- signal that is already a task nor stays blocked after the task is done.
             CASE WHEN c.moved_to_task_id IS NULL THEN c.col
                  WHEN mt.status IN ('open','in_progress') THEN (CASE WHEN c.col = 'done' THEN 'this_week' ELSE c.col END)
                  ELSE 'done' END AS col,
             c.moved_to_task_id, c.priority, c.due_date, c.source, c.estimated_minutes, c.needs_onsite, c.needs_prep, c.resources, c.hard_deadline, c.energy, c.context_tags,
             c.assignee, c.tags, c.position, c.created_by, c.created_at, c.updated_at,
             s.first_name || ' ' || s.last_name AS created_by_name
      FROM cockpit_cards c
      LEFT JOIN staff s ON s.id = c.created_by
      LEFT JOIN tasks mt ON mt.id = c.moved_to_task_id
      WHERE c.source <> 'feedback'
      ORDER BY c.col, c.position, c.created_at
    `);
    const cardTaskIds = cards.map(c => c.moved_to_task_id).filter(Boolean);

    // Every OTHER open/in-progress/recently-done nursery task — one row per task, never twice
    // (a card's own mirrored task is excluded via cardTaskIds above).
    let bareTasks = [];
    const catCol = await hasTaskCategory(db);
    const parentCol = await hasTaskParent(db);
    try {
      const { rows } = await db.query(`
        SELECT t.id, t.title, t.description AS detail, t.status, t.priority, t.due_date, t.hard_deadline,
               t.source, t.source_ref, t.action_kind, t.area, t.tags, t.completed_at,
               ${taskBands.bandSql('t')} AS due_band,
               s.first_name || ' ' || s.last_name AS owner_name
        FROM tasks t
        LEFT JOIN staff s ON s.id = t.owner_staff_id
        -- email-derived tasks never reach the board (see file header) — excluded defensively
        -- even though they should already be status='done'/closed by the move script.
        LEFT JOIN action_plan_items api ON api.id = t.linked_id AND t.linked_to = 'action_plan_item'
        WHERE t.status IN ('open','in_progress','done')
          AND t.id <> ALL($1::int[])
          AND (api.document_ref IS NULL OR api.document_ref NOT LIKE 'comms_email_queue:%')
          AND (t.status <> 'done' OR t.completed_at > now() - interval '7 days')
          AND t.source <> 'monthly_checklist'
          ${catCol ? `AND t.category = 'nursery'` : ''}
          ${parentCol ? `AND t.parent_task_id IS NULL` : ''}
        ORDER BY t.due_date ASC NULLS LAST, t.priority DESC LIMIT 200
      `, [cardTaskIds.length ? cardTaskIds : [0]]);
      bareTasks = rows;
    } catch (e) { console.error('[cockpit] bare-tasks query failed:', e.message); }

    // Monthly checklist ticks collapse into one card (same judgement call src/services/attention/
    // tasks.js's collector already makes for My List) — otherwise up to 64 routine ticks would
    // bury the handful of jobs that actually need a look.
    let checklistOverdue = 0;
    try {
      const { rows } = await db.query(`
        SELECT count(*)::int AS n FROM tasks
         WHERE source = 'monthly_checklist' AND status IN ('open','in_progress')
           AND due_date IS NOT NULL AND due_date < (now() AT TIME ZONE '${taskBands.TZ}')::date`);
      checklistOverdue = rows[0] ? rows[0].n : 0;
    } catch { /* optional */ }

    // due_band -> kanban lane. 'in_progress' status always wins (someone is actively on it);
    // 'done' tasks (recent only, filtered above) go to Done; everything else lands by how soon
    // it's due — overdue/today/this_week all read as "needs attention this week".
    const BAND_LANE = { overdue: 'this_week', today: 'this_week', this_week: 'this_week',
      next_week: 'backlog', this_month: 'backlog', later: 'backlog', none: 'backlog' };
    const board = { backlog: [], this_week: [], in_progress: [], done: [] };
    for (const c of cards) (board[c.col] || board.backlog).push(c);
    for (const t of bareTasks) {
      const lane = t.status === 'done' ? 'done' : t.status === 'in_progress' ? 'in_progress' : (BAND_LANE[t.due_band] || 'backlog');
      (board[lane] || board.backlog).push({ ...t, is_task_only: true });
    }
    if (checklistOverdue > 0) {
      board.this_week.push({ id: null, title: `Monthly checklist: ${checklistOverdue} overdue`,
        detail: null, is_task_only: true, is_summary: true, source: 'monthly_checklist' });
    }

    res.json({ board, cards, linked_tasks: bareTasks, columns: COLUMNS,
               wren_task_count: await wrenTaskCount(db),
               category_split: catCol });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/cockpit/cards  — create a card. Hermes/monitor bots POST here.
// Body: { title*, detail, column|col, priority, due_date, source, assignee, tags[] }
router.post('/cards', async (req, res) => {
  const b = req.body || {};
  const title = (b.title || '').trim();
  if (!title) return res.status(400).json({ error: 'title required' });

  let col = (b.column || b.col || 'backlog');
  if (!COLUMNS.includes(col)) col = 'backlog';
  let priority = b.priority || 'medium';
  if (!PRIORITIES.includes(priority)) priority = 'medium';
  // Machine callers default to source='hermes'; humans default to 'manual'.
  let source = b.source || (req.machine ? 'hermes' : 'manual');
  if (!SOURCES.includes(source)) source = req.machine ? 'hermes' : 'manual';
  const tags = Array.isArray(b.tags) ? b.tags.map(String).slice(0, 12) : [];

  try {
    const db = getPool();
    const { rows: posRow } = await db.query(
      `SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM cockpit_cards WHERE col=$1`, [col]);
    const { rows } = await db.query(`
        INSERT INTO cockpit_cards (title, detail, col, priority, due_date, source, assignee, tags, position, estimated_minutes, needs_onsite, needs_prep, resources, hard_deadline, energy, context_tags, created_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *
    `,           [title, b.detail || null, col, priority, b.due_date || null, source,
        b.assignee || null, tags, posRow[0].pos, b.estimated_minutes || null, b.needs_onsite || null, b.needs_prep || null, b.resources || null, b.hard_deadline || null, b.energy || null, (b.context_tags||[]).map(String), req.machine ? null : req.user.id]);
    const card = rows[0];

    let taskId = null;
    try {
      const { rows: taskRows } = await db.query(
        `INSERT INTO tasks (title, description, status, priority, due_date, hard_deadline,
           owner_staff_id, created_by, source, linked_to, linked_id, tags, action_kind, category)
         VALUES ($1,$2,'open',$3,$4,$5,1,$6,$7,'cockpit_card',$8,$9::text[],'do','nursery') RETURNING id`,
        [title, b.detail || null, priority, b.due_date || null, b.hard_deadline || null,
         req.machine ? null : req.user.id, source, card.id, tags]);
      taskId = taskRows[0].id;
      await db.query(`UPDATE cockpit_cards SET moved_to_task_id=$1 WHERE id=$2`, [taskId, card.id]);
    } catch (taskErr) {
      console.error('[cockpit] linked task failed (card kept):', taskErr.message);
    }

    // Learning hook: machine-created cards are decisions worth logging (task_action category).
    if (req.machine || source !== 'manual') {
      try {
        await logDecision({
          category: 'task_action',
          inputContext: { kind: 'cockpit_card_create', source, column: col, priority },
          optionsPresented: [],
          decisionMade: { action: 'create_card', title: title.slice(0, 120) },
          decidedByAiModel: req.machine ? 'hermes' : null,
          decidedByStaffId: req.machine ? null : req.user.id,
          sourceTable: 'cockpit_cards',
          sourceId: card.id,
        });
      } catch { /* logging best-effort */ }
    }

    res.status(201).json({ ...card, task_id: taskId, moved_to_tasks: !!taskId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/cockpit/cards/:id  — update fields and/or move column.
// Body: any of { title, detail, column|col, priority, due_date, assignee, tags[], position }
router.patch('/cards/:id', async (req, res) => {
  const b = req.body || {};
  const sets = [], vals = [];
  const push = (sql, v) => { vals.push(v); sets.push(`${sql}=$${vals.length}`); };

  if (b.title !== undefined)    push('title', String(b.title).trim());
  if (b.detail !== undefined)   push('detail', b.detail || null);
  const col = b.column || b.col;
  if (col !== undefined) {
    if (!COLUMNS.includes(col)) return res.status(400).json({ error: 'invalid column' });
    push('col', col);
  }
  if (b.priority !== undefined) {
    if (!PRIORITIES.includes(b.priority)) return res.status(400).json({ error: 'invalid priority' });
    push('priority', b.priority);
  }
  if (b.due_date !== undefined) push('due_date', b.due_date || null);
  if (b.assignee !== undefined) push('assignee', b.assignee || null);
  if (b.tags !== undefined)     push('tags', Array.isArray(b.tags) ? b.tags.map(String).slice(0, 12) : []);
  if (b.position !== undefined) push('position', parseInt(b.position, 10) || 0);
  // ADHD-kanban fields (prompt 76)
  if (b.estimated_minutes !== undefined) push('estimated_minutes', b.estimated_minutes);
  if (b.needs_onsite !== undefined) push('needs_onsite', b.needs_onsite);
  if (b.needs_prep !== undefined) push('needs_prep', b.needs_prep);
  if (b.resources !== undefined) push('resources', b.resources);
  if (b.hard_deadline !== undefined) push('hard_deadline', b.hard_deadline);
  if (b.energy !== undefined) push('energy', b.energy);
  if (b.context_tags !== undefined) push('context_tags', (Array.isArray(b.context_tags) ? b.context_tags.map(String) : []));

  if (!sets.length) return res.status(400).json({ error: 'no fields to update' });
  sets.push('updated_at=NOW()');
  vals.push(req.params.id);

  try {
    const db = getPool();
    const { rows } = await db.query(
      `UPDATE cockpit_cards SET ${sets.join(', ')} WHERE id=$${vals.length} RETURNING *`, vals);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/cockpit/cards/:id
router.delete('/cards/:id', async (req, res) => {
  try {
    const db = getPool();
    const { rowCount } = await db.query(`DELETE FROM cockpit_cards WHERE id=$1`, [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── b338 (2026-09-17) — pin a card onto the "Pinned" lane ────────────────────
router.post('/cards/:id/pin', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(
      `UPDATE cockpit_cards SET pinned_by=$1, pinned_at=NOW() WHERE id=$2 RETURNING *`,
      [req.user.id || null, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.delete('/cards/:id/pin', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(
      `UPDATE cockpit_cards SET pinned_by=NULL, pinned_at=NULL WHERE id=$1 RETURNING *`,
      [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/pinned', async (req, res) => {
  try {
    const db = getPool();
    const { rows: taskRows } = await db.query(
      `SELECT id, title, 'task' AS kind, pinned_by, pinned_at FROM tasks WHERE pinned_by IS NOT NULL ORDER BY pinned_at DESC LIMIT 50`);
    const { rows: cardRows } = await db.query(
      `SELECT id, title, 'card' AS kind, pinned_by, pinned_at FROM cockpit_cards WHERE pinned_by IS NOT NULL ORDER BY pinned_at DESC LIMIT 50`);

    const pinned = [...taskRows, ...cardRows]
      .sort((a, b) => new Date(b.pinned_at) - new Date(a.pinned_at));
    res.json({ pinned });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  HEALTH PANEL  — RAG-coloured tiles from REAL existing data only.
// ═══════════════════════════════════════════════════════════════════════════════
// Each tile: { key, label, value, detail, rag: 'green'|'amber'|'red'|'none', metric }
// rag='none' = honest empty state (no data to assess).

router.get('/health', async (req, res) => {
  const db = getPool();
  const today = new Date().toISOString().slice(0, 10);
  const tiles = [];
  const errors = [];

  // 1. Occupancy — active children vs total room capacity (children.is_active + rooms.capacity)
  try {
    const { rows } = await db.query(`
      SELECT r.id, r.name, r.capacity,
             (SELECT COUNT(*) FROM children c WHERE c.room_id=r.id AND c.is_active
                AND COALESCE(c.is_demo, false) = false) AS occupied
      FROM rooms r ORDER BY r.id`);
    const totCap = rows.reduce((a, r) => a + (Number(r.capacity) || 0), 0);
    const totOcc = rows.reduce((a, r) => a + (Number(r.occupied) || 0), 0);
    const pct = totCap ? Math.round((totOcc / totCap) * 100) : 0;
    tiles.push({
      key: 'occupancy', label: 'Occupancy', metric: `${totOcc}/${totCap}`,
      value: `${pct}%`,
      detail: rows.map(r => `${r.name}: ${r.occupied}/${r.capacity}`).join(' · '),
      // Healthy nursery occupancy is high; very low is a business concern, over-capacity is a ratio risk.
      rag: !totCap ? 'none' : totOcc > totCap ? 'red' : pct >= 70 ? 'green' : pct >= 45 ? 'amber' : 'red',
      rooms: rows,
    });
  } catch (e) { errors.push('occupancy: ' + e.message); }

  // 2. Outstanding invoices — finance (invoices.status='overdue'/'sent')
  try {
    const { rows } = await db.query(`
      SELECT status, COUNT(*) n, COALESCE(SUM(amount_pence),0) pence
      FROM invoices WHERE status IN ('overdue','sent')
       AND NOT EXISTS (SELECT 1 FROM children dc WHERE dc.id = invoices.child_id AND COALESCE(dc.is_demo, false))  -- b484 port: demo child never money
      GROUP BY status`);
    const overdue = rows.find(r => r.status === 'overdue') || { n: 0, pence: 0 };
    const sent    = rows.find(r => r.status === 'sent')    || { n: 0, pence: 0 };
    const outstandingPence = Number(overdue.pence) + Number(sent.pence);
    tiles.push({
      key: 'invoices', label: 'Outstanding invoices',
      metric: `${Number(overdue.n) + Number(sent.n)} unpaid`,
      value: '£' + (outstandingPence / 100).toLocaleString('en-GB', { minimumFractionDigits: 2 }),
      detail: `${overdue.n} overdue (£${(Number(overdue.pence) / 100).toLocaleString('en-GB')}) · ${sent.n} sent/awaiting`,
      rag: Number(overdue.n) > 0 ? 'red' : Number(sent.n) > 5 ? 'amber' : 'green',
    });
  } catch (e) { errors.push('invoices: ' + e.message); }

  // 3. Compliance deadlines — compliance_events.next_due within lead window
  try {
    const { rows } = await db.query(`
      SELECT title, category, next_due, lead_days,
             (next_due - CURRENT_DATE) AS days_away
      FROM compliance_events
      WHERE is_active AND next_due IS NOT NULL
      ORDER BY next_due`);
    const overdueC = rows.filter(r => Number(r.days_away) < 0);
    const dueSoon  = rows.filter(r => Number(r.days_away) >= 0 && Number(r.days_away) <= Number(r.lead_days));
    tiles.push({
      key: 'compliance', label: 'Compliance deadlines',
      metric: `${overdueC.length} overdue · ${dueSoon.length} due soon`,
      value: overdueC.length ? `${overdueC.length} overdue` : dueSoon.length ? `${dueSoon.length} soon` : 'Clear',
      detail: (overdueC[0] || dueSoon[0])
        ? (n => `Next: ${n.title} (${n.next_due instanceof Date ? n.next_due.toISOString().slice(0,10) : String(n.next_due).slice(0,10)})`)(overdueC[0] || dueSoon[0])
        : `${rows.length} tracked events, none in lead window`,
      rag: overdueC.length ? 'red' : dueSoon.length ? 'amber' : rows.length ? 'green' : 'none',
    });
  } catch (e) { errors.push('compliance: ' + e.message); }

  // 4. Supervisions — overdue (scheduled in the past but not completed) + due-soon next_supervision_date
  try {
    const { rows } = await db.query(`
      SELECT
        COUNT(*) FILTER (WHERE status NOT IN ('completed','finalized','signed_off')
                         AND scheduled_date IS NOT NULL AND scheduled_date < CURRENT_DATE) AS overdue,
        COUNT(*) FILTER (WHERE next_supervision_date IS NOT NULL
                         AND next_supervision_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 30) AS due_soon,
        COUNT(*) AS total
      FROM supervisions sup
      WHERE NOT EXISTS (SELECT 1 FROM staff s WHERE s.id = sup.staff_id AND COALESCE(s.is_demo, false))`);
    const r = rows[0];
    tiles.push({
      key: 'supervisions', label: 'Supervisions',
      metric: `${r.overdue} overdue · ${r.due_soon} due ≤30d`,
      value: Number(r.overdue) > 0 ? `${r.overdue} overdue` : Number(r.due_soon) > 0 ? `${r.due_soon} due soon` : 'On track',
      detail: `${r.total} supervision records`,
      rag: Number(r.overdue) > 0 ? 'red' : Number(r.due_soon) > 0 ? 'amber' : 'green',
    });
  } catch (e) { errors.push('supervisions: ' + e.message); }

  // 5. Staffing — current absences (hr_absences spanning today)
  try {
    const { rows } = await db.query(`
      SELECT COUNT(DISTINCT staff_id) AS off_today
      FROM hr_absences
      WHERE start_date <= $1 AND (end_date IS NULL OR end_date >= $1)`, [today]);
    const { rows: tot } = await db.query(`SELECT COUNT(*) n FROM staff WHERE is_active AND NOT COALESCE(is_demo, false)`);
    const off = Number(rows[0].off_today || 0), total = Number(tot[0].n || 0);
    tiles.push({
      key: 'staffing', label: 'Staff absent today',
      metric: `${off}/${total} staff`,
      value: `${off} away`,
      detail: `${total} active staff`,
      rag: off === 0 ? 'green' : off <= 2 ? 'amber' : 'red',
    });
  } catch (e) { errors.push('staffing: ' + e.message); }

  // 6. Mandatory training: the squares of the Training tab's grid (src/lib/training-matrix.js, task 726), so the tile and the
  // tab always agree. It used to count one of the two lists, leavers and renewed courses included.
  try {
    const { courses, staff } = await require('../lib/training-matrix').computeTrainingMatrix(db);
    const cells = courses.filter(c => c.mandatory !== false).flatMap(c => staff.map(s => s.cells[c.key].status));
    const n = st => cells.filter(x => x === st).length;
    const expired = n('overdue'), soon = n('expiring_soon'), missing = n('missing'), held = cells.length - missing;
    tiles.push({
      key: 'training', label: 'Mandatory training',
      metric: `${expired} expired · ${soon} ≤60d`,
      value: expired > 0 ? `${expired} expired` : soon > 0 ? `${soon} expiring` : held ? 'In date' : '—',
      detail: held ? `${held} on record, ${missing} not on record` : 'No mandatory training recorded yet',
      rag: !held ? 'none' : expired > 0 ? 'red' : soon > 0 ? 'amber' : 'green',
    });
  } catch (e) { errors.push('training: ' + e.message); }

  // 7. DBS expiry (staff.dbs_expiry) — likely unpopulated → honest empty state
  try {
    const { rows } = await db.query(`
      SELECT COUNT(*) FILTER (WHERE dbs_expiry IS NOT NULL) AS have_dbs,
             COUNT(*) FILTER (WHERE dbs_expiry < CURRENT_DATE) AS expired,
             COUNT(*) FILTER (WHERE dbs_expiry BETWEEN CURRENT_DATE AND CURRENT_DATE + 90) AS soon
      FROM staff WHERE is_active AND NOT COALESCE(is_demo, false)`);
    const r = rows[0];
    if (Number(r.have_dbs) === 0) {
      tiles.push({ key: 'dbs', label: 'DBS expiry', metric: 'no data', value: '—',
        detail: 'No DBS expiry dates recorded yet', rag: 'none' });
    } else {
      tiles.push({
        key: 'dbs', label: 'DBS expiry', metric: `${r.have_dbs} on record`,
        value: Number(r.expired) > 0 ? `${r.expired} expired` : Number(r.soon) > 0 ? `${r.soon} ≤90d` : 'Current',
        detail: `${r.have_dbs} staff with DBS expiry recorded`,
        rag: Number(r.expired) > 0 ? 'red' : Number(r.soon) > 0 ? 'amber' : 'green',
      });
    }
  } catch (e) { errors.push('dbs: ' + e.message); }

  // 8. Open cockpit cards (workload signal)
  try {
    const { rows } = await db.query(`
      SELECT COUNT(*) FILTER (WHERE col <> 'done') AS open,
             COUNT(*) FILTER (WHERE col <> 'done' AND due_date < CURRENT_DATE) AS overdue,
             COUNT(*) FILTER (WHERE source='hermes') AS from_hermes
      FROM cockpit_cards`);
    const r = rows[0];
    tiles.push({
      key: 'cards', label: 'Cockpit tasks',
      metric: `${r.open} open`,
      value: Number(r.overdue) > 0 ? `${r.overdue} overdue` : `${r.open} open`,
      detail: `${r.from_hermes} raised by Hermes`,
      rag: Number(r.overdue) > 0 ? 'amber' : 'green',
    });
  } catch (e) { errors.push('cards: ' + e.message); }

  // 9. Setting incidents + Ofsted notifications (b193)
  // The third record: significant events at the SETTING (fire, intruder, lost
  // child, outbreak) — not accidents, not safeguarding. The number that matters
  // to a manager is the Ofsted clock: EYFS gives 14 days to notify, and an
  // un-notified notifiable event is the one that costs a setting its judgement.
  try {
    const { rows } = await db.query(`
      SELECT count(*) FILTER (WHERE status <> 'closed')::int AS open,
             count(*) FILTER (WHERE occurred_at >= now() - interval '30 days')::int AS last_30,
             count(*) FILTER (WHERE ofsted_notifiable AND ofsted_notified_at IS NULL)::int AS ofsted_due,
             count(*) FILTER (WHERE ofsted_notifiable AND ofsted_notified_at IS NULL
                                AND ofsted_due_by < CURRENT_DATE)::int AS ofsted_overdue,
             count(*)::int AS total
        FROM setting_incidents`);
    const r = rows[0];
    if (Number(r.total) === 0) {
      tiles.push({ key: 'setting_incidents', label: 'Setting incidents', metric: 'none recorded',
        value: '—', detail: 'Fire, intruder, lost child, outbreak — none logged yet', rag: 'none' });
    } else {
      tiles.push({
        key: 'setting_incidents', label: 'Setting incidents',
        metric: `${r.open} open · ${r.last_30} in 30d`,
        value: Number(r.ofsted_overdue) > 0 ? `${r.ofsted_overdue} Ofsted OVERDUE`
             : Number(r.ofsted_due) > 0 ? `${r.ofsted_due} to notify Ofsted`
             : `${r.open} open`,
        detail: Number(r.ofsted_due) > 0
          ? `${r.ofsted_due} notifiable event(s) Ofsted has not been told about (14-day limit)`
          : `${r.total} recorded, Ofsted notifications up to date`,
        rag: Number(r.ofsted_overdue) > 0 ? 'red'
           : (Number(r.ofsted_due) > 0 || Number(r.open) > 0) ? 'amber' : 'green',
      });
    }
  } catch (e) { errors.push('setting_incidents: ' + e.message); }

  res.json({ generated_at: new Date().toISOString(), tiles, errors });
});

// ═══════════════════════════════════════════════════════════════════════════════
//  TIMELINE  — upcoming dated items from existing tables.
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/timeline', async (req, res) => {
  const db = getPool();
  const horizon = Math.min(parseInt(req.query.days, 10) || 120, 365);
  const items = [];
  const errors = [];

  // Compliance / statutory deadlines
  try {
    const { rows } = await db.query(`
      SELECT title, category, next_due AS date FROM compliance_events
      WHERE is_active AND next_due IS NOT NULL
        AND next_due BETWEEN CURRENT_DATE - 30 AND CURRENT_DATE + $1::int
      ORDER BY next_due`, [horizon]);
    for (const r of rows) items.push({ date: r.date, type: 'compliance', category: r.category, title: r.title });
  } catch (e) { errors.push('compliance: ' + e.message); }

  // Supervisions due (next_supervision_date or future scheduled_date)
  try {
    const { rows } = await db.query(`
      SELECT COALESCE(next_supervision_date, scheduled_date) AS date,
             s.first_name || ' ' || s.last_name AS staff_name
      FROM supervisions sup
      LEFT JOIN staff s ON s.id = sup.staff_id
      WHERE COALESCE(next_supervision_date, scheduled_date)
            BETWEEN CURRENT_DATE AND CURRENT_DATE + $1::int
      ORDER BY 1`, [horizon]);
    for (const r of rows) items.push({ date: r.date, type: 'supervision',
      title: `Supervision due — ${r.staff_name || 'staff'}` });
  } catch (e) { errors.push('supervisions: ' + e.message); }

  // Mandatory training expiries
  try {
    const TM = require('../lib/training-matrix');   // the Training tab's grid, task 726
    const { courses, staff } = await TM.computeTrainingMatrix(db);
    const today = TM.isoDate(new Date()), from = TM.addDaysIso(today, -30), until = TM.addDaysIso(today, horizon);
    for (const c of courses.filter(x => x.mandatory !== false)) for (const s of staff) {
      const ends = s.cells[c.key].expiry_date;
      if (ends && ends >= from && ends <= until) items.push({ date: ends, type: 'training', title: `${c.name} renewal — ${s.name || 'staff'}` });
    }
  } catch (e) { errors.push('training: ' + e.message); }

  // Funding term boundaries
  try {
    const { rows } = await db.query(`
      SELECT name, start_date, end_date, funding_eligible_date FROM funding_terms
      WHERE end_date >= CURRENT_DATE - 30 OR start_date >= CURRENT_DATE`);
    for (const r of rows) {
      if (r.start_date) items.push({ date: r.start_date, type: 'term', title: `${r.name} starts` });
      if (r.end_date)   items.push({ date: r.end_date, type: 'term', title: `${r.name} ends` });
    }
  } catch (e) { errors.push('funding_terms: ' + e.message); }

  // Active inspection windows (if any)
  try {
    const { rows } = await db.query(`
      SELECT type, expected_arrival, inspector_org, status FROM inspection_modes
      WHERE status IS NULL OR status NOT IN ('closed')
      ORDER BY expected_arrival NULLS LAST`);
    for (const r of rows) items.push({
      date: r.expected_arrival ? r.expected_arrival.toISOString().slice(0, 10) : null,
      type: 'inspection', title: `Inspection (${r.type || 'Ofsted'}) — ${r.status || 'active'}` });
  } catch (e) { errors.push('inspection_modes: ' + e.message); }

  // Cockpit cards with due dates
  try {
    const { rows } = await db.query(`
      SELECT title, due_date, priority, source FROM cockpit_cards
      WHERE due_date IS NOT NULL AND col <> 'done'
        AND due_date BETWEEN CURRENT_DATE - 30 AND CURRENT_DATE + $1::int`, [horizon]);
    for (const r of rows) items.push({ date: r.due_date, type: 'task',
      title: r.title, priority: r.priority, source: r.source });
  } catch (e) { errors.push('cards: ' + e.message); }

  // Sort by date, push undated to the end
  const norm = d => (d instanceof Date ? d.toISOString().slice(0, 10) : (d ? String(d).slice(0, 10) : null));
  items.forEach(i => { i.date = norm(i.date); });
  items.sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999'));

  res.json({ generated_at: new Date().toISOString(), horizon_days: horizon, items, errors });
});

// ═══════════════════════════════════════════════════════════════════════════════
//  SWOT  — manager/owner note board.
// ═══════════════════════════════════════════════════════════════════════════════

const QUADRANTS = ['strengths', 'weaknesses', 'opportunities', 'threats'];

router.get('/swot', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT quadrant, items, updated_at FROM cockpit_swot ORDER BY quadrant`);
    const out = {};
    for (const q of QUADRANTS) out[q] = { items: [], updated_at: null };
    for (const r of rows) out[r.quadrant] = { items: Array.isArray(r.items) ? r.items : [], updated_at: r.updated_at };
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/cockpit/swot  — replace a quadrant's items.  Body: { quadrant, items: [string] }
router.post('/swot', async (req, res) => {
  const b = req.body || {};
  if (!QUADRANTS.includes(b.quadrant)) return res.status(400).json({ error: 'invalid quadrant' });
  const items = Array.isArray(b.items) ? b.items.map(s => String(s)).filter(s => s.trim()).slice(0, 50) : [];
  try {
    const db = getPool();
    const { rows } = await db.query(`
      INSERT INTO cockpit_swot (quadrant, items, updated_by, updated_at)
      VALUES ($1, $2::jsonb, $3, NOW())
      ON CONFLICT (quadrant) DO UPDATE SET items=EXCLUDED.items, updated_by=EXCLUDED.updated_by, updated_at=NOW()
      RETURNING quadrant, items, updated_at
    `, [b.quadrant, JSON.stringify(items), req.machine ? null : req.user.id]);
    res.json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  COMMS — "what needs my attention" (calls + emails + open to-dos, last N days)
// ═══════════════════════════════════════════════════════════════════════════════
// Reuses existing tables (vapi_calls, comms_email_queue, cockpit_cards, tasks). Server-side
// time window via ?days=N (default 2). Degrades gracefully per-source (try/catch each query),
// so a sparse email queue (Gmail readonly pull not yet live) just yields an empty list.

router.get('/comms', async (req, res) => {
  const db = getPool();
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 2, 1), 30);
  const out = { window_days: days, generated_at: new Date().toISOString(),
                calls: [], emails: [], todos: [], counts: {}, errors: [] };

  // Recent calls (Aria / Vapi) within the window — newest first.
  // Noise (clean transfers / silent / abandoned calls) is auto-classified
  // action_status='no_action_needed' at ingest; the cockpit only shows calls
  // carrying real information. ?all=1 restores the unfiltered list. 2026-07-08.
  try {
    const { rows } = await db.query(`
      SELECT id, started_at, duration_seconds, from_number, summary, urgency,
             outcome, reviewed_at, action_status
      FROM vapi_calls
      WHERE started_at > NOW() - make_interval(days => $1::int)
        ${req.query.all ? '' : `AND (action_status IS NULL OR action_status NOT IN ('no_action_needed','archived'))`}
      ORDER BY started_at DESC LIMIT 50`, [days]);
    out.calls = rows;
  } catch (e) { out.errors.push('calls: ' + e.message); }

  // Recent inbound emails within the window (with the AI-suggested action).
  // b487 (2026-10-12): excludes confidential mailboxes (owner@) — this widget
  // has no per-viewer mailbox check, so it must never surface them at all.
  // b486c (2026-10-13, CHECK.md defect 9): was a DENY-list (confidentialMailboxAddresses)
  // — fails OPEN the moment a mailbox is missing from comms_mailboxes (widened
  // POLL_MAILBOXES before the settings SQL runs, or the settings row itself
  // missing). Now an ALLOW-list: only staff@/admin@ plus anything settings
  // explicitly marks non-confidential. An unknown mailbox is excluded by default.
  try {
    const allowBoxes = await require('../lib/inbox-access').nonConfidentialMailboxAddresses(db);
    // b787: whose mail this person sees (settings.mail_scope) — the same rule as Roost Mail
    const _mr = require('../lib/mail/route');
    const _sc = _mr.scopeSql(await _mr.scopeForRequest(db, req.user && req.user.id), 'comms_email_queue');
    const { rows } = await db.query(`
      SELECT id, received_at, from_email, from_name, subject, summary,
             suggested_action, importance, category, status, direction
      FROM comms_email_queue
      WHERE received_at > NOW() - make_interval(days => $1::int)
        AND (direction = 'in' OR direction IS NULL)
        AND (mailbox IS NULL OR mailbox = ANY($2))${_sc ? ' AND ' + _sc : ''}
      ORDER BY importance DESC NULLS LAST, received_at DESC LIMIT 50`, [days, allowBoxes]);
    out.emails = rows;
  } catch (e) { out.errors.push('emails: ' + e.message); }

  // Open to-dos — cockpit cards not done + open nursery tasks (read-only).
  try {
    const { rows } = await db.query(`
      SELECT id, title, detail, col, priority, due_date, source, 'card'::text AS kind
      FROM cockpit_cards WHERE col <> 'done'
      ORDER BY (due_date IS NULL), due_date, position LIMIT 30`);
    out.todos = rows;
  } catch (e) { out.errors.push('cards: ' + e.message); }
  // b307 — nursery tasks only here; the Wren (platform) ones are counted below
  // and linked from the To-dos column rather than mixed into it.
  const catCol = await hasTaskCategory(db);
  try {
    const { rows } = await db.query(`
      SELECT id, title, description AS detail, status AS col, priority, due_date,
             source, 'task'::text AS kind
      FROM tasks WHERE status IN ('open','in_progress')
        ${catCol ? `AND category = 'nursery'` : ''}
      ORDER BY (due_date IS NULL), due_date ASC LIMIT 30`);
    out.todos = out.todos.concat(rows);
  } catch (e) { out.errors.push('tasks: ' + e.message); }

  out.wren_task_count = await wrenTaskCount(db);
  out.category_split  = catCol;
  out.counts = { calls: out.calls.length, emails: out.emails.length, todos: out.todos.length,
                 wren_tasks: out.wren_task_count };
  res.json(out);
});


const NOTES_DIR = process.env.OBSIDIAN_VAULT_DIR || '/app/data/obsidian-vault/wren';
function _ensureVault() {
  try { fs.mkdirSync(NOTES_DIR, { recursive: true }); } catch (e) { /* best-effort */ }
  try { fs.chmodSync(NOTES_DIR, 0o777); } catch (e) { /* best-effort */ }
}
// Obsidian note name → safe .md basename (strips path separators / traversal / control chars).
function _safeName(name) {
  let n = String(name == null ? '' : name).trim().replace(/\.md$/i, '');
  n = n.replace(/[\/\\]/g, '-').replace(/\.{2,}/g, '.').replace(/[\x00-\x1f]/g, '').trim();
  return n.slice(0, 120);
}
// Resolve a safe name to an absolute path that must live inside the vault dir.
function _noteFile(name) {
  const safe = _safeName(name);
  if (!safe) return null;
  const file = path.resolve(NOTES_DIR, safe + '.md');
  const root = path.resolve(NOTES_DIR);
  if (file !== path.join(root, safe + '.md')) return null;       // basename only
  if (!file.startsWith(root + path.sep)) return null;            // inside vault
  return { safe, file };
}
function _titleOf(content, fallback) {
  const m = String(content || '').match(/^#\s+(.+)$/m);
  return (m && m[1].trim()) || fallback;
}
function _linksOf(content) {
  const out = []; const re = /\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g; let m;
  while ((m = re.exec(String(content || '')))) { const t = m[1].trim(); if (t) out.push(t); }
  return Array.from(new Set(out));
}

// GET /api/cockpit/notes            — list all notes (name, title, content, links, updated_at)
// GET /api/cockpit/notes?name=Foo   — read a single note
router.get('/notes', (req, res) => {
  _ensureVault();
  if (req.query.name) {
    const ref = _noteFile(req.query.name);
    if (!ref) return res.status(400).json({ error: 'bad name' });
    try {
      const content = fs.readFileSync(ref.file, 'utf8');
      const stat = fs.statSync(ref.file);
      return res.json({ name: ref.safe, title: _titleOf(content, ref.safe),
                        content, links: _linksOf(content), updated_at: stat.mtime });
    } catch { return res.status(404).json({ error: 'Not found' }); }
  }
  try {
    const files = fs.readdirSync(NOTES_DIR).filter(f => f.toLowerCase().endsWith('.md'));
    const notes = files.map(f => {
      const full = path.join(NOTES_DIR, f);
      let content = '', mtime = null;
      try { content = fs.readFileSync(full, 'utf8'); mtime = fs.statSync(full).mtime; } catch {}
      const name = f.replace(/\.md$/i, '');
      return { name, title: _titleOf(content, name), content, links: _linksOf(content), updated_at: mtime };
    }).sort((a, b) => new Date(b.updated_at || 0) - new Date(a.updated_at || 0));
    res.json({ vault: NOTES_DIR, count: notes.length, notes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/cockpit/notes — create or update a note. Body: { name|title, content }
router.post('/notes', (req, res) => {
  _ensureVault();
  const b = req.body || {};
  const ref = _noteFile(b.name || b.title || '');
  if (!ref) return res.status(400).json({ error: 'name or title required' });
  let content = b.content;
  if (content == null) content = `# ${(b.title || ref.safe)}\n\n`;
  try {
    fs.writeFileSync(ref.file, String(content), 'utf8');
    try { fs.chmodSync(ref.file, 0o666); } catch (e) { /* best-effort, so host-side Obsidian can edit too */ }
    const stat = fs.statSync(ref.file);
    res.status(201).json({ name: ref.safe, title: _titleOf(content, ref.safe),
                           content: String(content), links: _linksOf(content), updated_at: stat.mtime });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/cockpit/notes?name=Foo
router.delete('/notes', (req, res) => {
  const ref = _noteFile(req.query.name || '');
  if (!ref) return res.status(400).json({ error: 'name required' });
  try { fs.unlinkSync(ref.file); res.json({ ok: true }); }
  catch { res.status(404).json({ error: 'Not found' }); }
});

router.get('/today-plan', async (req, res) => {
  try {
    const plan = await require('../lib/day-blocks').storedText(getPool(), 1);
    res.json(plan ? { plan: true, ...plan } : { plan: null, why: 'No day plan stored for today (switched off, a weekend, or the 07:00 run has not happened).' });
  } catch (e) { console.error('[cockpit] today-plan error:', e.message); res.status(500).json({ error: 'Could not read today\'s plan' }); }
});

module.exports = router;
