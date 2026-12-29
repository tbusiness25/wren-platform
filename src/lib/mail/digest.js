'use strict';
/**
 * digest.js — b776 (20 Dec 2026). The morning "Needs you" notice: how many things want an answer, the top five as one line
 * each, and "choose how to answer". It goes to the person's Roost bell and phone (the ops_alert path, as notify-toby.sh does),
 * never to Telegram, and never by email: a family's matter does not leave Wren (2026-09-08 rule).
 *
 * The lines are the card summaries: a kind of mail, a child id, a trimmed subject with any name blanked. The order is the
 * fixed one (children first), then oldest first. It is not a ranking and carries no advice.
 * Weekdays only, once per person per day (mail_digest_log). Switched on by settings.mail_digest_on, time mail_digest_time.
 */
const route = require('./route');
const decide = require('./decide');
const access = require('../inbox-access');

const plural = (n, a, b) => `${n} ${n === 1 ? a : (b || a + 's')}`;

async function recipients(db) {
  const map = {};
  try { Object.assign(map, JSON.parse((await db.query(`SELECT value FROM settings WHERE key = 'mail_scope'`)).rows[0].value)); } catch (_) { /* none set */ }
  const ids = new Set(Object.keys(map).map(Number));
  (await route.officeIds(db)).forEach((i) => ids.add(i));
  const readers = new Set(await access.managerStaffIds(db));
  return [...ids].filter((i) => Number.isInteger(i) && readers.has(i)).sort((a, b) => a - b);
}

/** The text for one person (no side effects). */
async function build(db, staffId, { limit = 5 } = {}) {
  const scope = await route.scopeFor(db, staffId);
  const mailboxes = await access.allowedMailboxes(db, staffId);
  if (!mailboxes.length) return null;
  const items = await decide.needsYou(db, mailboxes, scope, { build: true, limit: 200 });
  const store = require('./store');
  const counts = scope === 'mine' ? await store.counts(db, mailboxes, scope) : null;
  const top = items.slice(0, limit).map((it, i) => ({ n: i + 1, card: it.id, email: it.email_id, line: `${it.summary} — choose how to answer`, link: `/mail.html?email=${it.email_id}&decide=${it.id}` }));
  const lines = top.map((t) => `${t.n}. ${t.line}`);
  const extra = items.length > limit ? `…and ${items.length - limit} more.` : '';
  const office = counts && counts.office_today ? `${plural(counts.office_today, 'family email')} with the office today.` : '';
  const title = items.length ? `Needs you: ${plural(items.length, 'thing')}` : 'Needs you: nothing this morning';
  const body = items.length ? [`${plural(items.length, 'email')} want an answer from you.`, ...lines, extra, office].filter(Boolean).join('\n') : ['Nothing is waiting for an answer from you.', office].filter(Boolean).join('\n');
  return { staffId, scope, items: items.length, top, title, body, link: top.length ? top[0].link : '/mail.html?view=needs-you' };
}

async function weekday(date = new Date()) {
  const d = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short' }).format(date);
  return !['Sat', 'Sun'].includes(d);
}

/** Send the notice to everyone who should have one today. `force` ignores weekday and the on/off setting. Once a day each. */
async function run(db, { force = false, notifier = null, date = new Date() } = {}) {
  const on = ((await db.query(`SELECT value FROM settings WHERE key = 'mail_digest_on'`)).rows[0] || {}).value === 'true';
  if (!force && (!on || !(await weekday(date)))) return { ran: false, reason: !on ? 'switched off' : 'weekend', sent: [] };
  const notify = notifier || require('../../services/notification-dispatcher').notify;
  const sent = [];
  for (const id of await recipients(db)) {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(date);
    const { rows: [had] } = await db.query('SELECT 1 FROM mail_digest_log WHERE staff_id = $1 AND sent_on = $2', [id, day]);
    if (had) { sent.push({ staff_id: id, skipped: 'already sent today' }); continue; }
    const d = await build(db, id);
    if (!d) continue;
    await db.query(`INSERT INTO mail_digest_log (staff_id, sent_on, items, top, body) VALUES ($1,$2,$3,$4::jsonb,$5) ON CONFLICT (staff_id, sent_on) DO NOTHING`, [id, day, d.items, JSON.stringify(d.top), d.body]);
    notify('ops_alert', 'staff', id, d.title, d.body, { link: d.link });
    sent.push({ staff_id: id, items: d.items, title: d.title });
  }
  return { ran: true, sent };
}

module.exports = { build, run, recipients };
