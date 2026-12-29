'use strict';
/**
 * b674 — the ONE way the money assistant reaches a model: the nursery's own Ollama, native API.
 *
 *   • assertLocalHost() (src/lib/sovereign-model.js) runs before every request: a host that is not a private /
 *     Tailscale / loopback address is refused. There is no provider switch, no API key and no fallback here.
 *   • /api/chat with num_ctx, think:false and keep_alive:-1 on every request (CLAUDE.md, b672: a request without
 *     num_ctx reloads the resident model at 262,144 tokens and pushes another one out).
 *   • The model never works out a figure. It is handed finished FACTS and asked to say them; the caller checks
 *     that every figure in what comes back is one it was given (see index.js figuresOk).
 */
const ai = require('../ai-models');

// b720: the model is purpose 'finance' in ai-models.js. Settings, in order: local_model_finance,
// local_model_default, then this feature's older row finance_ai_model; then env FINANCE_AI_MODEL; then the default there.
const DEFAULT_MODEL = ai.PURPOSES.finance.def;
const NUM_CTX = 32768;   // kept for callers that import it; each request sends ai.ctxFor(model)

async function modelName(db) {
  try { await ai.ready(db); } catch (_) { /* settings unreadable: env or the default */ }
  return ai.modelFor('finance');
}

function localOrigin() {
  const { assertLocalHost } = require('../sovereign-model');
  return assertLocalHost(ai.host());
}

/**
 * @returns {Promise<{ok:boolean, text?:string, ms:number, model:string, error?:string}>}  never throws
 */
async function chat(db, { system, user, json = false, maxTokens = 500, temperature = 0.1, timeoutMs = 90000 }) {
  const t0 = Date.now();
  let model = DEFAULT_MODEL;
  try {
    model = await modelName(db);
    const origin = localOrigin();
    const body = {
      model, stream: false, think: false, keep_alive: -1,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      options: { num_ctx: ai.ctxFor(model), temperature, num_predict: maxTokens },
    };
    if (json) body.format = 'json';
    const r = await fetch(origin + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { ok: false, ms: Date.now() - t0, model, error: 'http_' + r.status };
    const j = await r.json();
    const text = String((j.message && j.message.content) || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    return text ? { ok: true, text, ms: Date.now() - t0, model } : { ok: false, ms: Date.now() - t0, model, error: 'empty' };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, model, error: e && e.name === 'TimeoutError' ? 'timeout' : String((e && e.message) || e).slice(0, 120) };
  }
}

module.exports = { chat, modelName, localOrigin, DEFAULT_MODEL, NUM_CTX };
