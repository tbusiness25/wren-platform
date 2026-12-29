'use strict';
const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { verifyUpload } = require('../lib/upload-guard');
const W = require('../lib/supervision-writeup');

const WHISPER_URL = process.env.WHISPER_URL || 'http://wren-whisper:9876';
const DATA_ROOT = fs.existsSync('/app/data') ? '/app/data' : '/app/data/ladn';
const AUDIO_BASE = path.join(DATA_ROOT, 'supervision-audio');
const SILENT_PEAK = 0.02;            // client-measured loudest level below this → don't transcribe (stops whisper inventing words)
const RETENTION_KEY = 'supervision_audio_retention_days';
const RETENTION_ALLOWED = [0, 7, 30];
const MGR = ['manager', 'deputy_manager', 'admin'];

router.use(authenticate);
router.use((req, res, next) => (hasRole(req.user, MGR) ? next() : res.status(403).json({ error: 'Supervisions are for managers and deputies.' })));

const dirFor = id => path.join(AUDIO_BASE, `recorder-${Number(id)}`);
const q = (sql, p) => getPool().query(sql, p);

async function retentionDays() {
  const { rows } = await q('SELECT value FROM settings WHERE key=$1', [RETENTION_KEY]);
  const n = parseInt(rows[0] && rows[0].value, 10);
  return RETENTION_ALLOWED.includes(n) ? n : 0;
}

async function mySession(req, res) {
  const { rows } = await q(`SELECT r.*, st.first_name AS staff_first, st.last_name AS staff_last,
       sp.first_name AS sup_first, sp.last_name AS sup_last
     FROM supervision_recordings r JOIN staff st ON st.id=r.staff_id JOIN staff sp ON sp.id=r.supervisor_id WHERE r.id=$1`, [req.params.id]);
  if (!rows.length) { res.status(404).json({ error: 'Recording not found' }); return null; }
  return rows[0];
}

