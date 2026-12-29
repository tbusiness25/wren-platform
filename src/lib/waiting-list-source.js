'use strict';

// Column-qualified with an alias so it drops into joins. `a` = the waiting_list alias.
function liveWaitingWhere(a = '') {
  const p = a ? a + '.' : '';
  return `${p}merged_into_id IS NULL AND ${p}archived_at IS NULL AND COALESCE(${p}status,'waiting') = 'waiting'`;
}
const LIVE_WAITING_WHERE = liveWaitingWhere('');

// A couple of old demo schemas have no archived_at column. Fall back to the view's
// own rule (merged only) there rather than 500 a demo page.
function fallbackWhere(a = '') {
  const p = a ? a + '.' : '';
  return `${p}merged_into_id IS NULL AND COALESCE(${p}status,'waiting') = 'waiting'`;
}
async function tolerant(db, sqlFor, params = []) {
  try { return await db.query(sqlFor(liveWaitingWhere), params); }
  catch (e) {
    if (!/archived_at/.test(e.message || '')) throw e;
    return db.query(sqlFor(fallbackWhere), params);
  }
}

// The one number.
async function countWaiting(db) {
  const { rows } = await tolerant(db, w => `SELECT count(*)::int AS n FROM waiting_list WHERE ${w('')}`);
  return rows[0].n;
}

// Every live waiting family, with where its enquiry card (if any) sits on the board.
// card: 'enquiry'   — its enquiry is at stage on_waiting_list: the board's own card
//       'elsewhere' — it has an enquiry, but that card is in another column (Allocated,
//                     Lost, New enquiry …): a light card here says which, and opens it
//       'none'      — no enquiry at all (EyLog/EyMan import, typed in): a light card
//                     that opens the Waitlist manager
const ENQUIRY_CARD_HERE = new Set(['on_waiting_list', 'waiting_list']);
async function families(db) {
  const { rows } = await tolerant(db, w => `
    SELECT w.id, w.enquiry_id, w.child_first_name, w.child_last_name, w.room_needed,
           w.expected_start_date::text AS expected_start_date, COALESCE(w.tier,'active') AS tier,
           w.date_added, e.stage AS enquiry_stage
      FROM waiting_list w
      LEFT JOIN enquiries e ON e.id = w.enquiry_id
     WHERE ${w('w')}
     ORDER BY w.date_added ASC NULLS LAST, w.id ASC`);
  return rows.map(r => {
    const st = r.enquiry_stage || null;
    const card = !r.enquiry_id || !st ? 'none' : ENQUIRY_CARD_HERE.has(st) ? 'enquiry' : 'elsewhere';
    return { ...r, card };
  });
}

// The sync gap between the two stores, counts and ids only (b756 step 5 — report,
// never fix): enquiries at stage on_waiting_list with no live waiting row, and live
// waiting rows whose enquiry is at some other stage (or that have no enquiry).
async function gap(db) {
  const { rows: a } = await tolerant(db, w => `
    SELECT e.id FROM enquiries e
     WHERE e.stage = 'on_waiting_list'
       AND NOT EXISTS (SELECT 1 FROM waiting_list w WHERE w.enquiry_id = e.id AND ${w('w')})
     ORDER BY e.id`);
  const { rows: b } = await tolerant(db, w => `
    SELECT COALESCE(e.stage, CASE WHEN w.enquiry_id IS NULL THEN '(no enquiry)' ELSE '(enquiry missing)' END) AS stage,
           count(*)::int AS n
      FROM waiting_list w LEFT JOIN enquiries e ON e.id = w.enquiry_id
     WHERE ${w('w')} AND COALESCE(e.stage,'') <> 'on_waiting_list'
     GROUP BY 1 ORDER BY 2 DESC`);
  return {
    enquiry_stage_without_row: { count: a.length, enquiry_ids: a.map(r => r.id) },
    row_not_at_enquiry_stage: { count: b.reduce((s, r) => s + r.n, 0), by_enquiry_stage: b },
  };
}

// What the API hands every screen (GET /api/admissions-engine/waiting-source).
async function summary(db, { withFamilies = false, withGap = false } = {}) {
  const out = { count: await countWaiting(db), rule: 'waiting_list: not merged, not archived, status waiting' };
  if (withFamilies) out.families = await families(db);
  if (withGap) out.gap = await gap(db);
  return out;
}

module.exports = { LIVE_WAITING_WHERE, liveWaitingWhere, countWaiting, families, gap, summary };
