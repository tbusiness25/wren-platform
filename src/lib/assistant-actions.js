'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getPool } = require('../db/pool');

const SPOOL = process.env.ASSISTANT_QUEUE_DIR || '/app/data/assistant-queue';
const KINDS = ['staff_notice', 'ticket_fixed', 'fix_build', 'ship', 'article_draft', 'family_message_draft', 'report'];
const BUG_SOURCES = ['staff-app', 'parent-app', 'getwren', 'manual'];

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const slugify = (s) => clip(s, 60).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'fix';

/**
 * review b618 (b621): the two host actions (fix_build, ship) need ops/assistant-queue/worker.js running on the
 * host. It is not installed anywhere yet, so without this switch a confirmed card would say "Started" and
 * wait for ever. Off unless the server is started with ASSISTANT_QUEUE_ENABLED=1 (set it when the worker is installed).
 */
const queueEnabled = () => process.env.ASSISTANT_QUEUE_ENABLED === '1';
const QUEUE_OFF = 'The build queue is not switched on on this server, so I cannot queue a build or a ship from chat yet.';

/** Staff ids allowed to confirm actions: id 1 always, plus settings.assistant_action_staff_ids. */
async function actionStaffIds(db) {
  const ids = new Set([1]);
  try {
    const { rows } = await (db || getPool()).query(`SELECT value FROM settings WHERE key='assistant_action_staff_ids'`);
    const v = rows[0] ? JSON.parse(rows[0].value || '[]') : [];
    if (Array.isArray(v)) v.map(Number).filter((n) => Number.isInteger(n) && n > 0).forEach((n) => ids.add(n));
  } catch (_) { /* fail closed to id 1 */ }
  return ids;
}
async function canAct(user, db) {
  return !!user && (await actionStaffIds(db)).has(Number(user.id));
}

function parseBugKey(key) {
  const raw = String(key || '');
  const i = raw.lastIndexOf(':');
  if (i < 1) return null;
  const source = raw.slice(0, i); const id = Number(raw.slice(i + 1));
  if (!BUG_SOURCES.includes(source) || !Number.isInteger(id) || id <= 0) return null;
  return { source, id };
}

/** London wall-clock parts, for the Friday-afternoon rule. */
function londonNow(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', hour12: false,
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { weekday: p.weekday, hour: Number(p.hour) };
}
function shipBlockedNow(d) {
  const n = londonNow(d);
  return n.weekday === 'Fri' && n.hour >= 15;
}

