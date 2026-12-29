'use strict';
const crypto = require('crypto');
const P = require('./notify-profiles');

const GROUPS = [
  { key: 'calls',        label: 'Calls and phone',                         blurb: 'Incoming calls, James, voicemail, missed calls.' },
  { key: 'safeguarding', label: 'Safeguarding, accidents and medicine',     blurb: 'Concerns, accidents, medicine, allergies, illness.' },
  { key: 'alarms',       label: 'Fire and building alarms',                 blurb: 'Fire, evacuation and lockdown.' },
  { key: 'children',     label: "Children's day",                           blurb: 'Sign in and out, observations, diary, ratios, reports.' },
  { key: 'staff',        label: 'Staff',                                    blurb: 'Clock in and out, absence, leave, rota, training, HR.' },
  { key: 'parents',      label: "Parents' messages",                        blurb: 'Messages and requests from families.' },
  { key: 'money',        label: 'Money',                                    blurb: 'Fees, payments, funding, finance deadlines.' },
  { key: 'building',     label: 'Building and devices',                     blurb: 'Doorbell, gate, repairs, kitchen probes, CCTV requests.' },
  { key: 'admissions',   label: 'Admissions and enquiries',                 blurb: 'Enquiries, viewings, places and occupancy.' },
  { key: 'tasks',        label: 'Tasks, reminders and briefings',           blurb: 'Tasks, reminders, daily plans, digests.' },
  { key: 'system',       label: 'System and Wren updates',                  blurb: 'Wren alerts, security checks, law and policy changes.' },
];
const GROUP_KEYS = new Set(GROUPS.map(g => g.key));

const DELIVERIES = ['ring', 'push', 'inbox_only', 'digest_hourly', 'digest_daily', 'off'];
const DELIVERY_LABEL = { ring: 'Ring', push: 'Buzz', inbox_only: 'Quiet (list only)', digest_hourly: 'Hourly summary', digest_daily: 'Daily summary', off: 'Off' };
const BUZZES = new Set(['ring', 'push']);
const SCOPES = ['type', 'area', 'group', 'all'];
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

// Kinds that always ring. Not all are raised yet (fire_evacuation, lockdown): listed so they are locked on arrival.
const LOCK_RING = new Set(['incoming_call', 'safeguarding_logged', 'safeguarding_assigned', 'fire_evacuation', 'lockdown']);

const EXTRA_TYPES = [
  { key: 'incoming_call', name: 'Incoming call (Wren Phone)', example: 'The nursery phone or a colleague is calling you', priority: 'emergency', audience: 'staff', channels: ['push'], can_switch_off: false,
    locked_why: 'A call always comes through. Calls ring on their own line and no rule can stop them.', raised_by_dispatcher: false },
  { key: 'fire_evacuation', name: 'Fire alarm or evacuation', example: 'Fire alarm: evacuate the building', priority: 'emergency', audience: 'staff', channels: ['inapp', 'push'], can_switch_off: false,
    locked_why: 'Fire and evacuation always ring.', raised_by_dispatcher: true },
  { key: 'lockdown', name: 'Lockdown', example: 'Lockdown: stay inside, doors locked', priority: 'emergency', audience: 'staff', channels: ['inapp', 'push'], can_switch_off: false,
    locked_why: 'Lockdown always rings.', raised_by_dispatcher: true },
];

