/* wren-obs-gaps.js — "Who needs one": the Report Tracker's list of children nobody has written about lately.
 *
 * INSET feedback 7 ("hard to be sure every child gets one") and 26 ("see which areas a child is short of").
 * The grid beside it only lists children who HAVE observations, busiest first, so the children it matters for were
 * missing from it. This lists every child in the room, longest gap first, with the areas of learning not seen since
 * the start of last month. Facts only: no target and no score, because how often to write one is the nursery's decision.
 *
 * It reads what Nest already serves (key children, today's register, observations) and stores nothing.
 */
(function (global) {
  'use strict';
  var PRIME = [['Communication and Language', 'Communication'], ['Personal, Social and Emotional Development', 'PSED'], ['Physical Development', 'Physical']];
  var REST = [['Literacy', 'Literacy'], ['Mathematics', 'Maths'], ['Understanding the World', 'The world'], ['Expressive Arts and Design', 'Arts']];
  var LOOK_DAYS = 14, CAP = 200, TZ = 'Europe/London';
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function ymd(d) { return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(d)); }
  function daysAgo(at) { return Math.round((Date.parse(ymd(Date.now()) + 'T00:00:00Z') - Date.parse(ymd(at) + 'T00:00:00Z')) / 864e5); }
  function under2(dob) { if (!dob) return false; var b = new Date(dob), n = new Date(); return new Date(b.getFullYear() + 2, b.getMonth(), b.getDate()) > n; }
  function list(x) { return Array.isArray(x) ? x : (x && (x.rows || x.children)) || []; }
  function css() {
    if (document.getElementById('og-css')) return;
    var s = document.createElement('style'); s.id = 'og-css';
    s.textContent = '.og-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;background:var(--c-surface);border:1px solid var(--c-border);border-radius:12px;padding:10px 12px;margin-bottom:8px}' +
      '.og-who{flex:1 1 190px;min-width:0}.og-who b{color:var(--c-text);font-size:.92rem}.og-last{font-size:.8rem;color:var(--c-muted);margin-top:2px}' +
      '.og-in{font-size:.72rem;font-weight:700;color:var(--c-text);border:1px solid var(--c-border);border-radius:999px;padding:1px 8px;margin-left:6px;white-space:nowrap}' +
      '.og-areas{font-size:.78rem;color:var(--c-text);margin-top:4px}.og-go{display:inline-flex;align-items:center;min-height:44px;padding:0 14px;border-radius:10px;border:1px solid var(--c-blue);color:var(--c-text);text-decoration:none;font-size:.84rem;font-weight:700}' +
      '.og-note{font-size:.8rem;color:var(--c-muted);margin:0 2px 10px;line-height:1.5}';
    document.head.appendChild(s);
  }
  // opts: { room, mine, staff, ids }   →   Promise<{ rows, since, areaGaps, inToday, inWithout }>
  function work(api, opts) {
    var from = new Date(Date.now() - LOOK_DAYS * 864e5).toISOString();
    var grid = function (area) { return api('/api/observations/monthly-grid?months=2' + (area ? '&area=' + encodeURIComponent(area) : '')); };
    var areas = PRIME.concat(REST);
    return Promise.all([api('/api/key-children'), api('/api/observations?from=' + encodeURIComponent(from) + '&limit=' + CAP),
      api('/api/attendance/register').catch(function () { return null; }), grid('')].concat(areas.map(function (a) { return grid(a[0]); }))).then(function (r) {
      var me = (r[0].me || {}).id, recent = list(r[1]), reg = r[2] ? list(r[2]) : null, all = {}, last = {}, here = {};
      list(r[3]).forEach(function (k) { all[k.child_id] = k.total; });
      recent.forEach(function (o) { var t = o.created_at; if (!last[o.child_id] || t > last[o.child_id]) last[o.child_id] = t; });
      // 200 is the most the server sends: past the oldest one it sent, "nothing since" is as far as this page can say
      var back = recent.length >= CAP ? daysAgo(recent[recent.length - 1].created_at) : LOOK_DAYS;
      (reg || []).forEach(function (c) { if (c.sign_in_time && !c.sign_out_time) here[c.child_id || c.id] = true; });
      var seen = areas.map(function (a, i) { var m = {}; list(r[4 + i]).forEach(function (k) { m[k.child_id] = k.total; }); return m; });
      var rows = [];
      (r[0].rooms || []).forEach(function (room) { (room.children || []).forEach(function (c) {
        if (opts.ids && opts.ids.length) { if (opts.ids.indexOf(Number(c.id)) === -1) return; }
        else if (opts.room && String(room.id) !== String(opts.room)) return;
        if (opts.mine && Number(c.key_person_id) !== Number(me)) return;
        if (opts.staff && Number(c.key_person_id) !== Number(opts.staff)) return;
        var young = under2(c.date_of_birth);     // the youngest: the EYFS puts the three prime areas first, so only those are listed
        rows.push({ id: c.id, name: c.name, room: room.name, here: !!here[c.id], days: last[c.id] ? daysAgo(last[c.id]) : null, any: !!all[c.id], young: young,
          gaps: areas.filter(function (a, i) { return !seen[i][c.id] && (!young || i < PRIME.length); }).map(function (a) { return a[1]; }) });
      }); });
      rows.sort(function (a, b) { var x = a.days === null ? (a.any ? 900 : 999) : a.days, y = b.days === null ? (b.any ? 900 : 999) : b.days; return y - x || b.gaps.length - a.gaps.length || a.name.localeCompare(b.name); });
      var d = new Date(), first = new Date(d.getFullYear(), d.getMonth() - 1, 1), areaGaps = {};
      rows.forEach(function (x) { x.gaps.forEach(function (g) { areaGaps[g] = (areaGaps[g] || 0) + 1; }); });
      var inNow = rows.filter(function (x) { return x.here; });
      return { rows: rows, back: back, since: first.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }), areaGaps: areaGaps, register: !!reg,
        inToday: inNow.length, inWithout: inNow.filter(function (x) { return x.days !== 0; }).length };
    });
  }
  function lastWords(x, w) {
    if (x.days === 0) return 'Written about today';
    if (x.days === 1) return 'Last one yesterday';
    if (x.days !== null) return 'Last one ' + x.days + ' days ago';
    return x.any ? 'Nothing in the last ' + w.back + ' days' : 'Nothing since ' + w.since;
  }
  function render(host, summ, opts) {
    css(); summ.textContent = ''; host.innerHTML = '<div class="ot-empty">Loading…</div>';
    var turn = host._ogTurn = (host._ogTurn || 0) + 1;
    return work(function (u) { return global.Wren.api(u); }, opts || {}).then(function (w) {
      if (turn !== host._ogTurn) return;         // a later tap already asked for something else
      if (!w.rows.length) { host.innerHTML = '<div class="ot-empty">No children match these filters.</div>'; return; }
      var least = Object.keys(w.areaGaps).sort(function (a, b) { return w.areaGaps[b] - w.areaGaps[a]; })[0];
      summ.textContent = (w.register && w.inToday ? w.inWithout + ' of the ' + w.inToday + ' children in now ' + (w.inWithout === 1 ? 'has' : 'have') + ' nothing written today. ' : '') +
        (least ? least + ' is seen least: ' + w.areaGaps[least] + ' of ' + w.rows.length + ' children have none since ' + w.since + '.' : 'Every child has every area since ' + w.since + '.');
      host.innerHTML = '<p class="og-note">Longest gap first. An area is listed when nothing has been linked to it since ' + esc(w.since) + '. For children under two, only the three prime areas are listed.</p>' +
        w.rows.map(function (x) {
          return '<div class="og-row"><div class="og-who"><b>' + esc(x.name) + '</b>' + (x.here ? '<span class="og-in">In now</span>' : '') +
            '<div class="og-last">' + esc(lastWords(x, w)) + ' · ' + esc(x.room) + '</div>' +
            (x.gaps.length ? '<div class="og-areas">Not seen yet: ' + esc(x.gaps.join(', ')) + '</div>' : '') +
            '</div><a class="og-go" href="/ey/observation/new?child=' + Number(x.id) + '" aria-label="Write an observation for ' + esc(x.name) + '">Write one</a></div>';
        }).join('');
    }).catch(function (e) { if (turn === host._ogTurn) host.innerHTML = '<div class="ot-empty">Could not load this list: ' + esc((e && (e.error || e.message)) || 'try again') + '</div>'; });
  }
  global.WrenObsGaps = { render: render, work: work };
}(window));
