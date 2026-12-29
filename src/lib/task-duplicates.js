'use strict';
/**
 * task-duplicates.js — b586. "A quick view in Tasks lists pairs of open tasks that look alike."
 *
 * Local embeddings only — nomic-embed-text on the Ascent, the same model/host every RAG module
 * in this tree already uses (src/lib/ai-models.js's 'embed' role; see src/lib/eyfs-brain-rag.js
 * for the identical call shape). Pairs are only ever surfaced for a human to look at in
 * GET /api/tasks/duplicates — nothing in this file writes to the database. Merging (closing one
 * task into another) is a separate, explicit action in src/routes/tasks.js's POST /:id/merge;
 * this module never merges anything itself.
 */

const ai = require('./ai-models');

/** Same call shape as src/lib/eyfs-brain-rag.js's embed() — one local model, one endpoint shape. */
async function embed(text) {
  const resp = await fetch(`${ai.host()}/api/embeddings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: ai.model('embed'), prompt: String(text || '').slice(0, 2000) }),
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) throw new Error(`embed ${resp.status}`);
  const j = await resp.json();
  if (!Array.isArray(j.embedding)) throw new Error('no embedding');
  return j.embedding;
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// nomic-embed-text's baseline cosine is noisy — ~0.50-0.59 even for unrelated text (the same
// quirk eyfs-brain-rag.js documents). 0.86 is comfortably above that floor; two tasks scoring
// above it read as the same job in practice, verified against this tree's own real near-
// duplicates (see ladn-ready/logs/b586.NOTES.md — the "💡 [ey] b527 eval: two nappies at once"
// cluster this threshold actually catches).
const THRESHOLD = 0.86;

// Per-process cache, keyed by task id + its own updated_at, so an edit invalidates the cached
// vector without needing a persisted embedding column for what is explicitly a "quick view".
const _cache = new Map();

async function embedTask(t) {
  const key = `${t.id}:${t.updated_at}`;
  const hit = _cache.get(t.id);
  if (hit && hit.key === key) return hit.vector;
  const vector = await embed(`${t.title || ''}\n${t.description || ''}`);
  _cache.set(t.id, { key, vector });
  return vector;
}

/**
 * tasks: [{id, title, description, area, updated_at, created_at, ...}]
 * Returns pairs {a, b, score, area} sorted by score desc, same area only, above THRESHOLD.
 * A task whose embedding call fails is skipped (never blocks the rest of the view).
 */
async function findDuplicatePairs(tasks, threshold = THRESHOLD) {
  const byArea = new Map();
  for (const t of tasks) {
    const k = t.area || '__none__';
    if (!byArea.has(k)) byArea.set(k, []);
    byArea.get(k).push(t);
  }

  const pairs = [];
  for (const [areaKey, list] of byArea) {
    if (list.length < 2) continue;
    // Bounded concurrency — one task's embedding never waits on the previous one, but a
    // large area doesn't fire 100+ requests at the Ascent at once either.
    const vectors = new Map();
    const CONCURRENCY = 6;
    for (let start = 0; start < list.length; start += CONCURRENCY) {
      const batch = list.slice(start, start + CONCURRENCY);
      await Promise.all(batch.map(async (t) => {
        try { vectors.set(t.id, await embedTask(t)); }
        catch (e) { console.error(`[task-duplicates] embed failed for task #${t.id}:`, e.message); }
      }));
    }
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        const va = vectors.get(a.id), vb = vectors.get(b.id);
        if (!va || !vb) continue;
        const score = cosine(va, vb);
        if (score >= threshold) pairs.push({ a, b, score, area: areaKey === '__none__' ? null : areaKey });
      }
    }
  }
  pairs.sort((x, y) => y.score - x.score);
  return pairs;
}

module.exports = { embed, cosine, embedTask, findDuplicatePairs, THRESHOLD };
