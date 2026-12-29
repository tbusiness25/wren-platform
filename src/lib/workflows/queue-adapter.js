'use strict';
/**
 * workflows/queue-adapter.js — 24 Dec 2026. What a workflow has written, shown in the review queue ("To review") where a
 * nursery has one. The queue is a view: the row stays in automation_approvals, and the yes goes through the same gate
 * (outward.js decide) as everywhere else. Questions between colleagues are not listed here; they stay on Workflows.
 */
const U = require('../review-queue/util');
const O = require('./outward');
const { missing } = require('./sources');

const LABEL = { email: 'email', letter: 'letter', app: 'app message', survey: 'survey' };
const TO = { families: 'a family', staff: 'a member of staff', internal: 'the team' };
const title = (a) => `${U.clip(a.workflow, 60)}: ${LABEL[a.kind]} to ${a.kind === 'survey' ? 'families' : TO[a.audience]}`;

module.exports = {
  kind: 'workflow', label: 'Workflow', outward: true,
  ownStub: true,          // the gate itself sends nothing from a test system, and still moves the workflow on
  async rows(db, ref) {
    try {
      return (await db.query(`SELECT a.*, au.name AS workflow, r.why, s.detail->'notes' AS notes FROM automation_approvals a JOIN automations au ON au.id = a.automation_id JOIN automation_runs r ON r.id = a.run_id
        LEFT JOIN automation_run_steps s ON s.run_id = a.run_id AND s.step_no = a.step_no WHERE a.kind <> 'question' AND ${ref == null ? `a.status IN ('waiting', 'failed')` : 'a.id = $1'} ORDER BY a.made_at`, ref == null ? [] : [parseInt(ref, 10) || 0])).rows;
    } catch (e) { if (missing(e)) return []; throw e; }
  },
  async list(db) {
    const items = [];
    for (const a of await this.rows(db)) items.push({ ref: String(a.id), title: title(a), task_title: `workflow ${LABEL[a.kind]} #${a.id}`, audience: a.audience, recipients: a.kind === 'survey' ? await U.countOf(db, 'families') : a.kind === 'email' ? a.to_emails.split(',').filter(Boolean).length : 1,
      made_by: `Wren (workflow “${U.clip(a.workflow, 60)}”)`, made_at: a.made_at, goes_out_at: null, needs: 'either', fingerprint: a.fingerprint, can_schedule: false });
    return { items, safeguarding: 0 };
  },
  async one(db, ref) { const [a] = await this.rows(db, ref); if (!a) throw U.bad(404, 'That is no longer there.'); return a; },
  async state(db, ref) { const [a] = await this.rows(db, ref); return !a ? 'gone' : ['waiting', 'failed'].includes(a.status) ? 'waiting' : ['sent', 'approved', 'by_hand', 'sending'].includes(a.status) ? 'sent' : 'gone'; },
  async preview(db, ref) {
    const a = await this.one(db, ref);
    const to = a.kind === 'email' ? (a.to_emails.split(',').filter(Boolean).join(', ') || 'Nobody yet: there is no email address on their record') : a.kind === 'app' ? 'The family, in the parents’ app' : a.kind === 'letter' ? 'A letter to print. Wren does not post it' : 'Every family it applies to, by email';
    return { facts: [['Goes to', to], ['Why now', a.why || ''], ...(Array.isArray(a.notes) ? a.notes : []).map((n) => ['Check first', n])],
      frames: a.kind === 'survey' ? [{ label: 'What happens', html: `<p>${U.esc(a.body)}</p>` }] : [{ label: 'The words', frame: U.page(`<h3>${U.esc(a.subject)}</h3>${U.esc(a.body).split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('')}`) }],
      links: [{ label: 'What the workflow has done so far', href: '/roost/automations.html#run-' + a.run_id }, ...(a.kind === 'letter' ? [{ label: 'The letter to print', href: `/api/workflows/approvals/${a.id}/letter.pdf` }] : [])] };
  },
  async fields(db, ref) {
    const a = await this.one(db, ref);
    return a.kind === 'survey' ? { note: 'The survey’s words are changed in Surveys.' } : [{ key: 'subject', label: 'Subject', value: a.subject }, { key: 'body', label: 'Words', value: a.body, multiline: true }];
  },
  async edit(db, ref, p, ctx) { await O.edit(db, ref, { by: ctx.user && ctx.user.id, subject: p.subject, body: p.body, viaQueue: true }); },
  async precheck(db, ref) { const a = await this.one(db, ref); if (/\{[a-z_]+\}|\[CHECK/i.test(a.subject + a.body)) throw U.bad(409, 'There is a gap still to fill in (it is in brackets). Edit it first.'); },
  async approve(db, ref, ctx) {
    const a = await this.one(db, ref);
    const r = await O.decide(db, ref, { by: ctx.user && ctx.user.id, answer: 'yes', seen: a.fingerprint, viaQueue: true });
    if (!r.ok) throw U.bad(502, r.message);
    return { sent: true, label: r.message, result: r.test ? { stubbed: true } : undefined };
  },
  async reject(db, ref, reason, ctx) { await O.decide(db, ref, { by: ctx.user && ctx.user.id, answer: 'no', reason, viaQueue: true }); },
};
