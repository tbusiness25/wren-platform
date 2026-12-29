'use strict';
/* ===========================================================================
 * /api/supervisions/cycle — b730 (2026-12-09)
 *
 * Monthly notes, a five-minute chat, signed off. See src/lib/supervision-cycle.js.
 *
 * WHO SEES WHAT
 *   - /me/...            the signed-in person, from their login. No staff id is taken.
 *   - /review/:id        the person whose record it is, or a manager or deputy.
 *   - everything else    managers and deputies only.
 *   Nobody may be their own supervisor. Salaries and HR warnings are not read here at all.
 *
 * NOTHING IS SENT. The staff member's signature is asked for by one row in
 * ladn.document_signatures, which the b661 pop-up shows them when they next open Seed or Nest.
 * ===========================================================================*/

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const SC = require('../lib/supervision-cycle');
const SO = require('../lib/sign-off');

const S = SC.S;
const isManager = req => hasRole(req.user, SC.MANAGER_ROLES);
const intId = v => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const fail = (res, e, where) => { console.error(`[supervision-cycle/${where}]`, e.message); res.status(500).json({ error: 'Something went wrong. Nothing was changed.' }); };
const hashIp = req => {
  const raw = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || '';
  return raw ? crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32) : null;
};
const ua = req => String(req.headers['user-agent'] || '').slice(0, 400);

router.use(authenticate);
router.use((req, res, next) => {
  if (!req.user || !req.user.id || req.user.role === 'parent') return res.status(403).json({ error: 'Forbidden' });
  next();
});
const managerOnly = (req, res, next) => (isManager(req) ? next() : res.status(403).json({ error: 'Only a manager or deputy can see this.' }));

// ── helpers ──────────────────────────────────────────────────────────────────
async function myObservations(db, staffId, month) {
  try {
    const { rows } = await db.query(
      `SELECT id, to_char(created_at AT TIME ZONE '${SC.TZ}', 'YYYY-MM-DD') AS day, LEFT(COALESCE(NULLIF(TRIM(title),''), 'Observation'), 60) AS title
         FROM ${S()}.observations
        WHERE staff_id = $1 AND deleted_at IS NULL AND created_at >= ($2::date - 31) AND created_at < ($3::date + 1)
        ORDER BY created_at DESC LIMIT 40`, [staffId, SC.monthFirst(month), SC.monthLast(month)]);
    return rows;
  } catch (e) { console.error('[supervision-cycle] myObservations:', e.message); return []; }
}

async function formContext(db, staff, month) {
  const [qs, comps, kids, themes, cpd, obs] = await Promise.all([
    SC.questions(db), SC.competencies(db, { role: staff.role }), SC.keyChildren(db, staff.id),
    SC.allThemes(db), SC.cpdForMonth(db, month), myObservations(db, staff.id, month),
  ]);
  return { qs, comps, kids, themes, cpd, obs };
}

async function loadReview(db, id) {
  const { rows } = await db.query(
    `SELECT id, staff_id, supervisor_id, status, mode, to_char(period_start,'YYYY-MM-DD') AS period_start, to_char(period_end,'YYYY-MM-DD') AS period_end,
            cycle_months, manager_ratings, manager_feedback, chat_agenda, record_text, record_hash, locked_at, staff_signature_at, manager_signature_at,
            to_char(conducted_date,'YYYY-MM-DD') AS conducted_date, to_char(next_supervision_date,'YYYY-MM-DD') AS next_supervision_date, created_at
       FROM ${S()}.supervisions WHERE id = $1 AND mode = 'cycle'`, [id]);
  return rows[0] || null;
}

async function childNameMap(db, notes) {
  const ids = new Set();
  notes.forEach(n => Object.keys((n.answers && n.answers.key_children) || {}).forEach(k => ids.add(parseInt(k, 10))));
  if (!ids.size) return {};
  const { rows } = await db.query(
    `SELECT id, COALESCE(NULLIF(TRIM(preferred_name),''), first_name) AS first_name FROM ${S()}.children WHERE id = ANY($1::int[])`, [Array.from(ids)]);
  const m = {}; rows.forEach(r => { m[r.id] = r.first_name; });
  return m;
}

/** Everything one review screen needs. Used by the manager's screen and (trimmed) by the person's own view. */
async function reviewBundle(db, review, staff) {
  const from = SC.monthOf(review.period_start), to = SC.monthOf(review.period_end);
  const months = SC.monthsBetween(from, to);
  const [notes, qs, comps, facts, targets, carried, themes, sigs] = await Promise.all([
    SC.notesFor(db, staff.id, from, to), SC.questions(db), SC.competencies(db, { role: staff.role }),
    SC.periodFacts(db, staff.id, from, to), SC.reviewTargets(db, review.id), SC.openTargets(db, staff.id, review.id),
    SC.allThemes(db), SC.signatureRows(db, review.id),
  ]);
  const childNames = await childNameMap(db, notes);
  const themeTitles = {}; themes.forEach(t => { themeTitles[t.id] = t.title; });
  return { months, notes, qs, comps, facts, targets, carried, themes, themeTitles, childNames, sigs };
}

const publicReview = (r, sigs) => ({
  id: r.id, staff_id: r.staff_id, supervisor_id: r.supervisor_id, status: r.status,
  period_start: r.period_start, period_end: r.period_end,
  period_label: SC.monthLabel(SC.monthOf(r.period_start)) + (SC.monthOf(r.period_start) !== SC.monthOf(r.period_end) ? ' to ' + SC.monthLabel(SC.monthOf(r.period_end)) : ''),
  manager_ratings: r.manager_ratings || {}, manager_feedback: r.manager_feedback || '', chat_agenda: r.chat_agenda || [],
  locked: !!r.locked_at, locked_at: r.locked_at, conducted_date: r.conducted_date, next_supervision_date: r.next_supervision_date,
  manager_signed_at: r.manager_signature_at, staff_signed_at: r.staff_signature_at,
  staff_signature_id: (sigs.find(x => x.staff_id === r.staff_id) || {}).id || null,
});

// ═══════════════════════════════════════════════════════════════════════════
// THE SIGNED-IN PERSON — their own notes
// ═══════════════════════════════════════════════════════════════════════════

