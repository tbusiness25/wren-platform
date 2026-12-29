'use strict';
/* ===========================================================================
 * supervision-cycle.js — b730 (2026-12-09)
 *
 * "Each month the staff member adds their notes to their profile, and at the
 *  end of the month they just have a five-minute chat to go over it with the
 *  manager and it gets signed off. Maybe every two months."
 *
 * ONE supervisions module. This file adds no second record of a supervision:
 *   - the chat is a row in ladn.supervisions with mode = 'cycle';
 *   - its targets are ladn.supervision_targets;
 *   - both signatures are ladn.document_signatures rows (b661), so the staff
 *     member's signature is asked for by the same pop-up as a policy.
 * What is new is the monthly notes (supervision_monthly_notes), the editable
 * questions and competencies, the cycle setting and the amendment log.
 *
 * NOTHING HERE SENDS ANYTHING. No email, push, text or bell row. The "notes
 * due" reminder is worked out when a page asks for it.
 *
 * A SAFEGUARDING WORRY IS NEVER STORED HERE. screenKeyChildren() drops any
 * key-child text that reads like one and tells the page to show the
 * safeguarding route instead. Nothing about the dropped text is kept, not
 * even that it happened.
 * ===========================================================================*/

const crypto = require('crypto');
const SO = require('./sign-off');

const S = () => process.env.PG_SCHEMA || 'ladn';
const TZ = 'Europe/London';
const MANAGER_ROLES = ['manager', 'deputy_manager', 'admin'];
const SETTING_MONTHS = 'supervision_cycle_months';
const SETTING_START = 'supervision_cycle_start';
const SAFEGUARDING_URL = process.env.SAFEGUARDING_NEW_URL || 'https://ey.example-nursery.co.uk/ey/safeguarding/new';
const MAX_NEW_TARGETS = 3;
const TEXT_MAX = 2000;

// ── months ───────────────────────────────────────────────────────────────────
// A month is the string 'YYYY-MM'. Dates never go through JS Date timezones.
const isMonth = m => typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
const monthAdd = (m, n) => {
  const [y, mo] = m.split('-').map(Number);
  const t = y * 12 + (mo - 1) + n;
  return Math.floor(t / 12) + '-' + String((t % 12) + 1).padStart(2, '0');
};
const monthDiff = (a, b) => {            // b - a, in months
  const [ay, am] = a.split('-').map(Number), [by, bm] = b.split('-').map(Number);
  return (by * 12 + bm) - (ay * 12 + am);
};
const monthFirst = m => m + '-01';
const monthLast = m => {
  const [y, mo] = m.split('-').map(Number);
  return m + '-' + String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0');
};
const monthOf = v => { const s = SO.ymd(v); return s ? s.slice(0, 7) : null; };
const monthLabel = m => {
  if (!isMonth(m)) return '';
  const [y, mo] = m.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, 1)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
};
const monthsBetween = (a, b) => { const out = []; for (let m = a; monthDiff(m, b) >= 0; m = monthAdd(m, 1)) out.push(m); return out; };

async function today(db) {
  const { rows } = await db.query(`SELECT to_char((now() AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD') AS d`);
  return rows[0].d;
}

// ── who ──────────────────────────────────────────────────────────────────────
const roleGroup = role => {
  const r = String(role || '').toLowerCase();
  if (['manager', 'deputy_manager', 'headteacher'].includes(r)) return 'manager';
  if (r === 'room_leader') return 'room_leader';
  if (r === 'apprentice') return 'apprentice';
  if (['cook', 'chef'].includes(r)) return 'kitchen';
  if (['admin', 'accountant', 'it_support'].includes(r)) return 'office';
  return 'practitioner';
};
/** Which competency groups a role is rated against. Room leaders are practitioners too. */
const groupsFor = role => {
  const g = roleGroup(role);
  if (g === 'room_leader') return ['all', 'practitioner', 'room_leader'];
  if (g === 'apprentice') return ['all', 'practitioner', 'apprentice'];
  if (g === 'practitioner') return ['all', 'practitioner'];
  return ['all', g];
};

async function staffRow(db, id) {
  const { rows } = await db.query(
    `SELECT s.id, TRIM(COALESCE(s.first_name,'') || ' ' || COALESCE(s.last_name,'')) AS name, s.first_name,
            s.role, s.room_id, r.name AS room_name, s.job_title, to_char(s.contract_start,'YYYY-MM-DD') AS contract_start,
            (s.is_active = true AND COALESCE(s.terminated,false) = false) AS active
       FROM ${S()}.staff s LEFT JOIN ${S()}.rooms r ON r.id = s.room_id WHERE s.id = $1`, [id]);
  return rows[0] || null;
}

