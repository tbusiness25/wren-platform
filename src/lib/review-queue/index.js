'use strict';
const U = require('./util');
const A = require('./adapters');
const QC = require('./qwen-check');   // b755: Qwen reviews every message

const OWNER = 1;
const OPEN = ['waiting', 'approved', 'failed', 'sending', 'sent_back'];
const GROUPS = ['Goes to families', 'Goes to staff', 'Goes outside', 'Internal'];
const AREA = { families: 'Children & families', staff: 'Staff & HR', council: 'Admin', supplier: 'Admin', internal: 'Admin' };

// With a test transport in place nothing can reach a real sender, so the real dispatch is what gets tested.
const stubbed = () => !transport && (process.env.REVIEW_SEND_STUB === '1' || require('../notifications').isDevEnvironment());

let transport = null;
function run(user) {
  return (spec, method, p, opts = {}) => {
    if (transport) return transport(spec, method, p, Object.assign({}, opts, { user }));
    const [file, exp] = spec.split('#');
    const mod = require(file);
    return require('../signoff').callRoute(exp ? mod[exp] : mod, method, p, Object.assign({}, opts, { user }));
  };
}
/** Tests only: stand in for the source routes. */
const setTransport = (fn) => { transport = fn; };

async function config(db) {
  let viewers = [OWNER];
  try { const v = JSON.parse(await U.setting(db, 'review_viewers', '[1]')); if (Array.isArray(v)) viewers = [OWNER, ...v.map(Number).filter((n) => Number.isInteger(n) && n > 1)]; } catch (_) {}
  const clare = Number(await U.setting(db, 'review_clare_staff_id', '13')) || null;
  let approvers = clare ? [clare] : [];
  try { const a = JSON.parse(await U.setting(db, 'review_approver_ids', '[]')); if (Array.isArray(a)) approvers = [...new Set([...approvers, ...a.map(Number).filter((n) => Number.isInteger(n) && n > 1)])]; } catch (_) {}
  return { viewers: [...new Set(viewers)], clare, approvers,
    clareFamilies: U.isOn(await U.setting(db, 'review_clare_can_approve_families', 'off')),
    autosend: U.isOn(await U.setting(db, 'review_autosend_enabled', 'off')),
    sweep: U.isOn(await U.setting(db, 'review_sweep', 'on')),
    // b755: Qwen's check, and what another member of staff may do after it (qwen_only is never for families)
    qwen: U.isOn(await U.setting(db, 'review_qwen_check', 'on')),
    otherMode: (await U.setting(db, 'review_other_staff_mode', 'qwen_then_person')) === 'qwen_only' ? 'qwen_only' : 'qwen_then_person' };
}
async function accessFor(db, user) {
  const id = Number(user && user.id);
  const cfg = await config(db);
  if (!id || !cfg.viewers.includes(id)) return null;
  const { rows: [s] } = await db.query('SELECT id, role, first_name, is_active FROM staff WHERE id = $1', [id]);
  if (!s || (!s.is_active && id !== OWNER)) return null;
  return { id, owner: id === OWNER, clare: (cfg.approvers || []).includes(id), name: s.first_name, user: { id, staff_id: id, role: s.role || 'manager' }, cfg };
}
const personName = (cfg, id) => (id === OWNER ? 'the owner' : id === cfg.clare ? 'the office manager' : 'Someone');

// ── who may see, who may say yes ─────────────────────────────────────────────
async function maySee(db, me, e) {
  if (me.owner) return true;
  if (e.owner_only) return false;
  if (e.mailbox) {
    const ia = require('../inbox-access');
    if (await ia.isConfidentialMailbox(db, e.mailbox)) return (await ia.allowedMailboxes(db, me.id)).includes(e.mailbox);
  }
  return true;
}
const needsOf = (e) => e.needs || e.source_needs || 'toby';
function mayApprove(me, e) {
  if (me.owner) return { ok: true };
  if (e.owner_only) return { ok: false, why: 'Only the owner can approve this.' };
  if (!me.clare) return { ok: false, why: 'Only the owner or the office manager can approve.' };
  if (e.audience === 'families' && !me.cfg.clareFamilies) return { ok: false, why: 'Anything to families needs the owner.' };
  if (e.needs === 'toby') return { ok: false, why: 'This one was passed to the owner.' };   // 14 Dec: only a person's choice holds it for the owner
  return { ok: true };
}

async function log(db, entryId, me, action, note, detail) {
  await db.query('INSERT INTO review_events (entry_id, item_id, staff_id, who, action, note, detail) SELECT $1, CASE WHEN kind = \'document\' THEN ref::bigint END, $2, $3, $4, $5, $6 FROM review_queue WHERE id = $1',
    [entryId, me ? me.id : null, me ? me.name : 'Wren', action, note || null, detail ? JSON.stringify(detail) : null]);
}

// ── the task that goes with each item ────────────────────────────────────────
const taskLink = (id) => `/to-review.html#${id}`;
async function ensureTask(db, e, item, cfg) {
  const owner = needsOf(e) === 'clare' && !e.owner_only && cfg.clare ? cfg.clare : OWNER;
  let id = item.task_id || e.task_id || null;
  if (id) {
    const { rows } = await db.query(
      `UPDATE tasks SET tags = CASE WHEN 'review' = ANY(COALESCE(tags, '{}')) THEN tags ELSE array_append(COALESCE(tags, '{}'), 'review') END,
              action_kind = 'decide',
              status = CASE WHEN status IN ('done','cancelled') THEN 'open' ELSE status END,
              completed_at = CASE WHEN status IN ('done','cancelled') THEN NULL ELSE completed_at END,
              completion_note = CASE WHEN status IN ('done','cancelled') THEN NULL ELSE completion_note END,
              updated_at = now()
        WHERE id = $1 RETURNING id`, [id]);
    if (!rows.length) id = null;
  }
  if (!id) {
    const ref = `${e.kind}:${e.ref}`;
    const found = await db.query(`SELECT id FROM tasks WHERE source = 'review' AND source_ref = $1`, [ref]);
    if (found.rows.length) {
      id = found.rows[0].id;
      await db.query(`UPDATE tasks SET status = 'open', completed_at = NULL, completion_note = NULL, action_kind = 'decide', owner_staff_id = $2, updated_at = now() WHERE id = $1`, [id, owner]);
    } else {
      const due = item.goes_out_at ? U.londonYmd(new Date(item.goes_out_at)) : item.due ? U.londonYmd(new Date(item.due)) : null;
      const ins = await db.query(
        `INSERT INTO tasks (title, description, status, priority, due_date, hard_deadline, owner_staff_id, created_by, source, source_ref, category, action_kind, mode, tags, area, created_at, updated_at)
         VALUES ($1, $2, 'open', 'medium', $3::date, $3::date, $4, $5, 'review', $6, 'nursery', 'decide', 'quick', ARRAY['review'], $7, now(), now())
         ON CONFLICT (source_ref) WHERE source = 'review' DO UPDATE SET updated_at = now() RETURNING id`,
        [`Review: ${item.task_title}`.slice(0, 200), `Read it and say yes or no in Roost → To review: ${taskLink(e.id)}\nTicking this task does not approve anything.`,
          due, owner, OWNER, ref, e.owner_only ? (e.audience === 'staff' ? 'Staff & HR' : 'Money') : AREA[e.audience]]);
      id = ins.rows[0].id;
    }
  }
  await db.query('UPDATE review_queue SET task_id = $2 WHERE id = $1', [e.id, id]);
  e.task_id = id;
  return id;
}
async function closeTask(db, e, status, note) {
  if (!e.task_id || e.kind === 'signoff') return;                          // a sign-off pack looks after its own task
  await db.query(`UPDATE tasks SET status = $2, completed_at = CASE WHEN $2 = 'done' THEN now() ELSE NULL END, completion_note = $3, updated_at = now()
                   WHERE id = $1 AND status IN ('open','in_progress')`, [e.task_id, status, String(note || '').slice(0, 500)]);
}

