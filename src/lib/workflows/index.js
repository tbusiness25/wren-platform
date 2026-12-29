'use strict';
/**
 * workflows/index.js — 24 Dec 2026. Wren Workflows: the one engine. When something happens → if it matters → then do this.
 * Decision: wren-docs/decisions/2026-12-25-wren-workflows-replace-n8n.md
 *
 * HOW IT WORKS, in five lines
 *   · Every minute: ask each switched-on workflow's source what has come up (sources.js), and write one automation_runs
 *     row for each new thing. The database allows one row per thing per workflow, so asking twice is harmless.
 *   · Then take the runs that are due, one at a time, and do ONE step in ONE transaction together with its log row.
 *     Two servers, a restart, a pulled plug: either the step and its log both happened, or neither did.
 *   · A step that fails is tried again after 1, 5, 30 and 120 minutes, then the managers are told and it waits for them.
 *   · Anything that would leave the building stops in outward.js until a named manager approves those exact words.
 *   · The dry run asks the same questions about real past dates inside a READ ONLY transaction and only says what it would do.
 *
 * It needs nothing but Wren's own database: no Hermes, no internet, no AI. Off until settings.workflows_enabled is 'true'.
 */
const fs = require('fs');
const path = require('path');
const C = require('./clock');
const SRC = require('./sources');
const ST = require('./steps');
const P = require('./people');
const O = require('./outward');

const RETRY_MINUTES = [1, 5, 30, 120];
const STORM = 40;                 // more than this many starts at once is probably a mistake: hold it and ask
const BUDGET_MS = 45000;          // one beat never hogs the server
const MAX_STEPS = 15;
const DAY = 86400000;
const { err, tx } = O;

const setting = async (db, key, dflt) => { const { rows: [r] } = await db.query('SELECT value FROM settings WHERE key = $1', [key]); return r && r.value != null ? String(r.value).replace(/^"|"$/g, '').trim() : dflt; };
const isOn = async (db) => ['true', 'on', '1', 'yes'].includes((await setting(db, 'workflows_enabled', 'false')).toLowerCase());

// ═══ setting itself up ══════════════════════════════════════════════════════
const _ready = new Map();
/** Is the engine's schema here? If not, apply it (additive, one at a time). false = it could not, so stay quiet. */
async function ensure(db) {
  const k = process.env.PG_SCHEMA || 'ladn';
  if (_ready.get(k)) return true;
  const here = async (c) => (await c.query(`SELECT to_regclass('automation_changes') IS NOT NULL AS t, EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'automation_runs' AND column_name = 'occurrence_key') AS c`)).rows[0];
  try {
    let h = await here(db);
    if (!(h.t && h.c)) {
      await tx(db, async (c) => {
        await c.query(`SELECT pg_advisory_xact_lock(hashtext('workflows-schema:' || current_schema()))`);
        h = await here(c);
        if (!(h.t && h.c)) await c.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
      });
      console.log(`[workflows] set up in ${k}`);
    }
    await adoptForms(db);
    _ready.set(k, true); return true;
  } catch (e) {
    if (e.code !== '25006' && _ready.get(k) !== null) console.error('[workflows] not set up here:', e.message);
    _ready.set(k, null); return false;
  }
}

/** The old per-form workflows (module_workflows) become ordinary workflows, switched OFF. Its web calls do not come across. */
async function adoptForms(db) {
  if (!(await db.query(`SELECT to_regclass('module_workflows') AS t`)).rows[0].t) return;
  const { rows } = await db.query(`SELECT w.*, m.name AS form FROM module_workflows w JOIN modules m ON m.id = w.module_id WHERE w.trigger = 'on_submit' AND w.action_type <> 'webhook'
    AND NOT EXISTS (SELECT 1 FROM automations a WHERE a.template_key = 'form:' || w.id)`);
  for (const w of rows) {
    const cfg = w.config || {};
    const step = w.action_type === 'ai_summary' ? { kind: 'summary' }
      : w.action_type === 'create_record' && cfg.target_module_id ? { kind: 'form', module_id: cfg.target_module_id, fields: { ...(cfg.default_data || {}), ...Object.fromEntries(Object.entries(cfg.field_map || {}).map(([a, b]) => [b, `{${a}}`])) } }
        : { kind: 'tell', who: 'managers', title: `“${w.form}” has been filled in`, text: 'Open the form to read it.' };
    await db.query(`INSERT INTO automations (name, title, kind, template_key, trigger, conditions, steps, enabled) VALUES ($1, $1, 'workflow', $2, $3, '[]', $4, false) ON CONFLICT DO NOTHING`,
      [w.name, 'form:' + w.id, JSON.stringify({ type: 'record', source: 'custom_form', params: { module_id: w.module_id } }), JSON.stringify([ST.clean(step)])]);
  }
}

