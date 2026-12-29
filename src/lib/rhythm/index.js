'use strict';
const S = require('../signoff');   // the London / working-day date helpers and the settings helpers (b666)

const ROLES = ['owner', 'manager', 'deputy', 'admissions'];
const ROLE_LABEL = { owner: 'Owner', manager: 'Manager', deputy: 'Deputy', admissions: 'Admissions and office' };
const DEFAULT_ROLE_STAFF = { owner: 1, manager: 13, deputy: 17, admissions: 43 };
const RECURRENCES = ['weekly', 'monthly', 'months', 'termly', 'half_termly', 'every_n_weeks', 'before_anchor'];
const HORIZON_DAYS = 42;   // six weeks
const AREAS = ['Money', 'Staff & HR', 'Children & families', 'Compliance & safeguarding',
  'Building & kit', 'Wren product', 'getwren learning', 'Sales & demos', 'IT & security', 'Admin'];   // = src/routes/tasks.js

// ── dates (all 'YYYY-MM-DD' strings, London) ──────────────────────────────────
const { addDays, daysBetween, parseYmd, ymdOf, pad, isWeekend } = S;
const dowOf = ymd => { const { y, m, d } = parseYmd(ymd); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };   // 0 Sun … 6 Sat
const mondayOf = ymd => addDays(ymd, -((dowOf(ymd) + 6) % 7));
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const domDate = (y, m, dom) => ymdOf(y, m, Math.min(Math.max(1, dom), daysInMonth(y, m)));
/** A Saturday or Sunday is planned for the Friday before: nobody is in. */
const backToWorkday = ymd => { const w = dowOf(ymd); return w === 6 ? addDays(ymd, -1) : w === 0 ? addDays(ymd, -2) : ymd; };
const onToWorkday = ymd => { const w = dowOf(ymd); return w === 6 ? addDays(ymd, 2) : w === 0 ? addDays(ymd, 1) : ymd; };
function isoWeekKey(ymd) {
  const thu = addDays(mondayOf(ymd), 3), y = parseYmd(thu).y;
  const firstThu = addDays(mondayOf(ymdOf(y, 1, 4)), 3);
  return `${y}-W${pad(Math.round(daysBetween(firstThu, thu) / 7) + 1)}`;
}
function londonHm(now) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false }).format(now || new Date());
}
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const shortDate = ymd => { if (!ymd) return ''; const { m, d } = parseYmd(ymd); return `${DAY[dowOf(ymd)]} ${d} ${MON[m - 1]}`; };
const ordinal = n => { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); };

// ── settings ─────────────────────────────────────────────────────────────────
async function isEnabled(db) { return S.isOn(db, 'rhythm_enabled'); }
async function getRoles(db) {
  let v = {};
  try { v = JSON.parse(await S.getSetting(db, 'rhythm_role_staff', '{}')) || {}; } catch (_) { v = {}; }
  const out = {};
  for (const r of ROLES) { const n = Number(v[r] != null ? v[r] : DEFAULT_ROLE_STAFF[r]); out[r] = Number.isFinite(n) && n > 0 ? n : null; }
  if (!out.owner) out.owner = 1;
  return out;
}
/** Roles whose person is not an active member of staff here: their jobs go to the owner until someone is set. */
async function activeStaffIds(db) {
  try { const { rows } = await db.query('SELECT id FROM staff WHERE COALESCE(is_active, true)'); return new Set(rows.map(r => Number(r.id))); }
  catch (_) { return null; }
}
function ownerOf(job, roles, active) {
  const ok = id => id && (!active || active.has(Number(id)));
  if (ok(job.owner_staff_id)) return Number(job.owner_staff_id);
  if (job.owner_role && ok(roles[job.owner_role])) return Number(roles[job.owner_role]);
  return Number(roles.owner) || 1;
}

