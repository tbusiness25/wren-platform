'use strict';

/**
 * ey-reader.js — b582 (2026-11-11). Mounted at /api/ey-reader.
 *
 * The in-app reader behind "nursery tablets and laptops stay inside Nest":
 * Open Government Licence content (GOV.UK, DfE's "Help for Early Years
 * Providers") is fetched server-side, sanitised and shown INSIDE Wren,
 * instead of handing a tablet a target=_blank link out to a browser. All the
 * actual fetch/sanitise/cache logic and its SSRF guard live in
 * src/lib/ogl-reader.js — read that file's header comment before touching
 * either file; this router's job is only to decide WHICH url (if any) is
 * safe to pass to it, and to shape the JSON a page can render.
 *
 *   GET /item/:itemId   Reading Corner (editions/ladn/public/ey/read.html) —
 *                       one ladn.staff_reading_items row, looked up by id.
 *                       If its url's host is OGL-allowlisted, fetches/serves
 *                       the article. If not, returns the item's own
 *                       summary/publisher/url as plain data — this branch
 *                       NEVER calls fetchOglPage. Staff auth required.
 *
 *   GET /url?u=         Courses (editions/hr/public/my-cpd.html, b582 Part B)
 *                       — a raw url from a query string, host-checked against
 *                       the SAME allowlist before fetchOglPage is ever
 *                       called. This is the one case in the whole build where
 *                       a request parameter IS the fetch target, and it is
 *                       safe only because of that check — see ogl-reader.js.
 *                       Staff auth required (the same bearer token my-cpd.html
 *                       already sends via Wren.api works here unchanged: the
 *                       auth middleware checks decoded.aud against req._portal,
 *                       not a fixed value, so an 'hr'-audience token is fine
 *                       on the hr host — reference_jwt_audience_must_match_portal).
 *
 *   GET /img?u=         Courses — images.ctfassets.net ONLY, image
 *                       Content-Type only, 5MB cap, short in-memory cache.
 *                       Deliberately NOT behind staff auth: an <img src=>
 *                       cannot carry a bearer token, and this is narrow
 *                       enough (stock photography from DfE's own CPD content,
 *                       nothing from ladn.* ever touches this path) that
 *                       gating it would need a signed-URL scheme for no real
 *                       safety gain. The host + content-type + size checks
 *                       are what make an unauthenticated route acceptable
 *                       here — this is NOT the pattern for anything else.
 */

const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { fetchOglPage, isAllowedHost, ALLOWED_HOSTS } = require('../lib/ogl-reader');

// Express 5 has no inline regex in a path (reference_express5_no_inline_regex_params)
// — a non-numeric itemId is simply not an item.
router.param('itemId', (req, res, next, val) =>
  /^\d{1,9}$/.test(val) ? next() : res.status(404).json({ error: 'Not found' }));

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return null; }
}

