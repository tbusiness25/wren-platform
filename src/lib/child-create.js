'use strict';
// ===========================================================================
// child-create.js (27 Dec 2026, task 787 / M-037): one way to add a child.
//
// Roost's "Add child", the waiting list's "Enrol" and the registration form each did their own
// version of the same two steps, and each forgot something different. Add child left the family on
// the waiting list, and their place, start date, EY number and deposit stayed behind with it.
//
//   createChild(db, fields)        writes the child, once. Says so if they are already in Wren.
//   linkFamily(db, childId, opts)  joins the child to the family's waiting-list entry and card, and
//                                  brings the start date, room, EY number and deposit along.
//   waitingEntryFor(db, child)     the entry this child has, if any, for the page to ask about.
//
// The school and setting importers keep their own INSERTs: they bring in whole lists, not a family
// from the waiting list. Unqualified table names on purpose: every edition has its own search_path.
// Never log what these are called with: ids and counts only.
// ===========================================================================

const DEDUPE = require('./child-dedupe');

// Column names go into the SQL, so only these can be given.
const FIELDS = new Set(['first_name', 'last_name', 'date_of_birth', 'room_id', 'key_person_id',
  'parent_1_name', 'parent_1_email', 'parent_1_phone', 'allergies', 'medical_notes',
  'photo_consent', 'funded_hours', 'start_date', 'is_active']);
const DATES = { date_of_birth: 'Date of birth', start_date: 'Start date' };

const refuse = (status, message, code) => Object.assign(new Error(message), { status, code });
const oneSpace = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ');
const londonToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });

// "Baby Room", "baby", "Pre-School " → the room itself. A day pattern or a name nobody has → null.
async function roomFromText(db, text) {
  const t = oneSpace(text).toLowerCase();
  if (!t) return null;
  const { rows } = await db.query(
    `SELECT id, name FROM rooms
      WHERE lower(name) = $1 OR ($1 LIKE '%baby%' AND lower(name) LIKE '%baby%')
         OR ($1 LIKE '%pre%' AND lower(name) LIKE '%pre%')
      ORDER BY (lower(name) = $1) DESC, id LIMIT 1`, [t]);
  return rows[0] || null;
}

/** A date as YYYY-MM-DD, or null: "2025-02-31" has the right shape and is no day. */
function realDate(v) {
  const iso = DEDUPE.dobIso(v), d = iso && new Date(iso + 'T00:00:00Z');
  return iso && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : null;
}

/**
 * Create a child. Refuses (err.status, err.code) rather than guessing.
 * @param {object} fields  children columns → values, FIELDS only. Blank text is stored as nothing.
 * @param {object} [opts]  allowDuplicate: make the row even if this name and date of birth is already in Wren
 * @returns {Promise<object>} the new children row
 */
