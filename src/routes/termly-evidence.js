'use strict';
/**
 * termly-evidence.js — b688 (1 Dec 2026), mounted at /api/termly-evidence
 *
 * The evidence picker and the writing view for a termly update, and the manager's
 * counts. The document itself is still b246's (/api/termly-update): this router
 * never writes a report row. It reads the evidence, remembers the ticks, counts
 * what was looked at and used, and (only when a manager has switched it on)
 * suggests wording for a section the person has already started.
 *
 *   GET  /config                       the switches and Wren's default ticks
 *   GET  /update/:id/evidence          the ticked evidence for this update's child
 *   PUT  /update/:id/picks             the ticks for THIS update (null = back to my usual)
 *   PUT  /preset/mine                  save the ticks as my usual
 *   DELETE /preset/mine                forget my usual (falls back to the room's)
 *   PUT  /preset/room/:roomId          the room default (managers)
 *   GET  /update/:id/month/:month      every observation in one month (for "show all" and stars)
 *   POST /update/:id/star              star / unstar an observation ("chosen by me")
 *   POST /update/:id/events            looked-at and used counts (refs only, never text)
 *   POST /update/:id/suggest           suggest wording (off unless termly_suggest_wording)
 *   POST /update/:id/suggest/inserted  the person put the suggestion in their section
 *   GET  /overview                     managers: who has started / finished, and how each was written
 *   PUT  /settings                     managers: the two switches
 *
 * Access is the termly update's own rule (mayHandle in src/routes/termly-update.js):
 * the key person, whoever it is assigned to, the room leader of the child's room,
 * and managers.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const TE = require('../lib/termly-evidence');
const TU = require('../lib/termly-update');
const TC = require('../lib/termly-cycle');
const TUR = require('./termly-update');     // _loadUpdate, _isManager, _isLead, _mayHandle

router.use((req, res, next) => {
  if (!TU.isEyfsEdition()) return res.status(404).json({ error: 'Progress updates apply to early years settings only.' });
  next();
});
router.use(authenticate);
// Same per-request room read as /api/termly-update, so mayHandle() can stay synchronous.
router.use(async (req, _res, next) => {
  try {
    if (req.user && req.user._room_id === undefined) {
      const { rows } = await getPool().query('SELECT room_id, can_publish FROM staff WHERE id = $1', [req.user.id]);
      req.user._room_id = rows[0] ? rows[0].room_id : null;
      req.user._can_publish = Number(req.user.id) === 1 || (rows[0] ? rows[0].can_publish !== false : false);
    }
  } catch (_) { /* leave unset */ }
  next();
});

const isManager = u => TUR._isManager(u);

async function loadHandled(req, res) {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) { res.status(404).json({ error: 'Not found' }); return null; }
  const db = getPool();
  const row = await TUR._loadUpdate(db, id);
  if (!row) { res.status(404).json({ error: 'Not found' }); return null; }
  if (!TUR._mayHandle(req.user, row)) { res.status(403).json({ error: 'This update belongs to another key person' }); return null; }
  return { db, row, id };
}
const fail = (res, where, e) => { console.error(`termly-evidence ${where}:`, e.message); res.status(500).json({ error: e.message }); };

// ── GET /config ──────────────────────────────────────────────────────────────
router.get('/config', async (req, res) => {
  try {
    const db = getPool();
    res.json({
      ai_draft_default: await TE.aiDraftDefault(db),
      suggest_wording: await TE.suggestEnabled(db),
      groups: TE.GROUPS,
      defaults: TE.DEFAULT_PICKS,
      pick_modes: TE.PICK_MODES,
      min_own_words: TE.MIN_OWN_WORDS,
      min_changed_words: TE.MIN_CHANGED_WORDS,
      can_manage: isManager(req.user),
      room_id: req.user._room_id || null,
    });
  } catch (e) { fail(res, 'config', e); }
});

// ── GET /update/:id/evidence ─────────────────────────────────────────────────
router.get('/update/:id/evidence', async (req, res) => {
  try {
    const h = await loadHandled(req, res); if (!h) return;
    const { db, row } = h;
    const resolved = await TE.resolvePicks(db, row, req.user.id);
    const on = /^\d{4}-\d{2}-\d{2}$/.test(req.query.on || '') ? req.query.on : null;
    const pack = await TE.gather(db, row, resolved.picks, req.user.id, { on });
    // A sent update is a record: reading it back must not move the counts.
    if (row.status !== 'sent') await TE.logEvent(db, row, req.user.id, 'shown', { n: pack.item_count });
    res.json(Object.assign(pack, {
      report_id: row.id,
      status: row.status,
      picks: resolved.picks,
      picks_source: resolved.source,
      has_mine: resolved.has_mine,
      has_room: resolved.has_room,
      suggest_wording: await TE.suggestEnabled(db),
      can_set_room: isManager(req.user),
      room_id: row.room_id || null,
    }));
  } catch (e) { fail(res, 'evidence', e); }
});