// ── draft: validate + build the preview the card will show ────────────────────
const DRAFTERS = {
  async staff_notice(db, a) {
    const title = clip(a.title, 160); const body = clip(a.body, 4000);
    if (!title || !body) throw new Error('A notice needs a title and some text.');
    let audience = clip(a.audience || 'all', 80);
    const pinned = a.pinned === true || /^(true|yes|1)$/i.test(String(a.pinned || ''));
    const { resolveAudience } = require('../routes/staff-noticeboard');
    let count; let who;
    if (audience === 'all') {
      const { rows } = await db.query(`SELECT count(*)::int n FROM staff WHERE is_active=true AND role != 'parent' AND COALESCE(is_demo,false)=false`);
      count = rows[0].n; who = 'All staff';
    } else {
      const ids = await resolveAudience(db, audience);
      if (ids === null) throw new Error(`I do not know the audience "${audience}". Use all, managers, room_leaders, or room:<room name>.`);
      if (!ids.length) throw new Error(`Nobody matches "${audience}".`);
      count = ids.length;
      who = audience === 'managers' ? 'Managers' : audience === 'room_leaders' ? 'Room leaders and managers' : `Staff in ${audience.slice(5)}`;
    }
    return {
      payload: { title, body, audience, pinned },
      preview: { heading: 'Post a staff notice', who, recipient_count: count, title, text: body, pinned,
        effect: `Posts to the staff noticeboard. ${count} ${count === 1 ? 'person sees' : 'people see'} the pop-up next time they open Wren.`, confirm_label: 'Post notice' },
    };
  },

  async ticket_fixed(db, a) {
    const k = parseBugKey(a.key);
    if (!k) throw new Error('That is not a ticket key. Keys look like staff-app:74.');
    const { rows } = await db.query(`SELECT title, status FROM reports_inbox WHERE source=$1 AND source_id=$2`, [k.source, k.id]);
    if (!rows.length) throw new Error(`There is no ticket ${a.key}.`);
    const note = clip(a.note, 2000);
    return {
      payload: { key: `${k.source}:${k.id}`, note },
      preview: { heading: 'Mark a ticket fixed', title: `${k.source}:${k.id} — ${clip(rows[0].title, 140)}`, text: note || '(no note)',
        rows: [{ ticket: `${k.source}:${k.id}`, from: rows[0].status, to: 'fixed' }],
        effect: 'Sets the ticket to Fixed and saves the note. The person who reported it is not messaged.', confirm_label: 'Mark fixed' },
    };
  },

  async fix_build(db, a) {
    if (!queueEnabled()) throw new Error(QUEUE_OFF);
    const title = clip(a.title, 120); const brief = clip(a.brief, 12000);
    if (!title || brief.length < 40) throw new Error('A fix build needs a title and a brief that says what is wrong and what done looks like.');
    const runner = a.runner === 'opencode' ? 'opencode' : 'claude';
    const date = new Date().toISOString().slice(0, 10);
    const file = `${date}-${slugify(title)}.md`;
    return {
      payload: { title, brief, runner, file },
      preview: { heading: 'Queue a fix build (dev only)', title, text: brief, file: `ladn-ready/queue/${file}`, runner,
        effect: `Writes the brief to ladn-ready/queue and starts the dev-only ${runner === 'opencode' ? 'local-model' : 'Claude'} runner. It builds on dev :3015 only and never deploys. I will post its NOTES here when it finishes.`,
        confirm_label: 'Start the build' },
    };
  },

  async ship(db, a) {
    if (!queueEnabled()) throw new Error(QUEUE_OFF);
    const note = clip(a.note, 400);
    if (shipBlockedNow()) throw new Error('It is after 15:00 on a Friday. I do not ship then — ask again on Monday, or deploy by hand.');
    return {
      payload: { note },
      preview: { heading: 'Ship dev to production', title: 'Ship it', text: note || 'Ship what has been reviewed on dev.',
        effect: 'Runs the ship script on the host: ship worktree from release → build → boot test on wren_dev → swap → smoke test → rollback if the smoke test fails. Refused after 15:00 on Fridays.',
        confirm_label: 'Ship to production', danger: true },
    };
  },

  async article_draft(db, a) {
    const title = clip(a.title, 200); const body = clip(a.body, 12000);
    if (!title || body.length < 80) throw new Error('An article needs a title and the article text.');
    let src = clip(a.source_url, 600);
    if (src && !/^https?:\/\//i.test(src)) src = '';
    const srcTitle = clip(a.source_title, 200);
    return {
      payload: { title, body, source_url: src, source_title: srcTitle },
      preview: { heading: 'Save an article draft', title, text: body, source: src ? { url: src, title: srcTitle || src } : null,
        effect: 'Saves a DRAFT newsletter with this article as its one section. Nothing is sent or published — you finish it in Roost → Newsletter.', confirm_label: 'Save draft' },
    };
  },

  // b657 — a PDF report written by the local model. The registry (which kinds, who may, what the card says)
  // lives in assistant-reports.js; owner-only kinds are refused there for anyone but the owner.
  async report(db, a, user) {
    return require('./assistant-reports').describe(db, a, user);
  },

  async family_message_draft(db, a) {
    const text = clip(a.body, 4000);
    if (!text) throw new Error('There is no message text.');
    return {
      payload: { subject: clip(a.subject, 200), body: text },
      preview: { heading: 'Draft for a family (not sent)', title: clip(a.subject, 200) || 'Message draft', text,
        effect: 'Draft only. I cannot send messages to families — copy it into Messages yourself if you want to send it.', confirm_label: null },
    };
  },
};

async function draft(kind, args, { user, chatId, db }) {
  if (!KINDS.includes(kind)) throw new Error(`unknown action ${kind}`);
  db = db || getPool();
  const { payload, preview } = await DRAFTERS[kind](db, args || {}, user);
  const { rows } = await db.query(
    `INSERT INTO assistant_actions (chat_id, staff_id, kind, payload, preview) VALUES ($1,$2,$3,$4,$5)
     RETURNING id, kind, status, preview, created_at`,
    [chatId || null, user.id, kind, JSON.stringify(payload), JSON.stringify(preview)]);
  return rows[0];
}

// ── execute: runs the STORED payload ─────────────────────────────────────────────
const EXECUTORS = {
  async staff_notice(db, p, user) {
    const nb = require('../routes/staff-noticeboard');
    let ids = null;
    if (p.audience !== 'all') {
      ids = await nb.resolveAudience(db, p.audience);
      if (!ids || !ids.length) throw new Error('Nobody matches that audience any more.');
    }
    const post = await nb.createPost(db, { title: p.title, body: p.body, authorStaffId: user.id, pinned: !!p.pinned, recipientStaffIds: ids });
    return { post_id: Number(post.id), recipient_count: post.recipient_count, open: '/staff-notices.html' };
  },

  async ticket_fixed(db, p, user) {
    const k = parseBugKey(p.key);
    const { rows: found } = await db.query(`SELECT status FROM reports_inbox WHERE source=$1 AND source_id=$2`, [k.source, k.id]);
    if (!found.length) throw new Error('That ticket has gone.');
    // Same upsert shape as PATCH /api/bugs/:key — status and notes only.
    await db.query(
      `INSERT INTO reports_triage (source, source_id, status, notes, fixed_at, updated_at, updated_by)
       VALUES ($1,$2,'fixed',$3, now(), now(), $4)
       ON CONFLICT (source, source_id) DO UPDATE SET
         status='fixed',
         notes = CASE WHEN $3 = '' THEN reports_triage.notes
                      ELSE concat_ws(E'\n', NULLIF(reports_triage.notes,''), $3) END,
         fixed_at = COALESCE(reports_triage.fixed_at, now()), updated_at = now(), updated_by = $4`,
      [k.source, k.id, p.note || '', user.id]);
    return { key: p.key, was: found[0].status, now: 'fixed' };
  },

  async article_draft(db, p) {
    const n = new Date(); const y = n.getMonth() >= 8 ? n.getFullYear() : n.getFullYear() - 1;
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const { rows: [nl] } = await client.query(
        `INSERT INTO newsletters (title, term, academic_year, subject, status) VALUES ($1::text,'',$2,$1::text,'draft') RETURNING id`,
        [`Article draft: ${p.title}`.slice(0, 250), `${y}-${y + 1}`]);
      const credit = p.source_url ? `\n\nSource: ${p.source_title || p.source_url} — ${p.source_url}` : '';
      const { rows: [sec] } = await client.query(
        `INSERT INTO newsletter_sections (newsletter_id, section_type, title, raw_notes, ai_draft, metadata, section_order)
         VALUES ($1,'text',$2,$3,$4,$5,0) RETURNING id`,
        [nl.id, p.title.slice(0, 250), p.source_url ? `From ${p.source_url}` : '', p.body + credit,
          JSON.stringify({ made_by: 'wren-assistant', source_url: p.source_url || null, source_title: p.source_title || null })]);
      await client.query('COMMIT');
      return { newsletter_id: nl.id, section_id: sec.id, status: 'draft', open: '/admin/comms/newsletter' };
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  },

  // b657 — adds a row to assistant_report_jobs; the worker in this process writes the report and posts the
  // PDF into the chat. Stays 'running' until then. The permission is checked again here, on the stored kind.
  async report(db, p, user, action) {
    return require('./assistant-reports').enqueue(db, p, user, action);
  },

  // The two host actions only ever write a DATA file. The host worker reads `kind`
  // and runs its own fixed command for it; no field in here is executed.
  async fix_build(db, p, user, action) {
    if (!queueEnabled()) throw new Error(QUEUE_OFF);
    return spool(action.id, { kind: 'fix_build', action_id: Number(action.id), title: p.title, file: p.file, runner: p.runner, brief: p.brief, requested_by: user.id });
  },
  async ship(db, p, user, action) {
    if (!queueEnabled()) throw new Error(QUEUE_OFF);
    if (shipBlockedNow()) throw new Error('It is after 15:00 on a Friday. Not shipping.');
    return spool(action.id, { kind: 'ship', action_id: Number(action.id), note: p.note, requested_by: user.id });
  },
};

function spool(id, body) {
  fs.mkdirSync(SPOOL, { recursive: true });
  const name = `request-${id}.json`;
  const tmp = path.join(SPOOL, `.${name}.${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmp, JSON.stringify(Object.assign({ requested_at: new Date().toISOString() }, body), null, 2), { mode: 0o640 });
  fs.renameSync(tmp, path.join(SPOOL, name));
  return { queued: true, spool_file: name, _running: true };
}

/** What the host worker has written back for a spooled action, if anything. */
function spoolStatus(id) {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(SPOOL, `status-${Number(id)}.json`), 'utf8'));
    let notes = null;
    try { notes = fs.readFileSync(path.join(SPOOL, `notes-${Number(id)}.md`), 'utf8').slice(0, 20000); } catch (_) { /* not yet */ }
    return { state: String(st.state || ''), detail: clip(st.detail, 600), finished_at: st.finished_at || null, notes };
  } catch (_) { return null; }
}

/**
 * Confirm a drafted action. Atomic claim (drafted → confirmed) so a double tap
 * cannot run it twice.
 */
async function confirm(id, user, db) {
  db = db || getPool();
  if (!(await canAct(user, db))) { const e = new Error('You are not on the list of people who can confirm actions.'); e.status = 403; throw e; }
  const { rows } = await db.query(
    `UPDATE assistant_actions SET status='confirmed', confirmed_by=$2, confirmed_at=now()
      WHERE id=$1 AND status='drafted' AND staff_id=$2 RETURNING *`, [id, user.id]);
  if (!rows.length) { const e = new Error('That action is not waiting for a confirm (already done, cancelled, or not yours).'); e.status = 409; throw e; }
  const action = rows[0];
  if (!EXECUTORS[action.kind]) {
    await db.query(`UPDATE assistant_actions SET status='failed', result=$2, done_at=now() WHERE id=$1`, [id, JSON.stringify({ error: 'this kind cannot be confirmed' })]);
    const e = new Error('That kind of draft cannot be confirmed — it is a draft only.'); e.status = 400; throw e;
  }
  try {
    const result = await EXECUTORS[action.kind](db, action.payload, user, action);
    const running = !!result._running; delete result._running;
    const { rows: [done] } = await db.query(
      `UPDATE assistant_actions SET status=$2, result=$3, done_at=CASE WHEN $2='done' THEN now() END WHERE id=$1
       RETURNING id, kind, status, preview, result, confirmed_by, confirmed_at, done_at`,
      [id, running ? 'running' : 'done', JSON.stringify(result)]);
    return done;
  } catch (e) {
    await db.query(`UPDATE assistant_actions SET status='failed', result=$2, done_at=now() WHERE id=$1`, [id, JSON.stringify({ error: e.message })]);
    throw e;
  }
}

async function cancel(id, user, db) {
  db = db || getPool();
  const { rows } = await db.query(
    `UPDATE assistant_actions SET status='cancelled', done_at=now() WHERE id=$1 AND status='drafted' AND staff_id=$2 RETURNING id, kind, status, preview`,
    [id, user.id]);
  return rows[0] || null;
}

// ── read-only lookups: counts, never row text ───────────────────────────────────
const LOOKUPS = {
  children_in_today: `SELECT r.name AS room, count(*)::int AS children_in
      FROM attendance a JOIN children c ON c.id = a.child_id LEFT JOIN rooms r ON r.id = c.room_id
     WHERE a.date = CURRENT_DATE AND a.sign_in_time IS NOT NULL AND a.sign_out_time IS NULL AND COALESCE(a.absent,false)=false
     GROUP BY r.name ORDER BY r.name`,
  children_on_roll: `SELECT r.name AS room, count(*)::int AS on_roll FROM children c LEFT JOIN rooms r ON r.id = c.room_id
     WHERE c.is_active = true AND (c.leave_date IS NULL OR c.leave_date >= CURRENT_DATE) GROUP BY r.name ORDER BY r.name`,
  staff_in_today: `SELECT count(*)::int AS staff_clocked_in FROM (
       SELECT DISTINCT ON (staff_id) staff_id, event_type FROM staff_clock_events
        WHERE event_time::date = CURRENT_DATE ORDER BY staff_id, event_time DESC) x WHERE event_type = 'clock_in'`,
  leave_requests_waiting: `SELECT count(*)::int AS waiting FROM absence_requests WHERE status = 'pending'`,
  staff_off_today: `SELECT count(DISTINCT staff_id)::int AS staff_off FROM absence_requests
     WHERE status = 'approved' AND CURRENT_DATE BETWEEN start_date AND end_date`,
  open_tasks: `SELECT count(*)::int AS open, count(*) FILTER (WHERE due_date < CURRENT_DATE)::int AS overdue FROM tasks WHERE status = 'open'`,
  bug_reports: `SELECT status, count(*)::int AS n FROM reports_inbox GROUP BY status ORDER BY status`,
  newsletter_drafts: `SELECT count(*)::int AS drafts FROM newsletters WHERE status = 'draft'`,
};
async function lookup(what, db) {
  const sql = LOOKUPS[what];
  if (!sql) return { error: `I can look up: ${Object.keys(LOOKUPS).join(', ')}.` };
  const { rows } = await (db || getPool()).query(sql);
  return { what, as_of: new Date().toISOString(), rows };
}

/** Bug reports for the model: title, status, area, page — never the reporter's name or email. */
async function listBugReports(status, db) {
  const st = ['new', 'triaged', 'in_progress', 'fixed', 'wont_fix'].includes(status) ? [status] : ['new', 'triaged'];
  const { rows } = await (db || getPool()).query(
    `SELECT key, title, status, severity, area, report_type, to_char(created_at,'YYYY-MM-DD') AS reported
       FROM reports_inbox WHERE status = ANY($1) ORDER BY created_at DESC LIMIT 40`, [st]);
  return { count: rows.length, reports: rows.map((r) => Object.assign(r, { title: clip(r.title, 140) })) };
}
async function openBugReport(key, db) {
  const k = parseBugKey(key);
  if (!k) return { error: 'Keys look like staff-app:74.' };
  const { rows } = await (db || getPool()).query(
    `SELECT key, title, body, status, severity, area, report_type, page_path, notes, has_screenshot,
            to_char(created_at,'YYYY-MM-DD') AS reported, (reporter_staff_id IS NOT NULL) AS from_staff
       FROM reports_inbox WHERE source=$1 AND source_id=$2`, [k.source, k.id]);
  if (!rows.length) return { error: `There is no ticket ${key}.` };
  const r = rows[0];
  return Object.assign(r, { title: clip(r.title, 200), body: clip(r.body, 3000), notes: clip(r.notes, 1500) });
}

module.exports = {
  KINDS, LOOKUPS, draft, confirm, cancel, canAct, actionStaffIds, lookup, listBugReports, openBugReport,
  spoolStatus, shipBlockedNow, londonNow, parseBugKey, SPOOL, queueEnabled,
};
