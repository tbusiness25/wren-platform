'use strict';

const STATUTORY_RE = /(safeguard|ofsted|inspect|fund|ratio|fire|medic|dbs|payroll|invoice|hmrc|pension|statutory|deadline|census|headcount|insurance)/i;

function londonToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function ymd(v) {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  const d = v instanceof Date ? v : new Date(v);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
const daysBetween = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 864e5);

/** Pure: score one task row for `today`. Returns { score, why } or null when it should not be picked. */
function scoreTask(t, today, staffId) {
  if (t.action_kind === 'claude') return null;
  const hard = ymd(t.hard_deadline), due = ymd(t.due_date);
  const hardIn = hard ? daysBetween(today, hard) : null;
  const dueIn = due ? daysBetween(today, due) : null;
  if (t.action_kind === 'waiting' && !(hardIn != null && hardIn <= 3)) return null;
  let score = 0; const why = [];
  if (hardIn != null) {
    if (hardIn < 0) { score += 100; why.push(`deadline passed ${-hardIn} day${hardIn === -1 ? '' : 's'} ago`); }
    else if (hardIn === 0) { score += 95; why.push('deadline today'); }
    else if (hardIn <= 3) { score += 85; why.push(`deadline in ${hardIn} day${hardIn === 1 ? '' : 's'}`); }
    else if (hardIn <= 7) { score += 70; why.push(`deadline in ${hardIn} days`); }
  }
  if (dueIn != null && !(hardIn != null && hardIn <= 7)) {
    if (dueIn < 0) { score += 60 + Math.min(20, -dueIn); why.push(`${-dueIn} day${dueIn === -1 ? '' : 's'} overdue`); }
    else if (dueIn === 0) { score += 55; why.push('due today'); }
    else if (dueIn <= 3) { score += 35; why.push(`due in ${dueIn} day${dueIn === 1 ? '' : 's'}`); }
  }
  if (t.priority === 'urgent') { score += 30; why.push('urgent'); }
  else if (t.priority === 'high') { score += 15; why.push('high priority'); }
  if (t.pinned_by != null && Number(t.pinned_by) === Number(staffId)) { score += 25; why.push('you pinned it'); }
  if (t.status === 'in_progress') { score += 10; why.push('already started'); }
  const labels = (Array.isArray(t.tags) ? t.tags : []).join(' ');
  if (STATUTORY_RE.test(`${labels} ${t.area || ''} ${t.title || ''}`)) { score += 20; why.push('statutory or money'); }
  if (labels.includes('inbox') && labels.includes(`for:${({ 1: 'toby', 13: 'clare', 43: 'cally' })[staffId] || 'x'}`)) { score += 10; why.push('in your inbox'); }
  if (t.action_kind === 'decide') { score += 5; why.push('a decision someone is waiting on'); }
  return { score, why };
}

/**
 * Today's plan for one person. `db` is a pg pool/client with search_path on the tenant schema.
 * @returns {{date, staff_id, must:[...], quick:object|null, counts:{open, overdue, picked}}}
 */
async function pickToday(db, staffId, { today = londonToday(), max = 5 } = {}) {
  const sid = Number(staffId);
  const { rows } = await db.query(`
    SELECT DISTINCT t.id, t.title, t.area, t.action_kind, t.status, t.priority, t.mode, t.tags,
           t.due_date, t.hard_deadline, t.pinned_by, t.owner_staff_id
      FROM tasks t
      LEFT JOIN task_assignees a ON a.task_id = t.id AND a.staff_id = $1 AND COALESCE(a.status,'open') <> 'done'
     WHERE t.status IN ('open','in_progress') AND t.archived_at IS NULL AND t.parent_task_id IS NULL
       AND (t.owner_staff_id = $1 OR a.staff_id IS NOT NULL)`, [sid]);
  const scored = [];
  let overdue = 0;
  for (const t of rows) {
    const d = ymd(t.hard_deadline) || ymd(t.due_date);
    const first = [ymd(t.hard_deadline), ymd(t.due_date)].filter(Boolean).sort()[0];
    if (first && first < today) overdue++;
    const s = scoreTask(t, today, sid);
    if (s && s.score > 0) scored.push({ id: t.id, title: t.title, area: t.area, kind: t.action_kind, priority: t.priority,
      due: d, score: s.score, why: s.why.join(', ') });
  }
  scored.sort((a, b) => b.score - a.score || String(a.due || '9').localeCompare(String(b.due || '9')) || a.id - b.id);
  const must = scored.slice(0, max);
  let quick = null;
  if (must.length < max) {
    const q = rows.find(t => t.mode === 'quick' && !must.some(m => m.id === t.id) && t.action_kind !== 'claude' && t.action_kind !== 'waiting');
    if (q) quick = { id: q.id, title: q.title, area: q.area, why: 'a quick one if you get five minutes' };
  }
  // 24 Dec 2026: Ahead's one line for the day (null while it is off, and when its task is already picked above)
  let ahead = await require('./ahead').lineFor(db, sid, today);
  if (ahead && [...must, quick].some(m => m && Number(m.id) === Number(ahead.task_id))) ahead = null;
  return { date: today, staff_id: sid, must, quick, ahead, counts: { open: rows.length, overdue, picked: must.length + (quick ? 1 : 0) } };
}

function safeTitle(title, area, names) {
  if (/safeguard|concern|lado|child protection|disclos|allegation/i.test(`${title} ${area}`)) return 'A safeguarding task (open Wren to see it)';
  const words = String(title || '').toLowerCase().match(/[a-z][a-z'-]{2,}/g) || [];
  if (words.some(w => names.has(w))) return `A ${String(area || 'nursery').toLowerCase()} task (open Wren to see it)`;
  return String(title || '').slice(0, 110);
}

function planText(plan, { names = new Set(), link = '' } = {}) {
  const lines = [`☀️ Today (${new Date(plan.date + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' })}) — ${plan.must.length} thing${plan.must.length === 1 ? '' : 's'} to do:`];
  plan.must.forEach((m, i) => lines.push(`${i + 1}. ${safeTitle(m.title, m.area, names)} — ${m.why}`));
  if (plan.quick) lines.push(`Quick one: ${safeTitle(plan.quick.title, plan.quick.area, names)}`);
  if (plan.counts.overdue > plan.must.length) lines.push(`(${plan.counts.overdue} overdue in all; these are the ones that matter most today.)`);
  if (plan.ahead) lines.push(plan.ahead.text);
  if (link) lines.push(link);
  return lines.join('\n');
}

module.exports = { pickToday, scoreTask, safeTitle, planText, londonToday, STATUTORY_RE };