// ═══ what a workflow is ═════════════════════════════════════════════════════
const FREQ = { daily: 'day', weekly: 'week', monthly: 'month', quarterly: 'quarter', yearly: 'year' };
/** A stored row → { trigger, conditions, steps }. The July 2026 recipes were a schedule and one action: the same thing, said the old way. */
function shape(a) {
  const d = { id: a.id, name: a.name, description: a.description || '', enabled: !!a.enabled, template_key: a.template_key || a.recipe_key || null, trigger: a.trigger, conditions: a.conditions || [], steps: a.steps };
  if (d.trigger && d.steps) return d;
  const s = a.schedule || {};
  d.trigger = { type: 'time', every: FREQ[s.freq] || 'month', time: C.isTime(s.time) ? s.time : '09:00', dow: s.dow, dom: s.dom, month: s.month, if_closed: 'next_open' };
  if (a.kind === 'survey_send') {
    d.steps = [{ kind: 'survey', recipe: a.recipe_key }];
    if (a.recipe_key === 'starter_survey_send') d.trigger = { type: 'record', source: 'child_starts', params: {}, days: 42, dir: 'after', time: '08:00' };
    if (a.recipe_key === 'leaver_survey_send') d.trigger = { type: 'record', source: 'child_leaves', params: {}, days: 7, dir: 'before', time: '08:00' };
  } else if (a.kind === 'task') d.steps = [{ kind: 'task', who: 'managers', title: a.title || a.name, note: a.body || '', due_days: 3, priority: 'medium' }];
  else if (a.audience === 'parents') d.steps = [{ kind: 'task', who: 'managers', title: a.title || a.name, note: `Send this to families from Messages when you are ready:\n\n${a.body || ''}`, due_days: 3, priority: 'medium' }];
  else d.steps = [{ kind: 'tell', who: a.audience === 'staff' ? 'everyone' : 'managers', title: a.title || a.name, text: a.body || '' }];
  d.steps = d.steps.map(ST.clean).filter(Boolean);
  return d;
}

function cleanTrigger(t) {
  const x = t && typeof t === 'object' ? t : {};
  if (x.type === 'time') {
    const o = { type: 'time', every: C.EVERY.includes(x.every) ? x.every : 'week', time: C.isTime(x.time) ? x.time : '08:00', if_closed: ['run', 'skip', 'next_open'].includes(x.if_closed) ? x.if_closed : 'next_open' };
    if (o.every === 'week') o.dow = Math.min(Math.max(Math.trunc(Number(x.dow)), 0), 6) || 0;
    if (['month', 'quarter', 'year'].includes(o.every)) o.dom = x.dom === 'last' ? 'last' : Math.min(Math.max(Math.trunc(Number(x.dom)) || 1, 1), 31);
    if (o.every === 'year') o.month = Math.min(Math.max(Math.trunc(Number(x.month)) || 1, 1), 12);
    if (o.every === 'once') o.day = C.isDay(x.day) ? x.day : null;
    return o;
  }
  const s = SRC.SOURCES[x.source]; const o = { type: 'record', source: x.source, params: ST.cleanParams(x.source, x.params) };
  if (s && s.type === 'date') {
    o.days = Math.min(Math.max(Math.trunc(Number(x.days === undefined ? s.days : x.days)) || 0, 0), 365);
    o.dir = ['before', 'after'].includes(x.dir) ? x.dir : s.dir; if (!o.days) o.dir = 'after';
    o.time = C.isTime(x.time) ? x.time : '08:00';
  }
  return o;
}
/** Everything wrong with it, in plain words. Empty = it can be saved. */
function problems(d) {
  const b = []; const t = d.trigger || {}; const src = t.type === 'record' ? SRC.SOURCES[t.source] : null;
  if (!d.name) b.push('Give it a name.');
  if (t.type === 'record' && !src) b.push('Choose what starts it.');
  if (t.type === 'time' && t.every === 'once' && !t.day) b.push('Choose the day.');
  if (src && src.key === 'custom_form' && !(t.params.module_id > 0)) b.push('Choose which form starts it.');
  for (const c of d.conditions || []) b.push(...ST.badCond(c, src));
  if (!(d.steps || []).length) b.push('Add at least one thing for it to do.');
  if ((d.steps || []).length > MAX_STEPS) b.push(`Keep it to ${MAX_STEPS} steps.`);
  (d.steps || []).forEach((s, i) => { const k = ST.KINDS[s.kind]; for (const p of k ? k.check(s, src) : ['That step is not one Wren knows.']) b.push(`Step ${i + 1}: ${p}`); });
  const last = (d.steps || [])[(d.steps || []).length - 1];
  if (last && ['wait', 'check'].includes(last.kind)) b.push(`The last step is “${ST.KINDS[last.kind].label}”, and nothing comes after it.`);
  return [...new Set(b)];
}
function tidy(d) {
  const t = cleanTrigger(d.trigger); const src = t.type === 'record' ? SRC.SOURCES[t.source] : null;
  return { name: ST.clip(d.name, 120), description: ST.clip(d.description, 400), trigger: t, steps: (Array.isArray(d.steps) ? d.steps : []).slice(0, 40).map(ST.clean).filter(Boolean),
    conditions: src ? (Array.isArray(d.conditions) ? d.conditions : []).slice(0, 6).map((c) => (c && c.fact ? { fact: ST.clip(c.fact, 60), op: ST.clip(c.op, 10), value: ST.clip(c.value, 120) } : null)).filter(Boolean) : [] };
}

