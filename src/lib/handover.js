'use strict';
const OWNER_ID = 1;
const SETTING = 'handover_viewers';
const COURSE_SLUG = 'running-the-setting';
const OVERALL = '_overall';
const MODULE_PASS = 4;

/** The questions asked about stepping up, once, at the end of the questionnaire. */
const OPEN_QUESTIONS = [
  { key: 'want', q: 'Which parts of the owner’s job would you like to take on, and which would you rather not?' },
  { key: 'time', q: 'How many hours a week could you give this, and what would you stop doing to make room?' },
  { key: 'worry', q: 'What worries you most about stepping up?' },
  { key: 'support', q: 'What support would you need (training, a person, pay, authority)?' },
  { key: 'first', q: 'What would you like the owner to show you first?' },
];

async function viewers(db) {
  try {
    const { rows: [s] } = await db.query('SELECT value FROM settings WHERE key = $1', [SETTING]);
    const list = JSON.parse((s && s.value) || '[]');
    return Array.isArray(list) ? list.map(Number).filter((n) => n > 0) : [];
  } catch (_) { return []; }
}
/** 'owner' | 'viewer' | null */
async function accessFor(db, user) {
  const me = Number(user && user.id);
  if (!me) return null;
  if (me === OWNER_ID) return 'owner';
  return (await viewers(db)).includes(me) ? 'viewer' : null;
}
/** The person the handover is written for: the first named viewer who is not the owner. */
async function reader(db) {
  const id = (await viewers(db)).find((n) => n !== OWNER_ID);
  if (!id) return null;
  const { rows: [r] } = await db.query('SELECT id, first_name FROM staff WHERE id = $1', [id]);
  return r ? { id: r.id, name: r.first_name } : { id, name: 'the reader' };
}

async function pages(db) {
  const { rows } = await db.query('SELECT slug, kind, grp, sort, title, body, updated_at FROM handover_pages ORDER BY sort, slug');
  return rows;
}
async function gaps(db, slug) {
  const { rows } = await db.query(
    `SELECT g.key, g.slug, g.question, g.why, g.area, g.priority, g.task_id, g.answer, g.answered_at, t.status AS task_status
       FROM handover_gaps g LEFT JOIN tasks t ON t.id = g.task_id
      WHERE g.retired_at IS NULL AND ($1::text IS NULL OR g.slug = $1)
      ORDER BY array_position(ARRAY['urgent','high','medium','low'], g.priority), g.sort`, [slug || null]);
  return rows.map((g) => Object.assign(g, { open: !g.answer && !['done', 'cancelled'].includes(g.task_status || '') }));
}

// ── the course ───────────────────────────────────────────────────────────────
async function course(db) {
  const { rows: [c] } = await db.query('SELECT id, name, status, cpd_hours, pass_mark_pct FROM courses WHERE slug = $1', [COURSE_SLUG]);
  return c || null;
}
/** slug -> [{id, order_index, correct_index, explanation, question_text, options}] in module order */
async function questionsBySlug(db, courseId, areaSlugs) {
  const { rows } = await db.query(
    `SELECT q.id, q.order_index, q.correct_index, q.explanation, q.question_text, q.options, s.title AS section
       FROM course_quiz_questions q JOIN course_sections s ON s.id = q.section_id
      WHERE q.course_id = $1 ORDER BY q.order_index`, [courseId]);
  const out = new Map(areaSlugs.map((s) => [s, []]));
  for (const r of rows) { const s = areaSlugs[Math.floor((r.order_index - 1) / 5)]; if (s) out.get(s).push(r); }
  return out;
}
const areaOrder = (all) => all.filter((p) => p.kind === 'area').map((p) => p.slug);

async function progressFor(db, staffId) {
  const { rows } = await db.query('SELECT slug, best_score, tries, passed_at, answers FROM handover_module_progress WHERE staff_id = $1', [staffId]);
  return new Map(rows.map((r) => [r.slug, r]));
}