/** Everyone who has supervision: working staff. The office logins (admin, accountant) are not in the due list. */
async function staffInCycle(db) {
  const { rows } = await db.query(
    `SELECT s.id, TRIM(COALESCE(s.first_name,'') || ' ' || COALESCE(s.last_name,'')) AS name,
            s.role, s.room_id, r.name AS room_name, to_char(s.contract_start,'YYYY-MM-DD') AS contract_start
       FROM ${S()}.staff s LEFT JOIN ${S()}.rooms r ON r.id = s.room_id
      WHERE s.is_active = true AND COALESCE(s.terminated,false) = false AND COALESCE(s.is_demo,false) = false
        AND s.role NOT IN ('admin','accountant','it_support')
      ORDER BY s.first_name, s.last_name`);
  return rows;
}

// ── the cycle ────────────────────────────────────────────────────────────────
async function getSettings(db) {
  const { rows } = await db.query(
    `SELECT key, value FROM ${S()}.settings WHERE key = ANY($1::text[])`, [[SETTING_MONTHS, SETTING_START]]);
  const map = {}; rows.forEach(r => { map[r.key] = r.value; });
  let start = map[SETTING_START];
  if (!isMonth(start)) {
    // First use: the cycle starts this month. Written once so "first chat due" never moves.
    start = (await today(db)).slice(0, 7);
    await db.query(`INSERT INTO ${S()}.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [SETTING_START, start]);
  }
  return { every_months: map[SETTING_MONTHS] === '1' ? 1 : 2, start };
}

async function setEveryMonths(db, n, by) {
  const v = n === 1 ? '1' : '2';
  await db.query(
    `INSERT INTO ${S()}.settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [SETTING_MONTHS, v, by || null]);
}

async function overrides(db) {
  const { rows } = await db.query(`SELECT staff_id, every_months FROM ${S()}.supervision_cycle_overrides`);
  const m = {}; rows.forEach(r => { m[r.staff_id] = r.every_months; });
  return m;
}

/**
 * Where one person stands this month.
 *   last  = month of their last signed-off chat (cycle rows first, then any older completed supervision)
 *   due   = the month the next chat is due: last + N, or for somebody with no chat yet the cycle start
 *           (or the month they joined, if later) + N - 1
 *   status: done (signed off this month) | due | overdue | not_due
 */
function standing({ every, start, contractStart, lastMonth, doneThisMonth, current }) {
  let due;
  if (lastMonth) due = monthAdd(lastMonth, every);
  else {
    let from = start;
    const joined = contractStart ? contractStart.slice(0, 7) : null;
    if (isMonth(joined) && monthDiff(from, joined) > 0) from = joined;
    due = monthAdd(from, every - 1);
  }
  let status = 'not_due';
  if (doneThisMonth) status = 'done';
  else if (monthDiff(due, current) > 0) status = 'overdue';
  else if (due === current) status = 'due';
  const periodStart = lastMonth ? monthAdd(lastMonth, 1) : monthAdd(current, -(every - 1));
  return {
    every_months: every, last_month: lastMonth || null, due_month: due, due_label: monthLabel(due), status,
    months_overdue: status === 'overdue' ? monthDiff(due, current) : 0,
    // The chat held now covers everything since the last one, up to this month.
    period_start: monthDiff(periodStart, current) >= 0 ? periodStart : current, period_end: current,
  };
}

async function lastDone(db, staffIds) {
  const { rows } = await db.query(
    `SELECT staff_id,
            to_char(MAX(period_end) FILTER (WHERE mode = 'cycle'), 'YYYY-MM') AS cycle_month,
            to_char(MAX(COALESCE(conducted_date, scheduled_date)) FILTER (WHERE mode <> 'cycle'), 'YYYY-MM') AS other_month
       FROM ${S()}.supervisions
      WHERE status = 'completed' AND staff_id = ANY($1::int[])
      GROUP BY staff_id`, [staffIds]);
  const m = {};
  rows.forEach(r => {
    const a = r.cycle_month, b = r.other_month;
    m[r.staff_id] = a && b ? (monthDiff(a, b) > 0 ? b : a) : (a || b || null);
    m[r.staff_id + ':cycle'] = a || null;
  });
  return m;
}

async function standingFor(db, staff, current) {
  const set = await getSettings(db);
  const ov = await overrides(db);
  const ld = await lastDone(db, [staff.id]);
  const every = ov[staff.id] || set.every_months;
  return Object.assign(standing({
    every, start: set.start, contractStart: staff.contract_start, lastMonth: ld[staff.id] || null,
    doneThisMonth: ld[staff.id + ':cycle'] === current, current,
  }), { overridden: !!ov[staff.id], nursery_every_months: set.every_months });
}

// ── questions and competencies ───────────────────────────────────────────────
async function questions(db, { all } = {}) {
  const { rows } = await db.query(
    `SELECT id, qkey, kind, label, help, low_label, high_label, theme_tag, sort_order, active, built_in
       FROM ${S()}.supervision_cycle_questions ${all ? '' : 'WHERE active'} ORDER BY sort_order, id`);
  return rows;
}
async function competencies(db, { role, all } = {}) {
  const { rows } = await db.query(
    `SELECT id, ckey, role_group, label, sort_order, active
       FROM ${S()}.supervision_competencies ${all ? '' : 'WHERE active'} ORDER BY sort_order, id`);
  if (all || !role) return rows;
  const g = groupsFor(role);
  return rows.filter(r => g.includes(r.role_group));
}

// ── key children ─────────────────────────────────────────────────────────────
/** First names only: the form is on the person's own phone, and a first name is all it needs. */
async function keyChildren(db, staffId) {
  const { rows } = await db.query(
    `SELECT id, COALESCE(NULLIF(TRIM(preferred_name),''), first_name) AS first_name
       FROM ${S()}.children
      WHERE key_person_id = $1 AND COALESCE(is_active, true) = true AND COALESCE(status,'active') = 'active'
        AND (leave_date IS NULL OR leave_date >= CURRENT_DATE) AND erased_at IS NULL
      ORDER BY first_name, id`, [staffId]);
  return rows;
}

// Words that mean "this belongs on the safeguarding route, not in supervision notes".
// Deliberately broad: a false alarm costs one tap to rephrase; a miss puts a disclosure in an HR record.
const SAFEGUARDING_RX = new RegExp([
  'safeguard', 'disclos', '\\babus', 'neglect', 'bruis', 'unexplained', '\\binjur', 'smack', 'self[- ]?harm',
  'sexual', 'domestic', '\\bviolen', '\\bfgm\\b', 'child protection', '\\bcp plan\\b', 'social (worker|services|care)',
  '\\blado\\b', '\\bmash\\b', '\\bhit(s|ting)? (him|her|them|me)\\b', 'scared (of|to go) home', 'afraid (of|to go) home',
  'hungry (every|all the)', 'not (being )?fed', '\\bgroom', 'exploit', 'radicalis', '\\bprevent\\b concern',
].join('|'), 'i');
const looksLikeSafeguarding = t => SAFEGUARDING_RX.test(String(t || ''));

// ── cleaning what a person typed ─────────────────────────────────────────────
const txt = (v, max) => String(v == null ? '' : v).replace(/\u0000/g, '').replace(/\r\n/g, '\n').trim().slice(0, max || TEXT_MAX);
const score = v => { const n = parseInt(v, 10); return Number.isInteger(n) && n >= 1 && n <= 5 ? n : null; };

/**
 * Turn a posted answers object into what is stored. Only active questions are kept; anything else
 * is dropped. Returns { answers, held } — held lists the key-child boxes that were NOT stored because
 * they read like a safeguarding worry (or the person said it was one).
 * ctx: { questions, competencies, keyChildIds:Set, observationIds:Set, themeIds:Set, cpdThemeId }
 */
function cleanAnswers(raw, ctx) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {}, held = [];
  for (const q of ctx.questions) {
    const v = src[q.qkey];
    if (v == null) continue;
    if (q.kind === 'scale') { const n = score(v); if (n) out[q.qkey] = n; }
    else if (q.kind === 'text') { const t = txt(v); if (t) out[q.qkey] = t; }
    else if (q.kind === 'practice') {
      const t = txt(v.text); const oid = parseInt(v.observation_id, 10);
      const o = {}; if (t) o.text = t;
      if (Number.isInteger(oid) && ctx.observationIds.has(oid)) o.observation_id = oid;
      if (Object.keys(o).length) out[q.qkey] = o;
    } else if (q.kind === 'key_children') {
      const kc = {};
      for (const cid of Object.keys(v || {})) {
        const id = parseInt(cid, 10);
        if (!Number.isInteger(id) || !ctx.keyChildIds.has(id)) continue;       // only their own key children
        const c = v[cid] || {}, o = {};
        for (const f of ['progress', 'worries', 'support']) {
          const t = txt(c[f], 1200);
          if (!t) continue;
          if (c.safeguarding === true || looksLikeSafeguarding(t)) { held.push({ child_id: id, field: f }); continue; }
          o[f] = t;
        }
        if (c.safeguarding === true && !held.some(h => h.child_id === id)) held.push({ child_id: id, field: 'worries' });
        if (Object.keys(o).length) kc[id] = o;
      }
      if (Object.keys(kc).length) out[q.qkey] = kc;
    } else if (q.kind === 'training') {
      const ids = (Array.isArray(v.theme_ids) ? v.theme_ids : []).map(n => parseInt(n, 10)).filter(n => ctx.themeIds.has(n));
      const t = txt(v.text, 800); const o = {};
      if (ids.length) o.theme_ids = Array.from(new Set(ids));
      if (v.weekly === true) o.weekly = true;
      if (t) o.text = t;
      if (Object.keys(o).length) out[q.qkey] = o;
    } else if (q.kind === 'cpd_reflection') {
      const t = txt(v.text);
      if (t) out[q.qkey] = { text: t, theme_id: ctx.cpdThemeId || null };
    } else if (q.kind === 'competencies') {
      const keys = new Set(ctx.competencies.map(c => c.ckey)); const o = {};
      for (const k of Object.keys(v || {})) { const n = score(v[k]); if (n && keys.has(k)) o[k] = n; }
      if (Object.keys(o).length) out[q.qkey] = o;
    }
  }
  return { answers: out, held };
}

