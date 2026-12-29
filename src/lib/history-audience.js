'use strict';

const ai = require('./ai-models');

const FAST_MODEL = process.env.HISTORY_CLASSIFIER_FAST_MODEL || ai.modelFor('fast');   // b720: the 4B fast lane, settings local_model_fast
const CONFIRM_ROLE = 'default'; // rides on purpose 'summarise' in src/lib/ai-models.js (b333, b720)

// A cheap pre-filter, deliberately narrow (the model stage is the real
// classifier) — catches the clearest "always toby" cases without a model
// round trip at all.
const ALWAYS_TOBY_RE = [
  /\b(xero|payroll|invoic\w*|bank feed|bank reconcil\w*|hmrc|paye\b|vat\b|p&l\b|profit and loss|investor|funding round|pricing tier|sku pricing|commercial plan|wages?\b|salary|£\s?\d)/i,
  /\b(vulnerab\w*|exploit(?:ed|ation)?|breach(?:ed)?|pin_hash|jwt_secret|api[_ ]key|password|secret rotat\w*|security (flaw|hole|weakness))\b/i,
];

// A chunk matching this AND a named colleague (buildStaffNameGuard) is
// named-individual HR casework, not a general staffing-level decision.
const HR_FLAVOUR_RE = /\b(written warning|verbal warning|disciplinary|grievance|performance (review|issue|concern)|capability (process|procedure)|probation (review|fail)|pay rise|sick(ness)? (note|record)|occupational health|suspend(ed|sion)?|dismissal|resign(ed|ation)|maternity|paternity leave)\b/i;

function classifyPrompt(text) {
  return `Classify the following note as either "leadership" or "toby".

"leadership" means it is about Wren the software product/system in general, or the nursery in general — policies, routines, rooms, menus, staffing levels, or rota/recruitment decisions in general — with NO specific named child, parent or family, NO named individual staff member's personal/HR situation, NO money/finance detail, and NO security secret or weakness.

"toby" means everything else: anything naming or identifying a child, parent or family; any money/fees/bank/Xero/payroll/pricing/investor detail; any named-staff HR matter (warning, performance, pay, sickness, casework); the owner's personal life or home infrastructure; or any security weakness or secret.

If you are not sure, answer "toby".

Reply with ONLY a JSON object, nothing else: {"audience": "leadership"} or {"audience": "toby"}.

NOTE:
"""
${text.slice(0, 1600)}
"""`;
}

/** Strips <think> blocks (qwen3) and pulls the audience value out, strictly. */
function parseAudienceJson(raw) {
  const cleaned = String(raw || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  const m = cleaned.match(/"audience"\s*:\s*"(leadership|toby)"/i);
  return m ? m[1].toLowerCase() : null;
}

async function askModel(model, text, timeoutMs) {
  try {
    const res = await fetch(`${ai.host()}/api/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model, stream: false, think: false,
        messages: [{ role: 'user', content: classifyPrompt(text) }],
        options: { temperature: 0, num_ctx: ai.ctxFor(model) },   // b720: the size THIS model is resident at (the 4B sits at 65536; 32768 reloaded it)
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const j = await res.json();
    return parseAudienceJson(j && j.message && j.message.content);
  } catch (_) {
    return null; // timeout/network error — caller fails closed
  }
}

/**
 * Classify one chunk. `guards.familyGuard` is reading-room-scan.js's
 * buildGuard() (child/parent/family names), `guards.staffGuard` is
 * buildStaffNameGuard() below. Both optional — a missing guard just skips
 * that one check; the model stage and the keyword pre-filter still run.
 * @returns {Promise<{audience: 'toby'|'leadership', reason: string}>}
 */
async function classifyChunk(text, guards = {}) {
  const t = String(text || '');

  for (const re of ALWAYS_TOBY_RE) {
    if (re.test(t)) return { audience: 'toby', reason: 'money_or_security_keyword' };
  }

  if (guards.familyGuard) {
    try {
      const g = guards.familyGuard.check(t);
      if (g && g.hit) return { audience: 'toby', reason: `family_guard_${g.reason}` };
    } catch (_) { return { audience: 'toby', reason: 'family_guard_error' }; }  // b587 review: fail closed
  }

  if (guards.staffGuard && guards.staffGuard.unavailable) return { audience: 'toby', reason: 'staff_guard_unavailable' };  // b587 review: fail closed
  if (guards.staffGuard && HR_FLAVOUR_RE.test(t) && guards.staffGuard.test(t)) {
    return { audience: 'toby', reason: 'named_staff_hr' };
  }

  const fast = await askModel(FAST_MODEL, t, 12000);
  if (fast !== 'leadership') {
    return { audience: 'toby', reason: fast === 'toby' ? 'fast_pass_toby' : 'fast_pass_unparseable' };
  }

  const confirm = await askModel(ai.model(CONFIRM_ROLE), t, 20000);
  if (confirm === 'leadership') return { audience: 'leadership', reason: 'confirmed_by_27b' };
  return { audience: 'toby', reason: confirm === 'toby' ? 'confirm_disagreed' : 'confirm_unparseable' };
}

async function buildStaffNameGuard(db) {
  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT first_name, last_name, preferred_name FROM staff WHERE id <> 1 AND first_name IS NOT NULL AND last_name IS NOT NULL`
    ));
  } catch (e) {
    return { test: () => false, unavailable: true };
  }
  const escape = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [];
  for (const r of rows) {
    if (r.first_name && r.last_name) patterns.push(`${escape(r.first_name)}\\s+${escape(r.last_name)}`);
    if (r.preferred_name && r.last_name && r.preferred_name !== r.first_name) {
      patterns.push(`${escape(r.preferred_name)}\\s+${escape(r.last_name)}`);
    }
    if (r.first_name && r.first_name.length > 2) patterns.push(escape(r.first_name));
    if (r.preferred_name && r.preferred_name.length > 2) patterns.push(escape(r.preferred_name));
  }
  if (!patterns.length) return { test: () => false };
  const re = new RegExp(`\\b(${patterns.join('|')})\\b`, 'i');
  return { test: (text) => re.test(String(text || '')) };
}

module.exports = { classifyChunk, buildStaffNameGuard, ALWAYS_TOBY_RE, HR_FLAVOUR_RE, FAST_MODEL, CONFIRM_ROLE };
