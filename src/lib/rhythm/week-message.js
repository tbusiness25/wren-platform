'use strict';
const R = require('./index');
const DP = require('../day-plan');

const hm = m => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ' ' + (m % 60) : ''}` : `${m} min`);
const jobs = n => `${n} job${n === 1 ? '' : 's'}`;

async function nameSet(db) {
  const set = new Set();
  const add = v => String(v || '').toLowerCase().split(/[\s-]+/).forEach(w => { if (w.length >= 3) set.add(w); });
  try { const { rows } = await db.query('SELECT first_name, last_name FROM children'); rows.forEach(r => { add(r.first_name); add(r.last_name); }); } catch (_) {}
  try { const { rows } = await db.query('SELECT full_name FROM contacts'); rows.forEach(r => add(r.full_name)); } catch (_) {}
  ['the', 'and', 'for', 'with', 'new', 'fee', 'fees', 'room', 'baby', 'term', 'day', 'may', 'june', 'april', 'summer', 'autumn', 'spring',
    'check', 'tick', 'fire', 'drill', 'policy', 'review', 'pay', 'bank', 'year', 'plan', 'cash', 'school', 'early', 'years'].forEach(w => set.delete(w));
  return set;
}

async function build(db, opts = {}) {
  const today = opts.today || R.londonYmd(opts.now);
  const p = await require('./steady').plan(db, { today });
  const names = await nameSet(db);
  const ws = p.week_starts[0];
  const mine = [], others = [];
  let count = 0, minutes = 0;
  for (const o of p.owners) {
    const w = o.weeks[0];
    const items = w.items.filter(i => !i.projected);
    if (!items.length) continue;
    const m = items.reduce((a, i) => a + i.minutes, 0);
    count += items.length; minutes += m;
    if (o.staff_id === 1) {
      for (const i of items) {
        const tail = i.approve_by && i.real_due && i.approve_by < i.real_due ? ` (tick by ${R.shortDate(i.approve_by)}, goes ${R.shortDate(i.real_due)})`
          : i.hard ? ` (deadline ${R.shortDate(i.hard)})` : '';
        mine.push(`• ${R.shortDate(i.date).slice(0, 3)}: ${DP.safeTitle(i.title, i.area, names)}${tail}${i.done ? ' ✓' : ''}`);
      }
      mine.unshift(`You: ${jobs(items.length)}, about ${hm(m)}`);
    } else others.push(`${o.role_label}: ${jobs(items.length)}, ${hm(m)}`);
  }
  const lines = [`🗓 This week's rhythm (${R.shortDate(ws).slice(4)} to ${R.shortDate(R.addDays(ws, 4)).slice(4)}): ${jobs(count)}, about ${hm(minutes)}.`];
  if (mine.length) lines.push(...mine); else lines.push('You: nothing from the rhythm this week.');
  if (others.length) lines.push(others.join(' · '));
  const over = p.owners.filter(o => o.weeks.some(w => w.over)).length;
  if (p.suggestions.length) lines.push(`${p.suggestions.length} move${p.suggestions.length === 1 ? '' : 's'} suggested to steady the next 8 weeks. Nothing moves until you accept it.`);
  else if (!over) lines.push('The next 8 weeks are steady.');
  lines.push(`${(process.env.ROOST_PUBLIC_URL || process.env.ADMIN_PUBLIC_URL || 'https://admin.example-nursery.co.uk').replace(/\/+$/, '')}/rhythm.html`);
  return { text: lines.join('\n'), count, minutes, week: ws };
}

async function send(db, opts = {}) {
  const b = await build(db, opts);
  let delivered = 'dry_run';
  if (opts.dryRun) { /* nothing is sent */ }
  else if (typeof opts.telegram === 'function') delivered = (await opts.telegram(b.text)) || 'custom';
  else if (require('../notifications').isDevEnvironment()) delivered = 'dev';   // a dev copy tells nobody anything, not even the bell
  else {
    try {
      const r = await require('../notifications').sendTelegramNow({ text: b.text, parse_mode: null, link: '/rhythm.html' });
      delivered = r && r.skipped ? r.skipped : (r && r.ok ? 'telegram' : 'failed');
    } catch (_) { delivered = 'failed'; }
  }
  return { ...b, delivered };
}

module.exports = { build, send, hm };
