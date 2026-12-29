'use strict';
/**
 * b750 — "Tell Wren what you want": plain words → rule drafts, checked against the catalogue.
 *
 * The local model only (ai.modelFor('tools') on the Ascent, num_ctx from ai.ctxFor, keep_alive -1).
 * Never a cloud model: the text is about a person's own notifications, but it can name children or
 * parents in passing ("ring me if X's mum messages"), so it stays on our own hardware.
 *
 * The model proposes; validate() in notification-rules.js decides. Anything it can't express (rules about
 * the CONTENT of a message, a named child) comes back as a caveat in plain words, not as a silent guess.
 * If the model is unreachable, a small keyword matcher does the common cases and says so.
 */
const R = require('./notification-rules');

const SYN = [
  // [regex, scope, target]
  [/sign(ing|s|ed)?[ -]?(in|out)s?|signed in|arriv|went home|depart|register/i, 'type', ['child_signed_in_out', 'staff_signed_in_out', 'child_arrived', 'child_departed']],
  [/clock(ing|s)?[ -]?(in|out)|late (in|to work)/i, 'type', ['staff_signed_in_out', 'staff_clock_forgot_in', 'staff_clock_forgot_out', 'staff_late']],
  [/observ/i, 'type', ['observation_published', 'observation_pending_review', 'observation_returned']],
  [/parent|famil|mum|dad|carer/i, 'group', ['parents']],
  [/safeguard/i, 'group', ['safeguarding']],
  [/accident|incident|injur/i, 'type', ['incident_reported', 'incident_review_requested']],
  [/medicin/i, 'type', ['medicine_given', 'medicine_due', 'medicine']],
  [/sick|absen|leave|holiday request/i, 'type', ['staff_sick', 'absence', 'leave']],
  [/rota|shift/i, 'type', ['rota_published', 'rota_changed', 'rota_open_shift']],
  [/money|fee|payment|invoice|funding|finance/i, 'group', ['money']],
  [/door ?bell|front door|gate/i, 'type', ['doorbell_pressed', 'gate_after_hours']],
  [/building|heating|repair|fridge|freezer|kitchen|camera|cctv/i, 'group', ['building']],
  [/enquir|viewing|admission|waiting list/i, 'group', ['admissions']],
  [/task|remind/i, 'group', ['tasks']],
  [/wren update|system|security check|backup/i, 'group', ['system']],
  [/call|phone|voicemail|james/i, 'group', ['calls']],
  [/diary|napp|sleep|meal|report/i, 'group', ['children']],
  [/everything( else)?|all (the )?(rest|other)|anything else/i, 'all', ['']],
];
const VERB = [
  [/hourly/i, 'digest_hourly'],
  [/(daily|once a day|end of (the )?day|summary|digest)/i, 'digest_daily'],
  [/\bring\b|call me|wake me/i, 'ring'],
  [/(don'?t|do not|never|no more|stop|without)\b.*\b(tell|notify|bother|disturb|buzz|send|alert)|\bmute\b|\bswitch off\b|\bturn off\b|\bignore\b|\bno\b/i, 'off'],
  [/quiet|silent|just (in )?(the )?list|no buzz/i, 'inbox_only'],
  [/buzz|push|tell me|notify me|let me know|alert me|want to know/i, 'push'],
];

/** The keyword matcher: splits on commas, "but", "and", ";" and maps each clause. */
function simpleParse(text) {
  const clauses = String(text || '').split(/[;.]|,|\bbut\b|\bexcept\b|\band\b(?= (?:ring|buzz|tell|don'?t|do not|put|keep|notify|let))/i).map(s => s.trim()).filter(Boolean);
  const out = [];
  for (const c of clauses) {
    const v = VERB.find(([re]) => re.test(c));
    const t = SYN.filter(([re]) => re.test(c));
    if (!v || !t.length) continue;
    for (const [, scope, targets] of t) for (const target of targets) out.push({ scope, target, delivery: v[1], why: c });
  }
  // A clause like "ring me if a parent messages about late collection" names a condition on content: say so.
  const caveats = [];
  if (/\b(if|when|about)\b.*\b(late|collect|pick ?up|ill|poorly|named|called)\b/i.test(text)) caveats.push('Wren can’t look inside a message to decide; a rule covers every message of that kind.');
  return { drafts: out, caveats };
}

function prompt(cat, areas) {
  const groups = R.GROUPS.map(g => `${g.key}: ${g.label} — ${g.blurb}`).join('\n');
  const types = cat.map(t => `${t.key} [${t.grp}]${t.locked !== 'no' ? ' LOCKED' : ''}: ${t.label}`).join('\n');
  return `You turn a nursery manager's words about their phone notifications into rules. Reply with JSON only.

Each rule: {"scope": "type"|"group"|"area"|"all", "target": <key>, "delivery": <delivery>, "quiet_from": "HH:MM"|null, "quiet_to": "HH:MM"|null, "active_days": [1-7]|null, "why": <the words it came from>}
Deliveries: ring (rings/buzzes urgently), push (buzzes the phone), inbox_only (quietly in the list, no buzz), digest_hourly (one summary each hour), digest_daily (one summary a day), off (no buzz, marked read).
"don't tell me", "stop", "mute" = off. "quietly" = inbox_only. "ring me" = ring. "tell me"/"buzz" = push. "everything else" = scope all.
Prefer a group when the words name a whole area of work; use a type when the words name one kind. Days: 1=Mon … 7=Sun.
Rules cannot look inside a message (who it is about, what it says). If the words ask for that, choose the closest kind (for an urgent parent message use type parent_message_urgent) and explain in "caveats".
Kinds marked LOCKED can't be switched off or summarised. If the words ask for that, STILL include that rule exactly as asked (Wren refuses it and tells the person why); do not mention it in caveats.
"Safeguarding alerts" means the safeguarding group. "Sign-ins" means child_signed_in_out and staff_signed_in_out. "Observations" means every observation kind.
Caveats: at most two, each one short plain sentence for a nursery manager, no keys or code words.
If the words are not about notifications, return {"rules": [], "caveats": ["…"]}.

Groups:
${groups}

Areas: ${areas.map(a => `${a.key} (${a.label})`).join(', ')}

Kinds:
${types}

Reply: {"rules": [...], "caveats": ["…"]}`;
}

async function modelParse(db, text, { timeoutMs = 45000 } = {}) {
  const ai = require('./ai-models');
  const cat = await R.catalogue(db);
  const areas = await R.areas(db);
  const model = ai.modelFor('tools');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${ai.host()}/api/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal,
      body: JSON.stringify({
        model, stream: false, format: 'json', keep_alive: -1, think: false,
        options: ai.optionsFor('tools', { temperature: 0 }),
        messages: [{ role: 'system', content: prompt(cat, areas) }, { role: 'user', content: String(text).slice(0, 1200) }],
      }),
    });
    if (!res.ok) throw new Error(`model answered ${res.status}`);
    const j = await res.json();
    const raw = (j.message && j.message.content) || '';
    const parsed = JSON.parse(raw.replace(/^```(json)?|```$/g, '').trim());
    return { drafts: Array.isArray(parsed.rules) ? parsed.rules : [], caveats: Array.isArray(parsed.caveats) ? parsed.caveats.map(String).slice(0, 5) : [], model };
  } finally { clearTimeout(timer); }
}

/**
 * Words → { drafts: [{rule, words}], refused: [{reason}], caveats, how }.
 * Nothing is saved here.
 */
async function fromWords(db, text, { useModel = true } = {}) {
  text = String(text || '').trim();
  if (!text) return { drafts: [], refused: [], caveats: ['Say what you want, for example “don’t tell me about sign-ins”.'], how: 'none' };
  let got = null, how = 'model';
  if (useModel) {
    try { got = await modelParse(db, text); } catch (e) { got = null; how = `simple (model unavailable: ${String(e.message).slice(0, 80)})`; }
  }
  if (!got || (!got.drafts.length && !useModel)) { got = simpleParse(text); if (how === 'model') how = 'simple'; }
  const drafts = [], refused = [], seen = new Set(), assumed = new Set();
  const areaList = await R.areas(db);
  for (const d of got.drafts.slice(0, 20)) {
    const draft = {
      scope: d.scope, target: d.scope === 'all' ? '' : d.target, delivery: d.delivery,
      quiet_from: d.quiet_from || null, quiet_to: d.quiet_to || null, active_days: Array.isArray(d.active_days) ? d.active_days : null,
      // "quiet after 6pm" has a start and no end: assume until 07:00 and say so below.
      ...(d.quiet_from && !d.quiet_to ? { quiet_to: '07:00', _assumed: 'Quiet hours end at 07:00 unless you say otherwise.' } : {}),
      ...(!d.quiet_from && d.quiet_to ? { quiet_from: '20:00', _assumed: 'Quiet hours start at 20:00 unless you say otherwise.' } : {}),
      note: `From your words: “${String(d.why || text).slice(0, 200)}”`,
    };
    const key = `${draft.scope}|${draft.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (draft._assumed) { assumed.add(draft._assumed); delete draft._assumed; }
    const v = await R.validate(db, draft);
    if (v.refused) { refused.push({ draft, reason: v.refused, locked: !!v.locked }); continue; }
    const t = v.rule.scope === 'type' ? await R.typeOf(db, v.rule.target) : null;
    const a = v.rule.scope === 'area' ? areaList.find(x => x.key === v.rule.target) : null;
    drafts.push({ rule: v.rule, words: R.describe(v.rule, { typeLabel: t && t.label, areaLabel: a && a.label }) });
  }
  const caveats = [...assumed].concat((got.caveats || []).slice(0, 2));
  if (!drafts.length && !refused.length && !caveats.length) caveats.push('I couldn’t turn that into a rule. Try naming the kind of notification and what should happen, e.g. “put observations in a daily summary”.');
  return { drafts, refused, caveats, how: got.model ? `local model ${got.model}` : how };
}

module.exports = { fromWords, simpleParse, prompt };
