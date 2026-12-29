/* 25 Dec 2026: the page behind the bell when a workflow asks a member of staff a yes/no question. */
(function () {
  'use strict';
  var msg = document.getElementById('msg'); var box = document.getElementById('list');
  var want = Number(new URLSearchParams(location.search).get('id')) || 0;
  function call(url, opts) {
    opts = opts || {}; var h = { 'Content-Type': 'application/json' };
    var t = sessionStorage.getItem('wrenToken'); if (t) h.Authorization = 'Bearer ' + t;
    var d = localStorage.getItem('wrenDevice'); if (d) h['X-Wren-Device'] = d;
    return fetch(url, { method: opts.method || 'GET', headers: h, body: opts.body ? JSON.stringify(opts.body) : undefined }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(r.status === 401 ? 'Please sign in, then open this again.' : j.error || 'That did not work. Please try again.'); return j; });
    });
  }
  function el(tag, attrs, text) { var e = document.createElement(tag); Object.keys(attrs || {}).forEach(function (k) { e.setAttribute(k, attrs[k]); }); if (text) e.textContent = text; return e; }
  function card(q) {
    var c = el('section', { 'class': 'q' }); c.appendChild(el('h2', {}, q.question));
    c.appendChild(el('p', {}, (q.why ? q.why + '. ' : '') + 'Asked by the workflow “' + q.workflow + '”.'));
    var id = 'why-' + q.id; c.appendChild(el('label', { 'for': id }, 'Anything to add? (only needed if you say no)')); var ta = el('textarea', { id: id, maxlength: '400' }); c.appendChild(ta);
    var acts = el('div', { 'class': 'acts' });
    [['yes', 'Yes'], ['no', 'No, stop here']].forEach(function (b) {
      var btn = el('button', { type: 'button', 'class': b[0] }, b[1]);
      btn.addEventListener('click', function () {
        acts.querySelectorAll('button').forEach(function (x) { x.disabled = true; });
        call('/api/workflows/approvals/' + q.id + '/answer', { method: 'POST', body: { answer: b[0], reason: ta.value.trim() } })
          .then(function () { c.remove(); msg.textContent = b[0] === 'yes' ? 'Thank you. The workflow will carry on.' : 'Thank you. The workflow has stopped there.'; msg.tabIndex = -1; msg.focus(); })
          .catch(function (e) { msg.textContent = e.message; acts.querySelectorAll('button').forEach(function (x) { x.disabled = false; }); });
      });
      acts.appendChild(btn);
    });
    c.appendChild(acts); return c;
  }
  call('/api/workflows/mine').then(function (d) {
    var l = d.questions || []; l.sort(function (a, b) { return (b.id === want) - (a.id === want); });
    msg.textContent = l.length ? '' : 'There is nothing waiting for you. Somebody may have answered already.';
    l.forEach(function (q) { box.appendChild(card(q)); });
  }).catch(function (e) { msg.textContent = e.message; });
})();
