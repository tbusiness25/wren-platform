'use strict';

const { childEmails } = require('./child-emails');
// b593: the local-model call itself moved to src/lib/conversation-summary.js,
// shared with src/lib/parent-conversation.js — see summary()/ask() below.
const { summariseTimeline, answerFromTimeline } = require('./conversation-summary');

// Mirrors src/routes/messages.js's VISIBLE_SQL — a message a parent has not
// actually received yet (held, retracted, or still awaiting a manager's
// review) is not part of the conversation as far as a summary or an answer
// built from it is concerned.
const VISIBLE_MESSAGE_SQL = `(m.retracted_at IS NULL AND (m.held_until IS NULL OR m.held_until <= now())
  AND NOT (COALESCE(m.pending_review, false) AND COALESCE(m.review_decision, '') = 'pending'))`;

function basename(p) {
  if (!p) return null;
  const s = String(p).split(/[\\/]/).pop();
  return s || null;
}

/** This child's Wren messages, across every thread, visible ones only. */
async function childMessages(db, childId) {
  const { rows } = await db.query(`
    SELECT m.id, m.thread_id, m.sender_type, m.sender_id, m.body, m.created_at,
           m.attachment_path, m.attachment_mime,
           t.subject,
           s.first_name || ' ' || s.last_name AS staff_name
      FROM messages m
      JOIN message_threads t ON t.id = m.thread_id
      LEFT JOIN staff s ON s.id = m.sender_id AND m.sender_type = 'staff'
     WHERE t.child_id = $1 AND ${VISIBLE_MESSAGE_SQL}
     ORDER BY m.created_at ASC`, [childId]);
  return rows.map(r => ({
    type: 'message',
    id: r.id,
    thread_id: r.thread_id,   // b585 review: the panel opens/replies by thread
    ts: r.created_at,
    from: r.sender_type === 'staff' ? (r.staff_name || 'Nursery') : 'Parent',
    subject: r.subject || null,
    body: r.body || null,
    mailbox: null,
    attachments: r.attachment_path ? [basename(r.attachment_path)].filter(Boolean) : [],
  }));
}

/** This family's emails, allowed mailboxes only — reuses src/lib/child-emails.js
 * so the "which email belongs to this child" rule is never duplicated. */
async function childEmailItems(db, childId, allowedMailboxes) {
  const { emails } = await childEmails(db, childId, allowedMailboxes, { limit: 300 });
  return emails.map(e => {
    // b585: real names when the poller recorded them (comms_email_queue.
    // attachment_filenames, populated going forward by gmail-inbox-poller.js).
    // A historical row with only the has_attachments boolean falls back to a
    // generic label rather than showing nothing.
    const names = Array.isArray(e.attachment_filenames) ? e.attachment_filenames.filter(Boolean) : [];
    const attachments = names.length ? names : (e.has_attachments ? ['attachment'] : []);
    return {
      type: 'email',
      id: e.id,
      ts: e.at,
      from: e.direction === 'in' ? (e.from_email || 'Unknown') : 'Us',
      to: e.direction !== 'in' ? (e.to_email || null) : null,
      subject: e.subject || null,
      body: e.snippet || null,
      mailbox: e.mailbox || null,
      safeguarding: e.safeguarding === true,
      attachments,
    };
  });
}

/** The merged timeline for one child, oldest first. */
async function timeline(db, childId, allowedMailboxes) {
  const [messages, emails] = await Promise.all([
    childMessages(db, childId),
    childEmailItems(db, childId, allowedMailboxes),
  ]);
  const items = messages.concat(emails).filter(i => i.ts);
  items.sort((a, b) => new Date(a.ts) - new Date(b.ts));
  return items;
}

// b593 (2026-11-16) — same visible messages timeline() always used, PLUS the
// ones VISIBLE_MESSAGE_SQL deliberately hides from the AI (held, pending
// manager review, an ai_draft never sent) — those stay out of anything fed to
// the local model (timeline() above, unchanged, still does that), but a
// manager looking at the Messages tab or a parent's profile is explicitly
// meant to see them, with a badge: "Managers in Roost see staff replies,
// including held or pending-review ones, with a status badge."
function messageStatus(r) {
  if (r.retracted_at) return 'retracted';
  if (r.held_until && new Date(r.held_until) > new Date()) return 'held';
  if (r.pending_review && r.review_decision === 'pending') return 'pending_review';
  if (r.ai_draft) return 'ai_draft';
  return null;
}

/** Every message for this child, visible or not, with a status badge + the
 * EyLog badge (b593-import-eylog-messages.js sets eylog_ref). Human display
 * only — never pass this to summary()/ask(), which must keep using the
 * filtered timeline() above. */
async function childMessagesForDisplay(db, childId) {
  const { rows } = await db.query(`
    SELECT m.id, m.thread_id, m.sender_type, m.sender_id, m.body, m.created_at,
           m.attachment_path, m.attachment_mime, m.held_until, m.retracted_at,
           m.pending_review, m.review_decision, m.ai_draft, m.eylog_ref,
           t.subject,
           s.first_name || ' ' || s.last_name AS staff_name
      FROM messages m
      JOIN message_threads t ON t.id = m.thread_id
      LEFT JOIN staff s ON s.id = m.sender_id AND m.sender_type = 'staff'
     WHERE t.child_id = $1
     ORDER BY m.created_at ASC`, [childId]);
  return rows.map(r => ({
    type: 'message',
    id: r.id,
    thread_id: r.thread_id,
    ts: r.created_at,
    from: r.sender_type === 'staff' ? (r.staff_name || 'Nursery') : 'Parent',
    subject: r.subject || null,
    body: r.body || null,
    mailbox: null,
    attachments: r.attachment_path ? [basename(r.attachment_path)].filter(Boolean) : [],
    status: messageStatus(r),
    eylog: !!r.eylog_ref,
  }));
}

