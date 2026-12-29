'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const H = require('../lib/handover');

function onRoost(req, res, next) {
  if ((req._portal || null) !== 'admin' || !req.user || req.user.aud !== 'admin') {
    return res.status(404).json({ error: 'not_on_this_portal', message: 'The handover is on Roost only.' });
  }
  if (req.user.vas || req.viewAs) return res.status(403).json({ error: 'forbidden', message: 'Not available while viewing as someone else.' });
  next();
}
async function access(req, res, next) {
  try {
    req._handover = await H.accessFor(getPool(), req.user);
    if (!req._handover) return res.status(403).json({ error: 'forbidden', message: 'Not shared with you.' });
    res.setHeader('Cache-Control', 'no-store');
    next();
  } catch (e) { console.error('[handover] access:', e.message); res.status(500).json({ error: 'server' }); }
}
const guard = [authenticate, onRoost, access];
const wrap = (fn) => (req, res) => fn(req, res, getPool()).catch((e) => {
  if (e.code === '42P01' || e.code === '42703') return res.status(503).json({ error: 'not_ready', message: 'The handover has not been set up on this system yet.' });
  if (!e.status) console.error('[handover]', req.method, req.path, e.message);
  res.status(e.status || 500).json({ error: e.status ? 'bad_request' : 'server', message: e.status ? e.message : 'Something went wrong.' });
});
const audit = (req, action, meta) => Promise.resolve(recordAudit({ req, action, entity_type: 'handover', entity_id: null, meta: meta || {} })).catch(() => {});
const me = (req) => Number(req.user.id);
async function subject(db, req) {
  if (req._handover === 'viewer') return me(req);
  const r = await H.reader(db);
  return r ? r.id : me(req);
}

router.get('/access', require('../lib/yes-no'), guard, (req, res) => res.json({ access: req._handover }));

router.get('/', guard, wrap(async (req, res, db) => {
  const who = await subject(db, req);
  const [all, gaps, ans, course, reader, ticks] = await Promise.all([
    H.pages(db), H.gaps(db), H.answers(db, who), H.courseState(db, who), H.reader(db),
    db.query('SELECT slug, done, done_at FROM handover_ticks'),
  ]);
  const tick = new Map(ticks.rows.map((t) => [t.slug, t]));
  res.json({
    access: req._handover, reader, me: me(req), loaded: all.length > 0,
    areas: all.filter((p) => p.kind === 'area').map((p) => {
      const m = course && course.modules.find((x) => x.slug === p.slug);
      return { slug: p.slug, title: p.title, grp: p.grp, icon: p.body.icon, summary: p.body.summary,
        words: [p.title, p.body.summary].concat(p.body.guide.map((g) => g.h + ' ' + g.steps.join(' '))).join(' ').toLowerCase(),
        done: !!(tick.get(p.slug) || {}).done, confidence: (ans.get(p.slug) || {}).confidence || null,
        passed: !!(m && m.passed_at), open_gaps: gaps.filter((g) => g.slug === p.slug && g.open).length };
    }),
    sections: all.filter((p) => p.kind === 'section').map((p) => ({ slug: p.slug, title: p.title })),
    gaps_open: gaps.filter((g) => g.open).length, course,
    asked_count: (await H.asked(db)).asks.length,
  });
}));

