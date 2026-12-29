'use strict';
/**
 * b719 — infectious illness cases, the tracker, what families are told, and the alerts. The database half;
 * the sums are in infection-rules.js.
 *
 * Privacy rules this file keeps:
 *   - a notice is built from a condition, a count, a date and (sometimes) a room: buildNotice takes no child
 *   - every notice passes noticeLeaks() against every current child's names before it is stored
 *   - nothing is published unless a manager confirmed a case AND (the review queue said yes OR the setting
 *     chose "publish when a manager confirms")
 *   - notifications and task titles carry ids, rooms and counts, never a name
 *   - no email, no text message, no push to a family: the pop-up, the page and a bell entry, all inside the app
 */
const R = require('./infection-rules');
const SEED = require('../content/infection-conditions.json');

const MANAGER_ROLES = ['manager', 'deputy_manager', 'admin', 'owner', 'headteacher'];
const bad = (status, message) => Object.assign(new Error(message), { status });
const londonYmd = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const clip = (v, n) => { const s = String(v == null ? '' : v).trim().slice(0, n); return s || null; };
const missing = (e) => e && (e.code === '42P01' || e.code === '42703');

async function flagOn(db) {
  try { const { rows } = await db.query(`SELECT is_enabled FROM feature_flags WHERE key = 'infection_tracker'`); return !!(rows[0] && rows[0].is_enabled); }
  catch (e) { if (missing(e)) return false; throw e; }
}

async function config(db) {
  const { rows } = await db.query(`SELECT key, value FROM settings WHERE key = ANY($1)`, [[
    'infection_notice_mode', 'infection_notice_min_room_size', 'infection_antibiotics_min_hours', 'ukhsa_hpt_name', 'ukhsa_hpt_phone',
    'infection_rules_checked_on', 'infection_place_phrase', 'infection_policy_ref', 'infection_task_owner_id']]);
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    mode: s.infection_notice_mode === 'on_confirm' ? 'on_confirm' : 'review',
    minRoom: Math.max(1, parseInt(s.infection_notice_min_room_size, 10) || 6),
    abxHours: Math.max(0, parseInt(s.infection_antibiotics_min_hours, 10) || 0),
    hptName: (s.ukhsa_hpt_name || '').trim(), hptPhone: (s.ukhsa_hpt_phone || '').trim(),
    checkedOn: R.isYmd(s.infection_rules_checked_on) ? s.infection_rules_checked_on : null,
    place: (s.infection_place_phrase || '').trim() || 'at nursery',
    policyRef: (s.infection_policy_ref || '').trim(),
    ownerId: parseInt(s.infection_task_owner_id, 10) || null,
  };
}

const COND_COLS = `key, name, what_to_look_for, ukhsa_exclusion_text, ukhsa_exclusion_rule, nursery_rule, nursery_rule_text, hpt_contact_text, hpt_contact_rule,
  notifiable, ofsted_task, advice_for_pregnant, advice_for_immunosuppressed, watch_days, category, start_question, show_to_parents, notice_allowed, common_rank,
  source_url, to_char(source_read_on, 'YYYY-MM-DD') AS source_read_on, active, sort, nursery_rule_set_at`;

async function conditions(db, { all = false } = {}) {
  const { rows } = await db.query(`SELECT ${COND_COLS} FROM infection_conditions ${all ? '' : 'WHERE active'} ORDER BY sort, name`);
  return rows;
}
async function condition(db, key) {
  return (await db.query(`SELECT ${COND_COLS} FROM infection_conditions WHERE key = $1`, [String(key || '')])).rows[0] || null;
}

/** The rule a family is held to, in plain words: the setting's own wording if it has set one, else UKHSA's as a sum. */
function ruleWords(c, cfg) {
  if (!c) return '';
  let w;
  if (c.nursery_rule) w = (c.nursery_rule_text || '').trim() || R.ruleInWords(c.nursery_rule, c.start_question);
  else if (c.ukhsa_exclusion_rule) w = R.ruleInWords(c.ukhsa_exclusion_rule, c.start_question);
  else return '';
  if (cfg && cfg.abxHours > 0 && !/treatment|antibiotic/i.test(w)) w += `. If antibiotics or other prescribed treatment are started, at least ${cfg.abxHours} hours at home after the first dose`;
  return w + '.';
}

/** What a parent may see of a condition. */
const publicCondition = (c, cfg) => ({ key: c.key, name: c.name, what_to_look_for: c.what_to_look_for, rule: ruleWords(c, cfg), ukhsa: c.ukhsa_exclusion_text, own_rule: !!c.nursery_rule,
  start_question: c.start_question, category: c.category, common_rank: c.common_rank, pregnancy: c.advice_for_pregnant, immunosuppressed: c.advice_for_immunosuppressed,
  link: c.source_url, needs_treatment_time: JSON.stringify([c.ukhsa_exclusion_rule, c.nursery_rule]).includes('treatment_start') || (cfg && cfg.abxHours > 0) });

// ── answers ───────────────────────────────────────────────────────────────────────────────────────
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
function cleanAnswers(b, today) {
  b = b || {};
  const date = (v, name) => { if (v == null || v === '') return null; if (!R.isYmd(v)) throw bad(400, `${name}: use a date`); if (v > today) throw bad(400, `${name} cannot be in the future`); if (v < R.addDays(today, -120)) throw bad(400, `${name} is too long ago`); return v; };
  const pick = (v, list) => (list.includes(v) ? v : null);
  let abx = null;
  if (b.antibiotics_started_at) {
    const s = String(b.antibiotics_started_at).slice(0, 16);
    if (!STAMP.test(s) || !R.isYmd(s.slice(0, 10))) throw bad(400, 'Treatment start: use a date and time');
    if (s.slice(0, 10) > today) throw bad(400, 'Treatment start cannot be in the future');
    abx = s;
  }
  const seen = pick(b.seen_state, ['yes', 'booked', 'no']);
  const confirmed = pick(b.confirmed, ['yes', 'no', 'waiting']);
  return {
    condition_key: String(b.condition_key || '').trim(),
    other_text: clip(b.other_text, 120),
    symptoms_started: date(b.symptoms_started, 'Symptoms started'),
    rash_or_last_episode_on: date(b.rash_or_last_episode_on, 'That date'),
    rash_or_last_episode_part: pick(b.rash_or_last_episode_part, ['am', 'pm']),
    seen_state: seen, seen_by: seen === 'yes' ? pick(b.seen_by, ['gp', '111', 'pharmacist', 'hospital', 'other']) : null, seen_on: seen === 'yes' ? date(b.seen_on, 'Seen on') : null,
    confirmed, confirmed_by: confirmed === 'yes' ? clip(b.confirmed_by, 60) : null, confirmed_on: confirmed === 'yes' ? date(b.confirmed_on, 'Confirmed on') : null,
    antibiotics_started_at: abx,
    household_unwell: b.household_unwell === true || b.household_unwell === 'yes' ? true : b.household_unwell === false || b.household_unwell === 'no' ? false : null,
    parent_notes: clip(b.parent_notes, 500),
  };
}
const factsOf = (a) => ({ symptoms_started: a.symptoms_started, marker_on: a.rash_or_last_episode_on, marker_part: a.rash_or_last_episode_part, treatment_started_at: a.antibiotics_started_at });

