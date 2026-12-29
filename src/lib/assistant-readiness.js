'use strict';

const ai = require('./ai-models');
const corpus = require('./employment-corpus');
const historyRag = require('./history-rag');

const SCHEMA = () => process.env.PG_SCHEMA || 'ladn';
const QDRANT_URL = process.env.HISTORY_QDRANT_URL || process.env.APPRENTICE_QDRANT_URL || 'http://qdrant-work:6333';

const TZ = 'Europe/London';
const todayYmd = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const daysAgo = iso => {
  if (!iso) return null;
  const d = new Date(String(iso).length <= 10 ? `${iso}T00:00:00Z` : iso);
  if (isNaN(d)) return null;
  return Math.floor((Date.now() - d.getTime()) / 86400000);
};
/** "3 days ago" / "32 days ahead" / "today". A rota runs into the future; absence does not. */
const ageWords = days => days == null ? '' : (days > 0 ? `${days} days ago` : days < 0 ? `${-days} days ahead` : 'today');

const line = (key, label, group, status, detail, extra) =>
  Object.assign({ key, label, group, status, detail }, extra || {});

/** status from an age in days against a warn/fail threshold. */
function freshness(days, warnAfter, failAfter) {
  if (days == null) return 'red';
  if (days < 0) return 'green';            // a rota'd future date is not stale
  if (days > failAfter) return 'red';
  if (days > warnAfter) return 'amber';
  return 'green';
}

// ── 1. The model ─────────────────────────────────────────────────────────────
async function modelLines() {
  const out = [];
  const host = ai.host();
  const want = { heavy: ai.model('heavy'), fast: ai.model('fast'), embed: corpus.EMBED_MODEL };
  let tags = null, err = null;
  try {
    const r = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(6000) });
    if (r.ok) tags = (await r.json()).models || [];
    else err = `HTTP ${r.status}`;
  } catch (e) { err = e.message; }

  if (!tags) {
    out.push(line('ollama', 'Local model host (Ascent)', 'Model', 'red',
      `Cannot reach Ollama at ${host} — ${err}. The assistant cannot answer at all.`,
      { value: host, fix: 'Check the Ascent is up and Tailscale is connected: curl ' + host + '/api/tags' }));
    return out;
  }
  const names = tags.map(m => m.name);
  out.push(line('ollama', 'Local model host (Ascent)', 'Model', 'green',
    `Reachable, ${names.length} models installed. Nothing leaves the premises.`,
    { value: host }));

  const have = n => names.includes(n) || names.includes(`${n}:latest`) || names.some(x => x.split(':')[0] === n.split(':')[0] && x === n);
  for (const [role, name] of Object.entries(want)) {
    const ok = have(name);
    out.push(line(`model_${role}`, role === 'embed' ? 'Embedding model' : `Chat model (${role})`, 'Model',
      ok ? 'green' : 'red',
      ok ? `${name} installed.`
         : `${name} is NOT installed on ${host}. `
           + (role === 'embed'
               ? 'Every RAG collection was built with it, so retrieval will fail outright.'
               : 'Chat will fail with an Ollama 404.'),
      { value: name, fix: ok ? null : `ssh owner@your-ollama-host 'ollama pull ${name}'` }));
  }
  return out;
}

