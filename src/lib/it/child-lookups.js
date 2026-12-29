'use strict';
// Wren IT: "who has looked at child X", by the child's number. For an IT admin only (never outside support), and the question itself is logged.
//
// A look leaves a trace in one of three ways, and this reads all three:
//   the child's own page        entity 'children', entity_id = the child
//   a record about the child    e.g. observation 991: the record's own table says whose it is
//   an address naming the child /api/…/child/45/… (kept in meta.child_id from 25 Dec 2026; older rows are found by reading the address)
// It does NOT cover pages that show many children at once (the register, the children list), and says so. Safeguarding is left out on
// purpose: that a file exists is itself private, and safeguarding keeps its own access log.
const W = require('./audit-words');
const RECORDS = [   // entity types in audit_log -> the table that knows whose record it is
  [['observations', 'observation'], 'observations'], [['incidents', 'incident'], 'incidents'], [['daily-diary', 'diary', 'daily_diary'], 'daily_diary'],
  [['medicine', 'medicine_record', 'medicine_records'], 'medicine_records'], [['next-steps', 'next_step'], 'next_steps'], [['sen', 'sen_register'], 'sen_register'],
  [['reports', 'report'], 'reports'], [['parent-reports'], 'parent_reports'], [['permission-slips'], 'permission_slips'],
];
const CHILD_TYPES = ['children', 'child', 'child_profile', 'child-profile', 'child_record'];

async function lookups(db, childId, { from, to, limit = 300 } = {}) {
  const id = Number(childId); if (!Number.isInteger(id) || id < 1) throw Object.assign(new Error('That is not a child number.'), { status: 400 });
  const d = require('./audit-feed').day;
  const client = await db.connect();
  try {
    await client.query('BEGIN READ ONLY'); await client.query('SET LOCAL statement_timeout = 20000');
    const { rows: [known] } = await client.query('SELECT 1 AS ok FROM children WHERE id = $1', [id]);
    const tables = (await client.query(`SELECT table_name FROM information_schema.columns WHERE table_schema = current_schema() AND column_name = 'child_id' AND table_name = ANY($1::text[])`, [RECORDS.map(r => r[1])])).rows.map(r => r.table_name);
    const args = [String(id), id, d(from) || '2020-01-01', d(to) || '2100-01-01', Math.min(limit, 1000)];
    const time = `occurred_at >= ($3::date)::timestamp AT TIME ZONE 'Europe/London' AND occurred_at < ($4::date + 1)::timestamp AT TIME ZONE 'Europe/London'`;
    const cols = 'id, occurred_at, actor_type, actor_id, action, entity_type, meta';
    const arms = [
      `SELECT ${cols} FROM audit_log WHERE entity_type = ANY('{${CHILD_TYPES.join(',')}}') AND entity_id = $1 AND ${time}`,
      `SELECT ${cols} FROM audit_log WHERE meta->>'child_id' = $1 AND ${time}`,
      ...RECORDS.filter(r => tables.includes(r[1])).map(([types, t]) => `SELECT ${cols.split(', ').map(c => 'l.' + c).join(', ')} FROM ${t} r JOIN audit_log l ON l.entity_type = ANY('{${types.join(',')}}') AND l.entity_id = r.id::text WHERE r.child_id = $2 AND ${time.replace(/occurred_at/g, 'l.occurred_at')}`),
      `SELECT ${cols} FROM audit_log WHERE meta->>'child_id' IS NULL AND meta->>'path' ~ ('/(child|children)/' || $1 || '(/|$)') AND ${time}`,
    ];
    const { rows } = await client.query(`SELECT DISTINCT ON (occurred_at, id) id, ${"to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')"} AS at, actor_type, actor_id, action, entity_type, meta FROM (${arms.join(' UNION ALL ')}) x
      WHERE entity_type !~* 'safeguard|casework|concern' ORDER BY occurred_at DESC, id DESC LIMIT $5`, args);
    const ids = [...new Set(rows.filter(r => r.actor_type !== 'parent' && r.actor_id != null).map(r => Number(r.actor_id)))];
    const names = new Map(ids.length ? (await client.query(`SELECT id, COALESCE(NULLIF(preferred_name, ''), first_name) || ' ' || left(COALESCE(last_name, ''), 1) AS n, role FROM staff WHERE id = ANY($1::int[])`, [ids])).rows.map(s => [s.id, s]) : []);
    await client.query('COMMIT');
    const people = new Map();
    const out = rows.map(r => {
      const s = names.get(Number(r.actor_id)), who = r.actor_type === 'parent' ? 'A parent' : s ? s.n.trim() : r.actor_id != null ? `Person ${r.actor_id}` : 'Not known';
      const p = people.get(who) || { who, role: s ? s.role : null, times: 0, changes: 0, last: r.at, first: r.at }; p.times++; if (!['view', 'page_view'].includes(r.action)) p.changes++; p.first = r.at; people.set(who, p);
      return { at: r.at, who, what: W.sentence(r.action, r.entity_type, r.meta), refused: r.action === 'denied', portal: (r.meta || {}).portal || null };
    });
    return { child_id: id, known: !!known, people: [...people.values()].sort((a, b) => b.times - a.times), rows: out, capped: rows.length >= args[4] };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === '57014') throw Object.assign(new Error('That took too long. Pick a shorter time.'), { status: 422 });
    throw e;
  } finally { client.release(); }
}
module.exports = { lookups, RECORDS, CHILD_TYPES };
