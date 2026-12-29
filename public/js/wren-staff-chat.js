/* wren-staff-chat.js — b713 (2026-12-03). Staff messages, groups and announcements: ONE screen for
 * Seed (/messages.html), Nest (/ey/staff-messages) and Roost (/staff-messages.html).
 *
 *   <div data-staff-chat="seed|nest|roost"></div> + this file. Mounts on wren:ready.
 *   ?t=ID opens a conversation, ?to=STAFFID starts a message to that person.
 *
 * Data and rules: /api/staff-chat (src/lib/staff-chat.js). Nothing here decides who may read what. */
(function () {
  'use strict';
  if (window.WrenStaffChat) return;

  var A = '/api/staff-chat';
  var el, portal, me, view = { name: 'list' }, timer = null, objectUrls = [], drawSeq = 0;
  var params = new URLSearchParams(location.search);

  var esc = function (s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); };
  var toast = function (m, k) { if (window.Wren && Wren.toast) Wren.toast(m, k || 'info'); };
  var errText = function (e) { return (e && (e.message || e.error)) || 'That did not work.'; };
  var $ = function (s) { return el.querySelector(s); };
  function when(ts) {
    if (!ts) return '';
    var d = new Date(ts), now = new Date();
    var t = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === now.toDateString() ? t : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ' ' + t;
  }
  var get = function (u) { return Wren.api(A + u); };
  var post = function (u, body, method) { return Wren.api(A + u, { method: method || 'POST', body: body || {} }); };
  function sendForm(u, fields, file) {
    var fd = new FormData();
    Object.keys(fields).forEach(function (k) { if (fields[k] !== undefined && fields[k] !== null) fd.append(k, fields[k]); });
    if (file) fd.append('file', file);
    return fetch(A + u, { method: 'POST', headers: Wren.authHeaders(), body: fd }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) { return r.ok ? d : Promise.reject(Object.assign({ status: r.status }, d)); });
    });
  }
  function blobOf(url) {
    return fetch(url, { headers: Wren.authHeaders() }).then(function (r) { if (!r.ok) throw new Error('Could not open that file.'); return r.blob(); })
      .then(function (b) { var u = URL.createObjectURL(b); objectUrls.push(u); return u; });
  }
  function dropUrls() { objectUrls.forEach(function (u) { URL.revokeObjectURL(u); }); objectUrls = []; }

  // ── The safeguarding nudge: asks, never blocks ──────────────────────────────
  function formUrl() {
    if (portal === 'nest') return '/ey/safeguarding/new';
    if (portal === 'roost') return '/safeguarding.html';
    return location.protocol + '//' + location.host.replace(/^hr\./, 'ey.') + '/ey/safeguarding/new';
  }
  function checkWorry(text) {
    if (!text) return Promise.resolve(true);
    return post('/check', { body: text }).then(function (r) { return r.concern ? nudge(r.nudge) : true; }, function () { return true; });
  }
  function nudge(words) {
    return new Promise(function (done) {
      var o = document.createElement('div');
      o.className = 'sc-over';
      o.innerHTML = '<div class="sc-dialog" role="alertdialog" aria-modal="true" aria-labelledby="sc-nudge-t"><p id="sc-nudge-t">' + esc(words) + '</p>'
        + '<div class="sc-acts"><a class="sc-btn sc-primary" data-n="form" href="' + esc(formUrl()) + '" target="_blank" rel="noopener">Open the form</a>'
        + '<button type="button" class="sc-btn" data-n="send">Send the message anyway</button>'
        + '<button type="button" class="sc-btn" data-n="back">Go back</button></div></div>';
      o.addEventListener('click', function (e) {
        var b = e.target.closest('[data-n]'); if (!b) return;
        o.remove(); done(b.getAttribute('data-n') === 'send');
      });
      el.appendChild(o);
      o.querySelector('[data-n="form"]').focus();
    });
  }

  // ── Shared bits ─────────────────────────────────────────────────────────────
  function head(title, sub, back) {
    return '<div class="sc-head">' + (back ? '<button type="button" class="sc-btn" data-a="list" aria-label="Back to all staff messages">← Back</button>' : '')
      + '<div class="sc-head-t"><h2>' + esc(title) + '</h2>' + (sub ? '<p>' + esc(sub) + '</p>' : '') + '</div></div>';
  }
  function composer(opts) {
    return '<form class="sc-compose" data-form="' + opts.form + '">'
      + '<label class="sc-lab" for="sc-body">' + esc(opts.label || 'Message') + '</label>'
      + '<textarea id="sc-body" rows="' + (opts.rows || 3) + '" maxlength="4000" placeholder="Type your message…"></textarea>'
      + '<div class="sc-row"><label class="sc-btn sc-file">📎 Photo or PDF<input type="file" id="sc-file" accept="image/jpeg,image/png,image/webp,image/gif,application/pdf"></label>'
      + '<span id="sc-file-name" class="sc-muted"></span>'
      + (me.management && opts.urgent !== false ? '<label class="sc-check"><input type="checkbox" id="sc-urgent"> Urgent (reaches phones at night too)</label>' : '')
      + '<button type="submit" class="sc-btn sc-primary sc-send">Send</button></div>'
      + '<p class="sc-muted sc-small">Messages go between staff only. Families never see them.</p></form>';
  }
  function readComposer() {
    var f = $('#sc-file') && $('#sc-file').files[0];
    return { body: ($('#sc-body') ? $('#sc-body').value : '').trim(), file: f || null, urgent: !!($('#sc-urgent') && $('#sc-urgent').checked) };
  }
  function submit(url, extra, after) {
    var c = readComposer(), btn = $('.sc-send');
    if (!c.body && !c.file && !(extra && extra.emptyOk)) { toast('Type a message or attach a file.', 'error'); return; }
    if (c.file && c.file.size > 10 * 1024 * 1024) { toast('That file is over 10MB.', 'error'); return; }
    btn.disabled = true;
    var fields = Object.assign({ body: c.body, urgent: c.urgent ? 'true' : undefined }, extra || {});
    delete fields.emptyOk;
    checkWorry(c.body).then(function (go) {
      if (!go) { btn.disabled = false; return; }
      return sendForm(url, fields, c.file).then(after, function (e) { toast(errText(e), 'error'); btn.disabled = false; });
    });
  }

  // ── List ────────────────────────────────────────────────────────────────────
  var ICON = { direct: '💬', group: '👥', announcement: '📣' };
  function rowHtml(t) {
    return '<li><button type="button" class="sc-thread' + (t.unread ? ' sc-unread' : '') + '" data-a="open" data-id="' + t.id + '">'
      + '<span class="sc-ico" aria-hidden="true">' + (t.pinned ? '📌' : ICON[t.kind]) + '</span>'
      + '<span class="sc-thread-b"><span class="sc-thread-t">' + (t.urgent && t.unread ? '<span class="sc-tag sc-tag-urgent">Urgent</span> ' : '') + esc(t.title) + '</span>'
      + '<span class="sc-thread-p">' + esc(t.preview || 'No messages yet') + '</span>'
      + (t.audience_label ? '<span class="sc-muted sc-small">To: ' + esc(t.audience_label) + (t.pinned ? ' · pinned' : '') + '</span>' : '') + '</span>'
      + '<span class="sc-thread-r"><span class="sc-muted sc-small">' + esc(when(t.last_message_at)) + '</span>'
      + (t.unread ? '<span class="sc-badge" aria-label="' + t.unread + ' unread">' + t.unread + '</span>' : '') + '</span></button></li>';
  }
  function showList() {
    var seq = ++drawSeq;
    view = { name: 'list' }; dropUrls();
    return get('/threads').then(function (list) {
      if (seq !== drawSeq) return;
      el.innerHTML = head('Staff messages', 'Signed in as ' + me.name)
        + '<div class="sc-acts sc-top"><button type="button" class="sc-btn sc-primary" data-a="new">✉️ New message</button>'
        + '<button type="button" class="sc-btn sc-primary" data-a="announce">📣 Announce</button>'
        + '<button type="button" class="sc-btn" data-a="group">👥 New group</button>'
        + (portal === 'seed' ? '<button type="button" class="sc-btn" data-a="push">🔔 Notify this phone</button>' : '')
        + (me.management ? '<button type="button" class="sc-btn" data-a="access">🔒 Open someone’s messages</button>' : '')
        + (me.management && portal === 'roost' ? '<button type="button" class="sc-btn" data-a="settings">⚙️ Settings</button>' : '')
        + '</div><p class="sc-muted sc-small" data-push-note></p>'
        + (list.length ? '<ul class="sc-list">' + list.map(rowHtml).join('') + '</ul>'
          : '<div class="sc-empty"><p>No staff messages yet.</p><p class="sc-muted">Send a colleague a message, or announce something to a room, the whole nursery or management.</p></div>')
        + '<div data-legacy></div>';
      legacy(seq);
    }, fatal);
  }
  function fatal(e) { el.innerHTML = head('Staff messages') + '<div class="sc-empty" role="alert"><p>' + esc(errText(e)) + '</p><button type="button" class="sc-btn" data-a="list">Try again</button></div>'; }

  // Older staff topics and replies to a colleague's outgoing email still live in the earlier store. Listed here so there is one place to look.
  function legacy(seq) {
    Wren.api('/api/messages/staff-threads').then(function (rows) {
      if (seq !== drawSeq || !Array.isArray(rows)) return;
      var old = rows.filter(function (t) { return t.recipient_type === 'staff_group'; });
      var box = $('[data-legacy]');
      if (!old.length || !box) return;
      box.innerHTML = '<h3 class="sc-h3">Staff topics, group broadcasts and email replies</h3><ul class="sc-list">' + old.map(function (t) {
        var n = parseInt(t.unread_count, 10) || 0;
        return '<li><button type="button" class="sc-thread' + (n ? ' sc-unread' : '') + '" data-a="old" data-id="' + Number(t.id) + '"><span class="sc-ico" aria-hidden="true">🗂️</span>'
          + '<span class="sc-thread-b"><span class="sc-thread-t">' + esc(t.subject || 'Staff topic') + '</span><span class="sc-thread-p">' + esc(t.last_message || '') + '</span></span>'
          + '<span class="sc-thread-r"><span class="sc-muted sc-small">' + esc(when(t.last_message_at)) + '</span>' + (n ? '<span class="sc-badge">' + n + '</span>' : '') + '</span></button></li>';
      }).join('') + '</ul>';
    }).catch(function () { /* none to show */ });
  }
  function showOld(id) {
    var seq = ++drawSeq; view = { name: 'old', id: id };
    Wren.api('/api/messages/staff-thread/' + id).then(function (d) {
      if (seq !== drawSeq) return;
      el.innerHTML = head((d.thread && d.thread.subject) || 'Staff topic', 'Earlier staff topic', true)
        + '<div class="sc-msgs">' + (d.messages || []).map(function (m) {
          return '<div class="sc-msg"><div class="sc-who">' + esc(m.staff_name || 'Staff') + ' · ' + esc(when(m.created_at)) + '</div><div class="sc-text">' + esc(m.body || '') + '</div></div>';
        }).join('') + '</div>'
        + '<form class="sc-compose" data-form="old"><label class="sc-lab" for="sc-body">Reply</label><textarea id="sc-body" rows="3" maxlength="4000"></textarea><div class="sc-row"><button type="submit" class="sc-btn sc-primary sc-send">Send</button></div></form>';
      Wren.api('/api/messages/thread/' + id + '/read', { method: 'POST' }).catch(function () {});
    }, fatal);
  }

  // ── One conversation ────────────────────────────────────────────────────────
  function msgsHtml(messages) {
    return messages.map(function (m) {
      var mine = m.sender_id === me.id, a = m.attachment;
      return '<div class="sc-msg' + (mine ? ' sc-mine' : '') + (m.urgent ? ' sc-urgent' : '') + '" data-msg="' + m.id + '"><div class="sc-who">' + esc(mine ? 'You' : m.sender_name) + ' · ' + esc(when(m.created_at))
        + (m.urgent ? ' <span class="sc-tag sc-tag-urgent">Urgent</span>' : '') + '</div>'
        + (m.body ? '<div class="sc-text">' + esc(m.body) + '</div>' : '')
        + (a ? (/^image\//.test(a.mime || '') ? '<button type="button" class="sc-att sc-att-img" data-a="file" data-file="' + esc(a.file) + '" data-img="1" aria-label="Open photo"><img alt="Attached photo"></button>'
          : '<button type="button" class="sc-btn sc-att" data-a="file" data-file="' + esc(a.file) + '">📄 ' + esc(a.name) + '</button>') : '') + '</div>';
    }).join('') || '<p class="sc-muted">No messages yet.</p>';
  }
  function loadImages(base) {
    el.querySelectorAll('.sc-att-img').forEach(function (b) {
      var img = b.querySelector('img'); if (img.getAttribute('src')) return;
      blobOf(base + encodeURIComponent(b.getAttribute('data-file'))).then(function (u) { img.src = u; }).catch(function () { b.textContent = 'Photo could not be loaded'; });
    });
  }
  function seenHtml(s) {
    if (!s) return '';
    var names = function (v) { return s.people.filter(function (p) { return p.seen === v; }).map(function (p) { return esc(p.name); }).join(', ') || 'nobody'; };
    return '<details class="sc-seen"><summary>Seen by ' + s.seen + ' of ' + s.of + '</summary><p><strong>Seen:</strong> ' + names(true) + '</p><p><strong>Not yet:</strong> ' + names(false) + '</p></details>';
  }
  function showThread(id) {
    var seq = ++drawSeq; dropUrls();
    view = { name: 'thread', id: Number(id), last: 0 };
    return get('/threads/' + Number(id)).then(function (d) {
      if (seq !== drawSeq) return;
      var t = d.thread;
      view.data = d; view.last = d.messages.length ? d.messages[d.messages.length - 1].id : 0;
      var sub = t.kind === 'announcement' ? 'Announcement to ' + t.audience_label : t.kind === 'group' ? d.members.map(function (m) { return m.name; }).join(', ') : 'Only the two of you can read this';
      el.innerHTML = head(t.title, sub, true)
        + '<div class="sc-acts">' + (t.can_pin ? '<button type="button" class="sc-btn" data-a="pin">' + (t.pinned ? 'Unpin' : '📌 Pin') + '</button>' : '')
        + (t.can_manage ? '<button type="button" class="sc-btn" data-a="manage">Change members</button>' : '')
        + (t.can_leave ? '<button type="button" class="sc-btn" data-a="leave">Leave group</button>' : '') + '</div>'
        + '<div data-seen>' + seenHtml(d.seen) + '</div>'
        + '<div class="sc-msgs" aria-live="polite">' + msgsHtml(d.messages) + '</div>'
        + (t.can_reply ? composer({ form: 'reply', label: 'Reply', rows: 3 }) : '');
      loadImages(A + '/threads/' + t.id + '/file/');
      post('/threads/' + t.id + '/read').then(refreshShellBadge, function () {});
    }, fatal);
  }
  function poll() {
    if (document.hidden || !el.isConnected) return;
    if (view.name === 'list') { if (!el.querySelector('.sc-over')) showList(); return; }
    if (view.name !== 'thread' || !view.data) return;
    var seq = drawSeq, id = view.id;
    get('/threads/' + id).then(function (d) {
      if (seq !== drawSeq) return;
      var last = d.messages.length ? d.messages[d.messages.length - 1].id : 0;
      var s = $('[data-seen]'); if (s && !(s.querySelector('details') || {}).open) s.innerHTML = seenHtml(d.seen);
      if (last === view.last) return;
      view.last = last; view.data = d;
      $('.sc-msgs').innerHTML = msgsHtml(d.messages);     // the composer is left alone: whatever is half typed stays
      loadImages(A + '/threads/' + id + '/file/');
      post('/threads/' + id + '/read').catch(function () {});
    }).catch(function () {});
  }
  function refreshShellBadge() { try { document.dispatchEvent(new CustomEvent('wren:staff-chat-read')); } catch (e) { /* old browser */ } }

  // ── New message / group / announcement ──────────────────────────────────────
  function showNew(toId) {
    ++drawSeq; view = { name: 'new' };
    el.innerHTML = head('New message', 'To one colleague', true) + '<div data-pick></div>';
    var box = $('[data-pick]');
    function pick(p) {
      view.to = p.id;
      box.innerHTML = '<p class="sc-to">To: <strong>' + esc(p.name) + '</strong> <button type="button" class="sc-btn" data-a="new">Change</button></p>' + composer({ form: 'direct', rows: 4 });
      $('#sc-body').focus();
    }
    var chosen = toId && me.team.filter(function (p) { return p.id === Number(toId); })[0];
    if (chosen) return pick(chosen);
    box.innerHTML = '<label class="sc-lab" for="sc-find">Who to?</label><input id="sc-find" type="search" placeholder="Search colleague…" autocomplete="off"><ul class="sc-list sc-people"></ul>';
    function draw(q) {
      var rows = me.team.filter(function (p) { return !q || (p.name + ' ' + p.role).toLowerCase().indexOf(q.toLowerCase()) !== -1; });
      box.querySelector('ul').innerHTML = rows.map(function (p) {
        return '<li><button type="button" class="sc-thread" data-a="pick" data-id="' + p.id + '"><span class="sc-thread-b"><span class="sc-thread-t">' + esc(p.name) + '</span></span><span class="sc-muted sc-small">' + esc(String(p.role).replace(/_/g, ' ')) + '</span></button></li>';
      }).join('') || '<li class="sc-muted">No matches.</li>';
    }
    view.pick = function (id) { pick(me.team.filter(function (p) { return p.id === id; })[0]); };
    $('#sc-find').addEventListener('input', function (e) { draw(e.target.value); });
    draw('');
  }
  function teamChecks(selected, name) {
    return '<fieldset class="sc-checks"><legend class="sc-lab">' + esc(name) + '</legend>' + me.team.map(function (p) {
      return '<label class="sc-check"><input type="checkbox" value="' + p.id + '"' + (selected.indexOf(p.id) !== -1 ? ' checked' : '') + '> ' + esc(p.name) + '</label>';
    }).join('') + '</fieldset>';
  }
  var ticked = function () { return Array.prototype.map.call(el.querySelectorAll('.sc-checks input:checked'), function (i) { return Number(i.value); }); };
  function showGroup() {
    ++drawSeq; view = { name: 'group' };
    el.innerHTML = head('New group', 'Only its members can read it', true)
      + '<label class="sc-lab" for="sc-name">Group name</label><input id="sc-name" maxlength="80" placeholder="e.g. Christmas show">'
      + teamChecks([], 'Members') + composer({ form: 'newgroup', label: 'First message (optional)', urgent: false });
  }
  function showManage() {
    var d = view.data, id = view.id; ++drawSeq; view = { name: 'manage', id: id, data: d };
    el.innerHTML = head('Change members', d.thread.title, true)
      + '<label class="sc-lab" for="sc-name">Group name</label><input id="sc-name" maxlength="80" value="' + esc(d.thread.title) + '">'
      + teamChecks(d.members.map(function (m) { return m.id; }), 'Members')
      + '<p class="sc-muted sc-small">Somebody you add sees messages from now on.</p><div class="sc-acts"><button type="button" class="sc-btn sc-primary" data-a="savegroup">Save</button></div>';
  }
  function showAnnounce() {
    ++drawSeq; view = { name: 'announce' };
    var mine = me.rooms.filter(function (r) { return r.id === me.room_id; })[0];
    var opts = (mine ? '<option value="room:' + mine.id + '">My room (' + esc(mine.name) + ')</option>' : '')
      + me.rooms.filter(function (r) { return !mine || r.id !== mine.id; }).map(function (r) { return '<option value="room:' + r.id + '">' + esc(r.name) + '</option>'; }).join('')
      + '<option value="nursery">Whole nursery</option><option value="management">Management only</option>';
    el.innerHTML = head('Announce', 'It lands in everybody’s messages', true)
      + '<label class="sc-lab" for="sc-aud">Who is it for?</label><select id="sc-aud">' + (mine ? '' : '<option value="">Choose…</option>') + opts + '</select>'
      + '<label class="sc-lab" for="sc-subj">Heading (optional)</label><input id="sc-subj" maxlength="120">'
      + composer({ form: 'announce', label: 'Announcement', rows: 5 });
  }

  // ── Management: logged access ───────────────────────────────────────────────
  function showAccess() {
    var seq = ++drawSeq; view = { name: 'access' };
    get('/access/log').then(function (log) {
      if (seq !== drawSeq) return;
      el.innerHTML = head('Open someone’s messages', 'Private messages. Every look is written down.', true)
        + '<form class="sc-compose" data-form="access"><label class="sc-lab" for="sc-subject">Whose messages?</label><select id="sc-subject"><option value="">Choose…</option>'
        + me.team.map(function (p) { return '<option value="' + p.id + '">' + esc(p.name) + '</option>'; }).join('') + '</select>'
        + '<label class="sc-lab" for="sc-reason">Why do you need to look?</label><textarea id="sc-reason" rows="3" maxlength="500"></textarea>'
        + '<div class="sc-row"><button type="submit" class="sc-btn sc-primary sc-send">Record the reason and open</button></div></form>'
        + '<h3 class="sc-h3">Access log</h3>' + (log.length ? '<ul class="sc-list">' + log.map(function (l) {
          return '<li class="sc-logrow"><strong>' + esc(l.requested_by) + '</strong> about <strong>' + esc(l.about) + '</strong> · ' + esc(when(l.created_at))
            + '<br><span>' + esc(l.reason) + '</span><br><span class="sc-muted sc-small">Conversations read: ' + l.conversations_read + '</span></li>';
        }).join('') + '</ul>' : '<p class="sc-muted">Nobody has asked to look.</p>');
    }, fatal);
  }
  function showAccessThreads(aid) {
    var seq = ++drawSeq; view = { name: 'accessthreads', access: aid };
    get('/access/' + aid + '/threads').then(function (d) {
      if (seq !== drawSeq) return;
      el.innerHTML = head('Their conversations', 'Open until ' + when(d.expires_at), true) + (d.threads.length ? '<ul class="sc-list">' + d.threads.map(function (t) {
        return '<li><button type="button" class="sc-thread" data-a="accessread" data-id="' + t.id + '"><span class="sc-ico" aria-hidden="true">' + ICON[t.kind] + '</span><span class="sc-thread-b"><span class="sc-thread-t">' + esc(t.title || t.members.join(', ')) + '</span>'
          + '<span class="sc-thread-p">' + esc(t.members.join(', ')) + ' · ' + t.messages + ' message(s)</span></span><span class="sc-muted sc-small">' + esc(when(t.last_message_at)) + '</span></button></li>';
      }).join('') + '</ul>' : '<p class="sc-muted">No private conversations.</p>');
    }, fatal);
  }
  function showAccessRead(aid, tid) {
    var seq = ++drawSeq; view = { name: 'accessread', access: aid, id: tid };
    get('/access/' + aid + '/threads/' + tid).then(function (d) {
      if (seq !== drawSeq) return;
      el.innerHTML = head(d.thread.title, 'Read only · logged · ' + d.members.map(function (m) { return m.name; }).join(', '))
        + '<div class="sc-acts"><button type="button" class="sc-btn" data-a="accessback">← Back to their conversations</button><button type="button" class="sc-btn" data-a="list">Close</button></div>'
        + '<div class="sc-msgs">' + msgsHtml(d.messages) + '</div>';
      loadImages(A + '/access/' + aid + '/threads/' + tid + '/file/');
    }, fatal);
  }
  function showSettings() {
    var seq = ++drawSeq; view = { name: 'settings' };
    get('/settings').then(function (s) {
      if (seq !== drawSeq) return;
      var people = [{ id: me.id, name: me.name + ' (you)' }].concat(me.team);
      el.innerHTML = head('Staff message settings', null, true)
        + '<fieldset class="sc-checks"><legend class="sc-lab">Who is “Management”</legend>' + people.map(function (p) {
          return '<label class="sc-check"><input type="checkbox" value="' + p.id + '"' + (s.management_ids.indexOf(p.id) !== -1 ? ' checked' : '') + '> ' + esc(p.name) + '</label>';
        }).join('') + '</fieldset>'
        + '<label class="sc-lab" for="sc-months">Keep staff messages for (months)</label><input id="sc-months" type="number" min="6" max="120" value="' + Number(s.retention_months) + '">'
        + '<label class="sc-check"><input type="checkbox" id="sc-del"' + (s.retention_delete ? ' checked' : '') + '> Delete messages older than that (cannot be undone)</label>'
        + '<div class="sc-acts"><button type="button" class="sc-btn sc-primary" data-a="savesettings">Save</button></div>';
    }, fatal);
  }

  // ── Phone notifications (Seed; the same sign-up as b712's rota one) ─────────
  function b64(s) { var raw = atob((s + '='.repeat((4 - s.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, function (c) { return c.charCodeAt(0); }); }
  function subscribe(btn) {
    var note = $('[data-push-note]');
    if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) { note.textContent = 'To get messages on this phone, add Seed to the home screen first and open it from there.'; return; }
    btn.disabled = true;
    navigator.serviceWorker.register('/sw.js', { scope: '/' })
      .then(function () { return Notification.requestPermission(); })
      .then(function (p) { if (p !== 'granted') throw new Error('Notifications were not allowed.'); return navigator.serviceWorker.ready; })
      .then(function (reg) {
        return reg.pushManager.getSubscription().then(function (s) {
          return s || Wren.api('/api/notifications/vapid-public-key').then(function (k) {
            if (!k || !k.key) throw new Error('Notifications are not set up on this server.');
            return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(k.key) });
          });
        });
      })
      .then(function (sub) { return Wren.api('/api/notifications/push-subscribe', { method: 'POST', body: { subscription: sub, user_agent: navigator.userAgent } }); })
      .then(function () { note.textContent = 'This phone is set up. Nothing arrives between 8pm and 7am unless management marks it urgent.'; })
      .catch(function (e) { note.textContent = errText(e); btn.disabled = false; });
  }

  // ── Events ──────────────────────────────────────────────────────────────────
  function onClick(e) {
    var b = e.target.closest('[data-a]'); if (!b || !el.contains(b)) return;
    var a = b.getAttribute('data-a'), id = Number(b.getAttribute('data-id'));
    if (a === 'list') showList();
    else if (a === 'open') showThread(id);
    else if (a === 'old') showOld(id);
    else if (a === 'new') showNew();
    else if (a === 'pick') view.pick(id);
    else if (a === 'group') showGroup();
    else if (a === 'announce') showAnnounce();
    else if (a === 'push') subscribe(b);
    else if (a === 'access') showAccess();
    else if (a === 'accessread') showAccessRead(view.access, id);
    else if (a === 'accessback') showAccessThreads(view.access);
    else if (a === 'settings') showSettings();
    else if (a === 'manage') showManage();
    else if (a === 'pin') post('/threads/' + view.id + '/pin', { pinned: !view.data.thread.pinned }).then(function () { showThread(view.id); }, function (x) { toast(errText(x), 'error'); });
    else if (a === 'leave') { if (window.confirm('Leave this group? You will stop seeing it.')) post('/threads/' + view.id + '/leave').then(showList, function (x) { toast(errText(x), 'error'); }); }
    else if (a === 'savegroup') {
      var now = ticked(), was = view.data.members.map(function (m) { return m.id; }).filter(function (i) { return i !== me.id; }), gid = view.id;
      post('/threads/' + gid + '/members', { name: $('#sc-name').value, add: now.filter(function (i) { return was.indexOf(i) === -1; }), remove: was.filter(function (i) { return now.indexOf(i) === -1; }) })
        .then(function () { showThread(gid); }, function (x) { toast(errText(x), 'error'); });
    } else if (a === 'savesettings') {
      var del = $('#sc-del').checked;
      if (del && !window.confirm('Delete staff messages older than ' + $('#sc-months').value + ' months, from now on? This cannot be undone.')) return;
      post('/settings', { management_ids: ticked(), retention_months: Number($('#sc-months').value), retention_delete: del }, 'PUT')
        .then(function () { toast('Saved', 'success'); loadMe().then(showList); }, function (x) { toast(errText(x), 'error'); });
    } else if (a === 'file') {
      var base = view.name === 'accessread' ? A + '/access/' + view.access + '/threads/' + view.id + '/file/' : A + '/threads/' + view.id + '/file/';
      blobOf(base + encodeURIComponent(b.getAttribute('data-file'))).then(function (u) {
        var l = document.createElement('a'); l.href = u; l.target = '_blank'; l.rel = 'noopener';
        if (!b.getAttribute('data-img')) l.download = b.getAttribute('data-file');
        document.body.appendChild(l); l.click(); l.remove();
      }).catch(function (x) { toast(errText(x), 'error'); });
    }
  }
  function onSubmit(e) {
    var f = e.target.closest('form[data-form]'); if (!f) return;
    e.preventDefault();
    var kind = f.getAttribute('data-form');
    var open = function (r) { toast('Sent', 'success'); showThread(r.thread_id); };
    if (kind === 'reply') submit('/threads/' + view.id + '/messages', null, open);
    else if (kind === 'direct') submit('/direct', { staff_id: view.to }, open);
    else if (kind === 'newgroup') {
      var name = $('#sc-name').value.trim(), ids = ticked();
      if (!name) return toast('Give the group a name.', 'error');
      if (!ids.length) return toast('Choose at least one other person.', 'error');
      submit('/groups', { name: name, member_ids: JSON.stringify(ids), emptyOk: true }, open);
    } else if (kind === 'announce') {
      var aud = $('#sc-aud').value.split(':');
      if (!aud[0]) return toast('Choose who it is for.', 'error');
      submit('/announce', { audience: aud[0], room_id: aud[1], subject: $('#sc-subj').value.trim() }, function (r) { toast('Announced to ' + r.audience_label + ' (' + r.sent_to + ')', 'success'); showThread(r.thread_id); });
    } else if (kind === 'old') {
      var body = $('#sc-body').value.trim(), oid = view.id; if (!body) return;
      checkWorry(body).then(function (go) {
        if (go) Wren.api('/api/messages/thread/' + oid + '/reply', { method: 'POST', body: { body: body } }).then(function () { showOld(oid); }, function (x) { toast(errText(x), 'error'); });
      });
    } else if (kind === 'access') {
      var sid = Number($('#sc-subject').value);
      if (!sid) return toast('Choose whose messages.', 'error');
      post('/access', { staff_id: sid, reason: $('#sc-reason').value }).then(function (r) { showAccessThreads(r.id); }, function (x) { toast(errText(x), 'error'); });
    }
  }
  function onChange(e) { if (e.target.id === 'sc-file') $('#sc-file-name').textContent = e.target.files[0] ? e.target.files[0].name : ''; }

  function loadMe() { return get('/me').then(function (m) { me = m; }); }
  function mount(target) {
    el = target; portal = el.getAttribute('data-staff-chat') || 'seed';
    el.classList.add('sc');
    el.addEventListener('click', onClick);
    el.addEventListener('submit', onSubmit);
    el.addEventListener('change', onChange);
    el.innerHTML = '<p class="sc-muted sc-empty">Loading…</p>';
    loadMe().then(function () {
      var t = Number(params.get('t') || params.get('thread')), to = Number(params.get('to')), old = Number(params.get('staffThread'));
      if (t) showThread(t); else if (to) showNew(to); else if (old) showOld(old); else showList();
      if (!timer) timer = setInterval(poll, 30000);
    }, fatal);
  }

  window.WrenStaffChat = { mount: mount };
  function boot() { var t = document.querySelector('[data-staff-chat]'); if (t && !t.classList.contains('sc')) mount(t); }
  document.addEventListener('wren:ready', boot);
  if (window._wrenReady) boot();
}());