// ── 2. The vector collections ────────────────────────────────────────────────
async function collectionInfo(name) {
  try {
    const r = await fetch(`${QDRANT_URL}/collections/${name}`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return { exists: false, status: r.status };
    const j = await r.json();
    const p = j.result || {};
    return {
      exists: true, points: p.points_count || 0, state: p.status || null,
      dims: p.config && p.config.params && p.config.params.vectors ? p.config.params.vectors.size : null,
    };
  } catch (e) { return { exists: false, error: e.message }; }
}

async function qdrantLines(db) {
  const out = [];
  let reachable = false, listed = [];
  try {
    const r = await fetch(`${QDRANT_URL}/collections`, { signal: AbortSignal.timeout(6000) });
    if (r.ok) { reachable = true; listed = ((await r.json()).result.collections || []).map(c => c.name); }
  } catch { /* red below */ }
  if (!reachable) {
    out.push(line('qdrant', 'Vector store (qdrant)', 'Retrieval', 'red',
      `Cannot reach qdrant at ${QDRANT_URL}. Every RAG answer degrades to what the model already knows.`,
      { value: QDRANT_URL,
        fix: 'qdrant-work is on its own docker network. Join the container to it: '
           + 'docker network connect qdrant-work_default wren-ladn-dev' }));
    return out;
  }
  out.push(line('qdrant', 'Vector store (qdrant)', 'Retrieval', 'green',
    `Reachable, ${listed.length} collections.`, { value: QDRANT_URL }));

  // Freshness markers live in Postgres, because qdrant records no "last updated".
  const freshQ = async (sql) => {
    try { const { rows } = await db.query(sql); return rows[0] || null; } catch { return null; }
  };
  const histFresh = await freshQ(`SELECT COUNT(*)::int n, max(updated_at)::text last FROM ${SCHEMA()}.wren_history_corpus`);
  const brainFresh = await freshQ(`SELECT COUNT(*)::int n FROM ${SCHEMA()}.brain_ingested`);

  const COLLS = [
    { name: historyRag.COLLECTION, label: 'Operational history RAG', min: 20,
      freshness: histFresh && histFresh.last ? histFresh.last : null,
      note: histFresh ? `${histFresh.n} corpus documents in wren_history_corpus` : null,
      fix: 'node scripts/history-rag-ingest.js' },
    { name: 'wren_brain_v1', label: 'Knowledge base (documents + Drive)', min: 500,
      freshness: null, note: brainFresh ? `${brainFresh.n} items recorded in brain_ingested` : null,
      fix: 'node scripts/wren-brain-ingest.js' },
    { name: corpus.COLLECTION, label: 'Handbook, policies and the ACAS Code', min: 50,
      freshness: null, note: 'the corpus a disciplinary answer is grounded in',
      fix: 'node scripts/b547-index-employment-corpus.js' },
    { name: 'assistant-uploads', label: 'Documents you upload to the chat', min: 0,
      freshness: null, note: 'filled as you drag files in; empty is normal', fix: null },
  ];
  for (const c of COLLS) {
    const info = await collectionInfo(c.name);
    if (!info.exists) {
      out.push(line(`coll_${c.name}`, c.label, 'Retrieval', c.min > 0 ? 'red' : 'amber',
        `Collection "${c.name}" does not exist.${c.min > 0 ? ' The assistant has nothing to retrieve from it.' : ''}`,
        { value: c.name, fix: c.fix }));
      continue;
    }
    const dimOk = info.dims === corpus.EMBED_DIMS;
    let status = 'green';
    if (info.points < c.min) status = 'red';
    else if (!dimOk || info.state !== 'green') status = 'amber';
    const ageDays = daysAgo(c.freshness);
    if (status === 'green' && ageDays != null && ageDays > 60) status = 'amber';
    out.push(line(`coll_${c.name}`, c.label, 'Retrieval', status,
      `${info.points.toLocaleString('en-GB')} points, ${info.dims}-d, qdrant status ${info.state}.`
      + (dimOk ? '' : ` DIMENSION MISMATCH — expected ${corpus.EMBED_DIMS}-d; retrieval from this collection returns noise.`)
      // Sentence case: these are appended after a full stop, and a lower-case start read
      // like a run-on in the panel.
      + (c.note ? ` ${c.note.charAt(0).toUpperCase()}${c.note.slice(1)}.` : '')
      + (c.freshness ? ` Source last updated ${String(c.freshness).slice(0, 10)}${ageDays != null ? ` (${ageWords(ageDays)})` : ''}.` : '')
      + (c.freshness ? '' : ' Qdrant records no last-updated time, so freshness cannot be proved from the collection itself.'),
      { value: info.points, fix: status === 'green' ? null : c.fix }));
  }
  return out;
}

// ── 3. The context sources the dossier reads ─────────────────────────────────
async function sourceLines(db) {
  const out = [];
  const q = async (sql, params) => {
    try { const { rows } = await db.query(sql, params || []); return rows[0] || null; } catch (e) { return { _err: e.message }; }
  };
  const push = (key, label, row, { countKey = 'n', dateKey = 'last', warn, fail, fix, what, min = 1 }) => {
    if (!row) { out.push(line(key, label, 'Context', 'red', 'Could not be read.', { fix })); return; }
    if (row._err) { out.push(line(key, label, 'Context', 'red', `Query failed: ${row._err}`, { fix })); return; }
    const n = Number(row[countKey] || 0);
    const last = row[dateKey] ? String(row[dateKey]).slice(0, 10) : null;
    const age = daysAgo(last);
    let status = n < min ? 'red' : (warn == null ? 'green' : freshness(age, warn, fail));
    out.push(line(key, label, 'Context', status,
      n < min ? `No rows at all. ${what || ''}`.trim()
        : `${n.toLocaleString('en-GB')} rows`
          + (last ? `, most recent ${last}${age != null ? ` (${ageWords(age)})` : ''}` : ', no date column to age it by')
          + '.' + (what ? ` ${what}` : ''),
      { value: n, last, fix: status === 'green' ? null : fix }));
  };

  push('src_absence', 'Absence records (BrightHR + Wren)', await q(
    `SELECT (SELECT COUNT(*) FROM ${SCHEMA()}.hr_absences) + (SELECT COUNT(*) FROM ${SCHEMA()}.absence_requests) AS n,
            GREATEST(COALESCE((SELECT max(created_at) FROM ${SCHEMA()}.hr_absences), '-infinity'::timestamptz),
                     COALESCE((SELECT max(created_at) FROM ${SCHEMA()}.absence_requests), '-infinity'::timestamptz))::text AS last`),
    { warn: 45, fail: 120, what: 'Drives the absence timeline and the Bradford score.',
      fix: 'node scripts/brighthr-sync.js (nightly cron) — or check the BrightHR API credentials' });

  push('src_brighthr', 'BrightHR import', await q(
    `SELECT COUNT(*) AS n, max(created_at)::text AS last FROM ${SCHEMA()}.hr_absences
      WHERE source ILIKE '%bright%' OR external_ref LIKE 'bhr-%'`),
    { warn: 45, fail: 120, min: 0,
      what: 'BrightHR is the historical absence store; Wren\'s own absence_requests is authoritative for anything since.',
      fix: 'node scripts/brighthr-sync.js' });

  push('src_clock', 'Clock events (door fobs)', await q(
    `SELECT COUNT(*) AS n, max(event_time)::text AS last FROM ${SCHEMA()}.staff_clock_events`),
    { warn: 7, fail: 30, what: 'Lateness and early departures are measured from these against the rota.',
      fix: 'Check the door intercom webhook: POST /api/clockin/dahua-webhook' });

  push('src_rota', 'Rota shifts', await q(
    `SELECT COUNT(*) AS n, max(shift_date)::text AS last FROM ${SCHEMA()}.rota_shifts`),
    { what: 'Without a rota\'d start time a clock-in cannot be called late.', fix: 'Build the rota in Roost → Rota' });

  push('src_supervisions', 'Supervisions', await q(
    `SELECT COUNT(*) AS n, max(COALESCE(conducted_date::date, scheduled_date::date))::text AS last
       FROM ${SCHEMA()}.supervisions`),
    { warn: 120, fail: 400,
      what: 'The evidence that a concern was raised and support offered before it became formal. A capability case without this is weak.',
      fix: 'Roost → Staff → Supervisions' });

  push('src_incidents', 'Accident and incident records', await q(
    `SELECT COUNT(*) AS n, max(incident_date)::text AS last FROM ${SCHEMA()}.incidents`),
    { warn: 60, fail: 365, what: 'Used to show which records a member of staff is named on.', fix: 'EY → Accidents' });

  push('src_cpd', 'Training and CPD records', await q(
    `SELECT COUNT(*) AS n, max(COALESCE(completion_date, created_at::date))::text AS last FROM ${SCHEMA()}.cpd_records`),
    { warn: 180, fail: 540, what: 'Both halves of a capability case: what they were given, and what they never were.',
      fix: 'Roost → Staff → Training' });

  push('src_cases', 'Disciplinary cases', await q(
    `SELECT COUNT(*) AS n, max(opened_on)::text AS last FROM ${SCHEMA()}.disciplinary_cases`),
    { min: 0, what: 'b318\'s case store — Wren adds no second one. Empty is normal and good.', fix: null });

  push('src_rules', 'Employment rules catalogue', await q(
    `SELECT COUNT(*) AS n, max(updated_at)::text AS last FROM ${SCHEMA()}.employment_rules WHERE is_active IS NOT false`),
    { what: 'Handbook first, law second, flag third. discipline.acas_order is the rule that blocks an outcome recorded too early.',
      fix: 'psql < migrations/2026-09-11-b318-employment-rules.sql' });

  // The handbook: the contractual document, and whether what is INDEXED is what is LIVE.
  // length() and max() in one SELECT with no GROUP BY is an ERROR, not a row — and the
  // first version of this check reported "no handbook" for a handbook that is 71 KB and
  // sitting right there. One bare row, and an error is reported as an error.
  const hb = await q(
    `SELECT length(body_html) AS n, updated_at::text AS last
       FROM ${SCHEMA()}.starter_pack_documents WHERE slug = 'employee-handbook' LIMIT 1`);
  if (hb && hb._err) {
    out.push(line('src_handbook', 'Employee handbook', 'Context', 'red',
      `Could not read starter_pack_documents: ${hb._err}`,
      { fix: 'Check the ladn.starter_pack_documents table exists in this database.' }));
  } else if (!hb || !Number(hb.n)) {
    out.push(line('src_handbook', 'Employee handbook', 'Context', 'red',
      'No employee-handbook document — the contractual source a disciplinary answer must come from first is missing.',
      { fix: 'Roost → Documents → Starter pack, or psql < migrations/2026-09-08-b288-starter-pack.sql' }));
  } else {
    const idx = await collectionInfo(corpus.COLLECTION);
    const indexedHandbook = idx.exists ? await (async () => {
      try {
        const r = await fetch(`${QDRANT_URL}/collections/${corpus.COLLECTION}/points/count`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filter: { must: [{ key: 'kind', match: { value: 'handbook' } }] }, exact: true }),
          signal: AbortSignal.timeout(6000),
        });
        return r.ok ? (await r.json()).result.count : null;
      } catch { return null; }
    })() : null;
    out.push(line('src_handbook', 'Employee handbook', 'Context',
      indexedHandbook ? 'green' : 'red',
      `${Math.round(Number(hb.n) / 1024)} KB of handbook on file, last changed ${hb.last ? String(hb.last).slice(0, 10) : 'unknown'}. `
      + (indexedHandbook
          ? `${indexedHandbook} sections indexed and retrievable.`
          : 'NOT INDEXED — the assistant cannot quote the handbook, so it will answer a disciplinary question from general law instead of from LADN\'s own contractual document.'),
      { value: indexedHandbook || 0, fix: indexedHandbook ? null : 'node scripts/b547-index-employment-corpus.js' }));
  }

  return out;
}

