'use strict';
/**
 * redraft.js — "Redraft" for long text boxes (Aimey-style), 2026-11-02.
 *
 * POST /api/redraft  { mode, text }  →  { result, mode, changed_pct, warnings[], model }
 *
 * WHY THIS ROUTE (and not ai-helper.js): ai-helper posts to ai.host() with no host
 * check. Practitioners type children's names, health and family detail into these
 * boxes, so the text may ONLY go to the local Ollama on the Ascent. This route calls
 * src/lib/sovereign-model.js, which refuses any non-private/non-Tailscale host before
 * every request — there is no cloud path here to fall back to.
 *
 * HOW MUCH TO CHANGE (the point of the build): the default mode is a LIGHT polish —
 * spelling, grammar, punctuation, clarity — keeping the practitioner's own facts,
 * order and voice. It must not add detail, names, numbers, EYFS areas, age bands,
 * judgements or next steps that were not written. Measured on synthetic notes, Polish
 * changes well under 20% of words (scripts/redraft-measure.js). The page never
 * auto-replaces: the client shows a before/after diff and the user Accepts or not.
 *
 * Logging is counts-only (lengths, %, ms) — never the text (GDPR rule 8 /
 * "counts only on every write path").
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const authenticate = require('../middleware/auth');
const sovereign = require('../lib/sovereign-model');
const ai = require('../lib/ai-models');

const router = express.Router();
const MAX_CHARS = 4000;

const RULES = `Rules you must follow:
- Use UK English spelling (e.g. colour, recognise, nappy, mum).
- Keep every fact exactly as written: who, what, when, how many, what was said. Keep quoted words exactly.
- Do NOT add anything that is not in the original: no new details, events, feelings, names, ages, numbers, times, EYFS areas of learning, age bands, assessments, judgements or next steps.
- Keep names exactly as written; never add a name or replace one. Do not add a greeting or sign-off unless there is one already.
- Keep the writer's point of view (I / we / the child's name) and the original order of events. If the original has no subject (e.g. "ate all lunch"), do not add one — never write a placeholder such as [Child's name].
- Return ONLY the rewritten text — no heading, no quotation marks around it, no notes, no explanation.`;

// ── EYFS statutory vocabulary, held in code (b550) ──────────────────────────
// The 7 areas of learning + the 17 Early Learning Goals (same 17 terms Development
// Matters 2021 uses for its sub-aspects) + the 3 Characteristics of Effective
// Learning, worded exactly as the EYFS statutory framework (the Early Learning Goals
// wording is unchanged in the September 2026 version). Cross-checked against src/routes/framework-builder.js DEFAULT_AREAS,
// src/lib/area-gather.js, editions/ladn/public/ey/observation-new.html's COEL
// picker, and public.eyfs_brain_chunks (ELG: Comprehension / Word Reading /
// Writing confirmed verbatim there). Glosses are short and generic — not
// instance-specific — written for this build, not reproduced from Crown-copyright
// non-statutory guidance.
const EYFS_AREAS = [
  ['Communication and Language', 'talking, listening and understanding words'],
  ['Personal, Social and Emotional Development', 'feelings, friendships and confidence'],
  ['Physical Development', 'moving, balance and using hands and body'],
  ['Literacy', 'reading and early writing'],
  ['Mathematics', 'numbers, counting and shapes'],
  ['Understanding the World', 'people, places and how things work'],
  ['Expressive Arts and Design', 'art, music, make-believe and making things'],
];
const EYFS_ELGS = [
  ['Listening, Attention and Understanding', "listening well and following what's said"],
  ['Speaking', 'talking clearly and using new words'],
  ['Self-Regulation', 'managing feelings and waiting a turn'],
  ['Managing Self', 'looking after their own needs, like dressing or washing hands'],
  ['Building Relationships', 'making friends and playing well with others'],
  ['Gross Motor Skills', 'big movements like running, climbing and balancing'],
  ['Fine Motor Skills', 'small, careful movements with fingers and hands'],
  ['Comprehension', "understanding a story or what's been read"],
  ['Word Reading', 'recognising letters and sounding out words'],
  ['Writing', 'forming letters and early writing'],
  ['Number', 'counting and knowing amounts'],
  ['Numerical Patterns', 'spotting patterns, comparing and simple sums'],
  ['Past and Present', 'making sense of time and how things used to be'],
  ['People, Culture and Communities', 'learning about different people and places'],
  ['The Natural World', 'plants, animals and the world around us'],
  ['Creating with Materials', 'making things with art, craft and construction materials'],
  ['Being Imaginative and Expressive', 'pretend play, stories, music and performing'],
];
const EYFS_COEL = [
  ['Playing and Exploring', 'finding out and having a go'],
  ['Active Learning', 'concentrating and keeping on trying'],
  ['Creating and Thinking Critically', 'having ideas and solving problems'],
];
const EYFS_TERMS = [...EYFS_AREAS, ...EYFS_ELGS, ...EYFS_COEL]; // 7 + 17 + 3 = 27
const EYFS_TERMS_LIST = EYFS_TERMS.map(([t, g]) => `${t} (${g})`).join('; ');

const MODES = {
  polish: {
    label: 'Polish',
    temperature: 0.1,
    prompt: (t) => `You are proofreading a note written by a nursery practitioner. Make a LIGHT edit only: correct spelling, grammar and punctuation, expand text-speak (e.g. "u" → "you", "w/" → "with"), and fix any sentence that is hard to follow. Leave everything else alone — keep the practitioner's own words, phrasing and length. If a sentence is already correct, copy it unchanged. Do not make it more formal or more flowery.\n\n${RULES}\n\nNote:\n<<<\n${t}\n>>>`,
  },
  warmer: {
    label: 'Warmer for parents',
    temperature: 0.4,
    prompt: (t) => `You are helping a nursery practitioner reword a note that a parent will read at home. Rewrite it so it sounds warm, friendly and personal — as if a caring key person were telling the parent about their child's day — in plain everyday language with no jargon. You may reword sentences, use friendlier verbs ("loved", "enjoyed", "had great fun") where the note shows enjoyment, and add a short warm phrase that does not state any new fact (e.g. "It was lovely to see…"). Correct any spelling and grammar. Keep it about the same length (at most one sentence longer).\n\n${RULES}\n\nNote:\n<<<\n${t}\n>>>`,
  },
  shorter: {
    label: 'Shorter',
    temperature: 0.2,
    prompt: (t) => `You are helping a nursery practitioner make a note shorter and clearer. Aim for about two-thirds of the original length: remove repetition, filler and unnecessary words, merge sentences, and correct spelling and grammar. Keep every fact and anything the child said word for word.\n\n${RULES}\n\nNote:\n<<<\n${t}\n>>>`,
  },
  expand: {
    label: 'Full sentences',
    temperature: 0.2,
    prompt: (t) => `You are helping a nursery practitioner turn brief notes into a clear, well-written observation in full sentences, in a professional early-years tone. Correct all spelling and grammar, expand abbreviations and note-style fragments (e.g. "slept 1hr 10" → "slept for an hour and ten minutes"), and join them into flowing sentences. Use ONLY the information in the notes and invent nothing — no learning areas, no interpretation of what it shows, no next steps. If the notes are short, the result should still be short.\n\n${RULES}\n\nNotes:\n<<<\n${t}\n>>>`,
  },
  fuller: {
    label: 'Friendlier & fuller',
    temperature: 0.4,
    prompt: (t) => `You are helping a nursery practitioner reword a note that a parent will read at home, making it BOTH warmer and fuller. Rewrite it so it sounds warm, friendly and personal — as if a caring key person were telling the parent about their child's day — in plain everyday language with no jargon. Make it up to about one and a half times its original length, but ONLY by using connective and warm, descriptive phrasing on the SAME events: joining short sentences, adding warm asides (e.g. "it was lovely to see…", "you could tell she was really proud"), describing the same moment in a little more colour. Do NOT add any new fact, event, name or number that is not already in the note. Correct any spelling and grammar.\n\n${RULES}\n\nNote:\n<<<\n${t}\n>>>`,
  },
  eyfs_parent: {
    label: 'Parent-friendly + EYFS',
    temperature: 0.3,
    prompt: (t) => `You are helping a nursery practitioner reword a note for a parent to read at home. Rewrite it in warm, plain, everyday language with no jargon — as if a caring key person were telling the parent about their child's day.

Where the note CLEARLY shows one of the things below, name it ONCE using the exact wording given, immediately followed by its plain-English meaning in brackets exactly as given — for example: "…which is lovely Physical Development (moving, balance and using hands and body)." Use at most one of these per distinct thing the child did. If nothing in the note clearly matches one of them, do not add one — never force a fit, and it is fine to use none at all.

Only ever use these exact terms and glosses, copied exactly, word for word — never invent your own wording for them, and never use any other EYFS term, abbreviation (EYFS, ELG, SEND, COEL…), age band, year group or framework name:
${EYFS_TERMS_LIST}

Never say or imply whether the child is "on track", "ahead", "behind", "emerging", "secure" or "expected" for their age, never mention an age band or year group, and never add a next step or suggestion for what to do next — this is a warm description of today, not an assessment.

Correct any spelling and grammar. Keep it about the same length (at most one sentence longer than the plain wording would need, before any EYFS term is added).

${RULES}

Note:
<<<
${t}
>>>`,
  },
};

// ── word-level change measure (shared with scripts/redraft-measure.js) ─────────
function words(s) { return String(s || '').toLowerCase().match(/[\p{L}\p{N}']+/gu) || []; }
/** Word-level Levenshtein distance / longer length, as a percentage. */
function changedPct(a, b) {
  const x = words(a), y = words(b);
  const n = Math.max(x.length, y.length);
  if (!n) return 0;
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return Math.round((prev[y.length] / n) * 100);
}

