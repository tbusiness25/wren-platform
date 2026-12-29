'use strict';
/**
 * board-signoff.js — 24 Dec 2026. The yes at the end of a card.
 *
 * WREN DECIDES WHICH BUTTONS A CARD HAS, NEVER THE ASSISTANT. A button comes from what the card is linked to in the database (a pay pack,
 * an invoice run, a cover plan, a reply waiting in Mail) or from words that are on the card (a draft, a choice). The assistant's own
 * text can never name an action, a recipient or a route.
 *
 * AND EVERY BUTTON GOES THE WAY THAT ALREADY EXISTS:
 *   pay, invoices, cover, mail   the b791 executors (needs-you.js), which use the sign-off tick, the run tick, the plan route and Mail.
 *                                Their own switches still decide: payroll sending off means nothing is sent, and it says so.
 *   a draft for anybody          the review queue. It is NOT sent from here; it is approved there, by the queue's own rules.
 *   a choice                     written to the decision log and the card. It tells nobody.
 * The tap runs through needs-you.act(): one lock, one record, one place.
 *
 * A TAP CARRIES A FINGERPRINT of the words on the screen. If the draft has changed since, it is refused and shown again.
 */
const crypto = require('crypto');
const K = require('./board-kanban');
const hashOf = (s) => crypto.createHash('sha256').update(String(s || '')).digest('hex').slice(0, 10);
const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const err = (status, message, code) => Object.assign(new Error(message), { status, code });

const { AUDIENCES, TO_REVIEW, latestBrief, maySeeBrief } = require('./board-brief');

