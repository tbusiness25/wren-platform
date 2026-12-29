'use strict';
const R = require('./index');

const MAX_DRIFT_DAYS = 14;

/** The first open weekday on or after `ymd`. */
function openOnOrAfter(ymd, closed) {
  let d = R.onToWorkday(ymd);
  for (let i = 0; i < 14 && closed && closed.has(d); i++) d = R.onToWorkday(R.addDays(d, 1));
  return d;
}

/** PURE. "Any time from … to …" for one task. */
function window(t, today) {
  const end = t.hard && t.hard > t.date ? t.hard : t.date;
  const start = t.start && t.start < t.date ? t.start : null;
  const open = !start || start <= today;
  const days = R.daysBetween(today, end);
  let words;
  if (end < today) words = `Was due ${R.shortDate(end)}`;
  else if (!start && t.date === end) words = days === 0 ? 'Today' : `On ${R.shortDate(end)}`;
  else if (open) words = days === 0 ? 'Any time today' : `Any time up to ${R.shortDate(end)}`;
  else words = `Any time from ${R.shortDate(start)} to ${R.shortDate(end)}`;
  return { from: start || t.date, to: end, open_now: open && end >= today, days_left: days, words };
}

/** PURE. May this task be put off a week? → { ok, to_date, why } */
function snoozeInfo(t, today, closed) {
  const no = (why) => ({ ok: false, to_date: null, why });
  if (!['open', 'in_progress'].includes(t.status)) return no('It is already finished.');
  if (t.link_kind === 'signoff_pack') return no('It goes out on a set date, so the tick cannot wait.');
  if (t.recurrence === 'weekly') return no('It comes round every week.');
  if (t.movable === false) return no('It has to be done on its day.');
  const from = t.date < today ? today : t.date;
  const to = openOnOrAfter(R.addDays(from, 7), closed);
  if (t.hard && to > t.hard) return no(`The deadline is ${R.shortDate(t.hard)}.`);
  const planned = t.planned || t.moved_from || t.date;
  if (R.daysBetween(planned, to) > MAX_DRIFT_DAYS) return no('It has already been put off. It needs doing now.');
  return { ok: true, to_date: to, why: `Moves to ${R.shortDate(to)}.` };
}

const TASK_SQL = `
  SELECT DISTINCT t.id, t.title, t.area, t.status, t.owner_staff_id, o.effort_minutes AS minutes,
         to_char(t.due_date,'YYYY-MM-DD') AS date, to_char(t.start_date,'YYYY-MM-DD') AS start, to_char(t.hard_deadline,'YYYY-MM-DD') AS hard,
         to_char(o.planned_date,'YYYY-MM-DD') AS planned, to_char(o.moved_from,'YYYY-MM-DD') AS moved_from,
         j.slug, j.recurrence, j.movable, j.statutory, j.link_kind, j.link, t.linked_to, t.linked_id
    FROM rhythm_occurrences o JOIN tasks t ON t.id = o.task_id JOIN rhythm_jobs j ON j.id = o.job_id`;

/** Put one rhythm task off a week, if that is safe. The task's date only; "Put it back" undoes it. */
async function snoozeWeek(db, { task_id, staff_id, today }) {
  const t0 = today || R.londonYmd();
  const { rows: [t] } = await db.query(`${TASK_SQL} WHERE t.id = $1 AND t.archived_at IS NULL`, [Number(task_id)]);
  if (!t) { const e = new Error('That job is not one the Wren rhythm made.'); e.status = 404; throw e; }
  const closed = await R.loadClosed(db, t0, R.addDays(t0, 40));
  const info = snoozeInfo(t, t0, closed);
  if (!info.ok) { const e = new Error(`This one cannot wait. ${info.why}`); e.status = 409; throw e; }
  const r = await db.query(`UPDATE tasks SET due_date = $2::date WHERE id = $1 AND status IN ('open','in_progress') AND due_date = $3::date`, [t.id, info.to_date, t.date]);
  if (!r.rowCount) { const e = new Error('That job has changed. Look again.'); e.status = 409; throw e; }
  await db.query(`UPDATE rhythm_occurrences SET moved_from = COALESCE(moved_from, $2::date), moved_to = $3::date, moved_by = $4, moved_at = now() WHERE task_id = $1`,
    [t.id, t.date, info.to_date, staff_id || null]);
  return { task_id: t.id, from_date: t.date, to_date: info.to_date };
}