async function courseState(db, staffId) {
  const c = await course(db);
  if (!c) return null;
  const all = await pages(db), slugs = areaOrder(all);
  const [prog, cert, asg] = await Promise.all([
    progressFor(db, staffId),
    db.query('SELECT uuid, issued_at FROM certificates WHERE course_id = $1 AND staff_id = $2 AND revoked_at IS NULL', [c.id, staffId]),
    db.query('SELECT status, assigned_at, due_date FROM course_assignments WHERE course_id = $1 AND staff_id = $2', [c.id, staffId]),
  ]);
  const passed = slugs.filter((s) => prog.get(s) && prog.get(s).passed_at);
  const done = passed.length === slugs.length && slugs.length > 0;
  return {
    course_id: c.id, name: c.name, status: c.status, cpd_hours: Number(c.cpd_hours),
    modules_total: slugs.length, modules_passed: passed.length,
    assigned: asg.rows[0] || null, certificate: cert.rows[0] || null,
    final_answers: done && !cert.rows[0] ? Object.assign({}, ...passed.map((s) => prog.get(s).answers || {})) : null,
    modules: all.filter((p) => p.kind === 'area').map((p) => {
      const r = prog.get(p.slug);
      return { slug: p.slug, title: p.title, grp: p.grp, icon: p.body.icon, best: r ? r.best_score : null, tries: r ? r.tries : 0, passed_at: r ? r.passed_at : null };
    }),
  };
}

async function markModule(db, staffId, slug, given) {
  const c = await course(db);
  if (!c) throw Object.assign(new Error('The course has not been loaded yet.'), { status: 503 });
  if (c.status !== 'published') throw Object.assign(new Error('The course is not published yet.'), { status: 409 });
  const slugs = areaOrder(await pages(db));
  const mine = (await questionsBySlug(db, c.id, slugs)).get(slug);
  if (!mine || mine.length !== 5) throw Object.assign(new Error('No such module.'), { status: 404 });
  let score = 0; const letters = {}, marked = [];
  for (const q of mine) {
    const pick = parseInt(given && given[q.id], 10);
    if (!(pick >= 0 && pick <= 3)) throw Object.assign(new Error('Answer all five questions.'), { status: 400 });
    const right = pick === q.correct_index;
    if (right) score++;
    letters[q.id] = String.fromCharCode(97 + pick);
    marked.push({ id: q.id, right, correct: q.correct_index, why: q.explanation });
  }
  const pass = score >= MODULE_PASS;
  // a pass is kept: a later worse try never takes it away or replaces its answers
  await db.query(`
    INSERT INTO handover_module_progress (staff_id, slug, best_score, tries, passed_at, answers, updated_at)
    VALUES ($1,$2,$3,1, CASE WHEN $4::boolean THEN now() END, CASE WHEN $4::boolean THEN $5::jsonb END, now())
    ON CONFLICT (staff_id, slug) DO UPDATE SET
      tries = handover_module_progress.tries + 1,
      passed_at = COALESCE(handover_module_progress.passed_at, EXCLUDED.passed_at),
      answers = CASE WHEN EXCLUDED.answers IS NOT NULL AND EXCLUDED.best_score >= handover_module_progress.best_score THEN EXCLUDED.answers
                     ELSE COALESCE(handover_module_progress.answers, EXCLUDED.answers) END,
      best_score = GREATEST(handover_module_progress.best_score, EXCLUDED.best_score),
      updated_at = now()`, [staffId, slug, score, pass, JSON.stringify(letters)]);
  const state = await courseState(db, staffId);
  return { score, out_of: 5, passed: pass, questions: marked, course: state };
}

