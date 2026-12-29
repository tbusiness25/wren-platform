/* wren-trip-card.js (28 Dec 2026): what a family reads about a trip, drawn once.
 * The parents' app draws it for the family; Roost draws the same thing before a manager sends it, so the two cannot differ.
 * Colours come from the page: set --tc-ink, --tc-soft, --tc-line, --tc-card, --tc-accent, --tc-fill on an ancestor.
 *   WrenTripCard.details(shown)          the trip, in the words the server froze or will freeze (src/lib/trip-consent.js shownFor)
 *   WrenTripCard.question(shown, opts)   "Can Ada go on this trip?" with the note box and the two buttons; opts.id makes the ids unique,
 *                                        opts.off = a picture of it, nothing can be pressed */
(function () {
  'use strict';
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function css() {
    if (document.querySelector('style[data-tc]')) return;
    var s = document.createElement('style'); s.setAttribute('data-tc', '1');
    // yes and no look the same on purpose: neither answer is the one we are hoping for
    s.textContent =
      '.tc{background:var(--tc-card);border:1px solid var(--tc-line);border-radius:14px;padding:16px;color:var(--tc-ink);text-align:left}' +
      '.tc-t{font-size:1.15rem;line-height:1.3;font-weight:800;margin:0;color:var(--tc-ink);overflow-wrap:anywhere}' +
      '.tc-w{font-size:.95rem;line-height:1.6;margin:8px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--tc-ink)}' +
      '.tc-f{margin:12px 0 0;display:grid;gap:0}' +
      '.tc-f div{display:grid;grid-template-columns:112px 1fr;gap:10px;padding:8px 0;border-top:1px solid var(--tc-line)}' +
      '.tc-f dt{font-size:.85rem;color:var(--tc-soft);line-height:1.5}' +
      '.tc-f dd{margin:0;font-size:.95rem;font-weight:700;line-height:1.45;overflow-wrap:anywhere;white-space:pre-wrap;color:var(--tc-ink)}' +
      '.tc-q{border-top:1px solid var(--tc-line);margin-top:6px;padding-top:14px}' +
      '.tc-q h3{font-size:1.05rem;line-height:1.35;font-weight:800;margin:0;color:var(--tc-ink);overflow-wrap:anywhere}' +
      '.tc-n{list-style:none;margin:8px 0 0;padding:0}' +
      '.tc-n li{font-size:.86rem;line-height:1.5;color:var(--tc-soft);margin:0 0 4px}' +
      '.tc-l{display:block;font-size:.86rem;font-weight:800;margin:14px 0 5px;color:var(--tc-ink)}' +
      '.tc-l span{font-weight:400;color:var(--tc-soft)}' +
      '.tc-i{width:100%;min-height:48px;padding:10px 12px;border:1.5px solid var(--tc-line);border-radius:12px;background:var(--tc-card);color:var(--tc-ink);font:600 16px/1.4 Nunito,system-ui,sans-serif;box-sizing:border-box}' +
      'textarea.tc-i{min-height:72px;resize:vertical;font-weight:400}' +
      '.tc-who{border:0;padding:0;margin:14px 0 0}.tc-who legend{font-size:.86rem;font-weight:800;padding:0;color:var(--tc-ink)}' +
      '.tc-who label{display:flex;align-items:center;gap:10px;min-height:44px;font-size:.95rem;cursor:pointer}.tc-who input{width:22px;height:22px;accent-color:var(--tc-fill);margin:0}' +
      '.tc-b{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px}' +
      '.tc-btn{min-height:52px;padding:8px 12px;border-radius:12px;border:1.5px solid var(--tc-fill);font:800 .98rem/1.25 Nunito,system-ui,sans-serif;cursor:pointer;background:var(--tc-card);color:var(--tc-accent)}' +
      '.tc-btn:focus-visible,.tc-i:focus-visible,.tc-who input:focus-visible{outline:3px solid var(--tc-focus,#f0a050);outline-offset:2px}' +
      '.tc-btn:disabled{cursor:default;opacity:.6}.tc-off .tc-btn:disabled,.tc-off .tc-i:disabled{opacity:1}' +
      '@media(max-width:360px){.tc-f div{grid-template-columns:1fr;gap:0}.tc-b{grid-template-columns:1fr}}';
    document.head.appendChild(s);
  }
  function details(sh) {
    css();
    return '<h2 class="tc-t">' + esc(sh.title) + '</h2>' + (sh.words ? '<p class="tc-w">' + esc(sh.words) + '</p>' : '') +
      '<dl class="tc-f">' + sh.lines.map(function (l) { return '<div><dt>' + esc(l.label) + '</dt><dd>' + esc(l.text) + '</dd></div>'; }).join('') + '</dl>';
  }
  function question(sh, o) {
    css(); o = o || {};
    var id = o.id || 'tc', off = o.off ? ' disabled' : '', names = o.names || [];
    var who = names.length > 1
      ? '<fieldset class="tc-who"><legend>Who is answering?</legend>' + names.map(function (n, i) { return '<label><input type="radio" name="' + id + '-who" value="' + esc(n.ref) + '"' + (o.who === n.ref ? ' checked' : '') + off + '>' + esc(n.name) + '</label>'; }).join('') + '</fieldset>'
      : (!names.length && !o.off ? '<label class="tc-l" for="' + id + '-name">Your name</label><input class="tc-i" id="' + id + '-name" maxlength="80" autocomplete="name" value="' + esc(o.name || '') + '">' : '');
    return '<div class="tc-q' + (o.off ? ' tc-off' : '') + '"><h3 id="' + id + '-q">' + esc(sh.question) + '</h3>' +
      '<ul class="tc-n">' + sh.notes.map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') + '</ul>' + who +
      '<label class="tc-l" for="' + id + '-note">Anything we should know? <span>If you like. The staff on the trip can read this.</span></label>' +
      '<textarea class="tc-i" id="' + id + '-note" maxlength="500" rows="2"' + off + '>' + esc(o.note || '') + '</textarea>' +
      '<div class="tc-b" role="group" aria-labelledby="' + id + '-q"><button type="button" class="tc-btn" data-tc-answer="yes"' + off + '>Yes, ' + esc(sh.child) + ' can go</button>' +
      '<button type="button" class="tc-btn" data-tc-answer="no"' + off + '>No, ' + esc(sh.child) + ' will not go</button></div></div>';
  }
  window.WrenTripCard = { details: details, question: question, esc: esc };
})();
