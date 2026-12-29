'use strict';
/**
 * Story Studio (b110, extended b140) — original shared-story → rich-vocabulary →
 * children draw & mark-make → adult scribes pedagogy. Generic early-years/KS1
 * practice implemented as our own feature. No third-party pack text/format/brand
 * names are used or stored; all generated content is original, fresh per request.
 *
 * Two modes:
 *  - SINGLE SESSION (b110): one story, one sitting.
 *  - WEEK ARC (b140, reshaped b548): a story runs for a week. Every day runs the SAME
 *    five moves — Gather, Treasure, Tell, Model, Studio — which are the moves published
 *    on our own Story Studio site. What changes day to day is the DRAWING QUESTION, and
 *    staff pick that per day from five plain prompt types ("Who's in it?", "Where are
 *    we?", "What if…?", "Fix it", "How do they feel?"). Three treasure words a session,
 *    fifteen for the week, and one secret mark a day.
 *
 * b548 — WHY THE WEEK LOOKS DIFFERENT NOW. Until 2 Nov 2026 the week ran a fixed arc
 * (day 1 character, day 2 setting, days 3-5 "twist") with a four-beat grid inside each
 * day. No text was copied from anywhere, but that SHAPE was close enough to a commercial
 * practitioner pack's weekly flow to be worth removing: methods are not copyright, but a
 * resource that reads like a rival's resource is where a passing-off argument starts.
 * The fixed sequence is gone, the day shape is our own published five moves, and
 * src/lib/ip-filter.js scans everything the model writes before it is shown or saved.
 * Full reasoning: wren-docs/decisions/2026-11-02-b548-story-studio-ip.md
 *
 * Schema-agnostic: uses unqualified table names, relying on the pool's search_path
 * (PG_SCHEMA) — this lets the SAME route serve LADN (schema `ladn`) and the primary
 * demo (schema `demo_primary`) without any hard-coded schema prefix.
 *
 * Model provider: follows the same AI_PROVIDER convention as src/routes/ai.js —
 * Groq for demo editions (AI_PROVIDER=groq), local Ollama for LADN production.
 *
 * Routes (mounted at /api/story-studio):
 *   GET   /tales                      built-in public-domain tale list
 *   GET   /rooms                      this edition's rooms (for the room/age-band picker)
 *   POST  /plan                       generate an original, editable SINGLE session pack
 *   GET   /                           list saved single sessions (?room_id=&limit=) — week days excluded
 *   GET   /vocab-history              distinct treasure words already used (?room_id=) — avoid repeats
 *   GET   /:id                        one saved session (single or a week's day row)
 *   POST  /                           save a single session (create)
 *   PATCH /:id                        update a saved session
 *   POST  /:id/capture                capture a child's drawing as an observation
 *   DELETE /:id                       delete a saved session
 *
 *   POST  /plan-week                  generate an original, editable WEEK pack (5 days)
 *   GET   /weeks                      list saved weeks (?room_id=)
 *   GET   /weeks/:id                  one week + its 5 day rows
 *   PATCH /weeks/:id                  update week-level fields (vocab bank, codes bank, briefs, notes)
 *   PATCH /weeks/:id/days/:day_no     update one day's pack
 *   DELETE /weeks/:id                 delete a week + its day rows
 *   POST  /weeks/:id/add-to-plan      drop the week's 5 days into planned-activities
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { requireCapabilityLevel } = require('../lib/capabilities');
const ai = require('../lib/ai-models');
const ipFilter = require('../lib/ip-filter');

router.use(authenticate);

// ── Model provider (mirrors src/routes/ai.js's AI_PROVIDER convention) ─────────
const OLLAMA_URL = ai.host();
// Creative, structured drafting → ai-models.js role 'heavy', resolved per call.
// (b333: was OLLAMA_STORY_MODEL / qwen3.6:35b-a3b. That override existed because the
// 4b default could not co-load beside a pinned 35b; every role now resolves in one
// place, so there is no small model to steer around.)
const OLLAMA_MODEL = () => ai.model('heavy');
const AI_PROVIDER = process.env.AI_PROVIDER || 'ollama';
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GROQ_MODEL = process.env.GROQ_STORY_MODEL || 'openai/gpt-oss-120b';

function stripThink(s) {
  return String(s || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

// Extract the first balanced {...} JSON object from a model response.
function extractJson(text) {
  const t = stripThink(text);
  // Prefer a fenced ```json block if present.
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fence ? fence[1] : t;
  const start = candidate.indexOf('{');
  if (start === -1) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else {
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { try { return JSON.parse(candidate.slice(start, i + 1)); } catch { return null; } } }
    }
  }
  return null;
}

async function callOllamaJSON(prompt, { numPredict = 900, timeoutMs = 45000, model = OLLAMA_MODEL() } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(`${OLLAMA_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt,
        stream: false, think: false,
        format: 'json',
        options: ai.options({ temperature: 0.8, num_predict: numPredict }),
      }),
      signal: controller.signal,
    });
    if (!r.ok) throw new Error(`Ollama ${r.status}`);
    const data = await r.json();
    return data.response;
  } finally {
    clearTimeout(timeout);
  }
}

async function callGroqJSON(prompt, { maxTokens = 1500, timeoutMs = 45000 } = {}) {
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${GROQ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages: [
        { role: 'system', content: 'You return ONLY a single minified JSON object. No commentary, no markdown fences.' },
        { role: 'user', content: prompt },
      ],
      max_tokens: maxTokens + 500, temperature: 0.8, reasoning_effort: 'low',
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`Groq ${r.status}`);
  const data = await r.json();
  return data.choices?.[0]?.message?.content || '';
}

// Universal generator — provider from env, returns { text, model }
async function generateJSON(prompt, opts) {
  if (AI_PROVIDER === 'groq' && GROQ_API_KEY) {
    return { text: await callGroqJSON(prompt, opts), model: GROQ_MODEL };
  }
  const model = OLLAMA_MODEL();   // resolved once: the model asked is the model reported
  return { text: await callOllamaJSON(prompt, { ...opts, model }), model };
}

// ── Built-in public-domain tales (all long out of copyright — titles only; we never
//    reproduce any book's text, we generate original material around the theme) ──────
const BUILTIN_TALES = [
  { id: 'three-little-pigs',      title: 'The Three Little Pigs',            blurb: 'Straw, sticks and bricks — and a huffing, puffing wolf.' },
  { id: 'gingerbread-man',        title: 'The Gingerbread Man',              blurb: 'A freshly-baked runaway nobody can catch.' },
  { id: 'billy-goats-gruff',      title: 'The Three Billy Goats Gruff',      blurb: 'Trip-trapping over the bridge past a grumpy troll.' },
  { id: 'little-red-hen',         title: 'The Little Red Hen',               blurb: '"Who will help me plant the wheat?" — and who will help eat the bread.' },
  { id: 'enormous-turnip',        title: 'The Enormous Turnip',              blurb: 'Everyone pulls together for one giant vegetable.' },
  { id: 'goldilocks',             title: 'Goldilocks and the Three Bears',   blurb: 'Too hot, too cold, too big, too small — and just right.' },
  { id: 'jack-beanstalk',         title: 'Jack and the Beanstalk',           blurb: 'Magic beans, a towering vine and a giant in the clouds.' },
  { id: 'town-country-mouse',     title: 'The Town Mouse and the Country Mouse', blurb: 'Two mice discover home is where you feel safe.' },
  { id: 'ugly-duckling',          title: 'The Ugly Duckling',                blurb: 'A little bird grows into exactly who they were meant to be.' },
  { id: 'stone-soup',             title: 'Stone Soup',                       blurb: 'A pot, a stone and a village that shares.' },
  { id: 'red-riding-hood',        title: 'Little Red Riding Hood',           blurb: 'Through the woods to Grandma\'s house.' },
  { id: 'three-bears-picnic',     title: 'The Bears\' Picnic',               blurb: 'Packing a basket and setting off into the woods.' },
  { id: 'hare-tortoise',          title: 'The Hare and the Tortoise',        blurb: 'Slow and steady wins the race.' },
  { id: 'ant-grasshopper',        title: 'The Ant and the Grasshopper',      blurb: 'Working hard in summer for the winter ahead.' },
  { id: 'city-mouse-cheese',      title: 'The Lion and the Mouse',           blurb: 'Even the smallest friend can help the mightiest.' },
  { id: 'chicken-licken',         title: 'Chicken Licken',                   blurb: '"The sky is falling!" — a worried hen and her friends.' },
  { id: 'elves-shoemaker',        title: 'The Elves and the Shoemaker',      blurb: 'Little helpers who work through the night.' },
  { id: 'princess-pea',           title: 'The Princess and the Pea',         blurb: 'One tiny pea under a very tall pile of mattresses.' },
  { id: 'thumbelina',             title: 'Thumbelina',                       blurb: 'A tiny girl\'s big adventure among the flowers.' },
  { id: 'frog-prince',            title: 'The Frog Prince',                  blurb: 'A golden ball, a wish and a frog by the well.' },
  { id: 'wild-swans',             title: 'The Wild Swans',                   blurb: 'A brave sister and her swan brothers.' },
  { id: 'magic-porridge-pot',     title: 'The Magic Porridge Pot',           blurb: 'A little pot that will not stop cooking.' },
  { id: 'sun-and-wind',           title: 'The North Wind and the Sun',       blurb: 'Who is stronger — a fierce gust or a warm glow?' },
  { id: 'seasons-tree',           title: 'The Great Big Tree Through the Seasons', blurb: 'One tree watched across spring, summer, autumn and winter.' },
  { id: 'owl-babies',             title: 'Three Little Owls Wait for Mummy', blurb: 'Waiting on a branch in the dark for someone you love.' },
];

// ── Age-band helpers ──────────────────────────────────────────────────────────
// Bands: baby (LADN Baby Room, single-session only) · preschool (LADN Pre-school)
// · reception / ks1 (primary — Reception & Year 1-2's natural home for this feature).
function bandFromRoom(roomId) {
  return Number(roomId) === 1 ? 'baby' : 'preschool';
}
function bandFromRoomName(name) {
  const n = String(name || '').toLowerCase();
  if (n.includes('baby')) return 'baby';
  if (n.includes('pre-school') || n.includes('preschool')) return 'preschool';
  if (n.includes('reception')) return 'reception';
  return 'ks1'; // Year 1 and up
}
const BAND_LABEL = {
  baby:      'Baby Room (6m–2yr) — pre-verbal / early talkers',
  preschool: 'Pre-school (3–5yr)',
  reception: 'Reception (4–5yr, EYFS)',
  ks1:       'Year 1–2 (5–7yr, KS1)',
};

// ── IP guardrail (b548) ───────────────────────────────────────────────────────
// This used to list the banned phrases to the model by name ("never say X, Y or Z").
// Naming a thing in a prompt is the most reliable way to make a model think about it,
// so the names moved OUT of the prompt and into src/lib/ip-filter.js, which checks the
// model's answer instead. All the prompt asks for now is plain professional English.
const ORIGINALITY_GUARD =
  'Every word must be your own original invention, written in the plain professional ' +
  'English a UK practitioner uses when talking to a colleague. Do not use any published ' +
  'scheme\'s or commercial pack\'s branded names, coined terms, invented character names, ' +
  'slogans or vocabulary lists, and do not reproduce anyone\'s text or prompts. If a phrase ' +
  'sounds like a brand, a trademark or a catchphrase, use an ordinary description instead.';

// A blank, editable skeleton returned when the model is offline so the adult
// can still fill the cards in by hand and save/print the session.
function blankPack(title, band) {
  const baby = band === 'baby';
  return {
    vocab: [
      { word: '', definition: '', action: '' },
      { word: '', definition: '', action: '' },
      { word: '', definition: '', action: '' },
    ],
    invitation: '',
    adventure_prompt: '',
    secret_code: '',
    stretch_questions: baby ? [] : ['', ''],
    source_title: title || '',
    baby_variant: baby,
  };
}

function buildPrompt({ source_type, source_title, theme, band }) {
  const bandLabel = BAND_LABEL[band] || BAND_LABEL.preschool;
  const baby = band === 'baby';
  let anchor;
  if (source_type === 'book') {
    anchor = `The adult will share a picture book the setting already owns, titled "${source_title}". Do NOT reproduce or quote that book's text — work only from its likely THEME and mood.`;
  } else if (source_type === 'animation') {
    anchor = `The children are currently into "${source_title || theme}" — a TV programme, game or toy they love. Work from WHAT THEY LOVE ABOUT IT (the feeling, the kind of thing that happens), never from its script, its characters or its brand. Name no real character, programme, game or product anywhere in your answer; invent everything original.`;
  } else {
    anchor = `The adult will share the well-known public-domain tale "${source_title}". Use it only as a familiar springboard — invent original words, prompts and ideas.`;
  }

  let bandGuidance;
  if (baby) {
    bandGuidance = `This is the BABY / early-talker variant: make it SENSORY and sound-led. The three "treasure words" should be simple, concrete and highly repeatable (single words or story-sounds like "splash", "stomp", "knock"). Definitions must be one short sentence a baby-room practitioner would say aloud. Each action should be a big gross-motor or sensory action / sound to make together. The invitation is a warm sing-song sensory welcome. The adventure prompt is a mark-making / sensory-tray invitation (chunky crayons, gloop, fingers), not a "what happens next" story twist. Use an EMPTY stretch_questions array [] — babies don't need them.`;
  } else if (band === 'reception' || band === 'ks1') {
    const ks1Extra = band === 'ks1' ? ' Children at this age are beginning to read and write independently, so the adult-facing language can be a touch more sophisticated, but the child-facing invitation and prompt stay warm, playful and spoken aloud — this is still talk-and-draw, never a worksheet.' : '';
    bandGuidance = `This is the ${band === 'ks1' ? 'YEAR 1-2 (KS1)' : 'RECEPTION'} variant. The three "treasure words" should be genuinely ambitious vocabulary (Tier-2, and for KS1 a little Tier-3) the children may not yet know, each with a child-friendly one-sentence definition and a memorable physical action to "catch" the word.${ks1Extra} The invitation warmly draws children together. The adventure prompt is an open "what happens next…?" style drawing twist that invites children to draw AND mark-make their own ideas (the adult scribes what each child says, or the child writes a word or two themselves if ready). Include exactly two stretch questions that deepen thinking.`;
  } else {
    bandGuidance = `This is the PRE-SCHOOL variant. The three "treasure words" should be juicy, ambitious vocabulary the children may not yet know (Tier-2 words), each with a child-friendly one-sentence definition and a memorable physical action to "catch" the word. The invitation warmly draws children to the carpet. The adventure prompt is an open "what happens next…?" style drawing twist that invites children to draw AND mark-make their own ideas (the adult scribes what each child says). Include exactly two stretch questions that deepen thinking.`;
  }

  return `You are an experienced UK early-years/KS1 teacher planning a short adult-led "shared story then draw" session for ${bandLabel}.
${anchor}
${bandGuidance}

Also invent one simple SECRET MARK the children can add to their drawing — a mark that DOES something inside the picture's world (for example a spiral that makes things spin, a cloud that means someone is thinking, footprints that mean somebody walked past). Keep it simple enough for the least confident child to make, and open enough that a child who is ready can turn it into a word.

${ORIGINALITY_GUARD}

Return ONLY a single minified JSON object, no commentary, with EXACTLY these keys:
{
  "vocab": [ {"word": "...", "definition": "...", "action": "..."}, {...}, {...} ],
  "invitation": "2-3 warm sentences the adult reads/says to gather the children",
  "adventure_prompt": "the drawing adventure invitation",
  "secret_code": "the secret mark in one line — the mark, and what it does in the picture",
  "stretch_questions": ${baby ? '[]' : '["question one", "question two"]'}
}
All content must be original and age-appropriate for ${bandLabel}. British English. Exactly 3 vocab items.`;
}

// ── GET /tales — built-in public-domain tale list ─────────────────────────────
router.get('/tales', (req, res) => {
  res.json(BUILTIN_TALES);
});

// ── GET /shape — the five moves and the drawing-question types (b548) ─────────
// One source of truth for the labels, so the page's picker and the model's prompt
// can never drift apart.
router.get('/shape', (req, res) => {
  res.json({ moves: MOVES, prompt_types: PROMPT_TYPES, default_mix: DEFAULT_PROMPT_MIX,
             vocab_per_day: VOCAB_PER_DAY, week_days: WEEK_DAYS });
});

// ── GET /rooms — this edition's rooms, so the same UI works for LADN + primary ─
router.get('/rooms', async (req, res) => {
  try {
    const { rows } = await getPool().query('SELECT id, name FROM rooms ORDER BY id');
    res.json(rows.map(r => ({ id: r.id, name: r.name, age_band: bandFromRoomName(r.name) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /plan — generate an original SINGLE session pack via the model ────────
router.post('/plan', async (req, res) => {
  const { source_type = 'tale', source_title = '', theme = '', room_id } = req.body || {};
  const band = (req.body && req.body.age_band) || bandFromRoom(room_id);
  const title = source_title || theme;
  if (!title) return res.status(400).json({ error: 'A tale, book title or something the children are into is required' });

  const prompt = buildPrompt({ source_type, source_title, theme, band });

  try {
    let model = OLLAMA_MODEL();
    // b548: generate → scan → one regeneration → neutralise. Nothing the model wrote
    // reaches the screen with a commercial pack's coined term in it.
    const produced = await ipFilter.produceClean(async () => {
      const gen = await generateJSON(prompt, { numPredict: 900, maxTokens: 900 });
      model = gen.model;
      const parsed = extractJson(gen.text);
      if (!parsed || !Array.isArray(parsed.vocab)) throw new Error('Model returned unparseable content');

      // Normalise to exactly-3 vocab + string fields.
      const vocab = (parsed.vocab || []).slice(0, 3).map(v => ({
        word: String(v.word || '').trim(),
        definition: String(v.definition || '').trim(),
        action: String(v.action || '').trim(),
      }));
      while (vocab.length < 3) vocab.push({ word: '', definition: '', action: '' });

      return {
        vocab,
        invitation: String(parsed.invitation || '').trim(),
        adventure_prompt: String(parsed.adventure_prompt || '').trim(),
        secret_code: String(parsed.secret_code || '').trim(),
        stretch_questions: band === 'baby'
          ? []
          : (Array.isArray(parsed.stretch_questions) ? parsed.stretch_questions : []).map(q => String(q).trim()).filter(Boolean).slice(0, 2),
        source_title: title,
        baby_variant: band === 'baby',
      };
    }, 'POST /api/story-studio/plan');

    res.json({
      ok: true, ai_available: true, model, band, pack: produced.value,
      ip_filtered: produced.filtered, ip_regenerated: produced.regenerated,
    });
  } catch (e) {
    // Graceful offline fallback — return a blank editable skeleton so the session
    // can still be built and printed by hand.
    const msg = e.name === 'AbortError'
      ? 'The model timed out. The cards are blank — fill them in and save.'
      : 'The model is offline right now. The cards are blank — fill them in by hand and save.';
    res.json({ ok: true, ai_available: false, model: OLLAMA_MODEL(), band, message: msg, pack: blankPack(title, band) });
  }
});

// ── GET / — list saved SINGLE sessions (week days excluded) ───────────────────
router.get('/', async (req, res) => {
  const { room_id, limit = 60 } = req.query;
  const db = getPool();
  const params = [];
  let sql = `SELECT ss.*, r.name AS room_name,
               s.first_name || ' ' || s.last_name AS created_by_name
             FROM story_sessions ss
             LEFT JOIN rooms r ON r.id = ss.room_id
             LEFT JOIN staff s ON s.id = ss.created_by
             WHERE ss.week_id IS NULL`;
  if (room_id) { params.push(room_id); sql += ` AND ss.room_id = $${params.length}`; }
  params.push(Math.min(parseInt(limit) || 60, 200));
  sql += ` ORDER BY ss.created_at DESC LIMIT $${params.length}`;
  try {
    const { rows } = await db.query(sql, params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /vocab-history — treasure words already used (avoid repeats) ───────────
router.get('/vocab-history', async (req, res) => {
  const { room_id } = req.query;
  const db = getPool();
  const params = [];
  let sql = `SELECT lower(trim(v->>'word')) AS word,
                    max(ss.created_at) AS last_used,
                    count(*) AS times
             FROM story_sessions ss,
                  jsonb_array_elements(ss.vocab) v
             WHERE coalesce(trim(v->>'word'),'') <> ''`;
  if (room_id) { params.push(room_id); sql += ` AND ss.room_id = $${params.length}`; }
  sql += ` GROUP BY 1 ORDER BY last_used DESC`;
  try {
    const { rows } = await db.query(sql, params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── WEEK ARC (b140) ────────────────────────────────────────────────────────────

// b548 — THE WEEK HAS NO FIXED ARC. There used to be a DAY_FOCUS_SEQUENCE of
// ['character','setting','twist','twist','twist']: day 1 always drew the character,
// day 2 always drew the setting, days 3-5 were always "twists". Staff could not change
// it, and it was close enough to a commercial pack's weekly flow to be worth removing.
//
// What a day has instead is a DRAWING QUESTION, picked per day from five plain prompt
// types. DEFAULT_PROMPT_MIX is only what the picker lands on before anyone touches it —
// any day can be any type, days can repeat a type, and the model is asked to choose a
// mix that suits the story rather than follow an order.
const PROMPT_TYPES = [
  { key: 'who',    label: "Who's in it?",      ask: 'draw a character from the story — theirs, not the book\'s' },
  { key: 'where',  label: 'Where are we?',     ask: 'draw the place the story happens, or a place it could happen next' },
  { key: 'whatif', label: 'What if…?',         ask: 'draw what happens next, when nobody knows yet' },
  { key: 'fixit',  label: 'Fix it',            ask: 'draw something that solves the problem the characters are stuck with' },
  { key: 'feel',   label: 'How do they feel?', ask: 'draw how a character is feeling, and what made them feel it' },
];
const PROMPT_TYPE_KEYS = PROMPT_TYPES.map(p => p.key);
const DEFAULT_PROMPT_MIX = ['who', 'where', 'whatif', 'fixit', 'feel'];

// Weeks saved before b548 hold the old values in day_focus. Keep rendering them.
const LEGACY_DAY_LABELS = { character: 'Character', setting: 'Setting', twist: 'Twist' };

function promptTypeLabel(key) {
  const t = PROMPT_TYPES.find(p => p.key === key);
  return t ? t.label : (LEGACY_DAY_LABELS[key] || key || '');
}
function sanitisePromptType(key, fallback) {
  const k = String(key || '').trim().toLowerCase();
  if (PROMPT_TYPE_KEYS.includes(k)) return k;
  if (Object.prototype.hasOwnProperty.call(LEGACY_DAY_LABELS, k)) return k;  // don't rewrite history
  return fallback;
}

// The five moves every day runs — ours, already published on the Story Studio site.
const MOVES = [
  { key: 'gather',   name: 'Gather',   mins: '2 min' },
  { key: 'treasure', name: 'Treasure', mins: '3 min' },
  { key: 'tell',     name: 'Tell',     mins: '4 min' },
  { key: 'model',    name: 'Model',    mins: '2 min' },
  { key: 'studio',   name: 'Studio',   mins: 'as long as it lasts' },
];

const WEEK_DAYS = 5;
const VOCAB_PER_DAY = 3;                            // three treasure words a session…
const WEEK_VOCAB_TOTAL = WEEK_DAYS * VOCAB_PER_DAY; // …fifteen for the week

function buildWeekPrompt({ source_type, source_title, theme, band }) {
  const bandLabel = BAND_LABEL[band] || BAND_LABEL.preschool;
  let anchor;
  if (source_type === 'book') {
    anchor = `The adult owns a picture book titled "${source_title}". Do NOT reproduce or quote that book's text — work only from its likely THEME, characters and mood.`;
  } else if (source_type === 'animation') {
    anchor = `The children are currently into "${source_title || theme}" — a TV programme, game or toy they love. Work from WHAT THEY LOVE ABOUT IT (the feeling, the kind of thing that happens), never from its script, its characters or its brand. Name no real character, programme, game or product anywhere in your answer; invent everything original.`;
  } else {
    anchor = `The class will share the well-known public-domain tale "${source_title}". Use it only as a familiar springboard — invent original characters, words, prompts and twists; never reuse the tale's actual plot beats.`;
  }
  const richer = (band === 'ks1')
    ? 'ambitious Tier-2 and some Tier-3 vocabulary suited to Year 1-2 children who are beginning to read and write independently'
    : (band === 'reception')
      ? 'ambitious Tier-2 vocabulary suited to the final year of EYFS — a little richer than a typical pre-school session'
      : 'ambitious Tier-2 vocabulary the children may not yet know';

  const typeList = PROMPT_TYPES.map(p => `  - "${p.key}" — ${p.label}: ${p.ask}`).join('\n');

  return `You are an experienced UK early-years/KS1 teacher planning a week of story sessions for ${bandLabel}. One story runs across ${WEEK_DAYS} days of adult-led "tell it, then draw and talk" sessions.

${anchor}

EVERY DAY RUNS THE SAME FIVE MOVES. There is no set order of days and no day is special — what changes from day to day is only the drawing question. Write all five moves for EACH day:
1. GATHER (2 min) — everyone in. One sentence on what today is about, then the refrain: one line the children say with the adult all the way through the telling, the same words every day so there is nothing to get wrong.
2. TREASURE (3 min) — three treasure words for that day. Say the word, do the action, say what it means the way you would tell a friend, say the word again, move on. Do not test them. ${richer}, each with a child-friendly one-sentence definition and a memorable physical action to "catch" the word.
3. TELL (4 min) — how the adult tells the story (telling, not reading, so their hands and eyes are free), using the refrain, and WHERE THEY STOP: somewhere that is not the end, at a moment when nobody knows what happens next.
4. MODEL (2 min) — a short first-person script (2-4 sentences) the adult says while drawing first, at the children's level, thinking aloud about what they are deciding and changing their mind at least once, then putting the pen down without finishing. End it by handing over: their ideas, not your technique.
5. STUDIO (as long as it lasts) — the children draw and talk while the adult moves round, asks one stretch question, and writes one line of what each child says under their drawing in the child's own words. No worksheets, no templates, never "copy my drawing".

THE DRAWING QUESTION. For each day choose ONE prompt type from this list — pick the mix that suits this story, in any order, and you may use a type more than once or leave one out:
${typeList}
Then write that day's drawing prompt as one open invitation in that type's spirit. Make the ${WEEK_DAYS} days genuinely different from each other and from the source story. For a "fix it" day, ask what the children would MAKE OR BUILD to help: "What would you build to help?" is the plain version of it.

Also invent a bank of ${WEEK_DAYS} original SECRET MARKS — one for each day. A secret mark is a mark a child adds to their drawing that DOES something inside the picture's world (for example: a spiral that makes something spin, a cloud that means someone is thinking, footprints that mean somebody walked past). Each must be simple enough for the least confident child to make and open enough that a child who is ready can turn it into a word. For each: the mark, what it does in the picture's world, and a one-line note on how a child might use it.

${ORIGINALITY_GUARD}

Return ONLY a single minified JSON object, no commentary, with EXACTLY this shape:
{
  "story_brief": "1-2 sentences: what this story is about, in the words the adult says at Gather",
  "refrain": "the one line the children say with the adult, the same every day",
  "vocab_bank": [ {"word":"...","definition":"...","action":"..."} — exactly ${WEEK_VOCAB_TOTAL} of these, all different, original and age-appropriate ],
  "codes_bank": [ {"code":"...","effect":"...","how_to_use":"..."} — exactly ${WEEK_DAYS} secret marks; "code" is the mark, "effect" is what it does ],
  "days": [
${Array.from({ length: WEEK_DAYS }, (_, i) => `    {"day_no":${i + 1},"prompt_type":"one of ${PROMPT_TYPE_KEYS.map(k => `'${k}'`).join('/')}","invitation":"the Gather words","tell_text":"how to tell it and where to stop","adult_model_text":"the Model script","adventure_prompt":"the Studio drawing question","stretch_questions":${band === 'baby' ? '[]' : '["...","..."]'}}`).join(',\n')}
  ]
}
All content original and age-appropriate for ${bandLabel}. British English. Exactly ${WEEK_VOCAB_TOTAL} vocab_bank items, exactly ${WEEK_DAYS} codes_bank items, exactly ${WEEK_DAYS} days.`;
}

function blankWeekPack(title, band) {
  const day = (day_no, day_focus) => ({
    day_no, day_focus, prompt_type: day_focus,
    invitation: '', tell_text: '', adult_model_text: '', adventure_prompt: '',
    stretch_questions: band === 'baby' ? [] : ['', ''],
    vocab: [], secret_code: '',
  });
  return {
    source_title: title || '',
    story_brief: '',
    refrain: '',
    vocab_bank: Array.from({ length: WEEK_VOCAB_TOTAL }, () => ({ word: '', definition: '', action: '' })),
    codes_bank: Array.from({ length: WEEK_DAYS }, () => ({ code: '', effect: '', how_to_use: '' })),
    days: DEFAULT_PROMPT_MIX.map((t, i) => day(i + 1, t)),
  };
}

// Deterministic (server-side, not model) distribution of the week's treasure words and
// secret marks across the days — keeps the model's JSON small/reliable and gives every
// day its own three words whatever the model returns.
//
// b548: the per-day PROMPT TYPE comes from the model's own choice where it made one,
// and falls back to DEFAULT_PROMPT_MIX only to fill a gap. It is not a sequence the
// server imposes, and the UI lets staff change any day's type afterwards.
function distributeWeek(weekPack) {
  const bank = (weekPack.vocab_bank || []).slice(0, WEEK_VOCAB_TOTAL);
  while (bank.length < WEEK_VOCAB_TOTAL) bank.push({ word: '', definition: '', action: '' });
  const codes = (weekPack.codes_bank || []).slice(0, WEEK_DAYS);
  while (codes.length < WEEK_DAYS) codes.push({ code: '', effect: '', how_to_use: '' });

  const days = Array.from({ length: WEEK_DAYS }, (_, i) => {
    const dayIn = (weekPack.days || []).find(d => Number(d.day_no) === i + 1) || {};
    const promptType = sanitisePromptType(dayIn.prompt_type || dayIn.day_focus, DEFAULT_PROMPT_MIX[i]);
    const vocab = bank.slice(i * VOCAB_PER_DAY, (i + 1) * VOCAB_PER_DAY).map(v => ({
      word: String(v.word || '').trim(),
      definition: String(v.definition || '').trim(),
      action: String(v.action || '').trim(),
    }));
    const mark = codes[i] || {};
    const secret_code = mark.code
      ? `${mark.code} — ${mark.effect}${mark.how_to_use ? ` (${mark.how_to_use})` : ''}`
      : '';
    return {
      day_no: i + 1,
      day_focus: promptType,       // the column; holds a prompt-type key since b548
      prompt_type: promptType,     // the name the UI and the model both use
      vocab,
      invitation: String(dayIn.invitation || '').trim(),
      tell_text: String(dayIn.tell_text || '').trim(),
      adult_model_text: String(dayIn.adult_model_text || '').trim(),
      adventure_prompt: String(dayIn.adventure_prompt || '').trim(),
      secret_code,
      stretch_questions: (Array.isArray(dayIn.stretch_questions) ? dayIn.stretch_questions : [])
        .map(q => String(q).trim()).filter(Boolean).slice(0, 2),
    };
  });

  return {
    story_brief: String(weekPack.story_brief || '').trim(),
    refrain: String(weekPack.refrain || '').trim(),
    vocab_bank: bank,
    codes_bank: codes,
    days,
  };
}

// ── POST /plan-week — generate an original WEEK pack via the model ────────────
router.post('/plan-week', async (req, res) => {
  const { source_type = 'tale', source_title = '', theme = '', room_id } = req.body || {};
  const band = (req.body && req.body.age_band) || bandFromRoom(room_id);
  const title = source_title || theme;
  if (!title) return res.status(400).json({ error: 'A tale, book title or something the children are into is required' });
  if (band === 'baby') return res.status(400).json({ error: 'Week Arc mode is for pre-school, Reception and KS1 children — the Baby Room uses single sensory sessions.' });

  const prompt = buildWeekPrompt({ source_type, source_title, theme, band });

  try {
    let model = OLLAMA_MODEL();
    const produced = await ipFilter.produceClean(async () => {
      const gen = await generateJSON(prompt, { numPredict: 3200, maxTokens: 3400, timeoutMs: 90000 });
      model = gen.model;
      const parsed = extractJson(gen.text);
      if (!parsed || !Array.isArray(parsed.days) || !Array.isArray(parsed.vocab_bank)) throw new Error('Model returned unparseable content');
      return { source_title: title, band, ...distributeWeek(parsed) };
    }, 'POST /api/story-studio/plan-week');

    res.json({
      ok: true, ai_available: true, model, band, weekPack: produced.value,
      ip_filtered: produced.filtered, ip_regenerated: produced.regenerated,
    });
  } catch (e) {
    const msg = e.name === 'AbortError' || /aborted/i.test(e.message || '')
      ? 'The model timed out planning the week. The cards are blank — fill them in and save.'
      : 'The model is offline right now. The cards are blank — fill them in by hand and save.';
    res.json({ ok: true, ai_available: false, model: OLLAMA_MODEL(), band, message: msg, weekPack: blankWeekPack(title, band) });
  }
});

const WEEK_SELECT = `SELECT sw.*, r.name AS room_name, s.first_name || ' ' || s.last_name AS created_by_name
                      FROM story_weeks sw
                      LEFT JOIN rooms r ON r.id = sw.room_id
                      LEFT JOIN staff s ON s.id = sw.created_by
                      WHERE 1=1`;

// ── GET /weeks — list saved weeks ──────────────────────────────────────────────
router.get('/weeks', async (req, res) => {
  const { room_id } = req.query;
  const db = getPool();
  const params = [];
  let sql = WEEK_SELECT;
  if (room_id) { params.push(room_id); sql += ` AND sw.room_id = $${params.length}`; }
  sql += ` ORDER BY sw.created_at DESC LIMIT 100`;
  try {
    const { rows } = await db.query(sql, params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /weeks/:id — one week + its 5 day rows ────────────────────────────────
router.get('/weeks/:id', async (req, res) => {
  const db = getPool();
  try {
    const wr = await db.query(WEEK_SELECT + ' AND sw.id=$1', [req.params.id]);
    if (!wr.rows.length) return res.status(404).json({ error: 'Not found' });
    const dr = await db.query('SELECT * FROM story_sessions WHERE week_id=$1 ORDER BY day_no ASC', [req.params.id]);
    res.json({ week: wr.rows[0], days: dr.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /weeks — save a full week (creates story_weeks + 5 story_sessions rows) ─
router.post('/weeks', async (req, res) => {
  // b548: neutralise any commercial pack's coined term before it reaches a row. There
  // is no model to re-run on a save, and a textarea accepts anything that was pasted
  // into it, so the save path cleans silently and logs the count.
  const scrub = ipFilter.clean(req.body || {});
  ipFilter.logHits('POST /api/story-studio/weeks', scrub.hits, 'phrases replaced on save');
  const b = scrub.value;
  const source_title = (b.source_title || b.theme || '').trim();
  if (!source_title) return res.status(400).json({ error: 'source_title required' });
  const days = Array.isArray(b.days) ? b.days : [];
  if (days.length !== WEEK_DAYS) return res.status(400).json({ error: `A week must have exactly ${WEEK_DAYS} days` });

  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const wr = await client.query(`
      INSERT INTO story_weeks
        (room_id, age_band, source_type, source_title, theme, story_brief, refrain,
         vocab_bank, codes_bank, status, model, notes, created_by, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13,NOW(),NOW())
      RETURNING *`,
      [ b.room_id || null, b.age_band || bandFromRoom(b.room_id), b.source_type || 'tale',
        source_title, b.theme || null, b.story_brief || null, b.refrain || null,
        JSON.stringify(b.vocab_bank || []), JSON.stringify(b.codes_bank || []),
        b.status || 'saved', b.model || null, b.notes || null, req.user.id ]);
    const week = wr.rows[0];

    const dayRows = [];
    for (const d of days) {
      const dr = await client.query(`
        INSERT INTO story_sessions
          (room_id, age_band, source_type, source_title, theme, vocab, invitation,
           adventure_prompt, secret_code, stretch_questions, status, model, session_date,
           notes, created_by, week_id, day_no, day_focus, adult_model_text, tell_text,
           created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,NOW(),NOW())
        RETURNING *`,
        [ b.room_id || null, b.age_band || bandFromRoom(b.room_id), b.source_type || 'tale',
          source_title, b.theme || null, JSON.stringify(Array.isArray(d.vocab) ? d.vocab : []),
          d.invitation || null, d.adventure_prompt || null, d.secret_code || null,
          JSON.stringify(Array.isArray(d.stretch_questions) ? d.stretch_questions : []),
          'saved', b.model || null, d.session_date || null, d.notes || null, req.user.id,
          week.id, d.day_no, sanitisePromptType(d.prompt_type || d.day_focus, null),
          d.adult_model_text || null, d.tell_text || null ]);
      dayRows.push(dr.rows[0]);
    }

    await client.query('COMMIT');
    dayRows.sort((a, c) => a.day_no - c.day_no);
    res.status(201).json({ week, days: dayRows });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// ── PATCH /weeks/:id — update week-level fields ───────────────────────────────
router.patch('/weeks/:id', async (req, res) => {
  const scrub = ipFilter.clean(req.body || {});
  ipFilter.logHits(`PATCH /api/story-studio/weeks/${req.params.id}`, scrub.hits, 'phrases replaced on save');
  const b = scrub.value;
  const vocabBank = b.vocab_bank !== undefined ? JSON.stringify(Array.isArray(b.vocab_bank) ? b.vocab_bank : []) : null;
  const codesBank = b.codes_bank !== undefined ? JSON.stringify(Array.isArray(b.codes_bank) ? b.codes_bank : []) : null;
  try {
    const { rows } = await getPool().query(`
      UPDATE story_weeks SET
        source_title    = COALESCE($1, source_title),
        theme           = COALESCE($2, theme),
        story_brief     = COALESCE($3, story_brief),
        refrain         = COALESCE($4, refrain),
        vocab_bank      = COALESCE($5::jsonb, vocab_bank),
        codes_bank      = COALESCE($6::jsonb, codes_bank),
        status          = COALESCE($7, status),
        notes           = COALESCE($8, notes),
        updated_at      = NOW()
      WHERE id=$9 RETURNING *`,
      [ b.source_title || null, b.theme || null, b.story_brief ?? null, b.refrain ?? null,
        vocabBank, codesBank, b.status || null, b.notes ?? null, req.params.id ]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PATCH /weeks/:id/days/:day_no — update one day's pack ─────────────────────
router.patch('/weeks/:id/days/:day_no', async (req, res) => {
  const scrub = ipFilter.clean(req.body || {});
  ipFilter.logHits(`PATCH /api/story-studio/weeks/${req.params.id}/days/${req.params.day_no}`, scrub.hits, 'phrases replaced on save');
  const b = scrub.value;
  const vocab = b.vocab !== undefined ? JSON.stringify(Array.isArray(b.vocab) ? b.vocab : []) : null;
  const stretch = b.stretch_questions !== undefined ? JSON.stringify(Array.isArray(b.stretch_questions) ? b.stretch_questions : []) : null;
  try {
    const { rows } = await getPool().query(`
      UPDATE story_sessions SET
        vocab             = COALESCE($1::jsonb, vocab),
        invitation        = COALESCE($2, invitation),
        adventure_prompt  = COALESCE($3, adventure_prompt),
        adult_model_text  = COALESCE($4, adult_model_text),
        secret_code       = COALESCE($5, secret_code),
        stretch_questions = COALESCE($6::jsonb, stretch_questions),
        notes             = COALESCE($7, notes),
        tell_text         = COALESCE($8, tell_text),
        day_focus         = COALESCE($9, day_focus),
        updated_at        = NOW()
      WHERE week_id=$10 AND day_no=$11 RETURNING *`,
      [ vocab, b.invitation ?? null, b.adventure_prompt ?? null, b.adult_model_text ?? null,
        b.secret_code ?? null, stretch, b.notes ?? null, b.tell_text ?? null,
        sanitisePromptType(b.prompt_type || b.day_focus, null), req.params.id, req.params.day_no ]);
    if (!rows.length) return res.status(404).json({ error: 'Day not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /weeks/:id — delete a week + its day rows ──────────────────────────
router.delete('/weeks/:id', async (req, res) => {
  const db = getPool();
  try {
    await db.query('DELETE FROM story_sessions WHERE week_id=$1', [req.params.id]);
    const { rowCount } = await db.query('DELETE FROM story_weeks WHERE id=$1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /weeks/:id/add-to-plan — drop the week's 5 days into planned-activities ─
router.post('/weeks/:id/add-to-plan', async (req, res) => {
  const { plan_start_date, slot = 'morning' } = req.body || {};
  if (!plan_start_date) return res.status(400).json({ error: 'plan_start_date required (the Monday of the target week)' });
  const db = getPool();
  try {
    const wr = await db.query('SELECT * FROM story_weeks WHERE id=$1', [req.params.id]);
    if (!wr.rows.length) return res.status(404).json({ error: 'Week not found' });
    const week = wr.rows[0];
    const dr = await db.query('SELECT * FROM story_sessions WHERE week_id=$1 ORDER BY day_no ASC', [req.params.id]);

    const start = new Date(plan_start_date + 'T00:00:00Z');
    const created = [];
    for (const day of dr.rows) {
      const planDate = new Date(start);
      planDate.setUTCDate(start.getUTCDate() + (day.day_no - 1));
      const vocabLine = (day.vocab || []).map(v => v.word).filter(Boolean).join(', ');
      // b548: the five moves, in order, so the planned activity reads like the session.
      const desc = [
        day.invitation      ? `Gather: ${day.invitation}` : '',
        vocabLine           ? `Treasure: ${vocabLine}.` : '',
        day.tell_text       ? `Tell: ${day.tell_text}` : '',
        day.adult_model_text ? `Model: ${day.adult_model_text}` : '',
        day.adventure_prompt ? `Studio: ${day.adventure_prompt}` : '',
        day.secret_code     ? `Secret mark: ${day.secret_code}` : '',
      ].filter(Boolean).join('\n\n');
      const label = promptTypeLabel(day.day_focus) || `Day ${day.day_no}`;
      const { rows } = await db.query(`
        INSERT INTO planned_activities
          (scope, room_id, plan_date, slot, led_by, title, description, status, created_at)
        VALUES ('group',$1,$2,$3,$4,$5,$6,'planned',NOW())
        RETURNING id`,
        [ week.room_id, planDate.toISOString().slice(0, 10), slot, req.user.id,
          `Story Studio Week: ${week.source_title} — Day ${day.day_no} (${label})`, desc ]);
      created.push(rows[0].id);
    }
    res.status(201).json({ ok: true, planned_activity_ids: created });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /:id — one saved session (single or a week's day row) ─────────────────
router.get('/:id', async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `SELECT ss.*, r.name AS room_name FROM story_sessions ss
       LEFT JOIN rooms r ON r.id = ss.room_id WHERE ss.id=$1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST / — save a single session ────────────────────────────────────────────
router.post('/', async (req, res) => {
  const scrub = ipFilter.clean(req.body || {});
  ipFilter.logHits('POST /api/story-studio', scrub.hits, 'phrases replaced on save');
  const b = scrub.value;
  const source_title = (b.source_title || b.theme || '').trim();
  if (!source_title) return res.status(400).json({ error: 'source_title required' });
  const vocab = Array.isArray(b.vocab) ? b.vocab : [];
  const stretch = Array.isArray(b.stretch_questions) ? b.stretch_questions : [];
  try {
    const { rows } = await getPool().query(`
      INSERT INTO story_sessions
        (room_id, age_band, source_type, source_title, theme, vocab, invitation,
         adventure_prompt, secret_code, stretch_questions, status, model, session_date,
         notes, created_by, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,NOW(),NOW())
      RETURNING *`,
      [ b.room_id || null, b.age_band || bandFromRoom(b.room_id),
        b.source_type || 'tale', source_title, b.theme || null,
        JSON.stringify(vocab), b.invitation || null, b.adventure_prompt || null,
        b.secret_code || null, JSON.stringify(stretch), b.status || 'saved',
        b.model || null, b.session_date || null, b.notes || null, req.user.id ]);
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PATCH /:id — update a saved session ───────────────────────────────────────
router.patch('/:id', async (req, res) => {
  const scrub = ipFilter.clean(req.body || {});
  ipFilter.logHits(`PATCH /api/story-studio/${req.params.id}`, scrub.hits, 'phrases replaced on save');
  const b = scrub.value;
  const vocab = b.vocab !== undefined ? JSON.stringify(Array.isArray(b.vocab) ? b.vocab : []) : null;
  const stretch = b.stretch_questions !== undefined ? JSON.stringify(Array.isArray(b.stretch_questions) ? b.stretch_questions : []) : null;
  try {
    const { rows } = await getPool().query(`
      UPDATE story_sessions SET
        room_id          = COALESCE($1, room_id),
        age_band         = COALESCE($2, age_band),
        source_title     = COALESCE($3, source_title),
        theme            = COALESCE($4, theme),
        vocab            = COALESCE($5::jsonb, vocab),
        invitation       = COALESCE($6, invitation),
        adventure_prompt = COALESCE($7, adventure_prompt),
        secret_code      = COALESCE($8, secret_code),
        stretch_questions= COALESCE($9::jsonb, stretch_questions),
        status           = COALESCE($10, status),
        session_date     = COALESCE($11, session_date),
        notes            = COALESCE($12, notes),
        updated_at       = NOW()
      WHERE id=$13 RETURNING *`,
      [ b.room_id || null, b.age_band || null, b.source_title || null, b.theme || null,
        vocab, b.invitation ?? null, b.adventure_prompt ?? null, b.secret_code ?? null,
        stretch, b.status || null, b.session_date || null, b.notes ?? null, req.params.id ]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/capture', requireCapabilityLevel('observations.create', 'edit'), async (req, res) => {
  const { child_id, photo_urls, note, shared_with_parents } = req.body || {};
  if (!child_id) return res.status(400).json({ error: 'child_id required' });
  const db = getPool();
  try {
    const sr = await db.query('SELECT * FROM story_sessions WHERE id=$1', [req.params.id]);
    if (!sr.rows.length) return res.status(404).json({ error: 'Session not found' });
    const session = sr.rows[0];

    const words = (Array.isArray(session.vocab) ? session.vocab : [])
      .map(v => v && v.word).filter(Boolean);
    const vocabLine = words.length ? `Treasure words: ${words.join(', ')}.` : '';
    const text = [
      note && String(note).trim(),
      `Story Studio drawing — "${session.source_title}".`,
      vocabLine,
    ].filter(Boolean).join('\n');

    // observation_type is constrained to a fixed set; use 'learning_story' (the semantic
    // fit) and mark Story Studio provenance via the obs_tags array + story_session_id link.
    const { rows } = await db.query(`
      INSERT INTO observations
        (child_id, staff_id, title, observation_text, observation_type,
         eyfs_areas, photo_urls, shared_with_parents, story_session_id,
         obs_tags, created_at, updated_at)
      VALUES ($1,$2,$3,$4,'learning_story',
         $5,$6,$7,$8,$9,NOW(),NOW())
      RETURNING id`,
      [ child_id, req.user.id, `Story Studio: ${session.source_title}`, text,
        ['Communication and Language', 'Literacy', 'Expressive Arts and Design'],
        Array.isArray(photo_urls) ? photo_urls : [],
        shared_with_parents || false, session.id,
        ['story_studio'] ]);

    const obsId = rows[0].id;
    await db.query(
      `UPDATE story_sessions
         SET captured_observation_ids = array_append(captured_observation_ids, $1),
             updated_at = NOW()
       WHERE id=$2`, [obsId, session.id]);

    res.status(201).json({ ok: true, observation_id: obsId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /:id — delete a saved session ──────────────────────────────────────
router.delete('/:id', async (req, res) => {
  try {
    const { rowCount } = await getPool().query('DELETE FROM story_sessions WHERE id=$1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
