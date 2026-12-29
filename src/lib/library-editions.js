'use strict';
/**
 * library-editions.js (26 Dec 2026): which edition of a statutory document is the rule today.
 *
 * The shared library (public.gov_corpus_documents) keeps old editions of the EYFS framework, KCSIE, Working Together and
 * the rest, because somebody will ask what the rule used to be. An old edition must never be quoted as the rule. This is
 * the ONE place that decides, for every search: Ask Wren, the task board, the Decide page, the policy helper, the staff chat.
 *
 *   IN FORCE    the newest edition whose start date has passed
 *   SUPERSEDED  anything older: left out, unless the question asks what the rules used to be, and then labelled with its dates
 *   COMING      published but not started (the EYFS is published in the summer and starts on 1 September): left out until it starts
 *
 * Nothing here names a year. A new edition added to the library takes over on its own start date.
 */
const DAY = 864e5;
const TTL_MS = 5 * 60 * 1000;
const cache = new WeakMap();   // per pool, so a test's own connection never sees another's list

/** Documents we can recognise by name. Anchored: "DfE: Changes to the EYFS framework" and our own policies are not the framework. */
const KNOWN = [
  { key: 'development-matters', re: /development matters/i },
  { key: 'eyfs-childminders', re: /(?:eyfs|early years foundation stage)\b.{0,40}framework.{0,40}childminder/i },
  { key: 'eyfs', re: /(?:eyfs|early years foundation stage)(?: \(eyfs\))?,? (?:statutory )?framework|statutory framework for the (?:eyfs|early years foundation stage)/i },
  { key: 'kcsie', re: /kcsie|keeping children safe in education/i },
  { key: 'working-together', re: /working together to safeguard/i, ask: /working together/i },
  { key: 'send-code', re: /send code of practice|special educational needs and disability code/i },
  { key: 'funded-entitlement', re: /funded early (?:education|years) entitlement|early education and childcare statutory guidance/i },
  { key: 'prevent', re: /prevent duty/i },
];
const DEFAULT_FAMILY = 'eyfs';
const NAME_PREFIX = /^(?:wren verified quick-facts [—–-] |the )/i;

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const pad = (n) => String(n).padStart(2, '0');
const ymdOf = (d) => (d instanceof Date ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : String(d || '').slice(0, 10));
const longDate = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return `${d} ${MONTHS[m - 1][0].toUpperCase()}${MONTHS[m - 1].slice(1)} ${y}`; };
const monthYear = (ymd) => longDate(ymd).replace(/^\d+ /, '');
const dayBefore = (ymd) => new Date(Date.parse(ymd + 'T12:00:00Z') - DAY).toISOString().slice(0, 10);

/** The edition a title or label names: { ymd, exact } (exact = it gave a month), or null when it names none. */
function dateIn(label) {
  const s = String(label || '');
  const m = new RegExp(`\\b(${MONTHS.join('|')}) (20\\d\\d)\\b`, 'i').exec(s);
  if (m) return { ymd: `${m[2]}-${pad(MONTHS.indexOf(m[1].toLowerCase()) + 1)}-01`, exact: true };
  const y = /\b(20\d\d)\b/.exec(s);
  return y ? { ymd: `${y[1]}-01-01`, exact: false } : null;
}
const bareTitle = (t) => String(t || '').replace(/\s*\([^()]*20\d\d[^()]*\)\s*$/, '').replace(/\s+20\d\d$/, '').trim();
const plain = (t) => bareTitle(t).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** The family a library document or a passage label belongs to, by its name. */
function familyOf(name) {
  const s = String(name || '').replace(NAME_PREFIX, '');
  const k = KNOWN.find((f) => { const m = f.re.exec(s); return m && m.index === 0; });
  return k ? k.key : null;
}

