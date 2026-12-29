'use strict';

const aiModels = require('./ai-models');   // b720
const ASCENT_DEFAULT = 'http://127.0.0.1:11434';
const GPUBOX_DEFAULT = 'http://127.0.0.1:11434';
const BIG_GB = 45;

function hostBase(u) { try { const x = new URL(u); return `${x.protocol}//${x.hostname}`; } catch { return null; } }

function hosts() {
  const ascent = (process.env.OLLAMA_HOST || ASCENT_DEFAULT).replace(/\/+$/, '');
  const gpubox = (process.env.OLLAMA_HOST_BATCH || GPUBOX_DEFAULT).replace(/\/+$/, '');
  const aBase = hostBase(ascent);
  const zBase = hostBase(gpubox);
  return [
    { id: 'ascent', label: 'ASUS Ascent (GB10)', url: ascent, side: 'Work Ollama (:11434)', where: "the owner's house",
      memory_gb: 121, memory_kind: 'unified: CPU and GPU share it', testable: true, quiet_hours: false,
      shares_with: 'ascent-home',
      note: 'The main box. Work and home Ollamas share this memory and one model store.' },
    { id: 'ascent-home', label: 'Ascent: home Ollama', url: `${aBase}:11435`, side: 'Home Ollama (:11435), read-only here', where: "the owner's house",
      memory_gb: null, memory_kind: 'same memory as the Ascent', testable: false, read_only: true, shares_with: 'ascent',
      note: 'Home side (home Hermes, the coach). Shown so you can see what is using the shared memory. Never tested from work.' },
    { id: '3090', label: 'AI workstation + RTX 3090', url: gpubox, side: 'Work Ollama (:11434)', where: 'The nursery',
      memory_gb: 24, memory_kind: 'GPU memory (the PC has 15.5 GB RAM)', testable: true, quiet_hours: true,
      note: 'Night-time batch jobs, the Dograh test agent, illustrations (ComfyUI) and camera AI (Frigate). One big model at a time.' },
  ].map(h => ({ ...h, speech: speechFor(h.id, aBase, zBase) }));
}

// Voice parts (speech to text, text to speech). Probed for health; tested by the voice round trip.
function speechFor(id, aBase, zBase) {
  if (id === 'ascent') return [
    { id: 'kokoro', kind: 'tts', label: 'Kokoro text-to-speech (Dograh stack, CPU build)', review: 'Runs the CPU build (kokoro-fastapi-cpu): about 2.8 s before the first sound of a short line. A GPU build would be roughly ten times quicker.', url: `${aBase}:8880`, health: '/health' },
    { id: 'dograh-whisper', kind: 'stt', label: 'faster-whisper small (Dograh stack, CPU build)', review: 'Runs the CPU build: about 2.6 s to transcribe a 2-second line. Too slow for a natural conversation.', url: `${aBase}:10300`, health: '/health', model: 'Systran/faster-whisper-small' },
  ];
  if (id === '3090') return [
    { id: 'kokoro-gpu', kind: 'tts', label: 'Kokoro text-to-speech (3090 GPU)', url: `${zBase}:8880`, health: '/health' },
    { id: 'gpubox-whisper', kind: 'stt', label: 'faster-whisper large-v3 turbo (3090 GPU)', url: `${zBase}:9876`, health: '/health', model: 'deepdml/faster-whisper-large-v3-turbo-ct2' },
  ];
  return [];
}

