'use strict';
/**
 * renewals.js — b731 (10 Dec 2026) collector for the "What needs me" board. Renewals and expiry dates.
 *
 * The yearly certificates (gas safety, boiler service, emergency lighting, portable appliances, fire
 * equipment, play equipment) and any other dated renewal somebody adds live in `ladn.compliance_events`:
 * a title, the next date, and how many days ahead to say so (`lead_days`). That table has existed since
 * the first dashboard and nothing watched it. This does.
 *
 *   inside its lead time      ONE card per renewal, amber; red in its last week or once it has passed
 *                             (rag.js decides: these are statutory or insurance conditions)
 *   date still a placeholder  ONE card for all of them together: "N renewal dates still to be typed in".
 *                             A placeholder is a row whose notes begin "Date to confirm".
 *
 * Marking one done is the existing route (POST /api/compliance-events/:id/acknowledge), which moves the
 * date on a year; the card then clears itself. CONTENT: the renewal's own title and date. No person.
 * If the table is not there the collector answers "nothing to report".
 */
const { getPool } = require('../../db/pool');
const { classify } = require('./rag');

const SOURCE = 'renewals';
const PLACEHOLDER = /^date to confirm/i;

async function collect() {
  const db = getPool();
  let rows;
  try {
    ({ rows } = await db.query(
      `SELECT id, title, category, to_char(next_due, 'YYYY-MM-DD') AS due, COALESCE(lead_days, 30) AS lead, notes, url,
              (next_due - CURRENT_DATE) AS days
         FROM compliance_events WHERE is_active AND next_due IS NOT NULL ORDER BY next_due, id`));
  } catch (e) {
    if (e.code === '42P01') return { ok: true, items: [], note: 'no compliance_events table' };
    throw e;
  }
  const items = [];
  const unknown = rows.filter((r) => PLACEHOLDER.test(r.notes || ''));
  if (unknown.length) {
    const c = classify({ blockedOnToby: true });
    items.push({
      source: SOURCE, source_key: 'dates-to-confirm',
      title: unknown.length === 1 ? 'One renewal date still has to be typed in' : `${unknown.length} renewal dates still have to be typed in`,
      detail: 'Wren can only warn before a certificate runs out if it knows the date. Find each certificate, and put its real date in the renewals list. Until then these show a guessed date.',
      why: c.why, rag: c.rag, category: 'compliance', due_date: null, blocked_on: 'toby', effort_minutes: Math.min(60, 10 * unknown.length),
      action_url: '/roost/inspection-ready.html', evidence: { table: 'compliance_events', ids: unknown.map((r) => r.id) }, sort_hint: 3,
    });
  }
  for (const r of rows) {
    if (PLACEHOLDER.test(r.notes || '')) continue;
    if (Number(r.days) > Number(r.lead)) continue;
    const c = classify({ dueDate: r.due, statutory: true });
    items.push({
      source: SOURCE, source_key: `event-${r.id}`,
      title: Number(r.days) < 0 ? `${r.title}: ran out on ${r.due}` : `${r.title}: due by ${r.due}`,
      detail: 'Book it now, keep the new certificate in the paperwork store, then mark it done here so the date moves on a year.',
      why: c.why, rag: c.rag, category: 'compliance', due_date: r.due, blocked_on: null, effort_minutes: 15,
      action_url: r.url || '/roost/inspection-ready.html', evidence: { table: 'compliance_events', id: r.id, lead_days: Number(r.lead) }, sort_hint: 2,
    });
  }
  return { ok: true, items };
}

module.exports = { name: SOURCE, owns: [SOURCE], collect, PLACEHOLDER };
