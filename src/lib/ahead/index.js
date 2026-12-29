'use strict';
const S = require('../signoff');
const R = require('../rhythm');
const L = require('./learn');
const J = require('./jobs');
const { addDays, daysBetween, isWeekend } = S;

const KEY = 'ahead_enabled';
const LOOK_AFTER = '05:45', BELL_FROM = '09:30', BELL_TO = '16:00';
const BELL_OPEN_DAYS = 3;      // the bell is only for a deadline this close
const LINE_DAYS = 5;           // the same thing leads the morning line at most five days, unless its deadline is close
const LATER_OPEN_DAYS = 3, COMING_DAYS = 21, PASSED_SHOW_DAYS = 7, MUTE_AFTER = 2;
const LIVE = ['soon', 'going', 'late', 'passed'];
const ANSWERS = ['done', 'not_useful', 'too_early', 'later', 'show_again'];

const isEnabled = (db) => S.isOn(db, KEY);
const err = (status, message) => Object.assign(new Error(message), { status });
const DAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dow = (d) => new Date(d + 'T12:00:00Z').getUTCDay();
const say = (d) => `${DAY[dow(d)]} ${Number(d.slice(8))} ${J.MONTHS[Number(d.slice(5, 7)) - 1]}`;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const list = (l) => (l.length < 2 ? l.join('') : `${l.slice(0, -1).join(', ')} and ${l[l.length - 1]}`);
const span = (m) => (m < 50 ? `${Math.max(10, Math.round(m / 10) * 10)} minutes` : `${Math.round(m / 30) / 2} hour${Math.round(m / 30) / 2 === 1 ? '' : 's'}`);

// ── what every step needs to know ────────────────────────────────────────────────────────────────────────────────────
async function context(db, opts = {}) {
  const now = opts.now || new Date(), today = opts.today || S.londonYmd(now);
  const closed = await R.loadClosed(db, addDays(today, -500), addDays(today, 120));
  const shut = (d) => isWeekend(d) || closed.has(d);
  const move = (d, by) => { let x = d; for (let i = 0; i < 40 && shut(x); i++) x = addDays(x, by); return x; };
  const back = (d, n) => { let x = move(d, -1); for (let i = 0; i < n; i++) x = move(addDays(x, -1), -1); return x; };
  const openDaysTo = (from, to) => { let n = 0; for (let d = addDays(from, 1); d <= to; d = addDays(d, 1)) if (!shut(d)) n++; return from > to ? -1 : n; };
  const roles = await R.getRoles(db), active = await R.activeStaffIds(db);
  // "the office": the people the rhythm's jobs belong to, and anybody signed in as a manager
  const { rows } = await db.query(`SELECT id FROM staff WHERE COALESCE(is_active, true) AND role IN ('manager', 'admin', 'owner', 'deputy')`);
  const office = [...new Set(rows.map(r => Number(r.id)).concat(R.ROLES.map(r => roles[r]).filter(Boolean)))];
  let rhythm = [], anchors = {};
  try { rhythm = (await db.query('SELECT * FROM rhythm_jobs WHERE active')).rows; anchors = await R.loadAnchors(db); } catch (e) { if (e.code !== '42P01') throw e; }
  return { now, today, closed, shut, openOnOrBefore: (d) => move(d, -1), openOnOrAfter: (d) => move(d, 1), back, openDaysTo, mondayOf: R.mondayOf, roles, active, office, rhythm, anchors };
}
const ownerOf = (job, ctx) => { const r = ctx.rhythm.find(x => x.slug === job.rhythm); return R.ownerOf(r || { owner_role: job.owner }, ctx.roles, ctx.active); };

/** The same job's turn in the management rhythm: the one planned nearest this period. */
function rhythmTurn(job, p, ctx) {
  const r = ctx.rhythm.find(x => x.slug === job.rhythm);
  if (!r) return null;
  const at = p.deadline || p.anchor, reach = Math.round((job.cycle || 30) / 2);
  const all = R.expandOpen(r, addDays(at, -reach - 40), addDays(at, reach), ctx.anchors, ctx.closed).filter(o => Math.abs(daysBetween(o.due, at)) <= reach);
  const o = all.sort((a, b) => Math.abs(daysBetween(a.due, at)) - Math.abs(daysBetween(b.due, at)))[0];
  return o ? { job_id: r.id, period: o.period, planned: o.planned, due: o.due } : null;
}

