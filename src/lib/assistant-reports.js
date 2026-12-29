'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { getPool } = require('../db/pool');
const ai = require('./ai-models');
const { assertLocalHost } = require('./sovereign-model');
const { markdownToPdf } = require('./assistant-report-pdf');

const REPORT_DIR = path.resolve(process.env.ASSISTANT_REPORT_DIR || '/app/data/assistant-reports');
const KEEP_DAYS = 90;
const MAX_ATTEMPTS = 3;
const STALE_MS = 3 * 60 * 1000;            // a running job with no heartbeat for this long has lost its worker
const WAIT_FOR_MODEL_HOURS = 6;            // a queued job gives up after waiting this long for the local model
const SCRIPTS = path.join(__dirname, '..', '..', 'scripts');
const WORKER = `${os.hostname()}:${process.pid}`;

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const today = () => new Date().toISOString().slice(0, 10);
const STAMP = () => `_Prepared ${today()} by the nursery's own AI model, run on the nursery's server (nothing left the building). Numbers come from Wren; the words are the model's and need a human read before anyone acts on them._`;

// ── the registry ─────────────────────────────────────────────────────────────
const review = () => require(path.join(SCRIPTS, 'staff-review-local.js'));
const context = () => require(path.join(SCRIPTS, 'staff-context-local.js'));
const scriptCtx = (ctx) => ({ out: ctx.dir, model: ctx.model, db: ctx.db, log: ctx.log, progress: ctx.progress, staffIds: ctx.staffIds });

const KINDS = {
  'staff-performance': {
    title: 'Staff performance review', ownerOnly: true, takes: '15 to 30 minutes', file: 'staff-performance-review',
    about: 'Each person\'s observations, quality of work, policies, training, tasks and punctuality against the team, with what to do next.',
    period: () => review().windows().performance,
    run: async (ctx) => { const r = await review().run(Object.assign(scriptCtx(ctx), { only: 'performance' })); return { markdown: fs.readFileSync(r.files.performance, 'utf8'), counts: r.counts }; },
  },
  'staff-absence': {
    title: 'Absence and sickness review', ownerOnly: true, takes: '15 to 30 minutes', file: 'staff-absence-review',
    about: 'Sickness spells, days and Bradford factor for each person against the team, patterns, return-to-work records, and a fair next step. Pregnancy-related absence is left out.',
    period: () => review().windows().absence,
    run: async (ctx) => { const r = await review().run(Object.assign(scriptCtx(ctx), { only: 'absence' })); return { markdown: fs.readFileSync(r.files.absence, 'utf8'), counts: r.counts }; },
  },
  'reality-check-owner': {
    title: 'Reality check (owner\'s copy)', ownerOnly: true, takes: '5 minutes', file: 'reality-check-owner',
    about: 'Staffing against children, pay against the market, what staff get here, five years of change, and what a by-the-book manager would have done. Names people.',
    period: () => 'Today\'s bookings and pay; sickness and numbers on roll for the last five years',
    run: async (ctx) => { const r = await context().run(Object.assign(scriptCtx(ctx), { copy: 'owner' })); return { markdown: fs.readFileSync(r.files.owner, 'utf8'), counts: r.counts }; },
  },
  'reality-check-staff': {
    title: 'How Your Nursery compares (staff copy)', ownerOnly: false, takes: '5 minutes', file: 'reality-check-staff',
    about: 'The same reality check as a one-to-two page note for the whole team. No names and no individual numbers; checked in code before it is saved.',
    period: () => 'Today\'s bookings and pay; sickness and numbers on roll for the last five years',
    run: async (ctx) => { const r = await context().run(Object.assign(scriptCtx(ctx), { copy: 'staff' })); return { markdown: fs.readFileSync(r.files.staff, 'utf8'), counts: r.counts }; },
  },
  custom: {
    title: 'Custom report', ownerOnly: false, takes: 'a few minutes', file: 'custom-report', needsQuestion: true,
    about: 'A short report on a question you ask, written from Wren\'s live counts only (children in and on roll, staff in and off, leave waiting, open tasks, bug reports, newsletter drafts). It never sees a record about a child, a parent or one member of staff.',
    period: () => 'Live counts, as of when it runs',
    run: runCustom,
  },
  // ── later kinds go here (see the header): invoice-run-summary, occupancy-waiting-list, money-owed ──
};
const KIND_KEYS = Object.keys(KINDS);

