'use strict';

const TZ = 'Europe/London';
const START = require('./sickness-start');

/** Today in Europe/London as YYYY-MM-DD. */
function londonToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date());
}

/** 'YYYY-MM-DD' n weeks before `ymd`. */
function weeksBefore(ymd, weeks) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - Math.round(Number(weeks) * 7));
  return d.toISOString().slice(0, 10);
}

const ymd = v => {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  return new Date(v).toLocaleDateString('en-CA', { timeZone: TZ });
};

/**
 * Bradford Factor over an arbitrary window.
 *
 * services/bradford-factor.js fixes the window at 52 weeks and has no way to
 * ask for another; a stage with a 26-week lookback needs one. The merge rule is
 * deliberately identical: absence_requests is authoritative for the Wren era,
 * so an hr_absences row starting on the same day is dropped rather than counted
 * a second time.
 */
async function bradford(db, staffId, from, to, opts = {}) {   // opts.whole: plain days off, ignoring a fresh start
  const [{ rows: hist }, { rows: reqs }] = await Promise.all([
    db.query(`
      SELECT start_date, end_date, duration_days AS days
        FROM hr_absences
       WHERE staff_id = $1 AND LOWER(absence_type) LIKE 'sick%'
         AND start_date >= $2::date AND start_date <= $3::date`, [staffId, from, to]),
    db.query(`
      SELECT start_date, end_date, days_count AS days
        FROM absence_requests
       WHERE staff_id = $1 AND status = 'approved'
         AND (LOWER(request_type) = 'sick' OR LOWER(absence_type) = 'sick')
         AND start_date >= $2::date AND start_date <= $3::date`, [staffId, from, to]),
  ]);
  // 2026-10-01 — one illness is ONE episode. BrightHR stores most sickness as one row per day
  // (50 of 52 rows in the last year were single days), and the two stores overlap, so counting
  // rows made S — which Bradford squares — up to twice the truth (one member of staff scored
  // 6,069 on 17 "episodes" that were 9 illnesses). Every sick weekday from either store goes
  // into one set; a run of consecutive working days (weekends do not break it) is one episode.
  // D stays the stored duration where one exists, else the number of sick weekdays.
  const isWeekday = d => { const w = d.getUTCDay(); return w !== 0 && w !== 6; };
  const dayset = new Set();
  for (const r of [...hist, ...reqs]) {
    const a = ymd(r.start_date), b = ymd(r.end_date) || a;
    if (!a) continue;
    for (let d = new Date(a + 'T00:00:00Z'), e = new Date((b < a ? a : b) + 'T00:00:00Z'); d <= e; d.setUTCDate(d.getUTCDate() + 1)) {
      if (isWeekday(d)) dayset.add(d.toISOString().slice(0, 10));
    }
  }
  const sorted = [...dayset].sort();
  const episodes = [];
  for (const day of sorted) {
    const last = episodes[episodes.length - 1];
    if (last) {
      const nxt = new Date(last.to + 'T00:00:00Z');
      do { nxt.setUTCDate(nxt.getUTCDate() + 1); } while (!isWeekday(nxt));
      if (nxt.toISOString().slice(0, 10) === day) { last.to = day; last.days += 1; continue; }
    }
    episodes.push({ start_date: day, end_date: day, from: day, to: day, days: 1 });
  }
  // Question 10 — a fresh start: an illness that began before the start day is dropped whole, not cut at the day.
  const first = opts.whole ? from : START.floor(from, to, await START.startDate(db));
  for (let i = episodes.length - 1; i >= 0; i--) if (episodes[i].from < first) episodes.splice(i, 1);
  const S = episodes.length;
  const D = episodes.reduce((sum, ep) => sum + ep.days, 0);
  return {
    counted_from: first,
    score: Math.round(S * S * D),
    instances: S,
    days: Math.round(D * 10) / 10,
    episodes: episodes.map(e => ({ from: e.from, to: e.to, days: e.days })),
  };
}

