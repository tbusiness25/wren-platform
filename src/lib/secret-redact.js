'use strict';
/**
 * secret-redact.js — b549 (2026-11-04). Strip anything credential-shaped before
 * it is embedded into the toby_history_v1 corpus.
 *
 * No secret-scrubbing module existed anywhere in this repo before this one
 * (checked: grep for sk-/ghp_/AKIA/JWT patterns across every .js file found
 * nothing). This is written from scratch, deliberately narrow in scope — it is
 * NOT a general PII redactor (see src/lib/name-redact.js / wren-chat/redact.js
 * for that, and src/lib/reading-room-scan.js's buildGuard() for the family-name
 * guard this ingest script also runs). This module only looks for things that
 * are CREDENTIALS, not personal data: API keys, tokens, passwords, and the
 * literal value of every .env variable on this machine.
 *
 * TWO LAYERS, deliberately redundant:
 *  1. PATTERN layer — shapes that are credential-like regardless of what .env
 *     says (sk-, ghp_, xox[a-z], AKIA, a JWT, "Bearer ...", a password=/PASSWORD=
 *     line, a bare 32+ char hex/base64 run). Catches a key that was never put in
 *     an .env file, or one rotated since.
 *  2. VALUE layer — the exact, literal value of every variable in every .env
 *     file under the given roots, loaded in-process and matched verbatim. This
 *     is what catches a short, human-looking secret (a 6-digit webhook secret, a
 *     plain-English Telegram bot name-token) that no pattern would flag.
 *
 * The caller passes `envRoots` (directories to scan for .env* files) — this
 * module never prints or returns an env value, only redacts occurrences of it.
 */

const fs = require('fs');
const path = require('path');

