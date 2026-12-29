'use strict';

const { getPool } = require('../../db/pool');
const { classify } = require('./rag');

const SOURCE = 'manual';

async function collect() {
  const db = getPool();
  const { rows } = await db.query(`
    SELECT source_key, title, detail, due_date, category, blocked_on,
           effort_minutes, action_url, evidence, sort_hint
      FROM attention_items
     WHERE source = $1 AND resolved_at IS NULL`, [SOURCE]);

  const items = rows.map(r => {
    const c = classify({ dueDate: r.due_date, blockedOnToby: true, informational: !r.due_date });
    return {
      source: SOURCE,
      source_key: r.source_key,
      title: r.title,
      detail: r.detail,
      why: c.why,
      rag: c.rag,
      category: r.category || 'manual',
      due_date: isoDate(r.due_date),
      blocked_on: r.blocked_on || 'toby',
      effort_minutes: r.effort_minutes,
      action_url: r.action_url,
      evidence: r.evidence || {},
      manual: true,
      sort_hint: r.sort_hint || 0,
    };
  });

  return { ok: true, items };
}

/** pg returns DATE as a JS Date; String(Date) is "Sat Sep 05", not a date. */
function isoDate(d) {
  if (!d) return null;
  if (d instanceof Date) {
    return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
  }
  return String(d).slice(0, 10);
}

module.exports = { name: SOURCE, owns: [SOURCE], collect };
