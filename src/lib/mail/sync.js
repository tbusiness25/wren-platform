'use strict';
const store = require('./store');
const transport = require('./transport');

const SYSTEM = ['UNREAD', 'STARRED', 'INBOX'];
const WINDOW = 'newer_than:60d';
const IMPORT_CAP = 50;

async function on(db) { return String(await store.setting(db, 'mail_gmail_sync', 'false')).replace(/"/g, '').toLowerCase() === 'true'; }
async function ready(db) { return transport.get().available() && await on(db); }

async function gmailLabelId(db, labelRow) {
  if (labelRow.gmail_id) return labelRow.gmail_id;
  const id = await transport.get().ensureLabel(labelRow.mailbox, labelRow.name);
  if (id) await db.query('UPDATE mail_labels SET gmail_id = $2 WHERE id = $1', [labelRow.id, id]);
  return id;
}

async function flush(db, { limit = 100 } = {}) {
  if (!await ready(db)) return { skipped: true, sent: 0, failed: 0 };
  const { rows } = await db.query(`
    SELECT o.*, q.message_id FROM mail_sync_ops o JOIN comms_email_queue q ON q.id = o.email_id
     WHERE o.done_at IS NULL AND o.attempts < 5 ORDER BY o.id LIMIT $1`, [limit]);
  let sent = 0, failed = 0;
  const blocked = new Set();   // keep one message's changes in order: after a failure, leave its later ones
  for (const op of rows) {
    if (blocked.has(op.email_id)) continue;
    try {
      const map = async (keys) => {
        const out = [];
        for (const k of keys) {
          if (SYSTEM.includes(k)) { out.push(k); continue; }
          const { rows: [l] } = await db.query('SELECT * FROM mail_labels WHERE id = $1', [Number(k.slice(2)) || 0]);
          if (l) { const g = await gmailLabelId(db, l); if (g) out.push(g); }
        }
        return out;
      };
      const add = await map(op.add_keys), remove = await map(op.remove_keys);
      if (add.length || remove.length) await transport.get().modify(op.mailbox, op.message_id, add, remove);
      await db.query('UPDATE mail_sync_ops SET done_at = now(), last_error = NULL WHERE id = $1', [op.id]);
      await db.query('UPDATE mail_message_state SET synced_at = now() WHERE email_id = $1', [op.email_id]);
      sent++;
    } catch (e) {
      failed++; blocked.add(op.email_id);
      await db.query('UPDATE mail_sync_ops SET attempts = attempts + 1, last_error = $2 WHERE id = $1', [op.id, String(e.message).slice(0, 300)]);
    }
  }
  return { sent, failed };
}

/** A message Gmail holds that the poller never saw (filtered straight into a folder). Inserted quietly: no model,
 *  no notification, and already marked triaged so it raises no task. */
async function importOne(db, mailbox, id) {
  const m = await transport.get().message(mailbox, id);
  const out = m.labelIds.includes('SENT'), inbox = m.labelIds.includes('INBOX');
  const { rows: [r] } = await db.query(`
    INSERT INTO comms_email_queue (message_id, thread_id, direction, from_email, from_name, to_email, cc_to, subject, body_text, body_html,
      snippet, received_at, sent_at, status, action_state, mailbox, has_attachments, attachment_filenames)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb) ON CONFLICT (message_id) DO NOTHING RETURNING id`,
  [m.messageId, m.threadId, out ? 'out' : 'in', m.fromEmail || '', m.fromName, m.to || null, m.cc || null, m.subject, m.bodyText, m.bodyHtml,
    m.snippet, m.receivedAt, out ? m.receivedAt : null, out ? 'sent' : (inbox ? 'pending' : 'ignored'), inbox && !out ? 'needs_reply' : 'done',
    mailbox, (m.attachments || []).length > 0, JSON.stringify((m.attachments || []).map((a) => a.filename))]);
  if (r) { try { await db.query('UPDATE comms_email_queue SET triaged_at = now() WHERE id = $1', [r.id]); } catch (_) { /* no b704 columns */ } }
  return r ? r.id : null;
}

async function pull(db, mailbox) {
  if (!await ready(db)) return { skipped: true };
  const t = transport.get();
  const result = { mailbox, labels: 0, imported: 0, updated: 0 };
  const gl = (await t.labels(mailbox)).filter((l) => l.type === 'user');
  for (const l of gl) {
    const mine = await store.labelByName(db, mailbox, l.name.slice(0, 100));
    await db.query('UPDATE mail_labels SET gmail_id = $2, colour = COALESCE($3, colour) WHERE id = $1', [mine.id, l.id, l.colour]);
  }
  result.labels = gl.length;
  const universe = await t.listIds(mailbox, { q: WINDOW });
  const member = {};
  for (const k of SYSTEM) member[k] = await t.listIds(mailbox, { labelIds: [k], q: WINDOW });
  const { rows: labelRows } = await db.query('SELECT id, gmail_id FROM mail_labels WHERE mailbox = $1 AND gmail_id IS NOT NULL', [mailbox]);
  const byGmail = new Map(labelRows.map((l) => [l.gmail_id, l.id]));
  for (const l of gl) member[l.id] = await t.listIds(mailbox, { labelIds: [l.id], q: WINDOW });
  // an incomplete listing must not be read as "not in the folder any more"
  if (![universe, ...Object.values(member)].every((x) => x.complete)) return finish(db, mailbox, false, Object.assign(result, { error: 'too much mail to list in one go' }));

  const known = new Set((await db.query('SELECT message_id FROM comms_email_queue WHERE message_id = ANY($1)', [universe.ids])).rows.map((r) => r.message_id));
  const wanted = new Set();
  for (const k of ['INBOX', ...gl.map((l) => l.id)]) for (const id of member[k].ids) if (!known.has(id)) wanted.add(id);
  // an alias of another mailbox (admin@) lists the same Gmail account: new mail is filed under the real one only
  const own = transport.account(mailbox) === String(mailbox).toLowerCase();
  for (const id of own ? [...wanted].slice(0, IMPORT_CAP) : []) {
    try { if (await importOne(db, mailbox, id)) result.imported++; } catch (e) { result.import_failed = (result.import_failed || 0) + 1; }
  }

  const { rows } = await db.query(`
    SELECT q.id, q.message_id FROM comms_email_queue q
     WHERE q.mailbox = $1 AND q.message_id = ANY($2)
       AND NOT EXISTS (SELECT 1 FROM mail_sync_ops o WHERE o.email_id = q.id AND o.done_at IS NULL AND o.attempts < 5)`, [mailbox, universe.ids]);
  if (rows.length) {
    const ids = rows.map((r) => r.id), mids = rows.map((r) => r.message_id);
    const flag = (k) => { const s = new Set(member[k].ids); return mids.map((m) => s.has(m)); };
    const u = await db.query(`
      INSERT INTO mail_message_state (email_id, unread, starred, in_inbox, synced_at)
      SELECT * , now() FROM unnest($1::int[], $2::bool[], $3::bool[], $4::bool[])
      ON CONFLICT (email_id) DO UPDATE SET unread = EXCLUDED.unread, starred = EXCLUDED.starred,
        in_inbox = EXCLUDED.in_inbox AND NOT mail_message_state.binned, synced_at = now(),
        snoozed = mail_message_state.snoozed AND NOT EXCLUDED.in_inbox, updated_at = now()
      WHERE (mail_message_state.unread, mail_message_state.starred, mail_message_state.in_inbox)
            IS DISTINCT FROM (EXCLUDED.unread, EXCLUDED.starred, EXCLUDED.in_inbox)`, [ids, flag('UNREAD'), flag('STARRED'), flag('INBOX')]);
    result.updated = u.rowCount;
    // brought back to the inbox in Gmail while snoozed here: it is awake
    await db.query(`UPDATE comms_email_queue q SET snoozed_until = NULL FROM mail_message_state s WHERE s.email_id = q.id AND q.id = ANY($1::int[]) AND s.in_inbox AND q.snoozed_until IS NOT NULL`, [ids]);
    for (const l of gl) {
      const lid = byGmail.get(l.id) || (await db.query('SELECT id FROM mail_labels WHERE mailbox = $1 AND gmail_id = $2', [mailbox, l.id])).rows[0]?.id;
      if (!lid) continue;
      const s = new Set(member[l.id].ids);
      const inIt = rows.filter((r) => s.has(r.message_id)).map((r) => r.id);
      const notIn = rows.filter((r) => !s.has(r.message_id)).map((r) => r.id);
      if (inIt.length) await store.setLabel(db, inIt, lid, true);
      if (notIn.length) await store.setLabel(db, notIn, lid, false);
    }
  }
  return finish(db, mailbox, true, result);
}
async function finish(db, mailbox, ok, result) {
  await db.query(`INSERT INTO mail_sync_state (mailbox, last_pull_at, last_ok, last_result) VALUES ($1, now(), $2, $3)
    ON CONFLICT (mailbox) DO UPDATE SET last_pull_at = now(), last_ok = $2, last_result = $3`, [mailbox, ok, JSON.stringify(result)]);
  return result;
}

async function wake(db) {
  const { rows } = await db.query(`
    SELECT q.id, q.mailbox FROM comms_email_queue q JOIN mail_message_state s ON s.email_id = q.id
     WHERE s.snoozed AND (q.snoozed_until IS NULL OR q.snoozed_until <= now())`);
  for (const r of rows) {
    const l = await store.labelByName(db, r.mailbox, store.SNOOZE_LABEL);
    await db.query('UPDATE mail_message_state SET snoozed = false, in_inbox = true, unread = true, updated_at = now() WHERE email_id = $1', [r.id]);
    await db.query('UPDATE comms_email_queue SET snoozed_until = NULL WHERE id = $1', [r.id]);
    await store.setLabel(db, [r.id], l.id, false);
    await store.queueOp(db, [r.id], ['INBOX', 'UNREAD'], [`L:${l.id}`], null);
  }
  return rows.length;
}

let busy = false;
/** The five-minute beat: wake, tell Gmail, then copy back. */
async function beat(db) {
  if (busy) return { busy: true };
  busy = true;
  try {
    const out = { woken: await wake(db) };
    if (!await ready(db)) return out;
    out.flush = await flush(db);
    const defs = await require('../inbox-access').mailboxDefinitions(db);
    out.pull = [];
    for (const d of defs) {
      try { out.pull.push(await pull(db, d.address)); }
      catch (e) { out.pull.push(await finish(db, d.address, false, { error: String(e.message).slice(0, 200) })); }
    }
    return out;
  } finally { busy = false; }
}

module.exports = { flush, pull, wake, beat, ready, on };
