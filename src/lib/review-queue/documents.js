'use strict';
// b717 — documents with no other home (a Claude-written letter, a policy draft). Every change is a new
// version; nothing is overwritten away. scripts/review writes the same two tables from the host.
const U = require('./util');

async function newVersion(db, id, { title, body, by, note }) {
  const { rows: [r] } = await db.query('SELECT * FROM review_items WHERE id = $1', [id]);
  if (!r) throw U.bad(404, 'No such document.');
  const t = String(title != null ? title : r.title).trim().slice(0, 200);
  const b = body != null ? String(body).slice(0, 200000) : r.body_md;
  if (!t || (!String(b || '').trim() && !r.file_name)) throw U.bad(400, 'A document needs a title and some words.');
  // the first version is only written down when there is a second one to compare it with
  await db.query(`INSERT INTO review_item_versions (item_id, version, title, body_md, file_name, changed_by, note, created_at) VALUES ($1,$2,$3,$4,$5,$6,'First version',$7)
                  ON CONFLICT DO NOTHING`, [r.id, r.version, r.title, r.body_md, r.file_name, r.made_by, r.created_at]);
  const { rows: [n] } = await db.query('UPDATE review_items SET title = $2, body_md = $3, version = version + 1, updated_at = now() WHERE id = $1 RETURNING version', [r.id, t, b]);
  await db.query('INSERT INTO review_item_versions (item_id, version, title, body_md, file_name, changed_by, note) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [r.id, n.version, t, b, r.file_name, by || null, note || null]);
  return n.version;
}
module.exports = { newVersion };
