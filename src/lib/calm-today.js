'use strict';
const DP = require('./day-plan');
const gate = require('./name-gate');
const { STATE_LABEL, LABEL } = require('./claude-queue');

const HARD_WINDOW = 14;
const CATS = ['children', 'statutory', 'families', 'staff', 'money', 'other'];
const CAT_WHY = { children: 'it is about the children', statutory: 'it is something we have to do', families: 'a family is involved', staff: 'it is for the team', money: 'it is about money', other: 'it is next on your list' };

const ymd = (v) => {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;   // pg DATE: never toISOString()
};
const daysBetween = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 864e5);
const nice = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', '');

function category(t) {
  const text = `${t.title || ''} ${(t.tags || []).join(' ')}`;
  if (/safeguard|child protection|allerg|medicine|medication|ratio|first aid|accident|injur|\bSEND?\b/i.test(text)) return 'children';
  if (t.area === 'Children & families') return /parent|famil|booking|session|enquir|complain|email/i.test(text) ? 'families' : 'children';
  if (t.area === 'Compliance & safeguarding' || /ofsted|inspect|statutory|funding|headcount|census|hmrc|pension|\bDBS\b|fire (drill|risk|safety)|insurance|\bICO\b|RIDDOR|licen[cs]e/i.test(text)) return 'statutory';
  if (/parent|famil|email:family/i.test(text)) return 'families';
  if (t.area === 'Staff & HR') return 'staff';
  if (t.area === 'Money') return 'money';
  return 'other';
}
const isSafeguardingMail = (t) => (t.tags || []).includes('email:safeguarding');

/** Pure. Rank one task for `today`; null = never one of the three. */
function rank(t, today, staffId) {
  if (t.action_kind === 'claude') return null;
  if ((t.tags || []).includes('Check if done')) return null;
  if (t.start_date && ymd(t.start_date) > today) return null;
  const hard = ymd(t.hard_deadline), due = ymd(t.due_date);
  const hardIn = hard ? daysBetween(today, hard) : null;
  const dueIn = due ? daysBetween(today, due) : null;
  if (t.action_kind === 'waiting' && !(hardIn != null && hardIn <= 3)) return null;
  const cat = category(t);
  const score = (DP.scoreTask(t, today, staffId) || { score: 0 }).score;
  let tier = 3;
  if (isSafeguardingMail(t)) tier = 0;
  else if (hardIn != null && hardIn <= HARD_WINDOW) tier = 1;
  else if ((dueIn != null && dueIn <= 7) || t.priority === 'urgent' || t.priority === 'high' || t.status === 'in_progress'
    || (t.pinned_by != null && Number(t.pinned_by) === Number(staffId)) || (t.source === 'inbox' && (t.tags || []).includes('inbox-email'))) tier = 2;
  let why;
  if (tier === 0) why = 'a safeguarding email is waiting';
  else if (tier === 1) why = hardIn < 0 ? `the real date was ${nice(hard)}` : hardIn === 0 ? 'the real deadline is today' : `real deadline ${nice(hard)}`;
  else if (dueIn === 0) why = `your date is today, and ${CAT_WHY[cat]}`;
  else if (dueIn != null && dueIn < 0) why = `you planned it for ${nice(due)}, and ${CAT_WHY[cat]}`;
  else why = CAT_WHY[cat];
  return { tier, cat, score, why, when: tier === 1 ? hard : (hard || due || '9999') };
}

function compare(a, b) {
  const x = a._r, y = b._r;
  if (x.tier !== y.tier) return x.tier - y.tier;
  if (x.tier === 1 && x.when !== y.when) return x.when < y.when ? -1 : 1;
  if (x.cat !== y.cat) return CATS.indexOf(x.cat) - CATS.indexOf(y.cat);
  if (x.score !== y.score) return y.score - x.score;
  if (x.when !== y.when) return x.when < y.when ? -1 : 1;
  return a.id - b.id;
}

/** The one "do it" link. href null = open the task itself. */
function doIt(t) {
  if (t.linked_to === 'comms_email' && t.linked_id) return { label: 'Open the email', href: `/admin/communications/gmail-inbox?email=${Number(t.linked_id)}` };
  if (t.linked_to === 'vegetarian_dishes') return { label: 'Open the form', href: '/roost/kitchen.html#tab=vegetarian' };
  if (t.source === 'review' || (t.tags || []).includes('review')) return { label: 'Read it', href: '/to-review.html' };
  if (t.action_kind === 'decide') return { label: 'Decide', href: `/admin/cockpit/decisions?open=${Number(t.id)}` };
  return { label: 'Do it', href: null };
}

async function openTasks(db, staffId) {
  const { rows } = await db.query(`
    SELECT t.* FROM tasks t
     WHERE t.status IN ('open','in_progress') AND t.archived_at IS NULL AND t.parent_task_id IS NULL
       AND (t.owner_staff_id = $1 OR EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.staff_id = $1 AND COALESCE(a.status,'open') <> 'done'))`, [Number(staffId)]);
  return rows;
}