/** Is there enough to hand in? The two scales and one piece of writing. Everything else is optional. */
function readyToSubmit(answers, qs) {
  const missing = [];
  for (const q of qs) {
    if (q.kind === 'scale' && q.built_in && !answers[q.qkey]) missing.push(q.label);
    if (q.kind === 'practice' && !(answers[q.qkey] && answers[q.qkey].text)) missing.push(q.label);
  }
  return missing;
}

// ── the CPD weekly schedule (b262) ───────────────────────────────────────────
/** The deep-dive theme running in a month: the half-term that covers most of it. Never throws. */
async function cpdForMonth(db, month) {
  try {
    const { rows } = await db.query(
      `SELECT th.id, th.title, th.evaluation_area, th.summary,
              to_char(t.start_date,'YYYY-MM-DD') AS start_date, to_char(t.end_date,'YYYY-MM-DD') AS end_date,
              GREATEST(0, (LEAST(t.end_date, $2::date) - GREATEST(t.start_date, $1::date)) + 1) AS days
         FROM ${S()}.cpd_themes th
         JOIN ${S()}.school_terms t ON t.academic_year = th.academic_year AND t.term = th.term AND t.half = th.half
        WHERE th.active AND t.start_date <= $2::date AND t.end_date >= $1::date
        ORDER BY days DESC, t.start_date DESC LIMIT 1`, [monthFirst(month), monthLast(month)]);
    if (!rows.length) return null;
    const th = rows[0];
    let article = null;
    try {
      const { rows: a } = await db.query(
        `SELECT a.id, a.title, a.week_no FROM ${S()}.cpd_theme_articles a
          WHERE a.theme_id = $1 AND a.status = 'published'
            AND a.week_no = GREATEST(1, ((date_trunc('week', (now() AT TIME ZONE '${TZ}'))::date - date_trunc('week', $2::date)::date) / 7) + 1)
          LIMIT 1`, [th.id, th.start_date]);
      article = a[0] || null;
    } catch (_) { /* the weekly article is a nicety */ }
    return { theme_id: th.id, title: th.title, area: th.evaluation_area, summary: th.summary, start_date: th.start_date, end_date: th.end_date, this_week: article };
  } catch (e) { console.error('[supervision-cycle] cpdForMonth:', e.message); return null; }
}
async function allThemes(db) {
  try {
    const { rows } = await db.query(`SELECT id, title FROM ${S()}.cpd_themes WHERE active ORDER BY sort_order, id`);
    return rows;
  } catch (_) { return []; }
}

