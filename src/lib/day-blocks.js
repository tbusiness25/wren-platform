'use strict';
const DP = require('./day-plan');

const NURSERY_OPEN = 8 * 60, NURSERY_CLOSE = 18 * 60;
const MAX_MUSTS = 3, MAX_DECISIONS = 5, MAX_QUICK = 5;
const START_MIN = 15, BREAK_MIN = 10, DECISIONS_MIN = 30, QUICK_MIN = 20, ADMIN_MIN = 30;
const LUNCH_FROM = 12 * 60 + 30, LUNCH_MIN = 60;
const HARD_WINDOW = 14;
const PRIORITY = { urgent: 0, high: 1, medium: 2, low: 3 };

const ymd = (v) => {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;   // pg DATE: never toISOString()
};
const daysBetween = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 864e5);
const nice = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', '');
const toMin = (s, dflt) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim()); return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : dflt; };
const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** The four settings rows, with the brief's defaults, kept inside nursery hours. */
async function settings(db) {
  const out = {};
  try {
    const { rows } = await db.query(`SELECT key, value FROM settings WHERE key LIKE 'day\\_blocks\\_%'`);
    rows.forEach((r) => { out[r.key] = String(r.value == null ? '' : r.value).replace(/^"|"$/g, '').trim(); });
  } catch (_) { /* no settings table: the defaults, switched off */ }
  let start = toMin(out.day_blocks_start, 9 * 60 + 30), stop = toMin(out.day_blocks_stop, 17 * 60);
  start = Math.max(NURSERY_OPEN, Math.min(start, NURSERY_CLOSE - 60));
  stop = Math.min(NURSERY_CLOSE, Math.max(stop, start + 60));
  const f = parseInt(out.day_blocks_focus_minutes, 10);
  let calendarIds = [];
  try { const v = JSON.parse(out.day_blocks_calendar_ids || '[]'); if (Array.isArray(v)) calendarIds = v.map(String).filter(Boolean); } catch (_) {}
  return { enabled: out.day_blocks_enabled === 'true', start, stop, focus: Number.isFinite(f) && f >= 15 && f <= 90 ? f : 45, calendarIds };
}

/** Pure. Where one task sits in the day's order, and the few words that say why. null = never planned. */
function place(t, today, staffId, calm) {
  const r = calm.rank(t, today, staffId);
  if (!r) return null;
  const hard = ymd(t.hard_deadline), due = ymd(t.due_date);
  const hardIn = hard ? daysBetween(today, hard) : null;
  const dueIn = due ? daysBetween(today, due) : null;
  const pri = PRIORITY[t.priority] == null ? 2 : PRIORITY[t.priority];
  let group, when = '9999-99-99', why;
  if (r.tier === 0) { group = 0; why = 'a safeguarding email is waiting'; }
  else if (hardIn != null && hardIn <= HARD_WINDOW) {
    group = 1; when = hard;
    why = hardIn < 0 ? `real deadline was ${nice(hard)}` : hardIn === 0 ? 'real deadline today' : `real deadline ${nice(hard)}`;
  } else if (dueIn != null && dueIn < 0) { group = 2; when = due; why = `${plural(-dueIn, 'day')} overdue`; }
  else if (dueIn != null) { group = 3; when = due; why = dueIn === 0 ? 'due today' : `due ${nice(due)}`; }
  else { group = 4; why = t.priority === 'urgent' ? 'urgent' : t.priority === 'high' ? 'high priority' : 'next on your list'; }
  return { group, when, pri, cat: calm.CATS.indexOf(r.cat), score: r.score, why };
}

function compare(a, b) {
  const x = a._p, y = b._p;
  if (x.group !== y.group) return x.group - y.group;
  if (x.group === 2) {                       // overdue: priority, then the oldest
    if (x.pri !== y.pri) return x.pri - y.pri;
    if (x.when !== y.when) return x.when < y.when ? -1 : 1;
  } else {                                   // deadlines and due dates: soonest, then priority
    if (x.when !== y.when) return x.when < y.when ? -1 : 1;
    if (x.pri !== y.pri) return x.pri - y.pri;
  }
  if (x.cat !== y.cat) return x.cat - y.cat;
  if (x.score !== y.score) return y.score - x.score;
  return a.id - b.id;
}