// ── the catalogue: every staff-facing kind, with a group and an area kind ─────────
const G = (re, grp) => ({ re, grp });
const GROUP_RULES = [
  G(/^(incoming_call|vapi_call|call_escalated|phone_voicemail|phone_missed_calls)$/, 'calls'),
  G(/^(fire_evacuation|lockdown)$/, 'alarms'),
  G(/^(safeguarding_|signal_safeguarding_stale|incident_|accident_|medicine|allergy|infection_)/, 'safeguarding'),
  G(/^(parent_|message_received$|message$|observation_comment$|inbox_urgent_email$|email_gateway_reply$|booking$)/, 'parents'),
  G(/^(enquiry_|viewing_|signal_occupancy_forecast|signal_empty_space|recruit_application)/, 'admissions'),
  G(/^(payment_|card_payment|invoices_sent|funding_|finance_|collection$|signal_(invoice_run|payroll_run|funding_headcount|debt_ageing|wage_ratio|supplier_rise))/, 'money'),
  G(/^(doorbell_|gate_|repair$|kitchen_|compliance$)/, 'building'),
  G(/^(child_|observation_|report_shared|reports$|two_year_|termly_|area_contribution|planning$|reading_corner|key_children|room_move|offratio|sen_flag|event_reminder|headcount_|register_missing|room_ratio_breach|signal_(child_record_gap|observation_gap))/, 'children'),
  G(/^(task_|ai_reminder|automation|daily_plan|briefing_ready|manager_daily_digest|owner_digest|report_card_monthly|notify_digest|email_gateway_)/, 'tasks'),
  G(/^(staff_|absence|leave$|toil_|overtime_|rota_|course_|cpd_|supervision_|dbs_|contract_|compliance_expiry|hr_|document_|sign_off|policy$|inset_|room_meeting|celebration_|knowledge_|consultation_nudge|send_notice|signal_(ratio_risk|apprentice_otj))/, 'staff'),
  G(/^(official_email$|system|ops_alert|bug_report|report_fixed|security_check|framework_effective|policy_must_change|legislation_change|signal_)/, 'system'),
];
function groupOf(key) {
  for (const r of GROUP_RULES) if (r.re.test(key)) return r.grp;
  return 'system';
}
function areaKindOf(key, grp) {
  if (grp === 'building' || grp === 'alarms') return 'building';
  if (grp === 'children' || (grp === 'safeguarding' && !/^signal_|accident_trends/.test(key))) return 'room';
  return 'office';
}
const IMPORTANCE = { emergency: 'urgent', important: 'normal', normal: 'routine' };

/** Rows for ladn.notification_types, built from the b705 catalogue (which scripts/b705/check-catalogue.js keeps true to the code). */
function buildCatalogue() {
  const all = P.CATALOGUE.types.filter(t => t.audience !== 'parent').concat(EXTRA_TYPES.filter(e => !P.CATALOGUE.types.some(t => t.key === e.key)));
  return all.map((t, i) => {
    const grp = groupOf(t.key);
    const ring = LOCK_RING.has(t.key);
    const list = !ring && t.can_switch_off === false;
    return {
      key: t.key, label: t.name, description: t.example || '', grp, area_kind: areaKindOf(t.key, grp),
      importance: ring ? 'urgent' : (IMPORTANCE[t.priority] || 'normal'),
      default_channels: (t.channels || ['inapp']).filter(c => c === 'inapp' || c === 'push' || c === 'email' || c === 'telegram'),
      locked: ring ? 'ring' : (list ? 'list' : 'no'),
      locked_why: ring ? (t.locked_why || 'This always rings.') : (list ? (t.locked_why || 'This can’t be switched off; it always lands in your list.') : null),
      raised_by_dispatcher: t.raised_by_dispatcher !== false,
      position: i,
    };
  });
}

let _cat = { rows: null, at: 0 };
/** The catalogue, from the table if it is there, otherwise built in memory. */
async function catalogue(db) {
  if (_cat.rows && Date.now() - _cat.at < 60000) return _cat.rows;
  let rows = null;
  try {
    const r = await db.query(`SELECT key, label, description, grp, area_kind, importance, default_channels, locked, locked_why, raised_by_dispatcher, position
                                FROM notification_types ORDER BY position, key`);
    if (r.rows.length) rows = r.rows;
  } catch (e) { /* table not there yet */ }
  if (!rows) rows = buildCatalogue();
  _cat = { rows, at: Date.now(), byKey: new Map(rows.map(t => [t.key, t])) };
  return rows;
}
async function typeOf(db, key) {
  await catalogue(db);
  return _cat.byKey.get(key) || { key, label: String(key).replace(/_/g, ' '), grp: groupOf(key), area_kind: areaKindOf(key, groupOf(key)), importance: 'normal', locked: 'no', default_channels: ['inapp'] };
}

async function areas(db) {
  let rooms = [];
  try { rooms = (await db.query(`SELECT id, name FROM rooms ORDER BY id`)).rows; } catch (e) { /* no rooms table */ }
  return rooms.map(r => ({ key: `room:${r.id}`, label: r.name, kind: 'room' }))
    .concat([{ key: 'building', label: 'The building', kind: 'building' }, { key: 'office', label: 'Office and whole setting', kind: 'office' }]);
}

/** Which area a notification is about: its room (from the child, staff or room it names), the building, or the office. */
async function areaOf(db, type, relatedTable, relatedId) {
  if (type.area_kind === 'building') return 'building';
  if (type.area_kind === 'room' && relatedId && ['children', 'staff', 'rooms'].includes(relatedTable)) {
    try {
      if (relatedTable === 'rooms') return `room:${Number(relatedId)}`;
      const { rows } = await db.query(`SELECT room_id FROM ${relatedTable === 'children' ? 'children' : 'staff'} WHERE id = $1`, [relatedId]);
      if (rows[0] && rows[0].room_id) return `room:${rows[0].room_id}`;
    } catch (e) { /* fall through */ }
  }
  return 'office';
}

