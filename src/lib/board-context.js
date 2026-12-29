'use strict';
const DS = require('./decide-sources');
const { SAFEGUARD_RE_BROAD } = require('./safeguarding-keywords');

const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const ymd = (d) => { if (!d) return null; const x = d instanceof Date ? d : new Date(d); return isNaN(x) ? null : x.toLocaleDateString('en-CA', { timeZone: 'Europe/London' }); };
const quiet = (name, fn) => Promise.resolve().then(fn).catch((e) => { if (!['42P01', '42703'].includes(e.code)) console.error('[board-context]', name, e.message); return []; });
const taskUrl = (id) => '/task-card.html?id=' + Number(id);

/** A row counts only when at least two different words of the question are in it (decide-sources' own floor). */
function twoWords(cols, words, params, floor = 2) {
  if (words.length < 2) return null;
  const each = words.slice(0, 10).map((w) => { params.push(`\\m${w.replace(/s$/, '')}`); const p = `$${params.length}`; return `(CASE WHEN ${cols.map((c) => `COALESCE(${c},'') ~* ${p}`).join(' OR ')} THEN 1 ELSE 0 END)`; });
  const score = `(${each.join(' + ')})`;
  return { where: `${score} >= ${words.length >= 5 ? Math.max(floor, 3) : floor}`, score };
}
/** Everyday task words that match everything. */
const DULL = new Set(['decide', 'task', 'check', 'review', 'need', 'needs', 'make', 'sort', 'find', 'write', 'draft', 'nursery', 'toby', 'clare', 'staff', 'child', 'children', 'parent', 'parents', 'please', 'new', 'get', 'one', 'two', 'our', 'which', 'what', 'when', 'who', 'how', 'why', 'whether', 'any', 'all', 'not', 'before', 'after', 'into', 'out', 'now', 'next', 'week', 'today', 'tomorrow', 'reply', 'email', 'letter', 'plan', 'list', 'ready', 'send', 'ask', 'look', 'say', 'says', 'keep', 'start', 'using', 'use']);
const wordsOf = (q) => DS.keywords(q).filter((w) => !DULL.has(w) && !/^\d+$/.test(w));