const CATALOG = {
  'qwen3.8:27b': {
    what: 'Qwen 3.8, 27B dense. Reads photos too.', side: 'work', keep: 'ascent', num_ctx: 32768,
    used_by: ['Wren: every AI feature (Ask Wren, drafts, summaries, reports, photo reading, invoice triage)',
      'Nightly bug triage (anonymises reports before any cloud step)', 'Nightly history import, 04:35–07:00'],
    hosts: { '3090': { used_by: ['Wren batch jobs at night (the only role the 3090 answers)', 'Dograh test agent (via its router)'], keep: false } },
  },
  'qwen4:35b-a3b': {
    what: 'Qwen 4, 35B mixture-of-experts (3B active). Reads photos too. Pulled 8 Dec 2026 (b720).', side: 'work', keep: 'ascent', num_ctx: 32768,
    used_by: ['Wren, wherever the setting local_model_default names it (b720). On the test copy: every AI feature except sorting, night jobs and the 4B fast lane',
      'hermes-work (Telegram @tobys_hermes_work_bot)', 'Sentinel crash diagnosis', 'OpenWebUI (work)', 'opencode local builds'],
    note: 'It advertises a 1,048,576-token context: every request must send num_ctx (32768) or it reloads far larger.',
    hosts: { '3090': { used_by: [], keep: false, review: 'Does not fit the 3090 (24 GB).' } },
  },
  'qwen3.6:35b-a3b': {
    what: 'Qwen 3.6, 35B mixture-of-experts (3B active), so fast for its size.', side: 'work', keep: 'ascent', num_ctx: 32768,
    used_by: ['James on the phone (Wren Voice, b682): the b720 bench kept him here, Qwen 4 got 84 of 87 turns right against 87 of 87',
      'hermes-nath and hermes-jerome', 'wren-agent heavy jobs', 'Live Wren money assistant, task helper and signals wording until local_model_default is set there'],
    review: 'b720 (8 Dec 2026): hermes-work, Sentinel, OpenWebUI and opencode moved to qwen4:35b-a3b. Keep until James and the others above have moved; it is also the way back.',
    hosts: { '3090': { used_by: [], keep: false, review: 'Older May build. 23.9 GB fills the 3090 with no room for context, so it cannot run usefully here. Candidate to remove.' } },
  },
  'qwen3.6:35b-a3b-home': { what: 'Home copy of qwen3.6:35b-a3b.', side: 'home', keep: 'home', used_by: ['Home Hermes and the coach (home side)'], note: 'Work never calls -home tags.' },
  'qwen3.5:4b': {
    what: 'Qwen 3.5, 4B. Small and quick.', side: 'both', keep: 'ascent', num_ctx: 65536,
    used_by: ['Hermes fast lane (every agent)', 'wren-agent light jobs', 'ClassMind', 'Home fast lane'],
    hosts: { '3090': { used_by: ['Spare (work keeps it here as a fallback)'], keep: false } },
  },
  'nomic-embed-text': {
    what: 'Embedding model (turns text into 768 numbers for search).', side: 'both', keep: 'ascent', embed: true,
    used_by: ['Every search and RAG lookup: Ask Wren knowledge, EYFS brain, history, the manual', 'Hermes memory'],
    note: 'Never swap it: every Qdrant collection is built from 768-d nomic vectors.',
    hosts: { '3090': { used_by: ['Spare'], keep: false } },
  },
  'gpt-oss:120b': {
    what: 'OpenAI gpt-oss 120B (mixture-of-experts).', side: 'work', keep: false,
    used_by: ['opencode local build fallback, for when you are back on the Pro plan'],
    review: 'Re-pulled 26 Nov (65 GB). Too big to test from here while other models are loaded. Keep only if the Pro-plan fallback still matters.',
  },
  'qwen3.8:27b-d6': { what: 'qwen3.8:27b with speculative decoding, 6 draft tokens.', side: 'home', keep: false, used_by: ['Speed experiment (Sept)'], review: 'Tuning copy; shares weights with qwen3.8:27b, so almost no extra disk. Remove when the experiment is over.' },
  'qwen3.8:27b-d8': { what: 'qwen3.8:27b with speculative decoding, 8 draft tokens.', side: 'home', keep: false, used_by: ['Speed experiment (Sept)'], review: 'As -d6.' },
  'llava:7b': { what: 'LLaVA 7B, an old vision model (March).', side: 'work', keep: false, used_by: [], review: 'Nothing calls it: qwen3.8:27b reads photos now. Candidate to remove.' },
};

