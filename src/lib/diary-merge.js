'use strict';
// Task 1581 (26 Dec 2026), staff: "Sleep times are deleting on their own when they are added to the daily diary."
// One set of rules for every way a diary entry is written, so that a later save can never quietly put an old or empty
// copy over a newer one:
//   base            what the tablet had on screen when the person started. Only what they changed is written; if somebody
//                   else changed the same thing meanwhile, the save is refused with both versions (409) or kept beside it.
//   client_key      the tablet's own number for one entry or one change. Sent twice = stored once.
//   entered_ago_ms  how long ago it was typed (offline queue). Never put over something typed later than that.
const { londonParts } = require('./employment-rules');

const LATE_DAYS = 7;                       // how old an entry waiting on a tablet may be and still be added to its own day
const _ready = new WeakMap();              // pool -> { ok, at }

/** Are the client_key columns there? (migrations/2026-12-26-diary-never-overwrite.sql) */
async function keysReady(db) {
  const c = _ready.get(db);
  if (c && (c.ok || Date.now() - c.at < 60000)) return c.ok;
  let ok = false;
  try {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM pg_attribute
      WHERE attrelid IN (to_regclass('diary_entries'), to_regclass('diary_entry_history')) AND attname = 'client_key' AND NOT attisdropped`);
    ok = rows[0].n === 2;
  } catch (_) { ok = false; }
  _ready.set(db, { ok, at: Date.now() });
  return ok;
}

const cleanKey = (k) => (typeof k === 'string' && /^[A-Za-z0-9:_-]{8,120}$/.test(k) ? k : null);

/** When it was typed, from how long ago the tablet says that was (so a wrong tablet clock does not matter). */
function enteredAt(body) {
  const ms = Number(body && body.entered_ago_ms);
  return Number.isFinite(ms) && ms >= 0 && ms < 400 * 86400000 ? new Date(Date.now() - ms) : null;
}
/** An entry typed on the day it is for, sent after that day ended: it may be ADDED by anyone, never change what is there. */
function lateReplay(body, day) {
  const at = enteredAt(body);
  return !!(at && Date.now() - at.getTime() < LATE_DAYS * 86400000 && londonParts(at).ymd === day);
}

/** Insert one diary_entries row. With a key already used: no second row, the first one's id and repeated = true. */
async function insertEntry(q, row, key) {
  const cols = Object.keys(row).concat(key ? ['client_key'] : []);
  const vals = Object.keys(row).map((c) => row[c]).concat(key ? [key] : []);
  const { rows } = await q.query(`INSERT INTO diary_entries (${cols.join(', ')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(', ')})
    ${key ? 'ON CONFLICT (client_key) WHERE client_key IS NOT NULL DO NOTHING' : ''} RETURNING id`, vals);
  if (rows[0]) return { id: rows[0].id, repeated: false };
  const old = await q.query('SELECT id FROM diary_entries WHERE client_key = $1', [key]);
  return { id: old.rows[0] ? old.rows[0].id : null, repeated: true };
}

/** Same value? Times count to the minute: that is all a person can pick. */
function same(col, a, b) {
  const blank = (v) => v == null || v === '';
  if (blank(a) || blank(b)) return blank(a) && blank(b);
  if (col === 'occurred_at') {
    const x = new Date(a).getTime(), y = new Date(b).getTime();
    return !Number.isNaN(x) && Math.floor(x / 60000) === Math.floor(y / 60000);
  }
  if (typeof b === 'boolean' || typeof a === 'boolean') return String(a === true || a === 'true') === String(b === true || b === 'true');
  if (typeof b === 'number' || typeof a === 'number') return Number(a) === Number(b);
  return String(a) === String(b);
}

/**
 * Three-way merge of one entry. `wanted` = the fields sent, `base` = what the tablet had, `row` = what is stored now.
 * set     fields to write (what this person really changed)
 * clash   fields somebody else changed too, to something different
 */
function merge(row, wanted, base) {
  const set = {}, clash = [];
  for (const col of Object.keys(wanted)) {
    if (same(col, wanted[col], row[col])) continue;                                   // already so
    const known = base && Object.prototype.hasOwnProperty.call(base, col);
    if (known && same(col, wanted[col], base[col])) continue;                         // they did not touch it: leave the newer value
    if (known && !same(col, base[col], row[col])) clash.push(col);
    set[col] = wanted[col];
  }
  return { set, clash };
}

/** How the meals page names a stored meal row ('half' shows there as 'some'). */
function mealKey(row) {
  if (!row) return null;
  if (!row.food_amount) return /^not offered/i.test(row.notes || '') ? 'not_offered' : null;
  return row.food_amount === 'refused' ? 'none' : row.food_amount === 'half' ? 'some' : row.food_amount;
}
const mealWord = (k) => (k == null || k === '' ? null : String(k).toLowerCase() === 'half' ? 'some' : String(k).toLowerCase() === 'refused' ? 'none' : String(k).toLowerCase());

/** The meal row already there for this child, meal and day, locked, with when it was last touched. */
async function mealRow(q, childId, meal, day) {
  const { rows } = await q.query(`
    SELECT d.id, d.food_amount, d.notes,
           GREATEST(d.created_at, COALESCE((SELECT max(h.changed_at) FROM diary_entry_history h WHERE h.entry_id = d.id), d.created_at)) AS touched
      FROM diary_entries d
     WHERE d.child_id = $1 AND d.entry_type = 'food' AND d.food_meal = $2 AND d.deleted_at IS NULL
       AND (d.occurred_at AT TIME ZONE 'Europe/London')::date = $3::date
     ORDER BY d.id DESC LIMIT 1 FOR UPDATE OF d`, [childId, meal, day]);
  return rows[0] || null;
}
/** May this meal amount go over the row? 'ok', 'newer' (typed later than ours) or 'changed' (not what the tablet thought). */
function mealCheck(row, entry, amount, { at, addOnly } = {}) {
  if (!row || mealKey(row) === mealWord(amount)) return 'ok';
  if (addOnly) return 'newer';
  if (at && new Date(row.touched) > at) return 'newer';
  if (entry && Object.prototype.hasOwnProperty.call(entry, 'was') && mealWord(entry.was) !== mealKey(row)) return 'changed';
  return 'ok';
}

module.exports = { keysReady, cleanKey, enteredAt, lateReplay, insertEntry, same, merge, mealKey, mealRow, mealCheck };
