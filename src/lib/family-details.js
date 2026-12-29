'use strict';

// [enquiries column, waiting_list column]
const PAIRS = [
  ['child_first_name',     'child_first_name'],
  ['child_last_name',      'child_last_name'],
  ['child_dob',            'child_dob'],
  ['parent_name',          'parent_name'],
  ['parent_email',         'parent_email'],
  ['parent_phone',         'parent_phone'],
  ['preferred_room',       'room_needed'],
  ['preferred_start_date', 'expected_start_date'],
];
const ENQUIRY_FIELDS = PAIRS.map(p => p[0]);
const TO_WAITLIST = Object.fromEntries(PAIRS);
const TO_ENQUIRY  = Object.fromEntries(PAIRS.map(([e, w]) => [w, e]));
const DATE_FIELDS = new Set(['child_dob', 'preferred_start_date', 'expected_start_date']);
const DATE_LABELS = { child_dob: 'Date of birth', preferred_start_date: 'Start date', expected_start_date: 'Start date' };

// Only the keys present in `body` are read, so a form that sends just what changed never
// overwrites a field nobody touched. '' clears a field — except the phone: b532 made a
// phone mandatory at every creation point, and an edit must not be the way round that.
function fromBody(body, fields) {
  const out = {};
  for (const f of fields) {
    if (!Object.prototype.hasOwnProperty.call(body || {}, f)) continue;
    let v = body[f] === null || body[f] === undefined ? '' : String(body[f]).trim();
    if (f === 'parent_phone' && !v) continue;
    if (!v) { out[f] = null; continue; }
    if (f === 'parent_email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new Error('That email address does not look right.');
    if (DATE_FIELDS.has(f)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(new Date(v))) throw new Error(`${DATE_LABELS[f]} must be a date.`);
    }
    if (v.length > 200) v = v.slice(0, 200);
    out[f] = v;
  }
  return out;
}

async function update(db, table, id, values) {
  const keys = Object.keys(values);
  if (!keys.length) return null;
  const sets = keys.map((k, i) => `${k} = $${i + 2}`);
  if (table === 'enquiries') sets.push('updated_at = NOW()'); // waiting_list has no updated_at
  const { rows } = await db.query(
    `UPDATE ${table} SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
    [id, ...keys.map(k => values[k])]);
  return rows[0] || null;
}

// The mirror carries real values only, never a blank: the Waiting list tab's Update box
// sends every field whether it changed or not, so an empty email there would otherwise
// wipe the email the family gave on their enquiry.
function translate(values, map) {
  const out = {};
  for (const [k, v] of Object.entries(values)) {
    if (!map[k] || v === null || v === undefined || v === '') continue;
    out[map[k]] = v;
  }
  return out;
}

// Enquiry edited → the family's live waiting-list row, if they have one.
async function mirrorToWaitlist(db, enquiryId, enquiryValues) {
  // 787 — the entry in use, the same one the board shows, when a card has more than one.
  const { rows } = await db.query(
    `SELECT x.id FROM waiting_list x WHERE x.enquiry_id = $1 AND x.merged_into_id IS NULL ${require('./card-gaps').BEST_ENTRY}`, [enquiryId]);
  if (!rows.length) return null;
  return update(db, 'waiting_list', rows[0].id, translate(enquiryValues, TO_WAITLIST));
}

// Waiting-list row edited → the Pipeline card it came from, if any.
async function mirrorToEnquiry(db, enquiryId, waitlistValues) {
  if (!enquiryId) return null;
  return update(db, 'enquiries', enquiryId, translate(waitlistValues, TO_ENQUIRY));
}

// 787 (27 Dec 2026) — a start date or a birthday CHANGED on the child's own record → their card and their
// waiting-list entry. Only what this save changed: a date that already disagreed is not settled on the
// quiet by somebody saving a phone number, it stays in the Pipeline's "To check" list for a person.
// Not the other way round: a child's start date moves the bill, so that is only ever typed on the child.
async function mirrorFromChild(db, enquiryId, before, after) {
  if (!enquiryId || !before || !after) return null;
  const values = {};
  if (after.start_date && after.start_date !== before.start_date) values.preferred_start_date = after.start_date;
  if (after.date_of_birth && after.date_of_birth !== before.date_of_birth) values.child_dob = after.date_of_birth;
  if (!Object.keys(values).length) return null;
  await update(db, 'enquiries', enquiryId, values);
  await mirrorToWaitlist(db, enquiryId, values);
  return Object.keys(values);
}

module.exports = { mirrorFromChild, ENQUIRY_FIELDS, WAITLIST_FIELDS: PAIRS.map(p => p[1]), fromBody, update, mirrorToWaitlist, mirrorToEnquiry };
