/* wren-assistant-chat.js — b618 (2026-11-25). The Wren Assistant chat.
 *
 * ONE chat, three homes: Roost /assistant.html, the same page installed as a phone/tablet
 * app, and the Chrome side panel. extensions/wren-assistant/build.js copies THIS file into
 * the extension, so there is one source — edit it here, never the copy.
 *
 * new WrenAssistantChat(rootElement, {
 *   base:      'https://roost…'  ('' on Roost itself),
 *   getToken:  async () => 'jwt',
 *   onSignedOut: () => {},                      // 401 → the host decides (redirect / "sign in to Roost")
 *   host:      null | {                         // only the extension provides this
 *     getPage():  Promise<page|null>            // {url,title,text,elements,has_password}
 *     runTool(call, ui): Promise<{result, confirmed, needed_confirm, outcome, url}>
 *     extractTables(): Promise<[{headers,rows}]>
 *   }
 * })
 * No inline handlers (Roost's CSP forbids them). Colours are var(--c-*) tokens only.
 */
(function (global) {
  'use strict';

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const QUICK = [
    { skill: 'summarise', label: 'Summarise', page: true },
    { skill: 'article', label: 'Article for parents', page: true },
    { skill: 'checklist', label: 'Checklist', page: true },
    { skill: 'funding', label: 'Check the funding portal', page: true },
    { skill: 'research', label: 'Find out…', page: false },
    { skill: 'report', label: 'Make a report', page: false },   // b657 — PDF reports written by the nursery's own AI
  ];

  // ── a small, safe markdown renderer (DOM nodes only, never innerHTML) ──────────
  function inline(parent, text) {
    const re = /(\*\*([^*]+)\*\*)|(`([^`]+)`)|(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))|(\[S(\d+)\])|(https?:\/\/[^\s<>)\]]+)/g;
    let last = 0; let m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[1]) parent.appendChild(el('strong', null, m[2]));
      else if (m[3]) parent.appendChild(el('code', null, m[4]));
      else if (m[5] || m[10]) {
        const a = el('a', null, m[6] || m[10]); a.href = m[7] || m[10]; a.target = '_blank'; a.rel = 'noopener noreferrer'; parent.appendChild(a);
      } else if (m[8]) parent.appendChild(el('sup', 'wa-cite', m[9]));
      last = re.lastIndex;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }
  function renderMarkdown(target, src) {
    target.textContent = '';
    let list = null; let para = null;
    const flush = () => { list = null; para = null; };
    for (const raw of String(src || '').split('\n')) {
      const line = raw.replace(/\s+$/, '');
      if (!line.trim()) { flush(); continue; }
      let m;
      if ((m = /^(#{1,4})\s+(.*)$/.exec(line))) { flush(); const h = el('h4'); inline(h, m[2]); target.appendChild(h); continue; }
      if ((m = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line))) {
        const ordered = /^\s*\d/.test(line);
        if (!list || list.dataset.o !== String(ordered)) { list = el(ordered ? 'ol' : 'ul'); list.dataset.o = String(ordered); target.appendChild(list); }
        const li = el('li'); const box = /^\[( |x)\]\s+(.*)$/i.exec(m[1]);
        if (box) { li.className = 'wa-check'; inline(li, (box[1] === ' ' ? '☐ ' : '☑ ') + box[2]); } else inline(li, m[1]);
        list.appendChild(li); para = null; continue;
      }
      list = null;
      if (!para) { para = el('p'); target.appendChild(para); } else para.appendChild(el('br'));
      inline(para, line);
    }
  }

  function WrenAssistantChat(root, opts) {
    this.root = root; this.o = opts || {}; this.base = (this.o.base || '').replace(/\/+$/, '');
    this.host = this.o.host || null;
    this.chatId = null; this.runId = null; this.busy = false; this.stopped = false; this.usePage = !!this.host;
    this.status = null; this.abort = null; this.buildTimers = {};
    this.build();
    this.boot();
  }
  const P = WrenAssistantChat.prototype;

  // ── network ────────────────────────────────────────────────────────────
  P.api = async function (path, init) {
    const token = await this.o.getToken();
    const res = await fetch(this.base + '/api/assistant-browser' + path, Object.assign({}, init, {
      headers: Object.assign({ 'Authorization': 'Bearer ' + (token || ''), 'Content-Type': 'application/json' }, (init && init.headers) || {}),
    }));
    if (res.status === 401) { if (this.o.onSignedOut) this.o.onSignedOut(); throw new Error('You are signed out of Roost.'); }
    return res;
  };
  P.json = async function (path, init) {
    const res = await this.api(path, init);
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || 'That did not work.');
    return j;
  };

  // ── build the screen ────────────────────────────────────────────────────
  P.build = function () {
    const r = this.root; r.classList.add('wa-root'); r.textContent = '';
    const head = el('header', 'wa-head');
    this.btnChats = el('button', 'wa-icon', '☰'); this.btnChats.type = 'button'; this.btnChats.setAttribute('aria-label', 'Past chats');
    const title = el('div', 'wa-title'); title.appendChild(el('strong', null, 'Wren Assistant')); this.sub = el('span', 'wa-sub', 'Starting…'); title.appendChild(this.sub);
    this.btnNew = el('button', 'wa-btn wa-ghost', 'New chat'); this.btnNew.type = 'button';
    head.append(this.btnChats, title, this.btnNew);

    this.drawer = el('aside', 'wa-drawer'); this.drawer.hidden = true;
    const dh = el('div', 'wa-drawer-head'); dh.appendChild(el('strong', null, 'Past chats'));
    this.btnCloseDrawer = el('button', 'wa-icon', '✕'); this.btnCloseDrawer.type = 'button'; this.btnCloseDrawer.setAttribute('aria-label', 'Close'); dh.appendChild(this.btnCloseDrawer);
    this.search = el('input', 'wa-search'); this.search.type = 'search'; this.search.placeholder = 'Search your chats'; this.search.setAttribute('aria-label', 'Search your chats');
    this.chatList = el('div', 'wa-chatlist');
    this.drawer.append(dh, this.search, this.chatList);

    this.log = el('main', 'wa-log'); this.log.setAttribute('aria-live', 'polite');
    this.banner = el('div', 'wa-banner'); this.banner.hidden = true;

    const foot = el('footer', 'wa-foot');
    this.chips = el('div', 'wa-chips');
    if (this.host) {
      this.pageChip = el('button', 'wa-chip wa-chip-toggle', '📄 Use this page'); this.pageChip.type = 'button'; this.pageChip.setAttribute('aria-pressed', 'true');
      this.chips.appendChild(this.pageChip);
    }
    // b677 — "Do it for me": the assistant drives the page itself (the tab in the side panel, the work pane on Roost).
    if (this.o.agentHost && global.WrenAgent) {
      this.doMode = false;
      this.doChip = el('button', 'wa-chip wa-chip-toggle wa-chip-do', '🖱 Do it for me'); this.doChip.type = 'button'; this.doChip.setAttribute('aria-pressed', 'false');
      this.doChip.title = 'When this is on, I work through the task on the page myself. I stop and ask before anything is saved, and I never press Send, Pay or Delete.';
      this.chips.appendChild(this.doChip);
    }
    for (const q of QUICK) {
      if (q.page && !this.host) continue;
      const b = el('button', 'wa-chip', q.label); b.type = 'button'; b.dataset.skill = q.skill; this.chips.appendChild(b);
      if (q.skill === 'report') { b.hidden = true; this.reportChip = b; }   // shown once /status says this person may make reports
    }
    const row = el('div', 'wa-compose');
    this.input = el('textarea', 'wa-input'); this.input.rows = 1; this.input.placeholder = 'Ask, or tell me what to do'; this.input.setAttribute('aria-label', 'Message');
    this.btnSend = el('button', 'wa-btn wa-primary', 'Send'); this.btnSend.type = 'button';
    this.btnStop = el('button', 'wa-btn wa-stop', '■ Stop'); this.btnStop.type = 'button'; this.btnStop.hidden = true;
    row.append(this.input, this.btnSend, this.btnStop);
    this.note = el('p', 'wa-note', 'Runs on the nursery\'s own AI. Nothing here goes to a cloud model.');
    foot.append(this.chips, row, this.note);
    r.append(head, this.drawer, this.banner, this.log, foot);

    this.btnSend.addEventListener('click', () => this.send());
    this.btnStop.addEventListener('click', () => this.stop());
    this.btnNew.addEventListener('click', () => this.newChat());
    this.btnChats.addEventListener('click', () => this.openDrawer());
    this.btnCloseDrawer.addEventListener('click', () => { this.drawer.hidden = true; });
    this.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.send(); } });
    this.input.addEventListener('input', () => { this.input.style.height = 'auto'; this.input.style.height = Math.min(160, this.input.scrollHeight) + 'px'; });
    let t; this.search.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => this.loadChats(), 250); });
    this.chips.addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b === this.doChip) { this.doMode = !this.doMode; b.setAttribute('aria-pressed', String(this.doMode)); this.input.placeholder = this.doMode ? 'Tell me what to do on Wren' : 'Ask, or tell me what to do'; this.input.focus(); return; }
      if (b === this.pageChip) { this.usePage = !this.usePage; b.setAttribute('aria-pressed', String(this.usePage)); b.textContent = this.usePage ? '📄 Use this page' : '📄 Page off'; return; }
      this.quick(b.dataset.skill);
    });
    this.empty();
  };

  P.empty = function () {
    this.log.textContent = '';
    const e = el('div', 'wa-empty');
    e.appendChild(el('h2', null, 'What do you need?'));
    e.appendChild(el('p', null, this.host
      ? 'I can read the tab you are on, search the web, look things up in the nursery\'s knowledge, and draft notices and fixes for you to confirm.'
      : 'I can search the web, look things up in the nursery\'s knowledge and your history, and draft notices and fixes for you to confirm.'));
    if (this.doChip) e.appendChild(el('p', null, 'Press "Do it for me" and tell me a task on Wren: I work through the page step by step where you can watch. I ask before anything is saved, and anything that sends, pays, deletes or signs is left for you to press.'));
    this.log.appendChild(e);
  };

  P.boot = async function () {
    try {
      this.status = await this.json('/status');
      if (this.reportChip) this.reportChip.hidden = !this.status.reports;
      // b677 — "Do it for me" shows only where the server has the step API and it is switched on (an older Wren has neither)
      if (this.doChip) this.json('/agent/status').then((j) => { this.agentStatus = j; if (!j.enabled) { this.doChip.hidden = true; this.doMode = false; } }).catch(() => { this.doChip.hidden = true; this.doMode = false; });
      this.sub.textContent = this.status.model_ok ? 'On the nursery\'s own AI' + (this.status.history ? ' · with your history' : '') : 'The local AI is not answering';
      // A reload (or the phone bringing the app back) reopens the chat you were in.
      let last = null; try { last = Number(sessionStorage.getItem('waChat')) || null; } catch (_) { last = null; }
      if (last && !this.chatId) this.openChat(last).catch(() => {});
      if (!this.status.model_ok) this.showBanner('The nursery\'s own AI is not answering just now. Nothing is sent anywhere else — try again in a minute.', 'warn');
    } catch (e) { this.sub.textContent = e.message; }
  };
  P.showBanner = function (text, kind) { this.banner.textContent = text; this.banner.className = 'wa-banner ' + (kind || ''); this.banner.hidden = !text; };

  // ── past chats ──────────────────────────────────────────────────────────
  P.openDrawer = function () { this.drawer.hidden = false; this.loadChats(); this.search.focus(); };
  P.loadChats = async function () {
    try {
      const j = await this.json('/chats' + (this.search.value.trim() ? '?q=' + encodeURIComponent(this.search.value.trim()) : ''));
      this.chatList.textContent = '';
      if (!j.chats.length) { this.chatList.appendChild(el('p', 'wa-muted', this.search.value.trim() ? 'No chats match that.' : 'No chats yet. Ask something and it is saved here.')); return; }
      for (const c of j.chats) {
        const rowEl = el('div', 'wa-chatrow' + (c.id === this.chatId ? ' is-current' : ''));
        const open = el('button', 'wa-chatopen'); open.type = 'button';
        open.appendChild(el('span', 'wa-chattitle', (c.pinned ? '📌 ' : '') + (c.title || 'Chat')));
        open.appendChild(el('span', 'wa-muted', new Date(c.updated_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ' · ' + c.messages + (c.messages === 1 ? ' message' : ' messages')));
        open.addEventListener('click', () => { this.drawer.hidden = true; this.openChat(c.id); });
        const pin = el('button', 'wa-icon', c.pinned ? '★' : '☆'); pin.type = 'button'; pin.setAttribute('aria-label', c.pinned ? 'Unpin' : 'Pin');
        pin.addEventListener('click', async () => { try { await this.json('/chats/' + c.id, { method: 'PATCH', body: JSON.stringify({ pinned: !c.pinned }) }); this.loadChats(); } catch (e) { this.showBanner(e.message, 'warn'); } });
        const del = el('button', 'wa-icon', '🗑'); del.type = 'button'; del.setAttribute('aria-label', 'Delete chat');
        del.addEventListener('click', async () => {
          if (del.dataset.sure !== '1') { del.dataset.sure = '1'; del.textContent = 'Delete?'; del.classList.add('wa-sure'); setTimeout(() => { del.dataset.sure = ''; del.textContent = '🗑'; del.classList.remove('wa-sure'); }, 4000); return; }
          try { await this.json('/chats/' + c.id, { method: 'DELETE' }); if (c.id === this.chatId) this.newChat(); this.loadChats(); } catch (e) { this.showBanner(e.message, 'warn'); }
        });
        rowEl.append(open, pin, del); this.chatList.appendChild(rowEl);
      }
    } catch (e) { this.chatList.textContent = ''; this.chatList.appendChild(el('p', 'wa-muted', e.message)); }
  };
  P.keep = function () { try { if (this.chatId) sessionStorage.setItem('waChat', String(this.chatId)); else sessionStorage.removeItem('waChat'); } catch (_) { /* private mode */ } };
  P.newChat = function () { if (this.busy) return; this.chatId = null; this.keep(); this.empty(); this.input.focus(); };
  P.openChat = async function (id) {
    if (this.busy) return;
    try {
      const j = await this.json('/chats/' + id);
      this.chatId = j.chat.id; this.keep(); this.log.textContent = '';
      const byId = {}; j.actions.forEach((a) => { byId[a.id] = a; });
      for (const m of j.messages) {
        if (m.role === 'note') { this.log.appendChild(el('div', 'wa-remembered', '✓ Remembered')); continue; }
        const b = this.bubble(m.role === 'user' ? 'user' : 'assistant', m.content, m.id);
        if (m.role === 'assistant') {
          if (m.meta && m.meta.steps && m.meta.steps.length) this.stepsBox(b, m.meta.steps.map((s) => ({ label: s.label, state: s.ok ? 'done' : 'failed' })));
          (m.meta && m.meta.actions || []).forEach((aid) => { if (byId[aid]) { this.actionCard(byId[aid], b); delete byId[aid]; } });
          this.sourceChips(b, m.sources);
          if (m.meta && m.meta.report) this.reportButton(b, m.meta.report);
        }
      }
      Object.values(byId).forEach((a) => this.actionCard(a));
      this.scroll();
    } catch (e) { if (/not found/.test(e.message)) { this.chatId = null; this.keep(); } else this.showBanner(e.message, 'warn'); }
  };

  // ── messages ─────────────────────────────────────────────────────────────
  P.bubble = function (who, text, id) {
    const empty = this.log.querySelector('.wa-empty'); if (empty) empty.remove();
    const wrap = el('article', 'wa-msg wa-' + who); if (id) wrap.dataset.id = id;
    const body = el('div', 'wa-body');
    if (who === 'user') body.textContent = text; else renderMarkdown(body, text);
    wrap.appendChild(body); wrap._body = body; wrap._text = text || '';
    if (who === 'assistant') this.tools(wrap);
    this.log.appendChild(wrap); this.scroll();
    return wrap;
  };
  P.tools = function (wrap) {
    const bar = el('div', 'wa-tools'); wrap._tools = bar;
    const copy = el('button', 'wa-link', 'Copy'); copy.type = 'button';
    copy.addEventListener('click', async () => { try { await navigator.clipboard.writeText(wrap._text); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500); } catch (_) { copy.textContent = 'Could not copy'; } });
    bar.appendChild(copy);
    if (this.status && this.status.me && Number(this.status.me.id) === 1) {
      const rem = el('button', 'wa-link', 'Remember this'); rem.type = 'button';
      rem.addEventListener('click', async () => {
        if (!wrap.dataset.id) return; rem.disabled = true; rem.textContent = 'Remembering…';
        try { const j = await this.json('/remember', { method: 'POST', body: JSON.stringify({ message_id: Number(wrap.dataset.id) }) }); rem.textContent = '✓ ' + (j.in_history ? 'Remembered' : 'Saved in Wren'); rem.title = j.message; }
        catch (e) { rem.disabled = false; rem.textContent = 'Remember this'; this.showBanner(e.message, 'warn'); }
      });
      bar.appendChild(rem);
    }
    wrap.appendChild(bar);
  };
  P.sourceChips = function (wrap, sources) {
    if (!sources || !sources.length) return;
    const old = wrap.querySelector('.wa-sources'); if (old) old.remove();
    const box = el('div', 'wa-sources'); box.appendChild(el('span', 'wa-muted', 'Sources'));
    for (const s of sources) {
      const icon = s.kind === 'page' ? '📄' : s.kind === 'web' ? '🌐' : s.kind === 'history' ? '🕘' : '📚';
      const label = icon + ' ' + (s.n ? s.n + ' · ' : '') + s.label + (s.date ? ' · ' + s.date : '');
      let chip;
      if (s.url && /^https?:\/\//.test(s.url)) { chip = el('a', 'wa-source', label); chip.href = s.url; chip.target = '_blank'; chip.rel = 'noopener noreferrer'; }
      else chip = el('span', 'wa-source', label);
      box.appendChild(chip);
    }
    wrap.insertBefore(box, wrap._tools || null);
  };
  P.stepsBox = function (wrap, steps) {
    let box = wrap.querySelector('.wa-steps');
    if (!box) { box = el('details', 'wa-steps'); box.appendChild(el('summary', null, 'Steps')); wrap.insertBefore(box, wrap._body); }
    for (const s of steps) this.stepLine(box, s);
    return box;
  };
  P.stepLine = function (box, s) {
    let line = s.n != null ? box.querySelector('[data-n="' + s.n + '"]') : null;
    if (!line) { line = el('div', 'wa-step'); if (s.n != null) line.dataset.n = s.n; box.appendChild(line); }
    line.className = 'wa-step is-' + (s.state || 'done');
    line.textContent = (s.state === 'running' ? '… ' : s.state === 'failed' ? '✕ ' : s.state === 'waiting' ? '⏸ ' : '✓ ') + s.label + (s.note ? ' — ' + s.note : '');
    box.querySelector('summary').textContent = 'Steps (' + box.querySelectorAll('.wa-step').length + ')';
    if (s.state === 'running' || s.state === 'waiting') box.open = true;
  };
  P.scroll = function () { this.log.scrollTop = this.log.scrollHeight; };

  // ── cards ───────────────────────────────────────────────────────────────
  /** A draft the model made. Nothing happens until Confirm. */
  P.actionCard = function (a, after) {
    const p = a.preview || {};
    const card = el('section', 'wa-card' + (p.danger ? ' wa-danger' : '')); card.dataset.action = a.id;
    card.appendChild(el('div', 'wa-card-kicker', p.heading || 'Draft'));
    if (p.title) card.appendChild(el('h3', null, p.title));
    const facts = el('dl', 'wa-facts');
    const fact = (k, v) => { if (v == null || v === '') return; facts.appendChild(el('dt', null, k)); facts.appendChild(el('dd', null, String(v))); };
    fact('Goes to', p.who ? p.who + ' (' + p.recipient_count + (p.recipient_count === 1 ? ' person)' : ' people)') : null);
    if (p.pinned != null) fact('Pinned', p.pinned ? 'Yes' : 'No');
    fact('File', p.file); fact('Runner', p.runner);
    (p.facts || []).forEach((f) => fact(f[0], f[1]));   // b657: a card can bring its own rows (which report, period, who can read it)
    (p.rows || []).forEach((r) => fact(r.ticket, r.from + ' → ' + r.to));
    if (p.source) fact('Source', (p.source.title || '') + ' — ' + p.source.url);
    if (facts.children.length) card.appendChild(facts);
    if (p.text) { const t = el('div', 'wa-card-text'); renderMarkdown(t, p.text); card.appendChild(t); }
    if (p.effect) card.appendChild(el('p', 'wa-card-effect', p.effect));
    const foot = el('div', 'wa-card-foot'); card.appendChild(foot);
    const state = (label, cls) => { foot.textContent = ''; foot.appendChild(el('span', 'wa-state ' + (cls || ''), label)); };
    const render = (act) => {
      if (act.status === 'drafted') {
        foot.textContent = '';
        if (!p.confirm_label) { state('Draft only — not sent', 'is-muted'); return; }
        if (this.status && !this.status.can_act) { state('You cannot confirm actions', 'is-muted'); return; }
        const yes = el('button', 'wa-btn ' + (p.danger ? 'wa-stop' : 'wa-primary'), p.confirm_label || 'Confirm'); yes.type = 'button';
        const no = el('button', 'wa-btn wa-ghost', 'Cancel'); no.type = 'button';
        yes.addEventListener('click', async () => {
          yes.disabled = no.disabled = true; yes.textContent = 'Working…';
          try { const j = await this.json('/actions/' + a.id + '/confirm', { method: 'POST', body: '{}' }); render(j.action); }
          catch (e) { state('Did not work: ' + e.message, 'is-bad'); }
        });
        no.addEventListener('click', async () => {
          yes.disabled = no.disabled = true;
          try { const j = await this.json('/actions/' + a.id + '/cancel', { method: 'POST', body: '{}' }); render(j.action); } catch (e) { state(e.message, 'is-bad'); }
        });
        foot.append(yes, no);
      } else if (a.kind === 'report' && act.status === 'running') {
        state('⏳ Working on it… You can close this chat. The PDF will be here when you come back.', 'is-ok'); this.watchBuild(a.id, 20000);
      } else if (a.kind === 'report' && act.status === 'done') {
        state('✓ Finished — the PDF is in the message below', 'is-ok');
      } else if (act.status === 'done') {
        const r = act.result || {};
        state('✓ Done' + (r.recipient_count != null ? ' — posted to ' + r.recipient_count + (r.recipient_count === 1 ? ' person' : ' people') : r.newsletter_id ? ' — saved as newsletter draft ' + r.newsletter_id : ''), 'is-ok');
      } else if (act.status === 'running') { state('⏳ Started — I will post the result here when it finishes', 'is-ok'); this.watchBuild(a.id); }
      else if (act.status === 'cancelled') state('Cancelled — nothing happened', 'is-muted');
      else if (act.status === 'failed') state('✕ Did not work' + (act.result && act.result.error ? ': ' + act.result.error : ''), 'is-bad');
      else state(act.status, 'is-muted');
    };
    render(a);
    if (after && after.parentNode === this.log) this.log.insertBefore(card, after.nextSibling); else this.log.appendChild(card);
    this.scroll();
    return card;
  };
  P.watchBuild = function (id, every) {
    if (this.buildTimers[id]) return;
    const tick = async () => {
      try {
        const j = await this.json('/actions/' + id + '/status');
        if (j.status === 'running' && j.progress) {
          const st = this.log.querySelector('[data-action="' + id + '"] .wa-card-foot .wa-state');
          if (st) st.textContent = '⏳ Working on it… ' + j.progress + '. You can close this chat.';
        }
        if (j.status !== 'running') {
          clearInterval(this.buildTimers[id]); delete this.buildTimers[id];
          const card = this.log.querySelector('[data-action="' + id + '"] .wa-card-foot');
          if (card) { card.textContent = ''; card.appendChild(el('span', 'wa-state ' + (j.status === 'done' ? 'is-ok' : 'is-bad'), j.status === 'done' ? '✓ Finished' : '✕ Did not finish')); }
          if (j.posted && !this.log.querySelector('.wa-msg[data-id="' + j.posted.id + '"]')) {
            const b = this.bubble('assistant', j.posted.content, j.posted.id);
            if (j.posted.meta && j.posted.meta.report) this.reportButton(b, j.posted.meta.report);
          }
        }
      } catch (_) { /* try again next tick */ }
    };
    this.buildTimers[id] = setInterval(tick, every || 60000); tick();
  };

  // ── b657: PDF reports ───────────────────────────────────────────────────────
  /** Fetch the PDF with the Roost sign-in and hand it to the browser. Never a bare link: a link carries no sign-in. */
  P.downloadReport = async function (id, btn) {
    const label = btn.textContent; btn.disabled = true; btn.textContent = 'Getting the PDF…';
    try {
      const res = await this.api('/reports/' + id + '/file');
      if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || 'Could not open that report.'); }
      const name = (/filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '') || [])[1] || 'report-' + id + '.pdf';
      const url = URL.createObjectURL(await res.blob()); const a = el('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) { this.showBanner(e.message, 'warn'); }
    btn.disabled = false; btn.textContent = label;
  };
  /** The Download PDF button under a "your report is ready" message. */
  P.reportButton = function (wrap, report) {
    if (!report || report.status !== 'done' || wrap.querySelector('.wa-report')) return;
    const row = el('div', 'wa-report');
    const dl = el('button', 'wa-btn wa-primary', 'Download PDF'); dl.type = 'button'; dl.dataset.report = report.job_id;
    dl.addEventListener('click', () => this.downloadReport(report.job_id, dl));
    row.append(dl, el('span', 'wa-tag' + (report.owner_only ? ' is-owner' : ''), report.owner_only ? 'Owner only · names people' : 'Shareable · no names'));
    wrap.insertBefore(row, wrap._tools || null);
  };
  /** The "Make a report" chip: pick a kind (no model involved), or get one made earlier. */
  P.reportPicker = async function () {
    this.showBanner('');
    const old = this.log.querySelector('.wa-picker'); if (old) old.remove();
    const empty = this.log.querySelector('.wa-empty'); if (empty) empty.remove();
    const card = el('section', 'wa-card wa-picker');
    card.appendChild(el('div', 'wa-card-kicker', 'Make a report'));
    card.appendChild(el('p', 'wa-card-effect', 'Written by the nursery\'s own AI, on the nursery\'s server. Pick one: you get a card to check first, and nothing starts until you confirm.'));
    this.log.appendChild(card); this.scroll();
    let j;
    try { j = await this.json('/reports'); } catch (e) { card.appendChild(el('p', 'wa-state is-bad', e.message)); return; }
    if (!j.kinds.length) { card.appendChild(el('p', 'wa-state is-muted', 'You are not on the list of people who can make reports.')); return; }
    const kinds = el('div', 'wa-kinds');
    for (const k of j.kinds) {
      const b = el('button', 'wa-kind'); b.type = 'button'; b.dataset.kind = k.kind;
      const top = el('span', 'wa-kind-top'); top.appendChild(el('strong', null, k.title));
      top.appendChild(el('span', 'wa-tag' + (k.owner_only ? ' is-owner' : ''), k.owner_only ? 'Owner only' : 'Shareable'));
      b.append(top, el('span', 'wa-muted', k.about + ' Takes about ' + k.takes + '.'));
      b.addEventListener('click', () => this.draftReport(k, card));
      kinds.appendChild(b);
    }
    card.appendChild(kinds);
    if (j.reports.length) {
      card.appendChild(el('div', 'wa-card-kicker wa-kicker-gap', 'Reports made (kept ' + j.keep_days + ' days)'));
      const list = el('div', 'wa-reports');
      for (const r of j.reports) {
        const row = el('div', 'wa-reportrow');
        const when = new Date(r.finished_at || r.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
        const what = el('span', 'wa-reportwhat'); what.appendChild(el('span', null, r.title)); what.appendChild(el('span', 'wa-muted', when + (r.owner_only ? ' · owner only' : ' · no names')));
        row.appendChild(what);
        if (r.has_file) { const dl = el('button', 'wa-btn wa-ghost', 'Download PDF'); dl.type = 'button'; dl.dataset.report = r.id; dl.addEventListener('click', () => this.downloadReport(r.id, dl)); row.appendChild(dl); }
        else row.appendChild(el('span', 'wa-state ' + (r.status === 'failed' ? 'is-bad' : 'is-muted'),
          r.status === 'queued' ? (r.progress || 'In the queue') : r.status === 'running' ? (r.progress || 'Being written') : r.status === 'failed' ? 'Did not finish' : 'Deleted after ' + j.keep_days + ' days'));
        list.appendChild(row);
      }
      card.appendChild(list);
    }
    this.scroll();
  };
  P.draftReport = async function (k, picker) {
    if (this.busy) return;
    let question = '';
    if (k.needs_question) {
      question = this.input.value.trim();
      if (question.length < 12) { this.input.placeholder = 'Type what the report should answer, then press Custom report again'; this.input.focus(); return; }
    }
    this.setBusy(true);
    try {
      const j = await this.json('/reports/draft', { method: 'POST', body: JSON.stringify({ kind: k.kind, question, chat_id: this.chatId, page_tools: !!this.host }) });
      if (picker) picker.remove();
      if (k.needs_question) { this.input.value = ''; this.input.style.height = 'auto'; }
      this.chatId = j.chat_id; this.keep();
      this.bubble('user', j.said + (question ? '\n' + question : ''), j.user_message_id);
      const b = this.bubble('assistant', j.message.content, j.message.id);
      this.actionCard(j.action, b);
    } catch (e) { this.showBanner(e.message, 'warn'); }
    this.setBusy(false);
  };

  /** The extension asks before a risky page step. Resolves true only on Confirm. */
  P.confirmStep = function (card, into) {
    return new Promise((resolve) => {
      const c = el('section', 'wa-card wa-danger');
      c.appendChild(el('div', 'wa-card-kicker', card.kicker || 'Confirm this step'));
      c.appendChild(el('h3', null, card.title));
      const facts = el('dl', 'wa-facts');
      (card.facts || []).forEach(([k, v]) => { if (v == null || v === '') return; facts.appendChild(el('dt', null, k)); facts.appendChild(el('dd', null, String(v))); });
      c.appendChild(facts);
      if (card.effect) c.appendChild(el('p', 'wa-card-effect', card.effect));
      const foot = el('div', 'wa-card-foot');
      const done = (ok, label) => { foot.textContent = ''; foot.appendChild(el('span', 'wa-state ' + (ok ? 'is-ok' : 'is-muted'), label)); this._pendingConfirm = null; resolve(ok); };
      if (card.confirmLabel) {
        const yes = el('button', 'wa-btn wa-stop', card.confirmLabel); yes.type = 'button'; yes.dataset.role = 'confirm-step';
        yes.addEventListener('click', () => done(true, '✓ Confirmed by you'));
        foot.appendChild(yes);
      }
      const no = el('button', 'wa-btn wa-ghost', card.cancelLabel || 'Don\'t do it'); no.type = 'button'; no.dataset.role = 'cancel-step';
      no.addEventListener('click', () => done(false, card.confirmLabel ? 'Not done' : 'OK'));
      foot.appendChild(no); c.appendChild(foot);
      this._pendingConfirm = () => done(false, 'Stopped');
      if (into && into._body) into.insertBefore(c, into._body); else this.log.appendChild(c);   // b677: an agent's card sits with its steps, above the answer
      this.scroll();
    });
  };

  // ── sending ─────────────────────────────────────────────────────────────
  P.setBusy = function (on) {
    this.busy = on; this.btnSend.hidden = on; this.btnStop.hidden = !on; this.input.disabled = on;
    this.chips.querySelectorAll('button').forEach((b) => { if (b !== this.pageChip && b !== this.doChip) b.disabled = on; });
    if (!on) this.input.focus();
  };
  P.quick = function (skill) {
    if (this.busy) return;
    if (skill === 'funding') return this.fundingCheck();
    if (skill === 'report') return this.reportPicker();
    if (skill === 'research') {
      const q = this.input.value.trim();
      if (!q) { this.input.placeholder = 'Find out… type your question, then press Find out again'; this.input.focus(); return; }
      return this.send(skill);
    }
    this.send(skill, true);
  };
  P.stop = function () {
    this.stopped = true;
    if (this._pendingConfirm) this._pendingConfirm();
    if (this.agent) this.agent.stop();
    if (this.abort) { try { this.abort.abort(); } catch (_) { /* gone */ } }
    if (this.runId) this.json('/stop', { method: 'POST', body: JSON.stringify({ run_id: this.runId }) }).catch(() => {});
  };

  P.send = async function (skill, forcePage) {
    if (this.busy) return;
    const text = this.input.value.trim();
    if (!text && !skill) return;
    // b677 — a task for the agent: the chip is on, or the manager said "do it for me" (then it is the last thing they asked).
    if (!skill && this.doChip && !this.doChip.hidden && global.WrenAgent) {
      const A = global.WrenAgent;
      if (A.isDoIt(text)) {
        const asked = Array.from(this.log.querySelectorAll('.wa-msg.wa-user .wa-body')).map((n) => n.textContent.trim()).filter((t) => t && !A.isDoIt(t));
        if (!asked.length) { this.showBanner('Tell me what to do first, then say "do it for me".', 'warn'); return; }
        return this.doIt(asked[asked.length - 1], text);
      }
      if (/^\s*(please\s+)?do (it|this|that)?\s*for me\b/i.test(text) && A.stripDoIt(text)) return this.doIt(A.stripDoIt(text), text);
      if (this.doMode) return this.doIt(text, text);
    }
    this.showBanner('');
    let page = null;
    if (this.host && (this.usePage || forcePage)) {
      try { page = await this.host.getPage(); } catch (e) { page = null; if (forcePage) { this.showBanner('I cannot read this tab: ' + e.message, 'warn'); return; } }
    }
    if (forcePage && !page) { this.showBanner('There is no page to read. Open the page first.', 'warn'); return; }
    const labels = { summarise: 'Summarise this page', checklist: 'Make a checklist from this page', article: 'Turn this page into an article for parents' };
    this.bubble('user', text || labels[skill] || '');
    this.input.value = ''; this.input.style.height = 'auto';
    this.setBusy(true); this.stopped = false;
    const wrap = this.bubble('assistant', ''); wrap.classList.add('is-thinking'); wrap._body.textContent = 'Thinking…';
    try {
      await this.stream('/chat', { chat_id: this.chatId, message: text, skill: skill || null, page, page_tools: !!this.host }, wrap);
    } catch (e) {
      if (!this.stopped) { wrap._body.textContent = e.message || 'That did not work.'; wrap.classList.add('is-error'); }
      else if (!wrap._text) wrap._body.textContent = 'Stopped.';
    }
    wrap.classList.remove('is-thinking');
    this.runId = null; this.setBusy(false);
  };

  /** Read one NDJSON response; on a page-tool request, run it in the host and continue. */
  P.stream = async function (path, body, wrap) {
    for (;;) {
      this.abort = new AbortController();
      const res = await this.api(path, { method: 'POST', body: JSON.stringify(body), signal: this.abort.signal });
      if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || 'That did not work.'); }
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = ''; let request = null;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          let ev; try { ev = JSON.parse(line); } catch (_) { continue; }
          const r = this.onEvent(ev, wrap); if (r) request = r;
        }
      }
      if (!request) return;
      // a page tool: the extension runs it, with its own hard stops
      const call = request.call;
      const box = this.stepsBox(wrap, []);
      this.stepLine(box, { n: call.n, label: call.label, state: 'running' });
      let out;
      if (this.stopped) out = { result: { error: 'The manager pressed Stop.' }, outcome: 'stopped' };
      else {
        try { out = await this.host.runTool(call, { confirm: (card) => { this.stepLine(box, { n: call.n, label: call.label, state: 'waiting' }); return this.confirmStep(card); } }); }
        catch (e) { out = { result: { error: e.message || 'The page step failed.' }, outcome: 'failed' }; }
      }
      this.stepLine(box, { n: call.n, label: call.label, state: out.result && out.result.error ? 'failed' : 'done', note: out.result && out.result.error ? out.result.error : (out.confirmed ? 'confirmed by you' : undefined) });
      path = '/chat/continue';
      body = { run_id: request.run_id, call_id: call.id, result: out.result, confirmed: !!out.confirmed, needed_confirm: !!out.needed_confirm, outcome: out.outcome || null, url: out.url || null, stop: this.stopped || !!out.halt };
    }
  };

  P.onEvent = function (ev, wrap) {
    switch (ev.t) {
      case 'start': this.chatId = ev.chat_id; this.keep(); break;
      case 'run': this.runId = ev.run_id; break;
      case 'delta':
        if (wrap.classList.contains('is-thinking')) { wrap.classList.remove('is-thinking'); wrap._text = ''; }
        wrap._text += ev.text; renderMarkdown(wrap._body, wrap._text); this.scroll(); break;
      case 'step': this.stepLine(this.stepsBox(wrap, []), ev); if (wrap.classList.contains('is-thinking')) wrap._body.textContent = 'Working…'; break;
      case 'action': this.actionCard(ev.action, wrap); break;
      case 'tool_request': return ev;
      case 'done':
        wrap.dataset.id = ev.message_id; wrap.classList.remove('is-thinking');
        if (!wrap._text.trim()) { wrap._text = ev.stopped ? 'Stopped.' : 'Done.'; wrap._body.textContent = wrap._text; }
        this.sourceChips(wrap, ev.sources); break;
      case 'stopped': if (!wrap._text.trim()) wrap._body.textContent = 'Stopped.'; break;
      case 'error': wrap.classList.remove('is-thinking'); wrap.classList.add('is-error'); wrap._body.textContent = ev.message; break;
      default: break;
    }
    return null;
  };

  // ── b677: "do it for me" — the agent loop (public/js/wren-agent.js) with this chat as its screen ──
  P.handOverCard = function (card, into) {
    const c = el('section', 'wa-card wa-danger wa-handover');
    c.appendChild(el('div', 'wa-card-kicker', card.kicker || 'Yours to press'));
    c.appendChild(el('h3', null, card.title));
    const facts = el('dl', 'wa-facts');
    if (card.page) { facts.appendChild(el('dt', null, 'On page')); facts.appendChild(el('dd', null, String(card.page))); }
    c.appendChild(facts);
    if (card.why) c.appendChild(el('p', 'wa-card-effect', card.why));
    if (card.note) c.appendChild(el('p', 'wa-card-effect', card.note));
    if (into && into._body) into.insertBefore(c, into._body); else this.log.appendChild(c);
    this.scroll();
  };
  P.doIt = async function (task, shown) {
    if (this.busy) return;
    this.showBanner('');
    this.bubble('user', shown || task);
    this.input.value = ''; this.input.style.height = 'auto';
    this.setBusy(true); this.stopped = false;
    const wrap = this.bubble('assistant', ''); wrap.classList.add('is-thinking'); wrap._body.textContent = 'Looking at the page…';
    const box = this.stepsBox(wrap, []); box.open = true;
    const host = this.o.agentHost;
    try { if (host.begin) await host.begin(); } catch (e) { wrap.classList.remove('is-thinking'); wrap.classList.add('is-error'); wrap._text = e.message || 'I cannot see a page to work on.'; wrap._body.textContent = wrap._text; wrap.dataset.agent = 'error'; this.setBusy(false); return; }
    this.agent = new global.WrenAgent({
      host: host, surface: this.o.agentSurface || 'extension',
      post: (path, body) => this.json(path, { method: 'POST', body: JSON.stringify(body) }),
      ui: {
        step: (s) => { this.stepLine(box, { n: s.n, label: s.label, state: s.state, note: s.note }); if (s.state === 'running') wrap._body.textContent = (s.thought || s.label) + '…'; this.scroll(); },
        confirm: (card) => this.confirmStep(card, wrap),
        handOver: (card) => this.handOverCard(card, wrap),
      },
    });
    let res;
    try { res = await this.agent.run(task, { chat_id: this.chatId }); } catch (e) { res = { state: 'error', answer: e.message || 'That did not work.' }; }
    this.agent = null;
    wrap.classList.remove('is-thinking');
    if (res.chat_id) { this.chatId = res.chat_id; this.keep(); }
    if (res.message_id) wrap.dataset.id = res.message_id;
    if (res.state === 'error') wrap.classList.add('is-error');
    wrap._text = res.answer || (res.state === 'stopped' ? 'Stopped.' : 'Done.');
    renderMarkdown(wrap._body, wrap._text);
    wrap.dataset.agent = res.state;
    this.lastAgent = { state: res.state, times: res.times || [], ms: res.ms || null };
    this.scroll();
    this.setBusy(false);
  };

  // ── the funding check: read the table, compare on the server (no model), list what differs ──
  P.fundingCheck = async function () {
    if (!this.host) return;
    this.showBanner('');
    this.bubble('user', 'Check the funding portal against Wren');
    const wrap = this.bubble('assistant', ''); wrap._body.textContent = 'Reading the table on this page…';
    this.setBusy(true);
    try {
      const got = await this.host.extractTables();
      const tables = (got && got.tables) || [];
      const best = tables.filter((t) => t.headers.some((h) => /hour/i.test(h)) && t.headers.some((h) => /name|child|pupil/i.test(h))).sort((a, b) => b.rows.length - a.rows.length)[0];
      if (!best) throw new Error('I cannot see a funding table on this page — it needs a name column and an hours column. Open the page that lists the children and their hours, then try again.');
      const j = await this.json('/funding-compare', { method: 'POST', body: JSON.stringify({ headers: best.headers, rows: best.rows, url: got.url, chat_id: this.chatId, term_id: this.o.fundingTermId || null }) });
      wrap._body.textContent = '';
      const n = j.discrepancies.length;
      wrap._body.appendChild(el('p', null, (n ? n + (n === 1 ? ' thing differs' : ' things differ') : 'Everything matches') + ' between the portal and Wren for ' + j.term.name + '. The portal lists ' + j.portal_count + ' children; Wren has ' + j.wren_count + ' funded (' + j.basis + ').'));
      if (n) {
        const scroller = el('div', 'wa-tablewrap'); const tbl = el('table', 'wa-table'); const hr = el('tr');
        ['Child', 'What differs', 'Portal', 'Wren'].forEach((h) => hr.appendChild(el('th', null, h))); tbl.appendChild(hr);
        j.discrepancies.forEach((d) => { const tr = el('tr'); [d.child, d.issue, d.portal_hours == null ? '—' : d.portal_hours, d.wren_hours == null ? '—' : d.wren_hours].forEach((v) => tr.appendChild(el('td', null, String(v)))); tbl.appendChild(tr); });
        scroller.appendChild(tbl); wrap._body.appendChild(scroller);
      }
      const dl = el('button', 'wa-btn wa-ghost', 'Open the CSV saved in Wren'); dl.type = 'button';
      dl.addEventListener('click', async () => {
        try {
          const res = await this.api('/files/' + j.file.id); if (!res.ok) throw new Error('Could not open the file.');
          const url = URL.createObjectURL(await res.blob()); const a = el('a'); a.href = url; a.download = j.file.filename; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
        } catch (e) { this.showBanner(e.message, 'warn'); }
      });
      wrap._body.appendChild(dl);
      if (n) {
        const fix = el('button', 'wa-btn wa-ghost', 'Help me fill the corrections'); fix.type = 'button';
        fix.addEventListener('click', () => {
          const hoursFix = j.discrepancies.filter((d) => d.issue === 'Hours differ').map((d) => '- ' + d.child + ': change hours from ' + d.portal_hours + ' to ' + d.wren_hours).join('\n');
          this.input.value = hoursFix ? 'On this portal page, fill in these corrections. Read the page first. Type the new hours into the right row. Do not submit — stop and tell me when the boxes are filled.\n' + hoursFix : 'None of the differences is an hours change I can type in. Tell me what to do with the missing children.';
          this.input.dispatchEvent(new Event('input')); this.input.focus();
        });
        wrap._body.appendChild(fix);
      }
      wrap._text = (n ? n + ' differences' : 'No differences') + ' between the portal and Wren for ' + j.term.name + '. CSV saved in Wren: ' + j.file.filename;
    } catch (e) { wrap._body.textContent = e.message; wrap.classList.add('is-error'); }
    this.setBusy(false);
  };

  global.WrenAssistantChat = WrenAssistantChat;
  global.WrenAssistantChat.renderMarkdown = renderMarkdown;
})(typeof window !== 'undefined' ? window : globalThis);
