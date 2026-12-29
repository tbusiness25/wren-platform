'use strict';
/**
 * b711 — a DRAFT working pattern from what somebody's rota history shows. Never invents hours: a weekday is
 * only proposed when the person was in on at least 60% of the weeks looked at, with the start and finish they
 * actually had (median). Too little history means no proposal at all.
 */
const S = () => process.env.PG_SCHEMA || 'ladn';
const MIN_WEEKS = 6, WEEKS = 26, SHARE = 0.6;
const mins = t => { const [h, m] = String(t || '').split(':').map(Number); return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null; };
const hm = n => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(Math.round(n % 60)).padStart(2, '0')}`;
const median = a => { const s = a.slice().sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const quarter = n => Math.round(n / 15) * 15;
const weekOf = d => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7)); return t.toISOString().slice(0, 10); };

/** rows: [{date, status, in, out, break_minutes}] for ONE person, any order. Pure. */
function propose(rows) {
  const dated = (rows || []).filter(r => r.date);
  if (!dated.length) return { ok: false, reason: 'No rota history for this person.' };
  const last = dated.reduce((a, r) => (r.date > a ? r.date : a), '');
  const from = new Date(Date.parse(last + 'T00:00:00Z') - WEEKS * 7 * 86400000).toISOString().slice(0, 10);
  const worked = dated.filter(r => r.date > from && /^present/.test(r.status || '') && mins(r.in) != null && mins(r.out) != null && mins(r.out) > mins(r.in));
  const weeks = new Set(worked.map(r => weekOf(r.date)));
  if (weeks.size < MIN_WEEKS) return { ok: false, reason: `Only ${weeks.size} week${weeks.size === 1 ? '' : 's'} with clock times in the rota history: too few to propose hours from.`, weeks: weeks.size, last };
  const days = [];
  for (let i = 0; i < 5; i++) {                       // 0 = Monday, as the pattern tables store it
    const mine = worked.filter(r => (new Date(r.date + 'T00:00:00Z').getUTCDay() + 6) % 7 === i);
    const share = new Set(mine.map(r => weekOf(r.date))).size / weeks.size;
    if (share < SHARE) { days.push({ day_of_week: i, is_off: true, share: Math.round(share * 100) }); continue; }
    const start = quarter(median(mine.map(r => mins(r.in)))), end = quarter(median(mine.map(r => mins(r.out))));
    const brk = mine.filter(r => r.break_minutes != null).map(r => Number(r.break_minutes));
    // No break recorded: the contract's unpaid hour for a day over six hours, and it says so.
    const lunch = brk.length ? quarter(median(brk)) : (end - start > 360 ? 60 : 0);
    days.push({ day_of_week: i, is_off: false, shift_start: hm(start), shift_end: hm(end), break_minutes: lunch, break_assumed: !brk.length,
      hours: Math.round((end - start - lunch) / 60 * 100) / 100, share: Math.round(share * 100), seen: mine.length });
  }
  const weekly = Math.round(days.reduce((n, d) => n + (d.hours || 0), 0) * 100) / 100;
  if (!(weekly > 0)) return { ok: false, reason: 'No weekday is worked regularly enough to propose a pattern.', weeks: weeks.size, last };
  return { ok: true, days, weekly_hours: weekly, weeks: weeks.size, from: worked.reduce((a, r) => (r.date < a ? r.date : a), last), last };
}

async function historyFor(db, staffId) {
  const { rows } = await db.query(
    `SELECT date::text AS date, status, COALESCE(in_time, planned_start)::text AS "in", COALESCE(out_time, planned_end)::text AS "out", break_minutes
       FROM ${S()}.rota_history_days WHERE staff_id=$1 ORDER BY date DESC LIMIT 400`, [staffId]);
  return rows;
}

/** Draft proposals for every current person with no timed pattern (or the ids given). Writes drafts only. */
async function draftAll(db, { staffIds } = {}) {
  const LES = require('../services/leave-entitlement-service');
  const { rows } = await db.query(`SELECT id FROM ${S()}.staff WHERE COALESCE(is_active,true) AND NOT COALESCE(terminated,false) AND NOT COALESCE(is_demo,false) ORDER BY id`);
  const out = [];
  for (const { id } of rows) {
    if (staffIds && !staffIds.includes(id)) continue;
    const p = await LES.workPatternFor(db, id);
    if (p.dayHours) continue;
    const pr = propose(await historyFor(db, id));
    await db.query(
      `INSERT INTO ${S()}.work_pattern_proposals (staff_id, days, basis, status) VALUES ($1,$2::jsonb,$3::jsonb,'draft')
       ON CONFLICT (staff_id) WHERE status='draft' DO UPDATE SET days=EXCLUDED.days, basis=EXCLUDED.basis, created_at=now()`,
      [id, pr.ok ? JSON.stringify(pr.days) : null, JSON.stringify({ ...pr, days: undefined })]);
    out.push({ staff_id: id, ...pr });
  }
  return out;
}

/** A manager confirms a draft: it becomes the person's current schedule (the one the rota reads). */
async function confirm(db, id, by) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows: [p] } = await client.query(`SELECT * FROM ${S()}.work_pattern_proposals WHERE id=$1 AND status='draft' FOR UPDATE`, [id]);
    if (!p || !p.days) throw Object.assign(new Error('There is no draft with hours to confirm'), { code: 'bad' });
    await client.query(`UPDATE ${S()}.staff_work_patterns SET effective_to=CURRENT_DATE - 1, updated_at=now() WHERE staff_id=$1 AND effective_to IS NULL`, [p.staff_id]);
    for (const d of p.days) await client.query(
      `INSERT INTO ${S()}.staff_work_patterns (staff_id, day_of_week, is_off, shift_start, shift_end, lunch_break_minutes, effective_from, notes, created_at, updated_at)
       VALUES ($1,$2,$3,$4::time,$5::time,$6,CURRENT_DATE,'Confirmed from rota history',now(),now())`,
      [p.staff_id, d.day_of_week, !!d.is_off, d.is_off ? null : d.shift_start, d.is_off ? null : d.shift_end, d.is_off ? 0 : d.break_minutes]);
    await client.query(`UPDATE ${S()}.work_pattern_proposals SET status='confirmed', decided_by=$2, decided_at=now() WHERE id=$1`, [id, by]);
    await client.query('COMMIT');
    return { ok: true, staff_id: p.staff_id };
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
}

module.exports = { propose, draftAll, confirm, historyFor, MIN_WEEKS };