// ── the year planner ─────────────────────────────────────────────────────────
const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(Math.min(d, new Date(Date.UTC(y, m, 0)).getUTCDate()))}`;
const addMonths = (s, n) => { const [y, m, d] = s.split('-').map(Number); const t = y * 12 + (m - 1) + n; return ymd(Math.floor(t / 12), (t % 12) + 1, d); };
const todayLondon = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());

function expandRule(rule, from, to) {
  if (rule.once) return rule.once >= from && rule.once <= to ? [rule.once] : [];
  const out = [];
  let [y, m] = from.split('-').map(Number);
  for (;;) {
    if (ymd(y, m, 1) > to) break;
    if (rule.dom || (rule.months || []).includes(m)) {
      const d = ymd(y, m, rule.dom || rule.day || 1);
      if (d >= from && d <= to) out.push(d);
    }
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}

const WEEKLY = new Set(['weekly']);
/** Every dated thing in [today … today + months]. Weekly routines are listed once, not 52 times. */
async function calendar(db, months = 13, from = todayLondon()) {
  const to = addMonths(from, Math.min(Math.max(months, 1), 24));
  const items = [], weekly = [], problems = [];
  const { rows: own } = await db.query('SELECT key, title, slug, rule, who, source, confirmed FROM handover_calendar');
  for (const e of own) for (const date of expandRule(e.rule, from, to)) items.push({ key: `h-${e.key}`, date, title: e.title, slug: e.slug, who: e.who, source: e.source, confirmed: e.confirmed, monthly: !!e.rule.dom });
  try {
    const R = require('./rhythm');
    const anchors = await R.loadAnchors(db);
    const { rows: jobs } = await db.query('SELECT * FROM rhythm_jobs WHERE active AND retired_at IS NULL');
    for (const j of jobs) {
      if (WEEKLY.has(j.recurrence)) { weekly.push({ title: j.title, who: R.ROLE_LABEL[j.owner_role] || '', area: j.area }); continue; }
      for (const o of R.expand(j, from, to, anchors)) {
        if (o.due < from || o.due > to) continue;
        items.push({ key: `r-${j.slug}`, date: o.due, title: j.title, slug: null, area: j.area, who: R.ROLE_LABEL[j.owner_role] || '', source: 'Wren rhythm', confirmed: j.date_confirmed, statutory: j.statutory, monthly: j.recurrence === 'monthly' });
      }
    }
    for (const h of anchors.headcounts || []) if (h.date >= from && h.date <= to) items.push({ key: `headcount-${h.id}`, date: h.date, title: 'Funding headcount date', slug: 'funding', who: 'Owner', source: 'Wren funding terms', confirmed: true, statutory: true });
    for (const t of anchors.terms || []) for (const [d, w] of [[t.start, 'Term starts'], [t.end, 'Term ends']]) if (d >= from && d <= to) items.push({ key: `${t.key}-${w}`, date: d, title: w, who: '', source: 'Wren term dates', confirmed: true });
  } catch (e) { problems.push('The Wren rhythm and term dates could not be read.'); console.error('[handover] calendar rhythm:', e.message); }
  items.sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title));
  return { from, to, items, weekly, problems };
}

const icsText = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1');
/** RFC 5545 lines are at most 75 octets: fold on characters, never splitting one. */
function fold(line) {
  const out = []; let cur = '';
  for (const ch of line) { if (Buffer.byteLength(cur + ch) > 73) { out.push(cur); cur = ' ' + ch; } else cur += ch; }
  out.push(cur); return out.join('\r\n');
}
function toIcs(cal) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Wren//Handover year planner//EN', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:Nursery year planner'];
  for (const e of cal.items) {
    const d = e.date.replace(/-/g, ''), next = new Date(Date.parse(e.date + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10).replace(/-/g, '');
    L.push('BEGIN:VEVENT', `UID:${e.key}-${d}@wren-handover`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${d}`, `DTEND;VALUE=DATE:${next}`,
      `SUMMARY:${icsText(e.title + (e.confirmed ? '' : ' (date to check)'))}`, `DESCRIPTION:${icsText([e.who && 'Who: ' + e.who, e.source && 'From: ' + e.source].filter(Boolean).join('\n'))}`, 'END:VEVENT');
  }
  L.push('END:VCALENDAR');
  return L.map(fold).join('\r\n') + '\r\n';
}

