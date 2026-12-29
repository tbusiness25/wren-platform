'use strict';
const ai = require('../ai-models');
const sovereign = require('../sovereign-model');
const C = require('./collect');
const T = require('./themes');

const GOAL = 'Your goal: help Your Nursery become a better business that communicates more effectively, so that ideally the children get better outcomes, we are not wasting any money on staff, and we have a balance of qualified and unqualified staff.';
const RULES = [
  'You are looking at the nursery\'s own staff data. Staff appear as ids ("staff 12"), never names. Children appear only as counts.',
  'For each theme: first say what the numbers show, then what it might mean, then what we could try.',
  'Every claim cites its numbers, copied exactly from the table. Never invent a number. Never add numbers together unless the table already gives the total.',
  'When two things change together, say they happen "at the same time". Never say "because" or claim a cause.',
  'Be supportive of staff. Never blame anyone. People may have caring responsibilities, health needs or a disability, but never guess at a person\'s private reasons (health, family, money, relationships): say the manager could ask them how things are.',
  'Check each sentence against the table before you write it: do not contradict a number you have already given.',
  'Never suggest a warning, a disciplinary step, a capability process, a sanction or a dismissal. Suggest conversations, support, training, changes to rotas and routines.',
  'Plain British English, short sentences. Times as 08:00. Money in pounds. Never write the table\'s field names (no words with underscores): say "adults on the floor", "days short" and so on.',
  'Write every person as "staff <id>", every time, even in a list ("staff 12 and staff 14").',
  'Say "a week" only for a number whose field says per week; other numbers are for the whole range.',
  'Spare (off-ratio) time is not wasted time by itself: it is time that could be used for observations, planning, training and parent contact.',
].join('\n');

const BANNED = /\bbecause\b|\bdue to\b|\bcaused by\b|disciplin|\bwarning|dismiss|\bsack|capability (?:process|procedure|hearing)|sanction|performance improvement plan|\bpip\b|formal action|\bblame/i;
// a guess at a named person's private life (the manager asks; the report never guesses)
const PRIVATE = /\bcaring\b|\bcarer\b|health|illness|\bill\b|childcare|family|relationship|social connection|personal (?:life|routine|circumstance|reason)|money|financial|pregnan|disab|mental|stress|depress|anxiety/i;
const TIMEOUT_MS = Number(process.env.STAFF_PICTURE_TIMEOUT_MS) || 240000;

function numbersIn(obj, out = new Set()) {
  if (obj == null) return out;
  if (typeof obj === 'number') { out.add(obj); return out; }
  if (typeof obj === 'string') { (obj.match(/-?\d+(?:\.\d+)?/g) || []).forEach(n => out.add(Number(n))); return out; }
  if (Array.isArray(obj)) { obj.forEach(x => numbersIn(x, out)); return out; }
  if (typeof obj === 'object') { Object.entries(obj).forEach(([k, v]) => { numbersIn(k, out); numbersIn(v, out); }); }
  return out;
}
/** Every number in `text` is in the table (to rounding), or a small count / time / year. */
function numbersCheck(text, known) {
  const t = String(text).replace(/\b\d{1,2}:\d{2}\b/g, ' ').replace(/\b20\d\d-\d\d-\d\d\b/g, ' ').replace(/£\s?(\d{1,3}(?:,\d{3})+)/g, (m, n) => '£' + n.replace(/,/g, ''));
  const nums = (t.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
  const bad = nums.filter(x => {
    if (Number.isInteger(x) && x >= 0 && x <= 12) return false;          // "3 things", "level 3", "1 in 5"
    if (x >= 2025 && x <= 2030) return false;
    for (const k of known) if (Math.abs(k - x) <= Math.max(0.051, Math.abs(k) * 0.01) || Math.round(k) === x) return false;
    return true;
  });
  return { nums, bad };
}

async function ask(prompt, purpose = 'staff_picture') {
  const origin = sovereign.assertLocalHost(sovereign.OLLAMA);
  const model = ai.modelFor(purpose);
  const options = ai.optionsFor(purpose, { temperature: 0.2, num_predict: 1400 });
  const t0 = Date.now();
  const res = await fetch(`${origin}/api/generate`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, system: `${GOAL}\n\n${RULES}`, prompt, stream: false, format: 'json', think: false, keep_alive: -1, options }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`model HTTP ${res.status}`);
  const j = await res.json();
  const v = sovereign.parseLooseJSON(j.response || j.thinking || '');
  if (!v || typeof v !== 'object') throw new Error('model answer was not JSON');
  return { value: v, model, num_ctx: options.num_ctx, ms: Date.now() - t0, eval_count: j.eval_count, prompt_eval_count: j.prompt_eval_count };
}

