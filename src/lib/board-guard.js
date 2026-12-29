'use strict';
/**
 * board-guard.js — 24 Dec 2026. What the board's assistant is never given, and the blanking of names in what it is given.
 *
 * The model is the nursery's own (nothing leaves the building), but the board is also read by Hermes, which talks to a phone. So:
 *   1. some cards are a person's only: safeguarding, a warning or dismissal, passwords and keys, Claude's own build jobs. The assistant is
 *      not shown them; the card says so in plain words.
 *   2. everything it does read has names, addresses and phone numbers blanked first, and what it writes is checked again on the way in.
 */
const gate = require('./name-gate');
const { SAFEGUARD_RE_BROAD } = require('./safeguarding-keywords');

// Words that sit in the name columns of real records ("Funding", "Not known") and are ordinary words in a task. One alone is not a name.
const ORDINARY = new Set(('not known none unknown funding funded enquiry enquiries google jan feb mar apr jun jul aug sep sept oct nov dec sun mon tue wed thu fri sat ' +
  'monday tuesday wednesday thursday friday saturday sunday january february march april june july august september october november december ' +
  'baby pre preschool toddler toddlers sibling siblings twin twins full part time session sessions morning afternoon start starts starting date dates ' +
  'email phone call letter form forms bill bills invoice invoices payment payments paid council ealing ofsted government website online portal place places ' +
  'waiting list visit tour tours booking booked contact contacts other others also from there their they this that with your ours when what where which ' +
  'said says asked reply replied sent send need needs please thanks thank you regards hello dear yes maybe later soon today tomorrow week weeks month months year years ' +
  'social worker health visitor doctor surgery hospital school primary academy collection collect pick drop holiday closed open private public free hours hour rate rates ' +
  'policy policies training course courses certificate rota cover absence sick leave staff manager deputy leader apprentice chef kitchen menu food allergy allergies ' +
  'repair repairs boiler heating window door garden fire alarm test tests risk assessment first aid key keys code codes light lights water ' +
  'one two three four five six seven eight nine ten eleven twelve half second third person people fix fixed service services').split(/\s+/));

const PATTERNS = [
  { key: 'safeguarding', re: SAFEGUARD_RE_BROAD, why: 'This may be a safeguarding matter. The assistant has not read it and will not.' },
  { key: 'staffing',     re: /\b(disciplin\w*|grievance\w*|dismiss\w*|sack(?:ed|ing)?|redundan\w*|written warning|verbal warning|final warning|warning letter|gross misconduct|capability (?:process|procedure|meeting)|whistleblow\w*|settlement agreement)\b/i,
    why: 'This is a private staffing matter. The assistant leaves these to a person.' },
  { key: 'keys',         re: /\b(passwords?|passcodes?|pass ?phrases?|pin (?:code|number|reset)|reset (?:the |his |her |a )?pin|api keys?|private keys?|secret keys?|tokens?|2fa|two-factor|jwt\w*|credentials?|rotate (?:the |a |every )?(?:keys?|secrets?)|recovery codes?)\b/i,
    why: 'This is about passwords or keys. Only a person changes those.' },
];
// "the safeguarding policy page" is a screen, not a concern: same allowance as src/lib/claude-queue.js. A concern word anywhere else still holds.
const NOT_A_CONCERN = /safeguarding\s+(page|screen|policy|policies|module|form|tab|route|training|course|certificate|refresher|lead'?s? training)/gi;

/** @returns {{key:string, why:string}|null} why the assistant may not have this card. `text` = title, detail, notes, everything it would read. */
function offLimits(task, text) {
  if (task.action_kind === 'claude' || task.claude_state) return { key: 'claude', why: 'This is one of Claude\'s build jobs, not one for the assistant.' };
  if (/safeguard|concern|incident|medicine/i.test(String(task.linked_to || '')) || (task.tags || []).some((t) => /safeguard/i.test(String(t)))) return { key: 'safeguarding', why: PATTERNS[0].why };
  const s = String(text || '').replace(NOT_A_CONCERN, ' ');
  for (const p of PATTERNS) if (p.re.test(s)) return { key: p.key, why: p.why };
  return null;
}

/** The name list, less the ordinary words above. Throws if the children cannot be read: no list, no assistant. */
async function names(db) {
  const set = await gate.loadNames(db);
  for (const w of ORDINARY) set.delete(w);
  return set;
}
/** The list plus the words of one more person's name (the sender of the email being read). */
function withNames(set, who) {
  const more = String(who || '').toLowerCase().split(/[^\p{L}]+/u).filter((w) => w.length >= 3 && !ORDINARY.has(w) && !gate.EVERYDAY.has(w));
  return more.length ? new Set([...set, ...more]) : set;
}
const SECRET = () => { try { return require('./secret-redact').redact; } catch (_) { return (s) => ({ text: s }); } };
function blank(text, set) {
  const s = String(text == null ? '' : text);
  if (!s) return '';
  let t; try { t = SECRET()(s).text; } catch (_) { t = s; }
  return gate.redact(t == null ? s : t, set);
}
/** Blank every string inside a value (a brief is lists of small objects). Links and ids are left alone. */
function blankDeep(v, set, skip = ['url', 'date', 'id', 'n', 'kind', 'audience']) {
  if (typeof v === 'string') return blank(v, set);
  if (Array.isArray(v)) return v.map((x) => blankDeep(x, set, skip));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, skip.includes(k) ? x : blankDeep(x, set, skip)]));
  return v;
}
module.exports = { offLimits, names, withNames, blank, blankDeep, ORDINARY, PATTERNS };