// ── the questionnaire and the gaps summary ───────────────────────────────────
async function answers(db, staffId) {
  const { rows } = await db.query('SELECT slug, confidence, need, someone_else, stepping_up, updated_at FROM handover_answers WHERE staff_id = $1', [staffId]);
  return new Map(rows.map((r) => [r.slug, r]));
}
const clip = (s) => { const t = String(s == null ? '' : s).trim().slice(0, 4000); return t || null; };
async function saveAnswer(db, staffId, slug, body) {
  const all = await pages(db);
  if (slug !== OVERALL && !all.some((p) => p.slug === slug && p.kind === 'area')) throw Object.assign(new Error('No such area.'), { status: 404 });
  let conf = null;
  if (body.confidence != null && body.confidence !== '') {
    conf = Number(body.confidence);
    if (!Number.isInteger(conf) || conf < 1 || conf > 5) throw Object.assign(new Error('Confidence is 1 to 5.'), { status: 400 });
  }
  let up = null;
  if (slug === OVERALL) up = JSON.stringify(Object.fromEntries(OPEN_QUESTIONS.map((q) => [q.key, clip((body.stepping_up || {})[q.key])])));
  await db.query(`INSERT INTO handover_answers (staff_id, slug, confidence, need, someone_else, stepping_up, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6::jsonb,now())
    ON CONFLICT (staff_id, slug) DO UPDATE SET confidence = EXCLUDED.confidence, need = EXCLUDED.need, someone_else = EXCLUDED.someone_else, stepping_up = EXCLUDED.stepping_up, updated_at = now()`,
    [staffId, slug, conf, clip(body.need), clip(body.someone_else), up]);
}
async function summary(db) {
  const who = await reader(db);
  const all = await pages(db), areas = all.filter((p) => p.kind === 'area');
  const a = who ? await answers(db, who.id) : new Map();
  const g = await gaps(db);
  const { rows: ticks } = await db.query('SELECT slug FROM handover_ticks WHERE done');
  const ticked = new Set(ticks.map((t) => t.slug));
  const rows = areas.map((p) => {
    const x = a.get(p.slug) || {};
    return { slug: p.slug, title: p.title, grp: p.grp, confidence: x.confidence || null, need: x.need || null, someone_else: x.someone_else || null, done_with_toby: ticked.has(p.slug), open_gaps: g.filter((y) => y.slug === p.slug && y.open).length };
  });
  return {
    reader: who, areas: rows,
    answered: rows.filter((r) => r.confidence).length,
    low: rows.filter((r) => r.confidence && r.confidence <= 2),
    not_answered: rows.filter((r) => !r.confidence).length,
    someone_else: rows.filter((r) => r.someone_else),
    never_done: rows.filter((r) => !r.done_with_toby).length,
    stepping_up: (a.get(OVERALL) || {}).stepping_up || null, open_questions: OPEN_QUESTIONS,
    gaps: g,
  };
}

async function asked(db, { owner = false, area = null } = {}) {
  try {
    const [a, d, run] = await Promise.all([
      db.query(`SELECT key, gmail_thread, area, topic, asked, needed, handled, theme, to_char(first_at,'YYYY-MM-DD') AS first_at, to_char(last_at,'YYYY-MM-DD') AS last_at, replied, safeguarding, gap_key
                  FROM handover_asks WHERE ($1::text IS NULL OR area = $1) ORDER BY last_at DESC NULLS LAST, key`, [area]),
      db.query(`SELECT key, area, title, body, asks, status, decided_at FROM handover_drafts
                 WHERE ($1::text IS NULL OR area = $1) AND (status = 'approved' OR $2::boolean) ORDER BY status DESC, asks DESC, title`, [area, !!owner]),
      db.query(`SELECT value FROM settings WHERE key = 'handover_asks_last_run'`),
    ]);
    return { asks: a.rows, drafts: d.rows, last_run: (run.rows[0] || {}).value || null };
  } catch (e) { if (e.code === '42P01') return { asks: [], drafts: [], last_run: null }; throw e; }
}
/** [{slug, title, count, asks}] most asked first */
function askedByArea(all, asks) {
  const title = new Map(all.map((p) => [p.slug, p.title])), m = new Map();
  for (const a of asks) (m.get(a.area) || m.set(a.area, []).get(a.area)).push(a);
  return [...m].map(([slug, list]) => ({ slug, page: title.has(slug), title: title.get(slug) || 'Anything else', count: list.length, asks: list })).sort((x, y) => y.count - x.count || x.title.localeCompare(y.title));
}
async function decideDraft(db, key, status, staffId) {
  if (!['draft', 'approved', 'rejected'].includes(status)) throw Object.assign(new Error('status is draft, approved or rejected'), { status: 400 });
  const { rowCount } = await db.query(`UPDATE handover_drafts SET status = $2, decided_by = $3, decided_at = now() WHERE key = $1`, [key, status, staffId]);
  if (!rowCount) throw Object.assign(new Error('No such draft.'), { status: 404 });
}

module.exports = { asked, askedByArea, decideDraft, OWNER_ID, SETTING, COURSE_SLUG, OVERALL, OPEN_QUESTIONS, MODULE_PASS, viewers, accessFor, reader, pages, gaps, course, courseState, questionsBySlug, areaOrder, markModule, calendar, expandRule, toIcs, answers, saveAnswer, summary, todayLondon };