// ── time ─────────────────────────────────────────────────────────────────────────
function inWindow(from, to, hm) {
  if (!from || !to || from === to) return false;
  return from < to ? (hm >= from && hm < to) : (hm >= from || hm < to);
}

// ── the decision (pure) ──────────────────────────────────────────────────────────
/**
 * rules: live rows for one person. type: catalogue row. area: 'room:N' | 'building' | 'office' | null.
 * Returns null when no rule applies (behave as before), else
 * { delivery, wanted, rule, why, locked, ignoreQuiet }.
 */
function resolve(rules, type, area, now = new Date(), { floor = null } = {}) {
  const live = (rules || []).filter(r => !r.removed_at);
  const pick = live.find(r => r.scope === 'type' && r.target === type.key)
    || (area ? live.find(r => r.scope === 'area' && r.target === area) : null)
    || live.find(r => r.scope === 'group' && r.target === type.grp)
    || live.find(r => r.scope === 'all');
  if (!pick && !floor && type.locked !== 'ring') return null;
  if (!pick && !live.length && !floor) return null;       // no rules at all: as before, locks included
  let delivery = pick ? pick.delivery : (type.default_channels || []).includes('push') ? 'push' : 'inbox_only';
  const wanted = delivery;
  let why = pick ? `Your rule: ${describe(pick, { typeLabel: type.label })}` : 'No rule of yours covers this, so it keeps its usual setting.';
  const l = P.london(now);
  if (pick && Array.isArray(pick.active_days) && pick.active_days.length && !pick.active_days.includes(l.dow) && BUZZES.has(delivery)) {
    delivery = 'inbox_only'; why += ` Not one of the rule's days, so it stays quiet in your list.`;
  }
  if (pick && pick.quiet_from && pick.quiet_to && BUZZES.has(delivery) && inWindow(pick.quiet_from, pick.quiet_to, l.hm)) {
    delivery = 'inbox_only'; why += ` Inside the rule's quiet hours (${pick.quiet_from}–${pick.quiet_to}), so no buzz.`;
  }
  let locked = false, ignoreQuiet = delivery === 'ring';
  if (type.locked === 'ring') {
    if (delivery !== 'ring') why = `${type.locked_why || 'This always rings.'} (Locked.)`;
    delivery = 'ring'; locked = true; ignoreQuiet = true;
  } else if (floor) {
    if (!BUZZES.has(delivery)) { delivery = 'push'; why = `${floor.reason} (Locked.)`; }
    locked = true; ignoreQuiet = true;
  } else if (type.locked === 'list' && (delivery === 'off' || delivery.startsWith('digest_'))) {
    delivery = 'inbox_only'; locked = true;
    why = `${type.locked_why || 'This can’t be switched off.'} It stays in your list without a buzz.`;
  }
  return { delivery, wanted, rule: pick ? { id: Number(pick.id), scope: pick.scope, target: pick.target, source: pick.source } : null, why, locked, ignoreQuiet };
}

/** A b705-shaped plan for the dispatcher. Everything stays visible in the bell (bucket 'always'). */
function toPlan(d) {
  const push = BUZZES.has(d.delivery);
  return {
    bucket: 'always', channels: push ? ['inapp', 'push'] : ['inapp'], digest_id: null, profile_id: null, profile_name: 'My rules',
    rule: `${DELIVERY_LABEL[d.delivery]}. ${d.why}`.slice(0, 900), ignoreQuiet: !!d.ignoreQuiet, locked: !!d.locked, hidden: false,
    b750: { delivery: d.delivery, ring: d.delivery === 'ring' },
  };
}

