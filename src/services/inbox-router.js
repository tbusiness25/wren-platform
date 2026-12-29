'use strict';

const sovereign = require('../lib/sovereign-model');
const { safe } = require('../lib/inbox-redact');

const LANES = ['reply-now', 'delegate-to-ayla', 'schedule', 'waiting-on-someone-else', 'no-action'];
const URGENCIES = ['red', 'amber', 'green'];

const FORCE_PATTERNS = [
  { key: 'safeguarding', re: /\b(safeguard\w*|child protection|social (?:worker|services)|section 47|welfare concern|early help|bruis\w+|unexplained (?:mark|injury)|neglect|abuse|allegation against|made a disclosure|disclosed (?:to|that|something)|disclosure (?:about|from|regarding|concerning)|barred list|barring decision|unsuitable to work with children)\b/i },
  // Acronyms, CASE-SENSITIVE and deliberately separate. Under /i, `\bCAF\b`
  // matches "caf", `\bCIN\b` matches "cin", and `\bMASH\b` matches a recipe.
  // These only mean what they mean in capitals.
  { key: 'safeguarding', re: /\b(LADO|MASH|CAF|CIN meeting|CP plan|DSL|s47)\b/ },
  { key: 'medical',      re: /\b(medic(?:ine|ation|al)|prescri\w+|epi[-\s]?pen|anaphyla\w+|seizure|epilep\w+|asthma|inhaler|ambulance|A&?E|hospital|999|first aid|head injury|choking|unconscious|temperature of|febrile)\b/i },
  { key: 'allergy',      re: /\b(allerg\w+|allergen|intoleran\w+|anaphyla\w+|nut[-\s]?free|dairy[-\s]?free|coeliac|celiac|dietary requirement)\b/i },
  // NOTE the \w* on complain: `complain\w+` demands a suffix, so it matched
  // "complaint" and "complaining" but NOT a bare "complain" — and "I do not want
  // to complain as such, but..." is precisely how a real complaint opens.
  // Caught by the bypass test, 2026-08-26.
  { key: 'complaint',    re: /\b(complain\w*|formal complaint|escalat\w+|ombudsman|solicitor|legal action|negligen\w+|unacceptable|unhappy (?:with|about)|disgust\w+|rais\w+ (?:this|it) (?:formally|with)|report(?:ing)? (?:you|this) to|Ofsted (?:complaint|concern|referral))\b/i },
];

const FORCE_REASON = {
  safeguarding: 'Safeguarding language — routed by rule, not by the model, and never downgraded.',
  medical:      'Medical or medication content — routed by rule, not by the model, and never downgraded.',
  allergy:      'Allergy or dietary-safety content — routed by rule, not by the model, and never downgraded.',
  complaint:    'Reads as a complaint — routed by rule so it cannot be triaged away.',
};

/**
 * Does this item bypass the model? Runs before any classification.
 * @param {{subject?:string, body?:string, snippet?:string}} item
 * @returns {{lane:string, urgency:string, reason:string, key:string}|null}
 */
function forceLane(item) {
  const hay = [item.subject, item.snippet, item.body, item.category, item.topic]
    .filter(Boolean).join('\n');
  if (!hay) return null;
  for (const p of FORCE_PATTERNS) {
    if (p.re.test(hay)) {
      return { lane: 'reply-now', urgency: 'red', key: p.key, reason: FORCE_REASON[p.key] };
    }
  }
  return null;
}

const LANE_FROM_LABEL = [
  // He filed these as "I must do this". They are work, and work gets a slot.
  ['1. TO DO/Post holiday/UCheck', 'schedule'],
  ['1. TO DO/Post holiday',        'schedule'],
  ['1. TO DO/DBS',                 'schedule'],
  ['1. TO DO',                     'schedule'],
  // Already delegated by hand — this is the lane's ground truth.
  ['2. the admissions lead to respond',          'delegate-to-ayla'],
  // Parents expect an answer from a person.
  ['Parents/Current',              'reply-now'],
  ['Parents/Prospective',          'reply-now'],
  ['Parents/Confirmed Baby 27',    'schedule'],
  ['Parents/Confirmed PS 26',      'schedule'],
  ['Parents',                      'reply-now'],
  // Staff: notifications are FYI, statements and new starters are not.
  ['Staff/HR Notifications',       'no-action'],
  ['Staff/Incident statements',    'reply-now'],
  ['Staff/New staff/Work Ex',      'schedule'],
  ['Staff/Sent to Staff@',         'no-action'],
  ['Staff',                        'schedule'],
  // Money in and money out. Bills are scheduled work; debts are chases.
  ['Admin / Bills/INSURANCE',      'schedule'],
  ['Admin / Bills/Purchases',      'schedule'],
  ['Admin / Bills/Systems',        'schedule'],
  ['Admin / Bills',                'schedule'],
  ['Financial / Banking/DEBTS',    'waiting-on-someone-else'],
  ['Financial / Banking',          'schedule'],
  // Statutory correspondence carries dates.
  ['Government/HMRC Audit',        'schedule'],
  ['Government/Ealing Borough',    'schedule'],
  ['Government',                   'schedule'],
  // Noise, by his own filing.
  ['Misc/Newsletters',             'no-action'],
  ['Misc/Splash & Dash',           'no-action'],
  ['Misc',                         'no-action'],
];

