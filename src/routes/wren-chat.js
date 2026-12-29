'use strict';
/**
 * wren-chat.js — b348 (2026-09-21). "Wren Chat": a chat that knows Wren, on Gemini, grounded on
 * Wren's own documentation, schema and COUNTS — never on a child's, a parent's or a record's
 * content. Roost only, manager-level, audited.
 *
 *   GET    /api/wren-chat/status            readiness, key source (never the key), terms state, spend, docs, metrics
 *   GET    /api/wren-chat/catalogue         the allow-listed metrics
 *   POST   /api/wren-chat/ask               one turn  {message, history[], session_id, voice}
 *   POST   /api/wren-chat/preview           the same, stopping before the network: returns the exact bytes that WOULD be sent
 *   POST   /api/wren-chat/query             run a metric by hand, or watch the query layer refuse a row-level ask
 *   POST   /api/wren-chat/transcribe        audio → local whisper → text. Stores nothing.
 *   GET    /api/wren-chat/calls             the outbound-call log (no payload text)
 *   GET    /api/wren-chat/calls/:id         one call, with the exact post-redaction payload
 *   PUT    /api/wren-chat/settings          model, ceilings, prices
 *   PUT    /api/wren-chat/settings/key      the Gemini key (write-only, stored encrypted)
 *   DELETE /api/wren-chat/settings/key
 *   PUT    /api/wren-chat/settings/attestation   "this key is on Google's Paid tier" (named, timed, tied to the key)
 *   GET    /api/wren-chat/models            Flash models the key can use (sends the key only)
 *
 * The rules are not here. They are in src/lib/wren-chat/ (policy, redact, sql-guard, query-layer,
 * spend, model); this file authenticates, rate-limits and translates. The question travels in a
 * POST body only — the automatic request audit (b164) records method/path/status, never a body,
 * so a raw question is not written to audit_log.
 */

const express = require('express');
const multer = require('multer');
const { getPool } = require('../db/pool');
const { requireRole } = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const { getRoostAllowlist } = require('../lib/roost-allowlist');
const chat = require('../lib/wren-chat/chat');
const settings = require('../lib/wren-chat/settings');
const spend = require('../lib/wren-chat/spend');
const adapters = require('../lib/wren-chat/adapters');
const queryLayer = require('../lib/wren-chat/query-layer');
const { getLexicon } = require('../lib/wren-chat/redact');
const { CURRENCY_NOTE } = require('../lib/wren-chat/policy');
const { hasCapability } = require('../lib/capabilities');   // b554
const { sendTelegramNow } = require('../lib/notifications');        // b554 — the office manager's requests ping the owner
const { verifyUpload } = require('../lib/upload-guard'); // b580
const { isLocalOnly } = require('../lib/local-only');   // b597 — "local models only" switch

const router = express.Router();
const WHISPER_URL = process.env.WHISPER_URL || 'http://wren-whisper:9876';
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

const TERMS_URL = 'https://ai.google.dev/gemini-api/terms';

// ── who may use it: Roost (admin portal), a manager, and on the Roost allowlist ─────────────────
// Unlike isRoostAllowed() this FAILS CLOSED: an unset allowlist means the owner (staff id 1) only.
// The chat spends money and holds the API key, so "everybody" is never the default.
async function mayUse(req) {
  const u = req.user;
  if (!u || req._portal !== 'admin') return false;
  if (process.env.WREN_EDITION && process.env.WREN_EDITION !== 'ladn') return false;
  const id = Number(u.id);
  if (id === 1) return true;
  const { ids, configured } = await getRoostAllowlist();
  return configured === true && Array.isArray(ids) && ids.includes(id);
}

router.use(requireRole('manager'));
router.use(async (req, res, next) => {
  try {
    if (await mayUse(req)) return next();
    return res.status(403).json({ error: 'not_allowed', message: 'Wren Chat is limited to Roost-authorised managers.' });
  } catch (e) {
    console.error('[wren-chat] gate failed:', e.message);
    return res.status(500).json({ error: 'gate_failed' });
  }
});

