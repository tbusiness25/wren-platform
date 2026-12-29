'use strict';
/**
 * b612 — "Start from a document" for the Roost newsletter builder.
 *
 *   POST /api/newsletter/import-document      multipart `file` (.docx / .pdf, <=10MB)
 *   GET  /api/newsletter/:id/event-suggestions
 *   POST /api/newsletter/:id/event-suggestions/:sid/accept   {title,event_date,start_time,location}
 *   POST /api/newsletter/:id/event-suggestions/:sid/dismiss
 *   POST /api/newsletter/:id/add-event        {title,event_date,start_time,end_time,location}
 *
 * The uploaded file is NOT stored: text is extracted in memory, mapped to the
 * newsletter's own section types by the LOCAL model (src/lib/sovereign-model.js
 * refuses any non-private host — no cloud fallback), and the buffer is dropped.
 * Mapping keeps the document's wording. Anything the model does not place — and
 * any paragraph it silently dropped — goes to an "Other" text section, so no
 * text is lost. Dates become SUGGESTIONS only; nothing touches the calendar
 * until a manager accepts one. Nothing here sends anything to anybody.
 * Newsletters carry no pictures (standing rule), so there is no image path.
 *
 * Mounted before newsletter-b263 / newsletter.js; anything unmatched falls through.
 */
const express = require('express');
const multer  = require('multer');
const router  = express.Router();
const { getPool }  = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole }  = require('../middleware/auth');
const sovereign    = require('../lib/sovereign-model');
const { SECTION_TYPES } = require('../lib/newsletter-content');

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_CHARS = 24000;
const WRITABLE = SECTION_TYPES.filter(t => t.tier === 3);
const WRITABLE_KEYS = new Set(WRITABLE.map(t => t.type));
const SINGLETONS = new Set(SECTION_TYPES.filter(t => t.singleton).map(t => t.type));

const managerOnly = (req, res, next) => {
  if (!hasRole(req.user, ['manager', 'deputy_manager', 'admin']))
    return res.status(403).json({ error: 'Manager only' });
  next();
};

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1 } });

let _tableReady = null;
function ensureTable() {
  if (!_tableReady) {
    _tableReady = getPool().query(`
      CREATE TABLE IF NOT EXISTS newsletter_event_suggestions (
        id            SERIAL PRIMARY KEY,
        newsletter_id INTEGER NOT NULL REFERENCES newsletters(id) ON DELETE CASCADE,
        title         TEXT NOT NULL,
        event_date    DATE,
        start_time    TEXT,
        location      TEXT,
        source_line   TEXT,
        status        TEXT NOT NULL DEFAULT 'pending',
        event_id      INTEGER,
        created_at    TIMESTAMPTZ DEFAULT now()
      )`).catch(e => { _tableReady = null; throw e; });
  }
  return _tableReady;
}

// ── text extraction ─────────────────────────────────────────────────────────
function kindOf(name, buf) {
  const ext = String(name || '').toLowerCase().split('.').pop();
  const head = buf.slice(0, 5).toString('latin1');
  if (head.startsWith('%PDF')) return 'pdf';
  if (buf[0] === 0x50 && buf[1] === 0x4b && ext === 'docx') return 'docx';
  return null;
}

async function extractText(kind, buf) {
  if (kind === 'docx') {
    const mammoth = require('mammoth');
    const r = await mammoth.extractRawText({ buffer: buf });
    return r.value || '';
  }
  const pdfParse = require('pdf-parse');
  const r = await pdfParse(buf);
  return r.text || '';
}