// ── anchors: the term dates and the funding headcount dates ───────────────────
async function loadAnchors(db) {
  const a = { halves: [], terms: [], headcounts: [], signoff: null };
  try {
    const { rows } = await db.query(
      `SELECT id, academic_year, term, half, to_char(start_date,'YYYY-MM-DD') AS s, to_char(end_date,'YYYY-MM-DD') AS e FROM school_terms ORDER BY start_date`);
    a.halves = rows.map(r => ({ key: `half-${r.id}`, start: r.s, end: r.e }));
    const byTerm = new Map();
    for (const r of rows) {
      const k = `term-${r.academic_year}-${r.term}`;
      const t = byTerm.get(k) || { key: k, start: r.s, end: r.e };
      if (r.s < t.start) t.start = r.s;
      if (r.e > t.end) t.end = r.e;
      byTerm.set(k, t);
    }
    a.terms = [...byTerm.values()];
  } catch (e) { if (e.code !== '42P01') throw e; }
  try {
    const { rows } = await db.query(
      `SELECT id, to_char(funding_eligible_date,'YYYY-MM-DD') AS h FROM funding_terms
        WHERE funding_eligible_date IS NOT NULL AND COALESCE(is_archived,false)=false ORDER BY funding_eligible_date`);
    a.headcounts = rows.map(r => ({ id: r.id, date: r.h }));
  } catch (e) { if (e.code !== '42P01' && e.code !== '42703') throw e; }
  try { a.signoff = await S.getDates(db); } catch (_) { a.signoff = null; }
  return a;
}

/**
 * PURE. Every occurrence of one job whose working window [start … planned date] touches [from … to].
 * → [{ period, base, start, planned, approve_by, due, hard, pack_kind, pack_period }]
 *   base     the job's own date (the draft date for a sign-off job)
 *   start    base − prep_days: the first day it can be done
 *   planned  the day it is planned for: the approve-by date if it has one, else the due date (never a weekend)
 *   due      the real send / do date;  hard = due when the job is statutory or has an approve-by before it
 */
function expand(job, from, to, anchors = {}) {
  const rule = job.rule || {};
  const prep = Math.max(0, Number(job.prep_days) || 0);
  const lo = addDays(from, -120), hi = addDays(to, 120 + prep);
  const bases = [];   // { period, base, due?, approve_by?, pack_period? }
  let dueOff = Number(job.due_offset) || 0;
  let approveOff = job.approve_by_offset == null ? null : Number(job.approve_by_offset);
  const pack = job.link_kind === 'signoff_pack' ? String(job.link_ref || '') : null;

  if (job.recurrence === 'weekly') {
    const dow = Math.min(7, Math.max(1, Number(rule.dow) || 1));
    for (let mon = mondayOf(lo); mon <= hi; mon = addDays(mon, 7)) { const base = addDays(mon, dow - 1); bases.push({ period: isoWeekKey(base), base }); }
  } else if (job.recurrence === 'monthly' || job.recurrence === 'months') {
    const months = job.recurrence === 'months' ? (Array.isArray(rule.months) ? rule.months.map(Number) : []) : null;
    let dom = Number(job.recurrence === 'months' ? rule.day : rule.dom) || 1;
    const sd = pack && anchors.signoff && anchors.signoff[pack];   // the sign-off page's own dates win, so the two never drift
    if (sd && sd.draft_dom) {
      dom = sd.draft_dom;
      if (sd.send_dom >= dom) { dueOff = sd.send_dom - dom; if (approveOff != null) approveOff = Math.min(approveOff, Math.max(0, dueOff - 1)); }
    }
    let { y, m } = parseYmd(lo);
    for (;;) {
      const first = ymdOf(y, m, 1);
      if (first > hi) break;
      if (!months || months.includes(m)) {
        const d = !sd && rule.overrides && rule.overrides[m] != null ? Number(rule.overrides[m]) : dom;
        const base = domDate(y, m, d);
        const b = { period: `${y}-${pad(m)}`, base };
        if (pack) { const n = pack === 'invoices' ? S.nextMonth(y, m) : { y, m }; b.pack_period = `${n.y}-${pad(n.m)}`; }
        bases.push(b);
      }
      ({ y, m } = S.nextMonth(y, m));
    }
  } else if (job.recurrence === 'termly' || job.recurrence === 'half_termly') {
    const list = (job.recurrence === 'termly' ? anchors.terms : anchors.halves) || [];
    const off = Number(rule.offset_days) || 0;
    for (const t of list) bases.push({ period: t.key, base: addDays(rule.from === 'end' ? t.end : t.start, off) });
  } else if (job.recurrence === 'every_n_weeks') {
    const step = Math.max(1, Number(rule.weeks) || 6) * 7;
    const start = /^\d{4}-\d{2}-\d{2}$/.test(rule.start || '') ? rule.start : mondayOf(from);
    const k0 = Math.max(0, Math.floor(daysBetween(start, lo) / step));
    for (let b = addDays(start, k0 * step); b <= hi; b = addDays(b, step)) if (b >= start) bases.push({ period: b, base: b });
  } else if (job.recurrence === 'before_anchor') {
    if (rule.anchor === 'funding_headcount') {
      for (const h of anchors.headcounts || []) {
        const base = S.workingDaysBefore(h.date, Math.max(0, Number(rule.working_days) || 10));
        const b = { period: `fterm-${h.id}`, base, due: h.date };
        if (rule.approve_working_days != null) b.approve_by = S.workingDaysBefore(h.date, Math.max(0, Number(rule.approve_working_days)));
        if (pack) b.pack_period = `term-${h.id}`;
        bases.push(b);
      }
    }
  }

  const out = [];
  for (const b of bases) {
    const due = b.due || addDays(b.base, dueOff);
    let approveBy = b.approve_by || (approveOff != null ? addDays(b.base, approveOff) : null);
    if (approveBy && approveBy > due) approveBy = due;
    const start = addDays(b.base, -prep);
    let planned = backToWorkday(approveBy || due);
    if (planned < start) planned = start;
    if (planned < from || start > to) continue;
    out.push({ period: b.period, base: b.base, start, planned, approve_by: approveBy, due,
      hard: job.statutory || (approveBy && approveBy < due) ? due : null,
      pack_kind: pack && b.pack_period ? pack : null, pack_period: pack ? b.pack_period || null : null });
  }
  return out.sort((x, y) => x.planned.localeCompare(y.planned));
}

