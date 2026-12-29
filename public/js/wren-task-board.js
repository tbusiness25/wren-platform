/* wren-task-board.js — b658. The shared task board on Roost → Tasks → Board, for the people in
 * settings.task_board_staff_ids, and the "Help me do this" panel on every card.
 *
 * A VIEW over ladn.tasks: every button here is one call to /api/task-board (src/routes/task-board.js), which writes
 * tasks.status / tasks.stuck_kind / task_assignees + a task_history row + a task_comments line. Nothing is kept here.
 *
 *   WrenTaskBoard.probe()            → Promise<{on_board, members, columns}>   (quiet: never rejects)
 *   WrenTaskBoard.mount(el, opts)    draw the board into el; opts.onOpen(id) opens the task detail
 *   WrenTaskBoard.reload()
 */
(function () {
  'use strict';
  var BAND_LABEL = { overdue: 'Overdue', today: 'Today', this_week: 'This week', next_week: 'Next week', this_month: 'This month', later: 'Later', none: 'No date' };
  var BAND_TOKEN = { overdue: '--c-danger', today: '--c-orange', this_week: '--c-warn', next_week: '--c-info', this_month: '--c-blue', later: '--c-ok', none: '--c-muted' };
  var COL_TOKEN = { todo: '--c-muted', doing: '--c-blue', stuck_too_hard: '--c-danger', stuck_dont_understand: '--c-warn', done: '--c-ok' };
  var PAGE = 30;
  var S = { el: null, opts: {}, data: null, filter: 'mine', shown: {}, staff: null, info: null };
  try { var f0 = localStorage.getItem('wren-task-board-filter'); if (f0) S.filter = f0; } catch (e) { /* no storage */ }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function api(path, opts) { return window.Wren.api('/api/task-board' + path, opts); }
  function toast(msg, kind) { if (window.Wren && window.Wren.toast) window.Wren.toast(msg, kind); }
  function errMsg(e) { return (e && (e.message || e.error)) || 'unknown error'; }
  function fmtDate(ymd) {
    if (!ymd) return '';
    var p = String(ymd).slice(0, 10).split('-').map(Number);
    try { return new Date(p[0], p[1] - 1, p[2]).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); } catch (e) { return String(ymd).slice(0, 10); }
  }
  function colLabel(key) { var c = (S.data.columns || []).filter(function (x) { return x.key === key; })[0]; return c ? c.label : key; }
  function isOpen(c) { return c.column !== 'done'; }
  function hasPerson(c, id) { return (c.assignees || []).some(function (a) { return a.id === id; }); }

  // ── filters ────────────────────────────────────────────────────────────────────────────────
  function filterList() {
    var d = S.data, out = [{ key: 'mine', label: 'Mine' }];
    (d.members || []).forEach(function (m) { out.push({ key: 'p' + m.id, label: m.first_name }); });
    return out.concat([{ key: 'unassigned', label: 'Unassigned' }, { key: 'stuck', label: 'Stuck' }, { key: 'overdue', label: 'Overdue' },
      { key: 'inbox', label: 'Inbox' }, { key: 'all', label: 'Everything' }]);
  }
  function matches(c, key) {
    if (key === 'all') return true;
    if (key === 'mine') return hasPerson(c, S.data.me);
    if (key.charAt(0) === 'p') return hasPerson(c, Number(key.slice(1)));
    if (key === 'unassigned') return !(c.assignees || []).length;
    if (key === 'stuck') return c.column === 'stuck_too_hard' || c.column === 'stuck_dont_understand';
    if (key === 'overdue') return isOpen(c) && c.due_band === 'overdue';
    if (key === 'inbox') return !!c.inbox;
    return true;
  }
  function visible() { return S.data.cards.filter(function (c) { return matches(c, S.filter); }); }

  // ── card ───────────────────────────────────────────────────────────────────────────────────
  function cardHtml(c) {
    var band = c.due_band || 'none', done = c.column === 'done';
    var avs = (c.assignees || []).length
      ? c.assignees.slice(0, 3).map(function (a) { return '<span class="tb-av" title="' + esc(a.first_name) + '">' + esc(a.initials) + '</span>'; }).join('')
      : '<span class="tb-av none" title="Nobody has this yet">–</span>';
    var meta = '';
    if (!done) meta += '<span class="tb-pill" style="color:var(' + BAND_TOKEN[band] + ')">' + esc(BAND_LABEL[band] + (c.due_date ? ' · ' + fmtDate(c.due_date) : '')) + '</span>';
    if (c.hard_deadline) meta += '<span class="tb-pill real">Real deadline ' + esc(fmtDate(c.hard_deadline)) + '</span>';
    if (c.inbox) meta += '<span class="tb-pill inbox">Inbox' + (c.inbox.from || c.inbox.for ? ': ' + esc(c.inbox.from || '?') + ' → ' + esc(c.inbox.for || '?') : '') + '</span>';
    if (c.area) meta += '<span class="tb-pill">' + esc(c.area) + '</span>';
    if (c.priority && c.priority !== 'medium') meta += '<span class="tb-pill">' + esc(c.priority) + '</span>';
    (c.tags || []).slice(0, 4).forEach(function (l) { meta += '<span class="tb-pill">' + esc(l) + '</span>'; });
    if (c.guide && c.guide.total) meta += '<span class="tb-pill steps">Steps ' + c.guide.done + '/' + c.guide.total + '</span>';
    if (c.comment_count) meta += '<span class="tb-pill">💬 ' + c.comment_count + '</span>';
    var mine = hasPerson(c, S.data.me);
    var actions = '';
    if (!done && !mine) actions += '<button type="button" class="tb-btn" data-tb="take">Take it</button>';
    if (!done) actions += '<button type="button" class="tb-btn" data-tb="give">Give to…</button>';
    actions += '<button type="button" class="tb-btn" data-tb="move">Move ▾</button>';
    if (!done) actions += '<button type="button" class="tb-btn help" data-tb="help">Help me do this</button>';
    return '<div class="tb-card" draggable="true" data-id="' + c.id + '" style="--band:var(' + BAND_TOKEN[done ? 'none' : band] + ')">'
      + '<div class="tb-card-top"><div class="tb-avs">' + avs + '</div><div class="tb-title" data-tb="open" role="button" tabindex="0">' + esc(c.title) + '</div></div>'
      + '<div class="tb-meta">' + meta + '</div>'
      + '<div class="tb-actions">' + actions + '</div></div>';
  }

  function render() {
    if (!S.el || !S.data) return;
    var d = S.data, vis = visible();
    var counts = {};
    filterList().forEach(function (f) { counts[f.key] = d.cards.filter(function (c) { return isOpen(c) && matches(c, f.key); }).length; });
    var html = '<div class="tb-filters" id="tb-filters">' + filterList().map(function (f) {
      return '<button type="button" class="tb-chip' + (S.filter === f.key ? ' on' : '') + '" data-tbf="' + f.key + '">' + esc(f.label) + ' <b>' + counts[f.key] + '</b></button>';
    }).join('') + '</div>';
    var byCol = {}; d.columns.forEach(function (c) { byCol[c.key] = []; });
    vis.forEach(function (c) { if (byCol[c.column]) byCol[c.column].push(c); });
    html += '<div class="tb-jump">' + d.columns.map(function (c) {
      return '<button type="button" data-tbjump="' + c.key + '" style="--tbc:var(' + COL_TOKEN[c.key] + ')">' + esc(c.label) + ' ' + byCol[c.key].length + '</button>';
    }).join('') + '</div>';
    html += '<div class="tb-board" id="tb-board">' + d.columns.map(function (col) {
      var items = byCol[col.key], n = S.shown[col.key] || PAGE;
      return '<div class="tb-col" data-tbcol="' + col.key + '" style="--tbc:var(' + COL_TOKEN[col.key] + ')">'
        + '<div class="tb-col-head"><span>' + esc(col.label) + '</span><span class="n">' + items.length + '</span></div>'
        + (items.length ? items.slice(0, n).map(cardHtml).join('')
          : '<div class="tb-col-empty">' + (col.key === 'done' ? 'Nothing finished in the last ' + d.done_days + ' days.' : 'Nothing here.') + '</div>')
        + (items.length > n ? '<button type="button" class="tb-more" data-tbmore="' + col.key + '">Show ' + Math.min(PAGE, items.length - n) + ' more (' + (items.length - n) + ' left)</button>' : '')
        + '</div>';
    }).join('') + '</div>';
    S.el.innerHTML = html;
  }

  function findCard(id) { return S.data.cards.filter(function (c) { return c.id === id; })[0]; }
  function putCard(card) {
    if (!card) return reload();
    var i = -1; S.data.cards.forEach(function (c, k) { if (c.id === card.id) i = k; });
    if (i === -1) S.data.cards.unshift(card); else S.data.cards[i] = card;
    render();
  }

  // ── actions ────────────────────────────────────────────────────────────────────────────────
  function move(id, column, note, tellOwner) {
    return api('/' + id + '/move', { method: 'POST', body: { column: column, note: note || '', tell_owner: !!tellOwner } }).then(function (r) {
      putCard(r.card);
      toast('Moved to ' + colLabel(column) + (r.notified ? ' — they have been told (bell)' : ''), 'success');
      return r;
    }).catch(function (e) { toast('Could not move it: ' + errMsg(e), 'error'); throw e; });
  }
  function assign(id, staffId, who) {
    return api('/' + id + '/assign', { method: 'POST', body: { staff_id: staffId } }).then(function (r) {
      putCard(r.card);
      toast(staffId == null ? 'Unassigned' : (staffId === S.data.me ? 'It is yours' : 'Given to ' + (who || 'them')), 'success');
    }).catch(function (e) { toast('Could not save: ' + errMsg(e), 'error'); });
  }

  function popup(inner) {
    var bg = document.createElement('div'); bg.className = 'tb-popup-bg'; bg.setAttribute('role', 'dialog'); bg.setAttribute('aria-modal', 'true');
    bg.innerHTML = '<div class="tb-popup">' + inner + '<button type="button" class="tb-close" data-tbx="close">Cancel</button></div>';
    function close() { if (bg.parentNode) bg.parentNode.removeChild(bg); document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    bg.addEventListener('click', function (e) { if (e.target === bg || e.target.closest('[data-tbx=close]')) close(); });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(bg);
    return { el: bg.querySelector('.tb-popup'), close: close };
  }

  function openMove(id) {
    var c = findCard(id); if (!c) return;
    var p = popup('<h3>Move this card to…</h3><div class="tb-choices">' + S.data.columns.map(function (col) {
      return '<button type="button" data-col="' + col.key + '" class="' + (c.column === col.key ? 'on' : '') + '" style="--tbc:var(' + COL_TOKEN[col.key] + ')">' + esc(col.label) + (c.column === col.key ? ' (it is here)' : '') + '</button>';
    }).join('') + '</div><label for="tb-move-note">A note for the others (optional). For Stuck: what is the problem?</label><textarea id="tb-move-note" rows="2"></textarea>');
    p.el.addEventListener('click', function (e) {
      var b = e.target.closest('[data-col]'); if (!b) return;
      var note = p.el.querySelector('#tb-move-note').value.trim();
      if (b.dataset.col === c.column && !note) return p.close();
      move(id, b.dataset.col, note).then(p.close, function () {});
    });
  }

  function loadStaff() {
    if (S.staff) return Promise.resolve(S.staff);
    return window.Wren.api('/api/tasks/assignable-staff').then(function (r) { S.staff = (r && r.staff) || []; return S.staff; }).catch(function () { return []; });
  }
  function openGive(id) {
    var c = findCard(id); if (!c) return;
    var p = popup('<h3>Give this to…</h3><div class="tb-choices two">' + S.data.members.map(function (m) {
      return '<button type="button" data-give="' + m.id + '" data-name="' + esc(m.first_name) + '" class="' + (hasPerson(c, m.id) ? 'on' : '') + '">' + esc(m.first_name) + (m.id === S.data.me ? ' (me)' : '') + '</button>';
    }).join('') + '</div><label for="tb-give-any">Or anyone else on the staff</label><select id="tb-give-any"><option value="">Loading…</option></select>'
      + '<div class="tb-choices" style="margin-top:10px"><button type="button" data-give="none">Nobody (unassigned)</button></div>');
    loadStaff().then(function (list) {
      var sel = p.el.querySelector('#tb-give-any'); if (!sel) return;
      sel.innerHTML = '<option value="">Choose a person…</option>' + list.map(function (s) {
        return '<option value="' + s.id + '">' + esc((s.first_name || '') + ' ' + (s.last_name || '')) + '</option>';
      }).join('');
    });
    p.el.addEventListener('click', function (e) {
      var b = e.target.closest('[data-give]'); if (!b) return;
      p.close();
      if (b.dataset.give === 'none') assign(id, null); else assign(id, Number(b.dataset.give), b.dataset.name);
    });
    p.el.querySelector('#tb-give-any').addEventListener('change', function (e) {
      if (!e.target.value) return;
      var name = e.target.options[e.target.selectedIndex].textContent.split(' ')[0];
      p.close(); assign(id, Number(e.target.value), name);
    });
  }

  // ── Help me do this ────────────────────────────────────────────────────────────────────────
  function openHelp(id) {
    var c = findCard(id); if (!c) return;
    var bg = document.createElement('div'); bg.className = 'tb-help-bg'; bg.setAttribute('role', 'dialog'); bg.setAttribute('aria-modal', 'true'); bg.setAttribute('aria-label', 'Help me do this');
    bg.innerHTML = '<div class="tb-help" id="tb-help">'
      + '<div class="tb-help-head"><h3>Help me do this</h3><button type="button" class="tb-btn" data-tbh="close" aria-label="Close">Close</button></div>'
      + '<div class="tb-help-task">' + esc(c.title) + '</div><div id="tb-help-body"></div>'
      + '<div class="tb-help-note">The helper only writes steps, from the Wren manual, on the nursery\'s own AI. It cannot do the task or send anything. '
      + 'To have something drafted for you to confirm, use the <a href="/assistant.html" target="_blank" rel="noopener">Wren Assistant</a>.</div></div>';
    var body = bg.querySelector('#tb-help-body'), guide = null, answer = null, offer = null, busy = false;
    function close() { if (bg.parentNode) bg.parentNode.removeChild(bg); document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    document.body.appendChild(bg);

    function wait(msg) { body.innerHTML = '<div class="tb-help-wait"><div class="spinner"></div><span>' + esc(msg) + '</span></div>'; }
    function fail(e) {
      body.innerHTML = '<div class="tb-err">' + esc(errMsg(e)) + '</div><div class="tb-help-row"><button type="button" class="tb-btn primary" data-tbh="write">Try again</button></div>' + stuckRow();
    }
    function stuckRow() {
      return '<div class="tb-help-row"><button type="button" class="tb-btn warn" data-tbh="offer" data-col="stuck_too_hard">This is too hard</button>'
        + '<button type="button" class="tb-btn warn" data-tbh="offer" data-col="stuck_dont_understand">I don\'t understand it</button></div>';
    }
    function offerHtml() {
      if (!offer) return '';
      var lab = offer === 'stuck_too_hard' ? 'Stuck: too hard' : "Stuck: don't understand";
      return '<div class="tb-offer" id="tb-offer">That is fine. Say what the problem is, and it goes back to the owner.'
        + '<label for="tb-offer-note">What is the problem? (optional)</label><textarea id="tb-offer-note" rows="2"></textarea>'
        + '<div class="tb-help-row"><button type="button" class="tb-btn warn" data-tbh="stuck" data-col="' + offer + '">Move to ' + esc(lab) + ' and tell the owner</button>'
        + '<button type="button" class="tb-btn" data-tbh="nooffer">No, carry on</button></div></div>';
    }
    function draw() {
      if (!guide) {
        body.innerHTML = '<div class="tb-help-sum">No steps have been written for this task yet.</div>'
          + '<div class="tb-help-row"><button type="button" class="tb-btn primary" data-tbh="write">Write the steps</button></div>' + stuckRow() + offerHtml();
        return;
      }
      var steps = guide.steps || [];
      var lastPage = null;
      var html = (guide.summary ? '<div class="tb-help-sum">' + esc(guide.summary) + '</div>' : '') + '<ol class="tb-steps">' + steps.map(function (s) {
        var sub = '';
        // name the page when it changes, not on every step of the same page
        if (s.page && s.page !== lastPage) sub += '<span class="tb-page">' + esc(s.page) + '</span>';
        if (s.page) lastPage = s.page;
        if (s.needs_toby) sub += '<span class="tb-needs">Needs the owner</span>';
        if (s.done_at) sub += '<span>✓ ' + esc(s.done_by_name || '') + ', ' + esc(new Date(s.done_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })) + '</span>';
        return '<li class="tb-step' + (s.done_at ? ' done' : '') + '"><button type="button" class="tb-tick" data-tbh="tick" data-n="' + s.n + '" aria-pressed="' + (s.done_at ? 'true' : 'false') + '" aria-label="Step ' + s.n + ' done">' + (s.done_at ? '✓' : '') + '</button>'
          + '<div class="tb-step-body"><span class="tb-step-n">' + s.n + '.</span><span class="tb-step-text">' + esc(s.text) + '</span>' + (sub ? '<div class="tb-step-sub">' + sub + '</div>' : '') + '</div></li>';
      }).join('') + '</ol>';
      if ((guide.sources || []).length) html += '<div class="tb-step-sub">From the manual: ' + guide.sources.map(function (x) { return esc(x.heading); }).join(' · ') + '</div>';
      html += '<label for="tb-ask">Still unsure? Ask about these steps</label><textarea id="tb-ask" rows="2" placeholder="e.g. Where is that button?"></textarea>'
        + '<div class="tb-help-row"><button type="button" class="tb-btn primary" data-tbh="ask">Ask</button><button type="button" class="tb-btn" data-tbh="rewrite">Write the steps again</button></div>';
      if (answer) html += '<div class="tb-answer" id="tb-answer">' + esc(answer) + '</div>';
      html += stuckRow() + offerHtml();
      body.innerHTML = html;
    }
    function write(refresh) {
      if (busy) return; busy = true;
      wait('Writing the steps on the nursery\'s own AI. This can take a minute.');
      api('/' + id + '/help', { method: 'POST', body: { refresh: !!refresh } }).then(function (r) {
        busy = false; guide = r.guide; draw();
        var card = findCard(id); if (card && guide) { card.guide = { total: (guide.steps || []).length, done: (guide.steps || []).filter(function (s) { return s.done_at; }).length }; render(); }
      }).catch(function (e) { busy = false; fail(e); });
    }
    bg.addEventListener('click', function (e) {
      if (e.target === bg) return close();
      var b = e.target.closest('[data-tbh]'); if (!b) return;
      var a = b.dataset.tbh;
      if (a === 'close') return close();
      if (a === 'write') return write(false);
      if (a === 'rewrite') return write(true);
      if (a === 'offer') { offer = b.dataset.col; draw(); var o = bg.querySelector('#tb-offer'); if (o && o.scrollIntoView) o.scrollIntoView({ block: 'nearest' }); return; }
      if (a === 'nooffer') { offer = null; return draw(); }
      if (a === 'stuck') {
        var note = (bg.querySelector('#tb-offer-note') || {}).value || '';
        b.disabled = true;
        return move(id, b.dataset.col, note.trim(), true).then(close, function () { b.disabled = false; });
      }
      if (a === 'tick') {
        var n = Number(b.dataset.n), st = (guide.steps || []).filter(function (s) { return s.n === n; })[0]; if (!st) return;
        b.disabled = true;
        return api('/' + id + '/help/tick', { method: 'POST', body: { step: n, done: !st.done_at } }).then(function (r) {
          guide = r.guide; draw();
          var card = findCard(id);
          if (card) { card.guide = { total: r.total, done: r.done }; card.comment_count = (card.comment_count || 0) + 1; if (r.moved) card.column = r.moved; render(); }
        }).catch(function (e2) { b.disabled = false; toast('Could not save the tick: ' + errMsg(e2), 'error'); });
      }
      if (a === 'ask') {
        var q = (bg.querySelector('#tb-ask') || {}).value || ''; q = q.trim(); if (!q) return;
        b.disabled = true; b.textContent = 'Thinking…';
        return api('/' + id + '/help/ask', { method: 'POST', body: { question: q } }).then(function (r) {
          answer = r.answer; if (r.offer_stuck) offer = r.offer_stuck; draw();
        }).catch(function (e3) { answer = errMsg(e3); if (e3 && e3.offer_stuck) offer = e3.offer_stuck; draw(); });
      }
    });
    wait('Looking for saved steps…');
    api('/' + id + '/help').then(function (r) { guide = r.guide || null; if (guide) draw(); else write(false); }).catch(fail);
  }

  // ── wiring (delegated on the mount element, bound once) ────────────────────────────────────
  function wire(el) {
    if (el._tbWired) return; el._tbWired = true;
    el.addEventListener('click', function (e) {
      if (!S.data || !el.querySelector('#tb-board')) return;   // another view is drawn in this element
      var f = e.target.closest('[data-tbf]');
      if (f) { S.filter = f.dataset.tbf; S.shown = {}; try { localStorage.setItem('wren-task-board-filter', S.filter); } catch (x) { /* no storage */ } return render(); }
      var m = e.target.closest('[data-tbmore]');
      if (m) { S.shown[m.dataset.tbmore] = (S.shown[m.dataset.tbmore] || PAGE) + PAGE; return render(); }
      var j = e.target.closest('[data-tbjump]');
      if (j) { var col = el.querySelector('[data-tbcol="' + j.dataset.tbjump + '"]'); if (col) col.scrollIntoView({ behavior: 'smooth', inline: 'start', block: 'nearest' }); return; }
      var b = e.target.closest('[data-tb]'); if (!b) return;
      var card = b.closest('.tb-card'); if (!card) return;
      var id = Number(card.dataset.id), a = b.dataset.tb;
      if (a === 'open') { if (S.opts.onOpen) S.opts.onOpen(id); return; }
      if (a === 'take') return assign(id, S.data.me);
      if (a === 'give') return openGive(id);
      if (a === 'move') return openMove(id);
      if (a === 'help') return openHelp(id);
    });
    el.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      var t = e.target.closest('.tb-title'); if (t && S.opts.onOpen) S.opts.onOpen(Number(t.closest('.tb-card').dataset.id));
    });
    el.addEventListener('dragstart', function (e) { var c = e.target.closest && e.target.closest('.tb-card'); if (c) { e.dataTransfer.setData('text/plain', 'tb:' + c.dataset.id); c.classList.add('tb-dragging'); } });
    el.addEventListener('dragend', function (e) { var c = e.target.closest && e.target.closest('.tb-card'); if (c) c.classList.remove('tb-dragging'); });
    el.addEventListener('dragover', function (e) { var col = e.target.closest && e.target.closest('.tb-col'); if (col) { e.preventDefault(); col.classList.add('tb-drop'); } });
    el.addEventListener('dragleave', function (e) { var col = e.target.closest && e.target.closest('.tb-col'); if (col && !col.contains(e.relatedTarget)) col.classList.remove('tb-drop'); });
    el.addEventListener('drop', function (e) {
      var col = e.target.closest && e.target.closest('.tb-col'); if (!col) return;
      e.preventDefault(); col.classList.remove('tb-drop');
      var raw = e.dataTransfer.getData('text/plain') || ''; if (raw.indexOf('tb:') !== 0) return;
      var id = Number(raw.slice(3)), c = findCard(id); if (!c || c.column === col.dataset.tbcol) return;
      move(id, col.dataset.tbcol).catch(function () {});
    });
  }

  function reload() {
    if (S.info && S.info.v2) return window.WrenKanban ? window.WrenKanban.reload() : Promise.resolve();
    if (!S.el) return Promise.resolve();
    return api('/cards').then(function (d) { S.data = d; render(); }).catch(function (e) {
      S.el.innerHTML = '<div class="empty-state"><div class="empty-title">The board could not be loaded</div><div class="empty-body">' + esc(errMsg(e)) + '</div></div>';
    });
  }
  // 24 Dec 2026: when the newer board is switched on it is drawn here instead, so there is one board and every old way in still works.
  function mountNew(el) {
    if (el.querySelector('.wk') && window.WrenKanban) return window.WrenKanban.reload();
    var host = document.createElement('div'); el.textContent = ''; el.appendChild(host);
    var go = function () { window.WrenKanban.mount(host); };
    if (window.WrenKanban) return go();
    var css = document.createElement('link'); css.rel = 'stylesheet'; css.href = '/css/wren-kanban.css?v=20261224'; document.head.appendChild(css);
    var js = document.createElement('script'); js.src = '/js/wren-kanban.js?v=20261224'; js.onload = go; document.head.appendChild(js);
  }
  function mount(el, opts) {
    if (S.info && S.info.v2) return mountNew(el);
    S.el = el; S.opts = opts || {}; wire(el);
    if (S.data) render(); else el.innerHTML = '<div class="loading-state"><div class="spinner"></div></div>';
    return reload();
  }
  function probe() {
    if (S.info) return Promise.resolve(S.info);
    return api('/me').then(function (r) { S.info = r || { on_board: false }; return S.info; }).catch(function () { return { on_board: false }; });
  }
  window.WrenTaskBoard = { probe: probe, mount: mount, reload: reload, openHelp: openHelp };
}());
