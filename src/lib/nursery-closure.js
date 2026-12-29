'use strict';
const { loadClosures, isClosedOn } = require('./closures');

const add = (ymd, n) => new Date(Date.parse(ymd + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const weekend = ymd => [0, 6].includes(new Date(ymd + 'T12:00:00Z').getUTCDay());
const words = ymd => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).replace(',', '');

function london(now) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).reduce((a, x) => (a[x.type] = x.value, a), {});
  return { ymd: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}

async function earlyCloses(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'closing_early'`);
    const list = JSON.parse((rows[0] && rows[0].value) || '[]');
    return new Map(list.filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x.date) && /^\d{2}:\d{2}$/.test(x.at)).map(x => [x.date, x.at]));
  } catch (e) { return new Map(); }
}

/**
 * { closed, christmas, reopens: 'YYYY-MM-DD', reopens_words, starts: null | { date, at } }
 * starts is set when today is an early-close day whose hour has not come yet.
 * Never throws: anything unreadable means "not closed".
 */
async function closureNow(db, now = new Date()) {
  const none = { closed: false, christmas: false, reopens: null, reopens_words: null, starts: null };
  try {
    const t = london(now);
    const map = await loadClosures(db, add(t.ymd, -7), add(t.ymd, 40));
    const early = await earlyCloses(db);
    let reopens = add(t.ymd, 1);
    for (let i = 0; i < 39 && isClosedOn(map, reopens); i++) reopens = add(reopens, 1);
    let usual = add(t.ymd, 1);
    while (weekend(usual)) usual = add(usual, 1);

    const at = early.get(t.ymd);
    let closed = false;
    if (at) closed = t.hm >= at;
    else if (map.has(t.ymd)) closed = true;
    else if (weekend(t.ymd)) {
      let before = add(t.ymd, -1);
      while (weekend(before)) before = add(before, -1);
      closed = reopens !== usual || map.has(before) || early.has(before);
    }
    const starts = at && !closed ? { date: t.ymd, at } : null;
    if (!closed && !starts) return none;
    const md = t.ymd.slice(5);
    return { closed, christmas: md >= '12-23' || md <= '01-03', reopens, reopens_words: words(reopens), starts };
  } catch (e) { console.error('[nursery-closure]', e.message); return none; }
}

/**
 * For reminders that can wait, never for a safety alarm: is now the wrong time to send one? True on a closed day, after an early close, at the
 * weekend (unless weekends: true), and before 08:00 or from 20:00 London, so what waited over Christmas goes out on the first morning back and
 * not at midnight. A calendar we cannot read means "send it".
 */
async function holdReminders(db, now = new Date(), { weekends = false, from = '08:00', to = '20:00' } = {}) {
  const t = london(now);
  if (t.hm < from || t.hm >= to) return true;
  if (!weekends && weekend(t.ymd)) return true;
  return (await closureNow(db, now)).closed;
}

/** Days we are open from the day AFTER `from` up to and including `to` (both 'YYYY-MM-DD'): "how many working days late is it?" */
async function openDaysSince(db, from, to) {
  const map = await loadClosures(db, from, to);
  let n = 0;
  for (let d = add(from, 1), i = 0; d <= to && i < 4000; d = add(d, 1), i++) if (!isClosedOn(map, d)) n++;
  return n;
}

const forWhat = c => (c.christmas ? ' for Christmas' : '');

/** What James says. */
function phoneLine(c) {
  return `The nursery is closed${forWhat(c)} and opens again on ${c.reopens_words}. If it's urgent, please send an email to info at our website, with the word urgent in the subject. `
    + `Otherwise we'll be back on ${c.reopens_words}. If you're calling about a place for your child, you can see our live availability and send an enquiry on our website at our website.`;
}

/** The automatic reply on both mailboxes: { subject, text, html, endTime }. */
function emailReply(c) {
  const from = c.starts ? ` from ${c.starts.at} on ${words(c.starts.date)}` : '';
  const paras = ['Thank you for your email.',
    `Your Nursery is closed${forWhat(c)}${from} and reopens on ${c.reopens_words} ${c.reopens.slice(0, 4)}.`,
    'If it’s urgent, please email us with URGENT in the subject line. Otherwise, we’ll reply when we’re back.',
    ...(c.christmas ? ['Happy Christmas!'] : []), 'Your Nursery'];
  return { subject: `Your Nursery is closed${forWhat(c)}, back ${c.reopens_words}`, text: paras.join('\n\n'), html: paras.map(p => `<p>${p}</p>`).join(''),
    endTime: Date.parse(c.reopens + 'T00:00:00Z') };
}

module.exports = { closureNow, earlyCloses, holdReminders, openDaysSince, phoneLine, emailReply };
