/* wren-body-map.js — task 643 (25 Dec 2026). The body map on the accident form.
 *
 * Uses the picture the safeguarding form already uses (/img/body-map.svg) and saves the same shape:
 *   { marks: [{ x, y, side, note, zone }], drawn_at }      x and y are per cent of the picture
 * and gives the plain words for the "part of the body" field, for example "Head, front; Right arm".
 * Right and left are always the CHILD'S own right and left.
 *
 *   var map = WrenBodyMap.mount(element, { marks: saved, onChange: fn });
 *   map.data()  the saved shape, or null when nothing is marked
 *   map.area()  the words, or null
 *   WrenBodyMap.view(element, saved)   the picture with its marks, to read only
 */
(function () {
  'use strict';
  if (window.WrenBodyMap) return;

  var W = 320, H = 420, NEAR = 14;   // the picture's own size, and how far off the figure a tap may land
  // One figure, x from its own middle: [x1, y1, x2, y2, front words, back words]. Half-width limbs are mirrored below.
  var MID = [[-22, 26, 22, 78, 'Head, front', 'Head, back'], [-6, 78, 6, 88, 'Neck, front', 'Neck, back'],
    [-27, 88, 27, 158, 'Chest or tummy', 'Back'], [-27, 158, 27, 188, 'Hips or groin', 'Bottom']];
  var LIMB = [[36, 90, 54, 148, 'arm'], [35, 148, 55, 173, 'hand'], [5, 188, 27, 285, 'leg'], [0, 285, 32, 305, 'foot']];

  function zoneAt(xPct, yPct) {
    var x = xPct / 100 * W, y = yPct / 100 * H, back = x >= W / 2, dx = x - (back ? 240 : 80), best = null, bestD = Infinity;
    function tryBox(b, words) {
      var ox = Math.max(b[0] - dx, 0, dx - b[2]), oy = Math.max(b[1] - y, 0, y - b[3]), d = Math.sqrt(ox * ox + oy * oy);
      if (d < bestD) { bestD = d; best = words; }
    }
    MID.forEach(function (b) { tryBox(b, back ? b[5] : b[4]); });
    LIMB.forEach(function (b) {
      // Facing us, the picture's left is the child's right. From behind it is the child's left.
      tryBox([-b[2], b[1], -b[0], b[3]], (back ? 'Left ' : 'Right ') + b[4]);
      tryBox(b, (back ? 'Right ' : 'Left ') + b[4]);
    });
    return bestD <= NEAR ? best : null;
  }

  function css() {
    if (document.getElementById('wbm-style')) return;
    var s = document.createElement('style'); s.id = 'wbm-style';
    s.textContent =
      '.wbm-pic{position:relative;width:100%;max-width:340px}' +
      '.wbm-pic img{display:block;width:100%;height:auto;border:1px solid var(--c-border,GrayText);border-radius:10px;background:white;-webkit-user-select:none;user-select:none}' +
      '.wbm-pic.can img{cursor:crosshair}' +
      // colour-ok: the drawing is a white sheet in every theme, so a mark is white on red with a white edge in every theme
      '.wbm-dot{position:absolute;width:24px;height:24px;margin:-12px 0 0 -12px;border-radius:50%;background:var(--c-red,crimson);color:var(--c-on-fill, #fff);border:2px solid white;box-shadow:0 0 0 1px rgba(0,0,0,.45);font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:center;pointer-events:none}' +   // colour-ok: see above
      '.wbm-list{list-style:none;margin:8px 0 0;padding:0;max-width:420px}' +
      '.wbm-list li{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:44px;color:var(--c-text,CanvasText)}' +
      '.wbm-list button{min-height:44px;padding:0 14px;border-radius:10px;border:1px solid var(--c-border,GrayText);background:transparent;color:var(--c-text,CanvasText);font:inherit;font-size:.88rem;cursor:pointer}' +
      '.wbm-hint{font-size:.85rem;color:var(--c-text-subtle,var(--c-muted,GrayText));margin:6px 0 0}';
    document.head.appendChild(s);
  }

  function clean(saved) {
    var d = saved;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { d = null; } }
    var list = Array.isArray(d) ? d : (d && Array.isArray(d.marks) ? d.marks : []);
    return list.filter(function (m) { return m && isFinite(m.x) && isFinite(m.y); }).map(function (m) {
      var x = Math.min(100, Math.max(0, Number(m.x))), y = Math.min(100, Math.max(0, Number(m.y)));
      return { x: x, y: y, side: x < 50 ? 'front' : 'back', note: m.note ? String(m.note) : '', zone: m.zone || zoneAt(x, y) || '' };
    });
  }
  function words(marks) {
    var seen = [];
    marks.forEach(function (m) { if (m.zone && seen.indexOf(m.zone) === -1) seen.push(m.zone); });
    return seen.join('; ') || null;
  }

  function build(root, marks, can, onChange) {
    css();
    root.textContent = '';
    var pic = document.createElement('div'), img = document.createElement('img');
    pic.className = 'wbm-pic' + (can ? ' can' : '');
    img.src = '/img/body-map.svg'; img.draggable = false; img.width = W; img.height = H;
    pic.appendChild(img); root.appendChild(pic);
    var list = document.createElement('ul'), hint = document.createElement('p');
    list.className = 'wbm-list'; hint.className = 'wbm-hint'; hint.setAttribute('role', 'status');
    root.appendChild(hint); root.appendChild(list);
    var START = 'Tap the figure where the child is hurt. Right and left are the child\'s own.';
    function draw(say) {
      pic.querySelectorAll('.wbm-dot').forEach(function (d) { d.remove(); });
      list.textContent = '';
      marks.forEach(function (m, i) {
        var dot = document.createElement('span'); dot.className = 'wbm-dot'; dot.textContent = i + 1;
        dot.style.left = m.x + '%'; dot.style.top = m.y + '%'; pic.appendChild(dot);
        var li = document.createElement('li'), t = document.createElement('span');
        t.textContent = (i + 1) + '. ' + (m.zone || (m.side === 'back' ? 'Back view' : 'Front view')) + (m.note ? ' (' + m.note + ')' : '');
        li.appendChild(t);
        if (can) {
          var b = document.createElement('button'); b.type = 'button'; b.textContent = 'Remove'; b.setAttribute('aria-label', 'Remove mark ' + t.textContent);
          b.addEventListener('click', function () { marks.splice(i, 1); draw(); if (onChange) onChange(); });
          li.appendChild(b);
        }
        list.appendChild(li);
      });
      img.alt = marks.length ? 'Body map, front and back. Marked: ' + (words(marks) || marks.length + ' places') : 'Body map, front and back. Nothing marked.';
      hint.textContent = say || (can ? START : ''); hint.hidden = !hint.textContent;
    }
    if (can) img.addEventListener('click', function (e) {
      var r = img.getBoundingClientRect(); if (!r.width || !r.height) return;
      var x = Math.round((e.clientX - r.left) / r.width * 100), y = Math.round((e.clientY - r.top) / r.height * 100), z = zoneAt(x, y);
      if (!z) return draw('That was beside the figure. Tap on the body to mark it.');
      marks.push({ x: x, y: y, side: x < 50 ? 'front' : 'back', note: '', zone: z });
      draw(); if (onChange) onChange();
    });
    draw();
  }

  window.WrenBodyMap = {
    zoneAt: zoneAt,
    mount: function (root, opts) {
      opts = opts || {};
      var marks = clean(opts.marks);
      build(root, marks, true, opts.onChange);
      return {
        data: function () { return marks.length ? { marks: marks.map(function (m) { return { x: m.x, y: m.y, side: m.side, note: m.note, zone: m.zone }; }), drawn_at: new Date().toISOString() } : null; },
        area: function () { return words(marks); }
      };
    },
    view: function (root, saved) { var m = clean(saved); if (m.length) build(root, m, false); return m.length; }
  };
}());
