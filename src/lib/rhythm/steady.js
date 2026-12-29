'use strict';
/**
 * b669 — steadiness. "Some weeks are busy, others are very short. I'd rather steadiness."
 *
 * For each owner: the planned minutes in each of the next eight weeks (Monday to Sunday), from the rhythm tasks
 * that exist plus the occurrences the generator has not reached yet (weeks 7 and 8: shown as "still to come").
 * A week more than 30% over that owner's eight-week average is "over". For an over week Wren SUGGESTS moving a
 * movable job (one whose start date falls in an earlier week) into the quietest earlier week it can go to.
 * A suggestion is only that: nothing moves until a manager clicks Accept (acceptMove), and Accept changes the
 * task's date and nothing else.
 */
const R = require('./index');
const WEEKS = 8, OVER = 1.3, MIN_EXCESS = 30;   // "over" = more than 30% above the average AND at least half an hour above it

/**
 * PURE. items: [{ task_id|null, minutes, date, start, done, movable, title }] for ONE owner;
 * weekStarts: the Mondays; today; closed: { has(ymd) } for days the nursery is shut.
 * → { minutes:[…], average, limit, suggestions:[…] }
 */
function steady(items, weekStarts, today, closed) {
  const shut = d => (closed ? closed.has(d) : R.isWeekend(d));
  const n = weekStarts.length;
  const weekOf = d => { const i = Math.floor(R.daysBetween(weekStarts[0], d) / 7); return i; };
  const mins = new Array(n).fill(0);
  for (const it of items) { const i = weekOf(it.date); if (i >= 0 && i < n) mins[i] += it.minutes; }
  const before = mins.slice();
  const openDays = weekStarts.map(ws => [0, 1, 2, 3, 4].filter(k => { const d = R.addDays(ws, k); return d >= today && !shut(d); }).length);
  const total = mins.reduce((a, b) => a + b, 0);
  const average = total / n, limit = Math.max(average * OVER, average + MIN_EXCESS);
  const suggestions = [], used = new Set();
  for (let guard = 0; guard < 40; guard++) {
    const over = mins.map((m, i) => ({ m, i })).filter(x => x.m > limit && x.i > 0).sort((a, b) => b.m - a.m);
    let made = false;
    for (const { i } of over) {
      const cands = items.filter(it => it.task_id && !it.done && it.movable && !used.has(it.task_id) && weekOf(it.date) === i)
        .map(it => {
          const earliest = [it.start || it.date, today].sort().pop();               // cannot be done before it can start, or in the past
          return { it, earliest, lo: Math.max(0, weekOf(earliest)) };
        }).filter(c => c.lo < i).sort((a, b) => b.it.minutes - a.it.minutes);
      for (const c of cands) {
        let j = -1;
        for (let k = c.lo; k < i; k++) if (openDays[k] > 0 && (j < 0 || mins[k] < mins[j])) j = k;   // the quietest earlier week it can go to
        if (j < 0 || mins[j] + c.it.minutes >= mins[i]) continue;                     // only if it leaves both weeks better off
        // same weekday in the target week, never before it can start, never a weekend, never later than it was
        let to = R.addDays(weekStarts[j], Math.min(4, (R.dowOf(c.it.date) + 6) % 7));
        if (to < c.earliest) to = c.earliest;
        for (let g = 0; g < 7 && shut(to); g++) to = R.addDays(to, 1);               // an open day
        if (weekOf(to) !== j) { to = R.addDays(weekStarts[j], 4); for (let g = 0; g < 5 && shut(to) && to > c.earliest; g++) to = R.addDays(to, -1); }
        if (shut(to) || to < c.earliest || to >= c.it.date || weekOf(to) !== j) continue;
        suggestions.push({ task_id: c.it.task_id, title: c.it.title, minutes: c.it.minutes, from_date: c.it.date, to_date: to,
          from_week: weekStarts[i], to_week: weekStarts[j], from_week_minutes: mins[i], to_week_minutes: mins[j] });
        mins[i] -= c.it.minutes; mins[j] += c.it.minutes; used.add(c.it.task_id); made = true;
        break;
      }
      if (made) break;
    }
    if (!made) break;
  }
  return { minutes: before, after: mins, average: Math.round(average), limit: Math.round(limit), suggestions };
}

