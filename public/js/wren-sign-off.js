/* wren-sign-off.js — b661 (2026-11-27). The staff sign-off pop-up.
 * Loaded by wren-app-shell.js on Nest (EY tablets) and Seed (HR, phones).
 *
 * Asks /api/sign-off/pending what is waiting for the SIGNED-IN person (the server reads who that is
 * from the login token, so on a shared tablet it is whoever just entered their PIN, never the last
 * person). If something is waiting it covers the screen with a card: the document, a "read it all"
 * gate, "I have read and understood this", a typed name or a finger signature.
 *
 *   "Later"  is offered up to and including the due date, and hides it until tomorrow.
 *   Overdue  there is no Later, no close button and Escape does nothing: sign to carry on.
 *            The one exception is emergency mode, which a manager switches on in Roost.
 *
 * Nothing here sends anything. All colours are theme tokens; the signature pad alone is fixed
 * black-on-white because it is printed on the signed record. */
(function () {
  'use strict';
  if (window.__wrenSignOffLoaded) return;
  window.__wrenSignOffLoaded = true;

  var BASE = '/api/sign-off';
  var state = { items: [], idx: 0, emergency: false, token: null, back: null, timer: null, drawn: false, busy: false };

  function token() {
    try { return sessionStorage.getItem('wrenToken') || localStorage.getItem('wrenToken') || null; } catch (e) { return null; }
  }
  function headers(extra) {
    var h = Object.assign({}, extra || {});
    try {
      var t = token(); if (t) h.Authorization = 'Bearer ' + t;
      var d = localStorage.getItem('wrenDevice'); if (d) h['X-Wren-Device'] = d;
    } catch (e) { /* ignore */ }
    return h;
  }
  function call(method, url, body) {
    return fetch(url, {
      method: method, credentials: 'same-origin',
      headers: headers(body ? { 'Content-Type': 'application/json' } : null),
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, data: j }; });
    });
  }

  function css() {
    if (document.getElementById('wso-style')) return;
    var s = document.createElement('style');
    s.id = 'wso-style';
    s.textContent =
      '.wso-back{position:fixed;inset:0;z-index:2147483600;background:var(--c-bg,Canvas);color:var(--c-text,CanvasText);display:flex;align-items:stretch;justify-content:center;font-family:inherit}' +
      '.wso-card{background:var(--c-surface,Canvas);color:var(--c-text,CanvasText);width:100%;max-width:820px;display:flex;flex-direction:column;min-height:0;border-left:1px solid var(--c-border,GrayText);border-right:1px solid var(--c-border,GrayText)}' +
      '.wso-head{padding:16px 20px 12px;border-bottom:1px solid var(--c-border,GrayText);padding-top:calc(16px + env(safe-area-inset-top, 0px))}' +
      '.wso-kicker{font-size:12px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--c-muted,GrayText);display:flex;gap:10px;flex-wrap:wrap;justify-content:space-between}' +
      '.wso-title{font-size:20px;font-weight:800;line-height:1.3;margin:4px 0 0;overflow-wrap:anywhere}' +
      '.wso-due{font-size:14px;margin-top:6px;color:var(--c-muted,GrayText)}' +
      '.wso-due.over{color:var(--c-red,var(--c-danger,CanvasText));font-weight:700}' +
      '.wso-emg{font-size:13px;margin-top:6px;padding:6px 10px;border-radius:8px;border:1px solid var(--c-orange,var(--c-warn,GrayText))}' +
      '.wso-body{flex:1 1 auto;min-height:120px;overflow:auto;-webkit-overflow-scrolling:touch;padding:14px 20px 18px;font-size:16px;line-height:1.65;overflow-wrap:anywhere}' +
      '.wso-body h3{font-size:17px;margin:18px 0 6px}.wso-body h1,.wso-body h2{font-size:18px;margin:18px 0 6px}' +
      '.wso-body p{margin:8px 0}.wso-body ul,.wso-body ol{margin:6px 0 10px;padding-left:22px}.wso-body li{margin:4px 0}' +
      '.wso-body table{border-collapse:collapse;max-width:100%}.wso-body td,.wso-body th{border:1px solid var(--c-border,GrayText);padding:4px 8px;vertical-align:top}' +
      '.wso-body img{max-width:100%;height:auto}' +
      '.wso-end{margin-top:18px;padding-top:10px;border-top:1px dashed var(--c-border,GrayText);font-size:13px;color:var(--c-muted,GrayText);text-align:center}' +
      '.wso-foot{border-top:1px solid var(--c-border,GrayText);padding:12px 20px;padding-bottom:calc(12px + env(safe-area-inset-bottom, 0px));background:var(--c-surface,Canvas)}' +
      '.wso-gate{font-size:14px;color:var(--c-muted,GrayText);margin-bottom:8px}' +
      '.wso-tick{display:flex;gap:10px;align-items:center;font-size:16px;font-weight:600;min-height:44px;cursor:pointer}' +
      '.wso-tick input{width:24px;height:24px;flex:0 0 auto}' +
      '.wso-tick.off{opacity:.55;cursor:not-allowed}' +
      '.wso-sign{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:8px}' +
      '.wso-sign label{font-size:13px;font-weight:600;display:block;margin-bottom:4px}' +
      '.wso-name{width:100%;box-sizing:border-box;min-height:44px;font-size:16px;padding:8px 10px;border-radius:8px;border:1px solid var(--c-border,GrayText);background:var(--c-bg,Canvas);color:var(--c-text,CanvasText)}' +
      '.wso-pad-wrap{position:relative}' +
      '.wso-pad{width:100%;height:88px;display:block;border-radius:8px;border:1px solid var(--c-border,GrayText);background:white;touch-action:none;cursor:crosshair}' +
      '.wso-clear{position:absolute;right:6px;top:6px;min-height:0!important;font-size:12px;padding:3px 8px;border-radius:6px;border:1px solid GrayText;background:white;color:black;cursor:pointer}' +
      '.wso-btns{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;margin-top:12px}' +
      '.wso-btn{min-height:48px;border-radius:10px;padding:10px 20px;font-size:16px;font-weight:700;cursor:pointer;border:1px solid var(--c-border,GrayText);background:transparent;color:var(--c-text,CanvasText)}' +
      '.wso-btn.primary{background:var(--c-blue,Highlight);border-color:var(--c-blue,Highlight);color:var(--c-navy,HighlightText)}' +
      '.wso-btn[disabled]{opacity:.5;cursor:not-allowed}' +
      '.wso-msg{font-size:14px;margin-top:8px;min-height:20px;color:var(--c-red,var(--c-danger,CanvasText));font-weight:600}' +
      '.wso-file{margin:10px 0}' +
      '@media (max-width:560px){.wso-sign{grid-template-columns:1fr}.wso-title{font-size:18px}.wso-body{font-size:15.5px;padding:12px 16px 16px}.wso-head{padding-left:16px;padding-right:16px}.wso-foot{padding-left:16px;padding-right:16px}.wso-btns .wso-btn{flex:1 1 auto}}';
    document.head.appendChild(s);
  }

  function laterLabel(it) {
    if (it.overdue) return 'Later (emergency mode)';
    if (it.days_left == null) return 'Later';
    if (it.days_left === 0) return 'Later (due today)';
    return 'Later (' + it.days_left + (it.days_left === 1 ? ' day' : ' days') + ' left)';
  }

  function close() {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    document.removeEventListener('keydown', onKey, true);
    if (state.back) { state.back.remove(); state.back = null; }
    try { document.documentElement.style.overflow = state.prevOverflow || ''; } catch (e) { /* ignore */ }
  }

  // Keep the keyboard inside the card and make Escape do nothing: the only ways out are Later and Sign.
  function onKey(e) {
    if (!state.back) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return; }
    if (e.key !== 'Tab') return;
    var f = Array.prototype.filter.call(
      state.back.querySelectorAll('button,input,a[href],[tabindex="0"]'),
      function (el) { return !el.disabled && el.getClientRects().length; });
    if (!f.length) return;
    var first = f[0], last = f[f.length - 1];
    if (!state.back.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  function render() {
    var it = state.items[state.idx];
    if (!it) { close(); return; }
    css();
    if (state.back) state.back.remove();
    state.drawn = false; state.busy = false;
    var needSign = it.requirement === 'sign';
    var back = document.createElement('div');
    back.className = 'wso-back';
    back.id = 'wso-back';
    back.setAttribute('role', 'dialog');
    back.setAttribute('aria-modal', 'true');
    back.setAttribute('aria-labelledby', 'wso-title');
    back.setAttribute('data-overdue', it.overdue ? '1' : '0');
    back.innerHTML =
      '<div class="wso-card">' +
        '<div class="wso-head">' +
          '<div class="wso-kicker"><span class="wso-kind"></span><span class="wso-count"></span></div>' +
          '<h2 class="wso-title" id="wso-title" tabindex="-1"></h2>' +
          '<div class="wso-due"></div>' +
          '<div class="wso-emg" hidden></div>' +
        '</div>' +
        '<div class="wso-body" tabindex="0" aria-label="The document. Scroll to the end."></div>' +
        '<div class="wso-foot">' +
          '<div class="wso-gate" aria-live="polite"></div>' +
          '<label class="wso-tick off"><input type="checkbox" class="wso-ok" disabled> <span>I have read and understood this</span></label>' +
          (needSign
            ? '<div class="wso-sign">' +
                '<div><label for="wso-name">Type your full name</label><input class="wso-name" id="wso-name" type="text" autocomplete="off" autocapitalize="words" maxlength="120"></div>' +
                '<div><label id="wso-pad-l">Or sign with your finger</label><div class="wso-pad-wrap"><canvas class="wso-pad" width="560" height="176" aria-labelledby="wso-pad-l"></canvas><button type="button" class="wso-clear">Clear</button></div></div>' +
              '</div>'
            : '') +
          '<div class="wso-msg" role="alert"></div>' +
          '<div class="wso-btns">' +
            (it.can_later ? '<button type="button" class="wso-btn wso-later"></button>' : '') +
            '<button type="button" class="wso-btn primary wso-go" disabled></button>' +
          '</div>' +
        '</div>' +
      '</div>';

    var q = function (sel) { return back.querySelector(sel); };
    q('.wso-kind').textContent = (needSign ? 'Please sign' : 'Please read') + ' · ' + (it.kind_label || 'Document');
    q('.wso-count').textContent = state.items.length > 1 ? (state.idx + 1) + ' of ' + state.items.length : '';
    q('.wso-title').textContent = it.title || 'Document';
    var due = q('.wso-due');
    if (it.overdue) { due.className = 'wso-due over'; due.textContent = 'This was due on ' + it.due_label + '. Sign it to carry on.'; }
    else if (it.due_label) due.textContent = 'Sign by ' + it.due_label + (it.requested_by_name ? ' · asked by ' + it.requested_by_name : '');
    else due.textContent = it.requested_by_name ? 'Asked by ' + it.requested_by_name : '';
    if (it.overdue && state.emergency) {
      var em = q('.wso-emg'); em.hidden = false;
      em.textContent = 'Emergency mode is on. You can choose Later and sign this when things are calm.';
    }
    var body = q('.wso-body');
    body.innerHTML = (it.html || '') + '<div class="wso-end">End of the document</div>';   // rendered and escaped by the server
    if (q('.wso-later')) q('.wso-later').textContent = laterLabel(it);
    q('.wso-go').textContent = needSign ? 'Sign' : 'I have read this';

    // ── the "read it all" gate ───────────────────────────────────────────────
    var readAll = false, fileOpened = !it.has_file;
    var gate = q('.wso-gate'), tick = q('.wso-ok'), tickL = q('.wso-tick'), go = q('.wso-go'), msg = q('.wso-msg');
    function atEnd() { return body.scrollHeight - body.scrollTop - body.clientHeight < 24; }
    function update() {
      var open = readAll && fileOpened;
      tick.disabled = !open;
      tickL.classList.toggle('off', !open);
      gate.textContent = open ? '' : (!fileOpened ? 'Open the document and read it, then scroll to the end.' : 'Scroll to the end of the document to carry on.');
      var signed = !needSign || (q('.wso-name').value.trim().length >= 2 || state.drawn);
      go.disabled = !(open && tick.checked && signed) || state.busy;
    }
    function checkEnd() { if (!readAll && atEnd()) { readAll = true; update(); } }
    body.addEventListener('scroll', checkEnd, { passive: true });
    tick.addEventListener('change', update);

    if (it.has_file) {
      var fw = document.createElement('div'); fw.className = 'wso-file';
      var fb = document.createElement('button'); fb.type = 'button'; fb.className = 'wso-btn'; fb.textContent = 'Open the document';
      fw.appendChild(fb); body.insertBefore(fw, body.firstChild);
      fb.addEventListener('click', function () {
        fb.disabled = true; fb.textContent = 'Opening…';
        fetch(BASE + '/' + it.id + '/file', { credentials: 'same-origin', headers: headers() }).then(function (r) {
          if (!r.ok) throw new Error('x');
          return r.blob();
        }).then(function (blob) {
          var url = URL.createObjectURL(blob);
          if (/^image\//.test(blob.type)) {
            var img = document.createElement('img'); img.src = url; img.alt = it.title || 'Document';
            fw.innerHTML = ''; fw.appendChild(img);
            fileOpened = true; update(); setTimeout(checkEnd, 300);
          } else {
            var a = document.createElement('a'); a.href = url; a.target = '_blank'; a.rel = 'noopener';
            a.className = 'wso-btn'; a.textContent = 'Read the document (opens in a new tab)';
            a.style.display = 'inline-block'; a.style.textDecoration = 'none';
            a.addEventListener('click', function () { fileOpened = true; update(); checkEnd(); });
            fw.innerHTML = ''; fw.appendChild(a);
          }
        }).catch(function () { fb.disabled = false; fb.textContent = 'Open the document'; msg.textContent = 'The document did not open. Try again, or tell your manager.'; });
      });
    }

    // ── typed name and finger signature ─────────────────────────────────────
    var pad = q('.wso-pad'), ctx = null;
    if (needSign) {
      q('.wso-name').addEventListener('input', update);
      ctx = pad.getContext('2d');
      var clearPad = function () {
        ctx.fillStyle = 'white'; ctx.fillRect(0, 0, pad.width, pad.height);
        ctx.strokeStyle = 'black'; ctx.lineWidth = 3; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        state.drawn = false; update();
      };
      var drawing = false, moved = 0;
      var pos = function (e) { var r = pad.getBoundingClientRect(); return { x: (e.clientX - r.left) * pad.width / r.width, y: (e.clientY - r.top) * pad.height / r.height }; };
      pad.addEventListener('pointerdown', function (e) { e.preventDefault(); drawing = true; moved = 0; try { pad.setPointerCapture(e.pointerId); } catch (_) {} var p = pos(e); ctx.beginPath(); ctx.moveTo(p.x, p.y); });
      pad.addEventListener('pointermove', function (e) { if (!drawing) return; e.preventDefault(); var p = pos(e); ctx.lineTo(p.x, p.y); ctx.stroke(); moved++; if (moved > 4 && !state.drawn) { state.drawn = true; update(); } });
      var stop = function () { drawing = false; };
      pad.addEventListener('pointerup', stop); pad.addEventListener('pointercancel', stop); pad.addEventListener('pointerleave', stop);
      q('.wso-clear').addEventListener('click', clearPad);
      clearPad();
    }

    // ── Later / Sign ─────────────────────────────────────────────────────────
    function next(drop) {
      if (drop) state.items.splice(state.idx, 1); else state.idx++;
      if (state.idx >= state.items.length) { close(); return; }
      render();
    }
    if (q('.wso-later')) q('.wso-later').addEventListener('click', function () {
      if (state.busy) return; state.busy = true; msg.textContent = '';
      call('POST', BASE + '/' + it.id + '/later').then(function (r) {
        state.busy = false;
        if (r.ok) return next(true);
        msg.textContent = (r.data && r.data.error) || 'That did not save. Try again.';
        if (r.status === 409) { it.overdue = true; it.can_later = false; render(); }
      }).catch(function () { state.busy = false; msg.textContent = 'No connection. Try again.'; });
    });
    go.addEventListener('click', function () {
      if (state.busy || go.disabled) return;
      state.busy = true; go.disabled = true; msg.textContent = '';
      var payload = { read_all: true };
      if (needSign) {
        payload.signature_name = q('.wso-name').value.trim();
        if (state.drawn) { try { payload.signature_data = pad.toDataURL('image/png'); } catch (_) {} }
      }
      call('POST', BASE + '/' + it.id + '/sign', payload).then(function (r) {
        state.busy = false;
        if (r.ok) {
          try { if (window.Wren && typeof Wren.toast === 'function') Wren.toast(needSign ? 'Signed. Thank you.' : 'Thank you.', 'success'); } catch (_) {}
          return next(true);
        }
        msg.textContent = (r.data && r.data.error) || 'That did not save. Try again.'; update();
      }).catch(function () { state.busy = false; msg.textContent = 'No connection. Your signature was not saved. Try again.'; update(); });
    });

    document.body.appendChild(back);
    state.back = back;
    update();
    // A short document that fits without scrolling has been seen in full already.
    setTimeout(checkEnd, 400);
    try { q('.wso-title').focus({ preventScroll: true }); } catch (_) {}
  }

  function show(d) {
    state.items = d.items || []; state.idx = 0; state.emergency = !!d.emergency; state.token = token();
    if (!state.items.length) return;
    try { state.prevOverflow = document.documentElement.style.overflow; document.documentElement.style.overflow = 'hidden'; } catch (e) { /* ignore */ }
    document.addEventListener('keydown', onKey, true);
    render();
    // Shared tablet: if the signed-in person changes or signs out while the card is up, take it down.
    // The next person's own page load asks again with their own token.
    state.timer = setInterval(function () { if (token() !== state.token) close(); }, 1500);
  }

  function run() {
    if (/login|totp|setup-code|\/(set-)?pin([.\-]|$)/i.test(location.pathname) || window.top !== window.self) return;
    if (!token()) return;
    if (state.back) return;
    call('GET', BASE + '/pending').then(function (r) { if (r.ok && r.data && r.data.items && r.data.items.length) show(r.data); }).catch(function () {});
  }
  window.WrenSignOff = { check: run };
  setTimeout(run, 700);
})();