/** One guarded model call for the custom kind. The host is checked on every call; there is no fallback. */
async function localChat(model, system, prompt, maxTokens) {
  const origin = assertLocalHost(ai.host());
  const r = await fetch(`${origin}/api/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: false, think: false, options: ai.options({ temperature: 0.3, num_predict: maxTokens || 1200 }, 'long'),
      messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(600000),
  });
  if (!r.ok) throw new Error(`the local model answered HTTP ${r.status}`);
  const j = await r.json();
  return String((j.message && j.message.content) || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

const CUSTOM_SYS = 'You write short management reports for the manager of a small UK day nursery (Your Nursery, Ealing). Plain British English, short sentences. Use only the numbers you are given; never invent a number. You have counts only: no names and no record about any one child, parent or member of staff. If the numbers do not answer the request, say plainly what is missing and where in Wren the manager could look. Never name a person.';

async function runCustom(ctx) {
  const actions = require('./assistant-actions');
  const counts = {};
  for (const what of Object.keys(actions.LOOKUPS)) {
    try { counts[what] = (await actions.lookup(what, ctx.db)).rows; } catch (_) { counts[what] = 'not available'; }
  }
  ctx.log(`custom: ${Object.keys(counts).length} count lookups read, question ${String(ctx.question || '').length} characters`);
  const body = await localChat(ctx.model, CUSTOM_SYS,
    `Write a short report (300 to 500 words) in Markdown that answers this request from the manager:\n\n"${ctx.question}"\n\n` +
    'Use these sections: "## Summary" (three plain points), "## The numbers" (a small table of the counts that matter), "## What this does and does not tell you", "## Next steps" (a short numbered list). Do not add a title.\n\n' +
    `LIVE COUNTS FROM WREN (as of ${new Date().toLocaleString('en-GB', { timeZone: 'Europe/London' })}):\n${JSON.stringify(counts)}`, 1300);
  if (body.length < 80) throw new Error('the local model wrote nothing usable');
  const names = await staffNames(ctx.db);
  const hits = context().nameHits(body, names);
  if (hits) throw new Error(`the draft had ${hits} possible staff name(s) in it, so it was not saved`);
  return { markdown: `# Custom report\n\n${STAMP()} It was given counts only: no names and no individual records.\n\n**You asked:** ${ctx.question}\n\n${body}\n`, counts: { lookups: Object.keys(counts).length } };
}

async function staffNames(db) {
  const { rows } = await db.query(`SELECT COALESCE(preferred_name, first_name) || ' ' || last_name AS name FROM staff WHERE COALESCE(last_name,'') <> ''`);
  return rows.map((r) => r.name);
}

// ── who may ───────────────────────────────────────────────────────────────────
/** Staff ids who may make and open OWNER-ONLY reports: id 1 always, plus settings.assistant_report_owner_ids. */
async function ownerIds(db) {
  const ids = new Set([1]);
  try {
    const { rows } = await (db || getPool()).query(`SELECT value FROM settings WHERE key='assistant_report_owner_ids'`);
    const v = rows[0] ? JSON.parse(rows[0].value || '[]') : [];
    if (Array.isArray(v)) v.map(Number).filter((n) => Number.isInteger(n) && n > 0).forEach((n) => ids.add(n));
  } catch (_) { /* fail closed to id 1 */ }
  return ids;
}
/** May this person draft, confirm or download a report of this kind (or with this owner_only flag)? */
async function mayUse(user, ownerOnly, db) {
  db = db || getPool();
  if (!user || user.id == null) return false;
  if (!(await require('./assistant-actions').canAct(user, db))) return false;
  if (ownerOnly && !(await ownerIds(db)).has(Number(user.id))) return false;
  return true;
}
const forbidden = (msg) => Object.assign(new Error(msg), { status: 403 });

/** The kinds this person may ask for, for the "Make a report" picker. */
async function kindsFor(user, db) {
  db = db || getPool();
  const out = [];
  for (const key of KIND_KEYS) {
    const k = KINDS[key];
    if (!(await mayUse(user, k.ownerOnly, db))) continue;
    out.push({ kind: key, title: k.title, about: k.about, owner_only: !!k.ownerOnly, takes: k.takes, needs_question: !!k.needsQuestion });
  }
  return out;
}

// ── draft: what the card shows ───────────────────────────────────────────────
function normaliseKind(raw) {
  const s = String(raw || '').toLowerCase().trim().replace(/[\s_]+/g, '-');
  if (KINDS[s]) return s;
  const alias = { performance: 'staff-performance', 'staff-performance-review': 'staff-performance', absence: 'staff-absence', sickness: 'staff-absence',
    'absence-and-sickness': 'staff-absence', 'staff-absence-review': 'staff-absence', 'reality-check': 'reality-check-owner', 'reality-check-names': 'reality-check-owner',
    'reality-check-shareable': 'reality-check-staff', 'how-the-setting-compares': 'reality-check-staff', other: 'custom' };
  return alias[s] || null;
}

/** DRAFTERS.report in assistant-actions.js calls this. Throws a plain-English error the chat can show. */
async function describe(db, args, user) {
  const key = normaliseKind(args.kind);
  if (!key) throw new Error(`I can make these reports: ${KIND_KEYS.join(', ')}.`);
  const k = KINDS[key];
  if (!(await mayUse(user, k.ownerOnly, db))) {
    throw forbidden(k.ownerOnly ? 'That report names people, so only the owner can ask for it.' : 'You are not on the list of people who can make reports.');
  }
  let question = '';
  if (k.needsQuestion) {
    question = clip(args.question, 600).replace(/\s+/g, ' ');
    if (question.length < 12) throw new Error('A custom report needs the question it should answer. Say what you want to know.');
    // Counts only: it cannot be about a named person, and a name must not end up in a "no names" PDF.
    let named = false;
    try { await require('./assistant-web').guardQuery(question); } catch (e) { if (e.code === 'family_name') named = true; }
    if (!named) { try { named = context().nameHits(question, await staffNames(db)) > 0; } catch (_) { /* no check available */ } }
    if (named) throw new Error('A custom report works from counts only, so it cannot be about a named person. Ask again without the name.');
  }
  const { rows } = await db.query(`SELECT id FROM assistant_report_jobs WHERE kind=$1 AND requested_by=$2 AND status IN ('queued','running') LIMIT 1`, [key, user.id]);
  if (rows.length) throw new Error(`"${k.title}" is already being made for you. It will appear in the chat it was asked from, and under Make a report.`);
  let period = ''; try { period = k.period(); } catch (_) { period = 'Set by the report'; }
  const who = k.ownerOnly ? 'Owner only (it names people)' : 'Shareable (no names)';
  return {
    payload: { kind: key, question },
    preview: {
      heading: 'Make a report', title: k.title, report_kind: key, owner_only: !!k.ownerOnly,
      text: question ? `**You asked:** ${question}\n\n${k.about}` : k.about,
      facts: [['Report', k.title], ['Period', period], ['Who can read it', who],
        ['Written by', 'The nursery\'s own AI, on the nursery\'s server. Nothing goes to a cloud model.'], ['Takes', `About ${k.takes}`]],
      effect: `Starts the report in the background. You can close this chat: the PDF will be here, and under Make a report, when it is ready. It is kept for ${KEEP_DAYS} days, then deleted.`,
      confirm_label: 'Make the report',
    },
  };
}

/** EXECUTORS.report in assistant-actions.js calls this on Confirm. Runs the STORED payload. */
async function enqueue(db, payload, user, action) {
  const key = normaliseKind(payload.kind);
  if (!key) throw new Error('That report kind no longer exists.');
  const k = KINDS[key];
  if (!(await mayUse(user, k.ownerOnly, db))) throw forbidden('You cannot make that report.');
  const { rows: [job] } = await db.query(
    `INSERT INTO assistant_report_jobs (kind, title, owner_only, question, requested_by, chat_id, action_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [key, k.title, !!k.ownerOnly, payload.question || null, user.id, action && action.chat_id ? Number(action.chat_id) : null, action ? Number(action.id) : null]);
  setTimeout(() => { tick().catch(() => {}); }, 250).unref();
  return { job_id: Number(job.id), report_kind: key, _running: true };
}

// ── the worker ─────────────────────────────────────────────────────────────────
let working = false;
let tableMissingLogged = false;
let lastWorkerError = { msg: '', at: 0 };
const testRunners = {};                       // tests swap a kind's run() so the lifecycle can be proven without a model
let modelProbe = null;                        // tests replace the reachability probe

async function reportModel(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key='assistant_report_model'`);
    const v = rows[0] ? String(rows[0].value || '').trim() : '';
    if (v) return ai.canonical(v);
  } catch (_) { /* default */ }
  return ai.canonical(ai.model('heavy'));
}
/** Is the local box up, and is the model on it? Never substitutes another model. */
async function modelReady(model) {
  if (modelProbe) return modelProbe(model);
  try {
    const r = await fetch(`${assertLocalHost(ai.host())}/api/tags`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return false;
    return ((await r.json()).models || []).some((m) => m.name === model);
  } catch (_) { return false; }
}

const jobDir = (id) => path.join(REPORT_DIR, `job-${Number(id)}`);
function rmDir(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* gone */ } }

