/* wren-trip-consent.js (28 Dec 2026): who may go on a trip. One copy for Roost (the trip page) and the tablets (Trips today, on the register).
 *   WrenTrips.list(board)                 "May go" and "May not go", one line for each child, with who said so
 *   WrenTrips.wire(root, board, done)     makes the "Write down an answer" buttons inside root work; done(newBoard) after a save
 *   WrenTrips.dialog({title, html, wide}) a pop-up that keeps the keyboard inside it: { el, close }
 * Everything is decided by the server (src/lib/trip-consent.js). Needs Wren.api and the --c-* colours. */
(function () {
  'use strict';
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  var TONE = { yes: 'ok', no: 'danger', not_agreed: 'danger', ask_again: 'warn', not_answered: 'warn', not_asked: 'warn' };
  function css() {
    if (document.querySelector('style[data-wtc]')) return;
    var s = document.createElement('style'); s.setAttribute('data-wtc', '1');
    s.textContent =
      '.wtc-g{margin:0 0 14px}.wtc-g h4{font-size:.95rem;margin:0 0 6px;color:var(--c-text);font-weight:800}' +
      '.wtc-l{list-style:none;margin:0;padding:0;border:1px solid var(--c-border);border-radius:12px;overflow:hidden}' +
      '.wtc-l li{padding:10px 12px;border-top:1px solid var(--c-border);background:var(--c-surface-solid,var(--c-surface));display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center}.wtc-l li:first-child{border-top:0}' +
      '.wtc-m{flex:1 1 190px;min-width:0}.wtc-n{font-weight:700;color:var(--c-text);font-size:.95rem;overflow-wrap:anywhere}.wtc-s{font-size:.82rem;line-height:1.45;color:var(--c-muted);overflow-wrap:anywhere}' +
      '.wtc-p{display:inline-block;border-radius:99px;padding:4px 11px;font-size:.8rem;font-weight:800;color:var(--c-text);border:1.5px solid}' +
      '.wtc-ok{border-color:var(--c-ok);background:color-mix(in srgb,var(--c-ok) 18%,transparent)}.wtc-warn{border-color:var(--c-warn);background:color-mix(in srgb,var(--c-warn) 18%,transparent)}.wtc-danger{border-color:var(--c-danger);background:color-mix(in srgb,var(--c-danger) 18%,transparent)}' +
      '.wtc-b{min-height:44px;padding:8px 14px;border-radius:10px;border:1px solid var(--c-border-strong,var(--c-border));background:var(--c-surface-2,var(--c-surface));color:var(--c-text);font-weight:700;font-size:.88rem;line-height:1.25;font-family:inherit;cursor:pointer}' +
      '.wtc-b.wtc-main{background:var(--c-blue);border-color:var(--c-blue);color:var(--c-on-blue)}.wtc-b:disabled{opacity:.55;cursor:default}.wtc-b:focus-visible,.wtc-d input:focus-visible,.wtc-d textarea:focus-visible{outline:3px solid var(--c-focus,var(--c-blue));outline-offset:2px}' +
      '.wtc-o{position:fixed;inset:0;background:var(--c-scrim,rgba(0,0,0,.6));z-index:3000;display:flex;align-items:center;justify-content:center;padding:12px}' +
      '.wtc-d{background:var(--c-surface-solid,var(--c-bg));color:var(--c-text);border:1px solid var(--c-border);border-radius:16px;width:100%;max-width:480px;max-height:calc(100vh - 24px);max-height:calc(100dvh - 24px);overflow-y:auto;padding:18px}.wtc-d.wtc-wide{max-width:640px}' +
      '.wtc-o .wtc-d:focus,.wtc-o .wtc-d:focus-visible{outline:none!important;border-radius:16px!important}.wtc-d h3{margin:0 0 4px;font-size:1.08rem;line-height:1.35;color:var(--c-text)}.wtc-d fieldset{border:0;padding:0;margin:14px 0 0}.wtc-d legend,.wtc-lab{display:block;font-size:.85rem;font-weight:800;padding:0;margin:0 0 4px;color:var(--c-text)}.wtc-lab{margin-top:14px}.wtc-lab span{font-weight:400;color:var(--c-muted)}' +
      '.wtc-r{display:flex;align-items:center;gap:10px;min-height:44px;font-size:.95rem;cursor:pointer;color:var(--c-text);overflow-wrap:anywhere}.wtc-r input{width:22px;height:22px;margin:0;flex:0 0 auto;accent-color:var(--c-blue)}' +
      '.wtc-i{width:100%;box-sizing:border-box;min-height:44px;padding:9px 12px;border-radius:10px;border:1.5px solid var(--c-border-strong,var(--c-border));background:var(--c-bg);color:var(--c-text);font-weight:400;font-size:16px;line-height:1.4;font-family:inherit}' +
      '.wtc-a{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}.wtc-e{margin-top:12px;font-size:.88rem;line-height:1.5;color:var(--c-text);border-left:3px solid var(--c-danger);background:color-mix(in srgb,var(--c-danger) 12%,transparent);border-radius:8px;padding:9px 11px}.wtc-e:empty{display:none}';
    document.head.appendChild(s);
  }
  function when(iso) { try { return new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }).replace(/,/g, ''); } catch (e) { return ''; } }
  function pill(k) { return '<span class="wtc-p wtc-' + (TONE[k.state] || 'warn') + '">' + esc(k.label) + '</span>'; }

  function line(k, open) {
    var h = '<li><div class="wtc-m"><div class="wtc-n">' + esc(k.name) + (k.room ? ' <span class="wtc-s" style="font-weight:400">' + esc(k.room) + '</span>' : '') + '</div>';
    if (k.why) h += '<div class="wtc-s">' + esc(k.why) + '</div>';
    k.answers.forEach(function (a) {
      h += '<div class="wtc-s">' + (a.counts ? '' : 'Before the change: ') + esc(a.name) + ' said ' + a.answer + ' ' + esc(a.how) + ', ' + esc(when(a.at)) + (a.took_by ? ', taken by ' + esc(a.took_by) : '') + '.' + '</div>';
      if (a.note) h += '<div class="wtc-s" style="color:var(--c-text)">Note: ' + esc(a.note) + '</div>';
    });
    if (k.standing_no && k.state !== 'not_agreed') h += '<div class="wtc-s">This family has said no to outings in general.</div>';
    if (k.has_app === false && k.state !== 'yes' && k.state !== 'no') h += '<div class="wtc-s">Nobody in this family uses the app: ask them yourself.</div>';
    h += '</div>' + pill(k);
    if (open) h += '<button type="button" class="wtc-b" data-wtc-rec="' + k.id + '" aria-label="Write down an answer for ' + esc(k.name) + '">Write down an answer</button>';
    return h + '</li>';
  }
  function list(b) {
    css();
    var open = !b.trip.cancelled && !b.trip.is_over, yes = b.children.filter(function (k) { return k.state === 'yes'; }), not = b.children.filter(function (k) { return k.state !== 'yes'; });
    if (!b.children.length) return '<p class="wtc-s">No children have been chosen for this trip yet.</p>';
    function group(t, l) { return l.length ? '<div class="wtc-g"><h4>' + t + ': ' + l.length + '</h4><ul class="wtc-l">' + l.map(function (k) { return line(k, open); }).join('') + '</ul></div>' : ''; }
    return group('May go', yes) + group(yes.length ? 'May not go' : 'May not go yet', not);
  }

  function dialog(o) {
    css();
    var from = document.activeElement, w = document.createElement('div'); w.className = 'wtc-o';
    w.innerHTML = '<div class="wtc-d' + (o.wide ? ' wtc-wide' : '') + '" role="dialog" aria-modal="true" aria-labelledby="wtc-dt" tabindex="-1"><h3 id="wtc-dt">' + esc(o.title) + '</h3>' + o.html + '</div>';
    document.body.appendChild(w);
    var d = w.firstChild;
    function close() { w.remove(); document.removeEventListener('keydown', keys, true); if (from && from.isConnected && from.focus) from.focus(); if (o.onClose) o.onClose(); }
    function keys(e) {
      if (document.querySelectorAll('.wtc-o').length && document.querySelectorAll('.wtc-o')[document.querySelectorAll('.wtc-o').length - 1] !== w) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
      if (e.key !== 'Tab') return;
      var f = [].filter.call(d.querySelectorAll('button,input,textarea,select,a[href]'), function (x) { return !x.disabled && x.offsetParent !== null; });
      if (!f.length) { e.preventDefault(); d.focus(); return; }
      if (e.shiftKey && (document.activeElement === f[0] || document.activeElement === d)) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
    }
    document.addEventListener('keydown', keys, true);
    w.addEventListener('click', function (e) { e.stopPropagation(); if (e.target === w && !o.keep) close(); if (e.target.closest('[data-wtc-close]')) close(); });
    d.focus();
    return { el: d, close: close };
  }

  function record(tripId, kid, done) {
    Wren.api('/api/outings/' + tripId + '/consent/people/' + kid.id).then(function (people) {
      function radios(name, legend, opts) { return '<fieldset><legend>' + legend + '</legend>' + opts.map(function (o) { return '<label class="wtc-r"><input type="radio" name="' + name + '" value="' + esc(o[0]) + '">' + esc(o[1]) + '</label>'; }).join('') + '</fieldset>'; }
      var d = dialog({ title: 'Write down an answer for ' + kid.first_name, keep: true, html:
        '<p class="wtc-s" style="margin:0">Only what the family has told you, on paper, by phone or in person. Your name and the time are kept with it.</p>' +
        radios('wtc-ans', 'What did they say?', [['yes', 'Yes, ' + kid.first_name + ' can go'], ['no', 'No, ' + kid.first_name + ' will not go']]) +
        radios('wtc-who', 'Who told you?', people.map(function (p) { return [p.ref, p.name]; }).concat([['other', 'Somebody else with parental responsibility']])) +
        '<div data-other hidden><label class="wtc-lab" for="wtc-oth">Their name</label><input class="wtc-i" id="wtc-oth" maxlength="80" autocomplete="off"></div>' +
        radios('wtc-how', 'How did they tell you?', [['in_person', 'In person'], ['phone', 'By phone'], ['paper', 'On paper']]) +
        '<label class="wtc-lab" for="wtc-note">Anything to add? <span>If you like. The staff on the trip can read this.</span></label><textarea class="wtc-i" id="wtc-note" rows="2" maxlength="500"></textarea>' +
        '<div class="wtc-e" role="alert"></div><div class="wtc-a"><button type="button" class="wtc-b wtc-main" data-save>Save the answer</button><button type="button" class="wtc-b" data-wtc-close>Cancel</button></div>' });
      var q = function (s) { return d.el.querySelector(s); }, val = function (n) { var x = q('input[name=' + n + ']:checked'); return x ? x.value : ''; };
      d.el.addEventListener('change', function () { q('[data-other]').hidden = val('wtc-who') !== 'other'; });
      q('[data-save]').addEventListener('click', function () {
        var btn = this, err = q('.wtc-e'); err.textContent = '';
        var need = !val('wtc-ans') ? 'Choose yes or no.' : !val('wtc-who') ? 'Say who told you.' : val('wtc-who') === 'other' && q('#wtc-oth').value.trim().length < 2 ? 'Type their name.' : !val('wtc-how') ? 'Say how they told you.' : '';
        if (need) { err.textContent = need; return; }
        btn.disabled = true;
        Wren.api('/api/outings/' + tripId + '/consent/record', { method: 'POST', body: { child_id: kid.id, answer: val('wtc-ans'), who: val('wtc-who'), other_name: q('#wtc-oth').value, method: val('wtc-how'), note: q('#wtc-note').value } })
          .then(function (r) { d.close(); if (Wren.toast) Wren.toast('Answer saved', 'success'); done(r.board); })
          .catch(function (e) { btn.disabled = false; err.textContent = (e && e.error) || 'That did not save. Please try again.'; });
      });
    }).catch(function (e) { if (Wren.toast) Wren.toast((e && e.error) || 'Could not open that. Please try again.', 'error'); });
  }
  function wire(root, board, done) {
    root.querySelectorAll('[data-wtc-rec]').forEach(function (b) {
      b.addEventListener('click', function (e) {
        e.stopPropagation();
        var id = Number(b.getAttribute('data-wtc-rec')), kid = board.children.filter(function (k) { return k.id === id; })[0];
        if (kid) record(board.trip.id, kid, done);
      });
    });
  }
  /** "8 yes, 1 no, 2 not answered" */
  function counts(c) {
    var w = [['yes', 'yes'], ['no', 'no'], ['not_agreed', 'not agreed'], ['ask_again', 'to ask again'], ['not_answered', 'not answered'], ['not_asked', 'not asked']];
    return w.filter(function (x) { return c[x[0]]; }).map(function (x) { return c[x[0]] + ' ' + x[1]; }).join(', ') || 'nobody chosen yet';
  }
  window.WrenTrips = { list: list, wire: wire, dialog: dialog, counts: counts, css: css, esc: esc };
})();