async function count(db, sql, args) {
  try { const { rows: [r] } = await db.query(sql, args || []); return Number(r && r.n) || 0; } catch (e) { if (['42P01', '42703'].includes(e.code)) return null; throw e; }
}

/**
 * One person's week. → { week_start, for_staff, one_tap:[…], jobs:[…], minutes, left_minutes, with_others:[…], next_week, board, text }
 * `opts.names` (a Set of lower-case name words) lets a test skip the name lookup.
 */
async function needsYou(db, staffId, opts = {}) {
  const today = opts.today || R.londonYmd();
  const sid = Number(staffId);
  const ws = R.mondayOf(today), we = R.addDays(ws, 6), nws = R.addDays(ws, 7), nwe = R.addDays(ws, 13);
  const [closed, roles] = await Promise.all([R.loadClosed(db, ws, R.addDays(ws, 40)), R.getRoles(db)]);
  const DP = require('../day-plan');
  let names = opts.names;
  if (!names) {
    names = new Set();
    const add = (v) => String(v || '').toLowerCase().split(/[\s-]+/).forEach((w) => { if (w.length >= 3) names.add(w); });
    try { (await db.query('SELECT first_name, last_name FROM children')).rows.forEach((r) => { add(r.first_name); add(r.last_name); }); } catch (_) { /* no such table on this edition */ }
    try { (await db.query('SELECT full_name FROM contacts')).rows.forEach((r) => add(r.full_name)); } catch (_) { /* as above */ }
    ['the', 'and', 'for', 'with', 'new', 'fee', 'fees', 'room', 'baby', 'term', 'day', 'may', 'june', 'april', 'summer', 'autumn', 'spring', 'check', 'tick', 'fire', 'drill', 'policy', 'review',
      'pay', 'bank', 'year', 'plan', 'cash', 'school', 'early', 'years', 'milk', 'water', 'old', 'who', 'what', 'one', 'any', 'act', 'see', 'has', 'paid', 'list', 'card', 'week', 'next', 'every', 'before', 'after'].forEach((w) => names.delete(w));
  }
  const safe = (t) => DP.safeTitle(t.title, t.area, names);

  // every open rhythm task whose window touches this week or next, plus anything late, for everybody
  const { rows } = await db.query(
    `${TASK_SQL}
      WHERE t.archived_at IS NULL AND t.status <> 'cancelled'
        AND ((t.due_date BETWEEN $1::date AND $2::date) OR (COALESCE(t.start_date, t.due_date) <= $2::date AND t.status IN ('open','in_progress')))
      ORDER BY date, t.id`, [ws, nwe]);
  const mineIds = new Set((await db.query(
    `SELECT a.task_id FROM task_assignees a WHERE a.staff_id = $1 AND a.task_id = ANY($2::int[])`, [sid, rows.map((r) => r.id)])).rows.map((r) => r.task_id));
  const isMine = (r) => Number(r.owner_staff_id) === sid || mineIds.has(r.id);
  const shape = (r) => {
    const w = window(r, today), sn = snoozeInfo(r, today, closed);
    return { id: r.id, title: safe(r), area: r.area, done: r.status === 'done', minutes: Number(r.minutes) || 0, date: r.date, late: w.to < today && r.status !== 'done',
      window: w, can_wait: sn.ok, wait_to: sn.to_date, wait_why: sn.why, moved: !!r.moved_from, statutory: !!r.statutory,
      link: r.linked_to === 'signoff_pack' && r.linked_id ? `/signoff-packs.html#pack-${r.linked_id}` : r.link || null };
  };
  const thisWeek = (r) => r.date <= we || (r.start || r.date) <= we;       // planned this week, late, or its window is already open
  const mine = rows.filter(isMine);
  const jobs = mine.filter((r) => thisWeek(r) && (r.status !== 'done' || r.date >= ws)).map(shape)
    .sort((a, b) => Number(a.done) - Number(b.done) || a.window.to.localeCompare(b.window.to) || a.id - b.id);
  const next = mine.filter((r) => !thisWeek(r) && r.date >= nws && r.date <= nwe && r.status !== 'done');

  // with somebody else: a count by role, never a name
  const roleOf = (id) => R.ROLES.find((r) => Number(roles[r]) === Number(id)) || null;
  const others = new Map();
  for (const r of rows.filter((x) => !isMine(x) && x.date <= we && (x.status !== 'done' || x.date >= ws))) {
    const role = roleOf(r.owner_staff_id), key = role || 'other';
    const o = others.get(key) || others.set(key, { role: key, label: role ? R.ROLE_LABEL[role] : 'Other staff', total: 0, done: 0, late: 0 }).get(key);
    o.total++; if (r.status === 'done') o.done++; else if (r.date < today) o.late++;
  }

  // waiting for one tap: things Wren has prepared that only need a yes
  const oneTap = [];
  const packs = await count(db, `SELECT count(*)::int AS n FROM signoff_packs WHERE status IN ('ready','held','failed') AND sent_at IS NULL`);
  if (packs) oneTap.push({ kind: 'packs', n: packs, label: packs === 1 ? 'One pack is ready for your tick' : `${packs} packs are ready for your tick`, link: '/signoff-packs.html' });
  const review = await count(db, `SELECT count(*)::int AS n FROM review_queue WHERE status IN ('waiting','failed','sent_back')`);
  if (review) oneTap.push({ kind: 'review', n: review, label: review === 1 ? 'One thing is waiting in To review' : `${review} things are waiting in To review`, link: '/to-review.html' });
  const guides = await count(db, `SELECT count(*)::int AS n FROM guide_watch WHERE status = 'needs_updating'`);
  if (guides) oneTap.push({ kind: 'guides', n: guides, label: guides === 1 ? 'One guide has new words to approve' : `${guides} guides have new words to approve`, link: '/handover-list.html#guides' });

  let board = null;
  try {
    const { rows: b } = await db.query(
      `SELECT rag, count(*)::int AS n FROM attention_items
        WHERE resolved_at IS NULL AND (snoozed_until IS NULL OR snoozed_until < now()) AND source <> ALL('{launch-list,kanban,tasks,session}'::text[]) GROUP BY rag`);   // = the board's own NOT_JOB_SQL
    board = { red: 0, amber: 0 }; for (const r of b) if (r.rag in board) board[r.rag] = r.n;
  } catch (e) { if (!['42P01', '42703'].includes(e.code)) throw e; }

  const left = jobs.filter((j) => !j.done);
  const out = {
    today, week_start: ws, week_end: R.addDays(ws, 4), for_staff: sid,
    one_tap: oneTap, jobs, minutes: jobs.reduce((a, j) => a + j.minutes, 0), left_minutes: left.reduce((a, j) => a + j.minutes, 0),
    can_wait: left.filter((j) => j.can_wait).length, must_this_week: left.filter((j) => !j.can_wait && j.window.to <= we).length,
    with_others: [...others.values()].sort((a, b) => a.label.localeCompare(b.label)),
    next_week: { count: next.length, minutes: next.reduce((a, r) => a + (Number(r.minutes) || 0), 0) },
    board,
  };
  out.text = text(out);
  return out;
}