/** Pure. Sort the open tasks into musts, decisions, quick wins and the rest. */
function sortTasks(rows, today, staffId, calm = require('./calm-today')) {
  const all = rows.map((t) => Object.assign({ _p: place(t, today, staffId, calm) }, t)).filter((t) => t._p).sort(compare);
  const slim = (t) => ({ id: t.id, title: t.title, area: t.area || null, why: t._p.why });
  const musts = [], decisions = [], quick = [], rest = [];
  for (const t of all) {
    const decide = t.action_kind === 'decide' && t._p.group !== 0;
    if (decide) { (decisions.length < MAX_DECISIONS ? decisions : rest).push(t); continue; }
    if (musts.length < MAX_MUSTS) { musts.push(t); continue; }
    // "small": a quick-mode task that is not a project and has no real deadline hanging on it
    const small = (t.mode || 'quick') === 'quick' && !t.is_project && t._p.group !== 1 && t._p.group !== 0;
    (small && quick.length < MAX_QUICK ? quick : rest).push(t);
  }
  return { musts: musts.map(slim), decisions: decisions.map(slim), quick: quick.map(slim), rest: rest.map(slim) };
}

/** Pure. Busy intervals → sorted, merged, clipped to the day: [[from, to]] in minutes. */
function mergeBusy(busy, lo, hi) {
  const list = (busy || []).map((b) => [Math.max(lo, toMin(b.from, -1)), Math.min(hi, toMin(b.to, -1))]).filter((b) => b[0] >= 0 && b[1] > b[0]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const b of list) { const last = out[out.length - 1]; if (last && b[0] <= last[1]) last[1] = Math.max(last[1], b[1]); else out.push(b.slice()); }
  return out;
}

/**
 * Pure. Lay the day out. `picks` = sortTasks(); `cfg` = { start, stop, focus } in minutes; `busy` = [{from:'HH:MM', to}].
 * A block that cannot fit before the hard stop is left out and its tasks go to "not today".
 */
function layout(picks, cfg, busy = []) {
  const { start, stop, focus } = cfg;
  const taken = mergeBusy(busy, start, stop);
  const lunchEnd = LUNCH_FROM + LUNCH_MIN;
  const lunchOn = LUNCH_FROM >= start && lunchEnd <= stop;
  const blocked = lunchOn ? mergeBusy([...taken.map((b) => ({ from: hm(b[0]), to: hm(b[1]) })), { from: hm(LUNCH_FROM), to: hm(lunchEnd) }], start, stop) : taken;
  const items = [];
  let cursor = start;
  const fit = (len, earliest = 0) => {
    let t = Math.max(cursor, earliest);
    for (let guard = 0; guard < 50; guard++) {
      const hit = blocked.find((b) => t < b[1] && t + len > b[0]);
      if (!hit) break;
      t = hit[1];
    }
    return t + len <= stop ? t : null;
  };
  const put = (kind, label, len, tasks, earliest) => {
    const t = fit(len, earliest);
    if (t == null) return false;
    items.push({ kind, from: hm(t), to: hm(t + len), minutes: len, label, tasks: tasks || [] });
    cursor = t + len;
    return true;
  };
  const rest = picks.rest.slice();
  const dropped = [];
  const musts = [];
  const focusBlock = (n) => {
    const task = picks.musts[n];
    if (!task) return;
    if (!put('focus', `Focus ${musts.length + 1}`, focus, [task])) { dropped.push(task); return; }
    musts.push(task.id);
    const b = cursor;   // the break, when it is free time
    if (b + BREAK_MIN <= stop && !blocked.some((x) => b < x[1] && b + BREAK_MIN > x[0])) { items.push({ kind: 'break', from: hm(b), to: hm(b + BREAK_MIN), minutes: BREAK_MIN, label: 'Break', tasks: [] }); cursor = b + BREAK_MIN; }
  };

  put('start', 'Start', START_MIN, []);
  focusBlock(0);
  focusBlock(1);
  if (picks.decisions.length && !put('decisions', 'Decisions', DECISIONS_MIN, picks.decisions)) dropped.push(...picks.decisions);
  put('admin', 'Inbox and admin', ADMIN_MIN, [], lunchOn ? lunchEnd : 13 * 60);
  focusBlock(2);
  if (picks.quick.length && !put('quick', 'Quick wins', QUICK_MIN, picks.quick)) dropped.push(...picks.quick);

  if (lunchOn && !taken.some((b) => b[0] <= LUNCH_FROM && b[1] >= lunchEnd)) items.push({ kind: 'lunch', from: hm(LUNCH_FROM), to: hm(lunchEnd), minutes: LUNCH_MIN, label: 'Lunch', tasks: [] });
  taken.forEach((b) => items.push({ kind: 'busy', from: hm(b[0]), to: hm(b[1]), minutes: b[1] - b[0], label: 'Busy (in your calendar)', tasks: [] }));
  items.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  // A gap of half an hour or more is open time: said out loud, so an empty stretch is not read as a mistake.
  const filled = [];
  let end = start;
  for (const i of items) {
    const a = toMin(i.from, 0);
    if (a - end >= 30) filled.push({ kind: 'open', from: hm(end), to: hm(a), minutes: a - end, label: 'Open time, nothing planned', tasks: [] });
    filled.push(i);
    end = Math.max(end, toMin(i.to, 0));
  }
  if (stop - end >= 30) filled.push({ kind: 'open', from: hm(end), to: hm(stop), minutes: stop - end, label: 'Open time, nothing planned', tasks: [] });
  items.length = 0; items.push(...filled);
  items.push({ kind: 'stop', from: hm(stop), to: hm(stop), minutes: 0, label: 'Hard stop', tasks: [] });

  const notToday = [...dropped, ...rest];
  return { items, musts, not_today: { count: notToday.length, tasks: notToday.slice(0, 5).map((t) => ({ id: t.id, title: t.title, area: t.area })) } };
}

