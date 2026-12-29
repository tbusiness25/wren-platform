/* wren-agent.js — b677 (2026-11-30). The browser side of "do it for me": the loop that looks at the page, asks the
 * Wren server for ONE next step, checks the gate for it, does it, and goes round again.
 *
 * Shared, like the chat: Roost /assistant.html runs it against its work pane; build.js copies it into the Chrome
 * side panel, which runs it against the tab you are on. It talks ONLY to the Wren server (POST
 * /api/assistant-browser/agent-step). There is no model address here.
 *
 * ── WHAT THIS FILE WILL NOT DO, WHATEVER THE MODEL OR THE SERVER ASKS ───────────────────────────────────────────
 *  1. Act on a page that is not Wren (or the Paycheck portal). The list is fixed in wren-agent-policy.js.
 *  2. Press anything that sends, pays, deletes, publishes, signs or changes money. It rings the button on the
 *     page, says so, and leaves it for the person. There is no "yes" that makes it press one of these.
 *  3. Press any other button that saves or that it cannot place, without a Confirm card and a yes.
 *  4. Type into a password, code or card box, or act at all on a page showing a password box.
 * The gate is worked out HERE from the element as it is at the moment of acting (host.describe), and the stricter
 * of that and the server's view wins. Stop ends the task: no further step runs after it.
 *
 * host (the page it drives):
 *   own                       the Wren server's host name
 *   observe() → page          wrenAgent('observe')
 *   describe(ref) → element   wrenAgent('describe')
 *   act(kind, ref, payload)   wrenAgent('act')
 *   highlight(ref)            wrenAgent('highlight')
 *   table(index)              wrenAgent('table')
 *   navigate(url) → {url}     go there and wait for it
 *   settle()                  wait for the page to finish changing
 *   screenshot() → base64     optional (the side panel has it; the Roost work pane does not)
 * ui:
 *   step({n,label,thought,state,note})   show a step line
 *   confirm(card) → Promise<boolean>      a Confirm card
 *   handOver(card)                        a "yours to press" card
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./wren-agent-policy.js'));
  else root.WrenAgent = factory(root.WrenAgentPolicy);
})(typeof self !== 'undefined' ? self : this, function (policy) {
  'use strict';
  const ORDER = { none: 0, confirm: 1, person: 2, refuse: 3 };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const short = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

  /** A page that never answers must not hang the task: every call into the page has a time limit. */
  const within = (p, ms, what) => Promise.race([Promise.resolve(p), new Promise((_, rej) => setTimeout(() => rej(new Error(what || 'The page did not answer in time.')), ms))]);
  function guarded(h) {
    const g = { own: h.own, canOpen: h.canOpen ? (u) => h.canOpen(u) : null };
    g.observe = () => within(h.observe(), 15000);
    g.describe = (ref) => within(h.describe(ref), 10000);
    g.act = (k, ref, payload) => within(h.act(k, ref, payload), 15000);
    g.highlight = (ref) => within(h.highlight(ref), 8000);
    g.table = (i) => within(h.table(i), 15000);
    g.navigate = (url) => within(h.navigate(url), 30000, 'The page took too long to open.');
    g.settle = () => within(h.settle(), 15000).catch(() => {});
    if (h.screenshot) g.screenshot = () => within(h.screenshot(), 15000).catch(() => null);
    return g;
  }

  function WrenAgent(opts) {
    this.post = opts.post;            // (path, body) → Promise<json>; throws Error(message) on a refusal
    this.host = guarded(opts.host);
    this.ui = opts.ui;
    this.surface = opts.surface || 'extension';
    this.runId = null; this.stopped = false; this.fillOk = new Set(); this.times = [];
  }
  const P = WrenAgent.prototype;

  P.stop = function () {
    this.stopped = true;
    if (this.runId) this.post('/agent-step/stop', { run_id: this.runId }).catch(() => {});
  };

  /** Run one task to the end. Resolves {state:'done'|'ask'|'stopped'|'error', answer, steps, times}. */
  P.run = async function (task, extra) {
    this.stopped = false; this.runId = null; this.fillOk = new Set(); this.times = [];
    let page = await this.look();
    let body = Object.assign({ task: task, surface: this.surface, page: page }, extra || {});
    for (;;) {
      let res;
      try { res = await this.post('/agent-step', body); }
      catch (e) { return { state: this.stopped ? 'stopped' : 'error', answer: this.stopped ? 'Stopped.' : (e.message || 'Wren did not answer.'), times: this.times }; }
      this.runId = res.run_id || this.runId;
      (res.server_steps || []).forEach((s) => this.ui.step({ n: s.n, label: s.label, thought: s.thought, state: s.ok ? 'done' : 'failed', note: s.note }));
      if (res.state !== 'act') { this.runId = null; res.times = this.times; return res; }
      const a = res.action;
      this.ui.step({ n: a.n, label: a.label, thought: a.thought, state: 'running' });
      const t0 = Date.now();
      let out;
      if (this.stopped) out = { outcome: 'stopped', error: 'The manager pressed Stop.' };
      else { try { out = await this.perform(a); } catch (e) { out = { outcome: 'failed', error: short(e && e.message, 200) || 'The page step failed.' }; } }
      out.ms = Date.now() - t0;
      const bad = out.outcome !== 'done' && out.outcome !== 'done_confirmed';
      this.ui.step({ n: a.n, label: a.label, thought: a.thought, state: out.outcome === 'handed_over' ? 'waiting' : bad ? 'failed' : 'done',
        note: out.outcome === 'handed_over' ? 'left for you to press' : out.outcome === 'declined' ? 'you said no' : bad ? out.error : (out.confirmed ? 'confirmed by you' : undefined) });
      this.times.push({ n: a.n, action: a.name, model_ms: res.ms && res.ms.model, server_ms: res.ms && res.ms.total, page_ms: out.ms });
      const image = out.image_b64; const table = out.table; delete out.image_b64; delete out.table;
      if (this.stopped) { body = { run_id: this.runId, stop: true, last: out, page: null }; continue; }
      page = await this.look(a.name === 'navigate' || a.name === 'click' || a.name === 'wait');
      body = { run_id: this.runId, page: page, last: out, image_b64: image, table: table };
    }
  };

  /** What the page looks like now. After a step that can load something, look twice and wait until it stops changing. */
  P.look = async function (mayBeLoading) {
    let prev = null;
    for (let i = 0; i < 6; i++) {
      let p = null;
      try { p = await this.host.observe(); } catch (_) { p = null; /* the page is mid-load */ }
      if (p && p.url) {
        const sig = p.url + '|' + (p.elements || []).length + '|' + String(p.text || '').length;
        if (!mayBeLoading || (sig === prev && (!p.busy || i >= 4))) return p;   // stable, and not showing "loading" (give that up to ~3 s)
        prev = sig; await sleep(600); continue;
      }
      await sleep(700);
    }
    try { return await this.host.observe(); } catch (_) { return null; }
  };

  /** Do one step, behind its gate. */
  P.perform = async function (a) {
    const h = this.host; const own = h.own;
    if (a.name === 'wait') { await sleep(a.short ? 900 : 2000); return { outcome: 'done' }; }
    if (a.name === 'scroll') { const r = await h.act('scroll', 0, a.direction || 'down'); return r && r.ok ? { outcome: 'done', note: r.at_bottom ? 'that is the bottom of the page' : undefined } : { outcome: 'failed', error: 'The page did not scroll.' }; }
    if (a.name === 'read_table') { const t = await h.table(a.index || 0); return t && t.ok ? { outcome: 'done', table: { headers: t.headers, rows: t.rows } } : { outcome: 'failed', error: (t && t.error) || 'I could not read a table.' }; }
    if (a.name === 'look') {
      if (!h.screenshot) return { outcome: 'failed', error: 'I cannot take a picture here. Use the text of the page.' };
      const img = await h.screenshot();
      return img ? { outcome: 'done', image_b64: img } : { outcome: 'failed', error: 'I could not take a picture of the page.' };
    }
    if (a.name === 'navigate') {
      if (!policy.allowedUrl(a.url, own) || (h.canOpen && !h.canOpen(a.url))) return { outcome: 'blocked_site', gate: 'refuse', error: h.canOpen && policy.allowedUrl(a.url, own) ? 'I can only open this Wren\'s own pages here. Use the Chrome side panel for that one.' : policy.WHY.off_list };
      const r = await h.navigate(a.url);
      return { outcome: 'done', url: r && r.url, note: r && r.url && policy.logPath(r.url) !== policy.logPath(a.url) ? 'the page sent me on to ' + short(r.url, 120) : undefined };
    }
    if (a.name !== 'click' && a.name !== 'type' && a.name !== 'select') return { outcome: 'failed', error: 'I do not have that step.' };

    const d = await h.describe(a.ref);
    if (!d) return { outcome: 'failed', error: 'The page did not answer.' };
    const ctx = { url: d.url, own: own, has_password: !!d.has_password, paycheckWritable: a.paycheck_writable === true };
    if (!d.found) {
      if (d.has_password) return { outcome: 'needs_login', gate: 'refuse', error: policy.WHY.login_page, url: d.url };
      return { outcome: 'failed', error: 'There is no item ' + a.ref + ' on the page now.', url: d.url };
    }
    let g = policy.classify(a.name, d, ctx);
    if (a.gate && ORDER[a.gate] > ORDER[g.gate]) g = { gate: a.gate, why: a.gate_why || g.why };   // the stricter view wins
    const name = d.name || 'this button';
    const why = policy.WHY[g.why] || '';

    if (g.gate === 'refuse') {
      const outcome = g.why === 'login_page' ? 'needs_login' : g.why === 'secret_field' ? 'refused_secret' : g.why === 'off_list' ? 'blocked_site' : 'refused';
      if (outcome === 'needs_login' || outcome === 'refused_secret') this.ui.handOver({ kicker: 'Yours to do', title: outcome === 'needs_login' ? 'This page is asking for a password' : '"' + short(name, 60) + '" is a password, code or card box', why: why, page: d.url });
      return { outcome: outcome, gate: 'refuse', error: why, url: d.url };
    }
    if (g.gate === 'person') {
      try { await h.highlight(a.ref); } catch (_) { /* the card still says which */ }
      this.ui.handOver({ kicker: 'Yours to press', title: 'Press "' + short(name, 60) + '" yourself', why: why, page: d.url, note: 'I have ringed it on the page. I will not press it.' });
      return { outcome: 'handed_over', gate: 'person', url: d.url };
    }
    let confirmed = false;
    if (g.gate === 'confirm') {
      const scope = g.scope === 'fill' || g.why === 'money_page_fill' ? 'fill|' + policy.logPath(d.url) : null;
      if (!scope || !this.fillOk.has(scope)) {
        const yes = await this.ui.confirm(scope
          ? { kicker: 'Confirm before I fill this in', title: 'Fill in boxes on this money page?', facts: [['Page', d.url], ['First box', short(name, 80)]], effect: why, confirmLabel: 'Yes, fill the boxes in', cancelLabel: 'Don\'t' }
          : { kicker: 'Confirm before I press it', title: (a.name === 'click' ? 'Press "' : a.name === 'select' ? 'Change "' : 'Type into "') + short(name, 60) + '"',
            facts: [['On page', d.url], a.thought ? ['Why', short(a.thought, 200)] : null].filter(Boolean),
            effect: why + ' Nothing is pressed until you confirm. If you are not sure, say no and look at the page yourself.', confirmLabel: 'Yes, ' + (a.name === 'click' ? 'press' : 'change') + ' "' + short(name, 28) + '"', cancelLabel: 'Don\'t do it' });
        if (this.stopped) return { outcome: 'stopped', error: 'The manager pressed Stop.', gate: 'confirm', url: d.url };
        if (!yes) return { outcome: 'declined', gate: 'confirm', url: d.url };
        confirmed = true; if (scope) this.fillOk.add(scope);
      }
    }
    const r = await h.act(a.name, a.ref, a.name === 'click' ? undefined : String(a.text == null ? '' : a.text));
    if (!r || r.error) return { outcome: r && r.refused === 'secret_field' ? 'refused_secret' : 'failed', error: (r && r.error) || 'That did not work.', gate: g.gate, url: d.url };
    if (a.name === 'click') await h.settle();
    return { outcome: confirmed ? 'done_confirmed' : 'done', confirmed: confirmed, gate: g.gate, url: d.url, note: r.note || (r.chosen ? 'chose ' + short(r.chosen, 60) : undefined) };
  };

  /** "do it for me", "can you do that for me" … → true. The chat uses this to route a message to the agent. */
  WrenAgent.isDoIt = function (text) { return /^\s*(please\s+)?((can|could|would) you\s+)?(just\s+)?do (it|this|that)( for me)?( please)?[.!]?\s*$/i.test(String(text || '')); };
  WrenAgent.stripDoIt = function (text) { return String(text || '').replace(/^\s*(please\s+)?do (it|this|that)?\s*for me\s*[:,\-–]?\s*/i, '').trim(); };
  return WrenAgent;
});