function describe(hostId, name) {
  const base = name.replace(/:latest$/, '');
  if (/-backup$/.test(base)) {
    return { what: 'Backup copy of a model.', side: 'spare', keep: false, used_by: [], backup: true,
      note: 'Disk only. Ollama stores each weight file once, so a backup of an identical model costs almost no disk.' };
  }
  const c = CATALOG[base] || CATALOG[name];
  if (!c) return { what: 'Not in the catalogue yet.', side: 'unknown', keep: false, used_by: [], review: 'Unknown: add it to src/lib/local-models.js or remove it.' };
  const over = (c.hosts && c.hosts[hostId]) || {};
  const { hosts: _h, ...rest } = c;
  return { ...rest, ...over };
}

// ── Probing ───────────────────────────────────────────────────────────────────────────────────
async function getJson(url, ms = 5000, init) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  const t0 = Date.now();
  try {
    const r = await (ms > 300000 ? longFetch : fetch)(url, { ...(init || {}), signal: ctl.signal });
    const text = await r.text();
    let body = null; try { body = JSON.parse(text); } catch { body = text; }
    return { ok: r.ok, status: r.status, ms: Date.now() - t0, body };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - t0, error: e.name === 'AbortError' ? 'timeout' : e.message };
  } finally { clearTimeout(t); }
}

const GB = 1e9;
// Node's built-in fetch gives up waiting for response headers after 5 minutes, and a cold model
// loading from the 3090's spinning disk takes longer (its Ollama allows 20: OLLAMA_LOAD_TIMEOUT=20m).
// Test calls therefore go through undici with matching limits; plain fetch if undici is missing.
let longFetch = fetch;
try {
  const undici = require('undici');
  const agent = new undici.Agent({ headersTimeout: 20 * 60 * 1000, bodyTimeout: 20 * 60 * 1000 });
  longFetch = (url, init) => undici.fetch(url, { ...(init || {}), dispatcher: agent });
} catch { /* keep global fetch */ }

const r1 = (n) => Math.round(n * 10) / 10;

async function probeHost(h) {
  const [ver, tags, ps] = await Promise.all([
    getJson(`${h.url}/api/version`, 4000), h.read_only ? Promise.resolve(null) : getJson(`${h.url}/api/tags`, 6000), getJson(`${h.url}/api/ps`, 4000)]);
  const up = !!(ver && ver.ok);
  const loaded = (ps && ps.ok && ps.body && ps.body.models || []).map(m => ({
    name: m.name, size_gb: r1((m.size_vram || m.size || 0) / GB), context: m.context_length || null,
    pinned: m.expires_at ? new Date(m.expires_at).getFullYear() > 2100 : false, expires_at: m.expires_at || null,
  }));
  const models = (tags && tags.ok && tags.body && tags.body.models || []).map(m => {
    const d = m.details || {};
    const L = loaded.find(x => x.name === m.name);
    return {
      name: m.name, disk_gb: r1(m.size / GB), params: d.parameter_size || null, quant: d.quantization_level || null,
      family: d.family || null, modified: (m.modified_at || '').slice(0, 10), digest: (m.digest || '').slice(0, 12),
      loaded: !!L, loaded_gb: L ? L.size_gb : null, loaded_context: L ? L.context : null,
      ...describe(h.id, m.name),
    };
  }).sort((a, b) => (b.loaded - a.loaded) || (b.disk_gb - a.disk_gb));
  const speech = await Promise.all((h.speech || []).map(async s => {
    const p = await getJson(`${s.url}${s.health}`, 4000);
    return { id: s.id, kind: s.kind, label: s.label, model: s.model || null, review: s.review || null, up: !!p.ok, ms: p.ms, error: p.ok ? null : (p.error || `HTTP ${p.status}`) };
  }));
  return {
    id: h.id, label: h.label, side: h.side, where: h.where, memory_gb: h.memory_gb, memory_kind: h.memory_kind,
    testable: h.testable, read_only: !!h.read_only, quiet_hours: !!h.quiet_hours, shares_with: h.shares_with || null, note: h.note,
    up, version: up ? ver.body.version : null, error: up ? null : (ver.error || `HTTP ${ver.status}`), ping_ms: ver ? ver.ms : null,
    loaded, loaded_gb: r1(loaded.reduce((s, m) => s + m.size_gb, 0)), models, speech,
    disk_gb_listed: r1(models.reduce((s, m) => s + m.disk_gb, 0)),
  };
}