// ── GET /item/:itemId — Reading Corner's reader page ────────────────────────
router.get('/item/:itemId', authenticate, async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT id, title, url, summary, what_it_means, source_name, publisher
         FROM staff_reading_items WHERE id = $1`,
      [req.params.itemId]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const item = rows[0];
    const host = item.url ? hostOf(item.url) : null;

    if (host && isAllowedHost(host)) {
      try {
        const page = await fetchOglPage(item.url);
        return res.json({
          ok: true,
          ogl: true,
          item_title: item.title,
          title: page.title || item.title,
          body_html: page.bodyHtml,
          credit: page.credit,
          source_url: item.url,
        });
      } catch (e) {
        // A fetch failure (upstream down, timeout, too large, redirected off
        // the allowlist...) must not 500 a tablet — fall through to the same
        // "read at home" branch a non-OGL publisher gets. The item's own
        // summary is still true and useful even when GOV.UK is unreachable.
        console.error('[b582] fetchOglPage failed for item', item.id, '-', e.message);
      }
    }

    return res.json({
      ok: true,
      ogl: false,
      item_title: item.title,
      summary: item.summary,
      what_it_means: item.what_it_means,
      publisher: item.publisher || item.source_name,
      source_url: item.url,
    });
  } catch (e) {
    if (e && e.code === '42P01') return res.status(404).json({ error: 'Not found' });
    console.error('[b582] /item/:itemId:', e.message);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── GET /url?u= — Courses' reuse of the same fetcher ─────────────────────────
router.get('/url', authenticate, async (req, res) => {
  const u = String(req.query.u || '').trim();
  const host = u ? hostOf(u) : null;
  if (!u || !host || !isAllowedHost(host)) {
    // No fetch is ever attempted for a host that fails this check — the
    // allowlist test runs first and is the whole of this route's safety.
    return res.status(400).json({ error: 'host_not_allowed', allowed_hosts: ALLOWED_HOSTS });
  }
  try {
    const page = await fetchOglPage(u);
    res.json({ ok: true, title: page.title, body_html: page.bodyHtml, credit: page.credit, source_url: u });
  } catch (e) {
    console.error('[b582] /url fetch failed:', e.message);
    res.status(502).json({ error: 'Could not fetch that page right now' });
  }
});

// ── GET /img?u= — the images.ctfassets.net proxy for Courses (Part B) ───────
const IMG_ALLOWED_HOST = 'images.ctfassets.net';
const IMG_MAX_BYTES = 5 * 1024 * 1024; // 5MB
const IMG_FETCH_TIMEOUT_MS = 10000;

// A small in-memory cache, deliberately NOT on disk: this process already
// holds nothing persistent under /app/data (GDPR-walled path —
// see CLAUDE.md §8 — and these are DfE stock photos, not nursery data, so
// there is no reason to invent a new on-disk cache dir for them at all).
// Eviction is "drop the oldest insertion" rather than true LRU — good enough
// for a handful of CPD images reused across a small staff group.
const IMG_CACHE = new Map(); // url -> { buf, contentType, at }
const IMG_CACHE_MAX_ENTRIES = 200;
const IMG_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h

const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);

router.get('/img', async (req, res) => {
  const u = String(req.query.u || '').trim();
  let parsed;
  try { parsed = new URL(u); } catch { return res.status(400).end(); }
  if (parsed.protocol !== 'https:' || parsed.hostname !== IMG_ALLOWED_HOST) {
    // Reject before any network call — same shape of guard as the OGL
    // allowlist, just a single fixed host instead of a list.
    return res.status(403).end();
  }

  const cached = IMG_CACHE.get(u);
  if (cached && (Date.now() - cached.at) < IMG_CACHE_TTL_MS) {
    res.set('Content-Type', cached.contentType);
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    return res.end(cached.buf);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMG_FETCH_TIMEOUT_MS);
  try {
    // Release review 11 Nov: redirects are refused rather than followed, so the server
    // never makes a request to any host but images.ctfassets.net.
    const upstream = await fetch(u, { signal: controller.signal, redirect: 'manual' });
    clearTimeout(timer);
    if (upstream.status >= 300 && upstream.status < 400) return res.status(502).end();

    // Even with redirect:'follow', re-check where we actually landed —
    // Contentful's own CDN should never leave images.ctfassets.net, and if it
    // ever does this route must not become an open image proxy for anywhere.
    let finalHost;
    try { finalHost = new URL(upstream.url).hostname; } catch { finalHost = null; }
    if (finalHost !== IMG_ALLOWED_HOST) return res.status(502).end();

    // Release review 11 Nov: raster images only. Anyone can upload to images.ctfassets.net
    // from a free Contentful space, and an SVG served from our own origin can carry script,
    // so image/svg+xml (and anything else that isn't a plain bitmap) is refused.
    const ct = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!upstream.ok || !RASTER_TYPES.has(ct)) return res.status(502).end();
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");

    if (!upstream.body || typeof upstream.body.getReader !== 'function') {
      const buf = Buffer.from(await upstream.arrayBuffer());
      if (buf.length > IMG_MAX_BYTES) return res.status(502).end();
      cacheImg(u, buf, ct);
      res.set('Content-Type', ct);
      res.set('Cache-Control', 'public, max-age=86400');
      return res.end(buf);
    }

    const reader = upstream.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > IMG_MAX_BYTES) {
        try { await reader.cancel(); } catch { /* best effort */ }
        return res.status(502).end();
      }
      chunks.push(Buffer.from(value));
    }
    const buf = Buffer.concat(chunks);
    cacheImg(u, buf, ct);
    res.set('Content-Type', ct);
    res.set('Cache-Control', 'public, max-age=86400');
    res.end(buf);
  } catch (e) {
    clearTimeout(timer);
    console.error('[b582] /img fetch failed:', e.message);
    res.status(502).end();
  }
});

function cacheImg(url, buf, contentType) {
  if (IMG_CACHE.size >= IMG_CACHE_MAX_ENTRIES) {
    const oldest = IMG_CACHE.keys().next().value;
    if (oldest !== undefined) IMG_CACHE.delete(oldest);
  }
  IMG_CACHE.set(url, { buf, contentType, at: Date.now() });
}

module.exports = router;