router.get('/page/:slug', guard, wrap(async (req, res, db) => {
  const all = await H.pages(db);
  const p = all.find((x) => x.slug === req.params.slug);
  if (!p) return res.status(404).json({ error: 'not_found', message: 'No such page.' });
  const who = await subject(db, req);
  const out = { slug: p.slug, kind: p.kind, grp: p.grp, title: p.title, body: p.body, updated_at: p.updated_at, gaps: await H.gaps(db, p.slug) };
  if (p.kind === 'area') {
    const x = await H.asked(db, { owner: req._handover === 'owner', area: p.slug });   // b708
    out.asked = x.asks; out.drafts = x.drafts.filter((d) => d.status !== 'rejected');
    // b725: words a person approved when a page this guide describes changed (newest first); none before the b725 tables exist
    try { out.updates = ((await db.query(`SELECT updates FROM guide_watch WHERE key = $1`, ['handover:' + p.slug])).rows[0] || { updates: [] }).updates.slice().reverse().slice(0, 10).map((u) => ({ at: u.at, text: u.text })); } catch (_) { out.updates = []; }
    const slugs = H.areaOrder(all), i = slugs.indexOf(p.slug);
    const { rows: [t] } = await db.query('SELECT t.done, t.note, t.done_at, s.first_name AS by_name FROM handover_ticks t LEFT JOIN staff s ON s.id = t.by_staff WHERE t.slug = $1', [p.slug]);
    out.tick = t || { done: false };
    out.prev = slugs[i - 1] || null; out.next = slugs[i + 1] || null;
    const c = await H.course(db);
    if (c) {
      const qs = (await H.questionsBySlug(db, c.id, slugs)).get(p.slug) || [];
      const pr = await db.query('SELECT best_score, tries, passed_at FROM handover_module_progress WHERE staff_id = $1 AND slug = $2', [who, p.slug]);
      // the right answers never leave the server before the module is marked
      out.module = { mine: who === me(req), progress: pr.rows[0] || null, questions: qs.map((q) => ({ id: q.id, q: q.question_text, options: q.options })) };
    }
  }
  res.json(out);
}));

router.put('/page/:slug/tick', guard, wrap(async (req, res, db) => {
  const done = req.body && req.body.done;
  if (typeof done !== 'boolean') return res.status(400).json({ error: 'bad_request', message: 'done must be true or false.' });
  const { rows } = await db.query(`SELECT 1 FROM handover_pages WHERE slug = $1 AND kind = 'area'`, [req.params.slug]);
  if (!rows.length) return res.status(404).json({ error: 'not_found' });
  const note = String((req.body.note || '')).trim().slice(0, 1000) || null;
  await db.query(`INSERT INTO handover_ticks (slug, done, note, by_staff, done_at, updated_at) VALUES ($1,$2,$3,$4, CASE WHEN $2::boolean THEN now() END, now())
    ON CONFLICT (slug) DO UPDATE SET done = EXCLUDED.done, note = COALESCE(EXCLUDED.note, handover_ticks.note), by_staff = EXCLUDED.by_staff,
      done_at = CASE WHEN EXCLUDED.done THEN COALESCE(handover_ticks.done_at, now()) END, updated_at = now()`, [req.params.slug, done, note, me(req)]);
  audit(req, 'update', { page: req.params.slug, done });
  res.json({ ok: true, done });
}));

router.get('/calendar', guard, wrap(async (req, res, db) => res.json(await H.calendar(db, parseInt(req.query.months, 10) || 13))));
router.get('/calendar.ics', guard, wrap(async (req, res, db) => {
  const cal = await H.calendar(db, parseInt(req.query.months, 10) || 13);
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="nursery-year-planner.ics"');
  audit(req, 'download', { what: 'calendar' });
  res.send(H.toIcs(cal));
}));

router.get('/questionnaire', guard, wrap(async (req, res, db) => {
  const who = await subject(db, req);
  const all = await H.pages(db), a = await H.answers(db, who), reader = await H.reader(db);
  res.json({ mine: who === me(req), reader, open_questions: H.OPEN_QUESTIONS, overall: a.get(H.OVERALL) || null,
    areas: all.filter((p) => p.kind === 'area').map((p) => Object.assign({ slug: p.slug, title: p.title, grp: p.grp }, a.get(p.slug) ? { answer: a.get(p.slug) } : {})) });
}));
router.put('/questionnaire/:slug', guard, wrap(async (req, res, db) => {
  const who = await subject(db, req);
  if (who !== me(req)) return res.status(403).json({ error: 'read_only', message: 'These answers belong to the person the handover is for.' });
  await H.saveAnswer(db, who, req.params.slug, req.body || {});
  res.json({ ok: true });
}));