/** Group library rows into families, oldest edition first, each marked in_force, superseded or coming. Pure. */
function group(rows, today = new Date()) {
  const now = ymdOf(today), byId = new Map(rows.map((r) => [r.id, r])), families = new Map();
  const keyFor = (r, hops = 0) => familyOf(r.title) || (r.superseded_by_id && byId.has(r.superseded_by_id) && hops < 20 ? keyFor(byId.get(r.superseded_by_id), hops + 1) : plain(r.title));
  for (const r of rows) {
    if (/-undone-\d+$/.test(r.slug)) continue;   // a copy set aside by an undo, not an edition
    const named = dateIn(r.title), start = r.current_version_date ? ymdOf(r.current_version_date) : named ? named.ymd : null;
    const e = { id: r.id, slug: r.slug, title: r.title, url: r.source_url || null, publisher: r.publisher || null, start, exact: !!r.current_version_date, current: !!r.is_current };
    const key = keyFor(r);
    e.family = key;
    if (!families.has(key)) families.set(key, []);
    families.get(key).push(e);
  }
  for (const list of families.values()) {
    list.sort((a, b) => String(a.start || '').localeCompare(String(b.start || '')) || Number(a.current) - Number(b.current));
    const started = list.filter((e) => !e.start || e.start <= now);
    // The library's own mark settles a tie or a withdrawn edition; a mark on one that has not started does not.
    const live = started.filter((e) => e.current).pop() || (list.some((e) => e.current) ? started[started.length - 1] : null);
    list.forEach((e, i) => {
      e.state = e === live ? 'in_force' : e.start && e.start > now ? 'coming' : 'superseded';
      const next = list.slice(i + 1).find((n) => n.start && n.start > (e.start || '') && n.start <= now);
      e.until = e.state === 'superseded' && next ? dayBefore(next.start) : null;
    });
  }
  return families;
}

async function load(db, today) {
  const hit = cache.get(db);
  if (!today && hit && Date.now() - hit.at < TTL_MS) return hit.families;
  const { rows } = await db.query('SELECT id, slug, title, publisher, source_url, current_version_date::text AS current_version_date, superseded_by_id, is_current FROM public.gov_corpus_documents');
  const families = group(rows, today || new Date());
  if (!today) cache.set(db, { at: Date.now(), families });
  return families;
}
const inForce = (list) => (list || []).find((e) => e.state === 'in_force') || null;

/** What a person sees beside an answer. */
function labelFor(e) {
  const t = bareTitle(e.title).replace(/^Early Years Foundation Stage Statutory Framework/i, 'EYFS statutory framework'), when = !e.start ? '' : e.exact ? monthYear(e.start) : e.start.slice(0, 4);
  if (e.state === 'in_force') return when ? `${t}, ${when} edition` : t;
  if (e.state === 'coming') return `${t}, ${when} edition (not in force until ${longDate(e.start)})`;
  return `${t}, ${when ? when + ' edition' : 'an older edition'} (old edition${e.until ? `, replaced on ${longDate(new Date(Date.parse(e.until + 'T12:00:00Z') + DAY).toISOString().slice(0, 10))}` : ''})`;
}
const datesOf = (e) => (e.exact && e.until ? `in force from ${longDate(e.start)} to ${longDate(e.until)}` : e.until ? `in force until ${longDate(e.until)}` : 'no longer in force');

/** in_force, superseded, coming, or null when a passage is not from an edition of a library document. */
function stateOf(families, chunk) {
  const key = chunk.family || familyOf(chunk.source_label || chunk.label || chunk.title);
  const list = key && families.get(key), live = inForce(list);
  if (!live || !live.start) return null;
  const named = chunk.edition ? { ymd: chunk.edition, exact: true } : dateIn(chunk.source_label || chunk.label || chunk.title);
  if (!named) return null;
  const n = named.exact ? 7 : 4, a = named.ymd.slice(0, n), b = live.start.slice(0, n);
  return a === b ? 'in_force' : a < b ? 'superseded' : 'coming';
}

