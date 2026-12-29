/* wren-comms-timeline.js — b593 (2026-11-16)
 * The ONE renderer for a merged Wren-message/email/call timeline — used by
 * wren-child-messages.js (child profile, filtered to one child) and
 * parent-profile.html (one parent, across all their children), so a message
 * never looks different depending on which profile it is read from.
 */
(function () {
  'use strict';
  if (window.WrenCommsTimeline) return;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function when(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  var STATUS_LABEL = { held: 'Held', pending_review: 'Pending review', retracted: 'Retracted', ai_draft: 'AI draft — not sent' };

  // Returns the inner HTML for a list of timeline items (newest/oldest order
  // is the caller's choice — this just renders what it is given). `onRowId`
  // is a per-row click-attribute value (e.g. the item's own id) the caller
  // wires its own listener against; this module renders markup only.
  function renderRows(items) {
    if (!items || !items.length) return '';
    items = items.slice().sort(function (a, b) { return (Date.parse(b.ts) || 0) - (Date.parse(a.ts) || 0); });
    return items.map(function (it) {
      var isMsg = it.type === 'message';
      var isCall = it.type === 'call';
      var who = isMsg ? it.from : isCall ? ('Call — ' + (it.from || 'Unknown number')) : (it.from + (it.to ? ' → ' + it.to : ''));
      var badgeClass = isMsg ? 'msg' : isCall ? 'call' : 'eml';
      var badgeLabel = isMsg ? (it.eylog ? 'EyLog' : 'Message') : isCall ? 'Call' : ('Email · ' + esc(it.mailbox || 'mailbox not recorded'));
      var statusBadge = (isMsg && it.status && STATUS_LABEL[it.status])
        ? '<span class="wcm-tl-badge" style="background:var(--c-warn-soft,#f59e0b22);color:var(--c-warn,#f59e0b)">' + STATUS_LABEL[it.status] + '</span>' : '';
      var attach = (it.attachments || []).map(function (a) { return '<span class="wcm-tl-attach">📎 ' + esc(a) + '</span>'; }).join(' ');
      return '<button class="wcm-tl-row" type="button" data-tl-type="' + it.type + '" data-tl-id="' + esc(it.id) + '">' +
        '<div class="wcm-tl-top"><span class="wcm-tl-from">' + esc(who) + '</span>' +
        '<span class="wcm-tl-when">' + esc(when(it.ts)) + '</span></div>' +
        '<div class="wcm-tl-top"><span class="wcm-tl-badge ' + badgeClass + '">' + badgeLabel + '</span>' + statusBadge +
        (it.safeguarding ? '<span class="wcm-tl-badge" style="background:var(--c-danger,#b91c1c);color:var(--c-on-fill,#fff)">Safeguarding</span>' : '') + '</div>' +
        (it.subject ? '<div class="wcm-tl-subj">' + esc(it.subject) + '</div>' : '') +
        '<div class="wcm-tl-gist">' + esc((it.body || '').slice(0, 160)) + '</div>' +
        (attach ? '<div>' + attach + '</div>' : '') +
        '</button>';
    }).join('');
  }

  // A small "View parent profile" link row, given [{id, full_name, primary_email}].
  function renderParentLinks(parents) {
    if (!parents || !parents.length) return '';
    return '<div class="wcm-parent-links" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">' +
      parents.map(function (p) {
        var name = esc(p.full_name || p.primary_email || 'Parent');
        return '<a href="/parent-profile.html?id=' + encodeURIComponent(p.id) + '" ' +
          'style="font-size:.76rem;padding:5px 10px;border-radius:8px;background:var(--c-surface,#1e293b);' +
          'border:1px solid var(--c-border,#2d3748);color:var(--c-blue,#4a9abf);text-decoration:none">👤 ' + name + '’s profile →</a>';
      }).join('') + '</div>';
  }

  window.WrenCommsTimeline = { renderRows: renderRows, renderParentLinks: renderParentLinks, esc: esc, when: when };
})();
