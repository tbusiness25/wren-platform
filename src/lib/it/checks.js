'use strict';
// Wren IT: "is everything healthy?" One list of checks, two sources.
//   app   what the running app can see for itself, made fresh when the page is opened (at most once a minute)
//   host  what only the machine can see: backups, the standby, certificates, jobs, containers. scripts/wren-it/collect.py writes them.
// A check that has not been made lately says so. It never stays green on an old answer.
// Every check: { key, area, label, status: ok|warn|bad|unknown|off, summary (plain words), detail (technical), sort, stale_after (minutes) }
const fs = require('fs');
const RANK = { bad: 0, warn: 1, unknown: 2, ok: 3, off: 4 };
const STATUSES = new Set(Object.keys(RANK));
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const mb = n => n >= 1024 ? (n / 1024).toFixed(1) + ' GB' : Math.round(n) + ' MB';

/** Save results; a change of status is remembered so the page can say what changed. */
async function save(db, source, list) {
  let changed = 0;
  for (const c of list) {
    if (!c || !/^[a-z0-9_.-]{1,60}$/.test(String(c.key)) || !STATUSES.has(c.status)) continue;
    const { rows: [was] } = await db.query('SELECT status FROM it_checks WHERE key = $1', [c.key]);
    await db.query(`INSERT INTO it_checks (key, area, label, status, summary, detail, source, stale_after, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (key) DO UPDATE SET area = EXCLUDED.area, label = EXCLUDED.label, status = EXCLUDED.status, summary = EXCLUDED.summary, detail = EXCLUDED.detail, source = EXCLUDED.source,
        stale_after = EXCLUDED.stale_after, sort = EXCLUDED.sort, checked_at = now(), changed_at = CASE WHEN it_checks.status = EXCLUDED.status THEN it_checks.changed_at ELSE now() END`,
      [c.key, String(c.area || 'system').slice(0, 30), String(c.label || c.key).slice(0, 80), c.status, String(c.summary || '').slice(0, 400), JSON.stringify(c.detail || {}).slice(0, 60000), source, num(c.stale_after) || 60, num(c.sort) || 100]);
    if (was && was.status !== c.status) { changed++; await db.query('INSERT INTO it_check_events (key, label, was, now_is, summary) VALUES ($1,$2,$3,$4,$5)', [c.key, String(c.label || c.key).slice(0, 80), was.status, c.status, String(c.summary || '').slice(0, 400)]); }
  }
  return changed;
}

/** Pure: memory from /proc text. Pressure is the share of the last minutes something had to wait for memory; it shows trouble before "free" does. */
function memoryCheck(meminfo, pressure) {
  const m = k => { const x = new RegExp('^' + k + ':\\s+(\\d+)', 'm').exec(meminfo || ''); return x ? Number(x[1]) / 1024 : null; };
  const total = m('MemTotal'), free = m('MemAvailable');
  const p = (line, k) => { const x = new RegExp('^' + line + ' .*' + k + '=([\\d.]+)', 'm').exec(pressure || ''); return x ? Number(x[1]) : null; };
  const some = p('some', 'avg300'), full = p('full', 'avg60'), someNow = p('some', 'avg60');
  if (total == null || free == null) return { key: 'memory', area: 'machine', label: 'Memory', status: 'unknown', summary: 'The memory could not be read.', sort: 30 };
  const status = free < 500 || (full != null && full >= 15) || (someNow != null && someNow >= 40) ? 'bad' : free < 1500 || (some != null && some >= 10) || (someNow != null && someNow >= 10) ? 'warn' : 'ok';
  const words = status === 'ok' ? `${mb(free)} of ${mb(total)} is free and nothing is waiting for memory.` : status === 'warn' ? `Memory is getting tight: ${mb(free)} free of ${mb(total)}.` : `The computer is short of memory (${mb(free)} free of ${mb(total)}), so Wren may be slow. Stop anything heavy that is running.`;
  return { key: 'memory', area: 'machine', label: 'Memory', status, summary: words, sort: 30, stale_after: 10, detail: { free_mb: Math.round(free), total_mb: Math.round(total), waiting_last_minute_percent: someNow, waiting_last_five_minutes_percent: some, everything_stopped_last_minute_percent: full } };
}
const read = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
async function getJson(url, ms = 3500) { const r = await fetch(url, { signal: AbortSignal.timeout(ms) }); if (!r.ok) throw new Error('answered ' + r.status); return r.json(); }