function cleanText(t) {
  return String(t || '').replace(/\r/g, '').replace(/ /g, ' ')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ── mapping ─────────────────────────────────────────────────────────────────
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function buildPrompt(text, todayIso) {
  const types = WRITABLE.map(t => `- ${t.type}: ${t.label}${t.singleton ? ' (at most ONE)' : ''}`).join('\n');
  return `You are sorting the text of a nursery newsletter into sections. Today is ${todayIso}.

Allowed section types:
${types}
- other: anything that fits none of the above

Rules:
- Copy the document's own wording into "text". Do NOT rewrite, summarise or add anything. Keep paragraphs separated by blank lines.
- Every part of the document must appear in exactly one section.
- Keep the document's order.
- Give each section a short "title" (the document's own heading if it has one).
- List any dated events (trips, stay-and-plays, closures, concerts, parents' evenings) under "events". "date" must be YYYY-MM-DD; if the year is missing use the next occurrence on or after today; if no day is stated leave the event out. "time" is like "09:30" or "" if unknown. "location" or "".
- "title" at top level: a short title for the whole newsletter.

Reply with ONE JSON object: {"title": "...", "sections": [{"type": "...", "title": "...", "text": "..."}], "events": [{"title": "...", "date": "YYYY-MM-DD", "time": "", "location": ""}]}

DOCUMENT:
"""
${text}
"""`;
}

function sanitiseMapping(value, sourceText) {
  const used = new Set();
  const sections = [];
  const other = [];
  for (const s of Array.isArray(value && value.sections) ? value.sections : []) {
    const text = String((s && s.text) || '').trim();
    if (!text) continue;
    let type = String((s && s.type) || '').trim();
    const title = String((s && s.title) || '').trim().slice(0, 200);
    if (!WRITABLE_KEYS.has(type) || (SINGLETONS.has(type) && used.has(type))) {
      other.push(title ? `${title}\n${text}` : text);
      continue;
    }
    used.add(type);
    sections.push({ type, title: title || (WRITABLE.find(t => t.type === type) || {}).label, text });
  }
  // Anything the model dropped: a source paragraph whose opening words appear
  // nowhere in the output goes to Other, so wording is never silently lost.
  const haystack = norm(sections.map(s => s.text).join(' ') + ' ' + other.join(' '));
  const dropped = [];
  for (const para of sourceText.split(/\n\s*\n/)) {
    const p = para.trim();
    if (norm(p).length < 12) continue;
    const probe = norm(p).slice(0, 40);
    if (!haystack.includes(probe)) dropped.push(p);
  }
  const otherAll = other.concat(dropped);
  if (otherAll.length) sections.push({ type: 'text', title: 'Other', text: otherAll.join('\n\n'), other: true });

  const events = [];
  for (const e of Array.isArray(value && value.events) ? value.events : []) {
    const title = String((e && e.title) || '').trim().slice(0, 200);
    const date = String((e && e.date) || '').trim();
    if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) continue;
    const time = /^\d{1,2}:\d{2}$/.test(String(e.time || '').trim()) ? String(e.time).trim() : '';
    events.push({ title, date, time, location: String((e && e.location) || '').trim().slice(0, 200) });
  }
  return { title: String((value && value.title) || '').trim().slice(0, 200), sections, events: events.slice(0, 20) };
}

async function mapWithModel(text) {
  const todayIso = new Date().toISOString().slice(0, 10);
  const r = await sovereign.generateJSON({
    prompt: buildPrompt(text, todayIso),
    temperature: 0,
    numPredict: 4000,
    long: true,
    timeoutMs: 180000,
  });
  if (!r.ok) throw new Error('model gave no usable answer: ' + r.error);
  return sanitiseMapping(r.value, text);
}

