'use strict';
const tb = require('../lib/task-board');
const K = require('../lib/board-kanban');
const BS = require('../lib/board-signoff');
const BG = require('../lib/board-guard');
const { getPool } = require('../db/pool');
const { recordAudit } = require('../utils/audit');

const OWNER = 1;
const clip = (v, n) => String(v == null ? '' : v).slice(0, n);
const day = (d) => (d ? new Date(d).toLocaleDateString('en-CA', { timeZone: 'Europe/London' }) : null);
const bad = (status, message, code) => Object.assign(new Error(message), { status, code });

const CARD_COLS = ['id', 'title', 'status', 'stuck_kind', 'priority', 'due_date', 'hard_deadline', 'area', 'action_kind', 'tags', 'source', 'owner_staff_id', 'created_by', 'created_at', 'completed_at',
  'archived_at', 'claude_state', 'board_status', 'board_kind', 'board_reason', 'board_wake_at', 'board_changed_at'];
const FULL_COLS = [...CARD_COLS, 'description', 'context', 'background', 'done_looks_like', 'completion_note', 'parent_task_id', 'linked_to', 'linked_id', 'board_block_kind', 'board_failures'];
const cols = (alias, list) => list.map((c) => `${alias}.${c}`).join(', ');

const BOARD_SQL = `
  WITH c AS (SELECT ${cols('t', CARD_COLS)} FROM tasks t
              WHERE t.archived_at IS NULL AND t.parent_task_id IS NULL
                AND (t.status IN ('open','in_progress') OR (t.status = 'done' AND t.completed_at > now() - interval '${K.DONE_DAYS} days'))
                AND ${tb.SCOPE_SQL}
              ORDER BY LEAST(t.due_date, t.hard_deadline) ASC NULLS LAST, (CASE t.priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END), t.id DESC LIMIT 3000)
  SELECT ${cols('c', CARD_COLS)}, a.ids AS who, n.n AS notes, b.version AS brief_v, b.private_to AS brief_private, b.what_this_is AS brief_line, b.drafts AS brief_drafts, b.options AS brief_options,
         k.n AS subs, k.done AS subs_done, (y.task_id IS NOT NULL) AS pending_yes
    FROM c
    LEFT JOIN (SELECT task_id, array_agg(staff_id ORDER BY id) AS ids FROM task_assignees WHERE status <> 'done' GROUP BY task_id) a ON a.task_id = c.id
    LEFT JOIN (SELECT task_id, count(*)::int AS n FROM task_comments GROUP BY task_id) n ON n.task_id = c.id
    LEFT JOIN (SELECT parent_task_id, count(*)::int AS n, count(*) FILTER (WHERE status = 'done')::int AS done FROM tasks
                WHERE parent_task_id IS NOT NULL AND archived_at IS NULL AND status <> 'cancelled' GROUP BY 1) k ON k.parent_task_id = c.id
    LEFT JOIN (SELECT DISTINCT ON (task_id) task_id, version, private_to, what_this_is, jsonb_array_length(drafts) AS drafts, jsonb_array_length(options) AS options
                 FROM task_briefs ORDER BY task_id, version DESC) b ON b.task_id = c.id
    LEFT JOIN (SELECT DISTINCT task_id FROM absence_cover_plans WHERE task_id IS NOT NULL AND status = 'waiting_lead' AND plan IS NOT NULL AND decided_at IS NULL) y ON y.task_id = c.id
   ORDER BY LEAST(c.due_date, c.hard_deadline) ASC NULLS LAST, (CASE c.priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END), c.id DESC`;

