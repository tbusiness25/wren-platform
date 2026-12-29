'use strict';

const { getPool } = require('../db/pool');

const INTERVAL_MS = 5 * 60 * 1000;
let _timer = null;
let _running = false;

function isDevDb() {
  return /(^|_)dev$/i.test(String(process.env.PG_DB || '')) || String(process.env.PG_DB || '') === 'wren_dev';
}

const DIGESTED_CATEGORIES = new Set(['kitchen_check_missed']);

async function notifyNewAlerts(db, K) {
  const alerts = await K.currentAlerts(db);
  const sent = [];
  for (const a of alerts) {
    const dry = isDevDb() && process.env.KITCHEN_WATCH_NOTIFY_DEV !== '1';
    const { rows } = await db.query(
      `INSERT INTO kitchen_events (date, kind, ref, detail)
       VALUES ($1::date, 'alert_sent', $2, $3::jsonb)
       ON CONFLICT (ref) WHERE kind = 'alert_sent' DO NOTHING RETURNING id`,
      [a.date, a.key, JSON.stringify({ title: a.title, category: a.category, dry_run: dry })]);
    if (!rows.length) continue;   // already told the owner about this one
    if (DIGESTED_CATEGORIES.has(a.category)) {
      sent.push({ key: a.key, digested: true });
      continue; // recorded above (so it never re-alerts either way) — just not dispatched
    }
    if (dry) {
      console.log(`[kitchen-watch] dev — not dispatched: ${a.key} "${a.title}"`);
      sent.push({ key: a.key, dry_run: true });
      continue;
    }
    try {
      const staffId = await K.alertStaffId(db);
      require('../services/notification-dispatcher').notify(a.category, 'staff', staffId, a.title, a.body,
        { priority: 'high', link: a.link });
      sent.push({ key: a.key, dry_run: false });
    } catch (e) { console.error('[kitchen-watch] notify:', e.message); }
  }
  return sent;
}

async function tick() {
  if (_running) return { skipped: true };
  _running = true;
  try {
    const K = require('../lib/kitchen-simple');
    const db = getPool();
    await K.ensureSchema(db);
    const report = await require('../services/attention').refresh({ only: ['kitchen'], quiet: true });
    const sent = await notifyNewAlerts(db, K);
    return { report, sent };
  } catch (e) {
    console.error('[kitchen-watch]', e.message);
    return { error: e.message };
  } finally {
    _running = false;
  }
}

function startKitchenWatch() {
  if (_timer) return;
  global.__wrenKitchenWatch = true;   // lets the 'kitchen' attention collector run in this process
  const first = setTimeout(tick, 60 * 1000);
  if (first.unref) first.unref();
  _timer = setInterval(tick, INTERVAL_MS);
  if (_timer.unref) _timer.unref();
  console.log('[kitchen-watch] started (every 5 min)');
}

module.exports = { startKitchenWatch, tick, isDevDb };