// ── the audit log: how long it took, and what is usually opened first ────────────────────────────────────────────────
async function screenMinutes(db, ctx, job, from, to) {
  const { sessionise } = require('../screen-time');
  const { rows } = await db.query(
    `SELECT actor_id, action, COALESCE(meta->>'page', '') AS page, occurred_at FROM audit_log
      WHERE entity_type = 'ui' AND actor_id = ANY($1::int[]) AND occurred_at >= ($2::date::timestamp AT TIME ZONE 'Europe/London') AND occurred_at < (($3::date + 1)::timestamp AT TIME ZONE 'Europe/London')
      ORDER BY actor_id, occurred_at, id`, [ctx.office, from, to]);
  return Math.round(sessionise(rows).filter(e => job.pages.test(e.page)).reduce((a, e) => a + e.seconds, 0) / 60);
}
/** Every day's screens for the office as a whole: [{ d, key }]. Nobody is told apart. */
async function officeScreens(db, ctx) {
  const { screenOf } = require('../staff-workload');
  const { rows } = await db.query(
    `SELECT DISTINCT (occurred_at AT TIME ZONE 'Europe/London')::date::text AS d, COALESCE(meta->>'page', '') AS page FROM audit_log
      WHERE entity_type = 'ui' AND action = 'page_view' AND actor_id = ANY($1::int[]) AND occurred_at >= $2::date - 400`, [ctx.office, ctx.today]);
  const by = new Map(), names = new Map();
  for (const r of rows) { const s = screenOf(r.page); if (s.hub || !s.key || s.key === '/') continue; names.set(s.key, s.name); (by.get(r.d) || by.set(r.d, new Set()).get(r.d)).add(s.key); }
  return { by, names, first: [...by.keys()].sort()[0] || null };
}
const screensIn = (o, from, to) => { const out = new Set(); for (let d = from; d <= to; d = addDays(d, 1)) for (const k of (o.by.get(d) || [])) out.add(k); return out; };
/** The screens that come up before this job time after time, and which of them have not been opened this time. */
function screensBefore(o, doneDays, ctx, from) {
  if (!o.first) return [];
  const days = doneDays.filter(d => addDays(d, -5) >= o.first), busy = new Set(days.flatMap(d => [...Array(12)].map((_, i) => addDays(d, i - 8)))), other = [];
  for (let d = o.first; addDays(d, 5) < ctx.today; d = addDays(d, 6)) if (![...Array(6)].some((_, i) => busy.has(addDays(d, i)))) other.push(screensIn(o, d, addDays(d, 5)));
  const now = screensIn(o, from, ctx.today);
  return L.usualScreens(days.map(d => screensIn(o, addDays(d, -5), d)), other).slice(0, 3).map(s => ({ name: o.names.get(s.key), seen: s.seen, of: s.of, opened: now.has(s.key) }));
}

// ── one job: learnt, and where this one stands ───────────────────────────────────────────────────────────────────────
async function readJob(db, ctx, job, memory) {
  const periods = await job.periods(db, ctx), said = memory.answers.filter(a => a.slug === job.slug);
  // a person's word counts as evidence too: "done" pressed, or the task ticked
  for (const p of periods) if (!p.done) { const m = memory.done.get(`${job.slug}|${p.key}`); if (m) { p.done = m; p.told = true; } }
  const past = periods.filter(p => p.done && p.done <= ctx.today && !p.checklist && !p.runs_out);
  const h = job.cycle ? L.habit(past.map(p => daysBetween(p.anchor, p.done)), job.cycle, { keep: job.keep || 6 }) : { habit: false, times: past.length };
  if (h.habit) {   // regular when it happens, but does it happen? Only finished cycles count.
    const first = periods.indexOf(past[0]), whole = periods.slice(first).filter(p => p.done || addDays(p.anchor, h.to) < ctx.today).slice(-Math.max(6, h.times + 2));
    if (!L.routine(whole.filter(p => p.done).length, whole.length)) h.habit = false;
  }
  const fresh = said.filter(a => !memory.shown.get(job.slug) || a.at > memory.shown.get(job.slug));
  const notUseful = new Set(fresh.filter(a => a.answer === 'not_useful').map(a => a.period)).size, early = new Set(said.filter(a => a.answer === 'too_early').slice(-3).map(a => a.period)).size;
  const lead = Math.max(0, job.lead - early * 2);
  const learnt = { slug: job.slug, thing: cap(job.does({ label: '' }).replace(/\s+/g, ' ').replace(/ from $/, '').trim()), times: h.times, habit: h.habit, changed: !!h.changed, muted: notUseful >= MUTE_AFTER, lead,
    last_on: past.length ? past[past.length - 1].done : null, usual: h.habit ? h.usual : null, from: h.habit ? h.from : null, to: h.habit ? h.to : null, cycle: job.cycle, luck: h.luck };

  // the one that is next: the first not done whose time has not long gone
  const plan = (p) => {
    const turn = rhythmTurn(job, p, ctx);
    let basis = null, expected = null, lateOn = null, by = null;
    if (h.habit) { basis = 'habit'; expected = ctx.openOnOrBefore(addDays(p.anchor, h.usual)); by = ctx.openOnOrAfter(addDays(p.anchor, h.to));
      // "the 27th" is five days before the next month after a long month and two after February, and people are a day out:
      // for a monthly or termly job it is late two open days after the latest usual day, not the morning after it
      lateOn = by; if (job.cycle > 7) for (let i = 0; i < 2; i++) lateOn = ctx.openOnOrAfter(addDays(lateOn, 1)); }
    else if (turn) { basis = 'rhythm'; expected = turn.planned; lateOn = expected; }
    else if (p.deadline) { basis = 'date'; expected = p.deadline; lateOn = ctx.back(p.deadline, 1); }
    if (!expected) return null;
    // tight: the usual day is after the real date (a weekend or a closure got in the way): go by the date
    if (p.deadline && expected > p.deadline) { expected = p.deadline; lateOn = ctx.back(p.deadline, 1); }
    if (p.deadline && lateOn >= p.deadline) { const eve = ctx.back(p.deadline, 1); lateOn = by && by > eve ? (by < p.deadline ? by : p.deadline) : eve; }   // on the day itself it says so
    const speak = ctx.back(expected, lead);
    // over: a portal that has shut, a week that has gone. Bills that are late still have to go, so those stay up longer.
    const end = job.cycle === 5 ? addDays(p.anchor, 4) : p.deadline ? addDays(p.deadline, job.over ? 0 : 14) : addDays(lateOn, 14);
    return { basis, expected, late_on: lateOn, by: by && by < lateOn ? by : lateOn, speak, end, turn };
  };
  let next = null;
  for (const p of periods) {
    if (p.done) continue;
    const w = plan(p);
    if (!w || ctx.today > addDays(w.end, job.cycle === 5 ? 0 : PASSED_SHOW_DAYS) || w.speak > addDays(ctx.today, COMING_DAYS)) continue;
    next = { p, w }; break;
  }
  if (!next) return { job, learnt, periods, item: null };
  const { p, w } = next, snoozed = memory.snoozed.get(`${job.slug}|${p.key}`);
  let state = ctx.today < w.speak ? 'coming' : ctx.today > w.end ? 'passed' : ctx.today > w.late_on ? 'late' : p.started ? 'going' : 'soon';
  if (state !== 'coming' && (learnt.muted || fresh.some(a => a.answer === 'not_useful' && a.period === p.key))) state = 'hidden';
  const item = { slug: job.slug, period: p.key, state, owner: ownerOf(job, ctx), expected_on: w.expected, deadline_on: p.deadline || null, area: job.area, link: job.link, snoozed_until: snoozed && snoozed > ctx.today ? snoozed : null, turn: w.turn,
    title: job.title(p), facts: { v: 1, does: job.does(p), thing: job.thing(p), basis: w.basis, times: h.times, expected: w.expected, late_on: w.late_on, by: w.by, speak: w.speak, deadline: p.deadline || null, deadline_words: p.deadline_words || null, last_on: learnt.last_on, runs_out: !!p.runs_out, steps: [], screens: [], took: null } };
  return { job, learnt, periods, item, p };
}

