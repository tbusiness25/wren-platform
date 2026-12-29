'use strict';
/* b707 — the weekly topic pages: "what we know and decided about X", one page each, written by the local model from
 * the history, every statement tied to a dated source. Built from the WHOLE history, so a page is the owner's until
 * he has read it and shared it. */
const q = require('./qdrant');
const sovereign = require('../sovereign-model');

const TOPICS = [
  ['funding', 'Funding', ['government funded childcare hours funding claim headcount council payment', 'stretched funding parental declaration eligibility code term dates']],
  ['payroll', 'Payroll', ['payroll pay run wages payslips accountant Paycheck', 'salary pension payroll file decision']],
  ['invoices', 'Invoices and fees', ['invoice run parents fees payments bank reconciliation credit note', 'fee change deposit direct debit decision']],
  ['ofsted', 'Ofsted and compliance', ['Ofsted inspection EYFS statutory requirement compliance decision', 'safer recruitment policy fire risk assessment audit']],
  ['building', 'Building and equipment', ['building repairs heating radiators gate door camera premises', 'contractor supplier maintenance electrical plumbing']],
  ['staffing', 'Staffing and rota', ['rota ratios staffing recruitment holiday absence decision', 'induction supervision training apprentice']],
  ['wren', 'Wren itself', ['Wren product decision release deploy production', 'Wren architecture security hosting backup standby']],
];

async function gather(target, queries, embed) {
  const seen = new Map();
  for (const text of queries) {
    const hits = await q.search(target, await embed(text), 14, undefined, 0.4);
    for (const h of hits) if (!seen.has(h.id)) seen.set(h.id, h.payload);
  }
  // newest first: a later decision replaces an earlier one
  return [...seen.values()].sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))).slice(0, 18);
}

async function buildOne(db, [slug, title, queries], opts = {}) {
  const target = opts.target || q.names().history;
  const src = await gather(target, queries, opts.embed || q.embed);
  if (!src.length) return { slug, built: false, why: 'no sources' };
  const prompt = `Write one page, at most 450 words, titled "What we know and decided about ${title}" for the owner of a small nursery.
Use ONLY the numbered notes below. They are newest first: where two disagree, the newer one wins and say it changed.
Put the number of the note after each statement like [3]. Headings: "Where it stands", "Decided", "Still open". Plain English.
Never name a child or a parent; use ids. If the notes do not support something, leave it out.
Reply with JSON only: {"page": "..."}.

NOTES:
${src.map((s, i) => `[${i + 1}] ${s.date || 'undated'} ${s.source}: ${String(s.content).slice(0, 1100)}`).join('\n\n')}`;
  const r = await (opts.generate || sovereign.generateJSON)({ prompt, long: true, numPredict: 1600, temperature: 0.1, keepAlive: -1, timeoutMs: 300000 });
  const page = r.ok && typeof r.value.page === 'string' ? r.value.page.trim() : '';
  if (page.length < 80) return { slug, built: false, why: r.ok ? 'empty page' : r.error };
  const names = await require('./names').load(opts.src || db);
  const used = new Set([...page.matchAll(/\[(\d{1,2})\]/g)].map((m) => Number(m[1])).filter((n) => n >= 1 && n <= src.length));
  if (!used.size) return { slug, built: false, why: 'no citations' };
  const citations = [...used].sort((a, b) => a - b).map((n) => ({ n, source: src[n - 1].source, date: src[n - 1].date, title: names.scrub(src[n - 1].title || ''), ref: src[n - 1].ref }));
  // a rewritten page has not been read: it is the owner's again until he shares it
  await db.query(`INSERT INTO history_topics (slug, title, body, citations, model, built_at, shared) VALUES ($1,$2,$3,$4,$5,now(),false)
    ON CONFLICT (slug) DO UPDATE SET title=$2, body=$3, citations=$4, model=$5, built_at=now(), shared=false, shared_by=NULL, shared_at=NULL`,
  [slug, title, names.scrub(page), JSON.stringify(citations), sovereign.MODEL]);
  return { slug, built: true, sources: src.length, cited: used.size };
}
async function build(db, opts = {}) {
  const out = [];
  for (const t of TOPICS.filter((x) => !opts.only || opts.only.includes(x[0]))) {
    try { out.push(await buildOne(db, t, opts)); } catch (e) { out.push({ slug: t[0], built: false, why: String(e.message).slice(0, 200) }); }
  }
  return out;
}
module.exports = { TOPICS, build, buildOne, gather };
