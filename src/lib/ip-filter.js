'use strict';
/**
 * b548 — post-generation IP filter for model-written planning text.
 *
 * WHY THIS EXISTS. Story Studio asks a language model to write early-years planning
 * prose. Models have read the whole CPD internet, so when they are asked for a
 * "shared story then draw" session they will sometimes reach for a commercial
 * practitioner pack's coined terms, character names or slogans — Drawing Club's
 * "Message Centre", Helicopter Stories' name, and so on. The pedagogy is not anyone's
 * property; the NAMES are, and a resource that reads like a rival's resource is where
 * a passing-off argument starts. So nothing generated reaches a screen, a print card
 * or the database with one of those names in it.
 *
 * DELIBERATELY NOT IN THE PROMPT. The old guard in story-studio.js listed the banned
 * phrases to the model ("never say Drawing Club…"). Naming a thing in a prompt is the
 * single most reliable way to make a model think about it, so the prompt now asks only
 * for plain professional English (see ORIGINALITY_GUARD) and the names live here, on
 * the output side, where the model never sees them.
 *
 * HOW IT IS USED (src/routes/story-studio.js):
 *   - POST /plan, POST /plan-week — scan the generated pack. On a hit, regenerate ONCE;
 *     if the second attempt still hits, neutralise the phrase and log the count.
 *   - POST /, PATCH /:id, POST /weeks, PATCH /weeks/:id, PATCH /weeks/:id/days/:day_no —
 *     neutralise on the way into the database. There is no model to re-run on a save,
 *     and staff can paste anything into a textarea, so the save path cleans silently.
 *
 * Additive and self-contained: no schema, no table, no config. Reusable by any other
 * route that publishes model-written practitioner text.
 */

// ── The names. Phrase → the plain word we put in its place ────────────────────
// Replacements are chosen so a sentence still reads sensibly after the swap — including
// the people and companies, which become the ordinary noun the sentence needed anyway
// ('a practitioner', 'a training provider') rather than '', which leaves a dangling
// "written by  at " behind. _tidy below closes up any whitespace a swap opens.
const DENY_MAP = {
  'Drawing Clubs': 'drawing sessions',
  'Drawing Club': 'drawing session',
  'Mini Moments': 'moments',
  'Mini Moment': 'moment',
  'Message Centre': 'writing table',
  'Message Center': 'writing table',
  'Adventure Island': 'adventure',
  'Adventure Time': 'adventure',
  'Location Spells': 'secret marks',
  'Location Spell': 'secret mark',
  'Get-Up-Stand-Up': 'stand up and join in',
  '3Ms': 'moves',
  'cusp of confidence': 'almost ready',
  'book snuggle': 'sharing a book',
  'book snuggles': 'sharing a book',
  'story dreaming': 'story thinking',
  'story dreams': 'story thinking',
  'story dream': 'story thinking',
  'Golden Blend': 'mix',
  'Adult World': "the grown-ups' world",
  'Play Sandwich': 'play',
  'magic portals': 'doorways',
  'magic portal': 'doorway',
  'Babblejab': 'nonsense talk',
  'Noodle and Titch': 'the two friends',
  'Zoomer the Number Dog': 'the dog',
  'Professor Klunk': 'the inventor',
  'Cosy Club': 'quiet corner',
  'Cozy Club': 'quiet corner',
  'Pocketful of Play': 'play',
  'Greg Bottrill': 'a practitioner',
  'Tales from the Story Cupboard': 'stories',
  'Helicopter Stories': "acting out children's stories",
  'Helicopter Story': "acting out a child's story",
  'Helicopter Technique': "acting out children's stories",
  'MakeBelieve Arts': 'a training provider',
  'Trisha Lee': 'a practitioner',
};

