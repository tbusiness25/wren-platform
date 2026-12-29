'use strict';
/**
 * staff-chat.js — b713 (2026-12-03). Staff to staff: 1:1 messages, small groups, announcements.
 *
 * THE ONE STORE for staff conversations (ladn.staff_chat_*). Nothing a parent can reach reads these
 * tables and they have no parent column: see migrations/2026-12-03-b713-staff-chat.sql for why they
 * are not in message_threads.
 *
 * WHO MAY READ
 *   direct and group      their members, nobody else. Management only through a logged access request.
 *   announcement          the people it was sent to; management may also read room and nursery ones.
 *
 * WHAT A NOTIFICATION SAYS: who wrote, never what. So the words live in one place, nothing shows on a
 * lock screen, and the retention purge does not leave copies behind. Never emailed.
 */
const fs = require('fs');
const path = require('path');
const { NOT_TEAM } = require('./task-groups');
const { SAFEGUARD_RE_BROAD } = require('./safeguarding-keywords');

const MAX_BODY = 4000;
const NUDGE = 'A worry about a child goes in a safeguarding record, not a message. Open the form?';
const PRIVATE_KINDS = ['direct', 'group'];

function dataRoot() { return process.env.DATA_DIR || path.join(__dirname, '../../data/ladn/uploads'); }
function fileDir(threadId) { return path.join(dataRoot(), 'staff-chat', String(Number(threadId))); }

class ChatError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code || null; }
}
const fail = (status, message, code) => { throw new ChatError(status, message, code); };

/** False in an edition or a database that has not had the migration. */
let _ready = null;
async function available(db) {
  if (_ready === true) return true;
  try {
    const { rows } = await db.query(`SELECT to_regclass('staff_chat_threads') IS NOT NULL AS y`);
    _ready = !!(rows[0] && rows[0].y);
  } catch (_) { _ready = false; }
  return _ready;
}

async function setting(db, key, dflt = null) {
  const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows.length ? rows[0].value : dflt;
}

/** The management list (settings), narrowed to people who still work here. */
async function managementIds(db) {
  let ids = [1];
  try { const v = JSON.parse(await setting(db, 'staff_chat_management_ids', '[1]')); if (Array.isArray(v)) ids = v.map(Number).filter(Number.isInteger); }
  catch (_) { /* unreadable setting: the owner only */ }
  if (!ids.length) return [];
  const { rows } = await db.query('SELECT id FROM staff WHERE id = ANY($1::int[]) AND is_active = true ORDER BY id', [ids]);
  return rows.map(r => r.id);
}
async function isManagement(db, staffId) { return (await managementIds(db)).includes(Number(staffId)); }

const TEAM_SQL = `s.is_active = true AND NOT (s.role = ANY($1::text[]))`;
const NAME_SQL = `trim(concat_ws(' ', s.first_name, s.last_name))`;

/** A real, current member of the team (never a parent, the accountant or a leaver). */
async function person(db, staffId) {
  const id = Number(staffId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const { rows } = await db.query(
    `SELECT s.id, ${NAME_SQL} AS name, s.role, s.room_id, COALESCE(s.is_demo, false) AS is_demo FROM staff s WHERE ${TEAM_SQL} AND s.id = $2`, [NOT_TEAM, id]);
  return rows[0] || null;
}
/** Everybody who can be written to. Demo (test) staff are left out, as every broadcast does. */
async function team(db) {
  const { rows } = await db.query(
    `SELECT s.id, ${NAME_SQL} AS name, s.role, s.room_id FROM staff s WHERE ${TEAM_SQL} AND COALESCE(s.is_demo, false) = false ORDER BY s.first_name, s.last_name`, [NOT_TEAM]);
  return rows;
}
async function rooms(db) { const { rows } = await db.query('SELECT id, name FROM rooms ORDER BY id'); return rows; }

/** The rooms a person is in today: their own, plus any the published rota puts them in. */
async function roomsToday(db, staffId) {
  const out = new Set();
  const p = await person(db, staffId);
  if (p && p.room_id) out.add(p.room_id);
  try {
    const { rows } = await db.query(
      `SELECT DISTINCT r.room_id FROM rota_shifts r JOIN rota_weeks w ON w.id = r.rota_week_id
        WHERE r.staff_id = $1 AND r.shift_date = (now() AT TIME ZONE 'Europe/London')::date
          AND r.room_id IS NOT NULL AND COALESCE(r.is_absent, false) = false AND w.published_at IS NOT NULL`, [staffId]);
    rows.forEach(r => out.add(r.room_id));
  } catch (_) { /* no rota in this edition */ }
  return [...out];
}

// ── Reading ──────────────────────────────────────────────────────────────────
async function membership(db, threadId, staffId) {
  const { rows } = await db.query('SELECT * FROM staff_chat_members WHERE thread_id = $1 AND staff_id = $2 AND left_at IS NULL', [threadId, staffId]);
  return rows[0] || null;
}
async function getThread(db, threadId) {
  const id = Number(threadId);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) return null;
  const { rows } = await db.query(
    `SELECT t.*, r.name AS room_name FROM staff_chat_threads t LEFT JOIN rooms r ON r.id = t.room_id WHERE t.id = $1`, [id]);
  return rows[0] || null;
}
/** { thread, member } or a 404. Not being allowed looks exactly like not existing. */
async function requireRead(db, threadId, staffId) {
  const thread = await getThread(db, threadId);
  if (thread) {
    const member = await membership(db, thread.id, staffId);
    if (member) return { thread, member };
    if (thread.kind === 'announcement' && thread.audience !== 'management' && await isManagement(db, staffId)) return { thread, member: null };
  }
  return fail(404, 'That conversation is not here.');
}

