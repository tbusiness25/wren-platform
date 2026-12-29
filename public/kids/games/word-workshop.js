/* word-workshop.js — Wren Kids (b608, 2026-11-20). KS1/KS2 · English · spelling production.
 *
 * WHY THIS GAME. Spell Spotter (b507) is recognition: read a sentence, pick the right spelling
 * from near-misses. That is one legitimate way in, but it is not the same skill as PRODUCING a
 * spelling from nothing — which is what a spelling test, and real writing, actually asks for. This
 * game is the production half: four classic, named strategies, original art and names throughout
 * (no third-party product's names, characters or look anywhere):
 *
 *   missing letters         — a word shown with one letter gone; pick it from four
 *   unscramble               — the letters of a word, out of order; put them back
 *   listen and spell          — hear the word (no text shown at all); type what you hear
 *   look, say, cover, write, check — the classic strategy, done as a timed sequence on screen
 *
 * The level ladder (1-5) steps through these four in order of how much support they give, then
 * level 5 mixes all four at the hardest word list — the same shape as every other Wren Kids game.
 *
 * WORD SOURCE. Two sources, resolved client-side, never duplicating Spell Spotter's Y1/Y2 bank:
 *   - Staff mode with an active weekly list (set by a practitioner via PUT /api/kids-games/
 *     spelling-list — see the kids-games.html card): that list is used at EVERY level, so the
 *     same week's words get drilled four different ways across a round.
 *   - Otherwise: content/spelling-lists.json, the DfE National Curriculum Appendix 1 word lists
 *     (Y1/Y2 common exception words, and the Y3/4 and Y5/6 statutory 100-word lists), fetched once
 *     and cached by the service worker — so AT HOME this still works with no network at all, and
 *     no child-specific data is ever read or sent (home talks to nothing, same as every other game).
 */