// ── PUT /update/:id/picks ────────────────────────────────────────────────────
router.put('/update/:id/picks', async (req, res) => {
  try {
    const h = await loadHandled(req, res); if (!h) return;
    const picks = (req.body && req.body.picks === null) ? null : (req.body && req.body.picks);
    if (picks !== null && (typeof picks !== 'object' || !picks)) return res.status(400).json({ error: 'picks required' });
    const saved = await TE.savePicksForUpdate(h.db, h.row, req.user.id, picks);
    res.json({ ok: true, picks: saved });
  } catch (e) { fail(res, 'picks', e); }
});

// ── Presets ──────────────────────────────────────────────────────────────────
router.put('/preset/mine', async (req, res) => {
  try {
    if (!req.body || typeof req.body.picks !== 'object' || !req.body.picks) return res.status(400).json({ error: 'picks required' });
    const saved = await TE.savePreset(getPool(), 'staff', req.user.id, req.body.picks, req.user.id);
    res.json({ ok: true, picks: saved });
  } catch (e) { fail(res, 'preset mine', e); }
});
router.delete('/preset/mine', async (req, res) => {
  try {
    // The person's own saved ticks, not a record of anything: forgetting them removes the row.
    await getPool().query(`DELETE FROM termly_evidence_presets WHERE scope = 'staff' AND staff_id = $1`, [req.user.id]);
    res.json({ ok: true });
  } catch (e) { fail(res, 'preset mine delete', e); }
});
router.put('/preset/room/:roomId', async (req, res) => {
  try {
    if (!isManager(req.user)) return res.status(403).json({ error: 'A manager sets the room default.' });
    const roomId = parseInt(req.params.roomId, 10);
    if (!Number.isInteger(roomId)) return res.status(400).json({ error: 'room required' });
    if (!req.body || typeof req.body.picks !== 'object' || !req.body.picks) return res.status(400).json({ error: 'picks required' });
    const db = getPool();
    const { rows } = await db.query('SELECT id FROM rooms WHERE id = $1', [roomId]);
    if (!rows.length) return res.status(404).json({ error: 'No such room' });
    const saved = await TE.savePreset(db, 'room', roomId, req.body.picks, req.user.id);
    res.json({ ok: true, picks: saved });
  } catch (e) { fail(res, 'preset room', e); }
});
router.get('/preset/rooms', async (req, res) => {
  try {
    if (!isManager(req.user)) return res.status(403).json({ error: 'Managers only.' });
    const { rows } = await getPool().query(`
      SELECT r.id, r.name, p.config, p.updated_at
        FROM rooms r LEFT JOIN termly_evidence_presets p ON p.scope = 'room' AND p.room_id = r.id
       ORDER BY r.id`);
    res.json({ rooms: rows.map(r => ({ id: r.id, name: r.name, set: !!r.config,
      picks: TE.normalisePicks(r.config || TE.DEFAULT_PICKS), updated_at: r.updated_at })) });
  } catch (e) { fail(res, 'preset rooms', e); }
});

// ── GET /update/:id/month/:month ─────────────────────────────────────────────
router.get('/update/:id/month/:month', async (req, res) => {
  try {
    const h = await loadHandled(req, res); if (!h) return;
    const child = { id: h.row.child_id, start_date: TC.ymd(h.row.start_date) };
    const items = await TE.listMonth(h.db, child, req.user.id, req.params.month);
    res.json({ month: req.params.month, items });
  } catch (e) { fail(res, 'month', e); }
});

// ── POST /update/:id/star ────────────────────────────────────────────────────
router.post('/update/:id/star', async (req, res) => {
  try {
    const h = await loadHandled(req, res); if (!h) return;
    const obsId = parseInt(req.body && req.body.observation_id, 10);
    if (!Number.isInteger(obsId)) return res.status(400).json({ error: 'observation_id required' });
    const r = await TE.setStar(h.db, { id: h.row.child_id }, req.user.id, obsId, !!(req.body && req.body.on));
    if (!r) return res.status(404).json({ error: 'That observation is not this child\'s.' });
    res.json(Object.assign({ ok: true }, r));
  } catch (e) { fail(res, 'star', e); }
});

