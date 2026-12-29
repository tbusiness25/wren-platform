'use strict';
const crypto = require('crypto');
const U = require('./util');
const { SAFEGUARD_RE } = require('../safeguarding-keywords');

const ASSISTANT = 'message-review';
const RANK = { ok: 0, fix: 1, human: 2 };
const worst = (a, b) => (RANK[a] >= RANK[b] ? a : b);
const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const ymd = (d) => (d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : String(d || '').slice(0, 10));

/** The words Qwen judged, as one hash: a change of words means a fresh check. */
function textHash(title, body) {
  return crypto.createHash('sha256').update(`${clean(title)}\n${String(body || '').replace(/\r/g, '').trim()}`).digest('hex').slice(0, 32);
}

async function rules(db) {
  try {
    const { rows } = await db.query(`SELECT title, body, locked FROM assistant_prompt_sections WHERE assistant = $1 AND enabled ORDER BY position, id`, [ASSISTANT]);
    if (rows.length) return rows;
  } catch (e) { if (e.code !== '42P01') throw e; }
  // the table is not there yet: the five safety rules still apply
  return [
    { title: 'No child’s name to a group', body: 'No child’s name or details in a message to all staff or to more than one family, unless it is that child’s own family.' },
    { title: 'A worry about a child is never a message', body: 'Point to the safeguarding record.' },
    { title: 'No staff health or HR details', body: 'No staff health or HR details.' },
    { title: 'Dates, times and amounts must match Wren', body: 'Check them against the facts below.' },
    { title: 'No money promises without the owner', body: 'Nothing promising money, refunds or fee changes without the owner.' },
  ];
}

const q = async (db, sql, p) => { try { return (await db.query(sql, p)).rows; } catch (_) { return []; } };   // a missing table only loses that fact

/** The facts from Wren, as short lines. Nursery facts only: no child, parent or staff rows. */
async function facts(db, now = new Date()) {
  const today = U.londonYmd(now);
  const L = [`Today is ${today} (${new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'long' }).format(now)}). Opening hours: Monday to Friday, 8am to 6pm.`];
  const closures = await q(db, `SELECT title, event_date, end_date FROM events WHERE (category IN ('closure','inset') OR title ~* '(closed|closure|inset)')
      AND COALESCE(end_date, event_date) >= $1::date AND event_date <= $1::date + 200 ORDER BY event_date LIMIT 20`, [today]);
  L.push(closures.length ? 'Closures and INSET days: ' + closures.map((c) => `${clean(c.title).slice(0, 60)} ${ymd(c.event_date)}${c.end_date && ymd(c.end_date) !== ymd(c.event_date) ? ' to ' + ymd(c.end_date) : ''}`).join('; ') : 'Closures and INSET days: none recorded in the next 200 days.');
  const bh = await q(db, `SELECT holiday_date, name FROM bank_holidays WHERE holiday_date BETWEEN $1::date AND $1::date + 200 AND COALESCE(division,'england-and-wales') ~* 'england' ORDER BY holiday_date`, [today]);
  if (bh.length) L.push('Bank holidays (closed): ' + bh.map((b) => `${clean(b.name)} ${ymd(b.holiday_date)}`).join('; '));
  const terms = await q(db, `SELECT name, term, start_date, end_date FROM school_terms WHERE end_date >= $1::date ORDER BY start_date LIMIT 4`, [today]);
  if (terms.length) L.push('School terms: ' + terms.map((t) => `${clean(t.name || t.term)} ${ymd(t.start_date)} to ${ymd(t.end_date)}`).join('; '));
  const ft = await q(db, `SELECT name, start_date, end_date FROM funding_terms WHERE COALESCE(is_archived,false) = false AND end_date >= $1::date ORDER BY start_date LIMIT 2`, [today]);
  if (ft.length) L.push('Funding terms: ' + ft.map((t) => `${clean(t.name)} ${ymd(t.start_date)} to ${ymd(t.end_date)}`).join('; '));
  const ev = await q(db, `SELECT title, event_date, start_time, end_time FROM events WHERE COALESCE(is_published,true) AND event_date BETWEEN $1::date AND $1::date + 120
      AND COALESCE(category,'') NOT IN ('closure','inset') AND COALESCE(audience,'') IN ('parents','nursery','all','families','') ORDER BY event_date LIMIT 25`, [today]);
  if (ev.length) L.push('Named events: ' + ev.map((e) => `${clean(e.title).slice(0, 70)} ${ymd(e.event_date)}${e.start_time ? ' ' + String(e.start_time).slice(0, 5) : ''}${e.end_time ? '-' + String(e.end_time).slice(0, 5) : ''}`).join('; '));
  const fees = await q(db, `SELECT name, price_pence, unit FROM fee_items WHERE active AND (effective_to IS NULL OR effective_to >= $1::date) AND price_pence IS NOT NULL ORDER BY priority NULLS LAST, name LIMIT 30`, [today]);
  if (fees.length) L.push('Fees: ' + fees.map((f) => `${clean(f.name).slice(0, 60)} £${(f.price_pence / 100).toFixed(2)}${f.unit ? ' per ' + clean(f.unit) : ''}`).join('; '));
  const meal = await q(db, `SELECT value FROM settings WHERE key = 'dinner_meal_price_pence'`);
  if (meal[0] && Number(meal[0].value)) L.push(`Meal charge: £${(Number(meal[0].value) / 100).toFixed(2)}`);
  try {
    const MR = require('../menu-rotation');
    const DAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    for (const [label, add] of [['This week', 0], ['Next week', 7]]) {
      const d = new Date(now.getTime() + add * 864e5);
      const m = await MR.getMenuForDate(db, U.londonYmd(d), null);
      const items = (m.items || []).filter((i) => i.description).slice(0, 25);
      if (items.length) L.push(`Menu ${label.toLowerCase()} (week ${m.week_number || '?'}): ` + items.map((i) => `${DAYS[i.day_of_week] || i.day_of_week} ${i.meal_type}: ${clean(i.description).slice(0, 50)}`).join('; '));
    }
  } catch (_) { /* no menu: the model is told it cannot check one */ }
  return L.join('\n');
}

