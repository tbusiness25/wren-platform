/**
 * wren-clock-picker.js — b576 (2026-11-10, staff-app feedback #56).
 *
 * A big radial clock for exact-minute time entry on Nest tablets, replacing
 * the 5-minute-step <select> dropdowns used for sleep/nappy/bottle times
 * (editions/ladn/public/ey/diary-entry.html's _timeOptionsHtml/time-sel) and
 * the native <input type="time"> in child.html's sleep-edit modal. Values are
 * plain "HH:MM" 24-hour strings, same as everywhere else in the diary code.
 *
 * Usage:
 *   WrenClock.open({ value: '13:05', title: 'Fell asleep' }).then(function (hm) {
 *     if (hm) el.value = hm;   // null if cancelled
 *   });
 *
 * Or to turn an existing element into a tap-to-open clock field in place
 * (keeps its id/class so existing code reading/writing `.value` is untouched):
 *   WrenClock.makeField(el);        // once, after the element exists in the DOM
 *   WrenClock.initAll(container);   // (re)wires every [data-wren-clock] under container
 */
(function (global) {
  'use strict';

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function parseHM(v) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(String(v == null ? '' : v).trim());
    if (!m) return null;
    var h = parseInt(m[1], 10), mi = parseInt(m[2], 10);
    if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
    return { h: h, m: mi };
  }

  function nowHM() {
    var d = new Date();
    return { h: d.getHours(), m: d.getMinutes() };
  }

  function fmt12(h, m) {
    var h12 = h % 12; if (h12 === 0) h12 = 12;
    return h12 + ':' + pad2(m) + ' ' + (h >= 12 ? 'PM' : 'AM');
  }

  var STYLE_ID = 'wren-clock-picker-style';
  function inject() {
    if (document.getElementById(STYLE_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '.wc-wrap{display:flex;flex-direction:column;align-items:center;gap:14px;padding:4px 0 2px;}',
      '.wc-readout{font-size:2.4rem;font-weight:800;color:var(--c-text);letter-spacing:.02em;line-height:1;}',
      '.wc-ampm{display:flex;gap:8px;}',
      '.wc-ampm button{min-width:56px;min-height:44px;padding:6px 14px;border-radius:10px;border:1px solid var(--c-border-strong);background:var(--c-surface);color:var(--c-text);font-size:.95rem;font-weight:700;cursor:pointer;}',
      '.wc-ampm button.sel{background:var(--c-blue);color:var(--c-on-blue);border-color:var(--c-blue);}',
      '.wc-chips{display:flex;gap:6px;overflow-x:auto;width:100%;max-width:300px;padding:2px;-webkit-overflow-scrolling:touch;}',
      '.wc-chips button{flex:0 0 auto;min-height:40px;padding:6px 10px;border-radius:999px;border:1px solid var(--c-border);background:var(--c-surface-2);color:var(--c-text);font-size:.8rem;font-weight:700;white-space:nowrap;cursor:pointer;}',
      '.wc-chips button.sel{background:var(--c-blue-soft);border-color:var(--c-blue);color:var(--c-blue);}',
      '.wc-tabs{display:flex;gap:8px;}',
      '.wc-tabs button{min-width:84px;min-height:40px;padding:6px 16px;border-radius:999px;border:1px solid var(--c-border);background:transparent;color:var(--c-muted);font-size:.85rem;font-weight:700;cursor:pointer;}',
      '.wc-tabs button.sel{background:var(--c-surface-2);color:var(--c-text);border-color:var(--c-border-strong);}',
      '.wc-face{position:relative;width:250px;height:250px;max-width:84vw;max-height:84vw;border-radius:50%;background:var(--c-surface-2);border:1px solid var(--c-border);touch-action:none;user-select:none;}',
      '.wc-center{position:absolute;left:50%;top:50%;width:10px;height:10px;margin:-5px;border-radius:50%;background:var(--c-blue);}',
      '.wc-hand{position:absolute;left:50%;top:50%;width:2px;height:38%;background:var(--c-blue);transform-origin:50% 0;border-radius:2px;pointer-events:none;}',
      '.wc-hand::after{content:"";position:absolute;left:50%;top:-6px;width:28px;height:28px;margin-left:-14px;border-radius:50%;background:var(--c-blue-soft);border:2px solid var(--c-blue);}',
      '.wc-num{position:absolute;width:40px;height:40px;margin:-20px;border-radius:50%;border:none;background:transparent;color:var(--c-text);font-size:.95rem;font-weight:700;display:flex;align-items:center;justify-content:center;cursor:pointer;z-index:2;}',
      '.wc-num.sel{background:var(--c-blue);color:var(--c-on-blue);}',
      '.wc-steppers{display:flex;align-items:center;gap:14px;}',
      '.wc-steppers button{min-width:44px;min-height:44px;border-radius:10px;border:1px solid var(--c-border-strong);background:var(--c-surface);color:var(--c-text);font-size:1.1rem;font-weight:700;cursor:pointer;}',
      '.wc-now{min-height:44px;padding:8px 22px;border-radius:10px;border:none;background:var(--c-orange);color:var(--c-on-orange);font-size:.95rem;font-weight:800;cursor:pointer;}',
      '.wc-typed{display:flex;align-items:center;gap:8px;color:var(--c-muted);font-size:.8rem;}',
      '.wc-typed input{min-height:40px;border-radius:8px;border:1px solid var(--c-border-strong);background:var(--c-surface);color:var(--c-text);padding:4px 8px;font-size:.9rem;}',
    ].join('\n');
    document.head.appendChild(style);
  }

  // Nursery hours shown first (07:00–19:00), as 24h values; the dial itself
  // still reaches the full 24h range via the AM/PM toggle.
  var NURSERY_HOURS = [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19];

  function polar(cx, cy, r, deg) {
    var rad = (deg - 90) * Math.PI / 180;
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  }

  function angleFromCenter(face, clientX, clientY) {
    var rect = face.getBoundingClientRect();
    var cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    var dx = clientX - cx, dy = clientY - cy;
    var deg = Math.atan2(dx, -dy) * 180 / Math.PI; // 0deg = 12 o'clock, clockwise
    return (deg + 360) % 360;
  }

  /**
   * Renders the clock UI into `root` (an empty container) and drives `state`
   * ({h, m, ring}). `onChange()` is called after every state mutation.
   */
  function render(root, state, onChange) {
    var hour12 = state.h % 12; if (hour12 === 0) hour12 = 12;
    var isPM = state.h >= 12;

    root.innerHTML =
      '<div class="wc-wrap">' +
        '<div class="wc-readout">' + fmt12(state.h, state.m) + '</div>' +
        '<div class="wc-ampm">' +
          '<button type="button" data-wc-ampm="am" class="' + (!isPM ? 'sel' : '') + '">AM</button>' +
          '<button type="button" data-wc-ampm="pm" class="' + (isPM ? 'sel' : '') + '">PM</button>' +
        '</div>' +
        '<div class="wc-chips">' + NURSERY_HOURS.map(function (h24) {
          var h12 = h24 % 12; if (h12 === 0) h12 = 12;
          var sel = state.h === h24;
          return '<button type="button" data-wc-chip="' + h24 + '" class="' + (sel ? 'sel' : '') + '">' +
                 h12 + (h24 >= 12 ? 'pm' : 'am') + '</button>';
        }).join('') + '</div>' +
        '<div class="wc-tabs">' +
          '<button type="button" data-wc-tab="hour" class="' + (state.ring === 'hour' ? 'sel' : '') + '">Hour</button>' +
          '<button type="button" data-wc-tab="minute" class="' + (state.ring === 'minute' ? 'sel' : '') + '">Minute</button>' +
        '</div>' +
        '<div class="wc-face" id="wc-face"></div>' +
        '<div class="wc-steppers">' +
          '<button type="button" data-wc-step="-1">−1 min</button>' +
          '<button type="button" class="wc-now" data-wc-now="1">Now</button>' +
          '<button type="button" data-wc-step="1">+1 min</button>' +
        '</div>' +
        '<label class="wc-typed">Or type it ' +
          '<input type="time" id="wc-typed-input" value="' + pad2(state.h) + ':' + pad2(state.m) + '" aria-label="Type the time">' +
        '</label>' +
      '</div>';

    var face = root.querySelector('#wc-face');
    var cx = face.clientWidth / 2 || 125, cy = cx, r = cx - 24;

    // Numbers around the dial — 12 positions, 30° apart.
    for (var i = 0; i < 12; i++) {
      var deg = i * 30;
      var pos = polar(cx, cy, r, deg);
      var val, label, isSel;
      if (state.ring === 'hour') {
        val = i === 0 ? 12 : i;
        label = String(val);
        isSel = hour12 === val;
      } else {
        val = (i * 5) % 60;
        label = pad2(val);
        isSel = state.m === val;
      }
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wc-num' + (isSel ? ' sel' : '');
      btn.style.left = pos.x + 'px';
      btn.style.top = pos.y + 'px';
      btn.textContent = label;
      btn.setAttribute('data-wc-val', val);
      face.appendChild(btn);
    }

    // Hand, pointing at the selected hour/minute.
    var handDeg = state.ring === 'hour' ? (hour12 % 12) * 30 : state.m * 6;
    var hand = document.createElement('div');
    hand.className = 'wc-hand';
    hand.style.transform = 'rotate(' + handDeg + 'deg)';
    face.appendChild(hand);
    var center = document.createElement('div');
    center.className = 'wc-center';
    face.appendChild(center);

    function setHour12(h12) {
      state.h = isPMnow() ? (h12 === 12 ? 12 : h12 + 12) : (h12 === 12 ? 0 : h12);
    }
    function isPMnow() { return state.h >= 12; }

    function applyDrag(clientX, clientY) {
      var deg = angleFromCenter(face, clientX, clientY);
      if (state.ring === 'hour') {
        var h12 = Math.round(deg / 30) % 12; if (h12 === 0) h12 = 12;
        setHour12(h12);
      } else {
        state.m = Math.round(deg / 6) % 60;
      }
      render(root, state, onChange);
      onChange();
    }

    var dragging = false;
    face.addEventListener('pointerdown', function (ev) {
      dragging = true;
      try { face.setPointerCapture(ev.pointerId); } catch (e) {}
      applyDrag(ev.clientX, ev.clientY);
    });
    face.addEventListener('pointermove', function (ev) {
      if (!dragging) return;
      applyDrag(ev.clientX, ev.clientY);
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (evt) {
      face.addEventListener(evt, function () {
        if (!dragging) return;
        dragging = false;
        // Native "tap the hour, then it moves to minutes" rhythm.
        if (state.ring === 'hour') { state.ring = 'minute'; render(root, state, onChange); onChange(); }
      });
    });

    // Tap a number directly (no drag needed) — also works for keyboard/switch users
    // via normal button activation (Enter/Space), satisfying keyboard access.
    Array.prototype.forEach.call(face.querySelectorAll('.wc-num'), function (btn) {
      btn.addEventListener('click', function () {
        var v = parseInt(btn.getAttribute('data-wc-val'), 10);
        if (state.ring === 'hour') { setHour12(v === 0 ? 12 : v); state.ring = 'minute'; }
        else { state.m = v; }
        render(root, state, onChange);
        onChange();
      });
    });

    root.querySelectorAll('[data-wc-ampm]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var wantPM = btn.getAttribute('data-wc-ampm') === 'pm';
        if (wantPM !== isPMnow()) state.h = (state.h + 12) % 24;
        render(root, state, onChange);
        onChange();
      });
    });
    root.querySelectorAll('[data-wc-chip]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.h = parseInt(btn.getAttribute('data-wc-chip'), 10);
        state.ring = 'minute';
        render(root, state, onChange);
        onChange();
      });
    });
    root.querySelectorAll('[data-wc-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.ring = btn.getAttribute('data-wc-tab');
        render(root, state, onChange);
        onChange();
      });
    });
    root.querySelectorAll('[data-wc-step]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var d = parseInt(btn.getAttribute('data-wc-step'), 10);
        state.m = (state.m + d + 60) % 60;
        render(root, state, onChange);
        onChange();
      });
    });
    var nowBtn = root.querySelector('[data-wc-now]');
    if (nowBtn) nowBtn.addEventListener('click', function () {
      var n = nowHM();
      state.h = n.h; state.m = n.m;
      render(root, state, onChange);
      onChange();
    });
    var typed = root.querySelector('#wc-typed-input');
    if (typed) typed.addEventListener('change', function () {
      var hm = parseHM(typed.value);
      if (!hm) return;
      state.h = hm.h; state.m = hm.m;
      render(root, state, onChange);
      onChange();
    });
  }

  /**
   * Opens the picker in a Wren.modal. Resolves "HH:MM", or null if cancelled.
   * opts: { value, title, bias } — bias is currently always nursery hours.
   */
  function open(opts) {
    opts = opts || {};
    inject();
    var initial = parseHM(opts.value) || nowHM();
    var state = { h: initial.h, m: initial.m, ring: 'hour' };
    var root = document.createElement('div');
    render(root, state, function () {});
    return new Promise(function (resolve) {
      global.Wren.modal(opts.title || 'Choose a time', root, [
        { label: 'Cancel', action: function () { resolve(null); } },
        { label: 'Done', class: 'btn-primary', action: function () { resolve(pad2(state.h) + ':' + pad2(state.m)); } },
      ], { over: true }).then(function (i) { if (i == null) resolve(null); });   // over the form it was opened from; ✕ is Cancel
    });
  }

  /**
   * Turns a text/select element into a tap-to-open clock field, keeping its
   * id/class/.value so existing code that reads el.value by id is untouched.
   * Converts a <select class="time-sel"> in place to a readonly text input
   * styled the same way (via the existing .de-input/.time-sel CSS classes).
   */
  function makeField(el) {
    if (!el || el.getAttribute('data-wc-bound')) return el;
    var input = el;
    if (el.tagName === 'SELECT') {
      input = document.createElement('input');
      input.type = 'text';
      input.id = el.id;
      input.className = el.className;
      input.value = el.value || '';
      if (el.hasAttribute('required')) input.setAttribute('required', '');
      el.parentNode.replaceChild(input, el);
    }
    input.readOnly = true;
    input.setAttribute('inputmode', 'none');
    input.setAttribute('autocomplete', 'off');
    if (!input.placeholder) input.placeholder = '--:--';
    input.setAttribute('data-wc-bound', '1');
    input.addEventListener('click', function () {
      open({ value: input.value, title: input.getAttribute('data-wc-title') || 'Choose a time' })
        .then(function (hm) {
          if (hm == null) return;
          input.value = hm;
          input.dispatchEvent(new Event('change', { bubbles: true }));
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
    });
    return input;
  }

  function initAll(root) {
    (root || document).querySelectorAll('[data-wren-clock]').forEach(makeField);
  }

  global.WrenClock = { open: open, makeField: makeField, initAll: initAll, parseHM: parseHM, nowHM: nowHM };
}(window));