/** Jobs whose worker died: put back in the queue (three tries), then give up. */
async function recoverStale(db) {
  const { rows } = await db.query(
    `UPDATE assistant_report_jobs
        SET status = CASE WHEN attempts >= $2 THEN 'failed' ELSE 'queued' END,
            error = CASE WHEN attempts >= $2 THEN 'The server stopped while this report was being written, three times. Ask for it again.' ELSE NULL END,
            finished_at = CASE WHEN attempts >= $2 THEN now() ELSE NULL END,
            progress = CASE WHEN attempts >= $2 THEN NULL ELSE 'Starting again after a restart' END
      WHERE status = 'running' AND COALESCE(heartbeat_at, started_at, created_at) < now() - ($1::int * interval '1 millisecond')
      RETURNING id, status, kind, title, owner_only, chat_id, action_id, error`, [STALE_MS, MAX_ATTEMPTS]);
  for (const j of rows) {
    rmDir(jobDir(j.id));
    console.log(`[assistant-reports] job ${j.id}: worker lost, now ${j.status}`);
    if (j.status === 'failed') await announce(db, j, null);
  }
}

async function tick() {
  if (working || process.env.ASSISTANT_REPORTS_WORKER === 'off') return;
  working = true;
  try {
    const db = getPool();
    await recoverStale(db);
    for (;;) {
      const { rows: [next] } = await db.query(`SELECT id, kind, created_at FROM assistant_report_jobs WHERE status='queued' ORDER BY id LIMIT 1`);
      if (!next) break;
      const model = await reportModel(db);
      const fake = !!testRunners[next.kind];
      if (!fake && !(await modelReady(model))) {
        // Wait for our own box. Never go anywhere else. Give up after a few hours so nothing waits for ever.
        // (Not while another process is writing one: then the queue is moving and this process is simply not
        // the one with the model — the dev container beside a host worker. A queued job's heartbeat_at is the
        // last time the queue moved past it, so the six hours count from then.)
        await db.query(`UPDATE assistant_report_jobs SET progress='Waiting for the nursery''s own AI to answer' WHERE status='queued' AND NOT EXISTS (SELECT 1 FROM assistant_report_jobs r WHERE r.status='running')`);
        const { rows: old } = await db.query(
          `UPDATE assistant_report_jobs SET status='failed', finished_at=now(), progress=NULL,
                  error='The nursery''s own AI did not answer for ${WAIT_FOR_MODEL_HOURS} hours, so this was stopped. Nothing was sent anywhere else. Ask for it again.'
            WHERE status='queued' AND COALESCE(heartbeat_at, created_at) < now() - interval '${WAIT_FOR_MODEL_HOURS} hours'
              AND NOT EXISTS (SELECT 1 FROM assistant_report_jobs r WHERE r.status='running')
            RETURNING id, status, kind, title, owner_only, chat_id, action_id, error`);
        for (const j of old) await announce(db, j, null);
        break;
      }
      const { rows: [job] } = await db.query(
        `UPDATE assistant_report_jobs SET status='running', started_at=now(), heartbeat_at=now(), attempts=attempts+1, worker=$1, progress='Started', error=NULL
          WHERE id = (SELECT id FROM assistant_report_jobs WHERE status='queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
            AND NOT EXISTS (SELECT 1 FROM assistant_report_jobs WHERE status='running')
          RETURNING *`, [WORKER]);
      if (!job) break;                       // another process has one running, or took this one
      await db.query(`UPDATE assistant_report_jobs SET progress='In the queue, behind another report', heartbeat_at=now() WHERE status='queued'`).catch(() => {});
      await runJob(db, job, model);
    }
  } catch (e) {
    if (/assistant_report_jobs/.test(e.message) && /does not exist/.test(e.message)) {
      if (!tableMissingLogged) { tableMissingLogged = true; console.error('[assistant-reports] table missing — apply migrations/2026-11-26-b657-assistant-reports.sql'); }
    } else if (lastWorkerError.msg !== e.message || Date.now() - lastWorkerError.at > 3600000) {
      // Once an hour per message: a read-only standby database would otherwise log this every minute.
      lastWorkerError = { msg: e.message, at: Date.now() };
      console.error('[assistant-reports] worker:', clip(e.message, 200));
    }
  } finally { working = false; }
}

