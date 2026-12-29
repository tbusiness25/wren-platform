'use strict';
const crypto = require('crypto');
const W = require('./watchers');
const S = require('../signoff');      // London dates and the settings helpers (b666)

const SUPPRESS_DAYS = 60;
const OPEN = ['new', 'seen', 'acting'];
const RUN_AFTER = '05:30';            // nightly, after the imports and the supplier directory
const DIGEST_DOW = 5, DIGEST_AFTER = '15:00';
const TOKEN_FIELDS = ['reason', 'place', 'what'];
const DSL_KINDS = W.DSL_KINDS;
const isDslKind = (kind) => DSL_KINDS.includes(kind);

const hashOf = (why) => crypto.createHash('sha1').update(JSON.stringify(why || {})).digest('hex').slice(0, 16);
const isEnabled = (db) => S.isOn(db, 'pattern_watch_enabled');
function londonHm(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(now || new Date()).map(x => [x.type, x.value]));
  return `${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
}

// ── the run ─────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Run the watchers and bring the store into line. opts: { today, now, only, trigger, savepoints, dryRun }.
 * Returns counts: { found, created, updated, reopened, resolved, held } and the failed watchers.
 */
async function run(db, opts = {}) {
  const t0 = Date.now();
  const now = opts.now || new Date();
  const res = await W.runAll(db, { today: opts.today, now, only: opts.only, savepoints: opts.savepoints, strict: opts.strict });
  const today = res.today;
  const ranKinds = W.WATCHERS.filter(w => res.ran.includes(w.name)).flatMap(w => w.kinds);
  // the figures anybody can read leave the safeguarding kinds out; `dsl_new` goes back to the caller and is not stored
  const open = res.findings.filter(f => !isDslKind(f.kind));
  const counts = { found: open.length, created: 0, updated: 0, reopened: 0, resolved: 0, held: 0, by_category: {} };
  for (const f of open) counts.by_category[f.category] = (counts.by_category[f.category] || 0) + 1;
  let dslNew = 0;
  const bump = (kind, key) => { if (!isDslKind(kind)) counts[key]++; else if (key === 'created' || key === 'reopened') dslNew++; };
  if (opts.dryRun) return { today, counts, failed: res.failed, findings: res.findings, ran: res.ran };

  const { rows: existing } = await db.query('SELECT * FROM pattern_findings WHERE kind = ANY($1::text[])', [ranKinds]);
  const byKey = new Map(existing.map(r => [r.kind + '|' + r.subject_key, r]));
  const seen = new Set();

  for (const f of res.findings) {
    const key = f.kind + '|' + f.subject_key;
    if (seen.has(key)) continue;
    seen.add(key);
    const ex = byKey.get(key);
    const h = hashOf({ ...(f.why || {}), dates: undefined });          // the dates move on each night; the sentence only changes when the numbers do
    const base = [f.category, f.subject_type, f.subject_id, JSON.stringify(f.ids || {}), JSON.stringify(f.why || {}), h, f.severity, f.worse_by || 1, now];
    if (!ex) {
      await db.query(
        `INSERT INTO pattern_findings (kind, subject_key, category, subject_type, subject_id, ids, why, why_hash, severity, worse_by, status, status_at, first_seen, last_seen)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,'new',$11,$11,$11)`, [f.kind, f.subject_key, ...base]);
      bump(f.kind, 'created');
      continue;
    }
    // the numbers are refreshed whatever the status; wording written for other numbers is dropped
    const refresh = `category=$2, subject_type=$3, subject_id=$4, ids=$5::jsonb, why=$6::jsonb, why_hash=$7, severity=$8, worse_by=$9, last_seen=$10, updated_at=$10,
                     wording = CASE WHEN wording_hash IS DISTINCT FROM $7 THEN NULL ELSE wording END`;
    if (OPEN.includes(ex.status)) {
      await db.query(`UPDATE pattern_findings SET ${refresh} WHERE id=$1`, [ex.id, ...base]);
      bump(f.kind, 'updated');
    } else if (ex.status === 'dismissed') {
      const worse = ex.worse_at != null && Number(f.severity) >= Number(ex.worse_at);
      const until = ex.suppressed_until ? W.ymdOf(ex.suppressed_until) : null;
      const over = !until || today >= until;
      if (worse || over) {
        await db.query(`UPDATE pattern_findings SET ${refresh}, status='new', status_at=$10, status_by=NULL, reopened_at=$10, reopened_reason=$11,
                               occurrences = occurrences + 1 WHERE id=$1`, [ex.id, ...base, worse ? 'worse' : 'sixty_days']);
        bump(f.kind, 'reopened');
      } else {
        await db.query(`UPDATE pattern_findings SET ${refresh} WHERE id=$1`, [ex.id, ...base]);
        bump(f.kind, 'held');
      }
    } else {                                                            // resolved, and now it is back
      await db.query(`UPDATE pattern_findings SET ${refresh}, status='new', status_at=$10, status_by=NULL, resolved_at=NULL, reopened_at=$10,
                             reopened_reason='came_back', first_seen=$10, occurrences = occurrences + 1, task_id=NULL WHERE id=$1`, [ex.id, ...base]);
      bump(f.kind, 'reopened');
    }
  }
  // what the watchers that ran no longer find
  for (const ex of existing) {
    if (seen.has(ex.kind + '|' + ex.subject_key) || !OPEN.includes(ex.status)) continue;
    await db.query(`UPDATE pattern_findings SET status='resolved', status_at=$2, resolved_at=$2, updated_at=$2 WHERE id=$1`, [ex.id, now]);
    bump(ex.kind, 'resolved');
  }
  await db.query(`INSERT INTO pattern_watch_runs (kind, ran_on, ran_at, trigger, counts, failed, duration_ms) VALUES ('run',$1,$2,$3,$4::jsonb,$5::jsonb,$6)`,
    [today, now, opts.trigger || 'manual', JSON.stringify(counts), JSON.stringify(res.failed), Date.now() - t0]);
  return { today, counts, failed: res.failed, ran: res.ran, dsl_new: dslNew };
}

// ── status ──────────────────────────────────────────────────────────────────────────────────────────────────────
const err = (status, message) => Object.assign(new Error(message), { status });
async function getFinding(db, id) {
  const { rows } = await db.query('SELECT * FROM pattern_findings WHERE id=$1', [id]);
  if (!rows.length) throw err(404, 'That finding is not there.');
  return rows[0];
}
async function setStatus(db, id, status, staffId, opts = {}) {
  if (!OPEN.includes(status)) throw err(400, 'Status must be new, seen or acting.');
  const f = await getFinding(db, id);
  if (f.status === 'resolved') throw err(409, 'This one has already gone away by itself.');
  const now = opts.now || new Date();
  const { rows } = await db.query(
    `UPDATE pattern_findings SET status=$2, status_at=$3, status_by=$4, updated_at=$3,
            dismiss_reason = CASE WHEN status='dismissed' THEN NULL ELSE dismiss_reason END,
            suppressed_until = CASE WHEN status='dismissed' THEN NULL ELSE suppressed_until END,
            worse_at = CASE WHEN status='dismissed' THEN NULL ELSE worse_at END
      WHERE id=$1 RETURNING *`, [id, status, now, staffId || null]);
  return rows[0];
}
/** Dismiss with a reason. It stays away for 60 days unless its severity reaches worse_at. */
async function dismiss(db, id, reason, staffId, opts = {}) {
  const why = String(reason || '').trim();
  if (why.length < 3) throw err(400, 'Say why it is being dismissed (a few words).');
  const f = await getFinding(db, id);
  if (f.status === 'resolved') throw err(409, 'This one has already gone away by itself.');
  const now = opts.now || new Date();
  const today = opts.today || S.londonYmd(now);
  const { rows } = await db.query(
    `UPDATE pattern_findings SET status='dismissed', status_at=$2, status_by=$3, dismiss_reason=$4, dismissed_at=$2, dismissed_severity=severity,
            worse_at = severity + GREATEST(worse_by, 0.0001), suppressed_until=$5::date, updated_at=$2
      WHERE id=$1 RETURNING *`, [id, now, staffId || null, why.slice(0, 500), W.addDays(today, SUPPRESS_DAYS)]);
  return rows[0];
}

// ── reading: names are put in here, for the viewer, and nowhere else ────────────────────────────────────────────
async function namesFor(db, findings) {
  const want = { staff: new Set(), child: new Set(), room: new Set(), supplier: new Set() };
  for (const f of findings) {
    const t = f.subject_type === 'family' ? 'child' : f.subject_type;
    if (want[t] && f.subject_id != null) want[t].add(Number(f.subject_id));
  }
  const out = { staff: new Map(), child: new Map(), room: new Map(), supplier: new Map() };
  const q = async (type, sql) => {
    if (!want[type].size) return;
    try { (await db.query(sql, [[...want[type]]])).rows.forEach(r => out[type].set(Number(r.id), r.name)); } catch (_) { /* a table this edition lacks */ }
  };
  await q('staff', `SELECT id, btrim(COALESCE(NULLIF(preferred_name, ''), first_name) || ' ' || COALESCE(last_name, '')) AS name FROM staff WHERE id = ANY($1::int[])`);
  await q('child', `SELECT id, btrim(COALESCE(NULLIF(preferred_name, ''), first_name) || ' ' || COALESCE(last_name, '')) AS name FROM children WHERE id = ANY($1::int[])`);
  await q('room', `SELECT id, COALESCE(NULLIF(display_name, ''), name) AS name FROM rooms WHERE id = ANY($1::int[])`);
  await q('supplier', `SELECT id, name FROM suppliers WHERE id = ANY($1::int[])`);
  return out;
}
const NO_NAME = { staff: 'A member of staff', child: 'A child', family: 'a child', room: 'One room', supplier: 'A supplier' };
function whoOf(f, names) {
  const t = f.subject_type === 'family' ? 'child' : f.subject_type;
  const n = names && names[t] && f.subject_id != null ? names[t].get(Number(f.subject_id)) : null;
  if (n) return n;
  if (f.subject_type === 'room' && f.subject_id == null) return 'children with no room set';
  return NO_NAME[f.subject_type] || '';
}
/** The plain sentence, with {who} and the text tokens still in it. */
function plainTemplate(f) {
  const k = W.KINDS[f.kind];
  if (!k) return '';
  const why = { ...(f.why || {}) };
  for (const t of TOKEN_FIELDS) if (typeof why[t] === 'string' && why[t]) why[t] = `{${t}}`;
  return k.text(why);
}
function fill(template, f, who) {
  let s = String(template || '');
  for (const t of TOKEN_FIELDS) if (f.why && typeof f.why[t] === 'string') s = s.split(`{${t}}`).join(f.why[t]);
  s = s.split('{who}').join(who);
  return s.charAt(0).toUpperCase() + s.slice(1);
}
/** A finding as the page shows it. `names` null = no names at all (the digest, a log line). */
/** The days a finding rests on, so anybody can open the record and check. Without a list of days: the time that was looked at. */
function restsOn(w) {
  const d = [...new Set(((w && w.dates) || []).filter(x => /^\d{4}-\d\d-\d\d$/.test(x)))].sort();
  if (d.length) {
    const show = d.slice(-12), say = (x, i) => { const next = show[i + 1]; return next && next.slice(0, 7) === x.slice(0, 7) ? String(Number(x.slice(8))) : new Date(x + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }); };
    const l = show.map(say);
    return (d.length > show.length ? `the latest ${show.length} of ${d.length}: ` : '') + (l.length > 1 ? l.slice(0, -1).join(', ') + ' and ' + l[l.length - 1] : l[0]);
  }
  if (w && w.weeks) return w.weeks === 52 ? 'the last 12 months' : `the last ${w.weeks} weeks`;
  return null;
}
function present(f, names) {
  const k = W.KINDS[f.kind] || { title: f.kind, action: '', link: () => null };
  const rule = W.RULES[f.kind] || {};
  const who = whoOf(f, names);
  return {
    id: f.id, kind: f.kind, category: f.category, title: k.title, subject_type: f.subject_type, subject_id: f.subject_id,
    who, text: fill(f.wording || plainTemplate(f), f, who), plain: fill(plainTemplate(f), f, who), worded_by_model: !!f.wording,
    action: k.action, link: k.link(f), because: rule.because || null, line: rule.line || null, innocent: rule.innocent || [], ask: rule.ask || null, rests_on: restsOn(f.why), safeguarding: isDslKind(f.kind), ids: f.ids, why: f.why, severity: Number(f.severity),
    status: f.status, first_seen: f.first_seen, last_seen: f.last_seen, status_at: f.status_at,
    dismiss_reason: f.dismiss_reason, suppressed_until: f.suppressed_until ? W.ymdOf(f.suppressed_until) : null,
    reopened_reason: f.reopened_reason, task_id: f.task_id, occurrences: f.occurrences,
  };
}
/**
 * List findings. scope: { all: true } for a manager, or { key_person_id } for anyone else — who then sees only
 * findings about their own key children, and nothing about staff, money, premises or operations.
 * scope.dsl adds the safeguarding kinds, for every child. Without it they are left out, for a manager too.
 */
async function list(db, opts = {}) {
  const statuses = opts.statuses && opts.statuses.length ? opts.statuses : OPEN;
  const params = [statuses];
  let where = 'f.status = ANY($1::text[])';
  if (opts.category) { params.push(opts.category); where += ` AND f.category = $${params.length}`; }
  const scope = opts.scope || {};
  const dsl = `f.kind = ANY($${params.length + 1}::text[])`;
  if (scope.all) { if (!scope.dsl) { params.push(DSL_KINDS); where += ` AND NOT ${dsl}`; } } else {
    params.push(DSL_KINDS);
    params.push(Number(scope.key_person_id) || 0);
    where += ` AND (${scope.dsl ? `${dsl} OR ` : ''}(NOT ${dsl} AND f.category = 'children' AND f.subject_type = 'child'
               AND EXISTS (SELECT 1 FROM children c WHERE c.id = f.subject_id AND c.key_person_id = $${params.length})))`;
  }
  const { rows } = await db.query(
    `SELECT f.* FROM pattern_findings f WHERE ${where}
      ORDER BY CASE f.status WHEN 'new' THEN 0 WHEN 'acting' THEN 1 WHEN 'seen' THEN 2 WHEN 'dismissed' THEN 3 ELSE 4 END,
               f.category, f.first_seen DESC, f.id DESC LIMIT 500`, params);
  const names = await namesFor(db, rows);
  return rows.map(r => present(r, names));
}
/** Open findings by category. The safeguarding kinds are counted only when asked for (opts.dsl). */
async function counts(db, opts = {}) {
  const { rows } = await db.query(
    `SELECT category, count(*) FILTER (WHERE status='new')::int AS new, count(*) FILTER (WHERE status = ANY($1::text[]))::int AS open
       FROM pattern_findings WHERE $2::boolean OR NOT (kind = ANY($3::text[])) GROUP BY 1`, [OPEN, !!opts.dsl, DSL_KINDS]);
  const out = {};
  for (const c of Object.keys(W.CATEGORIES)) out[c] = { new: 0, open: 0 };
  rows.forEach(r => { out[r.category] = { new: r.new, open: r.open }; });
  return out;
}
/** Is this person a safeguarding lead? Read fresh each time: taking the role away takes the view away. */
async function isDsl(db, staffId) {
  try {
    const { rows } = await db.query(`SELECT 1 FROM staff WHERE id = $1 AND COALESCE(is_active, true) AND NOT COALESCE(terminated, false) AND (is_dsl OR is_deputy_dsl)`, [Number(staffId) || 0]);
    return rows.length > 0;
  } catch (_) { return false; }
}
async function dslIds(db) {
  try {
    const { rows } = await db.query(`SELECT id FROM staff WHERE COALESCE(is_active, true) AND NOT COALESCE(terminated, false) AND NOT COALESCE(is_demo, false) AND (is_dsl OR is_deputy_dsl) ORDER BY id`);
    return rows.map(r => r.id);
  } catch (_) { return []; }
}
/** One bell line for each safeguarding lead when something is new. A number and nothing else; the bell only, no email or push. */
async function tellDsl(db, n) {
  if (!(n > 0)) return [];
  const ids = await dslIds(db);
  for (const id of ids) {
    await db.query(`INSERT INTO notifications (recipient_type, recipient_id, category, title, body, link, related_table)
                    VALUES ('staff', $1, 'pattern_watch', $2, 'Open Pattern watch to see who and why. Only the safeguarding leads can see this.', '/today.html#pattern-watch', 'pattern_findings')`,
      [id, `Safeguarding: ${n} ${n === 1 ? 'child' : 'children'} to look at`]);
  }
  return ids;
}
async function lastRun(db) {
  const { rows } = await db.query(`SELECT ran_on::text AS ran_on, ran_at, counts, failed FROM pattern_watch_runs WHERE kind='run' ORDER BY id DESC LIMIT 1`);
  return rows[0] || null;
}

// ── the task: one click, one ladn.tasks row, never a second for the same finding ─────────────────────────────────
const TASK_AREA = { staff: 'Staff', children: 'Children', money: 'Finance', premises: 'Premises', operations: 'Admin' };
/**
 * Make (or return) the task for a finding. The title names the subject: it is written by the manager's click, on
 * the manager's own task list, and never by the nightly run. The finding moves to "acting".
 */
async function makeTask(db, id, staffId, opts = {}) {
  const f = await getFinding(db, id);
  if (isDslKind(f.kind)) throw err(409, 'This one stays here: a task list is not the place for a safeguarding question.');
  if (f.status === 'resolved') throw err(409, 'This one has already gone away by itself.');
  if (f.task_id) {
    const { rows } = await db.query(`SELECT id, status, title FROM tasks WHERE id=$1`, [f.task_id]);
    if (rows.length && ['open', 'in_progress'].includes(rows[0].status)) return { task_id: rows[0].id, created: false, finding: f };
  }
  const p = present(f, await namesFor(db, [f]));
  const now = opts.now || new Date();
  const today = opts.today || S.londonYmd(now);
  const linked = { staff: 'staff', child: 'children', family: 'children', supplier: 'suppliers', room: 'rooms' }[f.subject_type] || 'pattern_findings';
  const { rows: [t] } = await db.query(
    `INSERT INTO tasks (title, description, status, priority, due_date, owner_staff_id, created_by, source, source_ref, category, area, tags, action_kind, linked_to, linked_id)
     VALUES ($1,$2,'open','medium',$3,$4,$4,'pattern-watch',$5,'nursery',$6,$7,'do',$8,$9) RETURNING id`,
    [`${p.title}: ${f.subject_id != null && p.who ? p.who : W.CATEGORIES[f.category].label.toLowerCase()}`.slice(0, 200),
      `${p.plain}\n\nSuggested: ${p.action}\n\nFrom Pattern watch (finding ${f.id}). Record: ${p.link || 'see Pattern watch'}`,
      W.addDays(today, 7), staffId || null, `pattern:${f.id}`, TASK_AREA[f.category] || 'Admin', ['pattern-watch', f.category],
      linked, linked === 'pattern_findings' ? f.id : f.subject_id]);
  if (staffId) await db.query(`INSERT INTO task_assignees (task_id, staff_id, via) VALUES ($1,$2,'person') ON CONFLICT DO NOTHING`, [t.id, staffId]).catch(() => {});
  const { rows: [nf] } = await db.query(
    `UPDATE pattern_findings SET task_id=$2, status='acting', status_at=$3, status_by=$4, updated_at=$3,
            dismiss_reason=NULL, suppressed_until=NULL, worse_at=NULL WHERE id=$1 RETURNING *`, [id, t.id, now, staffId || null]);
  return { task_id: t.id, created: true, finding: nf };
}

// ── the wording (local model only) ───────────────────────────────────────────────────────────────────────────────
const numbersIn = (s) => (String(s).match(/\d+(?:[.,]\d+)*/g) || []).map(x => x.replace(/,/g, ''));
/** Is the model's sentence safe to show? Every token kept, no number it was not given, one short paragraph. */
function wordingOk(candidate, template) {
  const c = String(candidate || '').trim();
  if (c.length < 20 || c.length > 420 || /\n/.test(c)) return false;
  for (const tok of ['{who}', ...TOKEN_FIELDS.map(t => `{${t}}`)]) {
    const want = template.split(tok).length - 1, got = c.split(tok).length - 1;
    if (want ? got < 1 : got > 0) return false;
  }
  if (/\{[^}]*\}/.test(c.replace(/\{(who|reason|place|what)\}/g, ''))) return false;
  const allowed = new Set(numbersIn(template));
  return numbersIn(c).every(n => allowed.has(n));
}
/**
 * Ask the LOCAL model to tidy the plain sentence of open findings that have no wording for their current numbers.
 * The prompt holds the plain sentence (tokens, not names) and nothing else about anybody. Returns counts.
 */
async function word(db, opts = {}) {
  const limit = opts.limit || 8;
  const { rows } = await db.query(
    `SELECT * FROM pattern_findings WHERE status = ANY($1::text[]) AND wording IS NULL AND wording_hash IS DISTINCT FROM why_hash AND NOT (kind = ANY($3::text[]))
      ORDER BY first_seen DESC LIMIT $2`, [OPEN, limit, DSL_KINDS]);
  const out = { tried: 0, worded: 0, rejected: 0, unavailable: 0, ids: [] };
  if (!rows.length) return out;
  let model;
  // the model's name is a setting: read it before the first sentence after a restart, or the old built-in name is asked for
  if (!opts.model) await require('../ai-models').ready(db).catch(() => {});
  try { model = opts.model || require('../sovereign-model'); } catch (e) { out.unavailable = rows.length; return out; }
  for (const f of rows) {
    const template = plainTemplate(f);
    out.tried++;
    let text = null;
    try {
      text = await model.generate({
        system: 'You tidy one sentence for a nursery manager. Plain British English, warm and direct, one or two sentences. '
          + 'Use only the facts in the sentence you are given. Keep every token in curly brackets exactly as written, for example {who}. '
          + 'Do not add names, advice, opinions or numbers. Reply with the sentence only.',
        prompt: `Sentence: ${template}\n\nRewrite it so it reads naturally. Same facts, same numbers, same tokens.`,
        temperature: 0.2, numPredict: 160, timeoutMs: opts.timeoutMs || 60000,
      });
    } catch (e) { out.unavailable++; if (opts.stopOnUnavailable !== false) break; continue; }
    const cand = String((text && text.response) || text || '').trim().replace(/^["“]|["”]$/g, '');
    if (wordingOk(cand, template)) {
      await db.query(`UPDATE pattern_findings SET wording=$2, wording_model=$3, wording_hash=why_hash WHERE id=$1`, [f.id, cand, String(model.MODEL || 'local')]);
      out.worded++; out.ids.push(f.id);
    } else {
      await db.query(`UPDATE pattern_findings SET wording=NULL, wording_hash=why_hash WHERE id=$1`, [f.id]);   // tried for these numbers: do not ask again
      out.rejected++;
    }
  }
  return out;
}

// ── the Friday digest: counts and categories, never a name ───────────────────────────────────────────────────────
function roostBase() {
  return (process.env.ROOST_PUBLIC_URL || process.env.ADMIN_PUBLIC_URL || 'https://admin.example-nursery.co.uk').replace(/\/+$/, '');
}
async function digest(db) {
  const c = await counts(db);
  const parts = [];
  let total = 0, fresh = 0;
  for (const [key, cat] of Object.entries(W.CATEGORIES)) {
    const n = c[key] ? c[key].open : 0;
    total += n; fresh += c[key] ? c[key].new : 0;
    if (n) parts.push(`${n} ${n === 1 ? cat.one : cat.many}`);
  }
  const text = total
    ? `🔎 Pattern watch: ${parts.join(', ')}${fresh && fresh < total ? ` (${fresh} new)` : ''}: open Wren.\n${roostBase()}/today.html#pattern-watch`
    : '🔎 Pattern watch: nothing to look at this week.';
  return { text, total, new: fresh, counts: c };
}
async function sendDigest(db, opts = {}) {
  const d = await digest(db);
  let delivered = 'dry_run';
  if (opts.dryRun) { /* nothing is sent */ }
  else if (typeof opts.telegram === 'function') delivered = (await opts.telegram(d.text)) || 'custom';
  else if (S.isDev()) delivered = 'dev';                               // a dev copy tells nobody anything
  else {
    try {
      const r = await require('../notifications').sendTelegramNow({ text: d.text, parse_mode: null, link: '/today.html#pattern-watch' });
      delivered = r && r.skipped ? r.skipped : (r && r.ok ? 'telegram' : 'failed');
    } catch (_) { delivered = 'failed'; }
  }
  if (!opts.dryRun) {
    await db.query(`INSERT INTO pattern_watch_runs (kind, ran_on, ran_at, trigger, counts) VALUES ('digest',$1,$2,$3,$4::jsonb)`,
      [opts.today || S.londonYmd(opts.now), opts.now || new Date(), delivered, JSON.stringify({ total: d.total, new: d.new, by_category: d.counts })]);
  }
  return { ...d, delivered };
}