/** Things a redraft should never introduce: new capitalised names or new numbers. */
const COMMON_CAPS = new Set(['i', 'mum', 'dad', 'eyfs', 'sen', 'send', 'senco', 'ok', 'today', 'monday', 'tuesday',
  'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'english', 'nursery', 'pre-school', 'baby', 'room']);
function guardWarnings(src, out, mode) {
  const warnings = [];
  const inWords = new Set(words(src));
  // eyfs_parent is allowed to add an approved EYFS term (checked separately by
  // eyfsVocabWarnings) — lowercase any exact match first so it doesn't also trip
  // the generic "new capitalised word" check below.
  let scan = out;
  if (mode === 'eyfs_parent') for (const [term] of EYFS_TERMS) scan = scan.split(term).join(term.toLowerCase());
  // a capitalised word not at a sentence start and not in the original
  const caps = (scan.match(/(?<![.!?]\s|^|\n)\b[A-Z][a-z]{2,}\b/g) || [])
    .filter((w) => !inWords.has(w.toLowerCase()) && !COMMON_CAPS.has(w.toLowerCase()));
  if (caps.length) warnings.push(`New capitalised word(s) not in your text: ${[...new Set(caps)].slice(0, 5).join(', ')} — check no name or detail was added.`);
  if (/\[[^\]]{2,40}\]/.test(out) && !/\[[^\]]{2,40}\]/.test(src)) warnings.push('The redraft contains a [placeholder] — fill it in or remove it.');
  const nums = (out.match(/\b\d+(?:[.:]\d+)?\b/g) || []).filter((d) => !src.includes(d));
  if (nums.length) warnings.push(`New number(s) not in your text: ${[...new Set(nums)].slice(0, 5).join(', ')} — check before accepting.`);
  return warnings;
}

