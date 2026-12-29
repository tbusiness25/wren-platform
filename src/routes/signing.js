'use strict';
/**
 * b681 (2026-12-01) — Wren Signing, the key word signing course, inside Nest (/ey/signing).
 *
 * The course is an ordinary Wren course (slug below; seeded by scripts/b681/seed-signing.js), and
 * finishing it goes through the EXISTING POST /api/courses/:id/attempt, which writes the attempt,
 * the certificate and the CPD record. This router adds only what that route cannot do: the ten
 * modules are marked one at a time (5 questions each, 4 to pass), so staff can do one a week.
 *
 *   GET  /api/signing/course           the course, my progress, my certificate. The right answers are
 *                                      never sent; signs held for checking are left out.
 *   POST /api/signing/module/:n/check  { answers: { "<question id>": 0..3 } } -> marks it, remembers
 *                                      a pass, and once all ten are passed returns `final_answers`
 *                                      for the page to post to /api/courses/:id/attempt.
 *   GET  /api/signing/report           managers: every active member of staff, modules passed,
 *                                      course passed, date. Names of staff only; no child data.
 *   GET  /api/signing/review           managers: every sign with its sources and needs_check flag.
 *
 * Needs migrations/2026-12-01-b681-signing.sql; without it (or the seed) every route answers 503.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');

const SLUG = 'wren-signing-key-word-signing';
const isManager = r => ['manager', 'deputy_manager', 'admin', 'headteacher'].includes(r);
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  if (e && (e.code === '42P01' || e.notReady)) return res.status(503).json({ error: 'not_ready', detail: 'Wren Signing is not set up on this system yet.' });
  console.error('signing:', e.message);
  res.status(500).json({ error: 'Something went wrong' });
});

router.use(authenticate);

/** The course row + its fifty questions (id, order, right answer). Published only, unless a manager. */
async function loadCourse(db, user) {
  const { rows } = await db.query('SELECT id, name, status, cpd_hours, pass_mark_pct, content_json FROM courses WHERE slug = $1', [SLUG]);
  if (!rows.length || !rows[0].content_json) throw Object.assign(new Error('not seeded'), { notReady: true });
  const course = rows[0];
  if (course.status !== 'published' && !isManager(user.role)) throw Object.assign(new Error('not published'), { notReady: true });
  const q = await db.query('SELECT id, order_index, correct_index, explanation FROM course_quiz_questions WHERE course_id = $1 ORDER BY order_index', [course.id]);
  return { course, questions: q.rows };
}
const moduleOf = q => Math.floor((q.order_index - 1) / 5) + 1;

router.get('/course', wrap(async (req, res) => {
  const db = getPool();
  const { course, questions } = await loadCourse(db, req.user);
  const data = course.content_json;
  const [prog, cert, me] = await Promise.all([
    db.query('SELECT module_n, best_score, tries, passed_at, answers FROM signing_progress WHERE staff_id = $1', [req.user.id]),
    db.query('SELECT uuid, issued_at FROM certificates WHERE course_id = $1 AND staff_id = $2 AND revoked_at IS NULL', [course.id, req.user.id]),
    db.query('SELECT first_name, last_name FROM staff WHERE id = $1', [req.user.id]),
  ]);
  const byOrder = new Map(questions.map(q => [q.order_index, q.id]));
  const signs = data.signs.filter(s => !s.needs_check).map(s => ({
    id: s.id, word: s.word, module: s.module, core: s.core, how: s.how, tip: s.tip, when: s.when, note: s.note, video: s.video,
  }));
  const shown = new Set(signs.map(s => s.id));
  res.json({
    course_id: course.id, name: course.name, status: course.status, cpd_hours: course.cpd_hours,
    module_pass: data.course.module_pass, about: data.course.about, practice_task_prompt: data.course.practice_task_prompt,
    modules: data.modules.map(m => ({
      n: m.n, title: m.title, minutes: m.minutes, summary: m.summary, reading: m.reading, try: m.try,
      signs: m.signs.filter(id => shown.has(id)), held: m.signs.filter(id => !shown.has(id)).length,
      quiz: m.quiz.map((q, i) => ({ id: byOrder.get((m.n - 1) * 5 + i + 1), q: q.q, options: q.options })),
    })),
    signs,
    progress: prog.rows.map(({ answers, ...r }) => r),
    // all ten passed but the course not yet finished: the person's own fifty answers, for the page to
    // post to the existing course route (they left before pressing Finish)
    final_answers: !cert.rows.length && prog.rows.filter(r => r.passed_at).length === 10
      ? Object.assign({}, ...prog.rows.map(r => r.answers || {})) : null,
    certificate: cert.rows[0] || null,
    me: me.rows[0] ? { name: [me.rows[0].first_name, me.rows[0].last_name].filter(Boolean).join(' ') } : null,
  });
}));