function laneFromLabels(labels) {
  if (!Array.isArray(labels) || !labels.length) return null;
  let best = null, bestLen = -1;
  for (const [prefix, lane] of LANE_FROM_LABEL) {
    for (const l of labels) {
      if (l === prefix && prefix.length > bestLen) { best = lane; bestLen = prefix.length; }
    }
  }
  return best;
}

/** The label that decided it — used for reporting, never for display of content. */
function decidingLabel(labels) {
  if (!Array.isArray(labels)) return null;
  let best = null, bestLen = -1;
  for (const [prefix] of LANE_FROM_LABEL) {
    for (const l of labels) if (l === prefix && prefix.length > bestLen) { best = prefix; bestLen = prefix.length; }
  }
  return best;
}

// ── the deterministic classifier ────────────────────────────────────────────
// This is the fallback when the model is unavailable or unparseable, and it is
// also what makes the router honest: there is always an answer, and it is one
// anybody can read off the rules.
const BULK_RE = /\b(unsubscribe|newsletter|no[-\s]?reply|noreply|do not reply|webinar|marketing|promotion|special offer|view (?:this )?in browser)\b/i;
const AWAIT_RE = /\b(we will|will be in touch|awaiting|pending|has been (?:raised|logged|received)|your (?:ticket|case|reference)|under review|we have received|processing your)\b/i;
const DEADLINE_RE = /\b(deadline|due (?:by|on)|expires?|by (?:the )?\d{1,2}(?:st|nd|rd|th)?\s+\w+|closing date|final notice|last chance to|must be (?:submitted|returned) by)\b/i;
const QUICK_RE = /\b(quick question|can you confirm|just checking|is it ok|what time|are you open|do you have (?:any )?(?:spaces?|availability)|could you let me know)\b/i;

/**
 * A verdict from rules alone. Never throws, never returns null.
 * @param {object} item
 * @returns {object} verdict
 */
function ruleVerdict(item) {
  const forced = forceLane(item);
  if (forced) {
    return verdict({
      lane: forced.lane, urgency: forced.urgency, who: 'toby',
      deadline: null,
      suggested_action: 'Read it now and respond today. This was routed by rule, not by judgement.',
      draft_reply: null, confidence: 1,
      source: 'rule-forced', forced: true, forced_reason: forced.reason, forced_key: forced.key,
    });
  }

  const hay = [item.subject, item.snippet, item.body].filter(Boolean).join('\n');
  const labelLane = laneFromLabels(item.labels);
  const ageDays = item.age_days == null ? null : Number(item.age_days);

  if (labelLane) {
    return verdict({
      lane: labelLane,
      urgency: labelLane === 'reply-now' ? (ageDays != null && ageDays > 3 ? 'red' : 'amber')
             : labelLane === 'no-action' ? 'green' : 'amber',
      who: labelLane === 'delegate-to-ayla' ? 'ayla' : 'toby',
      deadline: null,
      suggested_action: `Filed under "${decidingLabel(item.labels)}" — treated as ${labelLane}.`,
      draft_reply: null,
      confidence: 0.8,
      source: 'rule-label',
    });
  }

  if (item.list_id || BULK_RE.test(hay)) {
    return verdict({ lane: 'no-action', urgency: 'green', who: 'nobody', deadline: null,
      suggested_action: 'Bulk or marketing mail — filter it rather than reading it.',
      draft_reply: null, confidence: 0.7, source: 'rule-bulk' });
  }
  if (item.last_direction === 'out' || item.answered) {
    return verdict({ lane: 'waiting-on-someone-else', urgency: 'green', who: 'them', deadline: null,
      suggested_action: 'You answered last — nothing to do until they come back.',
      draft_reply: null, confidence: 0.75, source: 'rule-answered' });
  }
  if (AWAIT_RE.test(hay)) {
    return verdict({ lane: 'waiting-on-someone-else', urgency: 'green', who: 'them', deadline: null,
      suggested_action: 'They said they would come back to you. Set a chase date and drop it.',
      draft_reply: null, confidence: 0.6, source: 'rule-awaiting' });
  }
  if (item.kind === 'enquiry' && !item.answered) {
    return verdict({ lane: 'reply-now', urgency: ageDays != null && ageDays > 2 ? 'red' : 'amber',
      who: 'toby', deadline: null,
      suggested_action: 'An unanswered enquiry is a lost place. Reply or hand it to the deputy today.',
      draft_reply: null, confidence: 0.85, source: 'rule-enquiry' });
  }
  if (QUICK_RE.test(hay)) {
    return verdict({ lane: 'reply-now', urgency: 'amber', who: 'toby', deadline: null,
      suggested_action: 'Short factual question — answer it in one line now.',
      draft_reply: null, confidence: 0.65, source: 'rule-quick' });
  }
  if (DEADLINE_RE.test(hay)) {
    return verdict({ lane: 'schedule', urgency: 'amber', who: 'toby', deadline: null,
      suggested_action: 'Carries a date. Put it in the diary rather than the inbox.',
      draft_reply: null, confidence: 0.6, source: 'rule-deadline' });
  }
  if (item.last_direction === 'in' && ageDays != null && ageDays > 7) {
    return verdict({ lane: 'schedule', urgency: 'amber', who: 'toby', deadline: null,
      suggested_action: 'Inbound and more than a week old — decide now whether it is ever getting done.',
      draft_reply: null, confidence: 0.5, source: 'rule-stale' });
  }
  return verdict({ lane: 'schedule', urgency: 'amber', who: 'toby', deadline: null,
    suggested_action: 'No rule matched confidently — look at it once and decide.',
    draft_reply: null, confidence: 0.3, source: 'rule-default' });
}