function audienceLabel(t) {
  if (t.audience === 'nursery') return 'Whole nursery';
  if (t.audience === 'management') return 'Management';
  return t.room_name || 'Room';
}
async function members(db, threadId) {
  const { rows } = await db.query(
    `SELECT m.staff_id AS id, ${NAME_SQL} AS name, s.is_active FROM staff_chat_members m JOIN staff s ON s.id = m.staff_id
      WHERE m.thread_id = $1 AND m.left_at IS NULL ORDER BY s.first_name, s.last_name`, [threadId]);
  return rows;
}
async function title(db, t, forStaffId) {
  if (t.kind === 'announcement') return t.name || `Announcement: ${audienceLabel(t)}`;
  if (t.kind === 'group') return t.name || 'Group';
  const others = (await members(db, t.id)).filter(m => m.id !== Number(forStaffId));
  return others.length ? others.map(m => m.name).join(', ') : (t.name || 'Message from Wren');
}

/** Announcements: who has opened it. For the sender and management only. */
async function seenBy(db, t) {
  const { rows } = await db.query(
    `SELECT m.staff_id AS id, ${NAME_SQL} AS name, (m.last_read_id >= f.first_id) AS seen, m.last_read_at
       FROM staff_chat_members m JOIN staff s ON s.id = m.staff_id
       CROSS JOIN (SELECT min(id) AS first_id FROM staff_chat_messages WHERE thread_id = $1) f
      WHERE m.thread_id = $1 AND m.left_at IS NULL AND m.staff_id IS DISTINCT FROM $2 AND s.is_active = true
      ORDER BY seen DESC, s.first_name`, [t.id, t.created_by]);
  return { of: rows.length, seen: rows.filter(r => r.seen).length, people: rows };
}

const UNREAD_SQL = `(SELECT count(*)::int FROM staff_chat_messages x WHERE x.thread_id = t.id AND x.id > mb.last_read_id
   AND x.sender_id IS DISTINCT FROM mb.staff_id AND (mb.visible_from IS NULL OR x.created_at >= mb.visible_from))`;
const LAST_SQL = col => `(SELECT ${col} FROM staff_chat_messages x WHERE x.thread_id = t.id AND (mb.visible_from IS NULL OR x.created_at >= mb.visible_from) ORDER BY x.id DESC LIMIT 1)`;

/** Everything in this person's messages, pinned announcements first. */
async function listThreads(db, staffId) {
  const mgmt = await isManagement(db, staffId);
  const { rows } = await db.query(
    `SELECT t.*, r.name AS room_name, (mb.staff_id IS NOT NULL) AS is_member,
            CASE WHEN mb.staff_id IS NULL THEN 0 ELSE ${UNREAD_SQL} END AS unread,
            ${LAST_SQL(`CASE WHEN x.body <> '' THEN left(x.body, 120) ELSE '📎 Attachment' END`)} AS preview,
            ${LAST_SQL('x.urgent')} AS urgent
       FROM staff_chat_threads t
       LEFT JOIN rooms r ON r.id = t.room_id
       LEFT JOIN staff_chat_members mb ON mb.thread_id = t.id AND mb.staff_id = $1 AND mb.left_at IS NULL
      WHERE (mb.staff_id IS NOT NULL OR ($2 AND t.kind = 'announcement' AND t.audience <> 'management'))
        AND EXISTS (SELECT 1 FROM staff_chat_messages z WHERE z.thread_id = t.id OR t.kind = 'group')
      ORDER BY (t.pinned_at IS NOT NULL) DESC, t.last_message_at DESC
      LIMIT 300`, [staffId, mgmt]);
  const out = [];
  for (const t of rows) {
    out.push({ id: t.id, kind: t.kind, title: await title(db, t, staffId), audience: t.audience, audience_label: t.kind === 'announcement' ? audienceLabel(t) : null,
      room_id: t.room_id, preview: t.preview, urgent: !!t.urgent, unread: t.unread, pinned: !!t.pinned_at, last_message_at: t.last_message_at, is_member: t.is_member });
  }
  return out;
}