// GET /me?month=YYYY-MM — the form, what I have written, and where I stand.
router.get('/me', async (req, res) => {
  try {
    const db = getPool();
    const staff = await SC.staffRow(db, req.user.id);
    if (!staff) return res.status(404).json({ error: 'Not found' });
    const todayYmd = await SC.today(db), current = todayYmd.slice(0, 7);
    let month = SC.isMonth(req.query.month) ? req.query.month : current;
    if (SC.monthDiff(month, current) < 0) month = current;                 // never a future month
    if (SC.monthDiff(month, current) > 12) month = SC.monthAdd(current, -12);
    const ctx = await formContext(db, staff, month);
    const recent = await SC.notesFor(db, staff.id, SC.monthAdd(current, -5), current);
    const note = recent.find(n => n.month === month) || (await SC.notesFor(db, staff.id, month, month))[0] || null;
    const locked = (await SC.noteLocked(db, note)) || (await SC.monthCovered(db, staff.id, month));   // b730f: closed with or without a note
    const standing = await SC.standingFor(db, staff, current);
    const { rows: mine } = await db.query(
      `SELECT sv.id, sv.status, to_char(sv.period_start,'YYYY-MM') AS from_month, to_char(sv.period_end,'YYYY-MM') AS to_month,
              sv.locked_at, sv.manager_signature_at, sv.staff_signature_at,
              (SELECT ds.id FROM ${S()}.document_signatures ds WHERE ds.subject_kind = $2 AND ds.subject_id = sv.id AND ds.staff_id = sv.staff_id AND ds.revoked_at IS NULL ORDER BY ds.id DESC LIMIT 1) AS signature_id
         FROM ${S()}.supervisions sv
        WHERE sv.staff_id = $1 AND sv.mode = 'cycle' AND sv.status IN ('awaiting_signatures','completed')
        ORDER BY sv.period_end DESC LIMIT 12`, [staff.id, SC.SIGN_KIND]);
    const curNote = recent.find(n => n.month === current) || null;
    res.json({
      ok: true, month, month_label: SC.monthLabel(month), current_month: current, editable: !locked && SC.monthDiff(month, current) <= 1,
      months: [0, 1, 2, 3, 4, 5].map(i => SC.monthAdd(current, -i)).map(m => {
        const n = recent.find(x => x.month === m);
        return { month: m, label: SC.monthLabel(m), status: n ? n.status : 'none' };
      }),
      questions: ctx.qs.map(q => ({ qkey: q.qkey, kind: q.kind, label: q.label, help: q.help, low_label: q.low_label, high_label: q.high_label })),
      competencies: ctx.comps.map(c => ({ ckey: c.ckey, label: c.label })),
      key_children: ctx.kids, themes: ctx.themes, cpd: ctx.cpd, my_observations: ctx.obs,
      note: note ? { answers: note.answers || {}, status: note.status, submitted_at: note.submitted_at, updated_at: note.updated_at } : null,
      standing: { every_months: standing.every_months, status: standing.status, due_month: standing.due_month, due_label: standing.due_label },
      open_targets: await SC.openTargets(db, staff.id, null),
      reviews: mine.map(r => ({ id: r.id, status: r.status, locked: !!r.locked_at, signature_id: r.signature_id, needs_my_signature: r.status === 'awaiting_signatures' && !r.staff_signature_at,
        label: SC.monthLabel(r.from_month) + (r.from_month !== r.to_month ? ' to ' + SC.monthLabel(r.to_month) : '') })),
      reminder: SC.reminderFor(todayYmd, curNote), safeguarding_url: SC.SAFEGUARDING_URL,
    });
  } catch (e) { fail(res, e, 'me'); }
});