/** When → if → then, as sentences. */
function sentences(d, look = {}) {
  const t = d.trigger || {}; const src = t.type === 'record' ? SRC.SOURCES[t.source] : null;
  let when;
  if (t.type === 'time') when = `${cap(C.say(t))}${t.if_closed === 'next_open' && !['day', 'weekday'].includes(t.every) ? ', or the next day you are open' : t.if_closed === 'run' ? '' : ', when you are open'}`;
  else if (!src) when = 'Nothing chosen yet';
  else {
    let what = src.label;
    if (src.key === 'certificate' && (t.params.kinds || []).length) what = `${list(t.params.kinds.map((k) => (src.params[0].options.find((o) => o.value === k) || {}).label), 'or')} runs out`;
    if (src.key === 'child_age') what = `a child reaches ${t.params.months || 24} months`;
    if (src.key === 'term') what = `a term ${t.params.which === 'end' ? 'ends' : 'starts'}`;
    if (src.key === 'custom_form') what = `the form “${look.formName ? look.formName(t.params.module_id) : t.params.module_id}” is filled in`;
    const near = what === src.label && src.near;
    when = src.type === 'event' ? cap(what) : t.days ? `${ST.plural(t.days, 'day')} ${t.dir} ${near || what}` : near ? `On ${near}` : `On the day ${what.replace(/^it is /, 'of ')}`;
  }
  const ctx = { words: sample(src), src, day: null, assistant: look.assistant, formName: look.formName };
  return { when, ifs: (d.conditions || []).map((c) => cap(ST.sayCond(c, src))), then: (d.steps || []).map((s) => (ST.KINDS[s.kind] ? ST.KINDS[s.kind].say(s, ctx) : 'An old step')) };
}
const cap = ST.tidy;
const list = (a, word = 'and') => (a.length > 1 ? a.slice(0, -1).join(', ') + ` ${word} ` + a[a.length - 1] : a[0] || '');
const sample = (src) => ({ who: src && src.subject === 'staff' ? '[their name]' : src && src.subject === 'child' ? '[child number]' : `[the ${(src && src.subject) || 'thing'}]`, date: '[the date]', days: '[days]', today: '[today]', nursery: '[your nursery]', ref: '[number]', child: '[child’s first name]', parent: '[parent’s first name]', name: '[their name]',
  ...Object.fromEntries(((src && src.facts) || []).map((f) => [f.key, `[${f.label}]`])) });

// ═══ looking for things to start ════════════════════════════════════════════
async function closures(db, from, to) {
  try { const X = require('../closures'); const m = await X.loadClosures(db, from, to); return (day) => X.isClosedOn(m, day); }
  catch (_) { return (day) => [0, 6].includes(C.dowOf(day)); }
}

/**
 * What has come up for one workflow, up to `now`. Same question for the real thing and for the dry run:
 *   real    { now, since }          only what is still true, and nothing from before it was switched on
 *   dry     { from, to, dry:true }  everything whose moment falls in that window, whether or not it has been sorted since
 * → [{ key, at, day, row }]
 */
async function comingUp(db, d, o) {
  const t = d.trigger || {}; const to = o.dry ? o.to : o.now;
  if (t.type === 'time') {
    const daily = ['day', 'weekday'].includes(t.every);
    const from = o.dry ? o.from : new Date(Math.max(o.since.getTime(), to.getTime() - (daily ? 1.5 : 7) * DAY));
    const l = C.occurrences(t, from, to, o.closed).map((x) => ({ key: x.key, at: x.at, day: x.day, row: {} }));
    return o.dry ? l : l.slice(-1);        // Wren was off for a week: Monday's job runs once, not once for each day missed
  }
  const src = SRC.SOURCES[t.source]; if (!src) return [];
  const ask = (f) => (o.cache ? cached(o.cache, JSON.stringify([t.source, t.params, f]), () => SRC.fetch(db, t.source, t.params, f)) : SRC.fetch(db, t.source, t.params, f));
  const starts = (r) => o.dry || (r.starts === undefined ? r.live : r.starts);
  if (src.type === 'event') {
    return (await ask({ since: o.dry ? o.from : o.since, until: to })).filter(starts).map((r) => ({ key: r.okey, at: new Date(r.at), day: C.dayOf(new Date(r.at)), row: r }));
  }
  const n = t.dir === 'before' ? -t.days : t.days; const moment = (r) => C.at(C.addDays(r.day, n), t.time);
  let f;
  if (o.dry) f = { from: C.addDays(C.dayOf(o.from), -n), to: C.addDays(C.dayOf(to), -n) };
  else if (t.dir === 'before') f = { from: C.dayOf(to), to: C.addDays(C.dayOf(to), t.days) };              // still ahead of us, however late we are
  else f = { from: C.addDays(C.dayOf(o.since), -n), to: C.addDays(C.dayOf(to), -n) };
  return (await ask(f)).filter(starts).map((r) => ({ key: r.okey, at: moment(r), day: r.day, row: r }))
    .filter((x) => x.at <= to && (o.dry ? x.at > o.from : t.dir === 'before' || x.at > o.since));
}
async function cached(m, k, fn) { if (!m.has(k)) m.set(k, fn()); return m.get(k); }

