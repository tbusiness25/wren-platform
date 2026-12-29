'use strict';
const ai = require('./ai-models');
const sovereign = require('./sovereign-model');

// Words that tell Hermes (or a person typing) which organisation an item is about, when no domain was given.
// Only used to FILL IN match_domains when an item is added with none; never to widen an existing item.
const DOMAIN_HINTS = [
  [/\b(ealing\s+)?council\b|\bealing\b|\blocal authority\b|\bthe la\b|\bfamily information service\b/i, ['ealing.gov.uk']],
  [/\bofsted\b/i, ['ofsted.gov.uk']],
  [/\bhmrc\b|\btax office\b/i, ['hmrc.gov.uk']],
  [/\bdfe\b|\bdepartment for education\b/i, ['education.gov.uk']],
  [/\bxero\b/i, ['xero.com']],
  [/\bgocardless\b/i, ['gocardless.com']],
  [/\bico\b|\binformation commissioner\b/i, ['ico.org.uk']],
];
// Free mail providers: the domain says nothing about who sent it, so a domain match there is never enough.
const PUBLIC_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'hotmail.com', 'hotmail.co.uk', 'outlook.com', 'live.com',
  'live.co.uk', 'yahoo.com', 'yahoo.co.uk', 'icloud.com', 'me.com', 'aol.com', 'btinternet.com', 'sky.com', 'protonmail.com', 'proton.me']);

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'for', 'from', 'about', 'on', 'in', 're', 'reply', 'email', 'back']);

const clean = s => String(s == null ? '' : s).trim();
const lower = s => clean(s).toLowerCase();

function domainOf(addr) {
  const m = /@([^@\s>]+)\s*$/.exec(lower(addr));
  return m ? m[1].replace(/\.$/, '') : '';
}

function normList(v, fn) {
  const arr = Array.isArray(v) ? v : (v == null || v === '' ? [] : String(v).split(','));
  const out = [];
  for (const x of arr) { const y = fn(x); if (y && !out.includes(y)) out.push(y); }
  return out.slice(0, 20);
}
const normDomain = d => lower(d).replace(/^@/, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '').slice(0, 120);
const normAddr = a => { const s = lower(a); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) ? s.slice(0, 200) : ''; };
const normKw = k => lower(k).replace(/\s+/g, ' ').slice(0, 60);

/** Tidy an item as it comes in (from Hermes or a person). Fills match_domains from DOMAIN_HINTS when none were given. */
function normaliseItem(body) {
  const about = clean(body.about).slice(0, 300);
  const who = clean(body.who).slice(0, 120) || null;
  let domains = normList(body.match_domains, normDomain).filter(d => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d));
  const addresses = normList(body.match_addresses, normAddr);
  const keywords = normList(body.keywords, normKw).filter(k => k.length >= 3 && !STOP.has(k));
  if (!domains.length && !addresses.length) {
    const text = `${about} ${who || ''}`;
    for (const [re, ds] of DOMAIN_HINTS) if (re.test(text)) ds.forEach(d => { if (!domains.includes(d)) domains.push(d); });
  }
  domains = domains.filter(d => !PUBLIC_DOMAINS.has(d));
  let days = parseInt(body.expires_in_days, 10);
  if (!Number.isInteger(days) || days < 1) days = 60;
  days = Math.min(days, 365);
  const source = body.source === 'hermes' ? 'hermes' : 'manual';
  return { about, who, match_domains: domains, match_addresses: addresses, keywords, source, expires_in_days: days };
}

