'use strict';
// n8n-hub.js — what is left of the n8n hub (24 Dec 2026, "move away from n8n").
// The workflow list, the on/off switch, "run now" and the history talked to n8n with an API key that was
// written into this file. Both are gone: Wren's own workflows are at /api/workflows (src/lib/workflows).
// Only the web search is still served here, because Roost's search box uses this address.
const express      = require('express');
const router       = express.Router();
const authenticate = require('../middleware/auth');

const SEARXNG_URL = process.env.SEARXNG_URL || 'http://localhost:8082';

const MGRS = new Set(['manager', 'deputy_manager', 'admin']);

router.use(authenticate);

const gone = (req, res) => res.status(410).json({ error: 'gone', message: 'n8n has been retired. Workflows now run inside Wren: Roost, Workflows.' });
router.use('/workflows', gone);

router.get('/health', async (req, res) => {
  if (!MGRS.has(req.user?.role)) return res.status(403).json({ error: 'Managers only' });
  const ok = await fetch(`${SEARXNG_URL}/search?q=test&format=json`, { signal: AbortSignal.timeout(3000) }).then(r => r.ok).catch(() => false);
  res.json({ searxng: { ok } });
});

// ── GET /api/n8n-hub/search — SearXNG proxy ──────────────────────────────────
router.get('/search', async (req, res) => {
  if (!MGRS.has(req.user?.role)) return res.status(403).json({ error: 'Managers only' });
  const { q, pageno = 1 } = req.query;
  if (!q) return res.status(400).json({ error: 'q required' });
  try {
    const url = `${SEARXNG_URL}/search?q=${encodeURIComponent(q)}&format=json&pageno=${pageno}`;
    const r = await fetch(url, { headers: { 'X-Forwarded-For': '127.0.0.1' }, signal: AbortSignal.timeout(15000) });
    const data = await r.json();
    res.json({
      results: (data.results || []).slice(0, 15).map(r => ({
        title: r.title, url: r.url, content: r.content, engine: r.engine,
      })),
      query: q,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