// A cost and abuse brake independent of the money ceiling: 20 questions a minute per person.
const buckets = new Map();
function withinRate(staffId, limit = 20) {
  const now = Date.now();
  const b = buckets.get(staffId) || { n: 0, reset: now + 60000 };
  if (now > b.reset) { b.n = 0; b.reset = now + 60000; }
  b.n++; buckets.set(staffId, b);
  return b.n <= limit;
}

const who = async (req) => ({
  staffId: Number(req.user.id), name: String(req.user.name || req.user.first_name || '').slice(0, 80),
  // b597 — a capability row granting wren-chat.claude never overrides local-only: this
  // edition does not have a Claude adapter registered at all while it is on.
  canUseClaude: !isLocalOnly() && await hasCapability(req.user, 'wren-chat.claude'),
  // b674 — money and funding answers (src/lib/finance-ai): the owner and settings.finance_ai_staff_ids only.
  // chat.js offers them only when the model is on site.
  canMoney: await require('../lib/finance-ai').mayUse(getPool(), req.user.id).catch(() => false),
});
const audit = (req, action, meta) => recordAudit({ req, action, entity_type: 'wren_chat', entity_id: null, meta });
const statusCodeFor = (r) => ({ ok: 200, refused: 200, not_configured: 200, blocked: 200, capped: 200, error: 502, bad_request: 400 }[r.status] || 200);

// b597 — the shared refusal for every cloud-only settings route (a key, or the Gemini
// terms attestation) while local-only is on. 403, not 404: the route exists, it is
// deliberately refusing, same shape as capabilities.js's capability_forbidden.
function refuseIfLocalOnly(res) {
  if (!isLocalOnly()) return false;
  res.status(403).json({ error: 'local_only', message: 'This edition uses the nursery\'s own AI models only — there is no cloud key to set here.' });
  return true;
}