// GET /me/reminder — small, for the Seed home page. Worked out now; nothing is stored or sent.
router.get('/me/reminder', async (req, res) => {
  try {
    const db = getPool();
    const todayYmd = await SC.today(db), current = todayYmd.slice(0, 7);
    const note = (await SC.notesFor(db, req.user.id, current, current))[0] || null;
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM ${S()}.supervisions WHERE staff_id = $1 AND mode = 'cycle' AND status = 'awaiting_signatures' AND staff_signature_at IS NULL`, [req.user.id]);
    res.json(Object.assign({ ok: true, to_sign: rows[0].n, href: '/monthly-notes.html' }, SC.reminderFor(todayYmd, note)));
  } catch (e) { fail(res, e, 'reminder'); }
});

async function saveNote(req, res, submit) {
  const month = req.params.month;
  if (!SC.isMonth(month)) return res.status(400).json({ error: 'That month is not valid.' });
  try {
    const db = getPool();
    const staff = await SC.staffRow(db, req.user.id);
    if (!staff) return res.status(404).json({ error: 'Not found' });
    const current = (await SC.today(db)).slice(0, 7);
    const age = SC.monthDiff(month, current);
    if (age < 0) return res.status(400).json({ error: 'You cannot write notes for a month that has not started.' });
    if (age > 1) return res.status(409).json({ error: 'That month is closed. You can write notes for this month and last month.' });
    const existing = (await SC.notesFor(db, staff.id, month, month))[0] || null;
    if ((await SC.noteLocked(db, existing)) || (await SC.monthCovered(db, staff.id, month))) return res.status(409).json({ error: 'These notes have been to your supervision chat, so they cannot be changed. Tell your manager if something is wrong.' });

    const ctx = await formContext(db, staff, month);
    const { answers, held } = SC.cleanAnswers((req.body || {}).answers, {
      questions: ctx.qs, competencies: ctx.comps, keyChildIds: new Set(ctx.kids.map(k => k.id)),
      observationIds: new Set(ctx.obs.map(o => o.id)), themeIds: new Set(ctx.themes.map(t => t.id)),
      cpdThemeId: ctx.cpd ? ctx.cpd.theme_id : null,
    });
    if (submit) {
      const missing = SC.readyToSubmit(answers, ctx.qs);
      if (missing.length) return res.status(400).json({ error: 'Before you hand it in, please answer: ' + missing.join('; ') + '.', missing, held });
      if (held.length) return res.status(409).json({ error: 'Part of what you wrote looks like a safeguarding worry. It has not been saved here. Use the safeguarding route, then hand in your notes.', held, safeguarding_url: SC.SAFEGUARDING_URL });
    }
    const { rows } = await db.query(
      `INSERT INTO ${S()}.supervision_monthly_notes (staff_id, month, answers, status, submitted_at, cpd_theme_id)
       VALUES ($1, $2::date, $3::jsonb, $4, $5, $6)
       ON CONFLICT (staff_id, month) DO UPDATE
         SET answers = EXCLUDED.answers, cpd_theme_id = EXCLUDED.cpd_theme_id, updated_at = now(),
             status = CASE WHEN EXCLUDED.status = 'submitted' THEN 'submitted' ELSE ${S()}.supervision_monthly_notes.status END,
             submitted_at = CASE WHEN EXCLUDED.status = 'submitted' THEN now() ELSE ${S()}.supervision_monthly_notes.submitted_at END
       RETURNING id, status, submitted_at, updated_at`,
      [staff.id, SC.monthFirst(month), JSON.stringify(answers), submit ? 'submitted' : 'draft', submit ? new Date() : null, ctx.cpd ? ctx.cpd.theme_id : null]);
    res.json({ ok: true, status: rows[0].status, submitted_at: rows[0].submitted_at, updated_at: rows[0].updated_at, held,
      safeguarding_url: held.length ? SC.SAFEGUARDING_URL : undefined,
      counts_towards_cpd: !!(submit && ctx.cpd && answers.cpd_reflection && answers.cpd_reflection.text && answers.cpd_reflection.text.length >= 10) });
  } catch (e) { fail(res, e, submit ? 'submit' : 'save'); }
}
// PUT /me/:month — save a draft. POST /me/:month/submit — hand it in.
router.put('/me/:month', (req, res) => saveNote(req, res, false));
router.post('/me/:month/submit', (req, res) => saveNote(req, res, true));

// ═══════════════════════════════════════════════════════════════════════════
// ONE REVIEW — the person it is about, or a manager
// ═══════════════════════════════════════════════════════════════════════════

async function reviewForCaller(req, res, { managerNeeded } = {}) {
  const id = intId(req.params.id);
  if (!id) { res.status(400).json({ error: 'Bad id' }); return null; }
  const db = getPool();
  const review = await loadReview(db, id);
  // 404 for "not yours" as well as "not there": the id space is not a way to count other people's records.
  if (!review) { res.status(404).json({ error: 'Not found' }); return null; }
  const mgr = isManager(req);
  if (managerNeeded && !mgr) { res.status(403).json({ error: 'Only a manager or deputy can do this.' }); return null; }
  if (!mgr && review.staff_id !== req.user.id) { res.status(404).json({ error: 'Not found' }); return null; }
  // The person sees their record once it has been sent to them to sign, not while the manager is still writing it.
  if (!mgr && !['awaiting_signatures', 'completed'].includes(review.status)) { res.status(404).json({ error: 'Not found' }); return null; }
  return { db, review, mgr };
}

// GET /review/:id
router.get('/review/:id', async (req, res) => {
  try {
    const c = await reviewForCaller(req, res); if (!c) return;
    const { db, review, mgr } = c;
    const staff = await SC.staffRow(db, review.staff_id);
    const sup = review.supervisor_id ? await SC.staffRow(db, review.supervisor_id) : null;
    const b = await reviewBundle(db, review, staff);
    const { rows: am } = await db.query(
      `SELECT a.id, a.field, a.old_value, a.new_value, a.reason, a.amended_at,
              TRIM(COALESCE(s.first_name,'') || ' ' || COALESCE(s.last_name,'')) AS amended_by_name
         FROM ${S()}.supervision_amendments a LEFT JOIN ${S()}.staff s ON s.id = a.amended_by
        WHERE a.supervision_id = $1 ORDER BY a.id`, [review.id]);
    const out = {
      ok: true, review: publicReview(review, b.sigs),
      staff: { id: staff.id, name: staff.name, role: staff.role, room_name: staff.room_name, job_title: staff.job_title },
      supervisor: sup ? { id: sup.id, name: sup.name } : null,
      targets: b.targets, amendments: am, record_text: review.record_text || null,
      record_html: review.record_text ? SO.textToHtml(review.record_text) : null,
    };
    if (mgr) {
      Object.assign(out, {
        months: b.months.map(m => ({ month: m, label: SC.monthLabel(m) })),
        notes: b.notes.map(n => ({ month: n.month, status: n.status, submitted_at: n.submitted_at, answers: n.answers })),
        questions: b.qs.map(q => ({ qkey: q.qkey, kind: q.kind, label: q.label, low_label: q.low_label, high_label: q.high_label })),
        competencies: b.comps.map(x => ({ ckey: x.ckey, label: x.label })),
        facts: b.facts, carried: b.carried, child_names: b.childNames, theme_titles: b.themeTitles,
        can_sign_as_manager: review.staff_id !== req.user.id,
      });
      try {
        const { rows: courses } = await db.query(`SELECT id, name FROM ${S()}.courses WHERE status = 'published' ORDER BY name LIMIT 300`);
        out.courses = courses;
      } catch (_) { out.courses = []; }
    }
    res.json(out);
  } catch (e) { fail(res, e, 'review'); }
});

// POST /review/:id/sign — the person signs their own record on the notes page (the pop-up does the same through /api/sign-off).
router.post('/review/:id/sign', async (req, res) => {
  try {
    const c = await reviewForCaller(req, res); if (!c) return;
    const { db, review } = c;
    if (review.staff_id !== req.user.id) return res.status(403).json({ error: 'Only the person this record is about signs here.' });
    if (review.status !== 'awaiting_signatures') return res.status(409).json({ error: review.locked_at ? 'This record is already signed and locked.' : 'This record is not ready to sign yet.' });
    const b = req.body || {};
    if (b.read_all !== true) return res.status(400).json({ error: 'Read it to the end first, then tick the box.' });
    const name = String(b.signature_name || '').trim().slice(0, 200);
    if (name.length < 2) return res.status(400).json({ error: 'Type your full name to sign.' });
    const { rows } = await db.query(
      `UPDATE ${S()}.document_signatures
          SET signed_at = now(), read_at = COALESCE(read_at, now()), signature_name = $1, ip_hash = $2, user_agent = $3
        WHERE subject_kind = $4 AND subject_id = $5 AND staff_id = $6 AND revoked_at IS NULL AND signed_at IS NULL AND content_hash = $7
        RETURNING id`, [name, hashIp(req), ua(req), SC.SIGN_KIND, review.id, req.user.id, review.record_hash]);
    if (!rows.length) return res.status(409).json({ error: 'There is nothing waiting for your signature on this record.' });
    const r = await SC.lockIfBothSigned(db, review.id);
    res.json({ ok: true, locked: r.locked });
  } catch (e) { fail(res, e, 'sign-staff'); }
});

// GET /review/:id/record.pdf — one signed supervision, for the file or an inspector.
router.get('/review/:id/record.pdf', async (req, res) => {
  try {
    const c = await reviewForCaller(req, res); if (!c) return;
    const { db, review } = c;
    if (!review.record_text) return res.status(409).json({ error: 'This record has not been written up yet, so there is nothing to print.' });
    const pdf = await require('../lib/supervision-cycle-pdf').forReviews(db, review.staff_id, [review.id]);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="supervision-${review.id}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  } catch (e) { fail(res, e, 'review-pdf'); }
});

// ═══════════════════════════════════════════════════════════════════════════
// THE MANAGER
// ═══════════════════════════════════════════════════════════════════════════

// GET /overview — who is due, overdue and done this month, and themes across the team (counts only).
router.get('/overview', managerOnly, async (req, res) => {
  try {
    const db = getPool();
    const todayYmd = await SC.today(db), current = todayYmd.slice(0, 7);
    const [staff, set, ov] = await Promise.all([SC.staffInCycle(db), SC.getSettings(db), SC.overrides(db)]);
    const ids = staff.map(s => s.id);
    const ld = await SC.lastDone(db, ids);
    const from = SC.monthAdd(current, -2);
    const { rows: notes } = await db.query(
      `SELECT staff_id, to_char(month,'YYYY-MM') AS month, status, answers FROM ${S()}.supervision_monthly_notes
        WHERE staff_id = ANY($1::int[]) AND month >= $2::date`, [ids, SC.monthFirst(from)]);
    const { rows: open } = await db.query(
      `SELECT id, staff_id, status FROM ${S()}.supervisions WHERE mode = 'cycle' AND staff_id = ANY($1::int[]) AND to_char(period_end,'YYYY-MM') = $2`, [ids, current]);
    const { rows: tg } = await db.query(
      `SELECT staff_id, count(*)::int AS open, count(*) FILTER (WHERE due_date < CURRENT_DATE)::int AS overdue
         FROM ${S()}.supervision_targets WHERE staff_id = ANY($1::int[]) AND COALESCE(achieved,false) = false AND closed_note IS NULL GROUP BY staff_id`, [ids]);
    const tgBy = {}; tg.forEach(r => { tgBy[r.staff_id] = r; });

    const people = staff.map(s => {
      const st = SC.standing({ every: ov[s.id] || set.every_months, start: set.start, contractStart: s.contract_start,
        lastMonth: ld[s.id] || null, doneThisMonth: ld[s.id + ':cycle'] === current, current });
      const mine = notes.filter(n => n.staff_id === s.id);
      const rv = open.find(r => r.staff_id === s.id) || null;
      const cur = mine.find(n => n.month === current);
      return {
        staff_id: s.id, name: s.name, role: s.role, room_name: s.room_name,
        every_months: st.every_months, overridden: !!ov[s.id], status: st.status, due_month: st.due_month, due_label: st.due_label,
        months_overdue: st.months_overdue, last_label: st.last_month ? SC.monthLabel(st.last_month) : null,
        notes_this_month: cur ? cur.status : 'none',
        notes_in_period: SC.monthsBetween(st.period_start, st.period_end).map(m => ({ month: m, status: (mine.find(n => n.month === m) || {}).status || 'none' })),
        review_id: rv ? rv.id : null, review_status: rv ? rv.status : null,
        open_targets: (tgBy[s.id] || {}).open || 0, overdue_targets: (tgBy[s.id] || {}).overdue || 0,
      };
    });

    // Themes across the team: numbers only, from this month's handed-in notes. No names, no words.
    const sub = notes.filter(n => n.month === current && n.status === 'submitted');
    const qs = await SC.questions(db);
    const scales = qs.filter(q => q.kind === 'scale').map(q => {
      const v = sub.map(n => n.answers && n.answers[q.qkey]).filter(Boolean);
      return { qkey: q.qkey, label: q.label, answered: v.length, average: v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length * 10) / 10 : null, low: v.filter(x => x <= 2).length };
    });
    const themes = await SC.allThemes(db);
    const trainCount = {}; let trainText = 0, weekly = 0, hard = 0, kcSupport = 0, refl = 0;
    sub.forEach(n => {
      const A = n.answers || {};
      ((A.training || {}).theme_ids || []).forEach(id => { trainCount[id] = (trainCount[id] || 0) + 1; });
      if ((A.training || {}).text) trainText++;
      if ((A.training || {}).weekly) weekly++;
      if (A.found_hard) hard++;
      if (Object.values(A.key_children || {}).some(c => c.support || c.worries)) kcSupport++;
      if ((A.cpd_reflection || {}).text) refl++;
    });
    const comps = await SC.competencies(db);
    const compAvg = comps.map(c => {
      const v = sub.map(n => ((n.answers || {}).competencies || {})[c.ckey]).filter(Boolean);
      return { ckey: c.ckey, label: c.label, answered: v.length, average: v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length * 10) / 10 : null, low: v.filter(x => x <= 2).length };
    }).filter(c => c.answered);

    const count = k => people.filter(p => p.status === k).length;
    res.json({
      ok: true, month: current, month_label: SC.monthLabel(current), every_months: set.every_months, cycle_start: set.start,
      counts: { people: people.length, due: count('due'), overdue: count('overdue'), done: count('done'), not_due: count('not_due'),
        notes_in: people.filter(p => p.notes_this_month === 'submitted').length, notes_started: people.filter(p => p.notes_this_month === 'draft').length,
        awaiting_signature: people.filter(p => p.review_status === 'awaiting_signatures').length },
      people,
      team: { handed_in: sub.length, scales, competencies: compAvg, found_something_hard: hard, key_child_support: kcSupport, cpd_reflections: refl,
        training_wanted: themes.map(t => ({ theme_id: t.id, title: t.title, people: trainCount[t.id] || 0 })).filter(t => t.people),
        training_other: trainText, more_weekly_cpd: weekly },
    });
  } catch (e) { fail(res, e, 'overview'); }
});

// GET /person/:staffId — the one screen before a review exists: standing, notes so far, facts, open targets.
router.get('/person/:staffId', managerOnly, async (req, res) => {
  const sid = intId(req.params.staffId);
  if (!sid) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool();
    const staff = await SC.staffRow(db, sid);
    if (!staff) return res.status(404).json({ error: 'Not found' });
    const current = (await SC.today(db)).slice(0, 7);
    const st = await SC.standingFor(db, staff, current);
    const { rows: rv } = await db.query(
      `SELECT id, status, to_char(period_start,'YYYY-MM') AS from_month, to_char(period_end,'YYYY-MM') AS to_month, locked_at
         FROM ${S()}.supervisions WHERE staff_id = $1 AND mode = 'cycle' ORDER BY period_end DESC LIMIT 24`, [sid]);
    const notes = await SC.notesFor(db, sid, st.period_start, st.period_end);
    res.json({
      ok: true, staff: { id: staff.id, name: staff.name, role: staff.role, room_name: staff.room_name, job_title: staff.job_title },
      standing: st, period_label: SC.monthLabel(st.period_start) + (st.period_start !== st.period_end ? ' to ' + SC.monthLabel(st.period_end) : ''),
      notes: SC.monthsBetween(st.period_start, st.period_end).map(m => ({ month: m, label: SC.monthLabel(m), status: (notes.find(n => n.month === m) || {}).status || 'none' })),
      reviews: rv.map(r => ({ id: r.id, status: r.status, locked: !!r.locked_at, current: r.to_month === current,
        label: SC.monthLabel(r.from_month) + (r.from_month !== r.to_month ? ' to ' + SC.monthLabel(r.to_month) : '') })),
      open_targets: await SC.openTargets(db, sid, null),
      can_supervise: sid !== req.user.id,
    });
  } catch (e) { fail(res, e, 'person'); }
});

// POST /person/:staffId/review — open this month's review for somebody (or return the one already open).
router.post('/person/:staffId/review', managerOnly, async (req, res) => {
  const sid = intId(req.params.staffId);
  if (!sid) return res.status(400).json({ error: 'Bad id' });
  if (sid === req.user.id) return res.status(400).json({ error: 'You cannot supervise yourself. Ask another manager to open yours.' });
  try {
    const db = getPool();
    const staff = await SC.staffRow(db, sid);
    if (!staff || !staff.active) return res.status(404).json({ error: 'Not found' });
    const todayYmd = await SC.today(db), current = todayYmd.slice(0, 7);
    const st = await SC.standingFor(db, staff, current);
    const { rows: have } = await db.query(
      `SELECT id, status FROM ${S()}.supervisions WHERE staff_id = $1 AND mode = 'cycle' AND period_end = $2::date`, [sid, SC.monthLast(current)]);
    if (have.length) return res.json({ ok: true, review_id: have[0].id, existed: true });
    const { rows } = await db.query(
      `INSERT INTO ${S()}.supervisions (staff_id, supervisor_id, scheduled_date, status, type, mode, period_start, period_end, cycle_months, manager_ratings, chat_agenda)
       VALUES ($1,$2,$3::date,'in_review','monthly_chat','cycle',$4::date,$5::date,$6,'{}'::jsonb,'[]'::jsonb)
       ON CONFLICT (staff_id, period_end) WHERE mode = 'cycle' DO NOTHING RETURNING id`,
      [sid, req.user.id, todayYmd, SC.monthFirst(st.period_start), SC.monthLast(current), st.every_months]);
    let id = rows[0] && rows[0].id;
    if (!id) id = (await db.query(`SELECT id FROM ${S()}.supervisions WHERE staff_id = $1 AND mode = 'cycle' AND period_end = $2::date`, [sid, SC.monthLast(current)])).rows[0].id;
    await regenerateAgenda(db, id);
    res.json({ ok: true, review_id: id, existed: false });
  } catch (e) { fail(res, e, 'open-review'); }
});

async function regenerateAgenda(db, reviewId) {
  const review = await loadReview(db, reviewId);
  const staff = await SC.staffRow(db, review.staff_id);
  const b = await reviewBundle(db, review, staff);
  const agenda = SC.buildAgenda({ months: b.months, notes: b.notes, questions: b.qs, competencies: b.comps, targets: b.carried,
    childNames: b.childNames, managerRatings: review.manager_ratings || {} });
  // b754 — talking points a manager added from Staff → Patterns. A point joins the first review built after it was
  // added and stays with that review (used_review_id), so it is never asked twice. Missing table = nothing to add.
  try {
    const { rows: pts } = await db.query(
      `UPDATE ${S()}.supervision_agenda_points SET used_review_id = $2, used_at = COALESCE(used_at, now())
        WHERE staff_id = $1 AND withdrawn_at IS NULL AND (used_review_id IS NULL OR used_review_id = $2)
        RETURNING title, detail`, [review.staff_id, reviewId]);
    pts.forEach(p => agenda.push({ title: p.title, detail: p.detail || 'Added from Staff → Patterns. Ask how things are going and what would help.', minutes: 2 }));
  } catch (_) { /* b754 migration not run here: the agenda is unchanged */ }
  await db.query(`UPDATE ${S()}.supervisions SET chat_agenda = $2::jsonb, agenda_items = $2::jsonb, updated_at = now() WHERE id = $1`, [reviewId, JSON.stringify(agenda)]);
  return agenda;
}

// POST /review/:id/agenda — build the five-minute agenda again from the notes as they stand.
router.post('/review/:id/agenda', async (req, res) => {
  try {
    const c = await reviewForCaller(req, res, { managerNeeded: true }); if (!c) return;
    if (c.review.status !== 'in_review') return res.status(409).json({ error: 'This record has been sent for signing. Take it back first if you need to change it.' });
    res.json({ ok: true, chat_agenda: await regenerateAgenda(c.db, c.review.id) });
  } catch (e) { fail(res, e, 'agenda'); }
});

function cleanRatings(raw, qs, comps) {
  const ok = new Set(qs.filter(q => q.kind === 'scale').map(q => q.qkey).concat(comps.map(c => c.ckey)));
  const out = {};
  Object.keys(raw && typeof raw === 'object' ? raw : {}).forEach(k => { const n = SC.score(raw[k]); if (n && ok.has(k)) out[k] = n; });
  return out;
}
const cleanDate = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v + 'T00:00:00Z')) ? v : null);

// PUT /review/:id — the manager's ratings, feedback, up to three targets with dates, and what became of the old targets.
router.put('/review/:id', async (req, res) => {
  try {
    const c = await reviewForCaller(req, res, { managerNeeded: true }); if (!c) return;
    const { db, review } = c;
    if (review.staff_id === req.user.id) return res.status(403).json({ error: 'You cannot write your own supervision.' });
    if (review.status !== 'in_review') return res.status(409).json({ error: review.locked_at ? 'This record is signed and locked. Use "Amend" to add a logged change.' : 'This record has been sent for signing. Take it back first if you need to change it.' });
    const b = req.body || {};
    const staff = await SC.staffRow(db, review.staff_id);
    const [qs, comps] = await Promise.all([SC.questions(db), SC.competencies(db, { role: staff.role })]);
    const ratings = cleanRatings(b.manager_ratings, qs, comps);
    const feedback = SC.txt(b.manager_feedback, 6000);

    const wanted = (Array.isArray(b.targets) ? b.targets : []).map(t => ({
      id: intId(t.id), text: SC.txt(t.target_text, 500), due: cleanDate(t.due_date),
      course_id: intId(t.course_id), cpd_theme_id: intId(t.cpd_theme_id), area: SC.txt(t.area, 80) || null,
    })).filter(t => t.text);
    if (wanted.length > SC.MAX_NEW_TARGETS) return res.status(400).json({ error: `Up to ${SC.MAX_NEW_TARGETS} targets. Pick the ones that matter most.` });
    if (wanted.some(t => !t.due)) return res.status(400).json({ error: 'Every target needs a date.' });
    for (const t of wanted) {
      if (t.course_id) {
        const { rows } = await db.query(`SELECT 1 FROM ${S()}.courses WHERE id = $1 AND status = 'published'`, [t.course_id]);
        if (!rows.length) t.course_id = null;
      }
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE ${S()}.supervisions SET manager_ratings = $2::jsonb, manager_feedback = $3, manager_notes = $3, supervisor_id = $4, updated_at = now() WHERE id = $1`,
        [review.id, JSON.stringify(ratings), feedback || null, req.user.id]);
      const { rows: cur } = await client.query(`SELECT id FROM ${S()}.supervision_targets WHERE supervision_id = $1 AND closed_note IS NULL`, [review.id]);
      const keep = new Set(wanted.filter(t => t.id).map(t => t.id));
      // A target taken off an unsigned draft was never agreed. The row is kept and marked, never deleted.
      for (const r of cur) if (!keep.has(r.id)) await client.query(`UPDATE ${S()}.supervision_targets SET closed_note = 'Taken off before sign-off', closed_at = now() WHERE id = $1 AND supervision_id = $2 AND closed_note IS NULL`, [r.id, review.id]);
      const have = new Set(cur.map(r => r.id));
      for (const t of wanted) {
        if (t.id && have.has(t.id)) {
          await client.query(`UPDATE ${S()}.supervision_targets SET target_text = $3, due_date = $4::date, course_id = $5, cpd_theme_id = $6, area = $7 WHERE id = $1 AND supervision_id = $2`,
            [t.id, review.id, t.text, t.due, t.course_id, t.cpd_theme_id, t.area]);
        } else {
          await client.query(`INSERT INTO ${S()}.supervision_targets (staff_id, supervision_id, target_text, due_date, course_id, cpd_theme_id, area) VALUES ($1,$2,$3,$4::date,$5,$6,$7)`,
            [review.staff_id, review.id, t.text, t.due, t.course_id, t.cpd_theme_id, t.area]);
        }
      }
      // Targets from before: done, still going (with a note), or closed with a reason. Only this person's, only open ones.
      for (const p of (Array.isArray(b.carried) ? b.carried : [])) {
        const tid = intId(p.id); if (!tid) continue;
        const note = SC.txt(p.progress_notes, 500) || null;
        if (p.outcome === 'done') {
          await client.query(`UPDATE ${S()}.supervision_targets SET achieved = true, achieved_date = CURRENT_DATE, progress_notes = COALESCE($3, progress_notes) WHERE id = $1 AND staff_id = $2 AND supervision_id IS DISTINCT FROM $4`, [tid, review.staff_id, note, review.id]);
        } else if (p.outcome === 'closed') {
          await client.query(`UPDATE ${S()}.supervision_targets SET closed_note = $3, closed_at = now() WHERE id = $1 AND staff_id = $2 AND supervision_id IS DISTINCT FROM $4`, [tid, review.staff_id, note || 'No longer needed', review.id]);
        } else {
          const due = cleanDate(p.due_date);
          await client.query(`UPDATE ${S()}.supervision_targets SET progress_notes = COALESCE($3, progress_notes), due_date = COALESCE($5::date, due_date), carried_from_id = COALESCE(carried_from_id, supervision_id) WHERE id = $1 AND staff_id = $2 AND supervision_id IS DISTINCT FROM $4`, [tid, review.staff_id, note, review.id, due]);
        }
      }
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    res.json({ ok: true, targets: await SC.reviewTargets(db, review.id) });
  } catch (e) { fail(res, e, 'save-review'); }
});

