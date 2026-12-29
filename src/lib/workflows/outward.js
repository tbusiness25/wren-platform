'use strict';
/**
 * workflows/outward.js — 24 Dec 2026. THE GATE: the only place in the workflow engine that can make anything leave
 * the nursery, and the questions that wait for a person.
 *
 * A step can WRITE an email, a letter, a message for the parents' app or a survey run. It can never send one. What it
 * writes lands in automation_approvals and the workflow stops there. Three locks, each enough on its own:
 *   1. send() is not exported and is only reached from decide(), which needs a named, active manager;
 *   2. the approval is of these exact words to these exact addresses (a fingerprint): change one and it is asked again;
 *   3. the database refuses the row (automation_approvals_person_gate) if either is missing, whatever the code does.
 *
 * It is claimed ('sending') before it goes and is NEVER tried again by itself. If Wren stops half way it says it does
 * not know, and a person decides. On a test system nothing goes out at all.
 */
const P = require('./people');
const C = require('./clock');

const EMAIL = /^[^@\s,]+@[^@\s,]+\.[^@\s,]+$/;
const err = (status, message) => Object.assign(new Error(message), { status });
const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const isTest = () => require('../notifications').isDevEnvironment();

let transport = null;                       // tests put their own here, so the real path is what gets tested
function setTransport(t) { transport = t; }

/** Who an outward step would write to, with the names its words may use. Addresses never go into the log. */
async function recipient(db, to, run) {
  const id = Number(run.subject_id); const src = run.source;
  const clean = (l) => [...new Set(l.map((e) => String(e || '').trim().toLowerCase()).filter((e) => EMAIL.test(e)))];
  const first = (n) => String(n || '').trim().split(/\s+/)[0] || '';
  if (to === 'them') {
    const { rows: [s] } = await db.query('SELECT id, email, COALESCE(preferred_name, first_name) AS first FROM staff WHERE id = $1 AND is_active', [run.subject_type === 'staff' ? id : 0]);
    return { type: 'staff', id: s ? s.id : null, audience: 'staff', emails: s ? clean([s.email]) : [], words: { name: s ? s.first : '' }, notes: s ? [] : ['This person is no longer on the staff list.'] };
  }
  if (run.subject_type === 'child') {
    const { rows: [c] } = await db.query(`SELECT id, COALESCE(NULLIF(preferred_name, ''), first_name) AS first, parent_1_name, parent_1_email, parent_2_email, primary_contact_email, COALESCE(court_order, false) AS court_order FROM children WHERE id = $1`, [id]);
    if (!c) return { type: 'child', id, audience: 'families', emails: [], words: {}, notes: ['This child is no longer on the register.'] };
    let l = [c.parent_1_email, c.parent_2_email]; const notes = [];
    if (src === 'unpaid_bill') {            // the person who pays, not both parents
      const { rows: [i] } = await db.query(`SELECT bill_payer_email FROM invoices WHERE child_id = $1 AND COALESCE(bill_payer_email, '') <> '' ORDER BY id DESC LIMIT 1`, [id]);
      l = [(i && i.bill_payer_email) || c.primary_contact_email || c.parent_1_email];
    }
    let emails = clean(l); if (!emails.length) emails = clean([c.primary_contact_email]);
    const blocked = new Set((await db.query('SELECT lower(parent_email) AS e FROM parent_message_blocks').catch((e) => { if (e.code === '42P01') return { rows: [] }; throw e; })).rows.map((r) => r.e));
    if (emails.some((e) => blocked.has(e))) { notes.push('One address is blocked in Messages, so it was left out.'); emails = emails.filter((e) => !blocked.has(e)); }
    if (c.court_order) notes.push('There is a court order on this child’s record. Check who may be written to before you approve.');
    return { type: 'child', id, audience: 'families', emails, words: { child: c.first, parent: first(c.parent_1_name) }, notes };
  }
  const fam = { enquiry: ['enquiries', id], 'waiting list entry': ['waiting_list', id] }[run.subject_type]
    || (run.subject_type === 'viewing' ? await (async () => {
      const { rows: [v] } = await db.query('SELECT family_type, family_id FROM viewings WHERE id = $1', [id]);
      return v ? [/^enquir/.test(v.family_type) ? 'enquiries' : 'waiting_list', v.family_id] : null;
    })() : null);
  if (!fam) return { type: run.subject_type, id, audience: 'families', emails: [], words: {}, notes: ['There is no family attached to this.'] };
  const { rows: [r] } = await db.query(`SELECT child_first_name, parent_name, parent_email FROM ${fam[0]} WHERE id = $1`, [fam[1]]);
  return { type: fam[0], id: fam[1], audience: 'families', emails: r ? clean([r.parent_email]) : [], words: r ? { child: r.child_first_name || '', parent: first(r.parent_name) } : {}, notes: r ? [] : ['That family’s record is no longer there.'] };
}

