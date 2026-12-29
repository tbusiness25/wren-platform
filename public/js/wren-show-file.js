/* wren-show-file.js (27 Dec 2026) — puts a fetched file into the window the tap opened.
 *
 *   const w = window.open('', '_blank');          // first, inside the tap, or an iPhone blocks it
 *   const r = await fetch(url, { headers });       // the page checks r.ok, and closes w if it fails
 *   await wrenShowFile(w, r);
 *
 * A picture or a PDF is shown in that window. A kind the browser cannot show (Word, Excel and the like) is
 * saved under its own name instead and the window is closed: Chrome saved it and left an empty tab behind.
 */
(function () {
  'use strict';
  var EXT = { 'application/msword': 'doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx', 'application/vnd.ms-excel': 'xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx', 'text/csv': 'csv', 'image/heic': 'heic', 'image/heif': 'heif' };

  function canShow(type) {
    if (/^image\/(heic|heif|tiff)/.test(type)) return /Apple/.test(navigator.vendor || '');   // Safari shows an iPhone's own photo format, Chrome does not
    if (/svg/.test(type)) return false;   // an SVG picture can carry a script: save it, never open it as a page of ours
    return type === 'application/pdf' || /^(image|audio|video)\//.test(type) || type === 'text/plain' || type === 'text/html';
  }

  function nameOf(r, type) {
    var name = '', m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(r.headers.get('Content-Disposition') || '');
    if (m) { try { name = decodeURIComponent(m[1]); } catch (e) { name = m[1]; } }
    if (!name) { m = /\/([^/?#]+\.[a-z0-9]{2,5})(?:[?#]|$)/i.exec(r.url || ''); name = m ? m[1] : 'document'; }
    return /\.[a-z0-9]{2,5}$/i.test(name) || !EXT[type] ? name : name + '.' + EXT[type];
  }

  // Saves a file. Most pages sit in a frame, and Safari refuses to save from inside one (our content rule allows it no
  // blob: frames) without a word: so the outer page is asked to do it.
  window.wrenSaveBlob = function (blob, name) {
    var u = URL.createObjectURL(blob), d = document;
    setTimeout(function () { URL.revokeObjectURL(u); }, 600000);
    try { if (window.top.document.body) d = window.top.document; } catch (e) { /* framed by another site */ }
    var a = d.createElement('a');
    a.href = u; a.download = name; a.rel = 'noopener';
    d.body.appendChild(a); a.click(); a.remove();
  };

  window.wrenShowFile = function (w, r) {
    return r.blob().then(function (blob) {
      var type = String(blob.type || '').split(';')[0].trim().toLowerCase();
      if (!canShow(type)) { if (w) w.close(); window.wrenSaveBlob(blob, nameOf(r, type)); return; }
      var u = URL.createObjectURL(blob);
      setTimeout(function () { URL.revokeObjectURL(u); }, 600000);
      if (w) w.location = u; else window.open(u, '_blank');
    });
  };
})();