async function appChecks(db) {
  const out = [];
  const add = (key, area, label, sort, fn, stale_after = 15) => fn().then(r => out.push({ key, area, label, sort, stale_after, ...r }), e => out.push({ key, area, label, sort, stale_after, status: e.code === '42P01' ? 'off' : 'unknown', summary: e.code === '42P01' ? 'Not used here.' : 'This could not be checked just now.', detail: { error: String(e.message).slice(0, 160) } }));
  out.push(memoryCheck(read('/proc/meminfo'), read('/proc/pressure/memory')));
  await Promise.all([
    add('database', 'data', 'Database', 10, async () => {
      const t = Date.now(); const { rows: [r] } = await db.query(`SELECT pg_database_size(current_database())::bigint AS size, (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS conns, current_setting('max_connections')::int AS max, split_part(version(), ' ', 2) AS version`);
      const ms = Date.now() - t, slow = ms > 1000, full = r.conns / r.max > 0.8;
      return { status: slow || full ? 'warn' : 'ok', summary: slow ? `The database is answering slowly (${ms} ms).` : full ? `The database is nearly out of connections (${r.conns} of ${r.max}).` : 'The database is answering quickly.', detail: { answered_in_ms: ms, size_gb: +(Number(r.size) / 1e9).toFixed(2), connections: r.conns, connections_allowed: r.max, version: r.version } };
    }),
    add('sign_ins', 'access', 'Sign-ins', 50, async () => {
      const { rows: [r] } = await db.query(`SELECT count(*) FILTER (WHERE action = 'login' AND meta->>'success' = 'false')::int AS failed, count(*) FILTER (WHERE action = 'login' AND meta->>'success' = 'true')::int AS ok, count(DISTINCT ip) FILTER (WHERE action = 'login' AND meta->>'success' = 'false')::int AS places FROM audit_log WHERE action = 'login' AND occurred_at > now() - interval '24 hours'`);
      return { status: r.failed >= 50 ? 'bad' : r.failed >= 20 ? 'warn' : 'ok', summary: `${r.ok} sign-in${r.ok === 1 ? '' : 's'} and ${r.failed} failed attempt${r.failed === 1 ? '' : 's'} in the last day.`, detail: { failed_from_different_addresses: r.places } };
    }),
    add('ai_box', 'ai', 'AI box', 60, async () => {
      const host = String(process.env.OLLAMA_HOST || process.env.OLLAMA_URL || '').replace(/\/+$/, ''); if (!host) return { status: 'off', summary: 'No local AI box is set up.' };
      try {
        const t = Date.now(); const [v, ps] = await Promise.all([getJson(host + '/api/version'), getJson(host + '/api/ps')]);
        const models = (ps.models || []).map(m => ({ name: m.name, memory_gb: +((m.size_vram || m.size || 0) / 1e9).toFixed(1), context: m.context_length || null }));
        return { status: 'ok', summary: models.length ? `The AI box is answering. Loaded: ${models.map(m => m.name).join(', ')}.` : 'The AI box is answering. No model is loaded, so the first question will be slow.', detail: { answered_in_ms: Date.now() - t, version: v.version, loaded: models } };
      } catch (e) { return { status: 'bad', summary: 'The AI box is not answering. The assistant, summaries and drafts won’t work until it does.', detail: { error: String(e.message).slice(0, 120) } }; }
    }),
    add('tablets', 'devices', 'Tablets', 70, async () => {
      const { rows: [r] } = await db.query(`SELECT count(*) FILTER (WHERE NOT COALESCE(revoked, false) AND locked_at IS NULL)::int AS live, count(*) FILTER (WHERE NOT COALESCE(revoked, false) AND locked_at IS NULL AND last_seen_at > now() - interval '7 days')::int AS week, count(*) FILTER (WHERE locked_at IS NOT NULL)::int AS locked FROM enrolled_devices`);
      return { status: r.live && !r.week ? 'warn' : 'ok', summary: `${r.week} of ${r.live} set-up tablets and computers used in the last week${r.locked ? `; ${r.locked} locked` : ''}.`, detail: r };
    }),
    add('phones', 'phones', 'Phones', 80, async () => {
      const { rows: [r] } = await db.query(`SELECT count(*) FILTER (WHERE retired_at IS NULL)::int AS known, count(*) FILTER (WHERE retired_at IS NULL AND sdk_registered AND last_seen_at > now() - interval '1 day')::int AS ready, count(*) FILTER (WHERE retired_at IS NULL AND is_office)::int AS office FROM phone_devices`);
      return { status: r.known && !r.ready ? 'warn' : r.known ? 'ok' : 'off', summary: r.known ? `${r.ready} phone${r.ready === 1 ? '' : 's'} ready to ring in the last day.` : 'Wren Phone is not in use.', detail: r };
    }),
    add('security_scan', 'security', 'Weekly security scan', 90, async () => {
      const { rows: [r] } = await db.query('SELECT scan_date::text AS d, internal_ran, external_ran, counts, (current_date - scan_date) AS age FROM security_scan_runs ORDER BY scan_date DESC LIMIT 1');
      if (!r) return { status: 'unknown', summary: 'No scan has run yet.' };
      const late = r.age > 8, half = !r.internal_ran || !r.external_ran;
      return { status: late || half ? 'warn' : 'ok', summary: late ? `The last scan was ${r.age} days ago. It should run every Sunday.` : half ? 'Only half of the last scan ran.' : `Ran ${r.age === 0 ? 'today' : r.age + ' day' + (r.age === 1 ? '' : 's') + ' ago'}.`, detail: { date: r.d, inside: r.internal_ran, outside: r.external_ran, counts: r.counts } };
    }),
    add('audit_seal', 'security', 'Audit seal', 95, async () => {
      const { rows: [r] } = await db.query(`SELECT max(sealed_at) AS at, extract(epoch FROM now() - max(sealed_at)) / 3600 AS h, count(*)::int AS n FROM it_audit_seals`);
      if (!r.n) return { status: 'off', summary: 'The audit log is not sealed yet. The nightly job starts it.' };
      return { status: r.h > 48 ? 'warn' : 'ok', summary: r.h > 48 ? 'The audit log has not been sealed for two days.' : 'The audit log is sealed every night.', detail: { seals: r.n, last: r.at } };
    }),
  ]);
  return out;
}

