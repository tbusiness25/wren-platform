'use strict';
/**
 * b717 — one small adapter per place something waits before it goes out. NOT COPIES: the item stays in
 * its own table, and approving calls that source's own approve / publish / send path.
 *
 * An adapter:
 *   kind, label
 *   outward     true = approving makes something leave the nursery or reach a person. Off production these are
 *               never called (core stubs them).
 *   list(db)    -> { items: [Item], safeguarding: n }
 *   state(db, ref) -> 'waiting' | 'sent' | 'gone'     (asked when an item has left the list)
 *   preview(db, ref, ctx) -> { facts: [[k, v]], frames: [{ label, html, frame }], links: [{ label, href }], file }
 *   fields(db, ref)  -> [{ key, label, value, multiline }] | { note: why it cannot be edited here }
 *   edit(db, ref, patch, ctx)
 *   precheck(db, ref)    refuses what must never go (an unfilled [CHECK]), before any time is set or anything is stubbed
 *   approve(db, ref, ctx) -> { sent?: bool, later?: text, result? }
 *   reject(db, ref, reason, ctx)      only where the source has its own way of saying no
 *
 * Item: { ref, title (shown on the page), task_title (ids only, never a name), audience, recipients, made_by,
 *         made_at, goes_out_at, needs, owner_only, mailbox, fingerprint, task_id, own_schedule, can_schedule,
 *         approved_at_source }
 *
 * ctx: { user, run(routerModule, method, path, opts), confirm }
 */
const fs = require('fs');
const path = require('path');
const U = require('./util');
const { SAFEGUARD_RE } = require('../safeguarding-keywords');
const { renderUpdate, renderUpdateEmail } = require('../wren-update-render');

const { esc, sha, clip, bad, page } = U;
const ROUTES = (n) => path.join(__dirname, '..', '..', 'routes', n);
const ok = (r, what) => {
  if (!r || r.status >= 400) {
    const b = (r && r.body) || {};
    const msg = typeof b === 'string' ? b : (b.message || b.error || `${what} failed`);
    throw bad((r && r.status) || 500, [msg].concat(b.blockers || b.problems || []).join(' '), b);
  }
  return r.body;
};
const missing = (e) => e && (e.code === '42P01' || e.code === '42703');
const SAFE = (...parts) => SAFEGUARD_RE.test(parts.filter(Boolean).join('\n'));

// ═══ What's new: the parents app's own page, so the preview is what a family will see ═══════════════
const PARENT_PAGE = path.join(__dirname, '..', '..', '..', 'editions', 'parents', 'welcome', 'whats-new.html');
let parentCss = null;
function parentsStyle() {
  if (parentCss === null) {
    try { parentCss = (/<style>([\s\S]*?)<\/style>/.exec(fs.readFileSync(PARENT_PAGE, 'utf8')) || [])[1] || ''; } catch (_) { parentCss = ''; }
  }
  return parentCss;
}
function parentsFrame(u) {
  const day = new Date(u.release_date || u.published_at || Date.now()).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  return page(`<div class="page-hero"><h1>What's new in the app</h1></div><div class="container"><details class="wn-card" open><summary><span class="wn-date">${esc(day)}</span>`
    + `<span class="wn-title">${esc(u.title)}</span>${u.summary ? `<span class="wn-sum">${esc(u.summary)}</span>` : ''}</summary><div class="wn-body">${renderUpdate(u.body)}</div></details></div>`,
    parentsStyle() + ' body{padding:0} .container{padding-top:14px;padding-bottom:20px} .page-hero{padding:20px 16px 16px} .page-hero h1{font-size:1.4rem;margin:0}');
}
const audienceOfUpdate = (r) => {
  const a = r.audiences || [];
  if (a.includes('parents') || ['parents', 'all'].includes(r.audience)) return 'families';
  if (a.includes('staff') || r.audience === 'staff') return 'staff';
  return 'internal';
};
const recipientsOfUpdate = (db, r) => U.countOf(db, { families: 'families', staff: 'staff', internal: 'managers' }[audienceOfUpdate(r)]);
const updateFrame = (r) => (audienceOfUpdate(r) === 'families'
  ? { label: 'As families see it in the app', frame: parentsFrame(r) }
  : { label: audienceOfUpdate(r) === 'staff' ? 'As staff see it' : 'As managers see it', html: `<h3>${esc(r.title)}</h3>${r.summary ? `<p><em>${esc(r.summary)}</em></p>` : ''}${renderUpdate(r.body)}` });
const updateHash = (rows) => sha(rows.map((r) => [r.seed_key || r.id, r.title, r.summary, r.body, r.audiences]));

// HELD = written but never shown: archived from birth, never read, never popped up. A release somebody
// published and later took down is not held.
const HELD_SQL = `SELECT u.* FROM wren_updates u
   WHERE u.archived_at IS NOT NULL AND u.published_at IS NOT NULL AND u.archived_at <= u.published_at + interval '5 minutes'
     AND u.published_at > now() - interval '45 days'
     AND NOT EXISTS (SELECT 1 FROM wren_update_reads r WHERE r.update_id = u.id)
     AND NOT EXISTS (SELECT 1 FROM wren_update_popups_seen s WHERE s.update_id = u.id)`;

async function packsConfig(db) {
  try { const v = JSON.parse(await U.setting(db, 'review_whatsnew_packs', '[]')); return Array.isArray(v) ? v.filter((p) => p && /^[\w-]+$/.test(p.key || '')) : []; } catch (_) { return []; }
}
const inPack = (packs, r) => packs.some((p) => String(r.seed_key || '').startsWith(p.key + '-'));

