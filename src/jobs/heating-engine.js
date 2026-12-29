'use strict';
/**
 * src/jobs/heating-engine.js — b664 (2026-11-27)
 *
 * Inside the Wren app:
 *   • every minute   src/lib/heating.js tick()   — applies Wren's weekly heating schedule to the
 *                    radiator valves, but ONLY when settings.heating_engine = 'wren' (default 'off',
 *                    where Home Assistant's own schedule keeps running), and switches a configured
 *                    air-con unit off outside 08:00–18:00 and on closed days;
 *   • every 5 min    sample()                    — read-only: which valves are calling for heat,
 *                    for the monthly valve-open-hours report;
 *   • every 15 min   src/lib/heating-guard.js (b702) — a valve that has shut itself on a wrong
 *                    reading, while its Better Thermostat is unavailable, has its temperature
 *                    OFFSET corrected (settings.heating_guard; never a target or a mode).
 *
 * It does nothing at all unless Home Assistant is configured (HA_LADN_URL + HA_LADN_TOKEN).
 * ⚠️ The dev container IS configured: it loads editions/ladn/.env through dotenv, the same file
 * prod uses, so it talks to the REAL ha-ladn. That is why src/lib/heating.js refuses every HA
 * write on a dev database (PG_DB ending _dev) except to HEATING_TEST_ENTITY: on dev this job
 * only ever READS the valves (the 5-minute sample goes into wren_dev). HEATING_JOB=off is the
 * one-line off switch — set it on the Ascent standby so two copies of Wren never drive the
 * same valves.
 *
 * Wired (one appended line) in editions/ladn/server-unified.js.
 */

const { getPool } = require('../db/pool');

const TICK_MS = 60 * 1000;
let _timer = null, _running = false, _n = 0, _lastErr = null;

async function run() {
  if (_running) return;
  _running = true;
  try {
    const H = require('../lib/heating');
    const z2m = require('../services/zigbee-ha');
    if (!z2m.configured()) return;
    const db = getPool();
    // b702 — the guard on its own catch: a schedule error must not stop it, nor it the schedule.
    if (_n % 15 === 0) { try { await require('../lib/heating-guard').run(db); } catch (e) { console.error('[heating-guard]', z2m._haErr(e, e.message)); } }
    await H.tick(db);
    if (_n % 5 === 0) await H.sample(db);
    _lastErr = null;
  } catch (e) {
    // The same failure every minute is one line in the log, not 1,440.
    const msg = String(e && e.message || e).slice(0, 200);
    if (msg !== _lastErr) { console.error('[heating-engine]', msg); _lastErr = msg; }
  } finally { _n++; _running = false; }
}

function startHeatingEngine() {
  if (_timer) return;
  if (String(process.env.HEATING_JOB || '').toLowerCase() === 'off') { console.log('[heating-engine] HEATING_JOB=off — not started'); return; }
  const first = setTimeout(run, 90 * 1000);
  if (first.unref) first.unref();
  _timer = setInterval(run, TICK_MS);
  if (_timer.unref) _timer.unref();
  console.log('[heating-engine] started (schedule every minute when switched on; valve sample every 5 min)');
}

module.exports = { startHeatingEngine, run };