function sinceOf(a, now) {
  const on = a.active_from ? new Date(a.active_from).getTime() : now.getTime();
  return new Date(Math.max(on, Math.min(a.checked_at ? new Date(a.checked_at).getTime() : now.getTime(), now.getTime() - 7 * DAY)));
}
const passes = (d, row) => (d.conditions || []).every((c) => ST.holds(c, row));

/** Why this run exists, in one line. */
function whyOf(d, x) {
  const t = d.trigger; const src = SRC.SOURCES[t.source];
  if (t.type === 'time') return `${cap(C.say(t))}.`;
  const who = SRC.who(t.source, x.row); const what = x.row.what && x.row.what !== who ? ` (${x.row.what})` : '';
  if (src.type === 'event') return `${cap(src.label)}: ${who}${what}, on ${C.longDay(x.day)}.`;
  return `${cap(src.label)}: ${who}${what}, ${C.longDay(x.day)}.`;
}
function factsOf(d, x) {
  const { id, okey, at, live, starts, day, ...facts } = x.row || {}; const t = d.trigger;   // eslint-disable-line no-unused-vars
  return { ...facts, day: x.day, _source: t.source || null, _params: t.params || {}, _type: t.type };
}

async function start(db, now, o = {}) {
  const { rows } = await db.query(`SELECT * FROM automations WHERE enabled AND archived_at IS NULL AND held_at IS NULL ${o.only ? 'AND id = ' + Number(o.only) : ''} ORDER BY id`);
  const cache = new Map(); const out = { looked: 0, started: 0, held: 0, problems: 0 };
  const closed = await closures(db, C.addDays(C.dayOf(now), -45), C.addDays(C.dayOf(now), 45));
  for (const a of rows) {
    out.looked++;
    try {
      const d = shape(a);
      if (!a.active_from) { await db.query('UPDATE automations SET active_from = $2 WHERE id = $1', [a.id, now]); a.active_from = now; }
      const list_ = (await comingUp(db, d, { now, since: sinceOf(a, now), closed, cache })).filter((x) => passes(d, x.row));
      let fresh = list_;
      if (list_.length) {
        const { rows: had } = await db.query('SELECT occurrence_key FROM automation_runs WHERE automation_id = $1 AND occurrence_key = ANY($2::text[])', [a.id, list_.map((x) => x.key)]);
        const seen = new Set(had.map((r) => r.occurrence_key)); fresh = list_.filter((x) => !seen.has(x.key));
      }
      if (fresh.length > STORM && !o.force) {
        const { rowCount } = await db.query('UPDATE automations SET held_at = $2, held_count = $3 WHERE id = $1 AND held_at IS NULL', [a.id, now, fresh.length]);
        if (rowCount) for (const p of await P.managers(db)) await P.bell(db, { id: p.id, category: 'workflow', title: `“${a.name}” is on hold`, body: `It wanted to start ${fresh.length} times at once, so Wren stopped and is asking you first.`, link: '/roost/automations.html#w-' + a.id });
        out.held++; continue;
      }
      const src = SRC.SOURCES[d.trigger.source]; const steps = JSON.stringify(d.steps);
      for (const x of fresh) {
        const { rowCount } = await db.query(`INSERT INTO automation_runs (automation_id, occurrence_key, status, subject_type, subject_id, facts, steps, why, step_no, next_at, ran_at)
          VALUES ($1, $2, 'running', $3, $4, $5, $6, $7, 1, $8, $8) ON CONFLICT (automation_id, occurrence_key) WHERE occurrence_key IS NOT NULL DO NOTHING`,
        [a.id, x.key, src ? src.subject : null, x.row.id || null, JSON.stringify(factsOf(d, x)), steps, whyOf(d, x), now]);
        out.started += rowCount;
      }
      await db.query('UPDATE automations SET checked_at = $2, problem = NULL WHERE id = $1', [a.id, now]);
    } catch (e) {
      if (e.code === '25006') throw e;
      out.problems++;
      await db.query('UPDATE automations SET problem = $2 WHERE id = $1', [a.id, e.notHere ? e.message : 'Wren could not look this up: ' + ST.clip(e.message, 200)]).catch(() => {});
      if (!e.notHere) console.error(`[workflows] #${a.id} could not look: ${e.message}`);
    }
  }
  return out;
}

