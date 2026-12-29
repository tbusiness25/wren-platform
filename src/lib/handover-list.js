'use strict';
const H = require('./handover');

const TARGET_SETTING = 'handover_target_date';
const AREAS_SETTING = 'handover_list_areas';
const DEFAULT_TARGET = '2027-01-31';
const FOUNDATIONS = ['funding-foundation', 'payroll-foundation'];
const ROLE_PREFIX = 'using-wren-';

const pad = (n) => String(n).padStart(2, '0');
const todayLondon = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
const addDays = (s, n) => new Date(Date.parse(s + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const addMonths = (s, n) => { const [y, m, d] = s.split('-').map(Number); const t = y * 12 + (m - 1) + n; return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}-${pad(Math.min(d, 28))}`; };
/** ISO weekday 1 (Monday) … 7 (Sunday) */
const isoDow = (s) => ((new Date(s + 'T00:00:00Z').getUTCDay() + 6) % 7) + 1;
const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);

async function setting(db, key, fallback) {
  try { const { rows: [r] } = await db.query('SELECT value FROM settings WHERE key = $1', [key]); return (r && r.value) || fallback; } catch (_) { return fallback; }
}
async function targetDate(db) {
  const v = String(await setting(db, TARGET_SETTING, DEFAULT_TARGET)).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : DEFAULT_TARGET;
}
async function areas(db) {
  try { const a = JSON.parse(await setting(db, AREAS_SETTING, '[]')); return Array.isArray(a) ? a : []; } catch (_) { return []; }
}

/**
 * The next date a job falls due, on or after `today`. null when it has no date (a one-off, or
 * "when it happens"). A daily job is due today (or Monday, at a weekend).
 *   ctx = { anchors, jobs: Map(slug -> rhythm job), expand } from the Wren rhythm, when it can be read
 */
function nextDue(item, today, ctx = {}) {
  const horizon = addMonths(today, 14);
  if (item.rhythm_slug && ctx.jobs && ctx.jobs.get(item.rhythm_slug)) {
    try {
      const hit = ctx.expand(ctx.jobs.get(item.rhythm_slug), today, horizon, ctx.anchors || {}).map((o) => o.due).filter((d) => d >= today).sort()[0];
      if (hit) return hit;
    } catch (_) { /* fall through to the item's own rule */ }
  }
  const rule = item.rule || null;
  if (!rule) return null;
  if (rule.dow != null) {
    const want = Number(rule.dow);
    for (let i = 0; i < 7; i++) {
      const d = addDays(today, i), w = isoDow(d);
      if (want === 0 ? w <= 5 : w === want) return d;
    }
    return null;
  }
  return H.expandRule(rule, today, horizon)[0] || null;
}

async function rhythmCtx(db) {
  try {
    const R = require('./rhythm');
    const [anchors, { rows }] = await Promise.all([R.loadAnchors(db), db.query('SELECT * FROM rhythm_jobs WHERE active AND retired_at IS NULL')]);
    return { anchors, jobs: new Map(rows.map((j) => [j.slug, j])), expand: R.expand };
  } catch (e) { console.error('[handover-list] rhythm:', e.message); return {}; }
}

/** course slug -> { id, name, status, pass_mark_pct, cpd_hours, questions, passed (by staffId), best, tries } */
async function courseStates(db, staffId, slugs) {
  if (!slugs.length) return new Map();
  const { rows } = await db.query(
    `SELECT c.id, c.slug, c.name, c.description, c.status, c.pass_mark_pct, c.cpd_hours, c.duration_minutes, c.target_audience, c.has_practice_task, c.practice_task_prompt,
            (SELECT count(*)::int FROM course_quiz_questions q WHERE q.course_id = c.id) AS questions,
            (SELECT count(*)::int FROM course_sections s WHERE s.course_id = c.id) AS sections,
            (SELECT count(*)::int FROM course_attempts a WHERE a.course_id = c.id AND a.staff_id = $2) AS tries,
            (SELECT max(a.score_pct)::int FROM course_attempts a WHERE a.course_id = c.id AND a.staff_id = $2) AS best,
            EXISTS (SELECT 1 FROM course_attempts a WHERE a.course_id = c.id AND a.staff_id = $2 AND a.passed) AS passed
       FROM courses c WHERE c.slug = ANY($1::text[])`, [slugs, staffId]);
  return new Map(rows.map((r) => [r.slug, r]));
}

const MODES = ['automate', 'delegate', 'clare'];

/**
 * One job's answer, from the b731 columns (read through to_jsonb so a database without them still lists).
 * `window` is in words and dates: the days before its next date the job can be done.
 */
function planOf(row, today, item, ctx) {
  if (!row || !row.mode) return null;
  const due = nextDue(item, today, ctx);
  const win = Number.isInteger(row.window_days) ? row.window_days : null;
  let from = due && win ? addDays(due, -win) : null;
  if (from && from < today) from = today;
  return {
    mode: row.mode, reason: row.mode_reason || null,
    state: row.auto_state || null, exists: row.auto_exists || null, missing: row.auto_missing || null,
    to: row.delegate_to || null, needs: row.delegate_needs || null,
    window_days: win, window_from: from, window_to: due && win ? due : null,
    snooze_ok: !!row.snooze_ok, phone: row.phone || null, phone_note: row.phone_note || null,
  };
}

function planSummary(items) {
  const planned = items.filter((x) => x.plan);
  if (!planned.length) return null;
  const n = (f) => planned.filter(f).length;
  const needs = new Map();
  for (const it of planned) {
    if (!it.plan.to || !it.plan.needs) continue;
    const k = it.plan.needs;
    const row = needs.get(k) || needs.set(k, { needs: k, who: new Set(), jobs: [] }).get(k);
    row.who.add(it.plan.to); row.jobs.push(it.key);
  }
  return {
    automate: n((x) => x.plan.mode === 'automate'), delegate: n((x) => x.plan.mode === 'delegate'), clare: n((x) => x.plan.mode === 'clare'),
    running: n((x) => x.plan.state === 'running'), prepared: n((x) => x.plan.state === 'prepared'), partly: n((x) => x.plan.state === 'partly' || x.plan.state === 'next'),
    phone_yes: n((x) => x.plan.phone === 'yes'), phone_partly: n((x) => x.plan.phone === 'partly'), phone_no: n((x) => x.plan.phone === 'no'),
    can_wait: n((x) => x.plan.snooze_ok), has_window: n((x) => x.plan.window_days),
    permissions: [...needs.values()].map((r) => ({ needs: r.needs, who: [...r.who], jobs: r.jobs.length })).sort((a, b) => b.jobs - a.jobs),
  };
}

/** Everything the page shows: every job with its next date, both ticks and its course; progress per area. */
async function list(db, readerId, today = todayLondon()) {
  const [{ rows }, target, areaList, ctx, reader] = await Promise.all([
    db.query(`SELECT i.key, i.area, i.sort, i.title, i.what, i.how_often, i.freq, i.rule, i.rhythm_slug, i.where_label, i.where_url, i.outside, i.who_now,
                     i.guide_slug, i.course_slug, i.toby_shows, i.watched_at, i.alone_at, i.note, to_jsonb(i) AS plan_row,
                     w.first_name AS watched_by, a.first_name AS alone_by, p.title AS guide_title
                FROM handover_items i
                LEFT JOIN staff w ON w.id = i.watched_by LEFT JOIN staff a ON a.id = i.alone_by
                LEFT JOIN handover_pages p ON p.slug = i.guide_slug
               WHERE i.retired_at IS NULL ORDER BY i.area, i.sort, i.key`),
    targetDate(db), areas(db), rhythmCtx(db), H.reader(db),
  ]);
  const courses = await courseStates(db, readerId, [...new Set(rows.map((r) => r.course_slug).filter(Boolean))]);
  const items = rows.map((r) => {
    const c = r.course_slug ? courses.get(r.course_slug) : null;
    return {
      key: r.key, area: r.area, title: r.title, what: r.what, how_often: r.how_often, freq: r.freq,
      next_due: nextDue(r, today, ctx),
      where_label: r.where_label, where_url: r.where_url, outside: r.outside, who_now: r.who_now,
      guide: r.guide_slug ? { slug: r.guide_slug, title: r.guide_title || null } : null,
      course: c ? { slug: r.course_slug, name: c.name, published: c.status === 'published', passed: c.passed } : null,
      toby_shows: r.toby_shows,
      watched: !!r.watched_at, watched_at: r.watched_at, watched_by: r.watched_by,
      alone: !!r.alone_at, alone_at: r.alone_at, alone_by: r.alone_by,
      note: r.note,
      plan: planOf(r.plan_row, today, r, ctx),
    };
  });
  // b731 — "sort the list so automations come first": inside each area, what Wren does, then what somebody else
  // can do, then what stays with the reader. The order inside each of those is the list's own.
  const rank = (it) => (it.plan ? MODES.indexOf(it.plan.mode) : MODES.length);
  const pos = new Map(items.map((it, i) => [it.key, i]));
  items.sort((x, y) => (x.area === y.area ? rank(x) - rank(y) || pos.get(x.key) - pos.get(y.key) : pos.get(x.key) - pos.get(y.key)));
  const known = new Map(areaList.map((a, i) => [a.key, Object.assign({ order: i }, a)]));
  const byArea = new Map();
  for (const it of items) (byArea.get(it.area) || byArea.set(it.area, []).get(it.area)).push(it);
  const outAreas = [...byArea].map(([key, list]) => {
    const meta = known.get(key) || { key, title: key, icon: '', blurb: '', order: 999 };
    const alone = list.filter((x) => x.alone).length, watched = list.filter((x) => x.watched || x.alone).length;
    return { key, title: meta.title, icon: meta.icon, blurb: meta.blurb, order: meta.order, total: list.length, watched, alone, pct: list.length ? Math.round((alone / list.length) * 100) : 0 };
  }).sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  const total = items.length, alone = items.filter((x) => x.alone).length, watched = items.filter((x) => x.watched || x.alone).length;
  const left = daysBetween(today, target);
  return {
    reader, today, target_date: target, days_left: left,
    total, watched, alone, pct: total ? Math.round((alone / total) * 100) : 0,
    // what "on track" would need: the jobs still to do alone, spread over the weeks that are left
    per_week_needed: left > 0 ? Math.ceil((total - alone) / Math.max(1, left / 7)) : total - alone,
    toby_to_show: items.filter((x) => x.toby_shows && !x.watched && !x.alone).length,
    plan: planSummary(items),
    areas: outAreas, items,
  };
}

/**
 * Tick or untick one of the two boxes. Either of the two people may tick either box; who and when is kept.
 * "Alone" waits for the job's course when that course is published: the reader must have passed it.
 */
async function tick(db, key, which, done, staffId, note) {
  if (!['watched', 'alone'].includes(which)) throw Object.assign(new Error('which is watched or alone.'), { status: 400 });
  if (typeof done !== 'boolean') throw Object.assign(new Error('done must be true or false.'), { status: 400 });
  const { rows: [it] } = await db.query('SELECT key, course_slug FROM handover_items WHERE key = $1 AND retired_at IS NULL', [key]);
  if (!it) throw Object.assign(new Error('No such job on the list.'), { status: 404 });
  if (which === 'alone' && done && it.course_slug) {
    const who = await H.reader(db);
    const c = (await courseStates(db, who ? who.id : staffId, [it.course_slug])).get(it.course_slug);
    if (c && c.status === 'published' && !c.passed) {
      throw Object.assign(new Error(`Pass “${c.name}” first. Then this can be ticked as done alone.`), { status: 409, code: 'course_first', course: it.course_slug });
    }
  }
  const clean = note === undefined ? undefined : (String(note || '').trim().slice(0, 1000) || null);
  const col = which === 'watched' ? 'watched' : 'alone';
  await db.query(
    `UPDATE handover_items SET ${col}_at = CASE WHEN $2::boolean THEN COALESCE(${col}_at, now()) END,
                               ${col}_by = CASE WHEN $2::boolean THEN COALESCE(${col}_by, $3) END,
                               note = CASE WHEN $5::boolean THEN $4 ELSE note END, updated_at = now()
      WHERE key = $1`, [key, done, staffId, clean === undefined ? null : clean, clean !== undefined]);
  return { ok: true, key, which, done };
}

async function saveNote(db, key, note) {
  const clean = String(note || '').trim().slice(0, 1000) || null;
  const { rowCount } = await db.query('UPDATE handover_items SET note = $2, updated_at = now() WHERE key = $1 AND retired_at IS NULL', [key, clean]);
  if (!rowCount) throw Object.assign(new Error('No such job on the list.'), { status: 404 });
  return { ok: true };
}

// ── the courses ──────────────────────────────────────────────────────────────
/** The foundation courses for the reader, and every "Using Wren" role course with how many people have it and have passed. */
async function courses(db, readerId) {
  const found = await courseStates(db, readerId, FOUNDATIONS);
  const { rows: role } = await db.query(
    `SELECT c.id, c.slug, c.name, c.description, c.status, c.target_audience, c.pass_mark_pct, c.duration_minutes,
            (SELECT count(*)::int FROM course_sections s WHERE s.course_id = c.id) AS sections,
            (SELECT count(*)::int FROM course_quiz_questions q WHERE q.course_id = c.id) AS questions,
            (SELECT count(*)::int FROM course_assignments a WHERE a.course_id = c.id) AS assigned,
            (SELECT count(DISTINCT a.staff_id)::int FROM course_attempts a WHERE a.course_id = c.id AND a.passed) AS passed
       FROM courses c WHERE c.slug LIKE $1 ORDER BY c.name`, [ROLE_PREFIX + '%']);
  return {
    foundations: FOUNDATIONS.map((s) => found.get(s)).filter(Boolean).map((c) => ({
      slug: c.slug, id: c.id, name: c.name, description: c.description, status: c.status, pass_mark_pct: c.pass_mark_pct, minutes: c.duration_minutes,
      questions: c.questions, tries: c.tries, best: c.best, passed: c.passed, has_practice_task: c.has_practice_task })),
    role,
  };
}

/** One foundation course: its lessons (from handover_lessons), its questions without the answers, and the reader's tries. */
async function lesson(db, slug, staffId) {
  if (!FOUNDATIONS.includes(slug)) throw Object.assign(new Error('No such course.'), { status: 404 });
  const c = (await courseStates(db, staffId, [slug])).get(slug);
  if (!c) throw Object.assign(new Error('The course has not been loaded yet.'), { status: 503 });
  const [{ rows: lessons }, { rows: qs }] = await Promise.all([
    db.query('SELECT sort, title, body_md, shot FROM handover_lessons WHERE course_slug = $1 ORDER BY sort', [slug]),
    db.query(`SELECT q.id, q.question_text AS q, q.options, s.title AS section FROM course_quiz_questions q LEFT JOIN course_sections s ON s.id = q.section_id
               WHERE q.course_id = $1 ORDER BY q.order_index`, [c.id]),
  ]);
  return {
    slug, id: c.id, name: c.name, description: c.description, status: c.status, pass_mark_pct: c.pass_mark_pct, minutes: c.duration_minutes,
    tries: c.tries, best: c.best, passed: c.passed, practice: c.has_practice_task ? c.practice_task_prompt : null,
    lessons, questions: qs,
  };
}

/** After a marked attempt: which questions were wrong and why. Only for an attempt of the caller's own, already saved. */
async function review(db, slug, staffId) {
  if (!FOUNDATIONS.includes(slug)) throw Object.assign(new Error('No such course.'), { status: 404 });
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.score_pct, a.passed, a.answers_json FROM course_attempts a JOIN courses c ON c.id = a.course_id
      WHERE c.slug = $1 AND a.staff_id = $2 ORDER BY a.id DESC LIMIT 1`, [slug, staffId]);
  if (!a) return { attempt: null, questions: [] };
  const { rows: qs } = await db.query(
    `SELECT q.id, q.correct_index, q.explanation FROM course_quiz_questions q JOIN courses c ON c.id = q.course_id WHERE c.slug = $1`, [slug]);
  const given = a.answers_json || {};
  return {
    attempt: { score_pct: a.score_pct, passed: a.passed },
    questions: qs.map((q) => {
      const pick = String(given[q.id] || '').toLowerCase(), right = pick === String.fromCharCode(97 + q.correct_index);
      // the right answer is shown only for a question the person got right, or once they have passed
      return { id: q.id, right, correct: right || a.passed ? q.correct_index : null, why: right || a.passed ? q.explanation : null };
    }),
  };
}