function hasWord(text, kw) {
  const esc = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`, 'i').test(text);
}

/** Stage 1: rules. Returns { matches, leftItems, leftMessages }. */
function deterministic(items, messages) {
  const matches = [];
  const usedItems = new Set(), usedMsgs = new Set();
  for (const it of items) {
    for (const m of messages) {
      if (usedMsgs.has(m.message_id)) continue;
      const from = lower(m.from_address), dom = lower(m.from_domain) || domainOf(from);
      const subj = clean(m.subject), snip = clean(m.snippet);
      const kwHits = (it.keywords || []).filter(k => hasWord(subj, k) || hasWord(snip, k));
      let why = null;
      if ((it.match_addresses || []).includes(from)) why = `sent from ${from}, the address on the watch`;
      else {
        const d = (it.match_domains || []).find(x => dom === x || dom.endsWith('.' + x));
        if (d) why = `sent from ${dom}${dom !== d ? ` (part of ${d})` : ''}, the organisation on the watch`;
      }
      if (why && kwHits.length) why += `; mentions ${kwHits.slice(0, 3).join(', ')}`;
      if (!why && kwHits.length) {
        const inSubject = (it.keywords || []).filter(k => hasWord(subj, k));
        // keywords alone: one in the subject, or two anywhere
        if (inSubject.length >= 1 || kwHits.length >= 2) why = `mentions ${kwHits.slice(0, 3).join(', ')}`;
      }
      if (why) {
        matches.push({ watch_id: it.id, message_id: m.message_id, why, how: 'rule' });
        usedItems.add(it.id); usedMsgs.add(m.message_id);
        break;   // one message per item per run
      }
    }
  }
  return {
    matches,
    leftItems: items.filter(i => !usedItems.has(i.id)),
    leftMessages: messages.filter(m => !usedMsgs.has(m.message_id)),
  };
}

/** Stage 2: the local model, leftovers only. Never throws; returns { matches, error }. */
async function byModel(items, messages, opts = {}) {
  if (!items.length || !messages.length) return { matches: [], error: null };
  const its = items.slice(0, 15), msgs = messages.slice(0, 20);
  const model = ai.modelFor('classify');
  const prompt =
`the owner runs a nursery. He told his assistant he is WAITING FOR these replies:
${its.map(i => `- W${i.id}: ${clean(i.about).slice(0, 200)}${i.who ? ` (from: ${clean(i.who).slice(0, 80)})` : ''}`).join('\n')}

New emails in his inbox:
${msgs.map(m => `- M${m.message_id}: from domain ${m.from_domain || '?'}; subject "${clean(m.subject).slice(0, 160)}"; starts "${clean(m.snippet).slice(0, 300)}"`).join('\n')}

Which emails are clearly the reply or news he was waiting for? Only pair them when you are confident: the same organisation or person AND the same subject. Newsletters, adverts, automatic notices and unrelated mail never count. Most runs have no pairs.
Reply with JSON only: {"pairs":[{"watch":"W<id>","email":"M<id>","why":"<one short reason, no people's names>"}]}`;
  try {
    const origin = sovereign.assertLocalHost(sovereign.OLLAMA);
    const res = await fetch(`${origin}/api/generate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, prompt, stream: false, format: 'json', think: false, keep_alive: -1,
        options: ai.optionsFor('classify', { temperature: 0, num_predict: 400 }) }),
      signal: AbortSignal.timeout(opts.timeoutMs || 60000),
    });
    if (!res.ok) return { matches: [], error: `model HTTP ${res.status}` };
    const j = await res.json();
    const v = sovereign.parseLooseJSON(j.response || j.thinking || '');
    const pairs = (v && Array.isArray(v.pairs)) ? v.pairs : [];
    const itemIds = new Set(its.map(i => String(i.id))), msgIds = new Set(msgs.map(m => String(m.message_id)));
    const out = [], usedI = new Set(), usedM = new Set();
    for (const p of pairs) {
      const w = String(p.watch || '').replace(/^W/i, ''), e = String(p.email || '').replace(/^M/i, '');
      if (!itemIds.has(w) || !msgIds.has(e) || usedI.has(w) || usedM.has(e)) continue;
      usedI.add(w); usedM.add(e);
      out.push({ watch_id: Number(w), message_id: e, why: clean(p.why).slice(0, 160) || 'the local model judged it the reply you were waiting for', how: 'model' });
    }
    return { matches: out, error: null, model };
  } catch (e) {
    return { matches: [], error: e.message.slice(0, 200) };
  }
}

/**
 * match(items, messages, { llm }) → { matches: [{watch_id, message_id, why, how}], model_error }
 * items: open watch rows. messages: [{message_id, from_address, from_domain, subject, snippet, received_at}]
 */
async function match(items, messages, opts = {}) {
  const d = deterministic(items || [], messages || []);
  let model = { matches: [], error: null };
  if (opts.llm !== false) model = await byModel(d.leftItems, d.leftMessages, opts);
  return { matches: d.matches.concat(model.matches), model_error: model.error };
}

/** The one Telegram line. Ids and organisations only: no sender name, no subject line (either can carry a name). */
function telegramLine(item, msg, why) {
  const dom = lower(msg.from_domain) || domainOf(msg.from_address);
  const fromWhat = !dom ? 'someone' : PUBLIC_DOMAINS.has(dom) ? 'a personal email address' : dom;
  const said = new Date(item.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Europe/London' });
  return `📬 New email from ${fromWhat} that looks like ${clean(item.about).replace(/[.\s]+$/, '')}. You said on ${said} you were waiting for this (${why}). Watch ${item.id}.`;
}

module.exports = { normaliseItem, deterministic, byModel, match, telegramLine, domainOf, DOMAIN_HINTS, PUBLIC_DOMAINS };
