// @ts-check  (b508 convention) — kept plain CommonJS, no types declared; this
// file is NOT in the checked set (no 'checkJs' header comment requirement was
// asked for) — leaving the usual comment off deliberately so a future author
// does not assume it runs under tsc without first checking jsconfig.json.
'use strict';

/**
 * ogl-reader.js — b582 (2026-11-11)
 *
 * Fetches a GOV.UK / "Help for Early Years Providers" page SERVER-SIDE,
 * extracts its <main> content, sanitises it, and caches the result in
 * ladn.ogl_page_cache (migrations/2026-11-11-b582-ogl-page-cache.sql) — so a
 * nursery tablet can read Open Government Licence content inside Nest
 * without a target=_blank link ever handing it to an external browser.
 *
 * ── THE SSRF GUARD — READ THIS BEFORE CHANGING ANYTHING ─────────────────────
 * fetchOglPage() must NEVER be called with a URL a person typed into a live
 * request parameter, with exactly one allowlist-gated exception. The two
 * legitimate callers (both in src/routes/ey-reader.js) are:
 *
 *   1. GET /item/:itemId — looks the url up from staff_reading_items by
 *      numeric id. That column is written by the weekly digest job
 *      (scripts/b361-weekly-digest.js) or a manager publishing a suggestion
 *      (src/routes/staff-reading.js POST /suggestions/:id/publish) — never by
 *      a request parameter. A browser can pick WHICH row to read; it can
 *      never hand this function a URL of its own choosing.
 *
 *   2. GET /url?u=       — the one place a raw URL DOES come straight off a
 *      query string, because course content (course_sections.content_md)
 *      links out to GOV.UK pages by URL, not by a local id. This is only safe
 *      because the caller checks the host against ALLOWED_HOSTS BEFORE
 *      calling this function — i.e. it is allowlist-gated, not open. This
 *      file re-checks the host internally too (assertAllowedHost, below), so
 *      a future caller can never skip the guard by forgetting to check first.
 *
 * Every other property of the guard lives here, not in the caller:
 *   - https:// only — http:// is rejected outright, never silently upgraded.
 *   - Host allowlist is an exact-or-subdomain match (`gov.uk` matches
 *     `www.gov.uk` and `assets.publishing.service.gov.uk`, but NEVER
 *     `evilgov.uk` — that would need a bug in isAllowedHost, not a loose
 *     regex, because it compares on hostname === base OR hostname ends with
 *     '.' + base, which "evilgov.uk".endsWith('.gov.uk') correctly fails).
 *   - Redirects are followed MANUALLY (redirect: 'manual'), one at a time,
 *     with the Location header re-checked against the same allowlist before
 *     any further request — never `redirect: 'follow'`, which would let a
 *     gov.uk page 302 somewhere else entirely with no check at all. Capped at
 *     MAX_REDIRECTS hops.
 *   - The response body is read in a streamed loop with a running byte
 *     count, aborted the instant it exceeds MAX_BYTES — Content-Length is
 *     never trusted on its own (it can be absent or simply wrong).
 *   - A hard timeout (FETCH_TIMEOUT_MS) via AbortController.
 */

const { getPool } = require('../db/pool');
const { parseDocument, DomUtils } = require('htmlparser2'); // the same reader sanitize-html uses
const sanitizeHtml = require('sanitize-html');

const ALLOWED_HOSTS = ['gov.uk', 'help-for-early-years-providers.education.gov.uk'];

const MAX_BYTES = 2 * 1024 * 1024;      // 2MB
const FETCH_TIMEOUT_MS = 10000;          // 10s
const MAX_REDIRECTS = 3;
const CACHE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days — lazy refresh-on-read, no cron (see migration header)

const CREDIT_TEXT = 'Contains public sector information licensed under the Open Government Licence v3.0';

/** Exact match or a real subdomain — never a naive .includes()/startsWith(). */
function isAllowedHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h) return false;
  return ALLOWED_HOSTS.some(base => h === base || h.endsWith('.' + base));
}

/** Parses the url, requires https, requires an allowlisted host. Throws, never returns false. */
function assertAllowedHost(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { throw new Error('not_a_url'); }
  if (u.protocol !== 'https:') throw new Error('not_https');
  if (!isAllowedHost(u.hostname)) throw new Error('host_not_allowed');
  return u;
}

/** Reads a fetch Response body with a hard byte cap, never trusting Content-Length alone. */
async function readCapped(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    // Fallback path (should not happen under Node's built-in fetch, but a
    // missing streaming body must not silently skip the cap).
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('too_large');
    return buf.toString('utf8');
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* best effort */ }
      throw new Error('too_large');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One hop of the manual-redirect fetch, re-checking the allowlist at every hop. */
async function fetchOnce(url, redirectsLeft) {
  const u = assertAllowedHost(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(u.toString(), {
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'User-Agent': 'WrenNestReader/1.0 (+https://example-nursery.co.uk; staff reading corner)',
        'Accept': 'text/html',
      },
    });
  } finally {
    clearTimeout(timer);
  }

  if (res.status >= 300 && res.status < 400) {
    if (redirectsLeft <= 0) throw new Error('too_many_redirects');
    const loc = res.headers.get('location');
    if (!loc) throw new Error('redirect_without_location');
    const next = new URL(loc, u); // resolves a relative Location against the current url
    assertAllowedHost(next.toString()); // re-check BEFORE following — a redirect off gov.uk stops here
    return fetchOnce(next.toString(), redirectsLeft - 1);
  }
  if (!res.ok) throw new Error('upstream_status_' + res.status);

  const html = await readCapped(res, MAX_BYTES);
  return { finalUrl: u.toString(), html };
}

