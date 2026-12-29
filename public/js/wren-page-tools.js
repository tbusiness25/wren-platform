/* wren-page-tools.js — b618, b677. SOURCE: public/js/wren-page-tools.js (build.js copies it to the extension's
 * panel/page-tools.js). The functions the panel injects into a tab (chrome.scripting.executeScript); the Roost work
 * pane loads this same file into its own same-origin frame.
 * Each one is SELF-CONTAINED: it is serialised and run in the page, so it can use nothing from this file's scope.
 *
 * The hard stops live here and in panel.js, in code — not in the model's instructions:
 *   · a password, one-time-code or card field is never typed into, and its value is never read;
 *   · anything that looks like submit / send / pay / delete is marked `risky`, and panel.js will not
 *     click it without the manager pressing Confirm.
 */
(function (g) {
  'use strict';

  /** Read the page: text + a numbered list of things that can be clicked or typed into. */
  function wrenReadPage(maxChars, maxEls) {
    const RISK = /\b(submit|send|pay|buy|order|checkout|purchase|delete|remove|confirm|approve|save|publish|post|sign|apply|claim|book|cancel|accept|authori[sz]e|transfer|update|add|create|upload|withdraw|reject|decline|finish|complete|log ?out|sign ?out)\b/i;
    const SECRET = /passw|passcode|otp|one.?time|verification code|security code|auth(entication)? code|2fa|mfa|\bpin\b|cvv|cvc|card.?number|sort.?code|account.?number/i;
    const vis = (e) => { const r = e.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return false; const s = getComputedStyle(e); return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; };
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const labelOf = (e) => {
      let t = e.getAttribute('aria-label') || '';
      if (!t && e.id) { try { const l = document.querySelector('label[for="' + CSS.escape(e.id) + '"]'); if (l) t = l.innerText; } catch (_) { /* odd id */ } }
      if (!t) { const l = e.closest('label'); if (l) t = l.innerText; }
      if (!t && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT')) {
        const cell = e.closest('td,th');
        if (cell) { const row = cell.parentElement; const first = row && row.cells && row.cells[0]; const table = cell.closest('table'); const head = table && table.rows[0] && table.rows[0].cells[cell.cellIndex];
          t = [first && first !== cell ? first.innerText : '', head ? head.innerText : ''].filter(Boolean).join(' — '); }
      }
      if (!t) t = e.innerText || e.value && (e.type === 'submit' || e.type === 'button') && e.value || e.getAttribute('placeholder') || e.getAttribute('title') || e.getAttribute('name') || e.getAttribute('alt') || '';
      return clean(t).slice(0, 90);
    };
    const secretField = (e) => e.tagName === 'INPUT' && (e.type === 'password' || /one-time-code|password|cc-/.test(e.getAttribute('autocomplete') || '') || SECRET.test([e.name, e.id, e.getAttribute('placeholder'), labelOf(e)].join(' ')));
    document.querySelectorAll('[data-wren-ref]').forEach((e) => e.removeAttribute('data-wren-ref'));
    const els = []; let n = 0;
    const nodes = document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab],[role=checkbox],[role=menuitem],[contenteditable=""],[contenteditable=true],summary');
    for (const e of nodes) {
      if (n >= (maxEls || 150)) break;
      if (!vis(e) || e.disabled) continue;
      const tag = e.tagName.toLowerCase(); const type = (e.getAttribute('type') || '').toLowerCase();
      const name = labelOf(e); const secret = secretField(e);
      if (!name && tag === 'a') continue;
      n += 1; e.setAttribute('data-wren-ref', String(n));
      const submit = (tag === 'button' && (type === 'submit' || (!type && e.form))) || (tag === 'input' && (type === 'submit' || type === 'image'));
      const o = { ref: n, tag, role: e.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'select' ? 'drop-down' : tag === 'textarea' ? 'text box' : tag === 'input' ? (type || 'text') + ' input' : 'button'), name };
      if (type) o.type = type;
      if (secret) o.secret = true;
      else if ((tag === 'input' && !/^(submit|button|image|file|checkbox|radio)$/.test(type)) || tag === 'textarea') o.value = clean(e.value).slice(0, 60);
      else if (tag === 'select') o.value = clean(e.selectedOptions[0] && e.selectedOptions[0].text).slice(0, 60);
      else if (type === 'checkbox' || type === 'radio') o.checked = e.checked;
      if (submit || (tag !== 'a' && tag !== 'input' && tag !== 'select' && tag !== 'textarea' && RISK.test(name)) || (tag === 'a' && RISK.test(name) && !/^https?:/.test(e.getAttribute('href') || ''))) o.risky = true;
      if (o.value) o.name = (o.name + ' (now: ' + o.value + ')').slice(0, 130);
      els.push(o);
    }
    const root = document.querySelector('main,[role=main],article') || document.body;
    let text = clean(root && root.innerText ? root.innerText.replace(/\n{2,}/g, '\n') : '');
    text = (root.innerText || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
    const has_password = Array.from(document.querySelectorAll('input[type=password]')).some(vis);
    const cap = maxChars || 12000;
    return { url: location.href, title: document.title, text: text.slice(0, cap), truncated: text.length > cap, elements: els, has_password, tables: document.querySelectorAll('table').length };
  }

  /** What is element `ref`? Used to decide whether a step needs a Confirm, before anything is done. */
  function wrenDescribe(ref) {
    const RISK = /\b(submit|send|pay|buy|order|checkout|purchase|delete|remove|confirm|approve|save|publish|post|sign|apply|claim|book|cancel|accept|authori[sz]e|transfer|update|add|create|upload|withdraw|reject|decline|finish|complete|log ?out|sign ?out)\b/i;
    const SECRET = /passw|passcode|otp|one.?time|verification code|security code|auth(entication)? code|2fa|mfa|\bpin\b|cvv|cvc|card.?number|sort.?code|account.?number/i;
    const e = document.querySelector('[data-wren-ref="' + Number(ref) + '"]');
    const vis = (x) => { const r = x.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(x).visibility !== 'hidden'; };
    const has_password = Array.from(document.querySelectorAll('input[type=password]')).some(vis);
    if (!e) return { found: false, has_password, url: location.href };
    const tag = e.tagName.toLowerCase(); const type = (e.getAttribute('type') || '').toLowerCase();
    let label = e.getAttribute('aria-label') || '';
    if (!label && e.id) { try { const l = document.querySelector('label[for="' + CSS.escape(e.id) + '"]'); if (l) label = l.innerText; } catch (_) { /* odd id */ } }
    if (!label) { const l = e.closest('label'); if (l) label = l.innerText; }
    const name = String(label || e.innerText || (/(submit|button)/.test(type) ? e.value : '') || e.getAttribute('placeholder') || e.getAttribute('title') || e.getAttribute('name') || '').replace(/\s+/g, ' ').trim().slice(0, 90);
    const secret = tag === 'input' && (type === 'password' || /one-time-code|password|cc-/.test(e.getAttribute('autocomplete') || '') || SECRET.test([e.name, e.id, e.getAttribute('placeholder'), name].join(' ')));
    const submit = (tag === 'button' && (type === 'submit' || (!type && !!e.form))) || (tag === 'input' && (type === 'submit' || type === 'image'));
    let href = null; if (tag === 'a') { try { href = new URL(e.getAttribute('href'), location.href).href; } catch (_) { href = null; } }
    const form = e.form || e.closest('form');
    let action = null; if (form) { try { action = new URL(form.getAttribute('action') || location.href, location.href).href; } catch (_) { action = location.href; } }
    return { found: true, tag, type, name, secret, submit, href, in_form: !!form, form_action: action, form_method: form ? (form.getAttribute('method') || 'get').toLowerCase() : null,
      risky: submit || (tag !== 'input' && tag !== 'select' && tag !== 'textarea' && RISK.test(name) && !(tag === 'a' && /^https?:/.test(href || '') && !/delete|remove|log ?out|sign ?out|cancel/i.test(name))),
      has_password, url: location.href };
  }

  /** Do one thing to element `ref`. Refuses secret fields here too, whatever the caller checked. */
  function wrenAct(kind, ref, payload) {
    const SECRET = /passw|passcode|otp|one.?time|verification code|security code|auth(entication)? code|2fa|mfa|\bpin\b|cvv|cvc|card.?number|sort.?code|account.?number/i;
    if (kind === 'scroll') {
      const h = window.innerHeight * 0.85;
      if (payload === 'top') window.scrollTo(0, 0); else if (payload === 'bottom') window.scrollTo(0, document.documentElement.scrollHeight);
      else window.scrollBy(0, payload === 'up' ? -h : h);
      return { ok: true, scroll_y: Math.round(window.scrollY), page_height: document.documentElement.scrollHeight };
    }
    const e = document.querySelector('[data-wren-ref="' + Number(ref) + '"]');
    if (!e) return { error: 'There is no item ' + ref + ' on the page now. Call read_page again.' };
    const tag = e.tagName.toLowerCase(); const type = (e.getAttribute('type') || '').toLowerCase();
    e.scrollIntoView({ block: 'center' });
    if (kind === 'click') { e.focus({ preventScroll: true }); e.click(); return { ok: true }; }
    if (kind === 'type') {
      if (tag === 'input' && (type === 'password' || /one-time-code|password|cc-/.test(e.getAttribute('autocomplete') || '') || SECRET.test([e.name, e.id, e.getAttribute('placeholder'), e.getAttribute('aria-label')].join(' ')))) {
        return { error: 'That is a password, code or card box. I never type into those. Ask the manager to do it.', refused: 'secret_field' };
      }
      if (e.isContentEditable) { e.focus(); e.textContent = String(payload); e.dispatchEvent(new InputEvent('input', { bubbles: true })); return { ok: true }; }
      if (tag !== 'input' && tag !== 'textarea') return { error: 'Item ' + ref + ' is not a box you can type into.' };
      if (/^(checkbox|radio|file|submit|button|image)$/.test(type)) return { error: 'Item ' + ref + ' is a ' + type + ', not a text box.' };
      const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      e.focus(); setter.call(e, String(payload));
      e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value_now: String(e.value).slice(0, 60) };
    }
    if (kind === 'select') {
      if (tag !== 'select') return { error: 'Item ' + ref + ' is not a drop-down.' };
      const want = String(payload).trim().toLowerCase();
      const opt = Array.from(e.options).find((o) => o.text.trim().toLowerCase() === want || o.value.toLowerCase() === want) || Array.from(e.options).find((o) => o.text.toLowerCase().includes(want));
      if (!opt) return { error: 'No option like "' + payload + '". Options: ' + Array.from(e.options).slice(0, 20).map((o) => o.text.trim()).join(', ') };
      e.value = opt.value; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, chosen: opt.text.trim() };
    }
    return { error: 'Unknown page action.' };
  }

  /** Every table on the page as headers + rows. A cell holding a text box gives the box's value. */
  function wrenExtractTables(maxRows) {
    const cellText = (c) => { const inp = c.querySelector('input:not([type=hidden]):not([type=password]),select,textarea'); const t = inp ? (inp.tagName === 'SELECT' ? (inp.selectedOptions[0] ? inp.selectedOptions[0].text : '') : inp.value) : c.innerText; return String(t || '').replace(/\s+/g, ' ').trim().slice(0, 120); };
    const out = [];
    document.querySelectorAll('table').forEach((t) => {
      const rows = Array.from(t.rows); if (rows.length < 2) return;
      const hi = rows.findIndex((r) => r.querySelector('th')) >= 0 ? rows.findIndex((r) => r.querySelector('th')) : 0;
      const headers = Array.from(rows[hi].cells).slice(0, 24).map(cellText);
      const body = rows.slice(hi + 1, hi + 1 + (maxRows || 600)).map((r) => Array.from(r.cells).slice(0, 24).map(cellText)).filter((r) => r.some(Boolean));
      if (body.length) out.push({ headers, rows: body });
    });
    return { url: location.href, title: document.title, tables: out };
  }


  /**
   * b677 — everything the "do it for me" agent needs from a page, in ONE self-contained function (it is serialised
   * and run in the page, so it can use nothing outside itself).
   *   wrenAgent('observe', maxChars, maxEls)  the page as text + a numbered list of things to click or type into
   *   wrenAgent('describe', ref)              what item `ref` is NOW (the gate is decided from this, not from the model)
   *   wrenAgent('act', kind, ref, payload)    click | type | select | scroll
   *   wrenAgent('highlight', ref)             ring the item so the person can see what is theirs to press
   *   wrenAgent('table', index)               one table as headers + rows
   * It reads into same-origin frames one level down (Roost frames some of its own pages). It never reads the value
   * of a password / code / card box and never types into one.
   */
  function wrenAgent(op, a, b, c) {
    const SECRET = /passw|passcode|otp|one.?time|verification code|security code|auth(entication)? code|2fa|mfa|\bpin\b|cvv|cvc|card.?number|sort.?code|account.?number/i;
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const DIALOG = 'dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true],.modal,.wren-modal,.wren-modal-overlay,.modal-overlay,.wm-overlay';
    const winOf = (e) => (e.ownerDocument && e.ownerDocument.defaultView) || window;
    const docs = () => {
      const out = [document];
      document.querySelectorAll('iframe,frame').forEach((f) => { try { const d = f.contentDocument; const r = f.getBoundingClientRect(); if (d && d.body && r.width > 40 && r.height > 40) out.push(d); } catch (_) { /* another site's frame */ } });
      return out;
    };
    const vis = (e) => {
      const r = e.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return false;
      const s = winOf(e).getComputedStyle(e); if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') return false;
      const fe = winOf(e).frameElement; return !fe || fe.getBoundingClientRect().width > 2;
    };
    const labelOf = (e) => {
      const d = e.ownerDocument;
      let t = e.getAttribute('aria-label') || '';
      if (!t && e.getAttribute('aria-labelledby')) { const l = d.getElementById(e.getAttribute('aria-labelledby').split(' ')[0]); if (l) t = l.innerText; }
      if (!t && e.id) { try { const l = d.querySelector('label[for="' + CSS.escape(e.id) + '"]'); if (l) t = l.innerText; } catch (_) { /* odd id */ } }
      if (!t) { const l = e.closest('label'); if (l) t = l.innerText; }
      if (!t && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT')) {
        const cell = e.closest('td,th');
        if (cell) { const row = cell.parentElement; const first = row && row.cells && row.cells[0]; const table = cell.closest('table'); const head = table && table.rows[0] && table.rows[0].cells[cell.cellIndex];
          t = [first && first !== cell ? first.innerText : '', head ? head.innerText : ''].filter(Boolean).join(' — '); }
        if (!t) { const p = e.previousElementSibling; if (p && /^(LABEL|SPAN|DIV|P|B|STRONG|H\d)$/.test(p.tagName) && p.innerText.length < 80) t = p.innerText; }
      }
      if (!t) t = e.innerText || ((e.type === 'submit' || e.type === 'button') && e.value) || e.getAttribute('placeholder') || e.getAttribute('title') || e.getAttribute('name') || e.getAttribute('alt') || '';
      return clean(t).slice(0, 90);
    };
    const describe = (e) => {
      const tag = e.tagName.toLowerCase(); const type = (e.getAttribute('type') || '').toLowerCase();
      const name = labelOf(e);
      const secret = tag === 'input' && (type === 'password' || /one-time-code|password|cc-/.test(e.getAttribute('autocomplete') || '') || SECRET.test([e.name, e.id, e.getAttribute('placeholder'), name].join(' ')));
      const form = e.form || e.closest('form');
      const submit = (tag === 'button' && (type === 'submit' || (!type && !!form))) || (tag === 'input' && (type === 'submit' || type === 'image'));
      let href = null; if (tag === 'a' && e.getAttribute('href') && !/^(#|javascript:)/i.test(e.getAttribute('href'))) { try { href = new URL(e.getAttribute('href'), e.ownerDocument.location.href).href; } catch (_) { href = null; } }
      const cls = (x) => (x && typeof x.className === 'string' ? x.className : '');
      const TAB = /(^|[\s_-])(tabs?|tabbar|tablist|segmented|pills?|subnav|toggle-group|view-switch)([\s_-]|$)/i;
      const tablike = e.getAttribute('role') === 'tab' || !!e.closest('[role=tablist]') || e.hasAttribute('data-tab') || TAB.test(cls(e)) || TAB.test(cls(e.parentElement));
      const expands = e.hasAttribute('aria-expanded') || e.hasAttribute('aria-haspopup') || tag === 'summary';
      // one of a list of like things (a row in a list of threads, children, invoices): pressing it opens that one
      let listlike = false;
      if (tag === 'button' || e.getAttribute('role') === 'button') {
        const sibs = e.parentElement ? Array.from(e.parentElement.children).filter((x) => x.tagName === e.tagName && cls(x) === cls(e)) : [];
        listlike = sibs.length >= 4 && clean(e.innerText).length >= 12;
      }
      const o = { tag, type, role: e.getAttribute('role') || (e.isContentEditable ? 'text box' : tag === 'a' ? 'link' : tag === 'select' ? 'drop-down' : tag === 'textarea' ? 'text box' : tag === 'input' ? (type || 'text') + ' input' : tag === 'summary' ? 'opener' : 'button'),
        name, secret, submit, href, in_form: !!form, tablike, expands, listlike,
        // "staged": a change here waits for a button — a real form with a submit button, or a pop-up with its own buttons
        form_has_submit: !!(form && form.querySelector('[type=submit],button:not([type])')) || !!(e.closest(DIALOG) && e.closest(DIALOG).querySelector('button')) };
      if (submit && form) {
        let action = ''; try { action = new URL(form.getAttribute('action') || '', e.ownerDocument.location.href).pathname; } catch (_) { action = ''; }
        // what the form will do besides save: its address and any ticked box ("☑ Email the parents")
        o.form_words = clean(action + ' ' + Array.from(form.querySelectorAll('input[type=checkbox]:checked,input[type=radio]:checked')).map(labelOf).join(' ')).slice(0, 300);
      }
      return o;
    };
    const find = (ref) => { for (const d of docs()) { const e = d.querySelector('[data-wren-ref="' + Number(ref) + '"]'); if (e) return e; } return null; };
    const hasPassword = () => docs().some((d) => Array.from(d.querySelectorAll('input[type=password]')).some(vis));
    const scroller = () => {
      // Roost scrolls an inner box (#wren-main), not the window: find the biggest box that actually scrolls.
      let best = null; let area = 0;
      for (const d of docs()) for (const e of d.querySelectorAll('main,section,div,article')) {
        if (e.scrollHeight <= e.clientHeight + 40 || e.clientHeight < 200) continue;
        const oy = winOf(e).getComputedStyle(e).overflowY; if (oy !== 'auto' && oy !== 'scroll') continue;
        const r = e.getBoundingClientRect(); const ar = r.width * r.height; if (ar > area) { area = ar; best = e; }
      }
      const de = document.scrollingElement || document.documentElement;
      if (best && area > window.innerWidth * window.innerHeight * 0.25) return best;
      return de.scrollHeight > de.clientHeight + 40 || !best ? de : best;
    };

    if (op === 'observe') {
      const maxChars = a || 9000; const maxEls = b || 140;
      const all = docs();
      all.forEach((d) => d.querySelectorAll('[data-wren-ref]').forEach((e) => e.removeAttribute('data-wren-ref')));
      // a pop-up in front of the page: what is in it is what can be used
      let dialog = null;
      for (const d of all) for (const e of d.querySelectorAll(DIALOG)) {
        if (!vis(e)) continue; const r = e.getBoundingClientRect(); if (r.width < 120 || r.height < 60) continue;
        if (!e.querySelector('button,a[href],input,select,textarea')) continue;
        dialog = e;
      }
      const SEL = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab],[role=checkbox],[role=switch],[role=menuitem],[contenteditable=""],[contenteditable=true],summary';
      const picked = []; const seen = new Set();
      const take = (root) => { for (const e of root.querySelectorAll(SEL)) { if (seen.has(e)) continue; seen.add(e); if (!vis(e) || e.disabled) continue; picked.push(e); } };
      if (dialog) take(dialog);
      else {
        // the page's own content first, the menus last (the model has the list of Wren pages, so menus matter least)
        const NAV = 'nav,aside,header,footer,[role=navigation],[role=banner],.sidebar,.wren-sidebar,#wren-sidebar,.wren-nav,.topbar';
        const later = [];
        const isTab = (e) => e.getAttribute('role') === 'tab' || !!e.closest('[role=tablist]');
        for (const d of all) for (const e of d.querySelectorAll(SEL)) { if (seen.has(e)) continue; seen.add(e); if (!vis(e) || e.disabled) continue; (e.closest(NAV) && !isTab(e) ? later : picked).push(e); }
        for (const e of later) picked.push(e);
      }
      const els = []; let n = 0;
      for (const e of picked) {
        if (n >= maxEls) break;
        const o = describe(e);
        if (!o.name && (o.tag === 'a' || o.tag === 'button' || o.role === 'button')) continue;   // an icon with no name tells the model nothing
        n += 1; e.setAttribute('data-wren-ref', String(n));
        const out = { ref: n, tag: o.tag, role: o.role, name: o.name };
        if (o.type) out.type = o.type;
        if (o.secret) out.secret = true;
        else if ((o.tag === 'input' && !/^(submit|button|image|file|checkbox|radio|reset)$/.test(o.type)) || o.tag === 'textarea') { const full = clean(e.value); if (full) { out.value = full.slice(0, 60); out.value_len = full.length; } }
        else if (o.tag === 'select') { const v = clean(e.selectedOptions[0] && e.selectedOptions[0].text).slice(0, 60); if (v) out.value = v; }
        else if (o.type === 'checkbox' || o.type === 'radio') out.checked = !!e.checked;
        else if (o.role === 'checkbox' || o.role === 'switch') out.checked = e.getAttribute('aria-checked') === 'true';
        if (e.getAttribute('aria-selected') === 'true' || e.getAttribute('aria-current')) out.selected = true;
        if (o.href) { try { const u = new URL(o.href); out.href = u.origin === location.origin ? u.pathname + u.search : o.href; } catch (_) { /* leave it off */ } out.full_href = o.href; }
        if (o.submit) out.submit = true;
        if (o.in_form) out.in_form = true;
        if (o.form_has_submit) out.form_has_submit = true;
        if (o.tablike) out.tablike = true;
        if (o.expands) out.expands = true;
        if (o.listlike) out.listlike = true;
        if (o.form_words) out.form_words = o.form_words;
        els.push(out);
      }
      const textOf = (root) => String(root.innerText || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
      let text;
      if (dialog) text = textOf(dialog);
      else {
        const main = document.querySelector('#section-content,main,[role=main],#wren-main,article') || document.body;
        text = textOf(main);
        for (const d of all.slice(1)) { const t = textOf(d.body); if (t && text.indexOf(t.slice(0, 80)) < 0) text += '\n' + t; }
        if (text.length < 40) text = textOf(document.body);
      }
      const sc = scroller();
      // something on the page says it is still fetching
      const busy = all.some((d) => Array.from(d.querySelectorAll('[aria-busy=true],.loading,.is-loading,.spinner,.skeleton,.wren-loading,.loader')).some(vis)) || /^\s*(loading|please wait)\b[\s.…]*$/im.test(text.slice(0, 4000));
      return { busy, url: location.href, title: document.title, text: text.slice(0, maxChars), truncated: text.length > maxChars, elements: els.map((o) => { const x = Object.assign({}, o); if (x.full_href) { x.href_full = x.full_href; delete x.full_href; } return x; }),
        has_password: hasPassword(), tables: all.reduce((k, d) => k + d.querySelectorAll('table').length, 0), dialog: dialog ? clean((dialog.querySelector('h1,h2,h3,h4,[class*=title]') || dialog).innerText).slice(0, 120) || 'pop-up' : null,
        scroll: { y: Math.round(sc.scrollTop), height: sc.scrollHeight, view: sc.clientHeight, more: sc.scrollTop + sc.clientHeight < sc.scrollHeight - 60 } };
    }

    if (op === 'describe') {
      const e = find(a);
      if (!e) return { found: false, has_password: hasPassword(), url: location.href };
      return Object.assign({ found: true, has_password: hasPassword(), url: location.href }, describe(e));
    }

    if (op === 'highlight') {
      const e = find(a); if (!e) return { ok: false };
      e.scrollIntoView({ block: 'center' });
      e.style.outline = '3px solid Highlight'; e.style.outlineOffset = '3px';
      setTimeout(() => { try { e.style.outline = ''; e.style.outlineOffset = ''; } catch (_) { /* gone */ } }, 20000);
      return { ok: true };
    }

    if (op === 'table') {
      const cellText = (cell) => { const inp = cell.querySelector('input:not([type=hidden]):not([type=password]),select,textarea'); const t = inp ? (inp.tagName === 'SELECT' ? (inp.selectedOptions[0] ? inp.selectedOptions[0].text : '') : inp.value) : cell.innerText; return clean(t).slice(0, 120); };
      const tables = []; docs().forEach((d) => d.querySelectorAll('table').forEach((t) => { if (t.rows.length >= 2 && vis(t)) tables.push(t); }));
      const t = tables[Number(a) || 0];
      if (!t) return { error: tables.length ? 'There are only ' + tables.length + ' tables.' : 'There is no table on this page.' };
      const rows = Array.from(t.rows); const hi = Math.max(0, rows.findIndex((r) => r.querySelector('th')));
      return { ok: true, table_count: tables.length, headers: Array.from(rows[hi].cells).slice(0, 20).map(cellText), rows: rows.slice(hi + 1, hi + 81).map((r) => Array.from(r.cells).slice(0, 20).map(cellText)).filter((r) => r.some(Boolean)) };
    }

    if (op === 'act') {
      const kind = a; const ref = b; const payload = c;
      if (kind === 'scroll') {
        const sc = scroller(); const h = sc.clientHeight * 0.85;
        if (payload === 'top') sc.scrollTop = 0; else if (payload === 'bottom') sc.scrollTop = sc.scrollHeight; else sc.scrollTop += payload === 'up' ? -h : h;
        return { ok: true, at_bottom: sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 60 };
      }
      const e = find(ref);
      if (!e) return { error: 'There is no item ' + ref + ' on the page now.' };
      const o = describe(e);
      e.scrollIntoView({ block: 'center' });
      if (kind === 'click') { try { e.focus({ preventScroll: true }); } catch (_) { /* not focusable */ } e.click(); return { ok: true }; }
      if (kind === 'type') {
        if (o.secret) return { error: 'That is a password, code or card box. I never type into those.', refused: 'secret_field' };
        const W = winOf(e);
        if (e.isContentEditable) { e.focus(); e.textContent = String(payload); e.dispatchEvent(new W.InputEvent('input', { bubbles: true })); return { ok: true }; }
        if (o.tag !== 'input' && o.tag !== 'textarea') return { error: 'Item ' + ref + ' is not a box you can type into.' };
        if (/^(checkbox|radio|file|submit|button|image|reset)$/.test(o.type)) return { error: 'Item ' + ref + ' is a ' + o.type + ', not a text box.' };
        // A date, time or number box only takes its own format: turn "14 January 2027" or "14/01/2027" into what the box wants.
        let text = String(payload);
        if (o.type === 'date' || o.type === 'month') {
          const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
          const t = text.trim().toLowerCase().replace(/(\d)(st|nd|rd|th)\b/g, '$1').replace(/,/g, ' ');
          const p2 = (n) => String(n).padStart(2, '0'); let y = null; let mo = null; let d = null; let m;
          if ((m = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(t))) { y = m[1]; mo = m[2]; d = m[3] || 1; }
          else if ((m = /^(\d{1,2})[/.\- ](\d{1,2})[/.\- ](\d{2,4})$/.exec(t))) { d = m[1]; mo = m[2]; y = m[3].length === 2 ? '20' + m[3] : m[3]; }        // UK order: day first
          else if ((m = /^(?:[a-z]+\s+)?(\d{1,2})\s+([a-z]{3,})\s+(\d{4})$/.exec(t)) && MON.indexOf(m[2].slice(0, 3)) >= 0) { d = m[1]; mo = MON.indexOf(m[2].slice(0, 3)) + 1; y = m[3]; }
          else if ((m = /^([a-z]{3,})\s+(\d{1,2})\s+(\d{4})$/.exec(t)) && MON.indexOf(m[1].slice(0, 3)) >= 0) { d = m[2]; mo = MON.indexOf(m[1].slice(0, 3)) + 1; y = m[3]; }
          else if (o.type === 'month' && (m = /^([a-z]{3,})\s+(\d{4})$/.exec(t)) && MON.indexOf(m[1].slice(0, 3)) >= 0) { d = 1; mo = MON.indexOf(m[1].slice(0, 3)) + 1; y = m[2]; }
          if (!y || Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return { error: 'Item ' + ref + ' is a date box and I could not read "' + text.slice(0, 40) + '" as a date. Give it as YYYY-MM-DD.' };
          text = o.type === 'month' ? y + '-' + p2(mo) : y + '-' + p2(mo) + '-' + p2(d);
        } else if (o.type === 'number' || o.type === 'range') {
          const num = text.replace(/[£,\s]/g, ''); if (!/^-?\d+(\.\d+)?$/.test(num)) return { error: 'Item ' + ref + ' takes a number only.' }; text = num;
        } else if (o.type === 'time') {
          const m = /^(\d{1,2})[:.](\d{2})\s*(am|pm)?$/i.exec(text.trim()) || /^(\d{1,2})()\s*(am|pm)$/i.exec(text.trim());
          if (!m) return { error: 'Item ' + ref + ' is a time box. Give the time as HH:MM.' };
          let hh = Number(m[1]); if (m[3] && /pm/i.test(m[3]) && hh < 12) hh += 12; if (m[3] && /am/i.test(m[3]) && hh === 12) hh = 0;
          text = String(hh).padStart(2, '0') + ':' + (m[2] || '00');
        }
        const proto = o.tag === 'textarea' ? W.HTMLTextAreaElement.prototype : W.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        e.focus(); setter.call(e, text);
        e.dispatchEvent(new W.Event('input', { bubbles: true })); e.dispatchEvent(new W.Event('change', { bubbles: true }));
        if (String(e.value) === '' && text !== '') return { error: 'The box did not take that. It is a ' + (o.type || 'text') + ' box.' };
        return String(e.value) === text ? { ok: true } : { ok: true, note: 'the box now holds something a little different from what was typed' };
      }
      if (kind === 'select') {
        if (o.tag !== 'select') return { error: 'Item ' + ref + ' is not a drop-down.' };
        const W = winOf(e); const want = String(payload).trim().toLowerCase();
        const opt = Array.from(e.options).find((x) => x.text.trim().toLowerCase() === want || x.value.toLowerCase() === want) || Array.from(e.options).find((x) => x.text.toLowerCase().includes(want));
        if (!opt) return { error: 'No option like "' + payload + '". Options: ' + Array.from(e.options).slice(0, 20).map((x) => x.text.trim()).join(', ') };
        e.value = opt.value; e.dispatchEvent(new W.Event('input', { bubbles: true })); e.dispatchEvent(new W.Event('change', { bubbles: true }));
        return { ok: true, chosen: opt.text.trim() };
      }
      return { error: 'Unknown page action.' };
    }
    return { error: 'Unknown request.' };
  }

  g.WrenPageTools = { wrenReadPage, wrenDescribe, wrenAct, wrenExtractTables, wrenAgent };
})(typeof window !== 'undefined' ? window : globalThis);
