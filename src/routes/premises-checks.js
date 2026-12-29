'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const LIST = require('../content/health-safety/checks.json');

router.use(authenticate);
router.use((req, res, next) => (req._portal !== 'parents' && authenticate.hasRole(req.user, ['manager', 'deputy_manager', 'admin']) ? next() : res.status(403).json({ error: 'Managers only' })));

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
const realDay = (s) => typeof s === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const clean = (v, n) => String(v == null ? '' : v).trim().slice(0, n) || null;
const itemOf = (key) => LIST.items.find((i) => i.key === key);
const everyWords = ({ unit, n }) => (n === 1 ? `every ${unit}` : unit === 'month' && n % 12 === 0 ? (n === 12 ? 'every year' : `every ${n / 12} years`) : `every ${n} ${unit}s`);

/** The day it is next due: whole months, kept inside the month (31 January + 1 = 28 February). */
function nextFrom(day, { unit, n }) {
  const [y, m, d] = day.split('-').map(Number);
  if (unit === 'week') return new Date(Date.UTC(y, m - 1, d + 7 * n)).toISOString().slice(0, 10);
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, new Date(Date.UTC(y, m + n, 0)).getUTCDate()))).toISOString().slice(0, 10);
}

const wrap = (fn) => (req, res) => fn(req, res, getPool()).catch((e) => {
  if (e.code === '42P01') return res.status(503).json({ error: 'These records are not set up here yet', ready: false });
  console.error('[premises-checks]', e.message); res.status(500).json({ error: 'That did not work. Please try again.' });
});
const NAME = `(SELECT NULLIF(trim(concat(s.first_name, ' ', s.last_name)), '') FROM staff s WHERE s.id = `;
const COLS = `r.id, r.item_key, to_char(r.done_on, 'YYYY-MM-DD') AS done_on, r.done_by, r.result, r.notes, to_char(r.next_due, 'YYYY-MM-DD') AS next_due,
  r.created_at, r.voided_at, r.voided_why, ${NAME}r.recorded_by) AS recorded_by_name`;

router.get('/', wrap(async (req, res, db) => {
  let last;
  try { last = (await db.query(`SELECT DISTINCT ON (r.item_key) ${COLS} FROM premises_check_records r WHERE r.voided_at IS NULL ORDER BY r.item_key, r.done_on DESC, r.id DESC`)).rows; }
  catch (e) { if (e.code === '42P01') return res.json({ ready: false, checks: [] }); throw e; }
  res.json({ ready: true, checks: LIST.items.map((i) => {
    const r = last.find((x) => x.item_key === i.key) || null;
    return { key: i.key, title: i.title, area: i.area, by_us: i.by === 'us', every: everyWords(i.every), how: i.how || null, basis: i.basis, source: i.source, last: r, next_due: r ? r.next_due || nextFrom(r.done_on, i.every) : null };
  }) });
}));

const reviews = async (db, id) => (await db.query(`SELECT v.id, to_char(v.reviewed_on, 'YYYY-MM-DD') AS reviewed_on, v.outcome, v.notes, ${NAME}v.reviewed_by) AS reviewed_by_name
  FROM risk_assessment_reviews v WHERE v.risk_assessment_id = $1 ORDER BY v.reviewed_on DESC, v.id DESC LIMIT 60`, [id])).rows;
router.param('raId', (req, res, next, id) => (/^\d{1,9}$/.test(id) ? next() : res.status(404).json({ error: 'Not found' })));
router.get('/reviews/:raId', wrap(async (req, res, db) => res.json(await reviews(db, req.params.raId))));
router.post('/reviews/:raId', wrap(async (req, res, db) => {
  const b = req.body || {}, notes = clean(b.notes, 2000);
  if (!['no_change', 'changed'].includes(b.outcome)) return res.status(400).json({ error: 'Say whether anything had to change' });
  if (!notes) return res.status(400).json({ error: 'Write what you looked at' });
  const { rows: [r] } = await db.query(`INSERT INTO risk_assessment_reviews (risk_assessment_id, reviewed_on, reviewed_by, outcome, notes)
    SELECT a.id, $2::date, $3::int, $4::text, $5::text FROM risk_assessments a WHERE a.id = $1 RETURNING id`, [req.params.raId, today(), req.user.id, b.outcome, notes]);
  if (!r) return res.status(404).json({ error: 'That risk assessment is not there' });
  recordAudit({ req, action: 'create', entity_type: 'risk_assessment_review', entity_id: r.id, meta: { risk_assessment_id: Number(req.params.raId), outcome: b.outcome } });
  res.status(201).json(await reviews(db, req.params.raId));
}));

router.post('/record/:id/cross-out', wrap(async (req, res, db) => {
  const why = clean((req.body || {}).why, 300);
  if (!/^\d{1,12}$/.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
  if (!why) return res.status(400).json({ error: 'Say why it is wrong' });
  const { rows: [r] } = await db.query('UPDATE premises_check_records SET voided_at = now(), voided_by = $2, voided_why = $3 WHERE id = $1 AND voided_at IS NULL RETURNING id, item_key', [req.params.id, req.user.id, why]);
  if (!r) return res.status(404).json({ error: 'Not found, or already crossed out' });
  recordAudit({ req, action: 'update', entity_type: 'premises_check_record', entity_id: r.id, meta: { action_detail: 'crossed_out', item: r.item_key } });
  res.json({ ok: true });
}));

router.param('key', (req, res, next, key) => (itemOf(key) ? next() : res.status(404).json({ error: 'There is no check of that name' })));
router.get('/:key', wrap(async (req, res, db) => res.json((await db.query(`SELECT ${COLS} FROM premises_check_records r WHERE r.item_key = $1 ORDER BY r.done_on DESC, r.id DESC LIMIT 100`, [req.params.key])).rows)));
router.post('/:key', wrap(async (req, res, db) => {
  const b = req.body || {}, item = itemOf(req.params.key), by = clean(b.done_by, 120), notes = clean(b.notes, 2000), next = b.next_due || null;
  if (!realDay(b.done_on)) return res.status(400).json({ error: 'What day was it done?' });
  if (b.done_on > today()) return res.status(400).json({ error: 'The day it was done cannot be in the future' });
  if (!by) return res.status(400).json({ error: 'Who did it?' });
  if (!['ok', 'problem'].includes(b.result)) return res.status(400).json({ error: 'Say whether all was well' });
  if (b.result === 'problem' && !notes) return res.status(400).json({ error: 'Write what was wrong and what is being done' });
  if (next && (!realDay(next) || next <= b.done_on)) return res.status(400).json({ error: 'The next date must be after the day it was done' });
  const { rows: [r] } = await db.query(`INSERT INTO premises_check_records (item_key, done_on, done_by, result, notes, next_due, recorded_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING id`,[item.key, b.done_on, by, b.result, notes, next, req.user.id]);
  if (!r) return res.status(409).json({ error: 'That is already written down for that day' });
  recordAudit({ req, action: 'create', entity_type: 'premises_check_record', entity_id: r.id, meta: { item: item.key, result: b.result } });
  res.status(201).json({ id: r.id, next_due: next || nextFrom(b.done_on, item.every) });
}));

module.exports = router;
module.exports.nextFrom = nextFrom;
module.exports.everyWords = everyWords;