// ── status ─────────────────────────────────────────────────────────────────────────────────────
router.get('/status', async (req, res) => {
  const db = getPool();
  try {
    const cfg = await settings.load(db);
    const localOnly = isLocalOnly();
    // b597 — no silent fallback to Gemini: a provider with no registered adapter (should
    // not happen once local-only has run its key-clearing migration, but a stray DB row
    // is possible) is a clear "not ready", not a quiet substitution.
    const adapter = adapters.get(cfg.provider);
    if (!adapter) {
      return res.json({
        migrated: true, provider: cfg.provider, ready: false, local_only: localOnly,
        not_ready: { code: 'provider_unavailable', message: 'The configured provider ("' + cfg.provider + '") is not available on this edition. Pick one in Settings.' },
        adapters: Object.values(adapters.ADAPTERS).map((a) => ({ name: a.name, label: a.label, trust: a.trust, endpoint_class: a.endpointClass })),
        capabilities: { claude: false }, owner: Number(req.user.id) === 1,
        settings: { monthly_ceiling_usd: cfg.monthly_ceiling_usd, session_cap_usd: cfg.session_cap_usd, max_output_tokens: cfg.max_output_tokens,
                    price_in_per_mtok: cfg.price_in_per_mtok, price_out_per_mtok: cfg.price_out_per_mtok,
                    clare_requests_skip_approval: cfg.clare_requests_skip_approval },
        spend: null, currency_note: CURRENCY_NOTE, docs: { chunks: 0, sources: 0 }, claude_docs: { chunks: 0, sources: 0 }, lexicon: null,
        metrics: { total: 0, enabled: 0, disabled: [] }, voice: { whisper: false },
      });
    }
    const keyInfo = await settings.resolveKey(db);
    const att = settings.attestationState(cfg, keyInfo);
    const av = await adapter.available(db, cfg);
    const sessionId = chat.SESSION_RE.test(String(req.query.session_id || '')) ? String(req.query.session_id) : '';
    const canUseClaude = !localOnly && await hasCapability(req.user, 'wren-chat.claude');   // b554, b597

    let docs = { chunks: 0, sources: 0 };
    try { const r = await db.query('SELECT count(*)::int AS chunks, count(DISTINCT source)::int AS sources FROM wren_chat_doc_chunks'); docs = r.rows[0]; } catch (_) { docs.error = 'table_missing'; }
    let claudeDocs = { chunks: 0, sources: 0 };
    try { const r = await db.query('SELECT count(*)::int AS chunks, count(DISTINCT source)::int AS sources FROM wren_chat_claude_doc_chunks'); claudeDocs = r.rows[0]; } catch (_) { claudeDocs.error = 'table_missing'; }
    let migrated = true;
    try { await db.query('SELECT 1 FROM wren_chat_calls LIMIT 1'); } catch (_) { migrated = false; }

    let lexicon = null;
    try { const l = await getLexicon(db); lexicon = { ok: true, tokens: l.stats.tokens, children: l.stats.child, parents: l.stats.parent, staff: l.stats.staff, addresses: l.stats.address, loaded_at: l.stats.loadedAt }; }
    catch (e) { lexicon = { ok: false, code: e.code || 'error' }; }

    const reg = queryLayer.registryStatus();
    let whisper = false;
    try { whisper = (await fetch(WHISPER_URL + '/health', { signal: AbortSignal.timeout(2500) })).ok; } catch (_) { /* down */ }

    const att0 = cfg.terms_attestation;
    res.json({
      migrated,
      provider: cfg.provider,
      ready: av.ok && lexicon.ok && migrated,
      not_ready: av.ok ? (lexicon.ok ? (migrated ? null : { code: 'not_migrated', message: 'The Wren Chat tables have not been created on this database yet.' }) : { code: lexicon.code, message: 'The redaction gate cannot load, so nothing can be sent.' }) : { code: av.code, message: av.message },
      local_only: localOnly,   // b597 — "local models only": the UI hides provider/key/attestation controls on this
      adapters: Object.values(adapters.ADAPTERS).map((a) => ({ name: a.name, label: a.label, trust: a.trust, endpoint_class: a.endpointClass })),
      // b597 — gemini/claude are null, not crashed-on, when their adapter is not registered
      // (local-only, or in principle any future edition that drops one of these).
      gemini: adapters.ADAPTERS.gemini ? {
        key_configured: !!keyInfo.key, key_source: keyInfo.source, model: cfg.gemini_model, endpoint: adapters.ADAPTERS.gemini.endpointHost(),
        endpoint_class: adapters.ADAPTERS.gemini.endpointClass,
        terms: { state: att, attested_by: att0 && att0.confirmed_by_name, attested_at: att0 && att0.confirmed_at, url: TERMS_URL },
      } : null,
      // b554 — Claude has no tiered free/paid ambiguity like Gemini's, so there is no attestation
      // state here: available() only ever needs a key (settings.resolveClaudeKey — DB-only, see
      // adapters.js). capabilities.claude says whether THIS person may pick Claude for a turn at all.
      claude: (!!canUseClaude && adapters.ADAPTERS.claude) ? {
        key_configured: !!(await settings.resolveClaudeKey(db)).key, model: cfg.claude_model, models: settings.CLAUDE_MODELS,
        endpoint: adapters.ADAPTERS.claude.endpointHost(), endpoint_class: adapters.ADAPTERS.claude.endpointClass,
      } : null,
      capabilities: { claude: !!canUseClaude,
        // b674 — true only for the owner / finance_ai_staff_ids AND an on-site model: the page then shows the money questions
        money: adapter.trust === 'onsite' && await require('../lib/finance-ai').mayUse(db, req.user.id).catch(() => false) },
      owner: Number(req.user.id) === 1,   // b554 — the owner specifically: sees every change request and may approve/reject
      settings: { monthly_ceiling_usd: cfg.monthly_ceiling_usd, session_cap_usd: cfg.session_cap_usd, max_output_tokens: cfg.max_output_tokens,
                  price_in_per_mtok: cfg.price_in_per_mtok, price_out_per_mtok: cfg.price_out_per_mtok,
                  clare_requests_skip_approval: cfg.clare_requests_skip_approval },
      spend: await spend.summary(db, cfg, sessionId, adapter.modelName(cfg)), currency_note: CURRENCY_NOTE,
      docs, claude_docs: claudeDocs, lexicon,
      metrics: { total: reg.length, enabled: reg.filter((m) => m.ok).length, disabled: reg.filter((m) => !m.ok).map((m) => ({ id: m.id, code: m.code })) },
      voice: { whisper },
    });
  } catch (e) {
    console.error('[wren-chat] status:', e.message);
    res.status(500).json({ error: 'status_failed' });
  }
});

router.get('/catalogue', (req, res) => res.json({ metrics: queryLayer.catalogue() }));

