'use strict';
/**
 * mail.js — b706 (4 Dec 2026) · /api/mail — Roost Mail, the Gmail-familiar inbox.
 *
 * ACCESS: src/lib/inbox-access.js, unchanged: Roost only, on settings.comms_manager_staff_ids, and only the mailboxes
 * granted in comms_mailbox_access. Each person signs in as themselves. Never through "view as". Every read and write
 * is filtered by req._mailboxes before anything else.
 * SENDING happens only on POST /drafts/:id/send, which is the Send button.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const access = require('../lib/inbox-access');
const store = require('../lib/mail/store');
const compose = require('../lib/mail/compose');
const sync = require('../lib/mail/sync');
const side = require('../lib/mail/side');
const files = require('../lib/mail/files');
const transport = require('../lib/mail/transport');
const route = require('../lib/mail/route');
const decide = require('../lib/mail/decide');

router.use(authenticate);
router.use((req, res, next) => {
  if (req.user && (req.user.vas || req.viewAs)) return res.status(403).json({ error: 'forbidden', message: 'Mail is not available while viewing as someone else.' });
  next();
});
router.use(access.guard());
router.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
// b776: whose mail this person sees (settings.mail_scope: mine | office | all). Sorted before every read; unsorted counts as the office's.
router.use((req, res, next) => {
  const db = getPool();
  route.scopeFor(db, req.user.id).then(async (sc) => { req._scope = sc; if (sc !== 'all') await route.ensure(db); next(); }, () => { req._scope = 'mine'; next(); });   // if the setting cannot be read, show LESS
});

const me = (req) => Number(req.user.id);
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res, getPool())).catch((e) => {
  if (e.code === '42P01' || e.code === '42703') return res.status(503).json({ error: 'not_ready', message: 'Mail has not been set up on this system yet.' });
  if (!e.status) console.error('[mail]', req.method, req.path, e.message);
  res.status(e.status || 500).json({ error: e.status ? 'mail' : 'server', message: e.status ? e.message : 'Something went wrong.' });
});
/** Tell Gmail soon after a change; the answer to the person never waits for it. */
const nudge = (db) => { setImmediate(() => sync.flush(db).catch((e) => console.error('[mail] flush:', e.message))); };

router.get('/boot', wrap(async (req, res, db) => {
  await sync.wake(db);
  const defs = await access.mailboxDefinitions(db);
  const { rows: st } = await db.query('SELECT mailbox, last_pull_at, last_ok FROM mail_sync_state WHERE mailbox = ANY($1)', [req._mailboxes]);
  const { rows: [p] } = await db.query('SELECT count(*)::int AS n, count(*) FILTER (WHERE attempts >= 5)::int AS stuck FROM mail_sync_ops WHERE done_at IS NULL AND mailbox = ANY($1)', [req._mailboxes]);
  res.json({
    me: me(req),
    mailboxes: req._mailboxes.map((a) => { const d = defs.find((x) => x.address === a) || {}; return { address: a, label: d.label || a, confidential: !!d.confidential }; }),
    people: await store.people(db),
    scope: req._scope, office: await route.officeIds(db),
    views: Object.entries(store.SECTION_VIEWS).filter(([k]) => !(req._scope === 'mine' && k === 'parents')).map(([k, v]) => ({ key: k, label: v.label })),
    labels: await store.labels(db, req._mailboxes),
    counts: await store.counts(db, req._mailboxes, req._scope),
    signature: await compose.signature(db, me(req)),
    sync: { on: await sync.on(db), live: await sync.ready(db), waiting: p.n, stuck: p.stuck, mailboxes: st },
    can_send: (!transport.disabled() || transport.get() !== transport.real) && (transport.get() !== transport.real || await compose.sendOn(db)),   // b787: and the send switch
  });
}));
router.get('/counts', wrap(async (req, res, db) => res.json({ counts: await store.counts(db, req._mailboxes, req._scope), labels: await store.labels(db, req._mailboxes) })));

router.get('/threads', wrap(async (req, res, db) => res.json(await store.threads(db, req._mailboxes,
  { scope: req._scope, view: String(req.query.view || 'inbox'), labelId: req.query.label, mailbox: req.query.mailbox, q: req.query.q, offset: req.query.offset, limit: req.query.limit }))));

router.get('/thread/:id', wrap(async (req, res, db) => { await store.visible(db, req._mailboxes, req._scope, req.params.id); res.json(await store.thread(db, req._mailboxes, req.params.id)); }));

router.post('/actions', wrap(async (req, res, db) => { for (const i of store.ids((req.body || {}).ids)) await store.visible(db, req._mailboxes, req._scope, i); const r = await store.act(db, req._mailboxes, me(req), req.body || {}); nudge(db); res.json(r); }));

