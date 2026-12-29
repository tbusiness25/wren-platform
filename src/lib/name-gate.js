'use strict';
/**
 * name-gate.js — b704 (3 Dec 2026).
 *
 * The one check that stands between ladn.tasks and a cloud model. The task list is now Claude's queue and memory,
 * so everything Claude reads from it goes through here: the bridge's brief (a hit REFUSES the task), scripts/tasks
 * (a hit is printed as [name]) and the one Telegram message.
 *
 * Same name sources as scripts/inbox-digest-anon.js: children (with their parents and emergency contacts), contacts,
 * enquiries and the waiting list. Fail closed: if the children cannot be read, nothing is passed.
 *
 * A word-list check, not an anonymiser. It does not catch a two-letter name, a misspelt one, or "the child who
 * bites". It is a floor under the written rule (ids only in titles and notes), not a replacement for it.
 */

// Words that are names AND ordinary nursery English. One of these alone is not a hit; next to another name word,
// both capitalised ("Rose Green"), it is.
const EVERYDAY = new Set(('the and for with new fee fees room baby term day days may june april august summer autumn spring winter ' +
  'will can page pages hope grace rose king queen green brown black white young long short hall hill lane park wood field ' +
  'fields cook baker price bank west east north south london ealing road street angels little angel nursery gardens school ' +
  'home family parent parents child children test demo star sunny joy faith rich bill art mark max ray sky bear fox early ' +
  'best good love daisy lily ivy olive holly poppy ruby amber river ocean forest meadow bell cross church house new ' +
  'council day care daycare limited ltd centre center office team staff manager mum dad guardian unknown none other main ' +
  'april march july friday monday sunday august miller carter fisher gardener knight bishop read reed bush stone rice berry ' +
  'major noble moss ford marsh burns waters rivers banks parks law sharp strong gold silver ' +
  // the product's own words: nearly every build task says them
  'dev prod app apps admin hub nest seed roost hawk fledge portal build page pages screen').split(/\s+/).filter(Boolean));

const MIN = 3;
const words = (s) => String(s || '').split(/[^\p{L}]+/u).filter((w) => w.length >= MIN);

const CHILD_KEYS = ['first_name', 'last_name', 'preferred_name', 'preferred_forename', 'preferred_surname', 'middle_name', 'middle_names',
  'former_surname', 'parent_1_name', 'parent_2_name', 'emergency_contact_1_name', 'emergency_contact_2_name', 'social_worker_name',
  'next_school_contact_name'];
const OTHER = [
  ['contacts', ['full_name']],
  ['enquiries', ['first_name', 'last_name', 'full_name', 'parent_name', 'child_name', 'child_first_name', 'child_last_name']],
  ['waiting_list', ['first_name', 'last_name', 'full_name', 'parent_name', 'child_name', 'child_first_name', 'child_last_name']],
];

async function allowWords(db) {
  const base = ['toby', 'claude', 'wren'];
  try {
    const { rows: [r] } = await db.query(`SELECT value FROM settings WHERE key = 'claude_queue_allow_words'`);
    const v = r && JSON.parse(r.value);
    if (Array.isArray(v)) return new Set([...base, ...v.map((w) => String(w).toLowerCase())]);
  } catch (_) { /* no setting: the base list */ }
  return new Set(base);
}

/** @returns {Promise<Set<string>>} lower-case name words. Throws if the children table cannot be read. */
async function loadNames(db) {
  const set = new Set();
  const take = (rows, keys) => rows.forEach((r) => keys.forEach((k) => { if (typeof r.j[k] === 'string') words(r.j[k]).forEach((w) => set.add(w.toLowerCase())); }));
  const kids = await db.query(`SELECT to_jsonb(c) AS j FROM children c`);
  take(kids.rows, CHILD_KEYS);
  for (const [table, keys] of OTHER) {
    const { rows: [x] } = await db.query(`SELECT to_regclass($1) IS NOT NULL AS there`, [table]);
    if (!x.there) continue;
    take((await db.query(`SELECT to_jsonb(t) AS j FROM ${table} t`)).rows, keys);
  }
  for (const w of await allowWords(db)) set.delete(w);
  return set;
}

/** Positions of name words in text: [{start, end, word}]. */
function spans(text, names) {
  const s = String(text || '');
  const re = /\p{L}+/gu;
  const toks = [];
  let m;
  while ((m = re.exec(s))) toks.push({ start: m.index, end: m.index + m[0].length, word: m[0], low: m[0].toLowerCase() });
  const isName = (t) => !!t && t.word.length >= MIN && names.has(t.low);
  const cap = (t) => /^\p{Lu}/u.test(t.word);
  const joined = (a, b) => /^[ \t'’\-]{1,2}$/.test(s.slice(a.end, b.start));
  const out = [];
  toks.forEach((t, i) => {
    if (!isName(t)) return;
    if (!EVERYDAY.has(t.low)) { out.push(t); return; }
    if (!cap(t)) return;
    const prev = toks[i - 1], next = toks[i + 1];
    if ((isName(prev) && cap(prev) && joined(prev, t)) || (isName(next) && cap(next) && joined(t, next))) out.push(t);
  });
  return out;
}

const EMAIL_RE = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;
const OURS_RE = /@(example-nursery\.co\.uk|getwren\.co\.uk|[\w.-]+\.invalid|example\.(com|org))$/i;
const PHONE_RE = /(?<![\w/-])(\+44\s?\d|0[127]\d)(?:[\s-]?\d){8,9}(?![\w-])/g;

/** What would stop this text going to Claude: { names: [word…], contacts: n } */
function find(text, names) {
  const hits = [...new Set(spans(text, names).map((t) => t.word))];
  const mails = (String(text || '').match(EMAIL_RE) || []).filter((e) => !OURS_RE.test(e));
  const phones = String(text || '').match(PHONE_RE) || [];
  return { names: hits, contacts: mails.length + phones.length };
}
const clean = (r) => !r.names.length && !r.contacts;

/** The same text with every hit blanked out. */
function redact(text, names) {
  let s = String(text == null ? '' : text)
    .replace(EMAIL_RE, (e) => (OURS_RE.test(e) ? e : '[email]'))
    .replace(PHONE_RE, '[phone]');
  const sp = spans(s, names);
  for (let i = sp.length - 1; i >= 0; i--) s = s.slice(0, sp[i].start) + '[name]' + s.slice(sp[i].end);
  return s;
}

module.exports = { loadNames, find, clean, redact, spans, EVERYDAY };