// ── does the question ask about the past? ────────────────────────────────────
const RULE = '(?:rules?|ratios?|frameworks?|eyfs|guidance|editions?|versions?|requirements?|wording|law|kcsie|statutory|regulations?)';
const ABOUT_RULES = new RegExp(`\\b${RULE}\\b|\\b(?:required?|allowed|must|have to|legal(?:ly)?|minimum|working together|keeping children safe|development matters|send code|ofsted)\\b`, 'i');
const OLD_RULES = new RegExp([
  `\\b(?:previous|old|older|earlier|former|last year'?s?|out of date|outdated|superseded|replaced)\\s+(?:\\w+\\s+){0,2}${RULE}\\b`,
  `\\bwhat(?:'s| is| has| have| was| were)?\\s+(?:\\w+\\s+){0,2}(?:changed|different|new)\\b.{0,60}\\b${RULE}\\b`,
  `\\bchange[sd]?\\b.{0,30}\\b(?:to|in|from|between)\\b.{0,30}\\b${RULE}\\b`, `\\b${RULE}\\b.{0,40}\\bchanged?\\b`,
  `\\b(?:what|how|which)\\b.{0,30}\\b(?:did|was|were)\\b.{0,60}\\b${RULE}\\b.{0,60}\\b(?:before|then|previously|last year|originally)\\b`,
].join('|'), 'i');
const USED_TO = /(?<!\bbe )(?<!\bis )(?<!\bare )\buse[d]? to (?:be|say|require|allow|state|need|have|ask|mean)\b|\b(?:previously|formerly|in the past|before (?:the )?(?:\w+ )?(?:20\d\d|change|update|new (?:framework|rules|edition|version)))\b/i;

/** @returns {null | { year: number|null, families: string[] }} null = answer from what is in force today. */
function asksAboutThePast(question, families) {
  const q = String(question || '');
  const named = KNOWN.filter((k) => (k.ask || k.re).test(q)).map((k) => k.key);
  const keys = named.length ? named : [DEFAULT_FAMILY];
  const live = keys.map((k) => inForce(families.get(k))).filter((e) => e && e.start);
  if (!live.length) return null;
  // A year counts only beside the name of a rule: "the 2025 framework", "ratios in 2024", not "a child born in 2024".
  const beside = new RegExp(`\\b${RULE}\\b.{0,30}?\\b(20\\d\\d)\\b|\\b(20\\d\\d)\\b (?:\\w+ )?${RULE}\\b|\\b(?:working together|keeping children safe in education|development matters|send code(?: of practice)?)\\b.{0,20}?\\b(20\\d\\d)\\b`, 'gi');
  const years = [...q.replace(/\bborn\b.{0,20}20\d\d/gi, 'born').matchAll(beside)].map((m) => Number(m[1] || m[2] || m[3]));
  const oldest = Math.min(...live.map((e) => Number(e.start.slice(0, 4))));
  const year = years.filter((y) => y < oldest).sort()[0] || null;
  const cue = OLD_RULES.test(q) || (USED_TO.test(q) && ABOUT_RULES.test(q));
  if (!year && !cue) return null;
  return { year, families: keys };
}

// ── passages from the library itself ─────────────────────────────────────────
const NOISE = new Set(`what when does with that this have your they about should would could from were before after used previous previously older earlier former
  last year rule rules framework statutory eyfs guidance edition version wording requirement requirements changed change changes different between since then there their
  which must need said says tell child children nursery setting many much often kcsie keeping education working together safeguard september january replaced superseded
  early years foundation stage allowed being been will into them than also only just know where updated update`.split(/\s+/));
/** The words a question turns on, shortened so "sleeping" finds "sleep" and "volunteers" finds "volunteer". */
function topicWords(q) {
  const w = [...new Set(String(q || '').toLowerCase().replace(/[^a-z\s-]/g, ' ').split(/[\s-]+/))].filter((x) => x.length > 2 && !['the', 'and', 'for', 'are', 'was', 'did', 'how', 'who', 'can', 'our', 'its', 'has', 'had', 'you', 'any', 'all', 'not', 'use', 'per', 'say', 'old', 'new'].includes(x));
  return w.filter((x) => !NOISE.has(x));
}
const stem = (w) => (w.length > 5 ? w.replace(/(?:ing|ers|ies|ed|es|s)$/, '') : w.replace(/s$/, ''));