/** The same subject on the list before: finished (with how it ended) or still open. */
async function pastTasks(db, task, words) {
  const params = [task.id]; const m = twoWords(['t.title', 't.description', 't.completion_note'], words, params);
  if (!m) return [];
  const { rows } = await db.query(`SELECT t.id, t.title, t.status, t.completed_at, t.created_at, t.completion_note,
        (SELECT body FROM task_comments c WHERE c.task_id = t.id ORDER BY c.id DESC LIMIT 1) AS last_note
      FROM tasks t WHERE t.id <> $1 AND t.archived_at IS NULL AND t.status <> 'cancelled' AND COALESCE(t.action_kind,'') <> 'claude'
        AND COALESCE(t.source,'') NOT IN ('rhythm','monthly_checklist') AND (t.created_at > now() - interval '18 months') AND ${m.where}
      ORDER BY ${m.score} DESC, COALESCE(t.completed_at, t.created_at) DESC LIMIT 4`, params);
  return rows.map((r) => ({ kind: 'past_task', source: `Task ${r.id} (${r.status === 'done' ? 'finished' : 'still open'})`, date: ymd(r.completed_at || r.created_at), url: taskUrl(r.id),
    text: clip(`${r.title}.${r.status === 'done' ? ` Finished ${ymd(r.completed_at)}.` : ' Not finished.'}${r.completion_note ? ` How it ended: ${r.completion_note}` : ''}${!r.completion_note && r.last_note ? ` Last note: ${r.last_note}` : ''}`, 420) }));
}
/** What was decided before, from the decision cards (b691). */
async function pastDecisions(db, task, words) {
  const params = [task.id]; const m = twoWords(['t.title', 'd.reason_text', 'd.condition_text'], words, params);
  if (!m) return [];
  const { rows } = await db.query(`SELECT t.id, t.title, d.choice, d.condition_text, d.reason_text, d.chosen_at FROM task_decisions d JOIN tasks t ON t.id = d.task_id
      WHERE d.chosen_at IS NOT NULL AND t.id <> $1 AND ${m.where} ORDER BY ${m.score} DESC, d.chosen_at DESC LIMIT 3`, params);
  return rows.map((r) => ({ kind: 'decision', source: `Decision on task ${r.id}`, date: ymd(r.chosen_at), url: taskUrl(r.id),
    text: clip(`${r.title}. Answer: ${r.choice || 'not recorded'}${r.condition_text ? `, if ${r.condition_text}` : ''}.${r.reason_text ? ` Reason: ${r.reason_text}` : ''}`, 420) }));
}
async function emails(db, staffId, words) {
  if (!staffId || words.length < 2) return [];
  const access = require('./inbox-access'), route = require('./mail/route');
  const boxes = await access.allowedMailboxes(db, staffId);
  if (!boxes.length) return [];
  const scope = await route.scopeFor(db, staffId);
  const params = [boxes]; const m = twoWords(['q.subject', 'q.body_text'], words, params);
  if (!m) return [];
  const sc = route.scopeSql(scope, 'q');
  const { rows } = await db.query(`SELECT q.id, q.received_at, q.direction, q.from_name, q.subject, left(COALESCE(q.body_text, q.snippet, ''), 1200) AS body, q.section FROM comms_email_queue q
      WHERE q.mailbox = ANY($1::text[]) AND COALESCE(q.section,'') <> 'safeguarding' AND q.received_at > now() - interval '24 months' AND ${m.where} ${sc ? 'AND ' + sc : ''}
      ORDER BY ${m.score} DESC, q.received_at DESC LIMIT 5`, params);
  return rows.filter((r) => !SAFEGUARD_RE_BROAD.test(`${r.subject} ${r.body}`)).slice(0, 4).map((r) => ({ kind: 'email', source: `Email ${r.id} (${r.direction === 'out' || r.direction === 'outbound' ? 'we wrote' : 'came in'})`, date: ymd(r.received_at),
    url: '/mail.html?email=' + r.id, text: clip(`${r.subject}: ${r.body}`, 850), who: r.from_name, private: true }));
}
async function parentMessages(db, words) {
  if (words.length < 2) return [];
  const rows = await DS.parentMessages(db, words.join(' '));
  return rows.filter((r) => !SAFEGUARD_RE_BROAD.test(r.text)).slice(0, 3).map((r) => ({ kind: 'message', source: r.label, date: r.date, url: r.url, text: clip(r.text, 380) }));
}
async function calls(db, words) {
  if (words.length < 2) return [];
  const rows = await DS.jamesCalls(db, words.join(' '));
  return rows.filter((r) => !SAFEGUARD_RE_BROAD.test(r.text)).slice(0, 3).map((r) => ({ kind: 'call', source: r.label, date: r.date, url: r.url, text: clip(r.text, 300) }));
}
/** Our policies and the EYFS framework. The label says which. Only the edition in force comes back, or an old one with its dates when the card asks (library-editions.js). */
async function rules(db, query) {
  const rows = await DS.policyAndEyfs(db, query);
  return rows.slice(0, 5).map((r) => ({ kind: 'rule', source: clip(r.label, 140), date: r.date, url: r.url || null, text: clip(r.text, 1100) }));
}
/** The manager library: employment law, health and safety, funding, data protection, our handbook. */
async function library(db, query) {
  const R = require('./manager-rag');
  const r = await R.retrieve(db, query, undefined, 8);
  // Wren's own build notes sit in the same library ("Decision", "Research"): they say how the software was made, not how a nursery is run
  return (r.chunks || []).filter((c) => !/^\s*(decision|research)\s+[—–-]/i.test(c.source_label || c.title || '')).slice(0, 4).map((c) => ({ kind: 'guide', source: clip(c.source_label || c.title || 'Manager library', 140), date: ymd(c.doc_date), url: c.open_url || c.source_url || null, text: clip(c.content || c.text, 900) }));
}
async function ownNotes(db, task, staffId, query) {
  if (Number(staffId) !== 1) return [];
  const docs = await DS.wrenDocsDecisions(query);
  const words = wordsOf(query);   // that search takes a file on one shared word; a note about something else is worse than none
  const about = (r) => { const h = `${r.label} ${r.text}`.toLowerCase(); return words.filter((w) => h.includes(w)).length >= Math.max(2, Math.ceil(words.length * 0.5)); };
  return docs.filter((r) => !/CONTENTS|README/i.test(r.label) && about(r)).slice(0, 2).map((r) => ({ kind: 'note', source: r.label, date: r.date, url: null, text: clip(r.text, 500), private: true }));
}
async function figures(db, task, staffId, query) {
  if (Number(staffId) !== 1 || !['Money', 'Sales & demos'].includes(task.area)) return [];   // the nursery's money: the owner's own cards only
  const r = await DS.occupancyAndFinance(db, query);
  return r.slice(0, 1).map((x) => ({ kind: 'figures', source: x.label, date: x.date, url: x.url, text: clip(x.text, 1400), private: true }));
}
/** "What do other nurseries do?" Public pages only, only when the switch is on, and only words with no name in them. */
/** The only websites it may quote: government, the NHS, schools, and the national early years and child safety bodies. The switch on the board says so. */
const TRUSTED = /(^|\.)(gov\.uk|nhs\.uk|sch\.uk|lullabytrust\.org\.uk|nspcc\.org\.uk|ncb\.org\.uk|eyalliance\.org\.uk|ndna\.org\.uk|foundationyears\.org\.uk|capt\.org\.uk|rospa\.com|acas\.org\.uk|ico\.org\.uk)$/i;
async function web(query, nameSet) {
  const gate = require('./name-gate');
  const q = clip(query, 140);
  if (!q || !gate.clean(gate.find(q, nameSet)) || /\d{3,}/.test(q)) return [];
  const W = require('./web-search');
  if (!W.enabled()) return [];
  const rows = (await W.search(q, { max: 20 })).filter((r) => TRUSTED.test(W.hostOf(r.url))).slice(0, 5);
  return rows.map((r) => ({ kind: 'web', source: clip(`${r.title} (${W.hostOf(r.url)})`, 140), date: null, url: r.url, text: clip(r.snippet, 380) }));
}