function _escape(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// A phrase matches across any run of spaces or hyphens, so "Mini  Moments",
// "mini-moments" and "MINI MOMENTS" are all the same hit. Word boundaries stop
// "Adult World" firing inside a longer word. Longest phrase first so the plural
// form wins before the singular pattern gets a look.
const DENY = Object.keys(DENY_MAP)
  .sort((a, b) => b.length - a.length)
  .map(phrase => ({
    phrase,
    replacement: DENY_MAP[phrase],
    re: new RegExp('\\b' + phrase.trim().split(/[\s-]+/).map(_escape).join('[\\s\\-]+') + '\\b', 'gi'),
  }));

// Removing a name leaves "a session by  , which" behind. Close the gap.
function _tidy(s) {
  return s
    .replace(/ {2,}/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\(\s*\)/g, '')
    .replace(/^[\s,;:]+/, '')
    .trim();
}

/**
 * Count the banned phrases in a string / array / plain object, recursively.
 * @returns {Array<{term: string, count: number}>} one entry per phrase that hit,
 *          commonest first. Empty array means clean.
 */
function scan(value) {
  const counts = new Map();
  const walk = (v) => {
    if (typeof v === 'string') {
      for (const d of DENY) {
        const m = v.match(d.re);
        if (m) counts.set(d.phrase, (counts.get(d.phrase) || 0) + m.length);
      }
    } else if (Array.isArray(v)) {
      v.forEach(walk);
    } else if (v && typeof v === 'object') {
      Object.values(v).forEach(walk);
    }
  };
  walk(value);
  return [...counts.entries()]
    .map(([term, count]) => ({ term, count }))
    .sort((a, b) => b.count - a.count);
}

/** True if anything in `value` contains a banned phrase. */
function isClean(value) { return scan(value).length === 0; }

/**
 * Replace every banned phrase with its neutral word, recursively.
 * Returns a NEW value — the input is not mutated — plus what was found.
 * @returns {{ value: *, hits: Array<{term,count}>, total: number }}
 */
function clean(value) {
  const hits = scan(value);
  if (!hits.length) return { value, hits: [], total: 0 };
  const swap = (v) => {
    if (typeof v === 'string') {
      let out = v;
      for (const d of DENY) {
        if (d.re.test(out)) {
          d.re.lastIndex = 0;                     // `g` regexes are stateful
          out = out.replace(d.re, d.replacement);
        } else {
          d.re.lastIndex = 0;
        }
      }
      return out === v ? v : _tidy(out);
    }
    if (Array.isArray(v)) return v.map(swap);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, val] of Object.entries(v)) o[k] = swap(val);
      return o;
    }
    return v;
  };
  return { value: swap(value), hits, total: hits.reduce((n, h) => n + h.count, 0) };
}

/** One log line, so a pattern of hits is visible in the container log. */
function logHits(where, hits, note) {
  if (!hits || !hits.length) return;
  const total = hits.reduce((n, h) => n + h.count, 0);
  console.warn('[b548 ip-filter] %s — %d banned phrase%s (%s)%s',
    where, total, total === 1 ? '' : 's',
    hits.map(h => `${h.term}×${h.count}`).join(', '),
    note ? ` — ${note}` : '');
}

/**
 * The whole generate-side policy in one call: build a pack, and if it carries a
 * banned phrase, build it once more; if the second one is dirty too, neutralise.
 *
 * @param {Function} produce  async () => any — generate + normalise one pack.
 * @param {string}   where    label for the log line (e.g. 'POST /plan').
 * @returns {Promise<{ value:*, regenerated:boolean, filtered:boolean, hits:Array }>}
 */
async function produceClean(produce, where) {
  const first = await produce();
  const firstHits = scan(first);
  if (!firstHits.length) return { value: first, regenerated: false, filtered: false, hits: [] };

  logHits(where, firstHits, 'regenerating once');
  let second;
  try {
    second = await produce();
  } catch (e) {
    const c = clean(first);
    logHits(where, c.hits, `regeneration failed (${e.message}) — phrases replaced`);
    return { value: c.value, regenerated: false, filtered: true, hits: c.hits };
  }
  const secondHits = scan(second);
  if (!secondHits.length) return { value: second, regenerated: true, filtered: false, hits: [] };

  const c = clean(second);
  logHits(where, c.hits, 'still present after one regeneration — phrases replaced');
  return { value: c.value, regenerated: true, filtered: true, hits: c.hits };
}

module.exports = { scan, isClean, clean, logHits, produceClean, DENY_MAP };