/** Work out the return for a set of answers. -> { state, date, basis, not_before, words, rule } */
function returnFor(cond, answers, cfg) {
  if (!cond || ['not_sure', 'other'].includes(cond.key)) return { state: 'unset', date: null, basis: null, rule: '', words: 'We’ll confirm the return date with you.' };
  const r = R.computeReturn(cond, factsOf(answers), { antibioticsMinHours: cfg.abxHours });
  const words = {
    date: null,
    no_exclusion: 'No set time off is needed for this. Please keep them at home while they are unwell or have a temperature.',
    when_well: 'They can come back when they are well again and no longer have a temperature.',
    clinician: 'They can come back when their doctor or health professional says it is safe. We’ll confirm the return date with you.',
    ask: 'We’ll confirm the return date with you.',
    needs_date: 'We’ll confirm the return date with you.',
    unset: 'We’ll confirm the return date with you.',
  }[r.state];
  return { ...r, rule: ruleWords(cond, cfg), words };
}

const CASE_COLS = `k.id, k.child_id, k.absence_id, k.condition_key, k.other_text, to_char(k.symptoms_started,'YYYY-MM-DD') AS symptoms_started,
  to_char(k.rash_or_last_episode_on,'YYYY-MM-DD') AS rash_or_last_episode_on, k.rash_or_last_episode_part, k.seen_state, k.seen_by, to_char(k.seen_on,'YYYY-MM-DD') AS seen_on,
  k.confirmed, k.confirmed_by, to_char(k.confirmed_on,'YYYY-MM-DD') AS confirmed_on, to_char(k.antibiotics_started_at,'YYYY-MM-DD"T"HH24:MI') AS antibiotics_started_at,
  k.household_unwell, k.parent_notes, k.source, k.status, to_char(k.earliest_return_on,'YYYY-MM-DD') AS earliest_return_on, k.return_basis, k.return_overridden_by,
  k.return_override_reason, k.room_id, k.manager_confirmed_at, k.created_at, k.updated_at, k.cleared_at,
  to_char(k.created_at AT TIME ZONE 'Europe/London','YYYY-MM-DD') AS reported_on`;

async function audit(db, caseId, action, actor, changes) {
  const safe = {};
  for (const [k, v] of Object.entries(changes || {})) if (!['parent_notes', 'other_text', 'confirmed_by'].includes(k)) safe[k] = v; else if (v != null) safe[k] = '(text)';
  await db.query(`INSERT INTO infection_case_audit (case_id, action, actor_kind, actor_staff_id, changes) VALUES ($1,$2,$3,$4,$5)`,
    [caseId, action, actor.kind, actor.staffId || null, JSON.stringify(safe)]);
}

async function ownerId(db, cfg) {
  if (cfg.ownerId) return cfg.ownerId;
  const { rows } = await db.query(`SELECT id FROM staff WHERE is_active = true AND COALESCE(is_demo,false) = false AND role IN ('owner','admin','manager','headteacher') ORDER BY (role='owner') DESC, id LIMIT 1`);
  return rows[0] ? rows[0].id : null;
}

/** One task per thing that needs doing, found again by source_ref so it is never raised twice. */
async function upsertTask(db, ref, t) {
  const have = (await db.query(`SELECT id, status FROM tasks WHERE source = 'infection' AND source_ref = $1 ORDER BY id DESC LIMIT 1`, [ref])).rows[0];
  if (have) return have.id;
  const { rows } = await db.query(
    `INSERT INTO tasks (title, description, status, priority, due_date, owner_staff_id, source, source_ref, linked_to, linked_id, category, action_kind)
     VALUES ($1,$2,'open',$3,$4,$5,'infection',$6,$7,$8,'nursery',$9) RETURNING id`,
    [t.title.slice(0, 200), t.description || null, t.priority || 'medium', t.due || null, t.owner || null, ref, t.linked_to || null, t.linked_id || null, t.kind || 'do']);
  return rows[0].id;
}
async function closeTask(db, ref, note) {
  await db.query(`UPDATE tasks SET status = 'done', completed_at = now(), updated_at = now(), completion_note = $2 WHERE source = 'infection' AND source_ref = $1 AND status IN ('open','in_progress')`, [ref, note]);
}

function tell(kind, who, id, title, body, opts) {
  try { require('../services/notification-dispatcher').notify(kind, who, id, title, body, opts); } catch (e) { console.error('[infection] notify:', e.message); }
}
const roomName = async (db, id) => (id ? ((await db.query('SELECT name FROM rooms WHERE id = $1', [id])).rows[0] || {}).name || null : null);

// ── cases ─────────────────────────────────────────────────────────────────────────────────────────
/**
 * A new case. actor: { kind: 'parent', email } | { kind: 'staff', staffId }.
 * The absence row is made by the caller (the existing absence route) and passed as absence_id.
 */
async function createCase(db, { childId, absenceId, body, actor }) {
  const today = londonYmd();
  const a = cleanAnswers(body, today);
  const cond = await condition(db, a.condition_key);
  if (!cond || !cond.active) throw bad(400, 'Choose what the illness is');
  if (cond.category === 'private') throw bad(400, 'That is not recorded here. Follow your safeguarding procedures.');
  if (actor.kind === 'parent' && !cond.show_to_parents) throw bad(400, 'Choose what the illness is');
  if (cond.key === 'other' && !a.other_text) throw bad(400, 'Say what the illness is');
  const cfg = await config(db);
  const ret = returnFor(cond, a, cfg);
  const child = (await db.query('SELECT id, room_id FROM children WHERE id = $1', [childId])).rows[0];
  if (!child) throw bad(404, 'No such child');
  const { rows } = await db.query(
    `INSERT INTO infection_cases (child_id, absence_id, condition_key, other_text, symptoms_started, rash_or_last_episode_on, rash_or_last_episode_part, seen_state, seen_by, seen_on,
        confirmed, confirmed_by, confirmed_on, antibiotics_started_at, household_unwell, parent_notes, source, status, earliest_return_on, return_basis, room_id, reported_by_email, logged_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'reported',$18,$19,$20,$21,$22) RETURNING id`,
    [childId, absenceId || null, cond.key, a.other_text, a.symptoms_started, a.rash_or_last_episode_on, a.rash_or_last_episode_part, a.seen_state, a.seen_by, a.seen_on,
      a.confirmed, a.confirmed_by, a.confirmed_on, a.antibiotics_started_at, a.household_unwell, a.parent_notes, actor.kind, ret.date, ret.state === 'date' ? ret.basis : ret.state,
      child.room_id, actor.kind === 'parent' ? actor.email : null, actor.staffId || null]);
  const id = rows[0].id;
  await audit(db, id, 'reported', actor, { ...a, earliest_return_on: ret.date });
  const room = await roomName(db, child.room_id);
  const cfgOwner = await ownerId(db, cfg);
  await upsertTask(db, `case-${id}`, { title: `Illness reported: ${R.inSentence(cond.name)} (case ${id}). Check it and confirm`,
    description: `Open Roost → Illness tracker. Confirm it (families are then told there is a case, with no name), or mark it not infectious.${ret.state !== 'date' ? ' The return date needs setting.' : ''}`,
    priority: cond.hpt_contact_rule && cond.hpt_contact_rule.always ? 'urgent' : 'high', due: today, owner: cfgOwner, linked_to: 'infection_case', linked_id: id });
  tell('infection_reported', 'all-managers', null, `Illness reported: ${R.inSentence(cond.name)}`,
    `${actor.kind === 'parent' ? 'A parent has reported' : 'Staff have logged'} a case${room ? ` in ${room}` : ''}. Open the illness tracker to check and confirm it.`,
    { relatedTable: 'infection_cases', relatedId: id, link: '/illness-tracker.html#case-' + id });
  await refresh(db, { by: actor });
  return { id, ret, condition: cond };
}

