/* wren-kanban.js — 24 Dec 2026. The task board an assistant can work (Roost → Tasks), and its card.
 *
 * A VIEW over ladn.tasks through /api/task-board (src/routes/task-board-v2.js). Nothing is kept here: every button is one call.
 * The server says which buttons a card has and what each one does; this file only draws them. All text goes in as text, never as HTML.
 *
 *   WrenKanban.mount(el)          the board, with its filters
 *   WrenKanban.card(el, id, o)    one card, ready to decide (used in the side panel and on /task-card.html)
 *   WrenKanban.open(id)           the side panel
 */
(function () {
  'use strict';
  if (window.WrenKanban) return;
  var PAGE = 20, STORE = 'wren-kanban-filter', S = { el: null, d: null, shown: {}, here: null, doneOpen: false, busy: false, drag: null, f: { q: '', area: '', who: '', when: '' } };
  var KINDS = { 'do': 'A job to do', decide: 'Something to decide', waiting: 'Waiting for somebody else' };
  var ASSIST = { can_do: 'Assistant can finish it, after your yes', can_prepare: 'Assistant can prepare it', person_only: 'Only a person can do this' };
  var WEIGH = [['children', 'Children'], ['law', 'The law'], ['families', 'Families'], ['staff', 'Staff'], ['money', 'Money']];   // always this order
  try { var keep = JSON.parse(localStorage.getItem(STORE) || 'null'); if (keep) Object.keys(S.f).forEach(function (k) { if (typeof keep[k] === 'string') S.f[k] = keep[k]; }); S.f.q = ''; } catch (e) { /* no storage */ }

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k]; if (v == null || v === false) return;
      if (k === 'text') n.textContent = v; else if (k === 'value') n.value = v; else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), v); else n.setAttribute(k, v === true ? '' : v);
    });
    (Array.isArray(kids) ? kids : kids ? [kids] : []).forEach(function (c) { if (c != null && c !== false) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }
  function api(path, method, body) { return window.Wren.api('/api/task-board' + path, method ? { method: method, body: body || {} } : undefined); }
  function why(e) { return (e && (e.message || e.error)) || 'That did not work. Nothing was changed.'; }
  function today() { return new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' }); }
  function addDays(n) { var d = new Date(today() + 'T12:00:00'); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-CA'); }
  function nice(d) { if (!d) return ''; var x = new Date(String(d).length === 10 ? d + 'T12:00:00' : d); return isNaN(x) ? '' : x.toLocaleDateString('en-GB', x.getFullYear() === new Date().getFullYear() ? { weekday: 'short', day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' }); }
  function option(v, t, now) { return el('option', { value: v, text: t, selected: String(now || '') === String(v) }); }
  /** Only addresses Wren's own server gave us, and only ordinary ones. */
  function safe(u) { return /^(https?:\/\/|\/(?!\/))/i.test(String(u || '')) ? u : null; }

  // ── a dialog: focus goes in, Escape closes, focus comes back ───────────────────────────────────────────────
  function dialog(title, body, o) {
    o = o || {};
    var back = document.activeElement, d = el('dialog', { 'class': 'wk-dlg' + (o.wide ? ' wide' : ''), 'aria-label': title });
    var shut = function () { if (o.before) o.before(); if (d.open) d.close(); };
    d.appendChild(el('div', { 'class': 'wk-dlg-head' }, [el('h2', { text: title }), el('span', { 'class': 'wk-acts', style: 'margin:0' }, [o.extra, el('button', { type: 'button', 'class': 'wk-btn small', text: 'Close', onclick: shut })])]));
    d.appendChild(el('div', { 'class': 'wk-dlg-in' }, body));
    d.addEventListener('cancel', function (e) { e.preventDefault(); shut(); });
    d.addEventListener('mousedown', function (e) { if (e.target === d) { var r = d.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) shut(); } });
    d.addEventListener('close', function () { d.remove(); if (o.after) o.after(); if (back && document.contains(back)) back.focus(); });
    document.body.appendChild(d); d.showModal();
    return { el: d, close: shut };
  }

  // ── the board ──────────────────────────────────────────────────────────────────────────────────────────────
  function say(text, bad, undo) {
    var n = S.el && S.el.querySelector('.wk-status'); if (!n) return;
    n.textContent = ''; n.className = 'wk-status' + (bad ? ' bad' : '');
    if (!text) return;
    n.appendChild(el('span', { text: text }));
    if (undo) n.appendChild(el('button', { type: 'button', 'class': 'wk-btn small', text: 'Undo', onclick: undo }));
    clearTimeout(say.t); say.t = setTimeout(function () { if (n.contains(document.activeElement)) return; n.textContent = ''; }, undo ? 12000 : 7000);
  }
  function person(id) { return (S.d.people || []).find(function (p) { return p.id === id; }); }
  function passes(c) {
    var f = S.f, t = today();
    if (f.area && (f.area === 'none' ? c.a : c.a !== f.area)) return false;
    if (f.who && (f.who === 'none' ? c.w.length : c.w.indexOf(Number(f.who === 'me' ? S.d.me : f.who)) === -1)) return false;
    if (f.when === 'late' && !(c.d && c.d < t)) return false;
    if (f.when === 'today' && !(c.d && c.d <= t)) return false;
    if (f.when === 'week' && !(c.d && c.d <= addDays(7))) return false;
    if (f.when === 'none' && c.d) return false;
    if (f.q && (c.t + ' #' + c.id + ' ' + (c.b || '')).toLowerCase().indexOf(f.q.toLowerCase()) === -1) return false;
    return true;
  }
  function filtering() { return !!(S.f.q || S.f.area || S.f.who || S.f.when); }

  function drawCard(c) {
    var t = today(), pills = [];
    if (c.d && c.c !== 'done') pills.push(el('span', { 'class': 'wk-pill' + (c.d < t ? ' late' : c.d <= addDays(2) ? ' soon' : ''), text: (c.d < t ? 'Late, was ' : c.h ? 'Fixed date ' : 'By ') + nice(c.d) }));
    if (c.run) pills.push(el('span', { 'class': 'wk-pill soon', text: 'Being prepared now' }));
    if (c.c === 'signoff' && c.bd) pills.push(el('span', { 'class': 'wk-pill ready', text: c.bd === 1 ? 'Draft ready' : c.bd + ' drafts ready' }));
    if (c.c === 'signoff' && c.bo) pills.push(el('span', { 'class': 'wk-pill ready', text: c.bo + ' choices' }));
    if (c.s) pills.push(el('span', { 'class': 'wk-pill', text: 'Started' }));
    if (c.a) pills.push(el('span', { 'class': 'wk-pill', text: c.a }));
    if (c.cl) pills.push(el('span', { 'class': 'wk-pill', text: 'With Claude' }));
    if (c.sub) pills.push(el('span', { 'class': 'wk-pill', text: c.sub[0] + ' of ' + c.sub[1] + ' steps' }));
    if (c.n) pills.push(el('span', { 'class': 'wk-pill', text: c.n + (c.n === 1 ? ' note' : ' notes') }));
    var names = c.w.map(function (id) { var p = person(id); return p ? p.first_name : null; }).filter(Boolean);
    var line = c.c === 'signoff' && c.b ? c.b : c.c === 'waiting' ? (c.wake ? 'Until ' + nice(c.wake) + '. ' : '') + (c.r || '') : c.bk === 'person_only' && c.r && c.c === 'todo' ? 'For a person: ' + c.r : '';
    var li = el('li', { 'class': 'wk-card', 'data-id': c.id, draggable: canDrag() && !S.busy ? 'true' : null }, [
      el('button', { type: 'button', 'class': 't', text: c.t, onclick: function () { open(c.id); } }),
      line ? el('p', { 'class': 'wk-line', text: line }) : null,
      el('div', { 'class': 'wk-pills' }, pills),
      el('div', { 'class': 'wk-foot' }, [el('span', { 'class': 'wk-muted', style: 'margin-right:auto;align-self:center', text: names.join(', ') || (c.done ? 'Done ' + nice(c.done) : 'Nobody yet') }),
        c.c === 'sort' ? el('button', { type: 'button', 'class': 'wk-btn small', text: 'Say what it is', 'aria-label': 'Say what it is: ' + c.t, onclick: function () { sortDlg(c); } }) : null,
        c.c === 'signoff' ? el('button', { type: 'button', 'class': 'wk-btn small go', text: 'Decide', 'aria-label': 'Decide: ' + c.t, onclick: function () { open(c.id); } }) : null,
        el('button', { type: 'button', 'class': 'wk-btn small', text: 'Move', 'aria-label': 'Move: ' + c.t, onclick: function () { moveDlg(c); } })])
    ]);
    if (li.draggable) {
      li.addEventListener('dragstart', function (e) { S.drag = c; e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', String(c.id)); } catch (x) { /* old browser */ } li.classList.add('drag'); marks(true); });
      li.addEventListener('dragend', function () { S.drag = null; li.classList.remove('drag'); marks(false); });
    }
    return li;
  }
  function canDrag() { return !(window.matchMedia && window.matchMedia('(max-width: 760px)').matches); }
  function marks(on) { S.el.querySelectorAll('.wk-col').forEach(function (n) { n.classList.toggle('no', on && n.dataset.col === 'signoff'); if (!on) n.classList.remove('over'); }); }

  function drawColumn(col, cards) {
    var n = S.shown[col.key] || PAGE, shut = col.key === 'done' && !S.doneOpen, hid = 'wk-h-' + col.key;
    var sec = el('section', { 'class': 'wk-col ' + col.key + (shut ? ' shut' : '') + (S.here === col.key ? ' here' : ''), 'data-col': col.key, 'aria-labelledby': hid }, [
      el('h2', { id: hid }, [col.label, el('span', { text: String(cards.length) })]),
      el('p', { text: col.hint }),
      col.key === 'done' ? el('button', { type: 'button', 'class': 'wk-btn small open', text: shut ? 'Show' : 'Hide', 'aria-expanded': String(!shut), 'aria-label': (shut ? 'Show' : 'Hide') + ' finished cards', onclick: function () { S.doneOpen = !S.doneOpen; draw('[data-col=done] .open'); } }) : null,
      cards.length ? el('ul', {}, cards.slice(0, n).map(drawCard)) : el('p', { 'class': 'wk-empty', text: filtering() ? 'Nothing here with these filters.' : 'Nothing here.' }),
      cards.length > n ? el('button', { type: 'button', 'class': 'wk-btn wk-more', text: 'Show ' + Math.min(PAGE, cards.length - n) + ' more', onclick: function () { S.shown[col.key] = n + PAGE; draw('[data-col=' + col.key + '] .wk-card:nth-child(' + (n + 1) + ') .t'); } }) : null
    ]);
    sec.addEventListener('dragover', function (e) { if (S.drag && col.key !== 'signoff') { e.preventDefault(); sec.classList.add('over'); } });
    sec.addEventListener('dragleave', function (e) { if (!sec.contains(e.relatedTarget)) sec.classList.remove('over'); });
    sec.addEventListener('drop', function (e) { e.preventDefault(); var c = S.drag; S.drag = null; marks(false); if (c && c.c !== col.key) go(c, col.key); });
    return sec;
  }

  function draw(focus) {
    var host = S.el.querySelector('.wk-host'), d = S.d, by = {}, at = host.querySelector('.wk-board'), left = at ? at.scrollLeft : 0;
    d.columns.forEach(function (c) { by[c.key] = []; });
    d.cards.forEach(function (c) { if (by[c.c] && passes(c)) by[c.c].push(c); });
    by.done && by.done.sort(function (a, b) { return a.done < b.done ? 1 : -1; });
    if (!S.here || !by[S.here]) S.here = by.signoff.length ? 'signoff' : 'todo';
    host.textContent = '';
    host.appendChild(el('div', { 'class': 'wk-tabs', role: 'group', 'aria-label': 'Column' }, d.columns.map(function (c) {
      return el('button', { type: 'button', 'class': 'wk-btn small', 'data-tab': c.key, 'aria-pressed': String(S.here === c.key), text: c.label + ' (' + by[c.key].length + ')', onclick: function () { S.here = c.key; draw('[data-tab=' + c.key + ']'); } });
    })));
    var board = el('div', { 'class': 'wk-board' }, d.columns.map(function (c) { return drawColumn(c, by[c.key]); }));
    host.appendChild(board); board.scrollLeft = left;
    var tabs = host.querySelector('.wk-tabs'), on = tabs.querySelector('[aria-pressed=true]');
    if (on && tabs.clientWidth) tabs.scrollLeft = on.offsetLeft - tabs.offsetLeft - (tabs.clientWidth - on.offsetWidth) / 2;
    if (focus) { var n = host.querySelector(focus); if (n) { n.focus(); if (n.scrollIntoView && n.dataset.tab) n.scrollIntoView({ inline: 'center', block: 'nearest' }); } }
  }

  /** Move with what the column needs to know. Waiting asks for who and until when; the assistant may be told something. */
  function go(c, to) {
    if (to === 'waiting' || (to === 'assistant' && c.c !== 'assistant')) return askThen(c, to);
    place(c, to, {});
  }
  function askThen(c, to) {
    var wait = to === 'waiting', words = el('textarea', { rows: 3, maxlength: 300 }), when = el('input', { type: 'date', min: addDays(1) }), msg = el('p', { 'class': 'wk-flag', role: 'alert' });
    var dl = dialog(wait ? 'Waiting on someone' : 'Give it to the assistant', [
      el('p', { text: c.t }),
      el('label', { 'class': 'f' }, [wait ? 'Who or what are you waiting for?' : 'Anything it should know? (you can leave this empty)', words]),
      wait ? el('label', { 'class': 'f' }, ['Bring it back on (you can leave this empty)', when]) : el('p', { 'class': 'wk-muted', style: 'margin-top:10px', text: 'It looks things up and writes a draft, then brings the card back for you to decide. It cannot send, pay or close anything.' }),
      msg, el('div', { 'class': 'wk-acts' }, [el('button', { type: 'button', 'class': 'wk-btn go', text: 'Move it', onclick: function () {
        var b = wait ? { reason: words.value.trim(), wake_on: when.value || undefined } : { note: words.value.trim() };
        if (wait && !b.reason && !b.wake_on) { msg.textContent = 'Say who or what, or pick a date.'; words.focus(); return; }
        dl.close(); place(c, to, b);
      } })])]);
    words.focus();
  }
  function place(c, to, extra) {
    var from = c.c, was = JSON.parse(JSON.stringify(c)), label = function (k) { var x = S.d.columns.find(function (y) { return y.key === k; }); return x ? x.label : k; };
    c.c = to; delete c.s; delete c.run; c.r = extra.reason || ''; c.wake = extra.wake_on; if (to === 'done') c.done = today();
    draw();
    return api('/' + c.id + '/place', 'POST', Object.assign({ column: to }, extra)).then(function () {
      say('Moved to ' + label(to) + '.', false, function () { var back = from === 'signoff' ? 'todo' : from; place(c, back, back === 'waiting' ? { reason: was.r || 'Moved back' } : {}); });
      soon();
    }, function (e) { Object.keys(c).forEach(function (k) { delete c[k]; }); Object.assign(c, was); draw(); say(why(e), true); });
  }
  function moveDlg(c) {
    var dl = dialog('Move this card', [el('p', { text: c.t }), el('div', { 'class': 'wk-acts col' }, S.d.columns.filter(function (x) { return x.key !== 'signoff' && x.key !== c.c && !(x.key === 'sort' && c.a && c.k); }).map(function (x) {
      return el('button', { type: 'button', 'class': 'wk-btn', text: x.label, onclick: function () { dl.close(); go(c, x.key); } });
    }))]);
  }
  function sortDlg(c) {
    var area = el('select', {}, [option('', 'Choose', c.a)].concat(S.d.areas.map(function (a) { return option(a, a, c.a); })));
    var kind = el('select', {}, [option('', 'Choose', c.k)].concat(Object.keys(KINDS).map(function (k) { return option(k, KINDS[k], c.k); }))), msg = el('p', { 'class': 'wk-flag', role: 'alert' });
    var dl = dialog('What is it?', [el('p', { text: c.t }), el('label', { 'class': 'f' }, ['Area', area]), el('label', { 'class': 'f' }, ['What is needed', kind]), msg, el('div', { 'class': 'wk-acts' }, [el('button', { type: 'button', 'class': 'wk-btn go', text: 'Save', onclick: function () {
      if (!area.value || !kind.value) { msg.textContent = 'Choose both.'; return; }
      api('/' + c.id + '/sort', 'POST', { area: area.value, action_kind: kind.value }).then(function () { dl.close(); say('Saved.'); load(); }, function (e) { msg.textContent = why(e); });
    } })])]);
    area.focus();
  }

  function filters() {
    var f = S.f, d = S.d, save = function () { try { localStorage.setItem(STORE, JSON.stringify({ area: f.area, who: f.who, when: f.when })); } catch (e) { /* no storage */ } S.shown = {}; draw(); clear.hidden = !filtering(); };
    var q = el('input', { type: 'search', value: f.q, placeholder: 'Words or a number', oninput: function () { clearTimeout(q.t); q.t = setTimeout(function () { f.q = q.value.trim(); save(); }, 150); } });
    var sel = function (k, opts) { return el('select', { onchange: function (e) { f[k] = e.target.value; save(); } }, opts); };
    if (f.who && f.who !== 'me' && f.who !== 'none' && !person(Number(f.who))) f.who = '';
    var clear = el('button', { type: 'button', 'class': 'wk-btn', text: 'Clear', hidden: !filtering(), onclick: function () { f.q = f.area = f.who = f.when = ''; save(); top(); draw(); } });
    return el('div', { 'class': 'wk-filters', id: 'wk-filters', role: 'search', 'aria-label': 'Filter the board' }, [
      el('label', {}, ['Search', q]),
      el('label', {}, ['Area', sel('area', [option('', 'All areas', f.area)].concat(d.areas.map(function (a) { return option(a, a, f.area); }), [option('none', 'No area yet', f.area)]))]),
      el('label', {}, ['Person', sel('who', [option('', 'Everyone', f.who), option('me', 'Mine', f.who)].concat(d.people.filter(function (p) { return p.id !== d.me; }).map(function (p) { return option(p.id, p.first_name, f.who); }), [option('none', 'Nobody yet', f.who)]))]),
      el('label', {}, ['Date', sel('when', [option('', 'Any date', f.when), option('late', 'Late', f.when), option('today', 'Today or late', f.when), option('week', 'Within a week', f.when), option('none', 'No date', f.when)])]),
      clear]);
  }
  function top() { var old = S.el.querySelector('.wk-filters'), on = old && old.classList.contains('on'), n = filters(); if (on) n.classList.add('on'); if (old) old.replaceWith(n); else S.el.insertBefore(n, S.el.querySelector('.wk-host')); }

  function frame() {
    S.el.textContent = ''; S.el.classList.add('wk');
    S.el.appendChild(el('div', { 'class': 'wk-head' }, [el('h1', { text: 'Task board' }), el('span', { 'class': 'wk-acts', style: 'margin:0' }, [
      el('button', { type: 'button', 'class': 'wk-btn small wk-fbtn', text: 'Filters', 'aria-expanded': 'false', 'aria-controls': 'wk-filters', onclick: function (e) { var on = S.el.querySelector('.wk-filters').classList.toggle('on'); e.currentTarget.setAttribute('aria-expanded', String(on)); } }),
      el('button', { type: 'button', 'class': 'wk-btn small', text: 'New card', onclick: function () { if (window.WrenTaskDetail) window.WrenTaskDetail.create({ onSaved: load }); } }),
      el('a', { 'class': 'wk-btn small', href: '/managers-guide.html#t-tasks', text: 'Guide' }),
      S.d.can_settings ? el('button', { type: 'button', 'class': 'wk-btn small', text: 'Switches', onclick: switches }) : null])]));
    S.el.appendChild(el('div', { 'class': 'wk-status', role: 'status', 'aria-live': 'polite' }));
    S.el.appendChild(el('div', { 'class': 'wk-otherhost' }));
    S.el.appendChild(el('div', { 'class': 'wk-host' }));
    top();
  }
  function off() {
    S.el.textContent = ''; S.el.classList.add('wk');
    S.el.appendChild(el('h1', { text: 'Task board' }));
    S.el.appendChild(el('p', { text: 'This board is switched off. Tasks are where they have always been.' }));
    S.el.appendChild(el('div', { 'class': 'wk-acts' }, [el('a', { 'class': 'wk-btn go', href: '/roost/tasks.html', text: 'Go to Tasks' }), S.d && S.d.can_settings ? el('button', { type: 'button', 'class': 'wk-btn', text: 'Switches', onclick: switches }) : null]));
  }
  function load() {
    if (S.busy) return S.busy;
    return (S.busy = api('/board').then(function (d) {
      var first = !S.d || !S.d.enabled || !S.el.querySelector('.wk-host'); S.d = d; S.busy = false;
      if (!d.enabled) return off();
      if (first) { frame(); other(); }
      draw();
    }, function (e) { S.busy = false; if (!S.d) { S.el.textContent = ''; S.el.appendChild(el('p', { role: 'alert', text: why(e) })); } else say(why(e), true); }));
  }
  function soon() { clearTimeout(soon.t); soon.t = setTimeout(load, 1500); }
  function other() {   // the other things waiting for this person's yes (mail, pay, invoices) stay on their own page; here is the way there
    api('/board/other').then(function (r) {
      var h = S.el.querySelector('.wk-otherhost'); if (!h || !r.items.length) return;
      h.textContent = ''; h.appendChild(el('p', { 'class': 'wk-other' }, [(r.items.length === 1 ? 'One other thing needs' : r.items.length + ' other things need') + ' a decision from you (post, pay, invoices). ', el('a', { href: '/needs-you.html', text: 'Open Needs you' })]));
    }, function () { /* that list is off or not for this person */ });
  }

  function switches() {
    api('/settings').then(function (s) {
      var msg = el('p', { 'class': 'wk-flag', role: 'status' });
      var tick = function (k, label, hint) { return el('label', { 'class': 'wk-check' }, [el('input', { type: 'checkbox', checked: s[k], 'data-k': k }), el('span', {}, [el('b', { text: label }), el('br'), el('span', { 'class': 'wk-muted', text: hint })])]); };
      var num = function (k, label) { return el('label', { 'class': 'f' }, [label, el('input', { type: 'number', min: 0, value: s[k], 'data-n': k })]); };
      var m = s.marks || {}, total = (m.useful || 0) + (m.partly || 0) + (m.wrong || 0);
      var dl = dialog('Switches', [
        tick('board', 'Use this board', 'Off: Tasks looks as it did before. No card is lost either way.'),
        tick('assistant', 'Let the assistant work cards', 'It sorts, looks things up and drafts. It cannot send, pay, publish or close anything.'),
        tick('picks', 'Let it pick cards itself', 'Off: it only works cards somebody gives it.'),
        tick('web', 'Let it search public websites', 'It quotes only government, NHS, school and national early years sites. The search words go to a search engine. It does not search if there is a name in them.'),
        num('daily_max', 'Most cards in one day'), num('quiet_minutes', 'Minutes to wait after somebody uses Ask Wren or James'),
        el('p', { 'class': 'wk-muted', style: 'margin-top:12px', text: 'Prepared today: ' + s.done_today + '. Marked in the last 30 days: ' + (total ? (m.useful || 0) + ' useful, ' + (m.partly || 0) + ' partly, ' + (m.wrong || 0) + ' wrong.' : 'none yet.') }),
        msg, el('div', { 'class': 'wk-acts' }, [el('button', { type: 'button', 'class': 'wk-btn go', text: 'Save', onclick: function () {
          var b = {};
          dl.el.querySelectorAll('[data-k]').forEach(function (i) { b[i.dataset.k] = i.checked; }); dl.el.querySelectorAll('[data-n]').forEach(function (i) { b[i.dataset.n] = Number(i.value); });
          api('/settings', 'PUT', b).then(function () { dl.close(); S.d = null; load(); }, function (e) { msg.textContent = why(e); });
        } })])]);
    }, function (e) { say(why(e), true); });
  }

  // ── one card ───────────────────────────────────────────────────────────────────────────────────────────────
  function open(id) {
    var host = el('div'), h = null;
    var dl = dialog('Card', host, { wide: true, extra: el('a', { 'class': 'wk-btn small', href: '/task-card.html?id=' + id, text: 'Open as a page' }), before: function () { if (h) h.leave(); }, after: function () { load(); } });
    h = card(host, id, { done: function (text) { dl.close(); say(text); } });
    return dl;
  }

  function card(host, id, o) {
    o = o || {}; var D = null, dirty = {}, dead = false;
    host.classList.add('wk-one');
    var status = el('p', { 'class': 'wk-status', role: 'status', 'aria-live': 'polite' }), body = el('div', {}, el('p', { text: 'Reading the card…' }));
    host.textContent = ''; host.appendChild(status); host.appendChild(body);
    function tell(t, bad) { status.className = 'wk-status' + (bad ? ' bad' : ''); status.textContent = t || ''; if (t && status.scrollIntoView) status.scrollIntoView({ block: 'nearest' }); }
    function get(focus) { return api('/' + id + '/card').then(function (d) { if (dead) return; D = d; paint(); if (focus !== false) { var t = body.querySelector('.ti'); if (t) t.focus(); } }, function (e) { body.textContent = ''; tell(why(e), true); }); }
    function run(p, after) { body.querySelectorAll('button').forEach(function (b) { b.disabled = true; }); return p.then(after, function (e) { return get(false).then(function () { tell(why(e), true); }); }); }

    function saveDrafts() {   // his own words are saved as a new version before anything uses them
      return Object.keys(dirty).reduce(function (p, n) { return p.then(function () { var x = dirty[n]; delete dirty[n]; return api('/' + id + '/draft', 'PUT', { version: D.brief.version, n: Number(n), title: x.title, body: x.body }).then(function (r) { D.brief.version = r.version; }); }); }, Promise.resolve());
    }
    function tap(w, source, ref) {
      var group = w.group, n = w.n, edited = Object.keys(dirty).length > 0;
      return run(saveDrafts().then(function () { return edited ? api('/' + id + '/card') : null; }).then(function (d) {
        var way = d ? d.ways.find(function (x) { return x.group === group && x.n === n; }) : w;
        if (!way) throw { message: 'Your words are saved, but this card has changed. Look again, then choose.' };
        return api('/' + id + '/signoff', 'POST', { source: source || 'task', ref_id: ref, way: way.id, seen: way.seen });
      }), function (r) {
        if (o.done && !r.stage && (r.outcome === 'done' || r.outcome === 'review')) return o.done(r.message);
        return get().then(function () { tell(r.message, r.outcome === 'not_done'); });
      });
    }
    function lines(list) {
      return el('ul', {}, list.map(function (x) {
        var u = safe(x.url), src = [x.source, x.date ? nice(x.date) : null].filter(Boolean).join(', ');
        return el('li', {}, [x.text, el('span', { 'class': 'wk-src' }, ['Source: ', u ? el('a', { href: u, target: /^http/.test(u) ? '_blank' : null, rel: 'noopener', text: src }) : src]), flag(x), x.quote ? el('details', { 'class': 'wk-quote' }, [el('summary', { text: 'Read the words themselves' }), el('p', { text: x.quote })]) : null]);
      }));
    }
    function flag(x) { return x.check && x.check.length ? el('span', { 'class': 'wk-flag', text: 'Check before you use this: ' + x.check.join(', ') + (x.check.length > 1 ? ' are' : ' is') + ' not in anything the assistant read.' }) : null; }
    function claimed(x) { return x.claims && x.claims.length ? el('span', { 'class': 'wk-flag', text: 'The draft says something was ' + x.claims.join(' and ') + '. Nothing on the card says so. Make sure it is true.' }) : null; }
    function button(w, source, ref, main) { return w.link ? el('a', { 'class': 'wk-btn', href: safe(w.link), text: w.title }) : el('button', { type: 'button', 'class': 'wk-btn' + (main ? ' go' : ''), text: w.title, onclick: function () { tap(w, source, ref); } }); }

    function paint() {
      var c = D.card, b = D.brief, col = (D.columns.find(function (x) { return x.key === c.column; }) || {}).label || '', out = [];
      out.push(el('div', { 'class': 'wk-pills' }, [el('span', { 'class': 'wk-pill' + (c.column === 'signoff' ? ' ready' : ''), text: c.running ? 'Being prepared now' : col }), c.area ? el('span', { 'class': 'wk-pill', text: c.area }) : null,
        c.due && c.status !== 'done' ? el('span', { 'class': 'wk-pill' + (c.due < today() ? ' late' : ''), text: (c.due < today() ? 'Late, was ' : c.hard ? 'Fixed date ' : 'By ') + nice(c.due) }) : null, el('span', { 'class': 'wk-pill', text: 'Card ' + c.id })]));
      out.push(el('h2', { 'class': 'ti', tabindex: '-1', text: c.title }));
      out.push(el('p', { 'class': 'wk-muted', text: [(c.people || []).length ? 'For ' + c.people.map(function (p) { return p.first_name; }).join(' and ') : 'For nobody yet', 'made ' + nice(c.made_on), c.board_kind ? ASSIST[c.board_kind] : null].filter(Boolean).join(' · ') }));
      if (c.detail && !b) out.push(el('p', { style: 'white-space:pre-wrap', text: c.detail }));
      if (D.off_limits) out.push(el('p', { 'class': 'wk-box', text: D.off_limits }));
      if (D.brief_hidden) out.push(el('p', { 'class': 'wk-box', text: 'Something has been prepared, but it was made from the owner\'s own post or notes, so only they can read it.' }));
      if (c.column === 'waiting') {
        var ask = c.block_kind === 'needs_input' && D.assistant, ans = el('textarea', { rows: 3, 'aria-label': 'Your answer', style: 'min-height:90px' });
        out.push(el('div', { 'class': 'wk-box wk-ask' }, [el('b', { 'class': 'h', text: ask ? 'The assistant needs to know' : 'Waiting' + (c.wake ? ' until ' + nice(c.wake) : '') }), c.reason ? el('p', { text: c.reason }) : null, ask ? ans : null,
          ask ? el('div', { 'class': 'wk-acts' }, [el('button', { type: 'button', 'class': 'wk-btn go', text: 'Answer', onclick: function () { if (!ans.value.trim()) { ans.focus(); return; } run(api('/' + id + '/place', 'POST', { column: 'assistant', note: ans.value.trim() }), function () { get().then(function () { tell('Thank you. The assistant will carry on and bring it back.'); }); }); } })]) : null]));
      } else if (c.board_kind === 'person_only' && c.reason) out.push(el('p', { 'class': 'wk-box', text: 'For a person: ' + c.reason }));

      if (b) {
        if (b.private) out.push(el('p', { 'class': 'wk-muted', text: 'Only you can read this brief. It was made from your own post or notes.' }));
        out.push(el('h3', { text: 'What this is' })); out.push(el('p', { text: b.what_this_is }));
        if (c.detail) out.push(el('details', {}, [el('summary', { text: 'The card as it was written' }), el('p', { style: 'white-space:pre-wrap', text: c.detail })]));
        if (b.background.length) { out.push(el('h3', { text: 'What happened before' })); out.push(lines(b.background)); }
        if (b.rules.length) { out.push(el('h3', { text: 'The rule that applies' })); out.push(lines(b.rules)); }
        if (b.missing.length) { out.push(el('h3', { text: 'What we do not know' })); out.push(el('ul', {}, b.missing.map(function (x) { return el('li', { text: x }); }))); }
      }
      if (D.action && D.action.ways) {
        out.push(el('h3', { text: D.action.title || 'Your yes' }));
        if ((D.action.facts || []).length) out.push(el('ul', {}, D.action.facts.map(function (f) { return el('li', {}, [f.text, el('span', { 'class': 'wk-src', text: 'Source: ' + f.source })]); })));
        D.action.ways.forEach(function (w) { out.push(el('div', { 'class': 'wk-box' }, [w.does ? el('p', { text: w.does }) : null, w.text ? el('pre', { text: w.text }) : null, w.tradeoff ? el('p', { 'class': 'wk-muted', text: w.tradeoff }) : null, el('div', { 'class': 'wk-acts' }, button(w, D.action.source, D.action.ref_id))])); });
      } else if (D.action && safe(D.action.link)) out.push(el('div', { 'class': 'wk-acts' }, el('a', { 'class': 'wk-btn go', href: D.action.link, text: D.action.label || 'Open it' })));

      if (b && b.options.length) {
        out.push(el('h3', { text: D.ways.length ? 'Your choice' : 'The choices' }));
        b.options.forEach(function (x, i) {
          var rows = [el('dt', { text: 'What it means' }), el('dd', { text: x.means || 'Not said' })];
          WEIGH.forEach(function (k) { var w = (x.weighs || []).find(function (y) { return y.step === k[0]; }); if (w) { rows.push(el('dt', { text: k[1] })); rows.push(el('dd', { text: w.text })); } });
          var mine = D.ways.filter(function (w) { return w.n === i && (w.group === 'option' || w.group === 'next'); });
          out.push(el('div', { 'class': 'wk-box' }, [el('b', { 'class': 'h', text: x.title }), el('dl', {}, rows), flag(x),
            mine.length ? el('div', { 'class': 'wk-acts' }, mine.map(function (w) { return el('button', { type: 'button', 'class': 'wk-btn', title: w.does, 'aria-label': (w.group === 'next' ? 'Choose this, then prepare the next step: ' : 'Choose this and close the card: ') + x.title, text: w.group === 'next' ? 'Choose, then prepare the next step' : 'Choose this and close', onclick: function () { tap(w); } }); })) : null]));
        });
      }
      if (b && b.drafts.length) b.drafts.forEach(function (x, i) {
        var w = D.ways.find(function (y) { return y.group === 'draft' && y.n === i; }), ta = el('textarea', { 'aria-label': 'The words of the draft', value: x.body, readonly: !w, oninput: function () { dirty[i] = { title: x.title, body: ta.value }; note.textContent = 'Your changes are saved when you say yes, or when you close this.'; } }), note = el('p', { 'class': 'wk-muted' });
        out.push(el('h3', { text: b.drafts.length > 1 ? 'Draft ' + (i + 1) : 'The draft' }));
        out.push(el('div', { 'class': 'wk-box' }, [el('b', { 'class': 'h', text: x.title }), el('p', { 'class': 'wk-muted', text: x.audience === 'internal' ? 'For our own use' : 'For ' + (D.audiences[x.audience] || x.audience) }), flag(x), claimed(x), /\[[^\]]{2,40}\]/.test(x.body) ? el('span', { 'class': 'wk-flag', text: 'There are gaps in square brackets for you to fill in.' }) : null, ta, note,
          w ? el('p', { 'class': 'wk-muted', text: w.does }) : null, w ? el('div', { 'class': 'wk-acts' }, button(w, null, null, true)) : null]));
      });
      if (D.ways.length) {
        var close = D.ways.find(function (w) { return w.group === 'close'; }), wrong = el('textarea', { rows: 2, 'aria-label': 'What is not right', placeholder: 'What is not right?', style: 'min-height:70px' });
        out.push(el('h3', { text: 'Or' }));
        out.push(el('div', { 'class': 'wk-box' }, [wrong, el('div', { 'class': 'wk-acts' }, [el('button', { type: 'button', 'class': 'wk-btn', text: D.assistant && !D.off_limits ? 'Not right, send it back' : 'Not right, move it to To do', onclick: function () { if (wrong.value.trim().length < 3) { wrong.focus(); tell('Say what is not right first.', true); return; } dirty = {}; run(api('/' + id + '/send-back', 'POST', { note: wrong.value.trim() }), function (r) { var t = r.column === 'assistant' ? 'Sent back to the assistant with your note.' : 'Moved to To do with your note.'; if (o.done) o.done(t); else get().then(function () { tell(t); }); }); } }),
          close ? el('button', { type: 'button', 'class': 'wk-btn', text: close.title, onclick: function () { tap(close); } }) : null])]));
      }
      if (b) out.push(el('div', { 'class': 'wk-acts', role: 'group', 'aria-label': 'Was this brief useful?' }, [el('span', { style: 'align-self:center', text: 'Was this brief useful?' })].concat([['useful', 'Useful'], ['partly', 'Partly'], ['wrong', 'Wrong']].map(function (m) {
        return el('button', { type: 'button', 'class': 'wk-btn small', 'aria-pressed': String(b.mark === m[0]), text: m[1], onclick: function (e) { var t = e.currentTarget; api('/' + id + '/mark', 'POST', { mark: m[0] }).then(function () { b.mark = m[0]; t.parentNode.querySelectorAll('button').forEach(function (n) { n.setAttribute('aria-pressed', String(n === t)); }); tell('Thank you.'); }, function (x) { tell(why(x), true); }); } });
      }))));

      out.push(el('h3', { text: 'Move it' }));
      out.push(el('div', { 'class': 'wk-acts' }, D.columns.filter(function (x) { return x.key !== 'signoff' && x.key !== c.column && !(x.key === 'sort' && c.area && c.action_kind) && !(x.key === 'assistant' && D.off_limits); }).map(function (x) {
        return el('button', { type: 'button', 'class': 'wk-btn small', text: x.label, onclick: function () { mv(x.key); } });
      }).concat([el('button', { type: 'button', 'class': 'wk-btn small', text: 'Dates, people, files and steps', onclick: function () { if (window.WrenTaskDetail) window.WrenTaskDetail.open(id, { onChange: function () { get(false); } }); else location.href = '/roost/tasks.html?task=' + id; } })])));
      if (D.subs.length) { out.push(el('h3', { text: 'Steps' })); out.push(el('ul', {}, D.subs.map(function (s) { return el('li', {}, [el('a', { href: '/task-card.html?id=' + s.id, text: s.title }), s.status === 'done' ? ' (done)' : '']); }))); }
      if (c.parent) out.push(el('p', {}, el('a', { href: '/task-card.html?id=' + c.parent, text: 'Part of card ' + c.parent })));
      if (D.notes.length) out.push(el('details', {}, [el('summary', { text: 'Notes (' + D.notes.length + ')' })].concat(D.notes.map(function (n) { return el('div', { 'class': 'wk-note' }, [el('span', { 'class': 'wk-src', text: n.by + ', ' + nice(n.at) }), n.body]); }))));
      body.textContent = ''; out.forEach(function (n) { if (n) body.appendChild(n); });
    }
    function mv(to) {
      var send = function (x) { run(api('/' + id + '/place', 'POST', Object.assign({ column: to }, x)), function () { get().then(function () { tell('Moved.'); }); }); };
      if (to !== 'waiting') return send({});
      var words = el('textarea', { rows: 3, maxlength: 300 }), when = el('input', { type: 'date', min: addDays(1) });
      var dl = dialog('Waiting on someone', [el('label', { 'class': 'f' }, ['Who or what are you waiting for?', words]), el('label', { 'class': 'f' }, ['Bring it back on (you can leave this empty)', when]), el('div', { 'class': 'wk-acts' }, el('button', { type: 'button', 'class': 'wk-btn go', text: 'Move it', onclick: function () { if (!words.value.trim() && !when.value) { words.focus(); return; } dl.close(); send({ reason: words.value.trim(), wake_on: when.value || undefined }); } }))]);
      words.focus();
    }
    get();
    return { leave: function () { dead = true; if (Object.keys(dirty).length && D && D.brief) saveDrafts().then(function () { say('Your changes to the draft are saved.'); }, function (e) { say(why(e), true); }); } };
  }

  function mount(node) {
    S.el = node; S.d = null; load();
    if (!mount.t) {   // the assistant moves cards while you look: a quiet refresh, never under an open card or in a hidden tab
      mount.t = setInterval(function () { if (S.el && document.contains(S.el) && !document.hidden && !document.querySelector('dialog[open]') && !S.drag && S.d && S.d.enabled && !S.el.contains(document.activeElement)) load(); }, 45000);
    }
  }
  window.WrenKanban = { mount: mount, reload: load, card: card, open: open };
})();
