'use strict';
/**
 * task-background-job.js — b598. The nightly drip that writes task-background.js's
 * summary for every open task, in small batches, through the night.
 *
 * Pattern: src/jobs/inbox-classify-job.js's bounded sweepOnce() + a `running` guard
 * (single Node process, so that guard alone is enough — no DB claim column needed,
 * same reasoning as that file). Ticks on a plain interval rather than one fixed
 * clock time: ~730 open tasks at a few seconds each is hours of work, so this job
 * is a drip that makes progress whenever it is up, not a single 03:40-style sweep
 * that must finish in one pass.
 *
 * Two tiers per tick, in order: tasks that have NEVER had a background written
 * (the whole backlog, first time this ships) before tasks that already have one
 * but were edited most recently (most likely to have a stale hash). Either way,
 * task-background.js's own hash check decides whether the model is actually
 * called — a tier-2 pick whose content has not changed is a free skip, not a
 * wasted model call.
 */
const { getPool } = require('../db/pool');
const sovereign = require('../lib/sovereign-model');
const taskBackground = require('../lib/task-background');

const BATCH = parseInt(process.env.TASK_BG_BATCH || '5', 10);
const INTERVAL_MS = parseInt(process.env.TASK_BG_INTERVAL_MS || String(4 * 60 * 1000), 10);
const MAX_CONSECUTIVE_UNAVAILABLE = 2;

let running = false;

async function pickBatch(db, limit) {
  const { rows: neverWritten } = await db.query(
    `SELECT id FROM tasks
      WHERE status IN ('open','in_progress') AND archived_at IS NULL AND background IS NULL
      ORDER BY id ASC LIMIT $1`, [limit]);
  const ids = neverWritten.map((r) => r.id);
  if (ids.length >= limit) return ids;
  const { rows: maybeChanged } = await db.query(
    `SELECT id FROM tasks
      WHERE status IN ('open','in_progress') AND archived_at IS NULL AND background IS NOT NULL
        AND NOT (id = ANY($2::int[]))
      ORDER BY updated_at DESC LIMIT $1`, [limit - ids.length, ids.length ? ids : [0]]);
  return ids.concat(maybeChanged.map((r) => r.id));
}

/** One bounded pass. Exported so scripts/tests can drive it directly without waiting on the interval. */
async function sweepOnce(db, opts = {}) {
  if (running) return { skipped: 'already_running' };
  running = true;
  const out = { attempted: 0, written: 0, skipped_unchanged: 0, failed: 0, unavailable: 0 };
  try {
    try {
      await sovereign.assertSovereign();
    } catch (e) {
      console.warn(`[task-background] local model unavailable this tick, skipping: ${e.message}`);
      return { skipped: 'model_unavailable', error: e.message };
    }

    const ids = await pickBatch(db, opts.batch || BATCH);
    let consecutiveUnavailable = 0;
    for (const id of ids) {
      if (consecutiveUnavailable >= MAX_CONSECUTIVE_UNAVAILABLE) break; // the box went down mid-tick — stop, retry next tick
      out.attempted++;
      let r;
      try {
        r = await taskBackground.writeBackground(db, id, { force: false });
      } catch (e) {
        out.failed++;
        console.error(`[task-background] id=${id} threw:`, e.message);
        continue;
      }
      if (!r.ok) {
        out.failed++;
        if (r.unavailable) { out.unavailable++; consecutiveUnavailable++; }
        else consecutiveUnavailable = 0;
        console.error(`[task-background] id=${id} failed:`, r.error);
        continue;
      }
      consecutiveUnavailable = 0;
      if (r.skipped === 'unchanged') out.skipped_unchanged++; else out.written++;
    }
  } catch (e) {
    console.error('[task-background] sweep failed:', e.message);
    out.error = e.message;
  } finally {
    running = false;
  }
  return out;
}

function startCron() {
  // b598 review (17 Nov): one-line off switch (e.g. on the Ascent standby), TASK_BG_JOB=off.
  if (String(process.env.TASK_BG_JOB || '').toLowerCase() === 'off') { console.log('[task-background] sweep off (TASK_BG_JOB=off)'); return; }
  setInterval(() => {
    sweepOnce(getPool()).then((r) => {
      if (r && (r.written || r.failed || r.skipped_unchanged)) {
        console.log(`[task-background] sweep: ${JSON.stringify(r)}`);
      }
    }).catch((e) => console.error('[task-background] tick error:', e.message));
  }, INTERVAL_MS);
  console.log(`[task-background] background-summary sweep every ${Math.round(INTERVAL_MS / 60000)} min, batch ${BATCH}`);
}

module.exports = { startCron, sweepOnce, pickBatch, BATCH, INTERVAL_MS };
