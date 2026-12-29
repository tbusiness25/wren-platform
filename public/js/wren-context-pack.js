/**
 * wren-context-pack.js — b670 (28 Nov 2026)
 *
 * The context pack shown ABOVE an inbound email (Comms → Inbox) or a parent's portal message:
 * who it is, the background, what they want, the documents gathered, a draft reply and what to check.
 *
 *   WrenContextPack.mount(el, { kind: 'email'|'message', id, onDraft(text, mode), onOpenEmail(id) })
 *
 * onDraft is called when a person presses "Use draft" (mode 'use') or "Edit" (mode 'edit'). The page that mounted
 * the pack puts the text in ITS reply box. This component never sends anything and has no send button.
 * A safeguarding pack has no draft and no buttons: it points at the DSL.
 */
(function () {
  'use strict';
  var API = '/api/context-packs';
  var cache = {};                                   // 'email:12' -> pack
  var TYPE_LABEL = { question: 'A question', documents: 'Wants documents', complaint: 'A complaint',
    change_of_details: 'Change of details', money: 'About money', safeguarding: 'Safeguarding' };
  var WHO_LABEL = { family: 'Family', prospect: 'Prospective family', supplier: 'Supplier', authority: 'Authority',
    staff: 'Staff', unknown: 'Not on file' };

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function api(url, opts) { return window.Wren.api(url, opts || {}); }
  function toast(m, k) { try { window.Wren.toast(m, k || 'info'); } catch (_) {} }
  function why(e) { return (e && (e.message || e.error)) || 'Something went wrong'; }
  function ensureCss() {
    if (document.querySelector('link[data-cxp]')) return;
    var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = '/css/wren-context-pack.css?v=b670-1'; l.setAttribute('data-cxp', '1');
    document.head.appendChild(l);
  }
  function marked(text) { return esc(text).replace(/\[CHECK:[^\]]*\]/g, function (m) { return '<span class="cxp-check-mark">' + m + '</span>'; }); }

  function docHtml(d) {
    var h = '<div class="cxp-doc"><div class="cxp-doc-top"><span class="cxp-doc-title">' + esc(d.title) + '</span>'
      + '<span class="cxp-chip">Draft</span>'
      + (d.href ? '<a href="' + esc(d.href) + '" target="_blank" rel="noopener">Open</a>' : '') + '</div>';
    if (d.facts && d.facts.balance) h += '<p class="cxp-foot">Balance ' + esc(d.facts.balance) + (d.facts.lines != null ? ' · ' + esc(d.facts.lines) + ' lines' : '') + '</p>';
    if (d.check) h += '<p class="cxp-doc-check">' + esc(d.check) + '</p>';
    if (d.rows && d.rows.length) {
      h += '<details><summary>Show the last ' + d.rows.length + ' lines</summary><div class="cxp-table-wrap"><table class="cxp-table"><thead><tr>'
        + '<th>Date</th><th>What</th><th class="num">Charged</th><th class="num">Paid</th><th class="num">Balance</th></tr></thead><tbody>'
        + d.rows.map(function (r) { return '<tr><td>' + esc(r.date) + '</td><td>' + esc(r.what) + '</td><td class="num">' + esc(r.debit) + '</td><td class="num">' + esc(r.credit) + '</td><td class="num">' + esc(r.balance) + '</td></tr>'; }).join('')
        + '</tbody></table></div></details>';
    }
    if (d.body_md) h += '<details><summary>Show the draft</summary><pre>' + marked(d.body_md) + '</pre></details>';
    return h + '</div>';
  }

  function render(el, o, p) {
    if (!p) { el.innerHTML = '<div class="cxp"><div class="cxp-wait">No context pack for this one yet. <button type="button" class="cxp-btn" data-cxp="build">Prepare it</button></div></div>'; wire(el, o, p); return; }
    var who = p.who || {}, dsl = p.route === 'dsl';
    var h = '<div class="cxp' + (dsl ? ' is-dsl' : '') + '"><div class="cxp-head"><p class="cxp-title">Context pack</p>'
      + '<span class="cxp-chip">' + esc(WHO_LABEL[who.kind] || 'Not on file') + '</span>'
      + '<span class="cxp-chip' + (dsl ? ' dsl' : '') + '">' + esc(TYPE_LABEL[p.request_type] || 'A question') + '</span>';
    if (!dsl && p.confidence != null) {
      var c = Number(p.confidence), cls = c >= 0.75 ? 'conf-high' : (c >= 0.5 ? 'conf-mid' : 'conf-low');
      h += '<span class="cxp-chip ' + cls + '">Confidence ' + Math.round(c * 100) + '%</span>';
    }
    h += '</div><div class="cxp-body">';

    if (dsl) {
      h += '<div class="cxp-dsl"><strong>Safeguarding: pass this to the DSL</strong>'
        + '<p>Wren has not drafted a reply and will not. Do not answer from here.</p>'
        + '<a class="cxp-btn" href="/safeguarding.html">Open safeguarding</a></div>';
    }

    h += '<div class="cxp-sec"><h4>Who</h4><p>' + esc(who.label || 'Not on file') + '</p>';
    if (who.links && who.links.length) h += '<div class="cxp-links">' + who.links.map(function (l) { return '<a href="' + esc(l.href) + '" target="_blank" rel="noopener">' + esc(l.label) + '</a>'; }).join('') + '</div>';
    h += '</div>';

    if (p.request_summary) h += '<div class="cxp-sec"><h4>What they want</h4><p>' + esc(p.request_summary) + '</p></div>';

    var bg = p.background || [];
    h += '<div class="cxp-sec"><h4>Background</h4>' + (bg.length
      ? '<ul class="cxp-list">' + bg.map(function (b) {
          var link = b.email_id && o.onOpenEmail ? ' <a href="#" data-cxp-email="' + esc(b.email_id) + '">open</a>'
            : (b.link ? ' <a href="' + esc(b.link) + '" target="_blank" rel="noopener">open</a>' : '');
          return '<li>' + esc(b.line) + link + '</li>';
        }).join('') + '</ul>'
      : '<p>Nothing on file for this sender.</p>') + '</div>';

    if (!dsl && p.documents && p.documents.length) h += '<div class="cxp-sec"><h4>Documents gathered · drafts to check</h4>' + p.documents.map(docHtml).join('') + '</div>';

    if (!dsl) {
      if (p.draft_reply) {
        h += '<div class="cxp-sec"><h4>Draft reply · written on the nursery’s own AI</h4><div class="cxp-draft">' + marked(p.draft_reply) + '</div>'
          + '<div class="cxp-actions"><button type="button" class="cxp-btn primary" data-cxp="use">Use draft</button>'
          + '<button type="button" class="cxp-btn" data-cxp="edit">Edit</button>'
          + '<button type="button" class="cxp-btn" data-cxp="build">Prepare again</button></div></div>';
      } else {
        h += '<div class="cxp-sec"><div class="cxp-unavail">' + esc(p.unavailable || 'No draft reply was written.') + '</div>'
          + '<div class="cxp-actions"><button type="button" class="cxp-btn" data-cxp="build">Prepare again</button></div></div>';
      }
    }

    var checks = p.checks || [];
    if (checks.length) h += '<div class="cxp-sec"><h4>' + (dsl ? 'What to do' : 'Check before you use it') + '</h4><ul class="cxp-list">' + checks.map(function (c) { return '<li>' + esc(c) + '</li>'; }).join('') + '</ul></div>';

    h += '<p class="cxp-foot">' + (p.model ? 'Written by ' + esc(p.model) + ' on ' + esc(p.host || 'the nursery’s own box') + (p.duration_ms ? ' in ' + (p.duration_ms / 1000).toFixed(1) + 's. ' : '. ') : '')
      + 'Nothing left the building, and nothing is sent until a person presses send.' + (p.used_at ? ' Draft taken ' + esc(String(p.used_at).slice(0, 10)) + '.' : '') + '</p>';
    h += '</div></div>';
    el.innerHTML = h;
    wire(el, o, p);
  }

  function wire(el, o, p) {
    Array.prototype.forEach.call(el.querySelectorAll('[data-cxp]'), function (b) {
      b.addEventListener('click', function () {
        var act = b.getAttribute('data-cxp');
        if (act === 'build') { build(el, o, true); return; }
        if (!p || !p.draft_reply || p.route === 'dsl') return;
        if (o.onDraft) o.onDraft(p.draft_reply, act);
        api(API + '/' + o.kind + '/' + o.id + '/used', { method: 'POST' }).catch(function () { /* a label only */ });
      });
    });
    Array.prototype.forEach.call(el.querySelectorAll('[data-cxp-email]'), function (a) {
      a.addEventListener('click', function (ev) { ev.preventDefault(); o.onOpenEmail(parseInt(a.getAttribute('data-cxp-email'), 10)); });
    });
  }

  function build(el, o, force) {
    el.innerHTML = '<div class="cxp"><div class="cxp-wait">Preparing the context pack on the nursery’s own AI. This can take a minute.</div></div>';
    var call = force ? api(API + '/' + o.kind + '/' + o.id + '/build', { method: 'POST' }) : api(API + '/' + o.kind + '/' + o.id);
    return call.then(function (d) {
      cache[o.kind + ':' + o.id] = d.pack || null;
      if (el.isConnected) render(el, o, d.pack);
      if (o.onLoaded) o.onLoaded(d.pack);
    }).catch(function (e) {
      if (el.isConnected) el.innerHTML = '<div class="cxp"><div class="cxp-wait">' + esc(why(e)) + '</div></div>';
    });
  }

  function mount(el, o) {
    if (typeof el === 'string') el = document.getElementById(el);
    if (!el || !o || !o.id) return;
    ensureCss();
    var key = o.kind + ':' + o.id;
    if (Object.prototype.hasOwnProperty.call(cache, key)) { render(el, o, cache[key]); return; }
    el.innerHTML = '<div class="cxp"><div class="cxp-wait">Looking for the context pack…</div></div>';
    api(API + '/' + o.kind + '/' + o.id + '?build=0').then(function (d) {
      if (d.pack) { cache[key] = d.pack; if (el.isConnected) render(el, o, d.pack); if (o.onLoaded) o.onLoaded(d.pack); return; }
      return build(el, o, false);
    }).catch(function (e) {
      if (el.isConnected) el.innerHTML = '<div class="cxp"><div class="cxp-wait">' + esc(why(e)) + '</div></div>';
    });
  }

  window.WrenContextPack = { mount: mount, _cache: cache, toast: toast };
})();
