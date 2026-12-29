'use strict';
const packs = require('./context-pack');
const { SAFEGUARD_RE } = require('./safeguarding-keywords');
const DP = require('./day-plan');

const OWNER_ID = 1;
const NOREPLY = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|noreply|notifications?|mailer|bounce|newsletter|news|marketing)[@=+._-]/i;
const BULK_BODY = /\b(unsubscribe|view (this email )?(in|on) (your )?(web ?)?browser|manage (your )?(email )?preferences)\b/i;
const LEGAL = /\b(solicitors?|legal (action|proceedings|advice)|court|tribunal|claim against|letter before (action|claim)|subject access request|data protection complaint|data breach|ACAS|information commissioner|enforcement notice|safeguarding referral)\b/i;
const MONEY_FAILED = /\b(payment (has )?(failed|bounced|been declined)|direct debit (has )?(failed|been cancelled|been returned)|final (notice|demand|reminder)|overdue|disconnect(ion)?|(will be|has been) suspended)\b/i;
const MONEY_AUTOMATIC = /\b(receipt|payment (has been )?received|thank you for your payment|will be (collected|taken|debited)|remittance advice|you('ve| have) been paid|statement is (now )?(ready|available))\b/i;
const OFFICIAL_ASK = /\b(please (complete|submit|return|confirm|respond|reply|send|provide)|you (must|need to|are required)|action (is )?required|by law)\b/i;
const DECIDE = /\b(chang|swap|switch|mov|add|extra|additional|increas|reduc|drop)\w*[^.?!]{0,60}\b(day|days|session|sessions|hours|morning|mornings|afternoon|afternoons)\b|\b(waive|waiving|discount|refund|payment plan|make an exception|would it be possible|is there any (chance|way)|as a favour|just this once)\b/i;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 864e5);

/** A deadline stated in the text, relative to the day it arrived: { date:'YYYY-MM-DD', hard:boolean } or null. */
function deadlineIn(text, received) {
  const base = new Date(iso(new Date(received || Date.now())) + 'T12:00:00Z');
  const lead = '(by|before|no later than|deadline(?:\\s+is|\\s+of|:)?|due(?:\\s+on|\\s+by)?|closes?(?:\\s+on)?|expires?(?:\\s+on)?)';
  const day = '(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\\s+)?(?:the\\s+)?';
  const found = [];
  const push = (d, word) => { const diff = (d - base) / 864e5; if (diff >= 0 && diff <= 370) found.push({ date: iso(d), hard: /no later than|deadline|closes|expires|due/i.test(word) }); };
  const make = (dd, mm, yy) => {
    let y = yy ? Number(yy) : base.getUTCFullYear();
    if (y < 100) y += 2000;
    let d = new Date(Date.UTC(y, mm, dd, 12));
    if (d.getUTCDate() !== dd || mm < 0 || mm > 11) return null;
    if (!yy && d < base) d = new Date(Date.UTC(y + 1, mm, dd, 12));
    return d;
  };
  let m;
  const named = new RegExp(`\\b${lead}\\s+${day}(\\d{1,2})(?:st|nd|rd|th)?\\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?(?:\\s+(\\d{4}))?`, 'gi');
  while ((m = named.exec(text))) { const d = make(Number(m[2]), MONTHS.indexOf(m[3].toLowerCase()), m[4]); if (d) push(d, m[1]); }
  const slashed = new RegExp(`\\b${lead}\\s+${day}(\\d{1,2})/(\\d{1,2})(?:/(\\d{2,4}))?\\b`, 'gi');
  while ((m = slashed.exec(text))) { const d = make(Number(m[2]), Number(m[3]) - 1, m[4]); if (d) push(d, m[1]); }
  const wd = new RegExp(`\\b${lead}\\s+(?:this\\s+|next\\s+)?(monday|tuesday|wednesday|thursday|friday)\\b(?!,?\\s+(?:the\\s+)?\\d)`, 'gi');
  while ((m = wd.exec(text))) { const n = (WEEKDAYS.indexOf(m[2].toLowerCase()) - base.getUTCDay() + 7) % 7 || 7; push(addDays(base, n), m[1]); }
  const within = /\b(?:within|in the next)\s+(\d{1,2})\s+(working\s+)?days\b/gi;
  while ((m = within.exec(text))) { let d = base, n = Number(m[1]); while (n > 0) { d = addDays(d, 1); if (!m[2] || (d.getUTCDay() % 6)) n--; } push(d, 'due'); }
  found.sort((a, b) => a.date.localeCompare(b.date));
  return found[0] || null;
}

/** Their words only: quoted earlier messages must not make a new task out of last week's. */
function ownWords(body) {
  const s = String(body || '');
  const cut = s.search(/^(On .{0,200}wrote:\s*$|-{2,}\s*Original Message|_{10,}|From: .*\r?\n(Sent|Date): )/mi);
  return (cut > 0 ? s.slice(0, cut) : s).split('\n').filter((l) => !/^\s*>/.test(l)).join('\n');
}

function classify(e, who, pack) {
  const all = `${e.subject || ''}\n${e.body_text || e.snippet || ''}`;
  const text = `${e.subject || ''}\n${ownWords(e.body_text || e.snippet || '')}`.slice(0, 6000);
  const kind = (who && who.kind) || 'unknown';
  const person = ['family', 'prospect', 'staff', 'unknown'].includes(kind);
  const bulk = !['family', 'staff'].includes(kind) && (NOREPLY.test(String(e.from_email || '')) || BULK_BODY.test(all));
  const answered = e.status === 'sent' || e.action_state === 'done';
  const out = (label, reason, extra) => Object.assign({ label, reason, awaiting: false, deadline: null }, extra || {});

  // safeguarding first, on every word of it, and nothing below can talk it down. A mass mailing that merely
  // mentions safeguarding keeps the label (nobody is told it is fine) but does not become a task.
  if ((pack && (pack.route === 'dsl' || pack.request_type === 'safeguarding')) || SAFEGUARD_RE.test(all)) {
    if (bulk && kind !== 'authority') return out('safeguarding', 'mailing');
    return answered ? out('handled', 'safeguarding_answered') : out('safeguarding', 'safeguarding');
  }
  if (answered) return out('handled', 'answered');
  const request = (pack && pack.request_type) || packs.keywordRequest(text);
  const deadline = deadlineIn(text, e.received_at);
  if (bulk && kind !== 'authority') {
    if (MONEY_FAILED.test(text)) return out('needs_you', 'money', { deadline });
    return out('fyi', 'mailing');
  }
  if (LEGAL.test(text)) return out('needs_you', 'legal', { deadline });
  if (request === 'complaint') return out('needs_you', 'complaint', { deadline });
  if (['family', 'staff'].includes(kind) && DECIDE.test(text)) return out('needs_you', 'decision', { deadline });
  if (MONEY_FAILED.test(text)) return out('needs_you', 'money', { deadline });
  if (deadline) return out('needs_you', 'deadline', { deadline });
  if (kind === 'authority' && OFFICIAL_ASK.test(text)) return out('needs_you', 'official');
  if (request === 'money') {
    if (MONEY_AUTOMATIC.test(text) && kind !== 'family') return out('fyi', 'automatic_payment');
    return out('needs_you', 'money');
  }
  return out('fyi', person ? 'ordinary' : 'information', { awaiting: person && !NOREPLY.test(String(e.from_email || '')) });
}

async function whoIs(db, e, pack) {
  if (pack && pack.who && pack.who.kind) return pack.who;
  const from = String(e.from_email || '').toLowerCase().trim();
  const q = async (sql, p) => { try { return (await db.query(sql, p)).rows; } catch (_) { return []; } };
  const st = await q(`SELECT id FROM staff WHERE lower(email) = $1 ORDER BY is_active DESC, id LIMIT 1`, [from]);
  if (st[0]) return { kind: 'staff', staff_id: st[0].id };
  const kids = await q(`SELECT id FROM children WHERE lower(parent_1_email) = $1 OR lower(parent_2_email) = $1 OR lower(primary_contact_email) = $1 ORDER BY id`, [from]);
  if (kids.length) return { kind: 'family', child_ids: kids.map((k) => k.id) };
  const auth = packs.authorityFor(from);
  if (auth) return { kind: 'authority', authority: auth };
  if (e.section === 'admissions') return { kind: 'prospect' };
  return { kind: 'unknown' };
}

function whoText(who) {
  const w = who || {};
  if (w.kind === 'family') return (w.child_ids || []).length ? `the family of child ${w.child_ids.join(' and ')}` : 'a family';
  if (w.kind === 'prospect') return 'a prospective family';
  if (w.kind === 'authority') return (w.authority && w.authority.name) || 'an official body';
  if (w.kind === 'supplier') return w.supplier_id ? `a supplier (supplier ${w.supplier_id})` : 'a supplier';
  if (w.kind === 'staff') return w.staff_id ? `staff ${w.staff_id}` : 'a member of staff';
  return 'someone not on file';
}
const REASONS = {
  safeguarding: { title: 'Safeguarding: an email is waiting for the DSL', why: 'It has wording that can mean a safeguarding worry. Deal with it on the safeguarding path today; this task is only a reminder.' },
  legal:     { title: 'Decide: a legal matter', why: 'It mentions something legal.', kind: 'decide' },
  complaint: { title: 'Decide: a complaint', why: 'It reads as a complaint.', kind: 'decide' },
  decision:  { title: 'Decide: a request', why: 'They are asking for something only you can say yes or no to.', kind: 'decide' },
  money:     { title: 'Email about money', why: 'It is about money.' },
  deadline:  { title: 'Email with a deadline', why: 'It gives a date to reply or act by.' },
  official:  { title: 'Official email asking for something', why: 'An official body is asking for something.' },
};
function areaFor(reason, who) {
  const k = (who && who.kind) || 'unknown';
  if (reason === 'safeguarding' || reason === 'legal' || k === 'authority') return 'Compliance & safeguarding';
  if (k === 'family' || k === 'prospect') return reason === 'money' ? 'Money' : 'Children & families';
  if (k === 'staff') return 'Staff & HR';
  if (reason === 'money') return 'Money';
  return 'Admin';
}
const threadRef = (e) => `mail:${e.mailbox || '-'}:${e.thread_id || 'e' + e.id}`;

/** An open task already about this email or its thread, whoever made it. */
async function existingTask(db, e, pack) {
  const { rows } = await db.query(`
    SELECT t.* FROM tasks t
     WHERE t.status IN ('open','in_progress') AND t.archived_at IS NULL AND (
           (t.source = 'inbox' AND t.source_ref = $1)
        OR (t.source = 'decision_feed' AND t.source_ref = $2)
        OR (t.linked_to IN ('email','comms_email') AND t.linked_id IN
              (SELECT q.id FROM comms_email_queue q WHERE q.id = $3 OR ($4::text IS NOT NULL AND q.thread_id = $4 AND q.mailbox IS NOT DISTINCT FROM $5))))
     ORDER BY (t.source = 'inbox') DESC, t.id LIMIT 1`,
  [threadRef(e), pack ? 'pack:' + pack.id : '-', e.id, e.thread_id || null, e.mailbox || null]);
  return rows[0] || null;
}

async function comment(db, taskId, body) {
  await db.query(`INSERT INTO task_comments (task_id, author_id, author_name, body) VALUES ($1, NULL, 'Wren (inbox)', $2)`, [taskId, body]);
}

/** Make or link the task for an email that needs him. */
async function raise(db, e, who, pack, c) {
  const sg = c.label === 'safeguarding';
  if (pack && ['family', 'staff'].includes(who.kind) && !sg) {
    try { await require('./decisions').feed(db); } catch (_) { /* no decisions page here: we make our own */ }
  }
  const today = DP.londonToday();
  const had = await existingTask(db, e, pack);
  if (had) {
    if (!(had.linked_to === 'comms_email' && had.linked_id === e.id)) {
      const first = had.source === 'decision_feed' && had.source_ref === (pack && 'pack:' + pack.id);
      if (!first) await comment(db, had.id, `Another email in this conversation (email ${e.id}): ${sg ? 'safeguarding wording' : REASONS[c.reason].why.toLowerCase()}`);
    }
    if (sg && !(had.tags || []).includes('email:safeguarding')) {
      await db.query(`UPDATE tasks SET priority = 'urgent', tags = array_append(tags, 'email:safeguarding'), due_date = $2, updated_at = now() WHERE id = $1`, [had.id, today]);
    }
    if (c.deadline) {
      await db.query(`UPDATE tasks SET due_date = LEAST(due_date, $2::date), hard_deadline = CASE WHEN $3 THEN LEAST(hard_deadline, $2::date) ELSE hard_deadline END, updated_at = now() WHERE id = $1`,
        [had.id, c.deadline.date, c.deadline.hard]);
    }
    return { task_id: had.id, created: false };
  }
  const r = REASONS[sg ? 'safeguarding' : c.reason];
  const title = sg ? `${r.title} (email ${e.id})` : `${r.title} from ${whoText(who)} (email ${e.id})`;
  const description = [`Open the email: /admin/communications/gmail-inbox?email=${e.id}`, `Why it is on your list: ${r.why}`,
    c.deadline ? `Date read from the email: ${c.deadline.date}. Check it.` : null].filter(Boolean).join('\n');
  const soon = c.deadline && c.deadline.date <= iso(addDays(new Date(today + 'T12:00:00Z'), 3));
  const { rows: [t] } = await db.query(
    `INSERT INTO tasks (title, description, status, priority, due_date, hard_deadline, owner_staff_id, created_by, source, source_ref, linked_to, linked_id, category, area, action_kind, tags)
     VALUES ($1,$2,'open',$3,$4,$5,$6,NULL,'inbox',$7,'comms_email',$8,'nursery',$9,$10,$11)
     ON CONFLICT (source_ref) WHERE source = 'inbox' AND source_ref LIKE 'mail:%' AND status IN ('open','in_progress') DO NOTHING
     RETURNING id`,
    [title, description, sg ? 'urgent' : (c.reason === 'legal' || c.reason === 'complaint' || soon) ? 'high' : 'medium',
     sg ? today : c.deadline ? c.deadline.date : null, c.deadline && (c.deadline.hard || who.kind === 'authority') ? c.deadline.date : null,
     OWNER_ID, threadRef(e), e.id, areaFor(sg ? 'safeguarding' : c.reason, who), sg ? 'do' : (r.kind || 'do'),
     ['inbox-email', 'email:' + (sg ? 'safeguarding' : c.reason)]]);
  if (!t) { const again = await existingTask(db, e, pack); return { task_id: again && again.id, created: false }; }
  return { task_id: t.id, created: true };
}

/** Label one email, and put it on the list if it needs him. Safe to call twice. */
async function triage(db, e) {
  if (e.direction === 'out') return null;
  const { rows: [pack] } = await db.query(`SELECT * FROM context_packs WHERE source_kind = 'email' AND source_id = $1`, [e.id]).catch(() => ({ rows: [] }));
  const who = await whoIs(db, e, pack || null);
  const c = classify(e, who, pack || null);
  let task = { task_id: null, created: false };
  if (c.label === 'needs_you' || (c.label === 'safeguarding' && c.reason === 'safeguarding')) task = await raise(db, e, who, pack || null, c);
  await db.query(`UPDATE comms_email_queue SET triage_label = $2, triage_reason = $3, triage_awaiting = $4, triage_task_id = $5, triaged_at = now() WHERE id = $1`,
    [e.id, c.label, c.reason, c.awaiting, task.task_id]);
  return Object.assign({ id: e.id }, c, task);
}

async function setting(db, key) {
  try { const { rows: [r] } = await db.query(`SELECT value FROM settings WHERE key = $1`, [key]); return String((r && r.value) || '').replace(/"/g, '').trim(); }
  catch (_) { return ''; }
}

let busy = false;
/** The five-minute beat. Only the last three days: turning this on never floods the list with old post. */
async function beat(db, opts = {}) {
  if (busy) return { skipped: 'busy' };
  if (!opts.force && (await setting(db, 'inbox_to_tasks_enabled')) !== 'true') return { skipped: 'off' };
  busy = true;
  const out = { looked: 0, needs_you: 0, safeguarding: 0, tasks: 0, linked: 0, handled: 0, fyi: 0, waiting_for_pack: 0, failed: 0 };
  try {
    const packsOn = await packs.enabled(db);
    const { rows } = await db.query(`
      SELECT q.*, (q.received_at > now() - interval '1 hour') AS fresh,
             EXISTS (SELECT 1 FROM context_packs p WHERE p.source_kind = 'email' AND p.source_id = q.id) AS has_pack
        FROM comms_email_queue q
       WHERE q.triaged_at IS NULL AND q.direction IS DISTINCT FROM 'out' AND q.received_at >= now() - interval '3 days'
       ORDER BY q.received_at, q.id LIMIT $1`, [opts.limit || 40]);
    for (const e of rows) {
      // give the context pack its turn first (it says who this is and what they want). Safeguarding never waits.
      if (packsOn && !e.has_pack && e.fresh && e.status === 'pending' && (e.action_state || 'needs_reply') === 'needs_reply'
        && !NOREPLY.test(String(e.from_email || '')) && !SAFEGUARD_RE.test(`${e.subject || ''}\n${e.body_text || ''}`)) { out.waiting_for_pack++; continue; }
      try {
        const r = await triage(db, e);
        if (!r) continue;
        out.looked++;
        if (out[r.label] !== undefined) out[r.label]++;
        if (r.created) out.tasks++; else if (r.task_id) out.linked++;
      } catch (err) { out.failed++; console.error(`[inbox-tasks] email ${e.id}: ${err.message}`); }
    }
    // answered since: stop saying somebody is waiting
    await db.query(`UPDATE comms_email_queue SET triage_awaiting = false, triage_label = 'handled', triage_reason = 'answered'
                     WHERE triaged_at IS NOT NULL AND triage_label = 'fyi' AND triage_awaiting AND (status = 'sent' OR action_state = 'done')`);
  } finally { busy = false; }
  return out;
}

module.exports = { beat, triage, classify, deadlineIn, ownWords, whoIs, whoText, threadRef, areaFor };