// ── words ────────────────────────────────────────────────────────────────────────
const DAY = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
function targetWords(r, { typeLabel, areaLabel } = {}) {
  if (r.scope === 'all') return 'everything else';
  if (r.scope === 'group') { const g = GROUPS.find(x => x.key === r.target); return g ? `“${g.label}”` : r.target; }
  if (r.scope === 'area') return `anything about ${areaLabel || (r.target === 'building' ? 'the building' : r.target === 'office' ? 'the office' : r.target)}`;
  return `“${typeLabel || (_cat.byKey && _cat.byKey.get(r.target) ? _cat.byKey.get(r.target).label : r.target)}”`;
}
function describe(r, labels = {}) {
  const what = targetWords(r, labels);
  const verb = {
    ring: `Ring my phone for ${what}`, push: `Buzz my phone for ${what}`, inbox_only: `Keep ${what} quietly in my list`,
    digest_hourly: `Put ${what} in an hourly summary`, digest_daily: `Put ${what} in a daily summary`, off: `Don’t tell me about ${what} (it still lands in my list, already read)`,
  }[r.delivery] || r.delivery;
  let s = verb;
  if (Array.isArray(r.active_days) && r.active_days.length && r.active_days.length < 7) s += `, on ${r.active_days.map(d => DAY[d]).join(', ')}`;
  if (r.quiet_from && r.quiet_to) s += `, but not between ${r.quiet_from} and ${r.quiet_to}`;
  s += '.';
  if (r.delivery !== 'ring' && (r.scope === 'all' || (r.scope === 'group' && ['calls', 'safeguarding', 'alarms'].includes(r.target)))) s += ' Calls, safeguarding concerns, fire and lockdown still ring.';
  return s;
}

// ── database ─────────────────────────────────────────────────────────────────────
let _ready = { ok: false, at: 0 };
async function ready(db) {
  if (_ready.ok || Date.now() - _ready.at < 60000) return _ready.ok;
  try {
    const { rows } = await db.query(`SELECT to_regclass('notification_rules') IS NOT NULL AND to_regclass('notification_rule_held') IS NOT NULL AS ok`);
    _ready = { ok: !!(rows[0] && rows[0].ok), at: Date.now() };
  } catch (e) { _ready = { ok: false, at: Date.now() }; }
  return _ready.ok;
}
async function liveRules(db, staffId) {
  const { rows } = await db.query(
    `SELECT id, staff_id, scope, target, delivery, quiet_from, quiet_to, active_days, source, created_by, created_at, note, batch
       FROM notification_rules WHERE staff_id = $1 AND removed_at IS NULL ORDER BY created_at, id`, [staffId]);
  return rows;
}

/**
 * 24 Dec 2026 — while away mode is on, the people in settings.away_official_only_staff_ids (a JSON list, e.g. [1]) get the
 * "Away: official emails only" preset in place of their own rules. Nothing of theirs is changed, and it ends by itself on
 * the return date.
 */
async function awayStaffIds(db) {
  try {
    const { rows } = await db.query(
      `SELECT s.value FROM away_mode a JOIN settings s ON s.key = 'away_official_only_staff_ids'
        WHERE a.id = 1 AND a.active AND (a.return_date IS NULL OR (now() AT TIME ZONE 'Europe/London')::date < a.return_date)`);
    const v = rows[0] ? JSON.parse(rows[0].value || '[]') : [];
    return Array.isArray(v) ? v.map(Number).filter(Number.isInteger) : [];
  } catch (e) { return []; }
}
const awayRules = () => PRESETS.away_official.rules.map((r, i) => Object.assign({ id: -(i + 1), source: 'away' }, r));

/** The dispatcher's question. null = no opinion (no rules): b705 / older settings decide. Never throws. */
async function decide(db, staffId, category, { relatedTable = null, relatedId = null, now = new Date() } = {}) {
  try {
    if (!(await ready(db))) return null;
    const rules = (await awayStaffIds(db)).includes(Number(staffId)) ? awayRules() : await liveRules(db, staffId);
    if (!rules.length) return null;
    const type = await typeOf(db, category);
    const area = await areaOf(db, type, relatedTable, relatedId);
    const d = resolve(rules, type, area, now, { floor: await P.floorFor(db, staffId, category) });
    if (!d) return null;
    d.area = area;
    return d;
  } catch (e) { console.error('[notification-rules] decide failed:', e.message); return null; }
}

/** After the bell row and decision exist: hold for a summary, or mark read for 'off'. */
async function afterDeliver(db, notificationId, staffId, category, d, recipientType) {
  try {
    if (d.delivery === 'digest_hourly' || d.delivery === 'digest_daily') {
      await db.query(`INSERT INTO notification_rule_held (staff_id, win, category, notification_id) VALUES ($1,$2,$3,$4)`,
        [staffId, d.delivery === 'digest_hourly' ? 'hourly' : 'daily', category, notificationId]);
    } else if (d.delivery === 'off' && recipientType === 'staff') {
      await db.query(`UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND recipient_type = 'staff' AND recipient_id = $2`, [notificationId, staffId]);
    }
  } catch (e) { console.error('[notification-rules] afterDeliver failed:', e.message); }
}