// ── reading every source ─────────────────────────────────────────────────────
async function collect(db) {
  const items = new Map(); const failed = new Set(); let safeguarding = 0;
  for (const ad of A.ALL) {
    try {
      const r = await ad.list(db);
      safeguarding += r.safeguarding || 0;
      for (const it of r.items) items.set(`${ad.kind}:${it.ref}`, Object.assign({ kind: ad.kind }, it));
    } catch (e) {
      failed.add(ad.kind);                                                  // an unreadable source never closes anything
      if (e.code !== '42P01' && e.code !== '42703') console.error(`[review-queue] ${ad.kind}:`, e.message);
    }
  }
  return { items, failed, safeguarding };
}
async function itemFor(db, e) {
  const r = await A.byKind.get(e.kind).list(db);
  return r.items.find((i) => i.ref === e.ref) || null;
}

async function syncOnce(db) {
  const cfg = await config(db);
  const { items, failed, safeguarding } = await collect(db);
  const { rows } = await db.query('SELECT * FROM review_queue');
  const entries = new Map(rows.map((e) => [`${e.kind}:${e.ref}`, e]));
  for (const [key, it] of items) {
    try {
      let e = entries.get(key);
      const cols = [it.title, it.audience, it.needs, !!it.owner_only, it.mailbox || null, !!it.own_schedule, it.made_by || null, it.made_at || null, it.recipients == null ? null : it.recipients];
      if (!e) {
        const ins = await db.query(
          `INSERT INTO review_queue (kind, ref, title, audience, source_needs, owner_only, mailbox, own_schedule, made_by, made_at, recipients, goes_out_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (kind, ref) DO NOTHING RETURNING *`, [it.kind, it.ref, ...cols, it.goes_out_at || null]);
        if (!ins.rows.length) continue;
        e = ins.rows[0];
        if (it.approved_at_source) { await db.query('UPDATE review_queue SET task_id = $2 WHERE id = $1', [e.id, it.task_id]); e.task_id = it.task_id; }   // never reopen a ticked approval
        else await ensureTask(db, e, it, cfg);
        await log(db, e.id, null, 'arrived');
      } else {
        await db.query(`UPDATE review_queue SET title = $2, audience = $3, source_needs = $4, owner_only = $5, mailbox = $6, own_schedule = $7, made_by = $8, made_at = $9, recipients = $10,
                          goes_out_at = CASE WHEN status IN ('waiting','failed','sent_back') THEN $11::timestamptz ELSE goes_out_at END WHERE id = $1`, [e.id, ...cols, it.goes_out_at || null]);
        const moved = e.fingerprint && e.fingerprint !== it.fingerprint;
        const back = e.status === 'gone'
          || (['sent_back', 'not_sending', 'sent'].includes(e.status) && moved)
          || (e.status === 'approved' && (moved || (e.kind === 'whatsnew_pack' && !it.approved_at_source) || e.kind === 'signoff'));
        if (back) {
          const why = e.status === 'approved' ? 'It changed after it was approved. Read it again.' : 'It has changed. Read it again.';
          await db.query(`UPDATE review_queue SET status = 'waiting', approvals = '{}'::jsonb, approved_by = NULL, approved_at = NULL, fingerprint = NULL, reason = $2, reminded_at = NULL, due_told_at = NULL, updated_at = now() WHERE id = $1`, [e.id, why]);
          e.status = 'waiting';
          await ensureTask(db, e, it, cfg);
          await log(db, e.id, null, 'back_to_waiting', why);
        } else if (!e.task_id && e.status === 'waiting' && !it.approved_at_source) await ensureTask(db, e, it, cfg);
      }
      if (it.author_id && Number(e.author_staff_id) !== Number(it.author_id)) {
        await db.query('UPDATE review_queue SET author_staff_id = $2 WHERE id = $1', [e.id, Number(it.author_id)]).catch(() => {});
        e.author_staff_id = Number(it.author_id);
      }
      // the publisher's own task was ticked somewhere else: that is the approval it waits for
      if (it.approved_at_source && ['waiting', 'failed'].includes(e.status)) {
        await db.query(`UPDATE review_queue SET status = 'approved', approved_by = $2, approved_at = now(), fingerprint = $3, reason = NULL, updated_at = now() WHERE id = $1`, [e.id, OWNER, it.fingerprint]);
        await log(db, e.id, null, 'approved', 'Its task was ticked');
      }
    } catch (err) { console.error(`[review-queue] sync ${key}:`, err.message); }
  }
  for (const [key, e] of entries) {
    if (items.has(key) || failed.has(e.kind) || !['waiting', 'approved', 'failed', 'sent_back'].includes(e.status)) continue;
    const ad = A.byKind.get(e.kind);
    if (!ad) continue;
    try {
      const st = await ad.state(db, e.ref);
      if (st === 'approved') {
        if (e.status !== 'approved') await db.query(`UPDATE review_queue SET status = 'approved', approved_at = COALESCE(approved_at, now()), updated_at = now() WHERE id = $1`, [e.id]);
        continue;
      }
      if (st === 'waiting' && e.status === 'sent_back') continue;
      const to = st === 'sent' ? 'sent' : 'gone';
      const note = to === 'sent' ? (e.status === 'approved' ? 'It has gone out.' : 'Dealt with outside the review queue.') : 'No longer waiting.';
      await db.query(`UPDATE review_queue SET status = $2, sent_at = CASE WHEN $2 = 'sent' THEN COALESCE(sent_at, now()) ELSE sent_at END, reason = $3, updated_at = now() WHERE id = $1`, [e.id, to, note]);
      // a publisher's approval task is only ever ticked by an approval, never because rows changed
      if (e.kind !== 'whatsnew_pack') await closeTask(db, e, to === 'sent' ? 'done' : 'cancelled', note);
      await log(db, e.id, null, to, note);
    } catch (err) { console.error(`[review-queue] leaving ${key}:`, err.message); }
  }
  return { items, safeguarding, cfg };
}
let syncing = null;
const sync = (db) => syncing || (syncing = syncOnce(db).finally(() => { syncing = null; }));