router.post('/module/:n/check', wrap(async (req, res) => {
  const n = parseInt(req.params.n, 10);
  if (!(n >= 1 && n <= 10)) return res.status(400).json({ error: 'No such module' });
  const given = req.body && req.body.answers;
  if (!given || typeof given !== 'object') return res.status(400).json({ error: 'answers required' });
  const db = getPool();
  const { course, questions } = await loadCourse(db, req.user);
  if (course.status !== 'published') return res.status(409).json({ error: 'The course is not published yet' });
  const mine = questions.filter(q => moduleOf(q) === n);
  if (mine.length !== 5) throw Object.assign(new Error('module has no questions'), { notReady: true });

  let score = 0;
  const letters = {}, marked = [];
  for (const q of mine) {
    const pick = Number.isInteger(given[q.id]) ? given[q.id] : parseInt(given[q.id], 10);
    if (!(pick >= 0 && pick <= 3)) return res.status(400).json({ error: 'Answer every question' });
    const right = pick === q.correct_index;
    if (right) score++;
    letters[q.id] = String.fromCharCode(97 + pick);
    marked.push({ id: q.id, right, correct: q.correct_index, why: q.explanation });
  }
  const pass = score >= ((course.content_json.course && course.content_json.course.module_pass) || 4);
  // a pass is kept for good; a later worse try never takes it away or replaces its answers
  await db.query(`
    INSERT INTO signing_progress (staff_id, module_n, best_score, tries, passed_at, answers, updated_at)
    VALUES ($1, $2, $3, 1, CASE WHEN $4 THEN now() END, CASE WHEN $4 THEN $5::jsonb END, now())
    ON CONFLICT (staff_id, module_n) DO UPDATE SET
      tries      = signing_progress.tries + 1,
      passed_at  = COALESCE(signing_progress.passed_at, EXCLUDED.passed_at),
      answers    = CASE WHEN EXCLUDED.answers IS NOT NULL AND EXCLUDED.best_score >= signing_progress.best_score THEN EXCLUDED.answers
                        ELSE COALESCE(signing_progress.answers, EXCLUDED.answers) END,
      best_score = GREATEST(signing_progress.best_score, EXCLUDED.best_score),
      updated_at = now()`, [req.user.id, n, score, pass, JSON.stringify(letters)]);

  const prog = await db.query('SELECT module_n, best_score, tries, passed_at, answers FROM signing_progress WHERE staff_id = $1', [req.user.id]);
  const done = prog.rows.filter(r => r.passed_at);
  const out = { module: n, score, out_of: 5, passed: pass, questions: marked,
    progress: prog.rows.map(({ answers, ...r }) => r), modules_passed: done.length, course_id: course.id };
  if (done.length === 10) {
    // everything the existing course route needs to mark the whole course: fifty answers by question id
    out.final_answers = Object.assign({}, ...done.map(r => r.answers || {}));
  }
  res.json(out);
}));

router.get('/report', wrap(async (req, res) => {
  if (!isManager(req.user.role)) return res.status(403).json({ error: 'Manager only' });
  const db = getPool();
  const { course } = await loadCourse(db, req.user);
  const { rows } = await db.query(`
    SELECT s.id AS staff_id, s.first_name, s.last_name, s.role,
           COALESCE(p.passed, 0)::int AS modules_passed, p.last_activity,
           c.issued_at AS completed_at, a.score_pct,
           (SELECT cr.practice_task_at FROM cpd_records cr WHERE cr.staff_id = s.id AND cr.course_name = $2
             ORDER BY cr.created_at DESC LIMIT 1) AS practice_task_at
      FROM staff s
      LEFT JOIN (SELECT staff_id, count(*) FILTER (WHERE passed_at IS NOT NULL) AS passed, max(updated_at) AS last_activity
                   FROM signing_progress GROUP BY staff_id) p ON p.staff_id = s.id
      LEFT JOIN certificates c ON c.staff_id = s.id AND c.course_id = $1 AND c.revoked_at IS NULL
      LEFT JOIN course_attempts a ON a.id = c.attempt_id
     WHERE s.is_active = true
     ORDER BY (c.issued_at IS NULL), COALESCE(p.passed, 0) DESC, s.first_name, s.last_name`, [course.id, course.name]);
  res.json({ course_id: course.id, name: course.name, status: course.status, cpd_hours: course.cpd_hours,
    totals: { staff: rows.length, completed: rows.filter(r => r.completed_at).length,
      started: rows.filter(r => !r.completed_at && r.modules_passed > 0).length },
    staff: rows });
}));