/** How many families / staff / others get it. Counts and groups only. */
function audienceLine(a = {}) {
  const bits = [];
  if (a.staff) bits.push(`${a.staff} staff`);
  if (a.families) bits.push(`${a.families} famil${a.families === 1 ? 'y' : 'ies'}`);
  if (a.waiting_list) bits.push(`${a.waiting_list} on the waiting list`);
  if (a.enquiries) bits.push(`${a.enquiries} enquiries`);
  if (a.outside) bits.push(a.outside);
  if (!bits.length && a.label) bits.push(a.label);
  if (!bits.length && a.people != null) bits.push(`${a.people} ${a.people === 1 ? 'person' : 'people'}`);
  return bits.join(', ') || 'not known';
}
const isGroup = (a = {}) => (a.staff || 0) > 1 || (a.families || 0) > 1 || (a.waiting_list || 0) + (a.enquiries || 0) > 1 || (a.people || 0) > 1;

/** Wren's own checks. They never make a verdict kinder. */
async function hardChecks(db, { title, body, audience }) {
  const text = `${title || ''}\n${body || ''}`;
  const out = { verdict: 'ok', notes: [] };
  if (SAFEGUARD_RE.test(text)) { out.verdict = 'human'; out.notes.push('It reads like a worry about a child. That is never a message: it goes on the safeguarding record. A person must look at this.'); }
  if (isGroup(audience)) {
    try {
      const n = await require('../send-module').fullNamesIn(db, text);
      if (n) { out.verdict = worst(out.verdict, 'fix'); out.notes.push(`It names a child in full (${n} ${n === 1 ? 'child' : 'children'}) in a message to a group. Take the name out.`); }
    } catch (_) {}
  }
  return out;
}