// ── reading the queue ────────────────────────────────────────────────────────
function shape(me, e, it) {
  const may = mayApprove(me, e);
  const needs = needsOf(e);
  const approvals = Object.keys(e.approvals || {}).map(Number);
  const future = e.goes_out_at && new Date(e.goes_out_at) > new Date();
  return {
    id: Number(e.id), ref: e.ref, kind: e.kind, kind_label: (A.byKind.get(e.kind) || {}).label || e.kind, title: e.title, audience: e.audience, group: U.AUDIENCE_LABEL[e.audience] || 'Internal',
    recipients: e.recipients, made_by: e.made_by, made_at: e.made_at, goes_out_at: e.goes_out_at, goes_out_when: e.goes_out_at ? U.niceWhen(e.goes_out_at) : '', future: !!future,
    needs, status: e.status, reason: e.reason, task_id: e.task_id, owner_only: e.owner_only, own_schedule: e.own_schedule,
    can_approve: may.ok && ['waiting', 'failed'].includes(e.status) && !approvals.includes(me.id), why_not: may.ok ? null : may.why,
    approved_by: e.approved_by ? personName(me.cfg, e.approved_by) : null, approved_at: e.approved_at,
    part_approved: needs === 'both' && approvals.length ? approvals.map((i) => personName(me.cfg, i)) : null,
    can_schedule: !!(it && it.can_schedule), due_now: e.status === 'approved' && !e.own_schedule && e.goes_out_at && !future,
    preview_url: `/to-review.html#${e.id}`,
    // b755: Qwen's check, and whether this is my own item (one press to send once Qwen is happy)
    qwen: qwenOf(e), own: isOwn(me, e),
    self_send: isOwn(me, e) && may.ok && ['waiting', 'failed'].includes(e.status) && !approvals.includes(me.id) ? (e.qwen_verdict === 'ok' ? 'ok' : 'anyway') : null,
  };
}
async function list(db, me) {
  const s = await sync(db);
  me.cfg = s.cfg;
  kickQwen(db);
  const { rows } = await db.query(`SELECT * FROM review_queue WHERE status = ANY($1) ORDER BY made_at NULLS LAST, id`, [OPEN]);
  const out = [];
  for (const e of rows) if (await maySee(db, me, e)) out.push(shape(me, e, s.items.get(`${e.kind}:${e.ref}`)));
  const { rows: recent } = await db.query(
    `SELECT v.entry_id, v.who, v.action, v.note, v.at, q.title, q.owner_only, q.mailbox FROM review_events v JOIN review_queue q ON q.id = v.entry_id
      WHERE v.staff_id IS NOT NULL AND v.at > now() - interval '14 days' ORDER BY v.at DESC, v.id DESC LIMIT 30`);
  const seen = [];
  for (const r of recent) if (await maySee(db, me, r)) seen.push({ id: Number(r.entry_id), who: r.who, action: r.action, note: r.note, at: r.at, title: r.title });
  return {
    me: { id: me.id, owner: me.owner, name: me.name },
    groups: GROUPS.map((g) => ({ label: g, items: out.filter((i) => i.group === g) })).filter((g) => g.items.length),
    count: out.filter((i) => i.can_approve || i.due_now).length,
    safeguarding_held: s.safeguarding,
    switches: Object.assign(me.owner ? { autosend: s.cfg.autosend, clare_families: s.cfg.clareFamilies, stubbed: stubbed() } : { autosend: s.cfg.autosend, stubbed: stubbed() },
      { qwen: s.cfg.qwen, other_staff_mode: s.cfg.otherMode }),
    recent: seen,
  };
}
/** The count for the menu badge and the cards. Reads the overlay only (the sweep keeps it fresh). */
async function summary(db, me) {
  const { rows } = await db.query(`SELECT * FROM review_queue WHERE status IN ('waiting','failed','approved') ORDER BY goes_out_at NULLS LAST, made_at NULLS LAST, id`);
  const mine = [];
  for (const e of rows) {
    if (!(await maySee(db, me, e))) continue;
    const x = shape(me, e, null);
    if (x.can_approve || x.due_now) mine.push(x);
  }
  const next = mine.find((i) => i.goes_out_at && i.future);
  return { count: mine.length, next_goes_out: next ? next.goes_out_when : null,
    first: mine.slice(0, 3).map((i) => ({ id: i.id, title: i.title, group: i.group, goes_out_when: i.future ? i.goes_out_when : '', url: i.preview_url })) };
}

async function load(db, me, id) {
  const { rows: [e] } = await db.query('SELECT * FROM review_queue WHERE id = $1', [parseInt(id, 10) || 0]);
  if (!e || !(await maySee(db, me, e))) throw U.bad(404, 'Not on the queue.');
  return e;
}
const ctxFor = (me, extra) => Object.assign({ user: me.user, byName: me.name, run: run(me.user) }, extra || {});

async function detail(db, me, id) {
  await sync(db);
  const e = await load(db, me, id);
  const ad = A.byKind.get(e.kind);
  const it = await itemFor(db, e);
  let preview = null, fields = null, problem = null;
  try { preview = await ad.preview(db, e.ref, ctxFor(me)); } catch (err) { problem = err.status ? err.message : 'The preview could not be drawn.'; if (!err.status) console.error('[review-queue] preview', e.kind, e.ref, err.message); }
  if (it && ['waiting', 'failed', 'approved', 'sent_back'].includes(e.status)) { try { fields = await ad.fields(db, e.ref); } catch (_) {} }
  const { rows: history } = await db.query('SELECT who, action, note, at FROM review_events WHERE entry_id = $1 ORDER BY at, id', [e.id]);
  const out = shape(me, e, it);
  if (it) {
    // b755: is Qwen's verdict about the words as they are now? If not, a fresh check is started.
    try { const w = await wordsOf(db, e); out.qwen.fresh = !!e.qwen_text_hash && QC.textHash(w.title, w.body) === e.qwen_text_hash; out.qwen.can_use_version = !!(e.qwen_suggested_text && w.bodyKey); } catch (_) {}
    if (out.qwen.fresh === false && ['waiting', 'failed', 'sent_back'].includes(e.status)) kickQwen(db);
  }
  return Object.assign(out, {
    fingerprint: it ? it.fingerprint : null, preview, preview_problem: problem, outward: ad.outward,
    editable: Array.isArray(fields) ? fields : null, edit_note: fields && !Array.isArray(fields) ? fields.note : null, history,
    can_pass_clare: me.owner && !e.owner_only && !!me.cfg.clare, can_pass_toby: !me.owner,
  });
}

const QWEN_LABEL = { ok: 'Qwen is happy', fix: 'Qwen suggests changes', human: 'Needs a person' };
const qwenOf = (e) => ({ verdict: e.qwen_verdict || null, label: e.qwen_verdict ? QWEN_LABEL[e.qwen_verdict] : 'Qwen has not read it yet',
  notes: Array.isArray(e.qwen_notes) ? e.qwen_notes : [], checked_at: e.qwen_checked_at || null, model: e.qwen_model || null, suggested_text: e.qwen_suggested_text || null });
const isOwn = (me, e) => !!e.author_staff_id && Number(e.author_staff_id) === me.id && (me.owner || !!me.clare);
const authorInfo = (cfg, id) => ({ is_toby: Number(id) === OWNER, approver: (cfg.approvers || []).includes(Number(id)) });
const SYSTEM = { id: OWNER, name: 'Wren', user: { id: OWNER, staff_id: OWNER, role: 'manager' } };
const strip = (html) => String(html || '').replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|h\d|li|tr)>/gi, '\n').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();

