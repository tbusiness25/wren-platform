'use strict';

const ROLES = Object.freeze(['default', 'heavy', 'fast', 'vision', 'batch', 'embed']);

const DEFAULTS = Object.freeze({
  default: 'qwen4:35b-a3b',
  heavy:   'qwen4:35b-a3b',
  fast:    'qwen4:35b-a3b',
  vision:  'qwen4:35b-a3b',
  batch:   'qwen4:35b-a3b',
  embed:   'nomic-embed-text',
});

// b720: what each purpose is, the role it rides on (b333 overrides + env), and the model it falls back to.
// Task 2355 (25 Dec 2026): every fallback is qwen4:35b-a3b. The 3.5, 3.6 and 3.8 models came off the Ascent on
// 21 Dec, and a script inside the live container cannot read the settings rows before it starts, so it got
// the name of a model that is no longer there. `legacy` = the feature's older settings key; `env` = its older env var.
const PURPOSES = Object.freeze({
  chat:        { role: 'default', def: 'qwen4:35b-a3b',     what: 'Ask Wren, Wren Chat, the assistant' },
  tools:       { role: 'default', def: 'qwen4:35b-a3b', what: 'Do-it-for-me agent planning and tool calls', env: 'ASSISTANT_AGENT_MODEL' },
  voice:       { role: 'default', def: 'qwen4:35b-a3b', what: 'James on the phone (Wren Voice)' },
  finance:     { role: 'default', def: 'qwen4:35b-a3b', what: 'Money assistant', legacy: 'finance_ai_model', env: 'FINANCE_AI_MODEL' },
  signals:     { role: 'heavy',   def: 'qwen4:35b-a3b',     what: 'Signals wording', legacy: 'signals_model' },
  task_helper: { role: 'default', def: 'qwen4:35b-a3b', what: 'Task board "Help me do this"', legacy: 'task_helper_model' },
  drafts:      { role: 'heavy',   def: 'qwen4:35b-a3b',     what: 'Reports, policies, reply drafts, long careful writing' },
  history:     { role: 'default', def: 'qwen4:35b-a3b',     what: 'Ask about anything, history search answers' },
  summarise:   { role: 'default', def: 'qwen4:35b-a3b',     what: 'Summaries, digests, helpers, suggestions' },
  extract:     { role: 'default', def: 'qwen4:35b-a3b', what: 'Pulling facts out of text in bulk (local review scripts)' },
  staff_picture: { role: 'heavy', def: 'qwen4:35b-a3b',   what: 'Staff picture: the monthly look at the whole team (b757)' },
  classify:    { role: 'fast',    def: 'qwen4:35b-a3b',     what: 'Short answers and sorting inside Wren' },
  fast:        { role: null,      def: 'qwen4:35b-a3b',      what: 'Short, quick answers', pinned: true },
  vision:      { role: 'vision',  def: 'qwen4:35b-a3b',     what: 'Anything that sends a picture', pinned: true, env: 'ASSISTANT_AGENT_VISION_MODEL' },
  batch:       { role: 'batch',   def: 'qwen4:35b-a3b',     what: 'Night jobs (the only work the 3090 may answer, when it has this model)', pinned: true },
  embed:       { role: 'embed',   def: 'nomic-embed-text', what: 'Search vectors: never change', pinned: true },
});
const ROLE_PURPOSE = Object.freeze({ default: 'summarise', heavy: 'drafts', fast: 'classify', vision: 'vision', batch: 'batch', embed: 'embed' });
const LOCAL_PREFIX = 'local_model_';
const LOCAL_DEFAULT_KEY = 'local_model_default';
const LOCAL_CTX_KEY = 'local_model_num_ctx';
const LEGACY_KEYS = Object.freeze(Object.values(PURPOSES).map((p) => p.legacy).filter(Boolean));

