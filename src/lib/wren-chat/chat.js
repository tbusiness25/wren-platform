'use strict';
/**
 * chat.js — b348: one turn of Wren Chat, start to finish.
 *
 *   input check → row-level ask? → is the model usable? → redaction lexicon → grounding
 *   (docs + schema) → ask() with the metric tools → answer + what was sent + the meter
 *
 * The route (src/routes/wren-chat.js) is only auth and plumbing around this. Everything that is
 * a rule lives in policy / redact / query-layer / spend / model, so it can be tested without HTTP
 * (scripts/b348-verify.js does exactly that).
 *
 * STATUS values a caller can get back, and what the screen does with each:
 *   ok             show the answer
 *   refused        a row-level ask (a list of children, a person's records) — answered locally, no model call
 *   not_configured no Gemini key yet — the screen says so plainly
 *   blocked        the gate stopped it (terms not confirmed, redaction unavailable/failed)
 *   capped         the monthly ceiling or the session cap — "not now"
 *   error          the model service failed
 */

const crypto = require('crypto');
const adapters = require('./adapters');
const settings = require('./settings');
const spend = require('./spend');
const grounding = require('./grounding');
const queryLayer = require('./query-layer');
const model = require('./model');
const { getLexicon, registerVocabulary } = require('./redact');
const { LIMITS } = require('./policy');
const knowledgeLayers = require('../knowledge-layers');   // b554 — the 'howto' layer, shared with Ask Wren

const SESSION_RE = /^[A-Za-z0-9-]{8,64}$/;

// A CONVENIENCE, not a control. The model has no row-level tool, so it cannot list children however
// it is asked; this just answers the obvious ones locally, instantly and for free, instead of paying
// a model to say no. Kept high-precision on purpose: a miss costs one polite refusal from the model.
const ROW_LEVEL = [
  /\bwhich (children|kids|child|parents|families)\b/i,
  /\b(list|name)\b[^.?!]{0,25}\b(the |all |every )?(children|kids|parents|families)\b(?![^.?!]{0,20}\b(by|per|in each|for each)\b)/i,
  /\b(show|read|give|tell|summari[sz]e)\b[^.?!]{0,40}\b(observations?|diary|diaries|incident reports?|medicine (records?|log)|safeguarding (notes?|concerns?|records?)|messages?)\b[^.?!]{0,25}\b(for|about|of)\b/i,
  /\bwhat('s| is)\b[^.?!]{0,10}\b(the )?(address|phone number|email|date of birth|dob|name)\b[^.?!]{0,15}\b(of|for)\b/i,
];
const classifyIntent = (text) => ({ rowLevel: ROW_LEVEL.some((re) => re.test(text)) });

function normalise(body) {
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) return { error: 'Type or say something first.' };
  if (message.length > LIMITS.maxQuestionChars) return { error: 'That is too long for a question (' + LIMITS.maxQuestionChars + ' characters at most). This chat is for questions, not for pasting records.' };
  const sessionId = String(body.session_id || '');
  if (!SESSION_RE.test(sessionId)) return { error: 'Missing or invalid session_id.' };
  const history = (Array.isArray(body.history) ? body.history : [])
    .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.text === 'string' && h.text.trim())
    .slice(-LIMITS.maxHistoryTurns)
    .map((h) => ({ role: h.role, text: h.text.slice(0, LIMITS.maxHistoryTurnChars) }));
  // b554 — the provider is chosen per conversation, not only by the global settings default.
  // 'claude' is additionally capability-gated in handleTurn() (who.canUseClaude) — a request that
  // names it without the capability is refused there, not silently downgraded here.
  const providerOverride = settings.PROVIDERS.includes(String(body.provider || '')) ? String(body.provider) : null;
  const claudeModelOverride = settings.CLAUDE_MODELS.includes(String(body.claude_model || '')) ? String(body.claude_model) : null;
  return { message, sessionId, history, voice: body.voice === true, providerOverride, claudeModelOverride };
}

