'use strict';
/**
 * b722 — the review queue's adapter for the Send module (Roost → Send): a letter, notice or message with
 * its own "how" and "who". Loaded by ./adapters.js.
 *
 * Listed: items a manager has put forward (send_items.status = 'waiting_review'). One that is held until
 * another has been read by all its staff is NOT listed until that happens (send-module.js releaseHeld).
 * Approving is the only thing that sends it, through the senders Wren already has. Because it is
 * `outward`, the core never calls approve() off production. Safeguarding letters are refused by the Send
 * module before they can reach this list, and counted here (never shown) if one somehow does.
 */
const U = require('./util');
const { SAFEGUARD_RE } = require('../safeguarding-keywords');

const { esc, clip, bad, page } = U;
const missing = (e) => e && (e.code === '42P01' || e.code === '42703');
const M = () => require('../send-module');
const Aud = () => require('../send-audience');

const send = {
  kind: 'send', label: 'Send', outward: true,
  async list(db) {
    let rows = [];
    try {
      await M().releaseHeld(db);
      const ids = (await db.query(`SELECT id FROM send_items WHERE status = 'waiting_review' ORDER BY submitted_at NULLS LAST, id`)).rows;
      for (const i of ids) rows.push(await M().row(db, i.id));
    } catch (e) { if (missing(e)) return { items: [], safeguarding: 0 }; throw e; }
    const items = []; let safeguarding = 0;
    for (const r of rows.filter(Boolean)) {
      if (r.safeguarding || SAFEGUARD_RE.test(`${r.title}\n${r.body}`)) { safeguarding++; continue; }
      const res = r.resolved || {};
      items.push({ ref: String(r.id), title: `Send: ${clip(r.title, 90)}`, task_title: `send #${r.id}: ${clip(res.summary || '', 80)}`,
        audience: ['families', 'staff'].includes(res.audience) ? res.audience : 'internal', recipients: res.total_people || null, made_by: r.made_by || 'A manager',
        made_at: r.submitted_at || r.created_at, goes_out_at: null, needs: r.needs || 'toby',
        fingerprint: M().fingerprintOf(r, await M().filesOf(db, r.id)), can_schedule: false,
        author_id: r.created_by ? Number(r.created_by) : null });   // b755: the owner or the office manager send their own once Qwen is happy
    }
    return { items, safeguarding };
  },
  async row(db, ref) { try { return await M().row(db, parseInt(ref, 10) || 0); } catch (e) { if (missing(e)) return null; throw e; } },
  async state(db, ref) { const r = await this.row(db, ref); return !r ? 'gone' : r.status === 'waiting_review' ? 'waiting' : r.status === 'sent' ? 'sent' : 'gone'; },
  async preview(db, ref) {
    const r = await this.row(db, ref); if (!r) throw bad(404, 'That one is no longer there.');
    const now = Aud().strip(await Aud().resolve(db, r.audience));
    const g = now.groups || {};
    const how = (r.channels || []).map((k) => (M().CHANNELS.find((c) => c.key === k) || {}).label || k).join(', ');
    const facts = [['How it goes', how || 'Nothing chosen'], ['Who gets it', now.summary]];
    if (g.staff) facts.push(['Staff ids', g.staff.staff_ids.join(', ') || 'none']);
    if (g.parents) {
      facts.push(['Children (ids)', g.parents.child_ids.join(', ') || 'none']);
      facts.push(['Emails', `${g.parents.emails} address${g.parents.emails === 1 ? '' : 'es'} (${g.parents.contact_types.join(', ').replace(/_/g, ' ')})${g.parents.blocked ? `, ${g.parents.blocked} blocked and left out` : ''}`]);
      g.parents.notes.forEach((n) => facts.push(['Note', n]));
    }
    if (g.waiting_list) facts.push(['Waiting list', `${g.waiting_list.emails} with an email, ${g.waiting_list.no_email} without`]);
    if (g.enquiries) facts.push(['Enquiries', `${g.enquiries.emails} with an email, ${g.enquiries.no_email} without`]);
    if (r.wait_for_id) { const h = await M().holdState(db, r); facts.push(['Sent in order', h ? `After send #${r.wait_for_id}. ${h.text}` : `After send #${r.wait_for_id}`]); }
    const files = await M().filesOf(db, r.id);
    if (files.length) facts.push(['Files', files.map((f) => `${f.name} (${f.kind === 'source' ? 'the source' : 'attached'})`).join(', ')]);
    (await M().filingsOf(db, r.id)).forEach((f) => facts.push([`Filed: ${f.place.replace(/_/g, ' ')}`, f.note || 'Done']));
    const words = `<h2 style="font-size:1.1rem">${esc(r.title)}</h2>` + String(r.body || '').trim().split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
    return { facts, frames: [{ label: 'The words', frame: page(words) }], links: [{ label: 'Open it in Send', href: `/send-compose.html?item=${r.id}` }] };
  },
  async fields(db, ref) { const r = await this.row(db, ref); return [{ key: 'title', label: 'Title', value: r.title }, { key: 'body', label: 'The words', value: r.body || '', multiline: true }]; },
  async edit(db, ref, p, ctx) { await M().save(db, ctx.user, ref, { title: p.title, body: p.body }); },
  async precheck(db, ref) {
    const r = await this.row(db, ref); if (!r) throw bad(404, 'That one is no longer there.');
    if (r.safeguarding || M().isSafeguarding(r)) throw bad(422, 'This reads as a safeguarding letter. Wren does not send those.');
    const probs = await M().problems(db, r, await Aud().resolve(db, r.audience), { forApproval: true });
    if (probs.length) throw bad(422, probs[0]);
  },
  async approve(db, ref, ctx) { const result = await M().dispatch(db, ref, ctx.user); return { sent: true, result }; },
  async reject(db, ref, reason) { const r = await this.row(db, ref); if (r && r.status === 'waiting_review') await M().notSending(db, ref, reason); },
};

module.exports = send;
