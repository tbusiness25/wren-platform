'use strict';
const H = require('./handover');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const nice = (d) => { const [y, m, dd] = String(d).split('-').map(Number); return `${dd} ${MONTHS[m - 1]} ${y}`; };
const RHYTHM = [['daily', 'Every day'], ['weekly', 'Every week'], ['monthly', 'Every month'], ['termly', 'Every term'], ['yearly', 'Every year']];
const FILE_LISTS = [
  ['suppliers', 'Suppliers seen', ['organisation', 'supplies', 'how_ordered', 'frequency', 'rough_cost', 'paid_how', 'latest_seen']],
  ['regular_payments', 'Regular payments seen', ['payee', 'what', 'when', 'method', 'from_account', 'rough_amount']],
  ['deadlines', 'Dates seen', ['what', 'month_or_date', 'repeats', 'who_by_role']],
];
const fileLine = (row, keys) => (typeof row === 'string' ? row : keys.map((k) => String((row || {})[k] || '').trim()).filter(Boolean).join(' · '));

function sectionBlocks(p, B) {
  B.push(['h1', p.title]);
  if (p.body.intro) B.push(['p', p.body.intro]);
  for (const b of p.body.blocks) {
    B.push(['h2', b.h]);
    if (b.p) B.push(['p', b.p]);
    if (b.steps) B.push(['ol', b.steps]);
    if (b.rows) B.push(['table', b.rows]);
    if (b.note) B.push(['note', b.note]);
  }
}
function areaBlocks(p, gaps, B) {
  const b = p.body;
  B.push(['h1', p.title]);
  B.push(['p', b.summary]);
  B.push(['h2', 'What happens and when']);
  for (const [k, label] of RHYTHM) if ((b.rhythm[k] || []).length) { B.push(['h3', label]); B.push(['ul', b.rhythm[k]]); }
  B.push(['h2', 'How to do it']);
  for (const g of b.guide) { B.push(['h3', g.h]); B.push(['ol', g.steps]); }
  B.push(['h2', 'Where things are']); B.push(['ul', b.where]);
  B.push(['h2', 'Who to call']); B.push(['table', { head: ['Role', 'Organisation', 'For'], body: b.who.map((w) => [w.role, w.org, w.for]) }]);
  const mine = gaps.filter((g) => g.slug === p.slug);
  if (mine.length) {
    B.push(['h2', 'What only the owner knows today']);
    B.push(['ul', mine.map((g) => (g.answer ? `ANSWERED: ${g.question} → ${g.answer}` : `${g.question} (${g.why})`))]);
  }
  if ((b.files || []).length) {
    B.push(['h2', 'What the nursery’s own files show']);
    B.push(['note', 'Read by the local model on the nursery’s own machine from files and email, with people removed. It can be wrong or out of date: check before relying on it.']);
    for (const f of b.files) {
      B.push(['h3', f.label]);
      for (const [key, label, keys] of FILE_LISTS) { const list = (f.data[key] || []).map((r) => fileLine(r, keys)).filter(Boolean); if (list.length) { B.push(['p', label + ':']); B.push(['ul', list]); } }
      for (const [key, label] of [['how_it_works', 'How it works'], ['paperwork', 'Paperwork'], ['unclear', 'Unclear in the files']]) { const list = (f.data[key] || []).map(String).filter(Boolean); if (list.length) { B.push(['p', label + ':']); B.push(['ul', list]); } }
    }
  }
  B.push(['p', '[  ] the office manager has done this once with the owner.   Date: ________']);
}