/** What people have told Ahead, and what it remembers: answers, snoozes, and the periods somebody said were done. */
async function remember(db) {
  const m = { answers: [], done: new Map(), snoozed: new Map(), shown: new Map() };
  const { rows: a } = await db.query(`SELECT slug, period, answer, created_at, (created_at AT TIME ZONE 'Europe/London')::date::text AS day FROM ahead_feedback ORDER BY id`);
  m.answers = a.map(x => ({ slug: x.slug, period: x.period, answer: x.answer, at: x.created_at }));
  a.filter(x => x.answer === 'show_again').forEach(x => m.shown.set(x.slug, x.created_at));
  const { rows: i } = await db.query(
    `SELECT i.slug, i.period, i.state, i.done_on::text AS done_on, i.snoozed_until::text AS snoozed, t.status AS task_status, (t.completed_at AT TIME ZONE 'Europe/London')::date::text AS ticked
       FROM ahead_items i LEFT JOIN tasks t ON t.id = i.task_id`);
  for (const x of i) {
    const k = `${x.slug}|${x.period}`;
    if (x.snoozed) m.snoozed.set(k, x.snoozed);
    if (x.state === 'done' && x.done_on) m.done.set(k, x.done_on);
    else if (x.task_status === 'done') m.done.set(k, x.ticked || x.done_on || null);
  }
  a.filter(x => x.answer === 'done').forEach(x => m.done.set(`${x.slug}|${x.period}`, x.day));
  for (const [k, v] of m.done) if (!v) m.done.delete(k);
  return m;
}

/** Everything Ahead knows today. Reads only. One job's table missing on this system leaves that job out, nothing else. */
async function work(db, opts = {}) {
  const ctx = await context(db, opts), memory = await remember(db), out = { today: ctx.today, items: [], learnt: [], missing: [], periods: {}, ctx };
  let screens = null;
  for (const job of opts.jobs || J.JOBS) {
    let r;
    try { r = await readJob(db, ctx, job, memory); }
    catch (e) { if (!['42P01', '42703'].includes(e.code)) console.error(`[ahead] ${job.slug}:`, e.message); out.missing.push(job.slug); continue; }
    out.learnt.push(r.learnt);
    out.periods[job.slug] = r.periods;
    if (!r.item) continue;
    const f = r.item.facts;
    if (['soon', 'going', 'late'].includes(r.item.state)) {
      try { f.steps = await job.steps(db, ctx, r.p); } catch (e) { if (!['42P01', '42703'].includes(e.code)) console.error(`[ahead] ${job.slug} steps:`, e.message); }
      try {
        if (f.last_on && daysBetween(f.last_on, ctx.today) <= 150) { const m = await screenMinutes(db, ctx, job, addDays(f.last_on, job.cycle === 5 ? 0 : -7), f.last_on); if (m >= 10) f.took = m; }
        if (r.learnt.times >= L.MIN_TIMES) { screens = screens || await officeScreens(db, ctx); f.screens = screensBefore(screens, r.periods.filter(p => p.done).map(p => p.done), ctx, f.speak); }
      } catch (e) { if (!['42P01', '42703'].includes(e.code)) console.error(`[ahead] ${job.slug} screens:`, e.message); }
    }
    out.items.push(r.item);
  }
  const rank = { late: 0, going: 1, soon: 2, passed: 3, coming: 4, hidden: 5 };
  out.items.sort((a, b) => rank[a.state] - rank[b.state] || String(a.deadline_on || a.expected_on).localeCompare(String(b.deadline_on || b.expected_on)));
  return out;
}