/** London wall-clock minutes of an instant on `today`, clipped to that day (an event that began yesterday starts at 0). */
function londonMinutes(iso, today, edge) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  if (day < today) return edge === 'end' ? null : 0;
  if (day > today) return edge === 'end' ? 24 * 60 - 1 : null;
  const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false }).format(d).split(':').map(Number);
  return (h % 24) * 60 + m;
}

/**
 * Today's busy times from the calendar: start and end ONLY (no title ever leaves google-calendar.busyTimes).
 * Never throws and never waits more than 5 seconds: { state: 'ok'|'unavailable', busy: [{from,to}] }.
 */
async function calendarBusy(db, today, calendarIds) {
  try {
    const gc = require('./google-calendar');
    const wait = new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('calendar timeout')), 5000); if (t.unref) t.unref(); });
    const spans = await Promise.race([gc.busyTimes(db, { from: `${today}T00:00:00Z`, to: new Date(new Date(`${today}T00:00:00Z`).getTime() + 30 * 3600e3).toISOString(), calendarIds }), wait]);
    const busy = [];
    for (const s of spans) {
      const a = londonMinutes(s.start, today, 'start'), b = londonMinutes(s.end, today, 'end');
      if (a != null && b != null && b > a) busy.push({ from: hm(a), to: hm(b) });
    }
    return { state: 'ok', busy };
  } catch (e) {
    return { state: 'unavailable', busy: [] };
  }
}

/**
 * The day in blocks for one person. `opts.busy` (a list of {from,to}) skips the calendar: tests, and the live view.
 * @returns {{version, date, staff_id, start, stop, focus_minutes, calendar, items, musts, not_today, counts}}
 */
async function build(db, staffId, { today = DP.londonToday(), busy = null, cfg = null } = {}) {
  const calm = require('./calm-today');
  const c = cfg || await settings(db);
  const rows = await calm.openTasks(db, staffId);
  const picks = sortTasks(rows, today, Number(staffId), calm);
  let cal = { state: 'none', busy: [] };
  if (busy) cal = { state: 'given', busy };
  else if (Number(staffId) === 1) cal = await calendarBusy(db, today, c.calendarIds);   // the calendar is the owner's day
  const day = layout(picks, c, cal.busy);
  let ahead = await require('./ahead').lineFor(db, staffId, today);                      // 24 Dec 2026: null while Ahead is off
  if (ahead && day.items.some((i) => (i.tasks || []).some((t) => Number(t.id) === Number(ahead.task_id)))) ahead = null;
  return { version: 1, date: today, staff_id: Number(staffId), start: hm(c.start), stop: hm(c.stop), focus_minutes: c.focus, calendar: cal.state,
    items: day.items, musts: day.musts, not_today: day.not_today, ahead,
    counts: { musts: day.musts.length, decisions: day.items.filter((i) => i.kind === 'decisions').reduce((n, i) => n + i.tasks.length, 0),
      quick: day.items.filter((i) => i.kind === 'quick').reduce((n, i) => n + i.tasks.length, 0), planned_from: rows.length } };
}

