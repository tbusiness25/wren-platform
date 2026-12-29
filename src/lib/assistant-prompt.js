'use strict';
// Hermes (hermes-work) system prompt as ordered sections. 14 Dec 2026 — decision
// wren-docs/decisions/2026-12-14-hermes-is-the-pa.md. Shared by src/routes/assistant-prompt.js
// and mirrored (same patterns) in scripts/hermes/prompt-sync.sh. A secret never lives in a prompt.

// Returns a plain-English reason, or null when the text is clean.
function scanForSecrets(text) {
  const t = String(text == null ? '' : text);
  if (/eyJ[A-Za-z0-9_-]{10,}/.test(t)) return 'It looks like it contains a token (a long string starting eyJ). Put secrets in Hermes\'s environment, not in the prompt, and name the variable instead.';
  if (/[A-Fa-f0-9]{32,}/.test(t)) return 'It contains a very long hex string that looks like a key. Put secrets in the environment and name the variable instead.';
  const runs = t.match(/[A-Za-z0-9+_=-]{32,}/g) || [];
  for (const r of runs) if (/[a-z]/.test(r) && /[A-Z]/.test(r) && /[0-9]/.test(r)) return 'It contains a long random-looking string that looks like a key or token. Put secrets in the environment and name the variable instead.';
  if (/(password|passwd|secret|token|api[_ -]?key)\s*[:=]\s*[^\s`)(]{6,}/i.test(t)) return 'It looks like a password, token, secret or API key followed by its value. Name the environment variable instead, never the value.';
  if (/[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i.test(t)) return 'It contains a web address with a user name and password in it. Remove the login from the address.';
  return null;
}

function compose(title, sections) {
  const out = ['# ' + (title || 'Hermes')];
  for (const s of sections) out.push('', '## ' + s.title, '', String(s.body || '').trim());
  return out.join('\n') + '\n';
}

module.exports = { scanForSecrets, compose };
