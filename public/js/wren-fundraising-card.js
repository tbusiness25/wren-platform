/* wren-fundraising-card.js — b689 (1 Dec 2026). The live appeal on the Roost dashboard (Cockpit).
 *
 *   WrenFundraisingCard.mount(element)
 *
 * Reads GET /api/fundraising/summary (managers). Shows days left, items against target, money and the
 * nursery's match so far, and the pledges to expect. Counts and amounts only. With no live appeal, or
 * where the API is not there (a deploy without b689, or somebody who is not a manager), it renders
 * nothing at all. Nothing here sends anything.
 */
(function () {
  'use strict';
  if (window.WrenFundraisingCard) return;
  var STYLE = '.frc{display:block;background:var(--c-surface);border:1px solid var(--c-border);border-left:4px solid var(--c-ok);border-radius:12px;padding:12px 14px;margin:0 0 12px;color:var(--c-text);text-decoration:none}'
    + '.frc:focus-visible{outline:3px solid var(--c-blue);outline-offset:2px}'
    + '.frc-top{display:flex;gap:8px;flex-wrap:wrap;align-items:baseline;justify-content:space-between}'
    + '.frc-title{font-weight:700;font-size:.95rem}'
    + '.frc-days{font-size:.82rem;font-weight:700;color:var(--c-muted)}'
    + '.frc-days.pay{color:var(--c-warn)}'
    + '.frc-nums{display:flex;gap:6px 18px;flex-wrap:wrap;margin-top:8px;font-size:.86rem;color:var(--c-muted)}'
    + '.frc-nums b{color:var(--c-text);font-variant-numeric:tabular-nums}'
    + '.frc-bar{height:8px;border-radius:999px;background:var(--c-surface-2,var(--c-bg));border:1px solid var(--c-border);overflow:hidden;margin-top:8px}'
    + '.frc-bar i{display:block;height:100%;background:var(--c-ok);border-radius:999px}';
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
  function money(p) { p = p || 0; return '£' + (p / 100).toLocaleString('en-GB', { minimumFractionDigits: p % 100 ? 2 : 0, maximumFractionDigits: 2 }); }
  function mount(el) {
    if (!el || !window.Wren || !window.Wren.api) return;
    window.Wren.api('/api/fundraising/summary').then(function (r) {
      var a = r && r.live;
      if (!a) { el.innerHTML = ''; return; }
      if (!document.getElementById('frc-style')) { var s = document.createElement('style'); s.id = 'frc-style'; s.textContent = STYLE; document.head.appendChild(s); }
      var days = a.match_to_pay ? 'Ended: the match of ' + money(a.match_pence) + ' is yours to pay'
        : a.ended ? 'Ended' : a.not_started ? 'Not started yet' : a.days_left === 0 ? 'Last day' : a.days_left + (a.days_left === 1 ? ' day left' : ' days left');
      var pct = a.items_target ? Math.min(100, Math.round(a.items_received * 100 / a.items_target)) : null;
      el.innerHTML = '<a class="frc" id="cockpit-fundraising-card" href="/roost/send.html#tab=appeals">'
        + '<div class="frc-top"><span class="frc-title">🎁 ' + esc(a.title) + (a.partner ? ' <span class="frc-days">with ' + esc(a.partner) + '</span>' : '') + '</span>'
        + '<span class="frc-days' + (a.match_to_pay ? ' pay' : '') + '" data-frc="days">' + esc(days) + '</span></div>'
        + (pct != null ? '<div class="frc-bar" role="img" aria-label="' + pct + ' per cent of the items target"><i style="width:' + pct + '%"></i></div>' : '')
        + '<div class="frc-nums">'
        + '<span data-frc="items"><b>' + a.items_received + (a.items_target != null ? ' of ' + a.items_target : '') + '</b> items in</span>'
        + '<span data-frc="money"><b>' + money(a.money_pence) + '</b> given by families</span>'
        + (a.match_on ? '<span data-frc="match"><b>' + money(a.match_pence) + '</b> our match so far (cap ' + money(a.match_cap_pence) + ')' + (a.match_paid ? ', paid' : '') + '</span>' : '')
        + '<span data-frc="pledges"><b>' + a.items_pledged + '</b> more pledged by ' + a.pledging_families + (a.pledging_families === 1 ? ' family' : ' families') + '</span>'
        + '</div></a>';
    }).catch(function () { el.innerHTML = ''; });
  }
  window.WrenFundraisingCard = { mount: mount };
})();