// ── saving, presets, undo ────────────────────────────────────────────────────────
const newBatch = () => 'b' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');

/** Check one draft against the catalogue. Returns { rule } or { refused: reason }. */
async function validate(db, draft) {
  const r = {
    scope: String(draft.scope || ''), target: String(draft.target == null ? '' : draft.target), delivery: String(draft.delivery || ''),
    quiet_from: draft.quiet_from || null, quiet_to: draft.quiet_to || null,
    active_days: Array.isArray(draft.active_days) ? [...new Set(draft.active_days.map(Number).filter(n => n >= 1 && n <= 7))].sort() : null,
    note: draft.note ? String(draft.note).slice(0, 400) : null,
  };
  if (!SCOPES.includes(r.scope)) return { refused: `“${r.scope}” is not something a rule can cover.` };
  if (!DELIVERIES.includes(r.delivery)) return { refused: `“${r.delivery}” is not a delivery Wren knows.` };
  if (r.scope === 'all') r.target = '';
  if ((r.quiet_from && !HM.test(r.quiet_from)) || (r.quiet_to && !HM.test(r.quiet_to))) return { refused: 'Quiet hours must be times like 20:00.' };
  if (!r.quiet_from !== !r.quiet_to) return { refused: 'Quiet hours need a start and an end.' };
  if (r.active_days && !r.active_days.length) r.active_days = null;
  await catalogue(db);
  if (r.scope === 'group' && !GROUP_KEYS.has(r.target)) return { refused: `There is no group called “${r.target}”.` };
  if (r.scope === 'area' && !(await areas(db)).some(a => a.key === r.target)) return { refused: `There is no area called “${r.target}”.` };
  if (r.scope === 'type') {
    const t = _cat.byKey.get(r.target);
    if (!t) return { refused: `There is no notification called “${r.target}”.` };
    if (t.locked === 'ring' && r.delivery !== 'ring') return { refused: `${t.label}: ${t.locked_why || 'this always rings'} It can’t be changed.`, locked: true };
    if (t.locked === 'list' && (r.delivery === 'off' || r.delivery.startsWith('digest_'))) return { refused: `${t.label}: ${t.locked_why || 'this can’t be switched off'} It can be Quiet, Buzz or Ring, not Off or a summary.`, locked: true };
  }
  if (r.scope === 'group' && r.target === 'alarms' && r.delivery !== 'ring') return { refused: 'Fire, evacuation and lockdown always ring. That group can’t be changed.', locked: true };
  if (r.scope === 'group' && r.target === 'calls' && r.delivery === 'off') {
    // Calls ring on their own line whatever this says; voicemail and James's calls follow the rule.
  }
  return { rule: r };
}

