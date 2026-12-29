'use strict';
/**
 * Task 1437 (26 Dec 2026): one reading of a medicine record and its corrections, for every screen, export and timeline.
 *
 * A saved medicine_records row is never changed. A correction is one or more medicine_record_amendments rows sharing a batch_id
 * (src/routes/medicine.js, b605). Wherever the record is shown, the correction stands BESIDE what was first written:
 *   row.corrections   newest first: { created_at, reason, amended_by_name, witness_name, changes: [...], text }
 *                     `text` is the whole correction in words, plain text (escape it before it goes in a page)
 *   row.original      what was first written, for the corrected fields only
 *   row.corrected     what those fields read now
 * The row's own fields stay as first written, unless { apply: true }: then they read as they are now (the cards staff give medicine from).
 *
 * WHO MAY SEE IT is not decided here. Ask only for records the person may already open: the medicine_record permission
 * (wren-docs/decisions/2026-06-06-medicine-per-staff-permissions.md), and medicine_signoff for the exports.
 */
const FIELDS = { medicine_name: 'Medicine', dose: 'Dose', time_given: 'Time given', temperature: 'Temperature', notes: 'Notes' };
const LONDON = { timeZone: 'Europe/London' };
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const valid = (d) => d != null && d !== '' && !Number.isNaN(new Date(d).getTime());
const clock = (d) => new Date(d).toLocaleTimeString('en-GB', { ...LONDON, hour: '2-digit', minute: '2-digit' });
const when = (d) => `${new Date(d).toLocaleDateString('en-GB', { ...LONDON, day: 'numeric', month: 'short', year: 'numeric' })}, ${clock(d)}`;

/** A corrected time is typed as 14:30. This puts it on the day the medicine was recorded (nursery clock), so it stays a real time. */
function onDay(day, hm) {
  if (!HM.test(String(hm || '')) || !valid(day)) return hm;
  const guess = new Date(`${new Date(day).toLocaleDateString('en-CA', LONDON)}T${hm}:00Z`);
  const [h, m] = clock(guess).split(':').map(Number), [wh, wm] = hm.split(':').map(Number);
  let off = (h * 60 + m) - (wh * 60 + wm); if (off < -720) off += 1440;          // the clock is 0 or 60 minutes ahead of UTC
  return new Date(guess.getTime() - off * 60000);
}
/** One value in words. */
function words(field, v) {
  if (v == null || String(v).trim() === '') return 'blank';
  if (field === 'time_given') return HM.test(v) ? v : valid(v) ? clock(v) : String(v);
  if (field === 'temperature') return `${v}°C`;
  return `"${v}"`;
}
const inWords = (b) => `${b.changes.map((c) => `${FIELDS[c.field_name] || c.field_name} was ${words(c.field_name, c.old_value)}, corrected to ${words(c.field_name, c.new_value)}`).join('; ')}`
  + ` (${when(b.created_at)}, by ${b.amended_by_name || 'staff'}, witnessed by ${b.witness_name || 'not recorded'})${b.reason ? `. Reason: ${b.reason}` : ''}`;

/** Map(record id -> corrections, oldest first). No corrections table on this database = no corrections. */
async function load(db, ids) {
  const out = new Map();
  if (!ids.length) return out;
  let rows = [];
  try {
    ({ rows } = await db.query(`
      SELECT a.*, s.first_name || ' ' || s.last_name AS amended_by_name
        FROM medicine_record_amendments a LEFT JOIN staff s ON s.id = a.amended_by
       WHERE a.medicine_record_id = ANY($1::int[]) ORDER BY a.created_at ASC, a.id ASC`, [ids.map(Number)]));
  } catch (e) { if (e.code !== '42P01') throw e; }
  for (const a of rows) {
    const list = out.get(a.medicine_record_id) || out.set(a.medicine_record_id, []).get(a.medicine_record_id);
    let b = list.find((x) => x.batch_id === a.batch_id);
    if (!b) list.push(b = { batch_id: a.batch_id, created_at: a.created_at, reason: a.reason, amended_by_name: a.amended_by_name, witness_name: a.witness_name, changes: [] });
    b.changes.push({ field_name: a.field_name, old_value: a.old_value, new_value: a.new_value });
  }
  for (const list of out.values()) for (const b of list) b.text = inWords(b);
  return out;
}

/** Put the corrections beside each row. Rows need `id`, and the fields they want compared. Returns the same rows. */
async function attach(db, rows, { apply = false } = {}) {
  if (!rows.length) return rows;
  const by = await load(db, rows.map((r) => r.id));
  for (const row of rows) {
    const list = by.get(row.id) || [];
    row.corrections = [...list].reverse();
    if (!list.length) continue;
    row.corrected_at = list[list.length - 1].created_at; row.original = {}; row.corrected = {};
    for (const b of list) for (const c of b.changes) {
      if (!Object.prototype.hasOwnProperty.call(row.original, c.field_name)) row.original[c.field_name] = row[c.field_name] === undefined ? c.old_value : row[c.field_name];
      row.corrected[c.field_name] = c.field_name === 'time_given' ? onDay(row.original.time_given || row.created_at, c.new_value) : c.new_value;
    }
    if (apply) for (const f of Object.keys(row.corrected)) if (Object.prototype.hasOwnProperty.call(row, f)) row[f] = row.corrected[f];
  }
  return rows;
}

module.exports = { FIELDS, load, attach, onDay, words, when };
