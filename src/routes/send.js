'use strict';
/**
 * b722 (9 Dec 2026) — Roost → Send. Mounted at /api/send. Rules in src/lib/send-module.js.
 *
 *   GET   /options                 what the page needs to draw: forms, channels, places, rooms, roles, tags, presets
 *   POST  /extract                 multipart `document` (.docx .pdf .txt .md) → its words (nothing is stored)
 *   POST  /draft                   { form, source, instructions, audience } → starts a draft on the local model, returns { job }
 *   GET   /draft/:job              the draft when it is ready
 *   POST  /audience                { audience } → counts and ids (never an address or a name)
 *   GET   /                        the list: drafts, held, waiting, recently sent
 *   POST  /                        create a draft
 *   GET   /:id                     one item, with its files, filings and what it is waiting for
 *   PUT   /:id                     change it
 *   POST  /:id/files               multipart `document`, field kind = source | attachment
 *   DELETE /:id/files/:fileId
 *   GET   /:id/files/:fileId       download
 *   GET   /:id/letter.pdf          the words as a printed letter
 *   POST  /:id/submit              { wait_for_id? } → on to the review queue, or held until the first has been read
 *   POST  /:id/take-back           back to a draft
 *   POST  /:id/not-sending         { reason }
 *
 * WHO: Roost only, manager, deputy or admin, never through "view as".
 * NOTHING HERE SENDS. Sending happens only when a person approves the item in Roost → To review.
 * Needs migrations/2026-12-09-b722-send-module.sql; without it every route answers 503 not_ready.
 */
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const M = require('../lib/send-module');
const A = require('../lib/send-audience');
const X = require('../lib/send-extract');
const D = require('../lib/send-draft');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: X.MAX_BYTES, files: 1 } });
const one = (req, res, next) => upload.single('document')(req, res, (e) => {
  if (e) return res.status(e.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: 'refused', message: e.code === 'LIMIT_FILE_SIZE' ? 'That file is over 10 MB.' : 'That file could not be read.' });
  next();
});
function onRoost(req, res, next) {
  if ((req._portal || null) !== 'admin' || !req.user || req.user.aud !== 'admin') return res.status(404).json({ error: 'not_on_this_portal', message: 'Send is on Roost only.' });
  if (req.user.vas || req.viewAs) return res.status(403).json({ error: 'forbidden', message: 'Not available while viewing as someone else.' });
  if (!hasRole(req.user, ['manager', 'deputy_manager', 'admin'])) return res.status(403).json({ error: 'forbidden', message: 'Send is for managers.' });
  res.setHeader('Cache-Control', 'no-store');
  next();
}
const guard = [authenticate, onRoost];
const fail = (req, res, e) => {
  if (e.code === '42P01' || e.code === '42703') return res.status(503).json({ error: 'not_ready', message: 'Send has not been set up on this system yet.' });
  if (!e.status) console.error('[send]', req.method, req.path, e.message);
  res.status(e.status || 500).json(Object.assign({ error: e.status ? 'refused' : 'server', message: e.status ? e.message : 'Something went wrong. Nothing was sent.' }, e.extra && e.extra.problems ? { problems: e.extra.problems } : {}));
};
const wrap = (fn) => (req, res) => fn(req, res, getPool()).catch((e) => fail(req, res, e));
const audit = (req, id, what) => recordAudit({ req, action: 'update', entity_type: 'send_item', entity_id: Number(id) || null, meta: { what } }).catch(() => {});
router.param('id', (req, res, next, v) => (/^\d{1,12}$/.test(String(v)) ? next() : res.status(404).json({ error: 'not_found' })));

const PRESETS = Object.freeze([
  { key: 'tell-staff', label: 'Tell the staff', form: 'notice', channels: ['staff_notice'], audience: { staff: { on: true } } },
  { key: 'tell-parents', label: 'Tell the parents', form: 'letter', channels: ['parents_app', 'email'], audience: { parents: { on: true } } },
  { key: 'reminder', label: 'Reminder', form: 'reminder', channels: ['parents_app'], audience: { parents: { on: true } } },
  { key: 'notice', label: 'Notice or announcement', form: 'notice', channels: ['parents_app', 'email'], audience: { parents: { on: true } } },
  { key: 'policy', label: 'New or changed policy', form: 'policy-summary', channels: ['staff_notice'], audience: { staff: { on: true } }, file_to: [{ place: 'policies' }] },
  { key: 'event-invite', label: 'Event invite', form: 'event-invite', channels: ['parents_app', 'email'], audience: { parents: { on: true } } },
  { key: 'newsletter', label: 'Newsletter piece', form: 'newsletter', channels: ['newsletter'], audience: {} },
  { key: 'weekly-summary', label: 'Weekly summary', form: 'weekly-summary', channels: ['newsletter'], audience: {} },
  { key: 'waiting-list', label: 'Waiting list update', form: 'short-message', channels: ['email'], audience: { waiting_list: { on: true } } },
  { key: 'safeguarding-letter', label: 'Safeguarding letter', form: 'safeguarding-letter', channels: ['letter_pdf'], audience: {} },
]);

