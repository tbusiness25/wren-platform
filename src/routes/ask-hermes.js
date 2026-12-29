'use strict';
const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');

const URL_ENV = () => String(process.env.HERMES_API_URL || '').replace(/\/+$/, '');
const KEY_ENV = () => String(process.env.HERMES_API_KEY || '');
const MAX_IN = 4000;
const TIMEOUT_MS = 420000;
const KEEP_MS = 15 * 60000;
const jobs = new Map();   // job → { at, done, answer | error+message }; this process only, never stored
function sweep() { const old = Date.now() - KEEP_MS; for (const [k, j] of jobs) if (j.at < old) jobs.delete(k); }

function onlyToby(req, res, next) {
  if ((req._portal || null) !== 'admin' || !req.user || req.user.aud !== 'admin') return res.status(404).json({ error: 'not_on_this_portal', message: 'Ask Hermes is on Roost only.' });
  if (req.user.vas || req.viewAs) return res.status(403).json({ error: 'forbidden', message: 'Not available while viewing as someone else.' });
  if (Number(req.user.id) !== 1) return res.status(403).json({ error: 'forbidden', message: 'Ask Hermes is the owner\'s own assistant.' });
  next();
}
const guard = [authenticate, onlyToby];

async function conversationName() {
  try {
    const r = await getPool().query("SELECT value FROM settings WHERE key = 'ask_hermes_conversation'");
    if (r.rows[0] && r.rows[0].value) return String(r.rows[0].value);
  } catch (e) { /* settings unreadable: fall through to the default */ }
  return 'toby-roost-1';
}

async function callHermes(path, method, body) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(URL_ENV() + path, { method, signal: ctl.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY_ENV() }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* not json */ }
    return { status: r.status, json };
  } finally { clearTimeout(t); }
}
// the text of a Responses-API answer
function answerText(j) {
  if (!j) return '';
  if (typeof j.output_text === 'string') return j.output_text;
  const parts = [];
  for (const item of j.output || []) if (item && item.type === 'message') for (const c of item.content || []) if (c && (c.type === 'output_text' || c.type === 'text') && c.text) parts.push(c.text);
  return parts.join('\n').trim();
}

router.get('/status', guard, async (req, res) => {
  const configured = !!(URL_ENV() && KEY_ENV());
  if (!configured) return res.json({ access: false, configured: false, reachable: false, message: 'Hermes\'s web door is not switched on yet.' });
  let reachable = false;
  try { const r = await callHermes('/v1/models', 'GET'); reachable = r.status === 200; } catch (e) { reachable = false; }
  res.json({ access: true, configured: true, reachable, conversation: await conversationName() });
});

router.post('/', guard, async (req, res) => {
  const message = typeof (req.body || {}).message === 'string' ? req.body.message.trim() : '';
  if (!message) return res.status(400).json({ error: 'empty', message: 'Type a question first.' });
  if (message.length > MAX_IN) return res.status(400).json({ error: 'too_long', message: `Keep it under ${MAX_IN} characters.` });
  if (!(URL_ENV() && KEY_ENV())) return res.status(503).json({ error: 'not_connected', message: 'Hermes\'s web door is not switched on yet. The Hermes app on your phone still works.' });
  sweep();
  if ([...jobs.values()].some((j) => !j.done)) return res.status(409).json({ error: 'busy', message: 'Hermes is still on your last question. Wait for that answer first.' });
  const conversation = await conversationName();
  const job = crypto.randomUUID(); const j = { at: Date.now(), done: false }; jobs.set(job, j);
  res.status(202).json({ job, conversation });
  const end = (o) => Object.assign(j, { done: true }, o);
  try {
    const r = await callHermes('/v1/responses', 'POST', { model: 'hermes-agent', input: message, conversation, store: true });
    recordAudit({ req, action: 'view', entity_type: 'ask_hermes', meta: { chars_in: message.length, http: r.status, seconds: Math.round((Date.now() - j.at) / 1000) } }).catch(() => {});
    if (r.status === 401 || r.status === 403) return end({ error: 'hermes_refused', message: 'Hermes did not accept the key. Ask Claude to check the Hermes key.' });
    if (r.status !== 200 || !r.json) return end({ error: 'hermes_error', message: 'Hermes could not answer just now (it may be busy or loading). Try again in a minute.' });
    end({ answer: answerText(r.json) || '(Hermes sent an empty answer)' });
  } catch (e) {
    const slow = e && e.name === 'AbortError';
    end({ error: slow ? 'timeout' : 'unreachable', message: slow ? 'Hermes took too long. Ask a smaller question, or try again.' : 'Hermes is not answering.' });
  }
});

router.get('/answer/:job', guard, (req, res) => {
  const j = jobs.get(String(req.params.job));
  if (!j) return res.status(404).json({ error: 'gone', message: 'That answer is no longer here. Ask again.' });
  if (!j.done) return res.json({ done: false, seconds: Math.round((Date.now() - j.at) / 1000) });
  res.json({ done: true, answer: j.answer, error: j.error, message: j.message });
});

router.post('/new', guard, async (req, res) => {
  const name = 'toby-roost-' + Date.now().toString(36);
  try {
    await getPool().query("INSERT INTO settings (key, value, updated_by, updated_at) VALUES ('ask_hermes_conversation', $1, 1, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [name]);
    res.json({ ok: true, conversation: name });
  } catch (e) { res.status(500).json({ error: 'server', message: 'Could not start a new conversation.' }); }
});

module.exports = router;