/** What else the office works on: which days, for the "Wren has noticed" list. Nothing is asked of anybody from this. */
async function noticed(db, ctx) {
  const from = addDays(ctx.today, -84), open = [];
  for (let d = from; d < ctx.today; d = addDays(d, 1)) if (!ctx.shut(d)) open.push(d);
  const { rows } = await db.query(
    `SELECT DISTINCT entity_type AS kind, (occurred_at AT TIME ZONE 'Europe/London')::date::text AS d FROM audit_log
      WHERE action IN ('create', 'update', 'delete') AND entity_type = ANY($1::text[]) AND actor_id = ANY($2::int[]) AND occurred_at >= $3::date AND occurred_at < $4::date`,
    [J.WORK.flatMap(w => w.kinds), ctx.office, from, ctx.today]);
  const WD = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], out = [];
  for (const w of J.WORK) {
    const days = [...new Set(rows.filter(r => w.kinds.includes(r.kind)).map(r => r.d))].sort(), r = L.rhythmOf(days, open);
    if (!r.kind) continue;
    const n = `${r.days} of the last ${r.of} open days`;
    const text = r.kind === 'most_days' ? `The office works on ${w.name} most days (${n}).` : r.kind === 'weekday' ? `${cap(w.name)}: usually on a ${WD[r.weekday]} (${r.on} of the last ${r.chances}).`
      : `${cap(w.name)}: mostly in the ${r.kind === 'month_end' ? 'last' : 'first'} week of the month (${r.on} of ${r.days} times).`;
    out.push({ slug: w.slug, text, quiet: r.quiet ? `Nothing for ${r.gap} open days, which is unusual.` : null });
  }
  return out;
}

