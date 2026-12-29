'use strict';
const { getPool } = require('../../db/pool');
const { classify } = require('./rag');

const SOURCE = 'staff-voice';

async function collect() {
  const db = getPool();
  try {
    const { rows: f } = await db.query("SELECT is_enabled FROM feature_flags WHERE key='staff_voice'");
    if (f.length && !f[0].is_enabled) return { ok: true, items: [], note: 'staff_voice feature off' };
  } catch (e) { /* fail open */ }
  let n = 0, oldest = null;
  try {
    const { rows } = await db.query(
      `SELECT count(*)::int AS n, to_char(min(received_week), 'YYYY-MM-DD') AS oldest
         FROM staff_voice_anonymous WHERE status = 'new'`);
    n = rows[0].n; oldest = rows[0].oldest;
  } catch (e) {
    if (e.code === '42P01') return { ok: true, items: [], note: 'b345 migration not applied' };
    throw e;
  }
  if (!n) return { ok: true, items: [] };

  const c = classify({ blockedOnToby: true });
  return {
    ok: true,
    items: [{
      source: SOURCE,
      source_key: 'anonymous-waiting',
      title: n === 1 ? 'One anonymous comment from staff is waiting' : `${n} anonymous comments from staff are waiting`,
      detail: `The oldest arrived in the week of ${oldest}. Read them in Staff → Staff voice and mark each one read or actioned — `
            + 'that is what clears this card. They are anonymous: there is nobody to reply to.',
      why: c.why,
      rag: c.rag,
      category: 'staff',
      due_date: null,
      blocked_on: 'toby',
      effort_minutes: Math.min(30, 5 * n),
      action_url: '/admin/staff/staff-voice',
      evidence: { table: 'staff_voice_anonymous', count: n },
      sort_hint: 2,
    }],
  };
}

module.exports = { name: SOURCE, owns: [SOURCE], collect };
