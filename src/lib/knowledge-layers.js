'use strict';

const { getPool } = require('../db/pool');
const { hasCapability } = require('./capabilities');

const LAYER_KEYS = ['howto', 'eyfs', 'staff_handbook', 'manager_docs', 'parents_info', 'toby_history'];

let _rowCache = { at: 0, rows: null };
async function _rows(db) {
  if (_rowCache.rows && Date.now() - _rowCache.at < 30000) return _rowCache.rows;
  let rows = [];
  try {
    const r = await db.query('SELECT key, label, description, audience, collection, payload_filter, capability, enabled, sort_order FROM knowledge_layers ORDER BY sort_order');
    rows = r.rows;
  } catch (e) {
    if (e.code !== '42P01') console.error('[knowledge-layers] could not read knowledge_layers:', e.message);
  }
  _rowCache = { at: Date.now(), rows };
  return rows;
}

/** Force the next read to hit the DB — used right after the settings page writes. */
function invalidateCache() { _rowCache = { at: 0, rows: null }; _omCache = { at: 0, ids: [] }; }

let _omCache = { at: 0, ids: [] };
/** away-assistant.js's own office-manager list (ladn.settings 'away_assistant_office_manager_ids'). Reused, not duplicated: one JSON array, one meaning. */
async function officeManagerIds(db) {
  if (Date.now() - _omCache.at < 30000) return _omCache.ids;
  let ids = [];
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'away_assistant_office_manager_ids'`);
    if (rows.length) {
      const v = JSON.parse(rows[0].value || '[]');
      if (Array.isArray(v)) ids = v.map(Number).filter(Number.isInteger);
    }
  } catch (_) { /* fail closed — nobody extra */ }
  _omCache = { at: Date.now(), ids };
  return ids;
}

// b587: named staff who get the LEADERSHIP slice of toby_history. Comma list
// of staff ids, same parsing as server-unified.js's OFFSITE_FULL_ACCESS_IDS —
// one deliberate person at a time, never a role, and id 1 is excluded here
// on purpose (id 1 is handled as 'full' scope below, not as a second route
// into 'leadership').
const _LEADERSHIP_IDS = new Set(String(process.env.HISTORY_LEADERSHIP_IDS || '')
  .split(',').map((v) => Number(v.trim())).filter((n) => Number.isInteger(n) && n > 1));

/**
 * Is `user` allowed the toby_history layer AT ALL, on this portal? True for
 * staff id 1 (full scope) and for HISTORY_LEADERSHIP_IDS (leadership-only
 * scope — see tobyHistoryScope()). The one check nothing else in this file
 * may override: no settings row, capability grant or matrix tick reaches
 * either case.
 */
function isTobyHistoryEligible(user, portal) {
  if (!user || (portal !== 'admin' && portal !== 'hr')) return false;
  const id = Number(user.id);
  return id === 1 || _LEADERSHIP_IDS.has(id);
}

/**
 * 'full' for staff id 1 (reads everything), 'leadership' for everyone else
 * isTobyHistoryEligible() allowed through (reads audience='leadership' only).
 * Never call this without checking isTobyHistoryEligible() first — on its
 * own it does not refuse anybody.
 */
function tobyHistoryScope(user) {
  return Number(user && user.id) === 1 ? 'full' : 'leadership';
}

/**
 * The layer rows this user may use on this portal, right now (enabled AND
 * permitted). Each entry carries the full row plus `why` for the settings
 * page's "which capability controls this" link.
 * @param {object|null} user req.user
 * @param {'learning'|'hr'|'admin'|'parents'} portal
 * @param {object} [db] defaults to getPool()
 * @returns {Promise<Array<object>>}
 */
async function layersFor(user, portal, db) {
  db = db || getPool();
  const rows = await _rows(db);
  const out = [];
  for (const row of rows) {
    if (!row.enabled) continue;
    if (row.key === 'toby_history') {
      if (isTobyHistoryEligible(user, portal)) {
        const scope = tobyHistoryScope(user);
        out.push({
          ...row,
          audienceScope: scope,
          why: scope === 'full' ? 'staff id 1 only (code, not the matrix)' : 'HISTORY_LEADERSHIP_IDS (code, not the matrix)',
        });
      }
      continue;
    }
    if (portal === 'parents') {
      // Parents hold no row in ladn.roles — gated purely by audience, never by
      // hasCapability(). Only the layers whose audience includes 'parents'.
      if (row.audience === 'parents' || row.audience === 'staff+parents') out.push({ ...row, why: 'available to parents' });
      continue;
    }
    if (!user) continue;
    if (row.key === 'manager_docs') {
      const ids = await officeManagerIds(db);
      const ok = (await hasCapability(user, row.capability)) || ids.includes(Number(user.id));
      if (ok) out.push({ ...row, why: row.capability });
      continue;
    }
    const ok = row.capability ? await hasCapability(user, row.capability) : true;
    if (ok) out.push({ ...row, why: row.capability || 'code' });
  }
  return out;
}

/** Convenience: does this user/portal combination currently hold layer `key`? */
async function hasLayer(user, portal, key, db) {
  const layers = await layersFor(user, portal, db);
  return layers.some((l) => l.key === key);
}

// ── retrieval: one dispatcher per layer, each wrapping the store that already
// exists. Every function returns {chunks, mode} in eyfs-brain-rag's shape —
// {source_label, source_url, text} per chunk — so callers can reuse
// buildGroundingBlock-style formatting across layers without a switch.
function _chunk(label, url, text) {
  return { source_label: label, source_url: url || null, text: String(text || '').slice(0, 1800) };
}

async function _retrieveEyfs(pool, question) {
  const rag = require('./eyfs-brain-rag');
  const r = await rag.retrieve(pool, question, 5);
  const { passageAround } = require('./library-editions');   // the part that answers, not just the first 1,800 characters
  return { chunks: (r.chunks || []).map((c) => _chunk(c.source_label, c.source_url, passageAround(c.text, question, 1800))), mode: r.mode || 'none' };
}

async function _retrieveHowto(ctx, question) {
  const knowledge = require('./ask-wren-knowledge');
  const hits = await knowledge.howto(ctx, question);
  return { chunks: hits.map((h) => _chunk(h.title, h.url, h.text)), mode: hits.length ? 'vector' : 'none' };
}

async function _retrieveStaffHandbook(pool, question) {
  try {
    const corpus = require('./employment-corpus');
    const hits = await corpus.search(question, 5);
    return { chunks: (hits || []).map((h) => _chunk(h.title || h.citation, h.url, h.text)), mode: hits && hits.length ? 'vector' : 'none' };
  } catch (e) {
    console.error('[knowledge-layers] staff_handbook retrieval failed:', e.message);
    return { chunks: [], mode: 'error' };
  }
}

async function _retrieveManagerDocs(pool, question, modeKey) {
  const rag = require('./manager-rag');
  const r = await rag.retrieve(pool, question, modeKey, 8);
  return { chunks: (r.chunks || []).map((c) => _chunk(c.source_label, c.open_url, c.text)), mode: r.mode || 'none' };
}

/**
 * toby_history: BOTH toby_history_v1 (this build's own ingest) and the existing
 * chat_history collection (Feb 2025+ claude.ai conversations). Merged, deduped
 * by point id. Never called unless isTobyHistoryEligible() has already passed.
 *
 * `audienceScope`: 'full' (staff id 1) searches both collections unfiltered.
 * 'leadership' (b587, HISTORY_LEADERSHIP_IDS) adds a server-side qdrant
 * filter on payload.audience = 'leadership' to BOTH collections — the chunk
 * never leaves qdrant for a leadership-scoped caller unless it was classified
 * that way by src/lib/history-audience.js. Any other/unknown scope value
 * fails closed to the leadership filter, never to unfiltered.
 *
 * `ownCollectionOverride` lets scripts/b587-history-evals.js point the "own"
 * search at a throwaway synthetic collection instead of the real
 * toby_history_v1 — when set, the chat_history side is skipped entirely (the
 * eval is testing THIS layer's filtering, not the production merge).
 */
async function _retrieveTobyHistory(pool, question, k = 6, audienceScope = 'leadership', ownCollectionOverride = null) {
  const ai = require('./ai-models');
  const QDRANT_URL = process.env.HISTORY_QDRANT_URL || process.env.APPRENTICE_QDRANT_URL || 'http://qdrant-work:6333';
  const chunks = [];
  let embedding = null;
  try {
    const r = await fetch(`${ai.host()}/api/embeddings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: ai.model('embed'), prompt: String(question).slice(0, 4000) }),
      signal: AbortSignal.timeout(8000),
    });
    if (r.ok) { const j = await r.json(); if (Array.isArray(j.embedding)) embedding = j.embedding; }
  } catch (e) { console.error('[knowledge-layers] toby_history embed failed:', e.message); }
  if (!embedding) return { chunks: [], mode: 'error' };

  const audienceFilter = audienceScope === 'full'
    ? undefined
    : { must: [{ key: 'audience', match: { value: 'leadership' } }] };

  const search = async (collection, shape) => {
    try {
      const body = { vector: embedding, limit: k, with_payload: true };
      if (audienceFilter) body.filter = audienceFilter;
      const resp = await fetch(`${QDRANT_URL}/collections/${collection}/points/search`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(6000),
      });
      if (!resp.ok) return [];
      const j = await resp.json();
      return (j.result || []).map(shape);
    } catch (e) { console.error(`[knowledge-layers] ${collection} search failed:`, e.message); return []; }
  };

  const ownCollection = ownCollectionOverride || 'toby_history_v1';
  const ownShape = (p) => _chunk(
    `${p.payload.source || 'history'}${p.payload.title && audienceScope === 'full' ? ' — ' + p.payload.title : ''}`
    + `${p.payload.date ? ' (' + p.payload.date + ')' : ''}`
    + `${p.payload.session_id ? ' [session ' + String(p.payload.session_id).slice(0, 8) + ']' : ''}`,
    null, p.payload.content || p.payload.text,
  );
  const chatShape = (p) => _chunk(
    `claude.ai — ${(audienceScope === 'full' && p.payload.title) || 'conversation'} (${String(p.payload.created_at || '').slice(0, 10)})`
    + `${p.payload.conversation_id ? ' [session ' + String(p.payload.conversation_id).slice(0, 8) + ']' : ''}`,
    p.payload.claude_url || null, p.payload.summary || p.payload.raw_excerpt,
  );

  const searches = [search(ownCollection, ownShape)];
  if (!ownCollectionOverride) searches.push(search('chat_history', chatShape));
  const results = await Promise.all(searches);
  for (const r of results) chunks.push(...r);
  return { chunks: chunks.slice(0, k), mode: chunks.length ? 'vector' : 'none' };
}

