/* wren-portal-report.js — b734 (10 Dec 2026). The readable report of a council funding portal export.
 *
 * ONE file, used twice: the extension's report page (extensions/wren-assistant/report/, copied in by build.js)
 * and Roost → Money → Funding → Portal export (/funding-portal-export.html). So both show the same thing.
 *
 *   WrenPortalReport.summarise(pages)        the summary in the shape of Roost's claims page: per claim period,
 *                                            children / hours / amount by funding type, then one row per child
 *   WrenPortalReport.render(root, exp, opts) the whole report into an element
 *   WrenPortalReport.toXlsx(exp)             a real .xlsx (Uint8Array): Summary, Children, a sheet per section
 *   WrenPortalReport.download(name, bytes)   hand the file to the browser
 *
 * No AI, no network: this file only reads the object it is given. Tokens only for colour (the stylesheet).
 */
(function (root) {
  'use strict';
  const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  function num(v) {
    const t = clean(v).replace(/[£,\s]/g, '').replace(/^\((.*)\)$/, '-$1').replace(/^−/, '-');
    if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
    return Number(t);
  }
  const money = (n) => (n == null ? '' : (n < 0 ? '−£' : '£') + Math.abs(Number(n)).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const hrs = (n) => (n == null ? '' : Number(r2(n)).toLocaleString('en-GB', { maximumFractionDigits: 2 }));

  const TYPES = [
    { key: 'under_2', label: 'Under 2 (9 months to 2 years)' },
    { key: 'two', label: '2-year-olds' },
    { key: 'three_four_universal', label: '3 and 4, universal hours' },
    { key: 'three_four_extended', label: '3 and 4, extended hours' },
    { key: 'three_four', label: '3 and 4 together' },
    { key: 'other', label: 'Other or not stated' },
  ];
  const TYPE_LABEL = { under_2: 'Under 2', two: '2-year-old', three_four: '3 and 4', other: 'Not stated' };
  function typeOf(text) {
    const t = String(text || '');
    if (/9\s*m(onth)?s?\b|under\s*(2|two)|\b0\s*-\s*2\b/i.test(t)) return 'under_2';
    if (/3\s*(&|and|-|to|\/)\s*4|three\s*(and|&)\s*four|\b[34]\s*y(ea)?r|\b[34]yo\b/i.test(t)) return 'three_four';
    if (/\b2\s*y(ea)?rs?\b|two\s*year|\b2yo\b/i.test(t)) return 'two';
    return '';
  }
  function areaOf(text) {
    if (/adjust/i.test(text)) return 'Adjustments';
    if (/estimate/i.test(text)) return 'Estimates';
    if (/actual|head\s*count/i.test(text)) return 'Actuals';
    return '';
  }
  function periodOf(text) {
    const t = String(text || ''); const out = [];
    const y = t.match(/20\d\d\s*[\/-]\s*\d{2,4}/); if (y) out.push(y[0].replace(/\s+/g, ''));
    const term = t.match(/\b(spring|summer|autumn)(\s+term)?(\s+20\d\d)?/i); if (term) out.push(clean(term[0]));
    const m = t.match(/\bmonth\s*(\d{1,2})\b/i); if (m) out.push('Month ' + m[1]);
    const mn = t.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+20\d\d/i); if (mn) out.push(mn[0]);
    return out.join(' ');
  }
  const COL = [
    ['ref', /\b(child\s*(id|ref\w*|no\.?|number)|ref(erence)?\b|urn\b|upn\b|pupil\s*(id|no\.?|number)|^id$)/i],
    ['first', /forename|first\s*name|given/i], ['last', /surname|last\s*name|family\s*name/i],
    ['dob', /d\.?o\.?b\b|date of birth|birth/i],
    ['weeks', /weeks|wks/i],
    ['amount', /amount|total funding|funding total|payment|value|£/i],
    ['ext', /expanded|extended|\bext\b|30\s*h/i],
    ['uni', /^(funded|universal|standard|std)\b|universal|15\s*h/i],
    ['hours', /hours|hrs|sessions/i],
    ['name', /\bname\b|\bchild\b|\bpupil\b/i],
  ];
  function roles(headers) {
    const map = {};
    headers.forEach((h, i) => { for (const [role, re] of COL) { if (re.test(h)) { if (map[role] == null) map[role] = i; break; } } });
    return map;
  }
  const DOB_IN_NAME = /\(?\b(\d{1,2}[-\/ ][A-Za-z]{3,9}[-\/ ]\d{2,4}|\d{1,2}\/\d{1,2}\/\d{2,4})\b\)?/;

  /** The summary. Works from whatever columns the portal's own lists have; says nothing it did not read. */
  function summarise(pages) {
    const children = [], totals = [];
    for (const p of pages || []) {
      const pageText = [].concat(p.headings || [], p.trail || [], [p.breadcrumb || '', p.title || '']).join(' | ');
      for (const b of p.blocks || []) {
        if (b.type === 'pairs') {
          for (const [label, value] of b.pairs) if (/total|amount|payment|balance|paid/i.test(label) && /\d/.test(value) && value.length < 60) totals.push({ page: p.n, section: p.section, where: clean((b.tab ? b.tab + ': ' : '') + (b.caption || (p.headings || [])[0] || '')), label, value });
          continue;
        }
        if (b.type !== 'grid') continue;
        const ctx = [b.caption || '', pageText].join(' | ');
        if (!b.child_grid) {
          b.rows.forEach((r) => { if (/total/i.test(r[0] || '') && r.slice(1).some((v) => /\d/.test(v))) totals.push({ page: p.n, section: p.section, where: clean(b.caption || (p.headings || [])[0] || ''), label: r[0], value: r.slice(1).filter(Boolean).join(' · ') }); });
          continue;
        }
        if (p.kind === 'detail') continue;                         // a child's own page: shown in full below, not counted twice
        const c = roles(b.headers);
        if (c.uni == null && c.ext == null && c.hours == null && c.amount == null && c.weeks == null) continue;   // a list of people with no funding figures
        const type = typeOf(b.caption) || typeOf((p.headings || []).join(' | ')) || typeOf((p.trail || []).slice().reverse().join(' | ')) || 'other';
        const area = areaOf(ctx) || p.section || '';
        const period = periodOf(ctx);
        for (const r of b.rows) {
          const cell = (k) => (c[k] == null ? '' : r[c[k]] || '');
          let name = c.first != null || c.last != null ? clean([cell('first'), cell('last')].join(' ')) : cell('name');
          let dob = cell('dob');
          const m = !dob && name.match(DOB_IN_NAME); if (m) { dob = m[1]; name = clean(name.replace(m[0], '')); }
          const uni = num(cell('uni')), ext = num(cell('ext')), other = num(cell('hours')), weeks = num(cell('weeks')), amount = num(cell('amount'));
          if (/^(grand\s*)?totals?\b/i.test(name) || (!name && !cell('ref'))) {
            if (amount != null || other != null) totals.push({ page: p.n, section: p.section, where: clean(b.caption || (p.headings || [])[0] || ''), label: name || 'Total', value: [other != null ? hrs(other) + ' hours' : '', amount != null ? money(amount) : ''].filter(Boolean).join(' · ') });
            continue;
          }
          const weekly = (uni || 0) + (ext || 0);
          const hasSplit = uni != null || ext != null;
          const total = hasSplit ? (weeks ? r2(weekly * weeks) : weekly) : (other != null ? (weeks ? r2(other * weeks) : other) : null);
          children.push({ page: p.n, area, period, type, type_label: TYPE_LABEL[type], ref: cell('ref'), name, dob,
            universal_hours: uni, extended_hours: ext, other_hours: hasSplit ? other : null, weeks, hours_week: hasSplit ? weekly : other,
            total_hours: total, hours_basis: weeks ? 'hours a week × weeks' : 'as the portal shows', amount });
        }
      }
    }
    const keyOf = (c) => `${c.area}|${c.period}`;
    const periods = [];
    for (const k of [...new Set(children.map(keyOf))]) {
      const mine = children.filter((c) => keyOf(c) === k);
      const sum = (rows, f) => { const v = rows.map(f).filter((x) => x != null); return v.length ? r2(v.reduce((a, x) => a + x, 0)) : null; };
      const wk = (c, part) => (c.weeks ? c.weeks : 1) * (part || 0);
      const g = {};
      for (const t of ['under_2', 'two', 'three_four', 'other']) {
        const rows = mine.filter((c) => c.type === t);
        g[t] = { children: rows.length, hours: sum(rows, (c) => c.total_hours), amount: sum(rows, (c) => c.amount) };
      }
      const tf = mine.filter((c) => c.type === 'three_four');
      const split = tf.some((c) => c.universal_hours != null || c.extended_hours != null);
      g.three_four_universal = split ? { children: tf.filter((c) => c.universal_hours > 0).length, hours: r2(tf.reduce((a, c) => a + wk(c, c.universal_hours), 0)), amount: null } : { children: 0, hours: null, amount: null };
      g.three_four_extended = split ? { children: tf.filter((c) => c.extended_hours > 0).length, hours: r2(tf.reduce((a, c) => a + wk(c, c.extended_hours), 0)), amount: null } : { children: 0, hours: null, amount: null };
      periods.push({ key: k, area: mine[0].area, period: mine[0].period, label: clean([mine[0].area, mine[0].period].join(' ')) || 'Lists of children', groups: g,
        children: mine.length, hours: sum(mine, (c) => c.total_hours), amount: sum(mine, (c) => c.amount), split });
    }
    return { periods, children, totals_shown: totals.slice(0, 200), child_rows: children.length };
  }

  // ── drawing ───────────────────────────────────────────────────────────────────────────────────────────────
  function el(tag, attrs, kids) {
    const n = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v == null || v === false) return;
      if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else if (k === 'on') Object.entries(v).forEach(([e, f]) => n.addEventListener(e, f)); else n.setAttribute(k, v === true ? '' : v);
    });
    [].concat(kids || []).forEach((k) => { if (k != null) n.appendChild(typeof k === 'string' ? document.createTextNode(k) : k); });
    return n;
  }
  const isNumber = (v) => /^[−-]?£?[\d,]+(\.\d+)?%?$/.test(clean(v)) && /\d/.test(v);
  function table(headers, rows, cls, numCols) {
    const t = el('table', { class: 'wpr-table ' + (cls || '') });
    if (headers && headers.length) t.appendChild(el('thead', {}, el('tr', {}, headers.map((h, i) => el('th', { scope: 'col', text: h, class: numCols && numCols[i] ? 'num' : null })))));
    const tb = el('tbody');
    rows.forEach((r) => tb.appendChild(el('tr', { class: r._class || null }, r.map((v, i) => el(i === 0 && r._head ? 'th' : 'td', { text: v == null ? '' : String(v), scope: i === 0 && r._head ? 'row' : null, class: (numCols ? numCols[i] : isNumber(String(v == null ? '' : v))) ? 'num' : null })))));
    t.appendChild(tb);
    return el('div', { class: 'wpr-scroll' }, t);
  }
  const when = (ms) => { const d = new Date(ms); return isNaN(d) ? '' : d.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); };
  const pageTitle = (p) => clean((p.headings && p.headings[0]) || (p.trail && p.trail[p.trail.length - 1]) || p.title || p.url);

  function summaryTables(s) {
    const out = [];
    if (!s.periods.length) out.push(el('p', { class: 'wpr-mut', text: 'Wren found no list of children with hours or amounts on the pages it read, so there is nothing to add up. Every page is still laid out below.' }));
    for (const p of s.periods) {
      const rows = TYPES.filter((t) => (t.key === 'three_four_universal' || t.key === 'three_four_extended') ? p.split : (p.groups[t.key] && p.groups[t.key].children > 0))
        .map((t) => { const g = p.groups[t.key]; const r = [t.label, g.children, g.hours == null ? '' : hrs(g.hours), g.amount == null ? (t.key.indexOf('three_four_') === 0 ? 'in “3 and 4 together”' : '') : money(g.amount)]; r._head = true; return r; });
      const tot = ['Total', p.children, p.hours == null ? '' : hrs(p.hours), p.amount == null ? '' : money(p.amount)]; tot._head = true; tot._class = 'wpr-total';
      rows.push(tot);
      out.push(el('h3', { text: p.label }));
      out.push(table(['Funding type', 'Children', 'Hours', 'Amount'], rows, 'wpr-sum', [0, 1, 1, 1]));
    }
    if (s.totals_shown && s.totals_shown.length) {
      out.push(el('h3', { text: 'Totals the portal itself shows' }));
      out.push(table(['Where', 'What', 'Figure'], s.totals_shown.map((t) => [clean((t.section ? t.section + ' › ' : '') + (t.where || '')), t.label, t.value]), '', [0, 0, 1]));
    }
    return out;
  }
  function childTable(s) {
    const rows = s.children; if (!rows.length) return null;
    const cols = [['Period', (c) => clean([c.area, c.period].join(' '))], ['Portal reference', (c) => c.ref], ['Child', (c) => c.name], ['Date of birth', (c) => c.dob], ['Funding type', (c) => c.type_label],
      ['Universal hours a week', (c) => c.universal_hours, 1], ['Extended hours a week', (c) => c.extended_hours, 1], ['Hours', (c) => (c.other_hours != null ? c.other_hours : (c.universal_hours == null && c.extended_hours == null ? c.hours_week : null)), 1],
      ['Weeks', (c) => c.weeks, 1], ['Total hours', (c) => c.total_hours, 1], ['Amount', (c) => (c.amount == null ? null : money(c.amount)), 1]]
      .filter((col) => rows.some((c) => { const v = col[1](c); return v != null && v !== ''; }));
    return table(cols.map((c) => c[0]), rows.map((c) => cols.map((col) => { const v = col[1](c); return v == null ? '' : v; })), 'wpr-children', cols.map((c) => c[2] || 0));
  }

  /**
   * @param exp   { meta: { portal_host, la_name, started_at, finished_at, pages, rows, failed: [] }, pages: [], summary }
   * @param opts  { actions: [{ label, primary, onClick }], note, totalsOnly }
   */
  function render(rootEl, exp, opts) {
    opts = opts || {};
    const s = exp.summary || summarise(exp.pages || []);
    const meta = exp.meta || {};
    rootEl.textContent = '';
    rootEl.classList.add('wpr');
    const head = el('header', { class: 'wpr-head' }, [
      el('h1', { text: 'Funding portal export' + (meta.la_name ? ': ' + meta.la_name : '') }),
      el('p', { class: 'wpr-mut', text: [meta.portal_host, meta.finished_at || meta.started_at ? 'read ' + when(meta.finished_at || meta.started_at) : '', `${meta.pages != null ? meta.pages : (exp.pages || []).length} pages`, `${meta.rows != null ? meta.rows : ''} rows`].filter(Boolean).join(' · ') }),
    ]);
    if (meta.unfinished) head.appendChild(el('p', { class: 'wpr-note warn', text: 'This export was stopped before the end. It shows the pages read so far.' }));
    if (opts.note) head.appendChild(el('p', { class: 'wpr-note', text: opts.note }));
    const bar = el('div', { class: 'wpr-actions' });
    (opts.actions || []).forEach((a) => bar.appendChild(el('button', { type: 'button', class: 'wpr-btn' + (a.primary ? ' pri' : ''), id: a.id || null, text: a.label, on: { click: a.onClick } })));
    const status = el('p', { class: 'wpr-mut', id: 'wpr-status', role: 'status' });
    head.appendChild(bar); head.appendChild(status);
    rootEl.appendChild(head);

    const sum = el('section', { class: 'wpr-section', id: 'wpr-summary' }, [el('h2', { text: 'Summary' }),
      el('p', { class: 'wpr-mut', text: 'Added up from the portal\'s own lists of children, claim period by claim period. Hours are hours a week × weeks where the portal gives both.' })].concat(summaryTables(s)));
    rootEl.appendChild(sum);
    if (opts.totalsOnly) return { status };

    const ct = childTable(s);
    if (ct) rootEl.appendChild(el('section', { class: 'wpr-section', id: 'wpr-children' }, [el('h2', { text: 'Child by child' }), el('p', { class: 'wpr-mut', text: `${s.children.length} rows, one for each child on each list.` }), ct]));

    const pages = exp.pages || [];
    const sections = [...new Set(pages.map((p) => p.section || 'Other'))];
    const toc = el('nav', { class: 'wpr-section wpr-toc', id: 'wpr-contents', 'aria-label': 'Contents' }, [el('h2', { text: 'Contents' })]);
    sections.forEach((sec) => {
      const mine = pages.filter((p) => (p.section || 'Other') === sec);
      toc.appendChild(el('h3', { text: `${sec} (${mine.length})` }));
      toc.appendChild(el('ol', {}, mine.map((p) => el('li', {}, el('a', { href: '#wpr-p' + p.n, text: pageTitle(p) + (p.kind === 'detail' ? ' (one child)' : '') })))));
    });
    rootEl.appendChild(toc);

    sections.forEach((sec) => {
      const wrap = el('section', { class: 'wpr-section' }, [el('h2', { text: sec })]);
      pages.filter((p) => (p.section || 'Other') === sec).forEach((p) => {
        const art = el('article', { class: 'wpr-page', id: 'wpr-p' + p.n }, [
          el('h3', { text: pageTitle(p) }),
          el('p', { class: 'wpr-mut', text: [(p.trail || []).join(' › '), p.breadcrumb, p.tab ? 'tab: ' + p.tab : '', p.url].filter(Boolean).join(' · ') }),
        ]);
        (p.headings || []).slice(1, 4).forEach((h) => art.appendChild(el('p', { class: 'wpr-sub', text: h })));
        (p.blocks || []).forEach((b) => {
          const cap = clean([b.tab, b.caption].filter(Boolean).join(': '));
          if (cap) art.appendChild(el('h4', { text: cap }));
          if (b.type === 'grid') art.appendChild(table(b.headers, b.rows));
          else art.appendChild(table(null, b.pairs.map((pr) => { const r = [pr[0], pr[1]]; r._head = true; return r; }), 'wpr-pairs', [0, 0]));
        });
        if (p.text && p.text.length && !(p.blocks || []).length) art.appendChild(el('ul', { class: 'wpr-text' }, p.text.slice(0, 30).map((t) => el('li', { text: t }))));
        else if (p.text && p.text.length) art.appendChild(el('details', {}, [el('summary', { text: 'Other words on this page' }), el('ul', { class: 'wpr-text' }, p.text.slice(0, 30).map((t) => el('li', { text: t })))]));
        if (p.not_opened && p.not_opened.length) art.appendChild(el('details', { class: 'wpr-left' }, [el('summary', { text: `${p.not_opened.length} links Wren left alone on this page` }),
          el('ul', {}, p.not_opened.map((x) => el('li', { text: `${x.text}: because of ${x.why}` })))]));
        wrap.appendChild(art);
      });
      rootEl.appendChild(wrap);
    });
    if (meta.failed && meta.failed.length) rootEl.appendChild(el('section', { class: 'wpr-section' }, [el('h2', { text: 'Pages Wren could not open' }), el('ul', {}, meta.failed.map((f) => el('li', { text: `${f.label}: ${f.why}` })))]));
    return { status };
  }

  // ── .xlsx, with no library ────────────────────────────────────────────────────────────────────────────────
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
  function zip(files) {   // stored, not squeezed: simple and every spreadsheet program reads it
    const enc = new TextEncoder(); const parts = []; const central = []; let offset = 0;
    const u16 = (n) => [n & 255, (n >>> 8) & 255], u32 = (n) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
    for (const f of files) {
      const name = enc.encode(f.name); const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data; const crc = crc32(data);
      const local = new Uint8Array([0x50, 0x4b, 3, 4, ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0)]);
      parts.push(local, name, data);
      central.push(new Uint8Array([0x50, 0x4b, 1, 2, ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset)]), name);
      offset += local.length + name.length + data.length;
    }
    const cdSize = central.reduce((a, b) => a + b.length, 0);
    const end = new Uint8Array([0x50, 0x4b, 5, 6, ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(cdSize), ...u32(offset), ...u16(0)]);
    const all = parts.concat(central, [end]); const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0)); let at = 0;
    for (const b of all) { out.set(b, at); at += b.length; }
    return out;
  }
  const xml = (s) => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const colName = (i) => { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
  function sheetXml(rows) {
    let width = 1; const body = rows.map((r, ri) => {
      const cells = (r.cells || r); width = Math.max(width, cells.length);
      return `<row r="${ri + 1}">` + cells.map((v, ci) => {
        if (v == null || v === '') return '';
        const ref = colName(ci) + (ri + 1); const bold = r.bold ? 1 : 0;
        if (typeof v === 'number' && isFinite(v)) return `<c r="${ref}" s="${bold}"><v>${v}</v></c>`;
        const t = String(v);
        if (/^[−-]?£[\d,]+\.\d\d$/.test(t)) return `<c r="${ref}" s="${bold ? 3 : 2}"><v>${Number(t.replace(/[£,]/g, '').replace('−', '-'))}</v></c>`;
        if (/^-?(0|[1-9]\d{0,9})(\.\d+)?$/.test(t)) return `<c r="${ref}" s="${bold}"><v>${t}</v></c>`;
        return `<c r="${ref}" s="${bold}" t="inlineStr"><is><t xml:space="preserve">${xml(t.slice(0, 32000))}</t></is></c>`;
      }).join('') + '</row>';
    }).join('');
    const cols = Array.from({ length: Math.min(width, 40) }, (_, i) => `<col min="${i + 1}" max="${i + 1}" width="${i === 0 ? 34 : 18}" customWidth="1"/>`).join('');
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>${cols}</cols><sheetData>${body}</sheetData></worksheet>`;
  }
  function sheetNames(names) {
    const used = new Set();
    return names.map((n) => { let b = clean(String(n).replace(/[\[\]:*?\/\\']/g, ' ')).slice(0, 28) || 'Sheet'; let x = b, i = 2; while (used.has(x.toLowerCase())) x = b.slice(0, 25) + ' ' + (i++); used.add(x.toLowerCase()); return x; });
  }
  const B = (cells) => ({ cells, bold: true });
  function workbook(exp) {
    const s = exp.summary || summarise(exp.pages || []); const meta = exp.meta || {}; const pages = exp.pages || [];
    const sum = [B(['Funding portal export' + (meta.la_name ? ': ' + meta.la_name : '')]), [meta.portal_host || '', meta.finished_at || meta.started_at ? 'Read ' + when(meta.finished_at || meta.started_at) : '', `${pages.length} pages`], []];
    for (const p of s.periods) {
      sum.push(B([p.label]), B(['Funding type', 'Children', 'Hours', 'Amount']));
      TYPES.forEach((t) => { const g = p.groups[t.key]; if (!g || (!g.children && !(p.split && t.key.indexOf('three_four_') === 0))) return; sum.push([t.label, g.children, g.hours == null ? '' : g.hours, g.amount == null ? '' : money(g.amount)]); });
      sum.push(B(['Total', p.children, p.hours == null ? '' : p.hours, p.amount == null ? '' : money(p.amount)]), []);
    }
    if (s.totals_shown && s.totals_shown.length) { sum.push(B(['Totals the portal itself shows']), B(['Where', 'What', 'Figure'])); s.totals_shown.forEach((t) => sum.push([clean((t.section ? t.section + ' > ' : '') + (t.where || '')), t.label, t.value])); }
    const kids = [B(['Period', 'Portal reference', 'Child', 'Date of birth', 'Funding type', 'Universal hours a week', 'Extended hours a week', 'Other hours', 'Weeks', 'Total hours', 'Amount', 'Report page'])];
    s.children.forEach((c) => kids.push([clean([c.area, c.period].join(' ')), c.ref, c.name, c.dob, c.type_label, c.universal_hours, c.extended_hours, c.other_hours != null ? c.other_hours : (c.universal_hours == null && c.extended_hours == null ? c.hours_week : null), c.weeks, c.total_hours, c.amount == null ? '' : money(c.amount), c.page]));
    const sheets = [{ name: 'Summary', rows: sum }, { name: 'Children', rows: kids }];
    for (const sec of [...new Set(pages.map((p) => p.section || 'Other'))]) {
      const rows = [];
      pages.filter((p) => (p.section || 'Other') === sec).forEach((p) => {
        rows.push(B([`Page ${p.n}: ${pageTitle(p)}`]), [[(p.trail || []).join(' > '), p.url].filter(Boolean).join('  ·  ')]);
        (p.blocks || []).forEach((b) => {
          const cap = clean([b.tab, b.caption].filter(Boolean).join(': ')); if (cap) rows.push(B([cap]));
          if (b.type === 'grid') { rows.push(B(b.headers)); b.rows.forEach((r) => rows.push(r)); } else b.pairs.forEach((pr) => rows.push([pr[0], pr[1]]));
          rows.push([]);
        });
        if (!(p.blocks || []).length) (p.text || []).slice(0, 30).forEach((t) => rows.push([t]));
        rows.push([]);
      });
      sheets.push({ name: sec, rows });
    }
    const names = sheetNames(sheets.map((x) => x.name)); sheets.forEach((x, i) => { x.name = names[i]; });
    return sheets;
  }
  function toXlsx(exp) {
    const sheets = workbook(exp);
    const files = [
      { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' + sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') + '</Types>' },
      { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
      { name: 'xl/workbook.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' + sheets.map((sh, i) => `<sheet name="${xml(sh.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>' },
      { name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') + `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
      { name: 'xl/styles.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;£&quot;#,##0.00"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>' },
    ].concat(sheets.map((sh, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(sh.rows) })));
    return zip(files);
  }
  function download(name, bytes, mime) {
    const blob = new Blob([bytes], { type: mime || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  }
  /** Split pages into uploads of about `limit` characters, so no single request is large. */
  function chunks(pages, limit) {
    const out = []; let cur = [], size = 0;
    for (const p of pages) { const n = JSON.stringify(p).length; if (cur.length && size + n > limit) { out.push(cur); cur = []; size = 0; } cur.push(p); size += n; }
    if (cur.length) out.push(cur);
    return out;
  }

  const api = { summarise, render, toXlsx, download, chunks, money, typeOf, periodOf, TYPES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.WrenPortalReport = api;
})(typeof window !== 'undefined' ? window : globalThis);