/** The words of a queue entry as people will get them: { title, body, bodyKey (the field "Use Qwen's version" fills) }. */
async function wordsOf(db, e) {
  const ad = A.byKind.get(e.kind);
  let f = null;
  try { f = await ad.fields(db, e.ref); } catch (_) {}
  if (Array.isArray(f) && f.length) {
    const t = f.find((x) => x.key === 'title');
    const b = f.find((x) => x.key === 'body') || f.find((x) => x.multiline);
    const others = f.filter((x) => x !== t && x !== b);
    return { title: t ? t.value : e.title, body: [b ? b.value : '', ...others.map((o) => `${o.label}: ${o.value}`)].filter(Boolean).join('\n\n'), bodyKey: b && !others.length ? b.key : null };
  }
  const p = await ad.preview(db, e.ref, ctxFor(SYSTEM));
  return { title: e.title, body: ((p && p.frames) || []).map((x) => strip(x.frame || x.html)).join('\n\n').slice(0, 20000), bodyKey: null };
}
async function audienceOf(db, e) {
  const label = (A.byKind.get(e.kind) || {}).label || e.kind;
  if (e.kind === 'send') {
    const r = await require('../send-module').row(db, e.ref);
    const g = (r && r.resolved && r.resolved.groups) || {};
    const ch = ((r && r.channels) || []).map((k) => (require('../send-module').CHANNELS.find((c) => c.key === k) || {}).label || k).join(', ');
    return { staff: (g.staff && g.staff.count) || 0, families: (g.parents && g.parents.families) || 0, waiting_list: (g.waiting_list && g.waiting_list.emails) || 0, enquiries: (g.enquiries && g.enquiries.emails) || 0, channel: ch || label };
  }
  const n = e.recipients == null ? null : Number(e.recipients);
  if (e.audience === 'families') return n == null ? { label: 'families', channel: label } : { families: n, channel: label };
  if (e.audience === 'staff') return n == null ? { label: 'staff', channel: label } : { staff: n, channel: label };
  if (e.audience === 'council' || e.audience === 'supplier') return { outside: e.audience === 'council' ? 'the council' : 'someone outside the nursery', people: n, channel: label };
  return { label: 'internal (nobody outside the office)', people: n, channel: label };
}
async function clearQwen(db, id) {
  await db.query('UPDATE review_queue SET qwen_verdict = NULL, qwen_notes = NULL, qwen_checked_at = NULL, qwen_text_hash = NULL, qwen_suggested_text = NULL WHERE id = $1', [id]).catch(() => {});
}
async function storeQwen(db, id, r) {
  await db.query(`UPDATE review_queue SET qwen_verdict = $2, qwen_notes = $3::jsonb, qwen_checked_at = now(), qwen_model = $4, qwen_text_hash = $5, qwen_suggested_text = $6 WHERE id = $1`,
    [id, r.verdict, JSON.stringify(r.notes || []), r.model || null, r.text_hash, r.suggested_text || null]);
}
const reload = async (db, id) => (await db.query('SELECT * FROM review_queue WHERE id = $1', [id])).rows[0];

/** Check one entry (unless Qwen has already read these exact words). Returns the fresh row. */
async function checkEntry(db, e, { force = false, words = null, cfg = null, opts = {} } = {}) {
  cfg = cfg || await config(db);
  if (!cfg.qwen) return e;
  const w = words || await wordsOf(db, e);
  const h = QC.textHash(w.title, w.body);
  if (!force && e.qwen_verdict && e.qwen_text_hash === h) return e;
  let r = null;
  if (e.kind === 'send') {
    // the author already pressed "Check with Qwen" on these exact words in Send: no second model call
    const { rows: [s] } = await db.query(`SELECT qwen_verdict, qwen_notes, qwen_model, qwen_text_hash, qwen_suggested_text FROM send_items WHERE id = $1 AND qwen_text_hash = $2 AND qwen_checked_at > now() - interval '7 days'`, [Number(e.ref) || 0, h]).catch(() => ({ rows: [] }));
    if (s && s.qwen_verdict && !force) r = { verdict: s.qwen_verdict, notes: s.qwen_notes || [], model: s.qwen_model, text_hash: h, suggested_text: s.qwen_suggested_text, copied: true };
  }
  if (!r) {
    const aud = await audienceOf(db, e);
    r = await QC.review(db, { title: w.title, body: w.body, channel: aud.channel, audience: aud, author: authorInfo(cfg, e.author_staff_id) }, opts);
  }
  // the words may have changed while Qwen was reading: only store a verdict for the words it read
  await storeQwen(db, e.id, r);
  await log(db, e.id, null, 'qwen_checked', `${QWEN_LABEL[r.verdict]}${r.copied ? ' (checked in Send)' : ''}`, { verdict: r.verdict, model: r.model || null, notes: (r.notes || []).length });
  return reload(db, e.id);
}

/** Background: check whatever is waiting and has not been read in its current words. A few per pass, one at a time. */
let passing = null; let autoKick = true;
async function qwenPassOnce(db, { limit = 6 } = {}) {
  const cfg = await config(db);
  if (!cfg.qwen) return { skipped: 'off' };
  const { rows } = await db.query(`SELECT * FROM review_queue WHERE status IN ('waiting','failed','sent_back')
      ORDER BY (qwen_verdict IS NULL) DESC, (kind = 'send') DESC, made_at DESC NULLS LAST, id DESC`);
  const out = { checked: 0, current: 0, failed: 0 };
  // b762 (task 2203): a "needs a person" stamp with no model on it was made while the model could not be reached
  // (15 Dec: 43 of them stayed for good). It is not Qwen's answer, so it is read again: not before 30 minutes have
  // passed, and once the model fails again in this pass the rest wait for the next one.
  let modelDown = false;
  const RETRY_MS = 30 * 60 * 1000;
  for (const e of rows) {
    if (out.checked >= limit) break;
    try {
      const w = await wordsOf(db, e);
      const noModel = e.qwen_verdict === 'human' && !e.qwen_model && !!String((w.title || '') + (w.body || '')).trim();
      const retry = noModel && !modelDown && (!e.qwen_checked_at || Date.now() - new Date(e.qwen_checked_at).getTime() > RETRY_MS);
      if (e.qwen_verdict && e.qwen_text_hash === QC.textHash(w.title, w.body) && !retry) { out.current++; continue; }
      if (modelDown && !e.qwen_verdict) continue;   // the model is not answering: leave new items unread instead of stamping them
      const fresh = await checkEntry(db, e, { words: w, cfg, force: true });
      if (fresh && fresh.qwen_verdict === 'human' && !fresh.qwen_model && !!String((w.title || '') + (w.body || '')).trim()) modelDown = true;
      out.checked++;
    } catch (err) { out.failed++; console.error('[review-queue] qwen', e.kind, e.ref, err.message); }
  }
  return out;
}
const qwenPass = (db, o) => passing || (passing = qwenPassOnce(db, o).finally(() => { passing = null; }));
function kickQwen(db) { if (autoKick && !passing) qwenPass(db).catch((e) => { if (e.code !== '42703') console.error('[review-queue] qwen pass:', e.message); }); }
/** Tests only: stop list() and edit() starting a background pass. */
const setAutoKick = (on) => { autoKick = !!on; };