/** The part of a long passage that the question is about. The start of the passage is not always it. */
function passageAround(text, question, max = 1800) {
  const t = String(text || '');
  if (t.length <= max) return t;
  const words = topicWords(question).map(stem).filter((w) => w.length > 2);
  if (!words.length) return t.slice(0, max);
  const low = t.toLowerCase(), weight = new Map(words.map((w) => [w, 1 / Math.max(1, low.split(w).length - 1)]));
  const starts = [0, ...[...t.matchAll(/(?:\n|[.;:]\s)/g)].map((m) => m.index + m[0].length)].filter((i) => i < t.length - max / 3);
  // A numbered paragraph that opens on the subject ("References 3.20 Providers must obtain…") is the rule itself; a footnote that mentions it is not.
  const paras = [...low.matchAll(/\b\d{1,2}\.\d{1,3}\b/g)].map((m) => ({ at: m.index, hits: words.filter((w) => low.slice(Math.max(0, m.index - 40), m.index + 110).includes(w)).length / words.length })).filter((p) => p.hits > 0);
  let best = 0, top = -1;
  for (const s of starts) {
    const win = low.slice(s, s + max);
    let score = 0;
    for (const [w, k] of weight) { const n = win.split(w).length - 1; if (n) score += 1 + k * n; }
    score += 2 * Math.max(0, ...paras.filter((p) => p.at >= s - 60 && p.at < s + max - Math.min(400, max / 3)).map((p) => p.hits));
    if (score > top + 0.01) { top = score; best = s; }
  }
  // A little of what comes before, so the paragraph keeps its number and heading.
  const from = Math.max(0, best - 120);
  return (from ? '… ' : '') + t.slice(from, from + max);
}

/** Full-text search inside chosen editions, best first. `db` is any pool or client. */
async function searchEditions(db, editions, question, limit = 2) {
  if (!editions.length) return [];
  const topic = topicWords(question), words = topic.length ? topic : String(question || '').toLowerCase().match(/[a-z]{4,}/g) || [];
  if (!words.length) return [];
  const { rows } = await db.query(
    `SELECT c.document_id, c.content_text, ts_rank_cd(c.search_vector, q, 1) AS rank
       FROM public.gov_corpus_chunks c, to_tsquery('english', $2) q
      WHERE c.document_id = ANY($1::int[]) AND c.search_vector @@ q ORDER BY rank DESC LIMIT 25`,
    [editions.map((e) => e.id), words.map((w) => w.replace(/[^a-z]/g, '')).filter(Boolean).join(' | ')]);
  const stems = words.map(stem), of = new Map(editions.map((e) => [e.id, e]));
  // A contents page names every topic and says nothing: dotted leaders give it away.
  const scored = rows.filter((r) => (r.content_text.match(/\.{8,}/g) || []).length < 4)
    .map((r) => { const low = r.content_text.toLowerCase(); const e = of.get(r.document_id); return { e, text: r.content_text, hits: stems.filter((s) => low.includes(s)).length / stems.length, rank: Number(r.rank), first: e.family === DEFAULT_FAMILY ? 0.2 : 0 }; })
    .filter((r) => r.hits >= (stems.length > 2 ? 0.5 : 0.34))
    // The EYFS framework is the document that binds a nursery, so it wins a near tie with one written for schools or councils.
    .sort((a, b) => (b.hits + b.first) - (a.hits + a.first) || b.rank - a.rank);
  return scored.slice(0, limit).map((r) => passage(r.e, passageAround(r.text, question)));
}
function passage(e, text) {
  const old = e.state === 'superseded';
  return {
    source_label: labelFor(e), title: labelFor(e), source_url: e.url, category: 'statutory', licence: 'ogl_v3', score: 0.7,
    edition_state: e.state, document_id: e.id, start: e.start,
    text: old ? `[OLD EDITION, ${datesOf(e)}. This is history, not the rule today.] ${text}` : text,
  };
}