// ═══ doing the steps ════════════════════════════════════════════════════════
function contextOf(run, name, now, extra) {
  const f = run.facts || {}; const src = f._source ? SRC.SOURCES[f._source] : null; const today = C.dayOf(now);
  const who = src ? SRC.who(f._source, { ...f, id: run.subject_id }) : '';
  const facts = Object.fromEntries(Object.entries(f).filter(([k]) => !k.startsWith('_') && k !== 'day'));
  return { run, n: run.step_no, name, now, today, src, source: f._source, subject: { type: run.subject_type, id: run.subject_id }, day: f.day || null,
    words: { ...facts, who, date: C.longDay(f.day || today), days: f.day ? String(Math.abs(C.daysBetween(today, f.day))) : '', today: C.longDay(today), ref: run.subject_id ? String(run.subject_id) : '', nursery: extra.nursery },
    closed: extra.closed, assistant: extra.assistant, formName: extra.formName,
    look: async (db) => { if (!src) return null; try { return (await SRC.fetch(db, f._source, f._params, { id: run.subject_id })).find((r) => r.okey === run.occurrence_key) || null; } catch (e) { if (e.notHere) return null; throw e; } } };
}
async function surroundings(db, now) {
  const day = C.dayOf(now);
  return { closed: await closures(db, C.addDays(day, -45), C.addDays(day, 400)), nursery: (await setting(db, 'nursery_name', '')) || (await setting(db, 'setting_name', '')) || 'the nursery', assistant: await ST.assistantHere(db).catch(() => false), formName: await formNames(db) };
}
async function formNames(db) {
  const m = new Map(); try { for (const r of (await db.query('SELECT id, name FROM modules')).rows) m.set(r.id, r.name); } catch (_) { /* no forms here */ }
  return (id) => m.get(Number(id)) || 'a form that is no longer there';
}

/** One step of one run, all or nothing. → null when there is nothing due. onStep is the tests' way in, called before the commit. */
async function oneStep(pool, now, around, onStep) {
  let run = null;
  try {
    return await tx(pool, async (db) => {
      const { rows: [r] } = await db.query(`SELECT r.*, a.name FROM automation_runs r JOIN automations a ON a.id = r.automation_id
        WHERE r.status IN ('running', 'waiting') AND r.next_at <= $1 AND a.enabled AND a.archived_at IS NULL ORDER BY r.next_at, r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`, [now]);
      if (!r) return null;
      run = r;
      const steps = Array.isArray(r.steps) ? r.steps : []; const step = steps[r.step_no - 1];
      if (!step) {
        const { rows: [l] } = await db.query('SELECT said FROM automation_run_steps WHERE run_id = $1 ORDER BY step_no DESC LIMIT 1', [r.id]);
        await finish(db, r, 'done', l ? l.said : 'Nothing to do.', now); return { run: r.id, finished: true };
      }
      const { rows: [open] } = await db.query(`SELECT * FROM automation_run_steps WHERE run_id = $1 AND step_no = $2`, [r.id, r.step_no]);
      const ctx = contextOf(r, r.name, now, around); if (open && open.state === 'open') ctx.open = open;
      const kind = ST.KINDS[step.kind]; if (!kind) throw new Error('That step is not one Wren knows.');
      const x = await kind.run(db, step, ctx);
      const state = x.end ? 'stopped' : x.open ? 'open' : 'done';
      const { rowCount: logged } = await db.query(`INSERT INTO automation_run_steps (run_id, step_no, kind, state, said, ref_type, ref_id, detail, at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (run_id, step_no) DO UPDATE SET state = EXCLUDED.state, said = EXCLUDED.said, detail = automation_run_steps.detail || EXCLUDED.detail, at = EXCLUDED.at WHERE automation_run_steps.state IN ('open', 'failed')`,
      [r.id, r.step_no, step.kind, state, x.said, x.ref ? x.ref[0] : null, x.ref ? x.ref[1] : null, JSON.stringify(x.detail || {}), now]);
      if (!logged) throw Object.assign(new Error('done already'), { already: true });   // second lock: a step with a finished log row is undone, not done twice
      if (x.end) await finish(db, r, 'done', x.said, now);
      else if (x.open && x.again) await db.query(`UPDATE automation_runs SET status = 'waiting', next_at = $2, attempts = 0 WHERE id = $1`, [r.id, x.again]);
      else if (x.open) await db.query(`UPDATE automation_runs SET status = 'needs_person', next_at = NULL, attempts = 0 WHERE id = $1`, [r.id]);
      else await db.query(`UPDATE automation_runs SET status = $2, step_no = step_no + 1, next_at = $3, attempts = 0, last_error = NULL WHERE id = $1`, [r.id, x.until ? 'waiting' : 'running', x.until || now]);
      if (onStep) await onStep(r, step, db);
      return { run: r.id, kind: step.kind };
    });
  } catch (e) {
    if (e.already) return { run: run.id, kind: 'already' };
    if (!run || e.code === '25006') throw e;
    await failed(pool, run, e, now);
    return { run: run.id, failed: true };
  }
}
async function finish(db, run, status, said, now) {
  await db.query(`UPDATE automation_runs SET status = $2, next_at = NULL, finished_at = $3, result = $4, ok = $5 WHERE id = $1`, [run.id, status, now, said, status !== 'failed']);
  await db.query(`UPDATE automations SET last_run_at = $2, last_result = $3 WHERE id = $1`, [run.automation_id, now, ST.clip(said, 300)]);
}
async function failed(pool, run, e, now) {
  const why = ST.clip(e.message, 300); const n = run.attempts + 1; const wait = RETRY_MINUTES[n - 1];
  console.error(`[workflows] run ${run.id} step ${run.step_no} failed (${n}): ${why}`);
  await tx(pool, async (db) => {
    // only if it is still where we left it: another server may have managed it meanwhile
    const { rows: [cur] } = await db.query(`SELECT id FROM automation_runs WHERE id = $1 AND step_no = $2 AND attempts = $3 AND status IN ('running', 'waiting') FOR UPDATE`, [run.id, run.step_no, run.attempts]);
    if (!cur) return;
    if (wait) { await db.query(`UPDATE automation_runs SET attempts = $2, last_error = $3, next_at = $4 WHERE id = $1`, [run.id, n, why, new Date(now.getTime() + wait * 60000)]); return; }
    const said = `This step did not work after ${n} tries, so it stopped here and the managers were told.`;
    await db.query(`INSERT INTO automation_run_steps (run_id, step_no, kind, state, said, detail, at) VALUES ($1, $2, $3, 'failed', $4, $5, $6)
      ON CONFLICT (run_id, step_no) DO UPDATE SET state = 'failed', said = EXCLUDED.said, detail = EXCLUDED.detail, at = EXCLUDED.at`, [run.id, run.step_no, (run.steps[run.step_no - 1] || {}).kind || 'unknown', said, JSON.stringify({ error: why }), now]);
    await db.query(`UPDATE automation_runs SET attempts = $2, last_error = $3 WHERE id = $1`, [run.id, n, why]);
    await finish(db, run, 'failed', said, now);
    for (const p of await P.managers(db)) await P.bell(db, { id: p.id, category: 'workflow', title: `“${run.name}” got stuck`, body: 'One step did not work after five tries. Open it to see which, then try again or stop it.', link: '/roost/automations.html#run-' + run.id });
  });
}