async function runJob(db, job, model) {
  const id = Number(job.id);
  const kind = KINDS[job.kind];
  const dir = jobDir(id); const work = path.join(dir, 'work');
  const beat = setInterval(() => { db.query(`UPDATE assistant_report_jobs SET heartbeat_at=now() WHERE id=$1 AND status='running'`, [id]).catch(() => {}); }, 30000);
  let lastProgress = 0;
  const ctx = {
    dir: work, db, model, question: job.question || '', staffIds: null,
    // The scripts log counts only. Still: one line each, clipped, never an object dump.
    log: (...a) => console.log(`[assistant-reports] job ${id}: ${clip(a.join(' '), 300)}`),
    progress: (done, total) => {
      if (Date.now() - lastProgress < 5000) return; lastProgress = Date.now();
      const text = Number.isFinite(done) && Number.isFinite(total) && total ? `Writing: ${done} of ${total} people done` : 'Writing';
      db.query(`UPDATE assistant_report_jobs SET progress=$2, heartbeat_at=now() WHERE id=$1 AND status='running'`, [id, text]).catch(() => {});
    },
  };
  console.log(`[assistant-reports] job ${id}: started (${job.kind}, attempt ${job.attempts})`);
  try {
    if (!kind) throw new Error('that report kind no longer exists');
    rmDir(dir);
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(REPORT_DIR, 0o700); fs.chmodSync(dir, 0o700); } catch (_) { /* best effort */ }
    const run = testRunners[job.kind] || kind.run;
    const { markdown } = await run(ctx);
    if (!markdown || String(markdown).trim().length < 40) throw new Error('the report came back empty');
    const footer = `${kind.title} · ${today()} · ${job.owner_only ? 'OWNER ONLY: names people. Do not share.' : 'No names. May be shared.'} · Written by the nursery's own AI.`;
    const { buffer, pages } = await markdownToPdf(markdown, { title: kind.title, footer });
    const filename = `${today()}-${kind.file}.pdf`;
    fs.writeFileSync(path.join(dir, filename), buffer, { mode: 0o600 });
    rmDir(work);                              // the Markdown and metrics JSON hold names: gone as soon as the PDF exists
    const { rows: [done] } = await db.query(
      `UPDATE assistant_report_jobs SET status='done', finished_at=now(), heartbeat_at=now(), progress=NULL, file_path=$2, file_bytes=$3, pages=$4,
              expires_at = now() + interval '${KEEP_DAYS} days'
        WHERE id=$1 RETURNING id, status, kind, title, owner_only, chat_id, action_id, pages, file_bytes, expires_at`,
      [id, path.join(`job-${id}`, filename), buffer.length, pages]);
    console.log(`[assistant-reports] job ${id}: done (${pages} pages, ${buffer.length} bytes)`);
    await announce(db, done, filename);
  } catch (e) {
    rmDir(dir);
    // Fixed words for the two errors a person can act on; otherwise the message, which holds no names (the
    // scripts and the model client raise counts, HTTP codes and SQL errors only).
    const msg = /REFUSED|not a URL|refusing protocol/.test(e.message) ? 'The model address is not a local one, so nothing was sent.'
      : /fetch failed|ECONN|ETIMEDOUT|timeout|aborted|HTTP 5\d\d/i.test(e.message) ? 'The nursery\'s own AI stopped answering part way through. Nothing was sent anywhere else.'
        : clip(e.message, 240);
    console.error(`[assistant-reports] job ${id}: failed (${clip(msg, 160)})`);
    const { rows: [failed] } = await db.query(
      `UPDATE assistant_report_jobs SET status='failed', finished_at=now(), progress=NULL, error=$2 WHERE id=$1
       RETURNING id, status, kind, title, owner_only, chat_id, action_id, error`, [id, msg]).catch(() => ({ rows: [] }));
    if (failed) await announce(db, failed, null);
  } finally { clearInterval(beat); }
}