async function unreadCount(db, staffId) {
  const { rows } = await db.query(
    `SELECT COALESCE(sum(n), 0)::int AS messages, count(*) FILTER (WHERE n > 0)::int AS threads FROM (
       SELECT ${UNREAD_SQL} AS n FROM staff_chat_members mb JOIN staff_chat_threads t ON t.id = mb.thread_id
        WHERE mb.staff_id = $1 AND mb.left_at IS NULL) q`, [staffId]);
  return rows[0];
}

async function messagesOf(db, threadId, visibleFrom = null) {
  const { rows } = await db.query(
    `SELECT x.id, x.sender_id, COALESCE(${NAME_SQL}, '') AS sender_name, x.body, x.urgent, x.created_at,
            x.attachment_file, x.attachment_mime, x.attachment_name
       FROM staff_chat_messages x LEFT JOIN staff s ON s.id = x.sender_id
      WHERE x.thread_id = $1 AND ($2::timestamptz IS NULL OR x.created_at >= $2) ORDER BY x.id`, [threadId, visibleFrom]);
  return rows.map(m => ({ id: m.id, sender_id: m.sender_id, sender_name: m.sender_id ? m.sender_name : 'Wren', body: m.body, urgent: m.urgent, created_at: m.created_at,
    attachment: m.attachment_file ? { name: m.attachment_name || 'Attachment', mime: m.attachment_mime, file: path.basename(m.attachment_file) } : null }));
}

async function openThread(db, threadId, staffId) {
  const { thread, member } = await requireRead(db, threadId, staffId);
  const mgmt = await isManagement(db, staffId);
  const mine = thread.created_by === Number(staffId);
  const out = {
    thread: { id: thread.id, kind: thread.kind, title: await title(db, thread, staffId), audience: thread.audience,
      audience_label: thread.kind === 'announcement' ? audienceLabel(thread) : null, pinned: !!thread.pinned_at, created_by: thread.created_by,
      can_reply: !!member || mgmt, can_pin: mgmt && thread.kind === 'announcement', can_manage: thread.kind === 'group' && !!member && mine,
      can_leave: thread.kind === 'group' && !!member, is_member: !!member },
    messages: await messagesOf(db, thread.id, member && member.visible_from),
    members: PRIVATE_KINDS.includes(thread.kind) ? await members(db, thread.id) : [],
  };
  if (thread.kind === 'announcement' && (mine || mgmt)) out.seen = await seenBy(db, thread);
  return out;
}

async function markRead(db, threadId, staffId) {
  const { thread, member } = await requireRead(db, threadId, staffId);
  if (!member) return { ok: true };
  await db.query(
    `UPDATE staff_chat_members SET last_read_id = GREATEST(last_read_id, (SELECT COALESCE(max(id), 0) FROM staff_chat_messages WHERE thread_id = $1)),
        last_read_at = now() WHERE thread_id = $1 AND staff_id = $2`, [thread.id, staffId]);
  // the bell entries for this conversation have done their job
  try {
    await db.query(`UPDATE notifications SET read_at = now() WHERE recipient_type = 'staff' AND recipient_id = $1
                      AND related_table = 'staff_chat_threads' AND related_id = $2 AND read_at IS NULL`, [staffId, thread.id]);
  } catch (_) { /* edition without notifications */ }
  return { ok: true };
}

// ── Writing ──────────────────────────────────────────────────────────────────
function cleanBody(body, hasFile) {
  const b = String(body == null ? '' : body).replace(/\u0000/g, '').trim();
  if (!b && !hasFile) fail(400, 'Type a message or attach a file.');
  if (b.length > MAX_BODY) fail(400, `That is too long (${MAX_BODY} characters at most).`);
  return b;
}