// num_ctx each model is kept resident at. A request with a different num_ctx reloads the model, and one
// with none loads it at the model's own maximum (qwen4 advertises 1,048,576), so every request sends this.
// Settings row `local_model_num_ctx` (JSON {"model":n}) can add or change a line without a deploy.
const MODEL_CTX = Object.freeze({
  'qwen4:35b-a3b': 32768,
  'qwen3.6:35b-a3b': 32768,
  'qwen3.8:27b': 32768,
  'qwen3.5:4b': 65536,
  'nomic-embed-text': 2048,
  'llama3.1:8b': 8192,          // the small-box default of deploy/setup.sh (CPU, 8 GB+)
});
// Rough memory a machine needs to keep each model resident at that context (GB), for the installer.
const MODEL_MEMORY_GB = Object.freeze({ 'qwen4:35b-a3b': 36, 'qwen3.6:35b-a3b': 23, 'qwen3.8:27b': 20, 'qwen3.5:4b': 6, 'nomic-embed-text': 1 });

// b720: which model a new install gets, by the memory the MODEL can use (GPU memory on a graphics-card box,
// unified memory on a GB10 / Ascent-class box). Best first. deploy/setup.sh and the first-run wizard read this.
const TIERS = Object.freeze([
  { min_gb: 48, model: 'qwen4:35b-a3b', what: '48 GB or more for the model (Ascent / GB10 class, or two 24 GB cards): Qwen 4. Text, tools and pictures in one model.' },
  { min_gb: 22, model: 'qwen3.8:27b',   what: 'One 24 GB or 32 GB card (RTX 3090 / 5090): Qwen 3.8 27B. Qwen 4 35B does not fit.' },
  { min_gb: 0,  model: 'llama3.1:8b',   what: 'No graphics card, 8 GB+ of RAM (mini PC): a small model, short helpers only. Under 8 GB: no local model.' },
]);
const PREFERENCE = Object.freeze(['qwen4:35b-a3b', 'qwen3.8:27b', 'qwen3.6:35b-a3b', 'qwen3.5:4b', 'llama3.1:8b']);

const NUM_CTX_DEFAULTS = Object.freeze({ default: 32768, long: 32768 });
const NUM_CTX_MIN = 2048;
const NUM_CTX_MAX = 131072;

const ASCENT = 'http://127.0.0.1:11434';
const SETTINGS_KEY = 'ai_model_overrides';
const TTL_MS = 60 * 1000;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

let overrides = { models: {}, numCtx: {} };
let local = { purposes: {}, def: null, legacy: {}, ctx: {} };   // b720: the local_model_* rows
let loadedAt = 0;
let inflight = null;
let lastError = null;

function assertRole(role) {
  if (!ROLES.includes(role)) {
    throw new Error(`ai-models: unknown role "${role}" — use one of ${ROLES.join(', ')}`);
  }
}

function envModel(role) {
  const own = String(process.env[`WREN_AI_MODEL_${role.toUpperCase()}`] || '').trim();
  if (own) return own;
  const all = String(process.env.WREN_AI_MODEL || '').trim();
  return role !== 'embed' && all ? all : null;
}

function clampCtx(n) {
  const v = parseInt(n, 10);
  if (!Number.isFinite(v) || v <= 0) return null;
  return Math.min(NUM_CTX_MAX, Math.max(NUM_CTX_MIN, v));
}

function resolveModel(role) {
  return resolvePurpose(ROLE_PURPOSE[role]).model;
}

function okName(v) {
  const t = String(v == null ? '' : v).trim();
  return t && MODEL_NAME.test(t) ? t : null;
}

function assertPurpose(purpose) {
  if (!Object.prototype.hasOwnProperty.call(PURPOSES, purpose)) {
    throw new Error(`ai-models: unknown purpose "${purpose}" — use one of ${Object.keys(PURPOSES).join(', ')}`);
  }
}