/** "Every Monday", "The 15th of each month", … for the year view. */
function describe(job, anchors = {}) {
  const r = job.rule || {};
  const pack = job.link_kind === 'signoff_pack' ? job.link_ref : null;
  const sd = pack && anchors.signoff && anchors.signoff[pack];
  let s;
  if (job.recurrence === 'weekly') s = `Every ${['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][Number(r.dow) || 1]}`;
  else if (job.recurrence === 'monthly') {
    const dom = (sd && sd.draft_dom) || Number(r.dom) || 1;
    s = `The ${ordinal(dom)} of each month`;
    const ov = !sd && r.overrides ? Object.entries(r.overrides).map(([m, d]) => `${ordinal(Number(d))} in ${MON[Number(m) - 1]}`) : [];
    if (ov.length) s += ` (${ov.join(', ')})`;
  } else if (job.recurrence === 'months') {
    const ms = (r.months || []).map(m => MON[Number(m) - 1]);
    s = ms.length === 1 ? `Every year on ${Number(r.day) || 1} ${ms[0]}` : `${ordinal(Number(r.day) || 1)} of ${ms.join(', ')}`;
  } else if (job.recurrence === 'termly' || job.recurrence === 'half_termly') {
    const off = Number(r.offset_days) || 0, which = job.recurrence === 'termly' ? 'term' : 'half term', edge = r.from === 'end' ? 'ends' : 'starts';
    s = off === 0 ? `The day each ${which} ${edge}` : `${Math.abs(off)} days ${off < 0 ? 'before' : 'after'} each ${which} ${edge}`;
  } else if (job.recurrence === 'every_n_weeks') s = `Every ${Number(r.weeks) || 6} weeks`;
  else if (job.recurrence === 'before_anchor') s = `${Number(r.working_days) || 10} working days before each funding headcount date`;
  else s = job.recurrence;
  const bits = [];
  const due = sd && sd.send_dom ? sd.send_dom - sd.draft_dom : Number(job.due_offset) || 0;
  const days = n => `${n} day${Number(n) === 1 ? '' : 's'}`;
  if (job.approve_by_offset != null) bits.push(`tick within ${days(Math.min(Number(job.approve_by_offset), Math.max(0, due - 1)))}`);
  if (due) bits.push(`${pack ? 'sent' : 'due'} ${days(due)} after`);
  if (Number(job.prep_days)) bits.push(`can start ${days(job.prep_days)} before`);
  return bits.length ? `${s}; ${bits.join(', ')}` : s;
}