// ── a turn ─────────────────────────────────────────────────────────────────────────────────────
router.post('/ask', async (req, res) => {
  if (!withinRate(Number(req.user.id))) return res.status(429).json({ status: 'error', reason: 'rate_limited', message: 'Slow down a little — too many questions this minute.' });
  try {
    const r = await chat.handleTurn(getPool(), req.body, await who(req));
    audit(req, 'create', { turn_id: r.turn_id, status: r.status, reason: r.reason || null, provider: r.provider, model: r.model,
      tools: (r.tools || []).map((t) => t.name), redacted: (r.trace || []).reduce((n, t) => n + (t.redacted_total || 0), 0),
      cost_usd: r.usage ? r.usage.cost_usd : 0 });
    res.status(statusCodeFor(r)).json(r);
  } catch (e) {
    console.error('[wren-chat] ask:', e.message);
    res.status(500).json({ status: 'error', reason: 'internal', message: 'Something went wrong on our side. Nothing was sent.' });
  }
});

router.post('/preview', async (req, res) => {
  try {
    const r = await chat.handleTurn(getPool(), req.body, await who(req), { dryRun: true });
    res.status(r.status === 'bad_request' ? 400 : 200).json(r);
  } catch (e) {
    console.error('[wren-chat] preview:', e.message);
    res.status(500).json({ status: 'error', reason: 'internal', message: 'Could not build the preview.' });
  }
});

// ── the query layer, directly ──────────────────────────────────────────────────────────────────
router.post('/query', async (req, res) => {
  const db = getPool();
  let lexicon;
  try { lexicon = await getLexicon(db); } catch (e) { return res.status(503).json({ ok: false, refused: e.code || 'lexicon_unavailable', message: 'The redaction lexicon is unavailable, so no result is released.' }); }
  const r = await queryLayer.request(db, req.body, { lexicon });
  audit(req, 'view', { metric: req.body && req.body.metric ? String(req.body.metric).slice(0, 60) : null, ok: !!r.ok, refused: r.refused || null, raw_sql_attempt: !!(req.body && req.body.sql != null) });
  if (r.ok) return res.json({ ok: true, metric: r.metric, title: r.title, as_of: r.as_of, columns: r.columns.map((c) => c.name), rows: r.rows, withheld: r.withheld, min_cell: r.min_cell });
  const code = { unknown_param: 400, bad_param: 400, param_out_of_range: 400, bad_request: 400, not_allowlisted: 404, query_failed: 502 }[r.refused] || 403;
  res.status(code).json(r);
});

// ── voice: local whisper, nothing stored ───────────────────────────────────────────────────────
// The existing /api/transcribe writes every transcript to ladn.transcriptions. This does not: the
// text goes back to the browser and nowhere else, so a spoken name is not kept anywhere new.
router.post('/transcribe', upload.single('audio'), verifyUpload('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio' });
  if (!withinRate(Number(req.user.id) + ':stt', 40)) return res.status(429).json({ error: 'Too many recordings this minute' });
  try {
    const fd = new FormData();
    const type = req.file.mimetype || 'audio/wav';
    fd.append('file', new Blob([req.file.buffer], { type }), type.includes('wav') ? 'speech.wav' : type.includes('ogg') ? 'speech.ogg' : 'speech.webm');
    const w = await fetch(WHISPER_URL + '/transcribe', { method: 'POST', body: fd, signal: AbortSignal.timeout(60000) });
    if (!w.ok) return res.status(502).json({ error: 'Speech-to-text failed' });
    const data = await w.json();
    res.json({ text: String(data.text || '').trim(), duration: data.duration || null, engine: 'whisper (on-site)' });
  } catch (e) {
    console.error('[wren-chat] transcribe:', e.message);
    res.status(502).json({ error: 'Speech-to-text is unavailable' });
  }
});

