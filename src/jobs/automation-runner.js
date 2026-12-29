'use strict';
// The five-minute beat that other parts of Wren ride on (sign-off, sickness, rhythm, context packs and the rest).
// It used to run the July 2026 automations as well. Since 25 Dec 2026 those are workflows: src/lib/workflows has its own
// one-minute beat, started here so that LADN's server file did not need another line. Off until settings.workflows_enabled.
const { getPool } = require('../db/pool');

const INTERVAL_MS = 5 * 60 * 1000;

async function signoffTick() {
  try {
    const r = await require('../lib/signoff').schedulerTick(getPool());
    const n = r.drafted.length + r.reminded.length + r.sent.length + r.held.length + r.waiting.length;
    if (n) console.log(`[signoff] drafted ${r.drafted.length}, reminded ${r.reminded.length}, sent ${r.sent.length}, held ${r.held.length}, waiting ${r.waiting.length}`);
  } catch (e) { console.error('[signoff] tick failed:', e.message); }
}

let _packMissingLogged = false;
async function contextPackTick() {
  try {
    const r = await require('../lib/context-pack').beat(getPool());
    if (r && (r.emails || r.messages)) console.log(`[context-packs] built ${r.emails} email, ${r.messages} message (${r.dsl} to the DSL route, ${r.unavailable} without the model)`);
  } catch (e) {
    if (/does not exist/.test(e.message)) { if (!_packMissingLogged) { _packMissingLogged = true; console.log('[context-packs] table not migrated here: skipped'); } }
    else console.error('[context-packs] tick failed:', e.message);
  }
}
let _inboxTasksMissingLogged = false;
async function inboxTasksTick() {
  try {
    const r = await require('../lib/inbox-tasks').beat(getPool());
    if (r && (r.looked || r.failed)) console.log(`[inbox-tasks] labelled ${r.looked}: ${r.needs_you} need him, ${r.safeguarding} safeguarding, ${r.tasks} new tasks, ${r.linked} linked, ${r.failed} failed`);
  } catch (e) {
    if (/does not exist/.test(e.message)) { if (!_inboxTasksMissingLogged) { _inboxTasksMissingLogged = true; console.log('[inbox-tasks] tables not migrated here: skipped'); } }
    else console.error('[inbox-tasks] tick failed:', e.message);
  }
}
let _supMissingLogged = false;
async function supplierDirectoryTick() {
  try {
    const r = await require('../lib/supplier-directory').nightly(getPool());
    if (r && r.ran) console.log(`[supplier-directory] refreshed: ${JSON.stringify(r.counts)}`);
  } catch (e) {
    if (/does not exist/.test(e.message)) { if (!_supMissingLogged) { _supMissingLogged = true; console.log('[supplier-directory] tables not migrated here: skipped'); } }
    else console.error('[supplier-directory] tick failed:', e.message);
  }
}

let _rhythmMissingLogged = false;
async function rhythmTick() {
  try {
    const r = await require('../lib/rhythm').beat(getPool());
    if (r.generated) console.log(`[rhythm] tasks made ${r.generated.created}, adopted ${r.generated.adopted}, kept in step ${r.generated.updated}`);
    if (r.week_message) console.log(`[rhythm] Monday plan: ${r.week_message.delivered}`);
  } catch (e) {
    if (/does not exist/.test(e.message)) { if (!_rhythmMissingLogged) { _rhythmMissingLogged = true; console.log('[rhythm] tables not migrated here: skipped'); } }
    else console.error('[rhythm] tick failed:', e.message);
  }
}

let _patternMissingLogged = false;
async function patternWatchTick() {
  try {
    const r = await require('../lib/pattern-watch').beat(getPool());
    if (r && r.run) console.log(`[pattern-watch] looked: ${JSON.stringify(r.run.counts)}${r.run.failed.length ? ' failed: ' + r.run.failed.map(f => f.watcher).join(',') : ''}`);
    if (r && r.digest) console.log(`[pattern-watch] Friday digest: ${r.digest.delivered} (${r.digest.total} open)`);
  } catch (e) {
    if (/does not exist/.test(e.message)) { if (!_patternMissingLogged) { _patternMissingLogged = true; console.log('[pattern-watch] tables not migrated here: skipped'); } }
    else console.error('[pattern-watch] tick failed:', e.message);
  }
}

