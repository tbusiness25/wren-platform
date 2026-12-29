'use strict';
// Wren IT: one audit, fast on a big table (822,000 rows on live, 24 Dec 2026).
//
// audit_log holds almost everything; three older tables hold the rest (permission changes, second-step events, camera viewing). They are
// read together and merged by time. Speed comes from two things: never counting, and asking for the newest N rows of each ACTION through
// the (action, occurred_at) index, so "refused in December" costs the same as "refused today". Paging goes by the last row seen, not by a
// page number. Each search has eight seconds; after that the screen asks for a shorter time.
const W = require('./audit-words');
const SOURCES = ['a', 'p', 't', 'c'];
const LIMIT_MAX = 200, TIMEOUT_MS = 8000;

let lists = { at: 0, actions: [], entities: [] };
/** Every action and entity type ever used, by hopping along an index rather than reading the table. */
async function knownLists(db) {
  if (Date.now() - lists.at < 10 * 60 * 1000 && lists.actions.length) return lists;
  const hop = col => `WITH RECURSIVE h AS ((SELECT ${col} AS v FROM audit_log WHERE ${col} IS NOT NULL ORDER BY ${col} LIMIT 1)
    UNION ALL SELECT (SELECT ${col} FROM audit_log WHERE ${col} > h.v ORDER BY ${col} LIMIT 1) FROM h WHERE h.v IS NOT NULL) SELECT v FROM h WHERE v IS NOT NULL LIMIT 2000`;
  const [a, e] = [await db.query(hop('action')), await db.query(hop('entity_type'))];
  lists = { at: Date.now(), actions: a.rows.map(r => r.v), entities: e.rows.map(r => r.v) };
  return lists;
}

/** A real date or nothing: 2026-99-99 and 2026-02-31 are nothing. */
const day = s => { const v = String(s || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null; const d = new Date(v + 'T00:00:00Z'); return !Number.isNaN(+d) && d.toISOString().slice(0, 10) === v ? v : null; };
const int = s => /^\d{1,9}$/.test(String(s || '')) ? Number(s) : null;
/** "2026-12-24T10:11:12.123456Z|a|991" -> the last row seen */
function readCursor(s) { const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z)\|([aptc])\|(\d{1,18})$/.exec(String(s || '')); return m && !Number.isNaN(Date.parse(m[1])) && day(m[1].slice(0, 10)) ? { t: m[1], src: m[2], id: m[3] } : null; }

/** Rows strictly after the cursor in (time desc, source desc, id desc) order, for one source. */
function after(src, col, idCol, cur, args) {
  if (!cur) return '';
  args.push(cur.t); const t = `$${args.length}::timestamptz`;
  if (cur.src > src) return ` AND ${col} <= ${t}`;
  if (cur.src < src) return ` AND ${col} < ${t}`;
  args.push(cur.id); return ` AND (${col}, ${idCol}) < (${t}, $${args.length}::bigint)`;
}
const ISO = col => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