// ── the beat (src/jobs/automation-runner.js, every 5 minutes) ────────────────────────────────────────────────────
async function beat(db, ctx = {}) {
  if (!(await isEnabled(db))) return { enabled: false };
  const now = ctx.now || new Date();
  const today = S.londonYmd(now), hm = londonHm(now);
  const out = { enabled: true };
  if (hm >= RUN_AFTER && (await S.getSetting(db, 'pattern_watch_ran_on', '')) !== today) {
    await S.setSetting(db, 'pattern_watch_ran_on', today);              // first, so a failing run is not retried every 5 minutes
    out.run = await run(db, { now, trigger: 'nightly' });
    out.told = await tellDsl(db, out.run.dsl_new).catch(e => { console.error('[pattern-watch] telling the safeguarding leads failed:', e.message); return null; });
    out.worded = await word(db, { limit: 8, model: ctx.model }).catch(() => null);
  }
  const dowNow = new Date(today + 'T12:00:00Z').getUTCDay();
  if (dowNow === DIGEST_DOW && hm >= DIGEST_AFTER && (await S.getSetting(db, 'pattern_watch_digest_on', '')) !== today) {
    await S.setSetting(db, 'pattern_watch_digest_on', today);
    out.digest = await sendDigest(db, { now, today, telegram: ctx.telegram, dryRun: ctx.dryRun });
  }
  return out;
}

module.exports = {
  SUPPRESS_DAYS, OPEN, RUN_AFTER, DIGEST_AFTER, isEnabled, run, setStatus, dismiss, getFinding, list, counts, lastRun, present, namesFor,
  plainTemplate, fill, wordingOk, word, makeTask, digest, sendDigest, beat, londonHm,
  isDsl, dslIds, tellDsl, isDslKind, DSL_KINDS, RULES: W.RULES,
  KINDS: W.KINDS, CATEGORIES: W.CATEGORIES, WATCHERS: W.WATCHERS, THRESHOLDS: W.THRESHOLDS,
  getSetting: S.getSetting, setSetting: S.setSetting, londonYmd: S.londonYmd,
};