/** Tell the chat, and close the action card. Runs whether or not anyone has the chat open. */
async function announce(db, job, filename) {
  const ok = job.status === 'done';
  const report = { job_id: Number(job.id), kind: job.kind, title: job.title, owner_only: !!job.owner_only, status: job.status,
    filename: filename || null, pages: job.pages || null, expires_at: job.expires_at || null };
  const text = ok
    ? `**Your report is ready: ${job.title}.** ${job.pages} ${job.pages === 1 ? 'page' : 'pages'}, written on the nursery's own server. ` +
      `${job.owner_only ? 'It names people, so only the owner can open it.' : 'It has no names in it.'} It is kept for ${KEEP_DAYS} days. Read it before anyone acts on it: the numbers are Wren's, the words are the model's.`
    : `**The report did not finish: ${job.title}.** ${job.error || ''} Nothing was saved.`;
  try {
    if (job.action_id) {
      await db.query(`UPDATE assistant_actions SET status=$2, done_at=now(), result = COALESCE(result,'{}'::jsonb) || $3::jsonb WHERE id=$1 AND status IN ('running','confirmed')`,
        [job.action_id, ok ? 'done' : 'failed', JSON.stringify(ok ? { report } : { report, error: job.error || 'It did not finish.' })]);
    }
    if (job.chat_id) {
      const { rows } = await db.query('SELECT 1 FROM assistant_chats WHERE id=$1', [job.chat_id]);
      if (rows.length) {
        await db.query(`INSERT INTO assistant_chat_messages (chat_id, role, content, meta) VALUES ($1,'assistant',$2,$3)`,
          [job.chat_id, text, JSON.stringify({ report, action_id: job.action_id ? Number(job.action_id) : null })]);
        await db.query('UPDATE assistant_chats SET updated_at = now() WHERE id=$1', [job.chat_id]);
      }
    }
  } catch (e) { console.error(`[assistant-reports] job ${job.id}: could not post to the chat (${clip(e.message, 120)})`); }
}