/**
 * Before an approval: on my own item, Qwen must be happy with the words as they are now, or I give a reason.
 * Another member of staff's Send item is checked first if Qwen has not seen it (the approver still decides).
 */
async function qwenGate(db, me, e, body = {}) {
  const cfg = me.cfg;
  if (!isOwn(me, e)) {
    if (cfg.qwen && e.kind === 'send' && !e.qwen_verdict) { try { await checkEntry(db, e, { cfg }); } catch (_) {} }
    return null;
  }
  if (!cfg.qwen) return { note: 'Self-approved (Qwen’s check is switched off)', detail: { qwen: 'off' } };
  const w = await wordsOf(db, e);
  const h = QC.textHash(w.title, w.body);
  let cur = e, rechecked = false;
  if (!e.qwen_verdict || e.qwen_text_hash !== h) { cur = await checkEntry(db, e, { words: w, cfg, force: true }); rechecked = true; }
  const reason = String(body.anyway_reason || '').trim().slice(0, 500);
  const detail = { qwen_verdict: cur.qwen_verdict, qwen_model: cur.qwen_model, qwen_text_hash: cur.qwen_text_hash };
  if (cur.qwen_verdict === 'ok' && !reason) return { note: 'Self-approved after Qwen check', detail };
  if (reason.length >= 4) return { note: `Sent anyway (${QWEN_LABEL[cur.qwen_verdict] || 'not checked'}): ${reason}`, detail: Object.assign(detail, { reason }) };
  if (cur.qwen_verdict === 'ok') return { note: 'Self-approved after Qwen check', detail };
  throw U.bad(409, cur.qwen_verdict === 'fix'
    ? `Qwen suggests changes${rechecked ? ' (it has just read the words again)' : ''}. Use its version, change the words, or give a reason to send it anyway.`
    : `Qwen could not say yes, so a person has to${rechecked ? ' (it has just read the words again)' : ''}. Give a reason to send it anyway.`, { needs_reason: true, stale: rechecked });
}

/** "Check again": a fresh read now. */
async function qwenCheck(db, me, id) {
  const e = await load(db, me, id);
  if (!['waiting', 'failed', 'sent_back', 'approved'].includes(e.status)) throw U.bad(409, 'It is not waiting any more.');
  if (!me.cfg.qwen) throw U.bad(409, 'Qwen’s check is switched off.');
  const after = await checkEntry(db, e, { force: true, cfg: me.cfg });
  return { ok: true, status: after.status, qwen: qwenOf(after), message: `${QWEN_LABEL[after.qwen_verdict] || 'Checked'}.` };
}

/** "Use Qwen's version": its words replace the body, then Qwen reads them again. Nothing is sent. */
async function useQwen(db, me, id, body = {}) {
  const e = await load(db, me, id);
  if (!e.qwen_suggested_text) throw U.bad(409, 'Qwen has no other version of this one.');
  const w = await wordsOf(db, e);
  if (!w.bodyKey) throw U.bad(409, 'This one cannot be changed here. Change it where it lives.');
  if (QC.textHash(w.title, w.body) !== e.qwen_text_hash) throw U.bad(409, 'The words have changed since Qwen read them. Ask it to check again first.', { stale: true });
  const suggested = e.qwen_suggested_text;
  await edit(db, me, id, { fingerprint: body.fingerprint, [w.bodyKey]: suggested }, { noKick: true });
  const after = await checkEntry(db, await reload(db, e.id), { force: true, cfg: me.cfg });
  await log(db, e.id, me, 'used_qwen_version', QWEN_LABEL[after.qwen_verdict] || null);
  return { ok: true, status: after.status, qwen: qwenOf(after), message: `Qwen’s version is in. ${after.qwen_verdict === 'ok' ? 'Qwen is happy with it now.' : (QWEN_LABEL[after.qwen_verdict] || '') + '.'}` };
}

/** Roost → Send → "Check with Qwen", before Submit. Stored on the send item; the queue reuses it for the same words. */
async function checkSendItem(db, user, id) {
  const M = require('../send-module'); const Aud = require('../send-audience');
  const r = await M.row(db, id);
  if (!r) throw U.bad(404, 'That one is no longer there.');
  const cfg = await config(db);
  if (!cfg.qwen) throw U.bad(409, 'Qwen’s check is switched off (settings.review_qwen_check).');
  let out;
  if (r.safeguarding || M.isSafeguarding(r)) {
    out = { verdict: 'human', notes: ['This reads as a safeguarding letter or a worry about a child. That is never a message: use the safeguarding record.'], suggested_text: null, model: null, text_hash: QC.textHash(r.title, r.body) };
  } else {
    const g = (Aud.strip(await Aud.resolve(db, r.audience)).groups) || {};
    const ch = (r.channels || []).map((k) => (M.CHANNELS.find((c) => c.key === k) || {}).label || k).join(', ');
    out = await QC.review(db, { title: r.title, body: r.body, channel: ch || 'not chosen yet',
      audience: { staff: (g.staff && g.staff.count) || 0, families: (g.parents && g.parents.families) || 0, waiting_list: (g.waiting_list && g.waiting_list.emails) || 0, enquiries: (g.enquiries && g.enquiries.emails) || 0 },
      author: authorInfo(cfg, Number(user && user.id)) });
  }
  await db.query(`UPDATE send_items SET qwen_verdict = $2, qwen_notes = $3::jsonb, qwen_checked_at = now(), qwen_model = $4, qwen_text_hash = $5, qwen_suggested_text = $6 WHERE id = $1`,
    [r.id, out.verdict, JSON.stringify(out.notes || []), out.model || null, out.text_hash, out.suggested_text || null]);
  return { verdict: out.verdict, label: QWEN_LABEL[out.verdict], notes: out.notes || [], suggested_text: out.suggested_text || null, model: out.model || null, error: out.error || null };
}

