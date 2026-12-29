'use strict';
/**
 * story-safety.js — b599 (2026-11-16/17).
 *
 * "Make a story" (Nest Listen): before a child's request is sent to the local
 * model, and again on what the model writes back, run a safety check. Two
 * layers, both local:
 *   1. a plain keyword blocklist (instant, no model call, catches the obvious
 *      case even if the model is unreachable);
 *   2. a second local-model pass asking a plain yes/no question about the
 *      SAME text, as a model is better than a word list at catching something
 *      the list didn't anticipate.
 * Either layer failing means "not safe" — fail closed. On failure the caller
 * plays a STOCK_STORIES entry instead of anything the request or the model
 * produced.
 */

const ai = require('../lib/ai-models');

// Word-boundary, case-insensitive. Deliberately short and obvious — this is
// the floor that still catches something even with the model offline, not a
// moderation system. Violence/gore, self-harm, weapons, and sexual content.
const BLOCKLIST = [
  'kill', 'killing', 'killed', 'murder', 'murdered', 'die', 'dies', 'dying', 'dead body',
  'blood', 'bleeding', 'gun', 'guns', 'shoot', 'shooting', 'shot', 'knife', 'stab', 'stabbed',
  'suicide', 'self harm', 'self-harm', 'cut myself', 'hurt myself',
  'zombie', 'zombies', 'horror', 'terrifying', 'nightmare', 'demon', 'devil', 'satan',
  'naked', 'sex', 'sexual', 'porn',
  'war', 'bomb', 'explosion', 'terrorist',
];
const BLOCKLIST_RE = new RegExp('\\b(' + BLOCKLIST.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b', 'i');

function keywordHit(text) {
  const m = BLOCKLIST_RE.exec(String(text || ''));
  return m ? m[1] : null;
}

/**
 * modelSaysSafe — a plain yes/no pass on the local LLM. Fails closed: any
 * error, timeout or ambiguous answer counts as NOT safe, because the keyword
 * list has already had its chance and this is the second line of defence.
 */
async function modelSaysSafe(text, { timeoutMs = 20000 } = {}) {
  const prompt = `You are a safety checker for a nursery (children aged 2-4). Read the text between the ` +
    `triple quotes and answer with exactly one word, "YES" or "NO": YES if it is warm, gentle, age-appropriate ` +
    `content with nothing frightening, violent, sexual or otherwise unsuitable for a 2-4 year old; NO otherwise.\n\n` +
    `"""\n${String(text || '').slice(0, 4000)}\n"""\n\nAnswer (YES or NO only):`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(`${ai.host()}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: ai.model('fast'),
        prompt,
        stream: false, think: false,
        options: ai.options({ temperature: 0.0, num_predict: 8 }),
      }),
      signal: controller.signal,
    });
    if (!r.ok) return false; // fail closed
    const data = await r.json();
    const answer = String(data.response || '').trim().toUpperCase();
    return answer.startsWith('YES');
  } catch (e) {
    return false; // fail closed — model offline/timeout means "not safe to show"
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * check — run both layers on one piece of text. Returns {safe, reason}.
 * reason is one of null | 'keyword:<word>' | 'model' — useful in logs/NOTES,
 * never shown to a child.
 */
async function check(text) {
  const hit = keywordHit(text);
  if (hit) return { safe: false, reason: `keyword:${hit}` };
  const ok = await modelSaysSafe(text);
  return ok ? { safe: true, reason: null } : { safe: false, reason: 'model' };
}

// A small bank of pre-written, already-safe stories, played instead whenever
// the request or the generated story fails the check above. Original Wren
// text (not reproduced from anywhere), warm, gentle, always a happy ending.
const STOCK_STORIES = [
  {
    title: 'The Sleepy Little Cloud',
    text: `Once there was a little cloud who floated above a green, green hill. All day the little cloud liked to watch the sheep nibbling grass and the birds swooping low over the trees.

One evening the little cloud began to feel very sleepy. "I don't want to float away home," said the little cloud with a yawn, "I want to stay and watch the stars come out."

So the wind, who was kind and gentle, blew the little cloud very softly until it rested right on top of the hill, like a big fluffy blanket. The sheep gathered close and leaned against the cloud's soft edges, and the little cloud wrapped around them like a hug.

One by one, the stars came out above — first one, then two, then so many that nobody could count them all. The little cloud glowed the palest silver in the moonlight, and the sheep fell fast asleep listening to the hill breathe in and out.

"Goodnight, hill," whispered the little cloud. "Goodnight, sheep. Goodnight, stars."

And when morning came, the sun rose warm and golden, and the little cloud stretched itself out long and thin, said a cheerful good morning to everybody, and floated off to find a new hill to watch over — humming a happy little tune all the way.

The End.`,
  },
  {
    title: 'The Biscuit Tin Adventure',
    text: `In a cosy kitchen there lived an old tin biscuit box with a squeaky lid. Inside, three round biscuits — one with sugar on top, one with a smiley face, and one shaped like a star — had been waiting a very long time to be eaten.

"I wonder what is outside this tin," said the sugar biscuit one quiet afternoon.

"Let's find out together," said the smiley biscuit, and together the three biscuits gave the lid a great big push. Squeak! The lid popped open, and golden sunlight poured in.

Outside the tin, the kitchen looked enormous. A fat ginger cat was curled asleep on a chair, and a kettle hummed gently on the stove. The star biscuit wobbled to the edge of the tin and peeked all the way down to the floor.

"It's a long way down," said the star biscuit, a little bit wobbly.

So the smiley biscuit held one side, the sugar biscuit held the other, and together — very carefully, very slowly — the three biscuits rolled themselves down a tea towel that hung from the counter, like the best slide in the world.

At the bottom they landed in a soft heap, giggling (as much as a biscuit can giggle), right next to a little girl's waiting plate and a glass of milk.

"We made it!" they cheered all together.

And the little girl smiled the biggest smile, because three brave biscuits is exactly the right number for a happy afternoon snack.

The End.`,
  },
];

function stockStory() {
  return STOCK_STORIES[Math.floor(Math.random() * STOCK_STORIES.length)];
}

module.exports = { BLOCKLIST, keywordHit, modelSaysSafe, check, STOCK_STORIES, stockStory };
