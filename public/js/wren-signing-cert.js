/* Copied from /appsigning (scripts/build.py). Edit src/cert-pdf.src.js there, not this file. */
/* Wren Signing — a one-page A4 landscape certificate, written as a PDF in the browser.
 * No library, nothing sent anywhere: the name stays on this device. Uses the PDF's built-in
 * Helvetica; the widths below (from the font's own metrics) centre each line.
 *
 *   WrenSigningCert.make({ name, date, course, line, detail, issuer, ref, small }) -> Blob
 *   WrenSigningCert.download(opts, filename)
 */
(function (root) {
  'use strict';
  var W = {"r":[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,350,556,350,222,556,333,1000,556,556,333,1000,667,333,1000,350,611,350,350,222,222,333,333,350,556,1000,333,1000,500,333,944,350,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500],"b":[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,350,556,350,278,556,500,1000,556,556,333,1000,667,333,1000,350,611,350,350,278,278,500,500,350,556,1000,333,1000,556,333,944,350,500,667,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556]};
  var PW = 841.89, PH = 595.28;

  /* WinAnsi is Latin-1 plus a few characters in 128-159; anything else becomes '?'. */
  var EXTRA = { '‘': 145, '’': 146, '“': 147, '”': 148, '–': 150, '—': 151, '€': 128, '…': 133, 'Š': 138, 'š': 154, 'Ž': 142, 'ž': 158, 'Œ': 140, 'œ': 156, 'Ÿ': 159 };
  function codes(s) {
    var out = [];
    String(s == null ? '' : s).normalize('NFC').split('').forEach(function (ch) {
      var c = ch.charCodeAt(0);
      if (EXTRA[ch]) out.push(EXTRA[ch]);
      else if (c >= 32 && c <= 126 || c >= 160 && c <= 255) out.push(c);
      else if (c >= 0xdc00 && c <= 0xdfff) { /* second half of a pair: already counted */ }
      else out.push(63);
    });
    return out;
  }
  function width(cs, bold, size) {
    var t = bold ? W.b : W.r, n = 0;
    for (var i = 0; i < cs.length; i++) n += t[cs[i]] || 556;
    return n * size / 1000;
  }
  function hex(cs) { return '<' + cs.map(function (c) { return (c < 16 ? '0' : '') + c.toString(16); }).join('') + '>'; }
  function rgb(h) { return [1, 3, 5].map(function (i) { return (parseInt(h.substr(i, 2), 16) / 255).toFixed(3); }).join(' '); }

  function make(o) {
    var s = [];
    function text(str, y, size, bold, colour, maxw) {
      var cs = codes(str);
      while (maxw && width(cs, bold, size) > maxw && size > 10) size -= 1;
      var x = (PW - width(cs, bold, size)) / 2;
      s.push('BT /' + (bold ? 'F2' : 'F1') + ' ' + size + ' Tf ' + rgb(colour) + ' rg ' + x.toFixed(2) + ' ' + y + ' Td ' + hex(cs) + ' Tj ET');
    }
    /* frame: warm tint page, an orange rule and a thin blue one inside it */
    s.push(rgb('#fbf7f0') + ' rg 0 0 ' + PW + ' ' + PH + ' re f');
    s.push(rgb('#c9631a') + ' RG 5 w 28 28 ' + (PW - 56) + ' ' + (PH - 56) + ' re S');
    s.push(rgb('#2a6f97') + ' RG 1 w 40 40 ' + (PW - 80) + ' ' + (PH - 80) + ' re S');
    text(o.issuer || 'Wren Signing', 500, 16, true, '#c9631a');
    text('Certificate of completion', 440, 40, true, '#1f2a37');
    text('This certifies that', 392, 15, false, '#5d6b7a');
    text(o.name || '', 340, 38, true, '#1f2a37', PW - 140);
    s.push(rgb('#e6ddcf') + ' RG 1 w 220 326 m ' + (PW - 220) + ' 326 l S');
    text(o.line || 'has completed the course', 292, 15, false, '#5d6b7a');
    text(o.course || '', 252, 23, true, '#2a6f97', PW - 140);
    text(o.detail || '', 214, 14, false, '#1f2a37', PW - 140);
    text(o.date || '', 170, 15, true, '#1f2a37');
    if (o.ref) text(o.ref, 144, 10, false, '#5d6b7a', PW - 140);
    (o.small || []).forEach(function (line, i) { text(line, 98 - i * 14, 9.5, false, '#5d6b7a', PW - 120); });

    var stream = s.join('\n');
    var objs = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + PW + ' ' + PH + '] /Contents 6 0 R /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
      '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
      '<< /Title ' + hex(codes('Certificate: ' + (o.course || ''))) + ' /Producer ' + hex(codes('Wren Signing')) + ' >>'
    ];
    var pdf = '%PDF-1.4\n', offs = [];
    objs.forEach(function (b, i) { offs.push(pdf.length); pdf += (i + 1) + ' 0 obj\n' + b + '\nendobj\n'; });
    var xref = pdf.length;
    pdf += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n';
    offs.forEach(function (n) { pdf += ('0000000000' + n).slice(-10) + ' 00000 n \n'; });
    pdf += 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R /Info 7 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
    var bytes = new Uint8Array(pdf.length);          /* every character above is ASCII */
    for (var i = 0; i < pdf.length; i++) bytes[i] = pdf.charCodeAt(i);
    return new Blob([bytes], { type: 'application/pdf' });
  }

  function download(o, filename) {
    var url = URL.createObjectURL(make(o));
    var a = document.createElement('a');
    a.href = url; a.download = filename || 'certificate.pdf';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  root.WrenSigningCert = { make: make, download: download };
})(window);