async function authorSend(db, user, sendId) {
  const cfg = await config(db);
  const uid = Number(user && user.id);
  if (cfg.otherMode !== 'qwen_only') throw U.bad(403, 'A message from you waits for the owner or the office manager to approve it.');
  await sync(db);
  const { rows: [e] } = await db.query(`SELECT * FROM review_queue WHERE kind = 'send' AND ref = $1`, [String(Number(sendId) || 0)]);
  if (!e || !['waiting', 'failed'].includes(e.status)) throw U.bad(409, 'It is not waiting on the review queue.');
  if (Number(e.author_staff_id) !== uid) throw U.bad(403, 'Only the person who wrote it can send it this way.');
  const r = await require('../send-module').row(db, e.ref);
  const g = (r && r.resolved && r.resolved.groups) || {};
  if (e.audience !== 'staff' || g.parents || g.waiting_list || g.enquiries) throw U.bad(403, 'Only a message to staff alone can go on Qwen’s say-so. Anything to families needs the owner or the office manager.');
  if (e.owner_only || e.needs === 'toby' || needsOf(e) === 'both') throw U.bad(403, 'This one waits for the owner or the office manager.');
  const after = await checkEntry(db, e, { cfg });   // re-reads only if the words changed
  if (after.qwen_verdict !== 'ok') throw U.bad(409, `${QWEN_LABEL[after.qwen_verdict] || 'Qwen has not said yes'}. It waits for the owner or the office manager.`, { qwen: qwenOf(after) });
  const it = await itemFor(db, after);
  if (!it) throw U.bad(409, 'It is no longer waiting where it was.');
  const { rows: [s] } = await db.query('SELECT first_name, role FROM staff WHERE id = $1 AND is_active', [uid]);
  if (!s) throw U.bad(403, 'Not available.');
  const me = { id: uid, owner: false, clare: false, name: s.first_name, user: { id: uid, staff_id: uid, role: s.role || 'manager' }, cfg };
  await log(db, e.id, me, 'self_approved', 'Sent by its author after Qwen check (Qwen only, staff message)', { qwen_verdict: 'ok', qwen_text_hash: after.qwen_text_hash, mode: 'qwen_only' });
  return execute(db, me, after, it, {});
}

// ── deciding ─────────────────────────────────────────────────────────────────
async function execute(db, me, e, it, extra) {
  const ad = A.byKind.get(e.kind);
  const claim = await db.query(`UPDATE review_queue SET status = 'sending', updated_at = now() WHERE id = $1 AND status IN ('waiting','approved','failed') RETURNING id`, [e.id]);
  if (!claim.rows.length) throw U.bad(409, 'Somebody else has just dealt with this. Reload.');
  let r;
  try {
    if (ad.precheck) await ad.precheck(db, e.ref);
    r = ad.outward && stubbed() && !ad.ownStub ? { sent: true, result: { stubbed: true } } : await ad.approve(db, e.ref, ctxFor(me, extra));
  } catch (err) {
    const clean = err.status && err.status < 500;
    const msg = String(err.message || 'It did not go.').slice(0, 400);
    await db.query(`UPDATE review_queue SET status = $2, reason = $3, approved_by = NULL, approved_at = NULL, approvals = '{}'::jsonb, updated_at = now() WHERE id = $1`, [e.id, clean ? 'waiting' : 'failed', msg]);
    await log(db, e.id, me, 'not_sent', msg);
    if (clean) throw err;
    console.error('[review-queue] send', e.kind, e.ref, err.message);
    throw U.bad(502, `It did not go: ${msg}. Check the source before trying again.`);
  }
  const done = !it.own_schedule;
  await db.query(`UPDATE review_queue SET status = $2, approved_by = COALESCE(approved_by, $3), approved_at = COALESCE(approved_at, now()), fingerprint = $4, reason = $5,
                    sent_at = CASE WHEN $2 = 'sent' THEN now() END, result = $6, updated_at = now() WHERE id = $1`,
  [e.id, done ? 'sent' : 'approved', me.id, it.fingerprint, r.later || (r.result && r.result.stubbed ? 'Test system: nothing was really sent.' : null), JSON.stringify(r.result || {})]);
  await log(db, e.id, me, done ? (ad.outward ? 'sent' : 'approved') : 'approved', r.later || r.label || null, r.result || null);
  await closeTask(db, e, 'done', `Approved by ${me.name} on the review queue.${r.later ? ' ' + r.later : ''}${r.result && r.result.stubbed ? ' (test system: nothing sent)' : ''}`);
  const stub = !!(r.result && r.result.stubbed);
  return { ok: true, status: done ? 'sent' : 'approved', stubbed: stub,
    message: stub ? 'Approved. This is the test system, so nothing was really sent.' : r.later || (ad.outward ? 'Approved and sent.' : 'Approved.') };
}

async function approve(db, me, id, body = {}) {
  const e = await load(db, me, id);
  if (!['waiting', 'failed'].includes(e.status)) throw U.bad(409, 'This one is not waiting for approval.');
  const may = mayApprove(me, e);
  if (!may.ok) throw U.bad(403, may.why);
  const it = await itemFor(db, e);
  if (!it) throw U.bad(409, 'It is no longer waiting where it was. Reload.');
  if (!body.fingerprint || body.fingerprint !== it.fingerprint) throw U.bad(409, 'It has changed since you opened it. Read it again, then approve.', { stale: true });

  const ad = A.byKind.get(e.kind);
  if (ad.precheck) await ad.precheck(db, e.ref);
  const self = await qwenGate(db, me, e, body);   // b755: my own item goes only after Qwen's ok, or with a typed reason
  const approvals = Object.assign({}, e.approvals || {});
  if (needsOf(e) === 'both') {
    // a half-approval only counts for the words it was given on
    if (e.fingerprint && e.fingerprint !== it.fingerprint) Object.keys(approvals).forEach((k) => delete approvals[k]);
    if (approvals[me.id]) throw U.bad(409, 'You have already approved it.');
    approvals[me.id] = new Date().toISOString();
    const want = [OWNER, me.cfg.clare].filter(Boolean);
    await db.query('UPDATE review_queue SET approvals = $2, fingerprint = $3, updated_at = now() WHERE id = $1', [e.id, JSON.stringify(approvals), it.fingerprint]);
    if (!want.every((w) => approvals[w])) {
      const other = want.find((w) => !approvals[w]);
      await log(db, e.id, me, 'approved_part', `Waiting for ${personName(me.cfg, other)}`);
      if (e.task_id && e.kind !== 'signoff') await db.query('UPDATE tasks SET owner_staff_id = $2, updated_at = now() WHERE id = $1', [e.task_id, other]);
      return { ok: true, status: 'waiting', message: `Your yes is recorded. It also needs ${personName(me.cfg, other)}.` };
    }
  }

  let at = null;
  if (body.when && body.when !== 'now' && body.when !== 'scheduled') {
    at = new Date(body.when);
    if (Number.isNaN(+at)) throw U.bad(400, 'That date and time could not be read.');
    if (at <= new Date()) throw U.bad(400, 'That time has already passed.');
    if (!it.can_schedule) throw U.bad(400, 'This one cannot be given a time here.');
  } else if (body.when !== 'now' && it.can_schedule && it.goes_out_at && new Date(it.goes_out_at) > new Date()) at = new Date(it.goes_out_at);
  if (self) await log(db, e.id, me, 'self_approved', self.note, self.detail);

  if (at) {
    const r = await db.query(`UPDATE review_queue SET status = 'approved', goes_out_at = $2, approved_by = $3, approved_at = now(), fingerprint = $4, reason = NULL, due_told_at = NULL, updated_at = now()
                               WHERE id = $1 AND status IN ('waiting','failed') RETURNING id`, [e.id, at, me.id, it.fingerprint]);
    if (!r.rows.length) throw U.bad(409, 'Somebody else has just dealt with this. Reload.');
    const msg = me.cfg.autosend ? `Approved. It goes out ${U.niceWhen(at)}.` : `Approved for ${U.niceWhen(at)}. Wren’s own sending is off, so it will wait for “Send now”.`;
    await log(db, e.id, me, 'approved', msg, { goes_out_at: at });
    await closeTask(db, e, 'done', msg);
    return { ok: true, status: 'approved', goes_out_at: at, message: msg };
  }
  return execute(db, me, e, it, { confirm: !!body.confirm });
}