/** file = { path (temp), filename, mimetype, originalname } from multer, already checked. */
async function insertMessage(db, threadId, senderId, body, { file = null, urgent = false } = {}) {
  let rel = null;
  if (file) {
    const dir = fileDir(threadId);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, file.filename);
    fs.copyFileSync(file.path, dest);
    try { fs.unlinkSync(file.path); } catch (_) { /* temp */ }
    rel = path.posix.join('staff-chat', String(threadId), file.filename);
  }
  const { rows } = await db.query(
    `INSERT INTO staff_chat_messages (thread_id, sender_id, body, urgent, attachment_file, attachment_mime, attachment_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, thread_id, sender_id, body, urgent, created_at`,
    [threadId, senderId, body, !!urgent, rel, file ? file.mimetype : null, file ? String(file.originalname || 'Attachment').slice(0, 120) : null]);
  await db.query('UPDATE staff_chat_threads SET last_message_at = now() WHERE id = $1', [threadId]);
  if (senderId) await db.query('UPDATE staff_chat_members SET last_read_id = $3, last_read_at = now() WHERE thread_id = $1 AND staff_id = $2', [threadId, senderId, rows[0].id]);
  return rows[0];
}

async function addMember(db, threadId, staffId, addedBy, visibleFrom = null) {
  await db.query(
    `INSERT INTO staff_chat_members (thread_id, staff_id, added_by, visible_from) VALUES ($1,$2,$3,$4)
     ON CONFLICT (thread_id, staff_id) DO UPDATE SET left_at = NULL, added_by = $3,
       visible_from = CASE WHEN staff_chat_members.left_at IS NULL THEN staff_chat_members.visible_from ELSE $4 END`,
    [threadId, staffId, addedBy, visibleFrom]);
}

/** The one conversation between two people. from = null: a note from Wren to one person. */
async function directThread(db, from, to) {
  if (!from) {
    const { rows } = await db.query(`INSERT INTO staff_chat_threads (kind, name) VALUES ('direct', 'Message from Wren') RETURNING id`);
    await addMember(db, rows[0].id, to, null);
    return { id: rows[0].id, reused: false };
  }
  const key = [Number(from), Number(to)].sort((a, b) => a - b).join(':');
  const { rows: made } = await db.query(
    `INSERT INTO staff_chat_threads (kind, created_by, direct_key) VALUES ('direct', $1, $2) ON CONFLICT (direct_key) DO NOTHING RETURNING id`, [from, key]);
  const id = made.length ? made[0].id : (await db.query('SELECT id FROM staff_chat_threads WHERE direct_key = $1', [key])).rows[0].id;
  await addMember(db, id, from, from);
  await addMember(db, id, to, from);
  return { id, reused: !made.length };
}

async function sendDirect(db, from, to, body, { file, urgent, deps } = {}) {
  if (Number(from) === Number(to)) fail(400, 'You cannot message yourself.');
  const them = await person(db, to);
  if (!them) fail(404, 'That person is not on the team.');
  const text = cleanBody(body, !!file);
  const t = await directThread(db, from, them.id);
  const msg = await insertMessage(db, t.id, from, text, { file, urgent });
  await tell(db, await getThread(db, t.id), msg, deps);
  return { thread_id: t.id, message: msg, reused: t.reused };
}

async function createGroup(db, creator, name, memberIds, body, { file, deps } = {}) {
  const n = String(name || '').trim().slice(0, 80);
  if (!n) fail(400, 'Give the group a name.');
  const ids = [...new Set((memberIds || []).map(Number))].filter(i => i !== Number(creator));
  const ok = [];
  for (const i of ids) { const p = await person(db, i); if (p) ok.push(p.id); }
  if (!ok.length) fail(400, 'Choose at least one other person.');
  if (ok.length > 40) fail(400, 'That is too many for a group. Send an announcement instead.');
  const text = body || file ? cleanBody(body, !!file) : '';
  const { rows } = await db.query(`INSERT INTO staff_chat_threads (kind, name, created_by) VALUES ('group', $1, $2) RETURNING id`, [n, creator]);
  const id = rows[0].id;
  for (const i of [Number(creator), ...ok]) await addMember(db, id, i, creator);
  let msg = null;
  if (text || file) { msg = await insertMessage(db, id, creator, text, { file }); await tell(db, await getThread(db, id), msg, deps); }
  return { thread_id: id, message: msg };
}

