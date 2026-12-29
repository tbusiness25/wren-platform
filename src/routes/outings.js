const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const ai = require('../lib/ai-models'); // b333: model + host from the one resolver
const T = require('../lib/trip-consent'); // 28 Dec 2026: may this child go? The one place for trip consent
const { recordAudit } = require('../utils/audit');

router.use(authenticate);

// GET / — list outings
router.get('/', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT o.*, to_char(o.date,'YYYY-MM-DD') AS day, r.name as room_name,
        s.first_name || ' ' || s.last_name as created_by_name
      FROM outings o
      LEFT JOIN rooms r ON r.id = o.room_id
      LEFT JOIN staff s ON s.id = o.created_by
      ORDER BY o.date DESC LIMIT 100
    `);
    // who may go, in numbers, beside each trip. A setting without the tables gets the list as it always was
    const sums = T.maySee(req.user) ? await T.summaries(db, rows.map(r => r.id)).catch(() => ({})) : {};
    res.json(rows.map(r => (sums[r.id] ? { ...r, consent: sums[r.id] } : r)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /today-defaults — staff and children clocked in today for room
router.get('/today-defaults', async (req, res) => {
  const user = req.user;
  try {
    const db = getPool();
    const roomId = req.query.room_id || user.room_id;
    // Staff clocked in today in this room
    const { rows: staff } = await db.query(`
      SELECT s.id, s.first_name, s.last_name
      FROM staff s
      JOIN staff_attendance sa ON sa.staff_id = s.id AND sa.date = CURRENT_DATE
      WHERE sa.clock_in IS NOT NULL AND sa.clock_out IS NULL
        AND (s.room_id=$1 OR $1::int IS NULL)
    `, [roomId || null]);
    // Children signed in today in this room
    const { rows: children } = await db.query(`
      SELECT c.id, c.first_name, c.last_name
      FROM children c
      JOIN attendance a ON a.child_id = c.id AND a.date = CURRENT_DATE
      WHERE a.sign_in_time IS NOT NULL AND a.sign_out_time IS NULL
        AND (c.room_id=$1 OR $1::int IS NULL)
    `, [roomId || null]);
    res.json({ staff, children });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Who may go (28 Dec 2026). Everything is decided in src/lib/trip-consent.js; these only pass it on. ─────────────────────────────────
// Any member of staff who works with the children may see the list and write down an answer. Only a manager prepares, sends, reminds,
// closes or calls off. No parent, cook, accountant or IT sign-in gets in here at all.
const staffOnly = (req, res, next) => (T.maySee(req.user) ? next() : res.status(403).json({ error: 'Trips are for staff who work with the children.' }));
const managerOnly = (req, res, next) => (T.isManager(req.user) ? next() : res.status(403).json({ error: 'Manager only' }));
const fresh = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
const run = (where, fn) => async (req, res) => { try { res.json(await fn(req)); } catch (e) { T.send(res, e, where); } };
const note = (req, action, meta) => recordAudit({ req, action, entity_type: 'trip_consent', entity_id: T.wholeNumber(req.params.id), meta });   // ids and counts only

// GET /today — today's trips and who may go, for the tablets
router.get('/today', staffOnly, fresh, run('today', (req) => T.today(getPool(), req.user)));

// GET /:id
router.get('/:id', async (req, res) => {
  try {
    const db = getPool();
    if (!T.wholeNumber(req.params.id)) return res.status(404).json({ error: 'Not found' });
    const { rows } = await db.query(`SELECT o.*, to_char(o.date,'YYYY-MM-DD') AS day FROM outings o WHERE o.id=$1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /
router.post('/', async (req, res) => {
  const { date, destination, outing_type, purpose, learning_intention,
    staff_ids, child_ids, risk_assessment_completed, risk_assessment_url,
    transport_method, departure_time, return_time, notes, room_id } = req.body;
  if (!destination) return res.status(400).json({ error: 'destination required' });
  try {
    const db = getPool();
    const { rows } = await db.query(`
      INSERT INTO outings (date, destination, outing_type, purpose, learning_intention,
        staff_ids, child_ids, risk_assessment_completed, risk_assessment_url,
        transport_method, departure_time, return_time, notes, room_id, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      RETURNING *
    `, [date||new Date().toISOString().split('T')[0], destination, outing_type,
        purpose, learning_intention, staff_ids||[], child_ids||[],
        risk_assessment_completed||false, risk_assessment_url,
        transport_method, departure_time||null, return_time||null,
        notes, room_id||req.user.room_id, req.user.id]);
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /:id. 28 Dec 2026: `date` and `room_id` were missing from this list, so changing a trip's date said "updated" and did nothing.
// Once families have been asked, a change of date, place, travel or cost needs a manager and ask_again: true (trip-consent.js).
router.put('/:id', async (req, res) => {
  const fields = ['date','destination','outing_type','purpose','learning_intention','staff_ids','child_ids',
    'risk_assessment_completed','risk_assessment_url','transport_method','departure_time','return_time','notes','room_id'];
  const b = req.body || {}, set = {};
  fields.forEach(f => { if (b[f] !== undefined) set[f] = b[f]; });
  if (!Object.keys(set).length) return res.status(400).json({error:'No fields'});
  if ('date' in set && !T.realDay(set.date)) return res.status(400).json({ error: 'Choose the date of the trip.' });
  if ('destination' in set && !String(set.destination || '').trim()) return res.status(400).json({ error: 'Say where you are going.' });
  if (!T.wholeNumber(req.params.id)) return res.status(404).json({ error: 'Not found' });
  try {
    const row = await T.saveTrip(getPool(), Number(req.params.id), set, { askAgain: b.ask_again === true, user: req.user });
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (row.asked_again) await note(req, 'ask_again', { children: row.asked_again });
    res.json(row);
  } catch (e) { T.send(res, e, 'save trip'); }
});

// DELETE /:id. A trip families have been asked about is called off instead, so their answers are kept.
router.delete('/:id', async (req, res) => {
  if (!T.wholeNumber(req.params.id)) return res.status(404).json({ error: 'Not found' });
  try { await T.removeTrip(getPool(), Number(req.params.id)); res.json({ ok: true }); }
  catch (e) { T.send(res, e, 'delete trip'); }
});

// GET /:id/consent — the whole picture: the request, what families read, and one line for each child
router.get('/:id/consent', staffOnly, fresh, run('board', (req) => T.board(getPool(), req.params.id, req.user)));
// GET /:id/consent/people/:childId — "Who told you?"
router.get('/:id/consent/people/:childId', staffOnly, fresh, run('people', (req) => T.peopleChoices(getPool(), req.params.id, req.params.childId, req.user)));
// PUT /:id/consent — own words, what to bring, cost, answer by. Sends nothing, unless a new cost means asking again (ask_again: true)
router.put('/:id/consent', managerOnly, run('prepare', async (req) => { const r = await T.prepare(getPool(), req.params.id, req.body, req.user); await note(req, 'update', { part: 'request' }); return r; }));
// POST /:id/consent/record — an answer given on paper, by phone or in person
router.post('/:id/consent/record', staffOnly, run('record', async (req) => {
  const r = await T.record(getPool(), req.params.id, req.body, req.user);
  await note(req, 'record_answer', { child_id: r.child_id, method: req.body.method, state: r.state }); return r;
}));
// POST /:id/send-consent — sends only while the switch is on (Settings, Parents and Enquiries); otherwise 501 and nothing is written
router.post('/:id/send-consent', managerOnly, run('send', async (req) => { const r = await T.ask(getPool(), req.params.id, req.body, req.user); await note(req, 'send', { children: r.asked, kind: r.kind }); return r; }));
router.post('/:id/remind-consent', managerOnly, run('remind', async (req) => { const r = await T.remind(getPool(), req.params.id, req.body, req.user); await note(req, 'remind', { children: r.reminded }); return r; }));
router.post('/:id/close-consent', managerOnly, run('close', async (req) => { const r = await T.close(getPool(), req.params.id, req.user); await note(req, 'close', {}); return r; }));
// POST /:id/cancel — call the trip off; the answers stay
router.post('/:id/cancel', managerOnly, run('cancel', async (req) => { const r = await T.cancel(getPool(), req.params.id, req.user); await note(req, 'cancel', { told: r.told }); return r; }));

// POST /:id/ai-risk — generate risk assessment via Ollama
router.post('/:id/ai-risk', async (req, res) => {
  const { destination, age_range } = req.body;
  try {
    const aiBody = {
      model: ai.model('fast'),
      prompt: `Generate a brief risk assessment for a nursery outing to ${destination||'local park'} with children aged ${age_range||'2-5 years'}. Include: main hazards, control measures, emergency procedures. Format as plain text with section headings. Keep it concise and practical for a nursery setting. UK context.`,
      stream: false, think: false,
      options: ai.options(),
    };
    const aiRes = await fetch(`${ai.host()}/api/generate`, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(aiBody),
      signal: AbortSignal.timeout(30000),
    });
    const data = await aiRes.json();
    res.json({ risk_assessment: data.response || '' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