router.get('/gaps', guard, wrap(async (req, res, db) => res.json(Object.assign({ access: req._handover }, await H.summary(db)))));
router.post('/gaps/:key/answer', guard, wrap(async (req, res, db) => {
  if (req._handover !== 'owner') return res.status(403).json({ error: 'read_only', message: 'Only the owner can answer these.' });
  const answer = String((req.body && req.body.answer) || '').trim().slice(0, 4000);
  if (!answer) return res.status(400).json({ error: 'bad_request', message: 'Write the answer first.' });
  const { rows: [g] } = await db.query('UPDATE handover_gaps SET answer = $2, answered_at = now(), answered_by = $3 WHERE key = $1 AND retired_at IS NULL RETURNING key, task_id', [req.params.key, answer, me(req)]);
  if (!g) return res.status(404).json({ error: 'not_found' });
  // only a task this handover made is closed for him; one that already existed may be wider than the question
  let closed = false;
  if (g.task_id) {
    const r = await db.query(`UPDATE tasks SET status = 'done', completed_at = now(), updated_at = now(), completion_note = 'Answered in the handover (If I''m not here).'
      WHERE id = $1 AND source = 'handover' AND source_ref = $2 AND status IN ('open','in_progress')`, [g.task_id, g.key]);
    closed = r.rowCount > 0;
  }
  audit(req, 'update', { gap: g.key });
  res.json({ ok: true, task_closed: closed });
}));

router.post('/module/:slug/check', guard, wrap(async (req, res, db) => {
  res.json(await H.markModule(db, me(req), req.params.slug, (req.body && req.body.answers) || {}));
}));

router.get('/asked', guard, wrap(async (req, res, db) => {
  const x = await H.asked(db, { owner: req._handover === 'owner' });
  res.json({ access: req._handover, total: x.asks.length, last_run: x.last_run, areas: H.askedByArea(await H.pages(db), x.asks), drafts: x.drafts });
}));
router.post('/drafts/:key', guard, wrap(async (req, res, db) => {
  if (req._handover !== 'owner') return res.status(403).json({ error: 'read_only', message: 'Only the owner can approve a draft.' });
  await H.decideDraft(db, req.params.key, String((req.body && req.body.status) || ''), me(req));
  audit(req, 'update', { draft: req.params.key, status: req.body.status });
  res.json({ ok: true });
}));

router.get('/pack.md', guard, wrap(async (req, res, db) => {
  const md = await require('../lib/handover-pack').markdown(db);
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="If-Im-not-here.md"');
  audit(req, 'download', { what: 'pack.md' });
  res.send(md);
}));
router.get('/pack.pdf', guard, wrap(async (req, res, db) => {
  const pdf = await require('../lib/handover-pack').pdf(db);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'attachment; filename="If-Im-not-here.pdf"');
  audit(req, 'download', { what: 'pack.pdf' });
  res.send(pdf);
}));

const L = require('../lib/handover-list');

router.get('/list', guard, wrap(async (req, res, db) => {
  const who = await subject(db, req);
  res.json(Object.assign({ access: req._handover, me: me(req) }, await L.list(db, who)));
}));
router.put('/list/:key/tick', guard, wrap(async (req, res, db) => {
  const b = req.body || {};
  try {
    const out = await L.tick(db, req.params.key, String(b.which || ''), b.done, me(req), b.note);
    audit(req, 'update', { item: req.params.key, which: out.which, done: out.done });
    res.json(out);
  } catch (e) {
    if (e.code === 'course_first') return res.status(409).json({ error: 'course_first', message: e.message, course: e.course });
    throw e;
  }
}));
router.put('/list/:key/note', guard, wrap(async (req, res, db) => {
  res.json(await L.saveNote(db, req.params.key, (req.body || {}).note));
}));

router.get('/courses', guard, wrap(async (req, res, db) => {
  const who = await subject(db, req);
  res.json(Object.assign({ access: req._handover, mine: who === me(req), reader: await H.reader(db) }, await L.courses(db, who)));
}));
router.get('/lesson/:slug', guard, wrap(async (req, res, db) => {
  const who = await subject(db, req);
  res.json(Object.assign({ mine: who === me(req) }, await L.lesson(db, req.params.slug, who)));
}));
router.get('/lesson/:slug/review', guard, wrap(async (req, res, db) => res.json(await L.review(db, req.params.slug, me(req)))));

router.get('/guides', guard, wrap(async (req, res, db) => res.json(Object.assign({ access: req._handover }, await L.guides(db)))));
router.post('/guides/:key/decide', guard, wrap(async (req, res, db) => {
  const b = req.body || {};
  const out = await L.decideGuide(db, req.params.key, String(b.decision || ''), me(req), b.text);
  audit(req, 'update', { guide: req.params.key, decision: out.decision });
  res.json(out);
}));

module.exports = router;