function pickThree(rows, today, staffId) {
  return rows.map((t) => Object.assign({ _r: rank(t, today, staffId) }, t)).filter((t) => t._r).sort(compare).slice(0, 3);
}

/** The start of "new since last time": the previous weekday at 07:30 London. */
const SINCE_SQL = `((SELECT max(d) FROM generate_series(($1::date - 4), ($1::date - 1), '1 day') d WHERE extract(isodow FROM d) < 6)::date + time '07:30') AT TIME ZONE 'Europe/London'`;

/** One line about email. Never says "handled" about an email nobody has sorted. */
function emailSentence(c) {
  if (!c.total) return 'No new emails.';
  const head = `${c.total} new email${c.total === 1 ? '' : 's'}`;
  if (c.untriaged === c.total) return `${head}: not sorted yet.`;
  const bits = [c.need ? `${c.need} need${c.need === 1 ? 's' : ''} you, ${c.need === 1 ? "it's" : "they're"} on your list` : 'none need you'];
  if (c.awaiting) bits.push(`${c.awaiting} ${c.awaiting === 1 ? 'is' : 'are'} waiting for an ordinary reply`);
  if (c.untriaged) bits.push(`${c.untriaged} not sorted yet`);
  const rest = c.total - c.need - c.awaiting - c.untriaged;
  if (rest > 0) bits.push(c.need || c.awaiting || c.untriaged ? 'the rest are handled or filed' : 'all handled or filed');
  return `${head}: ${bits.join('; ')}.`;
}

async function emailLine(db, today, staffId) {
  try {
    // b787: whose mail this person sees (settings.mail_scope), the same rule as Roost Mail
    const mr = require('./mail/route');
    const sc = staffId == null ? null : mr.scopeSql(await mr.scopeForRequest(db, staffId), 'comms_email_queue');
    const { rows: [c] } = await db.query(`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE triage_label IN ('needs_you','safeguarding') AND triage_task_id IS NOT NULL)::int AS need,
             count(*) FILTER (WHERE triage_awaiting AND triage_task_id IS NULL AND status = 'pending')::int AS awaiting,
             count(*) FILTER (WHERE triaged_at IS NULL)::int AS untriaged
        FROM comms_email_queue
       WHERE direction IS DISTINCT FROM 'out' AND received_at >= ${SINCE_SQL}${sc ? ' AND ' + sc : ''}`, [today]);
    return { ...c, text: emailSentence(c) };
  } catch (_) { return null; }   // an edition without the mail queue or the b704 columns: no line at all
}

async function isQuiet(db, staffId, today) {
  const { rows } = await db.query(`SELECT 1 FROM today_quiet WHERE staff_id = $1 AND quiet_date = $2`, [Number(staffId), today]);
  return rows.length > 0;
}
async function setQuiet(db, staffId, on, today = DP.londonToday()) {
  if (on) await db.query(`INSERT INTO today_quiet (staff_id, quiet_date) VALUES ($1,$2) ON CONFLICT (staff_id, quiet_date) DO NOTHING`, [Number(staffId), today]);
  else await db.query(`DELETE FROM today_quiet WHERE staff_id = $1 AND quiet_date = $2`, [Number(staffId), today]);
}

async function claudeItems(db, staffId) {
  const { rows } = await db.query(`
    SELECT id, title, claude_state FROM tasks
     WHERE claude_state IS NOT NULL AND status IN ('open','in_progress') AND archived_at IS NULL
       AND ($2 = ANY(tags) OR claude_state = 'refused') AND (owner_staff_id = $1 OR created_by = $1 OR claude_queued_by = $1)
     ORDER BY CASE claude_state WHEN 'ready_to_review' THEN 1 WHEN 'refused' THEN 2 WHEN 'failed' THEN 3 WHEN 'in_progress' THEN 4 ELSE 5 END, claude_queued_at, id`,
  [Number(staffId), LABEL]);
  return rows.map((r) => ({ id: r.id, title: r.title, state: r.claude_state, label: STATE_LABEL[r.claude_state] }));
}

