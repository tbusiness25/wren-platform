'use strict';
// Wren IT: has anybody altered the audit log?
//
// Every night the new rows are "sealed": a fingerprint of the rows, joined to the fingerprint before it. Change, remove or slip in a row
// afterwards and that seal no longer matches; re-doing one seal breaks every later one. The newest seal is also written outside the
// database (scripts/wren-it/seal.js prints it to a log on the host), so someone with full control of the database can't quietly
// re-make the whole chain either. Rows are never changed here, only read. Safeguarding's own chain is checked with its own code.
const CHUNK = 25000;
const ROW = `concat_ws('|', id, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISSUS'), actor_type, coalesce(actor_id::text, '-'), coalesce(actor_email, '-'), action, entity_type, coalesce(entity_id, '-'), coalesce(edition, '-'), coalesce(ip::text, '-'), coalesce(user_agent, '-'), coalesce(diff::text, '-'), coalesce(meta::text, '-'))`;
const HASH = `encode(sha256(convert_to(string_agg(encode(sha256(convert_to(${ROW}, 'UTF8')), 'hex'), '' ORDER BY id), 'UTF8')), 'hex')`;
const crypto = require('crypto');
const sealOf = (prev, first, last, count, rowsHash) => crypto.createHash('sha256').update([prev, first, last, count, rowsHash].join('|')).digest('hex');
const LOCK = 7120251;

async function fingerprint(c, first, last) {
  const { rows: [r] } = await c.query(`SELECT count(*)::int AS n, coalesce(${HASH}, '') AS h FROM audit_log WHERE id BETWEEN $1 AND $2`, [first, last]);
  return r;
}
/** Seal everything up to an hour ago (a row being written now may not be visible yet). Returns how many seals were made. */
async function sealNew(db, by = null, { maxSeals = 60, chunk = CHUNK } = {}) {
  const c = await db.connect(); let made = 0, latest = null;
  try {
    const { rows: [l] } = await c.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK]);
    if (!l.ok) return { made: 0, busy: true };
    try {
      for (; made < maxSeals; made++) {
        const { rows: [prev] } = await c.query('SELECT last_id, seal FROM it_audit_seals ORDER BY id DESC LIMIT 1');
        const { rows: [next] } = await c.query(`SELECT min(id) AS first, max(id) AS last, count(*)::int AS n FROM (SELECT id FROM audit_log WHERE id > $1 AND occurred_at < now() - interval '1 hour' ORDER BY id LIMIT $2) x`, [prev ? prev.last_id : 0, chunk]);
        if (!next.n) break;
        const first = prev ? String(BigInt(prev.last_id) + 1n) : next.first;
        const f = await fingerprint(c, first, next.last), p = prev ? prev.seal : '';
        latest = sealOf(p, first, next.last, f.n, f.h);
        await c.query('INSERT INTO it_audit_seals (first_id, last_id, row_count, rows_hash, prev_seal, seal, sealed_by) VALUES ($1,$2,$3,$4,$5,$6,$7)', [first, next.last, f.n, f.h, p, latest, by]);
        if (next.n < chunk) { made++; break; }
      }
    } finally { await c.query('SELECT pg_advisory_unlock($1)', [LOCK]); }
    return { made, latest };
  } finally { c.release(); }
}
/** Check up to `count` seals starting after seal `afterId`. The screen calls this until done, so no request is long. */
async function verify(db, afterId = 0, count = 4) {
  const { rows } = await db.query('SELECT id, first_id, last_id, row_count, rows_hash, prev_seal, seal, sealed_at FROM it_audit_seals WHERE id >= $1 ORDER BY id LIMIT $2', [afterId || 0, count + 1]);
  const { rows: [t] } = await db.query('SELECT count(*)::int AS seals, max(id) AS last, coalesce(sum(row_count), 0)::int AS rows, max(sealed_at) AS sealed_at FROM it_audit_seals');
  const problems = []; let prev = afterId ? rows.shift() : null, checked = 0, at = afterId || 0;
  for (const s of rows.slice(0, count)) {
    const f = await fingerprint(db, s.first_id, s.last_id);
    if (f.n !== s.row_count) problems.push({ seal: s.id, from: s.first_id, to: s.last_id, what: f.n < s.row_count ? `${s.row_count - f.n} rows are missing` : `${f.n - s.row_count} rows were added afterwards` });
    else if (f.h !== s.rows_hash) problems.push({ seal: s.id, from: s.first_id, to: s.last_id, what: 'A row was changed after it was sealed' });
    if (s.seal !== sealOf(s.prev_seal, s.first_id, s.last_id, s.row_count, s.rows_hash) || (prev ? s.prev_seal !== prev.seal || BigInt(s.first_id) !== BigInt(prev.last_id) + 1n : s.prev_seal !== '')) problems.push({ seal: s.id, from: s.first_id, to: s.last_id, what: 'The seal itself does not follow the one before it' });
    prev = s; checked += s.row_count; at = s.id;
  }
  const { rows: [l] } = await db.query('SELECT seal FROM it_audit_seals ORDER BY id DESC LIMIT 1');
  return { ...t, checked, next: t.last && at < t.last ? at : null, problems, latest: l ? l.seal.slice(0, 16) : null };
}
async function safeguardingChain(db) {
  try {
    const C = require('../sg-audit-chain');
    const { rows } = await db.query('SELECT * FROM safeguarding_access_audit ORDER BY id');
    const r = C.classifyChain(rows, await C.acknowledgedIds(db));
    return { exists: true, rows: r.rowsChecked, tampered: r.tampered, new_findings: r.unacknowledged.length, known_findings: r.known.length };
  } catch (e) { if (e.code === '42P01') return { exists: false }; throw e; }
}
module.exports = { sealNew, verify, safeguardingChain, sealOf, CHUNK };