async function getCase(db, id) {
  return (await db.query(`SELECT ${CASE_COLS} FROM infection_cases k WHERE k.id = $1`, [parseInt(id, 10) || 0])).rows[0] || null;
}

/** A parent (or a manager) changes the answers. The return date is worked out again unless a manager fixed it. */
async function updateCase(db, id, body, actor) {
  const cur = await getCase(db, id);
  if (!cur) throw bad(404, 'No such report');
  if (['cleared', 'not_infectious'].includes(cur.status)) throw bad(400, 'This report is closed');
  const today = londonYmd();
  const a = cleanAnswers({ ...cur, ...body, condition_key: body.condition_key || cur.condition_key }, today);
  const cond = await condition(db, a.condition_key);
  if (!cond || !cond.active || cond.category === 'private' || (actor.kind === 'parent' && !cond.show_to_parents)) throw bad(400, 'Choose what the illness is');
  if (cond.key === 'other' && !a.other_text) throw bad(400, 'Say what the illness is');
  const cfg = await config(db);
  const ret = returnFor(cond, a, cfg);
  const keepReturn = !!cur.return_overridden_by;
  await db.query(
    `UPDATE infection_cases SET condition_key=$2, other_text=$3, symptoms_started=$4, rash_or_last_episode_on=$5, rash_or_last_episode_part=$6, seen_state=$7, seen_by=$8, seen_on=$9,
        confirmed=$10, confirmed_by=$11, confirmed_on=$12, antibiotics_started_at=$13, household_unwell=$14, parent_notes=$15,
        earliest_return_on = CASE WHEN $18 THEN earliest_return_on ELSE $16::date END, return_basis = CASE WHEN $18 THEN return_basis ELSE $17 END, updated_at = now()
      WHERE id = $1`,
    [cur.id, cond.key, a.other_text, a.symptoms_started, a.rash_or_last_episode_on, a.rash_or_last_episode_part, a.seen_state, a.seen_by, a.seen_on, a.confirmed, a.confirmed_by, a.confirmed_on,
      a.antibiotics_started_at, a.household_unwell, a.parent_notes, ret.date, ret.state === 'date' ? ret.basis : ret.state, keepReturn]);
  const changed = {};
  for (const k of Object.keys(a)) if ((a[k] == null ? null : a[k]) !== (cur[k] == null ? null : cur[k])) changed[k] = a[k];
  if (!keepReturn && ret.date !== cur.earliest_return_on) changed.earliest_return_on = ret.date;
  if (!Object.keys(changed).length) return { id: cur.id, ret, condition: cond, changed: 0 };
  await audit(db, cur.id, 'updated', actor, changed);
  if (actor.kind === 'parent') {
    tell('infection_changed', 'all-managers', null, `Illness report updated: ${R.inSentence(cond.name)}`,
      `A parent has updated case ${cur.id}${changed.confirmed === 'yes' ? ' (they say it has been confirmed)' : ''}. Open the illness tracker.`,
      { relatedTable: 'infection_cases', relatedId: cur.id, link: '/illness-tracker.html#case-' + cur.id });
  }
  await refresh(db, { by: actor });
  return { id: cur.id, ret: keepReturn ? { ...ret, date: cur.earliest_return_on, state: cur.earliest_return_on ? 'date' : ret.state } : ret, condition: cond, changed: Object.keys(changed).length };
}

/** Manager buttons: confirm | not_infectious | clear | return_date | reopen */
async function act(db, id, action, actor, opts = {}) {
  const cur = await getCase(db, id);
  if (!cur) throw bad(404, 'No such case');
  const cond = await condition(db, cur.condition_key);
  const today = londonYmd();
  if (action === 'confirm') {
    if (cur.status !== 'reported') throw bad(400, 'Only a reported case can be confirmed');
    if (['not_sure'].includes(cur.condition_key)) throw bad(400, 'Say what the illness is first (Change details)');
    await db.query(`UPDATE infection_cases SET status='confirmed', manager_confirmed_by=$2, manager_confirmed_at=now(), updated_at=now() WHERE id=$1`, [cur.id, actor.staffId]);
    await audit(db, cur.id, 'confirmed', actor, {});
    await closeTask(db, `case-${cur.id}`, 'Confirmed on the illness tracker');
  } else if (action === 'not_infectious') {
    if (['cleared', 'not_infectious'].includes(cur.status)) throw bad(400, 'This case is closed');
    await db.query(`UPDATE infection_cases SET status='not_infectious', cleared_at=now(), cleared_by=$2, updated_at=now() WHERE id=$1`, [cur.id, actor.staffId]);
    await audit(db, cur.id, 'not_infectious', actor, { reason: clip(opts.reason, 200) ? '(text)' : null });
    await closeTask(db, `case-${cur.id}`, 'Marked not infectious');
  } else if (action === 'clear') {
    if (['cleared', 'not_infectious'].includes(cur.status)) throw bad(400, 'This case is closed');
    await db.query(`UPDATE infection_cases SET status='cleared', cleared_at=now(), cleared_by=$2, updated_at=now() WHERE id=$1`, [cur.id, actor.staffId]);
    await audit(db, cur.id, 'cleared', actor, { was: cur.status });
    await closeTask(db, `case-${cur.id}`, 'Cleared to return');
  } else if (action === 'return_date') {
    if (['cleared', 'not_infectious'].includes(cur.status)) throw bad(400, 'This case is closed');
    const d = opts.date;
    if (!R.isYmd(d) || d < R.addDays(today, -60) || d > R.addDays(today, 120)) throw bad(400, 'Choose a return date');
    const reason = clip(opts.reason, 300);
    if (!reason) throw bad(400, 'Say why the date is changing');
    await db.query(`UPDATE infection_cases SET earliest_return_on=$2, return_basis='manager', return_overridden_by=$3, return_override_reason=$4, updated_at=now() WHERE id=$1`, [cur.id, d, actor.staffId, reason]);
    await audit(db, cur.id, 'return_date', actor, { earliest_return_on: d, was: cur.earliest_return_on });
  } else throw bad(400, 'Unknown action');
  await refresh(db, { by: actor, confirmedCase: action === 'confirm' ? cur.id : null, cond });
  return getCase(db, cur.id);
}