/** The person who made a group changes its name and members. Someone added later sees from then on. */
async function changeGroup(db, threadId, staffId, { name, add = [], remove = [] } = {}) {
  const { thread, member } = await requireRead(db, threadId, staffId);
  if (thread.kind !== 'group') fail(400, 'Only a group can be changed.');
  if (!member || thread.created_by !== Number(staffId)) fail(403, 'Only the person who made the group can change it.');
  if (name !== undefined) {
    const n = String(name || '').trim().slice(0, 80);
    if (!n) fail(400, 'Give the group a name.');
    await db.query('UPDATE staff_chat_threads SET name = $2 WHERE id = $1', [thread.id, n]);
  }
  for (const i of add.map(Number)) {
    const p = await person(db, i);
    if (p && !(await membership(db, thread.id, p.id))) await addMember(db, thread.id, p.id, staffId, new Date());
  }
  for (const i of remove.map(Number)) {
    if (i !== Number(staffId)) await db.query('UPDATE staff_chat_members SET left_at = now() WHERE thread_id = $1 AND staff_id = $2', [thread.id, i]);
  }
  return { ok: true };
}
async function leaveGroup(db, threadId, staffId) {
  const { thread, member } = await requireRead(db, threadId, staffId);
  if (thread.kind !== 'group' || !member) fail(400, 'You can only leave a group.');
  await db.query('UPDATE staff_chat_members SET left_at = now() WHERE thread_id = $1 AND staff_id = $2', [thread.id, staffId]);
  // the group is never left without somebody who can change it
  if (thread.created_by === Number(staffId)) {
    await db.query(`UPDATE staff_chat_threads SET created_by = (SELECT staff_id FROM staff_chat_members WHERE thread_id = $1 AND left_at IS NULL ORDER BY added_at, staff_id LIMIT 1)
                     WHERE id = $1`, [thread.id]);
  }
  return { ok: true };
}

/** Who an announcement would reach (without the sender). */
async function audienceOf(db, senderId, audience, roomId) {
  if (audience === 'nursery') return { label: 'Whole nursery', roomId: null, ids: (await team(db)).map(p => p.id).filter(i => i !== Number(senderId)) };
  if (audience === 'management') return { label: 'Management', roomId: null, ids: (await managementIds(db)).filter(i => i !== Number(senderId)) };
  if (audience === 'room') {
    const room = (await rooms(db)).find(r => r.id === Number(roomId));
    if (!room) fail(400, 'Choose a room.');
    return { label: room.name, roomId: room.id, ids: (await team(db)).filter(p => p.room_id === room.id && p.id !== Number(senderId)).map(p => p.id) };
  }
  return fail(400, 'Choose who the announcement is for.');
}

/** Anyone on the team may announce to any room, the whole nursery or management. */
async function announce(db, senderId, { audience, roomId, subject, body, file, urgent, deps } = {}) {
  const a = await audienceOf(db, senderId, audience, roomId);
  if (!a.ids.length) fail(400, `There is nobody else in ${a.label} to send that to.`);
  const text = cleanBody(body, !!file);
  const name = String(subject || '').trim().slice(0, 120) || null;
  const { rows } = await db.query(
    `INSERT INTO staff_chat_threads (kind, name, audience, room_id, created_by) VALUES ('announcement', $1, $2, $3, $4) RETURNING id`,
    [name, audience, a.roomId, senderId]);
  const id = rows[0].id;
  for (const i of [Number(senderId), ...a.ids]) await addMember(db, id, i, senderId);
  const msg = await insertMessage(db, id, senderId, text, { file, urgent });
  await tell(db, await getThread(db, id), msg, { ...deps, first: true });
  return { thread_id: id, message: msg, sent_to: a.ids.length, audience_label: a.label };
}

async function reply(db, threadId, senderId, body, { file, urgent, deps } = {}) {
  const { thread, member } = await requireRead(db, threadId, senderId);
  if (!member) await addMember(db, thread.id, senderId, senderId);     // management answering a room/nursery announcement
  if (thread.kind === 'direct') {
    const others = (await members(db, thread.id)).filter(m => m.id !== Number(senderId));
    if (!others.some(o => o.is_active)) fail(400, others.length ? 'They no longer work here.' : 'This note came from Wren. There is nobody to reply to.');
  }
  const text = cleanBody(body, !!file);
  const msg = await insertMessage(db, thread.id, senderId, text, { file, urgent });
  await tell(db, thread, msg, deps);
  return { thread_id: thread.id, message: msg };
}

async function setPinned(db, threadId, staffId, pinned) {
  const { thread } = await requireRead(db, threadId, staffId);
  if (thread.kind !== 'announcement') fail(400, 'Only announcements can be pinned.');
  if (!(await isManagement(db, staffId))) fail(403, 'Only management can pin.');
  await db.query('UPDATE staff_chat_threads SET pinned_at = CASE WHEN $2 THEN now() END, pinned_by = CASE WHEN $2 THEN $3::int END WHERE id = $1', [thread.id, !!pinned, staffId]);
  return { ok: true, pinned: !!pinned };
}

