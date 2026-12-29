/* wren-ask-anything.js — b707 (4 Dec 2026). "Ask about anything": a page (/ask-anything.html) and the box in Mail's
 * side panel. Answers show their sources. Nothing is ever sent from here. */
(function () {
  'use strict';
  var API = '/api/ask-history';
  var CSS = '.aa{color:var(--c-text);font-size:14px;min-width:0}.aa-page{max-width:820px;padding:14px 18px 60px}.aa h1{font-size:21px;margin:0 0 6px}.aa h2{font-size:16px;margin:24px 0 8px}' +
    '.aa p{margin:0 0 8px;line-height:1.55;overflow-wrap:anywhere}.aa .muted{color:var(--c-muted);font-size:12.5px}' +
    '.aa textarea{width:100%;box-sizing:border-box;min-height:70px;resize:vertical;font:inherit;font-size:15px;padding:9px 11px;border-radius:10px;border:1px solid var(--c-border);background:var(--c-bg);color:var(--c-text)}' +
    '.aa button{font:inherit;font-weight:700;font-size:13.5px;min-height:42px;padding:6px 16px;border-radius:10px;border:1px solid var(--c-border);background:var(--c-bg);color:var(--c-text);cursor:pointer}' +
    '.aa button.go{background:var(--c-blue);border-color:var(--c-blue);color:var(--c-on-blue,var(--c-on-fill))}.aa button:disabled{opacity:.5;cursor:default}' +
    '.aa :focus-visible{outline:3px solid var(--c-blue);outline-offset:2px}.aa .qa{border:1px solid var(--c-border);border-radius:12px;background:var(--c-surface);padding:11px 13px;margin:10px 0}' +
    '.aa .qa .q{font-weight:800}.aa .qa .a{white-space:pre-wrap}.aa .dk{border-left:4px solid var(--c-danger)}.aa details summary{cursor:pointer;font-weight:700;font-size:13px;min-height:30px}.aa li{margin-bottom:6px;font-size:13px;overflow-wrap:anywhere}' +
    '.aa .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px}';
  function style() { if (document.getElementById('aa-css')) return; var s = document.createElement('style'); s.id = 'aa-css'; s.textContent = CSS; document.head.appendChild(s); }
  function h(tag, attrs) {
    var el = document.createElement(tag), i, k;
    if (attrs) for (k in attrs) { var v = attrs[k]; if (v === null || v === undefined || v === false) continue; if (k === 'text') el.textContent = v; else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? '' : v); }
    for (i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, c) { if (c === null || c === undefined || c === false) return; if (Array.isArray(c)) c.forEach(function (x) { add(el, x); }); else el.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c))); }
  function api(u, o) { return window.Wren.api(u, o || {}); }
  function why(e) { return (e && (e.message || e.error)) || 'Something went wrong'; }

  function sources(list) {
    if (!list || !list.length) return null;
    return h('details', null, h('summary', null, 'Sources (' + list.length + ')'), h('ul', null, list.map(function (c) {
      return h('li', null, '[' + c.n + '] ' + [c.date, String(c.source || '').replace(/_/g, ' '), c.title, c.ref].filter(Boolean).join(' · '), c.excerpt ? h('div', { class: 'muted' }, c.excerpt) : null);
    })));
  }
  function card(question, r) {
    return h('div', { class: 'qa' + (r.answered ? '' : ' dk') }, h('p', { class: 'q' }, question), h('p', { class: 'a' }, r.answer), sources(r.citations),
      r.logged ? h('p', { class: 'muted' }, 'Put on the owner’s list' + (r.task_id ? ' (task ' + r.task_id + ')' : '') + ' so it can be answered.') : null);
  }
  /** mount(el, {compact}) → { ask(question, extra) } */
  function mount(el, o) {
    o = o || {}; style();
    var root = h('div', { class: 'aa' + (o.compact ? '' : ' aa-page') });
    el.textContent = ''; el.appendChild(root);
    var log = h('div', { 'aria-live': 'polite' });
    var ta = h('textarea', { 'aria-label': 'Your question', placeholder: 'For example: what did we decide about funding claims?' });
    try { var talk = sessionStorage.getItem('wrenTalkItOver'); if (talk) { ta.value = talk; sessionStorage.removeItem('wrenTalkItOver'); } } catch (_) {}   // b791: "Talk it through" from Needs you
    var go = h('button', { type: 'button', class: 'go', onclick: function () { send(ta.value); } }, 'Ask');
    var busy = false;
    function send(question, extra) {
      question = String(question || '').trim();
      if (!question || busy) return;
      busy = true; go.disabled = true;
      var wait = h('div', { class: 'qa' }, h('p', { class: 'q' }, question), h('p', { class: 'muted' }, 'The nursery’s own AI is reading. This can take a minute.'));
      log.appendChild(wait);
      var body = { question: question }; if (extra) for (var k in extra) body[k] = extra[k];
      api(API + '/ask', { method: 'POST', body: body }).then(function (r) { wait.replaceWith(card(question, r)); ta.value = ''; })
        .catch(function (e) { wait.replaceWith(h('div', { class: 'qa dk' }, h('p', { class: 'q' }, question), h('p', null, why(e)))); })
        .then(function () { busy = false; go.disabled = false; });
    }
    ta.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(ta.value); } });
    add(root, [o.compact ? h('p', { class: 'muted' }, 'Ask about anything we have talked about or decided. It never sends anything.') : [h('h1', null, 'Ask about anything'), h('p', { class: 'muted' }, 'Answers come from our own AI, from what has been said and written, with the sources. When it does not know, the question goes to the owner. Families appear as ids. It never sends anything.')],
      log, ta, h('div', { class: 'row' }, go)]);
    if (!o.compact) {
      var more = h('div'); root.appendChild(more);
      api(API).then(function (d) {
        d.history.forEach(function (x) { log.appendChild(card(x.question, x)); });
        add(more, h('p', { class: 'muted' }, (d.last_run ? 'History last brought up to date ' + new Date(d.last_run.ran_at).toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' }) + '.' : 'The history has not been built on this system yet.') +
          (d.unanswered ? ' ' + d.unanswered + ' questions are waiting for the owner.' : '') + (d.scope === 'full' ? '' : ' You see the parts about the nursery and Wren; money, personal and named staff matters are the owner’s.')));
        if (d.topics.length) add(more, h('h2', null, 'What we know and decided'));
        d.topics.forEach(function (t) {
          var share = d.owner ? h('button', { type: 'button', onclick: function () { var on = !t.shared; api(API + '/topics/' + t.slug + '/share', { method: 'POST', body: { shared: on } }).then(function () { t.shared = on; share.textContent = label(); }).catch(function (e) { share.textContent = why(e); }); } }) : null;
          function label() { return t.shared ? 'Shared · stop sharing' : 'Only you · share after reading'; }
          if (share) share.textContent = label();
          add(more, h('details', { class: 'qa' }, h('summary', null, t.title), h('p', { class: 'muted' }, 'Written ' + new Date(t.built_at).toLocaleDateString('en-GB') + ' by the nursery’s own AI. Check before relying on a figure.'), h('p', { class: 'a' }, t.body), sources(t.citations), share ? h('div', { class: 'row' }, share) : null));
        });
      }).catch(function (e) { more.appendChild(h('p', null, why(e))); });
    }
    return { ask: send };
  }
  window.WrenAskAnything = { mount: mount };
  function boot() { var el = document.querySelector('[data-ask-anything]'); if (el) mount(el, {}); }
  if (window._wrenReady) boot(); else document.addEventListener('wren:ready', boot, { once: true });
})();