// ── counting ──────────────────────────────────────────────────────────────────────────────────────
/** Staff off with something catching, from the sickness line (b703). Counts only: no names, and no condition is recorded there. */
async function staffCounts(db, days = 14) {
  try {
    const { rows } = await db.query(
      `SELECT count(*) FILTER (WHERE is_dv)::int AS dv, count(*) FILTER (WHERE is_infectious AND NOT COALESCE(is_dv,false))::int AS other,
              array_remove(array_agg(to_char(COALESCE(started_on, (reported_at AT TIME ZONE 'Europe/London')::date),'YYYY-MM-DD')) FILTER (WHERE is_dv), NULL) AS dv_dates
         FROM sickness_reports
        WHERE (is_dv OR is_infectious) AND status NOT IN ('identifying','cancelled','abandoned') AND reported_at > now() - ($1 || ' days')::interval`, [String(days)]);
    return rows[0] || { dv: 0, other: 0, dv_dates: [] };
  } catch (e) { if (missing(e)) return { dv: 0, other: 0, dv_dates: [] }; throw e; }
}

/** How many children are booked into a room this week (falls back to the children whose room it is). */
async function roomBooked(db, roomId) {
  if (!roomId) return 0;
  try {
    const { rows } = await db.query(
      `SELECT count(DISTINCT b.child_id)::int AS n FROM child_bookings b JOIN children c ON c.id = b.child_id
        WHERE COALESCE(b.room_id, c.room_id) = $1 AND b.is_active AND c.is_active AND b.start_date <= CURRENT_DATE + 6 AND (b.end_date IS NULL OR b.end_date >= CURRENT_DATE)`, [roomId]);
    if (rows[0].n > 0) return rows[0].n;
  } catch (e) { if (!missing(e)) throw e; }
  return (await db.query(`SELECT count(*)::int AS n FROM children WHERE room_id = $1 AND is_active`, [roomId])).rows[0].n;
}

async function forbiddenWords(db) {
  const { rows } = await db.query(`SELECT first_name, last_name, preferred_name FROM children WHERE is_active`);
  const out = new Set();
  for (const r of rows) for (const w of [r.first_name, r.last_name, r.preferred_name]) { const s = String(w || '').trim(); if (s.length >= 2) out.add(s); }
  return [...out];
}

// ── what families are told ────────────────────────────────────────────────────────────────────────
/**
 * Bring notices and alerts in line with the cases. Called after every change; safe to call at any time.
 * Publishing happens here ONLY in 'on_confirm' mode, and only for cases a manager confirmed.
 */
async function refresh(db, ctx = {}) {
  const cfg = await config(db);
  const today = londonYmd();
  const conds = await conditions(db, { all: true });
  const byKey = new Map(conds.map((c) => [c.key, c]));
  const { rows: counted } = await db.query(
    `SELECT k.id, k.condition_key, k.room_id, k.status, to_char(k.created_at AT TIME ZONE 'Europe/London','YYYY-MM-DD') AS on,
            to_char(k.cleared_at AT TIME ZONE 'Europe/London','YYYY-MM-DD') AS cleared_on
       FROM infection_cases k JOIN infection_conditions c ON c.key = k.condition_key
      WHERE k.manager_confirmed_at IS NOT NULL AND k.status IN ('confirmed','cleared')
        AND (k.status = 'confirmed' OR k.cleared_at > now() - (c.watch_days || ' days')::interval)`);
  const groups = new Map();
  for (const k of counted) { if (!groups.has(k.condition_key)) groups.set(k.condition_key, []); groups.get(k.condition_key).push(k); }
  const { rows: open } = await db.query(`SELECT *, to_char(window_ends_on,'YYYY-MM-DD') AS ends_on FROM infection_notices WHERE status IN ('pending_review','published')`);
  const openBy = new Map(open.map((n) => [n.condition_key, n]));
  let words = null;
  const published = [];

  for (const [key, list] of groups) {
    const cond = byKey.get(key);
    if (!cond || !cond.notice_allowed) continue;
    const current = list.filter((k) => k.status === 'confirmed');
    const n = openBy.get(key);
    if (!current.length && !n) continue;                           // only cleared cases and nothing ever told: nothing to tell
    const rooms = [...new Set(list.map((k) => k.room_id))];
    const room = rooms.length === 1 && rooms[0] ? { name: await roomName(db, rooms[0]), booked: await roomBooked(db, rooms[0]) } : null;
    const latestOn = list.map((k) => k.on).sort().pop();
    const payload = R.buildNotice({ condition: cond, count: list.length, latestOn, room, minRoomSize: cfg.minRoom, exclusion: ruleWords(cond, cfg), place: cfg.place });
    words = words || await forbiddenWords(db);
    const leaks = R.noticeLeaks(payload, words);
    if (leaks.length) {                                            // a room called after a child's name, say: fall back to no room, and check again
      payload.where = cfg.place; payload.headline = `We have ${R.countWords(payload.count)} of ${R.inSentence(cond.name)} ${cfg.place}`;
      if (R.noticeLeaks(payload, words).length) { console.error(`[infection] notice for ${key} failed the privacy check; not stored`); continue; }
    }
    const lastCleared = current.length ? null : list.map((k) => k.cleared_on).filter(Boolean).sort().pop();
    const windowEnds = lastCleared ? R.noticeWindowEnd(lastCleared, cond.watch_days) : null;
    if (!n) {
      const auto = cfg.mode === 'on_confirm';
      const { rows } = await db.query(
        `INSERT INTO infection_notices (condition_key, status, version, case_count, latest_case_on, payload, published_at, published_by, published_how)
         VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id`,
        [key, auto ? 'published' : 'pending_review', list.length, latestOn, JSON.stringify(payload), auto ? new Date() : null, auto ? (ctx.by && ctx.by.staffId) || null : null, auto ? 'on_confirm' : null]);
      if (rows[0] && auto) published.push({ id: rows[0].id, payload });
    } else if (n.status === 'pending_review') {
      await db.query(`UPDATE infection_notices SET case_count=$2, latest_case_on=$3, payload=$4, window_ends_on=$5, updated_at=now() WHERE id=$1`, [n.id, list.length, latestOn, JSON.stringify(payload), windowEnds]);
    } else if (list.length > n.case_count && current.length) {     // more cases: families are told again
      if (cfg.mode === 'on_confirm') {
        await db.query(`UPDATE infection_notices SET case_count=$2, latest_case_on=$3, payload=$4, version=version+1, draft_payload=NULL, draft_version=NULL, window_ends_on=NULL, updated_at=now() WHERE id=$1`,
          [n.id, list.length, latestOn, JSON.stringify(payload)]);
        published.push({ id: n.id, payload });
      } else {
        await db.query(`UPDATE infection_notices SET draft_payload=$2, draft_version=version+1, window_ends_on=NULL, updated_at=now() WHERE id=$1`, [n.id, JSON.stringify(payload)]);
      }
    } else {
      // same or fewer (one was marked not infectious, or cleared): correct the standing words quietly, no new pop-up
      const fix = list.length < n.case_count ? { ...payload } : null;
      await db.query(`UPDATE infection_notices SET case_count = LEAST(case_count, $2), payload = COALESCE($3::jsonb, payload), window_ends_on = $4, updated_at = now() WHERE id = $1`,
        [n.id, list.length, fix ? JSON.stringify(fix) : null, windowEnds]);
    }
  }
  // notices whose cases have all gone (not infectious after all), or whose watch window has passed
  for (const n of open) {
    const list = groups.get(n.condition_key) || [];
    if (!list.length) {
      if (n.status === 'pending_review') await db.query(`UPDATE infection_notices SET status='rejected', rejected_reason='No confirmed case left', updated_at=now() WHERE id=$1`, [n.id]);
      else await db.query(`UPDATE infection_notices SET status='closed', closed_at=now(), draft_payload=NULL, draft_version=NULL, updated_at=now() WHERE id=$1`, [n.id]);
    } else if (n.status === 'published' && n.ends_on && n.ends_on < today && !list.some((k) => k.status === 'confirmed')) {
      await db.query(`UPDATE infection_notices SET status='closed', closed_at=now(), updated_at=now() WHERE id=$1`, [n.id]);
    }
  }
  for (const p of published) { announce(p.payload, p.id); await bellForFamilies(db, p.payload, p.id); }
  await raiseAlerts(db, cfg, conds, today, ctx);
  return { published: published.length };
}

