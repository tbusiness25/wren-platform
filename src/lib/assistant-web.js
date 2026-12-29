'use strict';
/**
 * assistant-web.js — b618 (2026-11-25). The Wren Assistant's two windows onto the
 * public web: a search and a page fetch. Both run HERE, on the Wren server, so the
 * browser never shares its history, cookies or sign-ins with a third party.
 *
 * ── WHAT LEAVES THE BUILDING ────────────────────────────────────────────────
 * Only the search words and the URL being fetched. No cookies, no referrer, a
 * generic User-Agent. Before either goes out, guardQuery() refuses text that
 * contains the full name of a child on roll — the model is told not to search
 * for families, and this is the check that holds if it does anyway.
 *
 * ── WHAT CANNOT BE REACHED ──────────────────────────────────────────────────
 * This server sits on the nursery's private network next to Postgres, qdrant
 * and Ollama. assertPublicUrl() resolves the hostname and refuses loopback,
 * RFC1918, link-local and Tailscale (100.64/10) addresses, on every redirect
 * hop, so "fetch http://wren-postgres:5432" or a redirect to one is not a way in.
 *
 * Search is DuckDuckGo's HTML results page (no API key, no account). A
 * self-hosted SearXNG is the later option — see ladn-ready/logs/b618.NOTES.md.
 */

const dns = require('dns').promises;
const net = require('net');
const { getPool } = require('../db/pool');

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const MAX_BYTES = 1500 * 1024;
const TIMEOUT_MS = 12000;