/**
 * Retrieve from one layer by key. `ctx` must carry at least `{pool, req, question, portal}`
 * for howto (which needs the loopback-aware ctx); the others only need `pool`.
 * @param {string} key
 * @param {object} ctx
 * @param {string} question
 * @returns {Promise<{chunks: Array<{source_label:string, source_url:string|null, text:string}>, mode: string}>}
 */
async function retrieveLayer(key, ctx, question) {
  const pool = ctx.pool || getPool();
  switch (key) {
    case 'eyfs': return _retrieveEyfs(pool, question);
    case 'howto':
    case 'parents_info': return _retrieveHowto(ctx, question);
    case 'staff_handbook': return _retrieveStaffHandbook(pool, question);
    case 'manager_docs': return _retrieveManagerDocs(pool, question, ctx.mode);
    case 'toby_history': {
      // Fails closed: no ctx.user (should never happen — every call site
      // checks layerKeys.has('toby_history'), which already required
      // isTobyHistoryEligible()) resolves to the NARROWER 'leadership' scope,
      // never 'full'. ctx.historyScope lets a caller who already resolved
      // the scope (or an eval) pass it straight through.
      const scope = ctx.historyScope || (ctx.user ? tobyHistoryScope(ctx.user) : 'leadership');
      return _retrieveTobyHistory(pool, question, 6, scope, ctx.historyCollectionOverride || null);
    }
    default: return { chunks: [], mode: 'unknown_layer' };
  }
}

