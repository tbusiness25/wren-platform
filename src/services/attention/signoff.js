'use strict';
const { getPool } = require('../../db/pool');
const { classify } = require('./rag');

const SOURCE = 'signoff';

async function collect() {
  const db = getPool();
  let rows = [];
  try {
    ({ rows } = await db.query(
      `SELECT id, kind, period, title, status, summary_json, checks_json, to_char(send_on, 'YYYY-MM-DD') AS send_on
         FROM signoff_packs WHERE status IN ('ready','held','failed') AND sent_at IS NULL ORDER BY send_on NULLS LAST, id`));
  } catch (e) {
    if (e.code === '42P01') return { ok: true, items: [], note: 'b666 migration not applied' };
    throw e;
  }
  const S = require('../../lib/signoff');
  const items = rows.map(p => {
    const c = classify({ dueDate: p.send_on, blockedOnToby: true });
    let headline = p.title;
    try { headline = S.KINDS[p.kind]().headline(p); } catch (_) {}
    const lead = p.status === 'held' ? 'NOT SENT: it changed after you ticked it. Check it and tick it again. '
      : p.status === 'failed' ? 'Wren could not finish this one. Open it to see why. ' : '';
    return {
      source: SOURCE,
      source_key: `pack-${p.id}`,
      title: p.status === 'held' ? `${p.title}: held, needs your tick again` : p.status === 'failed' ? `${p.title}: could not be finished` : `${p.title}: ready for your tick`,
      detail: `${lead}${headline}${p.send_on ? ` It goes on ${S.niceDate(p.send_on)} only if you tick it.` : ''}`,
      why: c.why,
      rag: p.status === 'ready' ? c.rag : 'red',
      category: 'finance',
      due_date: p.send_on || null,
      blocked_on: 'toby',
      effort_minutes: 10,
      action_url: `/signoff-packs.html#pack-${p.id}`,
      evidence: { table: 'signoff_packs', id: p.id, kind: p.kind, period: p.period, status: p.status, flagged: S.flaggedCount(p.checks_json) },
      sort_hint: 2,
    };
  });
  return { ok: true, items };
}

module.exports = { name: SOURCE, owns: [SOURCE], collect };