// ── the model path ──────────────────────────────────────────────────────────

const SYSTEM = `You triage the inbox of the manager of a small English day nursery.
He is overwhelmed and needs direction, not analysis. Assign exactly one lane.

LANES, and the kinds of thing that belong in each
- "reply-now": a parent (current or prospective) asking something; an enquiry about
  a place; anything about a child's safety, health or food; a short factual question
  he can answer in one line.
- "delegate-to-ayla": routine admin, supplier scheduling, or a question the deputy
  manager can answer without him. He only needs to forward it.
- "schedule": real work that needs a slot in the diary — bills and invoices to pay,
  insurance and subscription renewals, purchases, council and HMRC correspondence,
  DBS and staff vetting paperwork, recruitment, anything with a form to complete.
- "waiting-on-someone-else": he has already acted and is waiting on a reply, a
  delivery, a refund, a decision or a debt to be paid.
- "no-action": marketing, newsletters, automated notifications, receipts filed for
  the record, and anything that closed itself.

Most mail in this inbox is NOT a newsletter. Only choose "no-action" when the
message genuinely asks nothing of the setting. A bill, a government letter or a
form to complete is "schedule", not "no-action" — it is work he has not done yet.

RULES
- urgency is "red", "amber" or "green".
- who is "toby", "ayla", "them" or "nobody".
- deadline is an ISO date (YYYY-MM-DD) only if the text states or clearly implies one, else null.
- suggested_action is ONE imperative sentence, under 20 words, telling him what to do.
- draft_reply is a short reply he could send, or null when no reply is needed. It is a DRAFT and will never be sent automatically.
- confidence is 0 to 1.
- Never invent facts. If you do not know, say so in suggested_action and lower confidence.

Reply with a single JSON object and nothing else.`;

function buildPrompt(item) {
  const lines = [];
  lines.push(`Item type: ${item.kind || 'email'}`);
  if (item.age_days != null) lines.push(`Age: ${Math.round(item.age_days)} days since the last message`);
  if (item.last_direction) lines.push(`Last message direction: ${item.last_direction === 'in' ? 'from them (unanswered)' : 'from us'}`);
  if (item.msg_count != null) lines.push(`Messages in thread: ${item.msg_count}`);
  if (item.from_domain) lines.push(`Sender domain: ${item.from_domain}`);
  if (item.list_id) lines.push('This is bulk/list mail.');
  if (item.subject) lines.push(`Subject: ${item.subject}`);
  if (item.snippet) lines.push(`Opening text: ${item.snippet}`);
  if (item.body) lines.push(`Body:\n${String(item.body).slice(0, 4000)}`);
  lines.push('', 'JSON keys: lane, urgency, who, deadline, suggested_action, draft_reply, confidence');
  return lines.join('\n');
}