async function status() {
  const list = hosts();
  const out = await Promise.all(list.map(probeHost));
  // The home Ollama shares the Ascent's store: lend it the catalogue view of what it has loaded.
  const home = out.find(h => h.id === 'ascent-home');
  if (home) home.models = home.loaded.map(l => ({ name: l.name, loaded: true, loaded_gb: l.size_gb, loaded_context: l.context, ...describe('ascent-home', l.name) }));
  return { checked_at: new Date().toISOString(), hosts: out, quiet_now: inQuietHours() };
}

// ── 3090 quiet hours: weekdays 09:00–16:00, Mondays from 07:00 (Europe/London) ─────────────────
function inQuietHours(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', hour12: false })
    .formatToParts(d).map(x => [x.type, x.value]));
  const h = Number(p.hour) % 24;
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  return h >= (p.weekday === 'Mon' ? 7 : 9) && h < 16;
}

// ── Tests (fixed, made-up text only) ──────────────────────────────────────────────────────────
const PROMPTS = {
  reply: 'Answer in one short, friendly sentence: what should a parent pack for a day at nursery?',
  write: 'Write about 150 words for a nursery newsletter about the children playing with autumn leaves outside. Plain, warm British English.',
  embed: ['Children planted bean seeds today.', 'The baby room sang songs at circle time.', 'We read The Gruffalo after lunch.',
    'Pre-school made leaf rubbings in the garden.', 'Snack today was apple and crackers.', 'We practised counting to ten with conkers.',
    'Water play outside in the sunshine.', 'Story time with puppets.'],
  voice: 'Hello, you have reached the nursery. How can I help you today?',
};

