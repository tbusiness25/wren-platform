/* wren-staff-banner.js — b713: room announcements at the top of Nest home, until read or for 24 hours.
 * Only ever the signed-in person's (/api/staff-chat/banner). Hidden on any failure. */
(function () {
  'use strict';
  var esc = function (s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); };
  function load() {
    var box = document.getElementById('ey-staff-announce');
    if (!box || !window.Wren || !Wren.api || document.hidden) return;
    Wren.api('/api/staff-chat/banner').then(function (rows) {
      if (!Array.isArray(rows) || !rows.length) { box.hidden = true; box.innerHTML = ''; return; }
      box.innerHTML = rows.map(function (r) {
        return '<div class="sc-banner' + (r.urgent ? ' sc-urgent' : '') + '" data-id="' + Number(r.id) + '"><span aria-hidden="true">📣</span>'
          + '<a href="/ey/staff-messages?t=' + Number(r.id) + '"><strong>' + (r.urgent ? 'Urgent · ' : '') + esc(r.room) + ' · from ' + esc(r.from) + '</strong>'
          + (r.subject ? esc(r.subject) + ': ' : '') + esc(r.text) + '</a><button type="button">Read</button></div>';
      }).join('');
      box.hidden = false;
    }).catch(function () { box.hidden = true; });
  }
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('#ey-staff-announce button'); if (!b) return;
    var row = b.closest('.sc-banner'); b.disabled = true;
    Wren.api('/api/staff-chat/threads/' + Number(row.getAttribute('data-id')) + '/read', { method: 'POST', body: {} }).then(load, function () { b.disabled = false; });
  });
  document.addEventListener('wren:ready', function () { load(); setInterval(load, 60000); });
}());