// ── reading ────────────────────────────────────────────────────────────────────
const publicJob = (j) => ({ id: Number(j.id), kind: j.kind, title: j.title, owner_only: !!j.owner_only, status: j.status, progress: j.progress || null,
  error: j.status === 'failed' ? j.error : null, pages: j.pages || null, bytes: j.file_bytes ? Number(j.file_bytes) : null,
  has_file: j.status === 'done' && !!j.file_path, deleted: !!j.deleted_at, created_at: j.created_at, finished_at: j.finished_at, expires_at: j.expires_at,
  chat_id: j.chat_id ? Number(j.chat_id) : null, action_id: j.action_id ? Number(j.action_id) : null });

/** The reports this person may see: none unless they can act; owner-only ones only for owners. */
async function list(user, db, limit) {
  db = db || getPool();
  if (!(await mayUse(user, false, db))) return [];
  const owner = await mayUse(user, true, db);
  const { rows } = await db.query(
    `SELECT * FROM assistant_report_jobs WHERE ($1::boolean OR owner_only = false) ORDER BY id DESC LIMIT $2`, [owner, Math.min(50, limit || 12)]);
  return rows.map(publicJob);
}
async function getJob(id, user, db) {
  db = db || getPool();
  const { rows: [j] } = await db.query('SELECT * FROM assistant_report_jobs WHERE id=$1', [Number(id)]);
  if (!j) return null;
  if (!(await mayUse(user, j.owner_only, db))) throw forbidden(j.owner_only ? 'That report names people. Only the owner can open it.' : 'You are not on the list of people who can open reports.');
  return j;
}
/** The file behind a finished job, for the download route. Throws {status} errors; never returns a path outside REPORT_DIR. */
async function fileFor(id, user, db) {
  const j = await getJob(id, user, db);
  if (!j) throw Object.assign(new Error('There is no such report.'), { status: 404 });
  if (j.deleted_at || (j.status === 'done' && !j.file_path)) throw Object.assign(new Error(`That report was deleted after ${KEEP_DAYS} days. Ask for it again.`), { status: 410 });
  if (j.status !== 'done') throw Object.assign(new Error('That report is not ready yet.'), { status: 409 });
  const full = path.resolve(REPORT_DIR, j.file_path);
  if (!full.startsWith(REPORT_DIR + path.sep) || !fs.existsSync(full)) throw Object.assign(new Error('The file for that report is missing. Ask for it again.'), { status: 410 });
  return { job: publicJob(j), path: full, filename: path.basename(full) };
}