// ── settings ────────────────────────────────────────────────────────────────────
router.get('/settings', async (req, res) => {
  try { res.json({ retention_days: await retentionDays(), allowed: RETENTION_ALLOWED }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/settings', async (req, res) => {
  const n = parseInt(req.body && req.body.retention_days, 10);
  if (!RETENTION_ALLOWED.includes(n)) return res.status(400).json({ error: 'retention_days must be 0, 7 or 30' });
  try {
    await q(`INSERT INTO settings(key,value,updated_by,updated_at) VALUES ($1,$2,$3,NOW())
             ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=NOW()`,
      [RETENTION_KEY, String(n), req.user.id]);
    res.json({ ok: true, retention_days: n });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── start ───────────────────────────────────────────────────────────────────────
router.post('/sessions', async (req, res) => {
  const staffId = parseInt(req.body && req.body.staff_id, 10);
  if (!staffId) return res.status(400).json({ error: 'Pick the member of staff being supervised' });
  if (req.body.consent !== true) return res.status(400).json({ error: 'Tick the box to confirm you have told them it is being recorded' });
  try {
    const { rows: st } = await q('SELECT id, first_name, last_name FROM staff WHERE id=$1 AND is_active=true', [staffId]);
    if (!st.length) return res.status(404).json({ error: 'Staff member not found' });
    const days = await retentionDays();
    const { rows } = await q(`INSERT INTO supervision_recordings(staff_id, supervisor_id, consent_at, retention_days)
      VALUES ($1,$2,NOW(),$3) RETURNING id`, [staffId, req.user.id, days]);
    fs.mkdirSync(dirFor(rows[0].id), { recursive: true });
    const { rows: cand } = await q(`SELECT id, scheduled_date, type FROM supervisions
      WHERE staff_id=$1 AND status='scheduled' ORDER BY ABS(scheduled_date - CURRENT_DATE) LIMIT 5`, [staffId]);
    res.status(201).json({ id: rows[0].id, staff_first: st[0].first_name, retention_days: days, scheduled: cand });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── chunks ──────────────────────────────────────────────────────────────────────
const chunkUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => { const d = dirFor(req.params.id); fs.mkdirSync(d, { recursive: true }); cb(null, d); },
    filename: (req, file, cb) => {
      const m = String(file.mimetype || '');
      const ext = m.includes('mp4') ? 'm4a' : m.includes('ogg') ? 'ogg' : m.includes('wav') ? 'wav' : 'webm';
      cb(null, `chunk-${String(parseInt(req.body.index, 10) || 0).padStart(4, '0')}-${Date.now()}.${ext}`);
    },
  }),
  limits: { fileSize: 12 * 1024 * 1024 },   // a 45 s opus chunk is ~300 KB; every portal's nginx limit is >= 1 MB
});

router.post('/sessions/:id/chunk', async (req, res, next) => {
  try {
    const { rows } = await q('SELECT status FROM supervision_recordings WHERE id=$1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Recording not found' });
    if (!['recording', 'transcribing', 'failed'].includes(rows[0].status)) return res.status(409).json({ error: 'This recording is already finished' });
    next();
  } catch (e) { res.status(500).json({ error: e.message }); }
}, chunkUpload.single('chunk'), verifyUpload('audio'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No audio in this chunk' });
  const idx = parseInt(req.body.index, 10);
  if (!(idx >= 0)) return res.status(400).json({ error: 'index required' });
  const seconds = Math.max(0, Math.min(3600, parseFloat(req.body.seconds) || 0));
  const peak = req.body.peak !== undefined ? Math.max(0, Math.min(1, parseFloat(req.body.peak) || 0)) : null;
  const silent = peak !== null && peak < SILENT_PEAK;
  try {
    // idempotent: a retried chunk replaces an earlier copy of the same index
    const { rows: old } = await q('SELECT file_name FROM supervision_recording_chunks WHERE recording_id=$1 AND idx=$2', [req.params.id, idx]);
    if (old[0] && old[0].file_name && old[0].file_name !== req.file.filename) fs.rm(path.join(dirFor(req.params.id), old[0].file_name), () => {});
    await q(`INSERT INTO supervision_recording_chunks(recording_id, idx, seconds, peak, file_name, status)
      VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (recording_id, idx) DO UPDATE SET seconds=EXCLUDED.seconds, peak=EXCLUDED.peak,
        file_name=EXCLUDED.file_name, status=EXCLUDED.status, text=NULL, error=NULL, attempts=0`,
      [req.params.id, idx, seconds, peak, req.file.filename, silent ? 'silent' : 'queued']);
    await q('UPDATE supervision_recordings SET updated_at=NOW() WHERE id=$1', [req.params.id]);
    res.json({ ok: true, index: idx, silent });
    if (!silent) kick();
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ── local transcription queue (one at a time: whisper is CPU-bound) ─────────────────
let _busy = false, _again = false;
function kick() { if (_busy) { _again = true; return; } _busy = true; pump().catch(e => console.error('[sup-recorder] pump', e.message)).finally(() => { _busy = false; if (_again) { _again = false; kick(); } }); }

async function transcribeFile(file) {
  const buf = fs.readFileSync(file);
  const fd = new FormData();
  fd.append('file', new Blob([buf]), path.basename(file));
  const r = await fetch(`${WHISPER_URL}/transcribe`, { method: 'POST', body: fd, signal: AbortSignal.timeout(180000) });
  if (!r.ok) throw new Error(`whisper HTTP ${r.status}`);
  const j = await r.json();
  return String(j.text || '').trim();
}

async function pump() {
  for (;;) {
    const { rows } = await q(`UPDATE supervision_recording_chunks c SET status='working', attempts=attempts+1
      WHERE (recording_id, idx) = (SELECT recording_id, idx FROM supervision_recording_chunks WHERE status='queued' AND attempts<3
                                   ORDER BY recording_id, idx LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING recording_id, idx, file_name`);
    if (!rows.length) break;
    const c = rows[0];
    try {
      let text = await transcribeFile(path.join(dirFor(c.recording_id), c.file_name));
      if (W.isHallucination(text)) text = '';
      await q(`UPDATE supervision_recording_chunks SET status='done', text=$3 WHERE recording_id=$1 AND idx=$2`, [c.recording_id, c.idx, text]);
    } catch (e) {
      console.error('[sup-recorder] chunk', c.recording_id, c.idx, e.message);
      await q(`UPDATE supervision_recording_chunks SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE 'queued' END, error=$3 WHERE recording_id=$1 AND idx=$2`, [c.recording_id, c.idx, e.message]);
    }
    await maybeWrite(c.recording_id);
  }
}

/** When the supervisor has pressed Stop AND every chunk is settled, build lines and run the write-up. */
async function maybeWrite(id) {
  const { rows: [r] } = await q('SELECT status, total_chunks FROM supervision_recordings WHERE id=$1', [id]);
  if (!r || r.status !== 'transcribing') return;
  const { rows: ch } = await q('SELECT idx, status FROM supervision_recording_chunks WHERE recording_id=$1', [id]);
  if (r.total_chunks == null || ch.length < r.total_chunks) return;          // a chunk is still on its way
  if (ch.some(c => c.status === 'queued' || c.status === 'working')) return;
  await runWriteup(id, { rebuildLines: true });
}

/** Build lines (optionally) and run the local model. Exported so a script can drive it. */
async function runWriteup(id, { rebuildLines = false } = {}) {
  const { rows: [r] } = await q(`SELECT r.*, st.first_name AS staff_first, sp.first_name AS sup_first
    FROM supervision_recordings r JOIN staff st ON st.id=r.staff_id JOIN staff sp ON sp.id=r.supervisor_id WHERE r.id=$1`, [id]);
  if (!r) return;
  await q(`UPDATE supervision_recordings SET status='writing', error=NULL, updated_at=NOW() WHERE id=$1`, [id]);
  try {
    let lines = r.lines || [];
    if (rebuildLines || !lines.length) {
      const { rows: ch } = await q(`SELECT idx, text, status FROM supervision_recording_chunks WHERE recording_id=$1 ORDER BY idx`, [id]);
      lines = W.toLines(ch.filter(c => c.status === 'done' && c.text).map(c => ({ idx: c.idx, text: c.text })));
    }
    const ctx = { staffFirst: r.staff_first, supervisorFirst: r.sup_first };
    const out = await W.writeUp(lines, ctx);
    lines = W.applySpeakers(lines, out.speakers);
    await q(`UPDATE supervision_recordings SET lines=$2, writeup=$3, status='ready', error=NULL, updated_at=NOW() WHERE id=$1`,
      [id, JSON.stringify(lines), JSON.stringify(out.writeup)]);
  } catch (e) {
    console.error('[sup-recorder] writeup', id, e.message);
    const { rows: [cur] } = await q('SELECT lines FROM supervision_recordings WHERE id=$1', [id]);
    let lines = (cur && cur.lines && cur.lines.length) ? cur.lines : null;
    if (!lines) {
      const { rows: ch } = await q(`SELECT idx, text FROM supervision_recording_chunks WHERE recording_id=$1 AND status='done' AND text<>'' ORDER BY idx`, [id]);
      lines = W.applySpeakers(W.toLines(ch), []);
    }
    await q(`UPDATE supervision_recordings SET lines=$2, status='failed', error=$3, updated_at=NOW() WHERE id=$1`, [id, JSON.stringify(lines), e.message]);
  }
}

router.post('/sessions/:id/finish', async (req, res) => {
  try {
    const r = await mySession(req, res); if (!r) return;
    if (!['recording', 'failed', 'transcribing'].includes(r.status)) return res.json({ ok: true, status: r.status });
    const total = parseInt(req.body && req.body.total_chunks, 10);
    if (!(total >= 0)) return res.status(400).json({ error: 'total_chunks required' });
    const dur = Math.max(0, Math.min(86400, parseInt(req.body.duration_seconds, 10) || 0));
    await q(`UPDATE supervision_recordings SET status='transcribing', total_chunks=$2, duration_seconds=$3, updated_at=NOW() WHERE id=$1`, [req.params.id, total, dur]);
    res.json({ ok: true, status: 'transcribing' });
    kick();
    setTimeout(() => maybeWrite(Number(req.params.id)).catch(() => {}), 500);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ── poll ────────────────────────────────────────────────────────────────────────
router.get('/sessions/:id', async (req, res) => {
  try {
    const r = await mySession(req, res); if (!r) return;
    const { rows: ch } = await q(`SELECT status, COUNT(*)::int n FROM supervision_recording_chunks WHERE recording_id=$1 GROUP BY 1`, [req.params.id]);
    const counts = Object.fromEntries(ch.map(c => [c.status, c.n]));
    res.json({
      id: r.id, status: r.status, error: r.error, staff_id: r.staff_id, staff_first: r.staff_first, staff_name: `${r.staff_first} ${r.staff_last}`,
      supervisor_name: `${r.sup_first} ${r.sup_last}`, supervisor_first: r.sup_first,
      duration_seconds: r.duration_seconds, total_chunks: r.total_chunks, chunk_counts: counts,
      lines: r.lines, writeup: r.writeup, supervision_id: r.supervision_id, retention_days: r.retention_days,
      audio_deleted_at: r.audio_deleted_at,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── edit the draft (speaker swaps, text fixes, write-up edits) — saved as the supervisor works ──
router.put('/sessions/:id/draft', async (req, res) => {
  try {
    const r = await mySession(req, res); if (!r) return;
    if (r.status === 'saved') return res.status(409).json({ error: 'Already saved' });
    const sets = [], vals = [req.params.id];
    if (Array.isArray(req.body.lines)) {
      const clean = req.body.lines.slice(0, 5000).map((l, i) => ({
        i, chunk: Number(l.chunk) || 0, text: String(l.text || '').slice(0, 4000), speaker: l.speaker === 'staff' ? 'staff' : 'supervisor' }));
      vals.push(JSON.stringify(clean)); sets.push(`lines=$${vals.length}`);
    }
    if (req.body.writeup && typeof req.body.writeup === 'object') {
      const n = W.normalise({ ...req.body.writeup, speakers: [] }, []); // same coercion the model output gets
      vals.push(JSON.stringify(n.writeup)); sets.push(`writeup=$${vals.length}`);
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to save' });
    await q(`UPDATE supervision_recordings SET ${sets.join(',')}, updated_at=NOW() WHERE id=$1`, vals);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/sessions/:id/rewrite', async (req, res) => {
  try {
    const r = await mySession(req, res); if (!r) return;
    if (r.status === 'saved') return res.status(409).json({ error: 'Already saved' });
    res.json({ ok: true, status: 'writing' });
    const hasLines = Array.isArray(r.lines) && r.lines.length;
    runWriteup(r.id, { rebuildLines: !hasLines }).catch(() => {});
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ── SAVE — the only thing that writes the supervision record ──────────────────────
const AREAS = { going_well: 'Going well', concerns: 'Concerns', training_needs: 'Training / CPD' };

router.post('/sessions/:id/save', async (req, res) => {
  const db = await getPool().connect();
  try {
    const r = await mySession(req, res); if (!r) { db.release(); return; }
    if (r.status === 'saved') { db.release(); return res.status(409).json({ error: 'Already saved', supervision_id: r.supervision_id }); }
    if (!['ready', 'failed'].includes(r.status)) { db.release(); return res.status(409).json({ error: 'Still being written up' }); }
    const body = req.body || {};
    const wu = W.normalise({ ...(body.writeup || r.writeup || {}), speakers: [] }, []).writeup;
    const lines = Array.isArray(body.lines) ? body.lines : (r.lines || []);
    const staffName = r.staff_first, supName = 'Supervisor';
    const transcript = W.labelledTranscript(lines.map(l => ({ text: String(l.text || ''), speaker: l.speaker })), supName, staffName);
    const today = new Date().toISOString().slice(0, 10);
    const next = wu.next_supervision_date;

    const notes = [
      wu.summary && `Summary\n${wu.summary}`,
      (wu.wellbeing.text || wu.wellbeing.reason) && `Wellbeing (${wu.wellbeing.rag})\n${[wu.wellbeing.text, wu.wellbeing.reason].filter(Boolean).join(' — ')}`,
      wu.going_well.length && `Going well\n- ${wu.going_well.join('\n- ')}`,
      wu.concerns.length && `Concerns / issues\n- ${wu.concerns.join('\n- ')}`,
      wu.training_needs.length && `Training / CPD needs\n- ${wu.training_needs.join('\n- ')}`,
      `Safeguarding check: ${wu.safeguarding.asked ? 'asked' : 'NOT recorded as asked'}${wu.safeguarding.flag ? ' — CONCERN FLAGGED' : ''}\n${wu.safeguarding.answer}`,
    ].filter(Boolean).join('\n\n');
    const aiSummary = {
      summary: wu.summary, wellbeing: [wu.wellbeing.text, wu.wellbeing.reason].filter(Boolean).join(' — '),
      going_well: wu.going_well, concerns: wu.concerns, training_needs: wu.training_needs,
      safeguarding: `${wu.safeguarding.asked ? 'Asked' : 'Not recorded as asked'}: ${wu.safeguarding.answer}`,
      actions: wu.actions.map(a => `${a.who === 'staff' ? staffName : 'Supervisor'}: ${a.text}${a.due ? ' (by ' + a.due + ')' : ''}`),
      next_supervision: next || 'not set',
    };
    const staffActions = wu.actions.filter(a => a.who === 'staff');
    const mgrActions = wu.actions.filter(a => a.who !== 'staff');

    await db.query('BEGIN');
    let svId = parseInt(body.supervision_id, 10) || null;
    if (svId) {
      const { rows: chk } = await db.query('SELECT id FROM supervisions WHERE id=$1 AND staff_id=$2', [svId, r.staff_id]);
      if (!chk.length) { await db.query('ROLLBACK'); db.release(); return res.status(400).json({ error: 'That supervision is not for this member of staff' }); }
    } else {
      const ins = await db.query(`INSERT INTO supervisions(staff_id, scheduled_date, supervisor_id, status, type, mode, created_at, updated_at)
        VALUES ($1,$2,$3,'draft','monthly_1to1','voice',NOW(),NOW()) RETURNING id`, [r.staff_id, today, r.supervisor_id]);
      svId = ins.rows[0].id;
    }
    await db.query(`UPDATE supervisions SET
        supervisor_id=$2, status='completed', mode='voice', conducted_date=$3, finalized_at=NOW(),
        transcript=$4, discussion_notes=$5, ai_summary=$6, ai_summary_generated_at=NOW(),
        wellbeing_rag=$7, wellbeing_rag_reason=$8, next_supervision_date=COALESCE($9::date, next_supervision_date),
        agreed_targets=$10, manager_actions=$11, action_items=$12, duration_seconds=$13,
        notes_json=$14, updated_at=NOW()
      WHERE id=$1`,
      [svId, r.supervisor_id, today, transcript, notes, JSON.stringify(aiSummary),
        wu.wellbeing.rag, [wu.wellbeing.text, wu.wellbeing.reason].filter(Boolean).join(' — ') || null, next,
        JSON.stringify(staffActions.map(a => ({ text: a.text, area: 'Agreed in supervision', due_date: a.due }))),
        JSON.stringify(mgrActions.map(a => ({ text: a.text, due_date: a.due }))),
        JSON.stringify(wu.actions.map(a => ({ item: a.text, owner: a.who === 'staff' ? staffName : 'Supervisor', due_date: a.due }))),
        r.duration_seconds, JSON.stringify({ ...wu, safeguarding_flag: wu.safeguarding.flag, recorded_by_recorder: r.id })]);

    // actions → supervision_targets (a re-save replaces this recording's earlier rows, never anyone else's)
    await db.query(`DELETE FROM supervision_targets WHERE supervision_id=$1 AND area LIKE 'Recorder:%'`, [svId]);
    for (const a of wu.actions) {
      await db.query(`INSERT INTO supervision_targets(staff_id, supervision_id, target_text, area, due_date) VALUES ($1,$2,$3,$4,$5)`,
        [r.staff_id, svId, (a.who === 'staff' ? '' : 'Supervisor: ') + a.text, 'Recorder: ' + (a.who === 'staff' ? 'action for ' + staffName : 'supervisor action'), a.due]);
    }
    // the All-Staff matrix reads supervision_structured by key
    const structured = [
      ['wellbeing', 'wellbeing', [wu.wellbeing.text, wu.wellbeing.reason].filter(Boolean).join(' — ') || 'Not covered', wu.wellbeing.rag, false, 1],
      ['safeguarding', 'safeguarding', `${wu.safeguarding.asked ? 'Asked. ' : 'Not recorded as asked. '}${wu.safeguarding.answer}`, null, wu.safeguarding.flag, 2],
      ['cpd_review', 'development', wu.training_needs.join('; ') || 'Not covered', null, false, 3],
      ['targets_new', 'targets', wu.actions.map(a => a.text).join('; ') || 'None agreed', null, false, 4],
    ];
    for (const [k, cat, txt, rag, flag, ord] of structured) {
      await db.query(`INSERT INTO supervision_structured(supervision_id, staff_id, question_key, category, summary_text, rag, flag, ordinal)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (supervision_id, question_key) DO UPDATE SET
          summary_text=EXCLUDED.summary_text, rag=EXCLUDED.rag, flag=EXCLUDED.flag, category=EXCLUDED.category, ordinal=EXCLUDED.ordinal`,
        [svId, r.staff_id, k, cat, txt, rag, flag, ord]);
    }
    await db.query(`UPDATE supervision_recordings SET status='saved', supervision_id=$2, saved_at=NOW(), lines=$3, writeup=$4, updated_at=NOW() WHERE id=$1`,
      [r.id, svId, JSON.stringify(lines), JSON.stringify(wu)]);
    await db.query('COMMIT');
    db.release();
    // retention: 0 days → delete the audio now; 7/30 → the sweeper deletes it later
    if (r.retention_days === 0) deleteAudio(r.id).catch(() => {});
    res.json({ ok: true, supervision_id: svId, audio_deleted: r.retention_days === 0, retention_days: r.retention_days });
  } catch (e) {
    try { await db.query('ROLLBACK'); } catch { /* already out */ }
    db.release();
    console.error('[sup-recorder] save', e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

router.delete('/sessions/:id', async (req, res) => {
  try {
    const r = await mySession(req, res); if (!r) return;
    if (r.status === 'saved') return res.status(409).json({ error: 'Saved recordings cannot be discarded here' });
    await q(`UPDATE supervision_recordings SET status='discarded', lines='[]'::jsonb, writeup=NULL, updated_at=NOW() WHERE id=$1`, [r.id]);
    await deleteAudio(r.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── audio deletion + retention sweep ───────────────────────────────────────────────
async function deleteAudio(id) {
  fs.rmSync(dirFor(id), { recursive: true, force: true });
  await q(`UPDATE supervision_recording_chunks SET file_name=NULL WHERE recording_id=$1`, [id]);
  await q(`UPDATE supervision_recordings SET audio_deleted_at=NOW() WHERE id=$1 AND audio_deleted_at IS NULL`, [id]);
}

async function sweep() {
  try {
    const due = await q(`SELECT id FROM supervision_recordings WHERE audio_deleted_at IS NULL AND (
        (status='saved' AND saved_at + (retention_days || ' days')::interval <= NOW())
        OR (status IN ('discarded','failed','ready','recording','transcribing','writing') AND updated_at < NOW() - INTERVAL '7 days'))`);
    for (const r of due.rows) await deleteAudio(r.id);
    if (due.rows.length) console.log(`[sup-recorder] retention sweep deleted audio for ${due.rows.length} recording(s)`);
  } catch (e) { console.error('[sup-recorder] sweep', e.message); }
}
if (!process.env.SUP_RECORDER_NO_TIMERS) {
  setTimeout(sweep, 60 * 1000).unref();
  setInterval(sweep, 6 * 60 * 60 * 1000).unref();
  // after a restart, pick up any chunk that was mid-transcription
  setTimeout(() => { q(`UPDATE supervision_recording_chunks SET status='queued' WHERE status='working'`).then(kick).catch(() => {}); }, 5000).unref();
}

module.exports = router;
module.exports.runWriteup = runWriteup;
module.exports.sweep = sweep;
