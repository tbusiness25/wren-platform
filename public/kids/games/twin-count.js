/* twin-count.js — Wren Kids (b608, 2026-11-20). KS1 · Mathematics · doubles, halves, near doubles.
 *
 * WHY THIS GAME. Doubling and halving are the one pair of number facts every other KS1 strategy
 * leans on: "near doubles" (6 + 7 is double 6 add 1) is how the National Curriculum expects Year 2
 * pupils to "derive and use related facts" once addition and subtraction to 20 are fluent (see
 * Bond Rally, which this game assumes). Children who know their doubles cold get a shortcut into
 * dozens of other facts for free; children who do not are stuck re-deriving everything from one.
 *
 * Halving is doubling run backwards, and the two are taught together here for the same reason
 * Bond Rally shows a bond before asking for it cold: level 1 shows two equal groups of dots side
 * by side ("3 and 3"), level 3 shows a bar split clean down the middle — the picture before the
 * number, so halving reads as "share it fairly" and not as a guess.
 *
 * Levels: 1 doubles to 10, with the picture · 2 doubles to 20, no picture ·
 *         3 halves of even numbers to 20, with the split bar · 4 doubles and halves mixed, no
 *         picture · 5 near doubles (6 + 7, 9 + 8) — the derived-fact strategy itself
 */