router.get('/options', guard, wrap(async (req, res, db) => {
  const who = await A.options(db);
  let conditions = [];
  try { conditions = (await db.query('SELECT key, name FROM infection_conditions WHERE active = true ORDER BY common_rank NULLS LAST, name')).rows; } catch (_) { conditions = []; }
  const folders = (await db.query('SELECT key, label FROM paperwork_categories ORDER BY sort_order, key').catch(() => ({ rows: [] }))).rows;
  res.json({
    forms: Object.entries(D.FORMS).filter(([k]) => !['observation', 'parent-report', 'report', 'social'].includes(k)).map(([key, f]) => ({ key, label: f.label, caution: !!f.caution })),
    channels: M.CHANNELS, places: M.PLACES, presets: PRESETS, who, conditions, folders,
    file_types: Object.keys(X.KINDS), max_file_mb: X.MAX_BYTES / 1048576,
  });
}));

router.post('/extract', guard, one, wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'refused', message: 'Choose a file.' });
  const out = await X.extract(req.file.buffer, req.file.originalname);
  res.json({ text: out.text, words: out.words, kind: out.kind, name: String(req.file.originalname || '').slice(0, 120) });
}));

// Drafting can take a minute on a long document, so it runs as a job the page asks after.
const jobs = new Map();
const tidyJobs = () => { const old = Date.now() - 15 * 60000; for (const [k, j] of jobs) if (j.at < old) jobs.delete(k); };
router.post('/draft', guard, wrap(async (req, res) => {
  const b = req.body || {};
  const source = String(b.source || '').slice(0, 400000);
  const form = D.FORMS[b.form] ? b.form : 'notice';
  if (!source.trim() && !String(b.instructions || '').trim()) return res.status(400).json({ error: 'refused', message: 'Type, paste or drop in something to work from first.' });
  tidyJobs();
  if ([...jobs.values()].filter((j) => j.state === 'working').length >= 3) return res.status(429).json({ error: 'refused', message: 'Three drafts are already being written. Try again in a minute.' });
  const id = crypto.randomBytes(12).toString('hex');
  const job = { state: 'working', at: Date.now(), by: req.user.id };
  jobs.set(id, job);
  D.draft({ form, source, instructions: String(b.instructions || ''), audience: ['staff', 'families', 'mixed'].includes(b.audience) ? b.audience : 'mixed', keepVoice: !!b.keep_voice })
    .then((out) => Object.assign(job, { state: 'done', text: out.text, cut: out.cut, form: out.form }))
    .catch((e) => { console.error('[send/draft]', e.detail || e.message); Object.assign(job, { state: 'failed', message: e.status ? e.message : 'The draft could not be written. Try again.' }); });
  res.status(202).json({ job: id });
}));
router.get('/draft/:job', guard, wrap(async (req, res) => {
  const j = jobs.get(String(req.params.job));
  if (!j || j.by !== req.user.id) return res.status(404).json({ error: 'not_found', message: 'That draft is no longer here. Ask for it again.' });
  res.json({ state: j.state, text: j.text, cut: j.cut, form: j.form, message: j.message, seconds: Math.round((Date.now() - j.at) / 1000) });
}));

router.post('/audience', guard, wrap(async (req, res, db) => {
  res.json(A.strip(await A.resolve(db, (req.body || {}).audience)));
}));

router.get('/', guard, wrap(async (req, res, db) => res.json({ items: await M.list(db) })));
router.post('/', guard, wrap(async (req, res, db) => {
  const it = await M.save(db, req.user, null, Object.assign({}, req.body, { made_by: req.user.name || req.user.first_name || null }));
  audit(req, it.id, 'create'); res.status(201).json(it);
}));
router.get('/:id', guard, wrap(async (req, res, db) => {
  const it = await M.get(db, req.params.id);
  it.audience_now = A.strip(await A.resolve(db, it.audience));
  it.problems = await M.problems(db, it, it.audience_now);
  res.json(it);
}));
router.put('/:id', guard, wrap(async (req, res, db) => { const it = await M.save(db, req.user, req.params.id, req.body || {}); audit(req, it.id, 'edit'); res.json(it); }));

