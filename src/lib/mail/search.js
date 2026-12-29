'use strict';
const OPS = new Set(['from', 'to', 'cc', 'subject', 'label', 'in', 'is', 'has', 'before', 'after']);

function parse(q) {
  const out = { text: [], from: [], to: [], cc: [], subject: [], label: [], in: [], is: [], has: [], before: null, after: null, ignored: [] };
  const re = /(?:([A-Za-z]+):)?(?:"([^"]*)"|(\S+))/g;
  let m;
  const s = String(q || '').slice(0, 300);
  while ((m = re.exec(s))) {
    const op = (m[1] || '').toLowerCase();
    const v = m[2] !== undefined ? m[2] : m[3];
    if (!op || !OPS.has(op)) { const t = op ? `${m[1]}:${v}` : v; if (t) out.text.push(t); continue; }
    if (!v) continue;
    if (op === 'before' || op === 'after') {
      const d = date(v);
      if (d) out[op] = d; else out.ignored.push(`${op}:${v}`);
    } else out[op].push(v.toLowerCase());
  }
  return out;
}
/** 2026-12-04, 2026/12/04 or 04/12/2026 → 2026-12-04; anything else (or an impossible date) → null. */
function date(v) {
  let y, mo, d, m;
  if ((m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(v))) [y, mo, d] = [+m[1], +m[2], +m[3]];
  else if ((m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(v))) [y, mo, d] = [+m[3], +m[2], +m[1]];
  else return null;
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return t.toISOString().slice(0, 10);
}
const like = (v) => '%' + String(v).replace(/[\\%_]/g, (c) => '\\' + c) + '%';

/** SQL conditions over one message row `m` (the CTE in store.js). Pushes onto params. */
function conditions(p, params) {
  const where = [];
  const add = (v) => { params.push(v); return `$${params.length}`; };
  for (const v of p.from) { const x = add(like(v)); where.push(`(m.from_email ILIKE ${x} OR m.from_name ILIKE ${x})`); }
  for (const v of p.to) { const x = add(like(v)); where.push(`(m.to_email ILIKE ${x} OR m.addressed_to ILIKE ${x} OR m.cc_to ILIKE ${x})`); }
  for (const v of p.cc) where.push(`m.cc_to ILIKE ${add(like(v))}`);
  for (const v of p.subject) where.push(`m.subject ILIKE ${add(like(v))}`);
  for (const v of p.label) where.push(`EXISTS (SELECT 1 FROM mail_message_labels ml JOIN mail_labels l ON l.id = ml.label_id WHERE ml.email_id = m.id AND lower(l.name) = ${add(v)})`);
  for (const v of p.is) {
    if (v === 'unread') where.push('m.unread');
    else if (v === 'read') where.push('NOT m.unread');
    else if (v === 'starred') where.push('m.starred');
    else if (v === 'snoozed') where.push('m.snoozed');
  }
  for (const v of p.in) {
    if (v === 'inbox') where.push('m.in_inbox');
    else if (v === 'sent') where.push('m.outbound');
    else if (v === 'done') where.push('m.done');
  }
  for (const v of p.has) if (v === 'attachment') where.push('m.has_attachments');
  if (p.before) where.push(`m.at < (${add(p.before)}::date::timestamp AT TIME ZONE 'Europe/London')`);
  if (p.after) where.push(`m.at >= (${add(p.after)}::date::timestamp AT TIME ZONE 'Europe/London')`);
  for (const v of p.text.slice(0, 6)) {
    const x = add(like(v));
    where.push(`(m.subject ILIKE ${x} OR m.from_name ILIKE ${x} OR m.from_email ILIKE ${x} OR m.to_email ILIKE ${x} OR m.body_text ILIKE ${x})`);
  }
  return where;
}
module.exports = { parse, date, like, conditions, OPS };