// ── POST /update/:id/events ──────────────────────────────────────────────────
router.post('/update/:id/events', async (req, res) => {
  try {
    const h = await loadHandled(req, res); if (!h) return;
    if (h.row.status === 'sent') return res.json({ ok: true, recorded: 0 });
    const list = Array.isArray(req.body && req.body.events) ? req.body.events.slice(0, 80) : [];
    let recorded = 0;
    for (const ev of list) {
      if (!ev || !['viewed', 'used'].includes(ev.kind)) continue;     // the suggest_* kinds are the server's to write
      if (await TE.logEvent(h.db, h.row, req.user.id, ev.kind, { ref: ev.ref, section: ev.section })) recorded++;
    }
    res.json({ ok: true, recorded });
  } catch (e) { fail(res, 'events', e); }
});

// ── Suggest wording ──────────────────────────────────────────────────────────
router.post('/update/:id/suggest', async (req, res) => {
  try {
    const h = await loadHandled(req, res); if (!h) return;
    if (h.row.status === 'sent') return res.status(409).json({ error: 'This update has already been sent to the family.' });
    const b = req.body || {};
    const section = String(b.section || '');
    const content = typeof h.row.content === 'string' ? JSON.parse(h.row.content || '{}') : (h.row.content || {});
    const sec = (Array.isArray(content.sections) ? content.sections : []).find(s => s && s.key === section);
    if (!sec || ['next_steps', 'tracking'].includes(section)) return res.status(400).json({ error: 'That section is not one you write.' });
    const out = await TE.suggestWording(h.db, h.row, req.user.id, {
      section, text: b.text, refs: Array.isArray(b.refs) ? b.refs : [], heading: sec.heading,
    });
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    res.json({ ok: true, section, suggestion: out.suggestion,
               note: 'Read it, put it in if it helps, then make it your own. It cannot be saved unchanged.' });
  } catch (e) { fail(res, 'suggest', e); }
});
router.post('/update/:id/suggest/inserted', async (req, res) => {
  try {
    const h = await loadHandled(req, res); if (!h) return;
    const ok = await TE.markSuggestionInserted(h.db, h.row, req.user.id, String((req.body && req.body.section) || ''));
    res.json({ ok });
  } catch (e) { fail(res, 'suggest inserted', e); }
});

// ── GET /overview — the manager's counts ─────────────────────────────────────
/**
 * Every child on roll, this half-term: has their termly update been started,
 * finished, shared; how much evidence was put in front of the writer and how much
 * they looked at and used; and whether the words are their own. Counts only.
 * Nothing here says whether an update is good.
 */
const WRITTEN_KEYS = new Set(['next_steps', 'tracking', 'term_plan']);
function wordCount(s) { return String(s || '').trim().split(/\s+/).filter(Boolean).length; }