// b554 — a short, safe rewrite of CLAUDE.md's "HOW I WORK WITH CLAUDE" section, for Claude
// conversations only. Deliberately carries over the ENGINEERING CONVENTIONS only (dev-first, one
// place one version, additive migrations, append-don't-rewrite) — not the infrastructure map, not
// any secret/credential path, not the absolute rules about PINs or production data. Those are
// operational detail a chat assistant answering "how do I…" and drafting change briefs has no
// need to hold, cloud model or not.
const WREN_CONVENTIONS_BRIEF = [
  'HOW WREN IS BUILT (so your answers and any draft brief fit house style):',
  '- Dev-first: every change is tried on the dev build before it reaches the nursery\'s live system. Nothing you discuss here deploys anything.',
  '- One place, one version: a feature lives in one route file and is reached one way. A fix adds to the existing place rather than creating a second copy of it.',
  '- Additive only: database changes add a column or a table; nothing is dropped or rewritten from scratch without being asked for by name.',
  '- Existing navigation, routes and settings are extended, never replaced outright.',
  '- A real decision (what changed, what was rejected, why) belongs in a short written note, not just in this conversation.',
].join('\n');

// b554 — offered only on Claude turns. The model drafts; only the person's own button click
// (POST /api/wren-chat/requests, not a model tool call) ever writes a row — see wren-chat.js.
// Deliberately written about ROLES, never by naming the owner or the other person who can use
// Claude here: this text is static (exempt from the redaction gate — see the __static marker in
// adapters.js's claude.buildBody) and a role-neutral sentence does the same job.
const ASK_FOR_CHANGE_INSTRUCTIONS = [
  'ASKING FOR A CHANGE',
  '- If the person describes something they would like Wren to do differently — a tweak, a missing filter, a small feature — you may help them turn it into a build request.',
  '- First ask up to THREE short clarifying questions, one at a time, only if the request is genuinely ambiguous. Do not interrogate a request that is already clear.',
  '- Then write, in this order: a one-line plain-English summary; then a draft build brief using exactly these four headings — "Why", "What exists", "Build", "Verify" — each a short paragraph or a few bullets. Keep it concrete: name the page or feature if you know it from the documentation, but do not invent file paths or table names you have not seen in DOCUMENTATION or DATABASE SCHEMA.',
  '- You are drafting text for the person to review, nothing more. You never submit it yourself. Tell them plainly that nothing happens until they use the "Send to the build queue" button under your message; the owner\'s own requests go straight into the queue, and anyone else\'s wait for the owner\'s one-tap approval first unless the owner has turned that wait off.',
].join('\n');

function systemPrompt({ voice, docs, schemaText, claude }) {
  const parts = [
    'You are Wren Chat, the assistant inside Roost for the manager of Your Nursery in Ealing, West London (Baby Room and Pre-school; open Monday to Friday, 8am to 6pm).',
    '',
    'WHAT YOU CAN SEE',
    '- Passages from the Wren documentation (below, when relevant), the NAMES of Wren\'s database tables and columns, and — by calling the metric functions — live counts and totals. Nothing else.',
    '- You never see, and cannot ask for, an individual child, parent, member of staff, observation, diary entry, medicine record, safeguarding note or message. Names you see in the conversation have been masked as [child], [parent] or [staff]. If asked for anything about an individual or a list of people, say plainly that you only work with totals, and point to Roost (the child profile) or the on-site Wren AI for individual records.',
    '',
    'HOW TO ANSWER',
    '- Every number comes from a metric function. Never estimate, remember or invent a figure. If no metric fits the question, say so and say what you CAN count.',
    '- Say when the figure is from ("live, as of …") and which period it covers.',
    '- A value shown as "<3" or "<5" has been withheld to protect individuals. Say it is a small number; never guess it.',
    '- For "how do I…" and "where in Wren…" questions use the DOCUMENTATION passages. If they do not cover it, say you are not sure rather than guess.',
    '- You advise. You never say you have changed, sent, booked or recorded anything.',
    '- UK English. Be brief and practical.',
  ];
  if (voice) parts.push('- The answer will be READ ALOUD: one to three short spoken sentences, plain words, no lists, no markdown, no symbols; say units in words.');
  if (claude) parts.push('', WREN_CONVENTIONS_BRIEF, '', ASK_FOR_CHANGE_INSTRUCTIONS);
  // static = our own fixed instructions (exempt from masking); dynamic = retrieved data (masked like everything else)
  const dyn = [];
  if (docs.length) {
    dyn.push('DOCUMENTATION (passages from the Wren manuals):');
    docs.forEach((d, i) => dyn.push('[' + (i + 1) + '] ' + d.source + (d.title ? ' — ' + d.title : '') + '\n' + d.body));
  }
  if (schemaText) dyn.push('', 'DATABASE SCHEMA (names only — you cannot query it directly; use the metric functions):', schemaText);
  return { static: parts.join('\n'), dynamic: dyn.join('\n') };
}