/**
 * Ingest status for the Roost settings page: qdrant point count + FTS mirror
 * row count + last-run time where known. Best-effort; never throws.
 */
async function ingestStatus(db) {
  db = db || getPool();
  const rows = await _rows(db);
  const QDRANT_URL = process.env.HOWTO_QDRANT_URL || process.env.HISTORY_QDRANT_URL || 'http://qdrant-work:6333';
  const out = [];
  for (const row of rows) {
    const entry = { key: row.key, collection: row.collection, points: null, last_run: null, note: null };
    if (row.collection) {
      try {
        const r = await fetch(`${QDRANT_URL}/collections/${row.collection}`, { signal: AbortSignal.timeout(4000) });
        if (r.ok) { const j = await r.json(); entry.points = (j.result && j.result.points_count) || 0; }
        else entry.note = `qdrant ${r.status}`;
      } catch (e) { entry.note = 'qdrant unreachable'; }
    }
    if (row.key === 'toby_history') {
      try {
        const { rows: r } = await db.query('SELECT count(*)::int AS n, max(created_at) AS last FROM toby_history_corpus');
        entry.fts_rows = r[0].n;
        entry.last_run = r[0].last;
      } catch (_) { /* table not migrated yet */ }
    }
    out.push(entry);
  }
  return out;
}

module.exports = {
  LAYER_KEYS, layersFor, hasLayer, retrieveLayer, ingestStatus,
  isTobyHistoryEligible, tobyHistoryScope, officeManagerIds, invalidateCache,
};
