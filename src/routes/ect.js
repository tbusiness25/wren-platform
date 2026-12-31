'use strict';
/**
 * Early career teachers: two years of induction, who is responsible, every progress review and formal assessment, and what is late (31 Dec 2026).
 * Schools only (primary, secondary, ht). The dates and rules are in src/lib/ect.js, from the DfE's June 2026 guidance.
 *
 * Who sees what: leaders see everybody. A tutor sees and writes the reviews of the people they are tutor to, a mentor reads theirs, and the new teacher
 * reads their own record and adds their own comments. Nobody else can tell that somebody is on induction.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const { settingKind } = require('../lib/setting-kind');
const { picture } = require('../lib/ect');

router.use(authenticate);
// A parent's or a pupil's number can be the same as a colleague's: they never get as far as the lookups below
router.use((req, res, next) => (!req.user || !Number.isInteger(Number(req.user.id)) || /parent|carer|student|pupil/i.test(String(req.user.role || 'parent')) || req.user.parent_id || req.user.type === 'parent' ? res.status(403).json({ error: 'Not for this sign-in' }) : next()));
router.use(async (req, res, next) => {
  try { if (await settingKind() !== 'school') return res.status(404).json({ error: 'Not found' }); next(); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

const LEAD = ['manager', 'deputy_manager', 'admin', 'headteacher', 'deputy_headteacher'];
const leads = (req) => hasRole(req.user, LEAD);
const bad = (res, message) => res.status(400).json({ error: message });
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const words = (s, max = 4000) => String(s ?? '').trim().slice(0, max);

let made = null;
function tables() {
  if (!made) {
    made = getPool().query(`
      CREATE TABLE IF NOT EXISTS ect_inductions (
        id SERIAL PRIMARY KEY, staff_id INTEGER NOT NULL, start_date DATE NOT NULL, fte NUMERIC(4,3) NOT NULL DEFAULT 1, terms_done NUMERIC(4,2) NOT NULL DEFAULT 0,
        appropriate_body TEXT, programme TEXT, tutor_id INTEGER, mentor_id INTEGER, full_load NUMERIC(5,1), days_absent_y1 INTEGER NOT NULL DEFAULT 0, days_absent_y2 INTEGER NOT NULL DEFAULT 0,
        ready JSONB NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'active', created_by INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE UNIQUE INDEX IF NOT EXISTS ect_inductions_one_each ON ect_inductions (staff_id) WHERE status = 'active';
      CREATE TABLE IF NOT EXISTS ect_reviews (
        id SERIAL PRIMARY KEY, induction_id INTEGER NOT NULL REFERENCES ect_inductions(id), kind TEXT NOT NULL, n INTEGER NOT NULL, due_date DATE, held_on DATE, on_track BOOLEAN,
        summary TEXT, targets TEXT, comments TEXT, given_on DATE, sent_on DATE, written_by INTEGER, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (induction_id, kind, n));
      COMMENT ON TABLE ect_reviews IS '[GDPR-SENSITIVE] Progress reviews and assessments of early career teachers';`).catch((e) => { made = null; throw e; });
  }
  return made;
}
const door = (fn) => async (req, res) => {
  try { await tables(); await fn(req, res); }
  catch (e) { console.error('ect:', e.message); if (!res.headersSent) res.status(500).json({ error: 'That did not work. Please try again.' }); }
};

const COLS = `i.id, i.staff_id, to_char(i.start_date,'YYYY-MM-DD') AS start_date, i.fte::float AS fte, i.terms_done::float AS terms_done, i.appropriate_body, i.programme, i.tutor_id, i.mentor_id,
  i.full_load::float AS full_load, i.days_absent_y1, i.days_absent_y2, i.ready, i.status`;
const DAYS = `to_char(due_date,'YYYY-MM-DD') AS due_date, to_char(held_on,'YYYY-MM-DD') AS held_on, to_char(given_on,'YYYY-MM-DD') AS given_on, to_char(sent_on,'YYYY-MM-DD') AS sent_on`;
const person = (alias) => `NULLIF(trim(concat_ws(' ', ${alias}.first_name, ${alias}.last_name)), '')`;

async function load(where, args) {
  const db = getPool();
  const { rows } = await db.query(`SELECT ${COLS}, ${person('s')} AS name, ${person('t')} AS tutor, ${person('m')} AS mentor FROM ect_inductions i
    LEFT JOIN staff s ON s.id = i.staff_id LEFT JOIN staff t ON t.id = i.tutor_id LEFT JOIN staff m ON m.id = i.mentor_id WHERE ${where} ORDER BY i.status, s.last_name, s.first_name`, args);
  if (!rows.length) return [];
  const { rows: reviews } = await db.query(`SELECT induction_id, kind, n, on_track, summary, targets, comments, ${DAYS} FROM ect_reviews WHERE induction_id = ANY($1)`, [rows.map((r) => r.id)]);
  return rows.map((r) => ({ ...r, ...picture(r, reviews.filter((v) => v.induction_id === r.id)) }));
}
/** What this person may do with one record. */
const mine = (req, r) => { const me = Number(req.user.id); return { lead: leads(req), write: leads(req) || (r.tutor_id === me && r.staff_id !== me), self: r.staff_id === me, mentor: r.mentor_id === me }; };