// b638 (2026-11-25): every pattern carries a KIND label so the ingest can log
// "what was removed" as counts per kind (never the matched text). PATTERNS stays
// exported as the bare RegExp list for the existing callers/tests.
const LABELLED = [
  // A PEM private key block, whole — first, so its base64 body is not chewed up
  // piecemeal by the generic patterns below. Also a truncated block (BEGIN with
  // no END) up to the next blank line.
  ['private_key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g],
  ['private_key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\n]*(?:\n(?!\s*\n)[^\n]*)*/g],
  // Provider-prefixed API keys.
  ['api_key', /\bsk-[A-Za-z0-9_-]{16,}\b/g],                       // OpenAI/Anthropic-style
  ['api_key', /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g],
  ['api_key', /\bghp_[A-Za-z0-9]{20,}\b/g],                        // GitHub personal access token
  ['api_key', /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g],
  ['api_key', /\bgh[ousr]_[A-Za-z0-9]{20,}\b/g],                   // other GitHub token kinds (b638)
  ['api_key', /\bxox[a-z]-[A-Za-z0-9-]{10,}\b/g],                  // Slack tokens (b638: any xox? prefix)
  ['api_key', /\bAKIA[0-9A-Z]{12,}\b/g],                           // AWS access key id
  ['api_key', /\bAIza[0-9A-Za-z_-]{30,}\b/g],                      // Google API key (b638)
  ['api_key', /\bgsk_[A-Za-z0-9]{20,}\b/g],                        // Groq (b638)
  ['api_key', /\b[0-9]{8,10}:[A-Za-z0-9_-]{30,40}\b/g],            // Telegram bot token shape (id:secret)
  // A JWT: three base64url segments separated by dots.
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  // An Authorization header value, whatever scheme.
  ['bearer', /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{12,}\b/gi],
  // A line that assigns a password/secret/token-shaped variable. b638: the name
  // prefix is optional, so a bare `PASSWORD=...` / `password: ...` is caught too
  // (before, the name had to have at least one character in front of the keyword).
  // A short plain number is left alone ("max_tokens=4096" is not a secret).
  ['assignment', /\b([A-Za-z0-9_]*(PASSWORD|PASSWD|SECRET|API_KEY|APIKEY|TOKEN|PRIVATE_KEY)[A-Za-z0-9_]*)\s*[=:]\s*(?!\d{1,5}(?![A-Za-z0-9]))\S+/gi],
  // A URL with credentials in it: scheme://user:password@host (b638).
  ['url_credentials', /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+):[^\s@/]+@/gi],
  ['long_hex', /\b[A-Fa-f0-9]{32,}\b/g],
  ['long_base64', /\b[A-Za-z0-9+/]{43,}={0,2}(?![A-Za-z0-9+/=])/g],   // 43+ = 32+ raw bytes
  // b638: a 32–42 character run is a secret only when it LOOKS random — digits,
  // upper and lower case all present, and not a file path (see looksRandom()).
  // Without that test, every long path and camelCase name in a build transcript
  // would be blanked and the history would be useless to search.
  ['long_base64', /\b[A-Za-z0-9+/_-]{32,42}(?![A-Za-z0-9+/=_-])/g, 'random_only'],
];

/** True when a 32–42 char run looks like key material rather than a path or a name. */
function looksRandom(s) {
  if (!/[0-9]/.test(s) || !/[a-z]/.test(s) || !/[A-Z]/.test(s)) return false;
  if ((s.match(/\//g) || []).length >= 2) return false;            // a path
  if ((s.match(/[_-]/g) || []).length >= 3) return false;          // a slug / file name
  if ((s.match(/[0-9]/g) || []).length < 3) return false;          // camelCase with a version digit
  return true;
}

const PATTERNS = LABELLED.map((p) => p[1]);

const REPLACEMENT = '[REDACTED]';

/**
 * Load every KEY=VALUE pair from every .env* file under `roots`, recursively,
 * skipping node_modules. Returns a Set of non-trivial values (length >= 6) —
 * short/common values (e.g. "true", "3000") are excluded so they do not turn
 * into false-positive redactions across the whole corpus.
 * @param {string[]} roots
 * @returns {Set<string>}
 */
function loadEnvValues(roots) {
  const values = new Set();
  const COMMON = new Set(['true', 'false', 'null', 'undefined', 'localhost', 'production', 'development']);
  const visit = (dir, depth) => {
    if (depth > 6) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { visit(p, depth + 1); continue; }
      if (!/(^\.env|\.env$)/.test(e.name)) continue;
      let text;
      try { text = fs.readFileSync(p, 'utf8'); } catch (_) { continue; }
      for (const line of text.split('\n')) {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
        if (!m) continue;
        let v = m[2].trim();
        // Strip matching surrounding quotes only.
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        v = v.trim();
        if (v.length >= 6 && !COMMON.has(v.toLowerCase()) && !/^\d+$/.test(v)) values.add(v);
      }
    }
  };
  for (const r of roots) visit(r, 0);
  return values;
}

/**
 * Redact `text`. Returns { text, hits } — hits is a count only, never the
 * matched substrings (the whole point is that this module itself must not be
 * the thing that logs a secret).
 * @param {string} text
 * @param {Set<string>} [envValues] from loadEnvValues() — optional
 * @returns {{text: string, hits: number, kinds: Object<string, number>}}
 */
function redact(text, envValues) {
  let out = String(text || '');
  let hits = 0;
  const kinds = {};
  const bump = (k, n = 1) => { hits += n; kinds[k] = (kinds[k] || 0) + n; };
  for (const [kind, re, mode] of LABELLED) {
    out = out.replace(re, (m, g1) => {
      if (mode === 'random_only' && !looksRandom(m)) return m;
      bump(kind);
      // Keep the scheme://user part of a credentialled URL; only the password goes.
      if (kind === 'url_credentials') return `${g1}:${REPLACEMENT}@`;
      return REPLACEMENT;
    });
  }
  if (envValues && envValues.size) {
    for (const v of envValues) {
      if (!out.includes(v)) continue;
      // Literal, non-regex replace — env values may contain regex metacharacters.
      const parts = out.split(v);
      bump('env_value', parts.length - 1);
      out = parts.join(REPLACEMENT);
    }
  }
  // `kinds` (b638) is counts per kind only — never the matched text.
  return { text: out, hits, kinds };
}

module.exports = { redact, loadEnvValues, PATTERNS, REPLACEMENT, looksRandom };
