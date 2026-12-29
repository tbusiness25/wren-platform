'use strict';
// b717 — small shared helpers for the review queue.
const crypto = require('crypto');

const AUDIENCES = ['families', 'staff', 'council', 'supplier', 'internal'];
const AUDIENCE_LABEL = { families: 'Goes to families', staff: 'Goes to staff', council: 'Goes outside', supplier: 'Goes outside', internal: 'Internal' };
const NEEDS = ['toby', 'clare', 'either', 'both'];

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sha = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex').slice(0, 32);
const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const bad = (status, message, extra) => Object.assign(new Error(message), { status, extra });

/** Today's date in London, as YYYY-MM-DD. */
const londonYmd = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const londonHour = (d = new Date()) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23' }).format(d));
const niceWhen = (d) => (d ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(d)) : '');
const addDays = (ymd, n) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/** A London wall-clock time as a real instant (the database knows the clock changes). */
async function londonInstant(db, ymd, hhmm) {
  const { rows } = await db.query(`SELECT (($1::text || ' ' || $2::text)::timestamp AT TIME ZONE 'Europe/London') AS at`, [ymd, hhmm]);
  return rows[0].at;
}
/** The next weekday at hh:mm (London) on or after `from` that is still ahead of now. */
async function nextWeekdaySlot(db, from, hhmm, now = new Date()) {
  let day = londonYmd(now);
  if (from && from > day) day = from;
  for (let i = 0; i < 15; i++, day = addDays(day, 1)) {
    const dow = new Date(day + 'T12:00:00Z').getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const at = await londonInstant(db, day, hhmm);
    if (new Date(at) > now) return at;
  }
  return null;
}

async function setting(db, key, dflt) {
  const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows.length && rows[0].value != null ? rows[0].value : dflt;
}
const isOn = (v) => ['on', 'true', '1', 'yes'].includes(String(v || '').trim().toLowerCase());

const COUNT_SQL = {
  families: `SELECT count(DISTINCT lower(trim(email)))::int AS n FROM parent_portal_access WHERE is_active = true`,
  staff: `SELECT count(*)::int AS n FROM staff WHERE is_active = true AND COALESCE(is_demo, false) = false`,
  managers: `SELECT count(*)::int AS n FROM staff WHERE is_active = true AND COALESCE(is_demo, false) = false AND role IN ('admin','owner','manager')`,
};
async function countOf(db, who) {
  if (!COUNT_SQL[who]) return null;
  try { return (await db.query(COUNT_SQL[who])).rows[0].n; } catch (_) { return null; }
}

/** A whole HTML page for a sandboxed preview frame: no script can run in it. */
const page = (body, css = '') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
  + `<style>html,body{margin:0;padding:0;background:#fff;color:#1f2937;font:15px/1.6 system-ui,Arial,sans-serif}body{padding:14px;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%}${css}</style></head><body>${body}</body></html>`;

module.exports = { AUDIENCES, AUDIENCE_LABEL, NEEDS, esc, sha, clip, bad, londonYmd, londonHour, niceWhen, addDays, londonInstant, nextWeekdaySlot, setting, isOn, countOf, page };