router.post('/:id/files', guard, one, wrap(async (req, res, db) => {
  if (!req.file) return res.status(400).json({ error: 'refused', message: 'Choose a file.' });
  const kind = (req.body && req.body.kind) === 'source' ? 'source' : 'attachment';
  if (kind === 'attachment' && !/\.(pdf|docx|png|jpe?g|txt|md)$/i.test(req.file.originalname || '')) return res.status(415).json({ error: 'refused', message: 'Attach a PDF, a Word document, a picture or a text file.' });
  const f = await M.addFile(db, req.params.id, { kind, name: req.file.originalname, mime: req.file.mimetype, data: req.file.buffer });
  audit(req, req.params.id, 'file:' + kind); res.status(201).json(f);
}));
router.delete('/:id/files/:fileId', guard, wrap(async (req, res, db) => res.json(await M.removeFile(db, req.params.id, req.params.fileId))));
router.get('/:id/files/:fileId', guard, wrap(async (req, res, db) => {
  const f = await M.fileData(db, req.params.id, req.params.fileId);
  if (!f) return res.status(404).json({ error: 'not_found' });
  res.setHeader('Content-Type', f.mime === 'application/pdf' ? f.mime : 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `attachment; filename="${String(f.name).replace(/[^\w. -]/g, '_')}"`);
  res.end(f.data);
}));
router.get('/:id/letter.pdf', guard, wrap(async (req, res, db) => {
  const pdf = await M.letterPdf(db, req.params.id);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="letter-${req.params.id}.pdf"`);
  res.end(pdf);
}));

router.post('/:id/submit', guard, wrap(async (req, res, db) => { const it = await M.submit(db, req.user, req.params.id, req.body || {}); audit(req, it.id, 'submit:' + it.status); res.json(it); }));
router.post('/:id/take-back', guard, wrap(async (req, res, db) => { const it = await M.takeBack(db, req.params.id); audit(req, it.id, 'take-back'); res.json(it); }));
router.post('/:id/not-sending', guard, wrap(async (req, res, db) => { const it = await M.notSending(db, req.params.id, (req.body || {}).reason); audit(req, it.id, 'not-sending'); res.json(it); }));

// b755: "Check with Qwen" before Submit. The local model; stored on the item and reused by the review queue for the same words.
router.post('/:id/check', guard, wrap(async (req, res, db) => {
  const out = await require('../lib/review-queue').checkSendItem(db, req.user, req.params.id);
  audit(req, req.params.id, 'qwen-check:' + out.verdict);
  res.json(out);
}));
router.get('/:id/check', guard, wrap(async (req, res, db) => {
  const { rows: [r] } = await db.query('SELECT qwen_verdict, qwen_notes, qwen_checked_at, qwen_model, qwen_text_hash, qwen_suggested_text, title, body FROM send_items WHERE id = $1', [Number(req.params.id)]);
  if (!r) return res.status(404).json({ error: 'not_found' });
  const fresh = !!r.qwen_verdict && require('../lib/review-queue/qwen-check').textHash(r.title, r.body) === r.qwen_text_hash;
  const { rows: [m] } = await db.query(`SELECT value FROM settings WHERE key = 'review_other_staff_mode'`);
  const { rows: [q] } = await db.query(`SELECT audience FROM review_queue WHERE kind = 'send' AND ref = $1`, [String(Number(req.params.id))]).catch(() => ({ rows: [] }));
  res.json({ verdict: r.qwen_verdict, notes: r.qwen_notes || [], checked_at: r.qwen_checked_at, model: r.qwen_model, suggested_text: r.qwen_suggested_text, fresh,
    other_staff_mode: m && m.value === 'qwen_only' ? 'qwen_only' : 'qwen_then_person', staff_only: !!q && q.audience === 'staff' });
}));
// b755: settings.review_other_staff_mode = qwen_only (off by default): the author sends their own staff-only item once Qwen says ok
router.post('/:id/author-send', guard, wrap(async (req, res, db) => {
  const out = await require('../lib/review-queue').authorSend(db, req.user, req.params.id);
  audit(req, req.params.id, 'author-send');
  res.json(out);
}));

module.exports = router;
module.exports.PRESETS = PRESETS;
