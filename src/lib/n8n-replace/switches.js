'use strict';
// b792 — the switches for replacing n8n. One settings row per job, `n8n_replace_<job>`:
// 'off' (default, also when the row is absent or unreadable), 'on', and for phone events 'shadow'.
const JOBS = ['vapi_events', 'vapi_message', 'vapi_smoke', 'probation', 'content_article', 'calendar'];
const TTL_MS = 20000;
// n8n only ever ran for the home nursery. Everywhere else there is nothing to replace.
const hadN8n = () => { const g = require('../tenant-guard'); return g.currentSchema() === g.HOME_SCHEMA; };
const cache = new Map();

async function mode(db, job) {
  if (!JOBS.includes(job)) throw new Error(`unknown n8n switch ${job}`);
  const hit = cache.get(job);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.v;
  let v = 'off';
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [`n8n_replace_${job}`]);
    const s = String((rows[0] && rows[0].value) || '').replace(/"/g, '').trim().toLowerCase();
    if (s === 'on' || (s === 'shadow' && job === 'vapi_events')) v = s;
  } catch (e) {
    console.error('[n8n-replace] switch read failed:', e.message);
    return hit ? hit.v : 'off';
  }
  cache.set(job, { v, at: Date.now() });
  return v;
}
const isOn = async (db, job) => (await mode(db, job)) === 'on';
const clear = () => cache.clear();

/** true the first time only. Release it if the work then fails, so a retry can do it. */
async function claim(db, kind, ref) {
  const r = await db.query('INSERT INTO n8n_replace_claims (kind, ref) VALUES ($1,$2) ON CONFLICT DO NOTHING', [kind, String(ref)]);
  return r.rowCount === 1;
}
const release = (db, kind, ref) => db.query('DELETE FROM n8n_replace_claims WHERE kind = $1 AND ref = $2', [kind, String(ref)]);

/** The one alert path: Wren's Telegram sender (bell + web push unless TELEGRAM_ALERTS=on). Counts and ids only. */
let sender = null;
const alert = (text, link) => (sender || require('../notifications').sendTelegramNow)({ text, parse_mode: null, link });
const setSender = (fn) => { sender = fn; };

module.exports = { JOBS, hadN8n, mode, isOn, clear, claim, release, alert, setSender };