async function createChild(db, fields, { allowDuplicate = false } = {}) {
  const f = {};
  for (const [k, raw] of Object.entries(fields || {})) {
    if (!FIELDS.has(k)) throw new Error(`createChild does not know the field ${k}`);
    if (raw === undefined) continue;
    const v = typeof raw === 'string' ? raw.trim() : raw;
    f[k] = v === '' ? null : v;
  }
  f.first_name = oneSpace(f.first_name); f.last_name = oneSpace(f.last_name);
  if (!f.first_name && !f.last_name) throw refuse(400, 'A child needs a name.', 'name_required');
  if (f.parent_1_email) f.parent_1_email = f.parent_1_email.toLowerCase();
  for (const [k, label] of Object.entries(DATES)) {
    if (f[k] == null) continue;
    const iso = realDate(f[k]);
    if (!iso) throw refuse(400, `${label} is not a date.`, 'bad_date');
    f[k] = iso;
  }
  // The room and its name are one fact in two columns: the register reads the id, older pages the name.
  if (f.room_id != null) {
    const id = Number(f.room_id);
    const { rows: [r] } = Number.isInteger(id) ? await db.query('SELECT id, name FROM rooms WHERE id = $1', [id]) : { rows: [] };
    if (!r) throw refuse(400, 'That room does not exist.', 'bad_room');
    f.room_id = r.id; f.room = r.name;
  }
  if (!allowDuplicate) {
    const twin = await DEDUPE.findExistingChild(db, { first: f.first_name, last: f.last_name, dob: f.date_of_birth });
    if (twin) {
      throw Object.assign(refuse(409, `This child already has a record in Wren (child ${twin.id}, ${twin.status || 'active'}). Open that record instead of adding them again.`, 'existing_child'),
        { existing_child_id: twin.id });
    }
  }
  const cols = Object.keys(f);
  try {
    const { rows: [row] } = await db.query(
      `INSERT INTO children (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      cols.map(c => f[c]));
    return row;
  } catch (e) {
    // The database's own guard on name and date of birth: two saves at the same moment, or a record
    // that was merged into another (findExistingChild leaves those out on purpose).
    if (e.code === '23505' && /name_dob/.test(e.constraint || '')) throw refuse(409, 'This child already has a record in Wren.', 'existing_child');
    throw e;
  }
}

const ENTRY_COLS = 'id, enquiry_id, merged_into_id, child_first_name, child_dob, room_needed, expected_start_date';
const entryById = async (db, id) => (await db.query(`SELECT ${ENTRY_COLS} FROM waiting_list WHERE id = $1`, [id])).rows[0] || null;

// The entry on a card that is about THIS child. Brothers and sisters can share a card, and one of them
// must never be given the other's EY number or deposit.
async function entryOnCard(db, enquiryId, child) {
  const { rows } = await db.query(
    `SELECT ${ENTRY_COLS} FROM waiting_list WHERE enquiry_id = $1 AND merged_into_id IS NULL
      ORDER BY (archived_at IS NULL) DESC, (COALESCE(status,'waiting') = 'waiting') DESC, id DESC`, [enquiryId]);
  const low = (s) => oneSpace(s).toLowerCase(), dob = DEDUPE.dobIso;
  const same = rows.find(w => low(w.child_first_name) && low(w.child_first_name) === low(child.first_name)
    && (!w.child_dob || !child.date_of_birth || dob(w.child_dob) === dob(child.date_of_birth)));
  if (same) return same;
  const only = rows.length === 1 ? rows[0] : null;   // a pet name on the card, the full one on the form
  return only && (!low(only.child_first_name) || (only.child_dob && dob(only.child_dob) === dob(child.date_of_birth))) ? only : null;
}

/**
 * The child now exists: bring everything the family already had along.
 * Fills blanks only and never overwrites what is on the child. Emails nobody; a deposit put on the account
 * shows there as it does from every other route.
 * @returns {Promise<{waiting_list_id:number|null, enquiry_id:number|null, filled:string[], ey_number:string|null}>}
 */
async function linkFamily(db, childId, { waitingListId = null, enquiryId = null, req = null, reason = 'child record made' } = {}) {
  const out = { waiting_list_id: null, enquiry_id: null, filled: [], ey_number: null };
  const { rows: [c] } = await db.query('SELECT id, first_name, date_of_birth, room_id, start_date, is_active FROM children WHERE id = $1', [childId]);
  if (!c) return out;

  let w = waitingListId ? await entryById(db, waitingListId) : null;
  for (let i = 0; w && w.merged_into_id && i < 5; i++) w = await entryById(db, w.merged_into_id);   // merged since the link was sent: the entry that stayed
  if (!w && enquiryId) w = await entryOnCard(db, enquiryId, c);
  const cardId = enquiryId || (w && w.enquiry_id);
  const { rows: [e] } = cardId
    ? await db.query('SELECT id, preferred_start_date, start_date_requested, preferred_room, room_needed FROM enquiries WHERE id = $1', [cardId]) : { rows: [] };
  if (!w && !e) return out;

  // The link first: a deposit is matched on it, and only falls back to the child's name without it.
  if (e) { out.enquiry_id = e.id; await db.query('UPDATE children SET enquiry_id = $1 WHERE id = $2 AND enquiry_id IS NULL', [e.id, childId]); }

  // The date they agreed. One that has gone by is never backdated: today for a child who is here, blank for one still to be approved.
  let start = DEDUPE.dobIso((w && w.expected_start_date) || (e && (e.preferred_start_date || e.start_date_requested)));
  if (start && start < londonToday()) start = c.is_active ? londonToday() : null;
  if (!c.start_date && start) {
    await db.query('UPDATE children SET start_date = $2, updated_at = now() WHERE id = $1 AND start_date IS NULL', [childId, start]);
    out.filled.push('start_date');
  }
  if (!c.room_id) {
    const r = await roomFromText(db, w && w.room_needed) || await roomFromText(db, e && e.preferred_room) || await roomFromText(db, e && e.room_needed);
    if (r) {
      await db.query('UPDATE children SET room_id = $2, room = $3, updated_at = now() WHERE id = $1 AND room_id IS NULL', [childId, r.id, r.name]);
      out.filled.push('room');
    }
  }

  if (w) {
    out.waiting_list_id = w.id;
    await db.query("UPDATE waiting_list SET status = 'placed' WHERE id = $1", [w.id]);   // it has no updated_at column
    out.ey_number = await require('./ey-number').adoptWaitlistNumber(db, childId, w.id);
    try {
      await db.query('UPDATE child_deposits SET child_id = $1 WHERE waiting_list_id = $2 AND child_id IS NULL', [childId, w.id]);
      await require('./deposits').adoptWaitlistDeposits(db, childId);
    } catch (err) { console.error('[child-create] the deposit for child', childId, 'stays held until it is applied:', err.message); }
  }
  // The form and the deposit both in → Forms & deposit. Forward only; Registered comes with the welcome pack (b531).
  if (e) await require('./enquiry-stage').tryAdvanceToRegistered(db, e.id, { req, reason });
  return out;
}

/** The waiting-list entry with this child's name and date of birth, with what would come along. Null when there is none, or in an edition with no waiting list. */
async function waitingEntryFor(db, { first, last, dob }) {
  if (!realDate(dob)) return null;
  try {
    const hit = await DEDUPE.findExistingWaiting(db, { first, last, dob });
    if (!hit) return null;
    const { rows: [w] } = await db.query(
      `SELECT w.id, w.ey_number, w.expected_start_date::text AS start,
              (COALESCE(w.deposit_paid, false) OR EXISTS (SELECT 1 FROM child_deposits d WHERE d.waiting_list_id = w.id AND d.child_id IS NULL AND d.status = 'paid')) AS deposit
         FROM waiting_list w WHERE w.id = $1`, [hit.id]);
    return w ? { ...w, waiting: !hit.archived && (hit.status || 'waiting') === 'waiting' } : null;
  } catch (e) {
    if (e.code === '42P01' || e.code === '42703') return null;
    throw e;
  }
}

/** The question Add child asks, in words. No names: the person has just typed them. */
function askAbout(entry, typedStart) {
  const along = [];
  if (!typedStart && entry.start && entry.start >= londonToday()) {
    along.push('start date (' + new Date(entry.start + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) + ')');
  }
  if (entry.ey_number) along.push(`EY number (${entry.ey_number})`);
  if (entry.deposit) along.push('deposit');
  const list = along.length > 1 ? along.slice(0, -1).join(', ') + ' and ' + along[along.length - 1] : along[0];
  return (entry.waiting ? 'This child is on the waiting list.' : 'This child has an old waiting-list entry.')
    + ' Enrol them from it?' + (list ? ` Their ${list} will come across` : ' Their record will be joined to it')
    + (entry.waiting ? ' and they come off the list.' : '.')
    + (entry.deposit ? ' The deposit goes on their account.' : '');
}

module.exports = { createChild, linkFamily, waitingEntryFor, askAbout, roomFromText };