router.post('/labels', wrap(async (req, res, db) => {
  const box = String((req.body || {}).mailbox || req._mailboxes[0]);
  if (!req._mailboxes.includes(box)) throw store.err(403, 'That mailbox is not shared with you.');
  const name = String((req.body || {}).name || '');
  if (/^wren\//i.test(name.trim())) throw store.err(422, 'Labels starting "Wren/" are Wren\'s own.');
  res.json(await store.labelByName(db, box, name, me(req)));
}));

// ── drafts and sending ──────────────────────────────────────────────────────
router.get('/drafts', wrap(async (req, res, db) => {
  let drafts = await compose.list(db, req._mailboxes);
  if (req._scope === 'mine') {   // b776: a draft that answers the office's mail is the office's
    const src = drafts.map((d) => d.source_email_id).filter(Boolean);
    const { rows } = src.length ? await db.query(`SELECT q.id FROM comms_email_queue q LEFT JOIN mail_route rt ON rt.email_id = q.id WHERE q.id = ANY($1::int[]) AND COALESCE(rt.route, 'office') = 'office'`, [src]) : { rows: [] };
    const off = new Set(rows.map((r) => r.id));
    drafts = drafts.filter((d) => !d.source_email_id || !off.has(d.source_email_id));
  }
  res.json({ drafts });
}));
router.post('/drafts', wrap(async (req, res, db) => {
  if ((req.body || {}).email_id) await store.visible(db, req._mailboxes, req._scope, req.body.email_id);
  let d = await compose.create(db, req._mailboxes, me(req), req.body || {});
  if (d.kind === 'forward') {
    try { d = await compose.carryFiles(db, req._mailboxes, d.id); }
    catch (e) { d.warning = `The original attachments were not added: ${e.message}`; }
  }
  res.json(d);
}));
// 24 Dec 2026: a draft that answers a message follows the same rule as the message (own mail, or the office's). The list
// already did; opening, changing, adding files to and sending a draft by its number did not.
router.use('/drafts/:id', (req, res, next) => {
  const db = getPool();
  compose.get(db, req._mailboxes, req.params.id).then((d) => (d.source_email_id ? store.visible(db, req._mailboxes, req._scope, d.source_email_id) : null)).then(() => next(),
    (e) => res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong.' }));
});
router.get('/drafts/:id', wrap(async (req, res, db) => res.json(await compose.get(db, req._mailboxes, req.params.id))));
router.put('/drafts/:id', wrap(async (req, res, db) => res.json(await compose.update(db, req._mailboxes, req.params.id, req.body || {}))));
router.delete('/drafts/:id', wrap(async (req, res, db) => { await compose.discard(db, req._mailboxes, req.params.id); res.json({ ok: true }); }));
router.post('/drafts/:id/files', express.raw({ type: 'application/octet-stream', limit: files.MAX_FILE + 1024 }), wrap(async (req, res, db) => {
  if (!Buffer.isBuffer(req.body)) throw store.err(400, 'No file.');
  res.json(await compose.addFile(db, req._mailboxes, req.params.id, String(req.query.name || 'attachment'), req.body, String(req.query.type || '')));
}));
router.delete('/drafts/:id/files/:file', wrap(async (req, res, db) => {
  const d = await compose.get(db, req._mailboxes, req.params.id);
  await db.query('DELETE FROM mail_draft_files WHERE draft_id = $1 AND id = $2', [d.id, Number(req.params.file) || 0]);
  res.json(await compose.get(db, req._mailboxes, d.id));
}));
router.post('/drafts/:id/send', wrap(async (req, res, db) => res.json(await compose.send(db, req._mailboxes, me(req), req.params.id))));
router.put('/signature', wrap(async (req, res, db) => { await compose.saveSignature(db, me(req), (req.body || {}).body); res.json({ ok: true }); }));

// ── attachments, through Wren ───────────────────────────────────────────────
async function gmailRow(db, req) {
  const e = await store.visible(db, req._mailboxes, req._scope, req.params.id);
  if (!e.message_id) throw store.err(404, 'No attachments on this one.');
  if (!transport.get().available()) throw store.err(503, 'Attachments cannot be fetched from Gmail on this copy of Wren.');
  return e;
}
router.get('/messages/:id/files', wrap(async (req, res, db) => {
  const e = await gmailRow(db, req);
  const list = await transport.get().attachments(e.mailbox, e.message_id);
  res.json({ files: list.map((a, i) => ({ index: i, filename: files.clean(a.filename), mime: a.mimeType, size: a.size, blocked: files.BLOCKED.has(files.ext(a.filename)), too_big: a.size > files.MAX_DOWNLOAD })) });
}));
router.get('/messages/:id/files/:index', wrap(async (req, res, db) => {
  const e = await gmailRow(db, req);
  const a = (await transport.get().attachments(e.mailbox, e.message_id))[Number(req.params.index)];
  if (!a) throw store.err(404, 'No such attachment.');
  if (files.BLOCKED.has(files.ext(a.filename))) throw store.err(422, 'Wren will not pass this kind of file on (a program, script, web page or macro document).');
  if (a.size > files.MAX_DOWNLOAD) throw store.err(422, 'Too big to open through Wren.');
  const buf = await transport.get().attachment(e.mailbox, e.message_id, a.attachmentId);
  files.serve(res, a.filename, a.mimeType, buf, req.query.view === '1');
}));

// ── spam: read only, straight from Gmail, never stored ──────────────────────
router.get('/spam', wrap(async (req, res, db) => {
  if (!await sync.ready(db)) return res.json({ available: false, messages: [], message: 'Spam is read from Gmail when two-way sync is switched on.' });
  const box = String(req.query.mailbox || req._mailboxes[0]);
  if (!req._mailboxes.includes(box)) throw store.err(403, 'That mailbox is not shared with you.');
  res.json({ available: true, mailbox: box, messages: await transport.get().spam(box) });
}));

router.post('/sync', wrap(async (req, res, db) => {
  if (!await sync.ready(db)) return res.json({ ok: false, message: 'Two-way sync with Gmail is off on this copy of Wren.' });
  const flushed = await sync.flush(db);
  const pulled = [];
  for (const box of req._mailboxes) {
    try { pulled.push(await sync.pull(db, box)); } catch (e) { pulled.push({ mailbox: box, error: String(e.message).slice(0, 200) }); }
  }
  res.json({ ok: !pulled.some((p) => p.error), flushed, pulled });
}));

// ── the Wren side panel ─────────────────────────────────────────────────────
router.get('/thread/:id/side', wrap(async (req, res, db) => { await store.visible(db, req._mailboxes, req._scope, req.params.id); res.json(await side.panel(db, req._mailboxes, req.params.id)); }));
router.post('/thread/:id/task', wrap(async (req, res, db) => { await store.visible(db, req._mailboxes, req._scope, req.params.id); res.json(await side.makeTask(db, req._mailboxes, me(req), req.params.id, req.body || {})); }));

// ── b776: who a conversation is for, and the decide-and-do card ─────────────────────────────────────────────
/** A person's own choice: send a conversation to the office, or take it as mine. Never deletes anything. */
router.post('/route', wrap(async (req, res, db) => {
  const to = String((req.body || {}).route || '');
  if (!['mine', 'office'].includes(to)) throw store.err(400, 'Choose mine or office.');
  const all = [];
  for (const i of store.ids((req.body || {}).ids).slice(0, 100)) { const a = await store.own(db, req._mailboxes, i); all.push(...await store.threadIds(db, a)); }
  if (!all.length) throw store.err(400, 'Nothing selected.');
  // an owner may hand family mail to the office, and the office may hand an item to the owner; each can only touch what they can see
  for (const i of store.ids((req.body || {}).ids)) await store.visible(db, req._mailboxes, req._scope, i);
  await route.setManual(db, [...new Set(all)], to, me(req));
  res.json({ ok: true, conversations: store.ids((req.body || {}).ids).length, route: to });
}));
router.get('/needs-you', wrap(async (req, res, db) => res.json({ scope: req._scope, items: await decide.needsYou(db, req._mailboxes, req._scope, { build: req.query.build !== '0' }) })));
router.get('/decide/for/:emailId', wrap(async (req, res, db) => res.json(await decide.card(db, req._mailboxes, req._scope, req.params.emailId, { refresh: req.query.refresh === '1' }))));
router.get('/decide/:id/weigh', wrap(async (req, res, db) => { const c = await decide.own(db, req._mailboxes, req._scope, req.params.id); res.json({ steps: decide.weigh(c) }); }));
router.post('/decide/:id/choose', wrap(async (req, res, db) => res.json({ card: await decide.choose(db, req._mailboxes, req._scope, me(req), req.params.id, req.body || {}) })));
router.put('/decide/:id/draft', wrap(async (req, res, db) => res.json({ card: await decide.editDraft(db, req._mailboxes, req._scope, req.params.id, req.body || {}) })));
router.post('/decide/:id/send', wrap(async (req, res, db) => { const r = await decide.send(db, req._mailboxes, req._scope, me(req), req.params.id); nudge(db); res.json(r); }));
router.post('/decide/:id/dismiss', wrap(async (req, res, db) => res.json(await decide.dismiss(db, req._mailboxes, req._scope, me(req), req.params.id))));

module.exports = router;