// ── POST /import-document ───────────────────────────────────────────────────
router.post('/import-document', authenticate, managerOnly, (req, res, next) => {
  upload.single('file')(req, res, err => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'That file is over 10MB.' });
    res.status(400).json({ error: 'Upload failed: ' + err.message });
  });
}, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a .docx or .pdf file.' });
  const kind = kindOf(req.file.originalname, req.file.buffer);
  if (!kind) return res.status(400).json({ error: 'Only .docx and .pdf files can be used.' });

  let text;
  try { text = cleanText(await extractText(kind, req.file.buffer)); }
  catch (e) { return res.status(422).json({ error: 'Could not read that file: ' + e.message }); }
  if (text.length < 20)
    return res.status(422).json({ error: 'No text found in that file (a scanned PDF has no text to read — try a .docx or a text PDF).' });
  const truncated = text.length > MAX_CHARS;
  if (truncated) text = text.slice(0, MAX_CHARS);

  let mapped, aiUnavailable = null;
  try { mapped = await mapWithModel(text); }
  catch (e) {
    aiUnavailable = e.message;
    mapped = { title: '', sections: [{ type: 'text', title: 'Other', text, other: true }], events: [] };
  }

  const db = getPool();
  try {
    await ensureTable();
    const baseName = String(req.file.originalname || '').replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').trim();
    const title = (mapped.title || baseName || 'Imported newsletter').slice(0, 200);
    const { rows: nl } = await db.query(
      `INSERT INTO newsletters (title, term, academic_year, subject, status, audience)
       VALUES ($1,'', $2, $3, 'draft', 'parents') RETURNING id`,
      [title, defaultYear(), title]);
    const id = nl[0].id;
    let order = 10;
    for (const s of mapped.sections) {
      // Text goes in as an editable draft, NOT as approved content: a person
      // reads and approves every imported section ("Looks good") before it can
      // appear in what parents see.
      await db.query(
        `INSERT INTO newsletter_sections
           (newsletter_id, section_type, title, raw_notes, ai_draft, final_content, metadata, section_order)
         VALUES ($1,$2,$3,$4,$4,'',$5::jsonb,$6)`,
        [id, s.type, s.title || '', s.text,
         JSON.stringify({ imported: true, source_file: String(req.file.originalname || '').slice(0, 120), other: !!s.other }),
         order]);
      order += 10;
    }
    for (const e of mapped.events) {
      await db.query(
        `INSERT INTO newsletter_event_suggestions (newsletter_id, title, event_date, start_time, location, source_line)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, e.title, e.date, e.time || null, e.location || null, 'found in ' + String(req.file.originalname || '').slice(0, 80)]);
    }
    res.json({
      ok: true, id, title,
      sections: mapped.sections.length,
      other: mapped.sections.filter(s => s.other).length,
      event_suggestions: mapped.events.length,
      truncated, ai_unavailable: aiUnavailable,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function defaultYear() {
  const d = new Date(); const y = d.getFullYear();
  return d.getMonth() >= 8 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
}

// ── event suggestions ───────────────────────────────────────────────────────
router.get('/:id/event-suggestions', authenticate, managerOnly, async (req, res) => {
  try {
    await ensureTable();
    const { rows } = await getPool().query(
      `SELECT id, title, to_char(event_date,'YYYY-MM-DD') AS event_date, start_time, location, source_line, status, event_id
         FROM newsletter_event_suggestions WHERE newsletter_id=$1 ORDER BY event_date, id`,
      [parseInt(req.params.id, 10) || 0]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

async function createEvent(db, who, b) {
  const title = String(b.title || '').trim();
  const date = String(b.event_date || '').trim();
  if (!title) throw Object.assign(new Error('Give the event a title.'), { status: 400 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date)))
    throw Object.assign(new Error('Give the event a date.'), { status: 400 });
  const { rows } = await db.query(
    `INSERT INTO events (title, event_date, start_time, end_time, location, audience, rsvp_required, is_published, created_by)
     VALUES ($1,$2,$3,$4,$5,'all',false,true,$6) RETURNING id`,
    [title.slice(0, 200), date, b.start_time || null, b.end_time || null, b.location || null, who || null]);
  return rows[0].id;
}
const whoId = req => (req.user && (req.user.id || req.user.staff_id)) || null;

router.post('/:id/event-suggestions/:sid/accept', authenticate, managerOnly, async (req, res) => {
  try {
    await ensureTable();
    const db = getPool();
    const nid = parseInt(req.params.id, 10), sid = parseInt(req.params.sid, 10);
    const { rows } = await db.query(
      `SELECT * FROM newsletter_event_suggestions WHERE id=$1 AND newsletter_id=$2`, [sid, nid]);
    if (!rows.length) return res.status(404).json({ error: 'Suggestion not found' });
    if (rows[0].status === 'accepted') return res.status(409).json({ error: 'Already added to the calendar.' });
    const b = req.body || {};
    const eventId = await createEvent(db, whoId(req), {
      title: b.title || rows[0].title,
      event_date: b.event_date || (rows[0].event_date && rows[0].event_date.toISOString().slice(0, 10)),
      start_time: b.start_time != null ? b.start_time : rows[0].start_time,
      location: b.location != null ? b.location : rows[0].location,
    });
    await db.query(`UPDATE newsletter_event_suggestions SET status='accepted', event_id=$2 WHERE id=$1`, [sid, eventId]);
    res.json({ ok: true, event_id: eventId });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/:id/event-suggestions/:sid/dismiss', authenticate, managerOnly, async (req, res) => {
  try {
    await ensureTable();
    await getPool().query(
      `UPDATE newsletter_event_suggestions SET status='dismissed' WHERE id=$1 AND newsletter_id=$2 AND status='pending'`,
      [parseInt(req.params.sid, 10) || 0, parseInt(req.params.id, 10) || 0]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/add-event', authenticate, managerOnly, async (req, res) => {
  try {
    const eventId = await createEvent(getPool(), whoId(req), req.body || {});
    res.json({ ok: true, event_id: eventId });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

module.exports = router;
