'use strict';
/**
 * workflows/steps.js — 24 Dec 2026. What a workflow can DO. A fixed list: no code, no web addresses, no "call this".
 *
 * Each kind has:  check(step, src) → problems in plain words       (when it is saved)
 *                 say(step, ctx)   → "Make a task for …"            (the builder's sentence and the dry run)
 *                 run(db, step, ctx) → { said, … }                  (one database transaction with its log row)
 *
 * run() only ever writes to Wren's own tables, through the client it is given, so either the step AND its log row
 * both happened or neither did. That is what makes a crash in the middle harmless. The result says what comes next:
 *   {said}                     done, carry on now
 *   {said, until}              done, carry on at that time
 *   {said, open:true}          wait for a person (an approval was written)
 *   {said, open:true, again}   look at this same step again then (the assistant has the card)
 *   {said, end:true}           the workflow finishes here, on purpose
 */
const C = require('./clock');
const P = require('./people');
const O = require('./outward');
const SRC = require('./sources');

const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
const AREA = { staff: 'Staff & HR', children: 'Children & families', families: 'Children & families', money: 'Money', setting: 'Compliance & safeguarding' };
const clip = (s, n) => { const t = String(s == null ? '' : s).trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const plural = (n, one, many) => `${n} ${Number(n) === 1 ? one : many || one + 's'}`;

// ── words with gaps: {who} {date} {days} {today} {nursery} + the facts of that start ─────────────────────────
const BASE = ['who', 'date', 'days', 'today', 'nursery', 'ref'];
const FAMILY = ['child', 'parent', 'name'];
const GAP = /\{([a-z0-9_]+)\}/gi;
function fill(text, ctx, extra = {}) {
  return String(text || '').replace(GAP, (all, k) => {
    const key = k.toLowerCase(); const v = extra[key] !== undefined ? extra[key] : ctx.words[key];
    return v === undefined || v === null || v === '' ? all : String(v);
  });
}
function gaps(text, src, extra = []) {
  if (src && src.ownFacts) return [];
  const ok = new Set([...BASE, ...extra, ...((src && src.facts) || []).map((f) => f.key)]);
  return [...String(text || '').matchAll(GAP)].map((m) => m[1].toLowerCase()).filter((k) => !ok.has(k));
}
const badGaps = (texts, src, extra) => { const b = [...new Set(texts.flatMap((t) => gaps(t, src, extra)))]; return b.length ? [`Wren does not know what to put for ${b.map((k) => '{' + k + '}').join(', ')} here.`] : []; };

function badWho(who, src, { tell } = {}) {
  if (/^person:\d+$/.test(who || '')) return [];
  const a = P.AUDIENCES.find((x) => x.key === who && x.key !== 'person');
  if (!a) return ['Choose who.'];
  if (a.tellOnly && !tell) return ['A task needs one person or a small group, not everyone.'];
  if (a.needs && !(src && a.needs.includes(src.subject))) return [`This workflow is not about ${a.needs === 'staff' ? 'a member of staff' : 'a child'}, so there is no “${a.label}”.`];
  if (src && src.private === 'managers' && !P.PRIVATE_OK.includes(who)) return ['What starts this workflow is private, so it can only go to the managers, the deputy or the person it is about.'];
  return [];
}

// ── conditions ───────────────────────────────────────────────────────────────────────────────────────────────
const OPS = { is: 'is', is_not: 'is not', more: 'is more than', less: 'is less than', has: 'contains' };
const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
function holds(c, row) {
  if (c.still) return !!row.live;
  const v = row[c.fact]; const w = c.value;
  switch (c.op) {
    case 'is': return norm(v) === norm(w);
    case 'is_not': return norm(v) !== norm(w);
    case 'more': return v !== '' && v != null && Number(v) > Number(w);
    case 'less': return v !== '' && v != null && Number(v) < Number(w);
    case 'has': return norm(w) !== '' && norm(v).includes(norm(w));
    default: return false;
  }
}
function sayCond(c, src) {
  if (c.still) return (src && src.still) || 'it is still true';
  const f = ((src && src.facts) || []).find((x) => x.key === c.fact);
  if (f && f.type === 'yesno') return `${f.label}: ${norm(c.value) === 'yes' ? 'yes' : 'no'}`;
  return `${f ? f.label : c.fact} ${OPS[c.op] || 'is'} ${c.value}`;
}
function badCond(c, src) {
  if (!c || typeof c !== 'object') return ['That “if” is not complete.'];
  if (c.still) return src && src.still ? [] : ['This start has nothing to check again.'];
  if (!src) return ['An “if” needs something to look at. A set time has nothing.'];
  if (!src.ownFacts && !src.facts.some((f) => f.key === c.fact)) return ['Choose what to look at in the “if”.'];
  if (!OPS[c.op]) return ['Choose how to compare in the “if”.'];
  if (norm(c.value) === '') return ['Fill in the last part of the “if”.'];
  if (['more', 'less'].includes(c.op) && !Number.isFinite(Number(c.value))) return ['“More than” and “less than” need a number.'];
  return [];
}

/** A task is never due on a day the nursery is closed: it moves to the next open day, as a wait does. */
const dueDay = (ctx, n) => { let d = C.addDays(ctx.today, n); for (let i = 0; ctx.closed && ctx.closed(d) && i < 31; i++) d = C.addDays(d, 1); return d; };
const forWho = (r, who) => `${P.list(r.people)}${r.fell ? ` (nobody matched “${P.labelOf(who)}”, so it went to the managers)` : ''}`;
const link = (ctx) => '/roost/automations.html#run-' + ctx.run.id;

async function makeTask(db, ctx, { title, note, who, due_days, priority, assistant }) {
  const r = await P.resolve(db, who, ctx.subject); const owner = r.people[0] || null;
  const linked = { child: 'child', staff: 'staff' }[ctx.subject.type] || null;
  const t = await P.insert(db, 'tasks', {
    title: clip(title, 200), description: clip(note, 4000) || null, status: 'open', priority: PRIORITIES.includes(priority) ? priority : 'medium', due_date: dueDay(ctx, Number(due_days) || 0),
    owner_staff_id: owner ? owner.id : null, source: 'workflow', source_ref: `run:${ctx.run.id}:${ctx.n}`, linked_to: linked, linked_id: linked ? ctx.subject.id : null,
    category: 'nursery', area: AREA[(ctx.src && ctx.src.group) || 'setting'], action_kind: 'do', tags: assistant ? ['workflow', 'for-assistant'] : ['workflow'], board_status: assistant ? 'ready' : undefined,
  });
  if (owner) {
    if ((await P.columns(db, 'task_assignees')).size) await db.query(`INSERT INTO task_assignees (task_id, staff_id, via) VALUES ($1, $2, 'person') ON CONFLICT DO NOTHING`, [t.id, owner.id]);
    if (!assistant) await P.bell(db, { id: owner.id, category: 'task_assigned', title: 'New task: ' + clip(title, 150), body: `Due ${C.longDay(dueDay(ctx, Number(due_days) || 0))}. Made by the workflow “${ctx.name}”.`, link: '/tasks.html?task=' + t.id, table: 'tasks', ref: t.id });
  }
  return { task: t, r, owner };
}

/** Is there an assistant working the task board here? One switch, the board's own. No assistant is the normal case. */
async function assistantHere(db) {
  const { rows: [s] } = await db.query(`SELECT value FROM settings WHERE key = 'task_board_assistant_enabled'`);
  return !!s && ['on', 'true', '1', 'yes'].includes(String(s.value).replace(/"/g, '').trim().toLowerCase()) && (await P.columns(db, 'tasks')).has('board_status');
}

const KINDS = {
  // ── inside Wren ───────────────────────────────────────────────────────────
  task: {
    label: 'Make a task', hint: 'It goes on the task list with a due date.',
    fresh: { who: 'managers', title: '', note: '', due_days: 3, priority: 'medium' },
    check: (s, src) => [...(s.title ? [] : ['Say what the task is.']), ...badWho(s.who, src), ...badGaps([s.title, s.note], src), ...(Number(s.due_days) >= 0 && Number(s.due_days) <= 365 ? [] : ['The task needs a number of days, from 0 to 365.'])],
    say: (s, ctx) => `Make a task for ${P.labelOf(s.who)}: “${fill(s.title, ctx)}”, due ${Number(s.due_days) ? 'in ' + plural(s.due_days, 'day') : 'the same day'}`,
    async run(db, s, ctx) {
      const x = await makeTask(db, ctx, { ...s, title: fill(s.title, ctx), note: fill(s.note, ctx) });
      return { said: `Made a task for ${forWho({ people: x.r.people.slice(0, 1), fell: x.r.fell }, s.who)}: “${x.task.title}”, due ${C.longDay(dueDay(ctx, Number(s.due_days) || 0))}.`, ref: ['task', x.task.id] };
    },
  },
  tell: {
    label: 'Tell someone inside Wren', hint: 'A notification in Wren. Never an email or a text.',
    fresh: { who: 'managers', title: '', text: '' },
    check: (s, src) => [...(s.title ? [] : ['Say what to tell them.']), ...badWho(s.who, src, { tell: true }), ...badGaps([s.title, s.text], src)],
    say: (s, ctx) => `Tell ${P.labelOf(s.who)} in Wren: “${fill(s.title, ctx)}”`,
    async run(db, s, ctx) {
      const r = await P.resolve(db, s.who, ctx.subject);
      for (const p of r.people) await P.bell(db, { id: p.id, category: 'workflow', title: clip(fill(s.title, ctx), 200), body: clip(fill(s.text, ctx), 1000), link: null });
      return { said: `Told ${forWho(r, s.who)} in Wren: “${clip(fill(s.title, ctx), 200)}”.`, detail: { staff_ids: r.people.map((p) => p.id) } };
    },
  },
  form: {
    label: 'Fill in one of your forms', hint: 'Starts a form with what Wren already knows.', needsForms: true,
    fresh: { module_id: null, fields: {} },
    check: (s, src) => [...(Number(s.module_id) > 0 ? [] : ['Choose which form.']), ...badGaps(Object.values(s.fields || {}), src)],
    say: (s, ctx) => `Fill in the form “${ctx.formName ? ctx.formName(s.module_id) : 'form ' + s.module_id}”`,
    async run(db, s, ctx) {
      const { rows: [m] } = await db.query('SELECT id, name, fields FROM modules WHERE id = $1 AND is_active', [Number(s.module_id)]);
      if (!m) return { said: 'That form is no longer in use, so this step was skipped.' };
      const known = new Set((Array.isArray(m.fields) ? m.fields : []).map((f) => f && (f.key || f.id || f.name)).filter(Boolean));
      const data = Object.fromEntries(Object.entries(s.fields || {}).filter(([k, v]) => known.has(k) && String(v).trim()).map(([k, v]) => [k, clip(fill(v, ctx), 2000)]));
      const r = await P.insert(db, 'module_records', { module_id: m.id, entity_type: ['child', 'staff'].includes(ctx.subject.type) ? ctx.subject.type : null, entity_id: ['child', 'staff'].includes(ctx.subject.type) ? ctx.subject.id : null, data: JSON.stringify(data), submitted_portal: 'workflow' });
      return { said: `Started the form “${m.name}” with ${plural(Object.keys(data).length, 'answer')} filled in (record ${r.id}).`, ref: ['module_record', r.id] };
    },
  },
  report: {
    label: 'Make a list', hint: 'A report of what is coming up, ready to read or print.',
    fresh: { source: 'certificate', days: 60, params: {} },
    check: (s) => [...(SRC.SOURCES[s.source] ? [] : ['Choose what the list is of.']), ...(Number(s.days) >= 1 && Number(s.days) <= 366 ? [] : ['Choose how many days the list covers, from 1 to 366.'])],
    say: (s) => { const x = SRC.SOURCES[s.source] || {}; return `Make a list: ${x.label || 'nothing chosen'}, ${x.type === 'event' || x.dir === 'after' ? 'the last' : 'the next'} ${plural(s.days, 'day')}`; },
    async run(db, s, ctx) {
      const x = SRC.SOURCES[s.source]; const back = x.type === 'event' || x.dir === 'after'; const n = Number(s.days);
      const f = x.type === 'event' ? { since: C.at(C.addDays(ctx.today, -n), '00:00'), until: ctx.now } : back ? { from: C.addDays(ctx.today, -n), to: ctx.today } : { from: ctx.today, to: C.addDays(ctx.today, n) };
      let rows; try { rows = await SRC.fetch(db, s.source, s.params, f); } catch (e) { if (e.notHere) return { said: 'That part of Wren is not set up here, so no list was made.' }; throw e; }
      const lines = rows.filter((r) => r.live).map((r) => ({ who: SRC.who(s.source, r), day: r.day || C.dayOf(new Date(r.at)), what: ['what', 'review', 'bill', 'amount', 'room', 'term'].filter((k) => r[k] && r[k] !== SRC.who(s.source, r)).map((k) => (k === 'amount' ? '£' + r[k] : r[k])).join(', ') })).sort((a, b) => (a.day < b.day ? -1 : 1)).slice(0, 500);
      return { said: `Made a list of ${plural(lines.length, 'line')}: ${x.label}. Open it from here.`, detail: { list: { title: tidy(x.label), from: f.from || C.dayOf(f.since), to: f.to || ctx.today, lines } } };
    },
  },
  summary: {
    label: 'Write a short summary on the form', hint: 'Uses the AI in your own building. With none, this step is skipped.', formOnly: true,
    fresh: {},
    check: (s, src) => (src && src.key === 'custom_form' ? [] : ['Only a workflow that starts from one of your own forms can do this.']),
    say: () => 'Write a two-line summary on the form, with no names (skipped if there is no AI in the building)',
    async run(db, s, ctx) {
      const { rows: [r] } = await db.query('SELECT data FROM module_records WHERE id = $1', [ctx.subject.id]);
      if (!r) return { said: 'The form is no longer there, so there was nothing to summarise.' };
      const text = await summarise(r.data).catch(() => null);
      if (!text) return { said: 'There was no AI to write a summary, so this step was skipped.' };
      await db.query('UPDATE module_records SET ai_summary = $1 WHERE id = $2', [text, ctx.subject.id]);
      return { said: 'Wrote a short summary on the form.' };
    },
  },
  // ── leaves the building: written here, sent only by a person's approval (outward.js) ──────────────────────
  draft: {
    label: 'Write an email, letter or app message', hint: 'Wren writes it. Nothing goes until a manager has read it and approved it.', outward: true,
    fresh: { channel: 'email', to: 'family', subject: '', body: '' },
    check: (s, src) => {
      const fam = src && ['child', 'enquiry', 'waiting list entry', 'viewing'].includes(src.subject); const b = [];
      if (!['email', 'letter', 'app'].includes(s.channel)) b.push('Choose email, letter or app message.');
      if (s.to === 'family' && !fam) b.push('This workflow is not about a family, so there is nobody to write to.');
      else if (s.to === 'them' && !(src && src.subject === 'staff')) b.push('This workflow is not about a member of staff.');
      else if (!['family', 'them'].includes(s.to)) b.push('Choose who it is to.');
      if (s.channel === 'app' && !(src && src.subject === 'child' && s.to === 'family')) b.push('App messages can only go to the family of a child who is with you.');
      if (!s.subject) b.push('It needs a subject.'); if (!s.body) b.push('It needs some words.');
      return [...b, ...badGaps([s.subject, s.body], src, FAMILY)];
    },
    say: (s, ctx) => `Write ${{ email: 'an email', letter: 'a letter', app: 'an app message' }[s.channel] || 'an email'} to ${s.to === 'them' ? 'the person it is about' : 'the family'}: “${fill(s.subject, ctx)}”. It waits for a manager to approve it`,
    async run(db, s, ctx) {
      const r = await O.recipient(db, s.to, { ...ctx.run, source: ctx.source });
      const words = { child: r.words.child || undefined, parent: r.words.parent || undefined, name: r.words.name || undefined };
      const a = await P.insert(db, 'automation_approvals', {
        run_id: ctx.run.id, automation_id: ctx.run.automation_id, step_no: ctx.n, kind: s.channel, audience: r.audience, to_type: r.type, to_id: r.id, made_at: ctx.now,
        to_emails: s.channel === 'email' ? r.emails.join(',') : '', subject: clip(fill(s.subject, ctx, words), 200), body: clip(fill(s.body, ctx, words), 8000) });
      const what = O.WHAT[s.channel];
      await askManagers(db, ctx, `A ${what} is waiting for your yes`, `The workflow “${ctx.name}” has written ${what === 'email' ? 'an email' : 'a ' + what}. Nothing goes until it is approved.`);
      return { open: true, said: `Wrote ${what === 'email' ? 'an email' : 'a ' + what} to ${s.to === 'them' ? 'the person it is about' : 'the family'}. Waiting for a manager to approve it.${r.notes.length ? ' ' + r.notes.join(' ') : ''}`, ref: ['approval', a.id], detail: { notes: r.notes } };
    },
  },
  survey: {
    label: 'Send a survey', hint: 'One of the ready-made family surveys. A manager approves each run.', outward: true, templateOnly: true,
    fresh: { recipe: '' },
    check: (s) => (SURVEYS[s.recipe] ? [] : ['Choose which survey.']),
    say: (s) => `Send ${SURVEYS[s.recipe] || 'a survey'}. It waits for a manager to approve it`,
    async run(db, s, ctx) {
      const a = await P.insert(db, 'automation_approvals', { run_id: ctx.run.id, automation_id: ctx.run.automation_id, step_no: ctx.n, kind: 'survey', audience: 'families', to_type: 'survey', to_id: null, subject: s.recipe, body: `Send ${SURVEYS[s.recipe]}. Families who have already had it are left out.`, made_at: ctx.now });
      await askManagers(db, ctx, 'A survey is ready to go to families', `The workflow “${ctx.name}” is ready to send ${SURVEYS[s.recipe]}. Nothing goes until it is approved.`);
      return { open: true, said: `Got ${SURVEYS[s.recipe]} ready. Waiting for a manager to approve it.`, ref: ['approval', a.id] };
    },
  },
  // ── the ones that decide what happens next ────────────────────────────────
  wait: {
    label: 'Wait', hint: 'Then carry on. It lands on a day you are open.',
    fresh: { days: 7 },
    check: (s, src) => (s.until ? [...(src && src.type === 'date' ? [] : ['This start has no date to wait for. Wait a number of days instead.']), ...(Number(s.days) >= 0 && Number(s.days) <= 365 ? [] : ['Choose a number of days, from 0 to 365.'])] : Number(s.days) >= 1 && Number(s.days) <= 365 ? [] : ['Choose how many days to wait, from 1 to 365.']),
    say: (s, ctx) => (s.until ? `Wait until ${Number(s.days) ? plural(s.days, 'day') + (s.until === 'after' ? ' after' : ' before') : ''}${Number(s.days) ? ' the date' : 'the day itself'}${ctx.day ? ` (${C.longDay(waitDay(s, ctx))})` : ''}` : `Wait ${plural(s.days, 'day')}`),
    async run(db, s, ctx) {
      let day = waitDay(s, ctx); let n = 0;
      while (ctx.closed(day) && n++ < 31) day = C.addDays(day, 1);
      const until = C.at(day, C.isTime(s.time) ? s.time : '08:00');
      return until <= ctx.now ? { said: 'That day had already come, so there was nothing to wait for.' } : { said: `Waiting until ${C.longDay(day)}.`, until };
    },
  },
  check: {
    label: 'Carry on only if …', hint: 'Looks again. If it is no longer true, the workflow stops there.',
    fresh: { still: true },
    check: (s, src) => badCond(s, src),
    say: (s, ctx) => `Carry on only if ${sayCond(s, ctx.src)}`,
    async run(db, s, ctx) {
      const row = await ctx.look(db);
      const c = sayCond(s, ctx.src);
      if (row && holds(s, row)) return { said: `Checked: ${c}. Carrying on.` };
      return { end: true, said: row ? `Checked: it is no longer true that ${c}. Nothing more to do, so it finished here.` : `Checked: the record has changed or gone, so there is nothing more to do.` };
    },
  },
  approve: {
    label: 'Ask a person', hint: 'It stops until they say yes. If they say no, it ends there.',
    fresh: { who: 'managers', question: '' },
    check: (s, src) => [...(s.question ? [] : ['Write the question.']), ...badWho(s.who, src), ...badGaps([s.question], src)],
    say: (s, ctx) => `Ask ${P.labelOf(s.who)}: “${fill(s.question, ctx)}”, and wait for a yes`,
    async run(db, s, ctx) {
      const r = await P.resolve(db, s.who, ctx.subject); const q = clip(fill(s.question, ctx), 500);
      const a = await P.insert(db, 'automation_approvals', { run_id: ctx.run.id, automation_id: ctx.run.automation_id, step_no: ctx.n, kind: 'question', audience: 'internal', who: s.who, subject: q, body: '', made_at: ctx.now });
      for (const p of r.people) await P.bell(db, { id: p.id, category: 'workflow', title: q, body: `The workflow “${ctx.name}” is waiting for your answer.`, link: '/workflow-question.html?id=' + a.id });
      return { open: true, said: `Asked ${forWho(r, s.who)}: “${q}”. Waiting for an answer.`, ref: ['approval', a.id] };
    },
  },
  assistant: {
    label: 'Hand to the assistant', hint: 'A card on the task board for your assistant. With no assistant it is an ordinary task for a manager.',
    fresh: { title: '', note: '', days: 2, who: 'managers' },
    check: (s, src) => [...(s.title ? [] : ['Say what the assistant should do.']), ...badWho(s.who || 'managers', src), ...badGaps([s.title, s.note], src), ...(Number(s.days) >= 1 && Number(s.days) <= 30 ? [] : ['Give the assistant 1 to 30 days.'])],
    say: (s, ctx) => (ctx.assistant ? `Hand to the assistant: “${fill(s.title, ctx)}”. If it is not done in ${plural(s.days, 'day')} it goes to ${P.labelOf(s.who || 'managers')}` : `Make a task for ${P.labelOf(s.who || 'managers')}: “${fill(s.title, ctx)}” (there is no assistant here)`),
    async run(db, s, ctx) {
      if (!ctx.open) {
        const on = await assistantHere(db); const x = await makeTask(db, ctx, { title: fill(s.title, ctx), note: fill(s.note, ctx), who: s.who || 'managers', due_days: s.days, assistant: on });
        if (!on) return { said: `There is no assistant here, so ${x.owner ? x.owner.name : 'a manager'} has it as a task: “${x.task.title}”.`, ref: ['task', x.task.id] };
        return { open: true, again: new Date(ctx.now.getTime() + 10 * 60000), said: `Gave the assistant a card: “${x.task.title}”. Waiting for it.`, ref: ['task', x.task.id], detail: { give_up: C.at(C.addDays(ctx.today, Number(s.days)), '08:00') } };
      }
      const { rows: [t] } = await db.query('SELECT * FROM tasks WHERE id = $1', [ctx.open.ref_id]);
      if (!t || t.status === 'cancelled') return { said: 'The card was cancelled, so the workflow carried on without it.' };
      if (t.status === 'done') return { said: `The card “${t.title}” is done.` };
      if (new Date(ctx.open.detail.give_up) > ctx.now) return { open: true, again: new Date(ctx.now.getTime() + 10 * 60000), said: ctx.open.said };
      const r = await P.resolve(db, s.who || 'managers', ctx.subject); const p = r.people[0];
      if (t.board_status === 'ready' || t.board_status === 'blocked') await db.query('UPDATE tasks SET board_status = NULL, updated_at = $2 WHERE id = $1', [t.id, ctx.now]);
      if (p) await P.bell(db, { id: p.id, category: 'task_assigned', title: 'Now yours: ' + clip(t.title, 150), body: 'The assistant has not finished this in time, so it is back with you.', link: '/tasks.html?task=' + t.id, table: 'tasks', ref: t.id });
      return { said: `The assistant had not finished “${t.title}” in time, so it is now with ${p ? p.name : 'the managers'}.`, ref: ['task', t.id] };
    },
  },
};
const SURVEYS = {
  quarterly_survey_send: 'the quarterly family survey to every current family', starter_survey_send: 'the settling-in survey to families about six weeks in',
  leaver_survey_send: 'the leavers’ survey to families about to leave', leaver_intention_send: 'the “plans for September” question to families of older children', leaving_date_nudge_send: 'the “please confirm your last day” note to families moving to school',
};
/** The building's own model only (never an internet one: a form can be about a child). 25 seconds, then give up quietly. */
async function summarise(data) {
  const ai = require('../ai-models'); const model = ai.modelFor ? await ai.modelFor('summarise') : ai.model('fast');
  const r = await fetch(new URL('/api/generate', ai.host()), { method: 'POST', signal: AbortSignal.timeout(25000), headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, stream: false, think: false, keep_alive: -1, options: { num_ctx: ai.ctxFor(model) },
      prompt: `Summarise this nursery record in 2-3 plain English sentences. Do not include names. Focus on what happened and what was done.\n\nRecord: ${JSON.stringify(data)}` }) });
  if (!r.ok) return null;
  return clip((await r.json()).response, 1000) || null;
}
const tidy = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const waitDay = (s, ctx) => (s.until ? C.addDays(ctx.day || ctx.today, s.until === 'after' ? Number(s.days) : -Number(s.days)) : C.addDays(ctx.today, Number(s.days)));

async function askManagers(db, ctx, title, body) {
  for (const p of await P.managers(db)) await P.bell(db, { id: p.id, category: 'workflow', title, body, link: link(ctx) });
}

/** Keep only what each step kind knows about: nothing unexpected is ever stored or run. */
function clean(s) {
  const k = KINDS[s && s.kind]; if (!k) return null;
  const t = (v, n) => clip(String(v == null ? '' : v).replace(/\r/g, ''), n); const o = { kind: s.kind };
  for (const key of Object.keys(k.fresh)) {
    const v = s[key] === undefined ? k.fresh[key] : s[key];
    if (key === 'fields') o.fields = Object.fromEntries(Object.entries(v && typeof v === 'object' ? v : {}).slice(0, 60).filter(([a]) => /^[a-z0-9_-]{1,60}$/i.test(a)).map(([a, b]) => [a, t(b, 2000)]));
    else if (key === 'params') o.params = cleanParams(s.source, v);
    else if (['days', 'due_days', 'module_id'].includes(key)) o[key] = v === null || v === '' ? null : Math.trunc(Number(v));
    else if (key === 'still') continue;
    else o[key] = t(v, ['body', 'note'].includes(key) ? 6000 : key === 'text' ? 1000 : 300);
  }
  if (s.kind === 'wait' && ['before', 'after'].includes(s.until)) o.until = s.until;
  if (s.kind === 'wait' && C.isTime(s.time)) o.time = s.time;
  if (s.kind === 'check') { if (s.fact) Object.assign(o, { fact: t(s.fact, 60), op: t(s.op, 10), value: t(s.value, 120) }); else o.still = true; }
  return o;
}
function cleanParams(source, v) {
  const src = SRC.SOURCES[source]; const out = {}; const p = v && typeof v === 'object' ? v : {};
  for (const d of (src && src.params) || []) {
    let x = p[d.key] === undefined ? d.value : p[d.key];
    if (d.type === 'many') { x = (Array.isArray(x) ? x : []).filter((y) => d.options.some((z) => z.value === y)); if (x.length) out[d.key] = x; }
    else if (d.type === 'one') out[d.key] = d.options.some((z) => z.value === x) ? x : d.options[0].value;
    else if (x !== undefined && x !== null && x !== '') out[d.key] = Math.min(Math.max(Math.trunc(Number(x)) || 0, d.min || 0), d.max || 1e9);
  }
  return out;
}

module.exports = { KINDS, SURVEYS, OPS, PRIORITIES, BASE, FAMILY, fill, holds, sayCond, badCond, clean, cleanParams, assistantHere, plural, clip, tidy };
