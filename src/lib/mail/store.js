'use strict';
/* b706 — reading and changing mail. comms_email_queue is the store; mail_* tables hold Gmail's flags and labels.
 * EVERY function takes the caller's mailbox list (src/lib/inbox-access.js) and filters on it first. */
const search = require('./search');
const route = require('./route');

const err = (status, message) => Object.assign(new Error(message), { status });
const ids = (v) => [...new Set((Array.isArray(v) ? v : [v]).map(Number).filter((n) => Number.isInteger(n) && n > 0))];

async function setting(db, key, dflt) {
  const { rows: [r] } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
  return r ? r.value : dflt;
}

/** One row per message with its flags worked out. $1 = mailboxes, $2 = the unread-since moment. */
const MESSAGES = `
  SELECT q.id, q.mailbox, q.thread_id, COALESCE(q.thread_id, 'e' || q.id) AS tkey, q.from_name, q.from_email, q.to_email,
         q.addressed_to, q.cc_to, q.subject, q.snippet, q.summary, q.body_text, q.section, q.topic, q.assigned_to, q.snoozed_until,
         COALESCE(q.has_attachments, false) AS has_attachments, COALESCE(q.received_at, q.sent_at) AS at,
         (q.direction IS DISTINCT FROM 'in') AS outbound,
         COALESCE(s.unread, q.direction = 'in' AND q.status = 'pending' AND q.received_at > $2::timestamptz) AS unread,
         COALESCE(s.starred, false) AS starred,
         COALESCE(s.in_inbox, q.direction = 'in' AND q.status <> 'ignored') AS in_inbox,
         COALESCE(s.snoozed, q.snoozed_until > now(), false) AS snoozed,
         COALESCE(s.binned, false) AS binned,
         COALESCE(q.direction = 'in' AND (q.action_state = 'done' OR q.status = 'sent'), false) AS done,
         q.triage_task_id, COALESCE(rt.route, 'office') AS route
    FROM comms_email_queue q LEFT JOIN mail_message_state s ON s.email_id = q.id LEFT JOIN mail_route rt ON rt.email_id = q.id
   WHERE q.mailbox = ANY($1)`;

async function people(db) {
  const access = require('../inbox-access');
  const list = await access.managerStaffIds(db);
  if (!list.length) return [];
  const { rows } = await db.query('SELECT id, COALESCE(NULLIF(preferred_name, \'\'), first_name) AS name FROM staff WHERE id = ANY($1::int[]) AND is_active ORDER BY id', [list]);
  return rows;
}

const SECTION_VIEWS = {
  parents: { label: 'Parents', sections: ['parents', 'admissions'] },
  money: { label: 'Money', sections: ['finance'] },
  funding: { label: 'Funding', sections: [], rx: '(funding|funded hours|headcount|30 hours|15 hours)' },
  staff: { label: 'Staff', sections: ['staff', 'apprenticeships'] },
  suppliers: { label: 'Suppliers', sections: ['suppliers'] },
};

/** The thread-level condition for a left-rail view. `t` is the grouped CTE. */
function viewCondition(view, params, who) {
  const add = (v) => { params.push(v); return `$${params.length}`; };
  if (view === 'inbox') return 't.in_inbox AND NOT t.binned';
  if (view === 'starred') return 't.starred AND NOT t.binned';
  if (view === 'snoozed') return 't.snoozed AND NOT t.binned';
  if (view === 'sent') return 't.has_sent AND NOT t.binned';
  if (view === 'all') return 'NOT t.binned';
  if (view === 'bin') return 't.binned';
  if (view === 'done') return 't.done AND NOT t.in_inbox AND NOT t.binned';
  if (SECTION_VIEWS[view]) {
    const v = SECTION_VIEWS[view];
    const parts = [];
    if (v.sections.length) parts.push(`t.sections && ${add(v.sections)}::text[]`);
    if (v.rx) { const x = add(v.rx); parts.push(`(t.words ~* ${x} OR array_to_string(t.topics, ' ') ~* ${x})`); }
    return `(${parts.join(' OR ')}) AND NOT t.binned AND NOT t.done`;
  }
  const m = /^needs:(\d+)$/.exec(view || '');
  if (m) {
    const p = who.find((x) => x.id === Number(m[1]));
    if (!p) throw err(400, 'unknown view');
    const idp = add(p.id), np = add(p.name.toLowerCase()), np2 = add(`needs ${p.name.toLowerCase()}`);
    return `(${idp}::int = ANY(t.assignees) OR t.label_names && ARRAY[${np}, ${np2}]::text[]) AND NOT t.binned AND (t.in_inbox OR NOT t.done)`;
  }
  throw err(400, 'unknown view');
}