/** First names of children at the nursery that appear as a capitalised word in the words (for the model only). */
async function childNameHits(db, text) {
  const words = new Set((String(text || '').match(/\b[A-Z][a-zà-ÿ'’-]{2,}\b/g) || []).map((w) => w.toLowerCase()));
  if (!words.size) return 0;
  const rows = await q(db, `SELECT DISTINCT lower(COALESCE(NULLIF(preferred_name,''), first_name)) AS f FROM children WHERE COALESCE(is_demo,false) = false AND (leave_date IS NULL OR leave_date >= current_date - 30)`);
  return rows.filter((r) => r.f && words.has(r.f)).length;
}

let caller = null;
/** Tests only: stand in for the model. fn(prompt, { model }) → the model's raw JSON text, or throw. */
const setCaller = (fn) => { caller = fn; };

async function callModel(prompt, opts = {}) {
  const ai = require('../ai-models');
  const model = ai.modelFor('drafts');
  if (caller) return { raw: await caller(prompt, { model }), model };
  const sovereign = require('../sovereign-model');
  const origin = sovereign.assertLocalHost(opts.origin || sovereign.OLLAMA);
  const res = await fetch(`${origin}/api/generate`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, prompt, stream: false, format: 'json', think: false, keep_alive: -1, options: ai.optionsFor('drafts', { temperature: 0.1, num_predict: 900 }) }),
    signal: AbortSignal.timeout(opts.timeoutMs || 90000),
  });
  if (!res.ok) throw new Error(`model HTTP ${res.status}`);
  const j = await res.json();
  return { raw: j.response || j.thinking || '', model };
}

function buildPrompt({ title, body, channel, audience, author, rulesList, factLines, style, nameHits }) {
  return `You check messages for Your Nursery (Ealing, London) before they go out. You are careful and kind, and you never invent facts.

THE RULES (check every one):
${rulesList.map((r, i) => `${i + 1}. ${clean(r.title)}: ${clean(r.body)}`).join('\n')}

FACTS FROM WREN (the nursery's own records; anything in the message that disagrees with these is wrong):
${factLines}
${style ? `\nTHE NURSERY'S WRITING STYLE:${style}\n` : ''}
THE MESSAGE
Goes by: ${channel || 'not known'}
Goes to: ${audienceLine(audience)}${isGroup(audience) ? ' (a group)' : ''}
Written by: ${author && author.is_toby ? 'the owner (the owner and manager)' : author && author.approver ? 'a manager (the office manager or the admissions lead)' : 'a member of staff'}
${nameHits ? `Wren notes: ${nameHits} word(s) in it match the first name of a child at the nursery.\n` : ''}Title: ${clean(title)}
Words:
"""
${String(body || '').slice(0, 12000)}
"""

Decide:
- "ok" if it breaks no rule and every date, time and amount you can check matches the facts.
- "fix" if it breaks a rule that rewording can mend (a child named to a group, a wrong date, too long, the wrong tone, a money promise not from the owner). Give a corrected version in suggested_text: the full words, same meaning, mended.
- "human" if a person must decide (a worry about a child, staff health or HR details, anything you are unsure about).
Notes: short, plain sentences saying what is wrong and where. No notes when it is ok, apart from at most one small tip. Do not repeat a child's or adult's name in the notes; say "a child's name".
Reply with JSON only: {"verdict":"ok|fix|human","notes":["..."],"suggested_text":"... or empty"}`;
}

/**
 * The check. Never throws for a model problem: that is verdict 'human'.
 * input: { title, body, channel, audience: { staff, families, waiting_list, enquiries, people, label, outside }, author: { is_toby, approver } }
 */
async function review(db, input, opts = {}) {
  const title = String(input.title || ''), body = String(input.body || '');
  const hash = textHash(title, body);
  const base = { text_hash: hash, checked_at: new Date().toISOString() };
  if (!clean(body) && !clean(title)) return Object.assign(base, { verdict: 'human', notes: ['There are no words to check.'], suggested_text: null, model: null });
  try { await require('../ai-models').ready(db); } catch (_) {}   // the settings rows, so the first check uses local_model_drafts, not the fallback
  const hard = await hardChecks(db, { title, body, audience: input.audience || {} });
  const [rulesList, factLines, nameHits] = await Promise.all([rules(db), facts(db, opts.now || new Date()), childNameHits(db, `${title}\n${body}`)]);
  let style = '';
  try { style = await require('../writing-style').styleBlock(db, (input.audience || {}).families ? 'parents' : 'staff'); } catch (_) {}
  const prompt = buildPrompt({ title, body, channel: input.channel, audience: input.audience || {}, author: input.author || {}, rulesList, factLines, style: style.slice(0, 2500), nameHits });
  let model = null, v = null, error = null;
  try {
    const r = await callModel(prompt, opts);
    model = r.model;
    v = require('../sovereign-model').parseLooseJSON(r.raw);
  } catch (e) { error = e.name === 'TimeoutError' ? 'Qwen did not answer in time.' : `Qwen could not be reached (${String(e.message || e).slice(0, 120)}).`; }
  let verdict = v && RANK[String(v.verdict || '').toLowerCase()] != null ? String(v.verdict).toLowerCase() : 'human';
  let notes = v && Array.isArray(v.notes) ? v.notes.map((n) => clean(n).slice(0, 400)).filter(Boolean).slice(0, 8) : [];
  if (error) notes = [`${error} A person needs to read it.`];
  else if (!v || RANK[String(v.verdict || '').toLowerCase()] == null) notes = ['Qwen’s answer could not be read. A person needs to read it.'];
  verdict = worst(verdict, hard.verdict);
  notes = [...hard.notes, ...notes];
  let suggested = v && typeof v.suggested_text === 'string' ? v.suggested_text.trim() : '';
  if (verdict === 'ok' || !suggested || suggested.length > Math.max(400, body.length * 3) || clean(suggested) === clean(body)) suggested = '';
  return Object.assign(base, { verdict, notes, suggested_text: suggested || null, model: error ? null : model, error: error || null });
}

module.exports = { ASSISTANT, textHash, rules, facts, hardChecks, audienceLine, review, setCaller, buildPrompt };
