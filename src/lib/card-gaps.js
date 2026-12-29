'use strict';
// card-gaps.js (27 Dec 2026, task 787) — what does not add up on a Pipeline card.
//
// One family is up to three records: the card (enquiries), the waiting-list entry (waiting_list) and
// the child (children). Each stage leans on one of them, and the three hold the same dates. This says,
// in plain words, where a card is in a stage without the record that stage needs, and where the dates
// disagree. It only reads: a person puts it right. Ids, stages and dates only, never a name.
// waiting-list-source.js gap() counts two of these for the daily check; this is per card, for the board.

const PAST_WAITING = ['on_waiting_list', 'offer_made', 'offer_accepted', 'registered'];
const CLOSED = ['lost', 'declined'];
const LABEL = { new: 'New enquiry', tour_booked: 'Tour booked', tour_done: 'Tour done', on_waiting_list: 'Waiting list',
  offer_made: 'Allocated', offer_accepted: 'Forms & deposit', registered: 'Registered', declined: 'Declined', lost: 'Lost' };

// The one entry and the one child a card stands for, when there is more than one: the one in use first.
// Shared with pipeline-status.js so the badges and this list talk about the same records.
const BEST_ENTRY = `ORDER BY (x.archived_at IS NULL AND COALESCE(x.status,'waiting') = 'waiting') DESC, (x.status = 'placed') DESC, x.id DESC LIMIT 1`;
const BEST_CHILD = `AND COALESCE(x.status,'active') <> 'merged'
  ORDER BY (COALESCE(x.status,'active') = 'active') DESC, (x.status = 'pending') DESC, (x.status = 'enquiry') DESC, x.id LIMIT 1`;

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
const day = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** The rules, on one row. Pure, so every one of them can be tested without a database. */
function gapsFor(r, now = today()) {
  const out = [], add = (code, say, fix) => out.push(fix ? { code, say, fix } : { code, say });
  const enrolled = ['active', 'pending'].includes(r.child_status);
  const onList = !!r.entry_id && !r.entry_archived && r.entry_status === 'waiting';

  if (CLOSED.includes(r.stage)) {
    if (onList) add('closed_waiting', `This card is ${LABEL[r.stage]}, but the family is still on the waiting list.`, 'take_off');
    return out;
  }
  if (r.stage === 'registered' && (r.child_status === 'left' || (enrolled && r.child_start && r.child_start < now))) return out;   // on the roll, or gone since: finished with

  if (PAST_WAITING.includes(r.stage) && !r.entry_id && !(r.stage === 'registered' && r.child_id)) {
    add('no_entry', 'Not on the waiting list, so an offer or the registration form cannot be sent.', 'add_entry');
  } else if (PAST_WAITING.includes(r.stage) && r.entry_id && !enrolled) {
    if (r.entry_archived) add('entry_off', 'Their waiting-list entry is archived. Bring it back from the Waiting list tab, or close this card.');
    else if (!['waiting', 'placed'].includes(r.entry_status)) add('entry_off', `Their waiting-list entry is marked ${r.entry_status}. Check whether they still want a place.`);
  }
  if (r.stage === 'registered' && !enrolled) add('registered_no_child', 'Registered, but there is no child record. The registration form is not in.');
  if (r.child_status === 'left') add('child_left', "The child's record says they have left, but this card is open.");
  if (enrolled && r.child_start && r.child_start < now && r.stage !== 'registered') add('started', `They started on ${day(r.child_start)}, but the card is still at ${LABEL[r.stage] || r.stage}.`);
  if (enrolled && onList) add('enrolled_waiting', 'The child is enrolled, but the family is still on the waiting list.', 'take_off');

  const dates = [['card', r.card_start], ['waiting list', r.entry_id ? r.entry_start : null], ["child's record", enrolled ? r.child_start : null]].filter(d => d[1]);
  if (new Set(dates.map(d => d[1])).size > 1) add('start_dates', `Start dates differ: ${dates.map(d => `${d[0]} ${day(d[1])}`).join(', ')}.`);
  else if (enrolled && !r.child_start && dates.length) add('child_no_start', `The child's record has no start date. The ${dates[0][0]} says ${day(dates[0][1])}.`);
  if (r.dob_differs) add('birth_dates', 'The date of birth is not the same on the card, the waiting list and the child\'s record.');
  if (r.entries > 1) add('two_entries', `This card has ${r.entries} waiting-list entries.`);
  if (r.kids > 1) add('two_children', `This card is linked to ${r.kids} child records.`);
  return out;
}

/** { enquiry id: [{ code, say, fix? }] }, only for cards with something to check. */
async function cardGaps(db) {
  const { rows } = await db.query(`
    SELECT e.id, e.stage,
           COALESCE(e.preferred_start_date, e.start_date_requested)::text AS card_start,
           w.id AS entry_id, COALESCE(w.status,'waiting') AS entry_status, (w.archived_at IS NOT NULL) AS entry_archived,
           w.expected_start_date::text AS entry_start,
           c.id AS child_id, COALESCE(c.status, CASE WHEN c.id IS NOT NULL THEN 'active' END) AS child_status, c.start_date::text AS child_start,
           (SELECT count(DISTINCT d) > 1 FROM unnest(ARRAY[e.child_dob, w.child_dob, c.date_of_birth]) d WHERE d IS NOT NULL) AS dob_differs,
           (SELECT count(*)::int FROM waiting_list x WHERE x.enquiry_id = e.id AND x.merged_into_id IS NULL AND x.archived_at IS NULL
               AND COALESCE(x.status,'waiting') IN ('waiting','placed')) AS entries,
           (SELECT count(*)::int FROM children x WHERE x.enquiry_id = e.id AND COALESCE(x.status,'active') <> 'merged') AS kids
      FROM enquiries e
      LEFT JOIN LATERAL (
        SELECT x.id, x.status, x.archived_at, x.expected_start_date, x.child_dob FROM waiting_list x
         WHERE x.enquiry_id = e.id AND x.merged_into_id IS NULL ${BEST_ENTRY}) w ON true
      LEFT JOIN LATERAL (
        SELECT x.id, x.status, x.start_date, x.date_of_birth FROM children x WHERE x.enquiry_id = e.id ${BEST_CHILD}) c ON true`);
  const out = {};
  for (const r of rows) { const g = gapsFor(r); if (g.length) out[r.id] = g; }
  return out;
}

module.exports = { cardGaps, gapsFor, BEST_ENTRY, BEST_CHILD };
