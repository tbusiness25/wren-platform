(function () {
  'use strict';
  if (window.WrenChildMessages) return;

  var FAMILY_FIELD_LABELS = {
    parent_1_phone: 'Parent 1 phone', parent_2_phone: 'Parent 2 phone', parent_2_email: 'Parent 2 email',
    address_line1: 'Address', address_line2: 'Address (line 2)', postcode: 'Postcode', town: 'Town', parent_phone: 'Phone'
  };

  var CSS = '' +
    '.wcm{display:flex;flex-direction:column;gap:12px;min-width:0}' +
    '.wcm-head{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}' +
    '.wcm-head h3{margin:0;font-size:1rem;color:var(--c-text)}' +
    '.wcm-sub{font-size:.8rem;color:var(--c-muted);margin:2px 0 0}' +
    '.wcm-btn{display:inline-flex;align-items:center;gap:6px;min-height:40px;padding:8px 14px;border-radius:10px;border:1px solid var(--c-border-strong);background:var(--c-surface-2);color:var(--c-text);font-weight:700;cursor:pointer;font:inherit;font-weight:700}' +
    '.wcm-btn.primary{background:var(--c-blue);border-color:var(--c-blue);color:var(--c-on-blue)}' +
    '.wcm-btn[disabled]{opacity:.55;cursor:not-allowed}' +
    '.wcm-bar{display:flex;gap:8px;flex-wrap:wrap}' +
    '.wcm-bar input,.wcm-bar select,.wcm-form input,.wcm-form select,.wcm-form textarea,.wcm-reply textarea{background:var(--c-surface-2);border:1px solid var(--c-border-strong);border-radius:10px;color:var(--c-text);padding:9px 10px;font:inherit;min-height:40px}' +
    '.wcm-bar input{flex:1;min-width:180px}' +
    '.wcm-form{display:grid;gap:10px;background:var(--c-surface);border:1px solid var(--c-border);border-radius:14px;padding:14px}' +
    '.wcm-form label{font-size:.74rem;font-weight:700;color:var(--c-muted);display:block;margin-bottom:4px;text-transform:uppercase;letter-spacing:.04em}' +
    '.wcm-form textarea,.wcm-reply textarea{min-height:110px;resize:vertical;width:100%}' +
    '.wcm-form input,.wcm-form select{width:100%}' +
    '.wcm-hint{font-size:.78rem;color:var(--c-muted)}' +
    '.wcm-list{display:grid;grid-template-columns:minmax(0,1fr);gap:6px}' +
    '.wcm-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center;padding:10px 12px;border-radius:12px;background:var(--c-surface);border:1px solid var(--c-border);cursor:pointer;text-align:left;width:100%;color:var(--c-text);font:inherit}' +
    '.wcm-row:hover{border-color:var(--c-blue)}' +
    '.wcm-row b{display:block;font-size:.9rem}' +
    '.wcm-row .p{display:block;font-size:.82rem;color:var(--c-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}' +
    '.wcm-row .r{display:flex;flex-direction:column;align-items:flex-end;gap:4px;font-size:.75rem;color:var(--c-muted);white-space:nowrap}' +
    '.wcm-badge{background:var(--c-blue);color:var(--c-on-blue);border-radius:999px;padding:1px 8px;font-weight:800;font-size:.72rem}' +
    '.wcm-empty{color:var(--c-muted);font-size:.86rem;padding:14px;text-align:center}' +
    '.wcm-thread{display:flex;flex-direction:column;gap:8px;max-height:460px;overflow-y:auto;padding:4px 2px}' +
    '.wcm-msg{max-width:78%;display:flex;flex-direction:column;gap:2px}' +
    '.wcm-msg.staff{align-self:flex-end;align-items:flex-end}' +
    '.wcm-msg .b{padding:9px 12px;border-radius:14px;font-size:.9rem;white-space:pre-wrap;word-break:break-word}' +
    '.wcm-msg.staff .b{background:var(--c-blue-soft);border:1px solid var(--c-blue)}' +
    '.wcm-msg.parent .b{background:var(--c-surface-2);border:1px solid var(--c-border)}' +
    '.wcm-msg .m{font-size:.72rem;color:var(--c-muted)}' +
    '.wcm-reply{display:grid;gap:8px}' +
    /* b585 — the merged conversation timeline, summary and ask panel */
    '.wcm-summary{display:grid;gap:8px;background:var(--c-surface);border:1px solid var(--c-border);border-radius:14px;padding:14px}' +
    '.wcm-summary h3{margin:0;font-size:.95rem;color:var(--c-text)}' +
    '.wcm-summary p{margin:0;font-size:.88rem;white-space:pre-wrap;color:var(--c-text)}' +
    '.wcm-ask{display:grid;gap:8px;background:var(--c-surface);border:1px solid var(--c-border);border-radius:14px;padding:14px}' +
    '.wcm-ask-row{display:flex;gap:8px;flex-wrap:wrap}' +
    '.wcm-ask-row input{flex:1;min-width:180px}' +
    '.wcm-ask-ans{font-size:.88rem;white-space:pre-wrap;background:var(--c-surface-2);border:1px solid var(--c-border);border-radius:10px;padding:10px 12px}' +
    '.wcm-cites{font-size:.74rem;color:var(--c-muted)}' +
    '.wcm-timeline{display:flex;flex-direction:column;gap:8px;max-height:520px;overflow-y:auto;padding:4px 2px;scroll-behavior:smooth}' +
    '.wcm-tl-row{display:grid;gap:4px;text-align:left;width:100%;padding:10px 12px;border-radius:12px;background:var(--c-surface);border:1px solid var(--c-border);color:var(--c-text);font:inherit;cursor:pointer}' +
    '.wcm-tl-row:hover{border-color:var(--c-blue)}' +
    '.wcm-tl-top{display:flex;justify-content:space-between;gap:10px;align-items:baseline}' +
    '.wcm-tl-from{font-weight:700;font-size:.86rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '.wcm-tl-when{font-size:.72rem;color:var(--c-muted);white-space:nowrap}' +
    '.wcm-tl-badge{display:inline-flex;align-items:center;border-radius:999px;padding:1px 9px;font-size:.68rem;font-weight:800;text-transform:uppercase;letter-spacing:.03em}' +
    '.wcm-tl-badge.msg{background:var(--c-blue-soft,var(--c-surface-2));color:var(--c-blue)}' +
    '.wcm-tl-badge.eml{background:var(--c-surface-2);color:var(--c-muted)}' +
    '.wcm-tl-badge.call{background:var(--c-ok-soft,var(--c-surface-2));color:var(--c-ok)}' +
    '.wcm-parent-links a:hover{border-color:var(--c-blue)}' +
    '.wcm-tl-subj{font-size:.84rem}' +
    '.wcm-tl-gist{font-size:.8rem;color:var(--c-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '.wcm-tl-body{font-size:.84rem;white-space:pre-wrap;padding-top:4px;border-top:1px solid var(--c-border);margin-top:4px}' +
    '.wcm-tl-attach{font-size:.72rem;color:var(--c-muted)}' +
    '.wcm-jump{position:sticky;bottom:0;align-self:center}';

  function css() {
    if (document.getElementById('wcm-css')) return;
    var s = document.createElement('style'); s.id = 'wcm-css'; s.textContent = CSS; document.head.appendChild(s);
  }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
  function when(ts) {
    if (!ts) return '';
    var d = new Date(ts), now = new Date(), mins = Math.round((now - d) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + 'm ago';
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }
  function toast(msg, kind) {
    if (window.Wren && Wren.toast) Wren.toast(msg, kind || 'info');
  }
  async function api(path, opts) {
    opts = opts || {};
    var token = null;
    try { token = sessionStorage.getItem('wrenToken'); } catch (_) {}
    var res = await fetch(path, {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: Object.assign({ Authorization: 'Bearer ' + (token || '') }, opts.body ? { 'Content-Type': 'application/json' } : {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    var data = null;
    try { data = await res.json(); } catch (_) {}
    if (!res.ok) throw new Error((data && (data.message || data.error)) || ('HTTP ' + res.status));
    return data;
  }

  function mount(target, opts) {
    css();
    var el = typeof target === 'string' ? document.querySelector(target) : target;
    if (!el) return null;
    opts = opts || {};
    var childId = opts.childId ? Number(opts.childId) : null;
    var state = {
      threads: [], q: '', unread: false, recipients: null, timeline: [],
      // b589 — ported from the Comms → Inbox tab's family-thread view, which
      // duplicated this panel: "needs approval" (pending photo review) and the
      // isManager check that gates the approve/reject buttons below.
      needsApproval: false, pendingThreadIds: null,
      isManager: ['manager', 'deputy_manager', 'admin'].indexOf((window.Wren && Wren.user && Wren.user.role) || '') !== -1,
    };

    function shell() {
      el.innerHTML =
        '<div class="wcm">' +
          '<div class="wcm-head"><div><h3>' + (childId ? 'Messages with ' + esc(opts.childName ? opts.childName + "'s family" : 'the family') : 'Parent messages') + '</h3>' +
          '<p class="wcm-sub">' + (childId
            ? 'Wren messages and the family’s emails, together, oldest first.'
            : 'Parents see these in the parent app, and by email if they have chosen email.') + '</p></div>' +
          '<button class="wcm-btn primary" type="button" data-wcm="new">New message</button></div>' +
          '<div data-wcm="compose" hidden></div>' +
          (childId ? '<div data-wcm="family-notes" hidden></div>' : '') +
          (childId ? '<div data-wcm="summary"></div>' : '') +
          (childId ? '<div data-wcm="ask"></div>' : '') +
          (childId ? '' : '<div class="wcm-bar"><input type="search" data-wcm="q" placeholder="Search by child or subject" aria-label="Search messages">' +
            '<select data-wcm="filter" aria-label="Filter"><option value="">All threads</option><option value="unread">Unread only</option><option value="needs_approval">Needs approval</option></select></div>') +
          (childId ? '<div class="wcm-head" style="margin:4px 0 0"><h3 style="font-size:.95rem;margin:0">Conversation</h3>' +
            '<button class="wcm-btn small" type="button" data-wcm="jump">Back to newest \u2191</button></div>' : '') +
          '<div data-wcm="body"><div class="wcm-empty">Loading\u2026</div></div>' +
        '</div>';
      el.querySelector('[data-wcm="new"]').addEventListener('click', compose);
      var q = el.querySelector('[data-wcm="q"]'), f = el.querySelector('[data-wcm="filter"]');
      if (q) q.addEventListener('input', function () { state.q = q.value.toLowerCase(); renderList(); });
      if (f) f.addEventListener('change', function () {
        state.unread = f.value === 'unread';
        state.needsApproval = f.value === 'needs_approval';
        if (state.needsApproval && !state.pendingThreadIds) loadPendingApprovals().then(renderList);
        else renderList();
      });
      var jump = el.querySelector('[data-wcm="jump"]');
      if (jump) jump.addEventListener('click', jumpToLatest);
    }

    function jumpToLatest() {
      var tl = el.querySelector('[data-wcm="timeline"]');
      if (tl) tl.scrollTop = 0; // 30 Nov: newest is at the top now
    }

    async function loadList() {
      var body = el.querySelector('[data-wcm="body"]');
      body.innerHTML = '<div class="wcm-empty">Loading\u2026</div>';
      try {
        var d = await api('/api/comms/messages?page=1' + (childId ? '&child_id=' + childId : ''));
        state.threads = (d && d.threads) || [];
        renderList();
      } catch (e) {
        body.innerHTML = '<div class="wcm-empty">Could not load messages: ' + esc(e.message) + '</div>';
      }
    }

    // b589 \u2014 ported from the Comms \u2192 Inbox tab's "Flagged for review" filter.
    // Manager/deputy/admin only; a 403 for anyone else just means no flagged
    // badges, same graceful degrade loadFamilyNotes() already uses below.
    // Keeps the FULL rows (not just thread ids): GET /api/messages/thread/:id
    // (which openThread() uses) hides a pending_review message from everyone
    // but its own sender (src/routes/messages.js VISIBLE_SQL) \u2014 a real,
    // pre-existing gap discovered while building this filter (see NOTES for
    // b589) \u2014 so approving/rejecting has to happen right here, from the one
    // place that already has full row data for a reviewer: pending-photos.
    async function loadPendingApprovals() {
      try {
        state.pendingMessages = ((await api('/api/messages/pending-photos')) || []).filter(function (m) { return !m.ai_draft; });
      } catch (e) { state.pendingMessages = []; }
      state.pendingThreadIds = {};
      state.pendingMessages.forEach(function (m) { state.pendingThreadIds[m.thread_id] = true; });
    }

    async function reviewPendingMessage(msgId, decision) {
      var reason;
      if (decision === 'rejected') reason = prompt('Reason for rejecting (shown to the staff member):') || '';
      try {
        await api('/api/messages/message/' + msgId + '/review', {
          method: 'POST', body: reason !== undefined ? { decision: decision, reason: reason } : { decision: decision },
        });
        toast(decision === 'approved' ? 'Approved \u2014 delivered' : 'Rejected', decision === 'approved' ? 'success' : 'info');
        await loadPendingApprovals();
        renderList();
      } catch (e) { toast('Could not review: ' + e.message, 'error'); }
    }

    function renderList() {
      var body = el.querySelector('[data-wcm="body"]');
      if (state.needsApproval) {
        var pending = (state.pendingMessages || []).filter(function (m) {
          return !state.q || ((m.child_name || '') + ' ' + (m.subject || '')).toLowerCase().indexOf(state.q) !== -1;
        });
        if (!pending.length) { body.innerHTML = '<div class="wcm-empty">Nothing awaiting approval.</div>'; return; }
        body.innerHTML = '<div class="wcm-list">' + pending.map(function (m) {
          var photo = m.attachment_path
            ? (/pdf/i.test(m.attachment_mime || '')
                ? '<a href="' + esc(m.attachment_path) + '" target="_blank" rel="noopener" style="display:inline-flex;gap:6px;margin-top:6px;color:var(--c-blue);font-size:.78rem">\ud83d\udcc4 View PDF</a>'
                : '<img src="' + esc(m.attachment_path) + '" style="max-width:220px;border-radius:8px;margin-top:6px;display:block" alt="attachment" data-h-error="87f2c.1">')
            : '';
          return '<div class="wcm-row" style="cursor:default;display:block"><div style="display:flex;justify-content:space-between;gap:10px"><b>'
            + esc((m.child_name || 'No child') + ' \u00b7 ' + (m.subject || 'Message')) + '</b>'
            + '<span class="r">' + esc(when(m.created_at)) + '</span></div>'
            + '<div class="p" style="white-space:normal">' + esc(m.body || '') + '</div>' + photo
            + '<div class="wcm-bar" style="margin-top:8px">'
            + '<button class="wcm-btn small primary" type="button" data-pending-review="approved" data-msg-id="' + m.id + '">\u2705 Approve</button>'
            + '<button class="wcm-btn small" type="button" data-pending-review="rejected" data-msg-id="' + m.id + '" style="color:var(--c-danger)">\u2715 Reject</button>'
            + '</div></div>';
        }).join('') + '</div>';
        body.querySelectorAll('[data-pending-review]').forEach(function (b) {
          b.addEventListener('click', function () { reviewPendingMessage(b.getAttribute('data-msg-id'), b.getAttribute('data-pending-review')); });
        });
        return;
      }
      var rows = state.threads.filter(function (t) {
        if (state.unread && !(parseInt(t.unread_count, 10) > 0)) return false;
        if (state.q && ((t.child_name || '') + ' ' + (t.subject || '')).toLowerCase().indexOf(state.q) === -1) return false;
        return true;
      });
      if (!rows.length) {
        body.innerHTML = '<div class="wcm-empty">' + (state.threads.length ? 'No threads match.' : 'No messages yet. Press New message to start one.') + '</div>';
        return;
      }
      body.innerHTML = '<div class="wcm-list">' + rows.map(function (t) {
        var un = parseInt(t.unread_count, 10) || 0;
        var flagged = !!(state.pendingThreadIds && state.pendingThreadIds[t.id]);
        var who = t.last_sender_type === 'parent' ? 'Parent: ' : 'Us: ';
        return '<button class="wcm-row" type="button" data-thread="' + t.id + '"><span style="min-width:0"><b>' +
          esc(childId ? (t.subject || 'Message') : (t.child_name || 'No child') + ' \u00b7 ' + (t.subject || 'Message')) + '</b>' +
          '<span class="p">' + esc(who + (t.last_body || '').slice(0, 120)) + '</span></span>' +
          '<span class="r">' + esc(when(t.last_message_at))
          + (flagged ? '<span class="wcm-badge" style="background:var(--c-warn)">needs approval</span>' : '')
          + (un ? '<span class="wcm-badge">' + un + ' new</span>' : '') + '</span></button>';
      }).join('') + '</div>';
      body.querySelectorAll('[data-thread]').forEach(function (b) {
        b.addEventListener('click', function () { openThread(Number(b.getAttribute('data-thread'))); });
      });
    }

    async function openThread(id) {
      var body = el.querySelector('[data-wcm="body"]');
      body.innerHTML = '<div class="wcm-empty">Loading\u2026</div>';
      try {
        var d = await api('/api/messages/thread/' + id);
        api('/api/messages/thread/' + id + '/read', { method: 'POST' }).catch(function () {});
        var msgs = (d && d.messages) || [];
        var t = (d && d.thread) || {};
        var parentMsg = msgs.filter(function (m) { return m.sender_type === 'parent' && m.parent_email; })[0];
        var parentEmail = parentMsg ? parentMsg.parent_email : null;
        body.innerHTML =
          '<div class="wcm-head"><button class="wcm-btn" type="button" data-wcm="back">&larr; All messages</button>' +
          '<span class="wcm-hint">' + esc(t.subject || 'Message') + '</span>' +
          // b589 \u2014 block parent / archive thread, ported from the Comms \u2192 Inbox
          // tab's family-thread view. That old UI showed both to anyone viewing
          // the thread and let the server's own manager-only gate reject the
          // attempt (POST /api/messages/blocks, /thread/:id/archive) \u2014 carried
          // over as-is rather than adding a narrower client-side check that
          // would take the button away from someone the server would allow.
          (parentEmail ? '<button class="wcm-btn small" type="button" data-wcm="block-parent" style="color:var(--c-danger)">\ud83d\udeab Block parent</button>' : '') +
          '<button class="wcm-btn small" type="button" data-wcm="archive-thread">Archive thread</button>' +
          '</div>' +
          '<div class="wcm-thread" data-wcm="thread">' + (msgs.length ? msgs.slice().reverse().map(function (m) { /* 30 Nov (the owner): newest at the top */
            var staff = m.sender_type === 'staff';
            var flags = [];
            if (m.pending_review && m.review_decision !== 'pending') flags.push('awaiting review');
            if (m.held_until && new Date(m.held_until) > new Date()) flags.push('sending shortly');
            if (m.retracted_at) flags.push('withdrawn');
            var needsReview = m.pending_review && m.review_decision === 'pending' && !m.ai_draft;
            var photo = m.attachment_path
              ? (/pdf/i.test(m.attachment_mime || '')
                  ? '<a href="' + esc(m.attachment_path) + '" target="_blank" rel="noopener" style="display:inline-flex;gap:6px;margin-top:6px;color:var(--c-blue);font-size:.78rem">\ud83d\udcc4 View PDF</a>'
                  : '<img src="' + esc(m.attachment_path) + '" style="max-width:220px;border-radius:8px;margin-top:6px;display:block" alt="attachment" data-h-error="87f2c.1">')
              : '';
            var reviewBlock = needsReview
              ? '<div class="m" style="color:var(--c-warn)">\u23f3 Photo pending manager review' + (state.isManager ? '' : ' \u2014 manager sign-off required')
                + (state.isManager
                    ? '<div class="wcm-bar" style="margin-top:4px"><button class="wcm-btn small primary" type="button" data-wcm-review="approved" data-msg-id="' + m.id + '">\u2705 Approve</button>'
                      + '<button class="wcm-btn small" type="button" data-wcm-review="rejected" data-msg-id="' + m.id + '" style="color:var(--c-danger)">\u2715 Reject</button></div>'
                    : '')
                + '</div>'
              : '';
            return '<div class="wcm-msg ' + (staff ? 'staff' : 'parent') + '"><div class="b">' + esc(m.body) + photo + '</div>' +
              reviewBlock +
              '<div class="m">' + esc(staff ? (m.staff_name || 'Nursery') : 'Parent') + ' \u00b7 ' + esc(when(m.created_at)) + (flags.length ? ' \u00b7 ' + esc(flags.join(', ')) : '') + '</div></div>';
          }).join('') : '<div class="wcm-empty">No messages in this thread.</div>') + '</div>' +
          '<div class="wcm-reply"><label class="wcm-hint" for="wcm-reply-' + id + '">Reply</label>' +
          '<textarea id="wcm-reply-' + id + '" data-wcm="reply" placeholder="Write your reply"></textarea>' +
          '<div class="wcm-bar"><button class="wcm-btn primary" type="button" data-wcm="send">Send reply</button></div></div>';
        var th = body.querySelector('[data-wcm="thread"]'); th.scrollTop = 0;
        body.querySelector('[data-wcm="back"]').addEventListener('click', childId ? loadTimeline : loadList);
        body.querySelector('[data-wcm="send"]').addEventListener('click', async function (ev) {
          var btn = ev.currentTarget, ta = body.querySelector('[data-wcm="reply"]');
          var text = (ta.value || '').trim();
          if (!text) { ta.focus(); return; }
          btn.disabled = true; btn.textContent = 'Sending\u2026';
          try {
            await api('/api/messages/thread/' + id + '/reply', { method: 'POST', body: { body: text } });
            toast('Reply sent', 'success');
            openThread(id);
          } catch (e) {
            toast('Could not send: ' + e.message, 'error');
            btn.disabled = false; btn.textContent = 'Send reply';
          }
        });
        var blockBtn = body.querySelector('[data-wcm="block-parent"]');
        if (blockBtn) blockBtn.addEventListener('click', async function () {
          if (!confirm('Block ' + parentEmail + ' from messaging?')) return;
          try {
            var reason = prompt('Reason (optional):') || '';
            await api('/api/messages/blocks', { method: 'POST', body: { parent_email: parentEmail, reason: reason } });
            toast('Parent blocked from messaging', 'info');
          } catch (e) { toast('Could not block: ' + e.message, 'error'); }
        });
        var archiveBtn = body.querySelector('[data-wcm="archive-thread"]');
        if (archiveBtn) archiveBtn.addEventListener('click', async function () {
          try {
            await api('/api/messages/thread/' + id + '/archive', { method: 'POST' });
            toast('Archived', 'info');
            childId ? loadTimeline() : loadList();
          } catch (e) { toast('Could not archive: ' + e.message, 'error'); }
        });
        body.querySelectorAll('[data-wcm-review]').forEach(function (b) {
          b.addEventListener('click', async function () {
            var decision = b.getAttribute('data-wcm-review');
            var reason;
            if (decision === 'rejected') reason = prompt('Reason for rejecting (shown to the staff member):') || '';
            try {
              await api('/api/messages/message/' + b.getAttribute('data-msg-id') + '/review', {
                method: 'POST', body: reason !== undefined ? { decision: decision, reason: reason } : { decision: decision },
              });
              toast(decision === 'approved' ? 'Approved \u2014 delivered' : 'Rejected', decision === 'approved' ? 'success' : 'info');
              openThread(id);
            } catch (e) { toast('Could not review: ' + e.message, 'error'); }
          });
        });
      } catch (e) {
        body.innerHTML = '<div class="wcm-empty">Could not open this thread: ' + esc(e.message) + '</div>';
      }
    }

    async function compose() {
      var box = el.querySelector('[data-wcm="compose"]');
      if (!box.hidden) { box.hidden = true; return; }
      var pick = '';
      if (!childId) {
        if (!state.recipients) {
          try { state.recipients = ((await api('/api/messages/recipients')) || {}).parents || []; }
          catch (e) { toast('Could not load families: ' + e.message, 'error'); return; }
        }
        pick = '<div><label for="wcm-child">Child</label><select id="wcm-child" data-wcm="child"><option value="">Choose a child</option>' +
          state.recipients.map(function (r) { return '<option value="' + r.child_id + '">' + esc(r.child_name) + '</option>'; }).join('') +
          '</select><div class="wcm-hint">Only children with a parent email on file are listed.</div></div>';
      }
      box.innerHTML = '<div class="wcm-form">' + pick +
        '<div><label for="wcm-subject">Subject</label><input id="wcm-subject" data-wcm="subject" maxlength="140" placeholder="e.g. Tomorrow\u2019s outing"></div>' +
        '<div><label for="wcm-body">Message</label><textarea id="wcm-body" data-wcm="text" placeholder="Write your message"></textarea></div>' +
        '<div class="wcm-bar"><button class="wcm-btn primary" type="button" data-wcm="go">Send to parents</button><button class="wcm-btn" type="button" data-wcm="cancel">Cancel</button></div></div>';
      box.hidden = false;
      box.querySelector('[data-wcm="cancel"]').addEventListener('click', function () { box.hidden = true; });
      box.querySelector('[data-wcm="go"]').addEventListener('click', async function (ev) {
        var btn = ev.currentTarget;
        var cid = childId || Number((box.querySelector('[data-wcm="child"]') || {}).value || 0);
        var subject = (box.querySelector('[data-wcm="subject"]').value || '').trim();
        var text = (box.querySelector('[data-wcm="text"]').value || '').trim();
        if (!cid) { toast('Choose a child first', 'error'); return; }
        if (!text) { toast('Write a message first', 'error'); return; }
        btn.disabled = true; btn.textContent = 'Sending\u2026';
        try {
          var t = await api('/api/messages/thread', { method: 'POST', body: { child_id: cid, subject: subject || 'Message from Your Nursery', body: text } });
          toast('Message sent', 'success');
          box.hidden = true;
          if (t && t.id) openThread(t.id); else if (childId) loadTimeline(); else loadList();
        } catch (e) {
          toast('Could not send: ' + e.message, 'error');
          btn.disabled = false; btn.textContent = 'Send to parents';
        }
      });
    }

    // b585 — the merged conversation: Wren messages + this family's emails
    // (GET /api/comms/child-conversation/:childId), oldest first. Click a
    // message row to open & reply in that thread (openThread, unchanged below);
    // click an email row to read its body inline, the same on-demand fetch
    // loadEmails() used to do.
    // b593 — the row markup (badges incl. EyLog/held/status, call rows) now
    // lives in public/js/wren-comms-timeline.js, shared with parent-profile.html,
    // so the two profiles never show a message differently. Loaded on demand.
    function ensureTimelineLib() {
      if (window.WrenCommsTimeline) return Promise.resolve();
      if (window._wcmTimelineLibPromise) return window._wcmTimelineLibPromise;
      window._wcmTimelineLibPromise = new Promise(function (resolve) {
        var sc = document.createElement('script');
        sc.src = '/js/wren-comms-timeline.js?v=20261130';
        sc.onload = resolve;
        sc.onerror = resolve; // never block the panel on a failed load
        document.head.appendChild(sc);
      });
      return window._wcmTimelineLibPromise;
    }

    async function loadTimeline() {
      var body = el.querySelector('[data-wcm="body"]');
      body.innerHTML = '<div class="wcm-empty">Loading…</div>';
      try {
        await ensureTimelineLib();
        var d = await api('/api/comms/child-conversation/' + childId);
        state.timeline = (d && d.items) || [];
        state.parents = (d && d.parents) || [];
        renderTimeline();
      } catch (e) {
        body.innerHTML = '<div class="wcm-empty">Could not load the conversation: ' + esc(e.message) + '</div>';
      }
    }

    function renderTimeline() {
      var body = el.querySelector('[data-wcm="body"]');
      var items = state.timeline || [];
      var parentLinks = (window.WrenCommsTimeline && window.WrenCommsTimeline.renderParentLinks(state.parents)) || '';
      if (!items.length) {
        body.innerHTML = parentLinks + '<div class="wcm-empty">No messages or emails yet. Press New message to start one.</div>';
        return;
      }
      var rows = (window.WrenCommsTimeline && window.WrenCommsTimeline.renderRows(items)) || '';
      body.innerHTML = parentLinks + '<div class="wcm-timeline" data-wcm="timeline">' + rows + '</div>';
      body.querySelectorAll('[data-tl-id]').forEach(function (b) {
        var type = b.getAttribute('data-tl-type');
        if (type === 'call') return; // nothing to open — the row already shows the summary
        b.addEventListener('click', function () {
          if (type === 'message') {
            var id = Number(b.getAttribute('data-tl-id'));
            var item = items.filter(function (i) { return i.type === 'message' && i.id === id; })[0];
            if (item && item.thread_id) openThread(item.thread_id);
          } else {
            openEmailInline(b, Number(b.getAttribute('data-tl-id')));
          }
        });
      });
      var tl = body.querySelector('[data-wcm="timeline"]');
      if (tl) tl.scrollTop = 0; // 30 Nov: newest at the top
    }

    async function openEmailInline(rowEl, id) {
      var existing = rowEl.nextElementSibling;
      if (existing && existing.hasAttribute('data-email-pane')) { existing.remove(); return; }
      var pane = document.createElement('div');
      pane.setAttribute('data-email-pane', '1');
      pane.style.cssText = 'white-space:pre-wrap;font-size:.84rem;padding:10px 12px;border:1px solid var(--c-border);border-top:0;border-radius:0 0 12px 12px;max-height:420px;overflow:auto';
      pane.textContent = 'Loading…';
      rowEl.insertAdjacentElement('afterend', pane);
      try {
        var e = await api('/api/comms/emails/' + id);
        var bodyText = (e && (e.body_text || e.snippet)) || '(no text)';
        pane.innerHTML = '<div>' + esc(bodyText) + '</div>';
        try {
          // card=0&classify=0: read an existing draft only. Opening a timeline
          // must never start an AI job or re-file the email.
          var hi = await api('/api/inbox-hermes/emails/' + id + '?card=0&classify=0');
          if (hi && hi.card && hi.card.suggested_reply) {
            var draftBox = document.createElement('div');
            draftBox.style.cssText = 'margin-top:10px;padding-top:10px;border-top:1px solid var(--c-border)';
            draftBox.innerHTML =
              '<div class="wcm-hint" style="margin-bottom:4px">✨ Suggested reply — a draft until sent from the Inbox</div>' +
              '<div style="white-space:pre-wrap">' + esc(hi.card.suggested_reply) + '</div>' +
              '<p style="margin:8px 0 0"><a href="/hermes-inbox.html?email=' + id + '" style="color:var(--c-blue)">Open in the Inbox to edit &amp; send →</a></p>';
            pane.appendChild(draftBox);
          }
        } catch (hiErr) { /* no Hermes Inbox access — the email body above is enough */ }
      } catch (err) { pane.textContent = 'Could not open this email: ' + err.message; }
    }

    // b585 — the local-model summary at the top of the timeline. Cached server
    // side; "Regenerate" forces a fresh one (?force=1).
    async function loadSummary(force) {
      var box = el.querySelector('[data-wcm="summary"]');
      if (!box) return;
      box.innerHTML = '<div class="wcm-summary"><h3>🧠 Summary</h3><p class="wcm-hint">Reading the conversation…</p></div>';
      try {
        var d = await api('/api/comms/child-conversation/' + childId + '/summary' + (force ? '?force=1' : ''));
        if (d.unavailable) {
          box.innerHTML = '<div class="wcm-summary"><h3>🧠 Summary</h3><p class="wcm-hint">' + esc(d.unavailable) + '</p></div>';
          return;
        }
        box.innerHTML = '<div class="wcm-summary"><div class="wcm-head" style="margin:0"><h3>🧠 Summary</h3>' +
          '<button class="wcm-btn small" type="button" data-wcm="resummarise">Regenerate</button></div>' +
          '<p>' + esc(d.summary || 'Nothing to summarise yet.') + '</p>' +
          '<span class="wcm-hint">Summary as of ' + esc(when(d.generated_at)) + (d.cached ? ' (from earlier)' : '') +
          (d.model ? ' · ' + esc(d.model) : '') + '</span></div>';
        var rb = box.querySelector('[data-wcm="resummarise"]');
        if (rb) rb.addEventListener('click', function () { loadSummary(true); });
      } catch (e) {
        box.innerHTML = '<div class="wcm-summary"><h3>🧠 Summary</h3><p class="wcm-hint">Could not summarise: ' + esc(e.message) + '</p></div>';
      }
    }

    // b585 — "ask this conversation". Answers only from this child's timeline;
    // nothing typed here is stored (the server writes one audit_log row — who
    // asked, which child — and no question/answer text).
    function renderAsk() {
      var box = el.querySelector('[data-wcm="ask"]');
      if (!box) return;
      box.innerHTML = '<div class="wcm-ask"><h3 style="margin:0;font-size:.95rem">💬 Ask about this conversation</h3>' +
        '<div class="wcm-ask-row"><input type="text" data-wcm="ask-q" placeholder="e.g. Have we replied about the deposit?">' +
        '<button class="wcm-btn primary" type="button" data-wcm="ask-go">Ask</button></div>' +
        '<div data-wcm="ask-ans"></div></div>';
      var input = box.querySelector('[data-wcm="ask-q"]'), go = box.querySelector('[data-wcm="ask-go"]');
      var fire = async function () {
        var q = (input.value || '').trim();
        if (!q) { input.focus(); return; }
        var ans = box.querySelector('[data-wcm="ask-ans"]');
        go.disabled = true; go.textContent = 'Asking…';
        ans.innerHTML = '<p class="wcm-hint">Reading the conversation…</p>';
        try {
          var d = await api('/api/comms/child-conversation/' + childId + '/ask', { method: 'POST', body: { question: q } });
          if (d.unavailable) {
            ans.innerHTML = '<p class="wcm-hint">' + esc(d.unavailable) + '</p>';
          } else {
            ans.innerHTML = '<div class="wcm-ask-ans">' + esc(d.answer || 'No answer.') + '</div>' +
              (d.cited_dates && d.cited_dates.length ? '<p class="wcm-cites">From: ' + d.cited_dates.map(esc).join(', ') + '</p>' : '') +
              (d.found === false ? '<p class="wcm-cites">Not found in this conversation.</p>' : '');
          }
        } catch (e) {
          ans.innerHTML = '<p class="wcm-hint">Could not answer: ' + esc(e.message) + '</p>';
        } finally {
          go.disabled = false; go.textContent = 'Ask';
        }
      };
      go.addEventListener('click', fire);
      input.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') fire(); });
    }

    // b534 — family details/notes pulled from the Inbox by the local model
    // (scripts/family-context-from-email.js). Managers only; a practitioner's 403
    // just leaves the card hidden rather than showing an error.
    async function loadFamilyNotes() {
      var box = el.querySelector('[data-wcm="family-notes"]');
      if (!box) return;
      try {
        var d = await api('/api/comms/family-notes?child_id=' + childId);
        renderFamilyNotes(box, d || {});
        box.hidden = false;
      } catch (e) {
        if (!/manager/i.test(e.message || '')) box.hidden = false;
        if (box.hidden) return;
        box.innerHTML = '<div class="wcm-empty">Could not load family notes: ' + esc(e.message) + '</div>';
      }
    }

    function renderFamilyNotes(box, d) {
      var note = d.note || {};
      var important = Array.isArray(note.important) ? note.important : [];
      var fills = (Array.isArray(d.fills) ? d.fills : []).filter(function (f) { return !f.undone_at; });
      box.innerHTML = '<div class="wcm-form">' +
        '<div class="wcm-head" style="margin:0"><h3 style="font-size:.95rem;margin:0">📝 Family notes</h3>' +
        '<span class="wcm-hint">' + (note.edited_at ? 'Edited by staff — won’t be overwritten automatically' : 'From emails, via the nursery’s own local AI') + '</span></div>' +
        (note.note ? '<p style="margin:0;white-space:pre-wrap;font-size:.9rem">' + esc(note.note) + '</p>' : '<p class="wcm-hint" style="margin:0">No relationship note yet.</p>') +
        (important.length ? '<div><label>Important messages</label><ul style="margin:4px 0 0;padding-left:18px;font-size:.86rem">' +
          important.map(function (m) { return '<li>' + esc((m.date || '') + ' — ' + (m.line || '')) + '</li>'; }).join('') + '</ul></div>' : '') +
        (fills.length ? '<div><label>Details found in emails</label><div class="wcm-list">' +
          fills.map(function (f) {
            return '<div class="wcm-row" style="cursor:default"><span style="min-width:0"><b>' + esc(FAMILY_FIELD_LABELS[f.target_column] || f.target_column) + '</b>' +
              '<span class="p">' + esc(f.value) + '</span></span>' +
              '<button class="wcm-btn" type="button" data-undo-fill="' + f.id + '">Undo</button></div>';
          }).join('') + '</div></div>' : '') +
        '<div><label for="wcm-fn-note">Edit note</label><textarea id="wcm-fn-note" data-wcm="fn-text" placeholder="Context about this family’s relationship with us">' + esc(note.note || '') + '</textarea>' +
        '<div class="wcm-bar"><button class="wcm-btn primary" type="button" data-wcm="fn-save">Save note</button></div></div>' +
        '</div>';
      box.querySelectorAll('[data-undo-fill]').forEach(function (b) {
        b.addEventListener('click', async function () {
          var id = b.getAttribute('data-undo-fill');
          b.disabled = true;
          try { await api('/api/comms/family-fills/' + id + '/undo', { method: 'POST' }); toast('Reverted', 'success'); loadFamilyNotes(); }
          catch (e) { toast('Could not undo: ' + e.message, 'error'); b.disabled = false; }
        });
      });
      var saveBtn = box.querySelector('[data-wcm="fn-save"]');
      saveBtn.addEventListener('click', async function () {
        var text = box.querySelector('[data-wcm="fn-text"]').value;
        saveBtn.disabled = true; saveBtn.textContent = 'Saving…';
        try {
          await api('/api/comms/family-notes/' + (note.id || 'new'), { method: 'PUT', body: note.id ? { note: text } : { note: text, child_id: childId } });
          toast('Note saved', 'success');
          loadFamilyNotes();
        } catch (e) { toast('Could not save: ' + e.message, 'error'); saveBtn.disabled = false; saveBtn.textContent = 'Save note'; }
      });
    }

    shell();
    if (childId) { loadTimeline(); loadSummary(); renderAsk(); loadFamilyNotes(); }
    else {
      // ?filter=needs_approval: where /message-review.html and the "Staff photo
      // pending review" alert land (release review 12 Nov).
      var pre = null;
      try { pre = new URLSearchParams(window.location.search).get('filter'); } catch (_) {}
      var fsel = el.querySelector('[data-wcm="filter"]');
      if (pre === 'needs_approval' && fsel) {
        fsel.value = 'needs_approval'; state.needsApproval = true;
        loadPendingApprovals().then(renderList);
      }
      loadList();
    }
    return { reload: childId ? loadTimeline : loadList, open: openThread };
  }

  window.WrenChildMessages = { mount: mount };
})();

/* b785: inline handlers moved onto listeners (the portals refuse on*= attributes). One registry per document, so a
   section that is loaded twice does not register its listeners twice. */
(function () {
  var R = window.__b785 = window.__b785 || { H: {}, on: {} };
  R.H["87f2c"] = {
    1: function (event) { this.style.display='none'; }
  };
  function fire(t, e, el) {
    var v = String(el.getAttribute('data-h-' + t)), i = v.lastIndexOf('.'), tbl = R.H[v.slice(0, i)], f = tbl && tbl[v.slice(i + 1)];
    if (!f) return;
    var r; try { r = f.call(el, e); } catch (err) { if (window.console) console.error('handler', err); }
    if (r === false) e.preventDefault();
  }
  ["error"].forEach(function (t) {
    if (R.on[t]) return; R.on[t] = 1;
    var nb = ["focus","blur","error","mouseover","mouseout"].indexOf(t) >= 0;
    document.addEventListener(t, function (e) {
      var el = e.target; if (!el || !el.closest) return;
      if (nb) { if (el.hasAttribute && el.hasAttribute('data-h-' + t)) fire(t, e, el); return; }
      var stopped = false, orig = e.stopPropagation;
      e.stopPropagation = function () { stopped = true; return orig.apply(e, arguments); };
      while (el && el.nodeType === 1 && !stopped) { if (el.hasAttribute('data-h-' + t)) fire(t, e, el); el = el.parentElement; }
      e.stopPropagation = orig;
    }, nb);
  });
})();
