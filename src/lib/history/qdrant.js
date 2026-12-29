'use strict';
/* b707 — qdrant and the embedder. Both must be on our own network: the Ollama address is checked by
 * sovereign-model.assertLocalHost before every call, and embedding always names num_ctx (a request without it
 * reloads the resident model on the Ascent). */
const ai = require('../ai-models');
const { assertLocalHost } = require('../sovereign-model');

const url = () => (process.env.HISTORY_QDRANT_URL || process.env.APPRENTICE_QDRANT_URL || 'http://qdrant-work:6333').replace(/\/+$/, '');
const names = () => ({
  history: process.env.WREN_HISTORY_COLLECTION || 'wren_history_v1',
  brain: process.env.WREN_BRAIN_COLLECTION || 'wren_brain_v1',
  sources: (process.env.WREN_HISTORY_SOURCES || 'toby_history_v1,chat_history').split(',').map((s) => s.trim()).filter(Boolean),
});

async function call(method, path, body, timeout = 20000) {
  const r = await fetch(url() + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout) });
  if (r.status === 404) { const e = new Error(`qdrant 404 ${path}`); e.missing = true; throw e; }
  if (!r.ok) throw new Error(`qdrant ${r.status} ${path}`);
  return (await r.json()).result;
}
async function exists(c) { try { await call('GET', `/collections/${c}`); return true; } catch (e) { if (e.missing) return false; throw e; } }
async function ensure(c) { if (!await exists(c)) await call('PUT', `/collections/${c}`, { vectors: { size: 768, distance: 'Cosine' }, on_disk_payload: true }); }
const count = async (c) => (await call('POST', `/collections/${c}/points/count`, { exact: true })).count;
const scroll = (c, offset, limit, withVector = false) => call('POST', `/collections/${c}/points/scroll`, { limit, offset: offset || undefined, with_payload: true, with_vector: withVector });
const retrieve = (c, ids, withVector, withPayload = true) => call('POST', `/collections/${c}/points`, { ids, with_vector: withVector, with_payload: withPayload });
const upsert = (c, points) => call('PUT', `/collections/${c}/points?wait=true`, { points }, 60000);
const setPayload = (c, ids, payload) => call('POST', `/collections/${c}/points/payload?wait=true`, { points: ids, payload });
const search = (c, vector, limit, filter, threshold) => call('POST', `/collections/${c}/points/search`, { vector, limit, filter, with_payload: true, score_threshold: threshold });

async function embed(text) {
  const origin = assertLocalHost(ai.host());
  const r = await fetch(`${origin}/api/embed`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: ai.model('embed'), input: String(text).slice(0, 4000), truncate: true, keep_alive: -1, options: { num_ctx: 2048 } }),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`embed ${r.status}`);
  const v = (await r.json()).embeddings;
  if (!v || !Array.isArray(v[0])) throw new Error('no embedding');
  return v[0];
}
module.exports = { url, names, call, exists, ensure, count, scroll, retrieve, upsert, setPayload, search, embed };
