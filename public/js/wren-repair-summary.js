/* b710 — Repairs → "Summary", shared by Roost and Nest. WrenRepairSummary.open() = every open repair;
   WrenRepairSummary.open(id) = one. Written by the nursery's own AI; never-DIY kinds are fixed on the server.
   Theme tokens only. Nothing is bought or sent from here. */
(function () {
  'use strict';
  var API = '/api/repair-summary';
  var CSS = '#rs{position:fixed;inset:0;z-index:100000;background:var(--c-scrim);display:flex;justify-content:center;align-items:stretch}' +
    '#rs .rs-box{background:var(--c-bg);color:var(--c-text);width:100%;max-width:760px;overflow-y:auto;padding:0 16px 80px;box-sizing:border-box}' +
    '#rs .rs-top{position:sticky;top:0;background:var(--c-bg);display:flex;justify-content:space-between;align-items:center;gap:10px;padding:14px 0 10px;border-bottom:1px solid var(--c-border);z-index:1}' +
    '#rs h2{font-size:18px;margin:0}#rs h3{font-size:15px;margin:0 0 6px}#rs h4{font-size:13px;margin:12px 0 4px}' +
    '#rs p,#rs li,#rs td,#rs th{font-size:14px;line-height:1.55;overflow-wrap:anywhere}#rs p{margin:0 0 8px}#rs ul,#rs ol{margin:0;padding-left:22px}' +
    '#rs .rs-muted{color:var(--c-muted);font-size:12.5px}' +
    '#rs .rs-card{background:var(--c-surface);border:1px solid var(--c-border);border-radius:12px;padding:14px;margin-top:12px}' +
    '#rs .rs-stop{border:2px solid var(--c-danger)}#rs .rs-stop h4,#rs .rs-warn{color:var(--c-danger)}' +
    '#rs button{min-height:42px;padding:6px 14px;border-radius:10px;border:1px solid var(--c-border);background:transparent;color:var(--c-text);font:inherit;font-size:13.5px;font-weight:700;cursor:pointer}' +
    '#rs button.rs-main{background:var(--c-blue);border-color:var(--c-blue);color:var(--c-on-blue,var(--c-on-fill))}#rs button:disabled{opacity:.5;cursor:default}' +
    '#rs button:focus-visible,#rs input:focus-visible,#rs summary:focus-visible{outline:3px solid var(--c-blue);outline-offset:2px}' +
    '#rs .rs-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px}' +
    '#rs .rs-buy{display:flex;gap:10px;align-items:flex-start;padding:8px 0;border-bottom:1px solid var(--c-border);font-size:14px;cursor:pointer}' +
    '#rs .rs-buy input{width:20px;height:20px;flex-shrink:0;margin-top:2px}#rs summary{cursor:pointer;font-weight:700;font-size:14px;min-height:32px}' +
    '.rs-open{display:block;width:100%;margin:16px 0 4px;min-height:46px}';

  function h(tag, attrs) {
    var el = document.createElement(tag), i, k;
    if (attrs) for (k in attrs) { var v = attrs[k]; if (v === null || v === undefined || v === false) continue; if (k === 'text') el.textContent = v; else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? '' : v); }
    for (i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, c) { if (c === null || c === undefined || c === false) return; if (Array.isArray(c)) c.forEach(function (x) { add(el, x); }); else el.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c))); }
  function ul(tag, items) { return h(tag, null, items.map(function (s) { return h('li', { text: s }); })); }
  function why(e) { return (e && (e.message || (e.body && e.body.message) || e.error)) || 'Something went wrong.'; }
  function pounds(lo, hi) { if (!lo && !hi) return ''; return lo === hi || !lo ? 'about £' + Math.round(hi || lo) : '£' + Math.round(lo) + '–' + Math.round(hi); }
  function line(m) { return (m.qty > 1 ? m.qty + ' × ' : '') + m.item + (m.unit ? ' (' + m.unit + ')' : '') + (pounds(m.cost_low, m.cost_high) ? ' · ' + pounds(m.cost_low, m.cost_high) : '') + (m.where ? ' · ' + m.where : ''); }

  function section(title, nodes) { return nodes ? [h('h4', { text: title }), nodes] : null; }
  function jobCard(j, redo, open) {
    var g = j.guide;
    var head = h('h3', { text: j.title + (j.location ? ' · ' + j.location : '') });
    if (!g) return h('div', { class: 'rs-card', 'data-job': j.id }, head, h('p', { class: 'rs-muted rs-state', text: 'Waiting to be written…' }));
    if (g.blocked) {
      return h('div', { class: 'rs-card rs-stop', 'data-job': j.id }, head, h('p', { class: 'rs-warn' }, h('strong', { text: 'Call a professional. ' }), g.paragraph),
        section('Do now', ul('ul', g.safety)));
    }
    var body = [g.cause ? section('Likely cause', h('p', { text: g.cause })) : null,
      g.materials.length ? section('Materials', ul('ul', g.materials.map(line))) : null,
      g.tools.length ? section('Tools', ul('ul', g.tools.map(line))) : null,
      section('How to do it', ul('ol', g.steps)),
      g.time ? section('Time needed', h('p', { text: g.time })) : null,
      g.safety.length ? section('Safety', ul('ul', g.safety)) : null,
      g.call_pro_if.length ? section('Call a professional if…', ul('ul', g.call_pro_if)) : null,
      h('div', { class: 'rs-row' }, h('button', { type: 'button', onclick: function (e) { redo(j, e.target); }, text: 'Write it again' }))];
    return h('div', { class: 'rs-card', 'data-job': j.id }, head, h('p', { text: g.paragraph }), h('details', { open: !!open }, h('summary', { text: 'The tutorial' }), body));
  }

  function open(id) {
    if (!document.getElementById('rs-css')) document.head.appendChild(h('style', { id: 'rs-css', text: CSS }));
    var old = document.getElementById('rs'); if (old) old.remove();
    var back = document.activeElement, alive = true;
    var content = h('div', { 'aria-live': 'polite' }, h('p', { class: 'rs-muted', text: 'Loading…' }));
    var closeBtn = h('button', { type: 'button', onclick: close, text: 'Close' });
    var wrap = h('div', { id: 'rs', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Repair summary' },
      h('div', { class: 'rs-box' }, h('div', { class: 'rs-top' }, h('h2', { text: id ? 'Summary of this repair' : 'Summary of open repairs' }), closeBtn), content));
    function close() { alive = false; wrap.remove(); document.removeEventListener('keydown', esc); if (back && back.focus) back.focus(); }
    function esc(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', esc);
    document.body.appendChild(wrap); closeBtn.focus();

    var data = null, status = '';
    function load() { return Wren.api(id ? API + '/' + id : API).then(function (d) { data = id ? { jobs: [d.job], shopping: d.shopping, orders: null, wanted: 0 } : d; return data; }); }
    function write(j, again) {
      return Wren.api(API + '/' + j.id, { method: 'POST', body: { again: !!again } });
    }
    function redo(j, btn) {
      btn.disabled = true; btn.textContent = 'Writing…';
      write(j, true).then(load).then(draw).catch(function (e) { btn.disabled = false; btn.textContent = why(e); });
    }
    function shoppingCard() {
      var s = data.shopping, out = h('div', { class: 'rs-muted', role: 'status' }), boxes = [];
      if (!s.items.length) return h('div', { class: 'rs-card' }, h('h3', { text: 'Shopping list' }), h('p', { class: 'rs-muted', text: 'Nothing to buy from the guides written so far.' }));
      function ticked() { return boxes.filter(function (b) { return b.box.checked; }).map(function (b) { return b.item; }); }
      function text() { return ticked().map(function (m) { return '- ' + line(m); }).join('\n'); }
      var rows = ['material', 'tool'].map(function (kind) {
        var l = s.items.filter(function (i) { return i.kind === kind; });
        if (!l.length) return null;
        return [h('h4', { text: kind === 'material' ? 'Materials ' + (pounds(s.materials_low, s.materials_high) ? '(' + pounds(s.materials_low, s.materials_high) + ')' : '') : 'Tools, if you do not have them ' + (pounds(s.tools_low, s.tools_high) ? '(' + pounds(s.tools_low, s.tools_high) + ')' : '') }),
          l.map(function (m) { var box = h('input', { type: 'checkbox' }); box.checked = kind === 'material'; boxes.push({ box: box, item: m }); return h('label', { class: 'rs-buy' }, box, h('span', { text: line(m) })); })];
      });
      var order = h('button', { type: 'button', class: 'rs-main', onclick: function () {
        var l = ticked(); if (!l.length) { out.textContent = 'Tick something first.'; return; }
        order.disabled = true;
        Wren.api(API + '/order', { method: 'POST', body: { items: l.map(function (m) { return { name: m.item, qty: m.qty, unit: m.unit }; }) } })
          .then(function (r) { status = (r.already ? 'Already on the order list.' : r.count + ' put on the order list.'); return id ? null : load().then(draw); })
          .then(function () { if (id) out.textContent = status; status = id ? '' : status; })
          .catch(function (e) { order.disabled = false; out.textContent = why(e); });
      }, text: 'Add to the order list' });
      var copy = h('button', { type: 'button', onclick: function () {
        var t = text(); if (!t) { out.textContent = 'Tick something first.'; return; }
        (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(function () { out.textContent = 'Copied.'; })
          .catch(function () { var ta = h('textarea', { rows: '8', style: 'width:100%' }); ta.value = t; out.textContent = 'Select and copy:'; out.appendChild(ta); ta.select(); });
      }, text: 'Copy' });
      out.textContent = status;
      return h('div', { class: 'rs-card' }, h('h3', { text: id ? 'Shopping list' : 'One shopping list for all of them' }), rows, h('p', { class: 'rs-muted', text: 'Prices are rough guesses. Check what is already in the cupboard.' }), h('div', { class: 'rs-row' }, copy, order), out);
    }
    function ordersCard() {
      if (!data.orders || !data.orders.length) return null;
      return h('div', { class: 'rs-card' }, h('h3', { text: 'On the order list' }), data.orders.map(function (o) {
        var next = o.status === 'sent' ? 'ordered' : o.status === 'ordered' ? 'delivered' : null, out = h('span', { class: 'rs-muted' });
        return h('details', null, h('summary', { text: (o.items_json || []).length + ' items · ' + (o.status === 'sent' ? 'to order' : o.status) + (o.ordered_by ? ' · ' + o.ordered_by : '') + ' · ' + new Date(o.created_at).toLocaleDateString('en-GB') }),
          ul('ul', (o.items_json || []).map(function (i) { return (i.qty > 1 ? i.qty + ' × ' : '') + i.name; })),
          next ? h('div', { class: 'rs-row' }, h('button', { type: 'button', onclick: function () { Wren.api(API + '/order/' + o.id, { method: 'PATCH', body: { status: next } }).then(load).then(draw).catch(function (e) { out.textContent = why(e); }); }, text: 'Mark ' + next }), out) : null);
      }));
    }
    var note = h('p', { class: 'rs-muted', role: 'status' });
    function draw() {
      if (!alive) return;
      content.textContent = '';
      var jobs = data.jobs, blocked = jobs.filter(function (j) { return j.guide && j.guide.blocked; }).length;
      add(content, [h('p', { class: 'rs-muted', text: 'Written by the nursery’s own AI. It can be wrong: use your judgement, and keep children away from any job.' }),
        id ? null : h('p', { text: jobs.length ? jobs.length + ' open repair' + (jobs.length === 1 ? '' : 's') + (blocked ? ', ' + blocked + ' for a professional' : '') + '.' + (data.wanted ? ' ' + data.wanted + ' “wanted” item' + (data.wanted === 1 ? ' is' : 's are') + ' not included.' : '') : 'No open repairs.' }),
        note, jobs.map(function (j) { return jobCard(j, redo, !!id); }), jobs.length ? shoppingCard() : null, ordersCard()]);
    }
    // one at a time, so the page fills as it goes and a closed panel stops asking
    function fill() {
      var todo = data.jobs.filter(function (j) { return !j.guide; }), total = todo.length, n = 0;
      function step() {
        if (!alive) return;
        var j = todo.shift();
        if (!j) { note.textContent = ''; return; }
        n++; note.textContent = 'Writing ' + n + ' of ' + total + '… this takes about half a minute each.';
        write(j).then(function (r) { j.guide = r.job.guide; return load(); }).then(function () { draw(); step(); })
          .catch(function (e) {
            note.textContent = why(e);
            var card = content.querySelector('[data-job="' + j.id + '"] .rs-state'); if (card) card.textContent = 'Not written yet.';
          });
      }
      step();
    }
    load().then(function () { draw(); fill(); }).catch(function (e) { content.textContent = ''; content.appendChild(h('p', { class: 'rs-warn', text: why(e) })); });
  }

  /** The button at the bottom of a repairs list. */
  function mount(after) {
    if (!after || document.getElementById('rs-all')) return;
    if (!document.getElementById('rs-css')) document.head.appendChild(h('style', { id: 'rs-css', text: CSS }));
    after.parentNode.insertBefore(h('button', { type: 'button', id: 'rs-all', class: 'btn btn-primary rs-open', onclick: function () { open(); }, text: '📝 Summary of all open repairs' }), after.nextSibling);
  }
  window.WrenRepairSummary = { open: open, mount: mount };
})();