function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const o = ip.split('.').map(Number);
    return o[0] === 10 || o[0] === 127 || o[0] === 0 ||
      (o[0] === 192 && o[1] === 168) ||
      (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
      (o[0] === 100 && o[1] >= 64 && o[1] <= 127) ||
      (o[0] === 169 && o[1] === 254) || o[0] >= 224;
  }
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase();
    if (s === '::1' || s === '::') return true;
    if (s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80')) return true;
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (m) return isPrivateAddress(m[1]);
    // review b618: new URL() rewrites [::ffff:127.0.0.1] as ::ffff:7f00:1, which the dotted test above never sees.
    // An IPv4-mapped, IPv4-compatible or NAT64 address in hex form is decoded and judged as the IPv4 it is.
    const hx = /^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
    if (hx) { const hi = parseInt(hx[1], 16); const lo = parseInt(hx[2], 16); return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`); }
    if (s.startsWith('::ffff:') || s.startsWith('64:ff9b:')) return true; // any other mapped shape: refuse
    return false;
  }
  return true; // not an address at all — refuse
}

/** Throws unless `raw` is an http(s) URL whose host resolves only to public addresses. */
async function assertPublicUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch (_) { throw new Error('not a URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http and https pages can be opened');
  if (u.username || u.password) throw new Error('URLs with a username or password are refused');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new Error('that address is on the private network');
  } else {
    if (!host.includes('.') || /\.(local|internal|lan|home|ts\.net)$/i.test(host) || host === 'localhost') {
      throw new Error('that host is on the private network');
    }
    const addrs = await dns.lookup(host, { all: true });
    if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) throw new Error('that host resolves to the private network');
  }
  return u;
}

async function readCapped(res) {
  const reader = res.body && res.body.getReader ? res.body.getReader() : null;
  if (!reader) return '';
  const chunks = []; let n = 0;
  while (n < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value)); n += value.length;
  }
  try { await reader.cancel(); } catch (_) { /* already closed */ }
  return Buffer.concat(chunks).toString('utf8');
}

/** GET a public page, following up to 4 redirects, each one re-checked. */
async function publicGet(url, extraHeaders) {
  let u = await assertPublicUrl(url);
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(u, {
      redirect: 'manual',
      headers: Object.assign({ 'user-agent': UA, accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5', 'accept-language': 'en-GB,en;q=0.8' }, extraHeaders || {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      u = await assertPublicUrl(new URL(res.headers.get('location'), u).toString());
      continue;
    }
    return { res, url: u.toString() };
  }
  throw new Error('too many redirects');
}

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(Number(n)); } catch (_e) { return ' '; } })
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => { try { return String.fromCodePoint(parseInt(n, 16)); } catch (_e) { return ' '; } });
}
const stripTags = (s) => decodeEntities(String(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** Readable text from an HTML document: main/article if present, scripts and chrome dropped. */
function htmlToText(html, limit = 12000) {
  let h = String(html || '');
  const title = stripTags((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(h) || [])[1] || '');
  h = h.replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  const main = /<main\b[\s\S]*?<\/main>/i.exec(h) || /<article\b[\s\S]*?<\/article>/i.exec(h);
  if (main && main[0].length > 400) h = main[0];
  else h = h.replace(/<(nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' ');
  h = h.replace(/<(h[1-6])\b[^>]*>/gi, '\n\n## ').replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|section|tr|h[1-6]|ul|ol|table|br)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n');
  const text = decodeEntities(h.replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\r\f\v]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { title, text: text.slice(0, limit), truncated: text.length > limit, length: text.length };
}

// ── the family-name guard ─────────────────────────────────────────────────
let _names = { at: 0, re: null };
async function nameGuard() {
  if (_names.re !== null && Date.now() - _names.at < 10 * 60 * 1000) return _names.re;
  let re = false;
  try {
    const { rows } = await getPool().query(
      `SELECT DISTINCT lower(trim(first_name)) f, lower(trim(last_name)) l FROM children
        WHERE first_name IS NOT NULL AND last_name IS NOT NULL AND length(trim(first_name)) > 1 AND length(trim(last_name)) > 1`);
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const parts = rows.slice(0, 3000).map((r) => `${esc(r.f)}\\s+${esc(r.l)}`);
    if (parts.length) re = new RegExp(`\\b(?:${parts.join('|')})\\b`, 'i');
  } catch (e) { console.error('[assistant-web] name guard unavailable:', e.message); }
  _names = { at: Date.now(), re };
  return re;
}
/** Throws if the text names a child on roll. Never logs the text. */
async function guardQuery(text) {
  const re = await nameGuard();
  if (re && re.test(String(text))) {
    const err = new Error('That search names a child. Searches go to a public search engine, so I will not send it. Ask without the name.');
    err.code = 'family_name';
    throw err;
  }
}

/** Web search → [{title, url, snippet}]. */
async function search(query, limit = 6) {
  const q = String(query || '').trim().slice(0, 300);
  if (!q) return [];
  await guardQuery(q);
  const { res } = await publicGet('https://html.duckduckgo.com/html/?kl=uk-en&q=' + encodeURIComponent(q));
  if (!res.ok) throw new Error(`search engine answered ${res.status}`);
  const html = await readCapped(res);
  const out = [];
  const re = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]+class="[^"]*result__a|$)/gi;
  let m;
  while ((m = re.exec(html)) && out.length < limit) {
    let href = decodeEntities(m[1]);
    const ud = /[?&]uddg=([^&]+)/.exec(href);
    if (ud) { try { href = decodeURIComponent(ud[1]); } catch (_) { /* keep */ } }
    if (href.startsWith('//')) href = 'https:' + href;
    if (!/^https?:\/\//i.test(href) || /duckduckgo\.com\/y\.js/.test(href)) continue;
    const sn = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i.exec(m[3]);
    out.push({ title: stripTags(m[2]).slice(0, 200), url: href, snippet: sn ? stripTags(sn[1]).slice(0, 400) : '' });
  }
  return out;
}

/** Fetch one public page as text. */
async function fetchPage(url, limit = 9000) {
  await guardQuery(decodeURIComponent(String(url)).replace(/[+_\-/.]/g, ' '));
  const { res, url: finalUrl } = await publicGet(url);
  if (!res.ok) throw new Error(`the page answered ${res.status}`);
  const type = String(res.headers.get('content-type') || '');
  if (!/text\/|html|xml|json/i.test(type)) throw new Error(`that is a ${type.split(';')[0] || 'binary'} file, not a page I can read`);
  const body = await readCapped(res);
  const page = /html/i.test(type) || /<html/i.test(body.slice(0, 2000)) ? htmlToText(body, limit) : { title: '', text: body.slice(0, limit), truncated: body.length > limit, length: body.length };
  return Object.assign({ url: finalUrl }, page);
}

module.exports = { search, fetchPage, htmlToText, assertPublicUrl, isPrivateAddress, guardQuery };