/**
 * Late arrivals in a window, counted the same way the Lateness report counts
 * them: first clock-in of the day against the rota (then the contracted
 * pattern), with the grace period applied. A day with no recorded arrival is
 * not late — it is not counted at all.
 *
 * Re-implemented here as SQL rather than reusing the route's in-memory analysis
 * because this runs for every member of staff at once and the route's shape is
 * one window at a time.
 */
async function lateCount(db, staffId, from, to, graceMinutes) {
  const grace = Number.isFinite(Number(graceMinutes)) ? Math.max(0, Number(graceMinutes)) : 5;
  const { rows } = await db.query(`
    WITH arrivals AS (
      SELECT DISTINCT ON (e.staff_id, (e.event_time AT TIME ZONE '${TZ}')::date)
             e.staff_id,
             (e.event_time AT TIME ZONE '${TZ}')::date AS d,
             (e.event_time AT TIME ZONE '${TZ}')::time AS t
        FROM staff_clock_events_current e
       WHERE e.event_type = 'clock_in'
         AND e.staff_id = $1
         AND (e.event_time AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date
       ORDER BY e.staff_id, (e.event_time AT TIME ZONE '${TZ}')::date, e.event_time ASC
    ),
    sched AS (
      SELECT rs.staff_id, rs.shift_date AS d, rs.planned_start AS start_t
        FROM rota_shifts rs
       WHERE rs.staff_id = $1
         AND rs.shift_date BETWEEN $2::date AND $3::date
         AND rs.planned_start IS NOT NULL
         AND COALESCE(rs.is_absent, false) = false
         AND COALESCE(rs.is_open, false) = false
    )
    SELECT a.d::text AS date,
           to_char(a.t, 'HH24:MI')       AS arrived_at,
           to_char(s.start_t, 'HH24:MI') AS scheduled_start,
           (EXTRACT(EPOCH FROM (a.t - s.start_t)) / 60)::int AS minutes_late
      FROM arrivals a
      JOIN sched s ON s.staff_id = a.staff_id AND s.d = a.d
     WHERE (EXTRACT(EPOCH FROM (a.t - s.start_t)) / 60) > $4
     ORDER BY a.d DESC`, [staffId, from, to, grace]);
  return { score: rows.length, instances: rows.length, days: 0, occurrences: rows };
}

/**
 * Render a stage's letter template.
 *
 * Deliberately a dumb {{token}} substitution and nothing else — no conditionals,
 * no loops. The template is a letter a manager will read, correct and sign; the
 * moment it becomes a language it becomes something nobody edits.
 *
 * An unknown token is left standing rather than blanked, so a typo shows up in
 * the draft instead of silently producing a sentence with a hole in it.
 */
function renderLetter(template, vars) {
  if (!template) return '';
  return String(template).replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (whole, key) => {
    const v = vars[key.toLowerCase()];
    return (v === undefined || v === null || v === '') ? whole : String(v);
  });
}

/**
 * Evaluate every active stage for one person.
 *
 * Returns the stages they are OVER, highest threshold first. The caller decides
 * what to do about it — this function writes nothing.
 *
 * Only the highest crossed stage of each kind is acted on. Somebody who arrives
 * at a Bradford score of 420 has crossed all four; raising four drafts at once
 * would be a pile of paper, not a process, and would skip the informal
 * conversation that should have happened at 50.
 */
const OUTCOME_RANK = { verbal_warning: 1, written_warning: 2, final_written_warning: 3 };
const stageRank = st => OUTCOME_RANK[st.outcome_key] || 0;

