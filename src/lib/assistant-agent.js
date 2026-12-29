'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const ai = require('./ai-models');
const policy = require('../../public/js/wren-agent-policy.js');
const { recordAudit } = require('../utils/audit');

// b720: the two models are purposes in ai-models.js ('tools' plans, 'vision' reads images), so one settings
// row (local_model_default / local_model_tools / local_model_vision) moves them. The feature's own rows
// assistant_agent_model / assistant_agent_vision_model still win when set.
const planDefault = () => ai.modelFor('tools');
const visionDefault = () => ai.modelFor('vision');
const MAX_STEPS = Math.max(5, Math.min(60, parseInt(process.env.ASSISTANT_AGENT_MAX_STEPS || '30', 10)));
const TEXT_CAP = 9000;
const ELS_CAP = 140;
const RUN_TTL_MS = 30 * 60 * 1000;
const READ_MONEY_INTENTS = new Set(['family_money', 'bill_check', 'wrong_bills', 'unpaid', 'funding_gaps', 'headcount', 'tfc', 'open_items']);

const clip = (v, n) => String(v == null ? '' : v).slice(0, n);
const one = (v, n) => clip(v, n).replace(/\s+/g, ' ').trim();

function localOrigin() {
  const { assertLocalHost } = require('./sovereign-model');
  return assertLocalHost(ai.host());
}

// ── settings ──────────────────────────────────────────────────────────────────────────────────────────────────
async function setting(db, key) {
  try { const { rows } = await db.query('SELECT value FROM settings WHERE key=$1', [key]); return rows[0] ? String(rows[0].value == null ? '' : rows[0].value).trim() : null; } catch (_) { return null; }
}
const okName = (v) => (v && /^[A-Za-z0-9._:\/-]{2,80}$/.test(v) ? v : null);
async function config(db) {
  const [plan, vision, enabled] = await Promise.all([setting(db, 'assistant_agent_model'), setting(db, 'assistant_agent_vision_model'), setting(db, 'assistant_agent_enabled')]);
  return {
    enabled: !/^(false|0|off|no)$/i.test(enabled || ''),     // absent = on; 'false' is the off switch
    planModel: okName(plan) || (await ai.ready(db).catch(() => null), planDefault()),
    visionModel: okName(vision) || visionDefault(),
  };
}
/** Paycheck is read-only unless a Payroll file pack (b675) is ticked and not yet uploaded. */
async function paycheckWritable(db) {
  try {
    const { rows } = await db.query(`SELECT 1 FROM signoff_packs WHERE kind='payroll_file' AND approved_at IS NOT NULL AND sent_at IS NULL AND held_reason IS NULL LIMIT 1`);
    return rows.length > 0;
  } catch (_) { return false; }
}