async function advance(pool, now, o = {}) {
  const around = o.around || await surroundings(pool, now); const t0 = Date.now(); const out = { steps: 0, finished: 0, failed: 0 };
  while (Date.now() - t0 < (o.budget || BUDGET_MS)) {
    const r = await oneStep(pool, now, around, o.onStep);
    if (!r) break;
    if (r.finished) out.finished++; else if (r.failed) out.failed++; else out.steps++;
  }
  return out;
}

/** One beat. Safe to call from two servers at once, or twice in a row. */
async function beat(pool, o = {}) {
  const now = o.now || new Date();
  if (!(await ensure(pool))) return { off: 'not set up' };
  await O.sweepStuck(pool, now);
  if (!(await isOn(pool))) return { off: 'switched off' };
  const s = await start(pool, now, o); const a = await advance(pool, now, o);
  return { ...s, ...a };
}

let _timer = null; let _busy = false; let _last = '';
function startBeat(getPool, every = 60000) {
  if (_timer || process.env.WORKFLOWS_DISABLED === 'true') return;
  const go = async () => {
    if (_busy) return; _busy = true;
    try { const r = await beat(getPool()); _last = ''; if (r.started || r.held || r.failed || r.finished) console.log(`[workflows] started ${r.started}, steps ${r.steps}, finished ${r.finished}, held ${r.held}, failed ${r.failed}`); }
    catch (e) { if (e.code !== '25006' && e.message !== _last) console.error('[workflows] beat:', e.message); _last = e.message; }
    finally { _busy = false; }
  };
  setTimeout(go, 25000).unref(); _timer = setInterval(go, every); _timer.unref();
  console.log('[workflows] engine started (looks every minute; does nothing until it is switched on)');
}

