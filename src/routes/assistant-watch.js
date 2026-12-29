'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const W = require('../lib/assistant-watch');

const MAILBOX = () => process.env.WATCH_MAILBOX || process.env.BRIEFING_MAILBOX || 'owner@example-nursery.co.uk';
const isDev = () => /_dev$/i.test(String(process.env.PG_DB || '')) || String(process.env.MAIL_DISABLED || '').toLowerCase() === 'true';

function isInternal(req) {
  const t = req.headers['x-wren-internal'] || '';
  return !!t && !!process.env.WREN_INTERNAL_TOKEN && t === process.env.WREN_INTERNAL_TOKEN;
}
function machineOnly(req, res, next) {
  if (isInternal(req)) { req.viaHermes = true; return next(); }
  return res.status(403).json({ error: 'machine_only' });
}
function machineOrManager(req, res, next) {
  if (isInternal(req)) { req.viaHermes = true; req.user = { id: 1, role: 'internal' }; return next(); }
  authenticate(req, res, () => {
    if (!req.user || req.user.role === 'parent') return res.status(403).json({ error: 'managers_only' });
    if (req._portal && req._portal !== 'admin') return res.status(403).json({ error: 'roost_only' });
    if (!hasRole(req.user, 'manager') && Number(req.user.id) !== 1) return res.status(403).json({ error: 'managers_only' });
    next();
  });
}
async function ready(db) {
  const { rows } = await db.query(`SELECT to_regclass('assistant_watch_items') IS NOT NULL AS ok`);
  return rows[0] && rows[0].ok;
}
const notInstalled = res => res.status(503).json({ error: 'not_installed', message: 'Run migrations/2026-12-15-b754-assistant-watch-staff-patterns.sql first.' });

function rowOut(r) {
  return { id: r.id, owner_staff_id: r.owner_staff_id, about: r.about, who: r.who, match_domains: r.match_domains, match_addresses: r.match_addresses,
    keywords: r.keywords, source: r.source, created_at: r.created_at, expires_at: r.expires_at, status: r.status,
    matched_at: r.matched_at, matched_ref: r.matched_ref, matched_why: r.matched_why };
}

// ── watch items ─────────────────────────────────────────────────────────────────────────────────
router.post('/watch', machineOrManager, async (req, res) => {
  try {
    const db = getPool(); if (!(await ready(db))) return notInstalled(res);
    const b = Object.assign({}, req.body || {}, { source: req.viaHermes ? 'hermes' : 'manual' });
    const it = W.normaliseItem(b);
    if (!it.about) return res.status(400).json({ error: 'about_required', message: 'Say what you are waiting for.' });
    if (!it.match_domains.length && !it.match_addresses.length && !it.keywords.length)
      return res.status(400).json({ error: 'nothing_to_match', message: 'Give a sender domain, an address or two or three keywords, so the watch knows what to look for.' });
    const owner = req.viaHermes ? (Number(b.owner_staff_id) || 1) : req.user.id;
    const { rows: dup } = await db.query(
      `SELECT * FROM assistant_watch_items WHERE owner_staff_id = $1 AND status = 'open' AND lower(about) = lower($2)`, [owner, it.about]);
    if (dup.length) return res.json({ ok: true, existed: true, item: rowOut(dup[0]) });
    const { rows } = await db.query(
      `INSERT INTO assistant_watch_items (owner_staff_id, about, who, match_domains, match_addresses, keywords, source, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now() + ($8 || ' days')::interval) RETURNING *`,
      [owner, it.about, it.who, it.match_domains, it.match_addresses, it.keywords, it.source, String(it.expires_in_days)]);
    res.json({ ok: true, item: rowOut(rows[0]) });
  } catch (e) { console.error('[assistant-watch] add', e.message); res.status(500).json({ error: 'add_failed' }); }
});

router.get('/watch', machineOrManager, async (req, res) => {
  try {
    const db = getPool(); if (!(await ready(db))) return notInstalled(res);
    await expire(db);
    const all = req.query.status === 'all';
    const { rows } = await db.query(
      `SELECT * FROM assistant_watch_items WHERE ${all ? 'TRUE' : `status = 'open'`} ORDER BY created_at DESC LIMIT 100`);
    res.json({ items: rows.map(rowOut) });
  } catch (e) { console.error('[assistant-watch] list', e.message); res.status(500).json({ error: 'list_failed' }); }
});

router.post('/watch/:id/close', machineOrManager, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'bad_id' });
  try {
    const db = getPool(); if (!(await ready(db))) return notInstalled(res);
    const { rows } = await db.query(
      `UPDATE assistant_watch_items SET status = 'closed', closed_at = now() WHERE id = $1 AND status <> 'closed' RETURNING *`, [id]);
    if (!rows.length) return res.status(404).json({ error: 'not_found_or_closed' });
    res.json({ ok: true, item: rowOut(rows[0]) });
  } catch (e) { console.error('[assistant-watch] close', e.message); res.status(500).json({ error: 'close_failed' }); }
});

async function expire(db) {
  await db.query(`UPDATE assistant_watch_items SET status = 'closed', closed_at = now() WHERE status = 'open' AND expires_at < now()`);
}