// The instructions and tool text are ours and static: their ordinary words must never be treated as a
// person's name, even if a record somewhere holds that word as one (see redact.js, "ordinary vocabulary").
registerVocabulary(systemPrompt({ voice: true, docs: [], schemaText: '', claude: true }).static + ' ' + JSON.stringify(queryLayer.functionDeclarations()) + ' ' +
  queryLayer.catalogue().map((m) => m.title + ' ' + m.description + ' ' + m.columns.map((c) => c.name + ' ' + (c.description || '')).join(' ')).join(' '));

async function meter(pool, cfg, adapter, sessionId) {
  return adapter.trust === 'external' ? spend.summary(pool, cfg, sessionId, adapter.modelName(cfg)) : null;
}

/**
 * handleTurn(pool, body, who, { dryRun }) -> result object (see STATUS above). Never throws for a
 * refusal, a missing key or a cap — those are answers. It throws only for programmer errors.
 */
async function handleTurn(pool, body, who, { dryRun = false } = {}) {
  const inp = normalise(body || {});
  if (inp.error) return { status: 'bad_request', message: inp.error };

  let cfg = await settings.load(pool);
  // b554 — per-conversation provider choice, gated: 'claude' requires who.canUseClaude (the
  // wren-chat.claude capability, resolved by the route from req.user — see wren-chat.js). A
  // request naming it without the capability is refused outright, not silently downgraded to the
  // global default — downgrading would mean the person's question went to a different model than
  // the one they saw on screen, which is its own kind of surprise.
  if (inp.providerOverride === 'claude' && !who.canUseClaude) {
    return { status: 'bad_request', message: 'Claude is not available to you in Wren Chat.' };
  }
  if (inp.providerOverride) cfg = Object.assign({}, cfg, { provider: inp.providerOverride });
  if (inp.claudeModelOverride) cfg = Object.assign({}, cfg, { claude_model: inp.claudeModelOverride });
  // b597 — no silent fallback to Gemini (or to anything else): a provider with no
  // registered adapter (cloud, while local-only is on; or simply unknown) fails plainly
  // instead of quietly being answered by a different model than the one configured.
  const adapter = adapters.get(cfg.provider);
  if (!adapter) {
    return { status: 'bad_request', message: 'The configured AI provider ("' + cfg.provider + '") is not available on this edition.', turn_id: crypto.randomUUID() };
  }
  const isClaude = adapter.name === 'claude';
  const turnId = crypto.randomUUID();
  const base = { staff_id: who.staffId, session_id: inp.sessionId, turn_id: turnId, provider: adapter.name, model: adapter.modelName(cfg),
                 endpoint: adapter.endpointHost(), endpoint_class: adapter.endpointClass };
  const done = async (status, reason, message, extra) => {
    if (!dryRun) await spend.insertCall(pool, Object.assign({}, base, { status, reason, data_classes: [] }));
    return Object.assign({ status, reason, message, turn_id: turnId, provider: adapter.name, model: base.model, spend: await meter(pool, cfg, adapter, inp.sessionId) }, extra || {});
  };

  if (adapter.trust === 'onsite' && who.canMoney && !dryRun) {
    let fin = null;
    try { fin = await require('../finance-ai').answer(pool, inp.message, { staffId: who.staffId, history: inp.history }); }
    catch (e) { console.error('[wren-chat] finance-ai:', e.message); }
    if (fin && fin.handled) {
      // The call log gets the intent and the timings. Not the question, not the answer: they name a family.
      await spend.insertCall(pool, Object.assign({}, base, { model: fin.model || base.model, status: fin.error ? 'error' : 'ok',
        reason: 'money:' + fin.intent, data_classes: ['user_question', 'money_facts'],
        tool_calls: [{ name: 'money_' + fin.intent, ok: !fin.error, routed_by: fin.routed_by, worded_by: fin.worded_by }],
        latency_ms: fin.timings ? fin.timings.total_ms : null })).catch(() => {});
      return {
        status: 'ok', answer: fin.text, turn_id: turnId, provider: adapter.name, model: fin.model || base.model,
        endpoint_class: adapter.endpointClass, trust: adapter.trust, sources: [],
        tools: [{ name: 'the invoice engine and the family ledger', ok: !fin.error, rows: 0 }], trace: [], usage: { calls: fin.model ? 1 : 0, prompt_tokens: 0, output_tokens: 0, cost_usd: 0 },
        spend: null,
        money: { intent: fin.intent, links: fin.links || [], action: fin.action || null, timings: fin.timings || null, worded_by: fin.worded_by || 'facts' },
      };
    }
  }

  if (classifyIntent(inp.message).rowLevel) {
    return done('refused', 'row_level_intent', queryLayer.REFUSAL_HELP, { answer: queryLayer.REFUSAL_HELP, refused_locally: true });
  }

  if (!dryRun) {
    const av = await adapter.available(pool, cfg);
    if (!av.ok) return done(av.code === 'not_configured' ? 'not_configured' : 'blocked', av.code, av.message);
  }

  let lexicon;
  try { lexicon = await getLexicon(pool); }
  catch (e) { return done('blocked', e.code || 'lexicon_unavailable', 'The redaction gate is unavailable (' + (e.code || 'error') + '), so nothing was sent.'); }

  let q;
  try { q = lexicon.redact(inp.message).text; }
  catch (e) { return done('blocked', e.code || 'redaction_failed', 'The redaction gate could not clear that message, so nothing was sent.'); }

  const docs = await grounding.retrieveDocs(pool, q);
  // b554 — Claude's wider, narrower-audience grounding: wren-docs topic docs + decisions (its own
  // table, see grounding.js) and the how-to-use-Wren layer (knowledge-layers.js, shared with Ask
  // Wren/the away assistant — one retrieval path, not a second copy of it). Best-effort: a qdrant
  // or ingestion hiccup drops these chunks rather than failing the turn.
  if (isClaude) {
    try { docs.push(...(await grounding.retrieveClaudeDocs(pool, q))); } catch (_) { /* table not ingested yet */ }
    try {
      const howto = await knowledgeLayers.retrieveLayer('howto', { pool, question: q, portal: 'admin' }, q);
      for (const c of (howto.chunks || [])) docs.push({ source: 'howto', title: c.source_label, body: c.text });
    } catch (_) { /* qdrant unreachable: answer without it */ }
  }
  const schemaText = await grounding.schemaDigest(pool, q);
  const classes = ['system_prompt', 'user_question'].concat(inp.history.length ? ['history'] : [], docs.length ? ['docs'] : [], schemaText ? ['schema'] : []);

  const runTool = async (name, args) => {
    const r = await queryLayer.request(pool, { metric: String(name), params: args }, { lexicon });
    return r.ok ? { ok: true, forModel: queryLayer.forModel(r), rowCount: r.rows.length } : { ok: false, refused: r.refused, message: r.message };
  };

  const out = await model.ask(inp.message, {
    db: pool, cfg, adapter, lexicon, staffId: who.staffId, sessionId: inp.sessionId, turnId,
    system: systemPrompt({ voice: inp.voice, docs, schemaText, claude: isClaude }), history: inp.history,
    tools: queryLayer.functionDeclarations(), runTool, classes, dryRun,
  });

  const result = {
    status: out.ok ? (out.dryRun ? 'preview' : 'ok') : out.status, reason: out.reason, message: out.message,
    answer: out.text, turn_id: turnId, provider: adapter.name, model: base.model, endpoint_class: adapter.endpointClass, trust: adapter.trust,
    sources: docs.map((d) => ({ source: d.source, title: d.title })), tools: out.tools, trace: out.trace, usage: out.usage,
    spend: await meter(pool, cfg, adapter, inp.sessionId),
  };
  return result;
}

module.exports = { handleTurn, normalise, classifyIntent, systemPrompt, SESSION_RE };
