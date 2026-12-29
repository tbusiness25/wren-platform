/* wren-declaration-window.js — 779, 26 Dec 2026. On the parents' funding declaration page: when the form locks and opens again, and the
 * "Nothing has changed" button. The dates and the rule come from the server (src/lib/declaration-window.js), which refuses a locked
 * change whatever this file does. Switched off (settings.funding_declaration_lock), it draws nothing and the page is as it was. */
(function () {
  'use strict';
  var status = document.getElementById('status'), child = document.getElementById('child'), btn = document.getElementById('submit');
  if (!status || !child || !btn) return;
  var box = document.createElement('div'), W = null;
  box.id = 'decl-window'; box.setAttribute('role', 'status'); box.hidden = true;
  box.style.cssText = 'margin-top:12px;font-size:.92rem;line-height:1.55';
  status.insertAdjacentElement('afterend', box);

  function day(ymd) { return new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' }); }
  function para(text, bold) { var p = document.createElement('p'); p.style.margin = '0 0 8px'; if (bold) { var b = document.createElement('b'); b.textContent = bold + ' '; p.appendChild(b); } p.appendChild(document.createTextNode(text)); return p; }

  function draw() {
    var me = W && W.on && (W.children || []).filter(function (c) { return String(c.child_id) === String(child.value); })[0];
    box.innerHTML = ''; box.hidden = !me;
    if (btn.dataset.windowLocked) { btn.disabled = false; delete btn.dataset.windowLocked; }
    if (!me) return;
    if (W.state === 'locked' && !me.signed) {
      box.appendChild(para('We send our claim to the council by ' + day(W.claim_closes) + '. Please sign this form as soon as you can.', 'We have not had your declaration yet.'));
    } else if (W.state === 'locked' && !me.can_change) {
      box.appendChild(para('Your answers are locked until ' + day(W.claim_closes) + ' while we claim your funded hours. You can change them again from ' + day(W.reopens_on) + '.', 'We are sending our claim.'));
      box.appendChild(para('If something has changed now, please tell the office.'));
      btn.disabled = true; btn.dataset.windowLocked = '1';
      // the page's own line above says "submitting again will replace it", which is not true while it is locked
      var w = document.createTreeWalker(status, NodeFilter.SHOW_TEXT), n;
      while ((n = w.nextNode())) n.data = n.data.replace(/\s*Submitting again will replace it with an updated version\./, '');
    } else if (W.state === 'locked') {
      box.appendChild(para('The office has opened your form so you can change it. Please do it by ' + day(W.claim_closes) + '.'));
    } else {
      box.appendChild(para('You can change your answers until the end of ' + day(W.last_open) + '. They are then locked until ' + day(W.claim_closes) + ' while we claim your funded hours, and open again on ' + day(W.reopens_on) + '.', 'Before our next claim.'));
    }
    if (me.signed) {
      if (me.confirmed_at) box.appendChild(para('You told us nothing had changed on ' + new Date(me.confirmed_at).toLocaleDateString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'long' }) + '.'));
      var b = document.createElement('button'); b.type = 'button'; b.textContent = 'Nothing has changed'; b.id = 'decl-confirm';
      b.style.cssText = 'min-height:44px;padding:8px 18px;border:1.5px solid var(--lap-ink);border-radius:999px;background:transparent;color:var(--lap-ink);font:inherit;font-weight:700;cursor:pointer';
      b.addEventListener('click', function () { confirmSame(me, b); });
      box.appendChild(b);
    }
  }
  function confirmSame(me, b) {
    b.disabled = true;
    fetch('/welcome/declaration/api/confirm', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ child_id: me.child_id }) })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error); return d; }); })
      .then(function (d) { me.confirmed_at = d.confirmed_at; draw(); })
      .catch(function (e) { b.disabled = false; box.appendChild(para(e.message && e.message !== 'Failed to fetch' ? e.message : 'That did not save. Please check your connection and try again.')); });
  }
  function load() {
    fetch('/welcome/declaration/api/window', { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { W = d; draw(); }).catch(function () { /* the form works without it */ });
  }
  child.addEventListener('change', draw);
  // the page fills the child list, moves to the child in the top bar and signs without a change event: follow what it draws
  new MutationObserver(function () { draw(); }).observe(status, { childList: true });
  document.getElementById('form').addEventListener('submit', function () { setTimeout(load, 2500); });
  load();
})();