/** What the Today view draws. */
async function view(db, staffId, { today = DP.londonToday() } = {}) {
  const quiet = await isQuiet(db, staffId, today);
  const rows = await openTasks(db, staffId);
  let three = pickThree(rows, today, staffId);
  // b768 — when "your day in blocks" is on, the three ARE that plan's musts still open (one plan, one place), with
  // any safeguarding email in front as always. Off, or the blocks cannot be worked out: exactly as before.
  let blocks = null;
  try { blocks = await require('./day-blocks').forView(db, staffId, today); } catch (_) { blocks = null; }
  if (blocks) {
    const byId = new Map(rows.map((t) => [Number(t.id), t]));
    const why = new Map(blocks.items.filter((i) => i.kind === 'focus').flatMap((i) => i.tasks.map((t) => [Number(t.id), t.why])));
    const musts = blocks.musts.map((id) => byId.get(Number(id))).filter(Boolean)
      .map((t) => Object.assign({ _r: Object.assign({ tier: 3 }, rank(t, today, staffId) || {}, { why: why.get(Number(t.id)) }) }, t));
    const urgent = three.filter((t) => t._r.tier === 0 && !musts.some((m) => m.id === t.id));
    three = [...urgent, ...musts];
  }
  if (quiet) { three = three.filter((t) => t._r.tier === 0); blocks = null; }
  // b791/board-20261224: "N things need you", counted now (not this morning's number). Switch off: nothing is read, nothing is shown.
  let needsYou = null;
  if (!quiet) {
    try { const NY = require('./needs-you'); if (await NY.enabled(db)) { const m = await NY.morning(db, staffId, { model: false }); if (m.total) needsYou = { total: m.total }; } } catch (_) { needsYou = null; }
  }
  const claude = quiet ? [] : await claudeItems(db, staffId);
  // 24 Dec 2026: Ahead's one line for today (null while it is off, and when its task is already one of the three)
  let ahead = quiet ? null : await require('./ahead').lineFor(db, staffId, today);
  if (ahead && three.some((t) => Number(t.id) === Number(ahead.task_id))) ahead = null;
  return {
    date: today, quiet, blocks, needs_you: needsYou, ahead,
    three: three.map((t) => ({ id: t.id, title: t.title, area: t.area, why: t._r.why, do: doIt(t), safeguarding: t._r.tier === 0 })),
    claude: { working: claude.filter((c) => c.state === 'queued' || c.state === 'in_progress').length,
              ready: claude.filter((c) => c.state === 'ready_to_review').length,
              stuck: claude.filter((c) => c.state === 'refused' || c.state === 'failed').length, items: claude },
    email: quiet ? null : await emailLine(db, today, staffId),
  };
}

// ── the 07:30 message ────────────────────────────────────────────────────────
const setting = async (db, key) => {
  const { rows: [r] } = await db.query(`SELECT value FROM settings WHERE key = $1`, [key]);
  return String((r && r.value) || '').replace(/"/g, '').trim();
};

/** The text that may leave Wren: three things and one line on email. Names masked; safeguarding never described. */
async function messageText(db, staffId, { today = DP.londonToday(), link = 'https://admin.example-nursery.co.uk/roost/tasks.html#tab=today' } = {}) {
  const names = await gate.loadNames(db);
  const three = pickThree(await openTasks(db, staffId), today, staffId);
  const lines = [`Good morning. ${three.length === 0 ? 'Nothing is pressing today.' : three.length === 1 ? 'One thing today:' : `${three.length === 2 ? 'Two' : 'Three'} things today:`}`];
  three.forEach((t, i) => {
    let title = DP.safeTitle(t.title, t.area, new Set());
    if (isSafeguardingMail(t)) title = 'A safeguarding task (open Wren to see it)';
    lines.push(`${i + 1}. ${gate.redact(title, names)}`);
  });
  const a = await require('./ahead').lineFor(db, staffId, today);
  if (a && !three.some((t) => Number(t.id) === Number(a.task_id))) lines.push('', gate.redact(a.text, names));
  const e = await emailLine(db, today, staffId);
  if (e) lines.push('', e.text);
  lines.push('', link);
  return lines.join('\n');
}

/**
 * Is a morning message due, and what does it say? Marks today as sent before returning the text, so a failing
 * send is not repeated all morning. Off unless settings.calm_morning_enabled is 'true'.
 */
async function morning(db, { now = new Date(), dryRun = false } = {}) {
  if ((await setting(db, 'calm_morning_enabled')) !== 'true') return { due: false, why: 'off' };
  const f = (o) => new Intl.DateTimeFormat('en-GB', Object.assign({ timeZone: 'Europe/London' }, o)).format(now);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(now);
  const dow = f({ weekday: 'short' });
  if (dow === 'Sat' || dow === 'Sun') return { due: false, why: 'weekend' };
  const time = f({ hour: '2-digit', minute: '2-digit', hour12: false });
  if (time < '07:25' || time > '10:00') return { due: false, why: 'not the time' };
  if ((await setting(db, 'calm_morning_sent_on')) === today) return { due: false, why: 'already sent' };
  const text = await messageText(db, 1, { today });
  if (!dryRun) await db.query(`INSERT INTO settings (key, value) VALUES ('calm_morning_sent_on', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [today]);
  return { due: true, text, today };
}

module.exports = { category, rank, compare, doIt, pickThree, openTasks, emailSentence, emailLine, isQuiet, setQuiet, claudeItems, view, messageText, morning, CATS };