/**
 * Pulls the <main> element's inner HTML (falls back to <body> if a page has
 * no <main>) and a title (<h1>, else <title>). htmlparser2 does the DOM-ish
 * parsing; the actual safety work is sanitizeHtml() below, not this function.
 *
 * GOV.UK pages link internally with root-relative hrefs ("/government/...").
 * Left alone, those would resolve against WREN'S OWN origin once rendered
 * inside Nest (a broken 404, not a security hole, but wrong) — so every link
 * in scope is rewritten to an absolute URL against `baseUrl` before
 * sanitizing. sanitize-html's https-only scheme check still applies AFTER
 * this resolution, so a relative link that resolves to a non-https address
 * is still stripped.
 */
function extractMain(html, baseUrl) {
  const doc = parseDocument(html);
  const first = (tag) => DomUtils.getElementsByTagName(tag, doc, true, 1)[0] || null;
  const h1 = first('h1');
  const titleTag = first('title');
  const text = (el) => (el ? DomUtils.textContent(el) : '');
  const title = (text(h1) || text(titleTag) || '').trim();

  let scope = first('main') || first('body');
  if (!scope) { // a bare fragment with neither: everything except the page title
    if (titleTag) DomUtils.removeElement(titleTag);
    scope = doc;
  }

  for (const el of DomUtils.getElementsByTagName('a', scope, true)) {
    const href = DomUtils.getAttributeValue(el, 'href');
    if (href === undefined) continue;
    try {
      el.attribs.href = new URL(href, baseUrl).toString();
    } catch {
      delete el.attribs.href; // an unparsable href is dropped, not guessed at
    }
  }

  return { title, rawHtml: DomUtils.getInnerHTML(scope) || '' };
}

/**
 * The conservative allowlist per the brief: headings, paragraphs, lists,
 * links (href/title only, https scheme only), bold/italic, blockquote, and
 * tables. <img> is deliberately NOT in the list — GOV.UK pages reference
 * their own CDN with relative/absolute paths, and building a second
 * image-proxy for that (on top of the one Part B needs for
 * images.ctfassets.net) is out of scope for this build; stripping <img>
 * outright is the simplest safe choice. sanitize-html drops <script>/<style>
 * and every event-handler attribute by default when they are not in the
 * allowlist — verified by the "no <script> survives" check in this build's
 * test run (see the build notes).
 */
function sanitizeOgl(rawHtml) {
  return sanitizeHtml(rawHtml, {
    allowedTags: [
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'ul', 'ol', 'li',
      'a', 'strong', 'em', 'b', 'i', 'blockquote',
      'table', 'thead', 'tbody', 'tr', 'td', 'th',
    ],
    allowedAttributes: { a: ['href', 'title'] },
    allowedSchemes: ['https'],
    transformTags: {
      a: sanitizeHtml.simpleTransform('a', { target: '_blank', rel: 'noopener noreferrer' }, true),
    },
  });
}

async function getCachedRow(url) {
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT url, host, title, body_html, credit_text, fetched_at FROM ogl_page_cache WHERE url = $1`,
      [url]);
    return rows[0] || null;
  } catch (e) {
    if (e && e.code === '42P01') return null; // b582 migration not applied to this db yet
    throw e;
  }
}

async function saveCachedRow(url, host, title, bodyHtml) {
  try {
    const db = getPool();
    await db.query(`
      INSERT INTO ogl_page_cache (url, host, title, body_html, credit_text, fetched_at)
      VALUES ($1,$2,$3,$4,$5, now())
      ON CONFLICT (url) DO UPDATE SET
        host = EXCLUDED.host, title = EXCLUDED.title, body_html = EXCLUDED.body_html,
        credit_text = EXCLUDED.credit_text, fetched_at = EXCLUDED.fetched_at`,
      [url, host, title || null, bodyHtml, CREDIT_TEXT]);
  } catch (e) {
    if (e && e.code === '42P01') return; // migration not applied — serve uncached rather than crash
    console.error('[b582] ogl_page_cache write failed:', e.message);
  }
}

/**
 * The one exported entry point. See the file header for who may call this
 * and with what. Returns { title, bodyHtml, credit, sourceUrl }.
 */
async function fetchOglPage(url) {
  const u = assertAllowedHost(url); // re-asserted here even though both callers already checked

  const cached = await getCachedRow(u.toString());
  if (cached && (Date.now() - new Date(cached.fetched_at).getTime()) < CACHE_MS) {
    return { title: cached.title, bodyHtml: cached.body_html, credit: cached.credit_text, sourceUrl: u.toString(), cached: true };
  }

  const { html, finalUrl } = await fetchOnce(u.toString(), MAX_REDIRECTS);
  const { title, rawHtml } = extractMain(html, finalUrl);
  const bodyHtml = sanitizeOgl(rawHtml);

  await saveCachedRow(u.toString(), u.hostname, title, bodyHtml);

  return { title, bodyHtml, credit: CREDIT_TEXT, sourceUrl: u.toString(), cached: false };
}

module.exports = {
  fetchOglPage,
  isAllowedHost,
  assertAllowedHost,
  ALLOWED_HOSTS,
  CREDIT_TEXT,
  _test: { extractMain, sanitizeOgl },
};
