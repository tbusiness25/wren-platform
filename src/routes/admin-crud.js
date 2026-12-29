'use strict';
const express = require('express');
const router  = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const { hasRole } = require('../middleware/auth'); // one role rule: ROLE_SATISFIES in src/middleware/auth.js
const { canViewSalaries, SALARY_PAY_FIELDS } = require('../lib/capabilities');

router.use(authenticate);
const MGT = ['manager', 'admin', 'headteacher', 'business_manager'];
router.use((req, res, next) =>
  hasRole(req.user, MGT) ? next() : res.status(403).json({ error: 'Manager access required' }));

// Columns that must NEVER be writable regardless of any allow-list.
const FORBIDDEN = /(pin_hash|password|passwd|secret|token|salt|hash|otp|mfa)/i;

// Allow-list: table → { label, editable[], (optional) readonly[] shown but not editable }.
// `id` is always shown, never editable. Sorting is allowed on any shown column.
const ALLOW = {
  staff: {
    label: 'Staff',
    readonly: ['id'],
    editable: ['first_name', 'last_name', 'email', 'phone', 'role', 'room_id', 'job_title',
      'contract_type', 'employment_type', 'contracted_hours', 'hours_per_week', 'hourly_rate',
      'annual_salary', 'start_date', 'contract_start', 'contract_end', 'is_active',
      'is_dsl', 'is_deputy_dsl', 'is_first_aider', 'is_send_lead', 'payroll_reference', 'photo_url',
      'profile_summary'],
  },
  rooms: { label: 'Rooms', readonly: ['id'], editable: ['name', 'capacity', 'ratio_children_per_staff'] },
  waiting_list: {
    label: 'Waiting list', readonly: ['id', 'created_at'],
    editable: ['notes', 'private_notes', 'how_heard', 'existing_family', 'flexible_start',
      'flexible_parttime', 'list_duration_months', 'auto_action', 'priority_score', 'status'],
  },
  tag_definitions: { label: 'Tags', readonly: ['id'], editable: ['name', 'colour', 'description'] },
  menu_items: { label: 'Menu items', readonly: ['id'], editable: ['name', 'description', 'allergens', 'category'] },
  fee_items: { label: 'Fee items', readonly: ['id'], editable: ['name', 'price_pence', 'statutory_category', 'unit', 'active'] },
};

// Actual columns present on a table right now (guards against schema drift so we
// never build SQL from a column the DB doesn't have).
async function liveColumns(db, table) {
  const { rows } = await db.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema='ladn' AND table_name=$1`, [table]);
  return new Set(rows.map(r => r.column_name));
}

// Pay is for people who may see salaries, here as everywhere else (src/lib/capabilities.js): not shown to anyone else, and not editable.
const payHidden = async (req, table) => (table === 'staff' && !(await canViewSalaries(req.user)) ? new Set(SALARY_PAY_FIELDS) : new Set());

function cfg(table) { return Object.prototype.hasOwnProperty.call(ALLOW, table) ? ALLOW[table] : null; }

// GET /api/admin-crud/tables — what's editable
router.get('/tables', (req, res) => {
  res.json(Object.entries(ALLOW).map(([k, v]) => ({ table: k, label: v.label })));
});

// GET /api/admin-crud/:table?sort=col&dir=asc&limit=&offset=
router.get('/:table', async (req, res) => {
  const table = req.params.table;
  const c = cfg(table);
  if (!c) return res.status(404).json({ error: 'Unknown table' });
  try {
    const db = getPool();
    const live = await liveColumns(db, table);
    const hidden = await payHidden(req, table);
    const shown = [...(c.readonly || []), ...c.editable].filter(col => live.has(col) && !FORBIDDEN.test(col) && !hidden.has(col));
    if (!shown.includes('id') && live.has('id')) shown.unshift('id');

    // Sort column must be one of the shown (validated) columns; direction ∈ asc/desc.
    let sort = shown.includes(req.query.sort) ? req.query.sort : (shown.includes('id') ? 'id' : shown[0]);
    const dir = String(req.query.dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    const limit  = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 2000);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const cols = shown.map(col => `"${col}"`).join(', ');   // identifiers are allow-list-validated, not user text
    const { rows } = await db.query(
      `SELECT ${cols} FROM ladn."${table}" ORDER BY "${sort}" ${dir} NULLS LAST LIMIT $1 OFFSET $2`, [limit, offset]);
    res.json({
      table, label: c.label,
      columns: shown.map(col => ({ name: col, editable: c.editable.includes(col) && !FORBIDDEN.test(col) })),
      rows,
    });
  } catch (e) { console.error('[admin-crud] list:', e.message); res.status(500).json({ error: e.message }); }
});

// PATCH /api/admin-crud/:table/:id  body: { column, value }  (single-field inline edit)
router.patch('/:table/:id', async (req, res) => {
  const table = req.params.table;
  const id = parseInt(req.params.id, 10);
  const { column, value } = req.body || {};
  const c = cfg(table);
  if (!c) return res.status(404).json({ error: 'Unknown table' });
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad id' });
  if (!c.editable.includes(column) || FORBIDDEN.test(column || '')) {
    return res.status(403).json({ error: `Column not editable: ${column}` });
  }
  try {
    const db = getPool();
    const live = await liveColumns(db, table);
    if (!live.has(column)) return res.status(400).json({ error: `Column does not exist: ${column}` });

    if (table === 'staff' && id === 1) {
      return res.status(403).json({ error: 'The owner record cannot be edited here.' });
    }

    if ((await payHidden(req, table)).has(column)) {
      return res.status(403).json({ error: 'Salary and pay data is restricted to managers.' });
    }
    // A role goes through the staff record's own rules (nobody raises themselves, nobody hands out a role above their own), with its audit line.
    if (table === 'staff' && column === 'role') {
      const r = await require('./staff').applyStaffUpdate(req, id, { role: value });
      return res.status(r.status).json(r.status < 400 ? { ok: true, id, column } : r.json);
    }

    // Normalise empty string → NULL so numeric/bool/date columns clear cleanly.
    const v = (value === '' || value === undefined) ? null : value;
    const { rows } = await db.query(
      `UPDATE ladn."${table}" SET "${column}" = $1 WHERE id = $2 RETURNING id`, [v, id]);
    if (!rows.length) return res.status(404).json({ error: 'Row not found' });

    await recordAudit({ req, action: 'update', entity_type: `admin_crud:${table}`, entity_id: id,
      meta: { column } });   // value intentionally NOT logged (may be personal data)
    res.json({ ok: true, id, column });
  } catch (e) { console.error('[admin-crud] patch:', e.message); res.status(400).json({ error: e.message }); }
});

module.exports = router;