async function feed(db, f = {}, viewer = { level: 'support' }) {
  const limit = Math.min(Math.max(int(f.limit) || 50, 1), LIMIT_MAX);
  const from = day(f.from), to = day(f.to), person = int(f.person), cur = readCursor(f.after);
  const kinds = String(f.kind || '').split(',').filter(k => W.KINDS.some(x => x.id === k));
  const area = W.AREAS.some(a => a.id === f.area) ? f.area : null;
  const q = String(f.q || '').trim().slice(0, 60);
  const wanted = kinds.length ? kinds : W.KINDS.map(k => k.id).filter(k => k !== 'views');
  const L = await knownLists(db);
  const client = await db.connect();
  try {
    await client.query('BEGIN READ ONLY'); await client.query(`SET LOCAL statement_timeout = ${TIMEOUT_MS}`);
    const span = (col, args) => { let s = ''; if (from) { args.push(from); s += ` AND ${col} >= ($${args.length}::date)::timestamp AT TIME ZONE 'Europe/London'`; } if (to) { args.push(to); s += ` AND ${col} < ($${args.length}::date + 1)::timestamp AT TIME ZONE 'Europe/London'`; } return s; };
    const jobs = [];
    // audit_log
    {
      const failed = wanted.includes('refused') && !wanted.includes('signins');
      const actions = L.actions.filter(a => wanted.includes(W.kindOf(a)));
      const build = (acts, extra) => {
        const args = [acts]; let w = span('occurred_at', args);
        if (person != null) { args.push(person); w += ` AND actor_id = $${args.length}`; }
        if (area) { args.push(L.entities.filter(e => W.areaOf(e) === area)); w += ` AND entity_type = ANY($${args.length}::text[])`; }
        // An outside support person searches kinds of thing only, so nobody can fish for a record by its number.
        if (q) { args.push('%' + q.replace(/[\\%_]/g, '\\$&') + '%'); const n = args.length; w += viewer.level === 'admin' ? ` AND (entity_type ILIKE $${n} OR action ILIKE $${n} OR meta->>'path' ILIKE $${n} OR entity_id ILIKE $${n})` : ` AND (entity_type ILIKE $${n} OR action ILIKE $${n})`; }
        w += extra + after('a', 'occurred_at', 'id', cur, args);
        args.push(limit + 1);
        return { args, sql: `SELECT 'a' AS src, x.id, ${ISO('x.occurred_at')} AS at, x.actor_type, x.actor_id, x.action, x.entity_type, x.entity_id, x.ip, x.user_agent, x.diff, x.meta
          FROM unnest($1::text[]) k(a) CROSS JOIN LATERAL (SELECT * FROM audit_log WHERE action = k.a${w} ORDER BY occurred_at DESC, id DESC LIMIT $${args.length}) x
          ORDER BY x.occurred_at DESC, x.id DESC LIMIT $${args.length}` };
      };
      if (actions.length) jobs.push(build(actions, ''));
      if (failed) jobs.push(build(L.actions.filter(a => W.kindOf(a) === 'signins'), ` AND meta->>'success' = 'false'`));
    }
    const small = (src, table, col, cols, who, kind, areaId, text) => {
      if (!wanted.includes(kind) || (area && area !== areaId)) return;
      const args = []; let w = span(col, args);
      if (person != null) { args.push(person); w += ` AND ${who} = $${args.length}`; }
      if (q) { args.push('%' + q.replace(/[\\%_]/g, '\\$&') + '%'); w += ` AND ${text} ILIKE $${args.length}`; }
      w += after(src, col, 'id', cur, args); args.push(limit + 1);
      jobs.push({ args, sql: `SELECT '${src}' AS src, id, ${ISO(col)} AS at, 'staff' AS actor_type, ${cols} FROM ${table} WHERE true${w} ORDER BY ${col} DESC, id DESC LIMIT $${args.length}` });
    };
    small('p', 'permissions_audit', 'changed_at', `changed_by AS actor_id, 'permission_change' AS action, role_key AS entity_type, capability_key AS entity_id, NULL AS ip, NULL AS user_agent, NULL::jsonb AS diff, jsonb_build_object('was', old_level, 'now', new_level) AS meta`, 'changed_by', 'permissions', 'system', `(role_key || ' ' || capability_key)`);
    small('t', 'totp_audit', 'created_at', `staff_id AS actor_id, 'totp_' || event AS action, 'second step' AS entity_type, NULL AS entity_id, ip, user_agent, NULL::jsonb AS diff, '{}'::jsonb AS meta`, 'staff_id', 'permissions', 'system', 'event');
    small('c', 'camera_access_log', 'created_at', `staff_id AS actor_id, CASE WHEN granted THEN 'camera_' || action ELSE 'denied' END AS action, 'camera' AS entity_type, camera_id::text AS entity_id, ip, user_agent, NULL::jsonb AS diff, jsonb_build_object('attempted', action, 'camera', true) AS meta`, 'staff_id', 'changes', 'building', 'action');
    let rows = [];
    for (const j of jobs) {
      try { await client.query('SAVEPOINT s'); rows = rows.concat((await client.query(j.sql, j.args)).rows); }
      catch (e) { if (e.code !== '42P01' && e.code !== '42703') throw e; await client.query('ROLLBACK TO SAVEPOINT s'); }   // an edition without that table
    }
    const seen = new Set(); rows = rows.filter(r => { const k = r.src + r.id; if (seen.has(k)) return false; seen.add(k); return true; });
    rows.sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : x.src < y.src ? 1 : x.src > y.src ? -1 : Number(y.id) - Number(x.id)));
    const more = rows.length > limit; rows = rows.slice(0, limit);
    const names = new Map();
    if (viewer.level === 'admin') {
      const ids = [...new Set(rows.filter(r => r.actor_type !== 'parent' && r.actor_id != null).map(r => Number(r.actor_id)))];
      if (ids.length) for (const s of (await client.query(`SELECT id, COALESCE(NULLIF(preferred_name, ''), first_name) || ' ' || left(COALESCE(last_name, ''), 1) AS n, role FROM staff WHERE id = ANY($1::int[])`, [ids])).rows) names.set(s.id, { name: s.n.trim(), role: s.role });
    }
    await client.query('COMMIT');
    const last = rows[rows.length - 1];
    return { rows: rows.map(r => shape(r, names, viewer)), next: more && last ? `${last.at}|${last.src}|${last.id}` : null };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === '57014') { const x = new Error('That search was too wide. Pick a shorter time or a person.'); x.status = 422; throw x; }
    throw e;
  } finally { client.release(); }
}