/**
 * The bell entry in the parents app: one in-app row per current child of a family with full access. A raw row,
 * not through the dispatcher, so nothing is pushed, emailed or texted. It says only what the notice says.
 */
async function bellForFamilies(db, payload, noticeId) {
  try {
    await db.query(
      `INSERT INTO notifications (recipient_type, recipient_id, category, title, body, link, related_table, related_id, priority)
       SELECT 'parent', c.id, 'infection_notice', $1, $2, '/welcome/illnesses', 'infection_notices', $3, 'normal'
         FROM children c
        WHERE c.is_active = true AND (c.leave_date IS NULL OR c.leave_date >= CURRENT_DATE)
          AND EXISTS (SELECT 1 FROM parent_portal_access pa WHERE pa.child_id = c.id AND pa.is_active = true AND COALESCE(pa.access_level, 'full') <> 'enquiry')`,
      [String(payload.headline).slice(0, 200), 'Tap to see what to look for and when to keep your child at home. We never say who it is.', noticeId]);
  } catch (e) { console.error('[infection] bell for families:', e.message); }
}

function announce(payload, noticeId) {
  tell('infection_notice_published', 'all-staff', null, `Families have been told: ${payload.headline.replace(/^We have /, '')}`,
    `The notice is on the parents app (no child is named). What to look for and the rule are on Illnesses at nursery.`, { relatedTable: 'infection_notices', relatedId: noticeId, link: '/illnesses.html' });
}

/** The review queue said yes (or a manager on the queue). -> the published notice */
async function publishNotice(db, noticeId, staffId) {
  const n = (await db.query('SELECT * FROM infection_notices WHERE id = $1', [parseInt(noticeId, 10) || 0])).rows[0];
  if (!n) throw bad(404, 'That notice is no longer there.');
  const confirmed = (await db.query(`SELECT count(*)::int AS n FROM infection_cases WHERE condition_key = $1 AND manager_confirmed_at IS NOT NULL AND status IN ('confirmed','cleared')`, [n.condition_key])).rows[0].n;
  if (!confirmed) throw bad(409, 'No case of this has been confirmed by a manager, so nothing can be told to families.');
  const next = n.status === 'pending_review' ? n.payload : n.draft_payload;
  if (!next || !['pending_review', 'published'].includes(n.status)) throw bad(409, 'There is nothing waiting to go out for this notice.');
  const leaks = R.noticeLeaks(next, await forbiddenWords(db));
  if (leaks.length) throw bad(409, 'This notice failed the privacy check and was not published.');
  if (n.status === 'pending_review') {
    await db.query(`UPDATE infection_notices SET status='published', published_at=now(), published_by=$2, published_how='review', updated_at=now() WHERE id=$1`, [n.id, staffId || null]);
  } else {
    await db.query(`UPDATE infection_notices SET payload=draft_payload, version=COALESCE(draft_version, version+1), case_count=(draft_payload->>'count')::int, latest_case_on=(draft_payload->>'latest_case_on')::date,
        draft_payload=NULL, draft_version=NULL, published_by=$2, published_how='review', updated_at=now() WHERE id=$1`, [n.id, staffId || null]);
  }
  announce(next, n.id);
  await bellForFamilies(db, next, n.id);
  return (await db.query('SELECT * FROM infection_notices WHERE id = $1', [n.id])).rows[0];
}
async function rejectNotice(db, noticeId, reason) {
  const n = (await db.query('SELECT * FROM infection_notices WHERE id = $1', [parseInt(noticeId, 10) || 0])).rows[0];
  if (!n) throw bad(404, 'That notice is no longer there.');
  if (n.status === 'pending_review') await db.query(`UPDATE infection_notices SET status='rejected', rejected_reason=$2, updated_at=now() WHERE id=$1`, [n.id, clip(reason, 300)]);
  else await db.query(`UPDATE infection_notices SET draft_payload=NULL, draft_version=NULL, rejected_reason=$2, case_count=GREATEST(case_count, COALESCE((draft_payload->>'count')::int, case_count)), updated_at=now() WHERE id=$1`, [n.id, clip(reason, 300)]);
}