(function (W) {
  'use strict';
  var K = W.Kids, U = K.util;

  /* facts this child found hard, kept on the device only, newest first — same pattern as
   * Bond Rally and Tables Launch, each game keeps its own list rather than sharing a mutable
   * engine-level queue, so a wrong double in this game never bumps a wrong bond out of Bond Rally's. */
  var HARD_KEY = 'hard';
  function hardList(slug) {
    var g = K.progress.forGame(slug);
    if (!Array.isArray(g[HARD_KEY])) g[HARD_KEY] = [];
    return g[HARD_KEY];
  }
  function markHard(slug, key) {
    var h = hardList(slug), i = h.indexOf(key);
    if (i >= 0) h.splice(i, 1);
    h.unshift(key);
    if (h.length > 24) h.length = 24;
  }
  function clearHard(slug, key) {
    var h = hardList(slug), i = h.indexOf(key);
    if (i >= 0) h.splice(i, 1);
  }

  function makeFact(lvl) {
    var a;
    if (lvl === 1) { a = U.rint(1, 5); return { kind: 'double', a: a, ans: a * 2 }; }
    if (lvl === 2) { a = U.rint(6, 10); return { kind: 'double', a: a, ans: a * 2 }; }
    if (lvl === 3) { a = U.rint(1, 10) * 2; return { kind: 'half', a: a, ans: a / 2 }; }
    if (lvl === 4) {
      if (Math.random() < 0.5) { a = U.rint(1, 10); return { kind: 'double', a: a, ans: a * 2 }; }
      a = U.rint(1, 10) * 2; return { kind: 'half', a: a, ans: a / 2 };
    }
    /* level 5: near doubles. lo is always the smaller addend, so the hint can always say
     * "double the smaller one, then add one" rather than branching on which way round it fell. */
    var lo = U.rint(2, 9), hi = lo + 1;
    var swapped = Math.random() < 0.5;
    return { kind: 'near', a: swapped ? hi : lo, b: swapped ? lo : hi, lo: lo, ans: lo + hi };
  }
  function factKey(f) {
    return f.kind === 'near' ? ('near:' + f.a + ':' + f.b + ':' + f.lo) : (f.kind + ':' + f.a);
  }
  function factFromKey(k) {
    var p = k.split(':');
    if (p[0] === 'near') { var lo = +p[3]; return { kind: 'near', a: +p[1], b: +p[2], lo: lo, ans: +p[1] + +p[2] }; }
    var a = +p[1];
    return { kind: p[0], a: a, ans: p[0] === 'double' ? a * 2 : a / 2 };
  }

  /* level 1 picture: two equal groups, side by side — "3 and 3" */
  function twoGroups(n) {
    var wrap = U.el('div', 'k-tgroups');
    wrap.setAttribute('role', 'img');
    wrap.setAttribute('aria-label', n + ' and ' + n);
    wrap.style.cssText = 'display:flex;gap:22px;align-items:center;justify-content:center;margin-top:4px';
    for (var g = 0; g < 2; g++) {
      var grp = U.el('div');
      grp.style.cssText = 'display:grid;grid-template-columns:repeat(' + Math.min(5, n) + ',1fr);gap:6px';
      for (var i = 0; i < n; i++) {
        var dot = U.el('span');
        dot.style.cssText = 'width:22px;height:22px;border-radius:50%;background:var(--c-accent);display:inline-block';
        grp.appendChild(dot);
      }
      wrap.appendChild(grp);
    }
    return wrap;
  }

  /* level 3 picture: the same bar Bond Rally uses, but split clean down the middle */
  function splitBar(n) {
    var b = U.el('div', 'k-fracbar');
    b.setAttribute('role', 'img');
    b.setAttribute('aria-label', 'split into two equal groups of ' + (n / 2));
    for (var i = 0; i < n; i++) {
      var seg = U.el('i');
      if (i >= n / 2) seg.className = 'on';
      b.appendChild(seg);
    }
    return b;
  }

  K.game({
    slug: 'twin-count',
    title: 'Twin Count',
    short: 'Doubles and halves, until double 6 is as quick as 6 itself.',
    emoji: '👯',
    stage: 'ks1',
    accent: '--c-play-9',
    levels: 5,
    roundLength: 12,
    howTo: 'Double it, halve it, or add two numbers right next to each other — a quick fact every time. The ones you find hard come back round again.',
    curriculum: {
      framework: null,
      codes: [],
      nc: 'KS1 Mathematics — Year 1: add and subtract within 20, building towards fluent recall (doubling and halving to 10 is standard non-statutory guidance for this). Year 2: "recall and use addition and subtraction facts to 20 fluently, and derive and use related facts up to 100" — near-doubles (6 + 7 is double 6 add 1) is the core derived-fact strategy the curriculum expects.',
      plain: 'Doubles and halves to 20, and near-doubles as a derived-fact strategy (National Curriculum KS1 Mathematics: Number — addition and subtraction).',
      obs: 'A child who knows their doubles cold has a shortcut into dozens of other facts. Worth asking "how did you work that out?" when they get a near-double right — the strategy is the thing worth noticing, not just the answer.'
    },

    turn: function (api) {
      var lvl = Math.min(5, api.level);
      var hard = hardList(api.slug);
      var f = (hard.length && Math.random() < 0.34) ? factFromKey(U.pick(hard.slice(0, 8))) : makeFact(lvl);
      var key = factKey(f);

      var focus = U.el('div', 'k-focus-card');
      var eq = U.el('span', 'k-sum-eq');
      var question;
      if (f.kind === 'double') { eq.textContent = 'Double ' + f.a + ' ='; question = 'What is double ' + f.a + '?'; }
      else if (f.kind === 'half') { eq.textContent = 'Half of ' + f.a + ' ='; question = 'What is half of ' + f.a + '?'; }
      else { eq.textContent = f.a + ' + ' + f.b + ' ='; question = 'What is ' + f.a + ' add ' + f.b + '?'; }
      focus.appendChild(eq);
      var box = U.el('div', 'k-answer-box', '?');
      focus.appendChild(box);
      api.el.appendChild(focus);

      if (lvl === 1 && f.kind === 'double') api.el.appendChild(twoGroups(f.a));
      else if (lvl === 3 && f.kind === 'half') api.el.appendChild(splitBar(f.a));

      var tiles = U.el('div', 'k-tiles');
      api.el.appendChild(tiles);
      api.ask(question);

      var options = U.shuffle([f.ans].concat(U.near(f.ans, 3, 0, Math.max(20, f.ans + 6))));
      options.forEach(function (v) {
        var t = api.tile(String(v), function (node) {
          api.lock();
          Array.prototype.forEach.call(tiles.querySelectorAll('.k-tile'), function (b) { b.disabled = true; });
          box.textContent = String(v);
          if (v === f.ans) {
            clearHard(api.slug, key);
            api.correct({ node: node });
          } else {
            markHard(api.slug, key);
            box.textContent = String(f.ans);
            var right = null;
            Array.prototype.forEach.call(tiles.querySelectorAll('.k-tile'), function (b) {
              if (b.textContent === String(f.ans)) right = b;
            });
            var hint = f.kind === 'double' ? ('Double ' + f.a + ' is ' + f.a + ' and ' + f.a + ' — that is ' + f.ans + '.')
                     : f.kind === 'half' ? ('Half of ' + f.a + ' is ' + f.ans + ' — share it into two equal groups.')
                     : (f.a + ' + ' + f.b + ' is double ' + f.lo + ' (' + (f.lo * 2) + ') add 1, which is ' + f.ans + '.');
            api.wrong({ node: node, reveal: right, hint: hint });
          }
        }, { cls: 'big', aria: String(v) });
        tiles.appendChild(t);
      });
    }
  });
})(window);
