const { deputyWhere } = require('../lib/deputies'); // bughunt2-1124 roles
const { ownName } = require('../lib/setting-name');   // another setting's own name; Your Nursery' words are untouched
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { notify } = require('../services/notification-dispatcher');
const ratioEngine = require('../services/ratio-engine');
const closures = require('../lib/closures');   // bank holidays + settings.closure_dates: the answer the register gives
const { requireSalaryView, canViewSalaries } = require('../lib/capabilities');
const { hasRole } = require('../middleware/auth'); // one role rule: ROLE_SATISFIES in src/middleware/auth.js
const shiftTypes = require('../lib/shift-types');   // b192 — Day/AM/PM patterns
const shiftPatterns = require('../lib/shift-patterns'); // b189 — named patterns, pattern-owned breaks
const offratio = require('../lib/offratio');            // b189 — per-slot ratio check + off-ratio surplus
const otjRules = require('../lib/otj-rules');           // b317 — young-worker limits (WTR 1998)
const rotaCaps = require('../lib/rota-caps');            // b567 — per-room caps worked out from bookings
const approvers = require('../lib/staffing-approvers');  // b567 — who may authorise an extra
const absenceSync = require('../lib/rota-absence-sync'); // b546 — approved leave marks the shift absent
const rotaBuilder = require('../lib/rota-builder');     // b712 — build, learn, keep lunches
const rotaPublish = require('../lib/rota-publish');     // b712 — versions, changes, messages
// rc8 gate (15 Dec 2026): everything b712 changes in today's rota flow waits for settings.rota_builder_enabled = 'true'
// (no row = off). Off: save, move, copy, publish, the publish email and the notices are exactly as before b712.
const b712On = () => rotaPublish.isOn(getPool(), 'rota_builder_enabled').catch(() => false);
const b712Gate = async (req, res, next) => ((await b712On()) ? next() : res.status(404).json({ error: 'not_enabled', message: 'The rota builder is not switched on yet.' }));
const PUBLISHED_LOCK = { error: 'rota_published', message: 'This week is published. Unlock it before changing it.' };
const PDFDoc = require('pdfkit');   // payroll export (reuses the same lib as routes/export.js)

// b192 (2026-08-18): a shift's TYPE lives in rota_shifts.label ('Day'|'AM'|'PM'|
// 'Custom'). An AM and a PM on the SAME DATE for the SAME person is ONE day worked
// — so uniqueness, clash checks and day counts all key on the AM/PM/FULL *slot*,
// not on the date alone. SLOT_EXPR mirrors the generated column rota_shifts.shift_slot.
const SLOT_EXPR = shiftTypes.slotSql('rota_shifts');

// The b192 schema (generated column rota_shifts.shift_slot + the wider unique index)
// has to be migrated per schema, and this router is shared by every edition
// (ladn, demo_*, childrenscorner, htps, ht…). Probe once per process and fall back
// to the pre-b192 ON CONFLICT target where the migration has not been run yet —
// so an un-migrated edition keeps working exactly as it did before.
let _slotColumnPromise = null;
function hasSlotColumn(db) {
  if (!_slotColumnPromise) {
    _slotColumnPromise = db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = 'rota_shifts' AND column_name = 'shift_slot'
          AND table_schema = current_schema()`
    ).then(r => r.rows.length > 0).catch(() => false);
  }
  return _slotColumnPromise;
}
// ON CONFLICT target: (week, staff, date, slot) post-b192, (week, staff, date) before.
async function shiftConflictTarget(db) {
  return (await hasSlotColumn(db))
    ? '(rota_week_id, staff_id, shift_date, shift_slot)'
    : '(rota_week_id, staff_id, shift_date)';
}

// b189 (2026-08-19): NAMED shift patterns (ladn.shift_patterns) + rota_shifts.pattern_id.
// The BREAK belongs to the PATTERN — rota_shifts.break_mins stays as a per-shift
// override for genuine exceptions and is DEFAULTED from the pattern on save. Same
// per-edition migration caveat as b192 above: probe once per process and degrade to
// pre-b189 behaviour where the migration has not been run.
let _patternColumnPromise = null;
function hasPatternColumn(db) {
  if (!_patternColumnPromise) {
    _patternColumnPromise = db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = 'rota_shifts' AND column_name = 'pattern_id'
          AND table_schema = current_schema()`
    ).then(r => r.rows.length > 0).catch(() => false);
  }
  return _patternColumnPromise;
}

router.use(authenticate);

const managerOnly = (req, res, next) => {
  if (!hasRole(req.user, ['manager', 'deputy_manager', 'admin'])) {
    return res.status(403).json({ error: 'Manager access required' });
  }
  next();
};

async function checkFeature(req, res, next) {
  try {
    const db = getPool();
    const { rows } = await db.query("SELECT is_enabled FROM feature_flags WHERE key='rota_builder'");
    if (rows.length && !rows[0].is_enabled) {
      return res.status(403).json({ error: 'rota_builder feature disabled' });
    }
    next();
  } catch {
    next();
  }
}

// Returns the ISO Monday of the week containing dateStr (YYYY-MM-DD)
function toWeekStart(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  const day = d.getUTCDay(); // 0=Sun
  const diff = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().split('T')[0];
}