// ── alerts: the health protection team, and notifiable diseases ───────────────────────────────────
async function raiseAlerts(db, cfg, conds, today, ctx = {}) {
  const { rows: cases } = await db.query(
    `SELECT condition_key, to_char(COALESCE(symptoms_started, (created_at AT TIME ZONE 'Europe/London')::date),'YYYY-MM-DD') AS on FROM infection_cases
      WHERE status <> 'not_infectious' AND created_at > now() - interval '120 days' AND condition_key NOT IN ('not_sure','other')`);
  const staff = await staffCounts(db, 14);
  const all = cases.concat((staff.dv_dates || []).map((on) => ({ condition_key: 'diarrhoea_vomiting', on })));
  const hits = R.evaluateHpt(conds, all, today);
  const owner = hits.length ? await ownerId(db, cfg) : null;
  const who = cfg.hptName || 'your local UKHSA health protection team';
  for (const h of hits) {
    const cond = conds.find((c) => c.key === h.condition_key);
    const ins = await db.query(`INSERT INTO infection_alerts (kind, condition_key, window_key, case_count) VALUES ('hpt',$1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`, [h.condition_key, h.window_key, h.count]);
    if (!ins.rows[0]) continue;
    const why = h.reason === 'single' ? `a case of ${R.inSentence(cond.name)}` : h.reason === 'together' ? `${R.inSentence(cond.name)} at the same time as ${h.with.map((k) => R.inSentence((conds.find((c) => c.key === k) || {}).name || k)).join(' and ')}`
      : `${h.count} cases of ${R.inSentence(cond.name)} within ${cond.hpt_contact_rule.window_days} days`;
    const phone = cfg.hptPhone ? ` on ${cfg.hptPhone}` : ' (the number is not saved yet: find it at gov.uk/health-protection-team, then save it in Illness rules)';
    const description = [`Contact ${who}${phone}.`, `Why: ${why}${h.reason === 'cluster' ? ', if the cases are linked' : ''}.`, `UKHSA says: ${cond.hpt_contact_text || ''}`, '',
      'Have this ready (UKHSA, Managing outbreaks and incidents):', ...R.HPT_CHECKLIST.map((x) => '- ' + x), '', 'The numbers are on Roost → Illness tracker.'].join('\n');
    const taskId = await upsertTask(db, `hpt-${h.condition_key}-${h.window_key}`, { title: `Ring the health protection team: ${why}`, description, priority: 'urgent', due: today, owner });
    await db.query('UPDATE infection_alerts SET task_id = $2 WHERE id = $1', [ins.rows[0].id, taskId]);
    tell('infection_hpt_threshold', 'all-managers', null, `Contact the health protection team: ${why}`, `Contact ${who}${cfg.hptPhone ? ' on ' + cfg.hptPhone : ''}. The checklist is on the task and on the illness tracker.`,
      { relatedTable: 'tasks', relatedId: taskId, link: '/illness-tracker.html#alerts', priority: 'high' });
  }
  // notifiable: one task per condition per run of cases, raised when a manager confirms a case
  if (ctx.confirmedCase && ctx.cond && ctx.cond.ofsted_task) {
    const cond = ctx.cond;
    const first = (await db.query(
      `SELECT to_char(min(manager_confirmed_at AT TIME ZONE 'Europe/London'),'YYYY-MM-DD') AS d FROM infection_cases
        WHERE condition_key = $1 AND manager_confirmed_at > now() - ($2 || ' days')::interval AND status <> 'not_infectious'`, [cond.key, String(Math.max(cond.watch_days, 14))])).rows[0].d || today;
    const ins = await db.query(`INSERT INTO infection_alerts (kind, condition_key, window_key, case_count) VALUES ('notifiable',$1,$2,1) ON CONFLICT DO NOTHING RETURNING id`, [cond.key, first]);
    if (ins.rows[0]) {
      const o = await ownerId(db, cfg);
      const policy = cfg.policyRef ? `, ${cfg.policyRef}` : '';
      const taskId = await upsertTask(db, `notifiable-${cond.key}-${first}`, { title: `Tell Ofsted (and act on UKHSA advice): confirmed ${R.inSentence(cond.name)}${policy}`,
        description: `${cond.name} is a notifiable disease (Health Protection (Notification) Regulations 2010). A case was confirmed on the illness tracker (case ${ctx.confirmedCase}).\n` +
          `Ofsted asks to be told as soon as reasonably practicable, and within 14 days. Act on any advice from ${who}.\nIf this illness should not raise this task, switch it off for the condition in Roost → Illness rules.`,
        priority: 'high', due: R.addDays(today, 14), owner: o, linked_to: 'infection_case', linked_id: ctx.confirmedCase });
      await db.query('UPDATE infection_alerts SET task_id = $2 WHERE id = $1', [ins.rows[0].id, taskId]);
      if (o) tell('infection_notifiable', 'staff', o, `Notifiable disease confirmed: ${R.inSentence(cond.name)}`, `Tell Ofsted within 14 days and act on UKHSA advice. The task is on your list.`,
        { relatedTable: 'tasks', relatedId: taskId, link: '/illness-tracker.html#alerts', priority: 'high' });
    }
  }
}

// ── reading ───────────────────────────────────────────────────────────────────────────────────────
/**
 * The tracker for staff. level: 'manager' (everything) | 'staff' (first names, due-back dates, no answers).
 * roomId narrows the child list to one room (a Nest tablet); the counts stay whole-setting.
 */
