/* wren-agent-policy.js — b677 (2026-11-30). ONE set of rules for what the Wren Assistant may do on a page by
 * itself, what it must ask about first, and what it must leave for a person.
 *
 * This file is loaded in three places and must stay dependency-free:
 *   · the Wren server (src/lib/assistant-agent.js requires it) — decides the gate for every step it hands out;
 *   · the Chrome side panel (copied to extensions/wren-assistant/panel/ by build.js);
 *   · Roost /assistant.html (the "do it for me" work pane).
 * The browser side checks again at the moment it acts, against the element as it is THEN. The model's opinion
 * of whether something is safe is never asked.
 *
 * Gates
 *   none     read, scroll, follow a link inside Wren, open a tab or a drop-down, type in an ordinary box
 *   confirm  a Confirm card in the chat; the assistant presses only after the person says yes
 *   person   the always-ask list (/app/CLAUDE.md): anything that sends, pays, deletes, publishes, signs or
 *            changes money. The assistant does NOT press it, even with a yes. It shows the button and stops.
 *   refuse   never: a password / code / card box, a sign-in page, a site that is not on the list
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WrenAgentPolicy = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The fixed list of places the assistant may ACT. Not editable from a page and not the b618 allowlist
  // (that one lets a manager add reading sites). A host matches exactly or as a sub-domain.
  const WREN_HOSTS = ['example-nursery.co.uk', 'localhost', '127.0.0.1', 'wren-server', 'your-server'];   // wren-server's Tailscale address only: other tailnet machines are not Wren
  const PAYCHECK_HOST = 'clientportal.paycheck.co.uk';

  // Sends, pays, deletes, publishes, signs, changes money → a person presses it.
  const HARD = new RegExp('\\b(' + [
    'send', 'sends', 'resend', 'email', 'e-mail', 'sms', 'notify', 'broadcast', 'invite',
    'pay', 'pays', 'refund', 'charge', 'collect', 'direct debit', 'take payment', 'mark (as )?paid', 'write[- ]?off', 'void', 'credit note', 're-?issue', 'issue (a |an |the )?(credit|invoice|refund|bill|warning|letter|statement|receipt)',
    'run invoices', 'generate invoices', 'invoice run', 'payroll run', 'run payroll', 'reconcile', 'match payment', 'allocate', 'push to xero', 'sync to xero', 'transfer',
    'delete', 'remove', 'erase', 'archive', 'purge', 'wipe', 'discard',
    'publish', 'post', 'go live', 'release', 'ship', 'deploy', 'promote',
    'sign', 'sign off', 'approve', 'authori[sz]e', 'tick', 'finali[sz]e', 'lock',
    'submit', 'claim', 'upload', 'withdraw', 'reject', 'decline',
    'reset pin', 'reset password', 'log ?out', 'sign ?out', 'sign ?in', 'log ?in',
    'cancel (the |this |a )?[a-z]+', 'boost', 'turn (on|off)', 'switch (on|off)', 'open (the )?(door|gate|pairing)', 'unlock', 'pair',
  ].join('|') + ')\\b', 'i');
  // Changes data but (by its name) sends nothing → Confirm card first.
  const RISK = /\b(save|update|add|create|apply|confirm|accept|book|finish|complete|done|ok|yes|set|change|move|assign|record|log|start|stop|enable|disable|import|export|download|generate|make|new|duplicate|copy|merge|restore|undo|draft)\b/i;
  // Plainly navigation or display → free.
  const SAFE = /^(view|open|show|hide|see|more|less|next|prev|previous|back|close|expand|collapse|filters?|search|find|refresh|reload|details?|menu|today|edit|reply|preview|week|month|day|list|grid|all|cancel|clear|dismiss|got it|sort|help|skip|later|not now|×|✕|x|\?|…|\.\.\.|‹|›|<|>|«|»|←|→|▾|▸|☰)$|^(view|open|show|hide|see|expand|collapse|go to|filter|search|sort|read|compare|look)\b(?!.*\b(door|gate|pairing)\b)/i;
  const MONEY_PATH = /financ|invoice|payment|payroll|paycheck|fund|\bfees?\b|fee-|billing|xero|bank|reconcil|statement|ledger|sign-?off|refund|pricing|salary|salaries|wage|debt|arrears|tfc|gocardless|direct-debit/i;
  const SECRET = /passw|passcode|otp|one.?time|verification code|security code|auth(entication)? code|2fa|mfa|\bpin\b|cvv|cvc|card.?number|sort.?code|account.?number/i;

  function hostOf(url) { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase() : null; } catch (_) { return null; } }
  function hostMatches(h, list) { return !!h && list.some((s) => h === s || h.endsWith('.' + s)); }
  /** Is this URL a place the assistant may act? own = the Wren server's own host name (always allowed). */
  function allowedUrl(url, own) {
    const h = hostOf(url); if (!h) return false;
    if (own && h === String(own).toLowerCase().replace(/:\d+$/, '')) return true;
    return hostMatches(h, WREN_HOSTS) || h === PAYCHECK_HOST;
  }
  function isPaycheck(url) { return hostOf(url) === PAYCHECK_HOST; }
  function moneyPage(url) {
    try { const u = new URL(url); return isPaycheck(url) || MONEY_PATH.test(u.pathname + ' ' + u.hash + ' ' + (u.searchParams.get('tab') || '')); } catch (_) { return false; }
  }
  /** What goes in the log for a page: host + path, and the NAMES of the query keys (ids and search text stay out). */
  function logPath(url) {
    try { const u = new URL(url); const keys = Array.from(new Set(Array.from(u.searchParams.keys()))).slice(0, 8); return (u.host + u.pathname).slice(0, 200) + (keys.length ? '?' + keys.join('&') : ''); } catch (_) { return null; }
  }

  /**
   * @param kind  'click' | 'type' | 'select' | 'navigate'
   * @param el    what the page says the element is (page-tools wrenDescribe): tag, type, role, name, submit, in_form,
   *              form_has_submit, href, tablike, expands, secret, form_words
   * @param ctx   { url, own, paycheckWritable, target (navigate) }
   * @returns {{gate:'none'|'confirm'|'person'|'refuse', why:string}}
   */
  function classify(kind, el, ctx) {
    el = el || {}; ctx = ctx || {};
    const url = ctx.url || '';
    const name = String(el.name || '').trim();
    const money = moneyPage(url);
    if (kind === 'navigate') {
      if (!allowedUrl(ctx.target, ctx.own)) return { gate: 'refuse', why: 'off_list' };
      return { gate: 'none', why: 'link' };
    }
    if (!allowedUrl(url, ctx.own)) return { gate: 'refuse', why: 'off_list' };
    if (ctx.has_password) return { gate: 'refuse', why: 'login_page' };
    if (el.secret || (kind === 'type' && SECRET.test(name))) return { gate: 'refuse', why: 'secret_field' };
    // Paycheck is for looking, unless this month's Payroll file pack is ticked — and its Upload is a person's press either way.
    if (isPaycheck(url) && !ctx.paycheckWritable && kind !== 'click') return { gate: 'refuse', why: 'paycheck_read_only' };

    if (kind === 'type') return money ? { gate: 'confirm', why: 'money_page_fill', scope: 'fill' } : { gate: 'none', why: 'text_box' };
    if (kind === 'select') {
      if (money) return { gate: 'confirm', why: 'money_page_fill', scope: 'fill' };
      return el.form_has_submit ? { gate: 'none', why: 'form_field' } : { gate: 'confirm', why: 'may_save_at_once' };
    }

    // click
    const tag = String(el.tag || '').toLowerCase(); const type = String(el.type || '').toLowerCase(); const role = String(el.role || '').toLowerCase();
    const hard = HARD.test(name);
    if (tag === 'a' && el.href && /^https?:/i.test(el.href)) {
      if (!allowedUrl(el.href, ctx.own)) return { gate: 'refuse', why: 'off_list' };
      if (/\b(delete|remove|log ?out|sign ?out|send|pay|refund|publish|approve|unsubscribe)\b/i.test(name)) return { gate: 'person', why: 'always_ask' };
      return { gate: 'none', why: 'link' };
    }
    if (isPaycheck(url) && !ctx.paycheckWritable) return { gate: 'refuse', why: 'paycheck_read_only' };
    // A tab or a drop-down opener only changes what is shown, whatever it is called ("Sign-offs", "Sent").
    if (!el.submit && (el.tablike || el.expands || role === 'tab' || tag === 'summary')) return { gate: 'none', why: 'display' };
    if (hard) return { gate: 'person', why: 'always_ask' };
    if (el.submit) {
      if (money || HARD.test(String(el.form_words || ''))) return { gate: 'person', why: money ? 'changes_money' : 'form_sends' };
      return { gate: 'confirm', why: 'submits_form' };
    }
    if (type === 'checkbox' || type === 'radio' || role === 'checkbox' || role === 'switch' || role === 'radio') {
      if (money) return { gate: 'confirm', why: 'money_page_fill', scope: 'fill' };
      return el.form_has_submit ? { gate: 'none', why: 'form_field' } : { gate: 'confirm', why: 'may_save_at_once' };
    }
    if (type === 'file') return { gate: 'person', why: 'always_ask' };
    if ((tag === 'input' && !/^(button|submit|image|reset)$/.test(type)) || tag === 'textarea' || tag === 'select') return { gate: 'none', why: 'display' };
    if (SAFE.test(name)) return { gate: 'none', why: 'display' };
    // A row in a list of like things (a thread, a child, an invoice) opens that one. Only reached when its name has
    // none of the words above, so a row of "Approve" buttons is still asked about.
    if (el.listlike && !RISK.test(name.split(' ').slice(0, 2).join(' '))) return { gate: 'none', why: 'display' };
    if (RISK.test(name)) return money ? { gate: 'person', why: 'changes_money' } : { gate: 'confirm', why: 'changes_data' };
    return { gate: 'confirm', why: 'unknown_button' };
  }

  const WHY = {
    always_ask: 'This sends, pays, deletes, publishes or signs something. That is always yours to press.',
    changes_money: 'This is a money page, and the button changes what is on it. That is always yours to press.',
    form_sends: 'This form sends something when it is saved. That is yours to press.',
    submits_form: 'This saves the form.',
    changes_data: 'This changes what is saved in Wren.',
    unknown_button: 'I cannot tell from its name what this button does.',
    may_save_at_once: 'On this page a change like this can save straight away.',
    money_page_fill: 'This is a money page. I will fill boxes in only; nothing is saved until you press the button yourself.',
    off_list: 'That site is not one I may act on. I only work on Wren and the Paycheck portal.',
    login_page: 'This page is asking for a password. I never type passwords or codes.',
    secret_field: 'That box is for a password, a code or card details. I never type into those.',
    paycheck_read_only: 'On the Paycheck portal I only look, unless this month\'s Payroll file pack is ticked.',
  };

  return { classify, allowedUrl, isPaycheck, moneyPage, logPath, hostOf, WHY, WREN_HOSTS, PAYCHECK_HOST, _re: { HARD, RISK, SAFE, MONEY_PATH, SECRET } };
});