const update = {
  kind: 'update', label: "What's new", outward: false,
  async list(db) {
    const packs = await packsConfig(db);
    const { rows } = await db.query(HELD_SQL + ' ORDER BY u.published_at');
    const items = [];
    for (const r of rows.filter((x) => !inPack(packs, x))) {
      const audience = audienceOfUpdate(r);
      items.push({ ref: String(r.id), title: `What's new: ${r.title}`, task_title: `What's new #${r.id} (${audience})`, audience,
        recipients: await recipientsOfUpdate(db, r), made_by: r.created_by ? 'Written in Roost' : 'Claude', made_at: r.published_at,
        goes_out_at: null, needs: 'toby', fingerprint: updateHash([r]), can_schedule: true });
    }
    return { items };
  },
  async row(db, ref) { const { rows } = await db.query('SELECT * FROM wren_updates WHERE id = $1', [parseInt(ref, 10) || 0]); return rows[0]; },
  async state(db, ref) { const r = await this.row(db, ref); return !r ? 'gone' : r.archived_at ? 'gone' : 'sent'; },
  async preview(db, ref) {
    const r = await this.row(db, ref); if (!r) throw bad(404, 'That update is no longer there.');
    return { facts: [['Shows', 'In the app, on What’s new' + (r.popup ? ', and as a pop-up' : '')]], frames: [updateFrame(r)], links: [{ label: 'What’s new in Roost', href: '/wren-updates.html' }] };
  },
  async fields(db, ref) {
    const r = await this.row(db, ref);
    return [{ key: 'title', label: 'Title', value: r.title }, { key: 'summary', label: 'One-line summary', value: r.summary || '' }, { key: 'body', label: 'Words', value: r.body, multiline: true }];
  },
  async edit(db, ref, p) {
    const r = await this.row(db, ref);
    const title = String(p.title != null ? p.title : r.title).trim().slice(0, 200);
    const body = String(p.body != null ? p.body : r.body).trim().slice(0, 30000);
    if (!title || !body) throw bad(400, 'An update needs a title and some words.');
    await db.query(`UPDATE wren_updates SET title = $2, summary = NULLIF($3, ''), body = $4, updated_at = now() WHERE id = $1`,
      [r.id, title, String(p.summary != null ? p.summary : r.summary || '').trim().slice(0, 400), body]);
  },
  async approve(db, ref) {
    const { rowCount } = await db.query('UPDATE wren_updates SET archived_at = NULL, published_at = now(), updated_at = now() WHERE id = $1 AND archived_at IS NOT NULL', [parseInt(ref, 10)]);
    if (!rowCount) throw bad(409, 'That update is no longer held.');
    return { sent: true, result: { published: true } };
  },
};

// ═══ a What's new release whose own publisher waits on one task (December: task 1679, Monday cron) ═══
async function packRows(db, key) {
  const { rows } = await db.query(
    `SELECT * FROM wren_updates WHERE seed_key LIKE $1 ORDER BY CASE WHEN 'parents' = ANY(audiences) THEN 0 WHEN 'staff' = ANY(audiences) THEN 1 ELSE 2 END, id`,
    [key.replace(/[_%]/g, '\\$&') + '-%']);
  return rows;
}
/** The pack's approval task, only when that id really is it (ids differ between databases); else the queue's own. */
async function packTask(db, p) {
  if (p.task_id) {
    const { rows } = await db.query('SELECT id, title, description, status FROM tasks WHERE id = $1', [p.task_id]);
    if (rows[0] && /what.?s\s+new/i.test(rows[0].title + ' ' + (rows[0].description || ''))) return rows[0];
  }
  const { rows } = await db.query(`SELECT id, title, description, status FROM tasks WHERE source = 'review' AND source_ref = $1`, [`whatsnew_pack:${p.key}`]);
  return rows[0] || null;
}
const whatsnew_pack = {
  kind: 'whatsnew_pack', label: "What's new (release)", outward: false,
  async list(db) {
    const items = [];
    for (const p of await packsConfig(db)) {
      const rows = await packRows(db, p.key);
      if (!rows.length || rows.every((r) => !r.archived_at)) continue;      // all published (or not written yet)
      const t = await packTask(db, p);
      const audience = rows.some((r) => audienceOfUpdate(r) === 'families') ? 'families' : 'staff';
      const at = await U.nextWeekdaySlot(db, p.publish_from, p.publish_time || '07:30');
      items.push({ ref: p.key, title: p.title || p.key, task_title: p.title || p.key, audience,
        recipients: (await U.countOf(db, 'staff') || 0) + (audience === 'families' ? await U.countOf(db, 'families') || 0 : 0),
        made_by: 'Claude', made_at: rows[0].published_at, goes_out_at: at, needs: p.needs || 'toby',
        fingerprint: updateHash(rows), task_id: t ? t.id : null, own_schedule: true,
        approved_at_source: !!(t && t.status === 'done') });
    }
    return { items };
  },
  async state(db, ref) { const rows = await packRows(db, ref); return rows.length && rows.every((r) => !r.archived_at) ? 'sent' : 'gone'; },
  async preview(db, ref) {
    const rows = await packRows(db, ref); if (!rows.length) throw bad(404, 'Those updates are no longer there.');
    const p = (await packsConfig(db)).find((x) => x.key === ref) || {};
    return { facts: [['Goes out', `The publisher runs weekdays at ${p.publish_time || '07:30'} and waits for this approval`], ['Parts', String(rows.length)]],
      frames: rows.map((r) => Object.assign(updateFrame(r), r.archived_at ? {} : { label: updateFrame(r).label + ' (already showing)' })), links: [{ label: 'What’s new in Roost', href: '/wren-updates.html' }] };
  },
  async fields(db, ref) {
    const p = (await packsConfig(db)).find((x) => x.key === ref) || {};
    return { note: `The ${p.publish_time || '07:30'} publisher writes these words from files${p.files ? ' in ' + p.files : ''}, so an edit here would be overwritten. Use “Send back with a note” and Claude changes the files.` };
  },
  async approve(db, ref, ctx) {
    const p = (await packsConfig(db)).find((x) => x.key === ref);
    const t = p && await packTask(db, p);
    // The publisher reads this task: ticking it IS the approval. Core ticks it (it is this item's task).
    return { later: t ? 'The publisher puts it up at the next weekday run.' : 'Approved. There is no publisher task on this system, so nothing publishes it here.', result: { task_id: t ? t.id : null }, by: ctx.user.id };
  },
};