// b593 — vapi_calls matched to this child's family by phone number
// (normalize_phone_digits so formatting differences don't miss a match).
async function childCalls(db, childId) {
  const { rows } = await db.query(`
    WITH family_phones AS (
      SELECT DISTINCT ladn.normalize_phone_digits(p) AS digits FROM (
        SELECT unnest(ARRAY[c.parent_1_phone, c.parent_2_phone]) AS p FROM children c WHERE c.id = $1
        UNION ALL SELECT ct.primary_phone FROM contacts ct WHERE $1 = ANY(ct.child_ids)
        UNION ALL SELECT ct.secondary_phone FROM contacts ct WHERE $1 = ANY(ct.child_ids)
      ) x WHERE p IS NOT NULL AND btrim(p) != ''
    )
    SELECT vc.id, vc.started_at, vc.from_number, vc.summary, vc.urgency, vc.duration_seconds
      FROM vapi_calls vc
     WHERE ladn.normalize_phone_digits(vc.from_number) IN (SELECT digits FROM family_phones)
     ORDER BY vc.started_at ASC`, [childId]);
  return rows.map(r => ({
    type: 'call',
    id: r.id,
    ts: r.started_at,
    from: r.from_number || 'Unknown number',
    subject: null,
    body: r.summary || (r.urgency ? `${r.urgency} urgency call` : null),
    mailbox: null,
    attachments: [],
    duration_seconds: r.duration_seconds,
  }));
}

/** Human-facing timeline for one child: every message (badged), every
 * allowed email, every matched call. Oldest first. */
async function displayTimeline(db, childId, allowedMailboxes) {
  const [messages, emails, calls] = await Promise.all([
    childMessagesForDisplay(db, childId),
    childEmailItems(db, childId, allowedMailboxes),
    childCalls(db, childId),
  ]);
  const items = messages.concat(emails, calls).filter(i => i.ts);
  items.sort((a, b) => new Date(a.ts) - new Date(b.ts));
  return items;
}

/**
 * The cached local-model summary of one child's whole conversation. Regenerated
 * only when a newer item exists than the one the cache was built from — the
 * same "don't regenerate what hasn't changed" idea as inbox-hermes.js's
 * summarise(), keyed on the child instead of a window.
 *
 * @param {object} db
 * @param {number} childId
 * @param {object[]} items  the merged timeline (caller already built it once —
 *   never fetched twice for one request)
 * @param {object} [opts] { staffId, force }
 */
async function summary(db, childId, items, opts = {}) {
  const latestTs = items.length ? items[items.length - 1].ts : null;

  if (!opts.force) {
    try {
      const { rows } = await db.query(
        `SELECT * FROM child_conversation_summaries WHERE child_id = $1 AND mailbox_key = $2`, [childId, opts.mailboxKey || '']);
      const cached = rows[0];
      if (cached && !cached.unavailable
          && (!latestTs || (cached.last_item_ts && new Date(cached.last_item_ts) >= new Date(latestTs)))) {
        return Object.assign(cached, { cached: true });
      }
    } catch (_) {}
  }

  if (!items.length) {
    return { child_id: childId, summary: null, unavailable: 'No messages or emails yet.',
      cached: false, generated_at: new Date() };
  }

  // b593: the actual local-model call is now shared with parent-conversation.js
  // via src/lib/conversation-summary.js — same prompt shape, same sovereign-
  // model-only path. Only the cache table (child_conversation_summaries,
  // keyed on child_id) stays here.
  const { text, unavailable, model, host, durationMs } = await summariseTimeline(items, 'this family');

  try {
    const { rows } = await db.query(`
      INSERT INTO child_conversation_summaries
        (child_id, mailbox_key, summary, last_item_ts, model, host, duration_ms, unavailable, generated_at, generated_by)
      VALUES ($1,$9,$2,$3,$4,$5,$6,$7,now(),$8)
      ON CONFLICT (child_id, mailbox_key) DO UPDATE SET
        summary = EXCLUDED.summary, last_item_ts = EXCLUDED.last_item_ts, model = EXCLUDED.model,
        host = EXCLUDED.host, duration_ms = EXCLUDED.duration_ms, unavailable = EXCLUDED.unavailable,
        generated_at = now(), generated_by = EXCLUDED.generated_by
      RETURNING *`,
      [childId, text, latestTs, model, host, durationMs, unavailable, opts.staffId || null, opts.mailboxKey || '']);
    return Object.assign(rows[0], { cached: false });
  } catch (_) {
    return { child_id: childId, summary: text, unavailable, cached: false, generated_at: new Date() };
  }
}

/**
 * Answer a question from THIS child's timeline only. Nothing is stored here —
 * the brief is explicit that no question or answer text is kept; the route
 * writes one audit_log row (who asked, which child) and nothing else.
 *
 * @param {object} db
 * @param {number} childId
 * @param {object[]} items  the merged timeline
 * @param {string} question
 */
async function ask(db, childId, items, question) {
  if (!items.length) {
    return { answer: "There is nothing in this family's conversation yet.", cited_dates: [], found: false, unavailable: null };
  }
  // b593: shared with parent-conversation.js — see summary() above.
  return answerFromTimeline(items, question);
}

module.exports = {
  timeline, summary, ask, childMessages, childEmailItems, VISIBLE_MESSAGE_SQL,
  // b593 — human-facing display (badges, EyLog flag, calls) + the calls source
  // on its own, reused by src/lib/parent-conversation.js.
  displayTimeline, childCalls, childMessagesForDisplay, messageStatus,
};
