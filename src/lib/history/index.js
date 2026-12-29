'use strict';
/* b707 — the nightly build of wren_history_v1, "one history".
 *
 * Claude Code transcripts (the user's and the assistant's words only, never tool output), wren-docs, memory files,
 * build NOTES and the change log are ALREADY chunked, scrubbed of secrets and embedded every 30 minutes by
 * scripts/toby-history-ingest.js (b549/b587/b638) into toby_history_v1; claude.ai conversations are in chat_history.
 * This does not ingest them a second time. It copies each point across ONCE, with the vector already made, after
 * replacing family names with ids (src/lib/history/names.js), and keeps its audience tag ('toby' | 'leadership')
 * in step. Task notes are not in either, so they are chunked and embedded here.
 * Append-only: a point id is stable, so a second run adds nothing and nothing is ever deleted. */
const crypto = require('crypto');
const q = require('./qdrant');

const BATCH = 256;
const CHUNK = 1500;
const TEXT_KEYS = ['content', 'text', 'summary', 'raw_excerpt'];

const uuid = (s) => { const h = crypto.createHash('sha1').update(s).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`; };

/** One source payload → ours. Anything not positively tagged leadership is the owner's. */
function shape(collection, p, names) {
  const raw = TEXT_KEYS.map((k) => p[k]).find((v) => typeof v === 'string' && v.trim());
  if (!raw) return null;
  const chat = collection === 'chat_history' || p.claude_url !== undefined;
  return {
    content: names.scrub(raw).slice(0, 4000),
    title: names.scrub(p.title || '').slice(0, 200),
    source: p.source || (chat ? 'claude_ai' : 'history'),
    date: String(p.date || p.created_at || '').slice(0, 10) || null,
    ref: p.session_id || p.conversation_id ? `session ${String(p.session_id || p.conversation_id).slice(0, 8)}` : null,
    audience: p.audience === 'leadership' ? 'leadership' : 'toby',
    origin: collection,
  };
}

async function mirror(collection, target, names, stats, max) {
  if (!await q.exists(collection)) { stats.missing.push(collection); return; }
  let offset = null;
  do {
    const page = await q.scroll(collection, offset, BATCH);
    offset = page.next_page_offset;
    const pts = page.points || [];
    if (!pts.length) break;
    stats.seen += pts.length;
    const have = new Map((await q.retrieve(target, pts.map((p) => p.id), false, ['audience'])).map((p) => [String(p.id), p.payload && p.payload.audience]));
    const fresh = pts.filter((p) => !have.has(String(p.id))).slice(0, Math.max(0, max - stats.added));
    if (fresh.length) {
      const vec = new Map((await q.retrieve(collection, fresh.map((p) => p.id), true, false)).map((p) => [String(p.id), p.vector]));
      const out = [];
      for (const p of fresh) {
        const payload = shape(collection, p.payload || {}, names);
        const vector = vec.get(String(p.id));
        if (!payload || !Array.isArray(vector) || vector.length !== 768) { stats.skipped++; continue; }
        out.push({ id: p.id, vector, payload: Object.assign(payload, { indexed_at: new Date().toISOString() }) });
      }
      if (out.length) { await q.upsert(target, out); stats.added += out.length; stats.by[collection] = (stats.by[collection] || 0) + out.length; }
    }
    // the audience classifier runs after the first copy: follow it, both ways
    const move = { leadership: [], toby: [] };
    for (const p of pts) {
      const old = have.get(String(p.id));
      const now = p.payload && p.payload.audience === 'leadership' ? 'leadership' : 'toby';
      if (old !== undefined && old !== now) move[now].push(p.id);
    }
    for (const a of Object.keys(move)) if (move[a].length) { await q.setPayload(target, move[a], { audience: a }); stats.changed += move[a].length; }
  } while (offset);
}

function chunks(text) {
  const out = [];
  let cur = '';
  for (const para of String(text).split(/\n+/)) {
    if (cur && cur.length + para.length > CHUNK) { out.push(cur); cur = ''; }
    cur += (cur ? '\n' : '') + para;
    while (cur.length > CHUNK) { out.push(cur.slice(0, CHUNK)); cur = cur.slice(CHUNK); }
  }
  if (cur.trim()) out.push(cur);
  return out;
}

async function tasks(db, target, names, stats, max, embed) {
  const { SAFEGUARD_RE } = require('../safeguarding-keywords');
  const { redact, loadEnvValues } = require('../secret-redact');
  const env = loadEnvValues((process.env.HISTORY_SECRET_ROOTS || '').split(',').filter(Boolean));
  const { rows: [has] } = await db.query("SELECT to_regclass('handover_gaps') IS NOT NULL AS gaps");
  // An unanswered question is not knowledge, and the run's own "nothing arriving" task must not count as arriving.
  const { rows } = await db.query(`
    SELECT * FROM (
      SELECT t.id, t.title, t.description, t.completion_note, t.status, t.tags, t.source, COALESCE(t.updated_at, t.created_at) AS at,
             (SELECT string_agg(to_char(c.created_at, 'YYYY-MM-DD') || ' ' || c.body, E'\n' ORDER BY c.id) FROM task_comments c WHERE c.task_id = t.id) AS notes,
             ${has.gaps ? "(SELECT string_agg(g.answer, E'\\n') FROM handover_gaps g WHERE g.task_id = t.id AND g.answer IS NOT NULL)" : 'NULL::text'} AS answer
        FROM tasks t WHERE COALESCE(t.source, '') <> 'history_index') x
     WHERE COALESCE(source, '') <> 'ask_history' OR completion_note IS NOT NULL OR notes IS NOT NULL OR answer IS NOT NULL
     ORDER BY id`);
  const want = [];
  for (const t of rows) {
    const text = [t.title, t.description, t.answer ? `Answer: ${t.answer}` : null, t.completion_note ? `Finished: ${t.completion_note}` : null, t.notes].filter(Boolean).join('\n');
    if (text.length < 60) continue;
    if (SAFEGUARD_RE.test(text) || (t.tags || []).includes('email:safeguarding')) { stats.safeguarding_left_out++; continue; }
    const shared = (t.tags || []).includes('inbox') && (t.tags || []).some((x) => /^(from|for):clare$/.test(x));
    chunks(names.scrub(redact(text, env).text)).forEach((c, i) => {
      want.push({ id: uuid(`task:${t.id}:${i}:${c}`), payload: { content: `Task ${t.id} (${t.status}). ${c}`, title: `Task ${t.id}`, source: 'task_notes',
        date: t.at ? new Date(t.at).toISOString().slice(0, 10) : null, ref: `task ${t.id}`, audience: shared ? 'leadership' : 'toby', origin: 'tasks' } });
    });
  }
  stats.seen += want.length;
  for (let i = 0; i < want.length && stats.added < max; i += BATCH) {
    const group = want.slice(i, i + BATCH);
    const have = new Set((await q.retrieve(target, group.map((w) => w.id), false, false)).map((p) => String(p.id)));
    for (const w of group) {
      if (have.has(w.id) || stats.added >= max) continue;
      try {
        await q.upsert(target, [{ id: w.id, vector: await embed(w.payload.content), payload: Object.assign(w.payload, { indexed_at: new Date().toISOString() }) }]);
        stats.added++; stats.by.tasks = (stats.by.tasks || 0) + 1;
      } catch (e) { stats.failed++; if (stats.failed > 20) throw new Error(`embedding keeps failing: ${e.message}`); }
    }
  }
}

/**
 * @param src   a database to READ names and tasks from
 * @param store where history_index_runs lives
 */
async function run(src, store, opts = {}) {
  const c = q.names();
  const target = opts.target || c.history;
  const max = opts.max || Infinity;
  const stats = { seen: 0, added: 0, changed: 0, skipped: 0, failed: 0, safeguarding_left_out: 0, missing: [], by: {} };
  let ok = true, error = null;
  try {
    const names = await require('./names').load(src);
    await q.ensure(target);
    for (const s of opts.sources || c.sources) await mirror(s, target, names, stats, max);
    if (opts.tasks !== false) await tasks(src, target, names, stats, max, opts.embed || q.embed);
  } catch (e) { ok = false; error = String(e.message).slice(0, 300); }
  let total = 0;
  try { total = await q.count(target); } catch (_) { ok = false; }
  const { rows: [r] } = await store.query(`INSERT INTO history_index_runs (night, ok, seen, added, changed, total, detail)
    VALUES ((now() AT TIME ZONE 'Europe/London')::date, $1,$2,$3,$4,$5,$6) RETURNING id`,
  [ok, stats.seen, stats.added, stats.changed, total, JSON.stringify(Object.assign({ error }, stats))]);
  const alert = await watch(store, r.id);
  return Object.assign({ ok, error, total, alert }, stats);
}

/** Nothing new for three nights running means the history has stopped arriving. One open task says so. */
async function watch(store, runId) {
  const { rows } = await store.query(`SELECT night, sum(added)::int AS added FROM history_index_runs GROUP BY night ORDER BY night DESC LIMIT 3`);
  if (rows.length < 3 || rows.some((n) => n.added > 0)) return null;
  const { rows: [had] } = await store.query(`SELECT id FROM tasks WHERE source = 'history_index' AND status IN ('open','in_progress') AND archived_at IS NULL LIMIT 1`);
  if (had) return { task_id: had.id, created: false };
  const { rows: [t] } = await store.query(`INSERT INTO tasks (title, description, status, priority, owner_staff_id, created_by, source, source_ref)
    VALUES ('Ask about anything: no new history for 3 nights', 'The nightly history run added nothing three nights running. See build-logs/history-index.log and toby-history-ingest.log.', 'open', 'high', 1, 1, 'history_index', 'stalled') RETURNING id`);
  await store.query('UPDATE history_index_runs SET alert_task_id = $2 WHERE id = $1', [runId, t.id]);
  return { task_id: t.id, created: true };
}
module.exports = { run, watch, shape, chunks, uuid };