// ── the call log ───────────────────────────────────────────────────────────────────────────────
router.get('/calls', async (req, res) => {
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 30));
  try {
    const { rows } = await getPool().query(
      `SELECT id, created_at, session_id, provider, model, endpoint, endpoint_class, status, reason, data_classes, redactions, tool_calls,
              sent_bytes, sent_sha256, prompt_tokens, output_tokens, thought_tokens, cost_usd::float AS cost_usd, latency_ms
         FROM wren_chat_calls ORDER BY id DESC LIMIT $1`, [limit]);
    res.json({ calls: rows });
  } catch (e) { res.status(500).json({ error: 'calls_failed' }); }
});
router.get('/calls/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'bad id' });
  try {
    const { rows } = await getPool().query('SELECT * FROM wren_chat_calls WHERE id = $1', [id]);
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    audit(req, 'view', { call_id: id });
    res.json({ call: rows[0] });
  } catch (e) { res.status(500).json({ error: 'call_failed' }); }
});

// ── settings ───────────────────────────────────────────────────────────────────────────────────
router.put('/settings', async (req, res) => {
  const v = settings.validate(req.body || {});
  if (!v.ok) return res.status(400).json({ error: v.error });
  const cfg = await settings.load(getPool());
  const next = Object.assign({}, cfg, v.values);
  if (next.session_cap_usd > next.monthly_ceiling_usd) return res.status(400).json({ error: 'The session cap cannot be more than the monthly ceiling.' });
  try {
    for (const [k, val] of Object.entries(v.values)) await settings.put(getPool(), k, val, Number(req.user.id));
    audit(req, 'update', { changed: Object.keys(v.values), values: v.values });
    res.json({ ok: true, changed: Object.keys(v.values) });
  } catch (e) { console.error('[wren-chat] settings:', e.message); res.status(500).json({ error: 'save_failed' }); }
});

router.put('/settings/key', async (req, res) => {
  if (refuseIfLocalOnly(res)) return;
  try {
    await settings.setKey(getPool(), req.body && req.body.key, Number(req.user.id));
    audit(req, 'update', { changed: ['gemini_api_key'], value: 'not recorded' });       // the value is never logged
    res.json({ ok: true, note: 'Stored encrypted. The Paid-tier confirmation must be made again for a new key.' });
  } catch (e) { res.status(400).json({ error: e.message === 'That does not look like an API key.' ? e.message : 'Could not store the key.' }); }
});
router.delete('/settings/key', async (req, res) => {
  if (refuseIfLocalOnly(res)) return;
  await settings.clearKey(getPool());
  audit(req, 'delete', { changed: ['gemini_api_key'] });
  res.json({ ok: true, note: 'The stored key is removed. A key in the ops env file, if there is one, still applies.' });
});

// b554 — the Claude key, gated to wren-chat.claude: only someone who may use Claude here may set
// what key it uses. settings.setClaudeKey/clearClaudeKey are DB-only (no env/ops-file tier) by design.
router.put('/settings/claude-key', async (req, res) => {
  if (refuseIfLocalOnly(res)) return;
  if (!(await hasCapability(req.user, 'wren-chat.claude'))) return res.status(403).json({ error: 'capability_forbidden', capability: 'wren-chat.claude' });
  try {
    await settings.setClaudeKey(getPool(), req.body && req.body.key, Number(req.user.id));
    audit(req, 'update', { changed: ['claude_api_key'], value: 'not recorded' });
    res.json({ ok: true, note: 'Stored encrypted.' });
  } catch (e) { res.status(400).json({ error: e.message === 'That does not look like an API key.' ? e.message : 'Could not store the key.' }); }
});
router.delete('/settings/claude-key', async (req, res) => {
  if (refuseIfLocalOnly(res)) return;
  if (!(await hasCapability(req.user, 'wren-chat.claude'))) return res.status(403).json({ error: 'capability_forbidden', capability: 'wren-chat.claude' });
  await settings.clearClaudeKey(getPool());
  audit(req, 'delete', { changed: ['claude_api_key'] });
  res.json({ ok: true, note: 'The stored key is removed.' });
});