let lastRun = 0, running = null;
/** Make the app's own checks if they are older than a minute (or now, when asked). */
async function refresh(db, force = false) {
  if (running) return running;
  if (!force && Date.now() - lastRun < 60 * 1000) return;
  running = (async () => { try { await save(db, 'app', await appChecks(db)); lastRun = Date.now(); } finally { running = null; } })();
  return running;
}

/** Pure: an old answer is not an answer. */
function honest(c, now = Date.now()) {
  const age = (now - Date.parse(c.checked_at)) / 60000;
  if (c.status === 'off' || age <= c.stale_after) return { ...c, stale: false };
  return { ...c, stale: true, was: c.status, status: c.status === 'bad' ? 'bad' : 'unknown', summary: `Not checked lately. Last known: ${c.summary}` };
}
function headline(list) {
  const n = s => list.filter(c => c.status === s).length; const bad = n('bad'), warn = n('warn'), unk = n('unknown');
  if (bad) return { status: 'bad', text: bad === 1 ? 'One thing needs fixing' : `${bad} things need fixing` };
  if (warn) return { status: 'warn', text: warn === 1 ? 'Working, with one thing to look at' : `Working, with ${warn} things to look at` };
  if (unk) return { status: 'unknown', text: unk === 1 ? 'No faults found, but one check is missing' : `No faults found, but ${unk} checks are missing` };
  return { status: list.length ? 'ok' : 'unknown', text: list.length ? 'Everything is working' : 'Nothing has been checked yet' };
}
async function all(db) {
  const { rows } = await db.query(`SELECT key, area, label, status, summary, detail, source, stale_after, sort, checked_at, changed_at FROM it_checks ORDER BY sort, label`);
  const list = rows.map(r => honest({ ...r, checked_at: r.checked_at.toISOString(), changed_at: r.changed_at.toISOString() }));
  return { headline: headline(list), checks: list.sort((a, b) => RANK[a.status] - RANK[b.status] || a.sort - b.sort) };
}
const one = async (db, key) => (await all(db)).checks.find(c => c.key === key) || null;
module.exports = { save, appChecks, refresh, all, one, honest, headline, memoryCheck, RANK };