const THREADS = `
  m AS (${MESSAGES}),
  lab AS (SELECT m.mailbox, m.tkey, array_agg(DISTINCT l.id) AS label_ids, array_agg(DISTINCT lower(l.name)) AS label_names
            FROM m JOIN mail_message_labels ml ON ml.email_id = m.id JOIN mail_labels l ON l.id = ml.label_id GROUP BY 1, 2),
  g AS (SELECT mailbox, tkey,
           bool_or(unread) AS unread, bool_or(starred) AS starred, bool_or(in_inbox AND NOT snoozed) AS in_inbox,
           bool_or(snoozed) AS snoozed, bool_and(binned) AS binned, bool_or(outbound) AS has_sent,
           bool_or(done) AS done, bool_or(has_attachments) AS has_attachments, bool_or(route = 'office') AS to_office,
           array_remove(array_agg(DISTINCT section), NULL) AS sections, array_remove(array_agg(DISTINCT topic), NULL) AS topics,
           array_remove(array_agg(DISTINCT assigned_to), NULL) AS assignees, string_agg(COALESCE(subject, ''), ' ') AS words,
           count(*)::int AS messages, max(at) AS last_at, max(snoozed_until) AS snoozed_until,
           (array_agg(id ORDER BY at DESC, id DESC))[1] AS last_id,
           (array_agg(id ORDER BY outbound, at DESC, id DESC))[1] AS head_id
         FROM m GROUP BY 1, 2),
  t AS (SELECT g.*, COALESCE(lab.label_ids, '{}') AS label_ids, COALESCE(lab.label_names, '{}') AS label_names
          FROM g LEFT JOIN lab USING (mailbox, tkey))`;

async function base(db, mailboxes) {
  return [mailboxes, await setting(db, 'mail_unread_since', new Date().toISOString())];
}