/** Passages from what is in force today, from any library document (or only the families named). */
async function current(db, question, { limit = 5, families: only = null, audience = null } = {}) {
  const families = await load(db);
  // The childminders' framework has its own ratios: it answers only when somebody asks about childminders.
  const fits = (k) => (only ? only.includes(k) : k !== 'eyfs-childminders' || /childmind/i.test(question));
  let list = [...families].filter(([k]) => fits(k)).map(([, l]) => inForce(l)).filter(Boolean);
  if (audience) {
    const { rows } = await db.query('SELECT id FROM public.gov_corpus_documents WHERE audience = ANY($1)', [audience]);
    const ok = new Set(rows.map((r) => r.id)); list = list.filter((e) => ok.has(e.id));
  }
  return searchEditions(db, list, question, limit);
}

/** What the rules used to be, for a question that asks. Says so plainly when the library does not hold it. */
async function past(db, question, ask, limit = 2) {
  const families = await load(db);
  const old = ask.families.flatMap((k) => (families.get(k) || []).filter((e) => e.state === 'superseded'));
  const inYear = (e) => !ask.year || ((!e.start || Number(e.start.slice(0, 4)) <= ask.year) && (!e.until || Number(e.until.slice(0, 4)) >= ask.year));
  // Newest of the old ones first: "the old rule" means the one before this.
  const wanted = old.filter(inYear).sort((a, b) => String(b.start || '').localeCompare(String(a.start || '')));
  const found = [];
  for (const e of wanted) { if (found.length >= limit) break; found.push(...await searchEditions(db, [e], question, limit - found.length)); }
  if (found.length) return found;
  const held = old.map((e) => labelFor(e)).join('; ');
  return [{
    source_label: "Wren's library of official documents", title: "Wren's library", source_url: null, category: 'statutory', licence: null, score: 0.7, edition_state: 'note',
    text: `The library has nothing on this from ${ask.year ? ask.year : 'an older edition'}. ${held ? `The older editions it holds are: ${held}.` : 'It holds no older editions.'} Say that Wren does not hold the old wording. Do not give it from memory.`,
  }];
}

/**
 * Take a search's passages and leave only what may be quoted today. Passages from an old edition, or one that has not
 * started, come out; if any did, the wording in force is looked up in their place.
 * @returns {Promise<{ chunks: Array, fresh: Array, past: Array, dropped: number }>}
 */
async function settle(db, question, lists, { asked = question } = {}) {
  let families;
  try { families = await load(db); } catch (e) { return { lists, fresh: [], past: [], dropped: 0 }; }   // an install with no library
  const gone = new Set(); let dropped = 0;
  const kept = lists.map((l) => l.filter((c) => {
    const s = stateOf(families, c);
    if (s !== 'superseded' && s !== 'coming') return true;
    dropped++; gone.add(c.family || familyOf(c.source_label || c.label || c.title));
    return false;
  }));
  const ask = asksAboutThePast(asked, families) || (asked !== question ? asksAboutThePast(question, families) : null);
  const [fresh, was] = await Promise.all([
    // …and a question about the past always gets today's wording first.
    gone.size || ask ? current(db, question, { families: [...new Set([...gone, ...(ask ? ask.families : [])])], limit: 2 }).catch(() => []) : [],
    ask ? past(db, topicWords(question).length ? question : asked, ask).catch(() => []) : [],
  ]);
  return { lists: kept, fresh, past: was, dropped };
}

const RULE_FOR_THE_MODEL = 'A passage marked OLD EDITION is history. Give the rule in force today first, then say what it used to be and the dates. Never present an old edition as the rule.';

module.exports = { KNOWN, group, load, inForce, labelFor, stateOf, familyOf, dateIn, asksAboutThePast, passageAround, topicWords, searchEditions, current, past, settle, RULE_FOR_THE_MODEL };
