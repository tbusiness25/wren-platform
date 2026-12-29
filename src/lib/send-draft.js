'use strict';
/**
 * send-draft.js — b722 (9 Dec 2026). Turn something a person typed, pasted or dropped in into a draft
 * (letter, short message, reminder, notice, policy summary, newsletter piece) on the LOCAL model.
 *
 * Used by POST /api/ai/generate (the old Content Creator cards, which had been calling a route that
 * did not exist) and by the Send module (/api/send/draft).
 *
 * Rules kept here so every caller gets them:
 *   - local model only (ai.host(), the Ascent): the source may be a nursery letter or policy;
 *   - the model is ai.modelFor('drafts') and num_ctx comes from ai.optionsFor: never a typed name;
 *   - a source longer than the model can hold is cut at a paragraph and the caller is told (`cut: true`);
 *   - nothing is invented: the prompt says to use only what the source says.
 */
const ai = require('./ai-models');

const FORMS = Object.freeze({
  'letter':          { label: 'Letter',            words: 450, how: 'a letter. Start with a greeting line, write in short paragraphs, end with a sign-off from the nursery' },
  'short-message':   { label: 'Short message',     words: 90,  how: 'a short message of two to four sentences, friendly and direct, no headings' },
  'reminder':        { label: 'Reminder',          words: 70,  how: 'a brief, friendly reminder: what, when, and what the reader needs to do' },
  'notice':          { label: 'Notice',            words: 180, how: 'a notice: one clear heading line, then the key points as short paragraphs or a short list' },
  'policy-summary':  { label: 'Policy summary',    words: 220, how: 'a plain summary of the policy: what has been decided, what it means day to day, and what the reader must do. Short bullet points are fine' },
  'newsletter':      { label: 'Newsletter piece',  words: 160, how: 'a newsletter piece: a short headline, then two or three warm paragraphs' },
  'safeguarding-letter': { label: 'Safeguarding letter', words: 300, how: 'a careful, factual letter. Do not name or describe any child, family or member of staff. Do not speculate. Say only what the source says', caution: true },
  // the old Content Creator card types (kept so the old tab works)
  'observation':     { label: 'Observation draft', words: 150, how: 'a learning observation template with headings (What happened, What it shows, Next steps). Use a placeholder such as [child] and never invent a child' },
  'parent-report':   { label: 'Parent report',     words: 250, how: 'an end-of-term summary template for parents with placeholders such as [child], not about a real child' },
  'report':          { label: 'Parent report',     words: 250, how: 'an end-of-term summary template for parents with placeholders such as [child], not about a real child' },
  'weekly-summary':  { label: 'Weekly summary',    words: 160, how: 'a short summary of the week for the newsletter' },
  'social':          { label: 'Social media post', words: 60,  how: 'a short social media caption. Never mention or describe a child' },
  'event-invite':    { label: 'Event invite',      words: 120, how: 'an invitation: what, when, where, and how to reply. Use [date] and [time] placeholders where the source gives none' },
});

const AUDIENCE_VOICE = Object.freeze({
  staff: 'The readers are nursery staff. Be direct and practical: what has been decided, what to do, what to say if a parent asks.',
  families: 'The readers are parents and carers. Be warm, clear and calm. No jargon.',
  mixed: 'The readers are staff and parents. Be clear and warm. No jargon.',
});

// About 3.5 characters to a token for English prose. Leave room for the prompt and the answer.
function sourceBudgetChars(purpose) {
  const ctx = ai.ctxFor(ai.modelFor(purpose));
  return Math.max(4000, Math.floor((ctx - 3000) * 3.2));
}

function cutAtParagraph(text, max) {
  if (text.length <= max) return { text, cut: false };
  const head = text.slice(0, max);
  const at = Math.max(head.lastIndexOf('\n\n'), head.lastIndexOf('. '));
  return { text: (at > max * 0.6 ? head.slice(0, at + 1) : head).trim(), cut: true };
}

function buildPrompt({ form, source, instructions, audience, keepVoice }) {
  const f = FORMS[form] || FORMS.notice;
  const lines = [
    'You write for Your Nursery, a small day nursery in Ealing, west London.',
    'UK spelling. Plain English. Short sentences. No jargon, no exclamation marks, no emoji.',
    AUDIENCE_VOICE[audience] || AUDIENCE_VOICE.mixed,
    `Write ${f.how}. Aim for about ${f.words} words.`,
  ];
  if (source) {
    lines.push('Use ONLY what the source below says. Do not add facts, dates, rules, names or promises that are not in it. If the source leaves something out, leave it out.');
    if (keepVoice) lines.push('Keep the writers\' own voice and wording wherever you can: tidy, do not rewrite.');
  } else {
    lines.push('There is no source text, so write a general template and put anything specific in [square brackets] for the nursery to fill in.');
  }
  if (instructions) lines.push(`What the nursery asked for: ${String(instructions).slice(0, 1200)}`);
  lines.push('Give only the finished text. No preamble, no notes about what you did, no markdown code fences.');
  if (source) lines.push('', '--- SOURCE STARTS ---', source, '--- SOURCE ENDS ---');
  return lines.join('\n');
}

/**
 * @returns {Promise<{text:string, model:string, form:string, cut:boolean, source_chars:number}>}
 */
async function draft({ form = 'notice', source = '', instructions = '', audience = 'mixed', keepVoice = false, timeoutMs = 200000 } = {}) {
  const purpose = 'drafts';
  const model = ai.modelFor(purpose);
  const clean = String(source || '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
  const { text: src, cut } = cutAtParagraph(clean, sourceBudgetChars(purpose));
  const f = FORMS[form] || FORMS.notice;
  const prompt = buildPrompt({ form, source: src, instructions, audience, keepVoice });
  let r;
  try {
    r = await fetch(`${ai.host()}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model, prompt, stream: false, think: false, keep_alive: -1,
        options: ai.optionsFor(purpose, { temperature: 0.3, num_predict: Math.min(4000, Math.round(f.words * 4) + 400) }),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const err = new Error(e.name === 'TimeoutError' ? 'The local model took too long to answer. Try again in a minute.' : 'The local model could not be reached. Try again in a minute.');
    err.status = 503; err.detail = e.message; throw err;
  }
  if (!r.ok) {
    const err = new Error('The local model could not write the draft just now. Try again in a minute.');
    err.status = 503; err.detail = `ollama ${r.status}`; throw err;
  }
  const j = await r.json();
  const text = String(j.response || '').replace(/^```[a-z]*\n?|\n?```$/g, '').trim();
  if (!text) { const err = new Error('The local model gave an empty answer. Try again.'); err.status = 503; throw err; }
  return { text, model, form: FORMS[form] ? form : 'notice', cut, source_chars: clean.length };
}

module.exports = { draft, FORMS, buildPrompt, cutAtParagraph, sourceBudgetChars };