/** What the card itself says, oldest first. This is the only part that is always there. */
async function cardFacts(db, task) {
  const out = [{ kind: 'card', source: `This card (task ${task.id})`, date: ymd(task.created_at), url: taskUrl(task.id), text: clip([task.title, task.description, task.done_looks_like ? 'Done looks like: ' + task.done_looks_like : ''].filter(Boolean).join('. '), 2600) }];
  const { rows } = await db.query(`SELECT author_id, author_name, body, created_at FROM task_comments WHERE task_id = $1 ORDER BY id DESC LIMIT 8`, [task.id]);
  rows.reverse().filter((c) => !/ moved this to | took this$| gave this to /.test(c.body || '')).forEach((c) => out.push({ kind: 'card', source: `Note on this card, ${c.author_id ? 'a person' : (c.author_name || 'Wren')}`, date: ymd(c.created_at), url: taskUrl(task.id), text: clip(c.body, 500) }));
  const { rows: subs } = await db.query(`SELECT id, title, status FROM tasks WHERE parent_task_id = $1 ORDER BY id LIMIT 12`, [task.id]);
  if (subs.length) out.push({ kind: 'card', source: 'Smaller jobs under this card', date: null, url: taskUrl(task.id), text: clip(subs.map((s) => `${s.title} (${s.status === 'done' ? 'done' : 'open'})`).join('; '), 500) });
  return out;
}

const LIMIT_CHARS = 36000;   // about 9,000 tokens: room to spare in the model's window, and quick enough to read
/**
 * Look everything up for one card. `queries` are the assistant's own search words (at most three); the title is always searched.
 * @returns {Promise<{facts: Array, private_to: number|null, looked: string[]}>}
 */
async function gather(db, task, { queries = [], nameSet, webOn = false, staffId = null } = {}) {
  const qs = [...new Set([task.title, ...queries].map((q) => clip(q, 200)).filter(Boolean))].slice(0, 4);
  const main = qs.slice(1).join(' ') || qs[0];
  const words = wordsOf(qs[0]).length >= 2 ? wordsOf(qs[0]) : wordsOf(qs.join(' '));
  const lists = await Promise.all([
    cardFacts(db, task),
    quiet('past tasks', () => pastTasks(db, task, words)),
    quiet('decisions', () => pastDecisions(db, task, words)),
    quiet('precedents', async () => (await DS.precedents(db, qs[0])).filter(() => Number(staffId) === 1).slice(0, 2).map((r) => ({ kind: 'decision', source: r.label, date: r.date, url: r.url, text: clip(r.text, 450), private: true }))),
    quiet('emails', () => emails(db, staffId, words)),
    quiet('messages', () => parentMessages(db, words)),
    quiet('calls', () => calls(db, words)),
    quiet('own notes', () => ownNotes(db, task, staffId, qs[0])),
    quiet('figures', () => figures(db, task, staffId, main)),
    ...qs.slice(0, 3).map((q) => quiet('rules', () => rules(db, q))),
    ...qs.slice(1, 3).map((q) => quiet('library', () => library(db, q))),
    webOn ? quiet('web', () => web(qs[1] || '', nameSet)) : [],
  ]);
  const G = require('./board-guard');
  const seen = new Set(), facts = [];
  let used = 0;
  for (const f of lists.flat()) {
    // whoever wrote it may not be in our records: their own name is blanked in their own words as well
    const set = f.who ? G.withNames(nameSet, f.who) : nameSet;
    const text = G.blank(f.text, set), key = (f.url || '') + '|' + text.slice(0, 80);
    if (!text || seen.has(key) || used + text.length > LIMIT_CHARS) continue;
    seen.add(key); used += text.length;
    facts.push({ n: facts.length + 1, kind: f.kind, source: G.blank(f.source, set), date: f.date || null, url: f.url || null, text, private: !!f.private });
  }
  return { facts, private_to: facts.some((f) => f.private) ? Number(staffId) : null,
    looked: ['tasks and decisions', staffId ? 'your mail' : null, 'parent messages', 'phone calls', 'our policies and the EYFS', 'the manager library', webOn ? 'the public web' : null].filter(Boolean) };
}
module.exports = { gather, cardFacts, wordsOf, taskUrl, clip, ymd };