async function loadHistory(db, staffId, today) {
  const t0 = today || londonToday();
  const [{ rows: trig }, { rows: loose }] = await Promise.all([
    db.query(`
      SELECT t.kind, t.status, t.approved_at, t.dismissed_at, t.case_id,
             c.outcome, c.outcome_on, c.warning_expires_on, c.closed_on
        FROM hr_warning_triggers t
        LEFT JOIN disciplinary_cases c ON c.id = t.case_id
       WHERE t.staff_id = $1 AND t.status IN ('approved','dismissed')`, [staffId]),
    db.query(`
      SELECT c.outcome, c.outcome_on, c.warning_expires_on
        FROM disciplinary_cases c
       WHERE c.staff_id = $1 AND c.case_type = 'capability' AND c.outcome IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM hr_warning_triggers t WHERE t.case_id = c.id)`, [staffId]),
  ]);
  const hist = {};
  const of = k => (hist[k] = hist[k] || { rank: 0, inProgress: false, lastStepOn: null });
  const step = (h, d) => { const v = ymd(d); if (v && (!h.lastStepOn || v > h.lastStepOn)) h.lastStepOn = v; };
  const live = r => r.warning_expires_on && ymd(r.warning_expires_on) >= t0;
  for (const r of trig) {
    const h = of(r.kind);
    if (r.status === 'dismissed') { step(h, r.dismissed_at); continue; }
    step(h, r.approved_at);
    if (r.case_id && !r.outcome && !r.closed_on) h.inProgress = true;
    if (r.outcome) step(h, r.outcome_on);
    if (live(r)) h.rank = Math.max(h.rank, OUTCOME_RANK[r.outcome] || 0);
  }
  for (const r of loose) {
    for (const k of ['bradford', 'lateness']) {
      const h = of(k);
      step(h, r.outcome_on);
      if (live(r)) h.rank = Math.max(h.rank, OUTCOME_RANK[r.outcome] || 0);
    }
  }
  return hist;
}

/** Has there been an absence episode / late arrival strictly after `since`? */
function freshSince(m, since) {
  if (!since) return true;
  if (Array.isArray(m.episodes)) return m.episodes.some(e => e.from > since);
  if (Array.isArray(m.occurrences)) return m.occurrences.some(o => String(o.date) > since);
  return false;
}

async function evaluate(db, staffId, stages, opts = {}) {
  const today = opts.today || londonToday();
  const grace = opts.graceMinutes;
  const history = opts.history || null;   // from loadHistory(); null = the old, ladder-less answer
  const out = [];
  const byKind = new Map();   // kind → measurement, computed once per lookback

  for (const st of stages) {
    if (!st.is_active) continue;
    const weeks = Number(st.lookback_weeks) || 52;
    const cacheKey = `${st.kind}|${weeks}`;
    if (!byKind.has(cacheKey)) {
      const from = weeksBefore(today, weeks);
      const m = st.kind === 'lateness'
        ? await lateCount(db, staffId, from, today, grace)
        : await bradford(db, staffId, from, today);
      byKind.set(cacheKey, { ...m, from: m.counted_from || from, to: today, weeks });
    }
    const m = byKind.get(cacheKey);
    if (m.score >= Number(st.threshold)) {
      if (history) {
        // The ladder: never more than one step above the live warning, and
        // never a stage at or below one they already hold (an informal chat
        // and a verbal are both open to someone with no live warning).
        const h = history[st.kind] || { rank: 0 };
        const r = stageRank(st);
        if (r > h.rank + 1) continue;
        if (h.rank > 0 && r <= h.rank) continue;
      }
      out.push({ stage: st, measurement: m });
    }
  }

  // Highest threshold wins, per kind.
  const best = new Map();
  for (const c of out) {
    const k = c.stage.kind;
    if (!best.has(k) || Number(c.stage.threshold) > Number(best.get(k).stage.threshold)) best.set(k, c);
  }
  let picked = [...best.values()];
  if (history) {
    picked = picked.filter(c => {
      const h = history[c.stage.kind];
      if (!h) return true;
      if (h.inProgress) return false;
      return freshSince(c.measurement, h.lastStepOn);
    });
  }
  return picked.sort((a, b) => Number(b.stage.threshold) - Number(a.stage.threshold));
}

function stagePosition(stages, kind, score) {
  const active = (stages || [])
    .filter(s => s.kind === kind && s.is_active)
    .sort((a, b) => Number(a.threshold) - Number(b.threshold));
  let current = null;
  for (const s of active) {
    if (Number(score) >= Number(s.threshold)) current = s;
  }
  const band = !current ? 'good' : (current.outcome_key ? 'concern' : 'watch');
  return { stages: active, current, band };
}

module.exports = {
  TZ, londonToday, weeksBefore, ymd,
  bradford, lateCount, renderLetter, evaluate,
  loadHistory, stageRank, OUTCOME_RANK, stagePosition,
};
