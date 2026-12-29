'use strict';

const { generateJSON } = require('../sovereign-model');

// Mirrors the AREAS list in src/routes/tasks.js / editions/admin/public/tasks.html — each of
// those already keeps its own copy for the same reason (client/server can't share a JS module),
// see that file's own b572 comment. Kept in sync by hand if the list ever changes.
const AREAS = ['Money', 'Staff & HR', 'Children & families', 'Compliance & safeguarding',
  'Building & kit', 'Wren product', 'getwren learning', 'Sales & demos', 'IT & security', 'Admin'];

const ROLES = ['parent', 'enquirer', 'staff', 'supplier', 'professional', 'unknown caller'];

/**
 * Best-effort "who is this" — a ROLE, never a name, so the task title/description never has to
 * be trusted to leave a name out. Checked against the same two tables src/routes/phone.js's own
 * /caller-lookup proxies through (contacts, staff) — never read for their CONTENTS here, only to
 * classify who called. `name` is returned too, but ONLY so callers can strip it out of whatever
 * the model wrote (defence in depth against the model naming someone from the transcript itself).
 */
async function resolveCallerRole(db, fromNumber) {
  if (!fromNumber) return { role: 'unknown caller', name: null };
  try {
    const { rows } = await db.query(
      `SELECT full_name, child_ids FROM contacts
        WHERE primary_phone IS NOT NULL
          AND normalize_phone_digits(primary_phone) = normalize_phone_digits($1)
        LIMIT 1`, [fromNumber]);
    if (rows.length) {
      const c = rows[0];
      return { role: (Array.isArray(c.child_ids) && c.child_ids.length) ? 'parent' : 'enquirer', name: c.full_name || null };
    }
  } catch (_) { /* best-effort — contacts may be unreadable, never block the task on it */ }
  try {
    const { rows } = await db.query(
      `SELECT first_name || ' ' || last_name AS name FROM staff
        WHERE phone IS NOT NULL AND normalize_phone_digits(phone) = normalize_phone_digits($1)
        LIMIT 1`, [fromNumber]);
    if (rows.length) return { role: 'staff', name: rows[0].name || null };
  } catch (_) { /* best-effort */ }
  return { role: 'unknown caller', name: null };
}

/** Strip a known name out of model-written text, replacing it with the role word. Case-insensitive, whole phrase. */
function scrubName(text, name, role) {
  if (!text || !name) return text;
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return text;
  let out = text;
  // Full name first, then each individual name part (so "Sarah" alone is also caught).
  for (const needle of [parts.join(' '), ...parts]) {
    if (needle.length < 2) continue;
    out = out.replace(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), `the ${role}`);
  }
  return out;
}

function clampArea(a) {
  const s = String(a || '').trim();
  const hit = AREAS.find(x => x.toLowerCase() === s.toLowerCase());
  return hit || null;
}

function clampRole(r) {
  const s = String(r || '').trim().toLowerCase();
  return ROLES.includes(s) ? s : 'unknown caller';
}

