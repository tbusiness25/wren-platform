/* b705 — "Why did I get this?" and the profile switch. Loaded by the shells; needs only Wren.api.
 *   WrenNotifyWhy.open(notificationId)      the kind, the profile and the rule, with "Fewer like this"
 *   WrenNotifyWhy.switcher()                pick a profile by hand, or go back to automatic */
(function () {
  'use strict';
  if (window.WrenNotifyWhy) return;
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  function css() {
    if (document.querySelector('link[href*="wren-notify-settings.css"]')) return;
    var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '/css/wren-notify-settings.css?v=b705'; document.head.appendChild(l);
  }
  function sheet(label) {
    css();
    var was = document.activeElement;
    var back = document.createElement('div'); back.className = 'nw-back';
    var box = document.createElement('div'); box.className = 'nw-box'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true'); box.setAttribute('aria-label', label); box.tabIndex = -1;
    box.innerHTML = '<h2>' + esc(label) + '</h2><p>Loading…</p>';
    back.appendChild(box); document.body.appendChild(back);
    function close() { back.remove(); document.removeEventListener('keydown', key); if (was && was.focus) was.focus(); }
    function key(e) { if (e.key === 'Escape') close(); }
    back.addEventListener('click', function (e) { e.stopPropagation(); if (e.target === back || e.target.closest('[data-close]')) close(); });
    document.addEventListener('keydown', key);
    box.focus();
    return { box: box, close: close };
  }
  var said = function (e) { return (e && e.error) || 'That did not work. Try again.'; };
  var CH = { inapp: 'Bell', webpush: 'Phone', email: 'Email', telegram: 'Telegram' };
  var ST = { sent: 'sent', queued: 'on its way', deferred: 'waiting for the end of quiet hours', failed: 'did not go', skipped: 'not sent (nothing set up to receive it)' };

  function open(id) {
    var s = sheet('Why did I get this?');
    window.Wren.api('/api/notifications/profiles/why/' + Number(id)).then(function (w) {
      var went = w.deliveries.length ? w.deliveries.map(function (d) { return (CH[d.channel] || d.channel) + ': ' + (ST[d.status] || d.status); }).join('; ') : 'Bell only';
      s.box.innerHTML = '<h2>Why did I get this?</h2><dl>'
        + '<dt>Kind</dt><dd>' + esc(w.kind) + '</dd>'
        + '<dt>From</dt><dd>' + esc(w.portal) + '</dd>'
        + '<dt>Sent</dt><dd>' + esc(w.addressed) + ' (this kind goes to: ' + esc(w.who) + ')</dd>'
        + '<dt>Profile</dt><dd>' + esc(w.profile) + '</dd>'
        + '<dt>Rule</dt><dd>' + esc(w.rule) + '</dd>'
        + '<dt>Went to</dt><dd>' + esc(went) + '</dd>'
        + (w.locked ? '<dt>Locked</dt><dd>🔒 ' + esc(w.locked) + '</dd>' : '')
        + '</dl><div class="acts"><a href="' + esc(w.settings_url) + '">' + (w.locked ? 'See the setting' : 'Fewer like this') + '</a><button type="button" data-close>Close</button></div>';
    }).catch(function (e) { s.box.innerHTML = '<h2>Why did I get this?</h2><p>' + esc(said(e)) + '</p><div class="acts"><button type="button" data-close>Close</button></div>'; });
  }

  function switcher() {
    var s = sheet('Notification profile');
    function draw(d) {
      var rows = '<button type="button" class="nw-pick" data-p="auto" aria-pressed="' + !d.manual + '">Automatic (follows your dates and hours)</button>'
        + d.profiles.map(function (p) { return '<button type="button" class="nw-pick" data-p="' + esc(p.id) + '" aria-pressed="' + (d.manual && String(d.active.id) === String(p.id)) + '">' + esc(p.name) + '</button>'; }).join('');
      s.box.innerHTML = '<h2>Notification profile</h2><p>Now: <strong>' + esc(d.active.name) + '</strong></p>' + rows
        + '<p><label><input type="checkbox" data-tonight> Only until tonight</label></p><p data-err role="alert"></p>'
        + '<div class="acts"><a href="/my-notifications.html">Change what each sends</a><button type="button" data-close>Close</button></div>';
      s.box.querySelectorAll('[data-p]').forEach(function (b) {
        b.addEventListener('click', function () {
          var p = b.dataset.p, body = { profile_id: p === 'auto' ? null : p === 'base' ? 'base' : Number(p) };
          if (p !== 'auto' && s.box.querySelector('[data-tonight]').checked) body.until = 'tonight';
          window.Wren.api('/api/notifications/profiles/switch', { method: 'POST', body: JSON.stringify(body) }).then(function (r) {
            document.dispatchEvent(new CustomEvent('wren:notify-profile', { detail: r.overview }));
            s.close();
          }).catch(function (e) { s.box.querySelector('[data-err]').textContent = said(e); });
        });
      });
    }
    window.Wren.api('/api/notifications/profiles/active').then(draw)
      .catch(function (e) { s.box.innerHTML = '<h2>Notification profile</h2><p>' + esc(said(e)) + '</p><div class="acts"><button type="button" data-close>Close</button></div>'; });
  }
  window.WrenNotifyWhy = { open: open, switcher: switcher };
})();