function themePrompt(theme) {
  return `THEME: ${theme.title}\n\nTABLE (JSON, ids and numbers only):\n${JSON.stringify(theme.table)}\n\n` +
    'Write about this theme only. Reply with one JSON object:\n' +
    '{"headline": "one sentence with the most important numbers",\n "shows": ["what the numbers show, each with its numbers (3 to 6 items)"],\n' +
    ' "might_mean": ["what it might mean (2 to 4 items, careful, no causes)"],\n "could_try": ["what we could try (2 to 4 items, supportive, practical)"]}';
}
function tryPrompt(theme) {
  return `The six themes found these headlines:\n${JSON.stringify(theme.table.from_themes)}\n\n` +
    'Pick THREE things the nursery could try this month that would help the children, use staff time and money better, or improve communication. ' +
    'Each must say how we would know it worked, with a number to watch from the headlines. Reply with one JSON object:\n' +
    '{"tries": [{"what": "…", "why": "the headline numbers it answers", "how_we_know": "what we measure next month, and the number it should move from"}]}';
}

function clean(list, known, needNumbers, dropped) {
  return (Array.isArray(list) ? list : []).map(x => String(typeof x === 'string' ? x : (x && (x.text || x.item)) || '').trim().replace(/\b[a-z]+(?:_[a-z0-9]+)+\b/g, m => m.replace(/_/g, ' '))).filter(Boolean).filter(x => {
    if (BANNED.test(x)) { dropped.push({ text: x, why: 'cause or disciplinary wording' }); return false; }
    if (!needNumbers && /\bstaff (?:members? )?\d+/i.test(x) && PRIVATE.test(x)) { dropped.push({ text: x, why: 'guesses at a person\'s private reasons; ask them instead' }); return false; }
    if (needNumbers) {
      const c = numbersCheck(x, known);
      if (!c.nums.length) { dropped.push({ text: x, why: 'no number quoted' }); return false; }
      if (c.bad.length) { dropped.push({ text: x, why: `numbers not in the table: ${c.bad.join(', ')}` }); return false; }
    }
    return x.length <= 600;
  });
}

async function analyseTheme(theme, opts = {}) {
  const known = numbersIn(theme.table);
  const out = { key: theme.key, title: theme.title, headline: theme.headline, code_headline: theme.headline, shows: [], might_mean: [], could_try: [], dropped: [], model_ok: false };
  if (opts.noModel) { out.model_error = 'model not asked'; return out; }
  try {
    const a = await ask(theme.key === 'try' ? tryPrompt(theme) : themePrompt(theme));
    out.ms = a.ms; out.model = a.model; out.num_ctx = a.num_ctx; out.tokens_in = a.prompt_eval_count; out.tokens_out = a.eval_count;
    if (theme.key === 'try') {
      const tries = (Array.isArray(a.value.tries) ? a.value.tries : []).slice(0, 5).map(t => ({ what: String(t.what || '').trim(), why: String(t.why || '').trim(), how_we_know: String(t.how_we_know || '').trim() }))
        .filter(t => t.what && t.how_we_know).filter(t => { const all = `${t.what} ${t.why} ${t.how_we_know}`; if (BANNED.test(all)) { out.dropped.push({ text: t.what, why: 'cause or disciplinary wording' }); return false; } return true; });
      out.tries = tries.slice(0, 3);
      out.headline = out.tries.map((t, i) => `${i + 1}. ${t.what}`).join(' ');
      out.model_ok = out.tries.length > 0;
      return out;
    }
    out.shows = clean(a.value.shows, known, true, out.dropped);
    out.might_mean = clean(a.value.might_mean, known, false, out.dropped);
    out.could_try = clean(a.value.could_try, known, false, out.dropped);
    const h = String(a.value.headline || '').trim();
    const hc = numbersCheck(h, known);
    if (h && !BANNED.test(h) && hc.nums.length && !hc.bad.length) out.headline = h; else if (h) out.dropped.push({ text: h, why: 'headline failed the checks; the code headline is used' });
    out.model_ok = out.shows.length > 0;
  } catch (e) { out.model_error = e.message; }
  return out;
}