async function financeTrayTick() {
  try {
    const db = getPool();
    const { rows } = await db.query(`SELECT key, value FROM settings WHERE key IN ('finance_tray_enabled', 'finance_tray_ran_on')`);
    const s = Object.fromEntries(rows.map(r => [r.key, r.value]));
    if (String(s.finance_tray_enabled || '').toLowerCase() !== 'true') return;
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
    if (parts < '06:00' || s.finance_tray_ran_on === today) return;
    await db.query(`INSERT INTO settings (key, value) VALUES ('finance_tray_ran_on', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [today]);   // first: a failing run is not retried every 5 minutes
    const r = await require('../lib/finance-ai/tray').run(db);
    console.log(`[finance-tray] ${r.items} open items: ${r.written} written, ${r.unchanged} unchanged, ${r.removed} removed ${JSON.stringify(r.by_kind)}`);
  } catch (e) { console.error('[finance-tray] tick failed:', e.message); }
}

// b667 (28 Nov 2026) — the sickness line rides the same beat: a sickness absence whose last day has
// passed gets its return-to-work task, and a call write-up the local model has not managed yet is tried
// again. Nothing is sent to anybody: it writes a task for the manager and nothing else. A setting that
// has not had the b667 migration is skipped quietly (the tables are not there).
let _sicknessMissingLogged = false;
async function sicknessTick() {
  try {
    const r = await require('../lib/sickness-line').sweep(getPool());
    if (r.rtw_raised || r.summaries) console.log(`[sickness-line] return-to-work tasks raised ${r.rtw_raised}, write-ups done ${r.summaries}`);
  } catch (e) {
    if (/does not exist/.test(e.message)) { if (!_sicknessMissingLogged) { _sicknessMissingLogged = true; console.log('[sickness-line] tables not migrated here: skipped'); } }
    else console.error('[sickness-line] tick failed:', e.message);
  }
}

// b771 (18 Dec 2026) — the monthly invoice run rides the same beat: a run a manager has TICKED goes out at its send
// time (default the 23rd at 08:00), and the people who do money are told when the month is not prepared, not ticked,
// or was not sent. Off unless settings.invoice_send_enabled is 'true'. Skipped quietly without the tables (the demos).
let _invRunMissingLogged = false;
// 24 Dec 2026 (insight) — Ahead (src/lib/ahead): once each open day it works out what is coming and writes the one line for the
// morning plan; in working hours, at most one bell a day for something with a date within three open days. It sends nothing
// and does nothing at all until settings.ahead_enabled is 'true'.
let aheadMissing = false;
async function aheadTick() {
  if (aheadMissing) return;
  try { await require('../lib/ahead').beat(require('../db/pool').getPool()); } catch (e) {
    if (/does not exist/.test(e.message)) { aheadMissing = true; return; }
    console.error('[ahead] tick:', e.message);
  }
}

async function invoiceRunTick() {
  try {
    const r = await require('../lib/invoice-runs').beat(getPool());
    if (r && !r.off && (r.sent_runs.length || r.alerts)) console.log(`[invoice-run] beat: ${r.sent_runs.length} run(s) sent, ${r.alerts} alert(s) raised`);
  } catch (e) {
    if (/does not exist/.test(e.message)) { if (!_invRunMissingLogged) { _invRunMissingLogged = true; console.log('[invoice-run] tables not migrated here: skipped'); } }
    else console.error('[invoice-run] tick failed:', e.message);
  }
}

function startAutomationRunner() {
  try { require('../lib/workflows').startBeat(getPool); } catch (e) { console.error('[workflows] could not start:', e.message); }
  // small delay so the pool/tenant is ready
  setTimeout(() => { signoffTick().then(sicknessTick).then(rhythmTick).then(contextPackTick).then(inboxTasksTick).then(supplierDirectoryTick).then(patternWatchTick).then(financeTrayTick).then(invoiceRunTick).then(aheadTick); }, 20000);
  setInterval(() => { signoffTick().then(sicknessTick).then(rhythmTick).then(contextPackTick).then(inboxTasksTick).then(supplierDirectoryTick).then(patternWatchTick).then(financeTrayTick).then(invoiceRunTick).then(aheadTick); }, INTERVAL_MS);
  console.log('[automation-runner] started (every 5 min)');
}

module.exports = { startAutomationRunner, signoffTick, sicknessTick, rhythmTick, contextPackTick, inboxTasksTick, supplierDirectoryTick, patternWatchTick, financeTrayTick, invoiceRunTick, aheadTick };