/** "Send now" on something approved for a time (or due while automatic sending is off). */
async function sendNow(db, me, id, body = {}) {
  const e = await load(db, me, id);
  if (e.status !== 'approved' || e.own_schedule) throw U.bad(409, 'This one is not waiting to be sent from here.');
  const may = mayApprove(me, e); if (!may.ok) throw U.bad(403, may.why);
  const it = await itemFor(db, e);
  if (!it || it.fingerprint !== e.fingerprint) { await sync(db); throw U.bad(409, 'It changed after it was approved. Read it again.'); }
  return execute(db, me, e, it, { confirm: !!body.confirm });
}

async function takeBack(db, me, id) {
  const e = await load(db, me, id);
  const pack = e.kind === 'whatsnew_pack';
  if (e.status !== 'approved' || (e.own_schedule && !pack)) throw U.bad(409, e.kind === 'signoff' ? 'Take the tick back on the pack’s own page.' : 'Nothing to take back.');
  const may = mayApprove(me, e); if (!may.ok) throw U.bad(403, may.why);
  const it = await itemFor(db, e); if (!it) throw U.bad(409, 'It has already gone.');
  await db.query(`UPDATE review_queue SET status = 'waiting', approvals = '{}'::jsonb, approved_by = NULL, approved_at = NULL, fingerprint = NULL, due_told_at = NULL, reason = NULL, updated_at = now() WHERE id = $1`, [e.id]);
  e.status = 'waiting';
  await ensureTask(db, e, it, me.cfg);
  await log(db, e.id, me, 'taken_back');
  return { ok: true, status: 'waiting', message: 'Taken back. Nothing will go out.' };
}

async function edit(db, me, id, body = {}, { noKick = false } = {}) {
  const e = await load(db, me, id);
  if (!['waiting', 'failed', 'approved', 'sent_back'].includes(e.status)) throw U.bad(409, 'It cannot be changed now.');
  if (!me.owner && e.owner_only) throw U.bad(403, 'Only the owner can change this.');
  const ad = A.byKind.get(e.kind);
  const it = await itemFor(db, e); if (!it) throw U.bad(409, 'It is no longer waiting where it was.');
  if (!body.fingerprint || body.fingerprint !== it.fingerprint) throw U.bad(409, 'It has changed since you opened it. Open it again before editing.', { stale: true });
  const before = await ad.fields(db, e.ref);
  if (!Array.isArray(before)) throw U.bad(409, before.note);
  const patch = {};
  for (const f of before) if (body[f.key] != null) patch[f.key] = String(body[f.key]);
  const changed = before.filter((f) => patch[f.key] != null && patch[f.key] !== f.value);
  if (!changed.length) return { ok: true, changed: [] };
  await ad.edit(db, e.ref, patch, ctxFor(me));
  await clearQwen(db, e.id);   // b755: new words, a fresh check
  await log(db, e.id, me, 'edited', changed.map((f) => f.label).join(', '), { before: Object.fromEntries(changed.map((f) => [f.key, f.value])), after: Object.fromEntries(changed.map((f) => [f.key, patch[f.key]])) });
  if (e.status !== 'waiting') {
    await db.query(`UPDATE review_queue SET status = 'waiting', approvals = '{}'::jsonb, approved_by = NULL, approved_at = NULL, fingerprint = NULL, reason = 'Edited: read it and approve.', updated_at = now() WHERE id = $1`, [e.id]);
    e.status = 'waiting';
    const now = await itemFor(db, e); if (now) await ensureTask(db, e, now, me.cfg);
  } else await db.query(`UPDATE review_queue SET approvals = '{}'::jsonb, fingerprint = NULL WHERE id = $1`, [e.id]);
  await sync(db);
  if (!noKick) kickQwen(db);
  return { ok: true, changed: changed.map((f) => f.key) };
}

const note_ = (v, what) => { const t = String(v || '').trim().slice(0, 1000); if (!t) throw U.bad(400, what); return t; };
async function sendBack(db, me, id, body = {}) {
  const e = await load(db, me, id);
  if (!['waiting', 'failed', 'approved', 'sent_back'].includes(e.status) || (e.status === 'approved' && e.own_schedule && e.kind !== 'whatsnew_pack')) throw U.bad(409, 'It cannot be sent back now.');
  const note = note_(body.note, 'Say what needs changing.');
  const it = await itemFor(db, e); if (!it) throw U.bad(409, 'It is no longer waiting where it was.');
  const byClaude = /claude|wren/i.test(it.made_by || '');
  await db.query(`UPDATE review_queue SET status = 'sent_back', reason = $2, fingerprint = $3, approvals = '{}'::jsonb, approved_by = NULL, approved_at = NULL, updated_at = now() WHERE id = $1`, [e.id, note, it.fingerprint]);
  let claudeTask = null;
  if (byClaude) {
    const n = (await db.query(`SELECT count(*)::int AS n FROM review_events WHERE entry_id = $1 AND action = 'sent_back'`, [e.id])).rows[0].n + 1;
    const how = e.kind === 'document' ? `Then: scripts/review update ${e.ref} --file <new words> --note "what changed" (it comes back for approval).`
      : 'Change it where it lives; it comes back to the queue by itself once the content changes.';
    const { rows } = await db.query(
      `INSERT INTO tasks (title, description, status, priority, owner_staff_id, created_by, source, source_ref, category, action_kind, mode, tags, area, created_at, updated_at)
       VALUES ($1,$2,'open','medium',$3,$4,'review',$5,'nursery','claude','quick',ARRAY['review','for-claude'],$6,now(),now())
       ON CONFLICT (source_ref) WHERE source = 'review' DO UPDATE SET description = EXCLUDED.description, status = 'open', updated_at = now() RETURNING id`,
      [`Changes wanted: ${it.task_title}`.slice(0, 200), `${me.name} sent it back from the review queue (${taskLink(e.id)}):\n${note}\n\n${how}`, OWNER, me.id, `back:${e.id}:${n}`, AREA[e.audience]]);
    claudeTask = rows[0].id;
    await closeTask(db, e, 'cancelled', `Sent back to Claude (task ${claudeTask}).`);
  } else if (e.task_id && e.kind !== 'signoff') {
    // a person made it: Wren messages nobody by itself, so it stays on the list as "waiting"
    await db.query(`UPDATE tasks SET action_kind = 'waiting', updated_at = now() WHERE id = $1`, [e.task_id]);
    await db.query('INSERT INTO task_comments (task_id, author_id, author_name, body, created_at) VALUES ($1,$2,$3,$4,now())', [e.task_id, me.id, me.name, `Sent back: ${note}`]);
  }
  await log(db, e.id, me, 'sent_back', note, claudeTask ? { claude_task: claudeTask } : null);
  return { ok: true, status: 'sent_back', claude_task: claudeTask,
    message: claudeTask ? `Sent back. It is task ${claudeTask} for Claude.` : `Sent back. Wren has not messaged anyone: tell ${it.made_by || 'whoever wrote it'}. It stays on your list as waiting.` };
}

