'use strict';

const express        = require('express');
const router         = express.Router();
const { getPool }    = require('../db/pool');
const authenticate   = require('../middleware/auth');
const { requireRole } = require('../middleware/auth');
const jobs           = require('../lib/timetabler/jobs');        // 30 Dec 2026: Wren's own timetabler, inside Wren. It used to need a separate service that most installs never had
const { fromWren }   = require('../lib/timetabler/from-wren');
const { accept, putBack } = require('../lib/timetabler/accept');

const schema = () => process.env.PG_SCHEMA || 'demo_secondary';
const db     = () => getPool();

// ── DB helpers ────────────────────────────────────────────────────────────────

async function ensureSchema() {
  const s = schema();
  await db().query(`
    CREATE TABLE IF NOT EXISTS ${s}.timetable_drafts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(100) NOT NULL DEFAULT 'Untitled draft',
      status VARCHAR(20) NOT NULL DEFAULT 'draft',
      step INTEGER NOT NULL DEFAULT 1,
      state JSONB NOT NULL DEFAULT '{}',
      job_id VARCHAR(100),
      result JSONB,
      created_by_id INTEGER,
      created_by_name VARCHAR(100),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db().query(`
    CREATE TABLE IF NOT EXISTS ${s}.timetable_draft_activities (
      id SERIAL PRIMARY KEY,
      draft_id UUID NOT NULL REFERENCES ${s}.timetable_drafts(id) ON DELETE CASCADE,
      week_pattern INTEGER NOT NULL DEFAULT 1,
      day_of_week INTEGER NOT NULL,
      period_num INTEGER NOT NULL,
      year_group INTEGER,
      subject_id VARCHAR(60),
      class_id INTEGER,
      teacher_id VARCHAR(60),
      room_id VARCHAR(60),
      teacher_name VARCHAR(100),
      subject_name VARCHAR(100),
      room_code VARCHAR(20),
      pupil_count INTEGER,
      set_num INTEGER,
      activity_ref VARCHAR(50),
      notes TEXT
    )
  `);
  await db().query(`ALTER TABLE ${s}.timetable_drafts ADD COLUMN IF NOT EXISTS undo JSONB`);   // the timetable that was there before this one was accepted
  // The timetabler's own ids are words as well as numbers ("t1767140000000"). Databases made from the nursery structure have whole numbers here, and nothing could be saved. Every number is still right as words.
  const { rows: narrow } = await db().query(`SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='timetable_draft_activities' AND column_name IN ('subject_id','teacher_id','room_id') AND data_type='integer'`, [s]);
  for (const { column_name: c } of narrow) await db().query(`ALTER TABLE ${s}.timetable_draft_activities ALTER COLUMN ${c} TYPE VARCHAR(60) USING ${c}::text`);
}

// Run migration on startup (safe — IF NOT EXISTS)
db().query('SELECT 1').then(() => ensureSchema()).catch(() => {});

// ── Fill the wizard in from what the school already has ───────────────────────

router.get('/from-wren', requireRole('manager', 'deputy_manager', 'headteacher', 'deputy_headteacher'), async (req, res) => {
  try { res.json(await fromWren(db(), schema())); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Drafts CRUD ───────────────────────────────────────────────────────────────

router.get('/drafts', requireRole('manager', 'deputy_manager', 'headteacher', 'deputy_headteacher'), async (req, res) => {
  const s = schema();
  try {
    const { rows } = await db().query(
      `SELECT id, name, status, step, job_id, created_by_name, created_at, updated_at
       FROM ${s}.timetable_drafts ORDER BY updated_at DESC`
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/drafts', requireRole('manager', 'deputy_manager', 'headteacher', 'deputy_headteacher'), async (req, res) => {
  const s = schema();
  const { name = 'Untitled draft', state = {} } = req.body;
  try {
    const { rows } = await db().query(
      `INSERT INTO ${s}.timetable_drafts (name, state, created_by_id, created_by_name)
       VALUES ($1,$2,$3,$4) RETURNING id, name, status, step`,
      [name, JSON.stringify(state), req.user.id, req.user.name || null]
    );
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/drafts/:id', requireRole('manager', 'deputy_manager', 'headteacher', 'deputy_headteacher'), async (req, res) => {
  const s = schema();
  try {
    const { rows } = await db().query(
      `SELECT * FROM ${s}.timetable_drafts WHERE id=$1`, [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Draft not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/drafts/:id', requireRole('manager', 'deputy_manager', 'headteacher', 'deputy_headteacher'), async (req, res) => {
  const s = schema();
  const { name, state, step } = req.body;
  try {
    const sets = ['updated_at=NOW()'];
    const vals = [];
    if (name  !== undefined) { vals.push(name);              sets.push(`name=$${vals.length}`); }
    if (state !== undefined) { vals.push(JSON.stringify(state)); sets.push(`state=$${vals.length}`); }
    if (step  !== undefined) { vals.push(step);              sets.push(`step=$${vals.length}`); }
    vals.push(req.params.id);
    const { rows } = await db().query(
      `UPDATE ${s}.timetable_drafts SET ${sets.join(',')} WHERE id=$${vals.length} RETURNING id, name, status, step`,
      vals
    );
    if (!rows[0]) return res.status(404).json({ error: 'Draft not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/drafts/:id', requireRole('manager', 'deputy_manager', 'headteacher', 'deputy_headteacher'), async (req, res) => {
  const s = schema();
  try {
    await db().query(`DELETE FROM ${s}.timetable_drafts WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Start generation ──────────────────────────────────────────────────────────

router.post('/drafts/:id/generate', requireRole('manager', 'deputy_manager', 'headteacher', 'deputy_headteacher'), async (req, res) => {
  const s = schema();
  const draftId = req.params.id;

  try {
    const { rows } = await db().query(`SELECT * FROM ${s}.timetable_drafts WHERE id=$1`, [draftId]);
    if (!rows[0]) return res.status(404).json({ error: 'Draft not found' });
    const draft = rows[0];

    const state = draft.state || {};

    // What the school typed, as it is: teachers' subjects, days away, limits, blocks and doubles all count. Days away with no week number mean every week.
    const input = {
      calendar:    state.calendar || { weeks: 1, days: 5, periods_per_day: 6 },
      teachers:    (state.teachers || []).filter(t => (t.name || '').trim()),
      subjects:    state.subjects || [],
      rooms:       (state.rooms || []).filter(r => (r.name || r.code || '').trim()),
      activities:  state.activities || [],
      constraints: [
        ...(state.constraints   || []),
        ...(state.nlConstraints || []),
      ],
    };
    const lessons = input.activities.reduce((n, a) => n + (+a.periods_week || 0), 0) * (+input.calendar.weeks || 1);
    if (!lessons) return res.status(400).json({ error: 'There are no classes to place yet. Fill in step 6 first.' });
    if (lessons > 8000) return res.status(400).json({ error: 'That is more than 8,000 lessons. Please check the lessons a week in step 6.' });

    // Stop the last try, if it is still going
    if (draft.job_id) jobs.cancelJob(draft.job_id);

    // Clear any previous draft activities
    await db().query(`DELETE FROM ${s}.timetable_draft_activities WHERE draft_id=$1`, [draftId]);

    const jobData = jobs.solve(input);

    // Mark draft as generating
    await db().query(
      `UPDATE ${s}.timetable_drafts SET status='generating', job_id=$1, updated_at=NOW() WHERE id=$2`,
      [jobData.job_id, draftId]
    );

    res.json({ job_id: jobData.job_id, status: 'generating' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Poll generation status ────────────────────────────────────────────────────

router.get('/drafts/:id/status', requireRole('manager', 'deputy_manager', 'headteacher', 'deputy_headteacher'), async (req, res) => {
  const s = schema();
  const draftId = req.params.id;

  try {
    const { rows } = await db().query(
      `SELECT id, name, status, job_id, result FROM ${s}.timetable_drafts WHERE id=$1`, [draftId]);
    if (!rows[0]) return res.status(404).json({ error: 'Draft not found' });
    const draft = rows[0];

    if (!draft.job_id || !['generating', 'cancelling'].includes(draft.status)) {
      return res.json({ status: draft.status, result: draft.result });
    }

    const jobData = jobs.getJob(draft.job_id);
    if (!jobData) {                                             // Wren was restarted while it was working: nothing is lost but the try itself
      await db().query(`UPDATE ${s}.timetable_drafts SET status='draft', job_id=NULL, updated_at=NOW() WHERE id=$1`, [draftId]);
      return res.json({ status: 'draft', message: 'Wren was restarted before the timetable was finished. Your draft is safe. Please press Make the timetable again.' });
    }

    // Still going
    if (jobData.status === 'running' || jobData.status === 'waiting') {
      return res.json({ status: 'generating', job_id: draft.job_id, progress: jobData.progress, waiting: jobData.status === 'waiting' });
    }

    // Job finished — persist result
    const newStatus = jobData.status === 'done' ? 'generated'
                    : jobData.status === 'cancelled' ? 'draft'
                    : jobData.status; // infeasible, error

    await db().query(
      `UPDATE ${s}.timetable_drafts SET status=$1, result=$2, updated_at=NOW() WHERE id=$3`,
      [newStatus, JSON.stringify(jobData.result || null), draftId]
    );

    // 2026-11-11: an infeasible run keeps what it DID place (partial_assignments), so the school
    // sees the timetable minus the listed leftovers and finishes those by hand. It used to show
    // nothing at all. One batched INSERT instead of one round-trip per lesson.
    const placed = jobData.status === 'done' ? jobData.result?.assignments
                 : jobData.status === 'infeasible' ? jobData.result?.partial_assignments : null;
    if (Array.isArray(placed) && placed.length) {
      const col = (f) => placed.map(f);
      await db().query(`DELETE FROM ${s}.timetable_draft_activities WHERE draft_id=$1`, [draftId]);
      await db().query(`
        INSERT INTO ${s}.timetable_draft_activities
          (draft_id, week_pattern, day_of_week, period_num,
           year_group, subject_id, teacher_id, room_id,
           teacher_name, subject_name, room_code, set_num, pupil_count)
        SELECT $1, * FROM unnest($2::int[], $3::int[], $4::int[], $5::int[], $6::text[], $7::text[], $8::text[],
                                 $9::text[], $10::text[], $11::text[], $12::int[], $13::int[])
      `, [draftId, col(a => a.week_pattern), col(a => a.day_of_week), col(a => a.period_num),
          col(a => (a.year_group == null || isNaN(Number(a.year_group))) ? null : Number(a.year_group)), col(a => a.subject_id == null ? null : String(a.subject_id)),
          col(a => a.teacher_id == null ? null : String(a.teacher_id)), col(a => a.room_id == null ? null : String(a.room_id)),
          col(a => a.teacher_name || null), col(a => a.subject_name || null), col(a => a.room_code || null),
          col(a => (a.set_num == null || isNaN(Number(a.set_num))) ? null : Number(a.set_num)), col(a => a.pupil_count == null ? null : Number(a.pupil_count))]);
    }

    res.json({ status: newStatus, result: jobData.result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Cancel generation ─────────────────────────────────────────────────────────

router.post('/drafts/:id/cancel', requireRole('manager', 'deputy_manager', 'headteacher', 'deputy_headteacher'), async (req, res) => {
  const s = schema();
  const draftId = req.params.id;
  try {
    const { rows } = await db().query(`SELECT job_id FROM ${s}.timetable_drafts WHERE id=$1`, [draftId]);
    if (!rows[0]) return res.status(404).json({ error: 'Draft not found' });
    if (rows[0].job_id) jobs.cancelJob(rows[0].job_id);
    await db().query(
      `UPDATE ${s}.timetable_drafts SET status='draft', job_id=NULL, updated_at=NOW() WHERE id=$1`,
      [draftId]
    );
    await db().query(`DELETE FROM ${s}.timetable_draft_activities WHERE draft_id=$1`, [draftId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Get draft activities (for preview) ───────────────────────────────────────

router.get('/drafts/:id/activities', requireRole('manager', 'deputy_manager', 'headteacher', 'deputy_headteacher'), async (req, res) => {
  const s = schema();
  try {
    const { rows } = await db().query(
      `SELECT * FROM ${s}.timetable_draft_activities
       WHERE draft_id=$1 ORDER BY week_pattern, day_of_week, period_num`,
      [req.params.id]
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Accept: this draft becomes the school's timetable ─────────────────────────
// 30 Dec 2026: pupils, parents and class pages now get it too (they read timetable_slots, which this never wrote), and the old one can be put back.

const inOneGo = (work) => async (req, res) => {
  const client = await db().connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`SELECT * FROM ${schema()}.timetable_drafts WHERE id=$1 FOR UPDATE`, [req.params.id]);
    if (!rows[0]) throw Object.assign(new Error('Draft not found'), { status: 404 });
    const answer = await work(client, rows[0], req);
    await client.query('COMMIT');
    res.json({ ok: true, ...answer });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(e.status || 500).json({ error: e.message });
  } finally {
    client.release();
  }
};

router.post('/drafts/:id/accept', requireRole('manager', 'deputy_manager', 'headteacher', 'deputy_headteacher'), inOneGo(async (client, draft, req) => {
  if (!['generated', 'infeasible'].includes(draft.status)) throw Object.assign(new Error('This draft has no finished timetable to accept.'), { status: 409 });
  if (draft.status === 'infeasible' && !(req.body || {}).partial) throw Object.assign(new Error('Some lessons are not placed yet.'), { status: 409 });
  const done = await accept(client, schema(), draft);
  await client.query(`UPDATE ${schema()}.timetable_drafts SET status='replaced', undo=NULL WHERE status='accepted' AND id<>$1`, [draft.id]);
  return done;
}));

router.post('/drafts/:id/put-back', requireRole('manager', 'deputy_manager', 'headteacher', 'deputy_headteacher'), inOneGo(async (client, draft) => {
  if (draft.status !== 'accepted') throw Object.assign(new Error('This is not the timetable in use.'), { status: 409 });
  return putBack(client, schema(), draft);
}));

// ── Reject / reset draft result ───────────────────────────────────────────────

router.post('/drafts/:id/reject', requireRole('manager', 'deputy_manager', 'headteacher', 'deputy_headteacher'), async (req, res) => {
  const s = schema();
  try {
    await db().query(`DELETE FROM ${s}.timetable_draft_activities WHERE draft_id=$1`, [req.params.id]);
    await db().query(
      `UPDATE ${s}.timetable_drafts SET status='draft', result=NULL, job_id=NULL, updated_at=NOW() WHERE id=$1`,
      [req.params.id]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