(function (W) {
  'use strict';
  var K = W.Kids, U = K.util;

  /* a tiny safety net for the one turn that might fire before the fetch below resolves (or if it
   * fails) — never the whole word bank, just enough that the game is never stuck with zero words */
  var FALLBACK = {
    y1: ['said', 'they', 'was', 'come', 'school', 'friend', 'once', 'house'],
    y2: ['because', 'every', 'beautiful', 'people', 'again', 'water', 'climb'],
    y34: ['believe', 'different', 'special', 'important', 'surprise', 'library'],
    y56: ['necessary', 'available', 'government', 'definite', 'environment']
  };
  var DEFAULT_LISTS = null;
  fetch('content/spelling-lists.json', { cache: 'force-cache' })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (d) { if (d && d.lists) DEFAULT_LISTS = d.lists; })
    .catch(function () { /* FALLBACK carries the game until the next load */ });

  /* staff mode only: this week's list, if a practitioner has set one. Never fetched at home. */
  var STAFF_WORDS = null;
  if (K.staff.on) {
    K.staff.get('/api/kids-games/spelling-list').then(function (d) {
      if (d && Array.isArray(d.words) && d.words.length) STAFF_WORDS = d.words.map(String);
    });
  }

  function pool(lvl) {
    if (STAFF_WORDS && STAFF_WORDS.length) return STAFF_WORDS;
    var L = DEFAULT_LISTS || FALLBACK;
    if (lvl <= 1) return L.y1 || FALLBACK.y1;
    if (lvl === 2) return (L.y1 || FALLBACK.y1).concat(L.y2 || FALLBACK.y2);
    if (lvl === 3) return L.y2 || FALLBACK.y2;
    if (lvl === 4) return L.y34 || FALLBACK.y34;
    return L.y56 || FALLBACK.y56;
  }
  function modeFor(lvl) {
    if (lvl === 1) return 'missing';
    if (lvl === 2) return 'unscramble';
    if (lvl === 3) return 'listen';
    if (lvl === 4) return 'look';
    return U.pick(['missing', 'unscramble', 'listen', 'look']);
  }

  /* words this child found hard, kept on the device only — same local pattern as every other
   * Wren Kids game (Bond Rally, Tables Launch, Twin Count each keep their own). */
  function hardList(slug) {
    var g = K.progress.forGame(slug);
    if (!Array.isArray(g.hard)) g.hard = [];
    return g.hard;
  }
  function markHard(slug, w) {
    var h = hardList(slug), i = h.indexOf(w);
    if (i >= 0) h.splice(i, 1);
    h.unshift(w);
    if (h.length > 20) h.length = 20;
  }
  function clearHard(slug, w) {
    var h = hardList(slug), i = h.indexOf(w);
    if (i >= 0) h.splice(i, 1);
  }

  function wordSlots(word, blankIndex) {
    var box = U.el('div', 'k-word-box');
    word.split('').forEach(function (ch, i) {
      box.appendChild(U.el('span', 'k-letter-slot', i === blankIndex ? '_' : ch.toUpperCase()));
    });
    return box;
  }

  /* the on-screen keyboard shared by "listen and spell" and "look, say, cover, write, check" */
  function keyboard(api, onKey, onSubmit) {
    var rows = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
    var wrap = U.el('div', 'k-keyboard');
    rows.forEach(function (row, ri) {
      var r = U.el('div', 'krow');
      if (ri === 2) r.appendChild(api.tile('⌫', function () { onKey('back'); }, { cls: 'wide', aria: 'Delete letter' }));
      row.split('').forEach(function (ch) {
        r.appendChild(api.tile(ch.toUpperCase(), function () { onKey(ch); }, { aria: ch }));
      });
      if (ri === 2) r.appendChild(api.tile('✓', function () { onSubmit(); }, { cls: 'wide', aria: 'Check' }));
      wrap.appendChild(r);
    });
    return wrap;
  }

  function spelledHint(word) { return 'It is spelled ' + word.toUpperCase().split('').join(' ') + '.'; }

  /* "listen and spell" and the write-phase of "look, cover, write, check" are the same mechanic:
   * a hidden word, an on-screen keyboard, and a replay button that always speaks the real word
   * (the header's own "say again" only repeats the last ask()/instruction line — see Spell
   * Spotter, which has the identical gap and works round it the same way). */
  function typedTurn(api, word, promptText, speakFn, hostFocus) {
    var focus = hostFocus || U.el('div', 'k-focus-card');
    if (!hostFocus) api.el.appendChild(focus);
    var display = U.el('div', 'k-letter-look', '');
    focus.appendChild(display);
    if (promptText) api.ask(promptText);

    var hear = U.el('button', 'k-tile', '🔊 Hear it again');
    hear.type = 'button';
    hear.style.cssText = 'font-size:.85rem; min-height:40px; max-width:none; flex:none; padding:0 16px; margin-top:8px';
    hear.addEventListener('click', function () { speakFn(); });
    api.el.appendChild(hear);

    var built = [];
    api.el.appendChild(keyboard(api, function (ch) {
      if (ch === 'back') built.pop();
      else if (built.length < word.length + 3) built.push(ch);
      display.textContent = built.join('').toUpperCase();
    }, submit));

    function submit() {
      if (!built.length) return;
      api.lock();
      var guess = built.join('');
      if (guess === word) { clearHard(api.slug, word); api.correct({}); }
      else {
        markHard(api.slug, word);
        display.textContent = word.toUpperCase();
        api.wrong({ hint: spelledHint(word) });
      }
    }
  }

  function turnMissing(api, word) {
    var idx = word.length <= 3 ? 1 : U.rint(1, word.length - 2);
    var correctLetter = word[idx];
    var box = wordSlots(word, idx);
    var focus = U.el('div', 'k-focus-card');
    focus.appendChild(box);
    api.el.appendChild(focus);
    api.ask('Which letter is missing?');
    setTimeout(function () { api.say(word, { rate: 0.8 }); }, 700);

    var distractors = U.shuffle('abcdefghijklmnopqrstuvwxyz'.split('').filter(function (c) { return c !== correctLetter; })).slice(0, 3);
    var options = U.shuffle([correctLetter].concat(distractors));
    var tiles = U.el('div', 'k-tiles');
    api.el.appendChild(tiles);
    options.forEach(function (ch) {
      var t = api.tile(ch.toUpperCase(), function (node) {
        api.lock();
        Array.prototype.forEach.call(tiles.querySelectorAll('.k-tile'), function (b) { b.disabled = true; });
        var slot = box.children[idx];
        if (ch === correctLetter) {
          slot.textContent = ch.toUpperCase();
          clearHard(api.slug, word);
          api.correct({ node: node });
        } else {
          slot.textContent = correctLetter.toUpperCase();
          markHard(api.slug, word);
          api.wrong({ node: node, hint: 'It is "' + correctLetter.toUpperCase() + '" — ' + word.toUpperCase() + '.' });
        }
      }, { cls: 'big', aria: ch });
      tiles.appendChild(t);
    });
  }

  function turnUnscramble(api, word) {
    var letters = word.split('');
    var scrambled = U.shuffle(letters), guard = 0;
    while (letters.length > 1 && scrambled.join('') === word && guard++ < 10) scrambled = U.shuffle(letters);

    var built = [], usedNodes = [];
    var display = U.el('div', 'k-letter-look', '');
    var focus = U.el('div', 'k-focus-card');
    focus.appendChild(display);
    api.el.appendChild(focus);
    api.ask('Put the letters in order.');
    setTimeout(function () { api.say(word, { rate: 0.8 }); }, 700);

    var tiles = U.el('div', 'k-tiles');
    api.el.appendChild(tiles);
    scrambled.forEach(function (ch) {
      var t = api.tile(ch.toUpperCase(), function () {
        if (t.disabled) return;
        built.push(ch); usedNodes.push(t);
        t.disabled = true;
        display.textContent = built.join('').toUpperCase();
        if (built.length === letters.length) checkDone();
      }, { cls: 'big', aria: ch });
      tiles.appendChild(t);
    });
    var back = U.el('button', 'k-tile wide', '⌫ Start again');
    back.type = 'button';
    back.style.cssText = 'max-width:none; margin-top:8px';
    back.addEventListener('click', function () {
      if (!built.length) return;
      built = []; usedNodes.forEach(function (n) { n.disabled = false; }); usedNodes = [];
      display.textContent = '';
    });
    api.el.appendChild(back);

    function checkDone() {
      api.lock();
      var guess = built.join('');
      if (guess === word) { clearHard(api.slug, word); api.correct({}); }
      else { markHard(api.slug, word); display.textContent = word.toUpperCase(); api.wrong({ hint: spelledHint(word) }); }
    }
  }

  function turnListen(api, word) {
    function speak() { api.say(word, { rate: 0.8 }); }
    setTimeout(speak, 500);
    typedTurn(api, word, 'Listen, and spell the word.', speak);
  }

  function turnLook(api, word) {
    var focus = U.el('div', 'k-focus-card');
    var show = U.el('div', 'k-letter-look', word.toUpperCase());
    focus.appendChild(show);
    api.el.appendChild(focus);
    api.ask('Look, and say it.');
    function speak() { api.say(word, { rate: 0.82 }); }
    setTimeout(speak, 600);
    api.lock();
    setTimeout(function () {
      show.textContent = '🙈';
      api.ask('Cover it up — now write it from memory.');
      api.unlock();
      typedTurn(api, word, null, speak, focus);
    }, 2300);
  }

  K.game({
    slug: 'word-workshop',
    title: 'Word Workshop',
    short: 'Spell it from memory, four different ways.',
    emoji: '🧰',
    stage: 'ks2',
    accent: '--c-play-10',
    levels: 5,
    roundLength: 8,
    breakAfterMs: 8 * 60 * 1000,
    howTo: 'Four ways to practise a spelling: find the missing letter, put scrambled letters back in order, listen and spell, or look-say-cover-write-check. Get it wrong and you are shown exactly how it is spelled.',
    curriculum: {
      framework: null,
      codes: [],
      nc: 'KS1/KS2 English, Appendix 1 (Spelling). The Y1 and Y2 common exception words and the statutory Y3/4 and Y5/6 word lists (100 words each), practised by PRODUCING a spelling rather than recognising one (compare Spell Spotter). The four strategies — missing letters, unscramble, listen-and-spell, and look-say-cover-write-check — are standard, unbranded spelling-teaching strategies, not any product’s named method.',
      plain: 'Producing a spelling from memory, using the statutory Year 1 to Year 6 word lists (National Curriculum English, Appendix 1).',
      obs: 'Four different retrieval routes for the same word is more useful than one route four times — notice which strategy a child reaches for on their own.'
    },

    turn: function (api) {
      var lvl = Math.min(5, api.level);
      var mode = modeFor(lvl);
      /* a 1-letter word ("a", "i") cannot sensibly have a "missing letter" or be unscrambled */
      var list = pool(lvl).filter(function (w) { return typeof w === 'string' && w.replace(/[^a-z]/gi, '').length >= 2; });
      var hard = hardList(api.slug).filter(function (w) { return w.length >= 2; });
      var word = (hard.length && Math.random() < 0.3) ? U.pick(hard.slice(0, 8)) : U.pick(list.length ? list : ['cat']);
      word = String(word || 'cat').toLowerCase().replace(/[^a-z']/g, '');
      if (word.length < 2) word = 'cat';

      if (mode === 'missing') turnMissing(api, word);
      else if (mode === 'unscramble') turnUnscramble(api, word);
      else if (mode === 'listen') turnListen(api, word);
      else turnLook(api, word);
    }
  });
})(window);