/** PURE. The same summary as a short message. Built for a Monday; sent by nothing in this file. */
function text(s) {
  const hm = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ' ' + (m % 60) : ''}` : `${m} min`);
  const left = s.jobs.filter((j) => !j.done);
  const lines = [`What needs you, week of ${R.shortDate(s.week_start).slice(4)}`];
  if (s.board && s.board.red) lines.push(`${s.board.red} red on the board. Start there.`);
  for (const o of s.one_tap) lines.push(`• ${o.label}.`);
  if (left.length) {
    lines.push(`${left.length} job${left.length === 1 ? '' : 's'} this week, about ${hm(s.left_minutes)}. ${s.can_wait} can wait a week.`);
    for (const j of left.slice(0, 8)) lines.push(`• ${j.title}: ${j.window.words.charAt(0).toLowerCase()}${j.window.words.slice(1)}${j.can_wait ? '' : ' (cannot wait)'}`);
    if (left.length > 8) lines.push(`• and ${left.length - 8} more`);
  } else lines.push('No jobs of your own this week.');
  if (s.with_others.length) lines.push('With others: ' + s.with_others.map((o) => `${o.label} ${o.done} of ${o.total} done${o.late ? `, ${o.late} late` : ''}`).join(' · '));
  if (s.next_week.count) lines.push(`Next week: ${s.next_week.count} job${s.next_week.count === 1 ? '' : 's'}, about ${hm(s.next_week.minutes)}.`);
  return lines.join('\n');
}

module.exports = { MAX_DRIFT_DAYS, window, snoozeInfo, snoozeWeek, needsYou, text, openOnOrAfter };