// ═══ email replies waiting in the Inbox ═════════════════════════════════════════════════════════════
const EMAIL_SQL = `
  SELECT q.id, q.direction, q.from_email, q.from_name, q.to_email, q.subject, q.body_text, q.draft_text, q.received_at, q.mailbox, q.section, q.section_source, q.status, q.sent_at, q.action_state,
         card.case_kind, cp.draft_reply AS pack_draft, cp.built_at AS pack_at,
         (SELECT c.id FROM children c WHERE lower(trim(COALESCE(NULLIF(q.to_email, ''), q.from_email))) IN (lower(trim(c.parent_1_email)), lower(trim(c.parent_2_email))) ORDER BY c.is_active DESC, c.id LIMIT 1) AS child_id,
         EXISTS (SELECT 1 FROM staff s WHERE lower(trim(s.email)) = lower(trim(COALESCE(NULLIF(q.to_email, ''), q.from_email)))) AS is_staff
    FROM comms_email_queue q
    LEFT JOIN LATERAL (SELECT case_kind FROM inbox_intel_cards i WHERE i.email_id = q.id ORDER BY (i.case_kind ILIKE '%safeguard%') DESC LIMIT 1) card ON true
    LEFT JOIN LATERAL (SELECT draft_reply, built_at FROM context_packs p WHERE p.source_kind = 'email' AND p.source_id = q.id AND COALESCE(p.draft_reply, '') <> '' AND p.used_at IS NULL
                        AND p.built_at > now() - interval '14 days' ORDER BY p.built_at DESC LIMIT 1) cp ON true`;
const recipientOf = (r) => ((r.direction === 'out' ? r.to_email : r.from_email) || r.to_email || r.from_email || '').trim();
const draftOf = (r) => (String(r.draft_text || '').trim() ? r.draft_text : r.pack_draft) || '';
const emailAudience = (r) => {
  if (r.child_id || r.section === 'parents') return 'families';
  if (r.is_staff) return 'staff';
  return /\.gov\.uk$/i.test(recipientOf(r).split('@')[1] || '') ? 'council' : 'supplier';
};
const emailSafe = (r) => /safeguard/i.test(String(r.section || '') + ' ' + String(r.case_kind || '')) || SAFE(r.subject, r.body_text, draftOf(r));
const replySubject = (r) => { const s = r.subject || 'Your Nursery'; return r.direction !== 'out' && !/^re:/i.test(s) ? 'Re: ' + s : s; };
const email = {
  kind: 'email', label: 'Email reply', outward: true,
  async list(db) {
    const { rows } = await db.query(EMAIL_SQL + `
      WHERE q.sent_at IS NULL AND q.status = 'pending' AND q.received_at > now() - interval '120 days'
        AND COALESCE(q.action_state, '') <> 'done'      -- 14 Dec: replied or archived in Gmail (the poller marks it done), so the draft is stale
        AND (COALESCE(q.draft_text, '') <> '' OR cp.draft_reply IS NOT NULL)
      ORDER BY q.received_at LIMIT 200`);
    let safeguarding = 0;
    const items = [];
    for (const r of rows) {
      if (emailSafe(r)) { safeguarding++; continue; }
      const audience = emailAudience(r);
      const fromTriage = r.section_source === 'invoice-triage';
      const packOnly = !String(r.draft_text || '').trim();
      items.push({ ref: String(r.id), title: `Reply: ${clip(r.subject || '(no subject)', 90)}`,
        task_title: `email reply, email #${r.id}${r.child_id ? ` (child ${r.child_id})` : ''}`, audience, recipients: 1,
        made_by: fromTriage ? 'Claude (invoice replies)' : packOnly ? 'Wren (local model)' : 'Draft in the Inbox', made_at: packOnly ? r.pack_at : r.received_at,
        goes_out_at: null, needs: audience === 'families' ? 'toby' : 'either', mailbox: r.mailbox, fingerprint: sha([recipientOf(r), r.subject, draftOf(r)]), can_schedule: true });
    }
    return { items, safeguarding };
  },
  async row(db, ref) { const { rows } = await db.query(EMAIL_SQL + ' WHERE q.id = $1', [parseInt(ref, 10) || 0]); return rows[0]; },
  async state(db, ref) { const r = await this.row(db, ref); return r && (r.sent_at || r.status === 'sent') ? 'sent' : r && r.status === 'pending' && r.action_state !== 'done' && draftOf(r) ? 'waiting' : 'gone'; },
  async preview(db, ref) {
    const r = await this.row(db, ref); if (!r) throw bad(404, 'That email is no longer there.');
    const html = `<div style="font-family:system-ui,Arial,sans-serif;line-height:1.6">${String(draftOf(r)).split('\n').map(esc).join('<br>')}</div>`;   // the same wrapper send-draft uses
    const check = (draftOf(r).match(/\[CHECK[^\]]*\]/gi) || []).length;
    return {
      facts: [['To', recipientOf(r)], ['Subject', replySubject(r)], ['From mailbox', r.mailbox || 'the shared inbox']].concat(check ? [['Needs filling in', `${check} [CHECK] note${check === 1 ? '' : 's'}`]] : []),
      frames: [{ label: 'The email as it will be sent', frame: page(html) }].concat(r.direction !== 'out' && r.body_text ? [{ label: 'What they wrote', frame: page(`<div style="white-space:pre-wrap">${esc(String(r.body_text).slice(0, 8000))}</div>`) }] : []),
      links: [{ label: 'Open the Inbox', href: '/roost/inbox.html' }],
    };
  },
  async fields(db, ref) { const r = await this.row(db, ref); return [{ key: 'body', label: 'The reply', value: draftOf(r), multiline: true }]; },
  async edit(db, ref, p, ctx) {
    const body = String(p.body || '').trim();
    if (!body) throw bad(400, 'The reply is empty.');
    ok(await ctx.run(ROUTES('comms'), 'post', '/emails/:id/edit-draft', { params: { id: String(ref) }, body: { draft_text: body } }), 'Saving the draft');
  },
  async precheck(db, ref) {
    const r = await this.row(db, ref); if (!r) throw bad(404, 'That email is no longer there.');
    if (/\[CHECK/i.test(draftOf(r))) throw bad(422, 'This reply still has a [CHECK] note in it. Fill it in or take it out first.');
    if (!recipientOf(r)) throw bad(422, 'This email has no address to go to.');
  },
  async approve(db, ref, ctx) {
    const r = await this.row(db, ref); if (!r) throw bad(404, 'That email is no longer there.');
    ok(await ctx.run(ROUTES('comms'), 'post', '/emails/:id/send-draft', { params: { id: String(ref) }, body: { draft_text: draftOf(r) } }), 'Sending');
    return { sent: true };
  },
};