async function saveRules(db, staffId, drafts, { source = 'manual', createdBy = null, replaceAll = false, batch = null } = {}) {
  batch = batch || newBatch();
  const saved = [], refused = [];
  const ok = [];
  for (const d of drafts || []) {
    const v = await validate(db, d);
    if (v.refused) refused.push({ draft: d, reason: v.refused, locked: !!v.locked });
    else ok.push(v.rule);
  }
  if (!ok.length && !replaceAll) return { batch: null, saved, refused };
  const c = db.connect ? await db.connect() : db;
  try {
    await c.query('BEGIN');
    if (replaceAll) {
      await c.query(`UPDATE notification_rules SET removed_at = now(), superseded_by = $2 WHERE staff_id = $1 AND removed_at IS NULL`, [staffId, batch]);
    }
    for (const r of ok) {
      await c.query(`UPDATE notification_rules SET removed_at = now(), superseded_by = $4 WHERE staff_id = $1 AND scope = $2 AND target = $3 AND removed_at IS NULL`,
        [staffId, r.scope, r.target, batch]);
      const { rows } = await c.query(
        `INSERT INTO notification_rules (staff_id, scope, target, delivery, quiet_from, quiet_to, active_days, source, created_by, note, batch)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, scope, target, delivery, quiet_from, quiet_to, active_days, source, note, batch, created_at`,
        [staffId, r.scope, r.target, r.delivery, r.quiet_from, r.quiet_to, r.active_days, source, createdBy, r.note, batch]);
      saved.push(rows[0]);
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { if (c !== db && c.release) c.release(); }
  return { batch, saved, refused };
}

/** Remove one rule (soft). Returns a batch that Undo can bring back. */
async function removeRule(db, staffId, ruleId) {
  const batch = newBatch();
  const { rowCount } = await db.query(`UPDATE notification_rules SET removed_at = now(), superseded_by = $3 WHERE id = $1 AND staff_id = $2 AND removed_at IS NULL`, [ruleId, staffId, batch]);
  return rowCount ? { batch } : { batch: null };
}

/** Undo a batch: its rules go, the rules it replaced come back. */
async function undo(db, staffId, batch) {
  const c = db.connect ? await db.connect() : db;
  try {
    await c.query('BEGIN');
    const a = await c.query(`UPDATE notification_rules SET removed_at = now() WHERE staff_id = $1 AND batch = $2 AND removed_at IS NULL`, [staffId, batch]);
    // Only bring a rule back if nothing newer now holds its place.
    const b = await c.query(
      `UPDATE notification_rules r SET removed_at = NULL, superseded_by = NULL
        WHERE r.staff_id = $1 AND r.superseded_by = $2
          AND NOT EXISTS (SELECT 1 FROM notification_rules x WHERE x.staff_id = r.staff_id AND x.scope = r.scope AND x.target = r.target AND x.removed_at IS NULL)`, [staffId, batch]);
    await c.query('COMMIT');
    return { removed: a.rowCount, restored: b.rowCount };
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { if (c !== db && c.release) c.release(); }
}

const PRESETS = {
  calls_urgent: { label: 'Calls and urgent only', blurb: 'Calls ring. Safeguarding, fire, lockdown and severe accidents ring; voicemail, ratio and sickness calls buzz. Everything else waits quietly in your list.',
    rules: [{ scope: 'all', delivery: 'inbox_only' }, { scope: 'group', target: 'calls', delivery: 'push' }, { scope: 'type', target: 'call_escalated', delivery: 'ring' }, { scope: 'group', target: 'alarms', delivery: 'ring' },
      { scope: 'type', target: 'incident_severe', delivery: 'ring' },
      { scope: 'type', target: 'room_ratio_breach', delivery: 'push' }, { scope: 'type', target: 'staff_sick_priority', delivery: 'push' },
      { scope: 'type', target: 'system_critical', delivery: 'push' }] },
  calls_urgent_parents: { label: 'Calls, urgent and parents’ messages', blurb: 'As “Calls and urgent only”, plus a buzz when a family messages.',
    rules: null },
  everything: { label: 'Everything', blurb: 'Every notification buzzes your phone.', rules: [{ scope: 'all', delivery: 'push' }] },
  away_official: { label: 'Away: official emails only', blurb: 'Only emails from DfE, Ofsted, Ealing Council and HMRC, or marked URGENT, buzz your phone. Everything else waits quietly in your list. Safeguarding, fire and lockdown still ring.',
    rules: [{ scope: 'all', delivery: 'inbox_only' }, { scope: 'type', target: 'official_email', delivery: 'push' }] },
};
PRESETS.calls_urgent_parents.rules = PRESETS.calls_urgent.rules.concat([{ scope: 'group', target: 'parents', delivery: 'push' }]);

async function applyPreset(db, staffId, name, { createdBy = null, source = 'preset' } = {}) {
  const p = PRESETS[name];
  if (!p) return { error: 'unknown_preset' };
  // Kinds that don't exist in this database's catalogue are skipped quietly (a demo with fewer kinds).
  await catalogue(db);
  const rules = p.rules.filter(r => r.scope !== 'type' || _cat.byKey.has(r.target)).map(r => Object.assign({ note: `Preset: ${p.label}` }, r));
  return saveRules(db, staffId, rules, { source, createdBy, replaceAll: true });
}

// ── the bell-only sweep: rows written straight into notifications (no dispatcher) ─
const MANAGER_ROLES = ['manager', 'deputy_manager', 'admin'];
async function sweepBellOnly(db, queuePush) {
  if (!(await ready(db))) return { looked: 0 };
  const { rows: people } = await db.query(
    `SELECT DISTINCT r.staff_id, s.role, COALESCE(st.swept_to, (SELECT COALESCE(max(id),0) FROM notifications)) AS swept_to
       FROM notification_rules r JOIN staff s ON s.id = r.staff_id AND s.is_active
       LEFT JOIN notification_rule_state st ON st.staff_id = r.staff_id WHERE r.removed_at IS NULL`);
  const away = (await awayStaffIds(db)).filter(id => !people.some(p => Number(p.staff_id) === id));
  if (away.length) {
    people.push(...(await db.query(
      `SELECT s.id AS staff_id, s.role, COALESCE(st.swept_to, (SELECT COALESCE(max(id),0) FROM notifications)) AS swept_to
         FROM staff s LEFT JOIN notification_rule_state st ON st.staff_id = s.id WHERE s.is_active AND s.id = ANY($1::int[])`, [away])).rows);
  }
  let looked = 0;
  for (const who of people) {
    const { rows } = await db.query(
      `SELECT n.id, n.category, n.recipient_type, n.related_table, n.related_id, n.created_at::timestamptz AS at FROM notifications n
        WHERE n.id > $2 AND n.created_at < LOCALTIMESTAMP - interval '45 seconds'
          AND ((n.recipient_type = 'staff' AND n.recipient_id = $1) OR n.recipient_type = 'all-staff' OR (n.recipient_type = 'all-managers' AND $3))
          AND NOT EXISTS (SELECT 1 FROM notify_decisions d WHERE d.notification_id = n.id AND d.staff_id = $1)
          AND NOT EXISTS (SELECT 1 FROM notification_deliveries nd WHERE nd.notification_id = n.id AND nd.recipient_id = $1)
        ORDER BY n.id LIMIT 200`, [who.staff_id, who.swept_to, MANAGER_ROLES.includes(who.role)]);
    if (rows.length) {
      for (const n of rows) {
        const d = await decide(db, who.staff_id, n.category, { relatedTable: n.related_table, relatedId: n.related_id, now: new Date(n.at) });
        looked++;
        if (!d) continue;
        const plan = toPlan(d);
        if (await P.record(db, n.id, who.staff_id, n.category, plan)) {
          await afterDeliver(db, n.id, who.staff_id, n.category, d, n.recipient_type);
          if (BUZZES.has(d.delivery)) await queuePush(db, n.id, who.staff_id, plan);
        }
      }
    }
    const to = rows.length ? rows[rows.length - 1].id : who.swept_to;
    await db.query(`INSERT INTO notification_rule_state (staff_id, swept_to) VALUES ($1,$2) ON CONFLICT (staff_id) DO UPDATE SET swept_to = GREATEST(notification_rule_state.swept_to, $2)`, [who.staff_id, to]);
  }
  return { looked };
}

// ── summaries ────────────────────────────────────────────────────────────────────
async function dailyAt(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'notification_rules_daily_at'`);
    if (rows[0] && HM.test(String(rows[0].value).trim())) return String(rows[0].value).trim();
  } catch (e) { /* default */ }
  return '17:30';
}
/** Is a held group due? hourly: the oldest item is from an earlier London hour. daily: the daily time has passed since the oldest item. */
function isDue(win, oldest, now, at) {
  const o = P.london(oldest), n = P.london(now);
  if (win === 'hourly') return o.ymd !== n.ymd || o.hm.slice(0, 2) !== n.hm.slice(0, 2);
  const slot = P.londonInstant(o.ymd, at);
  const next = slot > oldest ? slot : P.londonInstant(new Date(slot.getTime() + 86400000 + 3600000).toISOString().slice(0, 10), at);
  return now >= next;
}
async function sweepDigests(db, send, now = new Date()) {
  if (!(await ready(db))) return { sent: 0 };
  const at = await dailyAt(db);
  const { rows } = await db.query(`SELECT staff_id, win, min(created_at) AS oldest FROM notification_rule_held WHERE sent_at IS NULL GROUP BY 1,2 LIMIT 200`);
  let sent = 0;
  for (const g of rows) {
    if (!isDue(g.win, new Date(g.oldest), now, at)) continue;
    const claim = await db.query(`UPDATE notification_rule_held SET sent_at = now() WHERE sent_at IS NULL AND staff_id = $1 AND win = $2 AND created_at <= $3 RETURNING id, category`, [g.staff_id, g.win, now]);
    if (!claim.rows.length) continue;
    const byGroup = {};
    for (const r of claim.rows) { const t = await typeOf(db, r.category); const gl = (GROUPS.find(x => x.key === t.grp) || {}).label || t.grp; byGroup[gl] = (byGroup[gl] || 0) + 1; }
    const total = claim.rows.length;
    const title = `${g.win === 'hourly' ? 'Hourly' : 'Daily'} summary: ${total} update${total === 1 ? '' : 's'}`;
    const body = Object.entries(byGroup).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} × ${k}`).join('\n');
    try {
      const id = await send(db, g.staff_id, title, body, ['inapp', 'push']);
      await db.query('UPDATE notification_rule_held SET summary_id = $2 WHERE id = ANY($1::bigint[])', [claim.rows.map(r => r.id), id]);
      sent++;
    } catch (e) {
      await db.query('UPDATE notification_rule_held SET sent_at = NULL WHERE id = ANY($1::bigint[])', [claim.rows.map(r => r.id)]);
      console.error('[notification-rules] summary failed:', e.message);
    }
  }
  return { sent };
}

// ── last 7 days: counts only ─────────────────────────────────────────────────────
async function preview(db, staffId, { rules = null, days = 7 } = {}) {
  const { rows: me } = await db.query(`SELECT role FROM staff WHERE id = $1`, [staffId]);
  const isMgr = me[0] && MANAGER_ROLES.concat(['room_leader']).includes(me[0].role);
  // ids, kinds and rooms only — never a title or body.
  const { rows } = await db.query(
    `SELECT n.category, n.created_at::timestamptz AS at,
            CASE WHEN n.related_table = 'children' THEN c.room_id WHEN n.related_table = 'staff' THEN s.room_id WHEN n.related_table = 'rooms' THEN n.related_id END AS room_id
       FROM notifications n
       LEFT JOIN children c ON n.related_table = 'children' AND c.id = n.related_id
       LEFT JOIN staff s ON n.related_table = 'staff' AND s.id = n.related_id
      WHERE n.created_at > LOCALTIMESTAMP - make_interval(days => $2)
        AND ((n.recipient_type = 'staff' AND n.recipient_id = $1) OR n.recipient_type = 'all-staff' OR (n.recipient_type = 'all-managers' AND $3))`,
    [staffId, days, !!isMgr]);
  rules = rules || await liveRules(db, staffId);
  await catalogue(db);
  const floors = {};
  // "Before": the dispatcher's usual answer for this person (their own b149 per-kind mode, else the kind's default). Kinds and modes only.
  const userMode = {};
  try { for (const m of (await db.query('SELECT category, mode FROM user_notification_prefs WHERE staff_id = $1', [staffId])).rows) userMode[m.category] = m.mode; } catch (e) { /* none */ }
  const out = {}; for (const g of GROUPS) out[g.key] = { group: g.key, label: g.label, total: 0, before: 0, after: 0, quiet: 0, summarised: 0, off: 0 };
  const summaries = new Set();
  for (const r of rows) {
    const t = await typeOf(db, r.category);
    const g = out[t.grp] || out.system;
    g.total++;
    if ((userMode[r.category] || P.defaultModeForCategory(r.category)) === 'inapp_push' || t.locked === 'ring') g.before++;
    if (!(r.category in floors)) floors[r.category] = await P.floorFor(db, staffId, r.category);
    const area = t.area_kind === 'building' ? 'building' : (t.area_kind === 'room' && r.room_id ? `room:${r.room_id}` : 'office');
    const d = resolve(rules, t, area, new Date(r.at), { floor: floors[r.category] });
    const del = d ? d.delivery : ((t.default_channels || []).includes('push') ? 'push' : 'inbox_only');
    if (BUZZES.has(del)) g.after++;
    else if (del === 'off') g.off++;
    else if (del.startsWith('digest_')) { g.summarised++; const l = P.london(new Date(r.at)); summaries.add(del === 'digest_hourly' ? `h${l.ymd}${l.hm.slice(0, 2)}` : `d${l.ymd}`); }
    else g.quiet++;
  }
  const groups = Object.values(out);
  return {
    days, groups,
    totals: { total: rows.length, before: groups.reduce((s, g) => s + g.before, 0), after: groups.reduce((s, g) => s + g.after, 0), summaries: summaries.size },
    note: '“Buzzed before” is what Wren’s usual settings send to a phone with notifications turned on. Counts only; no notification is opened.',
  };
}

module.exports = {
  GROUPS, DELIVERIES, DELIVERY_LABEL, SCOPES, LOCK_RING, PRESETS, EXTRA_TYPES,
  groupOf, areaKindOf, buildCatalogue, catalogue, typeOf, areas, areaOf, resolve, toPlan, describe, targetWords,
  ready, liveRules, awayStaffIds, decide, afterDeliver, validate, saveRules, removeRule, undo, applyPreset,
  sweepBellOnly, sweepDigests, isDue, preview, newBatch,
  _reset: () => { _cat = { rows: null, at: 0 }; _ready = { ok: false, at: 0 }; },
};