/** Coerce anything the model returned into a verdict we are willing to store. */
function verdict(v = {}) {
  const lane = LANES.includes(v.lane) ? v.lane : 'schedule';
  let urgency = URGENCIES.includes(v.urgency) ? v.urgency : null;
  if (!urgency) urgency = lane === 'reply-now' ? 'red' : lane === 'no-action' ? 'green' : 'amber';
  let conf = Number(v.confidence);
  if (!isFinite(conf)) conf = 0.4;
  conf = Math.max(0, Math.min(1, conf));
  let deadline = null;
  if (v.deadline && /^\d{4}-\d{2}-\d{2}$/.test(String(v.deadline))) deadline = String(v.deadline);
  const who = ['toby', 'ayla', 'them', 'nobody'].includes(v.who) ? v.who
            : lane === 'delegate-to-ayla' ? 'ayla'
            : lane === 'waiting-on-someone-else' ? 'them'
            : lane === 'no-action' ? 'nobody' : 'toby';
  return {
    lane, urgency, who, deadline,
    suggested_action: trim(v.suggested_action, 220) || 'Look at it once and decide.',
    draft_reply: v.draft_reply ? trim(v.draft_reply, 1500) : null,
    confidence: conf,
    source: v.source || 'model',
    forced: v.forced === true,
    forced_reason: v.forced_reason || null,
    forced_key: v.forced_key || null,
  };
}

function trim(s, max) {
  if (s == null) return null;
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

/**
 * Classify one item. The bypass runs first; the model only ever sees what the
 * bypass did not claim.
 *
 * @param {object} item
 * @param {string} item.kind        'gmail_thread'|'portal_thread'|'comms_thread'|'enquiry'
 * @param {string} item.ref         stable id within that kind
 * @param {string} [item.subject]
 * @param {string} [item.snippet]
 * @param {string} [item.body]
 * @param {string[]} [item.labels]
 * @param {string} [item.last_direction] 'in'|'out'
 * @param {number} [item.age_days]
 * @param {boolean} [item.answered]
 * @param {object} [opts]
 * @param {boolean} [opts.useModel=true]
 * @returns {Promise<object>} verdict, always
 */
async function classify(item, opts = {}) {
  // 1. The bypass. Before anything else, and not overridable.
  const forced = forceLane(item);
  if (forced) {
    const v = ruleVerdict(item);
    v.model = null;
    return v;
  }

  if (opts.useModel === false) {
    const v = ruleVerdict(item);
    v.model = null;
    return v;
  }

  // 2. The local model. Two attempts inside generateJSON, then rules.
  try {
    const r = await sovereign.generateJSON({
      system: SYSTEM,
      prompt: buildPrompt(item),
      model: opts.model,
      temperature: 0,
      numPredict: 450,
    });
    if (r.ok) {
      const v = verdict(Object.assign({}, r.value, { source: 'model' }));
      v.model = opts.model || sovereign.MODEL;
      // A model verdict of very low confidence is worth less than a rule that
      // matched cleanly, so the rules get the last word in that one case.
      if (v.confidence < 0.25) {
        const rv = ruleVerdict(item);
        if (rv.confidence > v.confidence) { rv.model = v.model; rv.source = 'rule-lowconf'; return rv; }
      }
      return v;
    }
    const v = ruleVerdict(item);
    v.model = null;
    v.source = 'rule-badjson';
    return v;
  } catch (e) {
    // A REFUSED/unreachable host must surface, not be silently downgraded —
    // otherwise "the sovereign model was down for a week" looks like a clean run.
    if (/REFUSED/.test(e.message)) throw e;
    const v = ruleVerdict(item);
    v.model = null;
    v.source = 'rule-modeldown';
    v.note = safe(e.message, { max: 120 });
    return v;
  }
}

function agreementRate(rows) {
  const byLane = {};
  let n = 0, agree = 0;
  for (const r of rows) {
    const truth = laneFromLabels(r.labels);
    if (!truth) continue;
    n++;
    byLane[truth] = byLane[truth] || { n: 0, agree: 0, confused_with: {} };
    byLane[truth].n++;
    if (r.predicted === truth) { agree++; byLane[truth].agree++; }
    else byLane[truth].confused_with[r.predicted] = (byLane[truth].confused_with[r.predicted] || 0) + 1;
  }
  return {
    scored: n,
    agreed: agree,
    rate: n ? +(agree / n).toFixed(4) : null,
    per_lane: byLane,
  };
}

module.exports = {
  LANES, URGENCIES, FORCE_PATTERNS, LANE_FROM_LABEL,
  classify, ruleVerdict, forceLane, laneFromLabels, decidingLabel,
  agreementRate, verdict, buildPrompt,
};