// GET / : everybody I may see. Leaders also get the list of staff to choose from
router.get('/', door(async (req, res) => {
  const lead = leads(req), rows = await load(lead ? `i.status <> 'removed'` : `i.status <> 'removed' AND $1 IN (i.staff_id, i.tutor_id, i.mentor_id)`, lead ? [] : [Number(req.user.id)]);
  const out = { lead, inductions: rows.map((r) => ({ ...r, can: mine(req, r) })) };
  if (lead) out.staff = (await getPool().query(`SELECT id, ${person('s')} AS name FROM staff s WHERE is_active ORDER BY last_name, first_name`)).rows.filter((s) => s.name);
  res.json(out);
}));

// GET /mine : how many records have me in them, so a page can offer the link to the people who need it and nobody else
router.get('/mine', door(async (req, res) => {
  const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM ect_inductions WHERE status = 'active' AND $1 IN (staff_id, tutor_id, mentor_id)`, [Number(req.user.id)]);
  res.json({ n: rows[0].n });
}));

/** Reads and checks what was typed. Only the boxes that were sent are changed. */
async function read(body, first) {
  const b = body || {}, x = {}, staffIds = [];
  const number = (k, min, max, label, whole) => { if (b[k] === undefined) return null; if (b[k] === '' || b[k] === null) { x[k] = k === 'full_load' ? null : 0; return null; }
    const v = Number(b[k]); if (!Number.isFinite(v) || v < min || v > max || (whole && !Number.isInteger(v))) return `${label} must be between ${min} and ${max}`; x[k] = v; return null; };
  if (first || b.start_date !== undefined) { if (!isDay(b.start_date) || b.start_date < '2015-01-01' || b.start_date > '2045-01-01') return { error: 'Choose the day induction starts' }; x.start_date = b.start_date; }
  if (b.fte === '' || b.fte === null) x.fte = 1; else { const e = number('fte', 0.1, 1, 'Full time is 1, half time is 0.5. It'); if (e) return { error: e }; }
  const e = number('terms_done', 0, 5.5, 'Terms done somewhere else') || number('full_load', 1, 80, 'Lessons in a full timetable') || number('days_absent_y1', 0, 250, 'Days away', true) || number('days_absent_y2', 0, 250, 'Days away', true);
  if (e) return { error: e };
  for (const k of ['appropriate_body', 'programme']) if (b[k] !== undefined) x[k] = words(b[k], 200) || null;
  for (const k of ['tutor_id', 'mentor_id']) if (b[k] !== undefined) { x[k] = b[k] === '' || b[k] === null ? null : Number(b[k]); if (x[k] !== null) staffIds.push(x[k]); }
  if (b.ready !== undefined) x.ready = JSON.stringify(Object.fromEntries(['qts', 'body', 'time'].map((k) => [k, !!(b.ready || {})[k]])));
  if (b.status !== undefined) { if (!['active', 'finished', 'left', 'removed'].includes(b.status)) return { error: 'Choose one of the choices shown' }; x.status = b.status; }
  if (first) { x.staff_id = Number(b.staff_id); if (!Number.isInteger(x.staff_id) || x.staff_id < 1) return { error: 'Choose who is starting induction' }; staffIds.push(x.staff_id); }
  if (staffIds.some((i) => !Number.isInteger(i) || i < 1)) return { error: 'Choose somebody from the list' };
  if (staffIds.length) { const { rows } = await getPool().query('SELECT count(*)::int AS n FROM staff WHERE id = ANY($1)', [staffIds]); if (rows[0].n !== new Set(staffIds).size) return { error: 'Choose somebody from the list' }; }
  return { x };
}
const one = async (req, res) => { const id = Number(req.params.id), r = Number.isInteger(id) && id > 0 && id < 2 ** 31 ? (await load(`i.id = $1 AND i.status <> 'removed'`, [id]))[0] : null; if (!r) { res.status(404).json({ error: 'Not found' }); return null; } return r; };
const selfCheck = (r) => (r.staff_id === r.tutor_id || r.staff_id === r.mentor_id ? 'Nobody can be their own tutor or mentor' : null);

router.post('/', door(async (req, res) => {
  if (!leads(req)) return res.status(403).json({ error: 'Ask a school leader to do this' });
  const { x, error } = await read(req.body, true); if (error) return bad(res, error); const own = selfCheck(x); if (own) return bad(res, own);
  const keys = Object.keys(x);
  try {
    const { rows } = await getPool().query(`INSERT INTO ect_inductions (${keys.join(', ')}, created_by) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}, $${keys.length + 1}) RETURNING id`, [...keys.map((k) => x[k]), Number(req.user.id) || null]);
    recordAudit({ req, action: 'create', entity_type: 'ect_induction', entity_id: rows[0].id });
    const [r] = await load('i.id = $1', [rows[0].id]); res.status(201).json({ ...r, can: mine(req, r) });
  } catch (e) { if (e.code === '23505') return bad(res, 'They are already on the list'); throw e; }
}));

router.put('/:id', door(async (req, res) => {
  const r = await one(req, res); if (!r) return undefined; if (!mine(req, r).lead) return res.status(mine(req, r).write || r.staff_id === Number(req.user.id) || r.mentor_id === Number(req.user.id) ? 403 : 404).json({ error: 'Ask a school leader to change this' });
  const { x, error } = await read(req.body, false); if (error) return bad(res, error); const own = selfCheck({ ...r, ...x }); if (own) return bad(res, own);
  const keys = Object.keys(x); if (!keys.length) return bad(res, 'Nothing to change');
  try { await getPool().query(`UPDATE ect_inductions SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = now() WHERE id = $${keys.length + 1}`, [...keys.map((k) => x[k]), r.id]); }
  catch (e) { if (e.code === '23505') return bad(res, 'They are already on the list'); throw e; }
  recordAudit({ req, action: 'update', entity_type: 'ect_induction', entity_id: r.id, meta: { changed: keys } });
  if (x.status === 'removed') return res.json({ ok: true, removed: true });
  const [after] = await load('i.id = $1', [r.id]); return res.json({ ...after, can: mine(req, after) });
}));

// PUT /:id/reviews/:kind/:n : what happened at a review or an assessment. The tutor or a leader writes it; the new teacher adds only their own comments
router.put('/:id/reviews/:kind/:n', door(async (req, res) => {
  const r = await one(req, res); if (!r) return undefined; const can = mine(req, r); if (!can.write && !can.self) return res.status(can.mentor ? 403 : 404).json({ error: can.mentor ? 'The induction tutor writes this' : 'Not found' });
  const kind = req.params.kind, n = Number(req.params.n), item = r.items.find((i) => i.kind === kind && i.n === n); if (!item) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {}, x = {};
  if (can.self && !can.write) { if (b.comments === undefined) return bad(res, 'Write your comments first'); x.comments = words(b.comments) || null; }
  else {
    for (const [k, label] of [['due_date', 'due'], ['held_on', 'held'], ['given_on', 'given to them'], ['sent_on', 'sent']]) if (b[k] !== undefined) { if (b[k] && !isDay(b[k])) return bad(res, `Check the day it was ${label}`); x[k] = b[k] || null; }
    if (b.on_track !== undefined) x.on_track = b.on_track === null || b.on_track === '' ? null : b.on_track === true || b.on_track === 'true';
    for (const k of ['summary', 'targets']) if (b[k] !== undefined) x[k] = words(b[k]) || null;
    const after = { ...item, ...x }, today = new Date().toISOString().slice(0, 10);
    if (after.held_on && after.held_on > today) return bad(res, 'That day has not happened yet. Put it in “Due” instead'); if (after.held_on && after.held_on < r.start_date) return bad(res, 'That is before induction started');
    if (after.held_on && (after.on_track === null || after.on_track === undefined)) return bad(res, 'Say whether they are on track');
    if (after.held_on && after.on_track === false && !after.targets) return bad(res, 'Write down the support plan, so they know what happens next');
    x.written_by = Number(req.user.id) || null;
  }
  const keys = Object.keys(x); if (!keys.length) return bad(res, 'Nothing to change');
  await getPool().query(`INSERT INTO ect_reviews (induction_id, kind, n, ${keys.join(', ')}) VALUES ($1, $2, $3, ${keys.map((_, i) => `$${i + 4}`).join(', ')})
    ON CONFLICT (induction_id, kind, n) DO UPDATE SET ${keys.map((k) => `${k} = EXCLUDED.${k}`).join(', ')}, updated_at = now()`, [r.id, kind, n, ...keys.map((k) => x[k])]);
  recordAudit({ req, action: 'update', entity_type: 'ect_review', entity_id: r.id, meta: { kind, n, changed: keys } });
  const [after] = await load('i.id = $1', [r.id]); return res.json({ ...after, can: mine(req, after) });
}));

module.exports = router;