/** Escape a string for use inside a RegExp. */
function reEsc(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/**
 * Code-enforced check for the eyfs_parent mode: catches a judgement word, an age
 * band/year group, next-step language, a framework name/abbreviation, an approved
 * term used without its approved gloss, and a near-miss EYFS-shaped phrase that
 * isn't on the approved list at all. This runs IN ADDITION to the prompt rules —
 * the prompt asks nicely, this refuses to trust that it worked.
 * @param {string} out  the model's output
 * @param {string} [src]  the practitioner's original note — several approved terms
 *   (Writing, Number, Speaking...) are ordinary English words, so a bare,
 *   lower-case hit is only suspicious if it ISN'T just the practitioner's own
 *   wording carried over (e.g. "...as he said the number").
 */
function eyfsVocabWarnings(out, src) {
  const warnings = [];
  const text = String(out || '');
  const srcLower = String(src || '').toLowerCase();
  if (/\b(on\s*track|expected\s*level|age[- ]appropriate|emerging|secure(?:ly)?|exceeding|not\s+yet\s+(?:meeting|secure)|behind(?:\s+for\s+(?:her|his|their)\s+age)?|delayed)\b/i.test(text)) {
    warnings.push('eyfs_parent: contains a judgement word (e.g. "on track"/"emerging"/"secure") — this mode must describe, not assess.');
  }
  if (/\b\d{1,2}\s*(?:-|–|to)\s*\d{1,2}\s*(?:months?|mo|yrs?|years?)\b/i.test(text) || /\b(?:reception|year\s*\d|key\s*stage\s*\d)\b/i.test(text)) {
    warnings.push('eyfs_parent: contains an age band or year-group reference, which this mode must not add.');
  }
  if (/\b(next\s+step|should\s+now|needs?\s+to|working\s+towards|would\s+benefit\s+from|encourage\s+(?:him|her|them)\s+to|try\s+(?:to\s+)?(?:get|have)\s+(?:him|her|them)\s+to)\b/i.test(text)) {
    warnings.push('eyfs_parent: contains next-step language, which this mode must not add.');
  }
  if (/\b(EYFS|ELGs?|COEL|SENCO|SEND|Development Matters|Birth to 5 Matters|statutory framework|Early Learning Goals|Characteristics of Effective Learning)\b/.test(text)) {
    warnings.push('eyfs_parent: contains an EYFS framework name or abbreviation that should not appear in parent-facing text.');
  }
  // Mask every correctly-formed "Term (its approved gloss)" citation FIRST, so a
  // gloss's own ordinary words (e.g. "Literacy (reading and early writing)"
  // contains "writing") can never be mistaken for a bad use of a DIFFERENT term.
  let masked = text;
  for (const [term, gloss] of EYFS_TERMS) {
    const re = new RegExp('\\b' + reEsc(term) + '\\s*\\(\\s*' + reEsc(gloss) + '\\s*\\)', 'gi');
    masked = masked.replace(re, (m) => '#'.repeat(m.length));
  }
  // 1) every approved term, found case-insensitively anywhere in what's left —
  // flags wrong casing/wording, and a term used without its approved gloss right
  // after. Several terms are ordinary English words (Writing, Number, Speaking),
  // so a lower-case hit that's just the practitioner's own wording carried over
  // from the original note is not a citation attempt — skip it.
  const flagged = new Set();
  for (const [term, gloss] of EYFS_TERMS) {
    const re = new RegExp('\\b' + reEsc(term) + '\\b', 'gi');
    let m;
    while ((m = re.exec(masked))) {
      const matched = m[0];
      if (matched === term) {
        const after = masked.slice(m.index + matched.length, m.index + matched.length + gloss.length + 4);
        if (new RegExp('^\\s*\\(\\s*' + reEsc(gloss) + '\\s*\\)', 'i').test(after)) continue; // correct usage
        if (!flagged.has(term)) { flagged.add(term); warnings.push(`eyfs_parent: "${term}" is used without its approved plain-English gloss "(${gloss})".`); }
      } else {
        if (srcLower && srcLower.includes(matched.toLowerCase())) continue; // the practitioner's own word, not a citation
        if (!flagged.has(term)) { flagged.add(term); warnings.push(`eyfs_parent: "${matched}" doesn't match the approved wording "${term}" exactly.`); }
      }
    }
  }
  // 2) a "Label (gloss)" bracket — the ONLY format the prompt allows for citing a
  // term — whose label matches NONE of the approved terms at all: an invented term.
  // Scans the words immediately BEFORE each "(" (closest first) so "lovely Fine
  // Motor Skills (...)" is read as the approved term "Fine Motor Skills" (already
  // checked above), not as the longer, unapproved "lovely Fine Motor Skills".
  const parens = /\(([^()]{3,100})\)/g;
  const seenLabel = new Set();
  let pm;
  while ((pm = parens.exec(masked))) {
    const before = masked.slice(Math.max(0, pm.index - 80), pm.index);
    const wm = before.match(/([A-Za-z][A-Za-z,'’-]*(?:\s+[A-Za-z][A-Za-z,'’-]*){0,5})\s*$/);
    if (!wm) continue;
    const words = wm[1].split(/\s+/);
    const matchedApproved = [4, 3, 2, 1].some((n) => n <= words.length &&
      EYFS_TERMS.some(([t]) => t.toLowerCase() === words.slice(words.length - n).join(' ').toLowerCase()));
    if (matchedApproved) continue; // an approved term — check 1 above already judged it
    if (!/[A-Z]/.test(words.slice(-2).join(' '))) continue; // nothing capitalised nearby — not a citation attempt
    const label = words.slice(-Math.min(3, words.length)).join(' ');
    if (seenLabel.has(label.toLowerCase())) continue;
    seenLabel.add(label.toLowerCase());
    warnings.push(`eyfs_parent: "${label} (${pm[1].trim()})" is not one of the approved EYFS terms.`);
  }
  return warnings;
}

