/* wren-ideas-board.js — b692 (2026-12-02): the Ideas board, drawn the same way on every portal.
 *
 *   WrenIdeas.mount(element, {
 *     board:   'staff' | 'family',
 *     request: function (method, path, body) -> Promise(json)   rejects with { error, ... } (the server's own words)
 *     who:     'staff' | 'parent' | 'nursery'    nursery = a manager reading the family board (replies, no vote, no post)
 *     admin:   true on Roost: every card gains "Manage" (status, wording, join, the Wren team, history)
 *     bug:     function () that opens this portal's own "Report a bug"
 *   })
 *
 * The page around it supplies the colours: this file only reads tokens (--c-* on the staff portals,
 * the parents app's own names on /welcome), so light, dark and every appearance preset follow.
 * Everything typed by a person is escaped here; the server stores plain text only.
 */
(function () {
  'use strict';
  if (window.WrenIdeas) return;

  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var day = function (d) { try { return new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: new Date(d).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }); } catch (e) { return ''; } };
  var errText = function (e) { return (e && (e.error || e.message)) || 'That did not work. Please try again.'; };
  var OPEN = ['new', 'considering', 'planned', 'in_progress'];

  function css() {
    if (document.getElementById('ib-style')) return;
    var s = document.createElement('style');
    s.id = 'ib-style';
    s.textContent =
      '.ib{--ib-bg:var(--c-bg,var(--cream));--ib-surface:var(--c-surface,var(--surface,var(--cream)));--ib-text:var(--c-text,var(--text));--ib-muted:var(--c-muted,var(--text-m));' +
      '--ib-border:var(--c-border,var(--border));--ib-fill:var(--c-blue,var(--green));--ib-on-fill:var(--c-on-blue,var(--lap-on-accent,var(--c-bg,var(--cream))));' +
      '--ib-ink:var(--c-link,var(--c-blue,var(--lap-ink,var(--green))));--ib-warn:var(--c-warn,var(--c-orange,var(--lap-ink,var(--text))));color:var(--ib-text);font-size:1rem;line-height:1.5}' +
      '.ib *{box-sizing:border-box}' +
      '.ib-lead{color:var(--ib-muted);font-size:.92rem;margin:0 0 12px;max-width:70ch}' +
      '.ib-bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:0 0 12px}' +
      '.ib-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:44px;padding:8px 16px;border-radius:999px;border:2px solid var(--ib-ink);background:transparent;' +
      'color:var(--ib-ink);font:inherit;font-weight:700;font-size:.92rem;cursor:pointer;text-decoration:none}' +
      '.ib-btn.solid{background:var(--ib-fill);border-color:var(--ib-fill);color:var(--ib-on-fill)}' +
      '.ib-btn.quiet{border-color:var(--ib-border);color:var(--ib-text)}' +
      '.ib-btn[disabled]{opacity:.55;cursor:default}' +
      '.ib-tabs{display:flex;gap:6px;flex-wrap:wrap}' +
      '.ib-tab{min-height:44px;min-width:64px;padding:6px 14px;border-radius:999px;border:1px solid var(--ib-border);background:var(--ib-surface);color:var(--ib-text);font:inherit;font-weight:700;font-size:.9rem;cursor:pointer}' +
      '.ib-tab[aria-pressed="true"]{background:var(--ib-fill);border-color:var(--ib-fill);color:var(--ib-on-fill)}' +
      '.ib select,.ib input[type=text],.ib textarea{width:100%;min-height:44px;border-radius:10px;border:1px solid var(--ib-border);background:var(--ib-bg);color:var(--ib-text);font:inherit;font-size:1rem;padding:8px 10px}' +
      '.ib textarea{min-height:88px;resize:vertical;line-height:1.5}' +
      '.ib-cat{width:auto!important;max-width:100%;flex:0 1 220px}' +
      '.ib-card,.ib-form,.ib-own,.ib-note{background:var(--ib-surface);border:1px solid var(--ib-border);border-radius:14px;padding:12px 14px;margin:0 0 10px}' +
      '.ib-card{display:flex;gap:12px;align-items:flex-start}' +
      '.ib-vote{flex:0 0 auto;display:flex;flex-direction:column;align-items:center;gap:2px}' +
      '.ib-v{width:44px;height:44px;border-radius:12px;border:1px solid var(--ib-border);background:var(--ib-bg);color:var(--ib-text);font-size:1rem;line-height:1;cursor:pointer}' +
      '.ib-v[aria-pressed="true"]{background:var(--ib-fill);border-color:var(--ib-fill);color:var(--ib-on-fill)}' +
      '.ib-v[disabled]{opacity:.45;cursor:default}' +
      '.ib-score{font-weight:800;font-size:1.05rem;font-variant-numeric:tabular-nums;min-width:44px;text-align:center}' +
      '.ib-main{flex:1 1 auto;min-width:0}' +
      '.ib-title{font-size:1.02rem;font-weight:800;margin:0 0 4px;line-height:1.3;overflow-wrap:anywhere;color:var(--ib-text)}' +
      '.ib-meta{display:flex;gap:4px 10px;flex-wrap:wrap;align-items:center;font-size:.82rem;color:var(--ib-muted);margin:0 0 6px}' +
      '.ib-chip{display:inline-block;border:1px solid currentColor;border-radius:999px;padding:1px 10px;font-size:.76rem;font-weight:800;color:var(--ib-ink);white-space:nowrap}' +
      '.ib-chip.st-new,.ib-chip.st-not_planned,.ib-chip.st-pending,.ib-chip.st-declined,.ib-chip.st-merged{color:var(--ib-muted)}' +
      '.ib-chip.st-done{background:var(--ib-fill);border-color:var(--ib-fill);color:var(--ib-on-fill)}' +
      '.ib-chip.flag{color:var(--ib-warn)}' +
      '.ib-detail{margin:0 0 6px;font-size:.95rem;white-space:pre-wrap;overflow-wrap:anywhere}' +
      '.ib-why{margin:0 0 6px;font-size:.9rem;border-left:3px solid var(--ib-border);padding:2px 0 2px 10px;white-space:pre-wrap;overflow-wrap:anywhere}' +
      '.ib-why b{display:block;font-size:.8rem;color:var(--ib-muted)}' +
      '.ib-link{background:none;border:0;padding:0;min-height:44px;color:var(--ib-ink);font:inherit;font-weight:700;font-size:.9rem;cursor:pointer;text-decoration:underline;text-align:left}' +
      '.ib-thread{border-top:1px solid var(--ib-border);margin-top:4px;padding-top:8px}' +
      '.ib-c{margin:0 0 10px;font-size:.92rem}.ib-c p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}' +
      '.ib-c small{color:var(--ib-muted);font-size:.78rem;display:block}' +
      '.ib-row{display:flex;gap:8px 12px;flex-wrap:wrap;align-items:center;margin-top:8px}' +
      '.ib-form h3,.ib-own h3,.ib-sec{font-size:1rem;font-weight:800;margin:0 0 8px;color:var(--ib-text)}' +
      '.ib-sec{margin:18px 2px 8px}' +
      '.ib-f{display:block;margin:0 0 10px}.ib-f>span{display:block;font-size:.82rem;font-weight:700;color:var(--ib-muted);margin-bottom:4px}' +
      '.ib-check{display:flex;gap:10px;align-items:center;min-height:44px;font-size:.92rem;cursor:pointer}.ib-check input{width:22px;height:22px;flex:0 0 auto}' +
      '.ib-hint{font-size:.82rem;color:var(--ib-muted);margin:0 0 10px}' +
      '.ib-msg{font-size:.9rem;font-weight:700;margin:6px 0 0}' +
      '.ib-note{font-weight:700}' +
      '.ib-own ul{list-style:none;margin:0;padding:0}.ib-own li{padding:6px 0;border-top:1px solid var(--ib-border);font-size:.92rem;overflow-wrap:anywhere}.ib-own li:first-child{border-top:0}' +
      '.ib-empty{color:var(--ib-muted);padding:18px 4px;text-align:center}' +
      '.ib-manage{margin-top:8px;border-top:1px dashed var(--ib-border);padding-top:4px}.ib-manage summary{min-height:44px;display:flex;align-items:center;cursor:pointer;font-weight:700;font-size:.9rem;color:var(--ib-ink)}' +
      '.ib-manage fieldset{border:1px solid var(--ib-border);border-radius:10px;margin:0 0 10px;padding:8px 10px}.ib-manage legend{font-size:.8rem;font-weight:800;color:var(--ib-muted);padding:0 4px}' +
      '.ib-log{list-style:none;margin:6px 0 0;padding:0;font-size:.85rem}.ib-log li{padding:3px 0}' +
      '.ib-foot{margin:18px 0 0;font-size:.92rem;color:var(--ib-muted);display:flex;gap:8px;flex-wrap:wrap;align-items:center}' +
      '.ib :focus-visible{outline:3px solid var(--ib-ink);outline-offset:2px}' +
      // the staff app shell caps every button at 40px on a phone; the board keeps 44
      '.ib .ib-btn,.ib .ib-tab,.ib .ib-link,.ib .ib-v,.ib .ib-manage summary{min-height:44px}' +
      '@media (max-width:420px){.ib-card{padding:10px;gap:8px}}';
    document.head.appendChild(s);
  }

  function mount(root, opts) {
    css();
    opts = opts || {};
    var board = opts.board === 'family' ? 'family' : 'staff';
    var who = opts.who || (board === 'family' ? 'parent' : 'staff');
    var admin = !!opts.admin;
    var canVote = who !== 'nursery', canPost = who !== 'nursery';
    var q = who === 'nursery' || (admin && board === 'family') ? '?board=family' : '';
    var req = opts.request;
    var S = { meta: null, ideas: [], mine: [], sort: 'top', cat: '', formOpen: false, thread: {}, threadOpen: {}, draft: {}, note: '', updates: null };
    root.classList.add('ib');
    root.setAttribute('data-board', board);

    var catOptions = function (sel, withAll) {
      return (withAll ? '<option value="">All categories</option>' : '') + ((S.meta && S.meta.categories) || []).map(function (c) {
        return '<option value="' + esc(c.key) + '"' + (c.key === sel ? ' selected' : '') + '>' + esc(c.label) + '</option>'; }).join('');
    };
    var find = function (id) { for (var i = 0; i < S.ideas.length; i++) if (S.ideas[i].id === id) return S.ideas[i]; return null; };
    var shown = function (i) { return OPEN.indexOf(i.status) !== -1 || i.status === 'done' || i.status === 'not_planned'; };

    function load() {
      var p = admin ? req('GET', '/admin/board?board=' + board) : req('GET', '/board' + q);
      return p.then(function (d) { S.ideas = d.ideas || []; S.mine = d.mine || []; render(); })
        .catch(function (e) { root.innerHTML = '<p class="ib-empty" role="alert">' + esc(e && e.error === 'not_ready' ? 'The Ideas board is not switched on yet.' : 'The Ideas board could not be loaded. ' + errText(e)) + '</p>'; });
    }

    // ── one card ──
    function voteHtml(i) {
      var dis = canVote ? '' : ' disabled';
      return '<div class="ib-vote" role="group" aria-label="Vote on this idea">' +
        '<button type="button" class="ib-v" data-act="vote" data-v="1" aria-pressed="' + (i.my_vote === 1) + '" aria-label="Vote up"' + dis + '>▲</button>' +
        '<output class="ib-score" aria-live="polite" title="' + i.up + ' up, ' + i.down + ' down">' + i.score + '</output>' +
        '<button type="button" class="ib-v" data-act="vote" data-v="-1" aria-pressed="' + (i.my_vote === -1) + '" aria-label="Vote down"' + dis + '>▼</button></div>';
    }
    function threadHtml(i) {
      var list = S.thread[i.id];
      if (!list) return '<p class="ib-hint">Loading…</p>';
      var h = list.length ? list.map(function (c) {
        return '<div class="ib-c"><small>' + esc(c.by) + (c.mine ? ' (you)' : '') + ' · ' + esc(day(c.at)) + (c.held ? ' · waiting to be checked by the office' : '') + (c.hidden ? ' · hidden' : '') + '</small><p>' + esc(c.body) + '</p>' +
          (admin && !c.hidden ? '<button type="button" class="ib-link" data-act="hide-comment" data-c="' + c.id + '">Hide this comment</button>' : '') +
          (admin && (c.hidden || c.held) ? '<button type="button" class="ib-link" data-act="release-comment" data-c="' + c.id + '">Show this comment</button>' : '') + '</div>';
      }).join('') : '<p class="ib-hint">No comments yet.</p>';
      var max = (S.meta && S.meta.limits && S.meta.limits.comment) || 500;
      h += '<label class="ib-f"><span>' + (who === 'nursery' ? 'Reply as the nursery' : 'Add a comment') + '</span>' +
        '<textarea data-f="comment" maxlength="' + max + '" rows="2">' + esc(S.draft[i.id] || '') + '</textarea></label>' +
        (who === 'parent' ? '<p class="ib-hint">Shown as “A parent”. Please leave out children’s names, phone numbers and emails.</p>' : '') +
        (who === 'nursery' ? '<p class="ib-hint">Families see this as “The nursery”.</p>' : '') +
        '<div class="ib-row"><button type="button" class="ib-btn" data-act="comment">Send comment</button><span class="ib-msg" data-msg="comment" role="status"></span></div>';
      return h;
    }
    function manageHtml(i) {
      var st = ((S.meta && S.meta.statuses) || []).map(function (s) { return '<option value="' + s.key + '"' + (s.key === i.status ? ' selected' : '') + '>' + esc(s.label) + '</option>'; }).join('');
      var ups = (S.updates || []).map(function (u) { return '<option value="' + u.id + '"' + (i.shipped && i.shipped.id === u.id ? ' selected' : '') + '>' + esc(day(u.published_at) + ': ' + u.title) + '</option>'; }).join('');
      var others = S.ideas.filter(function (o) { return o.id !== i.id && shown(o); }).map(function (o) { return '<option value="' + o.id + '">' + esc(o.title) + '</option>'; }).join('');
      var live = shown(i);
      return '<details class="ib-manage"><summary>Manage</summary>' +
        (live ? '<fieldset><legend>Status (everyone on this board sees it)</legend>' +
          '<label class="ib-f"><span>Status</span><select data-f="status">' + st + '</select></label>' +
          '<label class="ib-f" data-show="not_planned"><span>A kind reason (shown on the board)</span><textarea data-f="reason" maxlength="500" rows="2">' + esc(i.status === 'not_planned' ? i.reason || '' : '') + '</textarea></label>' +
          '<label class="ib-f" data-show="done"><span>The What’s new note that shipped it (optional)</span><select data-f="update"><option value="">No note</option>' + ups + '</select></label>' +
          '<div class="ib-row"><button type="button" class="ib-btn" data-act="status">Save status</button><span class="ib-msg" data-msg="status" role="status"></span></div></fieldset>' +
          '<fieldset><legend>The Wren team</legend><label class="ib-check"><input type="checkbox" data-act="wren-team"' + (i.sent_to_wren ? ' checked' : '') + (i.sent_to_wren === 'sent' ? ' disabled' : '') + '>' +
          '<span>Send to the Wren team</span></label><p class="ib-hint">Copies the title and detail only: no names, nothing about this nursery. It waits in a list; nothing is sent yet.</p>' +
          '<span class="ib-msg" data-msg="wren-team" role="status"></span></fieldset>' : '') +
        '<fieldset><legend>Wording</legend>' +
          '<label class="ib-f"><span>Title</span><input type="text" data-f="title" maxlength="80" value="' + esc(i.title) + '"></label>' +
          '<label class="ib-f"><span>Detail</span><textarea data-f="detail" maxlength="1000" rows="3">' + esc(i.detail) + '</textarea></label>' +
          '<label class="ib-f"><span>Category</span><select data-f="category">' + catOptions(i.category) + '</select></label>' +
          '<div class="ib-row"><button type="button" class="ib-btn" data-act="wording">Save wording</button><span class="ib-msg" data-msg="wording" role="status"></span></div></fieldset>' +
        (i.status !== 'merged' && others ? '<fieldset><legend>Join with another idea</legend><label class="ib-f"><span>The idea to keep</span><select data-f="into"><option value="">Choose…</option>' + others + '</select></label>' +
          '<p class="ib-hint">This idea leaves the board and its votes move across.</p>' +
          '<div class="ib-row"><button type="button" class="ib-btn" data-act="merge">Join</button><span class="ib-msg" data-msg="merge" role="status"></span></div></fieldset>' : '') +
        '<button type="button" class="ib-link" data-act="history">Show the history</button><ul class="ib-log" data-log hidden></ul></details>';
    }
    function cardHtml(i) {
      var n = i.comments, open = !!S.threadOpen[i.id];
      return '<article class="ib-card" data-id="' + i.id + '">' + (shown(i) ? voteHtml(i) : '') + '<div class="ib-main">' +
        '<h3 class="ib-title">' + esc(i.title) + '</h3>' +
        '<div class="ib-meta"><span class="ib-chip st-' + esc(i.status) + '">' + esc(i.status_label) + '</span><span>' + esc(i.category_label) + '</span><span>' + esc(i.by) + '</span><span>' + esc(day(i.at)) + '</span>' +
          (i.mine ? '<span class="ib-chip">Your idea</span>' : '') +
          (admin && i.sent_to_wren ? '<span class="ib-chip">For the Wren team</span>' : '') +
          (admin && i.flags && i.flags.length ? '<span class="ib-chip flag">Check: ' + esc(i.flag_line) + '</span>' : '') + '</div>' +
        (i.detail ? '<p class="ib-detail">' + esc(i.detail) + '</p>' : '') +
        (i.status === 'not_planned' && i.reason ? '<p class="ib-why"><b>Why not</b>' + esc(i.reason) + '</p>' : '') +
        (admin && i.status === 'declined' && i.reason ? '<p class="ib-why"><b>Declined, with this reason</b>' + esc(i.reason) + '</p>' : '') +
        (i.status === 'done' && i.shipped ? '<p class="ib-why"><b>Done</b>In “' + esc(i.shipped.title) + '”' + (i.shipped.on ? ', ' + esc(day(i.shipped.on)) : '') + '</p>' : '') +
        (shown(i) ? '<button type="button" class="ib-link" data-act="thread" aria-expanded="' + open + '">' + (n === 0 ? 'Comment' : n === 1 ? '1 comment' : n + ' comments') + '</button>' +
          '<div class="ib-thread" data-thread' + (open ? '' : ' hidden') + '>' + (open ? threadHtml(i) : '') + '</div>' : '') +
        (admin ? manageHtml(i) : '') + '</div></article>';
    }

    // ── the whole board ──
    function sorted() {
      var list = S.ideas.filter(shown).filter(function (i) { return !S.cat || i.category === S.cat; });
      var newest = function (a, b) { return new Date(b.at) - new Date(a.at) || b.id - a.id; };
      var top = function (a, b) { return b.score - a.score || newest(a, b); };
      if (S.sort === 'new') return { open: list.slice().sort(newest), closed: [] };
      if (S.sort === 'planned') return { open: list.filter(function (i) { return i.status === 'planned' || i.status === 'in_progress'; }).sort(top), closed: [] };
      return { open: list.filter(function (i) { return OPEN.indexOf(i.status) !== -1; }).sort(top),
               closed: list.filter(function (i) { return OPEN.indexOf(i.status) === -1; }).sort(newest) };
    }
    function formHtml() {
      var L = (S.meta && S.meta.limits) || { title: 80, detail: 1000 };
      return '<form class="ib-form" data-form novalidate><h3>Suggest an idea</h3>' +
        '<label class="ib-f"><span>Your idea, in a few words</span><input type="text" data-f="new-title" maxlength="' + L.title + '" autocomplete="off" required></label>' +
        '<label class="ib-f"><span>A bit more detail (optional)</span><textarea data-f="new-detail" maxlength="' + L.detail + '" rows="4"></textarea></label>' +
        '<label class="ib-f"><span>What is it about?</span><select data-f="new-category">' + catOptions('other') + '</select></label>' +
        (who === 'parent'
          ? '<p class="ib-hint">Other families see it as “A parent”: your name and your child’s name are never shown. Please leave out children’s names, phone numbers and emails.</p>'
          : '<label class="ib-check"><input type="checkbox" data-f="new-anon"><span>Post without my name</span></label><p class="ib-hint">Other staff see your first name, or “Anonymous” if you tick the box.</p>') +
        '<p class="ib-hint">The office reads every idea before it goes on the board.</p>' +
        '<div class="ib-row"><button type="submit" class="ib-btn solid">Send my idea</button><button type="button" class="ib-btn quiet" data-act="form-close">Cancel</button>' +
        '<span class="ib-msg" data-msg="form" role="status"></span></div></form>';
    }
    function ownHtml() {
      if (!S.mine.length) return '';
      return '<section class="ib-own" aria-label="Your ideas that are not on the board"><h3>Your ideas</h3><ul>' + S.mine.map(function (m) {
        return '<li><b>' + esc(m.title) + '</b> <span class="ib-chip st-' + esc(m.status) + '">' + esc(m.status_label) + '</span>' +
          (m.status === 'pending' ? '<div class="ib-hint" style="margin:2px 0 0">Only you can see this until the office has read it.</div>' : '') +
          (m.status === 'declined' && m.reason ? '<div class="ib-why" style="margin-top:4px"><b>From the office</b>' + esc(m.reason) + '</div>' : '') +
          (m.status === 'merged' && m.merged_into ? '<div class="ib-hint" style="margin:2px 0 0">It is now part of “' + esc(m.merged_into.title) + '”, with your vote.</div>' : '') + '</li>';
      }).join('') + '</ul></section>';
    }
    function render() {
      var s = sorted();
      var tab = function (k, label) { return '<button type="button" class="ib-tab" data-act="sort" data-sort="' + k + '" aria-pressed="' + (S.sort === k) + '">' + label + '</button>'; };
      var lead = board === 'family'
        ? (who === 'nursery' ? 'What families have suggested. They see each other as “A parent”; you reply as “The nursery”.'
          : 'Ideas from families to make nursery life and this app better. Add your own, and vote for the ones you would like most.')
        : 'Ideas from the team to make the nursery and Wren work better. Add your own, and vote for the ones you would like most.';
      var empty = S.sort === 'planned' ? 'Nothing is planned yet.' : S.cat ? 'No ideas in this category yet.' : canPost ? 'No ideas yet. Yours could be the first.' : 'No ideas yet.';
      var hidden = admin ? S.ideas.filter(function (i) { return !shown(i); }) : [];
      root.innerHTML =
        '<p class="ib-lead">' + lead + '</p>' +
        (S.note ? '<p class="ib-note" role="status">' + esc(S.note) + '</p>' : '') +
        (canPost ? (S.formOpen ? formHtml() : '<div class="ib-bar"><button type="button" class="ib-btn solid" data-act="form-open">+ Suggest an idea</button></div>') : '') +
        ownHtml() +
        '<div class="ib-bar"><div class="ib-tabs" role="group" aria-label="Sort the ideas">' + tab('top', 'Top') + tab('new', 'New') + tab('planned', 'Planned') + '</div>' +
          '<select class="ib-cat" data-act="cat" aria-label="Show one category">' + catOptions(S.cat, true) + '</select></div>' +
        '<div data-list>' + (s.open.length ? s.open.map(cardHtml).join('') : '<p class="ib-empty">' + empty + '</p>') + '</div>' +
        (s.closed.length ? '<h3 class="ib-sec">Done or decided</h3>' + s.closed.map(cardHtml).join('') : '') +
        (hidden.length ? '<h3 class="ib-sec">Not on the board (declined or joined with another)</h3>' + hidden.map(cardHtml).join('') : '') +
        '<p class="ib-foot"><span>Something’s broken?</span>' + (opts.bug ? '<button type="button" class="ib-link" data-act="bug">Report a bug</button>' : '') + '</p>';
      root.querySelectorAll('.ib-manage').forEach(syncManage);
    }
    function syncManage(m) {
      var sel = m.querySelector('[data-f="status"]'); if (!sel) return;
      m.querySelectorAll('[data-show]').forEach(function (el) { el.hidden = el.getAttribute('data-show') !== sel.value; });
    }
    function redraw(id) {      // one card, keeping the rest of the page (and what is typed elsewhere) as it is
      var el = root.querySelector('.ib-card[data-id="' + id + '"]'), i = find(id);
      if (!el || !i) return render();
      var wasOpen = el.querySelector('.ib-manage') && el.querySelector('.ib-manage').open;
      var t = document.createElement('div'); t.innerHTML = cardHtml(i);
      var fresh = t.firstChild; el.parentNode.replaceChild(fresh, el);
      var m = fresh.querySelector('.ib-manage'); if (m) { m.open = !!wasOpen; syncManage(m); }
      return fresh;
    }
    var say = function (card, key, text) { var el = card && card.querySelector('[data-msg="' + key + '"]'); if (el) el.textContent = text || ''; };
    function replace(idea) { for (var k = 0; k < S.ideas.length; k++) if (S.ideas[k].id === idea.id) { S.ideas[k] = idea; return; } S.ideas.push(idea); }
    // a manager's action the name filter questions: say why, and offer "it is fine"
    function guarded(card, key, run) {
      run(false).catch(function (e) {
        if (!(e && e.needs_confirm)) return say(card, key, errText(e));
        var el = card.querySelector('[data-msg="' + key + '"]'); if (!el) return;
        el.innerHTML = esc(e.error) + (e.hits && e.hits.length ? ' (' + esc(e.hits.join(', ')) + ')' : '') + ' <button type="button" class="ib-link" data-confirm>It is fine, go ahead</button>';
        el.querySelector('[data-confirm]').addEventListener('click', function () { run(true).catch(function (e2) { say(card, key, errText(e2)); }); });
      });
    }

    root.addEventListener('submit', function (e) {
      var f = e.target.closest('[data-form]'); if (!f) return;
      e.preventDefault();
      var title = f.querySelector('[data-f="new-title"]').value.trim();
      if (!title) { say(f, 'form', 'Give your idea a short title.'); f.querySelector('[data-f="new-title"]').focus(); return; }
      var body = { title: title, detail: f.querySelector('[data-f="new-detail"]').value, category: f.querySelector('[data-f="new-category"]').value };
      var an = f.querySelector('[data-f="new-anon"]'); if (an) body.anonymous = an.checked;
      var btn = f.querySelector('[type=submit]'); btn.disabled = true; say(f, 'form', 'Sending…');
      req('POST', '/', body).then(function (d) {
        S.formOpen = false; S.note = d.message || 'Thank you. The office reads every idea before it goes on the board.';
        return load();
      }).catch(function (er) { btn.disabled = false; say(f, 'form', errText(er)); });
    });
    root.addEventListener('change', function (e) {
      var t = e.target;
      if (t.getAttribute('data-act') === 'cat') { S.cat = t.value; render(); return; }
      if (t.getAttribute('data-f') === 'status') { syncManage(t.closest('.ib-manage')); return; }
      if (t.getAttribute('data-act') === 'wren-team') {
        var card = t.closest('.ib-card'), id = Number(card.getAttribute('data-id')), on = t.checked;
        guarded(card, 'wren-team', function (ok) {
          return req('POST', '/admin/' + id + '/wren-team', { on: on, confirm_flags: ok }).then(function (d) { replace(d.idea); var c = redraw(id); say(c, 'wren-team', on ? 'Added to the list. Nothing has been sent.' : 'Taken off the list.'); });
        });
        t.checked = !on;          // shows the saved state until the server has agreed
      }
    });
    root.addEventListener('input', function (e) {
      if (e.target.getAttribute('data-f') === 'comment') { var c = e.target.closest('.ib-card'); if (c) S.draft[Number(c.getAttribute('data-id'))] = e.target.value; }
    });
    root.addEventListener('click', function (e) {
      var b = e.target.closest('[data-act]'); if (!b || b.tagName === 'SELECT' || b.type === 'checkbox') return;
      var act = b.getAttribute('data-act'), card = b.closest('.ib-card'), id = card ? Number(card.getAttribute('data-id')) : 0, i = id ? find(id) : null;
      if (act === 'form-open') { S.formOpen = true; S.note = ''; render(); var ti = root.querySelector('[data-f="new-title"]'); if (ti) ti.focus(); return; }
      if (act === 'form-close') { S.formOpen = false; render(); return; }
      if (act === 'sort') { S.sort = b.getAttribute('data-sort'); render(); return; }
      if (act === 'bug') { if (opts.bug) opts.bug(); return; }
      if (!i) return;
      if (act === 'vote') {
        var v = Number(b.getAttribute('data-v')), next = i.my_vote === v ? 0 : v;
        card.querySelectorAll('.ib-v').forEach(function (x) { x.disabled = true; });
        req('POST', '/' + id + '/vote', { value: next }).then(function (d) { i.up = d.up; i.down = d.down; i.score = d.score; i.my_vote = d.my_vote; redraw(id); })
          .catch(function () { redraw(id); });
        return;
      }
      if (act === 'thread') {
        S.threadOpen[id] = !S.threadOpen[id];
        if (S.threadOpen[id] && !S.thread[id]) {
          (admin ? req('GET', '/admin/' + id + '/history').then(function (d) { return d.comments; }) : req('GET', '/' + id + q).then(function (d) { return d.comments; }))
            .then(function (c) { S.thread[id] = c || []; redraw(id); }).catch(function () { S.thread[id] = []; redraw(id); });
        }
        redraw(id); return;
      }
      if (act === 'comment') {
        var ta = card.querySelector('[data-f="comment"]'), text = (ta.value || '').trim();
        if (!text) { say(card, 'comment', 'Type your comment first.'); ta.focus(); return; }
        b.disabled = true;
        req('POST', '/' + id + '/comments' + q, { body: text }).then(function (d) {
          S.draft[id] = ''; S.thread[id] = d.comments || []; i.comments = S.thread[id].filter(function (c) { return !c.held; }).length;
          var c2 = redraw(id); if (d.message) say(c2, 'comment', d.message);
          if (admin) req('GET', '/admin/' + id + '/history').then(function (h) { S.thread[id] = h.comments; redraw(id); }).catch(function () {});
        }).catch(function (er) { b.disabled = false; say(card, 'comment', errText(er)); });
        return;
      }
      if (!admin) return;
      var val = function (f) { var el = card.querySelector('[data-f="' + f + '"]'); return el ? el.value : undefined; };
      if (act === 'status') {
        req('POST', '/admin/' + id + '/status', { status: val('status'), reason: val('reason'), update_id: val('update') })
          .then(function (d) { replace(d.idea); render(); }).catch(function (er) { say(card, 'status', errText(er)); });
      } else if (act === 'wording') {
        req('PUT', '/admin/' + id, { title: val('title'), detail: val('detail'), category: val('category') })
          .then(function (d) { replace(d.idea); var c3 = redraw(id); say(c3, 'wording', 'Saved.'); }).catch(function (er) { say(card, 'wording', errText(er)); });
      } else if (act === 'merge') {
        if (!val('into')) return say(card, 'merge', 'Choose the idea to keep.');
        req('POST', '/admin/' + id + '/merge', { into: Number(val('into')) }).then(function (d) { replace(d.merged); replace(d.into); render(); }).catch(function (er) { say(card, 'merge', errText(er)); });
      } else if (act === 'history') {
        var ul = card.querySelector('[data-log]');
        req('GET', '/admin/' + id + '/history').then(function (d) {
          ul.hidden = false;
          ul.innerHTML = d.events.map(function (ev) {
            var what = ev.kind === 'status' ? (ev.from + ' → ' + ev.to) : ev.kind === 'created' ? 'Sent in' : ev.kind === 'approved' ? 'Approved' : ev.kind === 'declined' ? 'Declined' : ev.kind === 'edited' ? 'Edited' :
              ev.kind === 'merged' ? 'Joined with another idea' : ev.kind === 'merged_in' ? 'Another idea joined this one' : ev.kind === 'wren_team_on' ? 'For the Wren team' : ev.kind === 'wren_team_off' ? 'Off the Wren team list' :
              ev.kind === 'comment_hidden' ? 'A comment was hidden' : ev.kind === 'comment_released' ? 'A comment was shown' : ev.kind;
            return '<li><b>' + esc(day(ev.at)) + '</b> ' + esc(what) + (ev.by ? ' · ' + esc(ev.by) : '') + (ev.note ? ' · ' + esc(ev.note) : '') + '</li>';
          }).join('') || '<li>Nothing yet.</li>';
        }).catch(function (er) { ul.hidden = false; ul.innerHTML = '<li>' + esc(errText(er)) + '</li>'; });
      } else if (act === 'hide-comment' || act === 'release-comment') {
        req('POST', '/admin/comments/' + b.getAttribute('data-c') + '/' + (act === 'hide-comment' ? 'hide' : 'release'), {})
          .then(function () { return req('GET', '/admin/' + id + '/history'); })
          .then(function (h) { S.thread[id] = h.comments; i.comments = h.comments.filter(function (c) { return !c.held && !c.hidden; }).length; redraw(id); }).catch(function () {});
      }
    });

    root.innerHTML = '<p class="ib-empty">Loading…</p>';
    var boot = req('GET', '/meta' + q).then(function (m) { S.meta = m; }).catch(function () { S.meta = { categories: [], statuses: [], limits: {} }; });
    if (admin) boot = boot.then(function () { return req('GET', '/admin/updates').then(function (d) { S.updates = d.updates || []; }).catch(function () { S.updates = []; }); });
    boot.then(load);
    return { reload: load, state: S };
  }

  /* The usual ways to call the server. Staff portals go through Wren.api (sign-in, device token);
     the parents app has only its session cookie. Both reject with the server's own { error }. */
  function staffRequest(base) {
    return function (method, path, body) {
      var o = { method: method }; if (body !== undefined) o.body = body;
      // Wren.api rejects with the server's body on anything but a 2xx, and resolves empty when it signs the person out
      return window.Wren.api(base + path, o).then(function (d) { if (!d) throw { error: 'Please sign in again.' }; return d; });
    };
  }
  function parentRequest(base) {
    return function (method, path, body) {
      return fetch(base + path, { method: method, credentials: 'include', headers: body !== undefined ? { 'Content-Type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok) { d = d || {}; d.error = d.error || 'That did not work. Please try again.'; d.status = r.status; throw d; } return d; }); });
    };
  }

  window.WrenIdeas = { mount: mount, staffRequest: staffRequest, parentRequest: parentRequest };
})();