/**
 * What Roost's Today view draws: the 07:00 plan from daily_plans (worked out now, without the calendar, when
 * the morning run has not made one), each task marked done or not as it is NOW. null when switched off.
 */
async function forView(db, staffId, today = DP.londonToday()) {
  const c = await settings(db);
  if (!c.enabled) return null;
  let blocks = null, saved = false;
  try {
    const { rows: [r] } = await db.query(`SELECT plan FROM daily_plans WHERE staff_id = $1 AND plan_date = $2`, [Number(staffId), today]);
    if (r && r.plan && r.plan.blocks && r.plan.blocks.version === 1) { blocks = r.plan.blocks; saved = true; }
  } catch (_) { /* no daily_plans table: work it out */ }
  if (!blocks) blocks = await build(db, staffId, { today, busy: [], cfg: c });
  const ids = [...new Set(blocks.items.flatMap((i) => i.tasks.map((t) => Number(t.id))))];
  const open = new Set();
  if (ids.length) {
    const { rows } = await db.query(`SELECT id FROM tasks WHERE id = ANY($1::int[]) AND status IN ('open','in_progress') AND archived_at IS NULL`, [ids]);
    rows.forEach((r) => open.add(Number(r.id)));
  }
  blocks.items.forEach((i) => i.tasks.forEach((t) => { t.done = !open.has(Number(t.id)); }));
  blocks.saved = saved;
  return blocks;
}

// ── the words ────────────────────────────────────────────────────────────────
const longDate = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).replace(',', '');
const HINT = {
  start: 'read this, get a drink, open the first task',
  admin: 'emails, post, anything that came in this morning',
  open: 'the nursery gets you',
  stop: 'close the laptop. The list is safe until tomorrow.',
};
const noMask = (title) => String(title || '').slice(0, 110);
// b704: no big counts. A handful is said as a number; a long list is just "everything else".
const CALM_COUNT = 10;
const notTodayLine = (n) => (n > CALM_COUNT ? 'Not today: everything else. It is safe on your list.' : `Not today: ${plural(n, 'other')}, safe on your list.`);

/**
 * (a) The short Telegram text. `mask(title, area)` must be the name masking (day-plan.safeTitle + name-gate):
 * this text leaves Wren. Decisions and quick wins go as ids only, to keep it short.
 */
function text(blocks, { mask = noMask, link = '' } = {}) {
  const lines = [`☀️ ${longDate(blocks.date).replace(/ \d{4}$/, '')}: your day in blocks`];
  for (const i of blocks.items) {
    if (i.kind === 'break' || i.kind === 'open') continue;
    if (i.kind === 'focus') lines.push(`${i.from} ${i.label}: #${i.tasks[0].id} ${mask(i.tasks[0].title, i.tasks[0].area)} (${i.tasks[0].why})`);
    else if (i.kind === 'decisions') lines.push(`${i.from} Decisions, ${i.minutes} min: ${i.tasks.map((t) => '#' + t.id).join(', ')}`);
    else if (i.kind === 'quick') lines.push(`${i.from} Quick wins, ${i.minutes} min: ${i.tasks.map((t) => '#' + t.id).join(', ')}`);
    else if (i.kind === 'busy') lines.push(`${i.from} to ${i.to} Busy (calendar)`);
    else if (i.kind === 'stop') lines.push(`${i.from} Hard stop`);
    else lines.push(`${i.from} ${i.label}`);
  }
  if (!blocks.musts.length && !blocks.counts.decisions && !blocks.counts.quick) lines.push('Nothing is pressing today.');
  if (blocks.musts.length) lines.push(`${blocks.focus_minutes} minutes each, then a 10 minute break.`);
  if (blocks.not_today.count) lines.push(notTodayLine(blocks.not_today.count));
  // b791: only present when settings.needs_you_enabled was on when the plan was made
  if (blocks.needs_you && blocks.needs_you.total) lines.push(`${plural(blocks.needs_you.total, 'thing')} need${blocks.needs_you.total === 1 ? 's' : ''} you: ${blocks.needs_you.shown.length} in the decisions block${blocks.needs_you.not_today ? `, ${blocks.needs_you.not_today} not today` : ''}. Open Needs you in Roost.`);
  if (blocks.ahead) lines.push(blocks.ahead.text);
  if (link) lines.push(link);
  return lines.join('\n');
}