/** The list. { view, labelId, mailbox, q, offset, limit } */
async function threads(db, mailboxes, o = {}) {
  const params = await base(db, mailboxes);
  const who = await people(db);
  const where = [];
  if (o.scope && o.scope !== 'all') where.push(route.sqlCondition(o.scope));   // b776: whose mail this person sees. Unsorted counts as the office's.
  const parsed = search.parse(o.q);
  if (o.labelId) { params.push(Number(o.labelId) || 0); where.push(`$${params.length}::int = ANY(t.label_ids) AND NOT t.binned`); }
  else if (parsed.in.includes('anywhere')) { /* everything, bin included */ }
  // a search looks everywhere (as Gmail does) unless it says where
  else where.push(viewCondition(o.q && (!o.view || o.view === 'inbox') ? 'all' : (o.view || 'inbox'), params, who));
  if (o.mailbox) { params.push(String(o.mailbox)); where.push(`t.mailbox = $${params.length}`); }
  const msg = search.conditions(parsed, params);
  if (msg.length) where.push(`EXISTS (SELECT 1 FROM m WHERE m.mailbox = t.mailbox AND m.tkey = t.tkey AND ${msg.join(' AND ')})`);
  const limit = Math.min(100, Math.max(1, Number(o.limit) || 40));
  params.push(limit + 1, Math.max(0, Number(o.offset) || 0));
  const { rows } = await db.query(`
    WITH ${THREADS}
    SELECT t.mailbox, t.tkey, t.unread, t.starred, t.in_inbox, t.snoozed, t.done, t.binned, t.has_attachments, t.messages, t.last_at,
           t.snoozed_until, t.label_ids, t.assignees, h.id AS id, h.subject, h.from_name, h.from_email, h.to_email, h.outbound,
           h.section, h.triage_task_id, t.to_office, left(COALESCE(NULLIF(l.snippet, ''), l.summary, l.body_text, ''), 160) AS snippet
      FROM t JOIN m h ON h.id = t.head_id JOIN m l ON l.id = t.last_id
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY t.last_at DESC NULLS LAST, t.last_id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  return { threads: rows.slice(0, limit), more: rows.length > limit, ignored: parsed.ignored };
}

/** Left-rail numbers: unread threads per view and per label. */
async function counts(db, mailboxes, scope) {
  const params = await base(db, mailboxes);
  const sc = route.sqlCondition(scope);
  const who = await people(db);
  const cols = [];
  const views = ['inbox', 'starred', 'snoozed', ...who.map((p) => `needs:${p.id}`), ...Object.keys(SECTION_VIEWS)];
  views.forEach((v, i) => { cols.push(`count(*) FILTER (WHERE t.unread AND (${viewCondition(v, params, who)}) AND ${sc})::int AS v${i}`); });
  const { rows: [r] } = await db.query(`WITH ${THREADS} SELECT ${cols.join(', ')} FROM t`, params);
  const out = {};
  views.forEach((v, i) => { out[v] = r[`v${i}`]; });
  const { rows: [d] } = await db.query('SELECT count(*)::int AS n FROM mail_drafts WHERE mailbox = ANY($1) AND sent_at IS NULL AND discarded_at IS NULL', [mailboxes]);
  out.drafts = d.n;
  // b776: what is with the office, as a count and nothing else (the owner never sees these conversations)
  const { rows: [o] } = await db.query(`WITH ${THREADS} SELECT count(*) FILTER (WHERE t.in_inbox AND NOT t.binned AND NOT t.done)::int AS open,
      count(*) FILTER (WHERE t.in_inbox AND NOT t.binned AND NOT t.done AND (t.last_at AT TIME ZONE 'Europe/London')::date = (now() AT TIME ZONE 'Europe/London')::date)::int AS today
      FROM t WHERE t.to_office`, await base(db, mailboxes));
  out.office_open = o.open; out.office_today = o.today;
  const { rows: l } = await db.query(`WITH ${THREADS} SELECT x AS id, count(*) FILTER (WHERE t.unread AND ${sc})::int AS n FROM t, unnest(t.label_ids) x GROUP BY 1`, await base(db, mailboxes));
  out.labels = Object.fromEntries(l.map((x) => [x.id, x.n]));
  return out;
}

/** The anchor message, refused unless its mailbox is the caller's. */
async function own(db, mailboxes, id) {
  const { rows: [r] } = await db.query('SELECT * FROM comms_email_queue WHERE id = $1', [Number(id) || 0]);
  if (!r) throw err(404, 'No such email.');
  if (!mailboxes.includes(r.mailbox)) throw err(403, 'That mailbox is not shared with you.');
  return r;
}
/** b776: the anchor message, refused unless it is this person's to see. mine: not the office's; office: only the office's. */
async function visible(db, mailboxes, scope, id) {
  const row = await own(db, mailboxes, id);
  if (!scope || scope === 'all') return row;
  // b787: the same rule the classic inbox uses (route.canSee), so there is one definition of "this person's conversation"
  const ok = await route.canSee(db, scope, row.id);
  if (!ok) throw err(403, scope === 'office' ? 'That one is not in the office queue.' : 'That one is with the office.');
  return row;
}
/** Every message id in the same conversation, same mailbox. */
async function threadIds(db, row) {
  if (!row.thread_id) return [row.id];
  const { rows } = await db.query('SELECT id FROM comms_email_queue WHERE mailbox = $1 AND thread_id = $2 ORDER BY COALESCE(received_at, sent_at), id', [row.mailbox, row.thread_id]);
  return rows.map((r) => r.id);
}

async function thread(db, mailboxes, id) {
  const row = await own(db, mailboxes, id);
  const list = await threadIds(db, row);
  const params = [mailboxes, await setting(db, 'mail_unread_since', new Date().toISOString()), list];
  const { rows } = await db.query(`
    WITH m AS (${MESSAGES} AND q.id = ANY($3::int[]))
    SELECT m.*, q.body_html, q.attachment_filenames, q.status, q.message_id IS NOT NULL AS from_gmail,
           ARRAY(SELECT label_id FROM mail_message_labels ml WHERE ml.email_id = m.id) AS label_ids
      FROM m JOIN comms_email_queue q ON q.id = m.id ORDER BY m.at, m.id`, params);
  return { id: row.id, mailbox: row.mailbox, subject: row.subject, messages: rows };
}

/** Make sure a state row exists, seeded from what the message looked like before anyone touched it. */
async function ensureState(db, emailIds) {
  await db.query(`
    INSERT INTO mail_message_state (email_id, unread, starred, in_inbox, snoozed)
    SELECT q.id, COALESCE(q.direction = 'in' AND q.status = 'pending' AND q.received_at > $2::timestamptz, false), false,
           COALESCE(q.direction = 'in' AND q.status <> 'ignored', false), COALESCE(q.snoozed_until > now(), false)
      FROM comms_email_queue q WHERE q.id = ANY($1::int[])
    ON CONFLICT (email_id) DO NOTHING`, [emailIds, await setting(db, 'mail_unread_since', new Date().toISOString())]);
}

/** Queue one change for Gmail. Only for rows that came from Gmail. */
async function queueOp(db, emailIds, add, remove, staffId) {
  if (!emailIds.length || (!add.length && !remove.length)) return;
  await db.query(`
    INSERT INTO mail_sync_ops (mailbox, email_id, add_keys, remove_keys, created_by)
    SELECT mailbox, id, $2, $3, $4 FROM comms_email_queue WHERE id = ANY($1::int[]) AND message_id IS NOT NULL AND mailbox IS NOT NULL`,
  [emailIds, add, remove, staffId || null]);
}

async function labelByName(db, mailbox, name, staffId) {
  const n = String(name || '').trim().replace(/\s+/g, ' ');
  if (!n || n.length > 100) throw err(400, 'A label needs a name of up to 100 characters.');
  await db.query('INSERT INTO mail_labels (mailbox, name, created_by) VALUES ($1,$2,$3) ON CONFLICT (mailbox, lower(name)) DO NOTHING', [mailbox, n, staffId || null]);
  const { rows: [l] } = await db.query('SELECT * FROM mail_labels WHERE mailbox = $1 AND lower(name) = lower($2)', [mailbox, n]);
  return l;
}
const SNOOZE_LABEL = 'Wren/Snoozed';
const BIN_LABEL = 'Wren/Bin';

const ACTIONS = ['read', 'unread', 'star', 'unstar', 'archive', 'inbox', 'snooze', 'unsnooze', 'label', 'unlabel', 'done', 'undone', 'assign', 'bin', 'restore'];

/** One action over whole conversations. Nothing is ever deleted: "bin" is a label and out of the inbox, reversible. */
async function act(db, mailboxes, staffId, body = {}) {
  const action = String(body.action || '');
  if (!ACTIONS.includes(action)) throw err(400, 'unknown action');
  const anchors = ids(body.ids).slice(0, 200);
  if (!anchors.length) throw err(400, 'Nothing selected.');
  const rows = [];
  for (const id of anchors) rows.push(await own(db, mailboxes, id));   // all checked before anything changes
  let until = null, assignee = null, label = null;
  if (action === 'snooze') {
    until = new Date(body.until);
    if (Number.isNaN(until.getTime()) || until <= new Date()) throw err(400, 'Pick a time in the future.');
  }
  if (action === 'assign' && body.staff_id != null) {
    assignee = Number(body.staff_id);
    if (!(await people(db)).some((p) => p.id === assignee)) throw err(400, 'That person does not read this mail.');
  }
  if (action === 'label' || action === 'unlabel') {
    if (body.label_id) {
      const { rows: [l] } = await db.query('SELECT * FROM mail_labels WHERE id = $1', [Number(body.label_id) || 0]);
      if (!l || !mailboxes.includes(l.mailbox)) throw err(404, 'No such label.');
      label = l;
    } else if (!body.label_name) throw err(400, 'Which label?');
  }
  let changed = 0;
  for (const row of rows) {
    const all = await threadIds(db, row);
    changed += all.length;
    await ensureState(db, all);
    const set = (cols) => db.query(`UPDATE mail_message_state SET ${cols}, updated_at = now(), updated_by = $2 WHERE email_id = ANY($1::int[])`, [all, staffId]);
    // a label belongs to one mailbox: on another mailbox's thread it is found or made by name there
    const lab = (action === 'label' || action === 'unlabel')
      ? (label && label.mailbox === row.mailbox ? label : await labelByName(db, row.mailbox, label ? label.name : body.label_name, staffId)) : null;
    if (action === 'read') { await set('unread = false'); await queueOp(db, all, [], ['UNREAD'], staffId); }
    else if (action === 'unread') { const last = [all[all.length - 1]]; await db.query('UPDATE mail_message_state SET unread = true, updated_at = now(), updated_by = $2 WHERE email_id = ANY($1::int[])', [last, staffId]); await queueOp(db, last, ['UNREAD'], [], staffId); }
    else if (action === 'star') { const one = [row.id]; await db.query('UPDATE mail_message_state SET starred = true, updated_at = now(), updated_by = $2 WHERE email_id = ANY($1::int[])', [one, staffId]); await queueOp(db, one, ['STARRED'], [], staffId); }
    else if (action === 'unstar') { await set('starred = false'); await queueOp(db, all, [], ['STARRED'], staffId); }
    else if (action === 'archive') { await set('in_inbox = false'); await queueOp(db, all, [], ['INBOX'], staffId); }
    else if (action === 'inbox') { await set('in_inbox = true, snoozed = false'); await db.query('UPDATE comms_email_queue SET snoozed_until = NULL WHERE id = ANY($1::int[])', [all]); await queueOp(db, all, ['INBOX'], [], staffId); }
    else if (action === 'snooze' || action === 'unsnooze') {
      const l = await labelByName(db, row.mailbox, SNOOZE_LABEL, staffId);
      const on = action === 'snooze';
      await db.query('UPDATE comms_email_queue SET snoozed_until = $2 WHERE id = ANY($1::int[])', [all, on ? until : null]);
      await set(on ? 'snoozed = true, in_inbox = false' : 'snoozed = false, in_inbox = true');
      await setLabel(db, all, l.id, on);
      await queueOp(db, all, on ? [`L:${l.id}`] : ['INBOX'], on ? ['INBOX'] : [`L:${l.id}`], staffId);
    } else if (lab) {
      await setLabel(db, all, lab.id, action === 'label');
      await queueOp(db, all, action === 'label' ? [`L:${lab.id}`] : [], action === 'label' ? [] : [`L:${lab.id}`], staffId);
    } else if (action === 'done' || action === 'undone') {
      const on = action === 'done';
      await db.query(`UPDATE comms_email_queue SET action_state = $2 WHERE id = ANY($1::int[]) AND direction = 'in'`, [all, on ? 'done' : 'needs_reply']);
      await set(on ? 'in_inbox = false, unread = false' : 'in_inbox = true');
      await queueOp(db, all, on ? [] : ['INBOX'], on ? ['INBOX', 'UNREAD'] : [], staffId);
    } else if (action === 'assign') {
      await db.query('UPDATE comms_email_queue SET assigned_to = $2 WHERE id = ANY($1::int[])', [all, assignee]);
      try { await db.query('INSERT INTO comms_email_activity (email_id, staff_id, action) VALUES ($1,$2,$3)', [row.id, staffId, assignee ? 'assigned' : 'unassigned']); } catch (_) { /* activity table is a nicety */ }
    } else if (action === 'bin' || action === 'restore') {
      const l = await labelByName(db, row.mailbox, BIN_LABEL, staffId);
      const on = action === 'bin';
      await set(on ? 'binned = true, in_inbox = false, unread = false' : 'binned = false, in_inbox = true');
      await setLabel(db, all, l.id, on);
      await queueOp(db, all, on ? [`L:${l.id}`] : ['INBOX'], on ? ['INBOX', 'UNREAD'] : [`L:${l.id}`], staffId);
    }
  }
  return { ok: true, conversations: rows.length, messages: changed, label_id: label ? label.id : null };
}
async function setLabel(db, emailIds, labelId, on) {
  if (on) await db.query('INSERT INTO mail_message_labels (email_id, label_id) SELECT unnest($1::int[]), $2 ON CONFLICT DO NOTHING', [emailIds, labelId]);
  else await db.query('DELETE FROM mail_message_labels WHERE email_id = ANY($1::int[]) AND label_id = $2', [emailIds, labelId]);
}

async function labels(db, mailboxes) {
  const { rows } = await db.query('SELECT id, mailbox, name, colour FROM mail_labels WHERE mailbox = ANY($1) ORDER BY lower(name), mailbox', [mailboxes]);
  return rows;
}

module.exports = { visible, MESSAGES, SECTION_VIEWS, ACTIONS, SNOOZE_LABEL, BIN_LABEL, threads, counts, thread, threadIds, own, act, labels, labelByName, people, ensureState, queueOp, setLabel, setting, err, ids };
