'use strict';
/**
 * workflows/people.js — 24 Dec 2026. Who a step means by "the managers" or "their key person", worked out when it
 * runs and never stored as a list of ids: people start and leave, and a workflow must not go on telling somebody
 * who left. Nobody found → it goes to the managers, and the log says so.
 */
const { deputyWhere } = require('../deputies');
const { NOT_TEAM } = require('../task-groups');

const MANAGER_SQL = `(s.role IN ('manager', 'admin', 'owner', 'headteacher') OR ${deputyWhere('s')})`;
const ACTIVE = `s.is_active = true AND COALESCE(s.is_demo, false) = false`;
const NAME = `btrim(coalesce(s.preferred_name, s.first_name, '') || ' ' || coalesce(s.last_name, ''))`;

const AUDIENCES = [
  { key: 'managers', label: 'the managers', one: 'a manager' },
  { key: 'deputy', label: 'the deputy manager', one: 'the deputy manager' },
  { key: 'dsl', label: 'the safeguarding leads', one: 'the safeguarding lead' },
  { key: 'everyone', label: 'everyone on the team', one: 'everyone on the team', tellOnly: true },
  { key: 'them', label: 'the person it is about', one: 'the person it is about', needs: 'staff' },
  { key: 'key_person', label: 'the child’s key person', one: 'the child’s key person', needs: 'child' },
  { key: 'room_leader', label: 'the room leader', one: 'the room leader', needs: 'child or staff' },
  { key: 'person', label: 'one named person', one: 'one named person' },
];
const PRIVATE_OK = ['managers', 'deputy', 'them', 'person'];
const labelOf = (who) => { const p = /^person:(\d+)$/.exec(who || ''); return p ? 'staff ' + p[1] : (AUDIENCES.find((a) => a.key === who) || {}).label || 'the managers'; };

async function managers(db) {
  return (await db.query(`SELECT s.id, ${NAME} AS name FROM staff s WHERE ${ACTIVE} AND ${MANAGER_SQL} ORDER BY (s.role = 'manager') DESC, s.id`)).rows;
}
/** The one test of "may this person say yes": an active manager or the deputy, read fresh from the staff list. */
async function isManager(db, staffId) {
  const { rows } = await db.query(`SELECT 1 FROM staff s WHERE s.id = $1 AND ${ACTIVE} AND ${MANAGER_SQL}`, [Number(staffId) || 0]);
  return rows.length > 0;
}
async function isActive(db, staffId) { return (await db.query(`SELECT 1 FROM staff s WHERE s.id = $1 AND ${ACTIVE}`, [Number(staffId) || 0])).rows.length > 0; }
async function nameOf(db, staffId) {
  const { rows: [r] } = await db.query(`SELECT ${NAME} AS name FROM staff s WHERE s.id = $1`, [Number(staffId) || 0]);
  return (r && r.name) || 'Somebody';
}

/** @returns {{ people:[{id,name}], fell:boolean }} fell = nobody matched, so these are the managers instead */
async function resolve(db, who, subject = {}) {
  const q = async (where, args = []) => (await db.query(`SELECT s.id, ${NAME} AS name FROM staff s WHERE ${ACTIVE} AND ${where} ORDER BY s.id`, args)).rows;
  const person = /^person:(\d+)$/.exec(who || '');
  const child = subject.type === 'child' ? Number(subject.id) : null; const staff = subject.type === 'staff' ? Number(subject.id) : null;
  let people = [];
  if (person) people = await q('s.id = $1', [Number(person[1])]);
  else if (who === 'deputy') people = await q(deputyWhere('s'));
  else if (who === 'dsl') people = await q('(s.is_dsl OR s.is_deputy_dsl)');
  else if (who === 'everyone') people = await q('s.role <> ALL($1::text[])', [NOT_TEAM]);
  else if (who === 'them' && staff) people = await q('s.id = $1', [staff]);
  else if (who === 'key_person' && child) people = await q('s.id = (SELECT c.key_person_id FROM children c WHERE c.id = $1)', [child]);
  else if (who === 'room_leader' && (child || staff)) {
    people = await q(`s.role = 'room_leader' AND s.room_id = (SELECT room_id FROM ${child ? 'children' : 'staff'} WHERE id = $1)`, [child || staff]);
  } else if (who === 'managers' || !who) people = await managers(db);
  if (people.length) return { people, fell: false };
  return { people: await managers(db), fell: who !== 'managers' };
}
/** "Demo Deputy", "Demo Deputy and Nursery Manager", "18 people" */
function list(people) {
  if (!people.length) return 'nobody (there is no active manager on the staff list)';
  if (people.length > 3) return people.length + ' people';
  const n = people.map((p) => p.name || 'staff ' + p.id);
  return n.length > 1 ? n.slice(0, -1).join(', ') + ' and ' + n[n.length - 1] : n[0];
}

// Editions carry slightly different columns on the same table: write only the ones that are there.
const _cols = new Map();
async function columns(db, table) {
  const k = (process.env.PG_SCHEMA || 'ladn') + '.' + table;
  if (!_cols.has(k)) {
    const { rows } = await db.query('SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1', [table]);
    if (!rows.length) return new Set();
    _cols.set(k, new Set(rows.map((r) => r.column_name)));
  }
  return _cols.get(k);
}
async function insert(db, table, row) {
  const have = await columns(db, table);
  const keys = Object.keys(row).filter((k) => have.has(k) && row[k] !== undefined);
  const { rows: [r] } = await db.query(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING *`, keys.map((k) => row[k]));
  return r;
}
/** The bell, inside the step's own transaction, so it is told once. The dispatcher's sweep adds a phone buzz if that person chose one. */
async function bell(db, { type = 'staff', id, category, title, body, link, table, ref }) {
  return insert(db, 'notifications', { recipient_type: type, recipient_id: id, category, title, body: body || null, link: link || null, related_table: table || null, related_id: ref || null, priority: 'normal' });
}

module.exports = { AUDIENCES, PRIVATE_OK, labelOf, managers, isManager, isActive, nameOf, resolve, list, columns, insert, bell, MANAGER_SQL };
