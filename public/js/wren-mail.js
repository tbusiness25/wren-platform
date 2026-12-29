/* wren-mail.js — b706 (4 Dec 2026). Roost Mail: three panes, the way Gmail works, with Wren beside the email.
 * Nothing is sent except by the Send button. Email HTML is shown in a frame that cannot run scripts, and pictures
 * from outside are not loaded until asked for. */
(function () {
  'use strict';
  var API = '/api/mail';
  var S = { boot: null, view: 'inbox', label: null, mailbox: '', q: '', rows: [], more: false, loading: false, cur: -1, sel: {}, thread: null, draft: null, side: false, rail: false, seq: 0, needsN: 0 };
  var root, rail, list, read, side, body, searchBox, boxSel, saveTimer = null;

  function h(tag, attrs) {
    var el = document.createElement(tag), i, k;
    if (attrs) for (k in attrs) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) continue;
      if (k === 'text') el.textContent = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, c) {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) c.forEach(function (x) { add(el, x); }); else el.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
  function api(url, opts) { return window.Wren.api(url, opts || {}); }
  function why(e) { return (e && (e.message || e.error)) || 'Something went wrong'; }
  function toast(m, k) { try { window.Wren.toast(m, k || 'info'); } catch (_) { /* no shell */ } }
  function fail(e) { toast(why(e), 'error'); }
  function when(iso) {
    if (!iso) return '';
    var d = new Date(iso), now = new Date(), tz = { timeZone: 'Europe/London' };
    if (d.toLocaleDateString('en-GB', tz) === now.toLocaleDateString('en-GB', tz)) return d.toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
    return d.toLocaleDateString('en-GB', d.getFullYear() === now.getFullYear() ? { timeZone: 'Europe/London', day: 'numeric', month: 'short' } : { timeZone: 'Europe/London', day: 'numeric', month: 'short', year: '2-digit' });
  }
  function full(iso) { return iso ? new Date(iso).toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' }) : ''; }
  function person(id) { var p = (S.boot.people || []).filter(function (x) { return x.id === id; })[0]; return p ? p.name : 'Someone'; }
  function labelById(id) { return (S.boot.labels || []).filter(function (l) { return l.id === id; })[0]; }
  function boxLabel(a) { var m = (S.boot.mailboxes || []).filter(function (x) { return x.address === a; })[0]; return m ? m.label : a; }
  function btn(text, fn, attrs) { var a = { type: 'button', class: 'wm-btn', onclick: fn }; if (attrs) for (var k in attrs) a[k] = k === 'class' ? 'wm-btn ' + attrs[k] : attrs[k]; return h('button', a, text); }

  // ── frame ────────────────────────────────────────────────────────────────
  function frame() {
    clear(root);
    searchBox = h('input', { class: 'wm-search', type: 'search', id: 'wm-q', placeholder: 'Search mail — from: to: label: has:attachment before: after:', 'aria-label': 'Search mail' });
    var t = null;
    searchBox.addEventListener('input', function () { clearTimeout(t); t = setTimeout(function () { S.q = searchBox.value.trim(); load(true); }, 350); });
    searchBox.addEventListener('keydown', function (e) { if (e.key === 'Enter') { clearTimeout(t); S.q = searchBox.value.trim(); load(true); } if (e.key === 'Escape') { searchBox.value = ''; S.q = ''; searchBox.blur(); load(true); } });
    boxSel = h('select', { 'aria-label': 'Which mailbox' }, h('option', { value: '' }, 'All mailboxes'), S.boot.mailboxes.map(function (m) { return h('option', { value: m.address }, m.label); }));
    boxSel.addEventListener('change', function () { S.mailbox = boxSel.value; load(true); });
    root.appendChild(h('div', { class: 'wm-top' },
      btn('☰', function () { S.rail = !S.rail; layout(); }, { class: 'icon wm-only-narrow', 'aria-label': 'Folders and labels' }),
      searchBox, S.boot.mailboxes.length > 1 ? boxSel : null,
      btn('✦ Ask', function () { openSide('ask'); }, { title: 'Ask about anything' }),
      btn('?', shortcutsMenu, { class: 'icon', 'aria-label': 'Keyboard shortcuts' })));
    rail = h('nav', { class: 'wm-rail', 'aria-label': 'Mail folders' });
    list = h('div', { class: 'wm-list' });
    read = h('main', { class: 'wm-read', hidden: true });
    side = h('aside', { class: 'wm-side', hidden: true, 'aria-label': 'Wren' });
    body = h('div', { class: 'wm-body' }, rail, list, read, side);
    list.addEventListener('scroll', function () { if (S.more && !S.loading && list.scrollTop + list.clientHeight > list.scrollHeight - 200) load(false); });
    root.appendChild(body);
  }
  function layout() {
    var open = !!(S.thread || S.draft);
    body.className = 'wm-body' + (open ? ' open' : '') + (S.side ? ' side' : '') + (S.rail ? ' rail' : '');
    read.hidden = !open; side.hidden = !S.side;
  }

  function drawRail() {
    clear(rail);
    rail.appendChild(btn('✏️ Compose', function () { compose({ kind: 'new', mailbox: S.mailbox || undefined }); }, { class: 'primary compose' }));
    var c = S.boot.counts;
    if (S.boot.scope === 'mine' && c.office_today != null) {
      rail.appendChild(h('p', { class: 'wm-note wm-office', 'data-office': '1' }, h('b', null, c.office_today), (c.office_today === 1 ? ' family email' : ' family emails') + ' with the office today. They are handled there, not here.'));
    }
    function item(key, label, n) {
      var cur = !S.label && S.view === key;
      return h('button', { type: 'button', class: 'wm-nav', 'aria-current': cur ? 'true' : 'false', 'data-view': key, onclick: function () { go(key, null); } }, h('span', null, label), n ? h('span', { class: 'wm-n' }, n) : null);
    }
    add(rail, [item('needs-you', '🎯 Needs you', S.needsN), item('inbox', '📥 Inbox', c.inbox), item('starred', '★ Starred', c.starred), item('snoozed', '⏰ Snoozed', c.snoozed), item('sent', '📤 Sent'), item('drafts', '📝 Drafts', c.drafts), item('all', '🗂 All mail'), item('spam', '🚫 Spam'), item('bin', '🗑 Wren bin')]);
    rail.appendChild(h('h4', null, 'Wren views'));
    add(rail, S.boot.people.map(function (p) { return item('needs:' + p.id, '👤 Needs ' + p.name, c['needs:' + p.id]); }));
    add(rail, S.boot.views.map(function (v) { return item(v.key, v.label, c[v.key]); }));
    rail.appendChild(item('done', '✅ Done'));
    rail.appendChild(h('h4', null, 'Labels'));
    var seen = {};
    S.boot.labels.forEach(function (l) {
      if (/^wren\//i.test(l.name)) return;
      var k = l.name.toLowerCase(); if (seen[k]) return; seen[k] = 1;
      var same = S.boot.labels.filter(function (x) { return x.name.toLowerCase() === k; });
      var n = same.reduce(function (a, x) { return a + (c.labels[x.id] || 0); }, 0);
      var cur = S.label && S.label.toLowerCase() === k;
      rail.appendChild(h('button', { type: 'button', class: 'wm-nav', 'aria-current': cur ? 'true' : 'false', onclick: function () { go('label', l.name); } }, h('span', null, '🏷 ' + l.name), n ? h('span', { class: 'wm-n' }, n) : null));
    });
    rail.appendChild(h('button', { type: 'button', class: 'wm-nav', onclick: function () { var n = window.prompt('Name of the new label'); if (n) api(API + '/labels', { method: 'POST', body: { name: n, mailbox: S.mailbox || undefined } }).then(refresh).catch(fail); } }, h('span', null, '＋ New label')));
    var s = S.boot.sync;
    rail.appendChild(h('p', { class: 'wm-note' }, s.live ? 'Kept in step with Gmail.' : 'Not yet linked both ways to Gmail on this copy: changes stay in Wren' + (s.waiting ? ' (' + s.waiting + ' waiting to be sent to Gmail).' : '.')));
    if (s.stuck) rail.appendChild(h('p', { class: 'wm-note' }, s.stuck + ' changes could not be sent to Gmail.'));
    add(rail, [h('button', { type: 'button', class: 'wm-nav', onclick: signatureMenu }, h('span', null, '✍️ My signature')),
      S.boot.scope === 'mine' ? null : h('a', { class: 'wm-nav', href: '/roost/inbox.html#tab=email/classic', target: '_top' }, h('span', null, 'Classic inbox'))]);
  }

  function go(view, label) {
    S.view = view; S.label = view === 'label' ? label : null; S.rail = false; S.q = ''; searchBox.value = ''; S.sel = {};
    close(); drawRail(); load(true);
  }
  function viewName() {
    if (S.q) return 'Search';
    if (S.label) return S.label;
    var m = /^needs:(\d+)$/.exec(S.view); if (m) return 'Needs ' + person(+m[1]);
    var v = S.boot.views.filter(function (x) { return x.key === S.view; })[0];
    return v ? v.label : { inbox: 'Inbox', starred: 'Starred', snoozed: 'Snoozed', sent: 'Sent', drafts: 'Drafts', all: 'All mail', spam: 'Spam', bin: 'Wren bin', done: 'Done', 'needs-you': 'Needs you' }[S.view];
  }

  // ── the list ─────────────────────────────────────────────────────────────
  function load(reset) {
    if (!reset && S.loading) return Promise.resolve();
    var seq = reset ? ++S.seq : S.seq;
    if (reset) { S.rows = []; S.more = false; S.cur = -1; S.sel = {}; list.scrollTop = 0; }
    if (!S.q && S.view === 'drafts') return drafts(seq);
    if (!S.q && S.view === 'spam') return spam(seq);
    if (!S.q && S.view === 'needs-you') return needsYou(seq);
    S.loading = true;
    var qs = 'view=' + encodeURIComponent(S.label ? 'all' : S.view) + '&offset=' + S.rows.length + '&limit=40';
    if (S.mailbox) qs += '&mailbox=' + encodeURIComponent(S.mailbox);
    var q = S.q;
    if (S.label) q = (q + ' label:"' + S.label + '"').trim();
    if (q) qs += '&q=' + encodeURIComponent(q);
    return api(API + '/threads?' + qs).then(function (d) {
      if (seq !== S.seq) return;
      S.loading = false; S.rows = S.rows.concat(d.threads); S.more = d.more; drawList(d.ignored);
    }).catch(function (e) { S.loading = false; if (seq === S.seq) { clear(list); list.appendChild(h('div', { class: 'wm-empty' }, why(e))); } });
  }
  function selected() { return Object.keys(S.sel).filter(function (k) { return S.sel[k]; }).map(Number); }
  function drawList(ignored) {
    var top = list.scrollTop; clear(list);
    var sel = selected();
    var all = h('input', { type: 'checkbox', 'aria-label': 'Select all' });
    all.checked = S.rows.length > 0 && sel.length === S.rows.length;
    all.addEventListener('change', function () { S.sel = {}; if (all.checked) S.rows.forEach(function (r) { S.sel[r.id] = true; }); drawList(); });
    list.appendChild(h('div', { class: 'wm-bar' }, all,
      sel.length ? [btn('Archive', function () { act('archive', sel); }), btn('Read', function () { act('read', sel); }), btn('Unread', function () { act('unread', sel); }),
        btn('Label', function (e) { labelMenu(e.currentTarget, sel); }), btn('Done', function () { act('done', sel); }), btn('Bin', function () { act('bin', sel); }), h('span', { class: 'grow' }, sel.length + ' selected')]
        : [h('span', { class: 'grow' }, viewName()), btn('⟳', refreshAndSync, { class: 'icon', 'aria-label': 'Check for new mail' })]));
    if (ignored && ignored.length) list.appendChild(h('div', { class: 'wm-note' }, 'Not understood, so left out: ' + ignored.join(', ')));
    if (!S.rows.length) list.appendChild(h('div', { class: 'wm-empty' }, S.q ? 'Nothing matches that search.' : 'Nothing here.'));
    S.rows.forEach(function (r, i) { list.appendChild(rowEl(r, i)); });
    if (S.more) list.appendChild(h('div', { class: 'wm-empty' }, btn('Show more', function () { load(false); })));
    list.scrollTop = top;
  }
  function rowEl(r, i) {
    var cb = h('input', { type: 'checkbox', 'aria-label': 'Select conversation' });
    cb.checked = !!S.sel[r.id];
    cb.addEventListener('click', function (e) { e.stopPropagation(); });
    cb.addEventListener('change', function () { S.sel[r.id] = cb.checked; drawList(); });
    var chips = [];
    if (S.boot.mailboxes.length > 1 && !S.mailbox) chips.push(h('span', { class: 'wm-chip' }, boxLabel(r.mailbox)));
    (r.label_ids || []).forEach(function (id) { var l = labelById(id); if (l && !/^wren\//i.test(l.name)) chips.push(h('span', { class: 'wm-chip' }, l.name)); });
    (r.assignees || []).forEach(function (a) { chips.push(h('span', { class: 'wm-chip' }, '👤 ' + person(a))); });
    if (r.snoozed && r.snoozed_until) chips.push(h('span', { class: 'wm-chip' }, '⏰ ' + full(r.snoozed_until)));
    if (r.triage_task_id) chips.push(h('span', { class: 'wm-chip' }, 'Task'));
    var who = r.outbound ? 'To: ' + (r.to_email || '') : (r.from_name || r.from_email);
    var el = h('div', { class: 'wm-row' + (r.unread ? ' unread' : '') + (i === S.cur ? ' cur' : '') + (S.sel[r.id] ? ' sel' : ''), 'data-id': r.id, tabindex: '0', role: 'button',
      onclick: function () { S.cur = i; open(r.id); }, onkeydown: function (e) { if (e.key === 'Enter' && e.target === el) { S.cur = i; open(r.id); } } },
      cb,
      h('button', { type: 'button', class: 'wm-star', 'aria-pressed': r.starred ? 'true' : 'false', 'aria-label': 'Star', onclick: function (e) { e.stopPropagation(); act(r.starred ? 'unstar' : 'star', [r.id]); } }, r.starred ? '★' : '☆'),
      h('div', { class: 'main' }, h('div', { class: 'who' }, who, r.messages > 1 ? ' (' + r.messages + ')' : ''), h('div', { class: 'subj' }, r.subject || '(no subject)'), h('div', { class: 'snip' }, r.snippet || ''), chips.length ? h('div', { class: 'wm-chips' }, chips) : null),
      h('div', { class: 'when' }, when(r.last_at), r.has_attachments ? h('div', { 'aria-label': 'Has an attachment' }, '📎') : null));
    return el;
  }
  function drafts(seq) {
    return api(API + '/drafts').then(function (d) {
      if (seq !== S.seq) return;
      clear(list); list.appendChild(h('div', { class: 'wm-bar' }, h('span', { class: 'grow' }, 'Drafts')));
      if (!d.drafts.length) list.appendChild(h('div', { class: 'wm-empty' }, 'No drafts.'));
      d.drafts.forEach(function (x) {
        list.appendChild(h('div', { class: 'wm-row', tabindex: '0', role: 'button', onclick: function () { openDraft(x.id); }, onkeydown: function (e) { if (e.key === 'Enter') openDraft(x.id); } }, h('span'), h('span'),
          h('div', { class: 'main' }, h('div', { class: 'who' }, 'To: ' + (x.to_addr || '(nobody yet)')), h('div', { class: 'subj' }, x.subject || '(no subject)'), h('div', { class: 'snip' }, x.snippet),
            h('div', { class: 'wm-chips' }, h('span', { class: 'wm-chip' }, boxLabel(x.mailbox)), x.by_name ? h('span', { class: 'wm-chip' }, 'by ' + x.by_name) : null)),
          h('div', { class: 'when' }, when(x.updated_at), x.files ? ' 📎' : '')));
      });
    }).catch(fail);
  }
  // ── b776: Needs you ───────────────────────────────────────────────────────
  function countNeeds() { return api(API + '/needs-you?build=0').then(function (d) { S.needsN = d.items.length; drawRail(); }).catch(function () { /* the count is a nicety */ }); }
  function needsYou(seq) {
    return api(API + '/needs-you').then(function (d) {
      if (seq !== S.seq) return;
      S.needsN = d.items.length; drawRail();
      clear(list);
      list.appendChild(h('div', { class: 'wm-bar' }, h('span', { class: 'grow' }, 'Needs you · ' + d.items.length), btn('⟳', function () { load(true); }, { class: 'icon', 'aria-label': 'Look again' })));
      list.appendChild(h('p', { class: 'wm-note', style: 'margin:8px 12px' }, 'Things that want an answer. Children first, then what the law asks, families, the team and money; oldest first inside each. This is an order, not a ranking.'));
      if (!d.items.length) list.appendChild(h('div', { class: 'wm-empty' }, 'Nothing is waiting for an answer.'));
      d.items.forEach(function (it, i) {
        list.appendChild(h('div', { class: 'wm-row', tabindex: '0', role: 'button', 'data-card': it.id, onclick: function () { S.cur = i; open(it.email_id); }, onkeydown: function (e) { if (e.key === 'Enter') open(it.email_id); } },
          h('span'), h('span'),
          h('div', { class: 'main' }, h('div', { class: 'who' }, it.summary), h('div', { class: 'wm-chips' }, h('span', { class: 'wm-chip' }, it.lane === 'office' ? 'With the office' : 'Yours'),
            it.status !== 'open' ? h('span', { class: 'wm-chip' }, { drafted: 'Words written', approved: 'Approved, waiting to go' }[it.status] || it.status) : null, it.safeguarding ? h('span', { class: 'wm-chip' }, 'Safeguarding: a person writes this') : null)),
          h('div', { class: 'when' }, when(it.received_at))));
      });
    }).catch(fail);
  }
  var STEP_LABEL = { thread: 'The conversation', children: 'The children', statutory: 'What we must do by law', fairness: 'Fairness to every family', staff: 'The team', money: 'The nursery’s money' };
  /** The decide-and-do card: what is going on, ways to answer, no recommendation. */
  function drawDecide(holder, emailId) {
    api(API + '/decide/for/' + emailId).then(function (d) {
      if (!holder.isConnected || !d.card) return;
      var c = d.card;
      var box = h('section', { class: 'wm-decide', 'aria-label': 'Needs your answer', 'data-card': c.id });
      holder.appendChild(box);
      paint(c);
      function paint(c) {
        clear(box);
        box.appendChild(h('div', { class: 'wm-dhead' }, h('h3', null, '🎯 Needs your answer'), h('span', { class: 'wm-chip' }, c.lane === 'office' ? 'With the office' : 'Yours'), h('span', { class: 'wm-chip' }, KIND[c.kind] || 'A question')));
        if (c.status === 'sent' || c.status === 'review' || c.status === 'approved') { done(c); return; }
        var facts = h('div', { class: 'wm-facts' });
        box.appendChild(h('h4', null, 'What is going on'));
        var lastStep = null;
        c.facts.forEach(function (f) {
          if (f.step !== lastStep) { lastStep = f.step; facts.appendChild(h('div', { class: 'wm-fstep' }, STEP_LABEL[f.step] || f.step)); }
          facts.appendChild(h('p', { class: 'wm-fact' }, f.text, h('small', null, ' · ' + f.source)));
        });
        box.appendChild(facts);
        if (c.status === 'open' || c.status === 'dismissed') ways(c); else drafted(c);
      }
      function ways(c) {
        box.appendChild(h('h4', null, 'Ways to answer'));
        box.appendChild(h('p', { class: 'wm-note', style: 'margin:0 0 8px' }, 'Wren does not choose for you. Pick one, or write your own line.'));
        if (c.safeguarding) box.appendChild(h('p', { class: 'wm-warn', role: 'note' }, 'This mentions safeguarding. Wren writes no draft for it: a person writes this one.'));
        var list = h('div', { class: 'wm-ways' });
        c.approaches.forEach(function (a) {
          list.appendChild(h('div', { class: 'wm-way', 'data-way': a.key },
            h('b', null, a.title), h('p', null, a.means),
            h('details', null, h('summary', null, 'What it weighs'), h('ul', null, (a.weighs || []).map(function (w) { return h('li', null, h('b', null, (STEP_LABEL[w[0]] || w[0]) + ': '), w[1]); }))),
            btn('Answer this way', function (e) { pick(c, a.key, null, e.currentTarget); })));
        });
        box.appendChild(list);
        var own = h('textarea', { rows: '2', placeholder: 'Or type what you want to say, in your own words', 'aria-label': 'Your own line', maxlength: '600' });
        box.appendChild(h('div', { class: 'wm-own' }, own, btn('Use my own line', function (e) { if (!own.value.trim()) { toast('Type a line first.', 'info'); return; } pick(c, null, own.value.trim(), e.currentTarget); })));
        var weighBox = h('div');
        box.appendChild(h('div', { style: 'margin-top:8px' }, btn('Show me how this weighs up', function () {
          api(API + '/decide/' + c.id + '/weigh').then(function (w) {
            clear(weighBox);
            w.steps.forEach(function (st) {
              weighBox.appendChild(h('div', { class: 'wm-fstep' }, st.label));
              if (st.nothing) weighBox.appendChild(h('p', { class: 'wm-fact' }, 'Nothing in Wren bears on this.'));
              st.facts.forEach(function (t) { weighBox.appendChild(h('p', { class: 'wm-fact' }, t)); });
              st.approaches.forEach(function (a) { weighBox.appendChild(h('p', { class: 'wm-fact' }, h('b', null, a.title + ': '), a.text)); });
            });
          }).catch(fail);
        }), weighBox));
      }
      function pick(c, key, line, b) {
        b.disabled = true;
        var msg = h('p', { class: 'wm-msgline', 'aria-live': 'polite' }, 'Wren is writing it. This can take a minute.');
        box.appendChild(msg);
        api(API + '/decide/' + c.id + '/choose', { method: 'POST', body: key ? { approach_key: key, custom_line: line || undefined } : { custom_line: line } }).then(function (r) { paint(r.card); }).catch(function (e) { b.disabled = false; msg.textContent = why(e); msg.className = 'wm-msgline bad'; });
      }
      function drafted(c) {
        var ap = c.approaches.filter(function (a) { return a.key === c.chosen_key; })[0];
        box.appendChild(h('h4', null, 'Your answer: ' + (ap ? ap.title : 'in your own words')));
        box.appendChild(h('p', { class: 'wm-note', style: 'margin:0 0 6px' }, c.draft_plain ? 'Plain wording from the template (no AI wrote this).' : 'Written by the nursery’s own AI from the facts above and the way you chose. Read it. Change anything.'));
        var subj = h('input', { type: 'text', value: c.draft_subject || '', 'aria-label': 'Subject' });
        var body = h('textarea', { rows: '12', 'aria-label': 'The reply' }); body.value = c.draft_body || '';
        var msg = h('p', { class: 'wm-msgline', 'aria-live': 'polite' }, c.last_error || '');
        box.appendChild(h('div', { class: 'wm-draft' }, subj, body));
        var send = btn(c.lane === 'office' ? 'Send this (to the Review queue)' : 'Send this', function () {
          send.disabled = true; msg.textContent = 'Sending…'; msg.className = 'wm-msgline';
          api(API + '/decide/' + c.id + '/draft', { method: 'PUT', body: { subject: subj.value, body: body.value } })
            .then(function () { return api(API + '/decide/' + c.id + '/send', { method: 'POST' }); })
            .then(function () { return api(API + '/decide/for/' + emailId); })
            .then(function (r) { paint(r.card); refresh(); countNeeds(); })
            .catch(function (e) { send.disabled = false; msg.textContent = why(e); msg.className = 'wm-msgline bad'; });
        }, { class: 'primary' });
        box.appendChild(h('div', { class: 'wm-files' }, send, btn('Choose a different way', function () { api(API + '/decide/' + c.id + '/dismiss', { method: 'POST' }).catch(function () {}).then(function () { return api(API + '/decide/for/' + emailId + '?refresh=1'); }).then(function (r) { if (r.card) { r.card.status = 'open'; paint(r.card); } }).catch(fail); })));
        box.appendChild(h('p', { class: 'wm-note' }, c.lane === 'office'
          ? 'Your tap puts this exact text on the Review queue. It goes to the family only when it is approved there.'
          : 'Your tap approves this one message. Wren then sends it, files it and sets any follow-up it promised.'));
        box.appendChild(msg);
      }
      function done(c) {
        var t = { sent: 'Sent. Filed, and any follow-up is set.', review: 'On the Review queue. The office approves it there, and then it goes.', approved: 'Approved. It is waiting to go: sending is off on this copy of Wren.' }[c.status];
        box.appendChild(h('p', { class: 'wm-msgline ok', role: 'status' }, t));
        box.appendChild(h('details', null, h('summary', null, 'The words that were approved'), h('pre', { class: 'wm-text' }, c.draft_body || '')));
        if (c.why) box.appendChild(h('details', null, h('summary', null, 'Why I decided this (kept in the decision log)'), h('div', null, (c.why.steps || []).map(function (st) {
          return h('div', null, h('div', { class: 'wm-fstep' }, STEP_LABEL[st.step] || st.step), st.facts.map(function (f) { return h('p', { class: 'wm-fact' }, f.text, h('small', null, ' · ' + f.source)); }));
        }))));
      }
    }).catch(function () { /* no card is not an error: not every email needs an answer */ });
  }
  var KIND = { fee: 'A fee or price objection', complaint: 'A complaint', decline: 'A request we may turn down', official: 'An official letter', supplier: 'A supplier or business matter', staff: 'A member of staff', general: 'A question or request' };

  // ── undo (5 seconds) and handing a conversation to the other side ─────────
  var undoEl = null, undoT = null;
  function undoBar(text, fn) {
    if (undoEl) undoEl.remove(); clearTimeout(undoT);
    undoEl = h('div', { class: 'wm-undo', role: 'status' }, h('span', null, text), h('button', { type: 'button', class: 'wm-btn', onclick: function () { clearTimeout(undoT); undoEl.remove(); undoEl = null; fn(); } }, 'Undo'));
    root.appendChild(undoEl);
    undoT = setTimeout(function () { if (undoEl) { undoEl.remove(); undoEl = null; } }, 5000);
  }
  function routeTo(ids, to) {
    var back = to === 'office' ? 'mine' : 'office';
    return api(API + '/route', { method: 'POST', body: { ids: ids, route: to } }).then(function () {
      if (S.thread) close();
      return refresh();
    }).then(function () { undoBar(to === 'office' ? 'Sent to the office' : 'Taken as yours', function () { api(API + '/route', { method: 'POST', body: { ids: ids, route: back } }).then(refresh).catch(fail); }); }).catch(fail);
  }

  function spam(seq) {
    return api(API + '/spam' + (S.mailbox ? '?mailbox=' + encodeURIComponent(S.mailbox) : '')).then(function (d) {
      if (seq !== S.seq) return;
      clear(list); list.appendChild(h('div', { class: 'wm-bar' }, h('span', { class: 'grow' }, 'Spam (read only)')));
      if (!d.available) { list.appendChild(h('div', { class: 'wm-empty' }, d.message)); return; }
      if (!d.messages.length) list.appendChild(h('div', { class: 'wm-empty' }, 'No spam.'));
      d.messages.forEach(function (m) { list.appendChild(h('div', { class: 'wm-row' }, h('span'), h('span'), h('div', { class: 'main' }, h('div', { class: 'who' }, m.from), h('div', { class: 'subj' }, m.subject), h('div', { class: 'snip' }, m.snippet)), h('div', { class: 'when' }, when(m.at)))); });
    }).catch(fail);
  }

  // ── actions ──────────────────────────────────────────────────────────────
  var LEAVES = { archive: 1, bin: 1, snooze: 1, done: 1 };
  function act(action, ids, extra) {
    if (!ids.length) return Promise.resolve();
    var b = { action: action, ids: ids };
    if (extra) for (var k in extra) b[k] = extra[k];
    return api(API + '/actions', { method: 'POST', body: b }).then(function () {
      var openIt = S.thread && ids.indexOf(S.thread.anchor) > -1;
      if (openIt && (LEAVES[action] || action === 'unread')) close();
      S.sel = {};
      if (LEAVES[action]) undoBar({ archive: 'Archived', bin: 'Moved to the Wren bin', snooze: 'Snoozed', done: 'Marked done' }[action], function () { act({ archive: 'inbox', bin: 'restore', snooze: 'unsnooze', done: 'undone' }[action], ids); });
      return refresh().then(function () { if (openIt && S.thread) open(S.thread.anchor, true); });
    }).catch(fail);
  }
  function refresh() {
    return api(API + '/counts').then(function (d) {
      S.boot.counts = d.counts; S.boot.labels = d.labels; drawRail();
      var n = Math.max(40, S.rows.length), top = list.scrollTop, cur = S.cur, seq = ++S.seq;
      if (!S.q && (S.view === 'drafts' || S.view === 'spam' || S.view === 'needs-you')) { countNeeds(); return load(true); }
      var q = S.label ? (S.q + ' label:"' + S.label + '"').trim() : S.q;
      return api(API + '/threads?view=' + encodeURIComponent(S.label ? 'all' : S.view) + '&limit=' + Math.min(100, n) + (S.mailbox ? '&mailbox=' + encodeURIComponent(S.mailbox) : '') + (q ? '&q=' + encodeURIComponent(q) : '')).then(function (r) {
        if (seq !== S.seq) return; S.loading = false; S.rows = r.threads; S.more = r.more; S.cur = Math.min(cur, S.rows.length - 1); drawList(); list.scrollTop = top;
      });
    }).catch(fail);
  }
  function refreshAndSync() { api(API + '/sync', { method: 'POST' }).then(function (d) { if (!d.ok && d.message) toast(d.message, 'info'); }).catch(fail).then(refresh); }

  // ── menus ────────────────────────────────────────────────────────────────
  var menuEl = null;
  function closeMenu() { if (menuEl) { menuEl.remove(); menuEl = null; } }
  function menu(anchor, content) {
    closeMenu();
    menuEl = h('div', { class: 'wm-menu', role: 'dialog' }, content);
    root.appendChild(menuEl);
    var r = (anchor || root).getBoundingClientRect(), vw = document.documentElement.clientWidth;
    menuEl.style.position = 'fixed';
    menuEl.style.left = Math.max(8, Math.min(r.left, vw - menuEl.offsetWidth - 8)) + 'px';
    menuEl.style.top = Math.max(8, Math.min(r.bottom + 4, window.innerHeight - menuEl.offsetHeight - 8)) + 'px';
    var f = menuEl.querySelector('input,button,textarea'); if (f) f.focus();
  }
  document.addEventListener('mousedown', function (e) { if (menuEl && !menuEl.contains(e.target)) closeMenu(); });
  function labelMenu(anchor, ids) {
    var names = [], seen = {};
    S.boot.labels.forEach(function (l) { var k = l.name.toLowerCase(); if (!seen[k] && !/^wren\//i.test(l.name)) { seen[k] = 1; names.push(l.name); } });
    var inp = h('input', { type: 'text', placeholder: 'New label…', 'aria-label': 'New label name' });
    inp.addEventListener('keydown', function (e) { if (e.key === 'Enter' && inp.value.trim()) { closeMenu(); act('label', ids, { label_name: inp.value.trim() }); } });
    menu(anchor, [inp, names.map(function (n) { return h('button', { type: 'button', onclick: function () { closeMenu(); act('label', ids, { label_name: n }); } }, '🏷 ' + n); }),
      names.length ? null : h('p', { class: 'wm-note' }, 'No labels yet. Type a name and press Enter.')]);
  }
  function snoozeMenu(anchor, ids) {
    function at(days, hour) { var d = new Date(); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return d; }
    var now = new Date(), opts = [];
    if (now.getHours() < 16) opts.push(['Later today (5pm)', at(0, 17)]);
    opts.push(['Tomorrow 8am', at(1, 8)]);
    opts.push(['Next Monday 8am', at(((8 - now.getDay()) % 7) || 7, 8)]);
    opts.push(['In two weeks', at(14, 8)]);
    var inp = h('input', { type: 'datetime-local', 'aria-label': 'Pick a date and time' });
    menu(anchor, [opts.map(function (o) { return h('button', { type: 'button', onclick: function () { closeMenu(); act('snooze', ids, { until: o[1].toISOString() }); } }, o[0]); }), inp,
      h('button', { type: 'button', onclick: function () { if (!inp.value) return; closeMenu(); act('snooze', ids, { until: new Date(inp.value).toISOString() }); } }, 'Snooze until then')]);
  }
  function assignMenu(anchor, ids) {
    menu(anchor, [S.boot.people.map(function (p) { return h('button', { type: 'button', onclick: function () { closeMenu(); act('assign', ids, { staff_id: p.id }); } }, 'Assign to ' + p.name); }),
      h('button', { type: 'button', onclick: function () { closeMenu(); act('assign', ids, { staff_id: null }); } }, 'Nobody')]);
  }
  function shortcutsMenu(e) {
    var k = [['j / k', 'next / previous'], ['Enter or o', 'open'], ['u or Esc', 'back to the list'], ['x', 'select'], ['e', 'archive'], ['r', 'reply'], ['a', 'reply all'], ['f', 'forward'], ['#', 'to the Wren bin'], ['s', 'star'], ['b', 'snooze'], ['l', 'label'], ['Shift + U', 'mark unread'], ['/', 'search'], ['c', 'compose']];
    menu(e && e.currentTarget, h('div', { class: 'wm-keys' }, k.map(function (x) { return [h('kbd', null, x[0]), h('span', null, x[1])]; })));
  }
  function signatureMenu(e) {
    var ta = h('textarea', { rows: '5', 'aria-label': 'My signature', style: 'width:250px' });
    ta.value = S.boot.signature;
    menu(e.currentTarget, [h('p', { class: 'wm-note' }, 'Added under every email you write here.'), ta, h('button', { type: 'button', onclick: function () { api(API + '/signature', { method: 'PUT', body: { body: ta.value } }).then(function () { S.boot.signature = ta.value; closeMenu(); toast('Signature saved', 'success'); }).catch(fail); } }, 'Save')]);
  }

  // ── one conversation ─────────────────────────────────────────────────────
  function close() { flushDraft(); S.thread = null; S.draft = null; if (S.side && S.sideKind !== 'ask') S.side = false; if (read) clear(read); layout(); }
  function open(id, quiet) {
    return Promise.resolve(flushDraft()).then(function () { return api(API + '/thread/' + id); }).then(function (t) {
      t.anchor = id; S.thread = t; S.draft = null; drawThread(); layout();
      if (!quiet) read.scrollTop = 0;
      if (S.side && S.sideKind === 'wren') openSide('wren');
      if (!quiet && t.messages.some(function (m) { return m.unread; })) {
        api(API + '/actions', { method: 'POST', body: { action: 'read', ids: [id] } }).then(refresh).catch(function () { /* stays unread */ });
      }
    }).catch(fail);
  }
  function drawThread() {
    var t = S.thread, last = t.messages[t.messages.length - 1];
    var anyStar = t.messages.some(function (m) { return m.starred; }), snoozed = t.messages.some(function (m) { return m.snoozed; }), inbox = t.messages.some(function (m) { return m.in_inbox; }), binned = t.messages.every(function (m) { return m.binned; }), done = t.messages.some(function (m) { return m.done; });
    var id = t.anchor;
    clear(read);
    read.appendChild(h('div', { class: 'wm-bar' },
      btn('←', close, { class: 'icon', 'aria-label': 'Back to the list' }),
      inbox ? btn('Archive', function () { act('archive', [id]); }) : btn('Move to inbox', function () { act('inbox', [id]); }),
      snoozed ? btn('Unsnooze', function () { act('unsnooze', [id]); }) : btn('Snooze', function (e) { snoozeMenu(e.currentTarget, [id]); }),
      btn('Label', function (e) { labelMenu(e.currentTarget, [id]); }),
      btn('Unread', function () { act('unread', [id]); }),
      btn(anyStar ? '★' : '☆', function () { act(anyStar ? 'unstar' : 'star', [id]); }, { class: 'icon', 'aria-label': 'Star' }),
      btn(done ? 'Not done' : 'Done', function () { act(done ? 'undone' : 'done', [id]); }),
      binned ? btn('Restore', function () { act('restore', [id]); }) : btn('Bin', function () { act('bin', [id]); }),
      btn('Print', function () { window.print(); }),
      S.boot.scope !== 'office' ? btn('To the office', function () { routeTo([id], 'office'); }) : null,
      S.boot.scope !== 'mine' ? btn('Mine', function () { routeTo([id], 'mine'); }) : null,
      h('span', { class: 'grow' }),
      btn('Wren ▸', function () { openSide('wren'); }, { class: S.side && S.sideKind === 'wren' ? 'on' : 'primary' })));
    read.appendChild(h('h2', { class: 'wm-subject' }, t.subject || '(no subject)'));
    var labs = {};
    t.messages.forEach(function (m) { (m.label_ids || []).forEach(function (l) { labs[l] = 1; }); });
    var chips = Object.keys(labs).map(Number).map(labelById).filter(function (l) { return l && !/^wren\//i.test(l.name); }).map(function (l) {
      return h('span', { class: 'wm-chip' }, l.name, h('button', { type: 'button', 'aria-label': 'Remove label ' + l.name, onclick: function () { act('unlabel', [id], { label_id: l.id }); } }, '✕'));
    });
    read.appendChild(h('div', { class: 'wm-chips', style: 'margin:0 16px' }, h('span', { class: 'wm-chip' }, boxLabel(t.mailbox)), chips, last.assigned_to ? h('span', { class: 'wm-chip' }, '👤 ' + person(last.assigned_to)) : null));
    var decideHolder = h('div', { class: 'wm-decide-holder' });
    read.appendChild(decideHolder); drawDecide(decideHolder, id);
    t.messages.forEach(function (m, i) { read.appendChild(messageEl(m, i === t.messages.length - 1 || m.unread)); });
    var holder = h('div', { id: 'wm-composer' });
    read.appendChild(h('div', { class: 'wm-foot' }, btn('↩ Reply', function () { reply('reply'); }, { class: 'primary' }), btn('↩↩ Reply all', function () { reply('replyall'); }), btn('→ Forward', function () { reply('forward'); })));
    read.appendChild(holder);
  }
  function messageEl(m, openNow) {
    var content = h('div', { class: 'content' });
    var art = h('article', { class: 'wm-msg' }, h('header', { tabindex: '0', role: 'button', 'aria-expanded': openNow ? 'true' : 'false', onclick: toggle, onkeydown: function (e) { if (e.key === 'Enter') toggle(); } },
      h('div', { class: 'from' }, h('b', null, m.outbound ? 'Sent' : (m.from_name || m.from_email)), h('small', null, m.from_email + (m.to_email || m.addressed_to ? ' → ' + (m.to_email || m.addressed_to) : '')), m.cc_to ? h('small', null, 'Cc: ' + m.cc_to) : null),
      h('small', null, full(m.at))), content);
    var filled = false;
    function fill() {
      if (filled) return; filled = true;
      if (m.body_html) content.appendChild(htmlBody(m.body_html, false));
      else content.appendChild(h('pre', { class: 'wm-text' }, m.body_text || m.snippet || ''));
      if (m.has_attachments) {
        var box = h('div', { class: 'wm-files' });
        var names = Array.isArray(m.attachment_filenames) ? m.attachment_filenames : [];
        add(box, names.map(function (n) { return h('span', { class: 'wm-chip' }, '📎 ' + n); }));
        if (m.from_gmail) box.appendChild(btn('Open attachments', function () { loadFiles(m.id, box); }));
        content.appendChild(box);
      }
    }
    function toggle() { var isOpen = !content.hidden; if (isOpen) content.hidden = true; else { fill(); content.hidden = false; } art.firstChild.setAttribute('aria-expanded', isOpen ? 'false' : 'true'); }
    if (openNow) fill(); else content.hidden = true;
    return art;
  }
  function htmlBody(html, pictures) {
    var wrap = h('div');
    var csp = "default-src 'none'; style-src 'unsafe-inline'; img-src data:" + (pictures ? ' https:' : '') + ";";
    var doc = '<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + csp + '"><meta name="referrer" content="no-referrer"><base target="_blank">' +
      '<style>body{font-family:system-ui,Arial,sans-serif;font-size:14px;line-height:1.5;margin:10px;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%}</style>' + html;
    // allow-same-origin without allow-scripts: nothing in the email can run; it only lets the page measure its height
    var f = h('iframe', { class: 'wm-frame', sandbox: 'allow-same-origin allow-popups allow-popups-to-escape-sandbox', title: 'Email message' });
    f.addEventListener('load', function () { try { f.style.height = Math.min(1600, f.contentDocument.documentElement.scrollHeight + 8) + 'px'; } catch (_) { f.style.height = '420px'; } });
    f.srcdoc = doc;
    if (!pictures && /<img[^>]+src\s*=\s*["']?https?:/i.test(html)) wrap.appendChild(h('p', { class: 'wm-note' }, 'Pictures from outside are not loaded. ', btn('Show pictures', function () { var n = htmlBody(html, true); wrap.replaceWith(n); })));
    wrap.appendChild(f);
    return wrap;
  }
  function loadFiles(id, box) {
    api(API + '/messages/' + id + '/files').then(function (d) {
      clear(box);
      if (!d.files.length) box.appendChild(h('span', { class: 'wm-note' }, 'No files found.'));
      d.files.forEach(function (f) {
        var label = '📎 ' + f.filename + ' (' + Math.max(1, Math.round(f.size / 1024)) + ' KB)';
        if (f.blocked || f.too_big) { box.appendChild(h('span', { class: 'wm-chip' }, label + (f.blocked ? ' — blocked file type' : ' — too big'))); return; }
        box.appendChild(btn(label, function () { fetchFile(API + '/messages/' + id + '/files/' + f.index + '?view=1', f.filename); }));
      });
    }).catch(fail);
  }
  // a link or frame carries no bearer token: fetch the bytes, then hand the browser a local address
  function fetchFile(url, name) {
    fetch(url, { headers: { Authorization: 'Bearer ' + window.Wren.getToken() } }).then(function (r) {
      if (!r.ok) return r.json().then(function (j) { throw j; });
      var inline = /^inline/i.test(r.headers.get('content-disposition') || '');
      return r.blob().then(function (b) {
        var u = URL.createObjectURL(b), a = h('a', { href: u });
        if (inline) a.target = '_blank'; else a.download = name;
        document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(u); }, 60000);
      });
    }).catch(fail);
  }

  // ── writing ──────────────────────────────────────────────────────────────
  function lastId() { var t = S.thread; var inbound = t.messages.filter(function (m) { return !m.outbound; }); return (inbound[inbound.length - 1] || t.messages[t.messages.length - 1]).id; }
  function reply(kind, text) { if (S.thread) compose({ kind: kind, email_id: lastId(), body: text }); }
  function compose(input) {
    return Promise.resolve(flushDraft()).then(function () { return api(API + '/drafts', { method: 'POST', body: input }); }).then(function (d) { showDraft(d, input.kind === 'new'); refresh(); }).catch(fail);
  }
  function openDraft(id) { api(API + '/drafts/' + id).then(function (d) { showDraft(d, true); }).catch(fail); }
  function showDraft(d, alone) {
    S.draft = d;
    var holder;
    if (alone || !S.thread) { S.thread = null; clear(read); read.appendChild(h('div', { class: 'wm-bar' }, btn('←', close, { class: 'icon', 'aria-label': 'Back to the list' }), h('span', { class: 'grow' }, 'Write'))); holder = h('div', { id: 'wm-composer' }); read.appendChild(holder); }
    else holder = document.getElementById('wm-composer');
    clear(holder); layout(); holder.appendChild(composerEl(d));
    var first = holder.querySelector(d.to_addr ? 'textarea' : 'input[name=to_addr]');
    if (first) { first.focus(); if (first.tagName === 'TEXTAREA') { first.setSelectionRange(0, 0); first.scrollTop = 0; } holder.scrollIntoView({ block: 'nearest' }); }
  }
  var fields = null;
  function composerEl(d) {
    var msg = h('div', { class: 'wm-msgline', 'aria-live': 'polite' }, d.warning || d.last_error || '');
    if (d.warning || d.last_error) msg.className = 'wm-msgline bad';
    function input(name, value) { var i = h('input', { type: 'text', name: name }); i.value = value || ''; i.addEventListener('input', dirty); return i; }
    var to = input('to_addr', d.to_addr), cc = input('cc_addr', d.cc_addr), bcc = input('bcc_addr', d.bcc_addr), subj = input('subject', d.subject);
    var ta = h('textarea', { name: 'body', 'aria-label': 'Message' }); ta.value = d.body; ta.addEventListener('input', dirty);
    var from = d.kind === 'new' && S.boot.mailboxes.length > 1 ? h('select', { name: 'mailbox' }, S.boot.mailboxes.map(function (m) { var o = h('option', { value: m.address }, m.label); if (m.address === d.mailbox) o.selected = true; return o; })) : null;
    if (from) from.addEventListener('change', dirty);
    var filesBox = h('div', { class: 'wm-files' });
    function drawFiles(x) { clear(filesBox); (x.files || []).forEach(function (f) { filesBox.appendChild(h('span', { class: 'wm-chip' }, '📎 ' + f.filename + ' (' + Math.max(1, Math.round(f.size / 1024)) + ' KB)', h('button', { type: 'button', 'aria-label': 'Remove ' + f.filename, onclick: function () { api(API + '/drafts/' + d.id + '/files/' + f.id, { method: 'DELETE' }).then(drawFiles).catch(fail); } }, '✕'))); }); }
    drawFiles(d);
    var pick = h('input', { type: 'file', multiple: true, hidden: true });
    pick.addEventListener('change', function () {
      var queue = Array.prototype.slice.call(pick.files); pick.value = '';
      queue.reduce(function (p, f) {
        return p.then(function () {
          if (f.size > 10 * 1024 * 1024) throw { message: 'One file can be up to 10 MB.' };
          return fetch(API + '/drafts/' + d.id + '/files?name=' + encodeURIComponent(f.name) + '&type=' + encodeURIComponent(f.type), { method: 'POST', headers: { Authorization: 'Bearer ' + window.Wren.getToken(), 'Content-Type': 'application/octet-stream' }, body: f })
            .then(function (r) {
              if (r.status === 413) throw { message: f.name + ' is too big for this connection (about 6 MB until the web server allows more).' };
              return r.json().then(function (j) { if (!r.ok) throw j; drawFiles(j); });
            });
        });
      }, Promise.resolve()).catch(function (e) { msg.textContent = why(e); msg.className = 'wm-msgline bad'; });
    });
    var sendBtn = btn('Send', function () {
      sendBtn.disabled = true; msg.textContent = 'Sending…'; msg.className = 'wm-msgline';
      Promise.resolve(flushDraft(true)).then(function () { return api(API + '/drafts/' + d.id + '/send', { method: 'POST' }); }).then(function () {
        var anchor = S.thread && S.thread.anchor; fields = null; S.draft = null; toast('Sent', 'success');
        refresh(); if (anchor) open(anchor, true); else close();
      }).catch(function (e) { sendBtn.disabled = false; msg.textContent = why(e); msg.className = 'wm-msgline bad'; });
    }, { class: 'primary' });
    fields = { id: d.id, get: function () { var b = { to_addr: to.value, cc_addr: cc.value, bcc_addr: bcc.value, subject: subj.value, body: ta.value }; if (from) b.mailbox = from.value; return b; }, dirty: false, msg: msg, ta: ta };
    return h('div', { class: 'wm-compose' },
      from ? h('label', null, 'From', from) : h('p', { class: 'wm-note', style: 'margin:0 0 6px' }, 'From the ' + boxLabel(d.mailbox) + ' mailbox'),
      h('label', null, 'To', to), h('label', null, 'Cc', cc), h('label', null, 'Bcc', bcc), h('label', null, 'Subject', subj), ta, filesBox, pick,
      h('div', { class: 'wm-foot', style: 'margin:10px 0 0' }, sendBtn, btn('📎 Attach', function () { pick.click(); }), btn('Save draft', function () { Promise.resolve(flushDraft(true)).then(function () { msg.textContent = 'Saved.'; msg.className = 'wm-msgline ok'; }).catch(fail); }),
        btn('Discard', function () { api(API + '/drafts/' + d.id, { method: 'DELETE' }).then(function () { fields = null; S.draft = null; var a = S.thread && S.thread.anchor; if (a) { drawThread(); layout(); } else close(); refresh(); }).catch(fail); })),
      !S.boot.can_send ? h('p', { class: 'wm-note' }, 'Sending from Mail is switched off here. Drafts are kept.') : null, msg);
  }
  function dirty() { if (!fields) return; fields.dirty = true; clearTimeout(saveTimer); saveTimer = setTimeout(function () { var p = flushDraft(); if (p) p.catch(function () { /* said on the page */ }); }, 1500); }
  function flushDraft(force) {
    clearTimeout(saveTimer);
    if (!fields || (!fields.dirty && !force)) return null;
    var f = fields; f.dirty = false;
    var p = api(API + '/drafts/' + f.id, { method: 'PUT', body: f.get() }).catch(function (e) { f.dirty = true; f.msg.textContent = 'Not saved: ' + why(e); f.msg.className = 'wm-msgline bad'; throw e; });
    if (!force) p.catch(function () {});
    return force ? p : p.catch(function () {});
  }
  /** Put text (a Wren draft) at the top of a reply. A person still has to press Send. */
  function useDraft(text) {
    if (fields && S.draft) { fields.ta.value = text + '\n' + fields.ta.value; dirty(); fields.ta.focus(); return; }
    if (S.thread) reply('reply', text);
  }

  // ── the Wren panel ───────────────────────────────────────────────────────
  function openSide(kind) {
    if (S.side && S.sideKind === kind && kind === 'ask' && !arguments[1]) { S.side = false; layout(); return; }
    S.side = true; S.sideKind = kind; clear(side); layout();
    var closeBtn = btn('✕', function () { S.side = false; layout(); }, { class: 'icon', 'aria-label': 'Close the panel' });
    side.appendChild(h('div', { style: 'display:flex;gap:6px;margin-bottom:8px;align-items:center' },
      S.thread ? btn('This email', function () { openSide('wren'); }, { class: kind === 'wren' ? 'on' : '' }) : null,
      btn('Ask about anything', function () { openSide('ask', true); }, { class: kind === 'ask' ? 'on' : '' }), h('span', { style: 'flex:1' }), closeBtn));
    if (kind === 'ask') { var a = h('section'); side.appendChild(a); askBox(a); return; }
    if (!S.thread) return;
    var id = lastId(), anchor = S.thread.anchor;
    var who = h('section', null, h('h3', null, 'Who this is'), h('p', null, 'Looking…'));
    var doing = h('section', null, h('h3', null, 'Do something'));
    var pack = h('div');
    add(side, [who, doing, pack]);
    var msg = h('div', { class: 'wm-msgline', 'aria-live': 'polite' });
    var draftBtn = btn('✨ Draft a reply', function () {
      draftBtn.disabled = true; msg.textContent = 'The nursery’s own AI is writing. This can take a minute.'; msg.className = 'wm-msgline';
      api('/api/inbox-hermes/emails/' + id + '/card', { method: 'POST' }).then(function (d) {
        draftBtn.disabled = false;
        var c = d.card || {};
        if (!c.suggested_reply) { msg.textContent = c.unavailable || 'No draft was produced.'; msg.className = 'wm-msgline bad'; return; }
        msg.textContent = 'Draft put in the reply box. Check it before sending.'; msg.className = 'wm-msgline ok';
        useDraft(c.suggested_reply);
      }).catch(function (e) { draftBtn.disabled = false; msg.textContent = why(e); msg.className = 'wm-msgline bad'; });
    });
    var taskBtn = btn('☑ Make a task', function () {
      taskBtn.disabled = true;
      api(API + '/thread/' + anchor + '/task', { method: 'POST', body: {} }).then(function (d) { msg.textContent = (d.created ? 'Task ' : 'Already task ') + d.task_id + '.'; msg.className = 'wm-msgline ok'; openSideRefreshWho(); }).catch(function (e) { taskBtn.disabled = false; msg.textContent = why(e); msg.className = 'wm-msgline bad'; });
    });
    add(doing, [h('div', { class: 'wm-files', style: 'margin-top:0' }, draftBtn, taskBtn, btn('👤 Assign', function (e) { assignMenu(e.currentTarget, [anchor]); }),
      btn('💬 Explain this to me', function () { openSide('ask', true); var q = side.querySelector('[data-ask]'); if (q && q._ask) q._ask('Explain this email to me: what are they asking for, what do we already know about it, and what should happen next?', { email_id: id }); })), msg]);
    function openSideRefreshWho() { drawWho(); }
    function drawWho() {
      api(API + '/thread/' + anchor + '/side').then(function (d) {
        if (!who.isConnected) return;
        clear(who); who.appendChild(h('h3', null, 'Who this is'));
        var l = d.linked;
        l.children.forEach(function (c) { who.appendChild(h('p', null, h('a', { href: c.url, target: '_top' }, 'Family of child ' + c.id), c.on_roll ? '' : ' (not on roll)')); });
        l.staff.forEach(function (s) { who.appendChild(h('p', null, h('a', { href: s.url, target: '_top' }, 'Staff: ' + s.name + ' (' + s.id + ')'))); });
        if (!l.children.length && !l.staff.length) who.appendChild(h('p', null, 'Not matched to a child or a member of staff.'));
        if (d.assigned_to) who.appendChild(h('p', null, 'Assigned to ' + person(d.assigned_to) + '.'));
        d.tasks.forEach(function (t) { who.appendChild(h('p', null, 'Task ' + t.id + ' (' + t.status.replace('_', ' ') + '): ' + t.title)); });
      }).catch(function (e) { clear(who); who.appendChild(h('p', null, why(e))); });
    }
    drawWho();
    loadScript('/js/wren-context-pack.js?v=b670-1', function () { return window.WrenContextPack; }).then(function () {
      if (pack.isConnected) window.WrenContextPack.mount(pack, { kind: 'email', id: id, onDraft: function (text) { useDraft(text); }, onOpenEmail: function (x) { open(x); } });
    });
  }
  function askBox(el) {
    if (!window.WrenAskAnything) { el.appendChild(h('p', null, 'The chat is not available.')); return; }
    el.setAttribute('data-ask', '1');
    el._ask = window.WrenAskAnything.mount(el, { compact: true }).ask;
  }
  function loadScript(src, ready) {
    if (ready()) return Promise.resolve();
    return new Promise(function (res, rej) { var s = h('script', { src: src }); s.onload = function () { res(); }; s.onerror = rej; document.head.appendChild(s); });
  }

  // ── keys ─────────────────────────────────────────────────────────────────
  function move(d) {
    if (!S.rows.length) return;
    S.cur = Math.max(0, Math.min(S.rows.length - 1, S.cur + d));
    if (S.thread) open(S.rows[S.cur].id);
    drawList(); var el = list.querySelector('.wm-row.cur'); if (el) el.scrollIntoView({ block: 'nearest' });
    if (S.cur >= S.rows.length - 3 && S.more) load(false);
  }
  document.addEventListener('keydown', function (e) {
    if (!body || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape' && menuEl) { closeMenu(); return; }
    var tag = (e.target && e.target.tagName) || '';
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag) && !(tag === 'INPUT' && e.target.type === 'checkbox')) return;
    if (e.target && e.target.isContentEditable) return;
    var cur = S.thread ? S.thread.anchor : (S.rows[S.cur] && S.rows[S.cur].id);
    var row = S.rows[S.cur];
    var sel = selected(), target = sel.length ? sel : (cur ? [cur] : []);
    var k = e.key;
    if (k === '/') { searchBox.focus(); }
    else if (k === 'c') compose({ kind: 'new', mailbox: S.mailbox || undefined });
    else if (k === 'j') move(1);
    else if (k === 'k') move(-1);
    else if (k === 'o' && cur) open(cur);
    else if (k === 'u' || k === 'Escape') { if (S.thread || S.draft) close(); else if (S.side) { S.side = false; layout(); } else return; }
    else if (k === 'x' && row) { S.sel[row.id] = !S.sel[row.id]; drawList(); }
    else if (k === 'e') act('archive', target);
    else if (k === '#') act('bin', target);
    else if (k === 's' && target.length) { var on = S.thread ? S.thread.messages.some(function (m) { return m.starred; }) : row && row.starred; act(on ? 'unstar' : 'star', target); }
    else if (k === 'U') act('unread', target);
    else if (k === 'b' && target.length) snoozeMenu(searchBox, target);
    else if (k === 'l' && target.length) labelMenu(searchBox, target);
    else if (k === 'r') reply('reply');
    else if (k === 'a') reply('replyall');
    else if (k === 'f') reply('forward');
    else return;
    e.preventDefault();
  });
  window.addEventListener('beforeunload', function (e) { if (fields && fields.dirty) { e.preventDefault(); e.returnValue = ''; } });

  function boot() {
    root = document.querySelector('[data-mail]');
    if (!root) return;
    root.textContent = 'Loading mail…';
    api(API + '/boot').then(function (b) {
      S.boot = b; frame(); drawRail(); layout(); countNeeds();
      var want = /[?&]email=(\d+)/.exec(location.search);
      if (/[?&]view=needs-you/.test(location.search)) { S.view = 'needs-you'; drawRail(); }
      return load(true).then(function () { if (want) open(+want[1]); });
    }).catch(function (e) { root.textContent = ''; root.appendChild(h('div', { class: 'wm-empty' }, why(e))); });
    setInterval(function () { if (!document.hidden && S.boot && !S.draft && !selected().length && !menuEl && list && list.scrollTop < 50) refresh(); }, 90000);
  }
  // rule 7: never before wren:ready
  if (window._wrenReady) boot(); else document.addEventListener('wren:ready', boot, { once: true });
})();