/** Collect, build the themes, ask the model one theme at a time. Returns the report (ids only, no names). */
async function run(db, opts = {}) {
  const t0 = Date.now();
  await ai.ready(db).catch(() => {});
  const F = await C.collectAll(db, opts);
  try { const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'staff_picture_comfortable_l3_share'`); if (rows[0] && Number(rows[0].value) > 0) F.comfortableL3 = Number(rows[0].value); } catch (_) { /* default */ }
  const built = T.build(F);
  const collectMs = Date.now() - t0;
  const themes = [];
  for (const th of built.themes) {
    if (th.key === 'try') th.table.from_themes = themes.map(x => ({ theme: x.title, headline: x.headline }));
    themes.push(await analyseTheme(th, opts));
    if (opts.onProgress) opts.onProgress(themes.length, built.themes.length);
  }
  const modelThemes = themes.filter(t => t.ms);
  return {
    version: 1, range: { from: F.R.from, to: F.R.to, open_days: built.open_days, weeks: built.weeks, closed_days: F.R.closedDays },
    scope: F.scope && Object.keys(F.scope).length ? F.scope : null,
    model: modelThemes[0] ? modelThemes[0].model : ai.modelFor('staff_picture'), num_ctx: modelThemes[0] ? modelThemes[0].num_ctx : ai.ctxFor(ai.modelFor('staff_picture')),
    model_ok: themes.filter(t => t.model_ok).length, collect_ms: collectMs, model_ms: modelThemes.reduce((a, t) => a + t.ms, 0), duration_ms: Date.now() - t0,
    themes, charts: built.charts, tables: Object.fromEntries(built.themes.map(t => [t.key, t.table])),
    sources: F.sources, missing: F.missing, staff_ids: F.staff.map(s => s.id),
    rooms: F.rooms.map(r => ({ id: r.id, name: r.name })),
    notes: [
      'These are patterns to talk about, not judgements. Ask first.',
      'Off-ratio time = adult-hours on the floor above the legal need in that room and half hour, shared equally between the people there.',
      'Children are counted from sign-in and sign-out times (booking times where a time is missing), from November 2026 only.',
      'Protected absence (disability-related, pregnancy-related, dependants\' leave, maternity, paternity and parental leave) and compassionate leave are left out of every count.',
      'Staggered shifts are 8–4, 9–5 and 10–6 with a 30-minute lunch (7.5 paid hours); "to the letter" meets the legal need exactly with one extra person over lunch; "with one spare" adds one per room whenever children are there.',
    ],
  };
}

/** Seven headlines with staff ids only (Hermes). */
function headlines(report) {
  return (report.themes || []).map(t => ({ key: t.key, title: t.title, headline: t.key === 'try' && t.tries ? t.tries.map(x => x.what).join(' | ') : t.headline }));
}

module.exports = { run, analyseTheme, headlines, numbersCheck, numbersIn, BANNED, PRIVATE, GOAL, RULES };
