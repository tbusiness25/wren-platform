'use strict';
// b717 — a small, safe Markdown renderer for review documents. Everything is escaped first, so nothing
// typed into a document can inject markup. Headings, bullets, numbered lists, tables, bold, italic.
const { esc } = require('./util');

const inline = (s) => esc(s)
  .replace(/`([^`]+)`/g, '<code>$1</code>')
  .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  .replace(/(^|[\s(])\*(?!\s)([^*]+?)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');

const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

function render(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let para = [], list = null;
  const flushPara = () => { if (para.length) { out.push('<p>' + para.map(inline).join('<br>') + '</p>'); para = []; } };
  const flushList = () => { if (list) { out.push(`<${list.tag}>` + list.items.map((i) => '<li>' + inline(i) + '</li>').join('') + `</${list.tag}>`); list = null; } };
  const flush = () => { flushPara(); flushList(); };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m;
    if (!l.trim()) { flush(); continue; }
    if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) { flush(); const n = Math.min(6, m[1].length + 1); out.push(`<h${n}>${inline(m[2].replace(/\s*\{(live|soon)\}\s*$/i, ''))}</h${n}>`); continue; }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(l)) { flush(); out.push('<hr>'); continue; }
    if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1] || '')) {
      flush();
      const head = cells(l); i += 1;
      const rows = [];
      while (/^\s*\|.*\|\s*$/.test(lines[i + 1] || '')) rows.push(cells(lines[++i]));
      out.push('<div style="overflow-x:auto"><table border="1" cellpadding="6" style="border-collapse:collapse"><tr>' + head.map((c) => '<th>' + inline(c) + '</th>').join('') + '</tr>'
        + rows.map((r) => '<tr>' + r.map((c) => '<td>' + inline(c) + '</td>').join('') + '</tr>').join('') + '</table></div>');
      continue;
    }
    if ((m = /^\s*([-*]|\d+[.)])\s+(.*)$/.exec(l))) {
      flushPara();
      const tag = /\d/.test(m[1]) ? 'ol' : 'ul';
      if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
      list.items.push(m[2]); continue;
    }
    if (list && /^\s{2,}\S/.test(l)) { list.items[list.items.length - 1] += ' ' + l.trim(); continue; }
    flushList();
    para.push(l.replace(/^>\s?/, ''));
  }
  flush();
  return out.join('\n');
}
module.exports = { render };