// ═══ the dry run ════════════════════════════════════════════════════════════
/** What would have happened between two days. Real records, one READ ONLY transaction: the database refuses any write. */
async function tryOut(pool, raw, { from, to, now = new Date(), limit = 30 }) {
  const d = tidy(raw); const bad = problems({ ...d, name: d.name || 'x' });
  if (bad.length) throw Object.assign(err(400, bad[0]), { problems: bad });
  if (!C.isDay(from) || !C.isDay(to) || from > to || C.daysBetween(from, to) > 400) throw err(400, 'Choose two dates, up to a year apart.');
  const c = await pool.connect();
  try {
    await c.query('BEGIN TRANSACTION READ ONLY'); await c.query(`SET LOCAL statement_timeout = '20s'`);
    const around = await surroundings(c, now); const span = await closures(c, C.addDays(from, -45), C.addDays(to, 45));
    let all;
    try { all = await comingUp(c, d, { dry: true, from: C.at(from, '00:00'), to: C.at(C.addDays(to, 1), '00:00'), closed: span }); }
    catch (e) { if (e.notHere) throw err(400, e.message); throw e; }
    all.sort((a, b) => a.at - b.at);
    const src = SRC.SOURCES[d.trigger.source]; const yes = all.filter((x) => passes(d, x.row)); const no = all.filter((x) => !passes(d, x.row));
    const items = [];
    for (const x of yes.slice(-limit)) {
      const run = { id: 0, automation_id: 0, step_no: 1, subject_type: src ? src.subject : null, subject_id: x.row.id || null, facts: factsOf(d, x), occurrence_key: x.key };
      let day = C.dayOf(x.at); const steps = []; let ended = false;
      for (const s of d.steps) {
        if (ended) break;
        const ctx = contextOf(run, d.name, C.at(day, '12:00'), around); const line = { day, kind: s.kind, says: ST.KINDS[s.kind].say(s, ctx) };
        if (s.kind === 'wait') { let w = s.until ? C.addDays(x.day, s.until === 'after' ? s.days : -s.days) : C.addDays(day, s.days); let n = 0; while (span(w) && n++ < 31) w = C.addDays(w, 1); if (w > day) day = w; line.says += `, so until ${C.longDay(day)}`; }
        if (s.kind === 'check') { const ok = ST.holds(s, x.row); line.says += ok ? '. As things stand today, yes' : '. As things stand today, no, so it would finish here'; ended = !ok; }
        if (s.kind === 'draft') { const r = await O.recipient(c, s.to, { ...run, source: d.trigger.source }); line.note = [s.channel === 'email' ? (r.emails.length ? `${ST.plural(r.emails.length, 'address', 'addresses')} on record.` : 'There is no email address on record for them.') : '', ...r.notes].filter(Boolean).join(' '); }
        steps.push(line);
      }
      items.push({ at: x.at, day: C.dayOf(x.at), why: whyOf(d, x), sorted_since: src && src.still ? !x.row.live : false, future: x.at > now, steps });
    }
    return { from, to, total: yes.length, shown: items.length, left_out: no.length, items: items.reverse(), left_out_why: no.length ? (d.conditions || []).map((q) => cap(ST.sayCond(q, src))) : [],
      note: 'Worked out from your records as they are today. Nothing was made, sent or changed.', storm: yes.length > STORM };
  } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); }
}

/** For the switch-on screen: what would start within the minute, and what has already gone by. */
async function ifSwitchedOn(pool, a, now = new Date()) {
  const d = shape(a); const closed = await closures(pool, C.addDays(C.dayOf(now), -45), C.addDays(C.dayOf(now), 45)); const src = SRC.SOURCES[d.trigger.source];
  const { rows: had } = await pool.query('SELECT occurrence_key FROM automation_runs WHERE automation_id = $1 AND occurrence_key IS NOT NULL', [a.id]); const seen = new Set(had.map((r) => r.occurrence_key));
  const ok = (l) => l.filter((x) => passes(d, x.row) && !seen.has(x.key));
  const straight = ok(await comingUp(pool, d, { now, since: now, closed }));
  const past = d.trigger.type === 'record' && src && src.still && (src.type === 'event' || d.trigger.dir === 'after') ? ok(await comingUp(pool, d, { now, since: new Date(now.getTime() - CATCH_UP_DAYS * DAY), closed })) : [];
  const next = d.trigger.type === 'time' ? (C.occurrences(d.trigger, now, new Date(now.getTime() + 370 * DAY), await closures(pool, C.dayOf(now), C.addDays(C.dayOf(now), 400)))[0] || null) : null;
  return { straight_away: straight.length, examples: straight.slice(0, 5).map((x) => whyOf(d, x)), already: past.length, already_examples: past.slice(0, 5).map((x) => whyOf(d, x)), next: next ? next.at : null, storm: STORM };
}
const CATCH_UP_DAYS = 60;

// ═══ saving, switching, answering ═══════════════════════════════════════════
const get = async (db, id) => { const { rows: [a] } = await db.query('SELECT * FROM automations WHERE id = $1 AND archived_at IS NULL', [Number(id) || 0]); if (!a) throw err(404, 'That workflow is no longer there.'); return a; };
const note = (db, id, by, what) => db.query('INSERT INTO automation_changes (automation_id, staff_id, what) VALUES ($1, $2, $3)', [id, by || null, what]);