// ── 4. Memory and access control ─────────────────────────────────────────────
async function memoryLines(db) {
  const out = [];
  const q = async (sql) => { try { const { rows } = await db.query(sql); return rows[0]; } catch (e) { return { _err: e.message }; } };

  const conv = await q(`SELECT COUNT(*)::int n, COUNT(DISTINCT staff_id)::int managers, max(last_at)::text last
                          FROM ${SCHEMA()}.assistant_conversations`);
  if (!conv || conv._err) {
    out.push(line('memory_conversations', 'Conversation memory', 'Memory', 'red',
      `ladn.assistant_conversations is missing (${conv ? conv._err : 'unknown'}) — every chat is forgotten when you close the tab.`,
      { fix: 'psql < migrations/2026-11-02-b547-casework.sql' }));
  } else {
    const turns = await q(`SELECT COUNT(*)::int n FROM ${SCHEMA()}.assistant_conversation_turns`);
    out.push(line('memory_conversations', 'Conversation memory', 'Memory', 'green',
      `ON. ${conv.n} saved conversation(s), ${turns && turns.n != null ? turns.n : '?'} turns, `
      + `across ${conv.managers} manager(s)${conv.last ? `; most recent ${String(conv.last).slice(0, 10)}` : ''}. `
      + 'Searchable, and a case conversation can be picked up where it was left.',
      { value: conv.n }));
  }

  const pins = await q(`SELECT COUNT(*)::int n FROM ${SCHEMA()}.casework_pins`);
  out.push(line('memory_pins', 'Pinned facts per case', 'Memory', pins && !pins._err ? 'green' : 'red',
    pins && !pins._err
      ? `${pins.n} pinned fact(s). Pins go in front of the model on every turn of that case, marked as asserted rather than evidenced.`
      : 'ladn.casework_pins is missing.',
    { fix: pins && !pins._err ? null : 'psql < migrations/2026-11-02-b547-casework.sql' }));

  const letters = await q(`SELECT COUNT(*)::int n, COUNT(*) FILTER (WHERE status='draft')::int drafts FROM ${SCHEMA()}.casework_letters`);
  out.push(line('memory_letters', 'Letter drafts stored against the case', 'Memory',
    letters && !letters._err ? 'green' : 'red',
    letters && !letters._err
      ? `${letters.n} letter(s) saved, ${letters.drafts} still draft. Every one carries the evidence it was built from and the flags as they stood.`
      : 'ladn.casework_letters is missing.',
    { fix: letters && !letters._err ? null : 'psql < migrations/2026-11-02-b547-casework.sql' }));

  const log = await q(`SELECT COUNT(*)::int n, max(at)::text last FROM ${SCHEMA()}.casework_access_log`);
  out.push(line('memory_access_log', 'Casework access log', 'Memory',
    log && !log._err ? 'green' : 'red',
    log && !log._err
      ? `${log.n} access record(s)${log.last ? `, most recent ${String(log.last).slice(0, 16).replace('T', ' ')}` : ''}. `
        + 'Logged against the person the record is ABOUT, which is what answers "who has read my file".'
      : 'ladn.casework_access_log is missing — dossier views would not be recorded.',
    { fix: log && !log._err ? null : 'psql < migrations/2026-11-02-b547-casework.sql' }));

  const cap = await q(
    `SELECT (SELECT COUNT(*) FROM ${SCHEMA()}.capabilities WHERE key='casework.manage')::int AS cap,
            (SELECT COUNT(*) FROM ${SCHEMA()}.role_capabilities rc
               JOIN ${SCHEMA()}.capabilities c ON c.id=rc.capability_id
              WHERE c.key='casework.manage' AND rc.level IS NOT NULL AND rc.level<>'')::int AS grants`);
  out.push(line('access_capability', 'Who can open a dossier', 'Memory',
    cap && !cap._err && cap.cap ? 'green' : 'red',
    cap && !cap._err && cap.cap
      ? `casework.manage exists, granted to ${cap.grants} role(s). It is in MATRIX_REQUIRED_CAPS, so revoking it on the `
        + 'Permissions screen actually takes the dossier away rather than being decorative.'
      : 'The casework.manage capability is not in the matrix — the routes would fall back to a plain role check.',
    { fix: cap && cap.cap ? null : 'psql < migrations/2026-11-02-b547-casework.sql' }));

  return out;
}