/** b720: { model, from } for a purpose. See PRECEDENCE in the header. */
function resolvePurpose(purpose) {
  const p = PURPOSES[purpose];
  if (local.purposes[purpose]) return { model: local.purposes[purpose], from: `settings ${LOCAL_PREFIX}${purpose}` };
  if (!p.pinned && local.def) return { model: local.def, from: `settings ${LOCAL_DEFAULT_KEY}` };
  if (p.legacy && local.legacy[p.legacy]) return { model: local.legacy[p.legacy], from: `settings ${p.legacy}` };
  if (p.role && overrides.models[p.role]) return { model: overrides.models[p.role], from: `settings ${SETTINGS_KEY}` };
  const own = okName(process.env[`WREN_LOCAL_MODEL_${purpose.toUpperCase()}`]) || (p.env && okName(process.env[p.env]));
  if (own) return { model: own, from: 'env' };
  const roleEnv = p.role && envModel(p.role);
  if (roleEnv) return { model: roleEnv, from: 'env' };
  const all = !p.pinned && okName(process.env.WREN_LOCAL_MODEL_DEFAULT);
  if (all) return { model: all, from: 'env' };
  // A one-model install (deploy/setup.sh writes WREN_AI_MODEL): the fast lane is that model too.
  const one = purpose !== 'embed' && okName(process.env.WREN_AI_MODEL);
  if (one) return { model: one, from: 'env' };
  return { model: p.def, from: 'default' };
}

/** b720: the model name for a purpose. Synchronous; the settings rows refresh in the background. */
function modelFor(purpose = 'summarise') {
  assertPurpose(purpose);
  maybeRefresh();
  return resolvePurpose(purpose).model;
}

/** b720: the num_ctx a model is kept resident at. Takes a model name or a purpose. */
function ctxFor(modelOrPurpose) {
  maybeRefresh();
  let name = String(modelOrPurpose || '');
  if (Object.prototype.hasOwnProperty.call(PURPOSES, name)) name = resolvePurpose(name).model;
  const bare = name.replace(/:latest$/, '');
  return local.ctx[name] || local.ctx[bare] || MODEL_CTX[name] || MODEL_CTX[bare] || resolveCtx('default');
}

/** b720: Ollama `options` for a purpose, num_ctx filled in for whichever model answers it. */
function optionsFor(purpose, extra) {
  return Object.assign({}, extra || {}, { num_ctx: ctxFor(modelFor(purpose)) });
}

function resolveCtx(key) {
  const env = clampCtx(process.env[key === 'long' ? 'WREN_AI_NUM_CTX_LONG' : 'WREN_AI_NUM_CTX']);
  return overrides.numCtx[key] || env || NUM_CTX_DEFAULTS[key];
}

/** The model name for a role. Synchronous; the settings row is refreshed in the background. */
function model(role = 'default') {
  assertRole(role);
  maybeRefresh();
  return resolveModel(role);
}

/** num_ctx for 'default' or 'long' requests. */
function numCtx(size = 'default') {
  maybeRefresh();
  return resolveCtx(size === 'long' ? 'long' : 'default');
}

/**
 * Ollama `options` with num_ctx filled in. The resolver's num_ctx wins over one
 * in `extra` on purpose: a per-call size different from the resident one is a
 * model reload (see CONTEXT SIZE above).
 */
function options(extra, size) {
  return Object.assign({}, extra || {}, { num_ctx: numCtx(size) });
}

/** The interactive Ollama origin — the Ascent. Batch work goes through ollama-pick.js. */
function host() {
  return String(process.env.OLLAMA_HOST || process.env.OLLAMA_URL || ASCENT).replace(/\/+$/, '');
}

/** Ollama treats "name" and "name:latest" as the same model; /api/tags always prints the tag. */
function canonical(name) {
  const s = String(name || '').trim();
  return s && !s.includes(':') ? `${s}:latest` : s;
}

function parseOverrides(raw) {
  const out = { models: {}, numCtx: {} };
  if (raw == null || String(raw).trim() === '') return { value: out, error: null };
  let j;
  try { j = JSON.parse(raw); } catch (_) {
    return { value: out, error: `${SETTINGS_KEY} is not valid JSON — ignored` };
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) {
    return { value: out, error: `${SETTINGS_KEY} must be a JSON object — ignored` };
  }
  const ignored = [];
  for (const [k, v] of Object.entries(j)) {
    if (k === 'num_ctx') continue;
    if (ROLES.includes(k) && typeof v === 'string' && MODEL_NAME.test(v.trim())) out.models[k] = v.trim();
    else ignored.push(k);
  }
  if (j.num_ctx != null) {
    if (typeof j.num_ctx === 'object') {
      const d = clampCtx(j.num_ctx.default);
      const l = clampCtx(j.num_ctx.long);
      if (d) out.numCtx.default = d;
      if (l) out.numCtx.long = l;
    } else {
      const both = clampCtx(j.num_ctx);
      if (both) { out.numCtx.default = both; out.numCtx.long = both; }
    }
  }
  return { value: out, error: ignored.length ? `${SETTINGS_KEY}: ignored ${ignored.join(', ')}` : null };
}