async function save(pool, id, raw, by, extra = {}) {
  const d = tidy(raw); const bad = problems(d);
  if (bad.length) throw Object.assign(err(400, bad[0]), { problems: bad });
  return tx(pool, async (db) => {
    const vals = [d.name, d.description || null, JSON.stringify(d.trigger), JSON.stringify(d.conditions), JSON.stringify(d.steps), by || null];
    if (!id) {
      const { rows: [a] } = await db.query(`INSERT INTO automations (name, title, body, kind, trigger, conditions, steps, created_by, updated_by, enabled, template_key) VALUES ($1, $1, $2, 'workflow', $3, $4, $5, $6, $6, false, $7) RETURNING *`, [...vals, extra.template_key || null]);
      await note(db, a.id, by, extra.template_key ? 'Made from a ready-made workflow' : 'Made'); return a;
    }
    const old = await get(db, id); const o = shape(old); const moved = JSON.stringify(o.trigger) !== JSON.stringify(d.trigger);
    const { rows: [a] } = await db.query(`UPDATE automations SET name = $1, title = $1, body = $2, kind = 'workflow', trigger = $3, conditions = $4, steps = $5, updated_by = $6, updated_at = now(), problem = NULL, held_at = NULL, held_count = NULL,
      active_from = CASE WHEN $8 THEN now() ELSE active_from END WHERE id = $7 RETURNING *`, [...vals, old.id, moved]);
    await note(db, a.id, by, 'Changed' + (moved ? ' (what starts it)' : '') + '. Runs already under way keep the steps they started with'); return a;
  });
}
async function switchOn(pool, id, by, { catchUp = false, now = new Date() } = {}) {
  const a = await get(pool, id); const d = shape(a); const bad = problems(d); if (bad.length) throw Object.assign(err(400, bad[0]), { problems: bad });
  const clash = await require('./templates').clash(pool, d.template_key); if (clash && clash.stop) throw err(409, clash.text);
  await pool.query(`UPDATE automations SET enabled = true, active_from = $2, checked_at = NULL, held_at = NULL, held_count = NULL, problem = NULL, trigger = $3, steps = $4, updated_at = now(), updated_by = $5 WHERE id = $1`,
    [a.id, catchUp ? new Date(now.getTime() - CATCH_UP_DAYS * DAY) : now, JSON.stringify(d.trigger), JSON.stringify(d.steps), by || null]);
  await note(pool, a.id, by, 'Switched on' + (catchUp ? ', including what is already past' : '')); return get(pool, id);
}
async function switchOff(pool, id, by) { const a = await get(pool, id); await pool.query('UPDATE automations SET enabled = false, held_at = NULL, held_count = NULL, updated_at = now(), updated_by = $2 WHERE id = $1', [a.id, by || null]); await note(pool, a.id, by, 'Switched off'); return get(pool, id); }
async function remove(pool, id, by) {
  const a = await get(pool, id);
  await tx(pool, async (db) => {
    await db.query('UPDATE automations SET enabled = false, archived_at = now(), updated_by = $2 WHERE id = $1', [a.id, by || null]);
    await db.query(`UPDATE automation_runs SET status = 'stopped', next_at = NULL, finished_at = now(), result = 'The workflow was deleted.' WHERE automation_id = $1 AND status IN ('running', 'waiting', 'needs_person')`, [a.id]);
    await db.query(`UPDATE automation_approvals SET status = 'no', decided_by = $2, decided_at = now(), reason = 'The workflow was deleted' WHERE automation_id = $1 AND status IN ('waiting', 'failed')`, [a.id, by || null]);
    await note(db, a.id, by, 'Deleted. Its log is kept');
  });
}
/** "Yes, start all 312": the hold is lifted for this one pass only. */
async function release(pool, id, by, now = new Date()) { const a = await get(pool, id); if (!a.held_at) throw err(409, 'It is not on hold.'); await pool.query('UPDATE automations SET held_at = NULL, held_count = NULL WHERE id = $1', [a.id]); await note(pool, a.id, by, `Let ${a.held_count} start at once`); return start(pool, now, { only: a.id, force: true }); }
async function stopRun(pool, runId, by, now = new Date()) {
  return tx(pool, async (db) => {
    const { rows: [r] } = await db.query('SELECT * FROM automation_runs WHERE id = $1 FOR UPDATE', [Number(runId) || 0]);
    if (!r || !['running', 'waiting', 'needs_person', 'failed'].includes(r.status)) throw err(409, 'It has already finished.');
    const said = `Stopped by ${await P.nameOf(db, by)}.`;
    await db.query(`UPDATE automation_approvals SET status = 'no', decided_by = $2, decided_at = $3, reason = 'The workflow was stopped' WHERE run_id = $1 AND status IN ('waiting', 'failed')`, [r.id, by, now]);
    await db.query(`UPDATE automation_run_steps SET state = 'stopped' WHERE run_id = $1 AND state IN ('open', 'failed')`, [r.id]);
    await finish(db, r, 'stopped', said, now); return { ok: true, message: said };
  });
}
async function retryRun(pool, runId, by, now = new Date()) {
  const { rowCount } = await pool.query(`UPDATE automation_runs SET status = 'running', attempts = 0, next_at = $2, finished_at = NULL, ok = true WHERE id = $1 AND status = 'failed'`, [Number(runId) || 0, now]);
  if (!rowCount) throw err(409, 'Only one that got stuck can be tried again.');
  return { ok: true, message: 'It will try that step again within a minute.' };
}
async function setEnabled(pool, on, by) {
  await ensure(pool);
  await pool.query(`INSERT INTO settings (key, value) VALUES ('workflows_enabled', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [on ? 'true' : 'false']);
  await note(pool, null, by, on ? 'Workflows switched on for the whole nursery' : 'Workflows switched off for the whole nursery');
}

module.exports = { ensure, isOn, beat, start, advance, startBeat, tryOut, ifSwitchedOn, shape, tidy, problems, sentences, save, switchOn, switchOff, remove, release, stopRun, retryRun, setEnabled, get, formNames, surroundings, comingUp, STORM, RETRY_MINUTES, setting };
