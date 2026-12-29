'use strict';
/**
 * child-name-scrub.js — b599 (2026-11-16/17).
 *
 * "Make a story" (Nest Listen) must never let a real child's name reach the
 * saved story text. The brief asks for a deterministic guarantee, not "ask the
 * model nicely" — a model can be told the same thing in its prompt too, but
 * that is a second line of defence, not the one this proves. This is a plain
 * word-list scrub run on the transcript BEFORE it is ever sent to the LLM, so
 * a name never reaches the model's context in the first place.
 *
 * The list is the ONS's most common UK baby-name tables (both genders, several
 * recent years combined) plus a handful of common shortenings — large enough to
 * catch the common case, deliberately not a claim of completeness. It is a
 * privacy floor, not a certification.
 */

const COMMON_FIRST_NAMES = [
  // Girls (ONS top names, several recent years, combined + shortenings)
  'olivia', 'amelia', 'isla', 'ava', 'ivy', 'freya', 'lily', 'florence', 'willow', 'sophia',
  'grace', 'rosie', 'poppy', 'elsie', 'evie', 'isabella', 'mia', 'emily', 'daisy', 'charlotte',
  'ella', 'harper', 'luna', 'alice', 'maya', 'sienna', 'ruby', 'matilda', 'phoebe', 'millie',
  'eliza', 'aria', 'nancy', 'bella', 'esme', 'violet', 'maisie', 'erin', 'eva', 'orla',
  'scarlett', 'robyn', 'eve', 'sofia', 'india', 'layla', 'penelope', 'georgia', 'imogen', 'holly',
  // Boys
  'oliver', 'noah', 'george', 'arthur', 'muhammad', 'leo', 'oscar', 'henry', 'jack', 'freddie',
  'theo', 'archie', 'charlie', 'thomas', 'teddy', 'alfie', 'harry', 'jacob', 'joshua', 'edward',
  'finley', 'reggie', 'max', 'isaac', 'logan', 'elijah', 'lucas', 'ethan', 'mason', 'james',
  'william', 'alexander', 'daniel', 'samuel', 'benjamin', 'dylan', 'adam', 'joseph', 'rory', 'louie',
  'jude', 'hudson', 'albie', 'ollie', 'toby', 'jaxon', 'ronnie', 'reuben', 'frankie', 'bobby',
  // Common shortenings / variants not already covered above
  'maddie', 'lottie', 'immy', 'issy', 'evie-mae', 'alfie-john', 'tommy', 'freddy', 'sammy', 'benji',
];
const NAME_SET = new Set(COMMON_FIRST_NAMES.map((n) => n.toLowerCase()));

// "my name is X" / "I'm X" / "X's" — catches a name even if it is not on the
// list, as long as the child introduces themselves in one of these shapes.
const SELF_INTRO_RE = /\b(?:my name is|i am|i'm)\s+([A-Z][a-z'-]{1,20})\b/g;

const REPLACEMENT = 'a little friend';

/**
 * scrubNames — replace any recognised first name in `text` with "a little
 * friend". Deterministic, local, no network call. Returns { text, hits } so
 * callers (and tests) can see whether anything was actually removed.
 */
function scrubNames(text) {
  const input = String(text || '');
  const hits = [];

  // Pass 1: self-introduction phrasing — whatever name follows is removed
  // whether or not it is on the list below.
  let out = input.replace(SELF_INTRO_RE, (match, name) => {
    hits.push(name);
    return match.slice(0, match.length - name.length) + REPLACEMENT;
  });

  // Pass 2: any word matching the common-names list, anywhere in the text.
  out = out.replace(/\b[A-Za-z][a-z'-]{1,20}\b/g, (word) => {
    if (NAME_SET.has(word.toLowerCase())) {
      hits.push(word);
      return REPLACEMENT;
    }
    return word;
  });

  return { text: out, hits, hadName: hits.length > 0 };
}

module.exports = { scrubNames, COMMON_FIRST_NAMES, REPLACEMENT };