/** Log a finished step and move the run on. The one way forward after a wait for a person. */
async function carryOn(db, run, said, now, detail) {
  await db.query(`UPDATE automation_run_steps SET state = 'done', said = $3, at = $4, detail = detail || $5::jsonb WHERE run_id = $1 AND step_no = $2`, [run.id, run.step_no, said, now, JSON.stringify(detail || {})]);
  await db.query(`UPDATE automation_runs SET status = 'running', step_no = step_no + 1, attempts = 0, next_at = $2, last_error = NULL WHERE id = $1`, [run.id, now]);
}
async function stop(db, run, said, now) {
  await db.query(`UPDATE automation_run_steps SET state = 'stopped', said = $3, at = $4 WHERE run_id = $1 AND step_no = $2`, [run.id, run.step_no, said, now]);
  await db.query(`UPDATE automation_runs SET status = 'stopped', next_at = NULL, finished_at = $2, result = $3 WHERE id = $1`, [run.id, now, said]);
}

async function tx(pool, fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}
const when = (now) => `${C.longDay(C.dayOf(now))} at ${C.timeOf(now)}`;
const WHAT = { email: 'email', letter: 'letter', app: 'message in the parents’ app', survey: 'survey' };

/**
 * A person answers. answer: 'yes' | 'no' | 'by_hand' (they sent it themselves).
 * seen: the fingerprint of what was on their screen. viaQueue: the review queue has already checked who may approve
 * this (its rules are stricter: families need the owner), so here it only has to be somebody who works here now.
 */
