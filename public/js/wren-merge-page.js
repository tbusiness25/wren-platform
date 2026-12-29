(function () {
  'use strict';
  var CFG = window.WREN_MERGE;
  if (!CFG || !Array.isArray(CFG.tabs)) return;
  var APP = CFG.app || '';                       // b686: 'nest' | 'seed' under wren-app-shell.js; '' on Roost
  var PORTAL = CFG.portalName || 'Roost';
  var PROBES = { induction: true };              // shown unless the answer is a clear no
  var PARENTS = APP === 'parents', HOST = PARENTS && CFG.host === true;   // b687
  var GATES = {}, ENQUIRY = false, hostKids = null, acts = null;          // b687
  var MGR = ['manager', 'deputy_manager', 'admin', 'headteacher', 'business_manager'];   // wren-shell-v2.js isMgr
  var root, bar, sub, note, stage, tabs = [], frames = {}, current = null, started = false;
  // The first page opened gets the old link's own query and hash; later tabs open clean.
  // A link built by string-joining can arrive as ?wm=profile?id=7 (two question marks): read it kindly.
  var QUERY = (function () {
    var raw = (location.search || '').replace(/^\?/, '');
    var m = /(?:^|&)wm=([^&?]*)\??/.exec(raw);
    var wm = '';
    if (m) { try { wm = decodeURIComponent(m[1]); } catch (e) { wm = m[1]; } raw = (raw.slice(0, m.index) + '&' + raw.slice(m.index + m[0].length)).replace(/^&+|&+$/g, '').replace(/&&+/g, '&'); }
    return { wm: wm, rest: raw };
  })();
  var carry = (function () {
    var hash = (location.hash || '').replace(/^#/, ''), h = '';
    if (/^tab=/.test(hash)) { var m = /(?:^|&)h=([^&]*)/.exec(hash); if (m) { try { h = decodeURIComponent(m[1]); } catch (e) { h = ''; } } }
    else h = hash;
    return { q: QUERY.rest, h: h };
  })();

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }

  function resourcesLink() {                         // 1428: fails closed: no answer, no link
    var s = document.createElement('script'); s.src = '/js/wren-resources-switch.js?v=1428';
    s.onload = function () {
      var W = window.WrenResourcesSwitch; if (!W) return;
      W.ready().then(function (on) {
        var head = root && root.querySelector('.wm-head');
        if (!on || !W.url || !head || head.querySelector('.wm-resources')) return;
        head.insertAdjacentHTML('beforeend', '<a class="wm-resources" href="' + esc(W.url) + '" target="_blank" rel="noopener" aria-label="Resources, opens in a new tab">Resources <span aria-hidden="true">↗</span></a>');
      });
    };
    document.head.appendChild(s);
  }

  function wanted() {
    var t = QUERY.wm;
    var m = /^tab=([^&]*)/.exec((location.hash || '').replace(/^#/, ''));
    if (m) { try { t = decodeURIComponent(m[1]); } catch (e) { t = m[1]; } }
    if (CFG.aliases && CFG.aliases[t]) t = CFG.aliases[t];
    var parts = String(t).split('/');
    return { tab: parts[0] || '', view: parts[1] || '' };
  }

  var FLAGS = null;
  // Wren IT (25 Dec 2026): a tab whose page has moved to Wren IT is left out and named in one line with a link. Only while the switch is on.
  var MOVED = null, movedTabs = [];
  function movedAway(t) {
    if (!MOVED || !t.src) return false;
    var u = String(t.src), p = u.split(/[?#]/)[0], want = /[?&]tabs=([^&#]*)/.exec(u);
    var list = want && /^\/admin\/[^/]+\/[^/]+$/.test(p) ? want[1].split(',').map(function (x) { return p.replace(/[^/]+$/, x); }) : [p];
    if (!list.every(function (x) { return (MOVED.paths || []).indexOf(x) !== -1; })) return false;
    if (movedTabs.indexOf(t.label) === -1) movedTabs.push(t.label);
    return true;
  }
  function allowed(user, caps, t) {
    if (movedAway(t)) return false;
    if (t.flag && !(FLAGS && FLAGS[t.flag + '_enabled'] === true)) return false;   // fail closed, as the shell does for Fledge
    if (t.probe && PROBES[t.probe] !== true) return false;                         // b686: fail closed
    if (PARENTS) {                                                                 // b687: the parents app has no roles
      if (t.gated && GATES[t.gated] !== true) return false;                        // fail closed, as the More tile does
      if (ENQUIRY && !t.host && !t.views && !t.panel) {
        var S = window.LapShell;
        if (!S || !S.enquiryAllowed || !S.enquiryAllowed(location.pathname + '?wm=' + (t.wmKey || t.id))) return false;
      }
      return true;
    }
    var role = (user && user.role) || '';
    var owner = Number(user && user.id) === 1;
    if (t.role === 'owner' && !owner) return false;
    if (t.role === 'manager' && MGR.indexOf(role) === -1) return false;
    if (Array.isArray(t.roleAny) && !owner && t.roleAny.indexOf(role) === -1) return false;
    if (t.capability && !owner) {
      var known = caps && !caps.unanswered;
      if (!known) { if (t.strict) return false; }
      else if (t.strict || !caps.manager) {
        var want = String(t.capability).split('|'), held = caps.capabilities || [];
        if (!want.some(function (k) { return held.indexOf(k.trim()) !== -1; })) return false;
      }
    }
    return true;
  }

  function withEmbed(src, first) {
    var hashAt = src.indexOf('#');
    var hash = hashAt === -1 ? '' : src.slice(hashAt);
    var base = hashAt === -1 ? src : src.slice(0, hashAt);
    var extra = 'embed=1' + (first && carry.q ? '&' + carry.q : '');
    if (APP && first && carry.q && base.indexOf('?') !== -1) {
      // b686: the old link's own query wins over the tab's default (/inset-workbook.html?room=preschool must not open the baby room)
      try {
        var qs = new URLSearchParams(base.slice(base.indexOf('?') + 1)), cq = new URLSearchParams(carry.q);
        cq.forEach(function (v, k) { qs.delete(k); });
        var left = qs.toString();
        base = base.slice(0, base.indexOf('?')) + (left ? '?' + left : '');
      } catch (e) {}
    }
    base += (base.indexOf('?') === -1 ? '?' : '&') + extra;
    if (first && carry.h) hash = '#' + carry.h;
    return base + hash;
  }

  /* The framed page's own chrome. The shell already skips its topbar and sidebar inside a frame;
   * this covers the pages built on the two older shells, lets the page scroll (the shell's body is
   * overflow:hidden because #wren-main normally scrolls), and drops the topbar clearance. */
  var FRAME_CSS =
    'html,body{height:100%!important}' +
    /* :not(#…) twice: the shell's own topbar clearance is written with an id in its selector */
    'html body:not(#wm-a):not(#wm-b){overflow:auto!important;padding-top:0!important;margin-top:0!important}' +
    '#wren-sidebar,#wren-topbar,#wren-quickbar,#wren-app-topbar,#wren-app-bottom,#wren-app-drawer,#wren-session-warning,.sidebar-overlay{display:none!important}' +
    '#wren-main{margin-left:0!important;max-width:100%!important;padding-top:0!important;margin-top:0!important}' +
    '#wren-app-content{padding-top:0!important;padding-bottom:0!important}' +
    'body.wren-embedded-spa #wren-main{height:100%!important}' +
    /* on paper the page runs on to the next sheet instead of scrolling */
    '@media print{html,body,body.wren-embedded-spa #wren-main{height:auto!important}html body:not(#wm-a):not(#wm-b),body.wren-embedded-spa #wren-main{overflow:visible!important}}';
  /* b686 — Seed's shell pads its content 14px a side and centres it at 1100px; inside a frame the shell
   * builds no <main>, so the framed page is given the same measure here. */
  var SEED_FRAME_CSS =
    'html body.wren-embedded-app:not(#wm-a):not(#wm-b){padding-left:14px!important;padding-right:14px!important;padding-top:10px!important}' +
    'body.wren-embedded-app>#wren-content,body.wren-embedded-app>.hr-measure{max-width:1100px;margin-left:auto;margin-right:auto}';
  function dress(f) {
    try {
      var d = f.contentDocument;
      if (!d || !d.documentElement || d.getElementById('wm-frame-css')) return;
      var st = d.createElement('style'); st.id = 'wm-frame-css'; st.textContent = FRAME_CSS + (APP === 'seed' ? SEED_FRAME_CSS : '');
      (d.head || d.documentElement).appendChild(st);
      d.addEventListener('keydown', printKey);
      follow(f);
    } catch (e) { /* not ready or not ours: leave it */ }
  }
  /* 27 Dec 2026 — printing. The paper should carry the page in the tab, all of it, without the tabs. Ctrl+P (or Cmd+P) prints the
   * framed page itself. Print in the browser's own menu cannot be caught, so there the frame is first made as long as its page. */
  function onShow() { var fs = stage ? stage.querySelectorAll('iframe.wm-frame') : [], i; for (i = 0; i < fs.length; i++) if (!fs[i].hidden) return fs[i]; return null; }
  function printKey(e) {
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || String(e.key).toLowerCase() !== 'p') return;
    try { var f = onShow(), w = f && f.contentWindow; if (!w || !w.document.body) return; e.preventDefault(); w.focus(); w.print(); } catch (x) { /* the browser prints the whole page */ }
  }
  document.addEventListener('keydown', printKey);
  window.addEventListener('beforeprint', function () {
    var f = onShow(); if (!f) return;
    try {
      var d = f.contentDocument, m = d.getElementById('wren-main'); f.style.cssText = 'position:static;width:680px;height:400px';   // an A4 sheet less its margins
      f.style.height = Math.max(d.documentElement.scrollHeight, d.body.scrollHeight, m ? m.scrollHeight : 0) + 40 + 'px';
    } catch (x) { f.style.cssText = ''; }
  });
  window.addEventListener('afterprint', function () { var f = onShow(); if (f) f.style.cssText = ''; });
  /* One appearance for the page and everything framed in it. The framed page works its own out from the
   * same saved choice, so normally they agree already; this holds them together when they do not (a mode
   * changed while a tab is open, or a framed page that has only got as far as the nursery's default). The
   * appearance engine expresses a look as data-wren-theme plus --c-* values set on <html>: both are copied. */
  function sameLook(d) {
    var out = document.documentElement, de = d.documentElement, i, n;
    if (PARENTS) {   // b687: the parents shell's look is data-lap-theme, two classes and the Appearance palette's --* values
      var lt = out.getAttribute('data-lap-theme');
      if (lt) { if (de.getAttribute('data-lap-theme') !== lt) de.setAttribute('data-lap-theme', lt); } else if (de.hasAttribute('data-lap-theme')) de.removeAttribute('data-lap-theme');
      ['lap-dark', 'lap-custom'].forEach(function (c) { var on = out.classList.contains(c); if (de.classList.contains(c) !== on) de.classList.toggle(c, on); });
      var pw = {};
      for (i = 0; i < out.style.length; i++) { n = out.style[i]; if (n.indexOf('--') === 0) pw[n] = out.style.getPropertyValue(n); }
      for (i = de.style.length - 1; i >= 0; i--) { n = de.style[i]; if (n.indexOf('--') === 0 && !(n in pw)) de.style.removeProperty(n); }
      for (n in pw) if (de.style.getPropertyValue(n) !== pw[n]) de.style.setProperty(n, pw[n]);
      return;
    }
    var th = out.getAttribute('data-wren-theme');
    if (th && de.getAttribute('data-wren-theme') !== th) de.setAttribute('data-wren-theme', th);
    var want = {};
    for (i = 0; i < out.style.length; i++) { n = out.style[i]; if (n.indexOf('--c-') === 0) want[n] = out.style.getPropertyValue(n); }
    for (i = de.style.length - 1; i >= 0; i--) { n = de.style[i]; if (n.indexOf('--c-') === 0 && !(n in want)) de.style.removeProperty(n); }
    for (n in want) if (de.style.getPropertyValue(n) !== want[n]) de.style.setProperty(n, want[n]);
  }
  function follow(f) {
    try {
      var d = f.contentDocument; if (!d || !d.documentElement) return;
      sameLook(d);
      if (d.documentElement.__wmLook) return;
      d.documentElement.__wmLook = true;
      // the framed page's own shell may set its look a moment later: put it back in step
      new (f.contentWindow.MutationObserver || MutationObserver)(function () { try { sameLook(d); } catch (e) {} })
        .observe(d.documentElement, { attributes: true, attributeFilter: PARENTS ? ['data-lap-theme', 'class', 'style'] : ['data-wren-theme', 'style'] });
    } catch (e) {}
  }
  try {
    new MutationObserver(function () { Object.keys(frames).forEach(function (k) { try { var d = frames[k].contentDocument; if (d && d.documentElement) sameLook(d); } catch (e) {} }); })
      .observe(document.documentElement, { attributes: true, attributeFilter: PARENTS ? ['data-lap-theme', 'class', 'style'] : ['data-wren-theme', 'style'] });
  } catch (e) {}

  /* b686 — which addresses belong in this page's frames: the pages its tabs frame, plus CFG.inside prefixes. */
  function normPath(p) { return String(p || '').replace(/\.html$/, '').replace(/\/+$/, '') || '/'; }
  var LEAVES = null;
  function leaves() {
    if (LEAVES) return LEAVES;
    LEAVES = {};
    CFG.tabs.forEach(function (t) {
      (t.views || [t]).forEach(function (v) {
        if (!v.src) return;
        var k = normPath(v.src.split(/[?#]/)[0]);
        if (!LEAVES[k]) LEAVES[k] = { tab: t.id, view: t.views ? v.id : '' };
      });
    });
    return LEAVES;
  }
  function isInside(pathname) {
    var p = normPath(pathname);
    if (leaves()[p]) return true;
    return (CFG.inside || []).some(function (pre) { return p === pre || p.indexOf(pre + '/') === 0; });
  }
  function plain(u) { try { u.searchParams.delete('embed'); } catch (e) {} return u.pathname + u.search + u.hash; }
  /* The framed page went somewhere that is not part of this page (it set location itself, or the sign-in
     page answered): give that address the whole window. True when it did. */
  function hoist(f) {
    try {
      var loc = f.contentWindow.location;
      if (loc.protocol === 'about:' || loc.origin !== location.origin) return false;
      if (isInside(loc.pathname)) return false;
      f.hidden = true;
      window.location.assign(plain(new URL(loc.href)));
      return true;
    } catch (e) { return false; }
  }
  /* A link clicked inside a frame: another tab of this page opens that tab; anything else takes the window. */
  function stayInside(f) {
    try {
      var d = f.contentDocument; if (!d || d.documentElement.__wmClicks) return;
      d.documentElement.__wmClicks = true;
      d.addEventListener('click', function (e) {
        var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || a.target === '_blank' || a.hasAttribute('download')) return;
        var raw = a.getAttribute('href') || '';
        if (!raw || raw.charAt(0) === '#' || /^(javascript|mailto|tel|blob|data):/i.test(raw)) return;
        var u; try { u = new URL(a.href, d.location.href); } catch (err) { return; }
        if (u.origin !== location.origin) return;
        var here = normPath(d.location.pathname), there = normPath(u.pathname);
        if (there === here) return;
        var leaf = leaves()[there];
        var q = u.search, h = u.hash;
        if (!leaf && there === normPath(location.pathname)) {      // this merged page, another tab: /…?wm=tab[/view]&id=7
          var want = u.searchParams.get('wm') || '';
          var hm = /^#tab=([^&]*)/.exec(u.hash || '');
          if (hm) { try { want = decodeURIComponent(hm[1]); } catch (err2) { want = hm[1]; } }
          if (CFG.aliases && CFG.aliases[want]) want = CFG.aliases[want];
          var parts = String(want).split('/');
          var tt = CFG.tabs.filter(function (x) { return x.id === parts[0]; })[0];
          if (!tt && HOST && !want && tabs[0]) { e.preventDefault(); show(tabs[0].id, '', true); return; }   // b687: a link back to the page these tabs sit on
          if (!tt) return;
          var vv = tt.views ? (tt.views.filter(function (x) { return x.id === parts[1]; })[0] || tt.views[0]) : null;
          var srcU; try { srcU = new URL((vv || tt).src || '', location.href); } catch (err3) { return; }
          if (!(vv || tt).src) { e.preventDefault(); show(tt.id, vv ? vv.id : '', true); return; }
          u.searchParams.delete('wm');
          srcU.searchParams.forEach(function (val, key) { if (!u.searchParams.has(key)) u.searchParams.set(key, val); });
          var hh = /(?:^|&)h=([^&]*)/.exec((u.hash || '').replace(/^#/, ''));
          u = new URL(srcU.pathname + u.search + (hm ? (hh ? '#' + decodeURIComponent(hh[1]) : '') : u.hash), location.href);
          there = normPath(u.pathname);
          leaf = { tab: tt.id, view: vv && tt.views ? vv.id : '' };
        }
        if (leaf) {
          var cur = current ? frames[current.tab + '/' + current.view] : null;
          var same = cur === f && current && leaf.tab === current.tab && leaf.view === current.view;
          if (same) return;
          e.preventDefault();
          show(leaf.tab, leaf.view, true);
          var t = frames[leaf.tab + '/' + leaf.view];
          if (t && t.tagName === 'IFRAME' && (u.search || u.hash)) {
            u.searchParams.set('embed', '1');
            if (t.contentWindow && normPath(t.contentWindow.location.pathname) === there && t.contentWindow.location.search === u.search && t.contentWindow.location.hash === u.hash) return;
            t.removeAttribute('data-wm-loaded'); t.src = u.pathname + u.search + u.hash;
          }
          return;
        }
        if (isInside(u.pathname)) return;
        e.preventDefault();
        window.location.assign(plain(u));
      }, true);
    } catch (e) {}
  }
  /* Under the app shell the document scrolls and the bars are fixed: give the page the height between them. */
  function fit() {
    if (!APP || !root) return;
    if (HOST && !(current && away())) { root.style.height = ''; return; }   // b687: on the page's own tab the document scrolls as it always did
    try {
      var bottom = document.getElementById('wren-app-bottom') || (PARENTS ? document.querySelector('.lap-bn') : null), floor = window.innerHeight;
      if (bottom) { var cs = getComputedStyle(bottom), r = bottom.getBoundingClientRect(); if (cs.display !== 'none' && cs.visibility !== 'hidden' && r.height > 0 && r.top > 0 && r.top < floor) floor = r.top; }
      window.scrollTo(0, 0);
      root.style.height = Math.max(280, Math.floor(floor - root.getBoundingClientRect().top)) + 'px';
    } catch (e) {}
  }

  function frameFor(tab, view) {
    var key = tab.id + '/' + (view ? view.id : '');
    if (frames[key]) return frames[key];
    var leaf = view || tab;
    if (leaf.host) return null;                        // b687: the page's own content, not a frame
    if (leaf.panel) {                                  // b687: a short list of buttons (the shell's tools, or links)
      var pn = document.createElement('div');
      pn.className = 'wm-panel';
      pn.setAttribute('data-wm-frame', key);
      pn.setAttribute('data-wm-loaded', '1');
      pn.hidden = true;
      pn.innerHTML = leaf.panel.map(function (it, i) {
        var inner = '<span class="wm-panel-i" aria-hidden="true">' + esc(it.icon || '') + '</span><span class="wm-panel-text"><span class="wm-panel-t">' + esc(it.label) + '</span>' +
          (it.sub ? '<span class="wm-panel-sub">' + esc(it.sub) + '</span>' : '') + '</span><span class="wm-panel-chev" aria-hidden="true">›</span>';
        return it.href ? '<a class="wm-panel-row" href="' + esc(it.href) + '">' + inner + '</a>'
                       : '<button type="button" class="wm-panel-row" data-wm-tool="' + esc(it.tool || '') + '" data-i="' + i + '">' + inner + '</button>';
      }).join('');
      pn.addEventListener('click', function (e) {
        var b = e.target.closest && e.target.closest('[data-wm-tool]');
        if (b) runTool(b.getAttribute('data-wm-tool'));
      });
      stage.appendChild(pn);
      frames[key] = pn;
      return pn;
    }
    if (leaf.href) {                                   // b686: a link out, not a framed page
      var o = document.createElement('div');
      o.className = 'wm-out';
      o.setAttribute('data-wm-frame', key);
      o.setAttribute('data-wm-loaded', '1');
      o.hidden = true;
      o.innerHTML = '<p class="wm-out-note">' + esc(leaf.hrefNote || 'This opens in another Wren app.') + '</p>' +
        '<a class="wm-out-link" href="' + esc(leaf.href) + '" rel="noopener">' + esc(leaf.hrefLabel || ('Open ' + leaf.label)) + ' →</a>';
      stage.appendChild(o);
      frames[key] = o;
      return o;
    }
    var f = document.createElement('iframe');
    f.className = 'wm-frame';
    f.title = view ? tab.label + ': ' + view.label : tab.label;
    f.setAttribute('data-wm-frame', key);
    f.hidden = true;
    var first = !started; started = true;
    var early = setInterval(function () { dress(f); }, 60);
    f.addEventListener('load', function () { clearInterval(early); if (APP && hoist(f)) return; dress(f); if (APP) stayInside(f); f.setAttribute('data-wm-loaded', '1'); });
    setTimeout(function () { clearInterval(early); }, 15000);
    f.src = withEmbed(view ? view.src : tab.src, first);
    stage.appendChild(f);
    frames[key] = f;
    return f;
  }

  /* b687 — the parents shell's own tools (Appearance, App lock, Report a bug …), by name. */
  function runTool(name) {
    try { var S = window.LapShell; if (S && S.tools && typeof S.tools[name] === 'function') S.tools[name](); } catch (e) {}
  }
  /* b687 — host mode: is a tab other than the page's own showing? */
  function away() { var t = current && tabs.filter(function (x) { return x.id === current.tab; })[0]; return !!(t && !t.host); }
  function hostShow(on) {
    if (!HOST || !hostKids) return;
    hostKids.forEach(function (el) { if (on) el.removeAttribute('data-wm-away'); else el.setAttribute('data-wm-away', '1'); });
    document.body.classList.toggle('wm-away', !on);
    stage.hidden = on;
    if (on) root.style.height = '';
    fit();
  }
  function show(tabId, viewId, push) {
    var tab = tabs.filter(function (t) { return t.id === tabId; })[0] || tabs[0];
    if (!tab) return;
    var views = tab.views || null;
    var view = views ? (views.filter(function (v) { return v.id === viewId; })[0] || views[0]) : null;
    current = { tab: tab.id, view: view ? view.id : '' };
    Array.prototype.forEach.call(bar.querySelectorAll('[role="tab"]'), function (b) {
      var on = b.getAttribute('data-tab') === tab.id;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.setAttribute('tabindex', on ? '0' : '-1');
      if (on && b.scrollIntoView) { try { b.scrollIntoView({ inline: 'nearest', block: 'nearest' }); } catch (e) {} }
    });
    var shownViews = views ? views.filter(function (v) { return !v.quiet || v.id === view.id; }) : [];
    if (shownViews.length > 1) {
      sub.hidden = false;
      sub.setAttribute('aria-label', tab.label);
      sub.innerHTML = shownViews.map(function (v) {
        return '<button type="button" class="wm-view' + (v.id === view.id ? ' active' : '') + '" data-view="' + esc(v.id) + '" aria-pressed="' + (v.id === view.id) + '">' + esc(v.label) + '</button>';
      }).join('');
      if (PARENTS) { try { var av = sub.querySelector('.wm-view.active'); if (av && av.scrollIntoView) av.scrollIntoView({ inline: 'nearest', block: 'nearest' }); } catch (e) {} }   // b687: the row scrolls sideways on a phone
    } else { sub.hidden = true; sub.innerHTML = ''; }
    note.hidden = !tab.note; note.textContent = tab.note || '';
    if (acts) {   // b687: the tab's own buttons
      var al = (view && view.actions) || tab.actions || [];
      acts.hidden = !al.length;
      acts.innerHTML = al.map(function (a) { return '<button type="button" class="wm-act" data-wm-tool="' + esc(a.tool) + '">' + esc(a.label) + '</button>'; }).join('');
    }
    var f = frameFor(tab, view);
    Object.keys(frames).forEach(function (k) { frames[k].hidden = frames[k] !== f; });
    stage.setAttribute('aria-labelledby', 'wm-tab-' + tab.id);
    if (HOST) {   // b687: the page's own tab keeps the page's own address, query and #hash
      hostShow(!!tab.host);
      root.setAttribute('data-wm-tab', tab.id);
      root.setAttribute('data-wm-view', view ? view.id : '');
      QUERY.wm = '';
      try {
        if (tab.host) {
          if (/^#tab=/.test(location.hash) || /[?&]wm=/.test(location.search)) {
            var keepQ = QUERY.rest ? '?' + QUERY.rest : '';
            if (push) history.pushState(null, '', location.pathname + keepQ); else history.replaceState(null, '', location.pathname + keepQ);
          }
        } else {
          var hh = '#tab=' + tab.id + (view && views.length > 1 ? '/' + view.id : '');
          if (push && location.hash !== hh) history.pushState(null, '', location.pathname + hh);
          else history.replaceState(null, '', location.pathname + hh);
        }
      } catch (e) {}
      return;
    }
    // The address becomes the plain one for this tab; the old link's query has been handed on already.
    var hash = '#tab=' + tab.id + (view && views.length > 1 ? '/' + view.id : '');
    try {
      if (push && location.hash !== hash) history.pushState(null, '', location.pathname + hash);
      else history.replaceState(null, '', location.pathname + hash);
    } catch (e) {}
    QUERY.wm = '';
    root.setAttribute('data-wm-tab', tab.id);
    root.setAttribute('data-wm-view', view ? view.id : '');
    document.title = PARENTS ? CFG.title + ' — Your Nursery' : (tab.label ? tab.label + ' · ' : '') + CFG.title + ' · ' + PORTAL;
  }

  function build(user, caps) {
    root = document.getElementById('wm-root');
    if (!root && HOST) {
      // b687: the tabs go above the old page's own content, straight under the top bar. What is on the page
      // now is remembered, so only that is hidden while another tab shows (a pop-up opened later is not).
      var skip = /^(SCRIPT|STYLE|LINK|TEMPLATE|NOSCRIPT)$/;
      hostKids = Array.prototype.filter.call(document.body.children, function (el) {
        return !skip.test(el.tagName) && !/(^|\s)(lap-top|lap-bn|lap-sheet|lap-fees|lap-intro|lap-install-modal)(\s|$)/.test(el.className || '') && !/^(lap-|wren-|wtour)/.test(el.id || '');
      });
      root = document.createElement('div'); root.id = 'wm-root'; root.className = 'wm-root wm-host';
      var top = document.querySelector('.lap-top');
      if (top && top.parentNode === document.body) document.body.insertBefore(root, top.nextSibling); else document.body.insertBefore(root, document.body.firstChild);
    }
    if (!root) return;
    tabs = CFG.tabs.filter(function (t) { return allowed(user, caps, t); }).map(function (t) {
      if (!t.views) return t;
      var c = {}; for (var k in t) c[k] = t[k];
      c.views = t.views.filter(function (v) { return allowed(user, caps, v); });
      return c;
    }).filter(function (t) { return !t.views || t.views.length; });
    root.innerHTML =
      '<header class="wm-head">' + (CFG.back ? '<a class="wm-back" href="' + esc(CFG.back.href) + '">← ' + esc(CFG.back.label) + '</a>' : '') +
      '<h1 class="wm-title"><span class="wm-ico" aria-hidden="true">' + esc(CFG.icon || '') + '</span>' + esc(CFG.title) + '</h1>' +
      (CFG.blurb ? '<p class="wm-blurb">' + esc(CFG.blurb) + '</p>' : '') + '</header>' +
      '<div class="wm-tabs" role="tablist" aria-label="' + esc(CFG.title) + '">' +
      tabs.map(function (t) {
        return '<button type="button" role="tab" class="wm-tab" id="wm-tab-' + esc(t.id) + '" data-tab="' + esc(t.id) + '" aria-controls="wm-stage">' + esc(t.label) + '</button>';
      }).join('') + '</div>' +
      '<div class="wm-views" id="wm-views" role="group" hidden></div>' +
      '<p class="wm-note" id="wm-note" hidden></p>' +
      (movedTabs.length ? '<p class="wm-note" data-it-moved>' + esc(movedTabs.join(', ')) + (movedTabs.length === 1 ? ' has' : ' have') + ' moved to ' + (MOVED.url ? '<a href="' + esc(MOVED.url) + '" target="_blank" rel="noopener">Wren IT</a>' : 'Wren IT') + '.</p>' : '') +
      (PARENTS ? '<div class="wm-acts" id="wm-acts" hidden></div>' : '') +
      '<div class="wm-stage" id="wm-stage" role="tabpanel"></div>';
    if (CFG.resources) resourcesLink();
    bar = root.querySelector('.wm-tabs'); sub = root.querySelector('#wm-views'); note = root.querySelector('#wm-note'); stage = root.querySelector('#wm-stage');
    if (PARENTS) {
      acts = root.querySelector('#wm-acts');
      acts.addEventListener('click', function (e) { var b = e.target.closest && e.target.closest('[data-wm-tool]'); if (b) runTool(b.getAttribute('data-wm-tool')); });
      // the child picked in the top bar reaches every open tab: each framed page listens for the shell's own event
      document.addEventListener('lap:child', function (e) {
        Object.keys(frames).forEach(function (k) {
          try { var d = frames[k].contentDocument; if (d) d.dispatchEvent(new CustomEvent('lap:child', { detail: { id: e.detail ? e.detail.id : null } })); } catch (err) {}
        });
      });
      if (HOST) {
        stage.hidden = true; if (tabs.length < 2) root.hidden = true;
        // a link on the page's own content to one of its tabs (/welcome/invoices?wm=funding) opens the tab, with no reload
        document.addEventListener('click', function (e) {
          var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
          if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || a.target === '_blank') return;
          var u; try { u = new URL(a.href, location.href); } catch (err) { return; }
          if (u.origin !== location.origin || normPath(u.pathname) !== normPath(location.pathname)) return;
          var want = u.searchParams.get('wm') || '';
          if (!want) return;
          if (CFG.aliases && CFG.aliases[want]) want = CFG.aliases[want];
          var parts = want.split('/');
          if (!tabs.some(function (x) { return x.id === parts[0]; })) return;
          e.preventDefault(); show(parts[0], parts[1] || '', true);
        });
      }
      try { if (CFG.title && window.LapShell && window.LapShell.setTitle && CFG.setTitle !== false) window.LapShell.setTitle(CFG.title); } catch (e) {}
    }
    if (!tabs.length) {
      stage.innerHTML = movedTabs.length ? '' : '<p class="wm-empty">Nothing on this page is open to your sign-in. Ask the manager if you need it.</p>';
      root.setAttribute('data-wm-ready', '1');
      return;
    }
    if (tabs.length === 1) bar.classList.add('wm-tabs-one');
    bar.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[role="tab"]');
      if (b) show(b.getAttribute('data-tab'), '', true);
    });
    bar.addEventListener('keydown', function (e) {
      var list = Array.prototype.slice.call(bar.querySelectorAll('[role="tab"]'));
      var i = list.indexOf(document.activeElement); if (i < 0) return;
      var n = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : -1;
      if (n < 0 || n >= list.length || n === i) return;
      e.preventDefault(); list[n].focus(); show(list[n].getAttribute('data-tab'), '', true);
    });
    sub.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[data-view]');
      if (b && current) show(current.tab, b.getAttribute('data-view'), true);
    });
    var go = function (ev) {
      // b687: on a page that only gained tabs, the page's own #hash (invoices' #how-to-pay) is not a tab change
      if (HOST && ev && ev.type === 'hashchange' && !/^#tab=/.test(location.hash) && !away()) return;
      var w = wanted(); show(w.tab, w.view, false);
    };
    if (HOST && !wanted().tab) started = true;   // b687: the page's own query (/welcome/diary?date=…) is not handed to a tab opened later
    window.addEventListener('hashchange', go);
    window.addEventListener('popstate', go);
    if (APP) { fit(); window.addEventListener('resize', fit); window.addEventListener('orientationchange', fit); setTimeout(fit, 400); setTimeout(fit, 1500); }
    go();
    root.setAttribute('data-wm-ready', '1');
  }

  // Reached from a link inside another tab's frame: take over the whole window instead of nesting.
  try { if (window.self !== window.top) { window.top.location.replace(location.href); return; } } catch (e) {}

  function jwtUser() {
    try { var t = sessionStorage.getItem('wrenToken'); return t ? JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) : null; } catch (e) { return null; }
  }
  function boot(ev) {
    if (boot.done) return; boot.done = true;
    // Wren IT: ask first what has moved, for a second at most; no answer means nothing has.
    if (!APP && typeof window.wrenItMoved === 'function') {
      var once = function (m) { if (once.ran) return; once.ran = true; MOVED = m || null; start(ev); };
      window.wrenItMoved().then(once, function () { once(null); }); setTimeout(function () { once(null); }, 1200);
      return;
    }
    start(ev);
  }
  function start(ev) {
    document.body.classList.add('wm-page');
    if (APP) document.body.classList.add('wm-app', 'wm-app-' + APP);
    // b686: the app shell does not set Wren.user on Nest; the event carries the person, the token is the last resort
    var user = (window.Wren && window.Wren.user) || (ev && ev.detail && ev.detail.user) || jwtUser() || {};
    var any = function (k) { return CFG.tabs.some(function (t) { return t[k] || (t.views || []).some(function (v) { return v[k]; }); }); };
    var needCaps = any('capability'), needFlags = any('flag'), needAway = CFG.tabs.some(function (t) { return t.probe === 'away' || (t.views || []).some(function (v) { return v.probe === 'away'; }); });
    // 24 Dec 2026: a view may name a `newer` page that takes its place, first in its tab, for people whose probe says { on_board, v2 }.
    // The view keeps its id, so every link to it still lands. No answer, or no: the view is drawn as it always was.
    if (!boot.newer) {
      var spot = null; CFG.tabs.forEach(function (t) { (t.views || []).forEach(function (v) { if (v.newer) spot = { tab: t, view: v }; }); });
      if (spot && window.Wren && typeof window.Wren.api === 'function') {
        boot.newer = true; boot.done = false;
        var late = setTimeout(function () { boot(ev); }, 2500);
        return void window.Wren.api(spot.view.newer.probe).then(function (r) {
          if (boot.done || !r || r.on_board !== true || r.v2 !== true) return;
          spot.view.src = spot.view.newer.src; spot.view.label = spot.view.newer.label;
          spot.tab.views = [spot.view].concat(spot.tab.views.filter(function (v) { return v !== spot.view; }));
        }).catch(function () { /* as it was */ }).then(function () { clearTimeout(late); boot(ev); });
      }
    }
    var needInduction = CFG.tabs.some(function (t) { return t.probe === 'induction'; }) && wanted().tab !== 'induction';   // a link straight to it still opens it
    if ((!needCaps && !needFlags && !needAway && !needInduction) || !window.Wren || typeof window.Wren.api !== 'function') return build(user, null);
    // Same questions the sidebar asks. A capability that cannot be answered leaves the tab shown and the
    // page's own API still decides (hide on confirmation, never on error: the shell's b237 rule); a strict
    // one and a switch stay shut until answered.
    var caps = null, left = (needCaps ? 1 : 0) + (needFlags ? 1 : 0) + (needAway ? 1 : 0) + (needInduction ? 1 : 0), done = false;
    var finish = function () { if (!done) { done = true; clearTimeout(t); build(user, caps); } };
    var t = setTimeout(function () { if (!caps && needCaps) caps = { capabilities: [] , unanswered: true }; finish(); }, 3000);
    var step = function () { if (--left <= 0) finish(); };
    if (needCaps) window.Wren.api('/api/permissions/me').then(function (me) { caps = me || null; step(); }).catch(function () { caps = { capabilities: [], unanswered: true }; step(); });
    if (needAway) { try { window.WrenHrNav.awayGate().then(function (ok) { PROBES.away = ok === true; step(); }, function () { step(); }); } catch (e) { step(); } }
    if (needInduction) window.Wren.api('/api/induction/my-status').then(function (r) { PROBES.induction = !r || r.show !== false; step(); }).catch(function () { step(); });
    if (needFlags) window.Wren.api('/api/features/public').then(function (f) { FLAGS = f || {}; step(); }).catch(function () { FLAGS = {}; step(); });
  }
  /* b687 — the parents app: no wren:ready and no roles. The shell (pwa.js, loaded before this file) answers
   * two questions first: is this family in enquiry mode, and which of the gated tabs are switched on. */
  function parentsBoot() {
    if (parentsBoot.done) return; parentsBoot.done = true;
    document.body.classList.add('wm-page', 'wm-app', 'wm-app-parents');
    if (HOST) document.body.classList.add('wm-hosted');
    CFG.tabs.forEach(function (t) { (t.views || []).forEach(function (v) { v.wmKey = t.views.length > 1 ? t.id + '/' + v.id : t.id; }); });
    var S = window.LapShell || {};
    var names = [];
    CFG.tabs.forEach(function (t) { [t].concat(t.views || []).forEach(function (x) { if (x.gated && names.indexOf(x.gated) === -1) names.push(x.gated); }); });
    var done = false;
    var finish = function () { if (done) return; done = true; clearTimeout(timer); build({}, null); };
    var timer = setTimeout(finish, 3500);
    var asks = names.map(function (n) {
      return (S.gate ? S.gate(n) : Promise.resolve(false)).then(function (ok) { GATES[n] = ok === true; }, function () { GATES[n] = false; });
    });
    asks.push((S.enquiryReady ? S.enquiryReady() : Promise.resolve(false)).then(function (on) { ENQUIRY = on === true; }, function () {}));
    Promise.all(asks).then(finish, finish);
  }
  if (PARENTS) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', parentsBoot); else parentsBoot();
    return;
  }
  if (window._wrenReady) boot(); else document.addEventListener('wren:ready', boot);
})();