/** The eight-week picture for everybody with rhythm work, and the moves Wren suggests. */
async function plan(db, opts = {}) {
  const today = opts.today || R.londonYmd(opts.now);
  const n = opts.weeks || WEEKS;
  const first = R.mondayOf(today);
  const weekStarts = Array.from({ length: n }, (_, i) => R.addDays(first, i * 7));
  const end = R.addDays(first, n * 7);   // exclusive

  const { rows: real } = await db.query(
    `SELECT o.job_id, o.period, o.effort_minutes, (o.moved_at IS NOT NULL) AS moved, to_char(o.moved_from,'YYYY-MM-DD') AS moved_from,
            to_char(o.due_date,'YYYY-MM-DD') AS real_due, to_char(o.approve_by,'YYYY-MM-DD') AS approve_by, o.pack_kind,
            t.id AS task_id, t.title, t.status, t.owner_staff_id, t.area, t.linked_to, t.linked_id,
            to_char(t.due_date,'YYYY-MM-DD') AS date, to_char(t.start_date,'YYYY-MM-DD') AS start, to_char(t.hard_deadline,'YYYY-MM-DD') AS hard,
            j.movable, j.statutory, j.link, j.owner_role
       FROM rhythm_occurrences o JOIN tasks t ON t.id = o.task_id JOIN rhythm_jobs j ON j.id = o.job_id
      WHERE t.status <> 'cancelled' AND t.archived_at IS NULL AND o.status = 'planned' AND t.due_date >= $1::date AND t.due_date < $2::date
      ORDER BY t.due_date, t.id`, [first, end]);
  const { rows: keys } = await db.query('SELECT job_id, period FROM rhythm_occurrences');
  const have = new Set(keys.map(k => `${k.job_id}|${k.period}`));
  const { rows: jobs } = await db.query('SELECT * FROM rhythm_jobs WHERE active ORDER BY id');
  const [anchors, roles, active] = [await R.loadAnchors(db), await R.getRoles(db), await R.activeStaffIds(db)];
  const closed = await R.loadClosed(db, R.addDays(first, -40), R.addDays(end, 40));

  const byOwner = new Map();
  const push = (sid, it) => { if (!byOwner.has(sid)) byOwner.set(sid, []); byOwner.get(sid).push(it); };
  for (const r of real) {
    push(Number(r.owner_staff_id) || 1, { task_id: r.task_id, job_id: r.job_id, title: r.title, minutes: Number(r.effort_minutes) || 0, date: r.date,
      start: r.start, hard: r.hard, real_due: r.real_due, approve_by: r.approve_by, done: r.status === 'done', movable: !!r.movable, moved: r.moved,
      moved_from: r.moved_from, statutory: !!r.statutory, area: r.area, projected: false,
      link: r.linked_to === 'signoff_pack' && r.linked_id ? `/signoff-packs.html#pack-${r.linked_id}` : r.link });
  }
  for (const job of jobs) {
    for (const occ of R.expandOpen(job, today, R.addDays(end, -1), anchors, closed)) {   // not yet made into a task: from today on only
      if (have.has(`${job.id}|${occ.period}`) || occ.planned < today || occ.planned >= end) continue;
      push(R.ownerOf(job, roles, active), { task_id: null, job_id: job.id, title: job.title, minutes: Number(job.effort_minutes) || 0, date: occ.planned,
        start: occ.start, hard: occ.hard, real_due: occ.due, approve_by: occ.approve_by, done: false, movable: false, moved: false,
        statutory: !!job.statutory, area: job.area, projected: true, link: job.link });
    }
  }

  const roleOf = sid => R.ROLES.find(r => Number(roles[r]) === Number(sid)) || null;
  const owners = [], suggestions = [];
  for (const [sid, items] of [...byOwner.entries()].sort((a, b) => a[0] - b[0])) {
    const s = steady(items, weekStarts, today, closed);
    const role = roleOf(sid);
    const weeks = weekStarts.map((ws, i) => {
      const its = items.filter(it => it.date >= ws && it.date < R.addDays(ws, 7)).sort((a, b) => a.date.localeCompare(b.date));
      return { start: ws, minutes: s.minutes[i], after: s.after[i], over: s.minutes[i] > s.limit && s.average > 0,
        done_minutes: its.filter(x => x.done).reduce((a, x) => a + x.minutes, 0),
        projected_minutes: its.filter(x => x.projected).reduce((a, x) => a + x.minutes, 0), items: its };
    });
    owners.push({ staff_id: sid, role, role_label: role ? R.ROLE_LABEL[role] : `Staff ${sid}`, average: s.average, limit: s.limit, weeks });
    for (const g of s.suggestions) suggestions.push({ ...g, staff_id: sid });
  }
  return { today, week_starts: weekStarts, over_factor: OVER, min_excess: MIN_EXCESS, owners, suggestions };
}

/**
 * Accept one suggested move. It must still be one of today's suggestions (the plan may have changed since the
 * page was drawn). Changes the task's date ONLY, and notes the move on the occurrence so it can be put back.
 */
async function acceptMove(db, { task_id, to_date, staff_id, today }) {
  const p = await plan(db, { today });
  const s = p.suggestions.find(x => Number(x.task_id) === Number(task_id) && x.to_date === to_date);
  if (!s) { const e = new Error('That move is no longer suggested. Look at the plan again.'); e.status = 409; throw e; }
  const r = await db.query(`UPDATE tasks SET due_date=$2::date WHERE id=$1 AND status IN ('open','in_progress') AND due_date=$3::date`, [task_id, to_date, s.from_date]);
  if (!r.rowCount) { const e = new Error('That task has changed. Look at the plan again.'); e.status = 409; throw e; }
  await db.query(
    `UPDATE rhythm_occurrences SET moved_from = COALESCE(moved_from, $2::date), moved_to=$3::date, moved_by=$4, moved_at=now() WHERE task_id=$1`,
    [task_id, s.from_date, to_date, staff_id || null]);
  return s;
}

/** Put a moved task back on the date the rhythm gave it. Dates only, again. */
async function undoMove(db, { task_id }) {
  const { rows: [o] } = await db.query(
    `SELECT id, to_char(moved_from,'YYYY-MM-DD') AS moved_from FROM rhythm_occurrences WHERE task_id=$1 AND moved_at IS NOT NULL`, [task_id]);
  if (!o || !o.moved_from) { const e = new Error('That task has not been moved.'); e.status = 404; throw e; }
  const r = await db.query(`UPDATE tasks SET due_date=$2::date WHERE id=$1 AND status IN ('open','in_progress')`, [task_id, o.moved_from]);
  if (!r.rowCount) { const e = new Error('That task is finished, so it stays where it is.'); e.status = 409; throw e; }
  await db.query('UPDATE rhythm_occurrences SET moved_from=NULL, moved_to=NULL, moved_by=NULL, moved_at=NULL WHERE id=$1', [o.id]);
  return { task_id: Number(task_id), date: o.moved_from };
}

module.exports = { WEEKS, OVER, MIN_EXCESS, steady, plan, acceptMove, undoMove };