async function tracker(db, { level = 'staff', roomId = null, history = false, days = 30 } = {}) {
  const cfg = await config(db);
  const conds = await conditions(db, { all: true });
  const byKey = new Map(conds.map((c) => [c.key, c]));
  const { rows } = await db.query(
    `SELECT ${CASE_COLS}, COALESCE(NULLIF(c.preferred_name,''), c.first_name) AS first_name, c.last_name, r.name AS room_name
       FROM infection_cases k LEFT JOIN children c ON c.id = k.child_id LEFT JOIN rooms r ON r.id = k.room_id
      WHERE ${history ? `k.created_at > now() - ($1 || ' days')::interval` : `(k.status IN ('reported','confirmed') OR k.cleared_at > now() - ($1 || ' days')::interval)`}
      ORDER BY (k.status IN ('reported','confirmed')) DESC, k.created_at DESC LIMIT 500`, [String(history ? Math.min(730, days) : 14)]);
  const manager = level === 'manager';
  const cases = rows.filter((k) => manager || !roomId || k.room_id === roomId).map((k) => {
    const c = byKey.get(k.condition_key) || {};
    const base = { id: k.id, child_id: k.child_id, first_name: k.first_name, room_id: k.room_id, room_name: k.room_name, condition_key: k.condition_key, condition_name: c.name || k.condition_key,
      status: k.status, reported_on: k.reported_on, earliest_return_on: k.earliest_return_on, return_basis: k.return_basis, source: k.source };
    if (!manager) return base;
    return { ...base, last_name: k.last_name, other_text: k.other_text, symptoms_started: k.symptoms_started, rash_or_last_episode_on: k.rash_or_last_episode_on, rash_or_last_episode_part: k.rash_or_last_episode_part,
      seen_state: k.seen_state, seen_by: k.seen_by, seen_on: k.seen_on, confirmed: k.confirmed, confirmed_by: k.confirmed_by, confirmed_on: k.confirmed_on, antibiotics_started_at: k.antibiotics_started_at,
      household_unwell: k.household_unwell, parent_notes: k.parent_notes, manager_confirmed_at: k.manager_confirmed_at, return_override_reason: k.return_override_reason, cleared_at: k.cleared_at,
      absence_id: k.absence_id, start_question: c.start_question || null };
  });
  const cur = rows.filter((k) => ['reported', 'confirmed'].includes(k.status));
  const sum = new Map();
  for (const k of cur) {
    const c = byKey.get(k.condition_key) || { name: k.condition_key };
    if (!sum.has(k.condition_key)) sum.set(k.condition_key, { condition_key: k.condition_key, name: c.name, reported: 0, confirmed: 0, rooms: {}, what_to_look_for: c.what_to_look_for || null, rule: ruleWords(c, cfg),
      ukhsa: c.ukhsa_exclusion_text || null, pregnancy: c.advice_for_pregnant || null, immunosuppressed: c.advice_for_immunosuppressed || null, hpt: c.hpt_contact_text || null, link: c.source_url || null, latest_on: k.reported_on });
    const s = sum.get(k.condition_key);
    s[k.status]++; s.rooms[k.room_name || 'No room'] = (s.rooms[k.room_name || 'No room'] || 0) + 1; if (k.reported_on > s.latest_on) s.latest_on = k.reported_on;
  }
  const staff = await staffCounts(db, 14);
  const notices = (await db.query(`SELECT id, condition_key, status, version, case_count, to_char(latest_case_on,'YYYY-MM-DD') AS latest_case_on, payload, (draft_payload IS NOT NULL) AS update_waiting, published_at, published_how,
      to_char(window_ends_on,'YYYY-MM-DD') AS window_ends_on FROM infection_notices WHERE status IN ('pending_review','published') ORDER BY created_at DESC`)).rows;
  const out = { level, mode: cfg.mode, summary: [...sum.values()].sort((a, b) => (b.reported + b.confirmed) - (a.reported + a.confirmed)), cases,
    staff: { dv: staff.dv, other: staff.other }, notices: notices.map((n) => ({ id: n.id, condition_key: n.condition_key, status: n.status, headline: n.payload.headline, case_count: n.case_count, latest_case_on: n.latest_case_on,
      update_waiting: n.update_waiting, published_at: n.published_at, window_ends_on: n.window_ends_on })) };
  if (manager) {
    const fam = (await db.query(`SELECT count(DISTINCT fk)::int AS n FROM (SELECT min(pa.child_id) AS fk FROM parent_portal_access pa JOIN children c ON c.id = pa.child_id AND c.is_active WHERE pa.is_active GROUP BY lower(pa.email)) x`)).rows[0].n;
    for (const n of out.notices) {
      const r = (await db.query(`SELECT count(DISTINCT family_key) FILTER (WHERE acknowledged_at IS NOT NULL)::int AS read FROM infection_notice_seen s JOIN infection_notices n ON n.id = s.notice_id AND s.version = n.version WHERE s.notice_id = $1`, [n.id])).rows[0];
      n.families_read = r.read; n.families = fam;
    }
    out.alerts = (await db.query(`SELECT a.kind, a.condition_key, a.window_key, a.case_count, a.task_id, a.created_at, t.status AS task_status, t.title AS task_title
        FROM infection_alerts a LEFT JOIN tasks t ON t.id = a.task_id WHERE a.created_at > now() - interval '60 days' ORDER BY a.created_at DESC LIMIT 20`)).rows;
    out.hpt = { name: cfg.hptName, phone: cfg.hptPhone, checklist: R.HPT_CHECKLIST };
  }
  return out;
}

/** Counts only, for the CSV export. */
async function countsByMonth(db, months = 12) {
  return (await db.query(
    `SELECT to_char(date_trunc('month', k.created_at AT TIME ZONE 'Europe/London'),'YYYY-MM') AS month, c.name AS condition, COALESCE(r.name,'') AS room,
            count(*)::int AS cases, count(*) FILTER (WHERE k.manager_confirmed_at IS NOT NULL)::int AS confirmed, count(*) FILTER (WHERE k.status = 'not_infectious')::int AS not_infectious
       FROM infection_cases k JOIN infection_conditions c ON c.key = k.condition_key LEFT JOIN rooms r ON r.id = k.room_id
      WHERE k.created_at > now() - ($1 || ' months')::interval GROUP BY 1,2,3 ORDER BY 1 DESC, 2, 3`, [String(Math.min(60, months))])).rows;
}

/** "Off until [date] (illness)" for the register: child id -> { until, condition }. Staff screens only. */
async function offNow(db) {
  const { rows } = await db.query(
    `SELECT k.child_id, to_char(max(k.earliest_return_on),'YYYY-MM-DD') AS until, min(c.name) AS condition
       FROM infection_cases k JOIN infection_conditions c ON c.key = k.condition_key WHERE k.status IN ('reported','confirmed') AND k.child_id IS NOT NULL GROUP BY k.child_id`);
  return rows;
}

// ── parents ───────────────────────────────────────────────────────────────────────────────────────
/** The family behind a sign-in: its current children and its key. null = not a current family. */
async function familyOf(db, email) {
  const { rows } = await db.query(
    `SELECT c.id, COALESCE(NULLIF(c.preferred_name,''), c.first_name) AS first_name, c.room_id
       FROM parent_portal_access pa JOIN children c ON c.id = pa.child_id
      WHERE lower(pa.email) = $1 AND pa.is_active = true AND COALESCE(pa.access_level, 'full') <> 'enquiry'
        AND c.is_active = true AND (c.leave_date IS NULL OR c.leave_date >= CURRENT_DATE) ORDER BY c.id`, [String(email || '').toLowerCase()]);
  return rows.length ? { key: 'c' + rows[0].id, children: rows } : null;
}

const noticeForParents = (n) => ({ id: Number(n.id), version: n.version, ...n.payload, published_on: n.published_at ? londonYmd(new Date(n.published_at)) : null, closed: n.status === 'closed' });