// ── the inbox ───────────────────────────────────────────────────────────────────────────────────
function fixturePath() {
  return process.env.ASSISTANT_INBOX_FIXTURE || path.join(__dirname, '../../scripts/b754/fixture-inbox.json');
}
function shape(m) {
  const fromRaw = String(m.from || '');
  const am = /<([^>]+)>/.exec(fromRaw);
  const addr = String(m.fromEmail || (am ? am[1] : fromRaw)).trim().toLowerCase();
  const snippet = String(m.snippet || m.bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  return { message_id: String(m.message_id || m.messageId), from_address: addr, from_domain: W.domainOf(addr),
    subject: String(m.subject || '').slice(0, 300), received_at: m.received_at || m.receivedAt || null, snippet };
}
async function inboxSince(since, limit) {
  if (isDev()) {
    // DEV: the fixture only. A dev container shares the real service account; it must never read real mail.
    const raw = JSON.parse(fs.readFileSync(fixturePath(), 'utf8'));
    const now = Date.now();
    const msgs = (raw.messages || []).map(m => Object.assign({}, m, {
      received_at: m.received_at || new Date(now - Number(m.minutes_ago || 0) * 60000).toISOString() })).map(shape);
    return { source: 'fixture', messages: msgs.filter(m => !since || Date.parse(m.received_at) > since.getTime())
      .sort((a, b) => Date.parse(b.received_at) - Date.parse(a.received_at)).slice(0, limit) };
  }
  const gmail = require('../lib/gmail-sender');
  const after = Math.floor(since.getTime() / 1000);
  const list = await gmail.listInbox({ mailbox: MAILBOX(), maxResults: limit, query: `in:inbox after:${after}` });
  return { source: 'gmail', messages: list.map(shape).filter(m => !m.received_at || Date.parse(m.received_at) > since.getTime()) };
}
function parseSince(v, fallbackMin) {
  const t = v ? Date.parse(v) : NaN;
  const d = Number.isFinite(t) ? new Date(t) : new Date(Date.now() - fallbackMin * 60000);
  const floor = Date.now() - 7 * 86400000;   // never further back than a week
  return d.getTime() < floor ? new Date(floor) : d;
}

router.get('/inbox-new', machineOnly, async (req, res) => {
  try {
    const since = parseSince(req.query.since, 60);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 50);
    const r = await inboxSince(since, limit);
    res.json({ since: since.toISOString(), source: r.source, count: r.messages.length, messages: r.messages });
  } catch (e) { console.error('[assistant-watch] inbox-new', e.message); res.status(502).json({ error: 'inbox_unavailable' }); }
});

// ── the 15-minute check ─────────────────────────────────────────────────────────────────────────
router.post('/watch/check', machineOnly, async (req, res) => {
  const b = req.body || {};
  const dry = b.dry_run === true;
  try {
    const db = getPool(); if (!(await ready(db))) return notInstalled(res);
    await expire(db);
    const { rows: last } = await db.query(`SELECT value FROM settings WHERE key = 'assistant_watch_last_check'`);
    const since = parseSince(b.since || (last[0] && last[0].value), 60);
    const startedAt = new Date();
    const { rows: items } = await db.query(`SELECT * FROM assistant_watch_items WHERE status = 'open' ORDER BY created_at`);
    let inbox = { source: null, messages: [] };
    if (items.length) inbox = await inboxSince(since, 40);
    const m = items.length && inbox.messages.length ? await W.match(items, inbox.messages, { llm: b.llm !== false }) : { matches: [], model_error: null };
    const lines = [], matched = [];
    for (const x of m.matches) {
      const item = items.find(i => i.id === x.watch_id), msg = inbox.messages.find(mm => mm.message_id === x.message_id);
      if (!item || !msg) continue;
      if (!dry) {
        const { rowCount } = await db.query(
          `UPDATE assistant_watch_items SET status = 'matched', matched_at = now(), matched_ref = $2, matched_why = $3 WHERE id = $1 AND status = 'open'`,
          [item.id, `gmail:${msg.message_id}`, x.why]);
        if (!rowCount) continue;   // another run got there first: say it once
      }
      lines.push(W.telegramLine(item, msg, x.why));
      matched.push({ watch_id: item.id, message_id: msg.message_id, why: x.why, how: x.how });
    }
    if (!dry) await db.query(
      `INSERT INTO settings (key, value, updated_at) VALUES ('assistant_watch_last_check', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [startedAt.toISOString()]);
    res.json({ since: since.toISOString(), source: inbox.source, open_items: items.length, messages_checked: inbox.messages.length,
      matched, lines, model_error: m.model_error || null, dry_run: dry });
  } catch (e) { console.error('[assistant-watch] check', e.message); res.status(500).json({ error: 'check_failed' }); }
});

// ── staff patterns for Hermes: ids and labels only ─────────────────────────────────────────────
router.get('/staff-patterns', machineOnly, async (req, res) => {
  try {
    const db = getPool();
    const SP = require('../lib/staff-patterns');
    const r = await SP.analyse(db);
    let people = SP.forHermes(r);
    // ?new_only=1 : only people whose set of patterns changed since the last time Hermes was told (?mark=1 records it)
    if (req.query.new_only === '1') {
      const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'staff_patterns_last_sent'`);
      let prev = {}; try { prev = rows[0] ? JSON.parse(rows[0].value) : {}; } catch (_) { prev = {}; }
      people = people.filter(p => { const before = new Set(prev[p.staff_id] || []); return p.keys.some(k => !before.has(k)); });
      if (req.query.mark === '1') {
        const now = {}; SP.forHermes(r).forEach(p => { now[p.staff_id] = p.keys; });
        await db.query(`INSERT INTO settings (key, value, updated_at) VALUES ('staff_patterns_last_sent', $1, now())
                        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(now)]);
      }
    }
    res.json({ today: r.today, count: people.length, people: people.map(p => ({ staff_id: p.staff_id, labels: p.labels })),
      where: 'Roost → Staff → Patterns' });
  } catch (e) { console.error('[assistant-watch] staff-patterns', e.message); res.status(500).json({ error: 'patterns_failed' }); }
});

module.exports = router;
