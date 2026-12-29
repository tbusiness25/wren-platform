// Wren feedback widget (2026-07-09) — floating 🐞 button on every portal.
// Staff/parents pick bug / idea / works / feedback, describe it, optionally
// attach a screenshot and DRAW on it (red pen) to say "this should move here".
// Submits to /api/feedback, which drops a card on the manager's cockpit kanban.
//
// Token sources (in order): explicit WrenFeedback.init({token}), Wren.getToken()
// (shell-v2 portals), sessionStorage wrenToken. Never renders inside iframes.
;(function () {
  'use strict';
  if (window.self !== window.top) return;
  if (window.__wrenFeedbackLoaded) return;
  window.__wrenFeedbackLoaded = true;

  // b395 — the last 20 console errors since this widget loaded, for the weekly
  // fixer. window.onerror/console.error TEXT only, never a form field — this
  // runs before the panel exists and has nothing to do with what anyone typed.
  const _consoleErrors = [];
  function _pushConsoleErr(msg) {
    try {
      _consoleErrors.push(String(msg).slice(0, 500));
      if (_consoleErrors.length > 20) _consoleErrors.shift();
    } catch (e) {}
  }
  window.addEventListener('error', e => _pushConsoleErr((e && e.message) || 'error'));
  window.addEventListener('unhandledrejection', e => {
    const reason = e && e.reason;
    _pushConsoleErr('unhandledrejection: ' + ((reason && reason.message) || reason));
  });
  const _origConsoleError = console.error.bind(console);
  console.error = function (...args) {
    try { _pushConsoleErr(args.map(a => (a && a.message) || String(a)).join(' ')); } catch (e) {}
    return _origConsoleError(...args);
  };

  if (!window.WrenTrail && !document.querySelector('script[src^="/js/wren-trail.js"]')) {
    const t = document.createElement('script'); t.src = '/js/wren-trail.js?v=1224'; document.head.appendChild(t);
  }

  let _token = null;
  // b395 (D12): Roost and HR carry the same wren-edition meta as EY, and every one of them used to
  // report as 'ey' — so a Roost or HR report could not be told apart in reports_inbox. Say which it is.
  let _portal = (function () {
    var m = document.querySelector('meta[name="wren-edition"]');
    if (m) return m.content === 'admin' ? 'admin' : /^(ladn-)?hr$/.test(m.content || '') ? 'hr' : 'ey';
    return (document.body && document.body.dataset.portal) || 'unknown';
  })();
  function token() {
    if (_token) return _token;
    try { if (window.Wren && Wren.getToken) return Wren.getToken(); } catch (e) {}
    try { return sessionStorage.getItem('wrenToken'); } catch (e) { return null; }
  }

  // 2026-10-20 (fix-feedback-voice): every request this widget makes must carry
  // X-Wren-Device as well as the bearer token. With EY device enforcement on, the
  // gate in server-unified.js 403s ANY /api call from a tablet without it — and
  // this widget built an Authorization-only header, so every report sent from an
  // enrolled EY tablet since 2026-07-27 came back "Could not send: device_required"
  // (prod nginx: 3 of 3 POST /api/feedback in the last 6 days = 403, all from
  // /ey/more). b495 swept ~30 raw fetches for this and missed this file.
  function headers(extra) {
    var h = {};
    var t = token();
    if (t) h.Authorization = 'Bearer ' + t;
    try { var d = localStorage.getItem('wrenDevice'); if (d) h['X-Wren-Device'] = d; } catch (e) {}
    return Object.assign(h, extra || {});
  }

  // A screenshot is sent as a base64 data URL inside the JSON body. nginx gives the
  // HR and parents portals the 1 MB default client_max_body_size (Roost 6m, EY 16m),
  // so a phone photo that is fine on a tablet 413s on a phone before Wren sees it.
  // Keep the picture comfortably under that: recompress, then shrink, until it fits.
  var SHOT_MAX_CHARS = 700 * 1024;
  function shotForUpload() {
    if (!(shotDataUrl && canvas)) return null;
    var src = canvas, q = 0.85, url = src.toDataURL('image/jpeg', q);
    var guard = 0;
    while (url.length > SHOT_MAX_CHARS && guard++ < 8) {
      if (q > 0.55) { q = Math.round((q - 0.15) * 100) / 100; }
      else {
        var c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(src.width * 0.75));
        c.height = Math.max(1, Math.round(src.height * 0.75));
        c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
        src = c;
      }
      url = src.toDataURL('image/jpeg', q);
    }
    return url.length > SHOT_MAX_CHARS ? null : url;
  }

  // Turn a failed response into words a practitioner can act on.
  function failureText(status, body) {
    var code = body && body.error;
    if (code === 'device_required') return 'this tablet is not enrolled with Wren any more. Ask the owner to re-enrol it (Roost → Security → Devices).';
    if (status === 413) return 'the picture was too big to send. Try again without the screenshot.';
    if (status === 401) return 'you have been signed out. Sign in again and resend.';
    return (body && (body.message || body.error)) || ('error ' + status);
  }

  const KINDS = [['bug', '🐞 Bug'], ['idea', '💡 Idea'], ['works', '✅ Works well'], ['feedback', '💬 Feedback']];
  let panel = null, kind = 'bug', shotDataUrl = null, drawing = false, ctx2d = null, canvas = null;

  function css() {
    if (document.getElementById('wfb-css')) return;
    const s = document.createElement('style');
    s.id = 'wfb-css';
    s.textContent = `
#wfb-btn,#wfb-panel{--wf-bg:var(--c-surface-solid,var(--lap-sheet));--wf-in:var(--c-surface-2,var(--lap-tint-neutral));--wf-line:var(--c-border-strong,var(--border));
  --wf-text:var(--c-text,var(--text));--wf-dim:var(--c-muted,var(--muted,var(--text)));--wf-go:var(--c-orange,var(--lap-bar));--wf-on:var(--c-on-orange,var(--lap-bar-ink))}
#wfb-btn{position:fixed;bottom:150px;right:22px;z-index:9000;width:44px;height:44px;border-radius:50%;
  border:none;background:var(--wf-go);color:var(--wf-on);font-size:1.2rem;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.35)}
#wfb-panel button{min-height:44px}
#wfb-panel{position:fixed;bottom:max(16px,env(safe-area-inset-bottom,0px));right:16px;z-index:9001;width:min(420px,calc(100vw - 32px));box-sizing:border-box;
  background:var(--wf-bg);color:var(--wf-text);border:1px solid var(--wf-line);border-radius:16px;padding:16px;
  box-shadow:0 10px 40px rgba(0,0,0,.5);max-height:calc(100vh - 48px);max-height:calc(100dvh - 48px);overflow-y:auto}
#wfb-panel h3{margin:0 0 10px;font-size:1.05rem;color:var(--wf-text);display:flex;align-items:center;justify-content:space-between;gap:8px}
#wfb-close{background:transparent;border:none;color:var(--wf-dim);font-size:1.3rem;line-height:1;cursor:pointer;min-width:44px;min-height:44px;border-radius:8px}
#wfb-panel label.wfb-l,#wfb-panel .wfb-l{display:block;font-size:.85rem;font-weight:700;margin:10px 0 5px;color:var(--wf-text)}
.wfb-kinds,.wfb-screens{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}
.wfb-kind,.wfb-screen{min-height:44px;padding:7px 13px;border-radius:999px;border:1px solid var(--wf-line);background:transparent;color:var(--wf-text);
  cursor:pointer;font:inherit;font-size:.85rem;text-align:left}
.wfb-screen{border-radius:12px}
.wfb-screen small{display:block;font-size:.75rem;color:var(--wf-dim)}
.wfb-kind.on,.wfb-screen.on{background:var(--wf-go);border-color:var(--wf-go);color:var(--wf-on)}
.wfb-screen.on small{color:var(--wf-on)}
.wfb-in{width:100%;box-sizing:border-box;background:var(--wf-in);border:1px solid var(--wf-line);border-radius:10px;color:var(--wf-text);
  padding:10px;margin-bottom:8px;font-family:inherit;font-size:1rem}
.wfb-row{display:flex;gap:8px;margin-bottom:8px;flex-wrap:wrap}
.wfb-ghost{display:inline-flex;align-items:center;min-height:44px;box-sizing:border-box;padding:9px 13px;border-radius:10px;border:1px solid var(--wf-line);background:transparent;color:var(--wf-text);
  cursor:pointer;font:inherit;font-size:.85rem}
.wfb-ghost[hidden]{display:none}
#wfb-canvas-wrap{display:none;margin-bottom:8px;border:1px solid var(--wf-line);border-radius:10px;overflow:hidden}
#wfb-canvas{width:100%;display:block;touch-action:none;cursor:crosshair}
#wfb-submit{width:100%;min-height:48px;padding:12px;border-radius:10px;border:none;background:var(--wf-go);color:var(--wf-on);
  font:inherit;font-weight:700;cursor:pointer;font-size:1rem}
#wfb-say{min-height:0;margin:0 0 8px;font-size:.88rem;font-weight:700;color:var(--wf-text)}
.wfb-note{font-size:.8rem;color:var(--wf-dim);margin:8px 0 0}`;
    document.head.appendChild(s);
  }

  function loadPageShot() {
    return new Promise(function (resolve, reject) {
      function go() {
        if (!window.WrenPageShot || !WrenPageShot.supported()) {
          return reject(new Error('this browser cannot photograph itself'));
        }
        WrenPageShot.capture().then(function (dataUrl) {
          var img = new Image();
          img.onload = function () {
            canvas = document.getElementById('wfb-canvas');
            if (!canvas) return reject(new Error('panel closed'));
            var scale = Math.min(1, 1200 / img.width);
            canvas.width = Math.round(img.width * scale);
            canvas.height = Math.round(img.height * scale);
            ctx2d = canvas.getContext('2d');
            ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height);
            ctx2d.strokeStyle = '#ff2222'; ctx2d.lineWidth = 4; ctx2d.lineCap = 'round';  // colour-ok: annotation ink, must stay red on any theme
            document.getElementById('wfb-canvas-wrap').style.display = 'block';
            document.getElementById('wfb-clear').style.display = 'none';   // nothing to redo from
            shotDataUrl = 'pending';
            resolve();
          };
          img.onerror = function () { reject(new Error('could not read the picture')); };
          img.src = dataUrl;
        }).catch(reject);
      }
      if (window.WrenPageShot) return go();
      var s = document.createElement('script');
      s.src = '/js/wren-page-shot.js?v=b360';
      s.onload = go;
      s.onerror = function () { reject(new Error('could not load the screenshot tool')); };
      document.head.appendChild(s);
    });
  }

  function loadShot(file) {
    const img = new Image();
    img.onload = () => {
      canvas = document.getElementById('wfb-canvas');
      const maxW = 1200;
      const scale = Math.min(1, maxW / img.width);
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      ctx2d = canvas.getContext('2d');
      ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height);
      ctx2d.strokeStyle = '#ff2222'; ctx2d.lineWidth = 4; ctx2d.lineCap = 'round';
      document.getElementById('wfb-canvas-wrap').style.display = 'block';
      document.getElementById('wfb-clear').style.display = '';
      shotDataUrl = 'pending';
      URL.revokeObjectURL(img.src);
    };
    img.src = URL.createObjectURL(file);
  }

  function pos(e) {
    const r = canvas.getBoundingClientRect();
    const t = e.touches ? e.touches[0] : e;
    return [(t.clientX - r.left) * canvas.width / r.width, (t.clientY - r.top) * canvas.height / r.height];
  }

  function wireCanvas() {
    const wrap = document.getElementById('wfb-canvas-wrap');
    wrap.addEventListener('mousedown', start); wrap.addEventListener('touchstart', start, { passive: false });
    wrap.addEventListener('mousemove', move);  wrap.addEventListener('touchmove', move, { passive: false });
    ['mouseup', 'mouseleave', 'touchend'].forEach(ev => wrap.addEventListener(ev, () => { drawing = false; }));
    function start(e) { if (!ctx2d) return; e.preventDefault(); drawing = true; const [x, y] = pos(e); ctx2d.beginPath(); ctx2d.moveTo(x, y); }
    function move(e) { if (!drawing || !ctx2d) return; e.preventDefault(); const [x, y] = pos(e); ctx2d.lineTo(x, y); ctx2d.stroke(); }
  }

  async function submit() {
    const title = document.getElementById('wfb-title').value.trim();
    const body = document.getElementById('wfb-body').value.trim();
    if (!title) { say('Write one line about it first.'); document.getElementById('wfb-title').focus(); return; }
    const btn = document.getElementById('wfb-submit');
    btn.disabled = true; btn.textContent = 'Sending…';
    // b395 — diagnostics for the weekly fixer. app_build is best-effort: a
    // failed /api/build must never block sending the words someone typed.
    let appBuild = null;
    try {
      const b = await fetch('/api/build', { headers: headers() }).then(r => r.json());
      appBuild = (b && (b.build || b.commit)) || null;
    } catch (e) {}
    const payload = {
      kind, title, body,
      portal: _portal,
      page_path: aboutPage || (location.pathname + (location.hash || '')),
      context: window.WrenTrail ? WrenTrail.context() : null,   // screens, refusals and errors from this tab: addresses and codes only
      screenshot: shotForUpload(),
      user_agent: navigator.userAgent,
      viewport: window.innerWidth + 'x' + window.innerHeight,
      app_build: appBuild,
      console_errors: _consoleErrors.slice(),
    };
    try {
      const r = await fetch('/api/feedback', {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      if (!r.ok) throw new Error(failureText(r.status, await r.json().catch(() => ({}))));
      // 24 Dec 2026: this said "every week, early Friday morning" long after releases became nightly.
      const mine = _isParentsApp() ? '/welcome/my-reports' : (_onRoost ? '' : (location.pathname.indexOf('/ey') === 0 ? '/ey/staff-feedback' : ''));
      try { sessionStorage.removeItem('wfbDraft'); } catch (e) {}
      panel.innerHTML = '<h3>Thank you</h3><p style="font-size:.95rem;margin:0">Your report is in, and every one is looked at. Fixes are tested first, then go live overnight.'
        + (mine ? ' <a href="' + mine + '" style="color:inherit;text-decoration:underline">See how far it has got</a>.' : '') + '</p>';
      setTimeout(close, 6000);
    } catch (e) {
      say('Not sent: ' + e.message);
      btn.disabled = false; btn.textContent = 'Send';
    }
  }

  function say(t) { const el = document.getElementById('wfb-say'); if (el) { el.textContent = t || ''; if (t) el.scrollIntoView({ block: 'nearest' }); } }

  // ── "Which screen is this about?" (24 Dec 2026) ─────────────────────────────
  // The button lives in More, so 68 of 102 reports said "/ey/more" and the screen that was wrong was lost.
  // Offers the last few screens from this tab (wren-trail.js). On a screen that only holds this button, nothing
  // counts as "this screen", so the last real one is chosen. What is sent is the address with numbers taken out.
  let aboutPage = null, aboutHref = null, _titles = null;
  const HOLDERS = /^\/(ey\/(more|settings|staff-feedback)|more|roost\/more|welcome\/(app\/(more|settings|have-your-say)|settings|my-reports|app-feedback))(\.html)?$/;
  function pageName(path) {
    const bare = path.split('#')[0].replace(/\.html$/, '');
    if (_titles && (_titles[path] || _titles[bare])) return _titles[path] || _titles[bare];
    const w = bare.split('/').filter(x => x && !/^(ey|welcome|app|roost|hr|seed|:id)$/.test(x)).pop();
    return w ? (w.charAt(0).toUpperCase() + w.slice(1)).replace(/-/g, ' ') : 'Home';
  }
  function loadTitles() {   // the menu's own names for the pages this person can open
    if (_titles) return Promise.resolve();
    return fetch(_isParentsApp() ? '/welcome/layout/api/map' : '/api/portal-map', { headers: headers() }).then(r => (r.ok ? r.json() : null)).then(d => {
      if (!d || !d.pages) return;
      _titles = {}; d.pages.forEach(p => { const u = String(p.url || '').replace(/\?.*$/, ''); _titles[u] = p.title; const b = u.split('#')[0].replace(/\.html$/, ''); if (!_titles[b]) _titles[b] = p.title; });
    }).catch(() => {});
  }
  function ago(s) { return s < 90 ? 'just now' : s < 3600 ? Math.round(s / 60) + ' minutes ago' : 'earlier'; }
  function drawScreens() {
    const box = document.getElementById('wfb-screens'); if (!box || !window.WrenTrail) return;
    const list = recent(), here = location.pathname.replace(/\/$/, '');
    const isHolder = HOLDERS.test(here);
    if (aboutPage === null && list.length) { aboutPage = list[0].page; aboutHref = list[0].href; }
    box.innerHTML = '';
    list.concat([{ page: '', href: '' }]).forEach(x => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'wfb-screen' + ((aboutPage || '') === x.page ? ' on' : '');
      b.setAttribute('aria-pressed', String((aboutPage || '') === x.page));
      b.textContent = x.page ? pageName(x.page) : 'Somewhere else';
      if (x.page) { const m = document.createElement('small'); m.textContent = x.href.split(/[?#]/)[0].replace(/\/$/, '') === here ? 'this screen' : ago(x.secs); b.appendChild(m); }
      b.addEventListener('click', () => { aboutPage = x.page; aboutHref = x.href; drawScreens(); });
      box.appendChild(b);
    });
    document.getElementById('wfb-screens-l').hidden = box.hidden = !list.length;
    // a picture of THIS page is only useful when this is the page it is about
    const elsewhere = !!aboutHref && aboutHref.split(/[?#]/)[0].replace(/\/$/, '') !== here;
    document.getElementById('wfb-capture').hidden = elsewhere || (isHolder && !aboutHref);
    const go = document.getElementById('wfb-goback'); go.hidden = !elsewhere; go.textContent = '📸 Go back to ' + pageName(aboutPage || '') + ' and take a picture';
  }
  function recent() {   // the last real screens in this tab, newest first
    const seen = {}, list = [];
    if (window.WrenTrail) WrenTrail.screens().forEach(x => { const k = x.page.split('#')[0]; if (seen[k] || HOLDERS.test(k) || list.length >= 4) return; seen[k] = 1; list.push(x); });
    return list;
  }
  function goBackWith(d) {   // what is typed so far waits in this tab, and the panel opens again on that screen
    try { sessionStorage.setItem('wfbDraft', JSON.stringify({ at: Date.now(), kind: d.kind, page: d.page, title: d.title, body: d.body })); } catch (e) { return; }
    location.href = d.href;
  }
  function goBackForPicture() { goBackWith({ kind, page: aboutPage, href: aboutHref, title: document.getElementById('wfb-title').value, body: document.getElementById('wfb-body').value }); }
  function takeDraft() {
    try { const d = JSON.parse(sessionStorage.getItem('wfbDraft') || 'null'); sessionStorage.removeItem('wfbDraft'); return d && Date.now() - d.at < 5 * 60000 ? d : null; } catch (e) { return null; }
  }

  function close() { aboutPage = aboutHref = null; if (panel) { panel.remove(); panel = null; } shotDataUrl = null; ctx2d = null; document.removeEventListener('keydown', escToClose); }

  function open() {
    if (panel) { close(); return; }
    if (!token()) { alert('Log in first to send feedback.'); return; }
    const draft = takeDraft();
    kind = (draft && draft.kind) || 'bug'; aboutPage = draft ? draft.page : null;
    if (draft) aboutHref = location.pathname;
    panel = document.createElement('div');
    panel.id = 'wfb-panel';
    // b360 — keep the panel out of its own screenshot. wren-page-shot.js drops
    // anything carrying data-no-capture from the clone before it renders.
    panel.setAttribute('data-no-capture', '');
    panel.innerHTML = `
      <h3>Tell us what happened <button id="wfb-close" type="button" aria-label="Close">✕</button></h3>
      <div class="wfb-kinds">${KINDS.map(([k, l]) => `<button class="wfb-kind${k === kind ? ' on' : ''}" data-k="${k}">${l}</button>`).join('')}</div>
      <label class="wfb-l" for="wfb-title">In one line</label>
      <input class="wfb-in" id="wfb-title" maxlength="200" placeholder="What happened, or what should change">
      <label class="wfb-l" for="wfb-body">A little more, if you can</label>
      <textarea class="wfb-in" id="wfb-body" rows="3" placeholder="What did you press, and what did you expect?"></textarea>
      <div class="wfb-l" id="wfb-screens-l" hidden>Which screen is it about?</div>
      <div class="wfb-screens" id="wfb-screens" hidden></div>
      <div class="wfb-row">
        <button type="button" class="wfb-ghost" id="wfb-capture">📸 Picture of this page</button>
        <button type="button" class="wfb-ghost" id="wfb-goback" hidden></button>
        <label class="wfb-ghost" style="cursor:pointer">📷 Add a picture<input type="file" id="wfb-file" accept="image/*" style="display:none"></label>
        <button type="button" class="wfb-ghost" id="wfb-clear" style="display:none">↺ Redo drawing</button>
      </div>
      <div id="wfb-canvas-wrap"><canvas id="wfb-canvas"></canvas></div>
      <p id="wfb-say" role="status"></p>
      <button type="button" id="wfb-submit">Send</button>
      <div class="wfb-note">You can draw on a picture in red to show the place. Your report also carries the last few screens you opened and any errors Wren hit, never what you typed on them.</div>`;
    document.body.appendChild(panel);
    if (draft) { document.getElementById('wfb-title').value = draft.title || ''; document.getElementById('wfb-body').value = draft.body || ''; say('Here is the screen. Press “Picture of this page”, then Send.'); }
    drawScreens(); loadTitles().then(() => { if (panel) drawScreens(); });
    document.getElementById('wfb-goback').addEventListener('click', goBackForPicture);
    document.getElementById('wfb-close').addEventListener('click', close);
    document.addEventListener('keydown', escToClose);
    panel.querySelectorAll('.wfb-kind').forEach(b => b.addEventListener('click', () => {
      kind = b.dataset.k;
      panel.querySelectorAll('.wfb-kind').forEach(x => x.classList.toggle('on', x === b));
    }));
    let lastFile = null;
    document.getElementById('wfb-file').addEventListener('change', e => { if (e.target.files[0]) { lastFile = e.target.files[0]; loadShot(lastFile); } });
    document.getElementById('wfb-clear').addEventListener('click', () => { if (lastFile) loadShot(lastFile); });
    // b360 — capture the page behind the panel.
    document.getElementById('wfb-capture').addEventListener('click', function () {
      const b = this;
      const was = b.textContent;
      b.disabled = true; b.textContent = 'Taking it…';
      loadPageShot()
        .then(() => { lastFile = null; b.textContent = '✓ Picture added'; })
        .catch((e) => {
          b.textContent = was;
          say('Could not take a picture of this page. Use “Add a picture” instead.');
        })
        .then(() => { b.disabled = false; });
    });
    document.getElementById('wfb-submit').addEventListener('click', submit);
    wireCanvas();
  }

  function escToClose(e) { if (e.key === 'Escape') close(); }

  let _explicitPortal = false;

  // Draggable + hideable (2026-07-10): the 🐞 was pinned and overlapped other
  // FABs with no way to move or dismiss it. Now: drag to reposition (persists),
  // and it can be hidden until next login. A tap that isn't a drag opens it.
  function makeDraggable(b) {
    try {
      const saved = JSON.parse(localStorage.getItem('wfbPos') || 'null');
      if (saved && typeof saved.top === 'number') { b.style.top = saved.top + 'px'; b.style.bottom = 'auto'; b.style.right = 'auto'; b.style.left = saved.left + 'px'; }
    } catch (e) {}
    let sx, sy, ox, oy, moved = false, dragging = false;
    function down(e) {
      const t = e.touches ? e.touches[0] : e;
      dragging = true; moved = false;
      sx = t.clientX; sy = t.clientY;
      const r = b.getBoundingClientRect(); ox = r.left; oy = r.top;
      document.addEventListener('mousemove', move); document.addEventListener('touchmove', move, { passive: false });
      document.addEventListener('mouseup', up); document.addEventListener('touchend', up);
    }
    function move(e) {
      if (!dragging) return;
      const t = e.touches ? e.touches[0] : e;
      const dx = t.clientX - sx, dy = t.clientY - sy;
      if (Math.abs(dx) + Math.abs(dy) > 6) { moved = true; e.preventDefault && e.preventDefault(); }
      let nl = Math.max(4, Math.min(window.innerWidth - 48, ox + dx));
      let nt = Math.max(4, Math.min(window.innerHeight - 48, oy + dy));
      b.style.left = nl + 'px'; b.style.top = nt + 'px'; b.style.right = 'auto'; b.style.bottom = 'auto';
    }
    function up() {
      dragging = false;
      document.removeEventListener('mousemove', move); document.removeEventListener('touchmove', move);
      document.removeEventListener('mouseup', up); document.removeEventListener('touchend', up);
      if (moved) { try { localStorage.setItem('wfbPos', JSON.stringify({ top: parseInt(b.style.top), left: parseInt(b.style.left) })); } catch (e) {} }
    }
    b.addEventListener('mousedown', down);
    b.addEventListener('touchstart', down, { passive: true });
    // Click opens only if it wasn't a drag.
    b.addEventListener('click', function (e) { if (moved) { e.stopImmediatePropagation(); moved = false; return; } open(); });
    // Long-press / right-click hides it until next login.
    b.addEventListener('contextmenu', function (e) { e.preventDefault(); hideBtn(); });
    let lpTimer = null;
    b.addEventListener('touchstart', () => { lpTimer = setTimeout(hideBtn, 650); }, { passive: true });
    b.addEventListener('touchend', () => clearTimeout(lpTimer));
    b.addEventListener('touchmove', () => clearTimeout(lpTimer));
  }
  function hideBtn() {
    const b = document.getElementById('wfb-btn');
    if (b) b.remove();
    try { sessionStorage.setItem('wfbHidden', '1'); } catch (e) {}
  }

  const _onRoost = (document.querySelector('meta[name="wren-edition"]') || {}).content === 'admin';
  const DEFAULT_FAB_HIDDEN = !_onRoost && !/\.getwren\.co\.uk$/i.test(location.hostname);

  function _isParentsApp() {
    return _portal === 'parents' || /^parents\./i.test(location.hostname) || /^\/welcome(\/|$)/.test(location.pathname)
      || (document.querySelector('meta[name="wren-edition"]') || {}).content === 'parents';
  }

  function boot() {
    if (document.getElementById('wfb-btn')) return;
    if (_isParentsApp()) return;
    try { if (sessionStorage.getItem('wfbHidden') === '1') return; } catch (e) {}
    try {
      const pref = localStorage.getItem('wfbFab');
      if (pref === 'hide') return;
      if (DEFAULT_FAB_HIDDEN && pref !== 'show') return;
    } catch (e) {}
    if (!_explicitPortal && window.Wren && Wren.edition) _portal = Wren.edition;
    css();
    const b = document.createElement('button');
    b.id = 'wfb-btn';
    b.title = 'Report a bug / send feedback — drag to move, long-press to hide';
    b.setAttribute('aria-label', 'Report a bug or send feedback');
    b.setAttribute('data-no-capture', '');   // b360 — keep the 🐞 out of its own screenshot
    b.textContent = '🐞';
    document.body.appendChild(b);
    makeDraggable(b);
  }

  window.WrenFeedback = {
    // Nest's Staff Feedback page asks the same question and goes back the same way.
    screens() { return loadTitles().then(() => recent().map(x => ({ page: x.page, href: x.href, name: pageName(x.page), when: ago(x.secs) }))); },
    goBackWith,
    build() { return fetch('/api/build', { headers: headers() }).then(r => r.json()).then(b => (b && (b.build || b.commit)) || null).catch(() => null); },
    init(opts) {
      opts = opts || {};
      if (opts.token) _token = opts.token;
      if (opts.portal) { _portal = opts.portal; _explicitPortal = true; }
      boot();
    },
    // Open the feedback panel directly (EY → More), without needing the floating 🐞.
    open() {
      if (!_explicitPortal && window.Wren && Wren.edition) _portal = Wren.edition;
      css();
      open();
    },
    setFabVisible(v) {
      try { localStorage.setItem('wfbFab', v ? 'show' : 'hide'); } catch (e) {}
      if (v) { try { sessionStorage.removeItem('wfbHidden'); } catch (e) {} boot(); }   // boot() still refuses on the parents app
      else hideBtn();
    },
    isFabHidden() {
      try {
        if (sessionStorage.getItem('wfbHidden') === '1') return true;
        const pref = localStorage.getItem('wfbFab');
        return pref === 'hide' || (pref == null && DEFAULT_FAB_HIDDEN);
      } catch (e) { return false; }
    },
  };

  // Auto-boot on shell-v2 portals (they set Wren.getToken); parents portal calls
  // WrenFeedback.init({token, portal}) explicitly after login instead.
  function resume() { try { if (sessionStorage.getItem('wfbDraft') && !_isParentsApp()) setTimeout(() => { if (!panel) window.WrenFeedback.open(); }, 700); } catch (e) {} }
  resume();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { if (window.Wren) boot(); });
  } else if (window.Wren) {
    boot();
  }
})();
