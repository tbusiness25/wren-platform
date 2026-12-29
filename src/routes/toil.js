const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { notify } = require('../services/notification-dispatcher');
const { hasRole } = require('../middleware/auth'); // one role rule: ROLE_SATISFIES in src/middleware/auth.js
const approvers = require('../lib/staffing-approvers');   // b567 — who may GRANT new TOIL
const rotaCaps = require('../lib/rota-caps');             // b567 — "good day for it" on a use request

router.use(authenticate);

const MANAGER_ROLES = ['manager', 'deputy_manager', 'admin'];


const TOIL_LOCK_DEFAULT = { enabled: false, from: null, note: '' };

/** Read settings.toil_lock. Never throws — an unreadable setting means unlocked. */
async function readToilLock(db) {
  try {
    const { rows } = await db.query("SELECT value FROM settings WHERE key='toil_lock'");
    if (rows.length && rows[0].value) {
      const parsed = typeof rows[0].value === 'string' ? JSON.parse(rows[0].value) : rows[0].value;
      const from = /^\d{4}-\d{2}-\d{2}$/.test(String(parsed && parsed.from)) ? String(parsed.from) : null;
      return {
        enabled: !!(parsed && parsed.enabled),
        from,
        note: String((parsed && parsed.note) || '').slice(0, 2000),
      };
    }
  } catch (_) { /* fall through — unlocked */ }
  return { ...TOIL_LOCK_DEFAULT };
}

/**
 * Does the lock bite for an EARNING entry on `onDate`?
 *   locked      the lock is on and the date is on/after `from`
 *   reason      the sentence to show the person
 * `from` null means "from now on", so an entry dated today or later is caught
 * and a backdated one is not.
 */