function existingPool() {
  try { return require('../db/pool').peekPool(); } catch (_) { return null; }
}

/** Re-read the settings row now. `db` is any object with pg's query(); defaults to the existing pool. */
async function refresh(db) {
  const q = db || existingPool();
  if (!q) return describe();
  try {
    const { rows } = await q.query(
      `SELECT key, value FROM settings WHERE key = $1 OR key = ANY($2::text[]) OR left(key, ${LOCAL_PREFIX.length}) = '${LOCAL_PREFIX}'`,
      [SETTINGS_KEY, LEGACY_KEYS]);
    applyRows(rows);
  } catch (e) {
    lastError = `settings unreadable (${e.message}) — kept the previous overrides`;
    loadedAt = Date.now();
  }
  return describe();
}

/** b720: the model a machine with this much model memory (GB) should run. */
function recommendFor(memoryGb) {
  const gb = Number(memoryGb) || 0;
  return (TIERS.find((t) => gb >= t.min_gb) || TIERS[TIERS.length - 1]).model;
}

/** b720: the best model out of the names an Ollama box says it has (/api/tags), or null. */
function bestInstalled(names) {
  const have = new Set((names || []).map((n) => canonical(n)));
  return PREFERENCE.find((m) => have.has(canonical(m))) || null;
}

/** b720: take [{key,value}] settings rows (from the pool or from psql) and make them the current answer. */
function applyRows(rows) {
  const row = (rows || []).find((r) => r.key === SETTINGS_KEY);
  const parsed = parseOverrides(row ? row.value : null);
  if (parsed.error && parsed.error !== lastError) console.warn(`[ai-models] ${parsed.error}`);
  overrides = parsed.value;
  lastError = parsed.error;
  const next = { purposes: {}, def: null, legacy: {}, ctx: {} };
  for (const r of rows || []) {
    const key = String(r.key || '');
    if (key === LOCAL_CTX_KEY) {
      try {
        const j = JSON.parse(r.value);
        for (const [m, n] of Object.entries(j && typeof j === 'object' && !Array.isArray(j) ? j : {})) {
          const c = clampCtx(n);
          if (okName(m) && c) next.ctx[m.trim()] = c;
        }
      } catch (_) { lastError = `${LOCAL_CTX_KEY} is not valid JSON — ignored`; }
      continue;
    }
    const name = okName(r.value);
    if (!name) continue;
    if (key === LOCAL_DEFAULT_KEY) next.def = name;
    else if (key.startsWith(LOCAL_PREFIX) && Object.prototype.hasOwnProperty.call(PURPOSES, key.slice(LOCAL_PREFIX.length))) next.purposes[key.slice(LOCAL_PREFIX.length)] = name;
    else if (LEGACY_KEYS.includes(key)) next.legacy[key] = name;
  }
  local = next;
  loadedAt = Date.now();
}

/**
 * b720: for scripts on the host with no pool. Reads the same rows once through
 * `docker exec wren-postgres psql`. Never throws: no docker, no container or no
 * table simply leaves the env/default answer. Returns true when rows were read.
 */
