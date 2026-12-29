'use strict';

const { getPool } = require('../../db/pool');
const { classify } = require('./rag');

const SOURCE = 'tasks';
const OWNER = 1;

function blockedOn(actionKind) {
  return actionKind === 'claude' ? 'claude' : actionKind === 'waiting' ? 'external' : 'toby';
}

async function collect() {
  const db = getPool();
  let rows, hasAssignees = true;
  const base = `
      SELECT t.id, t.title, t.source AS task_source, t.priority,
             t.due_date::text AS due_date, t.hard_deadline::text AS hard_deadline, t.action_kind, t.area, t.tags,
             (t.due_date IS NOT NULL AND t.due_date < (now() AT TIME ZONE 'Europe/London')::date) AS overdue
        FROM tasks t
       WHERE t.status IN ('open','in_progress') AND t.category = 'nursery'`;
  try {
    ({ rows } = await db.query(`${base}
         AND (t.owner_staff_id = ${OWNER}
              OR EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.staff_id = ${OWNER} AND a.status <> 'done'))`));
  } catch (e) {
    hasAssignees = false;
    try {
      ({ rows } = await db.query(`${base} AND t.owner_staff_id = ${OWNER}`));
    } catch (e2) {
      return { ok: false, items: [], note: `tasks unreadable: ${e2.message}` };
    }
  }

  const items = [];
  let monthlyOverdue = 0;
  for (const r of rows) {
    if (r.task_source === 'monthly_checklist' && r.overdue) { monthlyOverdue++; continue; }
    const on = blockedOn(r.action_kind);
    const real = r.hard_deadline || r.due_date;
    const c = classify({ dueDate: real, blockedOnToby: on === 'toby', informational: !real });
    items.push({
      source: SOURCE, source_key: `task-${r.id}`,
      // b572 — area carried as the category, so a task's area groups it on My list too.
      title: r.title, detail: null, why: c.why, rag: c.rag, category: r.area || 'tasks',
      due_date: real, blocked_on: on, effort_minutes: null,
      action_url: '/my-tasks.html',
      evidence: { task_id: r.id, task_source: r.task_source, priority: r.priority, action_kind: r.action_kind },
      manual: false,
      extra_on_insert: { kind: 'job', owner_staff_id: OWNER,
        tags: (r.task_source === 'monthly_checklist' ? ['checklist'] : []).concat(Array.isArray(r.tags) ? r.tags : []) },
      extra_always: { plan_due: r.due_date || null },
    });
  }
  if (monthlyOverdue > 0) {
    items.push({
      source: SOURCE, source_key: 'monthly-checklist-overdue',
      title: `Monthly checklist: ${monthlyOverdue} overdue`, detail: null,
      why: 'Overdue checklist ticks, grouped into one so they do not bury today.',
      rag: 'amber', category: 'tasks', due_date: null, blocked_on: 'toby', effort_minutes: null,
      action_url: '/my-tasks.html',
      evidence: { count: monthlyOverdue, task_source: 'monthly_checklist', assignees_checked: hasAssignees },
      manual: false,
      extra_on_insert: { kind: 'job', owner_staff_id: OWNER, tags: ['checklist'] },
    });
  }
  return { ok: true, items };
}

module.exports = { name: SOURCE, owns: [SOURCE], collect };
