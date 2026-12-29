'use strict';
/* b706 — drafts, signatures and the one send. NOTHING SENDS BY ITSELF: send() is reached only from the button a
 * person pressed. On a dev database the transport refuses, the draft stays a draft, and the answer says so. */
const gmail = require('../gmail-sender');
const store = require('./store');
const files = require('./files');
const transport = require('./transport');
const { err } = store;

const ADDR = /^[^\s<>,;"']+@[^\s<>,;"']+\.[^\s<>,;"']+$/;
/** "A <a@x.com>, b@y.com" → { list:['a@x.com','b@y.com'], bad:[] } */
function addresses(v) {
  const list = [], bad = [];
  for (const part of String(v || '').split(/[,;]+(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((s) => s.trim()).filter(Boolean)) {
    const m = /<([^>]*)>/.exec(part);
    const a = (m ? m[1] : part).trim().toLowerCase();
    if (ADDR.test(a)) { if (!list.includes(a)) list.push(a); } else bad.push(part);
  }
  return { list, bad };
}

const tobyBox = () => (process.env.TOBY_MAILBOX || 'owner@example-nursery.co.uk').toLowerCase();
const isToby = (mailbox) => { const b = String(mailbox || '').toLowerCase(); return b === tobyBox() || b === String(gmail.COMMS_MAILBOX || '').toLowerCase() || b.startsWith('admin@'); };
const ours = () => [tobyBox(), String(gmail.COMMS_MAILBOX || '').toLowerCase(), String(gmail.INBOX_MAILBOX || '').toLowerCase(),
  'info@example-nursery.co.uk', 'admin@example-nursery.co.uk', 'staff@example-nursery.co.uk'].filter(Boolean);

function plan(mailbox, senderName) {
  const box = String(mailbox || '').toLowerCase();
  if (isToby(box)) return { impersonate: box, from: tobyBox(), fromName: senderName, bcc: tobyBox(), nativeThread: true };
  return { impersonate: gmail.COMMS_MAILBOX, from: undefined, fromName: 'Your Nursery', bcc: box || undefined, nativeThread: false };
}

async function signature(db, staffId) {
  const { rows: [r] } = await db.query('SELECT body FROM mail_signatures WHERE staff_id = $1', [staffId]);
  if (r) return r.body;
  const { rows: [s] } = await db.query('SELECT first_name FROM staff WHERE id = $1', [staffId]);
  return `Kind regards,\n${(s && s.first_name) || ''}\nYour Nursery`;
}
async function saveSignature(db, staffId, body) {
  await db.query('INSERT INTO mail_signatures (staff_id, body) VALUES ($1,$2) ON CONFLICT (staff_id) DO UPDATE SET body = $2, updated_at = now()', [staffId, String(body || '').slice(0, 2000)]);
}

const quote = (m) => String(m.body_text || m.snippet || '').split('\n').map((l) => '> ' + l).join('\n').slice(0, 20000);
const when = (d) => (d ? new Date(d).toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' }) : '');

/** What a new reply / reply-all / forward starts as. */
async function starting(db, mailboxes, staffId, { kind = 'new', email_id: emailId, mailbox, body: text }) {
  const sig = `\n\n-- \n${await signature(db, staffId)}`;
  if (kind === 'new') {
    const box = mailbox || mailboxes[0];
    if (!mailboxes.includes(box)) throw err(403, 'That mailbox is not shared with you.');
    return { kind, mailbox: box, source: null, to: '', cc: '', subject: '', body: (text || '') + sig };
  }
  if (!['reply', 'replyall', 'forward'].includes(kind)) throw err(400, 'unknown kind');
  const m = await store.own(db, mailboxes, emailId);
  const out = m.direction !== 'in';
  const subject = String(m.subject || '');
  if (kind === 'forward') {
    return { kind, mailbox: m.mailbox, source: m.id, to: '', cc: '', subject: /^fwd?:/i.test(subject) ? subject : `Fwd: ${subject}`,
      body: `${text || ''}${sig}\n\n---------- Forwarded message ----------\nFrom: ${m.from_name || ''} <${m.from_email}>\nDate: ${when(m.received_at || m.sent_at)}\nSubject: ${subject}\nTo: ${m.to_email || m.addressed_to || m.mailbox}\n\n${String(m.body_text || m.snippet || '').slice(0, 20000)}` };
  }
  const to = out ? (m.to_email || '') : m.from_email;
  let cc = '';
  if (kind === 'replyall') {
    const skip = new Set([...ours(), String(m.mailbox).toLowerCase(), ...addresses(to).list]);
    cc = addresses([m.addressed_to, out ? '' : m.to_email, m.cc_to].filter(Boolean).join(', ')).list.filter((a) => !skip.has(a)).join(', ');
  }
  return { kind, mailbox: m.mailbox, source: m.id, to, cc, subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
    body: `${text || ''}${sig}\n\nOn ${when(m.received_at || m.sent_at)}, ${m.from_name || m.from_email} wrote:\n${quote(m)}` };
}

async function create(db, mailboxes, staffId, input) {
  const s = await starting(db, mailboxes, staffId, input);
  const { rows: [d] } = await db.query(`INSERT INTO mail_drafts (staff_id, mailbox, kind, source_email_id, to_addr, cc_addr, subject, body)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [staffId, s.mailbox, s.kind, s.source, s.to, s.cc, s.subject, s.body]);
  return get(db, mailboxes, d.id);
}
async function row(db, mailboxes, id) {
  const { rows: [d] } = await db.query('SELECT * FROM mail_drafts WHERE id = $1 AND discarded_at IS NULL', [Number(id) || 0]);
  if (!d) throw err(404, 'No such draft.');
  if (!mailboxes.includes(d.mailbox)) throw err(403, 'That mailbox is not shared with you.');
  return d;
}
async function get(db, mailboxes, id) {
  const d = await row(db, mailboxes, id);
  const { rows } = await db.query('SELECT id, filename, mime, size FROM mail_draft_files WHERE draft_id = $1 ORDER BY id', [d.id]);
  return Object.assign(d, { files: rows });
}
async function list(db, mailboxes) {
  const { rows } = await db.query(`SELECT d.id, d.source_email_id, d.mailbox, d.kind, d.to_addr, d.subject, left(d.body, 140) AS snippet, d.updated_at, d.staff_id, s.first_name AS by_name, d.last_error,
      (SELECT count(*)::int FROM mail_draft_files f WHERE f.draft_id = d.id) AS files
    FROM mail_drafts d LEFT JOIN staff s ON s.id = d.staff_id
   WHERE d.mailbox = ANY($1) AND d.sent_at IS NULL AND d.discarded_at IS NULL ORDER BY d.updated_at DESC LIMIT 100`, [mailboxes]);
  return rows;
}
async function update(db, mailboxes, id, b) {
  const d = await row(db, mailboxes, id);
  if (d.sent_at || d.sending_at) throw err(409, 'That email has already gone.');
  let mailbox = d.mailbox;
  if (b.mailbox && d.kind === 'new') { if (!mailboxes.includes(b.mailbox)) throw err(403, 'That mailbox is not shared with you.'); mailbox = b.mailbox; }
  const v = (k, cur, n) => (typeof b[k] === 'string' ? b[k].slice(0, n) : cur);
  await db.query('UPDATE mail_drafts SET mailbox=$2, to_addr=$3, cc_addr=$4, bcc_addr=$5, subject=$6, body=$7, updated_at=now() WHERE id=$1',
    [d.id, mailbox, v('to_addr', d.to_addr, 2000), v('cc_addr', d.cc_addr, 2000), v('bcc_addr', d.bcc_addr, 2000), v('subject', d.subject, 500), v('body', d.body, 60000)]);
  return get(db, mailboxes, d.id);
}
async function discard(db, mailboxes, id) {
  const d = await row(db, mailboxes, id);
  await db.query('UPDATE mail_drafts SET discarded_at = now() WHERE id = $1 AND sent_at IS NULL', [d.id]);
}
async function addFile(db, mailboxes, draftId, name, buf, mime) {
  const d = await get(db, mailboxes, draftId);
  const no = files.refuse(name, buf, d.files.reduce((n, f) => n + f.size, 0));
  if (no) throw err(422, no);
  const type = files.sniff(buf) || (/^[\w.+-]+\/[\w.+-]+$/.test(mime || '') ? mime : 'application/octet-stream');
  await db.query('INSERT INTO mail_draft_files (draft_id, filename, mime, size, content) VALUES ($1,$2,$3,$4,$5)', [d.id, files.clean(name), type, buf.length, buf]);
  return get(db, mailboxes, d.id);
}
/** Forward: bring the original's attachments across from Gmail. */
async function carryFiles(db, mailboxes, draftId) {
  const d = await get(db, mailboxes, draftId);
  if (d.kind !== 'forward' || !d.source_email_id) return d;
  const m = await store.own(db, mailboxes, d.source_email_id);
  if (!m.message_id || !m.has_attachments) return d;
  if (!transport.get().available()) throw err(503, 'Attachments cannot be fetched from Gmail on this copy of Wren.');
  let total = d.files.reduce((n, f) => n + f.size, 0);
  for (const a of await transport.get().attachments(m.mailbox, m.message_id)) {
    if (a.size + total > files.MAX_TOTAL) throw err(422, 'The original files are too big to forward through Wren (18 MB).');
    const buf = await transport.get().attachment(m.mailbox, m.message_id, a.attachmentId);
    await addFile(db, mailboxes, d.id, a.filename, buf, a.mimeType); total += buf.length;
  }
  return get(db, mailboxes, d.id);
}

const html = (s) => `<div style="font-family:system-ui,Arial,sans-serif;line-height:1.6">${String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])).replace(/\n/g, '<br>')}</div>`;

async function sendOn(db) { return String(await store.setting(db, 'mail_send_enabled', 'false')).replace(/"/g, '').toLowerCase() === 'true'; }

async function send(db, mailboxes, staffId, id) {
  const d = await get(db, mailboxes, id);
  if (d.sent_at) throw err(409, 'That email has already gone.');
  if (transport.get() === transport.real && !(await sendOn(db))) throw err(503, 'Sending from Mail is switched off. Your draft is kept.');
  const to = addresses(d.to_addr), cc = addresses(d.cc_addr), bcc = addresses(d.bcc_addr);
  const bad = [...to.bad, ...cc.bad, ...bcc.bad];
  if (bad.length) throw err(422, `Check these addresses: ${bad.slice(0, 3).join(', ')}`);
  if (!to.list.length) throw err(422, 'Who is it to?');
  if (to.list.length + cc.list.length + bcc.list.length > 30) throw err(422, 'Up to 30 addresses from here. For more, use Send (newsletters).');
  if (!d.subject.trim()) throw err(422, 'Add a subject.');
  const own = d.body.split('\n').filter((l) => !l.startsWith('>')).join('\n');
  if (!own.split('\n-- \n')[0].trim() && !d.files.length) throw err(422, 'The email is empty.');
  if (/\[CHECK:/i.test(own)) throw err(422, 'This still has a [CHECK: …] in it. Fill it in or take it out, then send.');

  const claim = await db.query(`UPDATE mail_drafts SET sending_at = now() WHERE id = $1 AND sent_at IS NULL
    AND (sending_at IS NULL OR sending_at < now() - interval '10 minutes') RETURNING id`, [d.id]);
  if (!claim.rowCount) throw err(409, 'That email is already being sent.');
  const release = (why) => db.query('UPDATE mail_drafts SET sending_at = NULL, last_error = $2 WHERE id = $1', [d.id, why]);
  let r, p, src = null;
  try {
    const { rows: [me] } = await db.query('SELECT first_name, last_name FROM staff WHERE id = $1', [staffId]);
    p = plan(d.mailbox, me ? `${me.first_name} ${me.last_name || ''}`.trim() : 'Your Nursery');
    src = d.source_email_id ? await store.own(db, mailboxes, d.source_email_id) : null;
    const replying = src && d.kind !== 'forward';
    let threading = {};
    if (replying && src.message_id && transport.get().available()) threading = await transport.get().threading(src.mailbox, src.message_id);
    const { rows: fileRows } = await db.query('SELECT filename, mime, content FROM mail_draft_files WHERE draft_id = $1 ORDER BY id', [d.id]);
    const bccAll = [...bcc.list, ...(p.bcc && !to.list.includes(p.bcc) ? [p.bcc] : [])];
    const base = { to: to.list, cc: cc.list, bcc: bccAll, subject: d.subject, text: d.body, html: html(d.body), impersonate: p.impersonate, from: p.from, fromName: p.fromName,
      attachments: fileRows.map((f) => ({ filename: f.filename, contentType: f.mime, content: f.content })), ...threading };
    const threadId = replying && p.nativeThread ? src.thread_id || undefined : undefined;
    try { r = await transport.get().send({ ...base, threadId }); }
    catch (e) { if (threadId && /thread|not found/i.test(e.message || '')) r = await transport.get().send(base); else throw e; }
  } catch (e) {
    await release(String(e.message).slice(0, 300));
    if (e.status) throw e;
    throw err(502, `Not sent: ${String(e.message).slice(0, 200)}`);
  }
  if (!r || !r.ok) {
    const why = r && r.disabled ? 'Not sent: this is the dev copy of Wren, which cannot send email. Your draft is kept.' : 'Not sent: Gmail did not accept it. Your draft is kept.';
    await release(why);
    throw err(r && r.disabled ? 503 : 502, why);
  }
  await db.query('UPDATE mail_drafts SET sent_at = now(), last_error = NULL WHERE id = $1', [d.id]);
  // The email has gone: nothing after this line may turn that into an error.
  const quiet = (q, v) => db.query(q, v).catch((e) => console.error('[mail] after send:', e.message));
  const threadId = src && d.kind !== 'forward' ? src.thread_id : (r.threadId || null);
  await quiet(`INSERT INTO comms_email_queue (message_id, thread_id, direction, from_email, from_name, to_email, cc_to, subject, body_text, body_html, received_at, sent_at, status, classification, mailbox, handled_at, handled_by, has_attachments, attachment_filenames)
    VALUES ($1,$2,'out',$3,$4,$5,$6,$7,$8,$9,now(),now(),'sent','reply',$10,now(),$11,$12,$13::jsonb) ON CONFLICT (message_id) DO NOTHING`,
  [r.messageId || null, threadId, p.from || gmail.COMMS_MAILBOX, p.fromName, to.list.join(', '), cc.list.join(', ') || null, d.subject, d.body, html(d.body), d.mailbox, staffId, d.files.length > 0, JSON.stringify(d.files.map((f) => f.filename))]);
  if (src && src.direction === 'in' && d.kind !== 'forward') {
    await quiet(`UPDATE comms_email_queue SET status = 'sent', action_state = 'done', handled_at = now(), handled_by = $2, sent_at = now() WHERE id = $1`, [src.id, staffId]);
    await quiet('INSERT INTO inbox_reply_log (email_id, staff_id, mailbox, recipient_domain, draft_source, body_chars) VALUES ($1,$2,$3,$4,$5,$6)',
      [src.id, staffId, src.mailbox, to.list[0].split('@')[1] || null, 'unknown', d.body.length]);
  }
  return { ok: true, sent_to: to.list.length + cc.list.length + bcc.list.length };
}

module.exports = { addresses, plan, starting, create, get, list, update, discard, addFile, carryFiles, send, sendOn, signature, saveSignature };