/** What this card is joined to elsewhere in Wren: { source, ref } for a b791 executor, or { link, label } for a page. */
async function linkOf(db, task) {
  const q = async (sql, p) => { try { return (await db.query(sql, p)).rows[0] || null; } catch (_) { return null; } };
  const pack = await q(`SELECT id, kind, status FROM signoff_packs WHERE task_id = $1 AND status IN ('ready','held') ORDER BY id DESC LIMIT 1`, [task.id]);
  if (pack && pack.kind === 'payroll') return { source: 'payroll', ref: String(pack.id) };
  if (pack) return { link: '/signoff-packs.html', label: 'Open the pack and tick it' };
  const plan = await q(`SELECT id FROM absence_cover_plans WHERE task_id = $1 AND status = 'waiting_lead' AND decided_at IS NULL ORDER BY id DESC LIMIT 1`, [task.id]);
  if (plan) return { source: 'absence', ref: String(plan.id) };
  const rq = await q(`SELECT id FROM review_queue WHERE task_id = $1 AND status = 'waiting' ORDER BY id DESC LIMIT 1`, [task.id]);
  if (rq) return { link: '/to-review.html#' + rq.id, label: 'Read it and say yes or no' };
  if (task.linked_to === 'comms_email' && task.linked_id) {
    const c = await q(`SELECT id FROM mail_decide_cards WHERE email_id = $1 AND status IN ('open','drafted','approved') ORDER BY id DESC LIMIT 1`, [task.linked_id]);
    if (c) return { source: 'mail', ref: String(c.id) };
    return { link: '/mail.html?email=' + Number(task.linked_id), label: 'Open the email' };
  }
  if (task.linked_to === 'invoice_run' && task.linked_id) return { source: 'invoices', ref: String(task.linked_id) };
  if (task.area === 'Money' && /\b(monthly|month's|january|february|march|april|may|june|july|august|september|october|november|december)\b.*\b(invoices?|bills?)\b|\binvoice run\b/i.test(task.title || '')) {
    const run = await q(`SELECT id FROM invoice_runs WHERE status = 'draft' AND prepared_at IS NOT NULL ORDER BY period_year DESC, period_month DESC LIMIT 1`, []);
    if (run) return { source: 'invoices', ref: String(run.id) };
  }
  return null;
}

/** The buttons that come from the brief itself. Every id carries the brief, so an old screen cannot act on new words. */
function waysOf(brief, { assistantOn = false } = {}) {
  if (!brief) return [];
  const ways = [];
  (brief.drafts || []).forEach((d, i) => {
    const h = hashOf(d.title + '\n' + d.body);
    if (TO_REVIEW.has(d.audience)) ways.push({ id: `draft:${brief.id}:${i}:${h}`, group: 'draft', n: i, title: 'Yes, use this draft', does: `Puts exactly these words on the review queue, for ${AUDIENCES[d.audience]}. Nothing is sent from here.`, tradeoff: 'It goes only after it is approved there.', text: d.body });
    else ways.push({ id: `keep:${brief.id}:${i}:${h}`, group: 'draft', n: i, title: 'Yes, keep this and close the card', does: 'Saves these words as a note on the card and closes it. Nobody is told.', tradeoff: 'You can still find it on the card.', text: d.body });
  });
  (brief.options || []).forEach((o, i) => {
    ways.push({ id: `option:${brief.id}:${i}:${hashOf(o.title)}:close`, group: 'option', n: i, title: `Choose: ${clip(o.title, 90)}`, does: 'Writes your choice in the decision log and closes the card. Nobody is told.', tradeoff: o.means || '' });
    if (assistantOn) ways.push({ id: `option:${brief.id}:${i}:${hashOf(o.title)}:next`, group: 'next', n: i, title: `Choose: ${clip(o.title, 70)}, then prepare the next step`, does: 'Writes your choice in the decision log. The assistant then prepares what it needs, and brings it back to you.', tradeoff: 'The card stays open.' });
  });
  ways.push({ id: `close:${brief.id}`, group: 'close', title: 'Looks right, close it', does: 'Closes the card. Nobody is told and nothing is sent.', tradeoff: 'Anything still to do is yours.' });
  return ways;
}

/**
 * The tap on a card's own button (needs-you.act has already checked who, found the button on the card as it is NOW, and taken the lock).
 * @returns the b791 executor shape { outcome, what, link }
 */
async function exec(db, staffId, taskId, way) {
  const [verb, bid, n, h, then] = String(way).split(':');
  const brief = await latestBrief(db, taskId);
  if (!brief || String(brief.id) !== bid) throw err(409, 'This card has changed since you opened it. Look again, then choose.', 'stale');
  if (!maySeeBrief(brief, staffId)) throw err(403, 'This brief is private to somebody else.');
  const { rows: [t] } = await db.query(`SELECT id, title, status FROM tasks WHERE id = $1 AND archived_at IS NULL`, [taskId]);
  if (!t || !['open', 'in_progress'].includes(t.status)) throw err(409, 'That card is already closed.');
  const { rows: [me] } = await db.query('SELECT id, first_name, last_name FROM staff WHERE id = $1', [staffId]);
  const who = { id: staffId, name: [me && me.first_name, me && me.last_name].filter(Boolean).join(' ') || 'Someone' };
  const close = async (note) => {
    const { rowCount } = await db.query(`UPDATE tasks SET status = 'done', completed_at = now(), completion_note = $2, board_status = NULL, board_changed_at = now(), updated_at = now() WHERE id = $1 AND status IN ('open','in_progress')`, [taskId, clip(note, 500)]);
    if (!rowCount) throw err(409, 'That card is already closed.');
    await db.query(`UPDATE task_assignees SET status = 'done', completed_at = COALESCE(completed_at, now()) WHERE task_id = $1 AND status <> 'done'`, [taskId]).catch(() => {});
    await db.query(`UPDATE task_reminders SET status = 'skipped', fired_at = now() WHERE task_id = $1 AND status = 'scheduled'`, [taskId]).catch(() => {});
  };

  if (verb === 'close') {
    await close('Looked at and closed from the board');
    await K.hist(db, taskId, staffId, 'board_signed_off', { way: 'close', brief: brief.version });
    return { outcome: 'done', what: 'The card is closed.' };
  }
  if (verb === 'draft' || verb === 'keep') {
    const d = (brief.drafts || [])[Number(n)];
    if (!d || hashOf(d.title + '\n' + d.body) !== h) throw err(409, 'The words have changed since you opened this. Read them again, then choose.', 'stale');
    if (verb === 'keep') {
      await K.say(db, taskId, who, `Kept from the assistant's draft: ${d.title}\n\n${d.body}`);
      await close('Done: the draft was read and kept on the card');
      await K.hist(db, taskId, staffId, 'board_signed_off', { way: 'keep', brief: brief.version, draft: Number(n) });
      return { outcome: 'done', what: 'The words are saved on the card and it is closed.' };
    }
    if (!TO_REVIEW.has(d.audience)) throw err(400, 'That draft is not for anybody outside.');
    // One draft, one place on the queue: the same words from the same card are never put there twice.
    const by = `Board card ${taskId}`;
    const { rows: [had] } = await db.query(`SELECT id FROM review_items WHERE made_by = $1 AND body_md = $2 AND status = 'open' LIMIT 1`, [by, d.body]);
    let id = had && had.id;
    if (!id) {
      const { rows: [r] } = await db.query(`INSERT INTO review_items (title, body_md, audience, needs, made_by, status, version) VALUES ($1,$2,$3,$4,$5,'open',1) RETURNING id`, [clip(d.title || `Draft from task ${taskId}`, 180), d.body, d.audience, d.audience === 'families' ? 'toby' : 'either', by]);
      id = r.id;
    }
    await K.say(db, taskId, who, `Chose this draft. It is on the review queue as document ${id}; it is approved there, not here.`);
    await close(`The draft is on the review queue (document ${id})`);
    await K.hist(db, taskId, staffId, 'board_signed_off', { way: 'draft', brief: brief.version, draft: Number(n), review_item: Number(id) });
    return { outcome: 'review', what: `On the review queue (document ${id}). Nothing has been sent. It goes only after it is approved there.`, link: '/to-review.html' };
  }
  if (verb === 'option') {
    const o = (brief.options || [])[Number(n)];
    if (!o || hashOf(o.title) !== h) throw err(409, 'The choices have changed since you opened this. Look again, then choose.', 'stale');
    const { logDecision, completeDecision } = require('./decision-log');
    const made = { taken: true, via: 'task_board', recommendation: clip(o.title, 300), reasons: [] };
    const logId = await logDecision({ category: 'help_me_decide', inputContext: { question: t.title, via: 'task_board', task_id: t.id }, optionsPresented: { choices: brief.options.map((x) => x.title), recommended: null },
      decisionMade: made, decidedByAiModel: null, decidedByStaffId: staffId, sourceTable: 'tasks', sourceId: t.id });
    if (logId) await completeDecision(logId, { decisionMade: made, decidedByStaffId: staffId, wasAuto: false });
    if (then === 'next') {
      const s = await K.settings(db);
      if (!s.assistant) throw err(409, 'The assistant is switched off.');
      await K.say(db, taskId, who, `Decided: ${o.title}. Please prepare what is needed to carry this out.`);
      await db.query(`UPDATE tasks SET board_status = 'ready', board_changed_at = now(), board_failures = 0, updated_at = now() WHERE id = $1`, [taskId]);
      await K.hist(db, taskId, staffId, 'board_signed_off', { way: 'option_next', brief: brief.version, option: Number(n), decision_log_id: Number(logId) || null });
      return { outcome: 'done', what: 'Your choice is written down. The assistant is preparing the next step.' };
    }
    await close(`Decided: ${o.title}`);
    await K.hist(db, taskId, staffId, 'board_signed_off', { way: 'option', brief: brief.version, option: Number(n), decision_log_id: Number(logId) || null });
    return { outcome: 'done', what: 'Your choice is written down and the card is closed. Nobody has been told.' };
  }
  throw err(400, 'Unknown choice.');
}
module.exports = { AUDIENCES, TO_REVIEW, latestBrief, maySeeBrief, linkOf, waysOf, exec, hashOf };