/**
 * Room announcements for the Nest home banner: unread, under 24 hours old, for a room this person is in
 * today. Someone covering the room (today's rota) is added to the audience, so it shows and is counted.
 */
async function banners(db, staffId) {
  if (!(await person(db, staffId))) return [];
  const mine = await roomsToday(db, staffId);
  if (mine.length) {
    await db.query(
      `INSERT INTO staff_chat_members (thread_id, staff_id, added_by)
       SELECT t.id, $1, t.created_by FROM staff_chat_threads t
        WHERE t.kind = 'announcement' AND t.audience = 'room' AND t.room_id = ANY($2::int[]) AND t.created_at > now() - interval '24 hours'
       ON CONFLICT (thread_id, staff_id) DO NOTHING`, [staffId, mine]);
  }
  const { rows } = await db.query(
    `SELECT t.id, t.name, r.name AS room_name, x.body, x.urgent, x.created_at, trim(concat_ws(' ', s.first_name, s.last_name)) AS from_name
       FROM staff_chat_threads t
       JOIN staff_chat_members mb ON mb.thread_id = t.id AND mb.staff_id = $1 AND mb.left_at IS NULL
       JOIN LATERAL (SELECT * FROM staff_chat_messages z WHERE z.thread_id = t.id ORDER BY z.id LIMIT 1) x ON true
       LEFT JOIN rooms r ON r.id = t.room_id LEFT JOIN staff s ON s.id = t.created_by
      WHERE t.kind = 'announcement' AND t.audience = 'room' AND t.created_at > now() - interval '24 hours'
        AND mb.last_read_id < x.id AND t.created_by IS DISTINCT FROM $1
      ORDER BY t.id DESC LIMIT 5`, [staffId]);
  return rows.map(r => ({ id: r.id, room: r.room_name, from: r.from_name, subject: r.name, text: r.body ? r.body.slice(0, 240) : '📎 Attachment', urgent: r.urgent, created_at: r.created_at }));
}

// ── Telling people ───────────────────────────────────────────────────────────
function noticeFor(thread, senderName, msg, first) {
  const urgent = msg.urgent ? 'Urgent: ' : '';
  if (thread.kind === 'announcement') {
    return { category: 'staff_announcement',
      title: `${urgent}${first ? 'Announcement' : 'Reply to an announcement'} from ${senderName} (${audienceLabel(thread)})` };
  }
  return { category: 'staff_message', title: `${urgent}New ${thread.kind === 'group' ? 'group ' : ''}message from ${senderName}` };
}

/**
 * Bell for everyone concerned, phone for those who signed one up. Nothing to the phone between 20:00 and
 * 07:00 unless management marked it urgent. deps.notify is injected in tests.
 */
async function tell(db, thread, msg, deps = {}) {
  try {
    const p = msg.sender_id ? await person(db, msg.sender_id) : null;
    const senderName = p ? p.name : 'Wren';
    let ids;
    if (thread.kind === 'announcement' && !deps.first) {
      // a reply reaches the person who announced and those who have already joined in, not the whole nursery again
      const { rows } = await db.query('SELECT DISTINCT sender_id AS id FROM staff_chat_messages WHERE thread_id = $1 AND sender_id IS NOT NULL', [thread.id]);
      ids = [...new Set([thread.created_by, ...rows.map(r => r.id)])];
    } else {
      ids = (await members(db, thread.id)).filter(m => m.is_active).map(m => m.id);
    }
    const urgent = !!msg.urgent;
    const notBefore = urgent ? null : require('./rota-publish').quietUntil(deps.now || new Date());
    const send = deps.notify || require('../services/notification-dispatcher').notify;
    const n = noticeFor(thread, senderName, msg, deps.first);
    for (const id of ids) {
      if (!id || id === msg.sender_id) continue;
      const options = { relatedTable: 'staff_chat_threads', relatedId: thread.id, link: `/staff-chat?t=${thread.id}`, priority: urgent ? 'urgent' : 'normal' };
      if (urgent) { options.ignoreQuiet = true; options.skipUserGate = true; options.skipDedup = true; }
      else if (notBefore) options.pushNotBefore = notBefore;
      await send(n.category, 'staff', id, n.title, 'Open Wren to read it.', options);
    }
  } catch (e) { console.error('[staff-chat] could not notify:', e.message); }
}