function lockApplies(lock, onDate) {
  if (!lock || !lock.enabled) return false;
  const d = String(onDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return true;   // no usable date → treat as now, i.e. locked
  const from = lock.from || new Date().toISOString().slice(0, 10);
  return d >= from;
}

const TOIL_LOCK_MESSAGE =
  "TOIL earning is paused — the owner has to agree extra hours before they're worked";

/** The earning types. 'used' is spending; a negative adjustment is a correction. */
function isEarning(type, hours) {
  const t = String(type || '').toLowerCase();
  if (t === 'earned') return true;
  // An 'adjustment' adds to the balance in BALANCE_SQL above, so a POSITIVE one is
  // new TOIL by another name and is locked too. A negative one takes TOIL away —
  // that is a reversal, and reversals are exempt.
  if (t === 'adjustment') return Number(hours) > 0;
  return false;
}

const TOIL_LEDGER = `(
  SELECT id, staff_id, type, hours, occurred_on, reason, approved_by, created_at, 'manual'::text AS source
    FROM toil_entries
  UNION ALL
  SELECT id, staff_id,
         CASE WHEN used_date IS NULL THEN 'earned' ELSE 'used' END AS type,
         hours,
         COALESCE(used_date, accrued_date)::date AS occurred_on,
         reason, NULL::int AS approved_by, created_at, 'brighthr-historical'::text AS source
    FROM hr_toil_entries
   WHERE status <> 'Cancelled'
)`;
async function includeHistoricalToil(db) {
  try {
    const { rows } = await db.query("SELECT value FROM settings WHERE key='toil_include_brighthr_historical'");
    return rows.length > 0 && rows[0].value === 'true';
  } catch (_) { return false; } // settings unavailable — fail safe: historical stays excluded
}
// The balance CASE needs "this type AND (not frozen-historical, unless the
// setting says include it)" on both the earn and spend side.
const BALANCE_SQL = (alias, includeHistorical) => `
  COALESCE(SUM(CASE WHEN ${alias}.type IN ('earned','adjustment') AND (${alias}.source <> 'brighthr-historical' OR ${includeHistorical}) THEN ${alias}.hours ELSE 0 END), 0) -
  COALESCE(SUM(CASE WHEN ${alias}.type = 'used' AND (${alias}.source <> 'brighthr-historical' OR ${includeHistorical}) THEN ${alias}.hours ELSE 0 END), 0)`;

// My TOIL balance + entries
router.get('/my', async (req, res) => {
  const db = getPool();
  try {
    const includeHistorical = await includeHistoricalToil(db);
    const { rows } = await db.query(`
      SELECT
        ${BALANCE_SQL('t', includeHistorical)} AS balance,
        COALESCE(json_agg(
          json_build_object('id',id,'type',type,'hours',hours,'occurred_on',occurred_on,
            'reason',reason,'created_at',created_at,'source',source)
          ORDER BY occurred_on DESC
        ) FILTER (WHERE id IS NOT NULL), '[]') AS entries
      FROM ${TOIL_LEDGER} t
      WHERE staff_id = $1`, [req.user.id]);
    res.json({ balance: parseFloat(rows[0].balance) || 0, entries: rows[0].entries,
               toil_lock: await readToilLock(db) });   // b567 — the banner reads this
  } catch (err) {
    console.error('toil /my', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Request to use TOIL (staff self-serve)
router.post('/request', async (req, res) => {
  const db = getPool();
  const { hours, occurred_on, reason } = req.body;
  if (!hours || !occurred_on) return res.status(400).json({ error: 'hours and occurred_on required' });
  if (!(hours > 0)) return res.status(400).json({ error: 'hours must be a positive number' });
  try {
    // Balance check (bughunt 2026-07-21): this used to insert unconditionally, letting
    // a request drive the balance arbitrarily negative with zero oversight. No status
    // column exists yet for a full pending/approval lifecycle (schema change — out of
    // scope for this pass), so this is the balance guard + manager notification called
    // out as the minimum fix.
    const includeHistorical = await includeHistoricalToil(db);
    const { rows: balRows } = await db.query(`
      SELECT ${BALANCE_SQL('t', includeHistorical)} AS balance
      FROM ${TOIL_LEDGER} t WHERE staff_id = $1`, [req.user.id]);
    const balance = parseFloat(balRows[0].balance) || 0;
    if (parseFloat(hours) > balance) {
      return res.status(400).json({ error: `Insufficient TOIL balance (${balance}h available, ${hours}h requested)` });
    }
    const { rows } = await db.query(`
      INSERT INTO toil_entries (staff_id, type, hours, occurred_on, reason)
      VALUES ($1, 'used', $2, $3, $4) RETURNING *`,
      [req.user.id, hours, occurred_on, reason]);

    const { rows: st } = await db.query('SELECT first_name, last_name FROM staff WHERE id=$1', [req.user.id]);
    const name = st[0] ? `${st[0].first_name} ${st[0].last_name}` : `Staff #${req.user.id}`;
    notify('toil_used', 'all-managers', null,
      `${name} used ${hours}h TOIL`,
      `${occurred_on}${reason ? ' — ' + reason : ''}. New balance: ${(balance - parseFloat(hours)).toFixed(2)}h.`,
      { relatedTable: 'toil_entries', relatedId: rows[0].id }
    );

    // b567 — USING TOIL is never locked. Where the rota shows the person's room
    // already above its comfortable level that day, say so: the setting is
    // overstaffed, so a day off is the cheapest fix available and nobody should
    // feel awkward taking it. Advisory only — it is not a condition of anything,
    // and a failure to work it out must not fail the request.
    let goodDay = null;
    try {
      const { rows: me } = await db.query('SELECT room_id FROM staff WHERE id=$1', [req.user.id]);
      const roomId = me.length ? me[0].room_id : null;
      if (roomId) {
        const day = await rotaCaps.capsForDate(db, String(occurred_on).slice(0, 10));
        const row = day.rooms.find(r => Number(r.room_id) === Number(roomId));
        if (row && !row.closed && row.comfortable_peak > 0 && row.rostered_people > row.comfortable_peak) {
          goodDay = `Good day for it — ${row.room_name} has ${row.rostered_people} people rostered that day `
            + `and comfortably needs ${row.comfortable_peak}.`;
        }
      }
    } catch (_) { goodDay = null; }

    res.status(201).json({ ...rows[0], good_day: goodDay });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manager: summary for all active staff
router.get('/all', async (req, res) => {
  if (!hasRole(req.user, MANAGER_ROLES)) return res.status(403).json({ error: 'Forbidden' });
  const db = getPool();
  try {
    const includeHistorical = await includeHistoricalToil(db);
    const { rows } = await db.query(`
      SELECT s.id, s.first_name || ' ' || s.last_name AS name, s.role,
        ${BALANCE_SQL('t', includeHistorical)} AS balance
      FROM staff s
      LEFT JOIN ${TOIL_LEDGER} t ON t.staff_id = s.id
      WHERE s.is_active = true
      GROUP BY s.id, s.first_name, s.last_name, s.role
      ORDER BY s.first_name, s.last_name`);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manager: entries for a specific staff member
router.get('/staff/:staffId', async (req, res) => {
  if (!hasRole(req.user, MANAGER_ROLES)) return res.status(403).json({ error: 'Forbidden' });
  const db = getPool();
  try {
    const { rows } = await db.query(`
      SELECT t.*, s.first_name || ' ' || s.last_name AS approved_by_name
      FROM ${TOIL_LEDGER} t
      LEFT JOIN staff s ON s.id = t.approved_by
      WHERE t.staff_id = $1
      ORDER BY t.occurred_on DESC`, [req.params.staffId]);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manager: add/adjust TOIL entry for any staff member
router.post('/', async (req, res) => {
  if (!hasRole(req.user, MANAGER_ROLES)) return res.status(403).json({ error: 'Forbidden' });
  const db = getPool();
  const { staff_id, type, hours, occurred_on, reason } = req.body;
  if (!staff_id || !type || !hours || !occurred_on) {
    return res.status(400).json({ error: 'staff_id, type, hours, occurred_on required' });
  }
  try {
    // b567 — the earning lock. GRANTING new TOIL is approver-only while it is on;
    // recording TOIL being USED, reversing an entry, and anything dated before
    // toil_lock.from all pass straight through.
    const lock = await readToilLock(db);
    if (isEarning(type, hours) && lockApplies(lock, occurred_on)
        && !(await approvers.isApprover(db, req.user))) {
      return res.status(403).json({
        error: TOIL_LOCK_MESSAGE,
        code: 'toil_locked',
        message: `${TOIL_LOCK_MESSAGE}. Extra hours from ${lock.from || 'today'} need `
          + `${await approvers.approverLabel(db)} to agree them first.`
          + (lock.note ? ` ${lock.note}` : ''),
        toil_lock: lock,
      });
    }
    const { rows } = await db.query(`
      INSERT INTO toil_entries (staff_id, type, hours, occurred_on, reason, approved_by)
      VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [staff_id, type, hours, occurred_on, reason, req.user.id]);
    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manager: update an entry
router.patch('/:id', async (req, res) => {
  if (!hasRole(req.user, MANAGER_ROLES)) return res.status(403).json({ error: 'Forbidden' });
  const db = getPool();
  const { hours, reason, type } = req.body;
  try {
    // b567 — the lock has to cover the EDIT too. Posting 'used' and then patching it
    // to 'earned' (or raising the hours on an existing earned row) would otherwise be
    // a way straight round the gate on POST /.
    const lock = await readToilLock(db);
    if (lock.enabled && !(await approvers.isApprover(db, req.user))) {
      const { rows: cur } = await db.query(
        'SELECT type, hours, occurred_on::text AS occurred_on FROM toil_entries WHERE id=$1', [req.params.id]);
      if (cur.length) {
        const nextType  = type != null ? type : cur[0].type;
        const nextHours = hours != null ? hours : cur[0].hours;
        const grows = isEarning(nextType, nextHours)
          && (!isEarning(cur[0].type, cur[0].hours) || Number(nextHours) > Number(cur[0].hours));
        if (grows && lockApplies(lock, cur[0].occurred_on)) {
          return res.status(403).json({
            error: TOIL_LOCK_MESSAGE, code: 'toil_locked', toil_lock: lock,
            message: `${TOIL_LOCK_MESSAGE}. Raising or re-typing this entry as earned needs `
              + `${await approvers.approverLabel(db)}.`,
          });
        }
      }
    }
    const { rows } = await db.query(`
      UPDATE toil_entries
      SET hours = COALESCE($1, hours),
          reason = COALESCE($2, reason),
          type = COALESCE($3, type)
      WHERE id = $4 RETURNING *`,
      [hours, reason, type, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manager: delete an entry
router.delete('/:id', async (req, res) => {
  if (!hasRole(req.user, MANAGER_ROLES)) return res.status(403).json({ error: 'Forbidden' });
  const db = getPool();
  try {
    await db.query('DELETE FROM toil_entries WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ── b567: GET /api/toil/lock ────────────────────────────────────────────────
   Readable by ANY authed staff member on purpose: the banner that explains the
   pause has to appear on the person's own TOIL page, and a 403 there would just
   hide the explanation from the people it is about. */
router.get('/lock', async (req, res) => {
  const db = getPool();
  try {
    const lock = await readToilLock(db);
    res.json({
      // `note` is OWNER'S note, the one staff see on the banner. The endpoint's own
      // explanation is `about`, deliberately under a different key: it used to be
      // called `note` as well and, sitting after this spread, it overwrote the real
      // one — the settings form read it back and would have saved the explainer as
      // the staff-facing note.
      ...lock,
      applies_today: lockApplies(lock, new Date().toISOString().slice(0, 10)),
      is_approver: await approvers.isApprover(db, req.user),
      approver_label: await approvers.approverLabel(db),
      message: lock.enabled
        ? `TOIL earning is paused from ${lock.from || 'today'}. Extra hours need `
          + `${await approvers.approverLabel(db)}'s OK before they're worked. `
          + `You can still use TOIL you've already earned.`
        : null,
      about: 'Using TOIL already earned is never paused. Nor is reversing an entry, '
        + 'or anything dated before the start date.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/lock', async (req, res) => {
  const db = getPool();
  try {
    if (!hasRole(req.user, MANAGER_ROLES)) return res.status(403).json({ error: 'Forbidden' });
    if (!(await approvers.isApprover(db, req.user))) {
      return res.status(403).json({
        error: `Only ${await approvers.approverLabel(db)} can pause or restart TOIL earning.`,
        code: 'approver_only',
      });
    }
    const b = req.body || {};
    const current = await readToilLock(db);
    const next = {
      enabled: 'enabled' in b ? !!b.enabled : current.enabled,
      from: 'from' in b
        ? (/^\d{4}-\d{2}-\d{2}$/.test(String(b.from || '')) ? String(b.from) : null)
        : current.from,
      note: 'note' in b ? String(b.note || '').slice(0, 2000) : current.note,
    };
    // Switching the lock ON with no start date means "from today" — stored, rather
    // than left null, so the record says which hours it covered.
    if (next.enabled && !next.from) next.from = new Date().toISOString().slice(0, 10);
    await db.query(
      `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ('toil_lock', $1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=NOW()`,
      [JSON.stringify(next), req.user.id]);
    console.log(`[toil b567] lock ${next.enabled ? 'ON from ' + next.from : 'OFF'} by staff #${req.user.id}`);
    res.json({ ok: true, toil_lock: next,
      staff_told: false,
      staff_told_note: 'Nobody has been messaged about this. The banner appears on the HR TOIL and '
        + 'overtime pages; telling the team is yours to do.' });
  } catch (e) {
    console.error('toil /lock POST', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
// b567 — the lock reader, so routes/rota.js friday-check and routes/overtime.js
// state the SAME lock this route enforces rather than re-parsing the setting.
module.exports.readToilLock = readToilLock;
module.exports.lockApplies = lockApplies;
module.exports.isEarning = isEarning;
module.exports.TOIL_LOCK_MESSAGE = TOIL_LOCK_MESSAGE;
// b545 (2026-11-02) — the TOIL ledger and its balance expression, so the HR app's
// "My absences" card (GET /api/absence/my-summary) states the SAME balance this
// route does rather than a second implementation of the two-table union and the
// brighthr-historical rule. Additive: the export is a property on the router, so
// `app.use('/api/toil', require('./toil'))` is unchanged.
module.exports.TOIL_LEDGER = TOIL_LEDGER;
module.exports.BALANCE_SQL = BALANCE_SQL;
module.exports.includeHistoricalToil = includeHistoricalToil;
