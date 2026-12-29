'use strict';
/**
 * b760 (16 Dec 2026) — "Pay or hours change from <date>".
 *
 * The audit found staff_pay_changes empty on live: rises were typed over the old figure, so Wren had no
 * history and could not split a month at the old and new rate. This is the one way to change pay or
 * hours with a date:
 *   - it writes a dated row to staff_pay_changes (old figure, new figure, from when, who, why);
 *   - it moves the staff record on, once the date has come (a future change waits; applyDue() moves it);
 *   - payroll (src/lib/payroll-file.js) reads the rows and pays each day at the figure in force that day.
 *
 * Staff id 1 is never written by this module.
 * Nothing here logs or returns a name.
 */
const FIELDS = {
  hourly: { column: 'hourly_rate', label: 'hourly rate', min: 0.01, max: 200 },
  annual: { column: 'fixed_annual_salary', label: 'salary', min: 1, max: 500000 },
  hours: { column: 'hours_per_week', label: 'hours a week', min: 0.25, max: 60 },
};
const isYmd = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const todayYmd = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
const num = v => (v == null || v === '' ? null : Number(v));

/** Run fn inside one transaction with the b675 logging trigger standing aside (this module writes its own dated row). */
async function quietly(db, fn) {
  const client = typeof db.connect === 'function' ? await db.connect() : db;
  const own = client !== db;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('wren.pay_change_logged', 'on', true)`);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already gone */ }
    throw e;
  } finally { if (own) client.release(); }
}

async function currentFigures(db, staffId) {
  const { rows } = await db.query(
    `SELECT id, hourly_rate, fixed_annual_salary, COALESCE(hours_per_week, contracted_hours) AS hours FROM staff WHERE id = $1`, [staffId]);
  if (!rows.length) return null;
  return { hourly: num(rows[0].hourly_rate), annual: num(rows[0].fixed_annual_salary), hours: num(rows[0].hours) };
}

/** Every change for one person, oldest first. Ids, figures and dates only. */
async function history(db, staffId) {
  const { rows } = await db.query(
    `SELECT id, field, old_value, new_value, effective_date::text AS effective_date, recorded_at, source, voided_at, note, recorded_by, applied_at
       FROM staff_pay_changes WHERE staff_id = $1 ORDER BY effective_date, id`, [staffId])
    .catch(async e => {
      if (e.code !== '42703') throw e;        // before the b760 migration: no note / recorded_by / applied_at
      return db.query(`SELECT id, field, old_value, new_value, effective_date::text AS effective_date, recorded_at, source, voided_at
                         FROM staff_pay_changes WHERE staff_id = $1 ORDER BY effective_date, id`, [staffId]);
    });
  return rows.map(r => ({ ...r, old_value: num(r.old_value), new_value: num(r.new_value) }));
}

/**
 * Record a change. { staffId, field: 'hourly'|'annual'|'hours', newValue, effectiveDate, note, by }
 * Returns { id, field, old_value, new_value, effective_date, applied } or throws an Error with .status.
 */
async function record(db, { staffId, field, newValue, effectiveDate, note, by }) {
  const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
  staffId = Number(staffId);
  if (!Number.isInteger(staffId) || staffId <= 0) throw bad('Which member of staff?');
  if (staffId === 1) throw bad("Staff 1's record is protected and is not changed from here.", 403);
  const F = FIELDS[field];
  if (!F) throw bad("Choose what is changing: the hourly rate, the salary or the hours a week.");
  const value = Number(newValue);
  if (!Number.isFinite(value) || value < F.min || value > F.max) throw bad(`That ${F.label} does not look right.`);
  if (!isYmd(effectiveDate)) throw bad('Give the date the change starts from.');
  const today = todayYmd();
  if (effectiveDate < '2020-01-01' || effectiveDate > `${Number(today.slice(0, 4)) + 2}-12-31`) throw bad('That date is too far away to be right.');

  return quietly(db, async c => {
    const cur = await currentFigures(c, staffId);
    if (!cur) throw bad('No such member of staff.', 404);
    const { rows: prior } = await c.query(
      `SELECT id, old_value, new_value, effective_date::text AS effective FROM staff_pay_changes
        WHERE staff_id = $1 AND field = $2 AND voided_at IS NULL ORDER BY effective_date, id`, [staffId, field]);
    if (prior.some(p => p.effective === effectiveDate)) throw bad(`There is already a change to the ${F.label} on that date. Void it first, or pick another date.`, 409);
    // What the figure was just before this date: the last earlier change's new figure, else the next later
    // change's old figure, else what the record says today.
    const before = prior.filter(p => p.effective < effectiveDate).pop();
    const after = prior.find(p => p.effective > effectiveDate);
    const old = before ? num(before.new_value) : after ? num(after.old_value) : cur[field];
    if (old != null && Math.abs(old - value) < 0.0001) throw bad(`The ${F.label} is already ${value} then: nothing to change.`, 409);
    const applies = effectiveDate <= today && !after;            // the latest change, and its day has come: the record moves now
    const { rows: [row] } = await c.query(
      `INSERT INTO staff_pay_changes (staff_id, field, old_value, new_value, effective_date, source, recorded_by, note, applied_at)
       VALUES ($1, $2, $3, $4, $5::date, 'roost', $6, $7, CASE WHEN $8::boolean THEN now() END)
       RETURNING id, field, old_value, new_value, effective_date::text AS effective_date`,
      [staffId, field, old, value, effectiveDate, by || null, note ? String(note).slice(0, 300) : null, applies]);
    if (after) {
      // A change slotted in before a later one: the later one now starts from this figure.
      await c.query(`UPDATE staff_pay_changes SET old_value = $2 WHERE id = $1`, [after.id, value]);
    }
    if (applies) await setFigure(c, staffId, field, value);
    return { ...row, old_value: num(row.old_value), new_value: num(row.new_value), applied: applies };
  });
}

async function setFigure(c, staffId, field, value) {
  if (Number(staffId) === 1) return;
  if (field === 'hours') await c.query(`UPDATE staff SET hours_per_week = $2, contracted_hours = $2, updated_at = now() WHERE id = $1 AND id <> 1`, [staffId, value]);
  else await c.query(`UPDATE staff SET ${FIELDS[field].column} = $2, updated_at = now() WHERE id = $1 AND id <> 1`, [staffId, value]);
}

/**
 * Move the staff record on for changes whose day has come (a rise entered ahead of time). Safe to call on
 * every page load: it does nothing when nothing is due. Only rows this module wrote (source 'roost') are applied.
 */
async function applyDue(db) {
  const today = todayYmd();
  let due;
  try {
    ({ rows: due } = await db.query(
      `SELECT id, staff_id, field, new_value FROM staff_pay_changes
        WHERE source = 'roost' AND voided_at IS NULL AND applied_at IS NULL AND effective_date <= $1::date AND staff_id <> 1
        ORDER BY effective_date, id`, [today]));
  } catch (e) { if (['42703', '42P01'].includes(e.code)) return 0; throw e; }
  if (!due.length) return 0;
  return quietly(db, async c => {
    let n = 0;
    for (const d of due) {
      await setFigure(c, d.staff_id, d.field, num(d.new_value));
      await c.query(`UPDATE staff_pay_changes SET applied_at = now() WHERE id = $1 AND applied_at IS NULL`, [d.id]);
      n++;
    }
    return n;
  });
}

module.exports = { FIELDS, record, history, applyDue, currentFigures, todayYmd };