router.get('/overview', async (req, res) => {
  try {
    if (!isManager(req.user)) return res.status(403).json({ error: 'Managers only.' });
    const db = getPool();
    const on = TC.ymd(new Date());
    const { cycles } = await TC.loadCycles(db);
    const cycle = req.query.cycle_key ? TC.cycleByKey(cycles, String(req.query.cycle_key)) : TC.currentCycle(cycles, on);
    if (!cycle) return res.status(409).json({ error: 'No termly-update cycle covers this date.' });
    const kp = parseInt(req.query.key_person_id, 10);
    const room = parseInt(req.query.room_id, 10);

    const { rows } = await db.query(`
      SELECT c.id AS child_id, c.first_name, c.last_name, c.preferred_name, c.room_id, rm.name AS room_name,
             c.key_person_id, kp.first_name || ' ' || kp.last_name AS key_person_name,
             r.id AS report_id, r.status, r.ai_generated, r.created_at, r.updated_at, r.sent_at, r.content
        FROM children c
        LEFT JOIN rooms rm ON rm.id = c.room_id
        LEFT JOIN staff kp ON kp.id = c.key_person_id
        LEFT JOIN LATERAL (
          SELECT * FROM reports x
           WHERE x.child_id = c.id AND x.report_type = 'termly_update' AND x.cycle_key = $1
             AND x.status IS DISTINCT FROM 'cancelled'
           ORDER BY (x.status = 'sent') DESC, (x.duplicate_of IS NULL) DESC, x.id DESC LIMIT 1
        ) r ON true
       WHERE COALESCE(c.is_active, true) = true AND c.room_id IS NOT NULL
         AND (c.start_date IS NULL OR c.start_date <= $2::date)
         AND (c.leave_date IS NULL OR c.leave_date >= $3::date)
         AND ($4::int IS NULL OR c.key_person_id = $4)
         AND ($5::int IS NULL OR c.room_id = $5)
       ORDER BY rm.name, kp.first_name NULLS LAST, c.first_name, c.last_name`,
      [cycle.key, on, cycle.opens_on, Number.isInteger(kp) ? kp : null, Number.isInteger(room) ? room : null]);

    const usage = await TE.usageFor(db, rows.map(r => r.report_id).filter(Number.isInteger));
    const children = rows.map(r => {
      const content = typeof r.content === 'string' ? (() => { try { return JSON.parse(r.content); } catch { return {}; } })() : (r.content || {});
      const secs = Array.isArray(content.sections) ? content.sections : [];
      const writable = secs.filter(s => s && !WRITTEN_KEYS.has(s.key));
      const written = writable.filter(s => String(s.body || '').trim() && !(s.placeholder && !s.edited_by_practitioner));
      const words = written.reduce((t, s) => t + wordCount(s.body), 0);
      const modelled = !!r.ai_generated || secs.some(s => s && s.generated);
      const u = usage[r.report_id] || { shown: 0, viewed: 0, used: 0, suggest_asked: 0, suggest_inserted: 0, suggest_edited: 0 };
      let state = 'not_started';
      if (r.report_id) {
        if (r.status === 'sent') state = 'shared';
        else if (content.approval && content.approval.state === 'with_room_leader') state = 'with_room_leader';
        else if (r.status === 'drafting') state = 'gathering';
        else state = written.length ? 'writing' : 'started';
      }
      let how = null;
      if (r.report_id) {
        if (modelled) how = 'wren_draft';
        else if (u.suggest_inserted > 0) how = 'with_suggestions';
        else if (written.length) how = 'by_hand';
        else how = 'nothing_written';
      }
      return {
        child_id: r.child_id,
        child_name: `${r.preferred_name || r.first_name || ''} ${r.last_name || ''}`.trim(),
        room_id: r.room_id, room_name: r.room_name,
        key_person_id: r.key_person_id, key_person_name: r.key_person_name || null,
        report_id: r.report_id || null, state, how,
        started_on: r.report_id ? TC.ymd(r.created_at) : null,
        last_worked_on: r.report_id ? TC.ymd(r.updated_at) : null,
        shared_on: r.sent_at ? TC.ymd(r.sent_at) : null,
        sections_written: written.length, sections_to_write: writable.length, words,
        evidence_shown: u.shown, evidence_looked_at: u.viewed, evidence_used: u.used,
        suggestions_asked: u.suggest_asked, suggestions_put_in: u.suggest_inserted,
      };
    });
    const count = f => children.filter(f).length;
    res.json({
      cycle: { key: cycle.key, label: cycle.label, opens_on: cycle.opens_on, due_on: cycle.due_on },
      cycles: cycles.filter(c => c.opens_on <= on).slice(-6).reverse().map(c => ({ key: c.key, label: c.label })),
      settings: { termly_ai_draft_default: await TE.aiDraftDefault(db), termly_suggest_wording: await TE.suggestEnabled(db) },
      summary: {
        children: children.length,
        not_started: count(c => c.state === 'not_started'),
        started: count(c => ['gathering', 'started', 'writing'].includes(c.state)),
        with_room_leader: count(c => c.state === 'with_room_leader'),
        shared: count(c => c.state === 'shared'),
        by_hand: count(c => c.how === 'by_hand'),
        with_suggestions: count(c => c.how === 'with_suggestions'),
        wren_draft: count(c => c.how === 'wren_draft'),
        suggestions_asked: children.reduce((t, c) => t + c.suggestions_asked, 0),
        suggestions_put_in: children.reduce((t, c) => t + c.suggestions_put_in, 0),
      },
      children,
    });
  } catch (e) { fail(res, 'overview', e); }
});

// ── PUT /settings — the two switches ─────────────────────────────────────────
router.put('/settings', async (req, res) => {
  try {
    if (!isManager(req.user)) return res.status(403).json({ error: 'Managers only.' });
    const db = getPool();
    const b = req.body || {};
    for (const key of ['termly_ai_draft_default', 'termly_suggest_wording']) {
      if (typeof b[key] !== 'boolean') continue;
      await db.query(`
        INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [key, b[key] ? 'true' : 'false', req.user.id]);
    }
    res.json({ ok: true, settings: {
      termly_ai_draft_default: await TE.aiDraftDefault(db), termly_suggest_wording: await TE.suggestEnabled(db) } });
  } catch (e) { fail(res, 'settings', e); }
});

module.exports = router;
