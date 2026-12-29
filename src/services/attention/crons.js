'use strict';
/**
 * crons.js — b232 collector. Background jobs that have stopped, or ran and reported a problem.
 *
 * A job that stops does not tell anybody. It just stops, and the first sign is a number that looks wrong three
 * weeks later. This reads the real crontab and asks one question of each job: did its last run leave a sign, and
 * did that run report a problem?
 *
 * ── ONE JUDGE (task 720, 25 Dec 2026) ───────────────────────────────────────
 * The first version had its own rules and was wrong most of the time: on 24 December 25 of its cards were open.
 * It read "/dev/null" as a log that nobody had written to for 20 days (8 cards), it took any word like "skipped" in
 * the last few lines as a failure, it never forgot an error from months ago, and it reported itself every day.
 * scripts/still-working/check.js answers the same question properly, so the answer now comes from there
 * (parseCron + cronProblem): when the job was last DUE, only what was written SINCE, and real failure words only.
 * What to leave out (jobs that are finished with, jobs that only write when there is something to say) is in
 * scripts/still-working/watch-list.js. Do not add a second list here.
 *
 * What it still cannot see: a job with no log of its own. Those are counted in the note.
 *
 * ── WHY IT RUNS ON THE HOST, AND HOW IT KNOWS ───────────────────────────────
 * The crontab and the log folder are not inside the app's container, and the container has a small crontab of its
 * own, so "crontab -l worked" proves nothing. LOG_ROOT does: if it is not there this is not the host, and the
 * collector says so (ok:false closes nothing). Seeing no job at all is treated the same way.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { classify } = require('./rag');

const SOURCE = 'crons';
const LOG_ROOT = process.env.ATTENTION_LOG_ROOT || '/app/build-logs';
// How far each log had been read, so an old error is not found again tomorrow.
const STATE = () => path.join(LOG_ROOT, 'attention-crons.state.json');

// Jobs whose failure costs money or touches a child. Matched against the command.
const MONEY_RE  = /xero|invoic|payment|billing|dd-billing|gocardless|stripe|payroll|reconcil|funding/i;
const SAFETY_RE = /safeguard|sg-chain|medicine|ratio|headcount|allergy|register|attendance|monitor|watchdog/i;

async function collect() {
  try {
    if (!fs.statSync(LOG_ROOT).isDirectory()) throw new Error('not a directory');
  } catch {
    return { ok: false, items: [], note: `${LOG_ROOT} is not here — this is not the host, so nothing was checked` };
  }
  let judge, list, raw;
  try {
    judge = require('../../../scripts/still-working/check');
    list = require('../../../scripts/still-working/watch-list');
  } catch (e) { return { ok: false, items: [], note: `scripts/still-working is not here: ${e.code || e.message}` }; }
  try { raw = execFileSync('crontab', ['-l'], { encoding: 'utf8', timeout: 10000 }); }
  catch (e) { return { ok: false, items: [], note: `crontab unreadable: ${e.message}` }; }

  let state = {};
  try { state = JSON.parse(fs.readFileSync(STATE(), 'utf8')); } catch { /* first run */ }
  state.offsets = state.offsets || {};

  const items = new Map();
  let checked = 0, noLog = 0;
  for (const line of raw.split('\n')) {
    const job = judge.parseCron(line);
    if (!job || list.CRON_IGNORE.some((x) => line.includes(x))) continue;
    if (!job.log) noLog++;
    checked++;
    const problem = judge.cronProblem(job, state);
    if (!problem) continue;

    const money = MONEY_RE.test(job.cmd), safety = SAFETY_RE.test(job.cmd);
    const c = classify({ money, childSafety: safety, cronStopped: true });
    items.set(job.key, {
      source: SOURCE,
      source_key: job.key,
      title: `Background job "${job.name}" ${problem}`,
      // Never a line from the log itself: some logs carry names.
      detail: [`It runs at \`${job.when}\`.`, job.log ? `Its log is ${job.log}.` : null,
        money ? 'This job moves money.' : (safety ? 'This job touches child safety.' : null)].filter(Boolean).join(' '),
      why: c.why,
      rag: c.rag,
      category: 'ops',
      due_date: null,
      blocked_on: 'toby',
      effort_minutes: 10,
      action_url: '/admin/system/tech',
      evidence: { schedule: job.when, log: job.log, problem },
      sort_hint: 3,
    });
  }
  if (checked === 0) return { ok: false, items: [], note: 'the crontab held no job — nothing could be checked' };

  try { fs.writeFileSync(STATE() + '.new', JSON.stringify(state)); fs.renameSync(STATE() + '.new', STATE()); }
  catch (e) { console.warn('[attention/crons] could not keep its place:', e.code || e.message); }
  return { ok: true, items: [...items.values()], note: `${checked} jobs checked, ${noLog} of them keep no log (only their script was checked)` };
}

module.exports = { name: SOURCE, owns: [SOURCE], collect };