async function decide(pool, id, { by, answer, reason = '', seen, viaQueue = false, now = new Date() }) {
  if (!['yes', 'no', 'by_hand'].includes(answer)) throw err(400, 'Say yes or no.');
  const claimed = await tx(pool, async (db) => {
    const { rows: [a] } = await db.query('SELECT * FROM automation_approvals WHERE id = $1 FOR UPDATE', [Number(id) || 0]);
    if (!a) throw err(404, 'That is no longer there.');
    if (!['waiting', 'failed'].includes(a.status)) throw err(409, { sending: 'It is going out now.', no: 'Somebody has already said no.' }[a.status] || 'Somebody has already dealt with this.');
    const { rows: [run] } = await db.query(`SELECT r.*, r.facts->>'_source' AS source FROM automation_runs r WHERE r.id = $1 FOR UPDATE`, [a.run_id]);
    if (!run || run.status !== 'needs_person') throw err(409, 'This workflow has been stopped, so there is nothing to answer.');
    const mgr = await P.isManager(db, by) || (viaQueue && await P.isActive(db, by));
    if (a.kind === 'question') {
      const { people } = await P.resolve(db, a.who, { type: run.subject_type, id: run.subject_id });
      if (!mgr && !people.some((p) => p.id === Number(by))) throw err(403, 'This question is for ' + P.labelOf(a.who) + '.');
    } else if (!mgr) throw err(403, 'Only a manager can approve something that leaves the nursery.');
    const name = await P.nameOf(db, by); const why = String(reason || '').trim().slice(0, 500);
    const decided = [a.id, Number(by), now, why || null];
    if (answer === 'no') {
      await db.query(`UPDATE automation_approvals SET status = 'no', decided_by = $2, decided_at = $3, reason = $4 WHERE id = $1`, decided);
      await stop(db, run, `${name} said no on ${when(now)}${why ? `: “${why}”` : ''}. The workflow stopped here${a.kind === 'question' ? '' : ' and nothing was sent'}.`, now);
      return { done: { ok: true, status: 'no', message: a.kind === 'question' ? 'Noted. The workflow has stopped.' : 'Not sent. The workflow has stopped.' } };
    }
    if (a.kind === 'question') {
      await db.query(`UPDATE automation_approvals SET status = 'approved', decided_by = $2, decided_at = $3, reason = $4, approved_by = $2 WHERE id = $1`, decided);
      await carryOn(db, run, `${name} said yes on ${when(now)}${why ? `: “${why}”` : ''}.`, now);
      return { done: { ok: true, status: 'approved', message: 'Thank you. The workflow carries on.' } };
    }
    if (answer === 'by_hand') {
      await db.query(`UPDATE automation_approvals SET status = 'by_hand', decided_by = $2, decided_at = $3, reason = $4 WHERE id = $1`, decided);
      await carryOn(db, run, `${name} dealt with this ${WHAT[a.kind]} by hand on ${when(now)}. Wren sent nothing.`, now);
      return { done: { ok: true, status: 'by_hand', message: 'Noted. Wren sent nothing and the workflow carries on.' } };
    }
    if (!seen || seen !== a.fingerprint) throw err(409, 'The words or the address have changed since you opened this. Read it again, then approve it.');
    if (/\{[a-z_]+\}|\[CHECK/i.test(a.subject + a.body)) throw err(409, 'There is a gap still to fill in (it is in brackets). Edit it first.');
    if (a.kind === 'email') {
      const now_ = (await recipient(db, a.to_type === 'staff' ? 'them' : 'family', run)).emails; const list = a.to_emails.split(',').filter(Boolean);
      if (!list.length) throw err(409, 'There is no email address for them. Print it, or put an address on their record and open this again.');
      if (list.some((e) => !now_.includes(e))) throw err(409, 'Their email address has changed since this was written. Press “Use the address on the record”, then check it again.');
    }
    // lock 2 and 3: this person, these words. The row is refused by the database if either is missing.
    await db.query(`UPDATE automation_approvals SET status = $6, decided_by = $2, decided_at = $3, reason = $4, approved_by = $2, approved_fingerprint = $5 WHERE id = $1`, [...decided, seen, a.kind === 'letter' ? 'approved' : 'sending']);
    if (a.kind === 'letter') {
      await carryOn(db, run, `${name} approved the letter on ${when(now)}. It is ready to print and hand over; Wren does not post it.`, now);
      return { done: { ok: true, status: 'approved', message: 'Approved. Print it from here and hand it over or post it.' } };
    }
    return { a, run, name };
  });
  if (claimed.done) return claimed.done;
  return send(pool, claimed, now);
}

/** Not exported. Reached only from decide(), after the approval has been committed. */
async function send(pool, { a, run, name }, now) {
  let r;
  try {
    if (!transport && isTest()) r = { ok: true, test: true };
    else r = await (transport || real)(pool, a);
  } catch (e) { r = { ok: false, why: e.message }; }
  return tx(pool, async (db) => {
    const { rows: [cur] } = await db.query(`SELECT * FROM automation_approvals WHERE id = $1 AND status = 'sending' FOR UPDATE`, [a.id]);
    if (!cur) throw err(409, 'Wren lost track of this one. Check whether it went before trying again.');
    if (!r.ok) {
      const why = String(r.why || 'it could not be sent').slice(0, 300);
      await db.query(`UPDATE automation_approvals SET status = 'failed', reason = $2 WHERE id = $1`, [a.id, why]);
      return { ok: false, status: 'failed', message: `Not sent: ${why}. You can try again, or send it yourself and press “I sent it myself”.` };
    }
    await db.query(`UPDATE automation_approvals SET status = 'sent', sent_at = $2, test_only = $3 WHERE id = $1`, [a.id, now, !!r.test]);
    const n = a.to_emails ? a.to_emails.split(',').filter(Boolean).length : 0;
    await carryOn(db, run, `${name} approved this ${WHAT[a.kind]} on ${when(now)} and ${r.test ? 'nothing was really sent, because this is the test system' : 'Wren sent it' + (n > 1 ? ` to ${n} addresses` : '')}.`, now, { test: !!r.test });
    return { ok: true, status: 'sent', test: !!r.test, message: r.test ? 'Approved. This is the test system, so nothing was really sent.' : 'Approved and sent.' };
  });
}

/** The real thing: one email per address (parents who live apart must not see each other's), through Wren's one sender. */
async function real(pool, a) {
  if (a.kind === 'survey') { const said = await require('../survey-automations').runSurveyAutomation(pool, a.subject); return { ok: !/^error/i.test(String(said || '')), why: said }; }
  if (a.kind === 'app') { const n = await require('../../services/notification-dispatcher').notifyAsync('workflow_family', 'parent', a.to_id, a.subject, a.body, {}); return { ok: !!n, why: 'the app would not take it' }; }
  const gone = new Set(String(a.sent_to || '').split(',').filter(Boolean)); const bad = [];
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#1f2937">${esc(a.body).split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('')}</div>`;
  for (const to of a.to_emails.split(',').filter(Boolean)) {
    if (gone.has(to)) continue;
    const r = await require('../notifications').sendEmailDetailed(to, a.subject, html, 'workflow');
    if (r && r.ok) { gone.add(to); await pool.query('UPDATE automation_approvals SET sent_to = $2 WHERE id = $1', [a.id, [...gone].join(',')]); } else bad.push((r && r.reason) || 'email is not set up here');
  }
  return bad.length ? { ok: false, why: bad[0] + (gone.size ? ` (${gone.size} did go)` : '') } : { ok: true };
}

/** Change the words before approving. The fingerprint is the database's own, so an old approval can never fit new words. */
async function edit(pool, id, { by, subject, body, readdress, viaQueue }) {
  return tx(pool, async (db) => {
    const { rows: [a] } = await db.query('SELECT * FROM automation_approvals WHERE id = $1 FOR UPDATE', [Number(id) || 0]);
    if (!a || a.kind === 'question' || a.kind === 'survey') throw err(404, 'There is nothing to edit here.');
    if (!['waiting', 'failed'].includes(a.status)) throw err(409, 'It has already been dealt with, so it cannot be changed.');
    if (!(await P.isManager(db, by)) && !(viaQueue && await P.isActive(db, by))) throw err(403, 'Only a manager can change this.');
    const s = subject === undefined ? a.subject : String(subject).trim().slice(0, 200); const b = body === undefined ? a.body : String(body).replace(/\r/g, '').trim().slice(0, 8000);
    if (!s || !b) throw err(400, 'It needs a subject and some words.');
    let to = a.to_emails;
    if (readdress) {
      const { rows: [run] } = await db.query(`SELECT r.*, r.facts->>'_source' AS source FROM automation_runs r WHERE r.id = $1`, [a.run_id]);
      to = (await recipient(db, a.to_type === 'staff' ? 'them' : 'family', run)).emails.join(',');
    }
    return (await db.query('UPDATE automation_approvals SET subject = $2, body = $3, to_emails = $4 WHERE id = $1 RETURNING *', [a.id, s, b, to])).rows[0];
  });
}

/** Anything left at 'sending' for ten minutes means Wren stopped half way. It is NOT tried again: a person is asked. */
async function sweepStuck(db, now) {
  const { rows } = await db.query(`UPDATE automation_approvals SET status = 'failed', reason = 'Wren stopped while this was going out and does not know if it arrived. Check the Sent folder before you try again'
    WHERE status = 'sending' AND decided_at < $1::timestamptz - interval '10 minutes' RETURNING id`, [now]);
  return rows.length;
}

module.exports = { recipient, decide, edit, stop, carryOn, tx, sweepStuck, setTransport, isTest, WHAT, err, esc };
