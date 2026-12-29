'use strict';
// b792 — the scheduled jobs that replace n8n's timers. Every job reads its own switch, so with all
// switches off a tick does nothing but a few settings reads. Claims make a second run harmless.
const S = require('./switches');

function london(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), weekday: !['Sat', 'Sun'].includes(p.weekday) };
}

let busy = false;
async function tick(db, now = new Date()) {
  if (busy) return {};
  busy = true;
  const done = {};
  const job = async (name, fn) => {
    try { if (await S.isOn(db, name)) done[name] = await fn(); }
    catch (e) { console.error(`[n8n-replace] ${name}:`, e.message); }
  };
  try {
    const t = london(now);
    const morning = t.weekday && t.hour >= 8 && t.hour < 12;
    if (morning) await job('probation', () => require('./probation').run(db, t.date));
    if (morning) await job('vapi_smoke', async () => ((await S.claim(db, 'smoke', t.date)) ? require('./vapi-smoke').run(db) : null));
    await job('content_article', () => require('./content-article').run(db));
  } finally { busy = false; }
  return done;
}

function start(getPool) {
  setInterval(() => tick(getPool()).catch((e) => console.error('[n8n-replace] beat:', e.message)), 15 * 60 * 1000).unref();
}
module.exports = { tick, start, london };