router.get('/review', wrap(async (req, res) => {
  if (!isManager(req.user.role)) return res.status(403).json({ error: 'Manager only' });
  const { course } = await loadCourse(getPool(), req.user);
  const d = course.content_json;
  res.json({ counts: d.counts, signs: d.signs.map(s => ({ id: s.id, word: s.word, module: s.module, core: s.core,
    needs_check: s.needs_check, check_reasons: s.check_reasons, video: s.video, text_source: s.text_source, how: s.how })) });
}));

// ── b681b (2026-12-01): the sign of the week each room is using, and what families have practised ──
//   GET /api/signing/week            any member of staff: every room with its sign this week, and the signs to pick from
//   PUT /api/signing/week/:roomId    { sign_id } sets the room's sign; { sign_id: null } goes back to the course order
//   GET /api/signing/families        managers: per room, how many families ticked "I've practised this" this week.
//                                    Counts only: never which family. Needs migrations/2026-12-01-b681b-signing-families.sql.
const W = require('../lib/signing-week');
const isStaff = u => !!u && !!u.id && u.role !== 'parent';

router.get('/week', wrap(async (req, res) => {
  if (!isStaff(req.user)) return res.status(403).json({ error: 'Staff only' });
  const db = getPool();
  const { course } = await loadCourse(db, req.user);
  const data = course.content_json, week = W.weekStart();
  const rooms = await W.roomSigns(db, data, week);
  const core = W.coreShown(data), coreIds = new Set(core.map(s => s.id));
  const who = await db.query('SELECT id, first_name FROM staff WHERE id = ANY($1::int[])', [rooms.map(r => r.set_by).filter(Boolean)]);
  const name = new Map(who.rows.map(r => [r.id, r.first_name]));
  res.json({
    week_start: week, families_on: await W.familiesEnabled(db),
    course_order: W.publicSign(W.defaultSign(data, week)),
    rooms: rooms.map(r => ({ room_id: r.room_id, name: r.name, sign: W.publicSign(r.sign), chosen: r.chosen, set_at: r.set_at, set_by: r.set_by ? name.get(r.set_by) || null : null })),
    options: core.concat([...W.shownSigns(data).values()].filter(s => !coreIds.has(s.id))).map(s => ({ id: s.id, word: s.word, core: coreIds.has(s.id) })),
  });
}));

router.put('/week/:roomId', wrap(async (req, res) => {
  if (!isStaff(req.user)) return res.status(403).json({ error: 'Staff only' });
  const roomId = parseInt(req.params.roomId, 10);
  const db = getPool();
  const { course } = await loadCourse(db, req.user);
  const room = await db.query('SELECT id FROM rooms WHERE id = $1', [roomId]);
  if (!room.rows.length) return res.status(404).json({ error: 'No such room' });
  const raw = req.body && req.body.sign_id;
  const signId = raw == null || raw === '' ? null : String(raw);
  if (signId && !W.shownSigns(course.content_json).has(signId)) return res.status(400).json({ error: 'That sign is not on the list yet' });
  await db.query(`INSERT INTO signing_room_week (room_id, sign_id, set_by, set_at) VALUES ($1, $2, $3, now())
    ON CONFLICT (room_id) DO UPDATE SET sign_id = EXCLUDED.sign_id, set_by = EXCLUDED.set_by, set_at = now()`, [roomId, signId, req.user.id]);
  const now = (await W.roomSigns(db, course.content_json)).find(r => r.room_id === roomId);
  res.json({ room_id: roomId, sign: W.publicSign(now.sign), chosen: now.chosen });
}));

router.get('/families', wrap(async (req, res) => {
  if (!isManager(req.user.role)) return res.status(403).json({ error: 'Manager only' });
  const db = getPool();
  const { course } = await loadCourse(db, req.user);
  const data = course.content_json, week = W.weekStart(), shown = W.shownSigns(data);
  const [rooms, counts] = await Promise.all([W.roomSigns(db, data, week), W.familyCounts(db, week)]);
  res.json({
    week_start: week, families_on: await W.familiesEnabled(db),
    rooms: rooms.map(r => ({
      room_id: r.room_id, name: r.name, sign_id: r.sign && r.sign.id, word: r.sign && r.sign.word, chosen: r.chosen,
      families: (r.sign && counts.get(r.room_id + ':' + r.sign.id)) || 0,
      // every other sign a family in this room ticked this week
      others: [...counts.entries()].filter(([k]) => k.startsWith(r.room_id + ':') && k !== r.room_id + ':' + (r.sign && r.sign.id))
        .map(([k, n]) => ({ sign_id: k.slice(String(r.room_id).length + 1), families: n }))
        .filter(o => shown.has(o.sign_id)).map(o => ({ word: shown.get(o.sign_id).word, families: o.families }))
        .sort((a, b) => b.families - a.families || a.word.localeCompare(b.word)),
    })),
  });
}));

module.exports = router;