/** One card on the board, as small as it can be: the page holds every one of them. */
function lean(r, me) {
  const col = K.columnOf(r);
  if (!col) return null;
  const mine = r.brief_private == null || Number(r.brief_private) === me;
  const who = (r.who || []).map(Number);
  if (!who.length && r.owner_staff_id) who.push(Number(r.owner_staff_id));
  const due = r.hard_deadline || r.due_date;
  const o = { id: r.id, t: r.title, c: col, w: who, a: r.area || null, k: r.action_kind || null, p: r.priority };
  if (due) o.d = day(due);
  if (r.hard_deadline) o.h = 1;
  if (r.status === 'in_progress' && col === 'todo') o.s = 1;
  if (r.board_status === 'running') o.run = 1;
  if (r.board_kind) o.bk = r.board_kind;
  if (r.action_kind === 'claude' || r.claude_state) o.cl = 1;
  if (r.notes) o.n = r.notes;
  if (r.subs) o.sub = [r.subs_done, r.subs];
  if (r.board_reason && (col === 'waiting' || r.board_kind === 'person_only')) o.r = clip(r.board_reason, 200);
  if (r.board_status === 'scheduled' && r.board_wake_at) o.wake = day(r.board_wake_at);
  if (r.brief_v && mine) { o.b = clip(r.brief_line, 170); if (r.brief_drafts) o.bd = r.brief_drafts; if (r.brief_options) o.bo = r.brief_options; }
  if (Array.isArray(r.tags) && r.tags.includes('inbox')) o.inbox = 1;
  if (r.status === 'done') o.done = day(r.completed_at);
  return o;
}