/** How many monthly reflections a person has handed in on a theme. Used by the deep-dive sign-off (b262). */
async function reflectionsOnTheme(db, themeId, staffId) {
  try {
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM ${S()}.supervision_monthly_notes
        WHERE staff_id = $2 AND cpd_theme_id = $1 AND status = 'submitted'
          AND length(COALESCE(answers->'cpd_reflection'->>'text','')) >= 10`, [themeId, staffId]);
    return rows[0].n;
  } catch (_) { return 0; }      // table not there yet (code ahead of the migration): count nothing, break nothing
}

// ── notes ────────────────────────────────────────────────────────────────────
async function notesFor(db, staffId, fromMonth, toMonth) {
  const { rows } = await db.query(
    `SELECT id, to_char(month,'YYYY-MM') AS month, answers, status, submitted_at, cpd_theme_id, supervision_id, updated_at
       FROM ${S()}.supervision_monthly_notes
      WHERE staff_id = $1 AND month BETWEEN $2::date AND $3::date ORDER BY month`,
    [staffId, monthFirst(fromMonth), monthFirst(toMonth)]);
  return rows;
}

/** A note can be changed until the chat that covers it has been sent for signing. */
async function noteLocked(db, note) {
  if (!note || !note.supervision_id) return false;
  const { rows } = await db.query(`SELECT status FROM ${S()}.supervisions WHERE id = $1`, [note.supervision_id]);
  return !!rows[0] && ['awaiting_signatures', 'completed'].includes(rows[0].status);
}

/** b730f: has a chat that covers this month already been sent for signing (or locked)? Then the month is closed,
 *  whether or not the person wrote anything for it: a note added afterwards would belong to no record. */
async function monthCovered(db, staffId, month) {
  const { rows } = await db.query(
    `SELECT 1 FROM ${S()}.supervisions
      WHERE staff_id = $1 AND mode = 'cycle' AND status IN ('awaiting_signatures','completed')
        AND period_start <= $2::date AND period_end >= $2::date LIMIT 1`, [staffId, monthFirst(month)]);
  return rows.length > 0;
}

/** In the last week of the month, with nothing handed in: show the nudge. Computed, never sent. */
function reminderFor(todayYmd, note) {
  const month = todayYmd.slice(0, 7);
  const last = parseInt(monthLast(month).slice(8), 10), day = parseInt(todayYmd.slice(8), 10);
  const daysLeft = last - day;
  const handedIn = !!note && note.status === 'submitted';
  return {
    month, month_label: monthLabel(month), days_left: daysLeft, handed_in: handedIn,
    started: !!note, show: !handedIn && daysLeft <= 6,
    text: handedIn ? '' : (daysLeft <= 6
      ? `Your ${monthLabel(month).split(' ')[0]} supervision notes are due by the end of the month (${daysLeft === 0 ? 'today' : daysLeft + (daysLeft === 1 ? ' day' : ' days') + ' left'}). It takes about five minutes.`
      : ''),
  };
}

// ── what the manager sees beside the notes ───────────────────────────────────
/** Counts and course names only. No salary, no HR warning, no absence reason. */
async function periodFacts(db, staffId, fromMonth, toMonth) {
  const a = monthFirst(fromMonth), b = monthLast(toMonth);
  const q = async (sql, p, fb) => { try { return (await db.query(sql, p)).rows; } catch (e) { console.error('[supervision-cycle] facts:', e.message); return fb; } };
  const [cpd, obs, abs, late] = await Promise.all([
    q(`SELECT course_name, to_char(completion_date,'YYYY-MM-DD') AS completed, hours FROM ${S()}.cpd_records
        WHERE staff_id = $1 AND completion_date BETWEEN $2::date AND $3::date ORDER BY completion_date`, [staffId, a, b], []),
    q(`SELECT count(*)::int AS n FROM ${S()}.observations
        WHERE staff_id = $1 AND deleted_at IS NULL AND created_at >= $2::date AND created_at < ($3::date + 1)`, [staffId, a, b], [{ n: null }]),
    q(`SELECT count(*) FILTER (WHERE absence_type = 'sick')::int AS sick_spells,
              COALESCE(sum(days_count) FILTER (WHERE absence_type = 'sick'), 0)::float AS sick_days
         FROM ${S()}.absence_requests
        WHERE staff_id = $1 AND status = 'approved' AND start_date <= $3::date AND COALESCE(end_date, start_date) >= $2::date`, [staffId, a, b], [{ sick_spells: null, sick_days: null }]),
    q(`SELECT count(*)::int AS n FROM ${S()}.course_assignments WHERE staff_id = $1 AND status = 'assigned'`, [staffId], [{ n: null }]),
  ]);
  return {
    cpd_done: cpd.map(c => ({ course: c.course_name, completed: c.completed, hours: c.hours == null ? null : Number(c.hours) })),
    cpd_hours: cpd.reduce((s, c) => s + (Number(c.hours) || 0), 0),
    observations: obs[0].n, sick_spells: abs[0].sick_spells, sick_days: abs[0].sick_days, courses_waiting: late[0].n,
  };
}

async function openTargets(db, staffId, exceptSupervisionId) {
  const { rows } = await db.query(
    `SELECT t.id, t.supervision_id, t.target_text, t.area, to_char(t.due_date,'YYYY-MM-DD') AS due_date, t.achieved,
            to_char(t.achieved_date,'YYYY-MM-DD') AS achieved_date, t.progress_notes, t.course_id, t.cpd_theme_id, t.closed_note,
            (t.due_date IS NOT NULL AND t.due_date < CURRENT_DATE AND NOT COALESCE(t.achieved,false)) AS overdue
       FROM ${S()}.supervision_targets t
      WHERE t.staff_id = $1 AND COALESCE(t.achieved,false) = false AND t.closed_note IS NULL
        AND ($2::int IS NULL OR t.supervision_id IS DISTINCT FROM $2)
      ORDER BY t.due_date NULLS LAST, t.id`, [staffId, exceptSupervisionId || null]);
  return rows;
}
async function reviewTargets(db, supervisionId) {
  const { rows } = await db.query(
    `SELECT id, target_text, area, to_char(due_date,'YYYY-MM-DD') AS due_date, achieved, progress_notes, course_id, cpd_theme_id, course_assignment_id
       FROM ${S()}.supervision_targets WHERE supervision_id = $1 AND closed_note IS NULL ORDER BY id`, [supervisionId]);
  return rows;
}

// ── the five-minute chat agenda ──────────────────────────────────────────────
// Rules, not a model: the same notes always give the same agenda, it is instant,
// and no child's name is ever sent to a model. Children are named by first name
// only because the manager's screen already shows the note they come from.
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };

function buildAgenda({ months, notes, questions: qs, competencies: comps, targets, childNames, managerRatings }) {
  const items = [];
  const byMonth = {}; notes.forEach(n => { byMonth[n.month] = n; });
  const handedIn = notes.filter(n => n.status === 'submitted');
  const latest = handedIn[handedIn.length - 1] || notes[notes.length - 1] || null;
  const add = (title, detail, minutes) => items.push({ title, detail: detail || '', minutes: minutes || 1 });

  const missing = months.filter(m => !byMonth[m] || byMonth[m].status !== 'submitted');
  if (missing.length) add(`Notes not handed in: ${missing.map(m => monthLabel(m)).join(', ')}`, 'Ask what got in the way. Anything worth writing down can go in now.', 1);

  if (latest) {
    const A = latest.answers || {};
    const well = (A.went_well && A.went_well.text) || '';
    if (well) add('Start with what went well', clip(well, 180), 1);

    const lows = [];
    for (const q of qs.filter(x => x.kind === 'scale')) {
      const now = A[q.qkey]; if (!now) continue;
      const prevNote = notes.filter(n => n.month < latest.month && n.answers && n.answers[q.qkey]).pop();
      const prev = prevNote ? prevNote.answers[q.qkey] : null;
      if (now <= 2) lows.push(`${q.label} ${now} out of 5${prev ? ` (was ${prev})` : ''}`);
      else if (prev && prev - now >= 2) lows.push(`${q.label} dropped from ${prev} to ${now}`);
    }
    if (lows.length) add('Wellbeing and workload', lows.join('. ') + '. Ask what would help, and agree one thing.', 1);

    const hard = handedIn.map(n => n.answers && n.answers.found_hard).filter(Boolean);
    if (hard.length) add('What they found hard', clip(hard[hard.length - 1], 180), 1);

    const kc = {};
    handedIn.forEach(n => Object.entries((n.answers && n.answers.key_children) || {}).forEach(([cid, v]) => {
      if (v.worries || v.support) kc[cid] = v;
    }));
    const ids = Object.keys(kc);
    if (ids.length) {
      const names = ids.slice(0, 3).map(id => childNames[id] || 'a key child');
      add('Key children', `${names.join(', ')}${ids.length > 3 ? ` and ${ids.length - 3} more` : ''}: something on their mind or support asked for. A safeguarding worry goes on the safeguarding route, not here.`, 1);
    }

    const tr = handedIn.map(n => n.answers && n.answers.training).filter(Boolean).pop();
    if (tr && (tr.text || (tr.theme_ids || []).length || tr.weekly)) add('Training they would like', clip(tr.text || 'Themes ticked on the form.', 160), 1);

    const refl = handedIn.some(n => n.answers && n.answers.cpd_reflection && n.answers.cpd_reflection.text);
    if (!refl) add('CPD theme', 'No reflection on this period\'s CPD theme yet. Ask what they have tried from it.', 1);

    const self = A.competencies || {};
    const lowC = comps.filter(c => self[c.ckey] && self[c.ckey] <= 2).map(c => c.label);
    const gaps = comps.filter(c => self[c.ckey] && managerRatings && managerRatings[c.ckey] && Math.abs(self[c.ckey] - managerRatings[c.ckey]) >= 2).map(c => c.label);
    if (lowC.length) add('Where they want help', lowC.slice(0, 3).join('; '), 1);
    if (gaps.length) add('Where your rating differs from theirs', gaps.slice(0, 3).join('; ') + '. Say why, with an example.', 1);
  }

  const open = targets || [];
  if (open.length) {
    const over = open.filter(t => t.overdue).length;
    add(`Targets from last time (${open.length}${over ? `, ${over} past the date` : ''})`, open.slice(0, 3).map(t => clip(t.target_text, 70)).join('; '), 1);
  }
  add('Agree up to three targets, then both sign', 'Each target needs a date. The record locks once you have both signed.', 1);
  // Five minutes: keep the first item, the last item and the most pressing in between.
  const keep = items.length > 6 ? items.slice(0, 5).concat(items.slice(-1)) : items;
  return keep.map((it, i) => Object.assign({ n: i + 1 }, it));
}

// ── the record both people sign ──────────────────────────────────────────────
/** Plain words, pinned at the moment the manager signs. This is what the PDF prints. */
function buildRecordText(ctx) {
  const { staff, supervisor, review, months, notes, questions: qs, competencies: comps, targets, carried, facts, childNames, themeTitles } = ctx;
  const L = [];
  const byMonth = {}; notes.forEach(n => { byMonth[n.month] = n; });
  L.push(`## Supervision record: ${staff.name}`);
  L.push(`**Covers:** ${monthLabel(months[0])}${months.length > 1 ? ' to ' + monthLabel(months[months.length - 1]) : ''}`);
  L.push(`**Role:** ${staff.job_title || String(staff.role || '').replace(/_/g, ' ')}${staff.room_name ? ' · ' + staff.room_name : ''}`);
  L.push(`**Supervisor:** ${supervisor.name}`);
  L.push('');
  for (const m of months) {
    const n = byMonth[m];
    L.push(`## ${monthLabel(m)}: ${staff.first_name || staff.name}'s notes`);
    if (!n) { L.push('No notes were written this month.'); L.push(''); continue; }
    if (n.status !== 'submitted') L.push('(These notes were not handed in. They are shown as they stood.)');
    const A = n.answers || {};
    for (const q of qs) {
      const v = A[q.qkey]; if (v == null) continue;
      if (q.kind === 'scale') L.push(`**${q.label}** ${v} out of 5`);
      else if (q.kind === 'text') L.push(`**${q.label}**\n${v}`);
      else if (q.kind === 'practice') L.push(`**${q.label}**\n${v.text || ''}${v.observation_id ? `\n(Linked observation #${v.observation_id})` : ''}`);
      else if (q.kind === 'key_children') {
        L.push(`**${q.label}**`);
        for (const [cid, c] of Object.entries(v)) {
          const bits = [];
          if (c.progress) bits.push(`Getting on: ${c.progress}`);
          if (c.worries) bits.push(`On my mind: ${c.worries}`);
          if (c.support) bits.push(`Support I need: ${c.support}`);
          L.push(`- ${childNames[cid] || 'Key child'}: ${bits.join(' | ')}`);
        }
      } else if (q.kind === 'training') {
        const t = (v.theme_ids || []).map(id => themeTitles[id]).filter(Boolean);
        L.push(`**${q.label}**\n${[t.length ? 'Themes: ' + t.join(', ') : '', v.weekly ? 'More on this month\'s weekly CPD' : '', v.text || ''].filter(Boolean).join('\n')}`);
      } else if (q.kind === 'cpd_reflection') L.push(`**${q.label}${v.theme_id && themeTitles[v.theme_id] ? ' (' + themeTitles[v.theme_id] + ')' : ''}**\n${v.text}`);
      else if (q.kind === 'competencies') {
        L.push(`**${q.label}**`);
        comps.filter(c => v[c.ckey]).forEach(c => L.push(`- ${c.label}: ${v[c.ckey]} out of 5`));
      }
    }
    L.push('');
  }
  L.push('## In this period');
  if (facts.observations != null) L.push(`- Observations written: ${facts.observations}`);
  L.push(`- Training completed: ${facts.cpd_done.length}${facts.cpd_done.length ? ' (' + facts.cpd_done.map(c => c.course).join('; ') + ')' : ''}`);
  if (facts.sick_spells != null) L.push(`- Times off sick: ${facts.sick_spells}`);
  L.push('');
  L.push('## Manager\'s ratings');
  const mr = review.manager_ratings || {};
  const scaleQs = qs.filter(q => q.kind === 'scale');
  const rated = scaleQs.filter(q => mr[q.qkey]).map(q => `- ${q.label} ${mr[q.qkey]} out of 5`)
    .concat(comps.filter(c => mr[c.ckey]).map(c => `- ${c.label}: ${mr[c.ckey]} out of 5`));
  L.push(rated.length ? rated.join('\n') : 'No ratings given.');
  L.push('');
  L.push('## Manager\'s feedback');
  L.push(review.manager_feedback || 'None written.');
  L.push('');
  if (carried.length) {
    L.push('## Targets from before');
    carried.forEach(t => L.push(`- ${t.target_text}${t.due_date ? ' (by ' + SO.fmtDate(t.due_date) + ')' : ''}: ${t.achieved ? 'done' : (t.closed_note ? 'closed, ' + t.closed_note : 'still going')}${t.progress_notes ? '. ' + t.progress_notes : ''}`));
    L.push('');
  }
  L.push('## Targets agreed');
  L.push(targets.length ? targets.map(t => `- ${t.target_text}${t.due_date ? ' (by ' + SO.fmtDate(t.due_date) + ')' : ''}`).join('\n') : 'No new targets.');
  L.push('');
  L.push('By signing you agree this is a fair record of your notes and of what was said. If something is wrong, choose Later and tell your manager before you sign.');
  return L.join('\n');
}

// ── signatures (b661) ────────────────────────────────────────────────────────
const SIGN_KIND = 'supervision';

async function signatureRows(db, supervisionId) {
  const { rows } = await db.query(
    `SELECT id, staff_id, signed_at, signature_name, revoked_at, batch_key, content_hash, audience_label
       FROM ${S()}.document_signatures
      WHERE subject_kind = $1 AND subject_id = $2 AND revoked_at IS NULL ORDER BY id`, [SIGN_KIND, supervisionId]);
  return rows;
}

/** Called after either person signs. When both have, the record locks and its targets take effect. */
async function lockIfBothSigned(db, supervisionId) {
  const s = S();
  const { rows: rv } = await db.query(`SELECT * FROM ${s}.supervisions WHERE id = $1 AND mode = 'cycle'`, [supervisionId]);
  const r = rv[0];
  if (!r || r.locked_at) return { locked: !!(r && r.locked_at) };
  const sigs = await signatureRows(db, supervisionId);
  const staffSig = sigs.find(x => x.staff_id === r.staff_id && x.signed_at && x.content_hash === r.record_hash);
  const mgrSig = sigs.find(x => x.staff_id === r.supervisor_id && x.signed_at && x.content_hash === r.record_hash);
  if (staffSig && !r.staff_signature_at) {
    await db.query(`UPDATE ${s}.supervisions SET staff_signature_at = $2, staff_signoff = true, updated_at = now() WHERE id = $1`, [supervisionId, staffSig.signed_at]);
  }
  if (!staffSig || !mgrSig) return { locked: false };
  const every = r.cycle_months || 2;
  const next = monthLast(monthAdd(monthOf(r.period_end), every));
  await db.query(
    `UPDATE ${s}.supervisions
        SET status = 'completed', conducted_date = (now() AT TIME ZONE '${TZ}')::date, staff_signoff = true, supervisor_signoff = true,
            staff_signature_at = $2, manager_signature_at = COALESCE(manager_signature_at, $3), locked_at = now(), locked_by = $4,
            finalized_at = now(), next_supervision_date = $5::date, updated_at = now()
      WHERE id = $1 AND locked_at IS NULL`, [supervisionId, staffSig.signed_at, mgrSig.signed_at, r.supervisor_id, next]);
  // Targets that name a course become a course assignment (b36's table). A row, not a message.
  const { rows: ts } = await db.query(
    `SELECT id, course_id, due_date FROM ${s}.supervision_targets WHERE supervision_id = $1 AND course_id IS NOT NULL AND course_assignment_id IS NULL AND closed_note IS NULL`, [supervisionId]);
  for (const t of ts) {
    try {
      const { rows: ca } = await db.query(
        `INSERT INTO ${s}.course_assignments (course_id, staff_id, required, due_date, status, assigned_by, notes)
         VALUES ($1,$2,true,$3,'assigned',$4,$5)
         ON CONFLICT (course_id, staff_id) DO UPDATE SET due_date = COALESCE(${s}.course_assignments.due_date, EXCLUDED.due_date)
         RETURNING id`, [t.course_id, r.staff_id, t.due_date, r.supervisor_id, `Agreed in supervision #${supervisionId}`]);
      await db.query(`UPDATE ${s}.supervision_targets SET course_assignment_id = $2 WHERE id = $1`, [t.id, ca[0].id]);
    } catch (e) { console.error('[supervision-cycle] course assignment for target', t.id, e.message); }
  }
  return { locked: true };
}

module.exports = {
  S, TZ, MANAGER_ROLES, SAFEGUARDING_URL, MAX_NEW_TARGETS, SIGN_KIND, SETTING_MONTHS,
  isMonth, monthAdd, monthDiff, monthFirst, monthLast, monthOf, monthLabel, monthsBetween, today,
  roleGroup, groupsFor, staffRow, staffInCycle,
  getSettings, setEveryMonths, overrides, standing, standingFor, lastDone,
  questions, competencies, keyChildren, looksLikeSafeguarding, cleanAnswers, readyToSubmit, txt, score,
  cpdForMonth, allThemes, reflectionsOnTheme, notesFor, noteLocked, monthCovered, reminderFor,
  periodFacts, openTargets, reviewTargets, buildAgenda, buildRecordText, signatureRows, lockIfBothSigned,
  sha: s => crypto.createHash('sha256').update(String(s || ''), 'utf8').digest('hex'),
};
