'use strict';

const norm = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toLowerCase();

function dobIso(v) {
  if (!v) return null;
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    // local getters: pg hands a DATE back as local midnight (the ymd() trap)
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  const m = String(v).slice(0, 10).match(/^\d{4}-\d{2}-\d{2}$/);
  return m ? m[0] : null;
}

/**
 * The existing child with this name and date of birth, or null.
 * Prefers a child who is here (active) over one waiting (pending / enquiry) over a leaver.
 * @returns {Promise<null|{id:number,status:string,is_active:boolean,room_id:number|null,enquiry_id:number|null}>}
 */
async function findExistingChild(db, { first, last, dob, excludeId } = {}) {
  const f = norm(first), l = norm(last), d = dobIso(dob);
  if (!f || !l || !d) return null;
  const { rows } = await db.query(
    `SELECT id, status, is_active, room_id, enquiry_id
       FROM children
      WHERE lower(regexp_replace(btrim(first_name), '\\s+', ' ', 'g')) = $1
        AND lower(regexp_replace(btrim(last_name),  '\\s+', ' ', 'g')) = $2
        AND date_of_birth = $3::date
        AND COALESCE(status, 'active') <> 'merged'
        AND ($4::int IS NULL OR id <> $4::int)
      ORDER BY CASE COALESCE(status, 'active')
                 WHEN 'active' THEN 0 WHEN 'pending' THEN 1 WHEN 'enquiry' THEN 2 ELSE 3 END,
               COALESCE(is_active, true) DESC, id ASC
      LIMIT 1`, [f, l, d, excludeId || null]);
  return rows[0] || null;
}

/**
 * The live waiting-list row with this name and date of birth, or null. "Live" =
 * not merged into another row; an archived row still counts (the office can
 * un-archive it, which keeps the family's original place and date).
 */
async function findExistingWaiting(db, { first, last, dob, excludeId } = {}) {
  const f = norm(first), l = norm(last), d = dobIso(dob);
  if (!f || !l || !d) return null;
  const { rows } = await db.query(
    `SELECT id, status, enquiry_id, (archived_at IS NOT NULL) AS archived
       FROM waiting_list
      WHERE lower(regexp_replace(btrim(child_first_name), '\\s+', ' ', 'g')) = $1
        AND lower(regexp_replace(btrim(COALESCE(child_last_name, '')), '\\s+', ' ', 'g')) = $2
        AND child_dob = $3::date
        AND merged_into_id IS NULL
        AND ($4::int IS NULL OR id <> $4::int)
      ORDER BY (archived_at IS NULL) DESC, (status = 'waiting') DESC, id ASC
      LIMIT 1`, [f, l, d, excludeId || null]);
  return rows[0] || null;
}

/** A child Wren treats as gone: linking a new enrolment to them is the office's call. */
const isLeaver = (c) => !!c && ['left', 'inactive', 'archived', 'withdrawn'].includes(String(c.status || ''));

module.exports = { findExistingChild, findExistingWaiting, isLeaver, dobIso };