// ═══ messages to a family that a manager has to OK ══════════════════════════════════════════════════
const MSG_SQL = `
  SELECT m.id, m.body, m.created_at, m.sender_id, m.ai_draft, m.pending_review, m.review_decision, m.draft_kind, m.retracted_at, m.attachment_path,
         t.id AS thread_id, t.child_id, t.subject, t.recipient_type, s.first_name AS sender_name
    FROM messages m JOIN message_threads t ON t.id = m.thread_id LEFT JOIN staff s ON s.id = m.sender_id`;
const msgWaits = (r) => r && !r.retracted_at && r.pending_review === true && (r.review_decision || 'pending') === 'pending'
  || !!(r && !r.retracted_at && r.ai_draft && r.draft_kind === 'approval');
const message = {
  kind: 'message', label: 'Message', outward: true,
  async list(db) {
    const { rows } = await db.query(MSG_SQL + `
      WHERE m.retracted_at IS NULL AND m.sender_type = 'staff' AND m.created_at > now() - interval '120 days'
        AND ((m.pending_review = true AND COALESCE(m.review_decision, 'pending') = 'pending') OR (m.ai_draft = true AND m.draft_kind = 'approval'))
      ORDER BY m.created_at LIMIT 200`);
    let safeguarding = 0;
    const items = [];
    for (const r of rows) {
      if (SAFE(r.subject, r.body)) { safeguarding++; continue; }
      const audience = r.recipient_type === 'staff_group' || !r.child_id ? 'staff' : 'families';
      items.push({ ref: String(r.id), title: `Message${r.child_id ? ` about child ${r.child_id}` : ''}: ${clip(r.subject || '', 70)}`,
        task_title: `message #${r.id}${r.child_id ? ` (child ${r.child_id})` : ''}`, audience, recipients: audience === 'families' ? 1 : null,
        made_by: r.draft_kind === 'approval' ? (r.sender_name || 'A member of staff') : r.ai_draft ? 'Claude (draft)' : (r.sender_name || 'A member of staff'),
        made_at: r.created_at, goes_out_at: null, needs: audience === 'families' ? 'toby' : 'either', fingerprint: sha([r.thread_id, r.body, r.attachment_path]), can_schedule: true });
    }
    return { items, safeguarding };
  },
  async row(db, ref) { const { rows } = await db.query(MSG_SQL + ' WHERE m.id = $1', [parseInt(ref, 10) || 0]); return rows[0]; },
  async state(db, ref) { const r = await this.row(db, ref); return !r || r.retracted_at ? 'gone' : msgWaits(r) ? 'waiting' : r.review_decision === 'rejected' ? 'gone' : 'sent'; },
  async preview(db, ref) {
    const r = await this.row(db, ref); if (!r) throw bad(404, 'That message is no longer there.');
    const bubble = `<div style="background:#f5f0e8;border:1px solid #e8e0d0;border-radius:14px;padding:12px 14px;max-width:520px;white-space:pre-wrap">${esc(r.body)}</div>`;
    return { facts: [['Thread', r.subject || '(no subject)'], ['About', r.child_id ? `child ${r.child_id}` : 'staff'], ['Attachment', r.attachment_path ? 'Yes (open the thread to see it)' : 'None']],
      frames: [{ label: 'The message as it will arrive', frame: page(bubble) }], links: [{ label: 'Open the conversation', href: `/messages.html?thread=${r.thread_id}` }] };
  },
  async fields(db, ref) {
    const r = await this.row(db, ref);
    return r.ai_draft ? [{ key: 'body', label: 'The message', value: r.body, multiline: true }] : { note: 'This message was written with a photo and is waiting for a yes or no. Send it back if the words need changing.' };
  },
  async edit(db, ref, p, ctx) {
    ok(await ctx.run(ROUTES('messages'), 'put', '/draft/:id', { params: { id: String(ref) }, body: { body: String(p.body || '') } }), 'Saving the draft');
  },
  async precheck(db, ref) {
    const r = await this.row(db, ref);
    if (r && /\[CHECK/i.test(r.body)) throw bad(422, 'This message still has a [CHECK] note in it. Fill it in or take it out first.');
  },
  async approve(db, ref, ctx) {
    const r = await this.row(db, ref); if (!msgWaits(r)) throw bad(409, 'That message is no longer waiting.');
    if (r.ai_draft) ok(await ctx.run(ROUTES('messages'), 'post', '/draft/:id/confirm-send', { params: { id: String(ref) }, body: {} }), 'Sending');
    else ok(await ctx.run(ROUTES('messages'), 'post', '/message/:msgId/review', { params: { msgId: String(ref) }, body: { decision: 'approved' } }), 'Approving');
    return { sent: true };
  },
  async reject(db, ref, reason, ctx) {
    const r = await this.row(db, ref); if (!msgWaits(r)) return;
    if (r.ai_draft) ok(await ctx.run(ROUTES('messages'), 'delete', '/draft/:id', { params: { id: String(ref) } }), 'Removing the draft');
    else ok(await ctx.run(ROUTES('messages'), 'post', '/message/:msgId/review', { params: { msgId: String(ref) }, body: { decision: 'rejected', reason } }), 'Refusing');
  },
};

// ═══ newsletters and "Tell the staff" in draft ══════════════════════════════════════════════════════
const words = (s) => String(s.final_content || s.ai_draft || s.raw_notes || '');
async function sectionsOf(db, id) { return (await db.query('SELECT * FROM newsletter_sections WHERE newsletter_id = $1 ORDER BY section_order, id', [id])).rows; }
const newsletterHash = (n, secs) => sha([n.title, n.subject, n.manager_intro, secs.map((s) => [s.title, words(s)])]);
const newsletter = {
  kind: 'newsletter', label: 'Newsletter', outward: true,
  async list(db) {
    const { rows } = await db.query(`
      SELECT n.* FROM newsletters n
       WHERE n.status = 'draft' AND COALESCE(n.updated_at, n.created_at) > now() - interval '21 days'
         AND EXISTS (SELECT 1 FROM newsletter_sections s WHERE s.newsletter_id = n.id AND COALESCE(NULLIF(s.final_content, ''), NULLIF(s.ai_draft, ''), NULLIF(s.raw_notes, '')) IS NOT NULL)
       ORDER BY n.created_at`);
    let packed = new Set();
    try {
      packed = new Set((await db.query(`SELECT summary_json->>'newsletter_id' AS id FROM signoff_packs WHERE kind = 'newsletter' AND status IN ('preparing','ready','approved','held','sending')`)).rows.map((r) => String(r.id)));
    } catch (e) { if (!missing(e)) throw e; }
    const items = [];
    for (const n of rows.filter((x) => !packed.has(String(x.id)))) {
      const staff = n.audience === 'staff';
      items.push({ ref: String(n.id), title: `${staff ? 'Staff update' : 'Newsletter'}: ${clip(n.title || n.subject || 'untitled', 90)}`, task_title: `${staff ? 'staff update' : 'newsletter'} #${n.id}`,
        audience: staff ? 'staff' : 'families', recipients: await U.countOf(db, staff ? 'staff' : 'families'), made_by: n.auto_generated ? 'Wren' : 'Written in Roost',
        made_at: n.created_at, goes_out_at: null, needs: staff ? 'either' : 'toby', fingerprint: newsletterHash(n, await sectionsOf(db, n.id)), can_schedule: true });
    }
    return { items };
  },
  async row(db, ref) { const { rows } = await db.query('SELECT * FROM newsletters WHERE id = $1', [parseInt(ref, 10) || 0]); return rows[0]; },
  async state(db, ref) { const n = await this.row(db, ref); return !n ? 'gone' : n.status === 'sent' ? 'sent' : n.status === 'draft' ? 'waiting' : 'gone'; },
  async preview(db, ref, ctx) {
    const n = await this.row(db, ref); if (!n) throw bad(404, 'That newsletter is no longer there.');
    const staff = n.audience === 'staff';
    const html = ok(staff
      ? await ctx.run(ROUTES('staff-notices'), 'get', '/newsletters/:id/preview', { params: { id: String(ref) } })
      : await ctx.run(ROUTES('newsletter'), 'get', '/:id/preview', { params: { id: String(ref) } }), 'Drawing the preview');
    return { facts: [['Subject', n.subject || n.title || ''], ['Goes to', staff ? 'The staff noticeboard (and email, if staff email is on)' : 'All current families, by email']],
      frames: [{ label: 'As it will be sent', frame: String(html) }], links: [{ label: staff ? 'Tell the staff' : 'Open the newsletter', href: '/roost/send.html' }] };
  },
  async fields() { return { note: 'Change a newsletter in its builder (link above), then read it here again.' }; },
  async approve(db, ref, ctx) {
    const n = await this.row(db, ref); if (!n || n.status !== 'draft') throw bad(409, 'That newsletter is no longer a draft.');
    if (n.audience === 'staff') ok(await ctx.run(ROUTES('staff-notices'), 'post', '/newsletters/:id/send', { params: { id: String(ref) }, body: {} }), 'Sending');
    else {
      const check = ok(await ctx.run(ROUTES('newsletter-simple'), 'get', '/simple/:id/send-check', { params: { id: String(ref) } }), 'Checking');
      if (check && check.problems && check.problems.length) throw bad(422, check.problems.join(' '));
      ok(await ctx.run(ROUTES('newsletter'), 'post', '/:id/send-audience', { params: { id: String(ref) }, body: { segments: ['all_parents'] } }), 'Sending');
    }
    return { sent: true };
  },
};

// ═══ the sign-off packs (invoices, newsletter, payroll, funding headcount): their own tick and date ═══
const PACK_AUDIENCE = { invoices: 'families', reissue: 'families', newsletter: 'families', payroll: 'supplier', payroll_file: 'supplier', funding_headcount: 'council' };
const signoff = {
  kind: 'signoff', label: 'Sign-off pack', outward: false,
  async list(db) {
    const S = require('../signoff');
    const { rows } = await db.query(`SELECT * FROM signoff_packs WHERE status IN ('ready','held') ORDER BY created_at`);
    return { items: rows.map((p) => ({ ref: String(p.id), title: p.title, task_title: p.title, audience: PACK_AUDIENCE[p.kind] || 'internal', recipients: null,
      made_by: 'Wren (sign-off autopilot)', made_at: p.created_at, goes_out_at: p.send_at || (p.send_on ? new Date(`${S.ymdOfDate(p.send_on)}T09:00:00`) : null), needs: 'toby', owner_only: true,
      fingerprint: sha([p.fingerprint, p.status]), task_id: p.task_id, own_schedule: true })) };
  },
  async state(db, ref) {
    const { rows } = await db.query('SELECT status FROM signoff_packs WHERE id = $1', [parseInt(ref, 10) || 0]);
    const s = rows[0] && rows[0].status;
    return s === 'done' ? 'sent' : ['approved', 'sending'].includes(s) ? 'approved' : ['ready', 'held'].includes(s) ? 'waiting' : 'gone';
  },
  async preview(db, ref) {
    const S = require('../signoff');
    const p = await S.loadPack(db, parseInt(ref, 10) || 0); if (!p) throw bad(404, 'That pack is no longer there.');
    let headline = ''; try { headline = S.KINDS[p.kind]().headline(p); } catch (_) {}
    const checks = (p.checks_json || []).map((c) => `<li>${c.result === 'fail' ? (c.blocking ? '⛔' : '⚠️') : '✓'} ${esc(c.label)}</li>`).join('');
    return { facts: [['Send day', p.send_on ? S.niceDate(S.ymdOfDate(p.send_on)) : 'not set'], ['State', p.status === 'held' ? 'Held: changed after the tick' : 'Waiting for your tick']],
      frames: [{ label: 'What is in it', html: `<p>${esc(headline)}</p>${checks ? `<ul>${checks}</ul>` : ''}<p>Open the pack to read every line before you tick it.</p>` }],
      links: [{ label: 'Open the whole pack', href: `/signoff-packs.html#pack-${p.id}` }] };
  },
  async fields() { return { note: 'The pack is built from the records. Change those, and it rebuilds.' }; },
  async approve(db, ref, ctx) {
    const S = require('../signoff');
    const p = await S.approvePack(db, parseInt(ref, 10), ctx.user.id, {});
    return { later: `Ticked. The pack goes on its own date${p.send_at ? ' (' + U.niceWhen(p.send_at) + ')' : ''}, if its own automatic sending is on.`, result: { send_at: p.send_at } };
  },
};

// ═══ the fundraising appeal waiting for approval ════════════════════════════════════════════════════
const appeal = {
  kind: 'appeal', label: 'Fundraising appeal', outward: false,
  async list(db) {
    const { rows } = await db.query(`SELECT * FROM fundraising_appeals WHERE status = 'draft' AND COALESCE(why, '') <> '' ORDER BY created_at`);
    const items = [];
    for (const a of rows) {
      const start = a.starts_on ? await U.londonInstant(db, require('../fundraising').ymd(a.starts_on), '07:30') : null;
      items.push({ ref: String(a.id), title: `Appeal: ${clip(a.title, 90)}`, task_title: `fundraising appeal #${a.id}`, audience: 'families', recipients: await U.countOf(db, 'families'),
        made_by: 'Written in Roost', made_at: a.created_at, goes_out_at: start && new Date(start) > new Date() ? start : null, needs: 'toby', owner_only: false,
        fingerprint: sha([a.title, a.partner, a.why, String(a.starts_on), String(a.ends_on), a.dropoff_place, a.dropoff_times, a.item_rules, a.giving_url, a.match_wording]), can_schedule: true });
    }
    return { items };
  },
  async row(db, ref) { return (await db.query('SELECT * FROM fundraising_appeals WHERE id = $1', [parseInt(ref, 10) || 0])).rows[0]; },
  async state(db, ref) { const a = await this.row(db, ref); return !a ? 'gone' : a.status === 'live' ? 'sent' : a.status === 'draft' && a.why ? 'waiting' : 'gone'; },
  async preview(db, ref) {
    const a = await this.row(db, ref); if (!a) throw bad(404, 'That appeal is no longer there.');
    const F = require('../fundraising');
    const needs = (await db.query('SELECT count(*)::int AS n FROM fundraising_needs WHERE appeal_id = $1 AND archived_at IS NULL', [a.id])).rows[0].n;
    const blockers = F.publishBlockers(Object.assign({}, a, { why_approved_at: new Date() }), needs);
    const p = (t) => (t ? `<p style="white-space:pre-wrap">${esc(t)}</p>` : '');
    return { facts: [['Runs', `${F.ymd(a.starts_on) || '?'} to ${F.ymd(a.ends_on) || '?'}`], ['Things needed', String(needs)], ['Opens', 'In the parents app only. Nothing is emailed.']]
      .concat(blockers.length ? [['Not ready yet', blockers.join(' ')]] : []),
      frames: [{ label: 'The words families will read', frame: page(`<h2>${esc(a.title)}</h2>${a.partner ? `<p><em>With ${esc(a.partner)}</em></p>` : ''}${p(a.why)}`
        + `${a.dropoff_place ? `<h3>Where to drop things off</h3>${p(a.dropoff_place)}${p(a.dropoff_times)}` : ''}${a.item_rules ? `<h3>What we can take</h3>${p(a.item_rules)}` : ''}${a.match_on ? `<h3>We match it</h3>${p(a.match_wording)}` : ''}`) }],
      links: [{ label: 'Open the appeal', href: '/roost/send.html' }] };
  },
  async fields(db, ref) { const a = await this.row(db, ref); return [{ key: 'body', label: 'The “why”', value: a.why || '', multiline: true }]; },
  async edit(db, ref, p, ctx) { ok(await ctx.run(ROUTES('fundraising') + '#staffRouter', 'put', '/appeals/:id', { params: { id: String(ref) }, body: { why: String(p.body || '') } }), 'Saving'); },
  async approve(db, ref, ctx) {
    const a = await this.row(db, ref); if (!a || a.status !== 'draft') throw bad(409, 'That appeal is no longer a draft.');
    if (!a.why_approved_at) ok(await ctx.run(ROUTES('fundraising') + '#staffRouter', 'post', '/appeals/:id/approve-why', { params: { id: String(ref) }, body: { why: a.why } }), 'Approving the words');
    ok(await ctx.run(ROUTES('fundraising') + '#staffRouter', 'post', '/appeals/:id/publish', { params: { id: String(ref) }, body: {} }), 'Opening the appeal');
    return { sent: true };
  },
};

// ═══ termly updates a key person has sent for a manager to read ════════════════════════════════════
const TERMLY_SQL = `SELECT r.id, r.child_id, r.staff_id, r.status, r.content, r.created_at, r.updated_at, s.first_name AS author
                      FROM reports r LEFT JOIN staff s ON s.id = r.staff_id WHERE r.report_type = 'termly_update'`;
const termly = {
  kind: 'termly', label: 'Termly update', outward: true,
  async list(db) {
    const { rows } = await db.query(TERMLY_SQL + ` AND r.status = 'awaiting_review' AND r.content->'approval'->>'state' = 'with_room_leader' ORDER BY r.updated_at LIMIT 200`);
    return { items: rows.map((r) => ({ ref: String(r.id), title: `Termly update for child ${r.child_id}`, task_title: `termly update #${r.id} (child ${r.child_id})`, audience: 'families', recipients: 1,
      made_by: r.author || 'Key person', made_at: (r.content.approval && r.content.approval.submitted_at) || r.updated_at, goes_out_at: null, needs: 'toby',
      fingerprint: sha([r.content.sections, r.content.approved_by]), can_schedule: true })) };
  },
  async row(db, ref) { return (await db.query(TERMLY_SQL + ' AND r.id = $1', [parseInt(ref, 10) || 0])).rows[0]; },
  async state(db, ref) { const r = await this.row(db, ref); return !r ? 'gone' : r.status === 'sent' ? 'sent' : r.status === 'awaiting_review' && r.content.approval && r.content.approval.state === 'with_room_leader' ? 'waiting' : 'gone'; },
  async preview(db, ref) {
    const r = await this.row(db, ref); if (!r) throw bad(404, 'That update is no longer there.');
    const order = new Map((r.content.section_order || []).map((k, i) => [k, i]));
    const secs = (r.content.sections || []).slice().sort((a, b) => (order.has(a.key) ? order.get(a.key) : 99) - (order.has(b.key) ? order.get(b.key) : 99))
      .filter((s) => String(s.body || '').trim()).map((s) => `<h3>${esc(s.heading || s.key)}</h3><p style="white-space:pre-wrap">${esc(s.body)}</p>`).join('');
    return { facts: [['About', `child ${r.child_id}`], ['Approving', 'Sends it to the family in the app, with the PDF']],
      frames: [{ label: 'What the family will read', frame: page(secs || '<p>No words yet.</p>') }],
      file: { href: `/api/termly-update/${r.id}/pdf`, label: 'The PDF', type: 'application/pdf' }, links: [{ label: 'Open the update', href: '/roost/learning.html' }] };
  },
  async fields() { return { note: 'A termly update is edited on its own page, where the evidence is. Send it back with a note if it needs changes.' }; },
  async approve(db, ref, ctx) { ok(await ctx.run(ROUTES('termly-update'), 'post', '/:id/send', { params: { id: String(ref) } }), 'Sending to the family'); return { sent: true }; },
};

// ═══ ideas waiting to go on a board ("To approve", b692) ═══════════════════════════════════════════
const idea = {
  kind: 'idea', label: 'Idea for the board', outward: false,
  async list(db) {
    const { rows } = await db.query(`SELECT id, board, title, detail, created_at FROM idea_posts WHERE status = 'pending' ORDER BY created_at LIMIT 100`);
    let safeguarding = 0;
    const items = [];
    for (const r of rows) {
      if (SAFE(r.title, r.detail)) { safeguarding++; continue; }
      const fam = r.board === 'family';
      items.push({ ref: String(r.id), title: `Idea (${fam ? 'family' : 'staff'} board): ${clip(r.title, 80)}`, task_title: `idea #${r.id} for the ${fam ? 'family' : 'staff'} board`,
        audience: fam ? 'families' : 'staff', recipients: await U.countOf(db, fam ? 'families' : 'staff'), made_by: fam ? 'A parent' : 'A member of staff', made_at: r.created_at,
        goes_out_at: null, needs: fam ? 'toby' : 'either', fingerprint: sha([r.title, r.detail]) });
    }
    return { items, safeguarding };
  },
  async row(db, ref) { return (await db.query('SELECT * FROM idea_posts WHERE id = $1', [parseInt(ref, 10) || 0])).rows[0]; },
  async state(db, ref) { const r = await this.row(db, ref); return !r ? 'gone' : r.status === 'pending' ? 'waiting' : ['declined', 'merged'].includes(r.status) ? 'gone' : 'sent'; },
  async preview(db, ref) {
    const r = await this.row(db, ref); if (!r) throw bad(404, 'That idea is no longer there.');
    return { facts: [['Board', r.board === 'family' ? 'Families (shown as “A parent”)' : 'Staff']],
      frames: [{ label: 'As the board will show it', html: `<h3>${esc(r.title)}</h3><p style="white-space:pre-wrap">${esc(r.detail || '')}</p>` }], links: [{ label: 'The Ideas board', href: '/ideas.html' }] };
  },
  async fields(db, ref) { const r = await this.row(db, ref); return [{ key: 'title', label: 'Title', value: r.title }, { key: 'body', label: 'Detail', value: r.detail || '', multiline: true }]; },
  async edit(db, ref, p, ctx) { const I = require('../ideas'); await I.edit(db, await I.staffMe(db, ctx.user, true), ref, { title: p.title, detail: p.body }); },
  async approve(db, ref, ctx) { const I = require('../ideas'); await I.approve(db, await I.staffMe(db, ctx.user, true), ref, { confirm_flags: !!ctx.confirm }); return { sent: true }; },
  async reject(db, ref, reason, ctx) { const I = require('../ideas'); await I.decline(db, await I.staffMe(db, ctx.user, true), ref, { reason }); },
};

const CASE_SQL = `SELECT l.id, l.case_id, l.kind, l.title, l.body_md, l.status, l.created_at, l.updated_at FROM casework_letters l`;
const casework = {
  kind: 'casework', label: 'HR letter', outward: false,
  async list(db) {
    const { rows } = await db.query(CASE_SQL + ` WHERE l.status = 'draft' AND COALESCE(l.updated_at, l.created_at) > now() - interval '90 days' ORDER BY l.created_at LIMIT 100`);
    let safeguarding = 0;
    const items = [];
    for (const r of rows) {
      if (SAFE(r.title, r.body_md)) { safeguarding++; continue; }
      items.push({ ref: String(r.id), title: `HR letter: ${clip(r.title || r.kind, 90)}`, task_title: `HR letter #${r.id} (case ${r.case_id})`, audience: 'staff', recipients: 1,
        made_by: 'Wren (draft)', made_at: r.created_at, goes_out_at: null, needs: 'toby', owner_only: true, fingerprint: sha([r.title, r.body_md]) });
    }
    return { items, safeguarding };
  },
  async row(db, ref) { return (await db.query(CASE_SQL + ' WHERE l.id = $1', [parseInt(ref, 10) || 0])).rows[0]; },
  async state(db, ref) { const r = await this.row(db, ref); return !r ? 'gone' : r.status === 'draft' ? 'waiting' : 'sent'; },
  async preview(db, ref) {
    const r = await this.row(db, ref); if (!r) throw bad(404, 'That letter is no longer there.');
    return { facts: [['Approving', 'Marks the letter final. Wren does not send it: you hand it over or send it yourself.']],
      frames: [{ label: 'The letter', frame: page(require('./markdown').render(r.body_md)) }], file: { href: `/api/casework/letters/${r.id}/pdf`, label: 'The PDF', type: 'application/pdf' }, links: [] };
  },
  async fields(db, ref) { const r = await this.row(db, ref); return [{ key: 'title', label: 'Title', value: r.title || '' }, { key: 'body', label: 'The letter', value: r.body_md || '', multiline: true }]; },
  async edit(db, ref, p, ctx) { ok(await ctx.run(ROUTES('casework'), 'put', '/letters/:id', { params: { id: String(ref) }, body: { title: p.title, body_md: p.body } }), 'Saving'); },
  async approve(db, ref, ctx) { ok(await ctx.run(ROUTES('casework'), 'put', '/letters/:id', { params: { id: String(ref) }, body: { status: 'final' } }), 'Marking final'); return { sent: true, label: 'Marked final' }; },
};

// ═══ documents with no other home (scripts/review add) ═════════════════════════════════════════════
const document = {
  kind: 'document', label: 'Document', outward: false,
  async list(db) {
    const { rows } = await db.query(`SELECT id, title, body_md, file_name, audience, recipients, needs, due, goes_out_at, made_by, created_at, version, encode(sha256(COALESCE(file_data, ''::bytea)), 'hex') AS file_hash
                                       FROM review_items WHERE status = 'open' ORDER BY created_at`);
    return { items: rows.map((r) => ({ ref: String(r.id), title: r.title, task_title: `document D${r.id}: ${clip(r.title, 90)}`, audience: r.audience, recipients: r.recipients,
      made_by: r.made_by, made_at: r.created_at, goes_out_at: r.goes_out_at, due: r.due, needs: r.needs, fingerprint: sha([r.version, r.title, r.body_md, r.file_hash]), can_schedule: false })) };
  },
  async row(db, ref) { return (await db.query('SELECT * FROM review_items WHERE id = $1', [parseInt(ref, 10) || 0])).rows[0]; },
  async state(db, ref) { const r = await this.row(db, ref); return !r || r.status !== 'open' ? 'gone' : 'waiting'; },
  async preview(db, ref) {
    const r = await this.row(db, ref); if (!r) throw bad(404, 'That document is no longer there.');
    const v = (await db.query('SELECT version, changed_by, note, created_at FROM review_item_versions WHERE item_id = $1 ORDER BY version DESC LIMIT 20', [r.id])).rows;
    return { facts: [['Version', String(r.version)], ['Approving', 'Records your yes. Whoever made it does the sending; Wren sends nothing from here.']]
        .concat(v.filter((x) => x.note).slice(0, 4).map((x) => [`Version ${x.version}`, `${x.changed_by || ''}: ${x.note}`])),
      frames: r.body_md ? [{ label: 'The document', frame: page(require('./markdown').render(r.body_md)) }] : [],
      file: r.file_name ? { href: `/api/review-queue/document/${r.id}/file`, label: r.file_name, type: r.file_mime } : null, links: [] };
  },
  async fields(db, ref) {
    const r = await this.row(db, ref);
    return r.file_name && !r.body_md ? { note: 'This is a file. Send it back with a note and a new version replaces it.' }
      : [{ key: 'title', label: 'Title', value: r.title }, { key: 'body', label: 'Words (Markdown)', value: r.body_md || '', multiline: true }];
  },
  async edit(db, ref, p, ctx) {
    const r = await this.row(db, ref);
    await require('./documents').newVersion(db, r.id, { title: p.title, body: p.body, by: ctx.byName, note: 'Edited on the review queue' });
  },
  async approve() { return { sent: true, label: 'Approved' }; },
};

// ═══ b719 — "there is a case of … at nursery" notices for families (in-app only; never names a child) ═══
// Listed: a first notice a manager's confirmation produced, and a later "now 2 cases" update. Approving
// publishes it to the parents app through src/lib/infection.js, which runs its privacy check again.
const infection_notice = {
  kind: 'infection_notice', label: 'Illness notice', outward: false,
  async rows(db) {
    try { return (await db.query(`SELECT * FROM infection_notices WHERE status = 'pending_review' OR (status = 'published' AND draft_payload IS NOT NULL) ORDER BY created_at`)).rows; }
    catch (e) { if (missing(e)) return []; throw e; }
  },
  words: (r) => (r.status === 'pending_review' ? r.payload : r.draft_payload) || {},
  async list(db) {
    const rows = await this.rows(db);
    const items = [];
    for (const r of rows) {
      const p = this.words(r);
      items.push({ ref: String(r.id), title: `Illness notice for families: ${clip(p.headline, 90)}`, task_title: `illness notice #${r.id} (${p.condition_key}, ${p.count} case${p.count === 1 ? '' : 's'})`,
        audience: 'families', recipients: await U.countOf(db, 'families'), made_by: 'Wren (from a confirmed case)', made_at: r.updated_at || r.created_at, goes_out_at: null, needs: 'either',
        fingerprint: sha([r.id, r.status, p]), can_schedule: false });
    }
    return { items, safeguarding: 0 };
  },
  async row(db, ref) { try { return (await db.query('SELECT * FROM infection_notices WHERE id = $1', [parseInt(ref, 10) || 0])).rows[0]; } catch (e) { if (missing(e)) return null; throw e; } },
  async state(db, ref) { const r = await this.row(db, ref); return !r ? 'gone' : (r.status === 'pending_review' || (r.status === 'published' && r.draft_payload)) ? 'waiting' : r.status === 'published' ? 'sent' : 'gone'; },
  async preview(db, ref) {
    const r = await this.row(db, ref); if (!r) throw bad(404, 'That notice is no longer there.');
    const p = this.words(r);
    const li = (label, v) => (v ? `<p><strong>${esc(label)}</strong><br>${esc(v)}</p>` : '');
    return { facts: [['Goes to', 'Every family with a current child, as a pop-up in the parents app and on “Illnesses at nursery”. No email, no text.'], ['Names a child?', 'No. A condition, a count, a date' + (/^in /.test(p.where || '') ? ' and the room' : '') + '.'],
        ['This is', r.status === 'published' ? `an update to a notice families already have (was ${r.case_count})` : 'a new notice']],
      frames: [{ label: 'As families see it', html: `<h3>${esc(p.headline)}</h3><p>Most recent case: ${esc(p.latest_case_on)}</p>${li('What to look for', p.what_to_look_for)}${li('When to keep your child at home', p.exclusion)}${li('If you are pregnant', p.pregnancy)}${li('Weakened immune system', p.immunosuppressed)}${p.link ? `<p>${esc(p.link)}</p>` : ''}` }],
      links: [{ label: 'The illness tracker', href: '/illness-tracker.html' }] };
  },
  async fields() { return { note: 'The words come from the illness rules (Roost → Illness rules) and the confirmed cases. Change them there, or send this back.' }; },
  async approve(db, ref, ctx) { await require('../infection').publishNotice(db, ref, ctx.user && ctx.user.id); return { sent: true, label: 'Published to the parents app' }; },
  async reject(db, ref, reason) { await require('../infection').rejectNotice(db, ref, reason); },
};

// b722 — the Send module (Roost → Send). Its adapter lives in ./send-adapter.js.
const send = require('./send-adapter');
// 25 Dec 2026 — what a workflow has written (email, letter, app message, survey). Its adapter lives with the engine.
const workflow = require('../workflows/queue-adapter');

const ALL = [whatsnew_pack, update, email, message, newsletter, signoff, appeal, termly, idea, casework, document, send, infection_notice, workflow];
module.exports = { ALL, byKind: new Map(ALL.map((a) => [a.kind, a])), packsConfig, packTask, parentsFrame };