/** Everything the parents' "Illnesses at nursery" page shows. Never a child other than the family's own. */
async function forFamily(db, email) {
  const fam = await familyOf(db, email);
  if (!fam) return null;
  const cfg = await config(db);
  const live = (await db.query(`SELECT * FROM infection_notices WHERE status = 'published' ORDER BY updated_at DESC`)).rows;
  const past = (await db.query(`SELECT * FROM infection_notices WHERE status = 'closed' AND published_at IS NOT NULL AND closed_at > now() - interval '30 days' ORDER BY closed_at DESC LIMIT 20`)).rows;
  const seen = (await db.query(`SELECT notice_id, version, acknowledged_at FROM infection_notice_seen WHERE family_key = $1`, [fam.key])).rows;
  const acked = new Set(seen.filter((s) => s.acknowledged_at).map((s) => `${s.notice_id}:${s.version}`));
  const conds = (await conditions(db)).filter((c) => c.show_to_parents && !['not_sure', 'other'].includes(c.key));
  const mine = (await db.query(`SELECT ${CASE_COLS} FROM infection_cases k WHERE k.child_id = ANY($1::int[]) AND k.created_at > now() - interval '90 days' ORDER BY k.created_at DESC LIMIT 20`, [fam.children.map((c) => c.id)])).rows;
  const names = Object.fromEntries(fam.children.map((c) => [c.id, c.first_name]));
  return {
    current: live.map(noticeForParents), unseen: live.filter((n) => !acked.has(`${n.id}:${n.version}`)).map(noticeForParents), recent: past.map(noticeForParents),
    list: conds.map((c) => publicCondition(c, cfg)),
    mine: mine.map((k) => ({ id: Number(k.id), child_id: k.child_id, first_name: names[k.child_id], condition_key: k.condition_key, status: k.status, reported_on: k.reported_on, earliest_return_on: k.earliest_return_on,
      confirmed: k.confirmed, absence_id: k.absence_id })),
    source: { url: SEED.source.url, checked_on: cfg.checkedOn },
  };
}

async function markSeen(db, email, noticeId, acknowledge) {
  const fam = await familyOf(db, email);
  if (!fam) throw bad(403, 'Not available');
  const n = (await db.query(`SELECT id, version FROM infection_notices WHERE id = $1 AND status = 'published'`, [parseInt(noticeId, 10) || 0])).rows[0];
  if (!n) throw bad(404, 'No such notice');
  await db.query(`INSERT INTO infection_notice_seen (notice_id, family_key, version, acknowledged_at) VALUES ($1,$2,$3,$4)
                  ON CONFLICT (notice_id, family_key, version) DO UPDATE SET acknowledged_at = COALESCE(infection_notice_seen.acknowledged_at, EXCLUDED.acknowledged_at)`,
    [n.id, fam.key, n.version, acknowledge ? new Date() : null]);
  return { ok: true };
}

// ── the rules page ────────────────────────────────────────────────────────────────────────────────
async function saveRule(db, key, body, staffId) {
  const c = await condition(db, key);
  if (!c) throw bad(404, 'No such condition');
  const sets = [], vals = [key];
  const put = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if ('nursery_rule' in body) {
    const r = body.nursery_rule;
    if (r != null && !R.validRule(r)) throw bad(400, 'That rule cannot be read');
    put('nursery_rule', r == null ? null : JSON.stringify(r)); put('nursery_rule_set_by', staffId); put('nursery_rule_set_at', new Date());
    if (r == null && !('nursery_rule_text' in body)) put('nursery_rule_text', null);
  }
  if ('nursery_rule_text' in body) put('nursery_rule_text', clip(body.nursery_rule_text, 400));
  if ('watch_days' in body) { const n = parseInt(body.watch_days, 10); if (!(n >= 0 && n <= 120)) throw bad(400, 'Watch days: 0 to 120'); put('watch_days', n); }
  for (const k of ['ofsted_task', 'active', 'notice_allowed']) if (k in body) { if (k === 'notice_allowed' && c.category === 'private' && body[k]) throw bad(400, 'This is never told to families'); put(k, !!body[k]); }
  if (!sets.length) return c;
  await db.query(`UPDATE infection_conditions SET ${sets.join(', ')}, updated_at = now() WHERE key = $1`, vals);
  return condition(db, key);
}

/** Bring the UKHSA half of every row in line with src/content/infection-conditions.json. Never touches the setting's own rule. */
async function seedConditions(db) {
  let added = 0, updated = 0;
  for (const c of SEED.conditions) {
    const r = await db.query(
      `INSERT INTO infection_conditions (key, name, what_to_look_for, ukhsa_exclusion_text, ukhsa_exclusion_rule, hpt_contact_text, hpt_contact_rule, notifiable, ofsted_task, advice_for_pregnant,
          advice_for_immunosuppressed, watch_days, category, start_question, show_to_parents, notice_allowed, common_rank, source_url, source_read_on, sort)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       ON CONFLICT (key) DO UPDATE SET name=EXCLUDED.name, what_to_look_for=EXCLUDED.what_to_look_for, ukhsa_exclusion_text=EXCLUDED.ukhsa_exclusion_text, ukhsa_exclusion_rule=EXCLUDED.ukhsa_exclusion_rule,
          hpt_contact_text=EXCLUDED.hpt_contact_text, hpt_contact_rule=EXCLUDED.hpt_contact_rule, notifiable=EXCLUDED.notifiable, advice_for_pregnant=EXCLUDED.advice_for_pregnant,
          advice_for_immunosuppressed=EXCLUDED.advice_for_immunosuppressed, category=EXCLUDED.category, start_question=EXCLUDED.start_question, show_to_parents=EXCLUDED.show_to_parents,
          common_rank=EXCLUDED.common_rank, source_url=EXCLUDED.source_url, source_read_on=EXCLUDED.source_read_on, sort=EXCLUDED.sort, updated_at=now()
       RETURNING (xmax = 0) AS inserted`,
      [c.key, c.name, c.what_to_look_for, c.ukhsa_exclusion_text, c.ukhsa_exclusion_rule ? JSON.stringify(c.ukhsa_exclusion_rule) : null, c.hpt_contact_text, c.hpt_contact_rule ? JSON.stringify(c.hpt_contact_rule) : null,
        c.notifiable, c.advice_for_pregnant, c.advice_for_immunosuppressed, c.watch_days, c.category, c.start_question, c.show_to_parents, c.notice_allowed, c.common_rank, c.source_url,
        c.source_url ? SEED.source.read_on : null, c.sort]);
    if (r.rows[0].inserted) added++; else updated++;
  }
  return { added, updated, total: SEED.conditions.length };
}

/** The yearly "check the rules against GOV.UK" task. */
async function reviewTask(db, checkedOn) {
  const cfg = await config(db);
  const due = R.addDays(checkedOn, 365);
  return upsertTask(db, `rules-review-${due.slice(0, 4)}`, { title: 'Check the illness rules against GOV.UK (yearly)', priority: 'medium', due, owner: await ownerId(db, cfg),
    description: `Open Roost → Illness rules. Compare each row with ${SEED.source.url} and press "Checked today". If GOV.UK has changed, ask for the list to be rebuilt (scripts/b719/fetch-govuk.sh, build-seed.js, seed.js).` });
}

module.exports = { MANAGER_ROLES, flagOn, config, conditions, condition, publicCondition, ruleWords, cleanAnswers, returnFor, createCase, updateCase, getCase, act, refresh, publishNotice, rejectNotice,
  tracker, countsByMonth, offNow, staffCounts, familyOf, forFamily, markSeen, saveRule, seedConditions, reviewTask, forbiddenWords, roomBooked, londonYmd, SEED };