// ── guides that keep up ──────────────────────────────────────────────────────
async function guides(db) {
  try {
    const { rows } = await db.query(
      `SELECT key, title, kind, link, jsonb_array_length(pages) AS pages, status, changed, changed_at, draft_text, draft_model, drafted_at, checked_at, built_at, decision, decided_at, updates
         FROM guide_watch ORDER BY (status = 'needs_updating') DESC, changed_at DESC NULLS LAST, title`);
    const { rows: [run] } = await db.query(`SELECT value FROM settings WHERE key = 'guide_watch_last_run'`);
    return { guides: rows, stale: rows.filter((g) => g.status === 'needs_updating').length, last_run: run ? run.value : null };
  } catch (e) { if (e.code === '42P01') return { guides: [], stale: 0, last_run: null }; throw e; }
}

/**
 * A person decides. 'approve' keeps the words (edited or as drafted) as a dated update to the guide;
 * 'dismiss' says the guide is still right. Either way today's pages become what the guide is checked
 * against (the nightly check hands them over in `pending`). Nothing is published anywhere else.
 */
async function decideGuide(db, key, decision, staffId, text) {
  if (!['approve', 'dismiss'].includes(decision)) throw Object.assign(new Error('decision is approve or dismiss.'), { status: 400 });
  const { rows: [g] } = await db.query('SELECT key, status, draft_text, changed FROM guide_watch WHERE key = $1', [key]);
  if (!g) throw Object.assign(new Error('No such guide.'), { status: 404 });
  if (g.status !== 'needs_updating') throw Object.assign(new Error('This guide is not waiting for a decision.'), { status: 409 });
  const words = String(text == null ? g.draft_text || '' : text).trim().slice(0, 8000);
  if (decision === 'approve' && !words) throw Object.assign(new Error('There are no words to approve yet. Write them, or wait for tonight’s draft.'), { status: 400 });
  const update = decision === 'approve' ? [{ at: new Date().toISOString(), by: staffId, text: words, pages: (g.changed || []).map((c) => c.url) }] : [];
  await db.query(
    `UPDATE guide_watch SET status = 'ok', decision = $2, decided_by = $3, decided_at = now(),
            updates = updates || $4::jsonb,
            built = built || COALESCE((SELECT jsonb_object_agg(c->>'url', c->'now') FROM jsonb_array_elements(changed) c WHERE c ? 'now'), '{}'::jsonb),
            built_at = now(), changed = '[]'::jsonb, draft_text = NULL, draft_model = NULL, drafted_at = NULL
      WHERE key = $1`, [key, decision, staffId, JSON.stringify(update)]);
  return { ok: true, decision };
}

module.exports = { MODES, planOf, planSummary, TARGET_SETTING, AREAS_SETTING, FOUNDATIONS, ROLE_PREFIX, todayLondon, nextDue, targetDate, areas, list, tick, saveNote, courses, courseStates, lesson, review, guides, decideGuide };
