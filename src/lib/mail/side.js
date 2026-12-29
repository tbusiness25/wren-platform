'use strict';
/* b706 — the side panel: who this is (ids), what Wren already holds, and "make a task". No model here. */
const store = require('./store');

async function linked(db, email) {
  const other = String((email.direction === 'in' ? email.from_email : email.to_email) || '').toLowerCase().trim().split(',')[0];
  const out = { address: other, children: [], staff: [] };
  if (!other.includes('@')) return out;
  const q = async (sql) => { try { return (await db.query(sql, [other])).rows; } catch (_) { return []; } };
  const kids = await q(`SELECT id, is_active FROM children WHERE lower($1) IN (lower(COALESCE(parent_1_email,'')), lower(COALESCE(parent_2_email,'')), lower(COALESCE(primary_contact_email,''))) ORDER BY is_active DESC, id LIMIT 8`);
  out.children = kids.map((k) => ({ id: k.id, on_roll: k.is_active, url: `/child-profile.html?id=${k.id}` }));
  const st = await q('SELECT id, first_name FROM staff WHERE lower(email) = lower($1) LIMIT 3');
  out.staff = st.map((s) => ({ id: s.id, name: s.first_name, url: `/staff-profile.html?id=${s.id}` }));
  return out;
}

async function panel(db, mailboxes, id) {
  const e = await store.own(db, mailboxes, id);
  const soft = async (fn, dflt) => { try { return await fn(); } catch (_) { return dflt; } };
  const pack = await soft(() => require('../context-pack').get(db, 'email', e.id), null);
  const ref = `mail:${e.mailbox || '-'}:${e.thread_id || 'e' + e.id}`;
  const tasks = await soft(async () => (await db.query(
    `SELECT id, title, status, owner_staff_id FROM tasks WHERE archived_at IS NULL AND (source_ref = $1 OR (linked_to IN ('email','comms_email') AND linked_id = $2)) ORDER BY id DESC LIMIT 5`, [ref, e.id])).rows, []);
  return { email_id: e.id, section: e.section, assigned_to: e.assigned_to, linked: await linked(db, e), pack, tasks };
}

/** "Make a task": one open task per conversation. The title never carries a family's name. */
async function makeTask(db, mailboxes, staffId, id, body = {}) {
  const e = await store.own(db, mailboxes, id);
  const ref = `mail:${e.mailbox || '-'}:${e.thread_id || 'e' + e.id}`;
  const { rows: [had] } = await db.query(`SELECT id FROM tasks WHERE status IN ('open','in_progress') AND archived_at IS NULL AND source = 'inbox' AND source_ref = $1`, [ref]);
  if (had) return { task_id: had.id, created: false };
  const people = await store.people(db);
  const owner = people.find((p) => p.id === Number(body.owner_staff_id)) ? Number(body.owner_staff_id) : staffId;
  const gate = require('../name-gate');
  const names = await gate.loadNames(db);          // throws, and nothing is written, if the names cannot be read
  const title = gate.redact(String(body.title || `Email: ${e.subject || '(no subject)'}`), names).slice(0, 150) + ` (email ${e.id})`;
  const { rows: [t] } = await db.query(`INSERT INTO tasks (title, description, status, priority, owner_staff_id, created_by, source, source_ref, linked_to, linked_id)
    VALUES ($1,$2,'open','medium',$3,$4,'inbox',$5,'comms_email',$6) RETURNING id`, [title, `Open the email: /mail.html?email=${e.id}`, owner, staffId, ref, e.id]);
  return { task_id: t.id, created: true };
}
module.exports = { linked, panel, makeTask };
