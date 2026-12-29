'use strict';
/* b706 — the only file in Roost Mail that talks to Google. Reads need gmail.readonly, label/read/archive writes need
 * gmail.modify (both already delegated to the service account: b279). Nothing here deletes or trashes a message.
 * DEV: on a *_dev database or with MAIL_DISABLED=true every call is refused before a client is made. Tests swap in a
 * fake with use(), which itself only works on a *_dev database. */
const { google } = require('googleapis');
const gmail = require('../gmail-sender');

const SCOPE_READ = 'https://www.googleapis.com/auth/gmail.readonly';
const SCOPE_MODIFY = 'https://www.googleapis.com/auth/gmail.modify';
const isDev = () => /_dev$/i.test(process.env.PG_DB || '');
const disabled = () => isDev() || String(process.env.MAIL_DISABLED || '').toLowerCase() === 'true';

/** admin@ is an alias of owner@ (one Google account): rows filed under it are read and changed in that account. */
const account = (mailbox) => (/^admin@/i.test(mailbox || '') ? (process.env.TOBY_MAILBOX || 'owner@example-nursery.co.uk').toLowerCase() : String(mailbox || '').toLowerCase());

function client(mailbox, scope) {
  const box = gmail.assertReadableMailbox(account(mailbox));
  const key = gmail.loadKey();
  return google.gmail({ version: 'v1', auth: new google.auth.JWT({ email: key.client_email, key: key.private_key, scopes: [scope], subject: box }) });
}

const real = {
  name: 'gmail',
  available: () => !disabled(),
  async labels(mailbox) {
    const r = await client(mailbox, SCOPE_READ).users.labels.list({ userId: 'me' });
    return (r.data.labels || []).map((l) => ({ id: l.id, name: l.name, type: l.type, colour: (l.color && l.color.backgroundColor) || null }));
  },
  async ensureLabel(mailbox, name) { return (await gmail.ensureLabel({ name, mailbox: account(mailbox) })).id; },
  async listIds(mailbox, { labelIds, q, includeSpamTrash = false, max = 3000 } = {}) {
    const g = client(mailbox, SCOPE_READ);
    const out = [];
    let pageToken;
    do {
      const r = await g.users.messages.list({ userId: 'me', labelIds, q, includeSpamTrash, maxResults: 500, pageToken });
      for (const m of r.data.messages || []) out.push(m.id);
      pageToken = r.data.nextPageToken;
    } while (pageToken && out.length < max);
    return { ids: out, complete: !pageToken };
  },
  async modify(mailbox, messageId, addLabelIds, removeLabelIds) {
    await client(mailbox, SCOPE_MODIFY).users.messages.modify({ userId: 'me', id: messageId, requestBody: { addLabelIds, removeLabelIds } });
  },
  async message(mailbox, messageId) {
    const r = await client(mailbox, SCOPE_READ).users.messages.get({ userId: 'me', id: messageId, format: 'full' });
    return Object.assign(parse(r.data), { attachments: gmail.extractAttachments(r.data.payload) });
  },
  async attachments(mailbox, messageId) {
    const r = await client(mailbox, SCOPE_READ).users.messages.get({ userId: 'me', id: messageId, format: 'full' });
    return gmail.extractAttachments(r.data.payload);
  },
  async attachment(mailbox, messageId, attachmentId) { return gmail.getAttachment({ mailbox: account(mailbox), messageId, attachmentId }); },
  async spam(mailbox, max = 30) {
    const g = client(mailbox, SCOPE_READ);
    const r = await g.users.messages.list({ userId: 'me', labelIds: ['SPAM'], includeSpamTrash: true, maxResults: max });
    const out = [];
    for (const m of r.data.messages || []) {
      const d = (await g.users.messages.get({ userId: 'me', id: m.id, format: 'metadata', metadataHeaders: ['From', 'Subject'] })).data;
      const h = (n) => ((d.payload && d.payload.headers) || []).find((x) => x.name.toLowerCase() === n)?.value || '';
      out.push({ from: h('from'), subject: h('subject'), snippet: d.snippet || '', at: d.internalDate ? new Date(Number(d.internalDate)).toISOString() : null });
    }
    return out;
  },
  async threading(mailbox, messageId) { return gmail.getThreadingHeaders(account(mailbox), messageId); },
  async send(opts) { return gmail.sendViaGmail(opts); },
};

function parse(d) {
  const headers = (d.payload && d.payload.headers) || [];
  const h = (n) => (headers.find((x) => x.name.toLowerCase() === n.toLowerCase()) || {}).value || '';
  let text = '', html = '';
  const dec = (x) => Buffer.from(String(x).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  (function walk(p) {
    if (!p) return;
    if (!p.filename && p.body && p.body.data) { if (p.mimeType === 'text/plain') text += dec(p.body.data); if (p.mimeType === 'text/html') html += dec(p.body.data); }
    (p.parts || []).forEach(walk);
  })(d.payload);
  const m = h('From').match(/^\s*"?([^"<]*)"?\s*<([^>]+)>/) || [];
  return {
    messageId: d.id, threadId: d.threadId, fromEmail: (m[2] || h('From')).trim().toLowerCase(), fromName: (m[1] || '').trim() || (m[2] || h('From')).trim(),
    to: h('To'), cc: h('Cc'), subject: h('Subject'), snippet: d.snippet || '', bodyText: text, bodyHtml: html,
    receivedAt: d.internalDate ? new Date(Number(d.internalDate)).toISOString() : new Date().toISOString(), labelIds: d.labelIds || [],
  };
}

let current = real;
module.exports = {
  get: () => current,
  use(fake) { if (fake && !isDev()) throw new Error('a stand-in mail transport is for *_dev databases only'); current = fake || real; },
  disabled, real, account,
};