let psqlTried = false;
function loadFromPsql(opts = {}) {
  psqlTried = true;
  const db = String(opts.db || process.env.WREN_SETTINGS_DB || 'wren');
  const schema = String(opts.schema || process.env.WREN_SETTINGS_SCHEMA || 'ladn');
  const container = String(opts.container || process.env.WREN_SETTINGS_CONTAINER || 'wren-postgres');
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(db) || !/^[a-z_][a-z0-9_]{0,62}$/.test(schema) || !/^[A-Za-z0-9_.-]{1,64}$/.test(container)) return false;
  const keys = [SETTINGS_KEY, ...LEGACY_KEYS].map((k) => `'${k}'`).join(',');
  const sql = `SELECT key || E'\\t' || replace(replace(coalesce(value,''), E'\\n', ' '), E'\\t', ' ') FROM ${schema}.settings ` +
    `WHERE key IN (${keys}) OR left(key, ${LOCAL_PREFIX.length}) = '${LOCAL_PREFIX}'`;
  try {
    const out = require('child_process').execFileSync('docker',
      ['exec', container, 'psql', '-U', 'wren', '-d', db, '-X', '-q', '-tA', '-c', sql],
      { timeout: 8000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const rows = out.split('\n').filter((l) => l.includes('\t')).map((l) => {
      const i = l.indexOf('\t');
      return { key: l.slice(0, i), value: l.slice(i + 1) };
    });
    applyRows(rows);
    return true;
  } catch (_) {
    return false;
  }
}

/** b720: modelFor() for a script: the pool's rows if there is a pool, else one psql read, else env/default. */
function scriptModel(purpose = 'summarise') {
  assertPurpose(purpose);
  if (!loadedAt && !psqlTried && !existingPool()) loadFromPsql();
  return modelFor(purpose);
}

/** refresh() unless the last read is still fresh. For scripts and async paths that want the row applied. */
async function ready(db) {
  if (db || !loadedAt || Date.now() - loadedAt >= TTL_MS) return refresh(db);
  return describe();
}

function maybeRefresh() {
  if (inflight || (loadedAt && Date.now() - loadedAt < TTL_MS)) return;
  const pool = existingPool();
  if (!pool) return;
  inflight = refresh(pool).catch(() => {}).finally(() => { inflight = null; });
}

/** What every role resolves to right now and why — for logs, NOTES and support. */
function describe() {
  const roles = {};
  for (const r of ROLES) {
    const got = resolvePurpose(ROLE_PURPOSE[r]);
    roles[r] = { model: got.model, from: got.from.startsWith('settings') ? 'settings' : got.from, purpose: ROLE_PURPOSE[r] };
  }
  const purposes = {};
  for (const p of Object.keys(PURPOSES)) {
    const got = resolvePurpose(p);
    purposes[p] = { model: got.model, from: got.from, num_ctx: MODEL_CTX[got.model] || local.ctx[got.model] || resolveCtx('default'), pinned: !!PURPOSES[p].pinned, what: PURPOSES[p].what };
  }
  return {
    roles,
    purposes,
    local_model_default: local.def,
    num_ctx: { default: resolveCtx('default'), long: resolveCtx('long') },
    host: host(),
    batch_host: process.env.OLLAMA_HOST_BATCH || null,
    settings_key: SETTINGS_KEY,
    loaded_at: loadedAt ? new Date(loadedAt).toISOString() : null,
    error: lastError,
  };
}

module.exports = {
  ROLES, DEFAULTS, NUM_CTX_DEFAULTS, SETTINGS_KEY,
  model, numCtx, options, host, canonical,
  refresh, ready, describe, parseOverrides,
  // b720
  PURPOSES, ROLE_PURPOSE, MODEL_CTX, MODEL_MEMORY_GB, LOCAL_DEFAULT_KEY, LOCAL_PREFIX, LEGACY_KEYS,
  modelFor, ctxFor, optionsFor, scriptModel, loadFromPsql, applyRows,
  TIERS, PREFERENCE, recommendFor, bestInstalled,
};

if (require.main === module) {
  const [arg, extra] = process.argv.slice(2);
  if (arg === '--num-ctx') console.log(numCtx(extra || 'default'));
  else if (arg === '--purpose') console.log(scriptModel(extra || 'summarise'));
  else if (arg === '--recommend') console.log(recommendFor(extra));
  else if (arg === '--ctx-for') { loadFromPsql(); console.log(ctxFor(extra || 'summarise')); }
  else if (arg === '--describe') { loadFromPsql(); console.log(JSON.stringify(describe(), null, 2)); }
  else console.log(model(arg || 'default'));
}