// ── closed days: bank holidays and the nursery's own closure dates (src/lib/closures.js) ───
async function loadClosed(db, from, to) {
  try { const C = require('../closures'); const map = await C.loadClosures(db, from, to); return { has: d => C.isClosedOn(map, d) }; }
  catch (_) { return { has: d => isWeekend(d) }; }
}
/** A job planned for a closed day is planned for the open day before it (never before it can start). */
function openOnOrBefore(ymd, closed, notBefore) {
  let d = ymd;
  for (let i = 0; i < 10 && closed.has(d); i++) d = addDays(d, -1);
  if (notBefore && d < notBefore) { d = notBefore; for (let i = 0; i < 10 && closed.has(d); i++) d = addDays(d, 1); }
  return d;
}
/** expand(), with each planned date moved off closed days. */
function expandOpen(job, from, to, anchors, closed) {
  return expand(job, from, to, anchors).map(o => ({ ...o, planned: closed ? openOnOrBefore(o.planned, closed, o.start) : o.planned }));
}

// ── seed ─────────────────────────────────────────────────────────────────────
async function seedJobs(db, { dryRun = false } = {}) {
  const { SEED } = require('./seed');
  let added = 0;
  for (const j of SEED) {
    if (dryRun) { const { rows } = await db.query('SELECT 1 FROM rhythm_jobs WHERE slug=$1', [j.slug]); if (!rows.length) added++; continue; }
    const r = await db.query(
      `INSERT INTO rhythm_jobs (slug, title, detail, area, owner_role, recurrence, rule, effort_minutes, prep_days, approve_by_offset,
                                due_offset, link, link_kind, link_ref, statutory, movable, date_confirmed, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (slug) DO NOTHING`,
      [j.slug, j.title, j.detail, j.area, j.owner_role, j.recurrence, JSON.stringify(j.rule), j.effort_minutes, j.prep_days, j.approve_by_offset,
        j.due_offset, j.link, j.link_kind, j.link_ref, j.statutory, j.movable, j.date_confirmed, j.source]);
    added += r.rowCount;
  }
  return { in_seed: SEED.length, added };
}

// ── the generator ────────────────────────────────────────────────────────────
const taskRef = (jobId, period) => `rhythm:${jobId}:${period}`;
function taskFields(job, occ, owner) {
  const tags = ['rhythm', `staff:${owner}`];
  if (job.statutory) tags.push('statutory');
  const lines = [];
  if (job.detail) lines.push(job.detail);
  if (occ.approve_by && occ.approve_by < occ.due) lines.push(`Tick by ${shortDate(occ.approve_by)}. It goes on ${shortDate(occ.due)}.`);
  else if (occ.hard) lines.push(`Deadline ${shortDate(occ.due)}.`);
  if (occ.start < occ.planned) lines.push(`Can be done any day from ${shortDate(occ.start)}.`);
  lines.push(`About ${job.effort_minutes} minutes.`);
  if (job.link) lines.push(`Open: ${job.link}`);
  return { tags, description: lines.join(' '), priority: job.statutory ? 'high' : 'medium' };
}

/**
 * Make the tasks for every job occurrence that touches [from … to] (default: today … today + 6 weeks).
 * Idempotent: a second run over the same window creates nothing.
 * opts: { today, from, to, dryRun, log }   → { window, created, adopted, covered, updated, skipped, tasks:[ids] }
 */
