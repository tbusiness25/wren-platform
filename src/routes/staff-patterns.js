'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const SP = require('../lib/staff-patterns');

const intOf = v => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };

async function viewerIds(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'staff_patterns_viewer_ids'`);
    const v = rows[0] ? JSON.parse(rows[0].value) : [];
    return Array.isArray(v) ? v.map(Number).filter(Boolean) : [];
  } catch (_) { return []; }
}

router.use(authenticate);
router.use(async (req, res, next) => {
  if (!req.user || req.user.role === 'parent') return res.status(403).json({ error: 'managers_only' });
  if (req._portal && req._portal !== 'admin') return res.status(403).json({ error: 'roost_only', message: 'Staff patterns are on Roost only.' });
  if (hasRole(req.user, 'manager') || Number(req.user.id) === 1) return next();
  const extra = await viewerIds(getPool());
  if (extra.includes(Number(req.user.id))) return next();
  return res.status(403).json({ error: 'managers_only', message: 'Staff patterns are for managers.' });
});

router.get('/', async (req, res) => {
  try {
    const db = getPool();
    const ids = String(req.query.ids || '').split(',').map(intOf).filter(Boolean);
    const r = await SP.analyse(db, { staffIds: ids.length ? ids : null });
    const all = req.query.all === '1' || ids.length > 0;
    // 24 Dec 2026: also listed when our own policy asks us for something (a review point, or three short spells in its window)
    const policyAsks = p => !!(p.absence && (p.absence.policy.reached || p.absence.short_repeats.reached));
    const people = r.people.filter(p => all || p.flags.length || policyAsks(p)).sort((a, b) => b.flags.length - a.flags.length || (b.absence.policy.reached - a.absence.policy.reached));
    // names for "off on the same day as staff N" (Roost shows names; Hermes never gets them)
    const names = {}; r.people.forEach(p => { names[p.staff_id] = p.name; });
    const otherIds = [...new Set(people.flatMap(p => p.flags.map(f => f.with_staff_id).filter(Boolean)))].filter(id => !names[id]);
    if (otherIds.length) {
      const { rows } = await db.query(`SELECT id, first_name, last_name FROM staff WHERE id = ANY($1::int[])`, [otherIds]);
      rows.forEach(x => { names[x.id] = `${x.first_name || ''} ${x.last_name || ''}`.trim(); });
    }
    const overdue = r.people.filter(p => p.supervision_overdue).length;
    res.json({
      today: r.today, generated_at: r.generated_at, windows: r.windows, notes: r.notes,
      team: r.team,
      people: people.map(p => Object.assign({}, p, { flags: p.flags.map(f => Object.assign({}, f, f.with_staff_id ? { with_name: names[f.with_staff_id] || null } : {})) })),
      counted: r.people.length, with_changes: r.people.filter(p => p.flags.length).length, policy_asks: r.people.filter(policyAsks).length, supervisions_overdue: overdue,
      errors: Object.keys(r.errors || {}).length ? Object.keys(r.errors) : undefined,
      fairness: 'Lateness, absence or lower output can come from caring responsibilities, health or disability. Ask, and offer support first. Nothing on this page is a warning, and Wren never creates one from it.',
    });
  } catch (e) { console.error('[staff-patterns]', e.message); res.status(500).json({ error: 'patterns_failed' }); }
});

router.post('/:staffId/agenda', async (req, res) => {
  const sid = intOf(req.params.staffId);
  if (!sid) return res.status(400).json({ error: 'bad_id' });
  const title = String((req.body && req.body.title) || 'A check-in: how are things going?').trim().slice(0, 140);
  const detail = String((req.body && req.body.detail) || '').trim().slice(0, 600);
  try {
    const db = getPool();
    const { rows: s } = await db.query(`SELECT 1 FROM staff WHERE id = $1 AND is_active`, [sid]);
    if (!s.length) return res.status(404).json({ error: 'not_found' });
    const { rows: dup } = await db.query(
      `SELECT id FROM supervision_agenda_points WHERE staff_id = $1 AND title = $2 AND used_at IS NULL AND withdrawn_at IS NULL`, [sid, title]);
    if (dup.length) return res.json({ ok: true, id: dup[0].id, existed: true });
    const { rows } = await db.query(
      `INSERT INTO supervision_agenda_points (staff_id, title, detail, source, created_by) VALUES ($1,$2,$3,'patterns',$4) RETURNING id`,
      [sid, title, detail, req.user.id]);
    const { rows: nx } = await db.query(
      `SELECT MIN(scheduled_date)::text AS d FROM supervisions WHERE staff_id = $1 AND status IN ('scheduled','in_review','draft') AND scheduled_date >= CURRENT_DATE - 31`, [sid]);
    res.json({ ok: true, id: rows[0].id, next_supervision: nx[0] && nx[0].d,
      message: 'Added. It will be on the agenda the next time their supervision agenda is built.' });
  } catch (e) { console.error('[staff-patterns] agenda', e.message); res.status(500).json({ error: 'agenda_failed' }); }
});

router.get('/:staffId/absences', async (req, res) => {
  const sid = intOf(req.params.staffId);
  if (!sid) return res.status(400).json({ error: 'bad_id' });
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT 'hr_absences' AS source, a.id, a.start_date::text AS start_date, a.end_date::text AS end_date, a.absence_type AS typ, p.reason AS protected_reason
         FROM hr_absences a LEFT JOIN staff_absence_protected p ON p.source = 'hr_absences' AND p.absence_id = a.id AND p.cleared_at IS NULL
        WHERE a.staff_id = $1 AND a.start_date >= CURRENT_DATE - 365
       UNION ALL
       SELECT 'absence_requests', r.id, r.start_date::text, COALESCE(r.end_date, r.start_date)::text, COALESCE(NULLIF(r.absence_type, ''), r.request_type), p.reason
         FROM absence_requests r LEFT JOIN staff_absence_protected p ON p.source = 'absence_requests' AND p.absence_id = r.id AND p.cleared_at IS NULL
        WHERE r.staff_id = $1 AND r.start_date >= CURRENT_DATE - 365 AND COALESCE(r.status, '') NOT IN ('cancelled', 'declined', 'rejected')
       ORDER BY 3 DESC`, [sid]);
    const out = rows.map(r => ({ source: r.source, id: r.id, start_date: r.start_date, end_date: r.end_date,
      category: r.protected_reason ? 'protected' : SP.category(r.typ), protected_reason: r.protected_reason || null,
      protected_by_type: !r.protected_reason && SP.category(r.typ) === 'protected' }))
      .filter(r => r.category !== 'planned');
    res.json({ staff_id: sid, absences: out });
  } catch (e) { console.error('[staff-patterns] absences', e.message); res.status(500).json({ error: 'absences_failed' }); }
});