function cleanOutput(raw) {
  let s = String(raw || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  s = s.replace(/^<<<\s*|\s*>>>$/g, '').trim();
  s = s.replace(/^(?:here(?:'s| is) (?:the|your)[^:\n]*:\s*)/i, '').trim();
  if (/^["“].*["”]$/s.test(s)) s = s.slice(1, -1).trim();
  return s;
}

async function redraft(mode, text, retryHint) {
  const m = MODES[mode];
  const words_in = words(text).length;
  const mult = (mode === 'expand' || mode === 'fuller') ? 3 : (mode === 'eyfs_parent' ? 2.5 : 2);
  const prompt = retryHint ? `${m.prompt(text)}\n\n${retryHint}` : m.prompt(text);
  const raw = await sovereign.generate({
    model: ai.model('default'),
    prompt,
    temperature: m.temperature,
    numPredict: Math.min(1200, Math.max(200, Math.round(words_in * mult) + 80)),
    timeoutMs: 60000,
  });
  return cleanOutput(raw);
}

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  keyGenerator: (req) => 'u' + String((req.user && (req.user.id || req.user.staff_id)) || req.ip || 'anon'),
  standardHeaders: true,
  legacyHeaders: false,
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many redrafts — please wait a minute.' },
});

router.use(authenticate);

router.get('/modes', (req, res) => {
  res.json({ default: 'polish', max_chars: MAX_CHARS,
    modes: Object.entries(MODES).map(([k, v]) => ({ mode: k, label: v.label })) });
});

router.post('/', limiter, async (req, res) => {
  if (req.user && req.user.role === 'parent') return res.status(403).json({ error: 'Not available' });
  const mode = String((req.body && req.body.mode) || 'polish');
  const text = String((req.body && req.body.text) || '');
  if (!MODES[mode]) return res.status(400).json({ error: 'Unknown mode' });
  if (words(text).length < 3) return res.status(400).json({ error: 'Write a little more first' });
  if (text.length > MAX_CHARS) return res.status(400).json({ error: `Too long to redraft (max ${MAX_CHARS} characters)` });

  const t0 = Date.now();
  try {
    let result = await redraft(mode, text);
    if (!result) return res.status(502).json({ error: 'The local model returned nothing — try again' });
    let retried = false;
    if (mode === 'eyfs_parent') {
      let eyfsWarn = eyfsVocabWarnings(result, text);
      if (eyfsWarn.length) {
        retried = true;
        const hint = `Your previous answer broke a rule: ${eyfsWarn.join(' ')} Follow the rules exactly this time — use ONLY the approved terms and glosses given, word for word, and add no judgement, age band, framework name or next step.`;
        const retryResult = await redraft(mode, text, hint);
        if (retryResult) result = retryResult;
      }
    }
    const pct = changedPct(text, result);
    const warnings = guardWarnings(text, result, mode);
    if (mode === 'eyfs_parent') warnings.push(...eyfsVocabWarnings(result, text));
    // counts only — never the text
    console.log(`[redraft] staff=${(req.user && req.user.id) || '?'} mode=${mode} in=${text.length} out=${result.length} changed=${pct}% warn=${warnings.length} retried=${retried} ms=${Date.now() - t0}`);
    res.json({ result, mode, changed_pct: pct, warnings, model: ai.model('default') });
  } catch (e) {
    console.error(`[redraft] mode=${mode} in=${text.length} failed: ${String(e.message).slice(0, 160)}`);
    const timeout = /timeout|aborted/i.test(e.message);
    res.status(timeout ? 504 : 503).json({ error: timeout ? 'The local AI took too long — try again' : 'The local AI is unavailable right now' });
  }
});

module.exports = router;
module.exports._internal = { MODES, changedPct, guardWarnings, cleanOutput, redraft, words, EYFS_TERMS, eyfsVocabWarnings };