async function generate(db, opts = {}) {
  const today = opts.today || S.londonYmd(opts.now);
  const from = opts.from || today, to = opts.to || addDays(today, HORIZON_DAYS);
  const report = { window: { from, to }, jobs: 0, created: 0, adopted: 0, covered: 0, updated: 0, skipped: 0, missed: 0, tasks: [], would_create: [] };
  const { rows: jobs } = await db.query('SELECT * FROM rhythm_jobs WHERE active ORDER BY id');
  report.jobs = jobs.length;
  if (!jobs.length) return report;
  const [anchors, roles, active] = [await loadAnchors(db), await getRoles(db), await activeStaffIds(db)];
  const closed = await loadClosed(db, addDays(from, -40), addDays(to, 40));

  for (const job of jobs) {
    const owner = ownerOf(job, roles, active);
    for (const occ of expandOpen(job, from, to, anchors, closed)) {
      if (occ.planned < from) continue;
      const { rows: [have] } = await db.query(
        `SELECT o.*, to_char(o.planned_date,'YYYY-MM-DD') AS planned_ymd, t.status AS task_status, t.completion_note AS task_note FROM rhythm_occurrences o
           LEFT JOIN tasks t ON t.id = o.task_id WHERE o.job_id=$1 AND o.period=$2`, [job.id, occ.period]);
      const f = taskFields(job, occ, owner);
      // A task the rhythm itself cancelled (the job was retired, or its pattern changed) and the job is back:
      // the period needs a fresh task. A task a PERSON cancelled stays cancelled.
      const revive = have && have.task_id && have.task_status === 'cancelled' && /^The rhythm job/.test(have.task_note || '');

      if (have && !revive && (have.task_id || have.status === 'covered')) {
        // Already made. Keep an OPEN task in step with an edit to the job (date, owner, effort, title). A task a
        // manager has moved keeps its date; a finished or cancelled task is history and is never touched.
        report.skipped++;
        if (opts.dryRun || !have.task_id || !['open', 'in_progress'].includes(have.task_status)) continue;
        const r = await db.query(
          `UPDATE tasks SET title = CASE WHEN source='rhythm' THEN $2 ELSE title END,
                            description = CASE WHEN source='rhythm' THEN $3 ELSE description END,
                            area=$4, start_date=$5, hard_deadline=$6, owner_staff_id=$7,
                            due_date = CASE WHEN $9::boolean THEN due_date ELSE $8::date END, updated_at=now()
            WHERE id=$1 AND (title IS DISTINCT FROM CASE WHEN source='rhythm' THEN $2 ELSE title END
               OR area IS DISTINCT FROM $4 OR start_date IS DISTINCT FROM $5::date OR hard_deadline IS DISTINCT FROM $6::date
               OR owner_staff_id IS DISTINCT FROM $7 OR (NOT $9::boolean AND due_date IS DISTINCT FROM $8::date))`,
          [have.task_id, job.title, f.description, job.area, occ.start, occ.hard, owner, occ.planned, !!have.moved_at]);
        if (r.rowCount) {
          report.updated++;
          await db.query(`INSERT INTO task_assignees (task_id, staff_id, via) VALUES ($1,$2,'person') ON CONFLICT DO NOTHING`, [have.task_id, owner]).catch(() => {});
          await db.query(
            `UPDATE rhythm_occurrences SET base_date=$2, start_date=$3, planned_date=$4, approve_by=$5, due_date=$6, effort_minutes=$7, owner_staff_id=$8 WHERE id=$1`,
            [have.id, occ.base, occ.start, occ.planned, occ.approve_by, occ.due, job.effort_minutes, owner]);
        } else if (Number(have.effort_minutes) !== Number(job.effort_minutes)) {
          await db.query('UPDATE rhythm_occurrences SET effort_minutes=$2 WHERE id=$1', [have.id, job.effort_minutes]);
          report.updated++;
        }
        continue;
      }
      if (opts.dryRun) { report.would_create.push({ job_id: job.id, period: occ.period, planned: occ.planned, owner }); continue; }

      // The occurrence row goes in FIRST: (job_id, period) is unique, so two runs at once cannot both make a task.
      let occId = have ? have.id : null;
      if (!occId) {
        const { rows: [ins] } = await db.query(
          `INSERT INTO rhythm_occurrences (job_id, period, base_date, start_date, planned_date, approve_by, due_date, effort_minutes, owner_staff_id, pack_kind, pack_period)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (job_id, period) DO NOTHING RETURNING id`,
          [job.id, occ.period, occ.base, occ.start, occ.planned, occ.approve_by, occ.due, job.effort_minutes, owner, occ.pack_kind, occ.pack_period]);
        if (!ins) { report.skipped++; continue; }
        occId = ins.id;
      }

      // A b666 pack for this period?
      let pack = null;
      if (occ.pack_kind && occ.pack_period) {
        try {
          const { rows } = await db.query(
            `SELECT p.id, p.status, p.task_id, t.status AS task_status FROM signoff_packs p LEFT JOIN tasks t ON t.id = p.task_id
              WHERE p.kind=$1 AND p.period=$2`, [occ.pack_kind, occ.pack_period]);
          pack = rows[0] || null;
        } catch (e) { if (e.code !== '42P01') throw e; }
      }
      if (pack && ['approved', 'sending', 'done'].includes(pack.status)) {
        // Already ticked or sent: there is nothing left to tick, so no task.
        await db.query(`UPDATE rhythm_occurrences SET status='covered', task_id=$2 WHERE id=$1`, [occId, pack.task_id]);
        report.covered++; continue;
      }
      if (pack && pack.task_id && ['open', 'in_progress'].includes(pack.task_status)) {
        // The pack already has its tick task (b666 made it). Adopt that row; never make a second.
        await db.query(
          `UPDATE tasks SET tags = (SELECT array_agg(DISTINCT x) FROM unnest(tags || $2::text[]) x), area = COALESCE(area, $3),
                            start_date = COALESCE(start_date, $4::date), due_date=$5, hard_deadline=$6, updated_at=now() WHERE id=$1`,
          [pack.task_id, f.tags, job.area, occ.start, occ.planned, occ.due]);
        await db.query('UPDATE rhythm_occurrences SET task_id=$2 WHERE id=$1', [occId, pack.task_id]);
        report.adopted++; report.tasks.push(pack.task_id); continue;
      }
      const src = pack ? 'signoff' : 'rhythm';                                  // same key b666 looks its task up by
      const ref = pack ? `signoff:${pack.id}` : taskRef(job.id, occ.period);
      const { rows: [t] } = await db.query(
        `INSERT INTO tasks (title, description, status, priority, due_date, start_date, hard_deadline, owner_staff_id, source, source_ref,
                            category, area, tags, action_kind, linked_to, linked_id)
         VALUES ($1,$2,'open',$3,$4,$5,$6,$7,$8,$9,'nursery',$10,$11,'do',$12,$13) RETURNING id`,
        [job.title, f.description, f.priority, occ.planned, occ.start, occ.hard, owner, src, ref, job.area, f.tags,
          pack ? 'signoff_pack' : 'rhythm_job', pack ? pack.id : job.id]);
      await db.query(`INSERT INTO task_assignees (task_id, staff_id, via) VALUES ($1,$2,'person') ON CONFLICT DO NOTHING`, [t.id, owner]).catch(() => {});
      await db.query('UPDATE rhythm_occurrences SET task_id=$2 WHERE id=$1', [occId, t.id]);
      if (pack) await db.query('UPDATE signoff_packs SET task_id=$2 WHERE id=$1 AND task_id IS NULL', [pack.id, t.id]);
      report.created++; report.tasks.push(t.id);
    }
  }
  // A weekly job that was not done is replaced by this week's: last week's open row is closed as missed, so the
  // list never fills with the same job over and over. Monthly, termly and yearly jobs stay open until done.
  if (!opts.dryRun) {
    const r = await db.query(
      `UPDATE tasks t SET status='cancelled', completion_note='Missed: the next one has come round', updated_at=now()
         FROM rhythm_occurrences o JOIN rhythm_jobs j ON j.id = o.job_id
        WHERE o.task_id = t.id AND j.recurrence = 'weekly' AND NOT j.statutory AND t.status = 'open' AND t.due_date < $1::date`, [mondayOf(today)]);
    report.missed = r.rowCount;
  }
  return report;
}