router.post('/protected', async (req, res) => {
  const b = req.body || {};
  const source = ['hr_absences', 'absence_requests'].includes(b.source) ? b.source : null;
  const id = intOf(b.absence_id);
  const reason = b.reason == null || b.reason === '' ? null : (['disability', 'pregnancy', 'dependants'].includes(b.reason) ? b.reason : 'bad');
  if (!source || !id || reason === 'bad') return res.status(400).json({ error: 'bad_request' });
  try {
    const db = getPool();
    if (reason) {
      await db.query(`INSERT INTO staff_absence_protected (source, absence_id, reason, marked_by) VALUES ($1,$2,$3,$4)
                      ON CONFLICT (source, absence_id) DO UPDATE SET reason = EXCLUDED.reason, marked_by = EXCLUDED.marked_by, marked_at = now(), cleared_at = NULL`,
        [source, id, reason, req.user.id]);
    } else {
      // Clearing a mark set by mistake: the mark row is kept (cleared_at), the absence itself is never touched.
      await db.query(`UPDATE staff_absence_protected SET cleared_at = now(), marked_by = $3 WHERE source = $1 AND absence_id = $2`, [source, id, req.user.id]);
    }
    res.json({ ok: true });
  } catch (e) { console.error('[staff-patterns] protected', e.message); res.status(500).json({ error: 'protected_failed' }); }
});

module.exports = router;