/** One local-model call: topic, role, summary, actions, action_kind, area. Never throws — falls back to a plain template. */
async function summariseCall({ transcript, vapiSummary, urgency, roleHint, outcome }) {
  const material = (transcript || vapiSummary || '').trim();
  if (!material) {
    // No transcript to work with — a voicemail or an abandoned/missed call still needs a human
    // to listen/call back, so it is NOT nothing-to-do just because there is no text to summarise.
    const needsCallback = outcome === 'voicemail' || outcome === 'missed';
    return {
      topic: outcome === 'voicemail' ? 'voicemail left' : outcome === 'missed' ? 'missed call' : 'no transcript',
      role: roleHint,
      summary: `No transcript or summary was available for this call (outcome: ${outcome || 'unknown'}).`,
      actions: needsCallback ? ['Listen to the recording (if any) and call back.'] : [],
      action_kind: 'do', area: null, ok: false,
    };
  }
  const prompt = [
    `A nursery phone call has just ended. Here is what the system already knows about the caller: ${roleHint}.`,
    urgency ? `Urgency flagged by the phone system: ${urgency}.` : null,
    `Transcript or call summary:\n${material.slice(0, 3000)}`,
    '',
    'Reply with a single JSON object: {"topic": short phrase (max 8 words) naming what the call was about,',
    '"role": one of parent/enquirer/staff/supplier/professional/unknown caller — your best guess from the content, defaulting to the hint above if unsure,',
    '"summary": 1-3 plain sentences summarising the call,',
    '"actions": an array of short action strings for the nursery to do next (empty array if nothing needs doing),',
    '"action_kind": "do" if the nursery owes the next action, "waiting" if the nursery is waiting on the caller,',
    `"area": the single best fit from this exact list, or null if none fit: ${AREAS.join(', ')}}.`,
    '',
    'IMPORTANT: never put any person\'s name in "topic", "summary" or "actions" — refer to the caller only by role (e.g. "a parent asked about...", never "Sarah asked about...").',
  ].filter(Boolean).join('\n');

  try {
    const result = await generateJSON({ prompt, temperature: 0.2, numPredict: 400, timeoutMs: 60000 });
    if (!result.ok || !result.value) throw new Error(result.error || 'model did not return JSON');
    const v = result.value;
    return {
      topic: String(v.topic || 'call').slice(0, 80),
      role: clampRole(v.role || roleHint),
      summary: String(v.summary || '').slice(0, 1000) || 'No summary produced.',
      actions: Array.isArray(v.actions) ? v.actions.map(a => String(a).slice(0, 200)).filter(Boolean).slice(0, 10) : [],
      action_kind: v.action_kind === 'waiting' ? 'waiting' : 'do',
      area: clampArea(v.area),
      ok: true,
    };
  } catch (e) {
    // Local model unreachable/misconfigured — never blocks the call from getting a task,
    // just a plainer one. REFUSED/unreachable/not-installed are the sovereign-model errors
    // that mean "do not retry with something else", so this degrades rather than escalates.
    console.error('[call-tasks] local summary failed, falling back to a plain record:', e.message);
    return {
      topic: 'call', role: roleHint,
      summary: (vapiSummary || material).slice(0, 500) + '\n\n(Local model unavailable — this is the raw call summary, not an AI write-up.)',
      actions: [], action_kind: 'do', area: null, ok: false,
    };
  }
}

/**
 * Create (or find) the one task for this call. Returns the task id, or null if the call has no
 * id. Safe to call more than once for the same call — idempotent via the (source, source_ref)
 * partial unique index.
 */
async function ensureCallTask(db, call) {
  if (!call || !call.id) return null;

  const { rows: existing } = await db.query(
    `SELECT id FROM tasks WHERE source = 'phone' AND source_ref = $1`, [call.id]);
  if (existing.length) return existing[0].id;

  // b667 (28 Nov 2026) — a call to the staff sickness line is NOT put on the general call board. Its
  // transcript is a member of staff's health information; the manager on duty already has their own
  // Today row for it (raised by src/lib/sickness-line.js, ids and times only), and "Call: <topic>"
  // written from the transcript would put the illness in a task title for the whole board to read.
  // What this hook does instead is hand the finished transcript to the sickness report.
  try {
    const SL = require('../sickness-line');
    const rep = await SL.reportForCall(db, call.id);
    if (rep) {
      if (call.transcript) await SL.attachFinalTranscript(db, call.id, call.transcript);
      return rep.task_id || null;
    }
  } catch (e) { console.error('[call-tasks] sickness-line check failed (carrying on):', e.message); }

  const { role, name } = await resolveCallerRole(db, call.from_number);
  const built = await summariseCall({
    transcript: call.transcript, vapiSummary: call.summary, urgency: call.urgency, roleHint: role,
    outcome: call.outcome,
  });

  const title = scrubName(`Call: ${built.topic}`, name, built.role).slice(0, 200);
  const actionsBlock = built.actions.length
    ? '\n\nActions:\n' + built.actions.map(a => `- [ ] ${a}`).join('\n')
    : '';
  const description = scrubName(built.summary + actionsBlock, name, built.role).slice(0, 4000);
  const status = built.actions.length ? 'open' : 'done';

  const { rows } = await db.query(`
    INSERT INTO tasks (title, description, status, priority, owner_staff_id, created_by,
      source, source_ref, linked_to, action_kind, area, category, completed_at)
    VALUES ($1,$2,$3,'medium',1,NULL,'phone',$4,'vapi_call',$5,$6,'nursery',
      CASE WHEN $3 = 'done' THEN now() ELSE NULL END)
    ON CONFLICT (source, source_ref)
      WHERE source = ANY (ARRAY['kanban','mylist','docs','chat','phone']) AND source_ref IS NOT NULL
      DO NOTHING
    RETURNING id`,
    [title, description, status, call.id, built.action_kind, built.area]);

  if (rows.length) return rows[0].id;

  // Lost the race (two webhook deliveries for the same call almost at once) — the other one won.
  const { rows: again } = await db.query(
    `SELECT id FROM tasks WHERE source = 'phone' AND source_ref = $1`, [call.id]);
  return again[0] ? again[0].id : null;
}

module.exports = { ensureCallTask, resolveCallerRole, summariseCall, scrubName, AREAS, ROLES };