/** Retire a job: it stops making tasks, and its open tasks that have not started are cancelled. History stays. */
async function retireJob(db, jobId, staffId) {
  const { rows: [job] } = await db.query(
    `UPDATE rhythm_jobs SET active=false, retired_at=now(), retired_by=$2, updated_by=$2, updated_at=now() WHERE id=$1 AND active RETURNING id`, [jobId, staffId || null]);
  if (!job) return { retired: false, cancelled: 0 };
  const r = await db.query(
    `UPDATE tasks t SET status='cancelled', completion_note='The rhythm job was retired', updated_at=now()
      FROM rhythm_occurrences o WHERE o.task_id = t.id AND o.job_id=$1 AND t.status='open' AND t.source='rhythm'`, [jobId]);
  return { retired: true, cancelled: r.rowCount };
}

/**
 * After a job's pattern is edited (say monthly → every term) its open tasks for periods the new pattern no longer
 * has are cancelled; finished ones stay as history. Tasks for periods it still has are re-dated by generate().
 */
async function pruneOrphans(db, jobId, today) {
  const { rows: [job] } = await db.query('SELECT * FROM rhythm_jobs WHERE id=$1', [jobId]);
  if (!job) return 0;
  const t = today || S.londonYmd();
  const valid = expand(job, addDays(t, -400), addDays(t, 400), await loadAnchors(db)).map(o => o.period);
  const r = await db.query(
    `UPDATE tasks t SET status='cancelled', completion_note='The rhythm job''s pattern was changed', updated_at=now()
       FROM rhythm_occurrences o WHERE o.task_id = t.id AND o.job_id=$1 AND t.status='open' AND t.source='rhythm' AND NOT (o.period = ANY($2::text[]))`, [jobId, valid]);
  return r.rowCount;
}