// ═════════════════════════════════════════════════════════════════════════════
async function readiness(db) {
  const groups = await Promise.all([
    modelLines().catch(e => [line('ollama', 'Local model host', 'Model', 'red', `Check failed: ${e.message}`)]),
    qdrantLines(db).catch(e => [line('qdrant', 'Vector store', 'Retrieval', 'red', `Check failed: ${e.message}`)]),
    sourceLines(db).catch(e => [line('sources', 'Context sources', 'Context', 'red', `Check failed: ${e.message}`)]),
    memoryLines(db).catch(e => [line('memory', 'Memory', 'Memory', 'red', `Check failed: ${e.message}`)]),
  ]);
  const lines = groups.flat();
  const counts = { green: 0, amber: 0, red: 0 };
  for (const l of lines) counts[l.status] = (counts[l.status] || 0) + 1;
  return {
    as_of: new Date().toISOString(),
    today: todayYmd(),
    overall: counts.red ? 'red' : (counts.amber ? 'amber' : 'green'),
    counts,
    headline: counts.red
      ? `${counts.red} thing${counts.red === 1 ? '' : 's'} will make casework answers worse. Each red line says how to fix it.`
      : counts.amber
        ? `Everything works; ${counts.amber} line${counts.amber === 1 ? ' is' : 's are'} stale or unverifiable. Safe to use, read the ambers.`
        : 'Ready. Model, retrieval, context and memory all checked.',
    lines,
  };
}

module.exports = { readiness, collectionInfo, daysAgo };
