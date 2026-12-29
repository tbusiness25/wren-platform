'use strict';

const { childMessagesForDisplay, childEmailItems, childCalls } = require('./child-conversation');
const { summariseTimeline, answerFromTimeline } = require('./conversation-summary');

async function contactChildIds(db, contactId) {
  const { rows } = await db.query('SELECT child_ids FROM contacts WHERE id = $1', [contactId]);
  return rows.length ? (rows[0].child_ids || []) : [];
}

/** Every item for this contact's children, de-duplicated, oldest first. Human
 * display — includes held/pending-review messages with their status badge. */
async function timelineForContact(db, contactId, allowedMailboxes) {
  const childIds = await contactChildIds(db, contactId);
  if (!childIds.length) return [];

  const perChild = await Promise.all(childIds.map(async (childId) => {
    const [messages, emails, calls] = await Promise.all([
      childMessagesForDisplay(db, childId),
      childEmailItems(db, childId, allowedMailboxes),
      childCalls(db, childId),
    ]);
    return messages.concat(emails, calls);
  }));

  const seen = new Set();
  const items = [];
  for (const list of perChild) {
    for (const it of list) {
      const key = `${it.type}:${it.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(it);
    }
  }
  items.sort((a, b) => new Date(a.ts) - new Date(b.ts));
  return items.filter(i => i.ts);
}

/** The AI-safe subset of a display timeline — drops anything a parent has not
 * actually received yet (held, pending manager review, retracted, an
 * ai_draft never sent). Mirrors child-conversation.js's VISIBLE_MESSAGE_SQL,
 * applied in JS since displayTimeline's items already carry a `status`. */
function visibleOnly(items) {
  return items.filter(i => i.type !== 'message' || !i.status);
}

/**
 * The cached local-model summary of one parent's whole conversation.
 * Regenerated only when a newer item exists than the cache was built from.
 *
 * @param {object} db
 * @param {number} contactId
 * @param {object[]} items  the FULL display timeline (caller already built it)
 * @param {object} [opts] { staffId, force, mailboxKey }
 */
async function summary(db, contactId, items, opts = {}) {
  const aiItems = visibleOnly(items);
  const latestTs = aiItems.length ? aiItems[aiItems.length - 1].ts : null;

  if (!opts.force) {
    try {
      const { rows } = await db.query(
        `SELECT * FROM contact_conversation_summaries WHERE contact_id = $1 AND mailbox_key = $2`,
        [contactId, opts.mailboxKey || '']);
      const cached = rows[0];
      if (cached && !cached.unavailable
          && (!latestTs || (cached.last_item_ts && new Date(cached.last_item_ts) >= new Date(latestTs)))) {
        return Object.assign(cached, { cached: true });
      }
    } catch (_) {}
  }

  const { text, unavailable, model, host, durationMs } = await summariseTimeline(aiItems, 'this parent');

  try {
    const { rows } = await db.query(`
      INSERT INTO contact_conversation_summaries
        (contact_id, mailbox_key, summary, last_item_ts, model, host, duration_ms, unavailable, generated_at, generated_by)
      VALUES ($1,$9,$2,$3,$4,$5,$6,$7,now(),$8)
      ON CONFLICT (contact_id, mailbox_key) DO UPDATE SET
        summary = EXCLUDED.summary, last_item_ts = EXCLUDED.last_item_ts, model = EXCLUDED.model,
        host = EXCLUDED.host, duration_ms = EXCLUDED.duration_ms, unavailable = EXCLUDED.unavailable,
        generated_at = now(), generated_by = EXCLUDED.generated_by
      RETURNING *`,
      [contactId, text, latestTs, model, host, durationMs, unavailable, opts.staffId || null, opts.mailboxKey || '']);
    return Object.assign(rows[0], { cached: false });
  } catch (_) {
    return { contact_id: contactId, summary: text, unavailable, cached: false, generated_at: new Date() };
  }
}

/** Answer a question from THIS parent's timeline only. Nothing is stored
 * here — the route writes one audit_log row and nothing else. */
async function ask(db, contactId, items, question) {
  return answerFromTimeline(visibleOnly(items), question);
}

module.exports = { timelineForContact, summary, ask, visibleOnly };
