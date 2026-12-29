'use strict';
const crypto = require('crypto');

const COLLECTION = /^[a-z0-9_]{3,60}$/.test(process.env.MANUAL_COLLECTION || '') ? process.env.MANUAL_COLLECTION : 'wren_manual_v1';
const EMBED_MODEL = 'nomic-embed-text';
const MAX_CHUNK = 1800;     // characters; nomic-embed-text reads 2,048 tokens
const DOCS = { user: 'USER-MANUAL.md', dev: 'DEVELOPER-GUIDE.md' };
const qdrantUrl = () => String(process.env.MANUAL_QDRANT_URL || process.env.BRAIN_QDRANT_URL || 'http://qdrant-work:6333').replace(/\/+$/, '');

/** Page and API paths a chunk names in backticks: `/tasks.html`, `/ey/register`, `/finance.html#invoices`. */
function pagesIn(text) {
  const out = [];
  const re = /`(\/[A-Za-z0-9_\-./#?=&:]*)`/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    if (m[1].startsWith('/home/')) continue;
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/**
 * Split markdown into chunks by heading. Each chunk carries its heading trail ("Jobs › Send the invoices"),
 * so a chunk read on its own still says where it comes from. Long sections are split on blank lines.
 * @returns {Array<{heading:string, heading_path:string, part:number, line:number, text:string}>}
 */
function chunkByHeading(md, maxLen = MAX_CHUNK) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  const trail = [];
  let cur = { heading: '', level: 0, line: 1, body: [], path: '' };
  let fence = false;
  const push = () => { if (cur.body.join('\n').trim() || cur.heading) sections.push(cur); };
  lines.forEach((ln, i) => {
    if (/^\s*(```|~~~)/.test(ln)) fence = !fence;
    const h = !fence && /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(ln);
    if (h) {
      push();
      const level = h[1].length;
      trail.length = level - 1;
      trail[level - 1] = h[2].trim();
      cur = { heading: h[2].trim(), level, line: i + 1, body: [], path: trail.filter(Boolean).join(' › ') };
    } else cur.body.push(ln);
  });
  push();

  const chunks = [];
  for (const s of sections) {
    const body = s.body.join('\n').trim();
    if (body.length < 20) continue;            // a heading that only holds sub-headings
    const head = s.path || s.heading || 'Introduction';
    const parts = [];
    if (body.length <= maxLen) parts.push(body);
    else {
      let buf = '';
      for (const para of body.split(/\n\s*\n/)) {
        if (buf && (buf.length + para.length + 2) > maxLen) { parts.push(buf); buf = ''; }
        if (para.length > maxLen) {               // one huge paragraph or table: cut on line ends
          for (const l of para.split('\n')) {
            if (buf && (buf.length + l.length + 1) > maxLen) { parts.push(buf); buf = ''; }
            buf += (buf ? '\n' : '') + l.slice(0, maxLen);
          }
        } else buf += (buf ? '\n\n' : '') + para;
      }
      if (buf.trim()) parts.push(buf);
    }
    parts.forEach((p, i) => chunks.push({
      heading: s.heading || 'Introduction', heading_path: head, part: i + 1, line: s.line,
      text: `${head}${parts.length > 1 ? ` (part ${i + 1} of ${parts.length})` : ''}\n\n${p.trim()}`,
    }));
  }
  return chunks;
}

// Words that are also given names or surnames. A capitalised "Mark" at the start of a step is the verb.
const ORDINARY = new Set(('may june april august summer autumn dawn eve grace faith hope joy rose ivy daisy lily poppy holly olive ' +
  'violet amber ruby jade pearl hazel iris robin wren finch jay sky river brook mark will bill art pat sue rob nick bob penny ' +
  'page read young long short small little brown green white black gray grey king bell cook baker carter cooper mason day child ' +
  'wood hall field park price rate banks bank lane hill green ford stone rich early major miles best love sharp west east north ' +
  'south case chase card cash dean earl bishop abbot lord knight noble frank ernest art chance christian angel angels gene ' +
  'roost nest egg seed nursery manager deputy').split(/\s+/));
const NOT_NAMES = new Set('mum dad mother father and the mr mrs ms miss dr of for nan gran grandma grandad aunt uncle step carer work home mobile tel'.split(' '));
const ALWAYS_ALLOWED = ['toby', 'clare', 'cally'];   // named as roles in the manuals ("needs the owner")

const cleanName = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/[^\p{L}'’\- ]/gu, ' ').replace(/\s+/g, ' ').trim();
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Build the check that keeps people out of the manual store.
 * @param {Array<{first?:string,last?:string,full?:string}>} people   children and contacts
 * @param {object} [opts]
 * @param {string[]} [opts.allow]       extra allowed single words (lower case)
 * @param {string}   [opts.corpus]      the manuals' own text: a word the manual also uses in lower case ("mark the
 *                                      register") is an ordinary word, not a name
 * @returns {(text:string)=>null|{rule:'full_name'|'name_word'|'email_address'|'phone_number', line:number}}   never returns the name itself
 */
function buildNameGuard(people, opts = {}) {
  const allow = new Set([...ALWAYS_ALLOWED, ...(opts.allow || []).map((s) => String(s).toLowerCase())]);
  const ordinary = new Set(ORDINARY);
  for (const w of String(opts.corpus || '').match(/(?<![\p{L}'’])[a-z]{3,}(?![\p{L}])/gu) || []) ordinary.add(w);
  const fulls = new Set();   // "first last", lower case
  const words = new Set();   // single name words, lower case
  for (const p of people || []) {
    // an email address or phone number kept in a name box is not a name (the email / phone rules below cover those)
    if (/[@\d]/.test(`${p.full || ''}${p.first || ''}${p.last || ''}`) || /\.(co|com|org|uk|net|gov|sch|io)\b/i.test(`${p.full || ''} ${p.last || ''}`)) continue;   // …nor is a web address
    let first = cleanName(p.first), last = cleanName(p.last);
    const full = cleanName(p.full);
    if (full && !first && !last) { const bits = full.split(' '); if (bits.length >= 2) { first = bits[0]; last = bits[bits.length - 1]; } else first = full; }
    const f = first.toLowerCase(), l = last.toLowerCase();
    if (f && l && (f.length + l.length) >= 4) fulls.add(`${f} ${l}`);
    if (full && full.includes(' ')) {
      fulls.add(full.toLowerCase());
      // free-text names ("First Last (mum)", "Last, First", "A & B Last"): every neighbouring pair of words is also a
      // name to refuse, unless both are ordinary words (an organisation such as "Tax-Free Childcare")
      const ws = full.toLowerCase().split(' ').filter((w) => w.length >= 2);
      for (let i = 0; i + 1 < ws.length; i++) {
        if (ordinary.has(ws[i]) && ordinary.has(ws[i + 1])) continue;
        if (NOT_NAMES.has(ws[i]) || NOT_NAMES.has(ws[i + 1])) continue;
        fulls.add(`${ws[i]} ${ws[i + 1]}`);
      }
    }
    // Single name words come from people given as first + last (children). A contact's free-text full_name can be
    // an organisation ("Tax-Free Childcare"), so those are matched as the whole name only (opts.singleWordsFromFull to widen).
    if (p.full && !p.first && !p.last && !opts.singleWordsFromFull) continue;
    for (const w of `${first} ${last}`.split(/[ \-]/)) {
      const lw = w.toLowerCase();
      if (lw.length >= 3 && !allow.has(lw) && !ordinary.has(lw)) words.add(lw);
    }
  }
  const fullRes = [...fulls].map((n) => new RegExp(`(?<![\\p{L}])${n.split(' ').map(reEsc).join('[\\s\\u00a0.,;:()\\[\\]"/-]+')}(?![\\p{L}])`, 'iu'));   // parts may be split by spaces, line ends or punctuation
  const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;

  return function check(text) {
    const t = String(text || '');
    // contact details have no place in a manual either, whoever's they are
    let cm = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/.exec(t);
    if (cm) return { rule: 'email_address', line: lineOf(t, cm.index) };
    cm = /(?<![\d.])(?:\+44[\s-]?\d|0[1-9])(?:[\s-]?\d){8,10}(?!\d)/.exec(t);
    if (cm) return { rule: 'phone_number', line: lineOf(t, cm.index) };
    for (const re of fullRes) { const m = re.exec(t); if (m) return { rule: 'full_name', line: lineOf(t, m.index) }; }
    // A single name word counts only when written as a name: capitalised, and not an ordinary or allowed word.
    const re = /(?<![\p{L}'’])\p{Lu}[\p{L}'’]{2,}(?![\p{L}])/gu;
    let m;
    while ((m = re.exec(t))) {
      const lw = m[0].toLowerCase().replace(/['’]s$/, '');
      if (words.has(lw)) return { rule: 'name_word', line: lineOf(t, m.index) };
    }
    return null;
  };
}

/** A stable qdrant point id (a UUID) for a chunk. */
function pointId(doc, headingPath, part) {
  const h = crypto.createHash('sha256').update(`${doc}\n${headingPath}\n${part}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** One embedding from the local box. `origin` must already have passed assertLocalHost(). */
async function embed(origin, text, kind) {
  const prefix = kind === 'query' ? 'search_query: ' : 'search_document: ';
  const r = await fetch(`${origin}/api/embeddings`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: EMBED_MODEL, prompt: prefix + String(text).slice(0, 6000) }), signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`embed HTTP ${r.status}`);
  const j = await r.json();
  if (!Array.isArray(j.embedding) || !j.embedding.length) throw new Error('embed: no vector');
  return j.embedding;
}

/**
 * Search the manuals. Quiet on failure (returns []), like every other knowledge source: an answer without
 * the manual says so, it does not crash.
 * @param {string} question
 * @param {{docs?:string[], limit?:number, minScore?:number}} [opts]   docs: ['user'] (default) or ['user','dev']
 * @returns {Promise<Array<{doc:string, heading:string, heading_path:string, text:string, pages:string[], score:number}>>}
 */
async function search(question, opts = {}) {
  const docs = (opts.docs && opts.docs.length ? opts.docs : ['user']).filter((d) => DOCS[d]);
  try {
    const { assertLocalHost } = require('./sovereign-model');
    const ai = require('./ai-models');
    const vector = await embed(assertLocalHost(ai.host()), question, 'query');
    const r = await fetch(`${qdrantUrl()}/collections/${COLLECTION}/points/search`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vector, limit: Math.min(12, opts.limit || 6), with_payload: true,
        filter: { must: [{ key: 'doc', match: { any: docs } }] } }), signal: AbortSignal.timeout(8000) });
    if (!r.ok) return [];
    const min = opts.minScore == null ? 0.45 : opts.minScore;
    return ((await r.json()).result || []).filter((p) => p.score == null || p.score >= min).map((p) => {
      const pl = p.payload || {};
      return { doc: pl.doc, heading: pl.heading, heading_path: pl.heading_path, text: String(pl.text || ''), pages: Array.isArray(pl.pages) ? pl.pages : [], score: p.score };
    });
  } catch (e) {
    console.warn('[manual-rag] search unavailable:', e.message);
    return [];
  }
}

module.exports = { COLLECTION, EMBED_MODEL, DOCS, MAX_CHUNK, qdrantUrl, pagesIn, chunkByHeading, buildNameGuard, pointId, embed, search };