// POST /review/:id/sign-manager — the manager signs. The words are pinned now, and the person is asked to sign the same words.
router.post('/review/:id/sign-manager', async (req, res) => {
  try {
    const c = await reviewForCaller(req, res, { managerNeeded: true }); if (!c) return;
    const { db, review } = c;
    if (review.staff_id === req.user.id) return res.status(403).json({ error: 'You cannot sign your own supervision as the manager.' });
    if (review.status !== 'in_review') return res.status(409).json({ error: 'This record has already been signed by a manager.' });
    const name = String((req.body || {}).signature_name || '').trim().slice(0, 200);
    if (name.length < 2) return res.status(400).json({ error: 'Type your full name to sign.' });
    const staff = await SC.staffRow(db, review.staff_id);
    const me = await SC.staffRow(db, req.user.id);
    if (!staff || !me) return res.status(404).json({ error: 'Not found' });
    const b = await reviewBundle(db, review, staff);
    // "Targets from before" on the record = every target that was open when this review began, with what became of it.
    const { rows: carried } = await db.query(
      `SELECT target_text, to_char(due_date,'YYYY-MM-DD') AS due_date, achieved, closed_note, progress_notes
         FROM ${S()}.supervision_targets
        WHERE staff_id = $1 AND supervision_id IS DISTINCT FROM $2 AND created_at < $3
          AND ( (COALESCE(achieved,false) = false AND closed_note IS NULL)
             OR (COALESCE(achieved,false) = true AND achieved_date >= $3::date)
             OR (closed_note IS NOT NULL AND closed_at >= $3) )
        ORDER BY id LIMIT 12`, [staff.id, review.id, review.created_at]);
    const text = SC.buildRecordText({ staff, supervisor: me, review, months: b.months, notes: b.notes, questions: b.qs, competencies: b.comps,
      targets: b.targets, carried, facts: b.facts, childNames: b.childNames, themeTitles: b.themeTitles });
    const hash = SC.sha(text);
    const title = `Supervision record: ${staff.name}, ${publicReview(review, []).period_label}`;
    const batch = crypto.randomBytes(9).toString('hex');
    const version = `supervision:${review.id}@${hash.slice(0, 12)}`;
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const { rowCount } = await client.query(
        `UPDATE ${S()}.supervisions SET status = 'awaiting_signatures', record_text = $2, record_hash = $3, supervisor_id = $4,
                manager_signature_at = now(), supervisor_signoff = true, discussion_notes = $2, updated_at = now()
          WHERE id = $1 AND status = 'in_review'`, [review.id, text, hash, req.user.id]);
      if (!rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This record has already been signed by a manager.' }); }
      await client.query(`UPDATE ${S()}.document_signatures SET revoked_at = now() WHERE subject_kind = $1 AND subject_id = $2 AND revoked_at IS NULL`, [SC.SIGN_KIND, review.id]);
      const ins = `INSERT INTO ${S()}.document_signatures
          (subject_kind, subject_id, staff_id, requirement, version_ref, document_title, token, sent_at, requested_by, due_date,
           body_text, body_format, content_hash, batch_key, audience_label, signed_at, read_at, signature_name, ip_hash, user_agent)
        VALUES ($1,$2,$3,'sign',$4,$5,$6,now(),$7,$8,$9,'text',$10,$11,'One person',$12,$12,$13,$14,$15)`;
      // The manager's own signature: signed now.
      await client.query(ins, [SC.SIGN_KIND, review.id, req.user.id, version, title, crypto.randomBytes(32).toString('hex'), req.user.id, null,
        text, hash, batch, new Date(), name, hashIp(req), ua(req)]);
      // The person's: waiting. The b661 pop-up shows it when they next open Seed or Nest. Nothing is sent.
      await client.query(ins, [SC.SIGN_KIND, review.id, staff.id, version, title, crypto.randomBytes(32).toString('hex'), req.user.id, null,
        text, hash, batch, null, null, null, null]);
      // The notes this chat covered now belong to it, and stop being editable.
      await client.query(
        `UPDATE ${S()}.supervision_monthly_notes SET supervision_id = $1 WHERE staff_id = $2 AND month BETWEEN $3::date AND $4::date AND supervision_id IS NULL`,
        [review.id, staff.id, SC.monthFirst(SC.monthOf(review.period_start)), SC.monthFirst(SC.monthOf(review.period_end))]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    res.json({ ok: true, status: 'awaiting_signatures' });
  } catch (e) { fail(res, e, 'sign-manager'); }
});

// POST /review/:id/take-back — before the person has signed, the manager can take it back to change it.
router.post('/review/:id/take-back', async (req, res) => {
  try {
    const c = await reviewForCaller(req, res, { managerNeeded: true }); if (!c) return;
    const { db, review } = c;
    if (review.locked_at) return res.status(409).json({ error: 'Both of you have signed, so it is locked. Use "Amend" to add a logged change.' });
    if (review.status !== 'awaiting_signatures') return res.status(409).json({ error: 'There is nothing to take back.' });
    if (review.staff_signature_at) return res.status(409).json({ error: 'It has already been signed.' });
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE ${S()}.document_signatures SET revoked_at = now() WHERE subject_kind = $1 AND subject_id = $2 AND revoked_at IS NULL`, [SC.SIGN_KIND, review.id]);
      await client.query(`UPDATE ${S()}.supervisions SET status = 'in_review', manager_signature_at = NULL, supervisor_signoff = false, record_text = NULL, record_hash = NULL, updated_at = now() WHERE id = $1 AND locked_at IS NULL`, [review.id]);
      await client.query(`UPDATE ${S()}.supervision_monthly_notes SET supervision_id = NULL WHERE supervision_id = $1`, [review.id]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    res.json({ ok: true, status: 'in_review' });
  } catch (e) { fail(res, e, 'take-back'); }
});

// POST /review/:id/amend — after it is locked nothing is edited in place: a change is added, with a reason, and logged.
router.post('/review/:id/amend', async (req, res) => {
  try {
    const c = await reviewForCaller(req, res, { managerNeeded: true }); if (!c) return;
    const { db, review } = c;
    if (!review.locked_at) return res.status(409).json({ error: 'This record is not locked yet, so you can still edit it.' });
    if (review.staff_id === req.user.id) return res.status(403).json({ error: 'You cannot amend your own supervision.' });
    const b = req.body || {};
    const reason = SC.txt(b.reason, 500);
    if (reason.length < 5) return res.status(400).json({ error: 'Say why you are changing it.' });
    const field = String(b.field || '');
    let oldV = null, newV = null;
    if (field === 'manager_feedback') {
      newV = SC.txt(b.new_value, 6000);
      if (!newV) return res.status(400).json({ error: 'Write the new feedback.' });
      oldV = review.manager_feedback || '';
      await db.query(`UPDATE ${S()}.supervisions SET manager_feedback = $2, manager_notes = $2, updated_at = now() WHERE id = $1`, [review.id, newV]);
    } else if (field === 'target') {
      const tid = intId(b.target_id);
      const { rows } = await db.query(`SELECT id, target_text, to_char(due_date,'YYYY-MM-DD') AS due_date FROM ${S()}.supervision_targets WHERE id = $1 AND supervision_id = $2`, [tid, review.id]);
      if (!rows.length) return res.status(404).json({ error: 'That target is not on this record.' });
      const text = SC.txt(b.new_value, 500) || rows[0].target_text, due = cleanDate(b.due_date) || rows[0].due_date;
      oldV = `${rows[0].target_text} (by ${rows[0].due_date || 'no date'})`; newV = `${text} (by ${due || 'no date'})`;
      if (oldV === newV) return res.status(400).json({ error: 'Nothing is different.' });
      await db.query(`UPDATE ${S()}.supervision_targets SET target_text = $2, due_date = $3::date WHERE id = $1`, [tid, text, due]);
    } else if (field === 'note') {
      newV = SC.txt(b.new_value, 2000);
      if (!newV) return res.status(400).json({ error: 'Write the note to add.' });
    } else return res.status(400).json({ error: 'Choose what to amend: the feedback, a target, or add a note.' });
    await db.query(
      `INSERT INTO ${S()}.supervision_amendments (supervision_id, amended_by, field, old_value, new_value, reason) VALUES ($1,$2,$3,$4,$5,$6)`,
      [review.id, req.user.id, field, oldV, newV, reason]);
    res.json({ ok: true });
  } catch (e) { fail(res, e, 'amend'); }
});

// GET /person/:staffId/record.pdf — the supervision record for one person: every signed chat in the last 12 months (?months=).
router.get('/person/:staffId/record.pdf', managerOnly, async (req, res) => {
  const sid = intId(req.params.staffId);
  if (!sid) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool();
    const months = Math.min(60, Math.max(1, parseInt(req.query.months, 10) || 12));
    const { rows } = await db.query(
      `SELECT id FROM ${S()}.supervisions WHERE staff_id = $1 AND mode = 'cycle' AND record_text IS NOT NULL
          AND period_end >= (CURRENT_DATE - ($2::int * 31)) ORDER BY period_end`, [sid, months]);
    if (!rows.length) return res.status(404).json({ error: 'No supervision has been written up for this person in that time.' });
    const pdf = await require('../lib/supervision-cycle-pdf').forReviews(db, sid, rows.map(r => r.id));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="supervision-record-staff-${sid}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  } catch (e) { fail(res, e, 'person-pdf'); }
});

// ── settings, questions, competencies ────────────────────────────────────────
router.get('/settings', managerOnly, async (req, res) => {
  try {
    const db = getPool();
    const [set, ov, staff, qs, comps] = await Promise.all([SC.getSettings(db), SC.overrides(db), SC.staffInCycle(db), SC.questions(db, { all: true }), SC.competencies(db, { all: true })]);
    res.json({ ok: true, every_months: set.every_months, cycle_start: set.start, cycle_start_label: SC.monthLabel(set.start),
      staff: staff.map(s => ({ staff_id: s.id, name: s.name, role: s.role, override: ov[s.id] || null })), questions: qs, competencies: comps,
      role_groups: [{ key: 'all', label: 'Everyone' }, { key: 'practitioner', label: 'Practitioners' }, { key: 'room_leader', label: 'Room leaders' },
        { key: 'apprentice', label: 'Apprentices' }, { key: 'kitchen', label: 'Kitchen' }, { key: 'manager', label: 'Managers' }, { key: 'office', label: 'Office' }] });
  } catch (e) { fail(res, e, 'settings'); }
});

router.put('/settings', managerOnly, async (req, res) => {
  try {
    const db = getPool(); const b = req.body || {};
    if (b.every_months != null) {
      const n = parseInt(b.every_months, 10);
      if (![1, 2].includes(n)) return res.status(400).json({ error: 'Choose every month or every two months.' });
      await SC.setEveryMonths(db, n, req.user.id);
    }
    if (b.override && intId(b.override.staff_id)) {
      const sid = intId(b.override.staff_id), n = parseInt(b.override.every_months, 10);
      if ([1, 2].includes(n)) {
        await db.query(`INSERT INTO ${S()}.supervision_cycle_overrides (staff_id, every_months, updated_by) VALUES ($1,$2,$3)
                        ON CONFLICT (staff_id) DO UPDATE SET every_months = EXCLUDED.every_months, updated_by = EXCLUDED.updated_by, updated_at = now()`, [sid, n, req.user.id]);
      } else {
        await db.query(`DELETE FROM ${S()}.supervision_cycle_overrides WHERE staff_id = $1`, [sid]);   // back to the nursery's setting
      }
    }
    const set = await SC.getSettings(db);
    res.json({ ok: true, every_months: set.every_months });
  } catch (e) { fail(res, e, 'settings-save'); }
});

router.put('/questions/:id', managerOnly, async (req, res) => {
  const id = intId(req.params.id); if (!id) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool(); const b = req.body || {};
    const label = SC.txt(b.label, 200);
    if (label.length < 3) return res.status(400).json({ error: 'The question needs some words.' });
    const { rows } = await db.query(
      `UPDATE ${S()}.supervision_cycle_questions
          SET label = $2, help = $3, low_label = $4, high_label = $5, active = $6, sort_order = COALESCE($7, sort_order), updated_by = $8, updated_at = now()
        WHERE id = $1 RETURNING id`,
      [id, label, SC.txt(b.help, 300) || null, SC.txt(b.low_label, 40) || null, SC.txt(b.high_label, 40) || null, b.active !== false,
       Number.isInteger(parseInt(b.sort_order, 10)) ? parseInt(b.sort_order, 10) : null, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { fail(res, e, 'question-save'); }
});

// A manager can add their own 1–5 or written question. The built-in kinds (key children, training…) exist once.
router.post('/questions', managerOnly, async (req, res) => {
  try {
    const db = getPool(); const b = req.body || {};
    const kind = b.kind === 'scale' ? 'scale' : 'text';
    const label = SC.txt(b.label, 200);
    if (label.length < 3) return res.status(400).json({ error: 'The question needs some words.' });
    const { rows } = await db.query(
      `INSERT INTO ${S()}.supervision_cycle_questions (qkey, kind, label, help, low_label, high_label, sort_order, built_in, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,(SELECT COALESCE(MAX(sort_order),0) + 10 FROM ${S()}.supervision_cycle_questions),false,$7) RETURNING id`,
      ['q_' + crypto.randomBytes(5).toString('hex'), kind, label, SC.txt(b.help, 300) || null,
       kind === 'scale' ? (SC.txt(b.low_label, 40) || 'Low') : null, kind === 'scale' ? (SC.txt(b.high_label, 40) || 'High') : null, req.user.id]);
    res.json({ ok: true, id: rows[0].id });
  } catch (e) { fail(res, e, 'question-add'); }
});

router.put('/competencies/:id', managerOnly, async (req, res) => {
  const id = intId(req.params.id); if (!id) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool(); const b = req.body || {};
    const label = SC.txt(b.label, 200);
    if (label.length < 3) return res.status(400).json({ error: 'It needs some words.' });
    const { rows } = await db.query(
      `UPDATE ${S()}.supervision_competencies SET label = $2, active = $3, updated_by = $4, updated_at = now() WHERE id = $1 RETURNING id`,
      [id, label, b.active !== false, req.user.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { fail(res, e, 'competency-save'); }
});

router.post('/competencies', managerOnly, async (req, res) => {
  try {
    const db = getPool(); const b = req.body || {};
    const label = SC.txt(b.label, 200);
    const group = ['all', 'practitioner', 'room_leader', 'apprentice', 'kitchen', 'manager', 'office'].includes(b.role_group) ? b.role_group : 'all';
    if (label.length < 3) return res.status(400).json({ error: 'It needs some words.' });
    const { rows } = await db.query(
      `INSERT INTO ${S()}.supervision_competencies (ckey, role_group, label, sort_order, updated_by)
       VALUES ($1,$2,$3,(SELECT COALESCE(MAX(sort_order),0) + 10 FROM ${S()}.supervision_competencies),$4) RETURNING id`,
      ['c_' + crypto.randomBytes(5).toString('hex'), group, label, req.user.id]);
    res.json({ ok: true, id: rows[0].id });
  } catch (e) { fail(res, e, 'competency-add'); }
});

module.exports = router;