async function notSending(db, me, id, body = {}) {
  const e = await load(db, me, id);
  if (!['waiting', 'failed', 'approved', 'sent_back'].includes(e.status) || (e.status === 'approved' && e.own_schedule && e.kind !== 'whatsnew_pack')) throw U.bad(409, 'It cannot be stopped from here now.');
  const may = mayApprove(me, e); if (!may.ok) throw U.bad(403, may.why);
  const reason = note_(body.reason, 'Give a short reason.');
  const ad = A.byKind.get(e.kind);
  const it = await itemFor(db, e);
  if (ad.reject && it) await ad.reject(db, e.ref, reason, ctxFor(me));
  const after = await itemFor(db, e);
  await db.query(`UPDATE review_queue SET status = 'not_sending', reason = $2, fingerprint = $3, approvals = '{}'::jsonb, approved_by = NULL, approved_at = NULL, updated_at = now() WHERE id = $1`,
    [e.id, reason, after ? after.fingerprint : it ? it.fingerprint : e.fingerprint]);
  // 'cancelled', never 'done': a publisher waiting on this task must not read a refusal as a yes
  if (e.task_id && e.kind !== 'signoff') await db.query(`UPDATE tasks SET status = 'cancelled', completed_at = NULL, completion_note = $2, updated_at = now() WHERE id = $1`, [e.task_id, `Not sending: ${reason}`.slice(0, 500)]);
  await log(db, e.id, me, 'not_sending', reason);
  return { ok: true, status: 'not_sending', message: ad.reject ? 'Not sending. Removed where it was waiting.' : 'Not sending. It stays where it is, unsent, and has left the queue.' };
}

async function pass(db, me, id, body = {}) {
  const e = await load(db, me, id);
  if (!['waiting', 'failed', 'sent_back'].includes(e.status)) throw U.bad(409, 'Only something still waiting can be passed on.');
  const to = body.to === 'clare' ? 'clare' : body.to === 'toby' ? 'toby' : null;
  if (!to) throw U.bad(400, 'Pass it to the owner or the office manager.');
  if (to === 'clare' && (e.owner_only || !me.cfg.clare)) throw U.bad(403, 'This one stays with the owner.');
  const staffId = to === 'clare' ? me.cfg.clare : OWNER;
  if (to === 'clare' && !(await maySee(db, { id: staffId, owner: false }, e))) throw U.bad(403, 'It is in a mailbox the office manager has not been given.');
  await db.query(`UPDATE review_queue SET needs = $2, status = 'waiting', approvals = '{}'::jsonb, reminded_at = NULL, updated_at = now() WHERE id = $1`, [e.id, to]);
  if (e.task_id && e.kind !== 'signoff') await db.query(`UPDATE tasks SET owner_staff_id = $2, action_kind = 'decide', updated_at = now() WHERE id = $1`, [e.task_id, staffId]);
  const note = String(body.note || '').trim().slice(0, 1000);
  await log(db, e.id, me, 'passed', `To ${personName(me.cfg, staffId)}${note ? ': ' + note : ''}`);
  const held = to === 'clare' && e.audience === 'families' && !me.cfg.clareFamilies;
  return { ok: true, message: `Passed to ${personName(me.cfg, staffId)}.${held ? ' She can read and edit it; the approval of anything to families stays with you.' : ''}` };
}

// ── the sweep: keep the queue fresh, send what is due, one gentle reminder ───
async function sweep(db, ctx = {}) {
  const now = ctx.now || new Date();
  const cfg = await config(db);
  if (!cfg.sweep) return { skipped: 'off' };
  await sync(db);
  const out = { sent: 0, held: 0, reminded: 0 };
  if (!ctx.noQwen) { try { out.qwen = await qwenPass(db); } catch (err) { console.error('[review-queue] qwen pass:', err.message); } }
  const tell = [];
  const { rows: due } = await db.query(`SELECT * FROM review_queue WHERE status = 'approved' AND NOT own_schedule AND goes_out_at IS NOT NULL AND goes_out_at <= $1 ORDER BY goes_out_at`, [now]);
  for (const e of due) {
    if (!cfg.autosend) { if (!e.due_told_at) tell.push({ e, line: `approved and due: ${e.title}`, col: 'due_told_at' }); continue; }
    try {
      const approver = e.approved_by || OWNER;
      const me = await accessFor(db, { id: approver });
      const it = await itemFor(db, e);
      if (!me || !mayApprove(me, e).ok || !it || it.fingerprint !== e.fingerprint) { out.held++; continue; }   // sync puts a changed one back to waiting
      await execute(db, me, e, it, {});
      out.sent++;
    } catch (err) { out.held++; console.error('[review-queue] due send', e.id, err.message); }
  }
  const { rows: soon } = await db.query(
    `SELECT * FROM review_queue WHERE status IN ('waiting','failed') AND reminded_at IS NULL AND goes_out_at IS NOT NULL AND goes_out_at <= $1::timestamptz + interval '2 hours'
        AND COALESCE(needs, source_needs, 'toby') <> 'clare' ORDER BY goes_out_at`, [now]);
  for (const e of soon) tell.push({ e, line: `waiting for your yes: ${e.title}`, col: 'reminded_at' });
  const hour = U.londonHour(now), today = U.londonYmd(now);
  if (tell.length && hour >= 7 && hour < 20 && (await U.setting(db, 'review_last_reminder', '')) !== today) {
    // one message, once a day at most, and each item is only ever mentioned once
    const text = `📝 To review (${tell.length}):\n${tell.slice(0, 3).map((t) => '• ' + t.line).join('\n')}${tell.length > 3 ? `\n…and ${tell.length - 3} more` : ''}\nRoost → To review. Nothing goes out until you say.`;
    if (ctx.telegram) await ctx.telegram(text);
    else await require('../notifications').sendTelegramNow({ text, parse_mode: null, link: '/to-review.html' });
    for (const t of tell) await db.query(`UPDATE review_queue SET ${t.col === 'reminded_at' ? 'reminded_at' : 'due_told_at'} = now() WHERE id = $1`, [t.e.id]);
    await db.query(`INSERT INTO settings (key, value) VALUES ('review_last_reminder', $1) ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = now()`, [today]);
    out.reminded = tell.length;
  }
  return out;
}
let timer = null;
function startSweep(getPool) {
  module.exports.running = true;   // workflows: at a nursery with this queue, anything outward is approved here
  if (timer) return;
  let last = '';
  const go = () => sweep(getPool()).then(() => { last = ''; }).catch((e) => { if (e.code !== '42P01' && e.message !== last) console.error('[review-queue] sweep:', e.message); last = e.message; });
  setTimeout(go, 90 * 1000).unref();
  timer = setInterval(go, 5 * 60 * 1000); timer.unref();
}

module.exports = { OWNER, config, accessFor, maySee, mayApprove, collect, sync, list, summary, detail, approve, sendNow, takeBack, edit, sendBack, notSending, pass, sweep, startSweep, setTransport, stubbed,
  qwenOf, wordsOf, checkEntry, qwenPass, qwenCheck, useQwen, checkSendItem, authorSend, setAutoKick };
