'use strict';
// 30 Dec 2026: which classes is this pupil in? A secondary pupil's own page, their parents' page and the parents' evening all used "every class in
// the year", so a Year 10 pupil saw four forms' lessons and homework on top of each other. A pupil's classes are:
//   1. their form (class_id, or the class whose code or name is their form group)
//   2. the option groups they are confirmed in: code starts with year + block ("10B-HI") and the name ends with the subject ("10B History")
// A school that keeps no classes on its pupils still gets the whole year, as before. classes.code and pupil_option_choices are not on every
// schema, so both are looked up in a way that finds nothing where they don't exist.
async function pupilClassIds(db, s, childId) {
  const { rows: kid } = await db.query(`SELECT class_id, year_group, form_group, class_group FROM ${s}.children WHERE id=$1`, [childId]);
  if (!kid[0]) return [];
  const k = kid[0], yr = String(k.year_group || '').replace(/^Year\s*/i, '').trim(), forms = [k.form_group, k.class_group].filter(Boolean);
  const { rows: own } = await db.query(
    `SELECT cl.id FROM ${s}.classes cl WHERE cl.id=$1::int OR to_jsonb(cl)->>'code' = ANY($2::text[]) OR cl.name = ANY($2::text[])`, [k.class_id || null, forms]);
  const { rows: has } = await db.query('SELECT to_regclass($1) AS t', [`${s}.pupil_option_choices`]);
  const { rows: options } = has[0].t ? await db.query(
    `SELECT DISTINCT cl.id FROM ${s}.pupil_option_choices o JOIN ${s}.classes cl ON to_jsonb(cl)->>'code' LIKE $2 || o.block || '-%' AND lower(cl.name) LIKE '% ' || lower(o.subject)
      WHERE o.child_id=$1 AND o.confirmed`, [childId, yr]) : { rows: [] };
  const ids = [...new Set([...own, ...options].map((r) => r.id))];
  if (ids.length) return ids;
  return (await db.query(`SELECT id FROM ${s}.classes WHERE year_group::text=$1`, [yr])).rows.map((r) => r.id);
}
module.exports = { pupilClassIds };