// ── the 90-day clean-up ───────────────────────────────────────────────────────
/** Delete report files past their keep date, and any job folder that should not exist. Returns counts. */
async function cleanup(db, now) {
  db = db || getPool();
  const at = now instanceof Date ? now : new Date();
  const { rows } = await db.query(
    `UPDATE assistant_report_jobs SET file_path=NULL, deleted_at=$1 WHERE file_path IS NOT NULL AND expires_at IS NOT NULL AND expires_at < $1 RETURNING id`, [at]);
  for (const r of rows) rmDir(jobDir(r.id));
  // A folder with no live job behind it (a crash mid-run leaves working files that name people).
  let orphans = 0;
  try {
    const names = fs.readdirSync(REPORT_DIR).filter((n) => /^job-\d+$/.test(n));
    if (names.length) {
      const ids = names.map((n) => Number(n.slice(4)));
      const { rows: live } = await db.query(`SELECT id FROM assistant_report_jobs WHERE id = ANY($1::bigint[]) AND (status='running' OR (status='done' AND file_path IS NOT NULL))`, [ids]);
      const keep = new Set(live.map((r) => Number(r.id)));
      for (const id of ids) if (!keep.has(id)) { rmDir(jobDir(id)); orphans++; }
    }
  } catch (_) { /* no folder yet */ }
  if (rows.length || orphans) console.log(`[assistant-reports] clean-up: ${rows.length} report(s) past ${KEEP_DAYS} days deleted, ${orphans} stray folder(s) removed`);
  return { expired: rows.length, orphans };
}

let started = false;
/** Called once when the route loads. ASSISTANT_REPORTS_WORKER=off stops it (a boot test, a second process). */
function start() {
  if (started || process.env.ASSISTANT_REPORTS_WORKER === 'off') return;
  started = true;
  setTimeout(() => { tick().catch(() => {}); }, 20000).unref();
  setInterval(() => { tick().catch(() => {}); }, 60000).unref();
  setTimeout(() => { cleanup().catch(() => {}); }, 90000).unref();
  setInterval(() => { cleanup().catch(() => {}); }, 6 * 60 * 60 * 1000).unref();
}

module.exports = {
  KINDS, KIND_KEYS, KEEP_DAYS, REPORT_DIR, normaliseKind, describe, enqueue, kindsFor, list, getJob, fileFor, publicJob,
  ownerIds, mayUse, tick, cleanup, start, recoverStale, modelReady, runCustom,
  _test: { setRunner: (kind, fn) => { if (fn) testRunners[kind] = fn; else delete testRunners[kind]; }, setModelProbe: (fn) => { modelProbe = fn; }, jobDir },
};