router.put('/settings/attestation', async (req, res) => {
  if (refuseIfLocalOnly(res)) return;
  try {
    const db = getPool();
    const keyInfo = await settings.resolveKey(db);
    const staffName = String(req.user.name || req.user.first_name || '').slice(0, 80);
    const a = await settings.attest(db, { confirmed: req.body && req.body.confirmed === true, staffId: Number(req.user.id), staffName }, keyInfo);
    audit(req, 'update', { changed: ['terms_attestation'], confirmed: !!a, key_source: keyInfo.source });
    res.json({ ok: true, attested: !!a });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.get('/models', async (req, res) => {
  if (refuseIfLocalOnly(res)) return;
  const keyInfo = await settings.resolveKey(getPool());
  if (!keyInfo.key) return res.status(409).json({ error: 'not_configured', message: 'There is no API key to check.' });
  try {
    const r = await adapters.listGeminiModels(keyInfo);
    if (!r.ok) return res.status(502).json({ error: 'google_rejected', message: 'Google did not accept the key (' + r.error + ').' });
    res.json({ models: r.models });
  } catch (e) { res.status(502).json({ error: 'unreachable', message: 'Could not reach Google.' }); }
});

const REQUEST_STATUSES = ['draft', 'awaiting_approval', 'approved', 'queued', 'built', 'deployed', 'rejected'];

router.post('/requests', async (req, res) => {
  const title = String((req.body && req.body.title) || '').trim().slice(0, 200);
  const summary = String((req.body && req.body.summary) || '').trim().slice(0, 2000);
  const briefMd = String((req.body && req.body.brief_md) || '').trim().slice(0, 8000);
  if (!title || !summary || !briefMd) return res.status(400).json({ error: 'title, summary and brief_md are all required.' });
  const db = getPool();
  const staffId = Number(req.user.id);
  const isToby = staffId === 1;   // deliberately id-based, not isOwnerRole(): the office manager holds staff.role
  let cfg;
  try { cfg = await settings.load(db); } catch (_) { cfg = settings.DEFAULTS; }
  const status = isToby ? 'approved' : (cfg.clare_requests_skip_approval ? 'approved' : 'awaiting_approval');
  try {
    const { rows } = await db.query(
      `INSERT INTO change_requests (requested_by, requested_by_name, title, summary, brief_md, status)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, requested_by, title, summary, status, created_at`,
      [staffId, who_name(req), title, summary, briefMd, status]);
    audit(req, 'create', { entity: 'change_request', request_id: rows[0].id, status });
    if (status === 'awaiting_approval') {
      sendTelegramNow({ text: `🧩 Wren Chat: a change request is waiting for your approval — "${title}"`, parse_mode: null })
        .catch((e) => console.error('[wren-chat] requests telegram ping failed:', e.message));
    }
    res.status(201).json({ ok: true, request: rows[0] });
  } catch (e) { console.error('[wren-chat] requests create:', e.message); res.status(500).json({ error: 'create_failed' }); }
});

router.get('/requests', async (req, res) => {
  const isToby = Number(req.user.id) === 1;   // see the note on POST /requests above
  try {
    const { rows } = await getPool().query(
      isToby
        ? `SELECT * FROM change_requests ORDER BY id DESC LIMIT 200`
        : `SELECT * FROM change_requests WHERE requested_by = $1 ORDER BY id DESC LIMIT 200`,
      isToby ? [] : [Number(req.user.id)]);
    res.json({ requests: rows });
  } catch (e) { console.error('[wren-chat] requests list:', e.message); res.status(500).json({ error: 'list_failed' }); }
});

router.put('/requests/:id', async (req, res) => {
  if (Number(req.user.id) !== 1) return res.status(403).json({ error: 'owner_only', message: 'Only the owner approves or rejects a change request.' });
  const id = parseInt(req.params.id, 10);
  const status = String((req.body && req.body.status) || '');
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'bad id' });
  if (!['approved', 'rejected'].includes(status) || !REQUEST_STATUSES.includes(status)) return res.status(400).json({ error: 'status must be approved or rejected' });
  try {
    const { rows } = await getPool().query(
      `UPDATE change_requests SET status = $2, decided_by = $3, decided_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'awaiting_approval' RETURNING id, status`,
      [id, status, Number(req.user.id)]);
    if (!rows.length) return res.status(409).json({ error: 'not_awaiting_approval', message: 'That request is not waiting for a decision.' });
    audit(req, 'update', { entity: 'change_request', request_id: id, status });
    res.json({ ok: true, request: rows[0] });
  } catch (e) { console.error('[wren-chat] requests decide:', e.message); res.status(500).json({ error: 'decide_failed' }); }
});
function who_name(req) { return String(req.user.name || req.user.first_name || '').slice(0, 80); }

module.exports = router;
