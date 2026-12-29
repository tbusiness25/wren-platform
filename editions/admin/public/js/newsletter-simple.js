(function () {
  'use strict';
  var root = document.getElementById('nlSimple');
  if (!root) return;

  var S = { nl: null, kinds: [], lastSent: null, list: [], loaded: false };
  var timers = {};            // debounce timers by key
  var pending = {};           // key → function that saves it
  var saving = 0, saveFailed = false, lastSavedAt = null;
  var BULLET_RE = /^[ \t]*(?:-|•|\*)[ \t]+(\S.*)$/;
  var MAX_EDGE = 1600, MAX_BYTES = 8 * 1024 * 1024;

  // ── small helpers ─────────────────────────────────────────────────────────
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function $(sel, el) { return (el || root).querySelector(sel); }
  function toast(msg, type) { try { window.Wren && Wren.toast ? Wren.toast(msg, type || 'success') : null; } catch (_) {} }
  function headers(json) {
    var h = {};
    try { var t = sessionStorage.getItem('wrenToken'); if (t) h.Authorization = 'Bearer ' + t; } catch (_) {}
    try { var d = localStorage.getItem('wrenDevice'); if (d) h['X-Wren-Device'] = d; } catch (_) {}
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }
  function api(path, method, body, opts) {
    return fetch(path, Object.assign({ method: method || 'GET', headers: headers(body !== undefined), credentials: 'same-origin',
      body: body !== undefined ? JSON.stringify(body) : undefined }, opts || {})).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || j.message || ('Something went wrong (' + r.status + ')')); e.status = r.status; throw e; }
        return j;
      });
    });
  }
  function nlApi(path, method, body, opts) { return api('/api/newsletter' + path, method, body, opts); }
  function day(d) { try { return new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }); } catch (_) { return ''; } }
  function clock(d) { return new Date(d || Date.now()).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); }

  // ── text ↔ box ────────────────────────────────────────────────────────────
  function inlineHtml(t) {
    return esc(t).replace(/\*\*\*(.+?)\*\*\*/g, '<b><i>$1</i></b>').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\*(.+?)\*/g, '<i>$1</i>');
  }
  function mdToHtml(text) {
    var lines = String(text || '').replace(/\r\n?/g, '\n').split('\n'), out = '', inList = false;
    if (lines.length === 1 && !lines[0]) return '';
    lines.forEach(function (line) {
      var m = BULLET_RE.exec(line);
      if (m) { if (!inList) { out += '<ul>'; inList = true; } out += '<li>' + inlineHtml(m[1].trim()) + '</li>'; return; }
      if (inList) { out += '</ul>'; inList = false; if (!line.trim()) return; }
      out += '<div>' + (line ? inlineHtml(line) : '<br>') + '</div>';
    });
    if (inList) out += '</ul>';
    return out;
  }
  function runsToMd(runs) {
    var merged = [];
    runs.forEach(function (r) {
      var last = merged[merged.length - 1];
      if (last && last.b === r.b && last.i === r.i) last.t += r.t; else merged.push({ t: r.t, b: r.b, i: r.i });
    });
    return merged.map(function (r) {
      if (!r.b && !r.i) return r.t;
      var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(r.t);
      if (!m[2]) return r.t;
      var k = r.b && r.i ? '***' : r.b ? '**' : '*';
      return m[1] + k + m[2] + k + m[3];
    }).join('');
  }
  var BLOCKS = { DIV: 1, P: 1, LI: 1, H1: 1, H2: 1, H3: 1, H4: 1, BLOCKQUOTE: 1, PRE: 1 };
  function edToMd(ed) {
    var lines = [], runs = [], dirty = false, bullet = false;
    function endLine() { lines.push({ bullet: bullet, md: runsToMd(runs) }); runs = []; dirty = false; }
    function walk(node, b, i, inLi) {
      for (var n = node.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) {
          var parts = n.nodeValue.replace(/ /g, ' ').replace(/​/g, '').split('\n');
          for (var k = 0; k < parts.length; k++) { if (k > 0) endLine(); if (parts[k]) { runs.push({ t: parts[k], b: b, i: i }); dirty = true; } }
          continue;
        }
        if (n.nodeType !== 1) continue;
        var tag = n.tagName;
        if (tag === 'BR') { if (!n.nextSibling && (BLOCKS[node.tagName] || node === ed)) continue; endLine(); continue; }
        if (tag === 'UL' || tag === 'OL') { if (dirty) endLine(); walk(n, b, i, inLi); continue; }
        if (BLOCKS[tag]) {
          if (dirty) endLine();
          var prev = bullet; bullet = tag === 'LI' ? true : (inLi ? prev : false);
          walk(n, b, i, inLi || tag === 'LI'); endLine(); bullet = prev; continue;
        }
        var st = n.style || {};
        walk(n, b || tag === 'B' || tag === 'STRONG' || /^(bold|[6-9]00)$/.test(st.fontWeight || ''),
                i || tag === 'I' || tag === 'EM' || st.fontStyle === 'italic', inLi);
      }
    }
    walk(ed, false, false, false);
    if (dirty) endLine();
    var out = [];
    lines.forEach(function (l) {
      if (l.bullet) { var t = l.md.trim(); if (t) out.push('- ' + t); }
      else out.push(l.md.replace(/\s+$/, ''));
    });
    return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '');
  }

  // ── saving ────────────────────────────────────────────────────────────────
  function showSaved() {
    var el = $('#nlsSaved'); if (!el) return;
    el.classList.toggle('err', saveFailed);
    if (saveFailed) el.textContent = 'Not saved. Check your connection.';
    else if (saving || Object.keys(pending).length) el.textContent = 'Saving…';
    else el.textContent = lastSavedAt ? 'Saved ' + clock(lastSavedAt) : '';
  }
  function queue(key, fn, wait) {
    pending[key] = fn; clearTimeout(timers[key]);
    timers[key] = setTimeout(function () { run(key); }, wait == null ? 700 : wait);
    showSaved();
  }
  function run(key, opts) {
    var fn = pending[key]; if (!fn) return Promise.resolve();
    delete pending[key]; clearTimeout(timers[key]);
    saving++; showSaved();
    return fn(opts).then(function () { saveFailed = false; lastSavedAt = Date.now(); },
      function (e) {
        saveFailed = true;
        if (e && e.status === 409) { toast(e.message, 'error'); }
        else if (!pending[key]) { pending[key] = fn; timers[key] = setTimeout(function () { run(key); }, 5000); }   // try again
      }).then(function () { saving--; showSaved(); });
  }
  function flush(opts) { return Promise.all(Object.keys(pending).map(function (k) { return run(k, opts); })); }
  window.addEventListener('pagehide', function () { flush({ keepalive: true }); });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') flush({ keepalive: true }); });

  function saveHead() {
    if (!S.nl || S.nl.readonly) return;
    var id = S.nl.id, title = $('#nlsTitle').value, from = $('#nlsFrom').value;
    S.nl.title = title; S.nl.from_name = from;
    var opt = root.querySelector('#nlsOpen option[value="' + id + '"]'); if (opt) opt.textContent = (title || 'Untitled') + ' (not sent)';
    queue('head', function (o) { return nlApi('/simple/' + id, 'PUT', { title: title, from_name: from }, o); });
  }
  function saveSection(li) {
    if (!S.nl || S.nl.readonly) return;
    var id = S.nl.id, sid = li.dataset.sid, ed = $('.nls-ed', li), h = $('.nls-h', li);
    if (!ed) return;
    queue('s' + sid, function (o) {
      var body = { title: h.value, text: edToMd(ed) };
      var sec = secById(sid); if (sec) { sec.title = body.title; sec.text = body.text; }
      return nlApi('/simple/' + id + '/sections/' + sid, 'PUT', body, o);
    });
  }
  function secById(sid) { return (S.nl && S.nl.sections || []).filter(function (s) { return String(s.id) === String(sid); })[0]; }

  // ── drawing ───────────────────────────────────────────────────────────────
  function draw() {
    var nl = S.nl;
    var html = '<div class="nls">' +
      '<div class="nls-top"><div><h1>Newsletter</h1><p class="nls-sub">Write it top to bottom. Preview it. Send it.</p></div>' +
      '<div class="nls-top-actions"><span class="nls-saved" id="nlsSaved" aria-live="polite"></span>' +
      '<button type="button" class="nls-btn" data-act="fresh">Start fresh</button>' +
      (S.list.length ? '<button type="button" class="nls-btn" data-act="copy"' + (S.lastSent ? ' title="Copies: ' + esc(S.lastSent.title || '') + '"' : '') + '>Copy last month’s</button>' : '') +
      '<button type="button" class="nls-link" data-act="advanced">Advanced</button></div></div>';

    if (S.list.length > 1 || (S.list.length === 1 && !nl)) {
      html += '<div class="nls-open"><label for="nlsOpen">Open another newsletter</label><select id="nlsOpen"><option value="">Choose…</option>' +
        S.list.map(function (r) {
          return '<option value="' + r.id + '"' + (nl && nl.id === r.id ? ' selected' : '') + '>' + esc(r.title) +
            (r.status === 'sent' ? ' (sent ' + esc(day(r.sent_at)) + ')' : ' (not sent)') + '</option>';
        }).join('') + '</select></div>';
    }

    if (!nl) {
      html += '<div class="nls-card nls-start"><h2>Write a newsletter</h2><p>Start with an empty page, or start from the last one and change the words.</p>' +
        '<div class="nls-row"><button type="button" class="nls-btn pri" data-act="fresh">Start fresh</button>' +
        (S.list.length ? '<button type="button" class="nls-btn" data-act="copy">Copy last month’s</button>' : '') + '</div></div></div>';
      root.innerHTML = html; return;
    }

    if (nl.readonly) {
      html += '<div class="nls-banner"><strong>Sent' + (nl.sent_at ? ' on ' + esc(day(nl.sent_at)) : '') + '</strong>' +
        (nl.sent_to_count != null ? ' to ' + nl.sent_to_count + ' ' + (nl.sent_to_count === 1 ? 'family' : 'families') : '') +
        '. A sent newsletter can’t be changed. Use it as the start of the next one.' +
        '<div class="nls-row"><button type="button" class="nls-btn pri" data-act="copy-this">Copy this one</button>' +
        '<button type="button" class="nls-btn" data-act="preview">See what parents got</button></div></div>' +
        '<div class="nls-card"><div class="nls-title">' + esc(nl.title) + '</div><p class="nls-note">From ' + esc(nl.from_name) + '</p></div>' +
        '<ol class="nls-list">' + nl.sections.map(function (s) {
          return '<li class="nls-sec"><div class="nls-h">' + esc(s.title || 'No heading') + '</div><div class="nls-tidy-out" style="margin-top:8px">' + mdToHtml(s.text) + '</div></li>';
        }).join('') + '</ol></div>';
      root.innerHTML = html; return;
    }

    html += '<div class="nls-card"><div class="nls-head-grid">' +
      '<div><label class="nls-label" for="nlsTitle">Title</label><input class="nls-input nls-title" id="nlsTitle" maxlength="250" value="' + esc(nl.title) + '" placeholder="e.g. December Newsletter"></div>' +
      '<div><label class="nls-label" for="nlsFrom">From</label><select class="nls-input" id="nlsFrom">' +
      nl.from_options.map(function (o) { return '<option' + (o === nl.from_name ? ' selected' : '') + '>' + esc(o) + '</option>'; }).join('') +
      '</select></div></div></div>' +
      '<ol class="nls-list" id="nlsList">' + nl.sections.map(sectionHtml).join('') + '</ol>' +
      '<div class="nls-add" id="nlsAdd"><h3>+ Add section</h3><div class="nls-add-grid">' +
      S.kinds.map(function (k) {
        return '<button type="button" class="nls-btn" data-add="' + esc(k.key) + '">' + esc(k.label) + (k.pulls ? '<small>filled in from Wren</small>' : '') + '</button>';
      }).join('') + '</div></div>' +
      '<div class="nls-bar"><span class="grow">Nothing goes to parents until you press Send and confirm.</span>' +
      '<button type="button" class="nls-btn pri" data-act="preview">Preview</button>' +
      '<button type="button" class="nls-btn go" data-act="send">Send…</button></div></div>';
    root.innerHTML = html;
    renumber(); showSaved();
  }

  function sectionHtml(s) {
    var head = '<div class="nls-sec-head">' +
      '<button type="button" class="nls-grip" aria-label="Move this section. Drag it, or press the up or down arrow key." title="Drag to move">⠇⠇</button>' +
      '<span class="nls-num" aria-hidden="true"></span>';
    if (!s.editable) {
      return '<li class="nls-sec" data-sid="' + s.id + '">' + head +
        '<div class="nls-h" style="padding:0 4px">' + esc(s.title || 'Section') + '</div>' +
        '<button type="button" class="nls-btn danger nls-del" data-del>Delete</button></div>' +
        '<div class="nls-locked">This section was built in Advanced and is filled in by Wren. It will send as it is.' +
        (s.text ? '<pre>' + esc(s.text) + '</pre>' : '') +
        '<div class="nls-row"><button type="button" class="nls-btn" data-plain>Turn into plain text so I can edit it</button></div></div></li>';
    }
    return '<li class="nls-sec" data-sid="' + s.id + '">' + head +
      '<input class="nls-input nls-h" maxlength="250" aria-label="Heading" placeholder="Heading" value="' + esc(s.title) + '">' +
      '<button type="button" class="nls-btn danger nls-del" data-del>Delete</button></div>' +
      '<div class="nls-tools" role="toolbar" aria-label="Text tools">' +
      '<button type="button" class="nls-tool b" data-cmd="bold" aria-label="Bold" title="Bold">B</button>' +
      '<button type="button" class="nls-tool i" data-cmd="italic" aria-label="Italic" title="Italic">I</button>' +
      '<button type="button" class="nls-tool" data-cmd="insertUnorderedList" title="Bullet list">• Bullets</button>' +
      '<span class="gap"></span>' +
      '<button type="button" class="nls-tool" data-pic-open>Add a photo</button>' +
      '<button type="button" class="nls-tool" data-tidy>Tidy this section</button></div>' +
      '<div class="nls-ed" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Words for this section" data-placeholder="' + esc(s.hint || 'Write here.') + '">' + mdToHtml(s.text) + '</div>' +
      '<div class="nls-pics">' + picsHtml(s) + '</div></li>';
  }
  function picsHtml(s) {
    return (s.images || []).map(function (im) {
      return '<div class="nls-pic"><img src="' + esc(im.url) + '" alt="' + esc(im.alt_text) + '">' +
        '<input class="nls-input" data-spic-alt="' + im.id + '" maxlength="300" value="' + esc(im.alt_text) + '" aria-label="Describe this picture for people who can’t see it" placeholder="Describe the picture">' +
        '<button type="button" class="nls-btn" data-spic-del="' + im.id + '">Remove photo</button></div>';
    }).join('');
  }
  function renumber() {
    var n = 0;
    root.querySelectorAll('#nlsList > .nls-sec .nls-num').forEach(function (el) { el.textContent = (++n) + '.'; });
  }

  // ── loading ───────────────────────────────────────────────────────────────
  function loadState(openId) {
    return nlApi('/simple/state').then(function (st) {
      S.kinds = st.kinds || []; S.lastSent = st.last_sent; S.list = st.newsletters || []; S.loaded = true;
      var id = openId || st.draft_id;
      if (!id) { S.nl = null; draw(); return; }
      return open(id);
    }).catch(function (e) {
      root.innerHTML = '<div class="nls"><div class="nls-card nls-start"><h2>The newsletter page could not load</h2><p>' + esc(e.message) + '</p>' +
        '<div class="nls-row"><button type="button" class="nls-btn" data-act="reload">Try again</button><button type="button" class="nls-link" data-act="advanced">Advanced</button></div></div></div>';
    });
  }
  function open(id) {
    return flush().then(function () { return nlApi('/simple/' + id); }).then(function (nl) {
      S.nl = nl; lastSavedAt = nl.updated_at ? new Date(nl.updated_at).getTime() : null; draw();
    }, function (e) {
      if (e.status === 404) { S.nl = null; draw(); } else throw e;
    });
  }
  function start(mode, sourceId) {
    return flush().then(function () {
      return nlApi('/simple/start', 'POST', { mode: mode, source_id: sourceId || undefined });
    }).then(function (nl) {
      toast(mode === 'copy' ? 'Copied. Change the words and the title, then send.' : 'New newsletter started');
      return loadState(nl.id);
    }).then(function () { var t = $('#nlsTitle'); if (t) { t.focus(); t.select(); } },
      function (e) { toast(e.message, 'error'); });
  }

  // ── pictures ──────────────────────────────────────────────────────────────
  function toJpeg(file) {
    var p = (window.createImageBitmap ? createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () { return null; }) : Promise.resolve(null));
    return p.then(function (src) {
      if (src) return src;
      return new Promise(function (res) { var im = new Image(); im.onload = function () { res(im); }; im.onerror = function () { res(null); }; im.src = URL.createObjectURL(file); });
    }).then(function (src) {
      if (!src || !src.width) return null;
      var k = Math.min(1, MAX_EDGE / Math.max(src.width, src.height));
      var c = document.createElement('canvas'); c.width = Math.max(1, Math.round(src.width * k)); c.height = Math.max(1, Math.round(src.height * k));
      var ctx = c.getContext('2d'); ctx.fillStyle = 'white'; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(src, 0, 0, c.width, c.height);
      return new Promise(function (res) { c.toBlob(function (b) { res(b); }, 'image/jpeg', 0.88); });
    }).catch(function () { return null; });
  }
  function picPanel(li) {
    var box = $('.nls-pics', li), old = $('.nls-picadd', box);
    if (old) { old.remove(); return; }
    var d = document.createElement('div'); d.className = 'nls-picadd';
    d.innerHTML = '<div><strong>Add a photo</strong><div class="nls-note" style="margin:2px 0 0">Things, places and events only. Never children.</div></div>' +
      '<label class="nls-tick"><input type="checkbox" data-pic-ok> This picture has no children in it</label>' +
      '<input class="nls-input" data-pic-newalt maxlength="300" aria-label="Describe the picture for people who can’t see it" placeholder="Describe the picture, e.g. The new mud kitchen (optional)">' +
      '<div class="nls-row" style="margin:0"><button type="button" class="nls-btn pri" data-pic-choose disabled>Choose a picture</button><button type="button" class="nls-btn" data-pic-cancel>Cancel</button></div>' +
      '<input type="file" hidden data-pic-file accept="image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif">' +
      '<div class="nls-note" data-pic-status>JPG, PNG, WebP or HEIC, up to 8MB. Location data is removed.</div>';
    box.appendChild(d);
  }
  function uploadPic(li, file) {
    var sid = li.dataset.sid, panel = $('.nls-picadd', li), st = $('[data-pic-status]', panel);
    if (file.size > MAX_BYTES) { st.textContent = 'That picture is over 8MB.'; return; }
    st.textContent = 'Getting the picture ready…';
    toJpeg(file).then(function (blob) {
      var fd = new FormData();
      if (blob) fd.append('image', blob, 'picture.jpg'); else fd.append('image', file, file.name);
      fd.append('no_children', 'true');
      fd.append('alt_text', ($('[data-pic-newalt]', panel) || {}).value || '');
      st.textContent = 'Uploading…';
      return fetch('/api/newsletter/' + S.nl.id + '/sections/' + sid + '/images', { method: 'POST', body: fd, headers: headers(false), credentials: 'same-origin' });
    }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || 'The upload failed.'); return j; }); })
      .then(function () { toast('Photo added'); return refreshPics(li); }, function (e) { st.textContent = e.message; st.classList.add('warn'); });
  }
  function refreshPics(li) {
    return nlApi('/simple/' + S.nl.id).then(function (nl) {
      var fresh = nl.sections.filter(function (s) { return String(s.id) === li.dataset.sid; })[0], mine = secById(li.dataset.sid);
      if (fresh && mine) { mine.images = fresh.images; $('.nls-pics', li).innerHTML = picsHtml(mine); }
    });
  }

  // ── tidy (local model, never automatic) ───────────────────────────────────
  function tidy(li, btn) {
    var ed = $('.nls-ed', li), before = edToMd(ed);
    var old = $('.nls-tidy', li); if (old) old.remove();
    if (before.trim().split(/\s+/).length < 3) { toast('Write a few words first', 'warning'); return; }
    btn.disabled = true; btn.textContent = 'Tidying…';
    api('/api/redraft', 'POST', { mode: 'polish', text: before }).then(function (r) {
      var d = document.createElement('div'); d.className = 'nls-tidy';
      if (!r.result || r.result.trim() === before.trim()) {
        d.innerHTML = '<h4>Nothing to tidy. It reads well as it is.</h4><div class="nls-row"><button type="button" class="nls-btn" data-tidy-close>OK</button></div>';
      } else {
        d.dataset.result = r.result; d.dataset.before = before;
        d.innerHTML = '<h4>Tidied version (spelling, grammar and clarity only). Yours is unchanged until you choose.</h4>' +
          '<div class="nls-tidy-out">' + mdToHtml(r.result) + '</div>' +
          '<div class="nls-row"><button type="button" class="nls-btn pri" data-tidy-use>Use this</button><button type="button" class="nls-btn" data-tidy-close>Keep mine</button></div>';
      }
      li.appendChild(d);
    }, function () {
      var d = document.createElement('div'); d.className = 'nls-tidy';
      d.innerHTML = '<h4>The tidy-up helper isn’t available right now. Your words are unchanged.</h4><div class="nls-row"><button type="button" class="nls-btn" data-tidy-close>OK</button></div>';
      li.appendChild(d);
    }).then(function () { btn.disabled = false; btn.textContent = 'Tidy this section'; });
  }

  // ── preview + send ────────────────────────────────────────────────────────
  function overlay(inner, cls) {
    var ov = document.createElement('div'); ov.className = 'nls-ov'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true');
    ov.innerHTML = '<div class="nls-sheet ' + (cls || '') + '">' + inner + '</div>';
    ov.addEventListener('click', function (e) { if (e.target === ov || e.target.closest('[data-close]')) ov.remove(); });
    ov.addEventListener('keydown', function (e) { if (e.key === 'Escape') ov.remove(); });
    document.body.appendChild(ov);
    place(ov);
    if (EMBEDDED) {
      var again = function () { if (!ov.isConnected) { try { window.parent.removeEventListener('scroll', again, true); window.parent.removeEventListener('resize', again); } catch (_) {} return; } place(ov); };
      try { window.parent.addEventListener('scroll', again, true); window.parent.addEventListener('resize', again); } catch (_) {}
    }
    var f = ov.querySelector('button'); if (f) f.focus({ preventScroll: true });
    return ov;
  }
  // Comms → Newsletters shows this page inside a frame as tall as the whole page, so "the
  // middle of the screen" is not the middle of this document. Put a pop-up over the part of
  // the frame that is actually on screen (below Roost's top bar).
  var EMBEDDED = false; try { EMBEDDED = window.self !== window.top && !!window.frameElement; } catch (_) {}
  function frameTop() { try { return EMBEDDED ? window.frameElement.getBoundingClientRect().top : 0; } catch (_) { return 0; } }
  function place(ov) {
    if (!EMBEDDED) return;
    try {
      var fr = window.frameElement.getBoundingClientRect(), ph = window.parent.innerHeight;
      var top = Math.max(0, 64 - fr.top), bottom = Math.min(fr.height, ph - fr.top), h = Math.max(320, bottom - top);
      ov.style.position = 'absolute'; ov.style.inset = 'auto'; ov.style.left = '0'; ov.style.right = '0'; ov.style.top = top + 'px'; ov.style.height = h + 'px';
      var sh = ov.firstElementChild; sh.style.maxHeight = (h - 16) + 'px';
      if (sh.classList.contains('nls-pv')) sh.style.height = (h - 16) + 'px';
    } catch (_) {}
  }
  function preview() {
    if (!S.nl) return;
    var id = S.nl.id, ro = S.nl.readonly;
    var ov = overlay('<div class="nls-pv-head"><h2>' + (ro ? 'What parents got' : 'This is what parents get') + '</h2>' +
      '<div class="nls-tabs"><button type="button" class="nls-tab" data-show="phone" aria-pressed="true">On a phone</button><button type="button" class="nls-tab" data-show="mail" aria-pressed="false">As the email</button></div></div>' +
      '<div class="nls-pv-body" data-show="phone"><div class="nls-pv-col phone"><h3>On a phone</h3><div class="nls-phone"><iframe title="Newsletter on a phone" sandbox=""></iframe></div></div>' +
      '<div class="nls-pv-col mail"><h3>As the email</h3><div class="nls-mail"><iframe title="Newsletter as the email" sandbox=""></iframe></div></div></div>' +
      '<div class="nls-row"><button type="button" class="nls-btn" data-close>' + (ro ? 'Close' : 'Back to editing') + '</button>' +
      (ro ? '' : '<button type="button" class="nls-btn go" data-send-from-preview>Send…</button>') + '</div>', 'nls-pv');
    ov.addEventListener('click', function (e) {
      var t = e.target.closest('.nls-tab');
      if (t) { ov.querySelector('.nls-pv-body').dataset.show = t.dataset.show; ov.querySelectorAll('.nls-tab').forEach(function (b) { b.setAttribute('aria-pressed', b === t ? 'true' : 'false'); }); }
      if (e.target.closest('[data-send-from-preview]')) { ov.remove(); send(); }
    });
    flush().then(function () {
      return fetch('/api/newsletter/' + id + '/preview', { headers: headers(false), credentials: 'same-origin' });
    }).then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
      .then(function (html) { ov.querySelectorAll('iframe').forEach(function (f) { f.srcdoc = html; }); },
        function (e) { ov.querySelectorAll('iframe').forEach(function (f) { f.srcdoc = '<p style="font-family:sans-serif;padding:24px">The preview could not load (' + esc(e.message) + ').</p>'; }); });
  }
  function send() {
    if (!S.nl || S.nl.readonly) return;
    var id = S.nl.id;
    var ov = overlay('<h2>Send to parents</h2><div data-body><p class="nls-note">Checking who this goes to…</p></div>');
    var body = ov.querySelector('[data-body]');
    flush().then(function () { return nlApi('/simple/' + id + '/send-check'); }).then(function (c) {
      var fam = c.families + ' ' + (c.families === 1 ? 'family' : 'families');
      body.innerHTML = '<p class="nls-big">This goes to ' + fam + '.</p>' +
        '<p class="nls-note">“' + esc(S.nl.title) + '”, ' + c.sections + ' ' + (c.sections === 1 ? 'section' : 'sections') +
        (c.pictures ? ', ' + c.pictures + ' ' + (c.pictures === 1 ? 'photo' : 'photos') : '') + ', from ' + esc(S.nl.from_name) +
        '. All parents of children on roll. Parents who chose app-only get it in the app instead of by email.</p>' +
        (c.consent_hidden ? '<p class="nls-note warn">' + c.consent_hidden + ' ' + (c.consent_hidden === 1 ? 'child is' : 'children are') + ' left out by name: no photo consent recorded.</p>' : '') +
        (c.problems.length ? '<ul class="nls-problems">' + c.problems.map(function (p) { return '<li>' + esc(p) + '</li>'; }).join('') + '</ul>' : '') +
        (!c.problems.length && !c.families ? '<ul class="nls-problems"><li>There is nobody to send it to.</li></ul>' : '') +
        '<p class="nls-note">Sending can’t be undone.</p>' +
        '<div class="nls-row"><button type="button" class="nls-btn" data-close>Cancel</button>' +
        '<button type="button" class="nls-btn go" data-send-now' + (c.can_send ? '' : ' disabled') + '>Send now to ' + fam + '</button></div>';
      var go = body.querySelector('[data-send-now]');
      go.addEventListener('click', function () {
        go.disabled = true; go.textContent = 'Sending…';
        nlApi('/' + id + '/send-audience', 'POST', { segments: ['all_parents'] }).then(function (r) {
          body.innerHTML = (r.disabled
            ? '<p class="nls-big">Test system: nothing was emailed.</p><p class="nls-note">' + r.total + ' addresses were worked out. On the live system this would have gone to them.</p>'
            : '<p class="nls-big">Sent to ' + r.sent + (r.sent === 1 ? ' family' : ' families') + '.</p>' +
              (r.app_only ? '<p class="nls-note">' + r.app_only + ' more get it in the app (their choice).</p>' : '') +
              (r.failed ? '<p class="nls-note warn">' + r.failed + ' could not be delivered.</p>' : '')) +
            '<div class="nls-row"><button type="button" class="nls-btn pri" data-close>Done</button></div>';
          loadState(id);
        }, function (e) {
          body.innerHTML = '<p class="nls-big">It did not send.</p><p class="nls-note warn">' + esc(e.message) + '</p><div class="nls-row"><button type="button" class="nls-btn" data-close>Close</button></div>';
        });
      });
    }, function (e) { body.innerHTML = '<p class="nls-note warn">' + esc(e.message) + '</p><div class="nls-row"><button type="button" class="nls-btn" data-close>Close</button></div>'; });
  }

  // ── reorder: drag the grip (mouse or finger), or arrow keys on it ─────────
  function saveOrder() {
    var ids = [].map.call(root.querySelectorAll('#nlsList > .nls-sec'), function (li) { return Number(li.dataset.sid); });
    var id = S.nl.id;
    S.nl.sections.sort(function (a, b) { return ids.indexOf(a.id) - ids.indexOf(b.id); });
    renumber();
    queue('order', function (o) { return nlApi('/simple/' + id + '/order', 'PUT', { ids: ids }, o); }, 150);
  }
  var drag = null;
  // Move and release are heard on the document: moving the held section in the list drops the
  // browser's pointer capture, and a finger or mouse can be let go anywhere on the page.
  // Roost scrolls an inner panel, not the window, so find whatever actually scrolls.
  function scrollerOf(el) {
    var doc = el.ownerDocument, win = doc.defaultView;
    for (var p = el.parentElement; p && p !== doc.body; p = p.parentElement) {
      var o = win.getComputedStyle(p).overflowY;
      if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight + 4) return p;
    }
    // Inside the Comms tab's frame nothing in this document scrolls: the Roost page around it does.
    if (EMBEDDED && doc === document) { try { return scrollerOf(window.frameElement); } catch (_) {} }
    return doc.scrollingElement || doc.documentElement;
  }
  root.addEventListener('pointerdown', function (e) {
    var grip = e.target.closest('.nls-grip'); if (!grip || (e.button != null && e.button > 0)) return;
    var li = grip.closest('.nls-sec'), list = li.parentNode;
    e.preventDefault(); grip.focus({ preventScroll: true });
    try { grip.setPointerCapture(e.pointerId); } catch (_) {}
    drag = { li: li, list: list, y: e.clientY, sc: scrollerOf(list), order: [].map.call(list.children, function (c) { return c.dataset.sid; }).join(',') };
    list.classList.add('sorting'); li.classList.add('dragging');
    // Folding the list moves everything; bring the held section back under the pointer.
    drag.sc.scrollTop += li.getBoundingClientRect().top - e.clientY + 22;
    requestAnimationFrame(dragTick);
  });
  document.addEventListener('pointermove', function (e) { if (drag) drag.y = e.clientY; });
  // Once a frame while a section is held: scroll when the pointer is near the top or bottom
  // of the panel, then put the section above or below whichever neighbour the pointer has passed.
  function dragTick() {
    if (!drag) return;
    var li = drag.li, sc = drag.sc, y = drag.y, r;
    // Edges are measured in the window that owns the scroller (the Roost page when this is framed).
    var sdoc = sc.ownerDocument, swin = sdoc.defaultView, off = sdoc === document ? 0 : frameTop();
    var isDoc = sc === sdoc.scrollingElement || sc === sdoc.documentElement;
    var top = (isDoc ? 0 : sc.getBoundingClientRect().top) - off, bottom = (isDoc ? swin.innerHeight : sc.getBoundingClientRect().bottom) - off;
    // Generous edges: Roost's top bar and this page's Send bar both sit over the panel.
    if (y < top + 140) sc.scrollTop -= 14; else if (y > bottom - 120) sc.scrollTop += 14;
    var prev = li.previousElementSibling, next = li.nextElementSibling;
    if (prev && (r = prev.getBoundingClientRect()) && y < r.top + r.height / 2) drag.list.insertBefore(li, prev);
    else if (next && (r = next.getBoundingClientRect()) && y > r.top + r.height / 2) drag.list.insertBefore(li, next.nextSibling);
    requestAnimationFrame(dragTick);
  }
  function endDrag() {
    if (!drag) return;
    var d = drag; drag = null;
    d.list.classList.remove('sorting'); d.li.classList.remove('dragging');
    d.li.scrollIntoView({ block: 'nearest' });
    if ([].map.call(d.list.children, function (c) { return c.dataset.sid; }).join(',') !== d.order) saveOrder(); else renumber();
  }
  document.addEventListener('pointerup', endDrag);
  document.addEventListener('pointercancel', endDrag);
  root.addEventListener('keydown', function (e) {
    var grip = e.target.closest && e.target.closest('.nls-grip'); if (!grip) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    var li = grip.closest('.nls-sec'), list = li.parentNode;
    if (e.key === 'ArrowUp' && li.previousElementSibling) list.insertBefore(li, li.previousElementSibling);
    else if (e.key === 'ArrowDown' && li.nextElementSibling) list.insertBefore(li, li.nextElementSibling.nextSibling);
    else return;
    grip.focus(); saveOrder();
  });

  // ── events ────────────────────────────────────────────────────────────────
  // Toolbar buttons must not take the caret out of the box.
  root.addEventListener('mousedown', function (e) { if (e.target.closest('[data-cmd]')) e.preventDefault(); });

  root.addEventListener('input', function (e) {
    var t = e.target;
    if (t.id === 'nlsTitle') return saveHead();
    var li = t.closest && t.closest('.nls-sec');
    if (li && (t.classList.contains('nls-h') || t.classList.contains('nls-ed'))) {
      // A box emptied by hand keeps a stray <br>; clear it so the grey prompt comes back.
      if (t.classList.contains('nls-ed') && !t.textContent.trim() && !t.querySelector('li,img')) t.innerHTML = '';
      saveSection(li);
    }
  });
  root.addEventListener('focusout', function (e) {
    var li = e.target.closest && e.target.closest('.nls-sec');
    if (li && pending['s' + li.dataset.sid]) run('s' + li.dataset.sid);
    if (e.target.id === 'nlsTitle' && pending.head) run('head');
  });
  root.addEventListener('paste', function (e) {
    var ed = e.target.closest && e.target.closest('.nls-ed'); if (!ed) return;
    // Plain words only: a paste from Word or an email must not bring its fonts with it.
    e.preventDefault();
    var text = (e.clipboardData || window.clipboardData).getData('text/plain') || '';
    document.execCommand('insertText', false, text.replace(/\r\n?/g, '\n'));
  });
  root.addEventListener('change', function (e) {
    var t = e.target;
    if (t.id === 'nlsFrom') { saveHead(); run('head'); return; }
    if (t.id === 'nlsOpen') { if (t.value) open(Number(t.value)).catch(function (er) { toast(er.message, 'error'); }); return; }
    var li = t.closest && t.closest('.nls-sec');
    if (t.matches('[data-pic-ok]')) { $('[data-pic-choose]', li).disabled = !t.checked; return; }
    if (t.matches('[data-pic-file]')) { var f = t.files && t.files[0]; if (f) uploadPic(li, f); t.value = ''; return; }
    if (t.matches('[data-spic-alt]')) {
      nlApi('/' + S.nl.id + '/images/' + t.dataset.spicAlt, 'PUT', { alt_text: t.value }).then(function () { lastSavedAt = Date.now(); showSaved(); }, function (er) { toast(er.message, 'error'); });
    }
  });

  root.addEventListener('click', function (e) {
    var t = e.target, b;
    if ((b = t.closest('[data-act]'))) {
      var act = b.dataset.act;
      if (act === 'advanced') return setMode('advanced');
      if (act === 'reload') return loadState();
      if (act === 'preview') return preview();
      if (act === 'send') return send();
      if (act === 'copy') return start('copy');
      if (act === 'copy-this') return start('copy', S.nl.id);
      if (act === 'fresh') {
        // An untouched empty draft is already a fresh start; don't pile up blanks.
        if (S.nl && !S.nl.readonly && !S.nl.sections.length) { var ti = $('#nlsTitle'); ti.focus(); ti.select(); return; }
        return start('fresh');
      }
      return;
    }
    var li = t.closest('.nls-sec');
    if ((b = t.closest('[data-add]'))) {
      b.disabled = true;
      return flush().then(function () { return nlApi('/simple/' + S.nl.id + '/sections', 'POST', { kind: b.dataset.add }); }).then(function (r) {
        S.nl.sections.push(r.section);
        var tmp = document.createElement('ol'); tmp.innerHTML = sectionHtml(r.section);
        var el = tmp.firstChild; $('#nlsList').appendChild(el); renumber();
        if (r.note) { var n = document.createElement('p'); n.className = 'nls-note'; n.textContent = r.note; el.appendChild(n); }
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        var focusEl = r.section.title ? $('.nls-ed', el) : $('.nls-h', el); if (focusEl) focusEl.focus({ preventScroll: true });
        lastSavedAt = Date.now(); showSaved();
      }, function (er) { toast(er.message, 'error'); }).then(function () { b.disabled = false; });
    }
    if (!li) return;
    if ((b = t.closest('[data-cmd]'))) {
      var ed = $('.nls-ed', li);
      if (!ed.contains(document.activeElement) && document.activeElement !== ed) ed.focus();
      document.execCommand(b.dataset.cmd, false, null);
      saveSection(li); return;
    }
    if ((b = t.closest('[data-del]'))) {
      if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Really delete?'; setTimeout(function () { if (b.isConnected) { delete b.dataset.sure; b.textContent = 'Delete'; } }, 4000); return; }
      var sid = li.dataset.sid; delete pending['s' + sid]; clearTimeout(timers['s' + sid]);
      return nlApi('/' + S.nl.id + '/sections/' + sid, 'DELETE').then(function () {
        S.nl.sections = S.nl.sections.filter(function (s) { return String(s.id) !== sid; });
        li.remove(); renumber(); lastSavedAt = Date.now(); showSaved();
      }, function (er) { toast(er.message, 'error'); });
    }
    if (t.closest('[data-plain]')) {
      return nlApi('/simple/' + S.nl.id + '/sections/' + li.dataset.sid + '/plain', 'POST', {}).then(function (r) {
        var i = S.nl.sections.findIndex(function (s) { return String(s.id) === li.dataset.sid; });
        r.section.images = (S.nl.sections[i] || {}).images || []; S.nl.sections[i] = r.section;
        var tmp = document.createElement('ol'); tmp.innerHTML = sectionHtml(r.section); li.replaceWith(tmp.firstChild); renumber();
      }, function (er) { toast(er.message, 'error'); });
    }
    if (t.closest('[data-pic-open]')) return picPanel(li);
    if (t.closest('[data-pic-cancel]')) return $('.nls-picadd', li).remove();
    if (t.closest('[data-pic-choose]')) return $('[data-pic-file]', li).click();
    if ((b = t.closest('[data-spic-del]'))) {
      if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Really remove?'; return; }
      return nlApi('/' + S.nl.id + '/images/' + b.dataset.spicDel, 'DELETE').then(function () { return refreshPics(li); }, function (er) { toast(er.message, 'error'); });
    }
    if ((b = t.closest('[data-tidy]'))) return tidy(li, b);
    if (t.closest('[data-tidy-close]')) return t.closest('.nls-tidy').remove();
    if (t.closest('[data-tidy-use]')) {
      var panel = t.closest('.nls-tidy'), box = $('.nls-ed', li), was = panel.dataset.before;
      box.innerHTML = mdToHtml(panel.dataset.result); saveSection(li);
      panel.innerHTML = '<h4>Tidied version is in.</h4><div class="nls-row"><button type="button" class="nls-btn" data-tidy-undo>Undo, put mine back</button><button type="button" class="nls-btn" data-tidy-close>OK</button></div>';
      panel.dataset.before = was; return;
    }
    if (t.closest('[data-tidy-undo]')) {
      var p2 = t.closest('.nls-tidy'); $('.nls-ed', li).innerHTML = mdToHtml(p2.dataset.before); saveSection(li); p2.remove(); return;
    }
  });

  // ── Simple ⇄ Advanced ─────────────────────────────────────────────────────
  function setMode(mode) {
    try { localStorage.setItem('nlMode', mode); } catch (_) {}
    if (mode === 'advanced') {
      flush().then(function () {
        document.documentElement.dataset.nlMode = 'advanced';
        // Carry the open newsletter across so Advanced shows the same one, saved.
        try { if (typeof window.loadList === 'function') window.loadList(); if (S.nl && typeof window.openNewsletter === 'function') window.openNewsletter(S.nl.id); } catch (_) {}
      });
    } else {
      document.documentElement.dataset.nlMode = 'simple';
      // currentNl is a top-level `let` in newsletter.html: a global binding, but not a window property.
      var id = null; try { id = (typeof currentNl !== 'undefined' && currentNl && currentNl.id) || null; } catch (_) {}
      Promise.resolve(typeof window.saveNow === 'function' ? window.saveNow() : null).catch(function () {}).then(function () { loadState(id || (S.nl && S.nl.id)); });
    }
  }
  window.NewsletterSimple = { setMode: setMode, _mdToHtml: mdToHtml, _edToMd: edToMd };
  var back = document.getElementById('btnNlSimple');
  if (back) back.addEventListener('click', function () { setMode('simple'); });

  var started = false;
  function boot() {
    if (started) return; started = true;
    try { document.execCommand('defaultParagraphSeparator', false, 'div'); } catch (_) {}
    var q = new URLSearchParams(location.search), id = parseInt(q.get('id'), 10);
    loadState(Number.isInteger(id) ? id : null);
  }
  document.addEventListener('wren:ready', boot);
})();