// ── The safeguarding nudge ───────────────────────────────────────────────────
const CHILD_WORDS = /\b(child|children|child's|boy|girl|baby|babies|toddler|little one|key child)\b/i;
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** True when the words mention a child AND a concern. Never blocks, never logged, nothing returned but yes/no. */
async function childConcern(db, text) {
  let t = String(text || '').slice(0, MAX_BODY);
  if (!SAFEGUARD_RE_BROAD.test(t)) return false;
  let named = false;
  try {
    const { rows } = await db.query(`SELECT DISTINCT n FROM (SELECT first_name AS n FROM children WHERE is_active = true
                                       UNION SELECT to_jsonb(c)->>'preferred_name' FROM children c WHERE is_active = true) q WHERE length(trim(n)) >= 3`);
    if (rows.length) {
      const re = new RegExp(`(?<!\\p{L})(?:${rows.map(r => escapeRe(r.n.trim())).join('|')})(?!\\p{L})`, 'giu');
      // the name is taken out before the concern words are looked for again: "Harmony" is not "harm"
      const without = t.replace(re, ' ');
      named = without !== t; t = without;
    }
  } catch (_) { /* no children table here: only the general words count */ }
  return (named || CHILD_WORDS.test(t)) && SAFEGUARD_RE_BROAD.test(t);
}

// ── Management access: asked for, reasoned, logged ───────────────────────────
const ACCESS_MINUTES = 60;
async function requireManagement(db, staffId) { if (!(await isManagement(db, staffId))) fail(403, 'Management only.'); }

async function requestAccess(db, staffId, subjectId, reason) {
  await requireManagement(db, staffId);
  const why = String(reason || '').trim();
  if (why.length < 10) fail(400, 'Say why you need to look (a sentence).');
  const { rows: s } = await db.query('SELECT id FROM staff WHERE id = $1', [Number(subjectId) || 0]);
  if (!s.length) fail(404, 'Choose whose messages.');
  if (Number(subjectId) === Number(staffId)) fail(400, 'Your own messages are already open to you.');
  const { rows } = await db.query(
    `INSERT INTO staff_chat_access (requested_by, subject_staff_id, reason, expires_at) VALUES ($1,$2,$3, now() + ($4 || ' minutes')::interval) RETURNING id, expires_at`,
    [staffId, s[0].id, why.slice(0, 500), ACCESS_MINUTES]);
  return rows[0];
}
async function liveAccess(db, staffId, accessId) {
  await requireManagement(db, staffId);
  const { rows } = await db.query('SELECT * FROM staff_chat_access WHERE id = $1 AND requested_by = $2 AND expires_at > now()', [Number(accessId) || 0, staffId]);
  if (!rows.length) fail(403, 'That request has run out. Make a new one.', 'access_expired');
  return rows[0];
}
const logView = (db, accessId, threadId, what) => db.query('INSERT INTO staff_chat_access_views (access_id, thread_id, what) VALUES ($1,$2,$3)', [accessId, threadId, what]);
async function accessThread(db, access, threadId) {
  const t = await getThread(db, threadId);
  if (!t || !PRIVATE_KINDS.includes(t.kind)) fail(404, 'Not part of this request.');
  const { rows } = await db.query('SELECT 1 FROM staff_chat_members WHERE thread_id = $1 AND staff_id = $2', [t.id, access.subject_staff_id]);
  if (!rows.length) fail(404, 'Not part of this request.');
  return t;
}
async function accessList(db, staffId, accessId) {
  const a = await liveAccess(db, staffId, accessId);
  const { rows } = await db.query(
    `SELECT t.*, (SELECT count(*)::int FROM staff_chat_messages x WHERE x.thread_id = t.id) AS messages
       FROM staff_chat_threads t JOIN staff_chat_members m ON m.thread_id = t.id AND m.staff_id = $1
      WHERE t.kind IN ('direct','group') ORDER BY t.last_message_at DESC`, [a.subject_staff_id]);
  await logView(db, a.id, null, 'list');
  const out = [];
  for (const t of rows) out.push({ id: t.id, kind: t.kind, title: t.kind === 'group' ? t.name : null, members: (await members(db, t.id)).map(m => m.name), messages: t.messages, last_message_at: t.last_message_at });
  return { expires_at: a.expires_at, threads: out };
}
async function accessRead(db, staffId, accessId, threadId) {
  const a = await liveAccess(db, staffId, accessId);
  const t = await accessThread(db, a, threadId);
  await logView(db, a.id, t.id, 'read');
  return { thread: { id: t.id, kind: t.kind, title: t.kind === 'group' ? t.name : 'Direct message' }, members: await members(db, t.id), messages: await messagesOf(db, t.id) };
}
async function accessLog(db, staffId) {
  await requireManagement(db, staffId);
  const nm = a => `(SELECT trim(concat_ws(' ', first_name, last_name)) FROM staff WHERE id = ${a})`;
  const { rows } = await db.query(
    `SELECT a.id, a.reason, a.created_at, ${nm('a.requested_by')} AS requested_by, ${nm('a.subject_staff_id')} AS about,
            (SELECT count(DISTINCT thread_id)::int FROM staff_chat_access_views v WHERE v.access_id = a.id AND v.what = 'read') AS conversations_read,
            (SELECT count(*)::int FROM staff_chat_access_views v WHERE v.access_id = a.id) AS looks
       FROM staff_chat_access a ORDER BY a.id DESC LIMIT 100`);
  return rows;
}

// ── Files ────────────────────────────────────────────────────────────────────
/** Full path of one attachment of one thread, or null. */
async function attachmentPath(db, threadId, filename) {
  const name = path.basename(String(filename || ''));
  const { rows } = await db.query(
    `SELECT attachment_file, attachment_mime, created_at FROM staff_chat_messages WHERE thread_id = $1 AND attachment_file IS NOT NULL AND regexp_replace(attachment_file, '^.*/', '') = $2 LIMIT 1`,
    [threadId, name]);
  if (!rows.length) return null;
  const full = path.resolve(dataRoot(), rows[0].attachment_file);
  if (!full.startsWith(path.resolve(dataRoot()) + path.sep) || !fs.existsSync(full)) return null;
  return { full, mime: rows[0].attachment_mime, created_at: rows[0].created_at };
}

// ── Retention ────────────────────────────────────────────────────────────────
/** Deletes staff messages older than the retention period. Only while the setting says so; off by default. */
async function purge(db) {
  if (!(await available(db))) return { on: false, deleted: 0 };
  if (String(await setting(db, 'staff_chat_retention_delete', 'false')) !== 'true') return { on: false, deleted: 0 };
  const months = Math.max(6, parseInt(await setting(db, 'staff_chat_retention_months', '24'), 10) || 24);
  const { rows } = await db.query(
    `DELETE FROM staff_chat_messages WHERE created_at < now() - ($1 || ' months')::interval RETURNING attachment_file`, [months]);
  let files = 0;
  for (const r of rows) {
    if (!r.attachment_file) continue;
    const full = path.resolve(dataRoot(), r.attachment_file);
    if (full.startsWith(path.resolve(dataRoot()) + path.sep)) { try { fs.unlinkSync(full); files++; } catch (_) { /* already gone */ } }
  }
  // the pre-b713 originals of copied DMs go on the same clock: staff-to-staff rows only
  const old = await db.query(
    `DELETE FROM messages m USING message_threads t WHERE t.id = m.thread_id AND t.recipient_type = 'staff_direct' AND t.child_id IS NULL
        AND m.created_at < now() - ($1 || ' months')::interval`, [months]);
  await db.query(`DELETE FROM staff_chat_threads t WHERE NOT EXISTS (SELECT 1 FROM staff_chat_messages x WHERE x.thread_id = t.id)
                    AND t.created_at < now() - ($1 || ' months')::interval`, [months]);
  return { on: true, months, deleted: rows.length, files, legacy: old.rowCount };
}
let _sweeping = false;
function startSweep(getPool) {
  if (_sweeping) return; _sweeping = true;
  const run = () => purge(getPool()).then(r => { if (r.deleted) console.log(`[staff-chat] retention: ${r.deleted} message(s) older than ${r.months} months deleted`); })
    .catch(e => console.error('[staff-chat] retention sweep failed:', e.message));
  setTimeout(run, 5 * 60 * 1000).unref();
  setInterval(run, 6 * 3600 * 1000).unref();
}

module.exports = {
  ChatError, NUDGE, MAX_BODY, available, dataRoot, setting, managementIds, isManagement, person, team, rooms, roomsToday,
  getThread, requireRead, members, listThreads, unreadCount, openThread, markRead, directThread, sendDirect, createGroup, changeGroup, leaveGroup,
  audienceOf, announce, reply, setPinned, banners, tell, childConcern, requireManagement, requestAccess, liveAccess, accessThread, accessList, accessRead,
  accessLog, logView, attachmentPath, purge, startSweep,
};