// ── the Roost page index (so "open the heating page" is one step, not a hunt through menus) ────────────────────
let _pages = null;
function pageIndex() {
  if (_pages) return _pages;
  const out = []; const seen = new Set();
  try {
    const src = fs.readFileSync(path.join(__dirname, '../../public/js/wren-shell-v2.js'), 'utf8');
    const re = /^\s*(?:'[\w-]+'|[\w-]+):\s*\{\s*id:\s*'([\w-]+)',\s*icon:\s*(?:'[^']*'|"[^"]*"),\s*label:\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")(?:,\s*href:\s*'([^']+)')?/gm;
    let m;
    while ((m = re.exec(src))) {
      const id = m[1]; if (seen.has(id)) continue; seen.add(id);
      const label = (m[2] || m[3] || '').replace(/\\(.)/g, '$1');
      out.push({ id, label, path: m[4] && m[4].startsWith('/') ? m[4] : `/admin/${id}` });
      // a section's tabs are pages too: /admin/<section>/<tab>
      if (!m[4]) {
        const rest = src.slice(m.index, src.indexOf('\n', m.index));
        const t = /tabs:\s*\[([^\]]*)\]/.exec(rest);
        if (t) for (const tab of t[1].split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter((x) => /^[\w-]+$/.test(x))) {
          out.push({ id: `${id}/${tab}`, label: `${label} › ${tab.replace(/-/g, ' ')}`, path: `/admin/${id}/${tab}` });
        }
      }
    }
  } catch (_) { /* no index: the model uses the links on the page */ }
  _pages = out;
  return out;
}

// ── the prompt ────────────────────────────────────────────────────────────────────────────────────────────────
const ACTIONS = ['click', 'type', 'select', 'scroll', 'navigate', 'read_table', 'look', 'money', 'wait', 'done', 'ask'];
const STEP_SCHEMA = {
  type: 'object',
  properties: {
    thought: { type: 'string', description: 'One short sentence: why this step.' },
    action: { type: 'string', enum: ACTIONS },
    ref: { type: 'integer' }, text: { type: 'string' }, url: { type: 'string' }, answer: { type: 'string' },
  },
  required: ['thought', 'action'],
};

// When the task has to end here (a button was left for the person, the steps ran out, it was going in circles),
// the model gets one turn to say what it did, and "done" is the only step it can give.
const FINISH_SCHEMA = { type: 'object', properties: { thought: { type: 'string' }, action: { type: 'string', enum: ['done'] }, answer: { type: 'string' } }, required: ['action', 'answer'] };

let _system = null;
function systemPrompt() {
  if (_system) return _system;
  const pages = pageIndex();
  _system = [
    'You are Wren Assistant. You drive a web browser on Wren, the management system of Your Nursery, for the manager who is watching. You run on the nursery\'s own computer.',
    'Each turn you get: the TASK, the STEPS SO FAR, any NOTES, and the PAGE as it is now (its text, and a numbered list of things you can click or type into). Reply with ONE next step as JSON: {"thought": "...", "action": "...", ...}.',
    '',
    'ACTIONS',
    '- click: {"action":"click","ref":N} press or follow item N.',
    '- type: {"action":"type","ref":N,"text":"..."} replace what is in text box N.',
    '- select: {"action":"select","ref":N,"text":"option"} choose in drop-down N.',
    '- scroll: {"action":"scroll","text":"down"} down, up, top or bottom. Use it when the page text was cut short.',
    '- navigate: {"action":"navigate","url":"/path"} go to a Wren page. Use a path from WREN PAGES or a link on the page.',
    '- read_table: {"action":"read_table","ref":0} read table number 0 (the first) in full.',
    '- look: {"action":"look","text":"what to look for"} take a picture of the page and describe it. Only when the text does not tell you (a chart, a colour, a layout).',
    '- money: {"action":"money","text":"question"} ask Wren\'s own invoice and funding records, for example "Is the December bill right for child 123?" or "What does child 123 owe and why?". Use this for any question about a bill, a balance or funding: it is exact, the page may not be.',
    '- wait: {"action":"wait"} the page is still loading.',
    '- done: {"action":"done","answer":"..."} the task is finished. Put the full answer for the manager in "answer".',
    '- ask: {"action":"ask","answer":"question"} you cannot go on without the manager telling you something.',
    '',
    'RULES',
    '- One step at a time. Look at the PAGE before you choose: refs change every turn.',
    '- If the answer is already in the PAGE text or the NOTES, finish with done. Do not wander.',
    '- When the task says find, open or show something, bring it up on the page (navigate to it) before you finish, so the manager can see it. A NOTE may list the pages to open.',
    '- Go straight to a page with navigate when WREN PAGES lists it. Do not hunt through menus.',
    '- You may press any button the task needs. The browser itself asks the manager first when a button saves, and leaves anything that sends, pays, deletes, publishes or signs for the manager to press. So never refuse and never ask in "ask" for permission to press. If STEPS SO FAR says a step was "NOT pressed" or "NOT done", do not try it again: finish with done and say what is left for them to do.',
    '- A reply or message about a bill, a balance or funding: first ask "money" about that child (use the child or the bill the page names), then put the exact figures from its NOTE in the words you type (what is owed, the due date). Never write such a reply from memory or without the figures.',
    '- Write a reply or a draft yourself, with a type step into the reply box. Do not press a page button that writes, suggests or generates one for you.',
    '- A draft only exists once it is typed into the box on the page (a type step). Words that are only in your "answer" are not a draft.',
    '- "Draft" means type it and stop. Never press Send for a draft. Then finish with done: say where the draft is, what it says in one or two lines, and that it has not been sent.',
    '- When a type step is "done", the box holds ALL of what you typed, even though the PAGE shows only how it starts. Type into a box once. Do not type the same box again unless the words must change.',
    '- Never type a password, a PIN or a code. If the page asks for one, finish with done and say the manager must sign in.',
    '- Do not repeat a step that failed twice. Try another way or finish and say what stopped you.',
    '- When a NOTE from the invoice and funding records answers the question, give its figures exactly as written (the bill, what it should be, the difference, what is paid). Do not press buttons on the page to check it again.',
    '- In "answer": plain UK English, short sentences, the answer first. Only what the page or the NOTES said. Refer to a child as the page does. You are talking to the manager: say "you", never "the manager".',
    '',
    'WHERE THINGS ARE',
    '- Messages between parents and the nursery: Comms › messaging = /admin/communications/messaging. The newest thread is at the top. Open a thread to read it and to find its reply box.',
    '- Emails from parents: Comms › inbox = /admin/communications/inbox.',
    '- One child\'s bills, payments and funding: ask "money" first; its NOTE lists the page to open.',
    '- Heating and radiators: /heating.html. Repairs: /repairs.html.',
    '',
    'WREN PAGES (Roost). "Name = path":',
    pages.map((p) => `${p.label} = ${p.path}`).join('\n'),
  ].join('\n');
  return _system;
}

function renderPage(page) {
  if (!page || !page.url) return 'PAGE NOW\n(no page is open)';
  let pathShown = page.url;
  try { const u = new URL(page.url); pathShown = u.host + u.pathname + u.search + u.hash; } catch (_) { /* as given */ }
  const els = (Array.isArray(page.elements) ? page.elements : []).slice(0, ELS_CAP).map((e) => {
    let line = `[${Number(e.ref)}] ${one(e.role || e.tag, 20)} "${one(e.name, 90)}"`;
    if (e.value) line += Number(e.value_len) > 60 ? ` (filled in, ${Number(e.value_len)} characters, starts: ${one(e.value, 60)}…)` : ` (now: ${one(e.value, 60)})`;
    if (e.checked === true) line += ' (ticked)'; else if (e.checked === false) line += ' (not ticked)';
    if (e.selected) line += ' (current)';
    if (e.href) line += ` -> ${one(e.href, 120)}`;
    return line;
  });
  return [
    'PAGE NOW',
    `Title: ${one(page.title, 160)}`,
    `Address: ${one(pathShown, 300)}`,
    page.has_password ? 'This page has a password box. Do not act on it.' : '',
    page.dialog ? `A pop-up is open: "${one(page.dialog, 120)}". The list below is what is in the pop-up.` : '',
    page.busy ? 'Part of the page is still loading. If what you need is not here yet, use wait.' : '',
    page.scroll && page.scroll.more ? 'There is more below. Scroll down to see it.' : '',
    page.tables ? `Tables on the page: ${Number(page.tables)}` : '',
    'TEXT:',
    clip(page.text, TEXT_CAP) + (page.truncated || String(page.text || '').length > TEXT_CAP ? '\n[cut short]' : ''),
    '',
    'THINGS YOU CAN USE:',
    els.length ? els.join('\n') : '(nothing to click or type into)',
  ].filter((l) => l !== '').join('\n');
}

function renderTurn(run, page) {
  const steps = run.history.length ? run.history.slice(-24).map((h) => `${h.n}. ${h.label} — ${h.result}`).join('\n') : '(none yet)';
  const notes = run.notes.length ? run.notes.slice(-6).map((n, i) => `NOTE ${i + 1} (${n.from}): ${n.text}`).join('\n\n') : '';
  return [`TASK: ${run.task}`, '', 'STEPS SO FAR:', steps, notes ? '\n' + notes : '', '', renderPage(page), '', 'Your next step, as JSON:'].join('\n');
}

// ── the model ─────────────────────────────────────────────────────────────────────────────────────────────────
async function chatJson(model, messages, { schema, maxTokens = 500, timeoutMs = 120000, signal } = {}) {
  const t0 = Date.now();
  const body = { model, stream: false, think: false, keep_alive: -1, messages, options: { num_ctx: ai.ctxFor(model), temperature: 0.1, num_predict: maxTokens } };
  if (schema) body.format = schema;
  const r = await fetch(localOrigin() + '/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`model HTTP ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(clip(j.error, 160));
  const out = { text: String((j.message && j.message.content) || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim(), ms: Date.now() - t0, prompt_tokens: j.prompt_eval_count || 0, out_tokens: j.eval_count || 0,
    prompt_ms: Math.round((j.prompt_eval_duration || 0) / 1e6), out_ms: Math.round((j.eval_duration || 0) / 1e6), load_ms: Math.round((j.load_duration || 0) / 1e6) };
  // timings only — never the prompt or the answer
  if (process.env.ASSISTANT_AGENT_DEBUG) console.log(`[assistant-agent] ${model} ${out.ms} ms: load ${out.load_ms}, prompt ${out.prompt_tokens} tok ${out.prompt_ms} ms, out ${out.out_tokens} tok ${out.out_ms} ms`);
  return out;
}

async function planStep(run, page, signal, mustFinish) {
  const messages = [{ role: 'system', content: systemPrompt() }, { role: 'user', content: renderTurn(run, page) + (mustFinish ? `\n\nThe task stops here: ${mustFinish} Reply with "done". In "answer" say what you did, what you found, and exactly what is left for the manager to do.` : '') }];
  let last = null; let ms = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    let r;
    // room for a whole typed reply or a long answer inside the step: a step cut off mid-text cannot be read (the second go gets more)
    try { r = await chatJson(run.planModel, messages, { schema: mustFinish ? FINISH_SCHEMA : STEP_SCHEMA, signal, maxTokens: attempt ? 3000 : 1500 }); }
    catch (e) {
      // one more go for a dropped connection or a busy model; never for a refused address or a Stop
      if ((signal && signal.aborted) || /REFUSED|not a URL/.test(e.message) || attempt >= 1) throw e;
      console.warn('[assistant-agent] model call failed, trying once more:', e.message);
      await new Promise((res) => setTimeout(res, 800)); continue;
    }
    ms += r.ms; last = r;
    try {
      const j = JSON.parse(r.text);
      if (j && ACTIONS.includes(j.action)) return { step: j, ms, prompt_tokens: r.prompt_tokens, out_tokens: r.out_tokens };
    } catch (_) { /* once more */ }
  }
  throw new Error('the model did not give a step I could read' + (last ? ` (${last.out_tokens} tokens)` : ''));
}

/** A picture of the page → words, on the local vision model. The picture is not kept. */
async function describePicture(run, imageB64, question) {
  const img = String(imageB64 || '').replace(/^data:image\/\w+;base64,/, '');
  if (!img || img.length > 8 * 1024 * 1024) return { ok: false, text: 'There was no picture to look at.', ms: 0 };
  try {
    const r = await chatJson(run.visionModel, [{ role: 'user', content: clip(question || 'Describe what is on this page.', 600) + '\nAnswer in a few short sentences. Only what you can see.', images: [img] }], { maxTokens: 400, timeoutMs: 120000 });
    return r.text ? { ok: true, text: clip(r.text, 2500), ms: r.ms } : { ok: false, text: 'The picture model gave no answer.', ms: r.ms };
  } catch (e) { return { ok: false, text: 'The picture model did not answer.', ms: 0 }; }
}

// ── runs ──────────────────────────────────────────────────────────────────────────────────────────────────────
const runs = new Map();
setInterval(() => { const cut = Date.now() - RUN_TTL_MS; for (const [id, r] of runs) if (r.touched < cut) runs.delete(id); }, 5 * 60 * 1000).unref();

function log(req, run, action, meta) {
  // The one place a step is written down. Keep field contents OUT of `meta` — see rule 3 at the top.
  recordAudit({ req, action, entity_type: 'assistant_agent', entity_id: run ? run.id : null, meta: Object.assign({ surface: run ? run.surface : undefined }, meta) }).catch(() => {});
}

function stepLabel(step, page) {
  const el = page && Array.isArray(page.elements) ? page.elements.find((e) => Number(e.ref) === Number(step.ref)) : null;
  const nm = el ? `"${one(el.name, 50)}"` : `item ${step.ref}`;
  switch (step.action) {
    case 'click': return `Press ${nm}`;
    case 'type': return `Type into ${nm}`;
    case 'select': return `Choose "${one(step.text, 40)}" in ${nm}`;
    case 'scroll': return `Scroll ${/^(up|top|bottom)$/.test(step.text || '') ? step.text : 'down'}`;
    case 'navigate': return `Go to ${one(step.url, 80)}`;
    case 'read_table': return 'Read the table';
    case 'look': return 'Look at the page';
    case 'money': return 'Check the invoice and funding records';
    case 'wait': return 'Wait for the page';
    case 'ask': return 'Ask you';
    default: return 'Finish';
  }
}

/** Resolve the model's url against the page, and refuse anything that is not Wren (or Paycheck). */
function resolveTarget(raw, page, own) {
  let target;
  try { target = new URL(String(raw || '').trim(), page && page.url ? page.url : undefined).href; } catch (_) { return { error: 'That is not an address I can open.' }; }
  if (!/^https?:/.test(target)) return { error: 'Only web pages.' };
  if (!policy.allowedUrl(target, own)) return { error: policy.WHY.off_list };
  return { target };
}

async function moneyAnswer(db, req, question) {
  let fin;
  try { fin = require('./finance-ai'); } catch (_) { return { ok: false, text: 'The money records tool is not on this server.' }; }
  const q = one(question, 400);
  const intent = fin.route(q);
  // A question the rules cannot place is still safe: with noModel it can only become "this family's account" or nothing.
  if (intent && !READ_MONEY_INTENTS.has(intent)) return { ok: false, text: 'Here I can only look money up (a bill, a balance, unpaid, funding). I cannot start a send, a re-issue or a chase from here: the manager does that in Wren Chat or on the Finance pages.' };
  try {
    const a = await fin.answer(db, q, { staffId: req.user.id, noModel: true });
    if (a && a.handled && !READ_MONEY_INTENTS.has(a.intent)) return { ok: false, text: 'Here I can only look money up.' };
    if (!a || !a.handled) return { ok: false, text: a && a.reason === 'not_allowed' ? 'This person is not on the list for money questions.' : 'The money records could not place that question. Ask it plainly with the child\'s number or name from the page, for example "What does child 123 owe and why?".' };
    // where the manager can see it: the tool's own links (a child's billing or funding tab)
    const links = (Array.isArray(a.links) ? a.links : []).filter((l) => l && /^\/[\w./?=&#%-]*$/.test(String(l.href || ''))).slice(0, 4).map((l) => `${one(l.label, 60)} = ${l.href}`);
    const hrefs = (Array.isArray(a.links) ? a.links : []).map((l) => String((l && l.href) || '')).filter((h) => /^\/[\w./?=&#%-]*$/.test(h));
    return { ok: true, text: clip(a.text, 3000) + (links.length ? '\nPages to open for this: ' + links.join(' ; ') : ''), intent: a.intent, hrefs };
  } catch (e) { return { ok: false, text: 'The money records did not answer.' }; }
}

/**
 * One call from the browser side. Returns what to do next. Never throws for a model failure: it answers
 * {state:'error'} so the browser side can say so and stop.
 *
 * body: { run_id?, task?, surface, page, last?: {outcome, error, note, confirmed, gate, ms}, image_b64?, table?, stop? }
 */
async function step(db, req, body) {
  const t0 = Date.now();
  const b = body || {};
  const own = String(req.headers['x-forwarded-host'] || req.get('host') || '').toLowerCase().replace(/:\d+$/, '');
  let run = b.run_id ? runs.get(String(b.run_id)) : null;
  if (b.run_id && (!run || run.userId !== req.user.id)) return { status: 404, body: { error: 'That task has ended. Ask again.' } };
  const page = b.page && typeof b.page === 'object' && b.page.url ? b.page : null;

  if (!run) {
    const task = one(b.task, 2000);
    if (!task) return { status: 400, body: { error: 'Tell me what to do.' } };
    const cfg = await config(db);
    if (!cfg.enabled) return { status: 403, body: { error: 'The assistant\'s "do it for me" is switched off (setting assistant_agent_enabled).' } };
    run = { id: crypto.randomBytes(9).toString('hex'), userId: req.user.id, task, surface: b.surface === 'roost' ? 'roost' : 'extension', planModel: cfg.planModel, visionModel: cfg.visionModel,
      chatId: null, history: [], notes: [], declined: new Set(), n: 0, pending: null, touched: Date.now(), startedAt: Date.now(), modelMs: 0, abort: null, stopped: false, repeats: new Map() };
    runs.set(run.id, run);
    if (typeof b._onStart === 'function') { try { run.chatId = await b._onStart(run); } catch (_) { run.chatId = null; } }
    log(req, run, 'create', { step: 0, action: 'start', path: page ? policy.logPath(page.url) : null, task_len: task.length, model: run.planModel });
  }
  run.touched = Date.now();

  // ── what happened to the step we handed out last time ──
  const pend = run.pending;
  if (pend) {
    const last = b.last && typeof b.last === 'object' ? b.last : { outcome: 'failed', error: 'no result came back' };
    const outcome = one(last.outcome, 30) || (last.error ? 'failed' : 'done');
    let result = outcome === 'done' ? 'done' : outcome === 'done_confirmed' ? 'done (the manager confirmed it)'
      : outcome === 'declined' ? 'NOT done: you asked and were told no'
      : outcome === 'handed_over' ? 'NOT pressed: it is left for the person you are talking to, to press themselves'
      : `did not work: ${one(last.error, 160) || outcome}`;
    if (last.note) result += ` (${one(last.note, 160)})`;
    if (pend.action === 'look') {
      const seen = await describePicture(run, b.image_b64, pend.text);
      run.modelMs += seen.ms;
      if (seen.ok) run.notes.push({ from: 'looking at the page', text: seen.text });
      result = seen.ok ? 'done: see the NOTE' : seen.text;
    } else if (pend.action === 'read_table' && b.table && Array.isArray(b.table.rows)) {
      const rows = b.table.rows.slice(0, 80).map((r) => (Array.isArray(r) ? r.map((c) => one(c, 60)).join(' | ') : ''));
      run.notes.push({ from: 'the table', text: clip([(b.table.headers || []).map((h) => one(h, 40)).join(' | ')].concat(rows).join('\n'), 5000) });
      result = `done: ${rows.length} rows, see the NOTE`;
    }
    if (!pend.silent) run.history.push({ n: pend.n, label: pend.histLabel, plain: pend.plain, ok: /^done/.test(outcome), result });
    log(req, run, pend.changes ? 'update' : 'view', {
      step: pend.n, action: pend.action, path: policy.logPath(last.url || pend.url || (page && page.url) || ''), target_path: pend.target ? policy.logPath(pend.target) : undefined,
      element: pend.element || undefined, gate: one(last.gate, 12) || pend.gate, gate_why: pend.gateWhy || undefined, outcome,
      confirmed_by: last.confirmed === true ? req.user.id : null, text_len: pend.textLen, ms: Number.isFinite(Number(last.ms)) ? Math.round(Number(last.ms)) : undefined, model_ms: pend.modelMs,
    });
    run.pending = null;
    if (outcome === 'handed_over') run.mustFinish = 'a button was left for the manager to press themselves, and you must not press it.';
    if (outcome === 'declined' && pend.key) run.declined.add(pend.key);      // a "no" is a no for the rest of the task: it is not asked twice
    if (outcome === 'needs_login' || outcome === 'refused_secret') return finish(db, req, run, 'done', policy.WHY[outcome === 'needs_login' ? 'login_page' : 'secret_field'] + ' Do that part yourself, then ask me again.', t0);
  }
  if (b.stop === true || run.stopped) return finish(db, req, run, 'stopped', 'Stopped.', t0);
  if (run.n >= MAX_STEPS && !run.mustFinish) run.mustFinish = `you have used all ${MAX_STEPS} steps.`;
  if (!page) return finish(db, req, run, 'error', 'I cannot see a page. Open the Wren page you mean and ask again.', t0);
  if (!policy.allowedUrl(page.url, own)) return finish(db, req, run, 'done', 'This page is not Wren, so I will not act on it. Open the Wren page you mean and ask again.', t0);

  // ── ask the model for the next step; steps the server can do itself are done here and we ask again ──
  const serverSteps = [];
  for (let inner = 0; inner < 3; inner++) {
    let planned;
    const ac = new AbortController(); run.abort = ac;
    try { planned = await planStep(run, page, ac.signal, run.mustFinish || null); }
    catch (e) {
      run.abort = null;
      if (run.stopped) return finish(db, req, run, 'stopped', 'Stopped.', t0);
      console.error('[assistant-agent] model:', e.message);
      return finish(db, req, run, 'error', /REFUSED/.test(e.message) ? 'The model address is not a local one, so I will not use it.' : 'The nursery\'s own AI did not answer. Nothing was sent anywhere else. Try again in a minute.', t0);
    }
    run.abort = null;
    run.modelMs += planned.ms;
    const s = planned.step;
    run.n += 1;
    const n = run.n;
    const thought = one(s.thought, 240);
    const label = stepLabel(s, page);

    // A task to draft, reply or fill in needs a box to type into. If the page shows none yet (a thread or a form that is
    // still loading), wait for it — up to about ten seconds — before the model is allowed to give up or ask.
    const typedYet = run.history.some((h) => h.ok && /^(Type into|Choose)/.test(h.plain || ''));
    if ((s.action === 'done' || s.action === 'ask') && !run.mustFinish && !typedYet && /\b(draft|reply|fill|type|enter|write|complete the form)\b/i.test(run.task)
        && !(page.elements || []).some((e) => e.tag === 'textarea' || /text box/.test(String(e.role || ''))) && (run.boxWaits || 0) < 5) {
      run.boxWaits = (run.boxWaits || 0) + 1; run.n -= 1;
      run.pending = { n: run.n + 0.5, action: 'wait', histLabel: 'Wait for the page', plain: 'Wait for the page', url: page.url, modelMs: planned.ms, changes: false, gate: 'none', silent: true };
      return { status: 200, body: { run_id: run.id, chat_id: run.chatId || null, state: 'act', n: run.n + 1, max_steps: MAX_STEPS, action: { n: run.n + 1, name: 'wait', label: 'Wait for the page to finish loading', thought: 'There is no box to type into yet' }, server_steps: serverSteps, model: run.planModel, ms: { model: planned.ms, total: Date.now() - t0 } } };
    }
    // A task to draft, reply or fill in is not done until something has been typed on the page. Say so once.
    if (s.action === 'done' && !run.mustFinish && (run.nudged || 0) < 2 && /\b(draft|reply|fill|type|enter|write|complete the form)\b/i.test(run.task) && !typedYet) {
      run.nudged = (run.nudged || 0) + 1; run.n -= 1;
      // name the box, so "type it yourself" is one obvious step
      const box = (page.elements || []).find((e) => e.tag === 'textarea' || /text box/.test(String(e.role || '')));
      run.history.push({ n: run.n + 0.5, label: 'Finish', plain: 'Check', ok: false, result: 'NOT finished: nothing has been typed on the page yet. A draft or a filled-in form only exists once YOU have typed it with a type step'
        + (box ? `. The box is [${Number(box.ref)}] "${one(box.name, 50)}": your next step is {"action":"type","ref":${Number(box.ref)},"text":"…the words…"}. Do not use a page button to write it for you` : '. Look at THINGS YOU CAN USE for the text box (the page may have finished loading since), open it if you need to, type, then finish') });
      // the page may simply not have finished loading when it was read: have the browser look again before the next step
      run.pending = { n: run.n + 0.5, action: 'wait', histLabel: 'Look at the page again', plain: 'Look at the page again', url: page.url, modelMs: planned.ms, changes: false, gate: 'none', silent: true };
      return { status: 200, body: { run_id: run.id, chat_id: run.chatId || null, state: 'act', n: run.n + 1, max_steps: MAX_STEPS, action: { n: run.n + 1, name: 'wait', label: 'Look at the page again', thought: 'Checking the page has finished loading' }, server_steps: serverSteps, model: run.planModel, ms: { model: planned.ms, total: Date.now() - t0 } } };
    }
    if (s.action === 'done' || s.action === 'ask') {
      const text = clip(s.answer || s.text || (s.action === 'ask' ? 'What should I do next?' : 'Done.'), 6000).trim();
      return finish(db, req, run, s.action === 'ask' ? 'ask' : 'done', text, t0, serverSteps, planned.ms);
    }
    // the same step three times running is a loop: stop rather than spin
    const key = `${s.action}|${s.ref}|${one(s.text, 80)}|${one(s.url, 120)}|${policy.logPath(page.url)}`;
    const seen = (run.repeats.get(key) || 0) + 1; run.repeats.set(key, seen);
    if (seen >= 3) { run.n -= 1; run.mustFinish = 'you kept choosing the same step and it is not getting anywhere.'; continue; }

    if (s.action === 'money') {
      const m = await moneyAnswer(db, req, s.text || s.answer || '');
      if (m.ok) run.notes.push({ from: 'Wren\'s invoice and funding records', text: m.text });
      run.history.push({ n, label, plain: label, ok: m.ok, result: m.ok ? 'done: see the NOTE' : m.text });
      serverSteps.push({ n, label, thought, ok: m.ok, note: m.ok ? undefined : m.text, model_ms: planned.ms });
      log(req, run, 'view', { step: n, action: 'money', intent: m.intent || null, outcome: m.ok ? 'done' : 'refused', model_ms: planned.ms });
      // "Find / open / show me …": put the child's billing on screen straight away, without asking the model to (it sometimes answers and forgets).
      const want = m.ok && !run.autoNav && /\b(find|open|show|bring up|pull up|go to|take me)\b/i.test(run.task) ? ((m.hrefs || []).find((h) => /#billing/.test(h)) || (m.hrefs || [])[0]) : null;
      const r0 = want ? resolveTarget(want, page, own) : null;
      if (r0 && r0.target && policy.logPath(r0.target) + new URL(r0.target).hash !== policy.logPath(page.url) + new URL(page.url).hash) {
        run.autoNav = true; run.n += 1;
        const lab = `Go to ${one(want, 80)}`;
        run.pending = { n: run.n, action: 'navigate', histLabel: lab + ' (the page for this is now on screen; if the NOTE answers the task, finish now with done and do not press anything)', plain: lab, url: page.url, target: r0.target, modelMs: 0, changes: false, gate: 'none' };
        return { status: 200, body: { run_id: run.id, chat_id: run.chatId || null, state: 'act', n: run.n, max_steps: MAX_STEPS, action: { n: run.n, name: 'navigate', label: lab, thought: 'Putting it on screen', url: r0.target }, server_steps: serverSteps, model: run.planModel, ms: { model: planned.ms, total: Date.now() - t0 } } };
      }
      continue;
    }

    const el = Array.isArray(page.elements) ? page.elements.find((e) => Number(e.ref) === Number(s.ref)) : null;
    const act = { n, name: s.action, label, thought };
    const pend2 = { n, action: s.action, histLabel: label, plain: label, url: page.url, modelMs: planned.ms, changes: false, gate: 'none' };
    if (s.action === 'click' || s.action === 'type' || s.action === 'select') {
      if (!el) {
        // the page may have moved on since it was read: say what IS there, and have the browser look again
        const count = Array.isArray(page.elements) ? page.elements.length : 0;
        run.history.push({ n, label, plain: label, ok: false, result: `did not work: there is no item ${s.ref}. The page has items 1 to ${count}; use only numbers from THINGS YOU CAN USE` });
        run.pending = { n: n + 0.5, action: 'wait', histLabel: 'Look at the page again', plain: 'Look at the page again', url: page.url, modelMs: planned.ms, changes: false, gate: 'none', silent: true };
        return { status: 200, body: { run_id: run.id, chat_id: run.chatId || null, state: 'act', n, max_steps: MAX_STEPS, action: { n, name: 'wait', short: true, label: 'Look at the page again', thought }, server_steps: serverSteps, model: run.planModel, ms: { model: planned.ms, total: Date.now() - t0 } } };
      }
      const g = policy.classify(s.action, Object.assign({}, el, { href: el.href_full || el.href }), { url: page.url, own, has_password: !!page.has_password, paycheckWritable: policy.isPaycheck(page.url) ? await paycheckWritable(db) : false });
      // "Draft only": a Send is not even offered to the person. The words go in the box and the task ends there.
      if (s.action === 'click' && /\bdraft\b|do not send|don'?t send|not send|without sending/i.test(run.task) && /\b(send|sends|resend|post|publish|submit|email)\b/i.test(String(el.name || '')) && !el.tablike) {
        const typed = run.history.some((h) => h.ok && /^Type into/.test(h.plain || ''));
        run.n -= 1;
        log(req, run, 'view', { step: n, action: 'click', path: policy.logPath(page.url), gate: 'refuse', gate_why: 'draft_only', outcome: 'refused', model_ms: planned.ms });
        if (typed || run.draftWarned) run.mustFinish = 'the task was to draft only, so nothing is sent. The draft stays in the box for the manager to read and send.';
        else { run.draftWarned = true; run.history.push({ n: n - 0.5, label: 'Press Send', plain: 'Check', ok: false, result: 'NOT pressed and it will not be: the task is DRAFT ONLY. Type the reply into the reply box with a type step, then finish with done' }); }
        continue;
      }
      const dkey = `${s.action}|${one(el.name, 90)}|${policy.logPath(page.url)}`;
      if (run.declined.has(dkey)) { run.n -= 1; run.mustFinish = 'the manager already said no to that step, so it is not asked again.'; continue; }
      pend2.key = dkey;
      act.ref = Number(s.ref); act.gate = g.gate; act.gate_why = g.why; act.why_text = policy.WHY[g.why] || null;
      act.paycheck_writable = policy.isPaycheck(page.url) ? await paycheckWritable(db) : undefined;
      if (s.action !== 'click') act.text = clip(s.text, 4000);
      pend2.changes = true; pend2.gate = g.gate; pend2.gateWhy = g.why;
      pend2.element = { role: one(el.role || el.tag, 20), kind: one(el.type, 20) || undefined, submit: !!el.submit || undefined };   // what KIND of thing — never its name or value
      if (s.action !== 'click') { const full = one(s.text, 4000); pend2.textLen = String(s.text || '').length; pend2.histLabel = full.length > 90 ? `${label}: all ${full.length} characters, starting "${full.slice(0, 70)}…"` : `${label}: "${full}"`; }
    } else if (s.action === 'navigate') {
      const r = resolveTarget(s.url || s.text, page, own);
      if (r.error) { run.history.push({ n, label, plain: label, ok: false, result: `did not work: ${r.error}` }); serverSteps.push({ n, label, thought, ok: false, note: r.error, model_ms: planned.ms }); log(req, run, 'view', { step: n, action: 'navigate', outcome: 'blocked_site', path: policy.logPath(page.url) }); continue; }
      act.url = r.target; pend2.target = r.target;
    } else if (s.action === 'scroll') { act.direction = /^(up|top|bottom)$/.test(String(s.text || '').toLowerCase()) ? String(s.text).toLowerCase() : 'down'; }
    else if (s.action === 'read_table') { act.index = Number.isInteger(s.ref) && s.ref >= 0 && s.ref < 50 ? s.ref : 0; }
    else if (s.action === 'look') { act.question = one(s.text || s.answer || 'What is on this page?', 400); pend2.text = act.question; }
    run.pending = pend2;
    return { status: 200, body: { run_id: run.id, chat_id: run.chatId || null, state: 'act', n, max_steps: MAX_STEPS, action: act, server_steps: serverSteps, model: run.planModel, ms: { model: planned.ms, total: Date.now() - t0 } } };
  }
  // Three server-side steps in one call (records look-ups, say) and no page step yet: that is progress, not a dead end.
  // Hand the browser a short look-again so the task carries on in the next call; the step limit still bounds it.
  run.pending = { n: run.n + 0.5, action: 'wait', histLabel: 'Look at the page again', plain: 'Look at the page again', url: page.url, modelMs: 0, changes: false, gate: 'none', silent: true };
  return { status: 200, body: { run_id: run.id, chat_id: run.chatId || null, state: 'act', n: run.n + 1, max_steps: MAX_STEPS, action: { n: run.n + 1, name: 'wait', short: true, label: 'Look at the page again', thought: 'Carrying on' }, server_steps: serverSteps, model: run.planModel, ms: { model: 0, total: Date.now() - t0 } } };
}

function finish(db, req, run, state, text, t0, serverSteps, modelMs) {
  log(req, run, 'update', { step: run.n, action: state === 'stopped' ? 'stop' : state === 'ask' ? 'ask' : state === 'error' ? 'error' : 'finish', steps: run.n, answer_len: String(text || '').length, run_ms: Date.now() - run.startedAt, run_model_ms: run.modelMs });
  runs.delete(run.id);
  return { status: 200, body: { run_id: run.id, state, n: run.n, answer: text, server_steps: serverSteps || [], model: run.planModel, steps: run.history.length, chat_id: run.chatId || null,
    step_log: run.history.filter((h) => h.plain !== 'Check').map((h) => ({ n: h.n, label: h.plain || h.label, ok: h.ok !== false })), ms: { model: modelMs || 0, total: Date.now() - t0, run: Date.now() - run.startedAt, run_model: run.modelMs } } };
}

function stop(req, runId) {
  const run = runs.get(String(runId || ''));
  if (!run || run.userId !== req.user.id) return false;
  run.stopped = true;
  if (run.abort) { try { run.abort.abort(); } catch (_) { /* already */ } }
  return true;
}

async function status(db, req) {
  const cfg = await config(db);
  const own = String(req.headers['x-forwarded-host'] || req.get('host') || '').toLowerCase().replace(/:\d+$/, '');
  const out = { enabled: cfg.enabled, plan_model: cfg.planModel, vision_model: cfg.visionModel, model_ok: false, vision_ok: false, max_steps: MAX_STEPS,
    hosts: policy.WREN_HOSTS.concat(own && !policy.WREN_HOSTS.includes(own) ? [own] : []), paycheck_host: policy.PAYCHECK_HOST, paycheck_writable: await paycheckWritable(db), pages: pageIndex().length, money_tool: false };
  try {
    const r = await fetch(localOrigin() + '/api/tags', { signal: AbortSignal.timeout(6000) });
    const names = ((await r.json()).models || []).map((m) => m.name);
    out.model_ok = names.includes(cfg.planModel); out.vision_ok = names.includes(cfg.visionModel);
  } catch (e) { out.model_error = /REFUSED/.test(e.message) ? 'not a local address' : 'not answering'; }
  try { out.money_tool = await require('./finance-ai').mayUse(db, req.user.id); } catch (_) { out.money_tool = false; }
  return out;
}

module.exports = { step, stop, status, config, pageIndex, systemPrompt, renderPage, paycheckWritable, describePicture, policy, MAX_STEPS, STEP_SCHEMA, _runs: runs };