async function blocks(db) {
  const all = await H.pages(db);
  const gaps = await H.gaps(db);
  const cal = await H.calendar(db, 13);
  const reader = await H.reader(db);
  const sec = (s) => all.find((p) => p.slug === s);
  const areas = all.filter((p) => p.kind === 'area');
  const B = [];
  B.push(['title', 'If I’m not here']);
  B.push(['p', `The handover for ${reader ? reader.name : 'the office manager'} · Your Nursery and Wren · made ${nice(H.todayLondon())}`]);
  B.push(['note', 'Confidential: for the office manager and the owner only. DRAFT until the owner has approved the wording. It contains no password, code or account number.']);
  if (sec('first')) sectionBlocks(sec('first'), B);
  if (sec('about')) { B.push(['break']); sectionBlocks(sec('about'), B); }
  if (sec('wren')) { B.push(['break']); sectionBlocks(sec('wren'), B); areaGapsFor('wren', gaps, B); areaGapsFor('first', gaps, B); }
  B.push(['break']);
  B.push(['title', 'Every area of the nursery']);
  B.push(['ul', areas.map((p) => `${p.grp}: ${p.title}`)]);
  for (const p of areas) { B.push(['break']); areaBlocks(p, gaps, B); }
  const x = await H.asked(db);
  if (x.asks.length) {
    const by = H.askedByArea(all, x.asks);
    B.push(['break']);
    B.push(['h1', `Things ${reader ? reader.name : 'the office manager'} has asked the owner about`]);
    B.push(['note', 'Read by the nursery’s own AI from the emails under the “the owner” label, with people removed. It can be wrong: check the email.']);
    B.push(['table', { head: ['Area', 'Times asked'], body: by.map((a) => [a.title, String(a.count)]) }]);
    for (const d of x.drafts) { B.push(['h2', `Guide: ${d.title}`]); if (d.body.summary) B.push(['p', d.body.summary]); if ((d.body.steps || []).length) B.push(['ol', d.body.steps]); }
    for (const a of by) { B.push(['h2', `${a.title} (${a.count})`]); B.push(['ul', a.asks.map((k) => `${k.topic}: ${k.needed || k.asked || ''}${k.handled ? ' the owner: ' + k.handled : ''}`)]); }
  }
  B.push(['break']);
  B.push(['h1', 'The year planner']);
  B.push(['p', `From ${nice(cal.from)} to ${nice(cal.to)}. “(check)” means the date still has to be confirmed. Monthly routines are listed first and not repeated.`]);
  const monthly = new Map();
  for (const e of cal.items) if (e.monthly && !monthly.has(e.key)) monthly.set(e.key, e);
  B.push(['h2', 'Every month']); B.push(['ul', [...monthly.values()].map((e) => `Around the ${Number(e.date.slice(8))}th: ${e.title}${e.confirmed ? '' : ' (check)'}`.replace(/\b(1|21|31)th\b/, '$1st').replace(/\b(2|22)th\b/, '$1nd').replace(/\b(3|23)th\b/, '$1rd'))]);
  if (cal.weekly.length) { B.push(['h2', 'Every week']); B.push(['ul', cal.weekly.map((w) => `${w.title}${w.who ? ' (' + w.who + ')' : ''}`)]); }
  const byMonth = new Map();
  for (const e of cal.items) if (!e.monthly) { const k = e.date.slice(0, 7); if (!byMonth.has(k)) byMonth.set(k, []); byMonth.get(k).push(e); }
  for (const [k, list] of byMonth) { B.push(['h2', `${MONTHS[Number(k.slice(5)) - 1]} ${k.slice(0, 4)}`]); B.push(['ul', list.map((e) => `${Number(e.date.slice(8))}: ${e.title}${e.confirmed ? '' : ' (check)'}`)]); }
  B.push(['break']);
  B.push(['h1', 'The questionnaire']);
  B.push(['p', 'For each area: how confident are you (1 = not at all, 5 = I could do it tomorrow)? What would you need to take it on? Should it be someone else’s job? You can answer here on paper or in Roost → If I’m not here → Questionnaire, where it saves.']);
  for (const p of areas) { B.push(['q', p.title]); }
  B.push(['h2', 'Stepping up']);
  for (const q of H.OPEN_QUESTIONS) B.push(['openq', q.q]);
  return B;
}
function areaGapsFor(slug, gaps, B) {
  const mine = gaps.filter((g) => g.slug === slug);
  if (!mine.length) return;
  B.push(['h2', slug === 'first' ? 'To settle before it is ever needed' : 'What only the owner knows about this']);
  B.push(['ul', mine.map((g) => (g.answer ? `ANSWERED: ${g.question} → ${g.answer}` : `${g.question} (${g.why})`))]);
}

const cell = (s) => String(s == null ? '' : s).replace(/\|/g, '/').replace(/\n/g, ' ');
async function markdown(db) {
  const out = [];
  for (const [t, v] of await blocks(db)) {
    if (t === 'title') out.push(`# ${v}`, '');
    else if (t === 'h1') out.push(`## ${v}`, '');
    else if (t === 'h2') out.push(`### ${v}`, '');
    else if (t === 'h3') out.push(`#### ${v}`, '');
    else if (t === 'p') out.push(v, '');
    else if (t === 'note') out.push(`> ${v}`, '');
    else if (t === 'ul') out.push(...v.map((x) => `- ${x}`), '');
    else if (t === 'ol') out.push(...v.map((x, i) => `${i + 1}. ${x}`), '');
    else if (t === 'table') out.push(`| ${v.head.map(cell).join(' | ')} |`, `|${v.head.map(() => '---').join('|')}|`, ...v.body.map((r) => `| ${r.map(cell).join(' | ')} |`), '');
    else if (t === 'q') out.push(`**${v}** · Confidence: 1 ☐ 2 ☐ 3 ☐ 4 ☐ 5 ☐`, '- What I would need to take this on:', '- Should this be someone else’s job? Whose?', '');
    else if (t === 'openq') out.push(`**${v}**`, '', '&nbsp;', '');
    else if (t === 'break') out.push('---', '');
  }
  return out.join('\n');
}