/**
 * This week's rhythm jobs for one person, for the Today page: the week's own (done ones too, so the week reads
 * as a whole) plus any earlier rhythm job still open. → { week_start, minutes, left_minutes, items:[…] }
 */
async function weekFor(db, staffId, today) {
  const t = today || S.londonYmd();
  const ws = mondayOf(t), we = addDays(ws, 6);
  const { rows } = await db.query(
    `SELECT DISTINCT t.id, t.title, t.area, t.status, o.effort_minutes, t.linked_to, t.linked_id, j.link,
            to_char(t.due_date,'YYYY-MM-DD') AS date, to_char(t.hard_deadline,'YYYY-MM-DD') AS hard, to_char(o.approve_by,'YYYY-MM-DD') AS approve_by
       FROM rhythm_occurrences o JOIN tasks t ON t.id = o.task_id JOIN rhythm_jobs j ON j.id = o.job_id
       LEFT JOIN task_assignees a ON a.task_id = t.id AND a.staff_id = $1
      WHERE (t.owner_staff_id = $1 OR a.staff_id IS NOT NULL) AND t.archived_at IS NULL AND t.status <> 'cancelled'
        AND ((t.due_date BETWEEN $2::date AND $3::date) OR (t.due_date < $2::date AND t.status IN ('open','in_progress')))
      ORDER BY date, t.id`, [Number(staffId), ws, we]);
  const items = rows.map(r => ({ id: r.id, title: r.title, area: r.area, done: r.status === 'done', minutes: Number(r.effort_minutes) || 0,
    date: r.date, day: shortDate(r.date), late: r.date < t && r.status !== 'done',
    why: [r.hard && r.hard !== r.date ? (r.approve_by ? `tick by ${shortDate(r.date)}, it goes ${shortDate(r.hard)}` : `deadline ${shortDate(r.hard)}`) : (r.hard ? 'deadline that day' : ''),
      `about ${r.effort_minutes} min`].filter(Boolean).join(' · '),
    link: r.linked_to === 'signoff_pack' && r.linked_id ? `/signoff-packs.html#pack-${r.linked_id}` : r.link || null }));
  return { week_start: ws, minutes: items.reduce((a, i) => a + i.minutes, 0), left_minutes: items.filter(i => !i.done).reduce((a, i) => a + i.minutes, 0), items };
}

async function beat(db, ctx = {}) {
  const out = { ran: false };
  if (!(await isEnabled(db))) return out;
  const now = ctx.now || new Date();
  const today = S.londonYmd(now);
  if ((await S.getSetting(db, 'rhythm_generated_on', '')) !== today) {
    out.generated = await generate(db, { today });
    await S.setSetting(db, 'rhythm_generated_on', today);
    out.ran = true;
  }
  if (dowOf(today) === 1 && londonHm(now) >= '07:30') {
    const wk = isoWeekKey(today);
    if ((await S.getSetting(db, 'rhythm_week_message_last', '')) !== wk) {
      await S.setSetting(db, 'rhythm_week_message_last', wk);   // marked first: a failed send is not retried into a second message
      out.week_message = await require('./week-message').send(db, { today, now, dryRun: ctx.dryRun, telegram: ctx.telegram });
      out.ran = true;
    }
  }
  return out;
}

module.exports = {
  ROLES, ROLE_LABEL, RECURRENCES, AREAS, HORIZON_DAYS, DEFAULT_ROLE_STAFF,
  addDays, daysBetween, dowOf, mondayOf, isoWeekKey, backToWorkday, onToWorkday, shortDate, londonHm, isWeekend,
  isEnabled, getRoles, activeStaffIds, ownerOf, loadAnchors, loadClosed, openOnOrBefore, expand, expandOpen, describe, seedJobs, generate, retireJob, pruneOrphans, weekFor, beat, taskRef,
  londonYmd: S.londonYmd, getSetting: S.getSetting, setSetting: S.setSetting,
};