/** (b) The one-page markdown for the Drive tray. Ids and MASKED titles only: pass the same `mask` as text(). */
function markdown(blocks, { mask = noMask, link = '' } = {}) {
  const out = [`# Today in blocks: ${longDate(blocks.date)}`, ''];
  const n = blocks.musts.length;
  out.push(n ? `**${n === 1 ? 'One must' : n === 2 ? 'Two musts' : 'Three musts'} today.** One at a time, ${blocks.focus_minutes} minutes each, then a 10 minute break. Tick things off as you go.`
    : '**Nothing is pressing today.** No musts. Use the open time however helps most.', '');
  for (const i of blocks.items) {
    if (i.kind === 'stop') { out.push(`## ${i.from} · Hard stop`, '', `${HINT.stop[0].toUpperCase()}${HINT.stop.slice(1)}`, ''); continue; }
    if (i.kind === 'break') { out.push(`*${i.from} to ${i.to} · break. Stand up, away from the screen.*`, ''); continue; }
    out.push(`## ${i.from} to ${i.to} · ${i.label}${i.kind === 'busy' || i.kind === 'lunch' ? '' : ` (${i.minutes} min)`}`, '');
    const hint = i.kind === 'start' && !n ? 'read this and get a drink' : HINT[i.kind];
    if (hint) out.push(`${hint[0].toUpperCase()}${hint.slice(1)}.`, '');
    if (i.kind === 'decisions') out.push('Decide each one in a line. A rough answer today is better than a perfect one next week.', '');
    if (i.kind === 'quick') out.push('Small ones. Stop when the 20 minutes are up, even if some are left.', '');
    i.tasks.forEach((t) => out.push(`- [ ] **#${t.id}** ${mask(t.title, t.area)} *(${t.why})*`));
    if (i.tasks.length) out.push('');
  }
  if (blocks.not_today.count) {
    const c = blocks.not_today.count;
    out.push('---', '', `**Not today:** ${c > CALM_COUNT ? 'everything else is' : `${plural(c, 'other task')} ${c === 1 ? 'is' : 'are'}`} safe on your list and can wait`
      + (blocks.not_today.tasks.length ? ` (next up: ${blocks.not_today.tasks.map((t) => '#' + t.id).join(', ')})` : '') + '.', '');
  }
  if (blocks.needs_you && blocks.needs_you.total) out.push(`**Needs you:** ${plural(blocks.needs_you.total, 'thing')}. ${blocks.needs_you.shown.length} go in the decisions block${blocks.needs_you.not_today ? `, ${blocks.needs_you.not_today} not today` : ''}. Open Needs you in Roost.`, '');
  if (blocks.ahead) out.push(blocks.ahead.text, '');
  if (blocks.calendar === 'unavailable') out.push('*The calendar could not be read this morning, so busy times are not blocked out.*', '');
  out.push(`*Made by Wren at 07:00 from your task list, by a fixed rule (real deadlines and overdue first, then due soonest, then priority).${link ? ` Open in Roost: ${link}` : ''}*`, '');
  return out.join('\n');
}

/**
 * The masking for anything that leaves Wren from inside the app (the Hermes endpoint): safeguarding is never
 * described (day-plan.safeTitle), names, emails and phone numbers are blanked (b704's name-gate). Fails CLOSED:
 * if the name list cannot be loaded, no title is passed at all.
 */
async function masker(db) {
  let gate = null, names = null;
  try { gate = require('./name-gate'); names = await gate.loadNames(db); } catch (_) { names = null; }
  return (title, area) => (names ? gate.redact(DP.safeTitle(title, area, new Set()), names) : `A ${String(area || 'nursery').toLowerCase()} task (open Wren to see it)`);
}

/** Today's STORED plan as the short text, masked. null when there is none (switched off, weekend, the 07:00 run has not happened). */
async function storedText(db, staffId, today = DP.londonToday()) {
  const { rows: [r] } = await db.query(`SELECT plan, created_at FROM daily_plans WHERE staff_id = $1 AND plan_date = $2`, [Number(staffId), today]);
  if (!r || !r.plan || !r.plan.blocks) return null;
  const b = r.plan.blocks;
  return { date: today, text: text(b, { mask: await masker(db) }), musts: b.musts, counts: b.counts, not_today: b.not_today.count, calendar: b.calendar };
}

module.exports = { masker, storedText, settings, place, compare, sortTasks, mergeBusy, layout, londonMinutes, calendarBusy, build, forView, text, markdown,
  MAX_MUSTS, MAX_DECISIONS, MAX_QUICK };