/** Helvetica is WinAnsi: swap what it cannot draw. */
const latin = (s) => String(s == null ? '' : s).replace(/→/g, '->').replace(/←/g, '<-').replace(/−/g, '-').replace(/≥/g, '>=').replace(/≤/g, '<=').replace(/[✔✓☐]/g, '[ ]').replace(/≈/g, '~').replace(/[^\x09\x0a\x20-\x7e\xa0-\xff‘’‚“”„†‡•…‰‹›–—€™ŒœŠšŸŽžƒˆ˜]/g, '');

async function pdf(db) {
  const PDFDocument = require('pdfkit');
  const list = await blocks(db);
  const doc = new PDFDocument({ size: 'A4', margins: { top: 54, bottom: 60, left: 54, right: 54 }, bufferPages: true, info: { Title: 'If I’m not here', Author: 'Your Nursery' } });
  const chunks = []; doc.on('data', (c) => chunks.push(c));
  const done = new Promise((res) => doc.on('end', () => res(Buffer.concat(chunks))));
  const W = doc.page.width - 108, bottom = () => doc.page.height - 60;
  const need = (h) => { if (doc.y + h > bottom()) doc.addPage(); };
  const text = (s, size, font, opts) => { doc.font(font || 'Helvetica').fontSize(size).fillColor('black').text(latin(s), 54, doc.y, Object.assign({ width: W }, opts || {})); };
  let fresh = true;
  for (const [t, v] of list) {
    if (t === 'break') { if (!fresh) doc.addPage(); fresh = true; continue; }
    fresh = false;
    if (t === 'title') { need(60); text(v, 24, 'Helvetica-Bold'); doc.moveDown(0.4); }
    else if (t === 'h1') { need(80); doc.moveDown(0.3); text(v, 17, 'Helvetica-Bold'); doc.moveDown(0.3); }
    else if (t === 'h2') { need(60); doc.moveDown(0.4); text(v, 12.5, 'Helvetica-Bold'); doc.moveDown(0.2); }
    else if (t === 'h3') { need(44); doc.moveDown(0.15); text(v, 10.5, 'Helvetica-Bold'); doc.moveDown(0.1); }
    else if (t === 'p') { need(20); text(v, 10); doc.moveDown(0.3); }
    else if (t === 'note') { need(30); text(v, 9, 'Helvetica-Oblique'); doc.moveDown(0.4); }
    else if (t === 'ul' || t === 'ol') {
      v.forEach((x, i) => { doc.font('Helvetica').fontSize(10); need(doc.heightOfString(latin(x), { width: W - 18 }) + 3); const y = doc.y; doc.text(t === 'ol' ? `${i + 1}.` : '•', 54, y, { width: 16 }); doc.text(latin(x), 72, y, { width: W - 18 }); doc.moveDown(0.1); });
      doc.moveDown(0.25);
    } else if (t === 'table') {
      // two or more columns read best on paper as a bold first cell and the rest underneath
      for (const r of v.body) {
        doc.font('Helvetica').fontSize(9.5);
        const rest = r.slice(1).map((c, i) => `${v.head[i + 1]}: ${c}`);
        need(14 + rest.reduce((n, s) => n + doc.heightOfString(latin(s), { width: W - 12 }), 0));
        text(r[0], 10, 'Helvetica-Bold');
        for (const s of rest) { doc.font('Helvetica').fontSize(9.5).text(latin(s), 66, doc.y, { width: W - 12 }); }
        doc.moveDown(0.3);
      }
    } else if (t === 'q') {
      need(96); text(v, 11, 'Helvetica-Bold'); doc.moveDown(0.2);
      const y = doc.y; text('Confidence (circle one):    1        2        3        4        5', 10); doc.y = y + 18;
      for (const label of ['What I would need to take this on', 'Should it be someone else’s job? Whose?']) {
        text(label, 9); const ly = doc.y + 14; doc.moveTo(54, ly).lineTo(54 + W, ly).lineWidth(0.5).strokeColor('#999999').stroke(); doc.y = ly + 4;
      }
      doc.moveDown(0.5);
    } else if (t === 'openq') {
      need(110); text(v, 10.5, 'Helvetica-Bold');
      let y = doc.y + 8; for (let i = 0; i < 4; i++) { y += 20; doc.moveTo(54, y).lineTo(54 + W, y).lineWidth(0.5).strokeColor('#999999').stroke(); } doc.y = y + 12;
    }
  }
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const keep = doc.page.margins.bottom; doc.page.margins.bottom = 0;   // writing in the margin must not add a page
    doc.font('Helvetica').fontSize(8).fillColor('#555555').text(`Confidential · If I’m not here · draft for the owner’s approval · page ${i + 1} of ${range.count}`, 54, doc.page.height - 36, { width: W, align: 'center', lineBreak: false });
    doc.page.margins.bottom = keep;
  }
  doc.end();
  return done;
}

module.exports = { blocks, markdown, pdf, latin };