// ── the words ────────────────────────────────────────────────────────────────────────────────────────────────────────
/** The first sentence: what, and when. */
function opening(it) {
  const f = it.facts;
  if (f.runs_out) return `${f.deadline_words} ${say(f.deadline)}.`;
  const at = f.deadline ? ` ${f.deadline_words} ${say(f.deadline)}.` : '';
  if (it.state === 'passed') return `${cap(f.thing)}: Wren has no record of ${/^(getting|menus)/.test(f.thing) ? 'it' : 'this one'} being done.${at.replace('closes', 'closed').replace('are dated', 'were dated')}`;
  if (it.state === 'late') return f.basis === 'habit' ? `You have normally sorted ${f.thing} by ${say(f.by || f.late_on)}, and Wren has no record of it yet.${at}` : `Wren has no record of ${f.thing} yet.${at || ` The plan was ${say(f.expected)}.`}`;
  if (f.basis === 'habit') return `You normally ${f.does} around ${say(f.expected)}.${at}`;
  if (f.basis === 'rhythm') return `The plan is to ${f.does} by ${say(f.expected)}.${at}`;
  return `Time to ${f.does}.${at}`;
}
/** The whole thing, in plain sentences: when, last time, ready, still to do. */
function sentence(it) {
  const f = it.facts, s = [opening(it)];
  if (f.last_on) s.push(f.took ? `Last time was ${say(f.last_on)}, with about ${span(f.took)} on screen.` : `Last time was ${say(f.last_on)}.`);
  const ok = f.steps.filter(x => x.ok).map(x => x.text), no = f.steps.filter(x => !x.ok).map(x => x.text);
  if (ok.length) s.push(`Ready: ${list(ok.slice(0, 3))}.`);
  if (no.length) s.push(`Still to do: ${list(no.slice(0, 4))}.`);
  return s.join(' ');
}
/** The one line for the morning plan: short, and the most useful missing thing. */
function lineText(it) {
  const no = it.facts.steps.filter(x => !x.ok).map(x => x.text);
  return `Ahead: ${opening(it)}${no.length ? ` ${cap(no[0])}.` : ''}`;
}
const TIMES = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december)\b/gi;
/** The model's version is used only if no number, day, month or fact word has moved. */
function wordingOk(candidate, template) {
  const c = String(candidate || '').trim();
  if (c.length < 20 || c.length > template.length * 1.4 + 40 || /[\n{}!—]/.test(c)) return false;
  const bag = (t, re) => (t.toLowerCase().match(re) || []).sort().join('|');
  if (bag(c, /\d+/g) !== bag(template, /\d+/g) || bag(c, TIMES) !== bag(template, TIMES)) return false;
  // "no record", "not", "no": a sentence that has lost its "not" says the opposite
  const no = (t) => (t.toLowerCase().match(/\b(no|not|none|yet|still)\b|n't\b/g) || []).length;
  if (no(template) && !no(c)) return false;
  return !/\b(urgent|immediately|must|failed|failure|forgot|forgotten|warning|penalt\w*|fine[sd]?)\b/i.test(c);
}
const hash = (t) => require('crypto').createHash('sha1').update(t).digest('hex').slice(0, 16);
async function word(db, opts = {}) {
  const out = { tried: 0, worded: 0, rejected: 0, unavailable: 0 };
  const { rows } = await db.query(`SELECT * FROM ahead_items WHERE state = ANY($1::text[]) ORDER BY updated_at DESC LIMIT 8`, [['soon', 'going', 'late']]);
  const todo = rows.map(r => ({ r, t: opening(shape(r)) })).filter(x => x.r.wording_hash !== hash(x.t)).slice(0, opts.limit || 4);
  if (!todo.length) return out;
  let model = opts.model;
  try { if (!model) { await require('../ai-models').ready(db).catch(() => {}); model = require('../sovereign-model'); } } catch (_) { return out; }
  for (const { r, t } of todo) {
    out.tried++;
    let text;
    try {
      text = await model.generate({ system: 'You tidy one or two sentences for a busy nursery manager. Plain British English, calm and friendly. Keep every date, number and fact exactly. Do not add advice, names or urgency. Reply with the sentences only.',
        prompt: `Sentences: ${t}\n\nRewrite so it reads naturally. Same facts, same dates, same numbers.`, temperature: 0.2, numPredict: 140, timeoutMs: opts.timeoutMs || 60000 });
    } catch (_) { out.unavailable++; break; }   // the box is busy: Wren's own sentence stands, and it is tried again tomorrow
    const c = String((text && text.response) || text || '').trim().replace(/^["“]|["”]$/g, ''), good = wordingOk(c, t);
    await db.query('UPDATE ahead_items SET wording = $2, wording_hash = $3 WHERE id = $1', [r.id, good ? c : null, hash(t)]);
    out[good ? 'worded' : 'rejected']++;
  }
  return out;
}
/** A row from the table in the shape the words need. */
const ymd = (v) => (v == null ? null : v instanceof Date ? `${v.getFullYear()}-${S.pad(v.getMonth() + 1)}-${S.pad(v.getDate())}` : String(v).slice(0, 10));
const shape = (r) => ({ id: r.id, slug: r.slug, period: r.period, state: r.state, owner: r.owner_staff_id, expected_on: ymd(r.expected_on), deadline_on: ymd(r.deadline_on), snoozed_until: ymd(r.snoozed_until), task_id: r.task_id,
  facts: { steps: [], screens: [], ...r.facts } });

// ── the task: the one on the list already, or one new one ────────────────────────────────────────────────────────────
async function taskFor(db, it, have) {
  if (have && have.task_id) { const { rows: [t] } = await db.query('SELECT id FROM tasks WHERE id = $1', [have.task_id]); if (t) return { id: t.id, own: have.own_task }; }
  const open = `t.status IN ('open', 'in_progress') AND t.archived_at IS NULL`;
  const find = async (sql, args) => { try { const { rows: [t] } = await db.query(sql, args); return t ? { id: t.id, own: false } : null; } catch (e) { if (e.code === '42P01') return null; throw e; } };
  const kind = { invoices: 'invoices', payroll: 'payroll', newsletter: 'newsletter' }[it.slug];
  const t = (it.turn && await find(`SELECT t.id FROM rhythm_occurrences o JOIN tasks t ON t.id = o.task_id WHERE o.job_id = $1 AND o.period = $2 AND ${open}`, [it.turn.job_id, it.turn.period]))
    || (kind && await find(`SELECT t.id FROM signoff_packs p JOIN tasks t ON t.id = p.task_id WHERE p.kind = $1 AND p.period = $2 AND ${open}`, [kind, it.period]));
  if (t) return t;
  const ref = `ahead:${it.slug}:${it.period}`;
  const was = await find(`SELECT t.id FROM tasks t WHERE t.source = 'ahead' AND t.source_ref = $1 ORDER BY t.id DESC LIMIT 1`, [ref]);
  if (was) return { id: was.id, own: true };
  const { rows: [n] } = await db.query(
    `INSERT INTO tasks (title, description, status, priority, due_date, hard_deadline, owner_staff_id, source, source_ref, category, area, tags, action_kind)
     VALUES ($1, $2, 'open', 'medium', $3, $4, $5, 'ahead', $6, 'nursery', $7, $8, 'do') RETURNING id`,
    [it.title, `${sentence(it)}\n\nWren put this here because of when the office usually does it. It ticks itself when Wren sees the job done.\nOpen: ${it.link}`, it.expected_on, it.deadline_on, it.owner, ref, it.area, ['ahead', `staff:${it.owner}`]]);
  await db.query(`INSERT INTO task_assignees (task_id, staff_id, via) VALUES ($1, $2, 'person') ON CONFLICT DO NOTHING`, [n.id, it.owner]).catch(() => {});
  return { id: n.id, own: true, made: true };
}
/** Ahead only ever closes a task it made itself, and only one nobody has closed. */
const closeOwn = (db, row, status, note) => (row.own_task && row.task_id ? db.query(
  `UPDATE tasks SET status = $2, completion_note = $3, completed_at = CASE WHEN $2 = 'done' THEN now() ELSE completed_at END, updated_at = now() WHERE id = $1 AND source = 'ahead' AND status IN ('open', 'in_progress')`, [row.task_id, status, note]) : null);

// ── the daily look ───────────────────────────────────────────────────────────────────────────────────────────────────
async function look(db, opts = {}) {
  const w = await work(db, opts), out = { today: w.today, seen: 0, tasks_made: 0, tasks_used: 0, finished: 0, line: {}, states: {} };
  const { rows: before } = await db.query(`SELECT * FROM ahead_items WHERE state = ANY($1::text[])`, [LIVE]);
  const now = new Map(w.items.map(i => [`${i.slug}|${i.period}`, i]));
  // finished, or moved on: the period is no longer waiting
  for (const r of before) {
    if (now.has(`${r.slug}|${r.period}`) || w.missing.includes(r.slug)) continue;
    const all = w.periods[r.slug] || [], p = all.find(x => x.key === r.period), day = p ? p.done : all.some(x => x.runs_out && x.key > r.period) ? w.today : null;
    // gone from the list without being done: it has lapsed, and is never remembered as done
    await db.query(`UPDATE ahead_items SET state = $2, done_on = $3, line_on = NULL, updated_at = now() WHERE id = $1`, [r.id, day ? 'done' : 'lapsed', day]);
    if (!day) continue;
    await closeOwn(db, r, 'done', 'Wren saw this done.');
    out.finished++;
  }
  for (const it of w.items) {
    out.states[it.slug] = it.state;
    const have = (await db.query('SELECT * FROM ahead_items WHERE slug = $1 AND period = $2', [it.slug, it.period])).rows[0];
    if (it.state === 'coming') { if (have && LIVE.includes(have.state)) await db.query(`UPDATE ahead_items SET state = 'coming', line_on = NULL, updated_at = now() WHERE id = $1`, [have.id]); continue; }
    if (it.state === 'hidden') { if (have) { await db.query(`UPDATE ahead_items SET state = 'hidden', updated_at = now() WHERE id = $1`, [have.id]); await closeOwn(db, have, 'cancelled', 'Marked not useful in Ahead.'); } continue; }
    let task = have && have.task_id ? { id: have.task_id, own: have.own_task } : null;
    if (it.state !== 'passed' && !it.snoozed_until) { task = await taskFor(db, it, have); if (task.made) out.tasks_made++; else if (!task.own) out.tasks_used++; }
    const { rows: [row] } = await db.query(
      `INSERT INTO ahead_items (slug, period, state, owner_staff_id, expected_on, deadline_on, facts, task_id, own_task) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)
       ON CONFLICT (slug, period) DO UPDATE SET state = EXCLUDED.state, owner_staff_id = EXCLUDED.owner_staff_id, expected_on = EXCLUDED.expected_on, deadline_on = EXCLUDED.deadline_on,
         facts = EXCLUDED.facts, task_id = EXCLUDED.task_id, own_task = EXCLUDED.own_task, done_on = NULL, updated_at = now() RETURNING *`,
      [it.slug, it.period, it.state, it.owner, it.expected_on, it.deadline_on, JSON.stringify({ ...it.facts, title: it.title, link: it.link, area: it.area }), task ? task.id : null, !!(task && task.own)]);
    it.row = row; out.seen++;   // passed: its task is left for a person to close, because Wren may simply not have seen it done
  }
  // one line a person a day: the most pressing thing that has not already led the list for a week
  const taken = new Set();
  for (const it of w.items.filter(i => i.row && ['late', 'soon', 'going'].includes(i.state) && !i.snoozed_until)) {
    const close = it.deadline_on && w.ctx.openDaysTo(w.today, it.deadline_on) <= BELL_OPEN_DAYS, again = ymd(it.row.line_on) === w.today;
    if (taken.has(it.owner) || (it.row.line_days >= LINE_DAYS && !close && !again)) continue;
    taken.add(it.owner);
    if (!again) await db.query('UPDATE ahead_items SET line_on = $2, line_days = line_days + 1 WHERE id = $1', [it.row.id, w.today]);
    out.line[it.owner] = it.row.id;
  }
  await db.query('UPDATE ahead_items SET line_on = NULL WHERE line_on = $1 AND NOT (id = ANY($2::int[]))', [w.today, Object.values(out.line)]);
  return out;
}

/** Today's line for one person, or null. Read by day-plan, the calm Today view and the day in blocks. */
async function lineFor(db, staffId, today) {
  try {
    if (!(await isEnabled(db)) || await away(db)) return null;
    const { rows: [r] } = await db.query(`SELECT * FROM ahead_items WHERE owner_staff_id = $1 AND line_on = $2::date AND state IN ('soon', 'going', 'late') AND (snoozed_until IS NULL OR snoozed_until <= $2::date) LIMIT 1`, [Number(staffId), today]);
    if (!r) return null;
    const it = shape(r), no = it.facts.steps.filter(x => !x.ok).map(x => x.text);
    const text = r.wording && r.wording_hash === hash(opening(it)) ? `Ahead: ${r.wording}${no.length ? ` ${cap(no[0])}.` : ''}` : lineText(it);
    return { id: r.id, text, task_id: r.task_id, link: it.facts.link || null };
  } catch (_) { return null; }   // the morning plan never fails because of Ahead
}
const away = (db) => require('../away').awayToday(db);   // off by itself on the day back

// ── the bell: at most one a day for each person, only for a deadline that is close ───────────────────────────────────
async function bell(db, opts = {}) {
  const ctx = opts.ctx || await context(db, opts), out = { rung: 0, why: null };
  if (ctx.shut(ctx.today)) return { ...out, why: 'closed' };
  if (await away(db)) return { ...out, why: 'away' };
  const { rows } = await db.query(
    `SELECT * FROM ahead_items WHERE state IN ('soon', 'going', 'late') AND nudged_at IS NULL AND deadline_on >= $1::date AND (snoozed_until IS NULL OR snoozed_until <= $1::date) ORDER BY deadline_on, id`, [ctx.today]);
  const { rows: rang } = await db.query(`SELECT DISTINCT owner_staff_id AS id FROM ahead_items WHERE (nudged_at AT TIME ZONE 'Europe/London')::date = $1::date`, [ctx.today]);
  const told = new Set(rang.map(r => Number(r.id)));
  for (const r of rows) {
    const it = shape(r), job = J.JOBS.find(j => j.slug === r.slug), left = ctx.openDaysTo(ctx.today, it.deadline_on);
    if (!job || told.has(Number(it.owner)) || left > BELL_OPEN_DAYS || job.rings === null) continue;
    let other = false; for (const k of job.rings) other = other || await S.isOn(db, k);
    if (other) continue;                                                          // another part of Wren already reminds people about this one
    const quiet = opts.quiet || require('../../services/notification-dispatcher').quietHoursCheck;
    if ((await quiet(db, it.owner)).quiet) { out.why = 'quiet hours'; continue; }   // tried again on the next beat, the same day
    const { rows: [mark] } = await db.query('UPDATE ahead_items SET nudged_at = $2 WHERE id = $1 AND nudged_at IS NULL RETURNING id', [r.id, ctx.now]);   // first, so it can never ring twice
    if (!mark) continue;
    await db.query(`INSERT INTO notifications (recipient_type, recipient_id, category, title, body, link, related_table, related_id, priority)
                    VALUES ('staff', $1, 'ahead', $2, $3, '/today.html#ahead', 'ahead_items', $4, 'normal')`,
      [it.owner, `${cap(it.facts.thing)}: ${left <= 0 ? 'the date is today' : `${left} open day${left === 1 ? '' : 's'} left`}`, sentence(it).slice(0, 600), r.id]);
    told.add(Number(it.owner)); out.rung++;
  }
  return out;
}

// ── listening ────────────────────────────────────────────────────────────────────────────────────────────────────────
async function feedback(db, { slug, period, answer, by, today }) {
  if (!ANSWERS.includes(answer)) throw err(400, 'That is not one of the answers.');
  if (!J.JOBS.some(j => j.slug === slug)) throw err(404, 'That job is not one Ahead looks at.');
  const { rows: [r] } = await db.query('SELECT * FROM ahead_items WHERE slug = $1 AND period = $2', [slug, String(period || '')]);
  if (!r && answer !== 'show_again') throw err(404, 'That one is not on the list.');
  const day = today || S.londonYmd(new Date());
  await db.query('INSERT INTO ahead_feedback (slug, period, staff_id, answer) VALUES ($1, $2, $3, $4)', [slug, r ? r.period : '-', by, answer]);
  if (answer === 'done') { await db.query(`UPDATE ahead_items SET state = 'done', done_on = $2, line_on = NULL, updated_at = now() WHERE id = $1`, [r.id, day]); await closeOwn(db, r, 'done', 'Marked done in Ahead.'); }
  if (answer === 'not_useful') { await db.query(`UPDATE ahead_items SET state = 'hidden', line_on = NULL, updated_at = now() WHERE id = $1`, [r.id]); await closeOwn(db, r, 'cancelled', 'Marked not useful in Ahead.'); }
  if (answer === 'later' || answer === 'too_early') {
    const ctx = await context(db, { today: day });
    let until = day; for (let i = 0; i < LATER_OPEN_DAYS; i++) until = ctx.openOnOrAfter(addDays(until, 1));
    const usual = ymd(r.expected_on);
    if (answer === 'too_early' && usual > until) until = usual;
    await db.query('UPDATE ahead_items SET snoozed_until = $2, line_on = NULL, updated_at = now() WHERE id = $1', [r.id, until]);
    return { ok: true, answer, until };
  }
  return { ok: true, answer };
}

/** For the page: what is on now, what is coming, what has been learnt, what else Wren has noticed. */
let _page = { at: 0, key: '', v: null };
// where each job's date is read from, so nobody has to take Ahead's word for it
const READ_FROM = { invoices: 'the date on the bills', payroll: 'the pay day in Settings', headcount: 'the funding portal dates in Wren', newsletter: 'the newsletters sent from Wren', reports: 'the term dates in Wren',
  'two-year-checks': 'the term dates and birthdays in Wren', menus: 'the menu plan', 'term-start': 'the term dates in Wren', 'bank-matching': 'the bank matching done in Wren' };
function sourceOf(slug, basis, times) {
  const from = READ_FROM[slug] || 'the calendar in Wren';
  if (basis === 'habit') return `the last ${times} times this was done, and ${from}`;
  if (basis === 'rhythm') return `the year's plan of jobs (Rhythm), and ${from}`;
  return from;
}
async function page(db, opts = {}) {
  const today = opts.today || S.londonYmd(new Date()), key = `${today}|${opts.schema || ''}`;
  if (!opts.fresh && _page.v && _page.key === key && Date.now() - _page.at < 5 * 60000) return _page.v;
  const w = await work(db, { today }), { rows } = await db.query('SELECT * FROM ahead_items');
  const row = new Map(rows.map(r => [`${r.slug}|${r.period}`, r]));
  const show = (it) => { const r = row.get(`${it.slug}|${it.period}`); const lead = r && r.wording && r.wording_hash === hash(opening(it)) ? r.wording : opening(it);
    return { slug: it.slug, period: it.period, state: it.state, title: it.title, lead, expected_on: it.expected_on, deadline_on: it.deadline_on, link: it.link, task_id: r ? r.task_id : null, snoozed_until: it.snoozed_until, basis: it.facts.basis, times: it.facts.times, source: sourceOf(it.slug, it.facts.basis, it.facts.times),
      last: it.facts.last_on ? { on: it.facts.last_on, words: say(it.facts.last_on), took: it.facts.took ? span(it.facts.took) : null } : null, steps: it.facts.steps, screens: it.facts.screens.filter(s => !s.opened) }; };
  let also = []; try { also = await noticed(db, w.ctx); } catch (e) { console.error('[ahead] noticed:', e.message); }
  const v = { today, now: w.items.filter(i => ['late', 'going', 'soon', 'passed'].includes(i.state)).map(show), coming: w.items.filter(i => i.state === 'coming').map(show),
    // one list in time order: what is late or passed has the earliest date, so it comes first by itself
    items: w.items.filter(i => ['late', 'going', 'soon', 'passed', 'coming'].includes(i.state)).sort((a, b) => (a.expected_on < b.expected_on ? -1 : a.expected_on > b.expected_on ? 1 : a.slug < b.slug ? -1 : 1)).map(show),
    learnt: w.learnt.map(l => ({ ...l, words: learntWords(l) })), noticed: also };
  _page = { at: Date.now(), key, v };
  return v;
}
/** "Usually 3 to 8 days before the 1st (last 4 times). Luck would do that about 1 in 30." */
function learntWords(l) {
  if (l.cycle == null) return 'Goes by the calendar, not by habit.';
  if (!l.times) return 'Wren has not seen this done yet, so it goes by the date.';
  if (!l.habit) return l.times < L.MIN_TIMES ? `Seen ${l.times === 1 ? 'once' : 'twice'}: too few to call a habit, so it goes by the date.` : `Done ${l.times} times, on days too spread out to call a habit, so it goes by the date.`;
  const d = (n) => (n === 0 ? 'on the day' : `${Math.abs(n)} day${Math.abs(n) === 1 ? '' : 's'} ${n < 0 ? 'before' : 'after'}`);
  const WD = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], what = { payroll: 'pay day', headcount: 'the portal closes', reports: 'the end of term', 'two-year-checks': 'the end of term' }[l.slug] || 'the 1st of its month';
  const when = l.cycle === 5 ? (l.from === l.to ? `Usually on a ${WD[l.usual]}` : `Usually ${WD[l.from]} to ${WD[l.to]}`) : l.from === l.to ? `Usually ${d(l.usual)}${l.usual ? ' ' + what : ''}` : `Usually between ${d(l.from)} and ${d(l.to)}${l.to ? ' ' + what : ''}`;
  return `${when} (last ${l.times} times${l.changed ? '; it used to be different' : ''}).`;
}
const forget = () => { _page = { at: 0, key: '', v: null }; };

/** The 5-minute beat (src/jobs/automation-runner.js). Once each open day: look and word. In working hours: the bell. */
async function beat(db, opts = {}) {
  if (!(await isEnabled(db))) return { enabled: false };
  const now = opts.now || new Date(), today = S.londonYmd(now), hm = R.londonHm(now), out = { enabled: true };
  if (isWeekend(today) || hm < LOOK_AFTER) return out;
  if ((await S.getSetting(db, 'ahead_looked_on', '')) !== today) {
    const ctx = await context(db, { now });
    if (ctx.shut(today)) return { ...out, closed: true };
    await S.setSetting(db, 'ahead_looked_on', today);   // first, so a failing look is not retried every five minutes
    out.look = await look(db, { now }); forget();
    out.worded = await word(db, { model: opts.model }).catch(() => null);
  }
  if (hm >= BELL_FROM && hm < BELL_TO && (await S.getSetting(db, 'ahead_bell_on', '')) !== today) {
    const { rows } = await db.query(`SELECT 1 FROM ahead_items WHERE state IN ('soon', 'going', 'late') AND nudged_at IS NULL AND deadline_on BETWEEN $1::date AND $1::date + 10 LIMIT 1`, [today]);
    if (!rows.length) { await S.setSetting(db, 'ahead_bell_on', today); return out; }
    await look(db, { now }); forget();                    // it may have been done since this morning
    out.bell = await bell(db, { now, quiet: opts.quiet });
    if (out.bell.why !== 'quiet hours') await S.setSetting(db, 'ahead_bell_on', today);
  }
  return out;
}

module.exports = { KEY, isEnabled, context, readJob, work, noticed, look, lineFor, bell, feedback, page, beat, word, wordingOk, opening, sentence, lineText, learntWords, span, say, forget, shape, away,
  ANSWERS, BELL_OPEN_DAYS, LINE_DAYS, MUTE_AFTER, BELL_FROM, BELL_TO };