async function streamChat(url, body, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  const t0 = performance.now();
  let first = null; let text = ''; let last = null;
  try {
    const r = await longFetch(`${url}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal });
    if (!r.ok) { const t = await r.text(); throw new Error(`HTTP ${r.status}: ${t.slice(0, 200)}`); }
    const dec = new TextDecoder(); let buf = '';
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const j = JSON.parse(line);
        if (j.error) throw new Error(j.error);
        const c = j.message && j.message.content;
        if (c) { if (first === null) first = performance.now() - t0; text += c; }
        if (j.done) last = j;
      }
    }
  } finally { clearTimeout(timer); }
  const total = performance.now() - t0;
  const s = last || {};
  return {
    total_ms: Math.round(total), first_word_ms: first === null ? null : Math.round(first),
    load_ms: s.load_duration ? Math.round(s.load_duration / 1e6) : 0,
    prompt_tokens: s.prompt_eval_count || 0,
    prompt_tps: s.prompt_eval_duration ? r1(s.prompt_eval_count / (s.prompt_eval_duration / 1e9)) : null,
    out_tokens: s.eval_count || 0,
    out_tps: s.eval_duration ? r1(s.eval_count / (s.eval_duration / 1e9)) : null,
    sample: text.slice(0, 400),
  };
}

let busy = null; // one test at a time, across the whole process

/**
 * Run the standard test on one model. Returns { ok, result } or { ok:false, code, error, needs_confirm? }.
 * opts.confirm_load must be true to load a model that is not resident (it can push another one out).
 */
async function runTest(hostId, model, opts = {}) {
  const h = hosts().find(x => x.id === hostId);
  if (!h || !h.testable) return { ok: false, code: 400, error: 'That box cannot be tested from Wren.' };
  if (/-home(:|$)/.test(model)) return { ok: false, code: 400, error: 'Home models are never run from work.' };
  if (busy) return { ok: false, code: 409, error: `A test is already running (${busy}).` };
  const st = await probeHost(h);
  if (!st.up) return { ok: false, code: 502, error: `${h.label} is not answering (${st.error}).` };
  const m = st.models.find(x => x.name === model || x.name === `${model}:latest`);
  if (!m) return { ok: false, code: 404, error: `${model} is not on ${h.label}.` };
  if (m.backup) return { ok: false, code: 400, error: 'Backup copies are not tested: test the original.' };
  const isLoaded = m.loaded;
  if (!isLoaded) {
    if (m.disk_gb > BIG_GB) return { ok: false, code: 400, error: `${m.name} is ${m.disk_gb} GB. Loading it here could push the other models into swap, so it is only tested by hand, out of hours.` };
    if (h.quiet_hours && inQuietHours()) return { ok: false, code: 409, error: 'The 3090 is in its quiet hours (weekdays 09:00–16:00, Mondays from 07:00). Loaded models can still be tested.' };
    if (!opts.confirm_load) {
      const others = st.loaded.map(l => l.name).join(', ') || 'nothing';
      return { ok: false, code: 409, needs_confirm: true,
        error: `${m.name} is not loaded. Testing it loads it (about ${m.disk_gb} GB) for two minutes. If the box is short of room, that pushes out what is loaded now (${others}), which then reloads on its next request.` };
    }
  }
  busy = `${h.id} ${m.name}`;
  const startedAt = new Date();
  try {
    const num_ctx = (m.loaded_context) || m.num_ctx || 8192;
    const keep = isLoaded ? {} : { keep_alive: '2m' }; // a model we loaded leaves again soon
    let result;
    if (m.embed) {
      const t0 = performance.now();
      const r = await getJson(`${h.url}/api/embed`, 1200000, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: m.name, input: PROMPTS.embed, ...keep }) });
      if (!r.ok) throw new Error(r.error || `HTTP ${r.status}`);
      const total = Math.round(performance.now() - t0);
      const loadMs = r.body.load_duration ? Math.round(r.body.load_duration / 1e6) : 0;
      result = { kind: 'embed', total_ms: total, per_item_ms: r1(Math.max(0, total - loadMs) / PROMPTS.embed.length), load_ms: loadMs,
        dims: (r.body.embeddings && r.body.embeddings[0] || []).length };
    } else {
      const base = { model: m.name, stream: true, think: false, ...keep };
      const go = async (prompt, num_predict) => {
        const body = { ...base, messages: [{ role: 'user', content: prompt }], options: { num_ctx, num_predict, temperature: 0.2 } };
        try { return await streamChat(h.url, body, 1200000); } catch (e) {
          if (/think/i.test(e.message)) { delete body.think; return streamChat(h.url, body, 1200000); }
          throw e;
        }
      };
      const cold = await go(PROMPTS.reply, 60);        // may include the load
      const warm = await go(PROMPTS.reply, 60);        // first-word time once loaded: what a voice call feels
      const long = await go(PROMPTS.write, 260);       // writing speed
      result = { kind: 'chat', num_ctx, load_ms: cold.load_ms, cold_first_word_ms: cold.first_word_ms,
        first_word_ms: warm.first_word_ms, reply_ms: warm.total_ms, out_tps: long.out_tps, prompt_tps: long.prompt_tps,
        out_tokens: long.out_tokens, write_ms: long.total_ms, sample_reply: warm.sample, sample_write: long.sample };
    }
    const after = await getJson(`${h.url}/api/ps`, 4000);
    const L = after.ok && (after.body.models || []).find(x => x.name === m.name);
    result.memory_gb = L ? r1((L.size_vram || L.size) / GB) : null;
    result.context = L ? L.context_length : null;
    result.was_loaded = isLoaded;
    return { ok: true, result: { host: h.id, model: m.name, started_at: startedAt.toISOString(), seconds: Math.round((Date.now() - startedAt) / 1000), ...result } };
  } catch (e) {
    return { ok: false, code: 502, error: `Test failed: ${e.message}` };
  } finally { busy = null; }
}

/**
 * Voice round trip on the Ascent's speech parts: Kokoro says a fixed sentence, then each speech-to-
 * text service writes it back. Gives the speech half of a phone or voice-chat turn.
 */
async function runVoiceTest(voice = 'bf_emma') {
  if (busy) return { ok: false, code: 409, error: `A test is already running (${busy}).` };
  busy = 'voice';
  try {
    const a = hosts().find(x => x.id === 'ascent');
    const z = hosts().find(x => x.id === '3090');
    const ttsList = [...z.speech, ...a.speech].filter(x => x.kind === 'tts');
    const tts = [];
    let wav = null;
    for (const t of ttsList) {
      const t0 = performance.now();
      try {
        const r = await fetch(`${t.url}/v1/audio/speech`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'kokoro', input: PROMPTS.voice, voice, response_format: 'wav' }) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const buf = Buffer.from(await r.arrayBuffer());
        const ms = Math.round(performance.now() - t0);
        // a second pass shows the warm speed
        const t1 = performance.now();
        await (await fetch(`${t.url}/v1/audio/speech`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'kokoro', input: PROMPTS.voice, voice, response_format: 'wav' }) })).arrayBuffer();
        const warm = Math.round(performance.now() - t1);
        tts.push({ id: t.id, label: t.label, ok: true, first_ms: ms, warm_ms: warm });
        if (!wav) wav = buf;
      } catch (e) { tts.push({ id: t.id, label: t.label, ok: false, error: e.message }); }
    }
    if (!wav) throw new Error('no text-to-speech answered');
    const best = tts.filter(x => x.ok).sort((x, y) => x.warm_ms - y.warm_ms)[0];
    const audioSec = wav.length > 44 ? r1((wav.length - 44) / (24000 * 2)) : null; // Kokoro: 24 kHz 16-bit mono
    const stt = [];
    for (const s of [...a.speech, ...z.speech].filter(x => x.kind === 'stt')) {
      const fd = new FormData();
      fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'test.wav');
      if (s.model) fd.append('model', s.model);
      fd.append('language', 'en');
      const t1 = performance.now();
      const res = await getJson(`${s.url}/v1/audio/transcriptions`, 290000, { method: 'POST', body: fd }); // < 300 s keeps global fetch, which owns FormData
      // A second pass shows the warm speed (the first can include loading the speech model).
      const t2 = performance.now();
      const res2 = res.ok ? await getJson(`${s.url}/v1/audio/transcriptions`, 120000, { method: 'POST', body: fd }) : null;
      stt.push({ id: s.id, label: s.label, ok: res.ok, first_ms: Math.round(t2 - t1), warm_ms: res2 ? res2.ms : null,
        text: res.ok ? String((res.body && res.body.text) || res.body).trim().slice(0, 200) : null, error: res.ok ? null : (res.error || `HTTP ${res.status}`) });
    }
    return { ok: true, result: { host: 'ascent', model: `voice:${voice}`, kind: 'voice', started_at: new Date().toISOString(),
      tts_first_audio_ms: best ? best.warm_ms : null, tts_total_ms: best ? best.warm_ms : null, tts_best: best ? best.label : null, tts,
      audio_seconds: audioSec, said: PROMPTS.voice, stt } };
  } catch (e) {
    return { ok: false, code: 502, error: `Voice test failed: ${e.message}` };
  } finally { busy = null; }
}

// ── Storage (table from migrations/2026-11-28-local-models.sql; the page works without it) ──────
async function saveResult(db, result, staffId) {
  try {
    await db.query(`insert into local_model_tests (host, model, kind, result, run_by) values ($1,$2,$3,$4,$5)`,
      [result.host, result.model, result.kind, JSON.stringify(result), staffId || null]);
    return true;
  } catch (e) { if (!/does not exist/.test(e.message)) console.error('[local-models] save:', e.message); return false; }
}

async function latestResults(db, limit = 200) {
  try {
    const { rows } = await db.query(`select id, host, model, kind, result, run_by, created_at from local_model_tests order by created_at desc limit $1`, [limit]);
    return rows;
  } catch (e) { return []; }
}

function busyNow() { return busy; }

module.exports = { hosts, status, runTest, runVoiceTest, busyNow, saveResult, latestResults, inQuietHours, describe, CATALOG, BIG_GB,
  // b720: which model answers which purpose lives in ai-models.js (settings local_model_<purpose>, then
  // local_model_default). Re-exported here because this is the file people open when they think "local models".
  modelFor: aiModels.modelFor, ctxFor: aiModels.ctxFor, optionsFor: aiModels.optionsFor, purposes: () => aiModels.describe().purposes };