module.exports = function attach(router, { members, oneCard, moveCard, comment, staffRow, firstName }) {
  const v2 = (fn, { off = false } = {}) => async (req, res) => {
    try {
      const db = getPool();
      if (!(await K.ready(db))) return res.status(503).json({ error: 'not_ready', message: 'The new board has not been set up on this system yet.' });
      const s = await K.settings(db);
      if (!s.board && !off) return res.status(409).json({ error: 'off', message: 'The new board is switched off.' });
      res.setHeader('Cache-Control', 'no-store');
      await fn(req, res, db, s, Number(req.user.id));
    } catch (e) {
      if (!e.status) console.error('[task-board v2]', req.method, req.path, e.message);
      res.status(e.status || 500).json({ error: e.status ? (e.code || 'refused') : 'server', message: e.status ? e.message : 'Something went wrong. Nothing was changed.' });
    }
  };
  async function scoped(db, req, id) {
    const { rows: [t] } = await db.query(`SELECT ${cols('t', FULL_COLS)} FROM tasks t WHERE t.id = $2 AND t.archived_at IS NULL AND ${tb.SCOPE_SQL}`, [req._boardIds, parseInt(id, 10) || 0]);
    if (!t) throw bad(404, 'That card is not on your board.');
    return t;
  }
  const columnsFor = (s) => K.COLUMNS.filter((c) => c.key !== 'assistant' || s.assistant);
  const planWaiting = async (db, id) => { try { return (await db.query(`SELECT id FROM absence_cover_plans WHERE task_id = $1 AND status = 'waiting_lead' AND plan IS NOT NULL AND decided_at IS NULL LIMIT 1`, [id])).rows.length > 0; } catch (_) { return false; } };

  router.get('/board', v2(async (req, res, db, s, me) => {
    if (!s.board) return res.json({ enabled: false, can_settings: me === OWNER });
    const { rows } = await db.query(BOARD_SQL, [req._boardIds]);
    const cards = rows.map((r) => lean(r, me)).filter(Boolean);
    if (!s.assistant) cards.forEach((c) => { if (c.c === 'assistant') c.c = 'todo'; });
    const mem = await members(db), people = new Map(mem.map((m) => [m.id, m]));
    const other = [...new Set(cards.flatMap((c) => c.w))].filter((id) => !people.has(id));
    if (other.length) {
      const r = await db.query('SELECT id, first_name, last_name FROM staff WHERE id = ANY($1::int[])', [other]);
      r.rows.forEach((p) => people.set(Number(p.id), { id: Number(p.id), first_name: firstName(p), initials: tb.initials(p.first_name, p.last_name) }));
    }
    res.json({ enabled: true, me, assistant: s.assistant, can_settings: me === OWNER, columns: columnsFor(s), areas: K.AREAS, members: mem.map((m) => m.id), people: [...people.values()], done_days: K.DONE_DAYS, cards });
  }, { off: true }));

  // The Needs you list has its own page for deciding; here it is a line at the top of the sign-off column. Only while that list is on.
  router.get('/board/other', v2(async (req, res, db, s, me) => {
    const NY = require('../lib/needs-you');
    if (!(await NY.enabled(db))) return res.json({ items: [] });
    const { items } = await NY.list(db, me, { sources: ['mail', 'invoices', 'payroll', 'voicemail', 'certificates'], model: false });
    res.json({ items: items.map((i) => ({ key: i.key, title: i.title, why: i.why_now, deadline: i.deadline, link: '/needs-you.html' })) });
  }));

  router.get('/:id/card', v2(async (req, res, db, s, me) => {
    const t = await scoped(db, req, req.params.id);
    const A = require('../lib/board-agent');
    const [notes, history, subs, runs, waiting, text] = await Promise.all([
      db.query(`SELECT id, author_id, author_name, body, created_at FROM task_comments WHERE task_id = $1 ORDER BY id DESC LIMIT 30`, [t.id]),
      db.query(`SELECT action, actor_id, detail, created_at FROM task_history WHERE task_id = $1 AND action LIKE 'board_%' ORDER BY id DESC LIMIT 12`, [t.id]),
      db.query(`SELECT id, title, status FROM tasks WHERE parent_task_id = $1 AND archived_at IS NULL AND status <> 'cancelled' ORDER BY id LIMIT 30`, [t.id]),
      db.query(`SELECT started_at, ended_at, outcome, profile FROM task_board_runs WHERE task_id = $1 ORDER BY id DESC LIMIT 5`, [t.id]),
      planWaiting(db, t.id), A.allText(db, t),
    ]);
    t.pending_yes = waiting;
    const open = ['open', 'in_progress'].includes(t.status), no = BG.offLimits(t, text);
    let brief = await BS.latestBrief(db, t.id), hidden = false;
    if (brief && !BS.maySeeBrief(brief, me)) { brief = null; hidden = true; }
    let action = null;
    const link = open ? await BS.linkOf(db, t) : null;
    if (link && link.source) {
      const it = (await require('../lib/needs-you').list(db, me, { sources: [link.source], only: link.ref, model: false, includeSnoozed: true })).items[0];
      if (it) action = { source: it.source, ref_id: it.ref_id, title: it.title, facts: it.facts, ways: it.ways };
    } else if (link) action = { link: link.link, label: link.label };
    const col = K.columnOf(t), card = await oneCard(db, t.id);
    res.json({
      me, assistant: s.assistant, columns: columnsFor(s), areas: K.AREAS, members: await members(db), audiences: BS.AUDIENCES,
      card: { id: t.id, title: t.title, detail: t.description, done_looks_like: t.done_looks_like, column: !s.assistant && col === 'assistant' ? 'todo' : col, started: t.status === 'in_progress', status: t.status,
        area: t.area, action_kind: t.action_kind, due: day(t.hard_deadline || t.due_date), hard: !!t.hard_deadline, priority: t.priority, people: card.assignees, board_kind: t.board_kind, reason: t.board_reason,
        block_kind: t.board_block_kind, wake: day(t.board_wake_at), running: t.board_status === 'running', parent: t.parent_task_id, completed_on: day(t.completed_at), completion_note: t.completion_note,
        made_on: day(t.created_at), claude: t.action_kind === 'claude' || !!t.claude_state },
      brief: brief ? { version: brief.version, what_this_is: brief.what_this_is, background: brief.background, rules: brief.rules, options: brief.options, drafts: brief.drafts, missing: brief.missing, question: brief.question,
        private: brief.private_to != null, mark: brief.mark, mark_note: brief.mark_note, on: brief.created_at, model: brief.model } : null,
      brief_hidden: hidden, ways: open && col === 'signoff' && brief ? BS.waysOf(brief, { assistantOn: s.assistant && !no }) : [], action, off_limits: no ? no.why : null,
      notes: notes.rows.reverse().map((n) => ({ id: n.id, by: n.author_name || 'Wren', person: n.author_id != null, body: n.body, at: n.created_at })),
      history: history.rows, subs: subs.rows, runs: runs.rows,
    });
  }));

  // Drag on a computer, "Move to" on a phone: { column, note?, reason?, wake_on?, started? }
  router.post('/:id/place', v2(async (req, res, db, s, me) => {
    const t = await scoped(db, req, req.params.id), b = req.body || {}, to = String(b.column || '');
    t.pending_yes = await planWaiting(db, t.id);
    const from = K.columnOf(t), can = K.canPlace(from, to, { assistantOn: s.assistant });
    if (!can.ok) throw bad(409, can.why, 'cannot_place');
    const who = await staffRow(db, me), note = clip(String(b.note || '').trim(), 1000);
    if (to === 'assistant') {
      const no = BG.offLimits(t, `${await require('../lib/board-agent').allText(db, t)}\n${note}`);
      if (no) throw bad(409, no.why, 'off_limits');
    }
    let wake = null;
    if (to === 'waiting' && b.wake_on) {
      wake = new Date(`${b.wake_on}T07:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.wake_on)) || isNaN(wake) || wake <= new Date()) throw bad(400, 'Pick a date after today.');
    }
    await K.takeBack(db, t.id, 'moved by a person');
    if (to === 'done' || (to === 'todo' && b.started)) {
      const r = await moveCard(db, req, t, to === 'done' ? 'done' : 'doing', { note });
      if (r.error) throw bad(r.status || 400, r.error);
      await db.query(`UPDATE tasks SET board_status = $2, board_reason = NULL, board_block_kind = NULL, board_wake_at = NULL, board_changed_at = now() WHERE id = $1`, [t.id, to === 'done' ? null : 'todo']);
    } else {
      if (t.status === 'done') await db.query(`UPDATE task_assignees SET status = 'open', completed_at = NULL WHERE task_id = $1`, [t.id]).catch(() => {});
      const reason = to === 'waiting' ? clip(String(b.reason || note || '').trim(), 300) : '';
      const board = { sort: 'triage', todo: 'todo', assistant: 'ready', waiting: wake ? 'scheduled' : 'blocked' }[to];
      await db.query(`UPDATE tasks SET board_status = $2, board_reason = $3, board_block_kind = $4, board_wake_at = $5, board_failures = 0, board_changed_at = now(), stuck_kind = NULL, updated_at = now(),
          status = 'open', completed_at = NULL WHERE id = $1`, [t.id, board, reason || null, to === 'waiting' && !wake ? 'dependency' : null, wake]);
      const said = note || reason;
      if (from !== to || said) await comment(db, t.id, who, `${firstName(who)} ${from === to ? 'added a note' : 'moved this to ' + K.labelOf(to)}${said ? `: ${said}` : ''}`);
    }
    await K.hist(db, t.id, me, 'board_placed', { from, to });
    res.json({ ok: true, from, to });
  }));

  router.post('/:id/sort', v2(async (req, res, db, s, me) => {
    const t = await scoped(db, req, req.params.id), b = req.body || {};
    const area = b.area === undefined ? t.area : K.AREAS.includes(b.area) ? b.area : null;
    const kind = b.action_kind === undefined ? t.action_kind : ['do', 'decide', 'waiting'].includes(b.action_kind) ? b.action_kind : null;
    if (!area || !kind) throw bad(400, 'Choose an area and what is needed.');
    await db.query(`UPDATE tasks SET area = $2, action_kind = $3, board_status = CASE WHEN board_status = 'triage' THEN NULL ELSE board_status END, board_changed_at = now(), updated_at = now() WHERE id = $1`, [t.id, area, kind]);
    await K.hist(db, t.id, me, 'board_sorted', { area, action_kind: kind, by: 'person' });
    res.json({ ok: true, area, action_kind: kind });
  }));

  // THE TAP { source?, ref_id?, way }. Runs the b791 executors, which use the routes and switches that already exist.
  router.post('/:id/signoff', v2(async (req, res, db, s, me) => {
    const t = await scoped(db, req, req.params.id), b = req.body || {}, source = String(b.source || 'task'), way = String(b.way || '');
    let ref = String(t.id);
    if (source !== 'task') {
      const link = await BS.linkOf(db, t);                            // worked out again now, from the database: the page cannot name an action
      if (!link || link.source !== source || link.ref !== String(b.ref_id || '')) throw bad(409, 'That is not what this card is for any more. Look again.', 'stale');
      ref = link.ref;
    }
    const r = await require('../lib/needs-you').act(db, me, { source, ref_id: ref, way, seen: b.seen ? String(b.seen) : undefined }, { notify: false, viaBoard: true });
    recordAudit({ req, action: 'task_board_signoff', entity_type: 'task', entity_id: t.id, meta: { source, way: way.split(':')[0], outcome: r.outcome || (r.stage ? 'stage' : r.status) } });
    if (source !== 'task' && (r.outcome === 'done' || r.outcome === 'review')) {
      const who = await staffRow(db, me), wait = source === 'payroll' || source === 'invoices';
      await comment(db, t.id, who, `${firstName(who)} said yes on the board. ${r.message}`);
      await db.query(`UPDATE tasks SET board_status = $2, board_block_kind = $3, board_reason = $4, board_changed_at = now() WHERE id = $1 AND status IN ('open','in_progress')`,
        [t.id, wait ? 'blocked' : 'todo', wait ? 'dependency' : null, wait ? clip(r.message, 300) : null]);
    }
    if (r.ok === false) return res.status(409).json({ error: 'did_not_work', message: r.message });
    res.json(r);
  }));

  // Saving your own words is not saying yes: a new version, and the buttons then carry its fingerprint.
  router.put('/:id/draft', v2(async (req, res, db, s, me) => {
    const t = await scoped(db, req, req.params.id), b = req.body || {}, n = Number(b.n);
    const br = await BS.latestBrief(db, t.id);
    if (!br || !BS.maySeeBrief(br, me)) throw bad(404, 'There is no draft on this card.');
    if (Number(b.version) !== br.version) throw bad(409, 'This card has changed since you opened it. Look again.', 'stale');
    if (!br.drafts[n]) throw bad(404, 'There is no such draft.');
    const title = clip(String(b.title || '').trim(), 180), body = clip(String(b.body || '').trim(), 12000);
    if (!title || body.length < 5) throw bad(400, 'A draft needs a title and some words.');
    const drafts = br.drafts.map((d, i) => (i === n ? { audience: d.audience, title, body, edited: true } : d));
    const { rows: [v] } = await db.query(`INSERT INTO task_briefs (task_id, run_id, version, what_this_is, background, rules, options, drafts, missing, question, model, private_to, made_by, mark, mark_note, marked_by, marked_at)
        SELECT task_id, run_id, version + 1, what_this_is, background, rules, options, $2::jsonb, missing, question, model, private_to, made_by, mark, mark_note, marked_by, marked_at FROM task_briefs WHERE id = $1
        ON CONFLICT (task_id, version) DO NOTHING RETURNING version`, [br.id, JSON.stringify(drafts)]);
    if (!v) throw bad(409, 'Somebody else saved a change first. Look again.', 'stale');
    await K.hist(db, t.id, me, 'board_draft_edited', { version: v.version, draft: n });
    res.json({ ok: true, version: v.version });
  }));

  router.post('/:id/send-back', v2(async (req, res, db, s, me) => {
    const t = await scoped(db, req, req.params.id), note = clip(String((req.body && req.body.note) || '').trim(), 1000);
    if (K.columnOf(t) !== 'signoff') throw bad(409, 'This card is not waiting for your yes.');
    if (note.length < 3) throw bad(400, 'Say what is not right, so it can be put right.');
    const no = s.assistant ? BG.offLimits(t, `${await require('../lib/board-agent').allText(db, t)}\n${note}`) : null, to = s.assistant && !no ? 'assistant' : 'todo';
    const br = await BS.latestBrief(db, t.id), who = await staffRow(db, me);
    if (br && !br.mark) await db.query(`UPDATE task_briefs SET mark = 'partly', mark_note = $2, marked_by = $3, marked_at = now() WHERE id = $1`, [br.id, note, me]);
    await comment(db, t.id, who, `Not right yet: ${note}`);
    await db.query(`UPDATE tasks SET board_status = $2, board_failures = 0, board_changed_at = now(), updated_at = now() WHERE id = $1`, [t.id, to === 'assistant' ? 'ready' : 'todo']);
    await K.hist(db, t.id, me, 'board_sent_back', { version: br && br.version });
    res.json({ ok: true, column: to });
  }));

  router.post('/:id/mark', v2(async (req, res, db, s, me) => {
    const t = await scoped(db, req, req.params.id), mark = String((req.body && req.body.mark) || '');
    if (!['useful', 'partly', 'wrong'].includes(mark)) throw bad(400, 'Useful, partly or wrong?');
    const br = await BS.latestBrief(db, t.id);
    if (!br || !BS.maySeeBrief(br, me)) throw bad(404, 'There is no brief on this card.');
    await db.query(`UPDATE task_briefs SET mark = $2, mark_note = COALESCE($3, mark_note), marked_by = $4, marked_at = now() WHERE id = $1`, [br.id, mark, clip(String((req.body && req.body.note) || '').trim(), 500) || null, me]);
    res.json({ ok: true, mark });
  }));

  router.get('/settings', v2(async (req, res, db, s, me) => {
    if (me !== OWNER) throw bad(403, 'Only the owner can see these switches.');
    const { rows: marks } = await db.query(`SELECT mark, count(*)::int AS n FROM (SELECT DISTINCT ON (task_id) mark FROM task_briefs WHERE created_at > now() - interval '30 days' ORDER BY task_id, version DESC) x GROUP BY mark`);
    const { rows: [a] } = await db.query(`SELECT value FROM settings WHERE key = $1`, [K.KEYS.assistant]);
    res.json({ board: s.board, assistant: K.isOn(a && a.value), picks: s.picks, web: s.web, daily_max: s.daily_max, quiet_minutes: s.quiet_minutes, done_today: await require('../lib/board-agent').doneToday(db),
      marks: Object.fromEntries(marks.map((m) => [m.mark || 'not_marked', m.n])) });
  }, { off: true }));

  router.put('/settings', v2(async (req, res, db, s, me) => {
    if (me !== OWNER) throw bad(403, 'Only the owner can change these switches.');
    const b = req.body || {}, out = {};
    for (const k of ['board', 'assistant', 'picks', 'web']) if (typeof b[k] === 'boolean') out[K.KEYS[k]] = b[k] ? 'on' : 'off';
    for (const [k, lo, hi] of [['daily_max', 0, 500], ['quiet_minutes', 0, 120]]) {
      if (b[k] === undefined) continue;
      const n = Number(b[k]);
      if (!Number.isInteger(n) || n < lo || n > hi) throw bad(400, `Use a whole number from ${lo} to ${hi}.`);
      out[K.KEYS[k]] = String(n);
    }
    if (!Object.keys(out).length) throw bad(400, 'Nothing to change.');
    for (const [k, v] of Object.entries(out)) {
      await db.query(`INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now()) ON CONFLICT (key) DO UPDATE SET value = $2, updated_by = $3, updated_at = now()`, [k, v, me]);
    }
    if (out[K.KEYS.assistant] === 'off' || out[K.KEYS.board] === 'off') {   // off means off now: nothing keeps a claim
      const { rows } = await db.query(`UPDATE task_board_runs SET status = 'ended', ended_at = now(), outcome = 'taken_back', summary = 'switched off' WHERE ended_at IS NULL RETURNING task_id, metadata`);
      for (const r of rows) await db.query(`UPDATE tasks SET board_status = $2, board_changed_at = now() WHERE id = $1 AND board_status = 'running'`, [r.task_id, (r.metadata && r.metadata.was) || 'todo']);
    }
    recordAudit({ req, action: 'task_board_settings', entity_type: 'settings', entity_id: 0, meta: out });
    res.json({ ok: true, changed: Object.keys(out) });
  }, { off: true }));
};
module.exports.lean = lean;
module.exports.BOARD_SQL = BOARD_SQL;