/** Pure: one row for the screen. An outside support person gets numbers for people, and nothing that points at a child, a family or a colleague's record. */
function shape(r, names, viewer) {
  const admin = viewer.level === 'admin', meta = r.meta || {}, area = r.src === 'c' ? 'building' : r.src === 'a' ? W.areaOf(r.entity_type) : 'system';
  const failed = meta.success === false || meta.success === 'false';
  const kind = failed ? 'refused' : r.src === 'p' || r.src === 't' ? 'permissions' : W.kindOf(r.action);
  const personal = ['children', 'staff', 'messages', 'safeguarding', 'money'].includes(area);
  const known = names.get(Number(r.actor_id));
  const who = r.actor_type === 'parent' ? 'A parent' : r.actor_id == null ? (r.actor_type === 'anonymous' ? 'Not signed in' : 'Wren itself') : admin && known ? known.name : `Person ${r.actor_id}`;
  const showId = area !== 'safeguarding' && (admin || !personal);
  const pathOut = typeof meta.path === 'string' ? (showId ? meta.path : meta.path.replace(/\d+/g, '#')).slice(0, 160) : null;
  return {
    id: r.src + r.id, at: r.at, who, person_id: r.actor_type === 'parent' ? null : r.actor_id, role: admin && known ? known.role : null,
    kind, area, area_label: W.areaLabel(area),
    what: r.src === 'p' ? `Changed a permission for ${W.words(r.entity_type)}: ${r.entity_id}, ${meta.was || 'none'} to ${meta.now || 'none'}` : r.src === 't' ? `Second step: ${W.words(String(r.action).slice(5))}` : r.src === 'c' && r.action !== 'denied' ? 'Watched a camera' : W.sentence(r.action, r.entity_type, meta),
    record: showId && r.src === 'a' ? r.entity_id : null,
    ok: !(kind === 'refused'), portal: meta.portal || null,
    detail: { path: pathOut, method: meta.method || null, status: meta.status || null, ms: meta.ms || null, ip: admin ? r.ip || null : null, browser: W.browser(r.user_agent), fields: W.fieldNames(r.diff), seen_as: admin && meta.view_as ? `Manager ${meta.view_as.by_staff_id} was looking as this person` : null, action: r.action, entity: r.entity_type },
  };
}

module.exports = { feed, day, knownLists, shape, readCursor, SOURCES, _reset: () => { lists = { at: 0, actions: [], entities: [] }; } };