// GET /api/rota/weeks — recent rota weeks with status
router.get('/weeks', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT rw.*,
             s.first_name || ' ' || s.last_name AS published_by_name,
             COUNT(rs.id)::int AS shift_count
      FROM rota_weeks rw
      LEFT JOIN staff s ON s.id = rw.published_by
      LEFT JOIN rota_shifts rs ON rs.rota_week_id = rw.id
      GROUP BY rw.id, s.first_name, s.last_name
      ORDER BY rw.week_start DESC
      LIMIT 20
    `);
    res.json(rows);
  } catch (err) {
    console.error('rota /weeks error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/rota/week/:date — week data (week meta + all staff + shifts)
router.get('/week/:date', async (req, res) => {
  try {
    const ws = toWeekStart(req.params.date);
    const db = getPool();

    // b546 — pull in any leave approved since this week was generated, BEFORE reading the
    // shifts. Nothing used to do this: auto-generate read absence_requests once and no
    // later approval ever reached rota_shifts.is_absent, so the grid (and every ratio
    // figure derived from it) still counted a person who had booked the day off. The sync
    // only ever sets is_absent = true, never clears one, so a manual absence survives it.
    // A failure here must not stop the rota loading — the grid is more important than the
    // refresh, and the Sync leave button re-runs it.
    try { await absenceSync.syncWeek(db, ws); }
    catch (e) { console.error('rota /week absence sync:', e.message); }

    const { rows: weekRows } = await db.query(
      'SELECT * FROM rota_weeks WHERE week_start = $1', [ws]
    );
    const week = weekRows[0] || null;

    const { rows: staff } = await db.query(
      `SELECT id, first_name, last_name, role, email,
              contracted_hours, room_id, hourly_rate,
              is_dsl, is_deputy_dsl, is_first_aider
       FROM staff
       WHERE (is_active = true OR is_active IS NULL)
       ORDER BY first_name, last_name`
    );

    const { rows: rooms } = await db.query(
      'SELECT id, name, capacity, ratio_children_per_staff FROM rooms ORDER BY id'
    );

    let shifts = [];
    if (week) {
      const { rows } = await db.query(`
        SELECT rs.*, r.name AS room_name
        FROM rota_shifts rs
        LEFT JOIN rooms r ON r.id = rs.room_id
        WHERE rs.rota_week_id = $1
        ORDER BY rs.shift_date, rs.staff_id
      `, [week.id]);
      shifts = rows;
    }

    // login-20261023: every colleague's hourly_rate went to every role (EY and HR) with the week.
    // Pay is for people who may see salaries; everyone else gets the shifts without it.
    if (!(await canViewSalaries(req.user))) staff.forEach((s) => { delete s.hourly_rate; });
    // 29 Oct: and every colleague's email and contracted hours went to every member of staff.
    if (!hasRole(req.user, ['manager', 'deputy_manager', 'admin'])) staff.forEach((s) => { delete s.email; delete s.contracted_hours; });

    // 1827 (25 Dec 2026): anyone who does not run the rota gets their OWN hours, and only from a published week: this address
    // handed every colleague's shifts, notes and absences, drafts included, to all staff. A manager can switch the whole
    // published rota on for staff (rota_settings.staff_see_whole_rota, off); even then a colleague's notes stay out.
    if (!hasRole(req.user, ['manager', 'deputy_manager', 'admin'])) {
      const me = Number(req.user.id), out = !!(week && week.published_at);
      const whole = out && (await getRotaSettings(db)).staff_see_whole_rota === true;
      const seen = out ? shifts.filter((x) => Number(x.staff_id) === me || (whole && x.staff_id != null)) : [];
      seen.forEach((x) => { if (Number(x.staff_id) !== me) for (const k of ['notes', 'acceptance', 'label', 'colour']) delete x[k]; });
      return res.json({ week: out ? week : null, staff: staff.filter((x) => Number(x.id) === me || whole), shifts: seen, rooms, own_only: !whole });
    }

    res.json({ week, staff, shifts, rooms });
  } catch (err) {
    console.error('rota /week/:date error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// login-20261023 — ONE rota mailer for both publish routes (they each built their own SMTP
// transport). Sends through the shared sender (src/lib/notifications.js: Gmail service account
// first, dev/MAIL_DISABLED guard, email_audit). Same answer as before: a person counts as "sent"
// when the mail went, or when this server has no way to send (dev / no transport — logged, as the
// old "no SMTP" branch did); "failed" only when a real send failed. smtpOk = something was mailed.
async function emailRota(byStaff, weekLabel, keyOf) {
  const { isStaffEmailEnabled } = require('../services/notification-dispatcher');
  // b712 — the rota email to staff now needs BOTH switches: staff email, and the rota messages.
  if (!(await isStaffEmailEnabled(getPool())) || ((await b712On()) && !(await rotaPublish.isOn(getPool(), 'rota_publish_push')))) {
    return { sent: Object.keys(byStaff).map(id => keyOf(id, byStaff[id])), failed: [], smtpOk: false, emailSkipped: true };
  }
  const { sendEmailDetailed } = require('../lib/notifications');
  const sent = [], failed = [];
  let mailed = false;
  for (const [id, d] of Object.entries(byStaff)) {
    if (!d.email) continue;
    const r = await sendEmailDetailed(d.email, `Your rota — w/c ${weekLabel}`, buildRotaEmail(d.name, d.shifts, weekLabel), 'rota_published');
    if (r.ok) { mailed = true; sent.push(keyOf(id, d)); }
    else if (/test environment|no mail transport|turned off/.test(r.reason || '')) { console.log(`[rota] not mailed (${r.reason}): ${d.email}`); sent.push(keyOf(id, d)); }
    else { console.error('rota email error for', d.email, r.reason); failed.push(keyOf(id, d)); }
  }
  return { sent, failed, smtpOk: mailed };
}

// POST /api/rota/week/:date/draft — save draft shifts (manager only)
router.post('/week/:date/draft', checkFeature, managerOnly, async (req, res) => {
  const { shifts } = req.body;
  if (!Array.isArray(shifts)) return res.status(400).json({ error: 'shifts must be array' });

  try {
    const ws = toWeekStart(req.params.date);
    const db = getPool();

    const { rows: weekRows } = await db.query(`
      INSERT INTO rota_weeks (week_start, status) VALUES ($1, 'draft')
      ON CONFLICT (week_start) DO UPDATE SET week_start = EXCLUDED.week_start
      RETURNING id, published_at
    `, [ws]);
    const weekId = weekRows[0].id;
    // b712 — publishing locks the week. Both rota screens already require Unlock before editing.
    const b712 = await b712On();
    if (b712 && weekRows[0].published_at) return res.status(409).json(PUBLISHED_LOCK);

    // b712 — this save knows nothing about lunch times or lunch cover; carry them across it.
    const keptBreaks = b712 ? await rotaBuilder.snapshotBreaks(db, weekId) : null;

    // Delete and re-insert assigned shifts for clean state.
    // Open shifts (is_open=true, staff_id NULL) are preserved — they are managed
    // via the dedicated open-shift / claim endpoints, not the draft grid.
    await db.query('DELETE FROM rota_shifts WHERE rota_week_id = $1 AND COALESCE(is_open,false) = false', [weekId]);

    // b192: `label` carries the shift TYPE (Day/AM/PM/Custom). When the client sends
    // a type but no times, fall back to that type's settings-driven defaults, so the
    // selector alone is enough to create a shift.
    const typeDefaults = await shiftTypes.getShiftTypeDefaults(db);
    const conflictTarget = await shiftConflictTarget(db);

    // b189: resolve each shift to a NAMED pattern by exact start+end, and take the
    // break FROM THAT PATTERN unless the manager explicitly typed one. This is the
    // whole point of req 2 — the same shift can no longer carry two different breaks
    // just because it was entered on two different days.
    const patterns = await shiftPatterns.listPatterns(db, true);
    const patternCol = await hasPatternColumn(db);
    const driftWarnings = [];

    for (const s of shifts) {
      if (!s.staff_id || !s.shift_date) continue;
      const label = shiftTypes.normaliseLabel(s.label);
      const def = typeDefaults[label] || null;
      const startT = s.planned_start || (def && def.start) || null;
      const endT   = s.planned_end   || (def && def.end)   || null;
      const pattern = shiftPatterns.matchPattern(patterns, startT, endT);
      // Explicit break wins (a genuine exception); otherwise pattern, then b192 type
      // default, then 30. Order matters: pattern BEFORE type default.
      const breakMins = (s.break_mins != null && s.break_mins !== '')
        ? parseInt(s.break_mins, 10)
        : shiftPatterns.defaultBreakFor(patterns, startT, endT, def ? def.break_mins : 30);
      // Warn (never correct) where an explicit break disagrees with its pattern.
      const drift = shiftPatterns.breakDrift(pattern, breakMins);
      if (drift) driftWarnings.push({ staff_id: s.staff_id, shift_date: s.shift_date,
                                      times: `${startT}-${endT}`, ...drift });

      const cols = ['rota_week_id', 'staff_id', 'shift_date', 'planned_start', 'planned_end',
                    'room_id', 'break_mins', 'notes', 'label', 'colour'];
      const vals = [weekId, s.staff_id, s.shift_date, startT, endT, s.room_id || null,
                    Number.isFinite(breakMins) ? breakMins : 30, s.notes || null, label, s.colour || null];
      let updateSet = `planned_start=EXCLUDED.planned_start, planned_end=EXCLUDED.planned_end,
          room_id=EXCLUDED.room_id, break_mins=EXCLUDED.break_mins, notes=EXCLUDED.notes,
          label=EXCLUDED.label, colour=EXCLUDED.colour`;
      if (patternCol) {
        cols.push('pattern_id');
        vals.push(pattern ? pattern.id : null);
        updateSet += ', pattern_id=EXCLUDED.pattern_id';
      }
      const ph = cols.map((_, i) => `$${i + 1}`).join(', ');
      await db.query(`
        INSERT INTO rota_shifts (${cols.join(', ')})
        VALUES (${ph})
        ON CONFLICT ${conflictTarget} DO UPDATE SET ${updateSet}
      `, vals);
    }

    if (b712) {
      await rotaBuilder.restoreBreaks(db, weekId, keptBreaks);
      await rotaBuilder.recordEdits(db, ws, req.user.id, req.body.reason);   // b712 — Wren learns from the changes
    }

    // b567 — a draft save is NEVER blocked by a cap. Building the rota is where
    // you discover you are over, so the figures ride back on the response and the
    // grid shows them; the refusal, if there is one, happens at publish.
    res.json({ ok: true, week_id: weekId, saved: shifts.length, week_start: ws,
               break_drift: driftWarnings, caps: await capsPayload(db, ws) });
  } catch (err) {
    console.error('rota /draft error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/rota/week/:date/publish — mark published + email all staff
router.post('/week/:date/publish', checkFeature, managerOnly, async (req, res) => {
  try {
    const ws = toWeekStart(req.params.date);
    const db = getPool();

    const { rows: weekRows } = await db.query(
      'SELECT * FROM rota_weeks WHERE week_start = $1', [ws]
    );
    if (!weekRows.length) return res.status(404).json({ error: 'No draft rota for this week. Save a draft first.' });
    const week = weekRows[0];

    // b567 — THE CAP GATE. Publishing is the commitment, so it is the one place a
    // cap refuses. Returns 409 over_cap with the room-days to ask about; an
    // approver may push past it with a reason, which is recorded.
    const gate = await capGate(db, ws, req, req.body || {});
    if (gate.blocked) return res.status(409).json(gate.payload);

    if (await b712On()) await rotaBuilder.recordEdits(db, ws, req.user.id);
    await db.query(
      'UPDATE rota_weeks SET published_at = NOW(), published_by = $1, status = \'published\' WHERE id = $2',
      [req.user.id, week.id]
    );
    if (gate.override) await logCapOverride(db, week.id, ws, req.user, gate.override_reason, gate.over);
    let published = null;
    try { published = await afterPublish(db, week.id, ws, req); } catch (e) { console.error('rota afterPublish error:', e.message); }

    const { rows: shifts } = await db.query(`
      SELECT rs.*, s.first_name, s.last_name, s.email,
             r.name AS room_name
      FROM rota_shifts rs
      JOIN staff s ON s.id = rs.staff_id
      LEFT JOIN rooms r ON r.id = rs.room_id
      WHERE rs.rota_week_id = $1
      ORDER BY rs.staff_id, rs.shift_date
    `, [week.id]);

    // Group shifts by staff
    const byStaff = {};
    for (const row of shifts) {
      if (!byStaff[row.staff_id]) {
        byStaff[row.staff_id] = {
          name: `${row.first_name} ${row.last_name}`,
          email: row.email,
          shifts: []
        };
      }
      byStaff[row.staff_id].shifts.push(row);
    }

    const weekLabel = new Date(ws + 'T00:00:00Z').toLocaleDateString('en-GB', {
      day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC'
    });

    const { sent, failed, smtpOk } = await emailRota(byStaff, weekLabel, (id) => id);

    console.log(`[rota] Published ${ws}: ${sent.length} emails sent, ${failed.length} failed, smtp=${smtpOk}`);
    res.json({ ok: true, sent: sent.length, failed: failed.length, smtp: smtpOk, week_start: ws, publication: published,
               cap_override: gate.override ? { reason: gate.override_reason, room_days: gate.over.length } : undefined });
  } catch (err) {
    console.error('rota /publish error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/rota/week/:date/publish-preview — 2233 (25 Dec 2026): who a publish would tell, so the
// screen can say it before anything goes. Reads only. { people: [staff_id], again, email }
router.get('/week/:date/publish-preview', checkFeature, managerOnly, async (req, res) => {
  try {
    const ws = toWeekStart(req.params.date);
    const db = getPool();
    const { rows: [week] } = await db.query('SELECT id FROM rota_weeks WHERE week_start = $1', [ws]);
    if (!week) return res.status(404).json({ error: 'No draft rota for this week. Save a draft first.' });
    const b712 = await b712On();
    let who = null;
    if (b712) try { who = await rotaPublish.wouldTell(db, week.id, ws); }
      catch (e) { if (e.code !== '42P01' && e.code !== '42703') throw e; }   // the plain notice in afterPublish()
    if (!who) {
      const { rows } = await db.query(
        `SELECT DISTINCT staff_id FROM rota_shifts
          WHERE rota_week_id=$1 AND staff_id IS NOT NULL AND COALESCE(is_absent,false)=false ORDER BY 1`, [week.id]);
      who = { again: false, people: rows.map(r => r.staff_id) };
    }
    const { isStaffEmailEnabled } = require('../services/notification-dispatcher');
    // email: only when staff email is on at all; the rota mail and the bell's own mail both stop there
    res.json({ week_start: ws, again: who.again, people: who.people, email: !!(await isStaffEmailEnabled(db)) });
  } catch (err) {
    console.error('rota /publish-preview error:', err.message);
    res.status(500).json({ error: 'Could not work out who would be told' });
  }
});

// POST /api/rota/week/:date/unlock — clear published_at (manager only)
router.post('/week/:date/unlock', checkFeature, managerOnly, async (req, res) => {
  try {
    const ws = toWeekStart(req.params.date);
    const db = getPool();
    const { rows } = await db.query(
      'UPDATE rota_weeks SET published_at = NULL, published_by = NULL WHERE week_start = $1 RETURNING id',
      [ws]
    );
    if (!rows.length) return res.status(404).json({ error: 'No rota for this week' });
    res.json({ ok: true });
  } catch (err) {
    console.error('rota /unlock error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/rota/my — current user's published shifts for next 14 days
router.get('/my', async (req, res) => {
  try {
    const db = getPool();
    const today = new Date().toISOString().split('T')[0];
    const future = new Date();
    future.setDate(future.getDate() + 14);
    const end = future.toISOString().split('T')[0];

    const settings = await getRotaSettings(db);
    const hideLabels = !!settings.hide_labels_from_employees;
    const { rows } = await db.query(`
      SELECT rs.id, rs.shift_date, rs.planned_start, rs.planned_end,
             rs.break_mins, rs.notes, rs.acceptance, rs.label, rs.colour,
             rs.is_absent, r.name AS room_name,
             rw.published_at, rw.week_start
      FROM rota_shifts rs
      JOIN rota_weeks rw ON rw.id = rs.rota_week_id
      LEFT JOIN rooms r ON r.id = rs.room_id
      WHERE rs.staff_id = $1
        AND rs.shift_date >= $2
        AND rs.shift_date <= $3
        AND rw.published_at IS NOT NULL
      ORDER BY rs.shift_date
    `, [req.user.id, today, end]);

    if (hideLabels) for (const r of rows) { r.label = null; r.colour = null; }
    res.json(rows);
  } catch (err) {
    console.error('rota /my error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Email template ────────────────────────────────────────────────────────────
function buildRotaEmail(name, shifts, weekLabel) {
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const rows = shifts.map(s => {
    const d = new Date(s.shift_date + 'T00:00:00Z');
    const day = DAYS[d.getUTCDay()];
    const date = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
    const start = s.planned_start ? String(s.planned_start).substring(0, 5) : '—';
    const end = s.planned_end ? String(s.planned_end).substring(0, 5) : '—';
    const room = s.room_name || '—';
    return `<tr>
      <td style="padding:10px 16px;border-bottom:1px solid #e5e7eb;font-weight:600;color:#1e293b">${day}</td>
      <td style="padding:10px 16px;border-bottom:1px solid #e5e7eb;color:#374151">${date}</td>
      <td style="padding:10px 16px;border-bottom:1px solid #e5e7eb;color:#374151">${start} – ${end}</td>
      <td style="padding:10px 16px;border-bottom:1px solid #e5e7eb;color:#6b7280">${room}</td>
    </tr>`;
  }).join('');

  return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 16px">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.08)">
  <tr><td style="background:#0f172a;padding:24px 32px;text-align:center">
    <div style="font-family:'Arial Rounded MT Bold',Arial,sans-serif;font-size:22px">
      <span style="color:#4a9abf">Your Nursery</span>
      <span style="color:#e07820"> Day Nursery</span>
    </div>
    <div style="color:#94a3b8;font-size:13px;margin-top:6px">Weekly Rota</div>
  </td></tr>
  <tr><td style="padding:28px 32px">
    <div style="font-size:20px;font-weight:700;color:#1e293b;margin-bottom:4px">Hi ${name.split(' ')[0]},</div>
    <div style="font-size:14px;color:#6b7280;margin-bottom:24px">Here's your rota for <strong>week commencing ${weekLabel}</strong>.</div>
    <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:8px;overflow:hidden">
      <thead>
        <tr style="background:#f8fafc">
          <th style="padding:10px 16px;text-align:left;font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.05em">Day</th>
          <th style="padding:10px 16px;text-align:left;font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.05em">Date</th>
          <th style="padding:10px 16px;text-align:left;font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.05em">Hours</th>
          <th style="padding:10px 16px;text-align:left;font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.05em">Room</th>
        </tr>
      </thead>
      <tbody>${rows || '<tr><td colspan="4" style="padding:16px;color:#9ca3af;text-align:center">No shifts scheduled this week</td></tr>'}</tbody>
    </table>
    <div style="margin-top:24px;text-align:center">
      <a href="https://hr.example-nursery.co.uk/my-shifts.html"
         style="display:inline-block;background:#4a9abf;color:#fff;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:600;font-size:14px">
        View My Shifts Online
      </a>
    </div>
  </td></tr>
  <tr><td style="background:#f8fafc;padding:20px 32px;border-top:1px solid #e5e7eb;text-align:center">
    <div style="font-size:12px;color:#9ca3af;line-height:1.6">
      Your Nursery | 123 Example Lane, Your Town, AB1 2CD<br>
      Office: 01234 567890 | info@example-nursery.co.uk<br>
      Mon–Fri 8:00am–6:00pm | Established 1990
    </div>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

// ── Room name normaliser (work_patterns uses short names) ─────────────────────
function normaliseRoomId(roomText, rooms) {
  if (!roomText) return null;
  const t = roomText.toLowerCase().replace(/[^a-z]/g, '');
  // Check if room name and pattern name share first 3 chars (handles "Babies"↔"Baby Room", "Preschool"↔"Pre-school")
  const r = rooms.find(r => {
    const rn = r.name.toLowerCase().replace(/[^a-z]/g, '');
    return rn.startsWith(t.substring(0,3)) || t.startsWith(rn.substring(0,3));
  });
  return r ? r.id : null;
}

// ── Ratio maths: AM/PM concurrency + age-band requirement ─────────────────────
// Nursery operates 08:00–18:00 with staggered staff shifts, so the binding
// constraint is the WORST-covered part of the day, not a flat daily headcount.
// We sample two representative peaks (mid-morning + mid-afternoon) and take the
// minimum concurrent cover — i.e. "AM shift vs PM shift", whichever is thinner.
const RATIO_AM_PEAK = '10:00';   // mid-morning: all rooms full, early staff in
const RATIO_PM_PEAK = '15:30';   // mid-afternoon: after lunch, some AM staff gone

function _hhmm(t) { return t ? String(t).substring(0, 5) : null; }
// Is this (non-absent) shift providing cover at clock time `hhmm`?
// A shift with no planned times is treated as full-day cover (present in both windows).
function _shiftCoversAt(s, hhmm) {
  if (s.is_absent || s.is_meeting) return false;
  const st = _hhmm(s.planned_start), en = _hhmm(s.planned_end);
  if (!st || !en) return true;
  return st <= hhmm && hhmm < en;
}
// Concurrent ratio-counting staff in each window + the binding minimum.
function windowPresence(shifts) {
  const cover = shifts.filter(s => !s.is_absent && !s.is_meeting);
  const am = cover.filter(s => _shiftCoversAt(s, RATIO_AM_PEAK)).length;
  const pm = cover.filter(s => _shiftCoversAt(s, RATIO_PM_PEAK)).length;
  return { am, pm, present: Math.min(am, pm), headcount: cover.length };
}

// Age-band staffing requirement for a room on a date, from the §55 booked register
// (child_bookings). Under-2 → 1:3, 2yr → 1:5, 3yr+ → 1:8. This is MORE accurate than
// capacity/ratio (which ignores age mix — e.g. 2yr-olds in pre-school need 1:5, not
// 1:8) and reflects who is actually booked in. Falls back to the room roster, then
// capacity, so it never silently regresses when the register is unseeded.
async function requiredForRoomDay(db, roomId, dateStr, room) {
  const { rows } = await db.query(`
    SELECT c.date_of_birth FROM child_bookings b JOIN children c ON c.id = b.child_id
    WHERE b.is_active = true AND b.room_id = $1
      AND COALESCE(c.is_active,true)=true AND COALESCE(c.is_demo,false)=false AND c.date_of_birth IS NOT NULL
      AND $2::date BETWEEN b.start_date AND COALESCE(b.end_date, DATE '2100-01-01')
      AND CASE EXTRACT(DOW FROM $2::date)::int
            WHEN 1 THEN b.mon WHEN 2 THEN b.tue WHEN 3 THEN b.wed WHEN 4 THEN b.thu WHEN 5 THEN b.fri ELSE false END
  `, [roomId, dateStr]);
  let src = 'bookings';
  let dobs = rows.map(r => r.date_of_birth);
  if (!dobs.length) {
    const { rows: rr } = await db.query(
      `SELECT date_of_birth FROM children
       WHERE room_id=$1 AND COALESCE(is_active,true)=true AND COALESCE(is_demo,false)=false AND date_of_birth IS NOT NULL`,
      [roomId]);
    dobs = rr.map(r => r.date_of_birth); src = dobs.length ? 'roster' : 'capacity';
  }
  let u2 = 0, t2 = 0, t3 = 0;
  for (const dob of dobs) { const b = ratioEngine.ageBandOn(dob, dateStr); if (b==='under2') u2++; else if (b==='two') t2++; else t3++; }
  // Use the CONFIGURED ratios (LADN policy: 2yr 1:4, stricter than statutory 1:5) so
  // the rota "needed" figure matches the Staffing-by-Week page + absence gatekeeper.
  const ratios = await ratioEngine.getRatios(db);
  let required = ratioEngine.requiredStaff({ under2: u2, two: t2, threePlus: t3 }, ratios);
  if (src === 'capacity' && room) required = Math.ceil((room.capacity||0)/(room.ratio_children_per_staff||4));
  return { booked: dobs.length, under2: u2, two: t2, threePlus: t3, required, source: src };
}

// ── Compute conflict flags for a day's shifts in a room ───────────────────────
// `required` (booking-based) may be supplied; otherwise falls back to capacity/ratio.
// Ratio breach is judged on AM/PM CONCURRENCY, not a flat daily headcount.
function computeDayConflicts(shifts, room, required) {
  const flags = [];
  const present = shifts.filter(s => !s.is_absent && !s.is_meeting);
  const req = (required != null) ? required : Math.ceil((room.capacity || 0) / (room.ratio_children_per_staff || 4));
  const { present: concurrent } = windowPresence(shifts);
  if (concurrent < req) flags.push('ratio_breach');
  const hasDsl = present.some(s => s.is_dsl || s.is_deputy_dsl);
  if (!hasDsl) flags.push('no_dsl');
  const hasFa = present.some(s => s.is_first_aider);
  if (!hasFa) flags.push('no_first_aider');
  return flags;
}

// ── POST /api/rota/auto-generate ─────────────────────────────────────────────
router.post('/auto-generate', checkFeature, managerOnly, async (req, res) => {
  const { week_start_date } = req.body;
  if (!week_start_date || !/^\d{4}-\d{2}-\d{2}$/.test(week_start_date)) {
    return res.status(400).json({ error: 'week_start_date required (YYYY-MM-DD Monday)' });
  }
  const ws = toWeekStart(week_start_date);
  if (ws !== week_start_date) {
    return res.status(400).json({ error: `${week_start_date} is not a Monday — use ${ws}` });
  }

  try {
    const db = getPool();

    // Idempotency guard
    const { rows: existing } = await db.query(
      "SELECT id FROM rota_weeks WHERE week_start = $1 AND status IN ('draft','published')", [ws]
    );
    if (existing.length) {
      return res.status(409).json({ error: 'rota_exists', week_id: existing[0].id, week_start: ws });
    }

    const { rows: rooms } = await db.query('SELECT * FROM rooms ORDER BY id');
    const { rows: staff } = await db.query(
      `SELECT s.*, s.is_dsl, s.is_deputy_dsl, s.is_first_aider, s.hourly_rate
       FROM staff s WHERE (s.is_active = true OR s.is_active IS NULL)`
    );

    // Get active work patterns for this week.
    //
    // b546 — the JOIN to staff is the fix for the leaver who would not leave. id 6 was
    // terminated on 11 Sep and their five staff_work_patterns rows have effective_to NULL,
    // so this query kept returning them and every generated week since has rostered them
    // Mon–Fri 12:00–18:00. The pattern's own effective_to is the right place to record
    // "this pattern ended", but it was never filled in, and the rota should not depend on
    // someone remembering to. Employment is the harder fact: a pattern cannot put a person
    // on the rota for a week that starts after their contract ended or before it began.
    const { rows: patterns } = await db.query(
      `SELECT p.* FROM staff_work_patterns p
         JOIN staff s ON s.id = p.staff_id
       WHERE (p.effective_to IS NULL OR p.effective_to >= $1)
         AND p.effective_from <= $2
         AND COALESCE(s.is_active, true) = true
         AND (s.contract_end   IS NULL OR s.contract_end   >= $1)
         AND (s.contract_start IS NULL OR s.contract_start <= $2)
         AND COALESCE(s.terminated, false) = false
         AND (s.termination_date IS NULL OR s.termination_date >= $1)
         AND COALESCE(s.is_demo, false) = false`,
      [ws, ws]
    );

    const weekEnd = new Date(ws + 'T00:00:00Z');
    weekEnd.setUTCDate(weekEnd.getUTCDate() + 4); // Friday
    const weekEndStr = weekEnd.toISOString().split('T')[0];

    // b546 — absence now comes from BOTH tables through one helper. This used to read
    // `absence_requests` alone, which meant the ~2,770 BrightHR-only rows in ladn.hr_absences
    // (including everything the nightly BrightHR sync brings in) never reached the rota:
    // a week generated for someone already booked off in BrightHR showed them present and
    // counted them in ratio. src/lib/rota-absence-sync.js holds the two-table precedence
    // (a Wren request wins over a BrightHR row for the same staff member and start date),
    // the same precedence /api/absence/all and bradford-factor.js already use.
    const absenceByStaff = await absenceSync.absenceDaysInRange(db, ws, weekEndStr);
    const absenceMap = {};
    for (const [staffId, days] of absenceByStaff) absenceMap[staffId] = new Set(days.keys());

    // Bank/public holidays in this week + each staff member's pattern handling
    // ('works' = normal shift; 'deducted'/'not_deducted' = off that day).
    const { rows: bankHolRows } = await db.query(
      'SELECT holiday_date, name FROM bank_holidays WHERE holiday_date BETWEEN $1 AND $2', [ws, weekEndStr]
    );
    const bankHols = {};
    for (const h of bankHolRows) bankHols[new Date(h.holiday_date).toISOString().split('T')[0]] = h.name;
    const { rows: phhRows } = await db.query(
      `SELECT s.id AS staff_id, wp.public_holiday_handling
       FROM staff s JOIN work_patterns wp ON wp.id = s.work_pattern_id`
    );
    const phhMap = {};
    for (const r of phhRows) phhMap[r.staff_id] = r.public_holiday_handling;

    // Create the rota week
    const { rows: weekRows } = await db.query(
      `INSERT INTO rota_weeks (week_start, status, generated_from_pattern_at, created_at)
       VALUES ($1, 'draft', NOW(), NOW()) RETURNING id`,
      [ws]
    );
    const weekId = weekRows[0].id;

    const staffById = {};
    for (const s of staff) staffById[s.id] = s;

    let shiftCount = 0;
    const skippedLeavers = [];   // b567 — reported, not silently dropped
    const conflictsByDay = {}; // dayISO -> { roomId -> [shifts] }

    // Distinct person-per-day: a staff member may have overlapping effective ranges
    // for the same weekday. Keep exactly ONE pattern per (staff_id, day_of_week) —
    // the LATEST effective_from — so we never emit two shift rows for one person/day
    // (which would also violate the rota_shifts (week, staff, date) unique index).
    const patByStaffDay = new Map();
    for (const pat of patterns) {
      const key = `${pat.staff_id}-${pat.day_of_week}`;
      const prev = patByStaffDay.get(key);
      if (!prev || String(pat.effective_from) > String(prev.effective_from)) patByStaffDay.set(key, pat);
    }
    const dedupedPatterns = [...patByStaffDay.values()];

    // Generate shifts for each staff / day_of_week
    for (const pat of dedupedPatterns) {
      if (pat.is_off) continue; // off day — no shift row
      // day_of_week in patterns: 0=Mon, 4=Fri
      const shiftDate = new Date(ws + 'T00:00:00Z');
      shiftDate.setUTCDate(shiftDate.getUTCDate() + pat.day_of_week);
      const shiftDateStr = shiftDate.toISOString().split('T')[0];

      // b521 — a work-pattern row may carry no `room` text at all (the BrightHR
      // sync derives patterns from contracted hours and the customer API has no
      // rota/room endpoint, so `room` is left NULL; a pattern typed in by hand can
      // leave it blank too). normaliseRoomId(null) is null, which used to produce a
      // shift belonging to no room — and the week grid groups by room, so that
      // person vanished from the rota entirely. Fall back to the room on the staff
      // record, which is where the rest of Wren already asks "which room is this
      // person in". Still null only when the staff record has no room either.
      const roomId = normaliseRoomId(pat.room, rooms)
                  || (staffById[pat.staff_id] && staffById[pat.staff_id].room_id) || null;
      const onLeave = !!(absenceMap[pat.staff_id] && absenceMap[pat.staff_id].has(shiftDateStr));
      // Bank-holiday handling from the staff member's assigned pattern.
      const holName = bankHols[shiftDateStr];
      const holOff  = !!holName && (phhMap[pat.staff_id] || 'not_deducted') !== 'works';
      const isAbsent = onLeave || holOff;
      const note = holOff ? ('Bank holiday: ' + holName) : null;
      const staffRec = staffById[pat.staff_id] || {};

      // b567 — somebody who leaves on the WEDNESDAY should not be rostered on the
      // Thursday. The query above filters at week level because a pattern is a
      // weekly thing; the leaving date is a daily one, so it is checked per shift.
      const leaveOn = staffRec.termination_date ? ymd(staffRec.termination_date) : null;
      const contractEnds = staffRec.contract_end ? ymd(staffRec.contract_end) : null;
      if ((leaveOn && shiftDateStr > leaveOn) || (contractEnds && shiftDateStr > contractEnds)) {
        skippedLeavers.push({ staff_id: pat.staff_id, shift_date: shiftDateStr,
                              reason: leaveOn && shiftDateStr > leaveOn ? 'after_termination_date' : 'after_contract_end' });
        continue;
      }

      // b546 — carry the lunch START through from the pattern. The column is new on both
      // tables (staffing review §9 item 7: "Lunch times aren't recorded"). Where the
      // pattern does not say, leave it NULL rather than guessing: src/lib/offratio.js only
      // deducts a break slot by slot when it knows when the break falls, and inventing a
      // midday default would quietly move a room in and out of ratio on made-up data.
      const breakMins = pat.lunch_break_minutes != null ? pat.lunch_break_minutes : 60;
      const { rows } = await db.query(
        `INSERT INTO rota_shifts
           (rota_week_id, staff_id, shift_date, day_of_week, planned_start, planned_end,
            room_id, break_mins, break_start, is_absent, notes, source, conflict_flags, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pattern','[]',NOW()) RETURNING id`,
        [weekId, pat.staff_id, shiftDateStr, pat.day_of_week,
         pat.shift_start || null, pat.shift_end || null,
         // Lunch = 1h UNPAID for everyone (business rule) — default 60 when unset.
         roomId, breakMins, pat.break_start || null, isAbsent, note]
      );
      shiftCount++;

      // Collect for conflict computation
      if (!conflictsByDay[shiftDateStr]) conflictsByDay[shiftDateStr] = {};
      if (roomId) {
        if (!conflictsByDay[shiftDateStr][roomId]) conflictsByDay[shiftDateStr][roomId] = [];
        conflictsByDay[shiftDateStr][roomId].push({ ...staffRec, is_absent: isAbsent });
      }
    }

    // Compute and store conflict_flags per shift
    for (const [dateStr, roomGroups] of Object.entries(conflictsByDay)) {
      for (const [roomId, dayShifts] of Object.entries(roomGroups)) {
        const room = rooms.find(r => r.id === parseInt(roomId));
        if (!room) continue;
        const flags = computeDayConflicts(dayShifts, room);
        if (flags.length) {
          await db.query(
            `UPDATE rota_shifts SET conflict_flags = $1
             WHERE rota_week_id = $2 AND shift_date = $3 AND room_id = $4`,
            [JSON.stringify(flags), weekId, dateStr, roomId]
          );
        }
      }
    }

    res.json({ ok: true, week_id: weekId, week_start: ws, shifts_created: shiftCount,
               skipped_leavers: skippedLeavers,      // b567 — who was left off, and why
               caps: await capsPayload(db, ws) });   // b567 — figures only, never a block
  } catch (err) {
    console.error('rota /auto-generate error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/rota/shifts/move — drag-drop shift move ────────────────────────
router.post('/shifts/move', checkFeature, managerOnly, async (req, res) => {
  const { shift_id, new_day, new_staff_id, new_room_id, new_start, new_end } = req.body;
  if (!shift_id || new_day == null) {
    return res.status(400).json({ error: 'shift_id and new_day required' });
  }

  try {
    const db = getPool();
    const { rows: shiftRows } = await db.query(
      `SELECT rs.*, rw.week_start, rw.published_at AS week_published_at FROM rota_shifts rs
       JOIN rota_weeks rw ON rw.id = rs.rota_week_id
       WHERE rs.id = $1`, [shift_id]
    );
    if (!shiftRows.length) return res.status(404).json({ error: 'Shift not found' });
    const shift = shiftRows[0];
    const b712 = await b712On();
    if (b712 && shift.week_published_at) return res.status(409).json(PUBLISHED_LOCK);   // b712

    // Compute new date from week_start + new_day (0=Mon)
    const wsStr = shift.week_start instanceof Date
      ? shift.week_start.toISOString().split('T')[0]
      : String(shift.week_start).substring(0, 10);
    const newDate = new Date(wsStr + 'T00:00:00Z');
    newDate.setUTCDate(newDate.getUTCDate() + new_day);
    const newDateStr = newDate.toISOString().split('T')[0];

    const updates = {
      shift_date: newDateStr,
      day_of_week: new_day,
      staff_id: new_staff_id || shift.staff_id,
      room_id: new_room_id !== undefined ? new_room_id : shift.room_id,
      planned_start: new_start || shift.planned_start,
      planned_end: new_end || shift.planned_end
    };

    // Remove any existing shift at the target slot to avoid unique constraint violation.
    // b192: "slot" now means (date × AM/PM/FULL), not the whole date — moving an AM
    // shift onto a date that already has a PM shift must NOT wipe the PM.
    await db.query(
      `DELETE FROM rota_shifts WHERE rota_week_id=$1 AND staff_id=$2 AND shift_date=$3
         AND ${SLOT_EXPR} = $5 AND id!=$4`,
      [shift.rota_week_id, updates.staff_id, updates.shift_date, shift_id, shiftTypes.slotOf(shift.label)]
    );
    await db.query(
      `UPDATE rota_shifts SET
         shift_date=$1, day_of_week=$2, staff_id=$3, room_id=$4,
         planned_start=$5, planned_end=$6, source='manual'
       WHERE id=$7`,
      [updates.shift_date, updates.day_of_week, updates.staff_id,
       updates.room_id, updates.planned_start, updates.planned_end, shift_id]
    );

    // b712 — lunch cover was planned for where the shift was; it does not travel with it.
    if (b712) await db.query(`UPDATE rota_shifts SET covers = '[]'::jsonb WHERE id = $1`, [shift_id]).catch(() => {});
    if (b712) await rotaBuilder.recordEdits(db, wsStr, req.user.id, req.body.reason);

    // Recompute conflicts for affected days/rooms
    const { rows: rooms } = await db.query('SELECT * FROM rooms ORDER BY id');
    const { rows: staff } = await db.query('SELECT * FROM staff WHERE is_active=true');
    const staffById = {};
    for (const s of staff) staffById[s.id] = s;

    const oldDateStr = shift.shift_date instanceof Date
      ? shift.shift_date.toISOString().split('T')[0]
      : String(shift.shift_date).substring(0, 10);
    const affectedDays = new Set([oldDateStr, newDateStr]);
    for (const dateStr of affectedDays) {
      const { rows: dayShifts } = await db.query(
        `SELECT rs.*, s.is_dsl, s.is_deputy_dsl, s.is_first_aider
         FROM rota_shifts rs JOIN staff s ON s.id=rs.staff_id
         WHERE rs.rota_week_id=$1 AND rs.shift_date=$2`,
        [shift.rota_week_id, dateStr]
      );
      const byRoom = {};
      for (const ds of dayShifts) {
        if (!byRoom[ds.room_id]) byRoom[ds.room_id] = [];
        byRoom[ds.room_id].push(ds);
      }
      for (const [roomId, dayShiftsForRoom] of Object.entries(byRoom)) {
        const room = rooms.find(r => r.id === parseInt(roomId));
        if (!room) continue;
        const flags = computeDayConflicts(dayShiftsForRoom, room);
        await db.query(
          `UPDATE rota_shifts SET conflict_flags=$1
           WHERE rota_week_id=$2 AND shift_date=$3 AND room_id=$4`,
          [JSON.stringify(flags), shift.rota_week_id, dateStr, parseInt(roomId)]
        );
      }
    }

    // Return updated week data for UI refresh
    const { rows: updatedShifts } = await db.query(
      `SELECT rs.*, r.name AS room_name, s.first_name, s.last_name
       FROM rota_shifts rs
       LEFT JOIN rooms r ON r.id=rs.room_id
       LEFT JOIN staff s ON s.id=rs.staff_id
       WHERE rs.rota_week_id=$1 ORDER BY rs.shift_date, rs.staff_id`,
      [shift.rota_week_id]
    );

    res.json({ ok: true, shifts: updatedShifts,
               caps: await capsPayload(db, wsStr) });   // b567 — figures only, never a block
  } catch (err) {
    console.error('rota /shifts/move error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /api/rota/weeks/:id/publish ─────────────────────────────────────────
router.put('/weeks/:id/publish', checkFeature, managerOnly, async (req, res) => {
  try {
    const db = getPool();
    const weekId = parseInt(req.params.id);
    const { rows: weekRows } = await db.query('SELECT * FROM rota_weeks WHERE id=$1', [weekId]);
    if (!weekRows.length) return res.status(404).json({ error: 'Week not found' });
    const week = weekRows[0];
    const ws = week.week_start.toISOString ? week.week_start.toISOString().split('T')[0] : week.week_start;

    // b567 — the same cap gate as POST /week/:date/publish. Roost publishes through
    // THIS route and HR through that one; a gate on only one of them is no gate.
    const gate = await capGate(db, ws, req, req.body || {});
    if (gate.blocked) return res.status(409).json(gate.payload);

    if (await b712On()) await rotaBuilder.recordEdits(db, ws, req.user.id);
    await db.query(
      "UPDATE rota_weeks SET status='published', published_at=NOW(), published_by=$1 WHERE id=$2",
      [req.user.id, weekId]
    );
    if (gate.override) await logCapOverride(db, weekId, ws, req.user, gate.override_reason, gate.over);
    let published = null;
    try { published = await afterPublish(db, weekId, ws, req); } catch (e) { console.error('rota afterPublish error:', e.message); }

    const { rows: shifts } = await db.query(
      `SELECT rs.*, s.first_name, s.last_name, s.email, r.name AS room_name
       FROM rota_shifts rs
       JOIN staff s ON s.id=rs.staff_id
       LEFT JOIN rooms r ON r.id=rs.room_id
       WHERE rs.rota_week_id=$1 ORDER BY rs.staff_id, rs.shift_date`, [weekId]
    );

    const byStaff = {};
    for (const row of shifts) {
      if (!byStaff[row.staff_id]) {
        byStaff[row.staff_id] = { name: `${row.first_name} ${row.last_name}`, email: row.email, shifts: [] };
      }
      byStaff[row.staff_id].shifts.push(row);
    }

    const weekLabel = new Date(ws + 'T00:00:00Z').toLocaleDateString('en-GB',
      { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    const { sent, failed, smtpOk } = await emailRota(byStaff, weekLabel, (id, d) => d.email);

    res.json({ ok: true, week_id: weekId, week_start: ws, sent: sent.length, failed: failed.length, smtp: smtpOk, publication: published,
               cap_override: gate.override ? { reason: gate.override_reason, room_days: gate.over.length } : undefined });
  } catch (err) {
    console.error('rota PUT /weeks/:id/publish error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/rota/calendar.ics — iCal feed (published shifts) ─────────────────
router.get('/calendar.ics', async (req, res) => {
  try {
    const { token, staff_id } = req.query;
    const db = getPool();

    let staffId = null;
    if (token) {
      const { rows } = await db.query(
        // task 768: a leaver's link stops
        "SELECT t.entity_id FROM calendar_feed_tokens t WHERE t.token=$1 AND t.scope='rota' AND t.entity_type='staff' AND EXISTS (SELECT 1 FROM staff s WHERE s.id = t.entity_id AND s.is_active = true)",
        [token]
      );
      if (!rows.length) return res.status(403).send('Invalid token');
      staffId = rows[0].entity_id;
    } else if (staff_id && req.user) {
      staffId = parseInt(staff_id);
      // 29 Oct: anyone could pull any colleague's personal shift feed; your own, or a manager.
      if (staffId !== Number(req.user.id) && !hasRole(req.user, ['manager', 'deputy_manager', 'admin'])) {
        return res.status(403).send('Not your calendar');
      }
    } else {
      return res.status(401).send('token or auth required');
    }

    const today = new Date();
    const from = new Date(today); from.setDate(from.getDate() - 7);
    const to = new Date(today); to.setDate(to.getDate() + 56);

    const { rows: shifts } = await db.query(
      `SELECT rs.shift_date, rs.planned_start, rs.planned_end, rs.break_mins,
              r.name AS room_name, s.first_name, s.last_name
       FROM rota_shifts rs
       JOIN rota_weeks rw ON rw.id = rs.rota_week_id
       LEFT JOIN rooms r ON r.id = rs.room_id
       JOIN staff s ON s.id = rs.staff_id
       WHERE rs.staff_id = $1
         AND rw.status = 'published'
         AND rs.shift_date >= $2 AND rs.shift_date <= $3
         AND rs.is_absent = false
       ORDER BY rs.shift_date`,
      [staffId, from.toISOString().split('T')[0], to.toISOString().split('T')[0]]
    );

    const icalLines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Your Nursery//Wren Rota//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      `X-WR-CALNAME:Wren Rota`,
      `X-WR-TIMEZONE:Europe/London`,
    ];

    for (const s of shifts) {
      const dateStr = s.shift_date.toISOString ? s.shift_date.toISOString().split('T')[0] : s.shift_date;
      const dtStamp = dateStr.replace(/-/g, '');
      const startHH = s.planned_start ? String(s.planned_start).substring(0,5).replace(':','') : '0900';
      const endHH = s.planned_end   ? String(s.planned_end).substring(0,5).replace(':','')   : '1700';
      const roomNote = s.room_name ? ` (${s.room_name})` : '';
      icalLines.push(
        'BEGIN:VEVENT',
        `UID:wren-rota-${staffId}-${dtStamp}@example-nursery.co.uk`,
        `DTSTAMP:${new Date().toISOString().replace(/[-:.]/g,'').substring(0,15)}Z`,
        `DTSTART;TZID=Europe/London:${dtStamp}T${startHH}00`,
        `DTEND;TZID=Europe/London:${dtStamp}T${endHH}00`,
        `SUMMARY:Shift${roomNote}`,
        `DESCRIPTION:${ownName('Your Nursery')}\\nRoom: ${s.room_name || 'Any'}\\nBreak: ${s.break_mins || 30} mins`,
        `LOCATION:123 Example Lane\\, Ealing\\, AB1 2CD`,
        'END:VEVENT'
      );
    }
    icalLines.push('END:VCALENDAR');

    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="rota-${staffId}.ics"`);
    res.send(icalLines.join('\r\n'));
  } catch (err) {
    console.error('rota /calendar.ics error:', err.message);
    res.status(500).send('Error generating calendar');
  }
});

// ── GET /api/rota/week/:date/conflicts — per-day conflict summary ─────────────
router.get('/week/:date/conflicts', async (req, res) => {
  try {
    const ws = toWeekStart(req.params.date);
    const db = getPool();

    const { rows: rooms } = await db.query('SELECT * FROM rooms ORDER BY id');

    const { rows: weekRows } = await db.query('SELECT id FROM rota_weeks WHERE week_start=$1', [ws]);
    const weekId = weekRows.length ? weekRows[0].id : null;

    // Shifts (with planned times so we can judge AM/PM concurrency, not flat headcount).
    let shifts = [];
    if (weekId) {
      const r = await db.query(
        `SELECT rs.shift_date, rs.room_id, rs.planned_start, rs.planned_end,
                rs.is_absent, rs.is_meeting, rs.is_open, rs.staff_id,
                s.is_dsl, s.is_deputy_dsl, s.is_first_aider
         FROM rota_shifts rs JOIN staff s ON s.id=rs.staff_id
         WHERE rs.rota_week_id=$1 AND COALESCE(s.is_demo, false) = false`, [weekId]);
      shifts = r.rows;
    }

    // Index shifts by date × room
    const byDayRoom = {};
    for (const s of shifts) {
      if (s.is_open || !s.staff_id || !s.room_id) continue;   // open/unassigned don't count in ratio
      const d = s.shift_date.toISOString ? s.shift_date.toISOString().split('T')[0] : s.shift_date;
      (byDayRoom[d] = byDayRoom[d] || {});
      (byDayRoom[d][s.room_id] = byDayRoom[d][s.room_id] || []).push(s);
    }

    // Emit for EVERY room × Mon–Fri (so a room with zero staff still shows a breach
    // when children are booked). Required is booking + age-band based; present is the
    // worse of AM/PM concurrency.
    const out = {};
    for (let i = 0; i < 5; i++) {
      const date = addDaysStr(ws, i);
      out[date] = {};
      for (const room of rooms) {
        const dayShifts = (byDayRoom[date] && byDayRoom[date][room.id]) || [];
        const req = await requiredForRoomDay(db, room.id, date, room);
        const win = windowPresence(dayShifts);
        out[date][room.id] = {
          room_name: room.name,
          booked: req.booked,
          required: req.required,
          required_source: req.source,
          present: win.present,          // binding = min(AM, PM)
          am_present: win.am,
          pm_present: win.pm,
          headcount: win.headcount,
          ratio: room.ratio_children_per_staff,
          flags: computeDayConflicts(dayShifts, room, req.required),
        };
      }
    }
    res.json({ conflicts: out });
  } catch (err) {
    console.error('rota /conflicts error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/rota/week/:date/wage-summary ────────────────────────────────────
// PROMPT 35 (2026-06-30): wage £ totals are pay data → manager-only. managerOnly
// (incl. deputy) still gates rota planning; requireSalaryView excludes deputy here.
router.get('/week/:date/wage-summary', managerOnly, requireSalaryView, async (req, res) => {
  try {
    const ws = toWeekStart(req.params.date);
    const db = getPool();

    const { rows: weekRows } = await db.query('SELECT id FROM rota_weeks WHERE week_start=$1', [ws]);
    if (!weekRows.length) return res.json({ total: 0, by_day: {}, by_staff: {}, total_hours: 0, hours_by_day: {}, total_days: 0 });
    const weekId = weekRows[0].id;

    const { rows: shifts } = await db.query(
      `SELECT rs.shift_date, rs.planned_start, rs.planned_end, rs.break_mins, rs.label,
              rs.is_absent, s.id AS staff_id, s.first_name, s.last_name, s.hourly_rate
       FROM rota_shifts rs JOIN staff s ON s.id=rs.staff_id
       WHERE rs.rota_week_id=$1 AND rs.is_absent=false AND COALESCE(s.is_demo, false) = false
       ORDER BY rs.shift_date, rs.staff_id`,
      [weekId]
    );

    let total = 0;
    const byDay = {};
    const byStaff = {};
    // EyMan/BrightHR parity: surface scheduled HOURS alongside cost. Hours are computed
    // for ALL non-absent shifts (even where hourly_rate is missing) so the headline
    // staff-hours figure is complete; cost only counts shifts that have a rate.
    let totalHours = 0;
    const hoursByDay = {};
    // b192: DAYS worked per staff member. An AM and a PM on the same date is ONE
    // day, so this is a Set of dates — never a shift-row count.
    const daysByStaff = {};

    for (const s of shifts) {
      if (!s.planned_start || !s.planned_end) continue;
      const [sh, sm] = String(s.planned_start).split(':').map(Number);
      const [eh, em] = String(s.planned_end).split(':').map(Number);
      const mins = (eh * 60 + em) - (sh * 60 + sm) - (s.break_mins || 0);
      const hours = Math.max(0, mins / 60);
      const rate = parseFloat(s.hourly_rate);
      const cost = hours * (isFinite(rate) ? rate : 0);

      const d = s.shift_date.toISOString ? s.shift_date.toISOString().split('T')[0] : s.shift_date;
      hoursByDay[d] = (hoursByDay[d] || 0) + hours;
      totalHours += hours;

      const key = `${s.staff_id}`;
      if (!byStaff[key]) byStaff[key] = { name: `${s.first_name} ${s.last_name}`, hourly_rate: s.hourly_rate, total: 0, hours: 0, days: 0 };
      (daysByStaff[key] = daysByStaff[key] || new Set()).add(d);
      byStaff[key].hours += hours;
      if (!s.hourly_rate) continue;   // cost requires a rate; hours already counted above
      byDay[d] = (byDay[d] || 0) + cost;
      byStaff[key].total += cost;
      total += cost;
    }
    // round per-staff/per-day hours for clean display
    for (const k in byStaff) byStaff[k].hours = Math.round(byStaff[k].hours * 100) / 100;
    for (const k in byStaff) byStaff[k].days = daysByStaff[k] ? daysByStaff[k].size : 0;
    for (const d in hoursByDay) hoursByDay[d] = Math.round(hoursByDay[d] * 100) / 100;
    // Total staff-days across the week (AM+PM on one date = 1 for that person).
    const totalDays = Object.values(byStaff).reduce((a, s) => a + s.days, 0);

    const totalRounded = Math.round(total * 100) / 100;
    const totalHoursRounded = Math.round(totalHours * 100) / 100;
    const { rows: wk } = await db.query('SELECT budget, name FROM rota_weeks WHERE id=$1', [weekId]);
    const budget = wk.length && wk[0].budget != null ? parseFloat(wk[0].budget) : null;
    const variance = budget != null ? Math.round((budget - totalRounded) * 100) / 100 : null;

    // Weekly income estimate: trailing 3 complete months of billed invoices ÷ 4.333
    // weeks/month. Lets managers weigh the week's wage bill against revenue at a
    // glance. (Full income modelling incl. LA funding lives in the forecast report.)
    let weeklyIncome = null, wagePctIncome = null;
    try {
      const { rows: inc } = await db.query(`
        SELECT COALESCE(SUM(amount_pence),0) AS pence, COUNT(DISTINCT (period_year,period_month)) AS months
        FROM invoices
        WHERE COALESCE(credit_note_for_id,0)=0 AND period_year IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM children dc WHERE dc.id = invoices.child_id AND COALESCE(dc.is_demo, false))  -- b484 port: demo child never money
          AND make_date(period_year, period_month, 1) >= (date_trunc('month', CURRENT_DATE) - INTERVAL '3 months')
          AND make_date(period_year, period_month, 1) <  date_trunc('month', CURRENT_DATE)`);
      const months = parseInt(inc[0].months) || 0;
      if (months > 0) {
        const monthlyAvg = (parseInt(inc[0].pence) / 100) / months;
        weeklyIncome = Math.round((monthlyAvg / 4.333) * 100) / 100;
        wagePctIncome = weeklyIncome > 0 ? Math.round((totalRounded / weeklyIncome) * 1000) / 10 : null;
      }
    } catch (e) { /* income optional — never block the wage summary */ }

    res.json({
      total: totalRounded, by_day: byDay, by_staff: byStaff,
      total_hours: totalHoursRounded, hours_by_day: hoursByDay,
      total_days: totalDays,        // b192 — staff-days, AM+PM on one date counts once
      budget, variance,
      over_budget: budget != null ? totalRounded > budget : null,
      weekly_income: weeklyIncome,
      wage_pct_income: wagePctIncome,
      name: wk.length ? wk[0].name : null,
    });
  } catch (err) {
    console.error('rota /wage-summary error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ════════════════════════════════════════════════════════════════════════════
// PROMPT 30 — BrightHR-parity additions (copy rota, budget/cost, settings,
//   accept/decline, open shifts, live ratio check, staff notifications).
//   ADDITIVE — all new endpoints; no existing route modified or duplicated.
// ════════════════════════════════════════════════════════════════════════════

// ── Date helpers (UTC, consistent with toWeekStart above) ────────────────────
function ymd(d) { return d instanceof Date ? d.toISOString().split('T')[0] : String(d).substring(0, 10); }
function addDaysStr(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().split('T')[0];
}
function daysBetweenStr(a, b) {
  return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
}
function fmtT(t) { return t ? String(t).substring(0, 5) : '—'; }

// ── Rota settings (stored as one JSON blob in settings) ─────────────────
const DEFAULT_ROTA_SETTINGS = {
  default_view: 'table',              // table | timeline | dragdrop
  restricted_permissions: false,      // only author/admin may edit (advisory flag surfaced to UI)
  hide_labels_from_employees: false,  // strip shift labels/colours on staff-facing views
  accept_decline_staff: [],           // staff_ids whose new shifts require accept/decline
  open_shifts_enabled: true,          // allow managers to post open (unassigned) shifts
  staff_see_whole_rota: false,        // 1827: staff see their own hours only; true = the whole published rota, read only
  // b567 — the cap keys live in this same blob (one settings row for the rota, not
  // two). Their defaults are owned by src/lib/rota-caps.js so the lib and the route
  // cannot disagree about what "off" means. All of them default OFF.
  ...rotaCaps.CAP_DEFAULTS,
};
async function getRotaSettings(db) {
  try {
    const { rows } = await db.query("SELECT value FROM settings WHERE key='rota_settings'");
    if (rows.length && rows[0].value) return { ...DEFAULT_ROTA_SETTINGS, ...JSON.parse(rows[0].value) };
  } catch (e) { /* fall through to defaults */ }
  return { ...DEFAULT_ROTA_SETTINGS };
}

// GET /api/rota/settings — readable by any authed user (staff UIs need default_view etc.)
router.get('/settings', async (req, res) => {
  try {
    const db = getPool();
    const settings = await getRotaSettings(db);
    // b567 — ratios_rounding is its own settings row (services/ratio-engine owns it),
    // but it is edited on the same panel, so it is reported here too. Additive: every
    // existing key is unchanged.
    const ratios = await ratioEngine.getRatios(db);
    res.json({ ...settings, ratios_rounding: ratios.rounding || 'per_band' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/shift-types', async (req, res) => {
  try {
    const db = getPool();
    res.json({
      types: shiftTypes.SHIFT_TYPES,
      defaults: await shiftTypes.getShiftTypeDefaults(db),
      slot_aware: await hasSlotColumn(db),   // false = AM+PM on one date not yet migrated in
    });
  } catch (err) {
    console.error('rota /shift-types error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/rota/shift-types — manager only. Body: { Day:{start,end,break_mins}, AM:{…}, PM:{…} }
router.post('/shift-types', checkFeature, managerOnly, async (req, res) => {
  try {
    const db = getPool();
    const saved = await shiftTypes.saveShiftTypeDefaults(db, req.body || {}, req.user.id);
    res.json({ ok: true, defaults: saved });
  } catch (err) {
    console.error('rota /shift-types save error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/rota/break-warnings — shifts whose break_mins disagrees with their shift
// type's default. WARN ONLY (b192 req 4) — nothing here ever writes a correction.
// ── GET /api/rota/week/:date/young-worker-warnings ──────────────────────────
// b317 (2026-09-11): most childcare apprentices are 16 or 17 when they start,
// and a worker under 18 has TIGHTER limits than an adult — 8 hours a day and 40
// a week, a 30-minute break after four and a half hours, 12 hours' rest between
// days and 48 in the week (Working Time Regulations 1998, regs 5A, 12(4), 10(2),
// 11(3)). The rota had no idea: a nine-hour day for a sixteen-year-old saved
// exactly like anyone else's.
//
// WARN ONLY, like /break-warnings and /break-drift beside it. Nothing here
// refuses to save a shift or edits one — a manager may have a reason, and a rota
// that silently rewrites the week is worse than one that asks. The limits, the
// arithmetic and the wording all live in src/lib/otj-rules.js so the same
// sentences appear wherever they are shown.
//
// Manager-only: this reads dates of birth. It returns the AGE and the warning,
// never the date itself.
// pg hands back a DATE as a LOCAL-midnight JS Date. toISOString() on that is a
// day early wherever the container is not UTC (memory: pg DATE -> ymd trap), and
// this router's own ymd() at the foot of the file does exactly that. Reading the
// local parts is correct under any TZ, so the warnings do not quietly move a day
// if TZ is ever set on the container.
function ywYmd(d) {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  const p2 = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

router.get('/week/:date/young-worker-warnings', managerOnly, async (req, res) => {
  try {
    const ws = toWeekStart(req.params.date);
    const db = getPool();

    const { rows: weekRows } = await db.query('SELECT id FROM rota_weeks WHERE week_start=$1', [ws]);
    if (!weekRows.length) {
      return res.json({ week_start: ws, count: 0, staff: [], limits: otjRules.YOUNG_WORKER,
                        note: 'No rota week exists for that date yet.' });
    }

    // Under-18 AT ANY POINT IN THIS WEEK, not "under 18 today": a rota drawn in
    // March for July must judge the shift by the age on the day it is worked,
    // and somebody turning 18 mid-week stops being a young worker mid-week.
    const { rows } = await db.query(`
      SELECT rs.id, rs.staff_id, rs.shift_date, rs.planned_start::text AS planned_start,
             rs.planned_end::text AS planned_end, rs.break_mins, rs.is_absent, rs.label,
             s.first_name, s.last_name, s.date_of_birth
        FROM rota_shifts rs
        JOIN staff s ON s.id = rs.staff_id
       WHERE rs.rota_week_id = $1
         AND rs.is_open IS NOT TRUE
         AND COALESCE(s.is_demo, false) = false
         AND s.date_of_birth IS NOT NULL
         AND s.date_of_birth > ($2::date - INTERVAL '18 years')
       ORDER BY rs.staff_id, rs.shift_date, rs.planned_start`, [weekRows[0].id, ws]);

    const byStaff = new Map();
    for (const r of rows) {
      if (!byStaff.has(r.staff_id)) byStaff.set(r.staff_id, { staff: r, shifts: [] });
      byStaff.get(r.staff_id).shifts.push(r);
    }

    const out = [];
    let total = 0;
    for (const { staff, shifts } of byStaff.values()) {
      const dob = ywYmd(staff.date_of_birth);
      // Only the days on which they are still under 18 are judged.
      // shift_date arrives as a JS Date; the rules lib works in 'YYYY-MM-DD'
      // strings, so normalise here rather than letting String(Date) through —
      // that would hand it "Mon Sep 14 2026 …" and every date test would fail
      // silently rather than loudly.
      const inScope = shifts
        .map(sh => Object.assign({}, sh, { shift_date: ywYmd(sh.shift_date) }))
        .filter(sh => otjRules.isYoungWorkerOn(dob, sh.shift_date));
      if (!inScope.length) continue;
      const warnings = otjRules.youngWorkerWarnings(inScope, ws);
      if (!warnings.length) continue;
      total += warnings.length;
      out.push({
        staff_id: staff.staff_id,
        staff_name: `${staff.first_name} ${staff.last_name}`,
        age: otjRules.ageOn(dob, ws),
        warnings,
      });
    }

    res.json({
      week_start: ws, count: total, staff: out, limits: otjRules.YOUNG_WORKER,
      note: total
        ? 'Warnings only — nothing has been changed. Staff with no date of birth on file cannot be checked.'
        : 'No young-worker limits are breached in this week. Staff with no date of birth on file cannot be checked.',
    });
  } catch (err) {
    console.error('rota /young-worker-warnings error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/break-warnings', managerOnly, async (req, res) => {
  try {
    const db = getPool();
    const defaults = await shiftTypes.getShiftTypeDefaults(db);
    const params = [];
    let where = 'WHERE COALESCE(s.is_demo, false) = false';
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.week || ''))) {
      params.push(toWeekStart(req.query.week));
      where += ' AND rw.week_start = $1::date';
    }
    const { rows } = await db.query(`
      SELECT rs.id, rs.staff_id, rs.shift_date, rs.label, rs.break_mins,
             rs.planned_start::text AS planned_start, rs.planned_end::text AS planned_end,
             s.first_name, s.last_name
        FROM rota_shifts rs
        JOIN rota_weeks rw ON rw.id = rs.rota_week_id
        LEFT JOIN staff s ON s.id = rs.staff_id
        ${where}
       ORDER BY rs.shift_date, rs.staff_id`, params);

    const warnings = [];
    for (const r of rows) {
      const w = shiftTypes.breakWarning(r.label, r.break_mins, defaults);
      if (!w) continue;
      warnings.push({
        shift_id: r.id, staff_id: r.staff_id,
        staff_name: r.first_name ? `${r.first_name} ${r.last_name}` : null,
        shift_date: ymd(r.shift_date), shift_type: r.label,
        times: `${fmtT(r.planned_start)}–${fmtT(r.planned_end)}`,
        break_mins: w.actual, expected_break_mins: w.expected,
      });
    }
    res.json({ count: warnings.length, warnings, defaults });
  } catch (err) {
    console.error('rota /break-warnings error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── b189: NAMED shift patterns ───────────────────────────────────────────────
// GET is open to any authed user — a practitioner looking at their own rota should
// be able to see that Tuesday is an "Early", not just "07:45".
router.get('/shift-patterns', async (req, res) => {
  try {
    const db = getPool();
    const includeInactive = String(req.query.all || '') === '1';
    const patterns = await shiftPatterns.listPatterns(db, !includeInactive);
    res.json({
      count: patterns.length,
      patterns,
      note: 'break_mins here is the reference value for the pattern. rota_shifts.break_mins '
          + 'may override it for a genuine exception; disagreements are reported by '
          + 'GET /api/rota/break-drift and are never auto-corrected.',
    });
  } catch (err) {
    console.error('rota /shift-patterns error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/rota/break-drift[?week=YYYY-MM-DD] — every shift whose break disagrees with
// its PATTERN's break. b192's /break-warnings does the same against the three broad
// Day/AM/PM types; this is the finer, pattern-level version. Both are WARN ONLY.
//
// Historical shifts are deliberately NOT retro-edited (req 2): a break that was
// actually taken is a fact about the past, and rewriting it would falsify a
// working-time record. They are listed here so the drift is visible instead.
router.get('/break-drift', managerOnly, async (req, res) => {
  try {
    const db = getPool();
    if (!(await hasPatternColumn(db))) {
      return res.json({ count: 0, drift: [], migrated: false,
                        note: 'b189 migration not applied on this edition — no pattern to compare against.' });
    }
    const patterns = await shiftPatterns.listPatterns(db, false);
    const byId = {};
    for (const p of patterns) byId[p.id] = p;

    const params = [];
    let where = 'WHERE rs.pattern_id IS NOT NULL AND COALESCE(s.is_demo, false) = false';
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.week || ''))) {
      params.push(toWeekStart(req.query.week));
      where += ' AND rw.week_start = $1::date';
    }
    const { rows } = await db.query(`
      SELECT rs.id, rs.staff_id, rs.shift_date, rs.break_mins, rs.pattern_id,
             rs.planned_start::text AS planned_start, rs.planned_end::text AS planned_end,
             s.first_name, s.last_name
        FROM rota_shifts rs
        LEFT JOIN rota_weeks rw ON rw.id = rs.rota_week_id
        LEFT JOIN staff s ON s.id = rs.staff_id
        ${where}
       ORDER BY rs.shift_date, rs.staff_id`, params);

    const drift = [];
    for (const r of rows) {
      const d = shiftPatterns.breakDrift(byId[r.pattern_id], r.break_mins);
      if (!d) continue;
      drift.push({
        shift_id: r.id, staff_id: r.staff_id,
        staff_name: r.first_name ? `${r.first_name} ${r.last_name}` : null,
        shift_date: ymd(r.shift_date),
        times: `${shiftPatterns.hhmm(r.planned_start)}-${shiftPatterns.hhmm(r.planned_end)}`,
        ...d,
      });
    }
    // Unmatched shifts are information too — a bespoke time nobody named yet.
    const { rows: unmatched } = await db.query(
      'SELECT count(*)::int AS n FROM rota_shifts WHERE pattern_id IS NULL');
    res.json({
      count: drift.length, drift, migrated: true,
      unmatched_shifts: unmatched[0].n,
      note: 'Warning only — nothing here is ever auto-corrected. Historical shifts are '
          + 'reported, not rewritten.',
    });
  } catch (err) {
    console.error('rota /break-drift error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── b189: GET /api/rota/ratio-check?date=YYYY-MM-DD ──────────────────────────
// Per room, per 30-minute slot across 08:00-18:00: children booked, staff rostered
// (excluding anyone who does not count on ratio), staff required by the CONFIGURED
// ratios, and status under|exact|over.
//
// The arithmetic is NOT reimplemented here — it reuses services/ratio-engine
// (getRatios / ageBandOn / requiredStaff), the same engine the absence gatekeeper
// and the weekly staffing page use, so the three can never disagree. This endpoint
// only surfaces the per-slot detail those callers collapse to a daily number.
router.get('/ratio-check', async (req, res) => {
  const date = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'date=YYYY-MM-DD required' });
  }
  try {
    res.json(await offratio.ratioCheck(getPool(), date));
  } catch (err) {
    console.error('rota /ratio-check error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/rota/settings — manager only
router.post('/settings', checkFeature, managerOnly, async (req, res) => {
  try {
    const db = getPool();
    const current = await getRotaSettings(db);
    const next = { ...current };
    const b = req.body || {};
    if ('default_view' in b && ['table', 'timeline', 'dragdrop'].includes(b.default_view)) next.default_view = b.default_view;
    if ('restricted_permissions' in b) next.restricted_permissions = !!b.restricted_permissions;
    if ('hide_labels_from_employees' in b) next.hide_labels_from_employees = !!b.hide_labels_from_employees;
    if ('open_shifts_enabled' in b) next.open_shifts_enabled = !!b.open_shifts_enabled;
    if ('staff_see_whole_rota' in b) next.staff_see_whole_rota = !!b.staff_see_whole_rota;
    if ('accept_decline_staff' in b && Array.isArray(b.accept_decline_staff))
      next.accept_decline_staff = b.accept_decline_staff.map(Number).filter(n => !isNaN(n));

    // ── b567 — the cap settings. The four that decide whether an extra needs
    // agreeing (caps_enabled, caps_mode, caps_fixed, caps_extra_people,
    // extras_need_approver) are APPROVER-ONLY: a limit the person it limits can
    // switch off is not a limit. A manager saving the view/label settings is
    // unaffected — the cap keys are simply left as they were, and the response
    // says which were ignored so nothing fails silently.
    const capKeys = ['caps_enabled', 'caps_mode', 'caps_fixed', 'caps_extra_people', 'extras_need_approver'];
    const touchedCapKeys = capKeys.filter(k => k in b);
    let ignoredCapKeys = [];
    if (touchedCapKeys.length) {
      if (await approvers.isApprover(db, req.user)) {
        if ('caps_enabled' in b) next.caps_enabled = !!b.caps_enabled;
        if ('extras_need_approver' in b) next.extras_need_approver = !!b.extras_need_approver;
        if ('caps_mode' in b && ['auto', 'fixed'].includes(b.caps_mode)) next.caps_mode = b.caps_mode;
        if ('caps_extra_people' in b) {
          const n = Number(b.caps_extra_people);
          if (Number.isFinite(n) && n >= 0 && n <= 5) next.caps_extra_people = Math.floor(n);
        }
        if ('caps_fixed' in b && b.caps_fixed && typeof b.caps_fixed === 'object' && !Array.isArray(b.caps_fixed)) {
          const clean = {};
          for (const [roomId, perDay] of Object.entries(b.caps_fixed)) {
            if (!/^\d+$/.test(String(roomId)) || !perDay || typeof perDay !== 'object') continue;
            const days = {};
            for (const d of ['mon', 'tue', 'wed', 'thu', 'fri']) {
              const n = Number(perDay[d]);
              if (Number.isFinite(n) && n > 0 && n <= 50) days[d] = Math.floor(n);
            }
            if (Object.keys(days).length) clean[String(roomId)] = days;
          }
          next.caps_fixed = clean;
        }
      } else {
        ignoredCapKeys = touchedCapKeys;
      }
    }
    // ratios_rounding is its own settings row (services/ratio-engine reads it), not
    // part of this blob — but it is edited on the same panel, so it is saved here.
    let roundingSaved = null;
    if ('ratios_rounding' in b) {
      if (await approvers.isApprover(db, req.user)) {
        const mode = String(b.ratios_rounding || '');
        if (ratioEngine.ROUNDING_MODES.includes(mode)) {
          await db.query(
            `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ('ratios_rounding', $1, $2, NOW())
             ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=NOW()`,
            [mode, req.user.id]);
          ratioEngine.clearRatiosCache();
          roundingSaved = mode;
        }
      } else {
        ignoredCapKeys.push('ratios_rounding');
      }
    }

    await db.query(
      `INSERT INTO settings (key, value, updated_by, updated_at)
       VALUES ('rota_settings', $1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=NOW()`,
      [JSON.stringify(next), req.user.id]
    );
    res.json({
      ok: true, settings: next,
      ratios_rounding: roundingSaved,
      // b567 — named, not swallowed: a deputy who ticks "caps on" needs to be told
      // their tick did not save, and why.
      ignored: ignoredCapKeys.length ? ignoredCapKeys : undefined,
      ignored_reason: ignoredCapKeys.length
        ? `Only ${await approvers.approverLabel(db)} can change the staffing limits.` : undefined,
    });
  } catch (err) {
    console.error('rota /settings POST error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/rota/week/:date/budget — set rota budget / name / duration ──────
router.post('/week/:date/budget', checkFeature, managerOnly, async (req, res) => {
  try {
    const ws = toWeekStart(req.params.date);
    const db = getPool();
    const { budget, name, duration_days } = req.body || {};
    const { rows } = await db.query(
      `INSERT INTO rota_weeks (week_start, status, budget, name, duration_days, created_at)
       VALUES ($1, 'draft', $2, $3, $4, NOW())
       ON CONFLICT (week_start) DO UPDATE SET
         budget        = COALESCE($2, rota_weeks.budget),
         name          = COALESCE($3, rota_weeks.name),
         duration_days = COALESCE($4, rota_weeks.duration_days)
       RETURNING id, week_start, status, budget, name, duration_days`,
      [ws, (budget != null && budget !== '') ? budget : null, name || null,
       duration_days ? parseInt(duration_days) : null]
    );
    res.json({ ok: true, week: rows[0] });
  } catch (err) {
    console.error('rota /budget error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/rota/week/:date/copy-from/:sourceId — copy shifts to a new week ─
router.post('/week/:date/copy-from/:sourceId', checkFeature, managerOnly, async (req, res) => {
  try {
    const ws = toWeekStart(req.params.date);
    const sourceId = parseInt(req.params.sourceId);
    const db = getPool();
    const { name, duration_days, budget, team_room_id } = req.body || {};

    const { rows: srcRows } = await db.query('SELECT * FROM rota_weeks WHERE id=$1', [sourceId]);
    if (!srcRows.length) return res.status(404).json({ error: 'source rota not found' });
    const source = srcRows[0];
    const srcStart = ymd(source.week_start);
    const { rows: lockRows } = await db.query('SELECT published_at FROM rota_weeks WHERE week_start=$1', [ws]);
    if (lockRows[0] && lockRows[0].published_at && (await b712On())) return res.status(409).json(PUBLISHED_LOCK);   // b712

    const { rows: tw } = await db.query(
      `INSERT INTO rota_weeks (week_start, status, name, duration_days, budget, copied_from, created_at)
       VALUES ($1, 'draft', $2, $3, $4, $5, NOW())
       ON CONFLICT (week_start) DO UPDATE SET
         name          = COALESCE(EXCLUDED.name, rota_weeks.name),
         duration_days = EXCLUDED.duration_days,
         budget        = COALESCE(EXCLUDED.budget, rota_weeks.budget),
         copied_from   = EXCLUDED.copied_from
       RETURNING id`,
      [ws, name || source.name || null,
       duration_days ? parseInt(duration_days) : (source.duration_days || 7),
       (budget != null && budget !== '') ? budget : source.budget,
       sourceId]
    );
    const weekId = tw[0].id;

    // Clean slate on the target week before copying.
    await db.query('DELETE FROM rota_shifts WHERE rota_week_id=$1', [weekId]);

    const { rows: srcShifts } = await db.query('SELECT * FROM rota_shifts WHERE rota_week_id=$1', [sourceId]);
    const dayOffset = daysBetweenStr(srcStart, ws);
    const copyConflictTarget = await shiftConflictTarget(db);   // b192: slot-aware

    // b567 — COPY FORWARD IS WHERE A LEAVER REALLY SURVIVES. /auto-generate filters
    // on employment (b546, widened above), but "copy last week" copied whatever last
    // week held, leaver included — and copying last week is how most weeks get built.
    // One lookup of who is still employed, then the same test per shift date, so a
    // mid-week leaving date is honoured instead of rounded to the week.
    const { rows: employmentRows } = await db.query(
      `SELECT id, is_active, terminated, termination_date::text AS termination_date,
              contract_end::text AS contract_end, contract_start::text AS contract_start
         FROM staff`);
    const employment = new Map(employmentRows.map(r => [Number(r.id), r]));
    const skippedLeavers = [];
    const stillEmployedOn = (staffId, onDate) => {
      const e = employment.get(Number(staffId));
      if (!e) return { ok: true };                       // unknown staff id — not our call to drop
      if (e.is_active === false) return { ok: false, reason: 'not_active' };
      if (e.terminated === true) return { ok: false, reason: 'terminated' };
      if (e.termination_date && onDate > e.termination_date) return { ok: false, reason: 'after_termination_date' };
      if (e.contract_end && onDate > e.contract_end) return { ok: false, reason: 'after_contract_end' };
      if (e.contract_start && onDate < e.contract_start) return { ok: false, reason: 'before_contract_start' };
      return { ok: true };
    };

    let copied = 0;
    for (const s of srcShifts) {
      if (team_room_id && s.room_id && parseInt(team_room_id) !== s.room_id) continue; // By-team filter
      const sd = addDaysStr(ymd(s.shift_date), dayOffset);
      // An OPEN shift has no staff_id to check — it is a gap to fill, so it copies.
      if (s.staff_id) {
        const emp = stillEmployedOn(s.staff_id, sd);
        if (!emp.ok) { skippedLeavers.push({ staff_id: s.staff_id, shift_date: sd, reason: emp.reason }); continue; }
      }
      await db.query(
        `INSERT INTO rota_shifts
           (rota_week_id, staff_id, shift_date, day_of_week, planned_start, planned_end,
            room_id, break_mins, notes, label, colour, is_open, acceptance, source, conflict_flags, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'not_required','copy','[]',NOW())
         ON CONFLICT ${copyConflictTarget} DO NOTHING`,
        [weekId, s.staff_id, sd, s.day_of_week, s.planned_start, s.planned_end,
         s.room_id, s.break_mins, s.notes, s.label, s.colour, !!s.is_open]
      );
      copied++;
    }
    res.json({ ok: true, week_id: weekId, week_start: ws, shifts_copied: copied, copied_from: sourceId,
               skipped_leavers: skippedLeavers,      // b567 — who was left off, and why
               caps: await capsPayload(db, ws) });   // b567 — figures only, never a block
  } catch (err) {
    console.error('rota /copy-from error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/rota/week/:date/ratio — live childcare ratio check (Wren's edge) ─
// Cross-checks rota staffing against BOOKED children (attendance weekday pattern)
// per room/age-band, flagging under-ratio days. This is what BrightHR cannot do.
router.get('/week/:date/ratio', async (req, res) => {
  try {
    const ws = toWeekStart(req.params.date);
    const db = getPool();

    const { rows: rooms } = await db.query(
      'SELECT id, name, capacity, ratio_children_per_staff FROM rooms ORDER BY ratio_children_per_staff'
    );
    const babyRoom = rooms.find(r => /bab/i.test(r.name)) ||
                     rooms.find(r => (r.ratio_children_per_staff || 8) <= 3) || rooms[0];
    const psRoom = rooms.find(r => !babyRoom || r.id !== babyRoom.id) || rooms[rooms.length - 1];

    const { rows: weekRows } = await db.query('SELECT id FROM rota_weeks WHERE week_start=$1', [ws]);
    const weekId = weekRows.length ? weekRows[0].id : null;

    // Present staff per (date, room) from the rota — exclude absent / meeting / still-open shifts.
    // b192: count DISTINCT staff, not shift rows. Someone rostered AM *and* PM on one
    // date is one pair of hands that day, not two — counting rows would inflate cover
    // and hide a genuine ratio breach.
    const presentByDayRoom = {};
    const onRota = {};   // everybody down for the day, once each, with or without a room: a closed day says how many
    if (weekId) {
      const { rows: shifts } = await db.query(
        `SELECT rs.shift_date, rs.room_id, rs.is_absent, rs.is_meeting, rs.is_open, rs.staff_id
         FROM rota_shifts rs
         LEFT JOIN staff s ON s.id = rs.staff_id
         WHERE rs.rota_week_id=$1 AND COALESCE(s.is_demo, false) = false`, [weekId]);
      const seen = {};
      for (const s of shifts) {
        const d = ymd(s.shift_date);
        if (!s.is_absent && !s.is_open && s.staff_id) (onRota[d] = onRota[d] || new Set()).add(s.staff_id);
        if (s.is_absent || s.is_meeting || s.is_open || !s.staff_id || !s.room_id) continue;
        const k = `${d}_${s.room_id}_${s.staff_id}`;
        if (seen[k]) continue;
        seen[k] = true;
        presentByDayRoom[d] = presentByDayRoom[d] || {};
        presentByDayRoom[d][s.room_id] = (presentByDayRoom[d][s.room_id] || 0) + 1;
      }
    }

    const ratios = await ratioEngine.getRatios(db);
    const days = {};
    let anyUnder = false;
    let notBooked = null;
    const shut = await closures.loadWeekClosures(db, ws);
    for (let i = 0; i < 5; i++) {
      const dateStr = addDaysStr(ws, i);
      const booked = await ratioEngine.bookedChildrenByBand(db, dateStr); // {under2,two,threePlus,total}
      const byRoom = await ratioEngine.bookedChildrenByRoom(db, dateStr);
      if (!notBooked) notBooked = byRoom.not_booked;

      // A closed day has nobody booked in and needs nobody (the register has said so since b194). Who is on the rota still shows.
      if (closures.isClosedOn(shut, dateStr)) {
        const none = { under2: 0, two: 0, threePlus: 0 }, empty = {};
        for (const rm of byRoom.rooms) if (rm.room_id != null) empty[rm.room_id] = {
          room_name: rm.room_name, booked: 0, required: 0, present: (presentByDayRoom[dateStr] || {})[rm.room_id] || 0, under_ratio: false,
          bands: none, by_age: { booked: 0, required: 0, under_ratio: false } };
        days[dateStr] = { weekday: i, closed: true, closed_label: closures.closureLabel(shut, dateStr) || 'Closed',
          booked: { ...none, total: 0 }, rooms: empty, under_ratio: false, booked_source: 'closed', on_rota: onRota[dateStr] ? onRota[dateStr].size : 0 };
        continue;
      }

      const roomsOut = {};
      for (const rm of byRoom.rooms) {
        if (rm.room_id == null) continue;      // reported separately, never folded in
        const required = ratioEngine.requiredStaff(rm, ratios);
        const present = (presentByDayRoom[dateStr] || {})[rm.room_id] || 0;
        const isBaby = babyRoom && rm.room_id === babyRoom.id;
        const byAgeCounts = isBaby
          ? { under2: booked.under2 || 0 }
          : { two: booked.two || 0, threePlus: booked.threePlus || 0 };
        const byAgeBooked = isBaby ? (booked.under2 || 0) : (booked.two || 0) + (booked.threePlus || 0);
        roomsOut[rm.room_id] = {
          room_name: rm.room_name, booked: rm.total, required, present,
          under_ratio: present < required,
          bands: { under2: rm.under2, two: rm.two, threePlus: rm.threePlus },
          by_age: { booked: byAgeBooked, required: ratioEngine.requiredStaff(byAgeCounts, ratios),
                    under_ratio: present < ratioEngine.requiredStaff(byAgeCounts, ratios) },
        };
      }
      const unassigned = byRoom.rooms.find(r => r.room_id == null) || null;
      const dayUnder = Object.values(roomsOut).some(r => r.under_ratio);
      if (dayUnder) anyUnder = true;
      days[dateStr] = { weekday: i, booked, rooms: roomsOut, under_ratio: dayUnder,
        booked_source: 'booking room', ...(unassigned && unassigned.total ? { unassigned } : {}) };
    }
    res.json({ week_start: ws, any_under_ratio: anyUnder, days, ratios,
      // Children who are enrolled but have no live booking are in nobody's
      // count. Under-counting is the dangerous direction for a ratio, so the
      // board says so out loud instead of quietly running short.
      not_booked: notBooked || { total: 0, by_room: {} } });
  } catch (err) {
    console.error('rota /ratio error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/rota/week/:date/open-shift — manager posts an unassigned shift ──
router.post('/week/:date/open-shift', checkFeature, managerOnly, async (req, res) => {
  try {
    const ws = toWeekStart(req.params.date);
    const db = getPool();
    const settings = await getRotaSettings(db);
    if (!settings.open_shifts_enabled) return res.status(403).json({ error: 'open_shifts_disabled' });

    const { shift_date, planned_start, planned_end, room_id, break_mins, label, colour, notes } = req.body || {};
    if (!shift_date || !/^\d{4}-\d{2}-\d{2}$/.test(shift_date))
      return res.status(400).json({ error: 'shift_date (YYYY-MM-DD) required' });

    // b567 — an open shift is the main way an extra pair of hands gets added, so
    // it is capped too: posting one that would take the room-day over its cap
    // needs a matching approved request, or an approver posting it. The check is
    // a no-op while caps_enabled is false.
    const capSettings = await rotaCaps.capSettings(db);
    if (capSettings.caps_enabled && room_id) {
      const probe = await rotaCaps.wouldExceedCap(db, ymd(shift_date), parseInt(room_id), { settings: capSettings });
      if (probe.blocked && !(await approvers.isApprover(db, req.user))) {
        return res.status(409).json({
          error: probe.message, code: 'over_cap',
          message: `${probe.message} Ask ${await approvers.approverLabel(db)} first, then post it.`,
          cap: probe.cap,
        });
      }
    }

    const { rows: wk } = await db.query(
      `INSERT INTO rota_weeks (week_start, status, created_at) VALUES ($1, 'draft', NOW())
       ON CONFLICT (week_start) DO UPDATE SET week_start=EXCLUDED.week_start RETURNING id`, [ws]);
    const weekId = wk[0].id;
    const dow = daysBetweenStr(ws, ymd(shift_date));

    // b192: an open shift carries a type too, so "post the PM" needs no times typed.
    const openLabel = shiftTypes.normaliseLabel(label);
    const openDef = (await shiftTypes.getShiftTypeDefaults(db))[openLabel] || null;

    const { rows } = await db.query(
      `INSERT INTO rota_shifts
         (rota_week_id, staff_id, shift_date, day_of_week, planned_start, planned_end,
          room_id, break_mins, label, colour, notes, is_open, acceptance, source, conflict_flags, created_at)
       VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, 'not_required', 'open', '[]', NOW())
       RETURNING *`,
      [weekId, ymd(shift_date), dow,
       planned_start || (openDef && openDef.start) || null,
       planned_end || (openDef && openDef.end) || null,
       room_id ? parseInt(room_id) : null,
       break_mins != null ? parseInt(break_mins) : (openDef ? openDef.break_mins : 30),
       openLabel, colour || null, notes || null]
    );
    const shift = rows[0];
    notifyOpenShift(db, shift).catch(e => console.error('notifyOpenShift:', e.message));
    res.json({ ok: true, shift });
  } catch (err) {
    console.error('rota /open-shift error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/rota/open — open shifts the current user is eligible to claim ────
router.get('/open', async (req, res) => {
  try {
    const db = getPool();
    const today = ymd(new Date());
    const { rows: me } = await db.query('SELECT room_id FROM staff WHERE id=$1', [req.user.id]);
    const myRoom = me.length ? me[0].room_id : null;
    const { rows } = await db.query(
      `SELECT rs.*, r.name AS room_name
       FROM rota_shifts rs
       JOIN rota_weeks rw ON rw.id = rs.rota_week_id
       LEFT JOIN rooms r ON r.id = rs.room_id
       WHERE rs.is_open = true AND rs.staff_id IS NULL
         AND rs.shift_date >= $1
         AND rw.status = 'published'
         AND (rs.room_id IS NULL OR $2::int IS NULL OR rs.room_id = $2)
         AND NOT EXISTS (
           SELECT 1 FROM rota_shifts x
           WHERE x.rota_week_id = rs.rota_week_id AND x.staff_id = $3 AND x.shift_date = rs.shift_date
             -- b192: only the SAME half of the day is a clash. Already on an AM?
             -- An open PM on that date is still claimable.
             AND ${shiftTypes.slotSql('x')} = ${shiftTypes.slotSql('rs')})
       ORDER BY rs.shift_date, rs.planned_start`,
      [today, myRoom, req.user.id]
    );
    res.json(rows);
  } catch (err) {
    console.error('rota /open error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/rota/shift/:id/claim — atomic first-come-first-served claim ─────
router.post('/shift/:id/claim', async (req, res) => {
  const shiftId = parseInt(req.params.id);
  const staffId = req.user.id;
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    // Row-lock the candidate shift so concurrent claims serialise on it.
    const { rows: lock } = await client.query('SELECT * FROM rota_shifts WHERE id=$1 FOR UPDATE', [shiftId]);
    if (!lock.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'shift not found' }); }
    const sh = lock[0];
    if (!sh.is_open || sh.staff_id) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'already_claimed' }); }
    // b192: a clash is same date AND same AM/PM/FULL slot — an AM shift does not
    // block claiming the PM open shift on that date.
    const { rows: clash } = await client.query(
      `SELECT 1 FROM rota_shifts WHERE rota_week_id=$1 AND staff_id=$2 AND shift_date=$3
         AND ${SLOT_EXPR} = $4`,
      [sh.rota_week_id, staffId, ymd(sh.shift_date), shiftTypes.slotOf(sh.label)]);
    if (clash.length) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'already_scheduled_that_day' }); }
    // b567 — re-check the cap AT CLAIM TIME, not only when the shift was posted.
    // An open shift can sit there for days while the room fills up from somewhere
    // else, and the claim is the moment the person actually lands in the room.
    // Checked on `db`, not `client`: it is a read, and holding the row lock while
    // it runs is enough to keep two claimants from both passing.
    if (sh.room_id != null) {
      // staffId matters: claiming the PM when you already have the AM in that room
      // adds no PERSON to the room, and refusing it would be wrong.
      const probe = await rotaCaps.wouldExceedCap(db, ymd(sh.shift_date), sh.room_id, { staffId });
      if (probe.blocked) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'room_full', code: 'over_cap',
          message: `That shift has been left on the board but ${probe.cap.room_name} is now full for `
            + `${ymd(sh.shift_date)} — ${probe.cap.rostered_people} people against a cap of ${probe.cap.cap_people}. `
            + `Nothing is wrong with your claim; the room filled up. Speak to your manager if you were asked to cover.`,
          cap: probe.cap,
        });
      }
    }
    const { rows: upd } = await client.query(
      `UPDATE rota_shifts
         SET staff_id=$1, is_open=false, acceptance='accepted', claimed_at=NOW(), responded_at=NOW(), source='claim'
       WHERE id=$2 AND is_open=true AND staff_id IS NULL
       RETURNING *`, [staffId, shiftId]);
    if (!upd.length) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'already_claimed' }); }
    await client.query('COMMIT');
    notifyManagers(db, 'rota_shift_claimed', 'Open shift claimed',
      `${req.user.name || 'A staff member'} claimed the ${ymd(sh.shift_date)} ${fmtT(sh.planned_start)}–${fmtT(sh.planned_end)} shift.`)
      .catch(e => console.error('notifyManagers:', e.message));
    res.json({ ok: true, shift: upd[0] });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('rota /claim error:', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// ── POST /api/rota/shift/:id/respond { accept:true|false } — accept/decline ───
router.post('/shift/:id/respond', async (req, res) => {
  try {
    const shiftId = parseInt(req.params.id);
    const accept = !!(req.body && req.body.accept);
    const db = getPool();
    const { rows } = await db.query('SELECT * FROM rota_shifts WHERE id=$1', [shiftId]);
    if (!rows.length) return res.status(404).json({ error: 'shift not found' });
    const sh = rows[0];
    const isManager = hasRole(req.user, ['manager', 'deputy_manager', 'admin']);
    if (sh.staff_id !== req.user.id && !isManager) return res.status(403).json({ error: 'not your shift' });
    const newState = accept ? 'accepted' : 'declined';
    const { rows: upd } = await db.query(
      `UPDATE rota_shifts SET acceptance=$1, responded_at=NOW() WHERE id=$2 RETURNING *`,
      [newState, shiftId]);
    if (!accept) {
      notifyManagers(db, 'rota_shift_declined', 'Shift declined',
        `${req.user.name || 'A staff member'} declined the ${ymd(sh.shift_date)} ${fmtT(sh.planned_start)}–${fmtT(sh.planned_end)} shift.`)
        .catch(e => console.error('notifyManagers:', e.message));
    }
    res.json({ ok: true, shift: upd[0] });
  } catch (err) {
    console.error('rota /respond error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Notification helpers ─────────────────────────────────────────────────────
async function notifyManagers(db, category, title, body) {
  const { rows } = await db.query(
    `SELECT id FROM staff WHERE (is_active=true OR is_active IS NULL) AND (role IN ('manager','admin') OR ${deputyWhere('staff')})`); // bughunt2-1124
  for (const r of rows) notify(category, 'staff', r.id, title, body, { relatedTable: 'rota_shifts' });
}

async function notifyOpenShift(db, shift) {
  const dateStr = ymd(shift.shift_date);
  const { rows } = await db.query(
    `SELECT id FROM staff
     WHERE (is_active=true OR is_active IS NULL)
       -- b271: this EXCLUDES people from the open-shift offer, so the rename
       -- inverts it. Before b271 'manager' meant the owners; the deputies were
       -- offered open shifts because they are on the floor. Excluding the new
       -- 'manager' would stop offering shifts to exactly the three people who
       -- cover them. Exclude the owners only.
       AND role NOT IN ('admin','owner')
       AND ($1::int IS NULL OR room_id = $1 OR room_id IS NULL)
       AND id NOT IN (
         SELECT staff_id FROM rota_shifts
         WHERE rota_week_id=$2 AND staff_id IS NOT NULL AND shift_date=$3)`,
    [shift.room_id || null, shift.rota_week_id, dateStr]);
  const t = `${fmtT(shift.planned_start)}–${fmtT(shift.planned_end)}`;
  for (const r of rows) {
    notify('rota_open_shift', 'staff', r.id,
      `Open shift available — ${dateStr}`,
      `${t}${shift.label ? ' · ' + shift.label : ''}. First to claim gets it.`,
      { relatedTable: 'rota_shifts', relatedId: shift.id, link: '/my-shifts.html' });
  }
}

// Called from both publish handlers: flip accept/decline-enabled staff to 'pending'
// and push each rostered staff member a "your rota is published" notification.
async function afterPublish(db, weekId, ws, req) {
  const settings = await getRotaSettings(db);
  const adIds = (settings.accept_decline_staff || []).map(Number).filter(n => !isNaN(n));
  if (adIds.length) {
    await db.query(
      `UPDATE rota_shifts SET acceptance='pending'
       WHERE rota_week_id=$1 AND is_open=false AND COALESCE(is_absent,false)=false
         AND acceptance='not_required' AND staff_id = ANY($2::int[])`,
      [weekId, adIds]);
  }
  // b712 — versions, "changed" old → new, and each person's own shifts. An edition without the
  // b712 tables (error 42P01) keeps the plain notice below.
  if (await b712On()) try {
    return await rotaPublish.onPublish(db, weekId, ws, {
      userId: req && req.user ? req.user.id : null,
      urgent: !!(req && req.body && req.body.urgent),
    });
  } catch (e) {
    if (e.code !== '42P01' && e.code !== '42703') throw e;
  }
  const { rows: staffShifts } = await db.query(
    `SELECT DISTINCT staff_id FROM rota_shifts
     WHERE rota_week_id=$1 AND staff_id IS NOT NULL AND COALESCE(is_absent,false)=false`, [weekId]);
  const label = new Date(ws + 'T00:00:00Z').toLocaleDateString('en-GB',
    { day: 'numeric', month: 'long', timeZone: 'UTC' });
  for (const r of staffShifts) {
    notify('rota_published', 'staff', r.staff_id,
      `Your rota is published — w/c ${label}`,
      'Tap to view your shifts for the week.',
      { relatedTable: 'rota_weeks', relatedId: weekId, link: '/my-shifts.html' });
  }
}

// ════════════════════════════════════════════════════════════════════════════
// PAYROLL EXPORT (2026-07-01) — weekly rota → per-staff hours (+ est. cost) as
// CSV and PDF for payroll. ADDITIVE. Manager-only + salary-view gated (hours are
// benign but cost is pay data; keep the whole export behind the same gate as
// /wage-summary for consistency). Maths mirrors /wage-summary exactly so totals
// reconcile. Non-absent, non-open, assigned shifts only.
// ════════════════════════════════════════════════════════════════════════════
async function computePayroll(db, weekStartDate) {
  const ws = toWeekStart(weekStartDate);
  const { rows: weekRows } = await db.query('SELECT id, name, status FROM rota_weeks WHERE week_start=$1', [ws]);
  const week = weekRows[0] || null;
  const dates = []; for (let i = 0; i < 7; i++) dates.push(addDaysStr(ws, i)); // Mon..Sun
  if (!week) return { week_start: ws, week_name: null, status: null, dates, staff: [], totals: { hours: 0, cost: 0, days: 0 } };

  const { rows: shifts } = await db.query(
    `SELECT rs.shift_date, rs.planned_start, rs.planned_end, rs.break_mins, rs.label,
            s.id AS staff_id, s.first_name, s.last_name, s.role, s.hourly_rate
     FROM rota_shifts rs JOIN staff s ON s.id = rs.staff_id
     WHERE rs.rota_week_id=$1 AND rs.is_absent=false AND COALESCE(rs.is_open,false)=false
       AND COALESCE(s.is_demo, false) = false
     ORDER BY s.last_name, s.first_name, rs.shift_date`, [week.id]);

  const byStaff = {};
  let totHours = 0, totCost = 0;
  for (const s of shifts) {
    if (!s.planned_start || !s.planned_end) continue;
    const [sh, sm] = String(s.planned_start).split(':').map(Number);
    const [eh, em] = String(s.planned_end).split(':').map(Number);
    const mins = (eh * 60 + em) - (sh * 60 + sm) - (s.break_mins || 0);
    const hours = Math.max(0, mins / 60);
    const rate = parseFloat(s.hourly_rate);
    const cost = hours * (isFinite(rate) ? rate : 0);
    const d = s.shift_date.toISOString ? s.shift_date.toISOString().split('T')[0] : String(s.shift_date).slice(0, 10);
    const k = `${s.staff_id}`;
    if (!byStaff[k]) byStaff[k] = { staff_id: s.staff_id, name: `${s.first_name} ${s.last_name}`,
      role: s.role, hourly_rate: isFinite(rate) ? rate : null, per_day: {}, total_hours: 0, total_cost: 0,
      _dates: new Set() };
    // b192: per_day already merges an AM and a PM into the one date cell; _dates is
    // the day count for payroll — DISTINCT dates, so AM+PM on one date is 1 day.
    byStaff[k]._dates.add(d);
    byStaff[k].per_day[d] = (byStaff[k].per_day[d] || 0) + hours;
    byStaff[k].total_hours += hours;
    byStaff[k].total_cost += cost;
    totHours += hours; totCost += cost;
  }
  const r2 = n => Math.round(n * 100) / 100;
  const staff = Object.values(byStaff).map(x => {
    x.total_hours = r2(x.total_hours); x.total_cost = r2(x.total_cost);
    x.days_worked = x._dates.size; delete x._dates;
    for (const d in x.per_day) x.per_day[d] = r2(x.per_day[d]);
    return x;
  }).sort((a, b) => a.name.localeCompare(b.name));
  const totDays = staff.reduce((a, s) => a + s.days_worked, 0);
  return { week_start: ws, week_name: week.name, status: week.status, dates, staff,
    totals: { hours: r2(totHours), cost: r2(totCost), days: totDays } };
}

function dayLabel(dateStr) {
  const dt = new Date(dateStr + 'T00:00:00Z');
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dt.getUTCDay()] + ' ' + dateStr.slice(8) + '/' + dateStr.slice(5, 7);
}

// GET /api/rota/week/:date/payroll.csv — all 7 day columns so column-sum == total.
router.get('/week/:date/payroll.csv', managerOnly, requireSalaryView, async (req, res) => {
  try {
    const p = await computePayroll(getPool(), req.params.date);
    const esc = v => { const s = String(v == null ? '' : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const lines = [];
    // b192: 'Days worked' counts DISTINCT dates — an AM + a PM on one date is 1 day.
    lines.push(['Staff', 'Role', ...p.dates.map(dayLabel), 'Days worked', 'Total hours', 'Hourly rate (£)', 'Est. cost (£)'].map(esc).join(','));
    for (const s of p.staff) {
      const dayCells = p.dates.map(d => (s.per_day[d] != null ? s.per_day[d] : ''));
      lines.push([s.name, s.role || '', ...dayCells, s.days_worked, s.total_hours, s.hourly_rate != null ? s.hourly_rate : '', s.total_cost].map(esc).join(','));
    }
    const totalDayCells = p.dates.map(d => { let h = 0; for (const s of p.staff) h += (s.per_day[d] || 0); return h ? Math.round(h * 100) / 100 : ''; });
    lines.push(['TOTAL', '', ...totalDayCells, p.totals.days, p.totals.hours, '', p.totals.cost].map(esc).join(','));
    res.set({ 'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="payroll-${p.week_start}.csv"` });
    res.send('﻿' + lines.join('\r\n')); // BOM so Excel reads UTF-8
  } catch (e) { console.error('rota payroll.csv:', e.message); if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

/** 4 January 2027, for the printed rota papers. */
const paperDay = (d) => new Date(String(d).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

// GET /api/rota/week/:date/payroll.pdf — printable per-staff hours summary.
router.get('/week/:date/payroll.pdf', managerOnly, requireSalaryView, async (req, res) => {
  try {
    const p = await computePayroll(getPool(), req.params.date);
    const doc = new PDFDoc({ size: 'A4', layout: 'landscape', margins: { top: 40, bottom: 40, left: 40, right: 40 } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    const done = new Promise((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });

    doc.fontSize(17).fillColor('#0f172a').text(ownName('Your Nursery — Payroll'));
    doc.moveDown(0.15).fontSize(10).fillColor('#475569')
      .text(`Week commencing ${paperDay(p.week_start)}${p.week_name ? ' · ' + p.week_name : ''}${p.status ? ' · ' + p.status : ''}   (printed ${paperDay(new Date().toISOString())})`);
    doc.moveDown(0.6);

    // Weekday columns only (Mon–Fri) to keep the grid readable; Total column is authoritative.
    const cols = p.dates.slice(0, 5);
    const x0 = 40, wName = 150, wDay = 62, wDays = 50, wTot = 58, wCost = 74;
    const header = ['Staff', ...cols.map(dayLabel), 'Days', 'Total h', 'Est £'];
    const widths = [wName, ...cols.map(() => wDay), wDays, wTot, wCost];
    let y = doc.y;
    const drawRow = (cells, opts = {}) => {
      let x = x0;
      doc.fontSize(opts.head ? 8.5 : 9).fillColor(opts.head ? '#334155' : (opts.total ? '#0f172a' : '#1e293b'));
      if (opts.head) doc.font('Helvetica-Bold'); else if (opts.total) doc.font('Helvetica-Bold'); else doc.font('Helvetica');
      cells.forEach((c, i) => {
        const align = i === 0 ? 'left' : 'right';
        doc.text(String(c == null ? '' : c), x + 3, y + 3, { width: widths[i] - 6, align });
        x += widths[i];
      });
      y += 18;
      doc.moveTo(x0, y).lineTo(x0 + widths.reduce((a, b) => a + b, 0), y).strokeColor('#e2e8f0').lineWidth(0.5).stroke();
    };
    drawRow(header, { head: true });
    for (const s of p.staff) {
      if (y > 520) { doc.addPage({ size: 'A4', layout: 'landscape', margins: { top: 40, bottom: 40, left: 40, right: 40 } }); y = 40; drawRow(header, { head: true }); }
      const dayCells = cols.map(d => (s.per_day[d] != null ? s.per_day[d].toFixed(2) : '—'));
      drawRow([s.name, ...dayCells, s.days_worked, s.total_hours.toFixed(2), s.hourly_rate != null ? '£' + s.total_cost.toFixed(2) : '—']);
    }
    const totalDayCells = cols.map(d => { let h = 0; for (const s of p.staff) h += (s.per_day[d] || 0); return h ? h.toFixed(2) : '—'; });
    drawRow(['TOTAL', ...totalDayCells, p.totals.days, p.totals.hours.toFixed(2), '£' + p.totals.cost.toFixed(2)], { total: true });

    doc.font('Helvetica').fontSize(8).fillColor('#94a3b8')
      .text('Hours = planned end − start − break, non-absent assigned shifts. Days = distinct dates worked — an AM and a PM on the same date count as one day. Est £ uses each staff hourly rate; blank where no rate is set. Weekday columns shown; Total column includes any weekend shifts.', x0, y + 10, { width: widths.reduce((a, b) => a + b, 0) });

    doc.end();
    const buf = await done;
    res.set({ 'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="payroll-${p.week_start}.pdf"`, 'Content-Length': buf.length });
    res.send(buf);
  } catch (e) { console.error('rota payroll.pdf:', e.message); if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// GET /api/rota/week/:date/hours.csv — b488: an hours-only export for managers
// who are NOT salary-view (room leaders/deputy post-b271) — same per-day hours
// breakdown as payroll.csv, no rate/cost columns, so it never needs requireSalaryView.
router.get('/week/:date/hours.csv', managerOnly, async (req, res) => {
  try {
    const p = await computePayroll(getPool(), req.params.date);
    const esc = v => { const s = String(v == null ? '' : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const lines = [];
    lines.push(['Staff', 'Role', ...p.dates.map(dayLabel), 'Days worked', 'Total hours'].map(esc).join(','));
    for (const s of p.staff) {
      const dayCells = p.dates.map(d => (s.per_day[d] != null ? s.per_day[d] : ''));
      lines.push([s.name, s.role || '', ...dayCells, s.days_worked, s.total_hours].map(esc).join(','));
    }
    const totalDayCells = p.dates.map(d => { let h = 0; for (const s of p.staff) h += (s.per_day[d] || 0); return h ? Math.round(h * 100) / 100 : ''; });
    lines.push(['TOTAL', '', ...totalDayCells, p.totals.days, p.totals.hours].map(esc).join(','));
    res.set({ 'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="hours-${p.week_start}.csv"` });
    res.send('﻿' + lines.join('\r\n')); // BOM so Excel reads UTF-8
  } catch (e) { console.error('rota hours.csv:', e.message); if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// GET /api/rota/week/:date/hours.pdf — printable per-staff hours summary, no pay.
router.get('/week/:date/hours.pdf', managerOnly, async (req, res) => {
  try {
    const p = await computePayroll(getPool(), req.params.date);
    const doc = new PDFDoc({ size: 'A4', layout: 'landscape', margins: { top: 40, bottom: 40, left: 40, right: 40 } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    const done = new Promise((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });

    doc.fontSize(17).fillColor('#0f172a').text(ownName('Your Nursery — Hours'));
    doc.moveDown(0.15).fontSize(10).fillColor('#475569')
      .text(`Week commencing ${paperDay(p.week_start)}${p.week_name ? ' · ' + p.week_name : ''}${p.status ? ' · ' + p.status : ''}   (printed ${paperDay(new Date().toISOString())})`);
    doc.moveDown(0.6);

    const cols = p.dates.slice(0, 5);
    const x0 = 40, wName = 180, wDay = 70, wDays = 60, wTot = 70;
    const header = ['Staff', ...cols.map(dayLabel), 'Days', 'Total h'];
    const widths = [wName, ...cols.map(() => wDay), wDays, wTot];
    let y = doc.y;
    const drawRow = (cells, opts = {}) => {
      let x = x0;
      doc.fontSize(opts.head ? 8.5 : 9).fillColor(opts.head ? '#334155' : (opts.total ? '#0f172a' : '#1e293b'));
      if (opts.head) doc.font('Helvetica-Bold'); else if (opts.total) doc.font('Helvetica-Bold'); else doc.font('Helvetica');
      cells.forEach((c, i) => {
        const align = i === 0 ? 'left' : 'right';
        doc.text(String(c == null ? '' : c), x + 3, y + 3, { width: widths[i] - 6, align });
        x += widths[i];
      });
      y += 18;
      doc.moveTo(x0, y).lineTo(x0 + widths.reduce((a, b) => a + b, 0), y).strokeColor('#e2e8f0').lineWidth(0.5).stroke();
    };
    drawRow(header, { head: true });
    for (const s of p.staff) {
      if (y > 520) { doc.addPage({ size: 'A4', layout: 'landscape', margins: { top: 40, bottom: 40, left: 40, right: 40 } }); y = 40; drawRow(header, { head: true }); }
      const dayCells = cols.map(d => (s.per_day[d] != null ? s.per_day[d].toFixed(2) : '—'));
      drawRow([s.name, ...dayCells, s.days_worked, s.total_hours.toFixed(2)]);
    }
    const totalDayCells = cols.map(d => { let h = 0; for (const s of p.staff) h += (s.per_day[d] || 0); return h ? h.toFixed(2) : '—'; });
    drawRow(['TOTAL', ...totalDayCells, p.totals.days, p.totals.hours.toFixed(2)], { total: true });

    doc.font('Helvetica').fontSize(8).fillColor('#94a3b8')
      .text('Hours = planned end − start − break, non-absent assigned shifts. Days = distinct dates worked — an AM and a PM on the same date count as one day. Weekday columns shown; Total column includes any weekend shifts.', x0, y + 10, { width: widths.reduce((a, b) => a + b, 0) });

    doc.end();
    const buf = await done;
    res.set({ 'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="hours-${p.week_start}.pdf"`, 'Content-Length': buf.length });
    res.send(buf);
  } catch (e) { console.error('rota hours.pdf:', e.message); if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// GET /api/rota/events?week=YYYY-MM-DD — read events (including planner_events if present)
router.get('/events', async (req, res) => {
  try {
    const weekParam = req.query.week;
    if (!weekParam || !/^\d{4}-\d{2}-\d{2}$/.test(weekParam)) {
      return res.status(400).json({ error: 'week query param required (YYYY-MM-DD)' });
    }
    const ws = toWeekStart(weekParam);
    const db = getPool();
    const { rows: evRows } = await db.query(
      `SELECT id, date, title, kind, starts_at, ends_at, room, notes, source, source_ref, created_by, created_at
       FROM rota_events WHERE date >= $1 AND date <= $2`,
      [ws, new Date(new Date(ws).setDate(new Date(ws).getDate() + 6)).toISOString().split('T')[0]]
    );
    let combined = evRows;
    // Attempt to include planner_events if table exists
    try {
      const { rows: plRows } = await db.query(
        `SELECT id, date, title, kind, starts_at, ends_at, room, notes, 'planner' AS source, source_ref, created_by, created_at
         FROM planner_events WHERE date >= $1 AND date <= $2`,
        [ws, new Date(new Date(ws).setDate(new Date(ws).getDate() + 6)).toISOString().split('T')[0]]
      );
      combined = combined.concat(plRows);
    } catch (e) {
      // ignore if planner_events missing
    }
    res.json(combined);
  } catch (err) {
    console.error('rota /events error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/rota/events — create event (manager only)
router.post('/events', managerOnly, async (req, res) => {
  try {
    const { date, title, kind, starts_at, ends_at, room, notes, source_ref } = req.body;
    if (!date || !title) return res.status(400).json({ error: 'date and title required' });
    const db = getPool();
    const { rows } = await db.query(
      `INSERT INTO rota_events (date, title, kind, starts_at, ends_at, room, notes, source, source_ref, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'manual',$8,$9) RETURNING *`,
      [date, title, kind||'event', starts_at||null, ends_at||null, room||null, notes||null, source_ref||null, req.user.id]
    );
    res.json(rows[0]);
  } catch (err) {
    console.error('rota POST /events error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/rota/events/:id — delete event (manager only)
router.delete('/events/:id', managerOnly, async (req, res) => {
  try {
    const evId = parseInt(req.params.id);
    const db = getPool();
    await db.query('DELETE FROM rota_events WHERE id=$1', [evId]);
    res.json({ ok: true });
  } catch (err) {
    console.error('rota DELETE /events error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/rota/events/suggest-meetings?from=YYYY-MM-DD — staff meeting suggestions (manager only)
router.get('/events/suggest-meetings', managerOnly, async (req, res) => {
  try {
    const from = req.query.from;
    if (!from || !/^\d{4}-\d{2}-\d{2}$/.test(from)) {
      return res.status(400).json({ error: 'from query param required (YYYY-MM-DD)' });
    }
    const startDate = new Date(from + 'T00:00:00Z');
    const weeks = 8; // next ~8 weeks
    const suggestions = [];
    const db = getPool();
    // Helper to count events per day
    const dayCounts = {};
    const endDate = new Date(startDate);
    endDate.setDate(endDate.getDate() + weeks * 7);
    const rows = await db.query(
      `SELECT date, COUNT(*) AS cnt FROM rota_events WHERE date >= $1 AND date <= $2 GROUP BY date`,
      [from, endDate.toISOString().split('T')[0]]
    );
    // pg returns date columns as Date objects — normalise to the same YYYY-MM-DD
    // string used for lookups below, or every key misses and existing_events is 0.
    rows.rows.forEach(r => { dayCounts[new Date(r.date).toISOString().split('T')[0]] = parseInt(r.cnt); });
    // Generate candidate dates per room
    const roomsRes = await db.query('SELECT id, name FROM rooms ORDER BY id');
    const rooms = roomsRes.rows;
    for (let i = 0; i < weeks; i++) {
      const weekStart = new Date(startDate);
      weekStart.setDate(startDate.getDate() + i * 7);
      const babyDate = new Date(weekStart);
      babyDate.setDate(weekStart.getDate() + 2); // Wednesday (0=Sun)
      const preDate = new Date(weekStart);
      preDate.setDate(weekStart.getDate() + 3); // Thursday
      const candidates = [
        { room: 'baby', date: babyDate },
        { room: 'preschool', date: preDate }
      ];
      for (const cand of candidates) {
        const roomObj = rooms.find(r => r.name.toLowerCase().includes(cand.room));
        if (!roomObj) continue;
        const dStr = cand.date.toISOString().split('T')[0];
        const existing = dayCounts[dStr] || 0;
        const tobyAttends = (i % 2 === 0); // every other week the owner attends
        suggestions.push({ date: dStr, room: roomObj.name, kind: 'staff_meeting', toby_attends: tobyAttends, existing_events: existing });
      }
    }
    // Sort by fewest existing events, then earliest date
    suggestions.sort((a, b) => a.existing_events - b.existing_events || a.date.localeCompare(b.date));
    res.json(suggestions.slice(0, 10)); // return top 10 suggestions
  } catch (err) {
    console.error('rota /events/suggest-meetings error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══ b533 (2026-10-28) — historical rotas, Jan 2022 to 20 Apr 2026 ═══════════
// Read-only reconstruction from rota_history_days (built by
// scripts/rota-history-build.js from EyLog sign-ins + BrightHR leave — see that
// script's header for the full precedence). This NEVER writes rota_weeks /
// rota_shifts and these routes never write anything at all.
const HISTORY_CUTOFF = '2026-04-21'; // the first date Wren's own rota covers

const HISTORY_STATUS_LABEL = {
  present: 'Present', present_pattern: 'Present (reconstructed)', annual_leave: 'Annual leave',
  sick: 'Sick', toil: 'TOIL', bank_holiday: 'Bank holiday', unpaid: 'Unpaid leave',
  training: 'Training', mandatory_leave: 'Mandatory leave', medical: 'Medical appointment',
  other_leave: 'Other leave', closed: 'Nursery closed', off: 'Not scheduled',
};
const HISTORY_STATUS_SHORT = {
  present: 'IN', present_pattern: 'IN*', annual_leave: 'AL', sick: 'SICK', toil: 'TOIL',
  bank_holiday: 'BANK HOL', unpaid: 'UNPAID', training: 'TRAINING', mandatory_leave: 'MANDATORY',
  medical: 'MEDICAL', other_leave: 'OTHER', closed: 'CLOSED', off: '—',
};
const HISTORY_LEAVE_STATUSES = ['annual_leave', 'sick', 'toil', 'bank_holiday', 'unpaid',
  'training', 'mandatory_leave', 'medical', 'other_leave'];

async function loadHistoryWeek(db, weekStart) {
  const ws = toWeekStart(weekStart);
  const dates = [0, 1, 2, 3, 4].map(i => addDaysStr(ws, i)); // Mon..Fri
  const { rows } = await db.query(
    `SELECT person_key, display_name, staff_id, date, status, in_time, out_time, hours, confidence, sources
       FROM rota_history_days WHERE date BETWEEN $1 AND $2 ORDER BY display_name, date`,
    [dates[0], dates[4]]
  );
  const byPerson = new Map();
  for (const r of rows) {
    const d = r.date.toISOString ? r.date.toISOString().slice(0, 10) : String(r.date).slice(0, 10);
    if (!byPerson.has(r.person_key)) byPerson.set(r.person_key, {
      person_key: r.person_key, display_name: r.display_name, staff_id: r.staff_id, days: {},
    });
    byPerson.get(r.person_key).days[d] = {
      status: r.status, in_time: r.in_time, out_time: r.out_time, hours: r.hours != null ? Number(r.hours) : null,
      confidence: r.confidence, sources: r.sources,
    };
  }
  const people = [...byPerson.values()].sort((a, b) => a.display_name.localeCompare(b.display_name));
  return { week_start: ws, dates, people };
}

// GET /api/rota/history?week=YYYY-MM-DD — reconstructed week (read-only, before the live rota starts)
router.get('/history', managerOnly, async (req, res) => {
  try {
    const data = await loadHistoryWeek(getPool(), req.query.week || HISTORY_CUTOFF);
    res.json({ ...data, cutoff: HISTORY_CUTOFF, status_labels: HISTORY_STATUS_LABEL });
  } catch (err) {
    console.error('rota /history error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/rota/history/pdf?week=YYYY-MM-DD — printable week, same visual style as hours.pdf
router.get('/history/pdf', managerOnly, async (req, res) => {
  try {
    const data = await loadHistoryWeek(getPool(), req.query.week || HISTORY_CUTOFF);
    const doc = new PDFDoc({ size: 'A4', layout: 'landscape', margins: { top: 40, bottom: 40, left: 40, right: 40 } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    const done = new Promise((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });

    doc.fontSize(17).fillColor('#0f172a').text(ownName('Your Nursery — Rota (reconstructed)'));
    doc.moveDown(0.15).fontSize(10).fillColor('#475569')
      .text(`Week commencing ${paperDay(data.week_start)}   (printed ${paperDay(new Date().toISOString())})`);
    doc.moveDown(0.6);

    const x0 = 40, wName = 180, wDay = 95, widths = [wName, wDay, wDay, wDay, wDay, wDay];
    const header = ['Staff', ...data.dates.map(dayLabel)];
    let y = doc.y;
    const drawRow = (cells, opts = {}) => {
      let x = x0;
      doc.fontSize(opts.head ? 8.5 : 8.5).fillColor(opts.head ? '#334155' : '#1e293b');
      doc.font(opts.head ? 'Helvetica-Bold' : 'Helvetica');
      cells.forEach((c, i) => {
        doc.text(String(c == null ? '' : c), x + 3, y + 3, { width: widths[i] - 6, align: i === 0 ? 'left' : 'center' });
        x += widths[i];
      });
      y += 20;
      doc.moveTo(x0, y).lineTo(x0 + widths.reduce((a, b) => a + b, 0), y).strokeColor('#e2e8f0').lineWidth(0.5).stroke();
    };
    drawRow(header, { head: true });
    for (const p of data.people) {
      if (y > 500) { doc.addPage({ size: 'A4', layout: 'landscape', margins: { top: 40, bottom: 40, left: 40, right: 40 } }); y = 40; drawRow(header, { head: true }); }
      const cells = data.dates.map(d => {
        const day = p.days[d];
        if (!day) return '—';
        if (day.status === 'present' || day.status === 'present_pattern') {
          const star = day.status === 'present_pattern' ? '*' : '';
          return day.in_time ? `${String(day.in_time).slice(0, 5)}–${String(day.out_time || '').slice(0, 5)}${star}` : `IN${star}`;
        }
        return HISTORY_STATUS_SHORT[day.status] || day.status;
      });
      drawRow([p.display_name, ...cells]);
    }
    doc.font('Helvetica').fontSize(8).fillColor('#94a3b8')
      .text('Reconstructed from EyLog sign-ins + BrightHR leave — not Wren\'s live rota. * = inferred from the usual working pattern, not a sign-in record. Times are gross sign-in to sign-out.', x0, y + 10, { width: widths.reduce((a, b) => a + b, 0) });

    doc.end();
    const buf = await done;
    res.set({ 'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="rota-history-${data.week_start}.pdf"`, 'Content-Length': buf.length });
    res.send(buf);
  } catch (e) { console.error('rota history/pdf:', e.message); if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// GET /api/rota/history/person-pdf?person=<person_key>&year=YYYY — one person's yearly summary
router.get('/history/person-pdf', managerOnly, async (req, res) => {
  try {
    const personKey = String(req.query.person || '');
    const year = parseInt(req.query.year, 10);
    if (!personKey || !year) return res.status(400).json({ error: 'person and year are required' });
    const db = getPool();
    const { rows } = await db.query(
      `SELECT date, status, hours, display_name FROM rota_history_days
        WHERE person_key = $1 AND date BETWEEN $2 AND $3 ORDER BY date`,
      [personKey, `${year}-01-01`, `${year}-12-31`]
    );
    if (!rows.length) return res.status(404).json({ error: 'No reconstructed history for that person/year' });

    const displayName = rows[0].display_name;
    const leaveCounts = {}; HISTORY_LEAVE_STATUSES.forEach(s => (leaveCounts[s] = 0));
    let presentDays = 0, closedDays = 0, offDays = 0, totalHours = 0;
    let sickEpisodes = 0, prevSick = false;
    for (const r of rows) {
      const d = r.date.toISOString ? r.date.toISOString().slice(0, 10) : String(r.date).slice(0, 10);
      if (r.status === 'present' || r.status === 'present_pattern') { presentDays++; totalHours += Number(r.hours) || 0; }
      else if (r.status === 'closed') closedDays++;
      else if (r.status === 'off') offDays++;
      else if (HISTORY_LEAVE_STATUSES.includes(r.status)) leaveCounts[r.status]++;
      const isSick = r.status === 'sick';
      if (isSick && !prevSick) sickEpisodes++;
      prevSick = isSick;
      void d;
    }

    const doc = new PDFDoc({ size: 'A4', margins: { top: 50, bottom: 50, left: 50, right: 50 } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    const done = new Promise((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });

    doc.fontSize(17).fillColor('#0f172a').text(ownName('Your Nursery'));
    doc.fontSize(13).fillColor('#334155').text(`${year} rota summary — reconstructed`);
    doc.moveDown(0.3).fontSize(10).fillColor('#64748b').text(`Generated ${new Date().toISOString().slice(0, 10)}`);
    doc.moveDown(1);
    doc.fontSize(12).fillColor('#0f172a').text(displayName, { underline: false });
    doc.moveDown(0.8);

    const rowsOut = [
      ['Days present (incl. reconstructed)', String(presentDays)],
      ['Total hours (gross sign-in to sign-out)', (Math.round(totalHours * 100) / 100).toFixed(2)],
      ['Sick episodes', String(sickEpisodes)],
      ['Nursery closed days', String(closedDays)],
      ['Not scheduled (pattern)', String(offDays)],
      ...HISTORY_LEAVE_STATUSES.map(s => [HISTORY_STATUS_LABEL[s], String(leaveCounts[s])]),
    ];
    let y = doc.y;
    for (const [label, val] of rowsOut) {
      doc.font('Helvetica').fontSize(10).fillColor('#334155').text(label, 50, y, { width: 320 });
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#0f172a').text(val, 380, y, { width: 150, align: 'right' });
      y += 20;
    }
    doc.font('Helvetica').fontSize(8).fillColor('#94a3b8')
      .text('Reconstructed from EyLog sign-ins + BrightHR leave (plus the usual working pattern where neither says otherwise) — not a payroll record.', 50, y + 20, { width: 480 });

    doc.end();
    const buf = await done;
    res.set({ 'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="rota-history-person-${personKey}-${year}.pdf"`, 'Content-Length': buf.length });
    res.send(buf);
  } catch (e) { console.error('rota history/person-pdf:', e.message); if (!res.headersSent) res.status(500).json({ error: e.message }); }
});


/** Caps for a week, for a response body. Never throws — a figure that cannot be
 *  computed must not fail the save it was riding along with. */
async function capsPayload(db, weekStart) {
  try { return await rotaCaps.capsForWeek(db, weekStart); }
  catch (e) { console.error('rota b567 capsPayload:', e.message); return null; }
}

/** Approvers-only guard for the b567 endpoints. */
async function approverOnly(req, res, next) {
  try {
    const db = getPool();
    if (await approvers.isApprover(db, req.user)) return next();
    return res.status(403).json({
      error: `Only ${await approvers.approverLabel(db)} can decide this.`,
      code: 'approver_only',
    });
  } catch (e) { return res.status(500).json({ error: e.message }); }
}

/**
 * THE PUBLISH GATE. Returns one of:
 *   { blocked: true,  payload }                    → 409, caller returns it
 *   { blocked: false, override: true, over, ... }  → an approver pushed past it
 *   { blocked: false }                             → nothing over cap, or caps off
 *
 * An approver must give a reason to publish over cap. That is the only pressure
 * applied — it is not a refusal, because sometimes the right answer genuinely is
 * seven people in Pre-school and the reason is what makes that reviewable later.
 */
async function capGate(db, weekStart, req, body) {
  let result;
  try { result = await rotaCaps.overCapRoomDays(db, weekStart); }
  catch (e) {
    // A cap that cannot be computed must never stop a rota being published.
    console.error('rota b567 capGate:', e.message);
    return { blocked: false };
  }
  if (!result.enabled || !result.over.length) return { blocked: false };

  const over = result.over;
  const isApprover = await approvers.isApprover(db, req.user);
  const reason = String((body && body.override_reason) || '').trim();

  if (isApprover) {
    if (reason.length >= 10) {
      return { blocked: false, override: true, override_reason: reason.slice(0, 1000), over };
    }
    return {
      blocked: true,
      payload: {
        error: 'Some rooms are over their cap this week.',
        code: 'over_cap',
        over,
        approver: true,
        message: 'You can publish this anyway — say in a sentence why these rooms need the extra '
          + 'people, and it goes on the record with the rota.',
        needs: 'override_reason',
      },
    };
  }

  return {
    blocked: true,
    payload: {
      error: 'Some rooms are over their cap this week, so this rota needs agreeing first.',
      code: 'over_cap',
      over,
      approver: false,
      approver_label: await approvers.approverLabel(db),
      message: `${over.length} room-day${over.length === 1 ? '' : 's'} are over cap. Ask `
        + `${await approvers.approverLabel(db)} for each one, and publish once they have said yes.`,
    },
  };
}

/** Record an approver's over-cap publish. Logged, never silent. */
async function logCapOverride(db, weekId, weekStart, user, reason, over) {
  const summary = over.map(o => `${o.room_name} ${o.date}: ${o.rostered_people} v cap ${o.cap_people}`).join('; ');
  try {
    await db.query(`
      INSERT INTO rota_cap_requests
        (rota_week_id, shift_date, room_id, people_requested, cap_people, reason, requested_by,
         status, decided_by, decided_at, decided_note)
      SELECT $1, d.date::date, d.room_id, d.people, d.cap, $2, $3, 'approved', $3, NOW(),
             'Published over cap by an approver'
        FROM jsonb_to_recordset($4::jsonb) AS d(date text, room_id int, people int, cap int)
       WHERE NOT EXISTS (
         SELECT 1 FROM rota_cap_requests x
          WHERE x.shift_date = d.date::date AND x.room_id = d.room_id AND x.status = 'approved'
            AND x.people_requested >= d.people)`,
      [weekId, reason, user.id,
       JSON.stringify(over.map(o => ({ date: o.date, room_id: o.room_id,
                                       people: o.rostered_people, cap: o.cap_people })))]);
  } catch (e) { console.error('rota b567 logCapOverride:', e.message); }
  console.log(`[rota b567] ${user.name || 'staff #' + user.id} published ${weekStart} over cap — ${summary} — "${reason}"`);
  try {
    await notifyManagers(db, 'rota_cap_override', 'Rota published over cap',
      `${user.name || 'An approver'} published w/c ${weekStart} with ${over.length} room-day`
      + `${over.length === 1 ? '' : 's'} over cap. Reason: ${reason}`);
  } catch (_) { /* non-fatal */ }
}

// ── GET /api/rota/caps?date=YYYY-MM-DD — one day's caps, per room ────────────
router.get('/caps', async (req, res) => {
  const date = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date=YYYY-MM-DD required' });
  try { res.json(await rotaCaps.capsForDate(getPool(), date)); }
  catch (e) { console.error('rota /caps:', e.message); res.status(500).json({ error: e.message }); }
});

// ── GET /api/rota/week/:date/caps — the week's room-days, flat ────────────────
// Open to any authed staff member: the chip is part of reading the rota, and it
// carries counts of children only, never a child.
router.get('/week/:date/caps', async (req, res) => {
  try {
    const db = getPool();
    const ws = toWeekStart(req.params.date);
    const settings = await rotaCaps.capSettings(db);
    res.json({
      week_start: ws,
      caps_enabled: settings.caps_enabled,
      caps_mode: settings.caps_mode,
      caps_extra_people: settings.caps_extra_people,
      extras_need_approver: settings.extras_need_approver,
      is_approver: await approvers.isApprover(db, req.user),
      approver_label: await approvers.approverLabel(db),
      caps: await rotaCaps.capsForWeek(db, ws, { settings }),
    });
  } catch (e) {
    console.error('rota /week/:date/caps:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/rota/approvers — who may agree an extra ─────────────────────────
router.get('/approvers', async (req, res) => {
  try {
    const db = getPool();
    res.json({
      approvers: await approvers.approvers(db),
      label: await approvers.approverLabel(db),
      is_approver: await approvers.isApprover(db, req.user),
      note: 'These are the people who can agree extra hours: publishing a room over its cap, '
        + 'approving overtime while that is switched on, and granting new TOIL while the lock is on.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/rota/approvers { staff_ids:[...] } — approvers only ─────────────
router.post('/approvers', checkFeature, managerOnly, approverOnly, async (req, res) => {
  try {
    const db = getPool();
    const ids = await approvers.setApproverIds(db, (req.body || {}).staff_ids, req.user.id);
    res.json({ ok: true, approvers: await approvers.approvers(db), staff_ids: ids });
  } catch (e) {
    if (e.code === 'approvers_empty') return res.status(400).json({ error: e.message, code: e.code });
    res.status(500).json({ error: e.message });
  }
});

router.post('/cap-requests', checkFeature, managerOnly, async (req, res) => {
  const b = req.body || {};
  const date = String(b.shift_date || '');
  const roomId = parseInt(b.room_id, 10);
  const people = parseInt(b.people_requested, 10);
  const reason = String(b.reason || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'shift_date (YYYY-MM-DD) required' });
  if (!Number.isInteger(roomId)) return res.status(400).json({ error: 'room_id required' });
  if (!Number.isInteger(people) || people < 1) return res.status(400).json({ error: 'people_requested must be a positive number' });
  if (reason.length < 10) {
    return res.status(400).json({
      error: 'Say in a sentence why this day needs the extra person — that is what is being agreed.',
      code: 'reason_required',
    });
  }
  try {
    const db = getPool();
    const day = await rotaCaps.capsForDate(db, date);
    const row = day.rooms.find(r => Number(r.room_id) === roomId);
    if (!row) return res.status(404).json({ error: 'room not found' });
    if (day.closed) return res.status(400).json({ error: `${date} is closed (${day.closure}) — there is no cap to go over.` });
    if (people <= (row.cap_people == null ? 0 : row.cap_people)) {
      return res.status(400).json({
        error: `${row.room_name}'s cap on ${date} is ${row.cap_people} — ${people} is within it, so nothing needs agreeing.`,
        code: 'within_cap', cap: row,
      });
    }

    const { rows: wk } = await db.query('SELECT id FROM rota_weeks WHERE week_start = $1', [toWeekStart(date)]);
    const weekId = wk.length ? wk[0].id : null;

    let created;
    try {
      const { rows } = await db.query(`
        INSERT INTO rota_cap_requests
          (rota_week_id, shift_date, room_id, people_requested, cap_people, reason, requested_by)
        VALUES ($1, $2::date, $3, $4, $5, $6, $7) RETURNING *`,
        [weekId, date, roomId, people, row.cap_people, reason.slice(0, 2000), req.user.id]);
      created = rows[0];
    } catch (e) {
      // The partial unique index: one live ask per room-day.
      if (String(e.message).includes('rota_cap_requests_one_pending_uq')) {
        return res.status(409).json({
          error: `There is already a request waiting for ${row.room_name} on ${date}.`,
          code: 'already_pending',
        });
      }
      throw e;
    }

    // Tell the approvers, by name, with the reason. Staff/manager notification
    // only — nothing about this goes to a family.
    const who = req.user.name || `Staff #${req.user.id}`;
    const dayLabel = new Date(date + 'T00:00:00').toLocaleDateString('en-GB',
      { weekday: 'short', day: 'numeric', month: 'short' });
    for (const a of await approvers.approvers(db)) {
      // notify(category, recipientType, recipientId, …) — recipientType is the
      // literal 'staff', NOT the id. ladn.notifications has a CHECK constraint on
      // recipient_type ('staff'|'parent'|'all-staff'|'all-managers'), so passing an
      // id there makes the dispatcher's insert fail and the notification vanish
      // with only a console line. That is exactly what happened on the first run
      // of scripts/b567-probe.js: the ask was created and nobody was told.
      notify('rota_cap_request', 'staff', a.id,
        `${who} asks for ${people} in ${row.room_name}`,
        `${dayLabel} — cap is ${row.cap_people} (${row.children_booked} children booked, ratio needs `
        + `${row.legal_peak}). Reason: ${reason}`,
        { relatedTable: 'rota_cap_requests', relatedId: created.id });
    }

    res.status(201).json({ ok: true, request: created, cap: row });
  } catch (e) {
    console.error('rota /cap-requests POST:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/rota/cap-requests?status=pending ────────────────────────────────
router.get('/cap-requests', managerOnly, async (req, res) => {
  const status = ['pending', 'approved', 'declined', 'all'].includes(String(req.query.status))
    ? String(req.query.status) : 'pending';
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from)) ? String(req.query.from) : null;
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT cr.*, r.name AS room_name,
             rq.first_name || ' ' || rq.last_name AS requested_by_name,
             dc.first_name || ' ' || dc.last_name AS decided_by_name
        FROM rota_cap_requests cr
        LEFT JOIN rooms r  ON r.id  = cr.room_id
        LEFT JOIN staff rq ON rq.id = cr.requested_by
        LEFT JOIN staff dc ON dc.id = cr.decided_by
       WHERE ($1 = 'all' OR cr.status = $1)
         AND ($2::date IS NULL OR cr.shift_date >= $2::date)
       ORDER BY CASE cr.status WHEN 'pending' THEN 0 ELSE 1 END, cr.shift_date, cr.id DESC
       LIMIT 200`, [status, from]);
    res.json({
      status, requests: rows,
      is_approver: await approvers.isApprover(db, req.user),
      approver_label: await approvers.approverLabel(db),
    });
  } catch (e) {
    // This router is shared by every edition (ladn, demo_*, childrenscorner,
    // htps…). rota_cap_requests is migrated per schema, so an edition that has
    // not had b567's migration run gets an empty queue rather than a 500 — the
    // same degradation src/lib/rota-caps.js already does for the cap figures.
    if (/relation .* does not exist/i.test(e.message)) {
      return res.json({ status, requests: [], not_migrated: true,
        is_approver: false, approver_label: null });
    }
    console.error('rota /cap-requests GET:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/rota/cap-requests/:id/approve|decline — approvers only ─────────
for (const verb of ['approve', 'decline']) {
  router.post(`/cap-requests/:id/${verb}`, checkFeature, managerOnly, approverOnly, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'id must be a number' });
    try {
      const db = getPool();
      const { rows } = await db.query(
        `SELECT cr.*, r.name AS room_name FROM rota_cap_requests cr
           LEFT JOIN rooms r ON r.id = cr.room_id WHERE cr.id = $1`, [id]);
      if (!rows.length) return res.status(404).json({ error: 'Not found' });
      const row = rows[0];
      if (row.status !== 'pending') {
        return res.status(409).json({ error: `That request has already been ${row.status}.` });
      }
      if (Number(row.requested_by) === Number(req.user.id)) {
        return res.status(403).json({
          error: 'You cannot approve your own request. Publish it over cap with a reason instead — '
            + 'that records the same decision without pretending two people agreed it.',
          code: 'self_approval_blocked',
        });
      }
      const note = String((req.body || {}).note || '').trim().slice(0, 1000) || null;
      const { rows: upd } = await db.query(`
        UPDATE rota_cap_requests
           SET status = $1, decided_by = $2, decided_at = NOW(), decided_note = $3
         WHERE id = $4 AND status = 'pending' RETURNING *`,
        [verb === 'approve' ? 'approved' : 'declined', req.user.id, note, id]);
      if (!upd.length) return res.status(409).json({ error: 'That request was decided by someone else just now.' });

      const dayLabel = new Date(ymd(row.shift_date) + 'T00:00:00').toLocaleDateString('en-GB',
        { weekday: 'long', day: 'numeric', month: 'long' });
      if (row.requested_by) {
        notify(verb === 'approve' ? 'rota_cap_approved' : 'rota_cap_declined',
          'staff', row.requested_by,
          verb === 'approve'
            ? `${row.people_requested} agreed for ${row.room_name}`
            : `${row.room_name} stays at ${row.cap_people}`,
          `${dayLabel} — ${req.user.name || 'An approver'} ${verb === 'approve' ? 'agreed' : 'did not agree'} `
          + `${row.people_requested} in ${row.room_name} (cap ${row.cap_people}).`
          + (note ? ` Note: ${note}` : ''),
          { relatedTable: 'rota_cap_requests', relatedId: id });
      }
      res.json({ ok: true, request: upd[0] });
    } catch (e) {
      console.error(`rota /cap-requests/${verb}:`, e.message);
      res.status(500).json({ error: e.message });
    }
  });
}

// ── GET /api/rota/pattern-drift — the caps are only as good as the rota ──────
// Read-only. Leaver patterns that auto-generate would still roster, and active
// staff whose weekly pattern disagrees with their contract by more than 2h.
router.get('/pattern-drift', managerOnly, async (req, res) => {
  try {
    const tol = req.query.tolerance != null ? Number(req.query.tolerance) : 2;
    res.json(await rotaCaps.patternDrift(getPool(), {
      toleranceHours: Number.isFinite(tol) ? tol : 2,
      asOf: /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.as_of)) ? String(req.query.as_of) : undefined,
    }));
  } catch (e) {
    console.error('rota /pattern-drift:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/rota/friday-check — the one screen to look at before the week ───
// This week and next: rostered hours against comfortable hours per room, the
// over-cap approvals given, overtime and TOIL waiting, and pattern drift.
router.get('/friday-check', managerOnly, async (req, res) => {
  try {
    const db = getPool();
    const base = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.week)) ? String(req.query.week)
      : ymd(new Date());
    const thisWeek = toWeekStart(base);
    const nextWeek = addDaysStr(thisWeek, 7);
    const settings = await rotaCaps.capSettings(db);

    const weeks = [];
    for (const ws of [thisWeek, nextWeek]) {
      const caps = await rotaCaps.capsForWeek(db, ws, { settings });
      const byRoom = new Map();
      for (const c of caps) {
        if (c.closed) continue;
        let r = byRoom.get(c.room_id);
        if (!r) {
          r = { room_id: c.room_id, room_name: c.room_name, rostered_hours: 0,
                comfortable_hours: 0, over_days: [], days: [], rostered_days: 0,
                presence_samples: [] };
          byRoom.set(c.room_id, r);
        }
        r.rostered_hours += c.rostered_hours || 0;
        r.comfortable_hours += c.comfortable_hours || 0;
        if (c.rostered_people > 0) r.rostered_days++;
        if (c.presence_from_actual_times != null) r.presence_samples.push(c.presence_from_actual_times);
        if (c.status === 'over') r.over_days.push({ date: c.date, rostered_people: c.rostered_people, cap_people: c.cap_people });
        r.days.push({ date: c.date, rostered_people: c.rostered_people, cap_people: c.cap_people,
                      legal_peak: c.legal_peak, comfortable_peak: c.comfortable_peak,
                      children_booked: c.children_booked, status: c.status });
      }
      const rooms = [...byRoom.values()].map(r => {
        const presence = r.presence_samples.length
          ? Math.round((r.presence_samples.reduce((a, n) => a + n, 0) / r.presence_samples.length) * 100) / 100
          : null;
        const out = {
          room_id: r.room_id, room_name: r.room_name, over_days: r.over_days, days: r.days,
          rostered_hours: Math.round(r.rostered_hours * 10) / 10,
          comfortable_hours: Math.round(r.comfortable_hours * 10) / 10,
          difference_hours: Math.round((r.rostered_hours - r.comfortable_hours) * 10) / 10,
          // How much of the child presence behind `comfortable_hours` is real
          // sign-in/out times rather than "booked, so assumed in all day". Low
          // here means the comfortable figure is inflated — see
          // comfortableHoursFromSlots() in src/lib/rota-caps.js.
          presence_from_actual_times: presence,
          has_rota: r.rostered_days > 0,
        };
        out.direction = !out.has_rota ? 'no_rota'
          : (out.rostered_hours > out.comfortable_hours ? 'above_comfortable'
            : (out.rostered_hours < out.comfortable_hours ? 'below_comfortable' : 'level'));
        return out;
      });
      const { rows: approvals } = await db.query(`
        SELECT cr.id, cr.shift_date, cr.room_id, cr.people_requested, cr.cap_people, cr.reason,
               cr.status, r.name AS room_name,
               dc.first_name || ' ' || dc.last_name AS decided_by_name
          FROM rota_cap_requests cr
          LEFT JOIN rooms r  ON r.id  = cr.room_id
          LEFT JOIN staff dc ON dc.id = cr.decided_by
         WHERE cr.shift_date BETWEEN $1::date AND ($1::date + 4)
         ORDER BY cr.shift_date, cr.id`, [ws]);
      weeks.push({ week_start: ws, rooms, cap_requests: approvals });
    }

    // Overtime + TOIL waiting. Both are read with a guard: a schema that has not
    // had the HR tables migrated must degrade to zero, not to a 500.
    let overtimePending = [];
    try {
      const { rows } = await db.query(`
        SELECT o.id, o.staff_id, o.hours, o.date::date AS date, o.settlement_preference,
               s.first_name || ' ' || s.last_name AS staff_name
          FROM hr_overtime o LEFT JOIN staff s ON s.id = o.staff_id
         WHERE o.status = 'pending' ORDER BY o.date DESC LIMIT 50`);
      overtimePending = rows;
    } catch (_) { overtimePending = []; }

    let toilRecent = [];
    try {
      const { rows } = await db.query(`
        SELECT t.id, t.staff_id, t.type, t.hours, t.occurred_on,
               s.first_name || ' ' || s.last_name AS staff_name
          FROM toil_entries t LEFT JOIN staff s ON s.id = t.staff_id
         WHERE t.occurred_on >= (CURRENT_DATE - 28) ORDER BY t.occurred_on DESC LIMIT 50`);
      toilRecent = rows;
    } catch (_) { toilRecent = []; }

    let drift = null;
    try { drift = await rotaCaps.patternDrift(db); } catch (_) { drift = null; }

    let toilLock = null;
    try { toilLock = await require('./toil').readToilLock(db); } catch (_) { toilLock = null; }

    res.json({
      generated_at: new Date().toISOString(),
      caps_enabled: settings.caps_enabled,
      extras_need_approver: settings.extras_need_approver,
      toil_lock: toilLock,
      is_approver: await approvers.isApprover(db, req.user),
      approver_label: await approvers.approverLabel(db),
      weeks,
      overtime_pending: overtimePending,
      toil_recent: toilRecent,
      pattern_drift: drift,
      note: 'Comfortable hours = what each room needs across the open day with one spare pair of hands '
        + 'in every slot that has children in it. Above it is not automatically wrong — it is the number '
        + 'the 6 Nov staffing report was about.',
      comfortable_hours_caveat: 'It is an UPPER BOUND, not a target. A booked child with no recorded '
        + 'sign-in or sign-out time is counted as present for the whole 08:00-18:00 window, so every '
        + 'slot carries more children than really attend and the figure comes out high. '
        + 'presence_from_actual_times says how much of it rests on real times. Use it to compare rooms '
        + 'and weeks, never as a number to staff up to.',
    });
  } catch (e) {
    console.error('rota /friday-check:', e.message);
    res.status(500).json({ error: e.message });
  }
});



const HISTORY_ABSENCE_STATUSES = ['annual_leave', 'sick', 'toil', 'unpaid', 'training',
  'mandatory_leave', 'medical', 'other_leave'];
const HISTORY_PRESENT_STATUSES = ['present', 'present_pattern'];

// Room text in staff_work_patterns is written three ways ('Babies', 'Preschool',
// 'Pre-school') plus NULL — see the b546 data audit. normaliseRoomId() upstream copes via a
// first-three-characters match; a room FILTER has to do the same or searching "Pre-school"
// silently drops the 35 'Preschool' rows.
function historyRoomClause(roomParam, rooms, params) {
  if (!roomParam) return '';
  const room = rooms.find(r => String(r.id) === String(roomParam))
            || rooms.find(r => r.name.toLowerCase() === String(roomParam).toLowerCase());
  if (!room) return '';
  const stem = room.name.toLowerCase().replace(/[^a-z]/g, '').substring(0, 3);
  params.push(room.id, stem);
  return ` AND (h.room_id = $${params.length - 1}
                OR regexp_replace(lower(COALESCE(h.room, '')), '[^a-z]', '', 'g') LIKE $${params.length} || '%')`;
}

async function historySearch(db, q, opts = {}) {
  const { rows: rooms } = await db.query('SELECT id, name FROM rooms ORDER BY id');

  const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || '') ? q.from : '2020-01-01';
  const to   = /^\d{4}-\d{2}-\d{2}$/.test(q.to || '')   ? q.to   : new Date().toISOString().slice(0, 10);
  const params = [from, to];
  let where = ' WHERE h.date BETWEEN $1 AND $2';

  if (q.staff_id && /^\d+$/.test(String(q.staff_id))) {
    params.push(Number(q.staff_id));
    where += ` AND h.staff_id = $${params.length}`;
  }
  if (q.status) {
    // A group name ('present' / 'absence') or one exact status.
    const group = q.status === 'absence' ? HISTORY_ABSENCE_STATUSES
                : q.status === 'present' ? HISTORY_PRESENT_STATUSES
                : [q.status];
    params.push(group);
    where += ` AND h.status = ANY($${params.length})`;
  }
  if (q.era === 'wren_rota' || q.era === 'reconstructed') {
    params.push(q.era);
    where += ` AND h.era = $${params.length}`;
  }
  where += historyRoomClause(q.room, rooms, params);

  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 400, 1), 5000);

  // Two queries over the same WHERE: the page of rows, and the totals for the WHOLE match
  // (not just the page — a total that changed when you paged would be worse than none).
  const rowsQ = db.query(
    `SELECT h.era, h.staff_id, h.person_key, h.display_name, h.date::text AS date, h.status,
            h.in_time::text AS in_time, h.out_time::text AS out_time, h.hours,
            h.planned_start::text AS planned_start, h.planned_end::text AS planned_end,
            h.break_minutes, h.break_start::text AS break_start, h.planned_hours,
            h.room, h.room_id, h.source, h.confidence
       FROM rota_history_unified h ${where}
      ORDER BY h.date DESC, h.display_name
      LIMIT ${limit}`, params);

  const totalsQ = db.query(
    `SELECT count(*)::int                                            AS rows_total,
            count(DISTINCT h.person_key)::int                        AS people,
            min(h.date)::text                                        AS first_date,
            max(h.date)::text                                        AS last_date,
            COALESCE(SUM(h.hours) FILTER (WHERE h.status = ANY($${params.length + 1})), 0)::numeric AS hours_present,
            count(*) FILTER (WHERE h.status = ANY($${params.length + 1}))::int   AS days_present,
            count(*) FILTER (WHERE h.status = ANY($${params.length + 2}))::int   AS days_absent,
            count(*) FILTER (WHERE h.status = 'sick')::int           AS days_sick,
            count(*) FILTER (WHERE h.status = 'annual_leave')::int   AS days_annual_leave,
            count(*) FILTER (WHERE h.status = 'toil')::int           AS days_toil,
            count(*) FILTER (WHERE h.status = 'not_employed')::int   AS days_not_employed,
            count(*) FILTER (WHERE h.confidence = 'high')::int       AS rows_high_confidence
       FROM rota_history_unified h ${where}`,
    [...params, HISTORY_PRESENT_STATUSES, HISTORY_ABSENCE_STATUSES]);

  const [rowsRes, totalsRes] = await Promise.all([rowsQ, totalsQ]);
  const totals = totalsRes.rows[0];
  totals.hours_present = Math.round(Number(totals.hours_present) * 100) / 100;

  // Cost, only for a viewer allowed to see pay, and only where a rate is actually stored.
  // An hourly rate today is not what someone was paid in 2021, so this is labelled an
  // estimate at TODAY's rate everywhere it is shown — never presented as historical payroll.
  let cost = null;
  if (opts.canViewSalaries) {
    const { rows: cr } = await db.query(
      `SELECT COALESCE(SUM(h.hours * s.hourly_rate), 0)::numeric      AS cost,
              COALESCE(SUM(h.hours) FILTER (WHERE s.hourly_rate IS NULL), 0)::numeric AS hours_without_rate,
              count(DISTINCT h.staff_id) FILTER (WHERE s.hourly_rate IS NULL)::int    AS staff_without_rate
         FROM rota_history_unified h
         JOIN staff s ON s.id = h.staff_id
         ${where} AND h.status = ANY($${params.length + 1})`,
      [...params, HISTORY_PRESENT_STATUSES]);
    cost = {
      estimate: Math.round(Number(cr[0].cost) * 100) / 100,
      hours_without_rate: Math.round(Number(cr[0].hours_without_rate) * 100) / 100,
      staff_without_rate: cr[0].staff_without_rate,
      basis: "today's hourly_rate × reconstructed hours — an estimate, not a payroll record",
    };
  }

  return {
    from, to, limit, returned: rowsRes.rows.length, rows: rowsRes.rows,
    totals, cost, cost_included: !!opts.canViewSalaries,
    rooms, status_labels: HISTORY_STATUS_LABEL,
    note: 'Wren rota weeks in the past appear here automatically; before 21 Apr 2026 the day '
        + 'is reconstructed from the BrightHR working-time pattern, BrightHR absence and (where '
        + 'they exist) EyLog sign-ins or Wren clock events.',
  };
}

// GET /api/rota/history/search — filter by staff, date range, room, status, era
router.get('/history/search', managerOnly, async (req, res) => {
  try {
    // canViewSalaries is ASYNC (it may fall through to a capability lookup). Without the
    // await this is a Promise, every truthiness test passes, and a deputy manager — who is
    // deliberately excluded from pay — gets the cost column.
    const maySeePay = await canViewSalaries(req.user);
    res.json(await historySearch(getPool(), req.query, { canViewSalaries: maySeePay }));
  } catch (e) {
    console.error('rota history/search:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/rota/history/search.csv — the same search, as a file
router.get('/history/search.csv', managerOnly, async (req, res) => {
  try {
    const maySeePay = await canViewSalaries(req.user);   // async — see /history/search above
    const data = await historySearch(getPool(), { ...req.query, limit: req.query.limit || 5000 },
      { canViewSalaries: maySeePay });
    const cols = ['date', 'staff_id', 'display_name', 'status', 'era', 'room',
      'planned_start', 'planned_end', 'break_start', 'break_minutes', 'planned_hours',
      'in_time', 'out_time', 'hours', 'source', 'confidence'];
    const esc = v => {
      if (v == null) return '';
      const s = String(v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = [cols.join(',')];
    for (const r of data.rows) {
      lines.push(cols.map(c => esc(c === 'status' ? (HISTORY_STATUS_LABEL[r.status] || r.status) : r[c])).join(','));
    }
    // The totals go in the file too — a CSV someone opens in six months should carry the
    // same figures the screen showed, including whether cost was part of it.
    lines.push('');
    lines.push(`# ${data.from} to ${data.to} · ${data.totals.rows_total} person-days · ${data.totals.people} people`);
    lines.push(`# days present ${data.totals.days_present} · hours ${data.totals.hours_present} · absence days ${data.totals.days_absent}`);
    if (data.cost) lines.push(`# estimated cost GBP ${data.cost.estimate.toFixed(2)} (${data.cost.basis})`);
    else lines.push('# cost omitted — this account cannot view staff pay');
    res.set({ 'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="rota-history-${data.from}-to-${data.to}.csv"` });
    res.send(lines.join('\n'));
  } catch (e) {
    console.error('rota history/search.csv:', e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

// GET /api/rota/history/staff — the people who appear in the history, for the filter
router.get('/history/staff', managerOnly, async (req, res) => {
  try {
    const { rows } = await getPool().query(
      `SELECT h.staff_id, h.person_key, max(h.display_name) AS display_name,
              count(*)::int AS days, min(h.date)::text AS first_date, max(h.date)::text AS last_date
         FROM rota_history_unified h
        GROUP BY h.staff_id, h.person_key
        ORDER BY max(h.display_name)`);
    res.json(rows);
  } catch (e) {
    console.error('rota history/staff:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/rota/week/:date/sync-absences — pull approved leave onto this week's shifts.
// Runs automatically on every week load; this is the explicit button for when someone wants
// to see it happen, and the hook absence approval calls.
router.post('/week/:date/sync-absences', checkFeature, managerOnly, async (req, res) => {
  try {
    const ws = toWeekStart(req.params.date);
    const result = await absenceSync.syncWeek(getPool(), ws);
    res.json({ week_start: ws, ...result,
      note: 'Only ever marks a shift absent — never un-marks one, because a manager marking '
          + 'someone absent on the grid is not something this can see.' });
  } catch (e) {
    console.error('rota sync-absences:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── b712 — "Build next week" (managers) and what staff see on Seed. Both sit behind
// router.use(authenticate) above.
router.get('/builder-status', async (req, res) => res.json({ on: await b712On() }));   // rc8 gate: the pages ask before showing anything of b712
router.use('/builder', b712Gate, require('./rota-builder'));
router.use('/staff-view', b712Gate, async (req, res, next) => {   // 1827: may this person see colleagues' hours?
  req.rotaWhole = hasRole(req.user, ['manager', 'deputy_manager', 'admin']) || (await getRotaSettings(getPool())).staff_see_whole_rota === true;
  next();
}, require('./rota-staff-view'));

module.exports = router;
