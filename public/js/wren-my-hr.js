'use strict';
/* b711 — My HR, drawn once. Seed's /my-hr.html (a person's own) and Roost's /staff/my-hr.html?staff=N
 * (a manager looking) both call WrenMyHr.mount(), so there is one version of the page. */
(function (w) {
  var LC, D, YEAR = 'now', MONTH = null, OPT = {};
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); };
  var day = function (d, o) { return d ? new Date(String(d).slice(0, 10) + 'T00:00:00Z').toLocaleDateString('en-GB', Object.assign({ timeZone: 'UTC' }, o || { day: 'numeric', month: 'short', year: 'numeric' })) : '—'; };
  var h = function (n) { return n == null ? '—' : (Math.round(n * 100) / 100) + ' h'; };
  var DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var CSS = '.mh{max-width:760px;margin:0 auto;color:var(--c-text)} .mh h2{font-size:1.05rem;margin:22px 0 8px} .mh-card{background:var(--c-surface);border:1px solid var(--c-border);border-radius:14px;padding:14px;margin-bottom:12px}'
    + '.mh-muted{color:var(--c-muted);font-size:.85rem;line-height:1.5} .mh-note{border-left:4px solid var(--c-warn);background:color-mix(in srgb, var(--c-warn) 12%, var(--c-surface));border-radius:10px;padding:10px 12px;margin-bottom:12px;font-size:.9rem}'
    + '.mh-row{display:flex;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px solid var(--c-border);font-size:.9rem} .mh-row:last-child{border-bottom:0} .mh-row>span:first-child{min-width:0;overflow-wrap:anywhere} .mh-row>span:last-child{text-align:right}'
    + '.mh-row small{display:block;color:var(--c-muted);font-size:.76rem} .mh-big{font-size:1.7rem;font-weight:800}'
    + '.mh-tabs{display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap} .mh-tab,.mh-btn{min-height:44px;border-radius:10px;border:1px solid var(--c-border-strong);background:var(--c-surface-2);color:var(--c-text);font:600 .88rem inherit;font-family:inherit;padding:0 14px;cursor:pointer}'
    + '.mh-tab.on,.mh-btn.pri{background:var(--c-blue);border-color:var(--c-blue);color:var(--c-on-blue)}'
    + '.mh-cal{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:3px;text-align:center;font-size:.78rem} .mh-cal b{color:var(--c-muted);font-size:.68rem} .mh-cal span{padding:7px 0;border-radius:7px;background:var(--c-surface-2);border:1px solid transparent}'
    + '.mh-cal .we{opacity:.72} .mh-cal .off{background:transparent} .mh-cal .today{border-color:var(--c-text)}'
    + '.mh-calhead{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px} .mh-cal-key{display:flex;gap:10px;flex-wrap:wrap;margin-top:8px}'
    + '.mh textarea,.mh select{width:100%;background:var(--c-surface-2);color:var(--c-text);border:1px solid var(--c-border-strong);border-radius:10px;padding:10px;font:inherit;min-height:44px;margin-bottom:8px}'
    + '.mh details summary{cursor:pointer;min-height:44px;display:flex;align-items:center;font-weight:600}';

  function lines() {
    var card = D.leave[YEAR]; var marks = {};
    if (!card) return marks;
    var put = function (a, z, k) { for (var d = a, i = 0; d <= z && i < 400; i++) { marks[d] = marks[d] || k; d = new Date(Date.parse(d + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10); } };
    card.ledger.forEach(function (l) { if (!l.is_void && l.kind === 'bank_holiday') put(l.date, l.date, 'bank_holiday'); });
    card.ledger.forEach(function (l) { if (!l.is_void && l.kind === 'holiday') put(l.date, l.end || l.date, l.status === 'pending' ? 'adjustment' : 'holiday'); });
    ((D.sickness && D.sickness.items) || []).forEach(function (s) { put(s.start, s.end, 'sick'); });
    return marks;
  }
  function calendar() {
    var card = D.leave[YEAR]; if (!card) return '';
    if (!MONTH || MONTH < card.year_start.slice(0, 7) || MONTH > card.year_end.slice(0, 7)) MONTH = (D.today >= card.year_start && D.today <= card.year_end ? D.today : card.year_start).slice(0, 7);
    var first = new Date(MONTH + '-01T00:00:00Z'), lead = (first.getUTCDay() + 6) % 7, marks = lines(), cells = '';
    ['M', 'T', 'W', 'T', 'F', 'S', 'S'].forEach(function (x) { cells += '<b>' + x + '</b>'; });
    for (var i = 0; i < lead; i++) cells += '<span class="off"></span>';
    for (var d = new Date(first); d.getUTCMonth() === first.getUTCMonth(); d.setUTCDate(d.getUTCDate() + 1)) {
      var k = d.toISOString().slice(0, 10), m = marks[k], we = d.getUTCDay() % 6 === 0;
      var weekendMark = we && m !== 'sick' ? null : m;
      cells += '<span class="' + (we ? 'we ' : '') + (k === D.today ? 'today' : '') + '"' + (weekendMark ? ' style="' + LC.typeStyle(weekendMark) + '" title="' + esc(weekendMark === 'adjustment' ? 'Waiting for a decision' : LC.typeOf(weekendMark).label) + '"' : '') + '>' + d.getUTCDate() + '</span>';
    }
    return '<div class="mh-card"><div class="mh-calhead"><button type="button" class="mh-btn" data-month="-1" aria-label="Previous month">‹</button><strong>' + day(MONTH + '-01', { month: 'long', year: 'numeric' }) + '</strong><button type="button" class="mh-btn" data-month="1" aria-label="Next month">›</button></div>'
      + '<div class="mh-cal">' + cells + '</div><div class="mh-cal-key mh-muted">' + LC.legend(['holiday', 'bank_holiday', 'sick']) + '<span>Waiting for a decision shows in green.</span></div></div>';
  }

  function leaveSection() {
    var tabs = '';
    if (D.leave.now && D.leave.next) tabs = '<div class="mh-tabs">' + ['now', 'next'].map(function (k) {
      var c = D.leave[k]; return '<button type="button" class="mh-tab' + (YEAR === k ? ' on' : '') + '" data-year="' + k + '">' + (k === 'next' && D.new_rule_from === c.year_start ? 'From January ' + c.year_start.slice(0, 4) : esc(c.year)) + '</button>';
    }).join('') + '</div>';
    var card = D.leave[YEAR];
    if (!card) return tabs + '<div class="mh-card mh-muted">Your holiday figures could not be worked out just now.</div>';
    var how = !card.balance.set ? '' : card.model === 'weeks_plus_bh'
      ? 'You get 5 weeks of your own hours as holiday. Bank holidays are separate: you have your own bank-holiday hours for them, and any left over are yours to book. They never come out of your 5 weeks.'
      : 'This year is worked out the old way, as BrightHR does it: 5.6 weeks of your hours, with bank holidays coming out of that.';
    var parts = card.allowance.parts;   // 27 Dec 2026: their working days changed during the year
    if (parts) how += ' Your working days changed during the year, so each part of it counts the days you worked then: ' + parts.map(function (p) { return day(p.from, { day: 'numeric', month: 'long' }) + ' to ' + day(p.to, { day: 'numeric', month: 'long' }) + ', ' + h(p.hours); }).join('; ') + '.';
    var co = card.carry_over;           // question 28: what came with them, and why it may be less than was left
    if (co) how += ' You had ' + h(co.left_over_hours) + ' left from last year' + (co.not_carried_hours > 0 ? ' and ' + h(co.applied_hours) + ' comes with you, because at most ' + co.limit_days + (co.limit_days === 1 ? ' day' : ' days') + ' can be carried over' + (co.agreed_by ? ' (agreed by ' + co.agreed_by + ')' : '. If you could not take it because of sickness or family leave, tell your manager')
      : ', and all of it comes with you' + (co.agreed_by ? ' (agreed by ' + co.agreed_by + ')' : '')) + '.';
    return tabs + '<div id="mh-card"></div><p class="mh-muted">' + how + '</p>'
      + '<div class="mh-card"><details' + (OPT.open ? ' open' : '') + '><summary>Every hour, line by line</summary><div id="mh-lines"></div></details>'
      + (card.balance.set ? '<details><summary>How your hours were worked out</summary><div id="mh-workings"></div></details>' : '') + '</div>' + calendar();
  }

  function draw(el) {
    var p = D.person, pt = D.pattern;
    var s = '';
    if (D.switch && D.switch.message) s += '<div class="mh-note" role="note">' + esc(D.switch.message) + '</div>';
    s += '<h2 style="margin-top:0">What am I owed?</h2>' + leaveSection();

    s += '<h2>Time off in lieu (TOIL)</h2><div class="mh-card">';
    if (!D.toil) s += '<span class="mh-muted">Could not load this just now.</span>';
    else {
      s += '<div><span class="mh-big">' + h(D.toil.balance_hours) + '</span> <span class="mh-muted">' + (pt.average_day ? 'about ' + (Math.round(D.toil.balance_hours / pt.average_day * 2) / 2) + ' days' : '') + '</span></div>';
      if (D.toil.entries.length) s += '<details><summary>Where it came from</summary>' + D.toil.entries.map(function (e) { return '<div class="mh-row"><span>' + esc(e.type) + '<small>' + esc(day(e.date)) + (e.reason ? ' · ' + esc(e.reason) : '') + '</small></span><span>' + h(e.hours) + '</span></div>'; }).join('') + '</details>';
    }
    s += '</div>';

    s += '<h2>My rota hours</h2>';
    s += (D.rota || []).map(function (wk) {
      return '<div class="mh-card"><div class="mh-row"><strong>' + wk.label + ' <small>' + esc(day(wk.from, { day: 'numeric', month: 'short' })) + ' to ' + esc(day(wk.to, { day: 'numeric', month: 'short' })) + '</small></strong><strong>' + (wk.shifts.length ? h(wk.hours) : '') + '</strong></div>'
        + (wk.shifts.length ? wk.shifts.map(function (x) { return '<div class="mh-row"><span>' + esc(day(x.date, { weekday: 'long', day: 'numeric', month: 'short' })) + '<small>' + esc(x.room || '') + (x.break_mins ? ' · ' + x.break_mins + ' min break' : '') + '</small></span><span>' + (x.is_absent ? 'Away' : esc(x.start) + '–' + esc(x.end)) + '</span></div>'; }).join('')
          : '<div class="mh-muted">No published shifts yet.</div>') + '</div>';
    }).join('');

    s += '<h2>My hours and job</h2><div class="mh-card">'
      + '<div class="mh-row"><span>Job title</span><span style="text-transform:capitalize">' + esc(p.job_title || '—') + '</span></div>'
      + '<div class="mh-row"><span>Started</span><span>' + (p.start_date ? esc(day(p.start_date)) + (p.service ? '<small>' + esc(p.service) + '</small>' : '') : 'Not on file') + '</span></div>'
      + '<div class="mh-row"><span>Contracted hours a week</span><span>' + (pt.set ? h(pt.weekly_hours) : 'No working pattern on file yet') + '</span></div>';
    if (pt.set) s += [1, 2, 3, 4, 5, 6, 0].filter(function (n) { return n >= 1 && n <= 5 || pt.day_hours[n]; }).map(function (n) { return '<div class="mh-row"><span>' + DOW[n] + '</span><span>' + (pt.day_hours[n] ? h(pt.day_hours[n]) : 'Day off') + '</span></div>'; }).join('')
      + (p.contracted_hours != null && Math.abs(p.contracted_hours - pt.weekly_hours) > 0.5 ? '<div class="mh-muted">Your staff record says ' + h(p.contracted_hours) + ' a week but your working pattern adds up to ' + h(pt.weekly_hours) + '. Holiday is worked out from the pattern. If that is wrong, tell the owner below.</div>' : '');
    s += '</div>';

    s += '<h2>My sickness record</h2><div class="mh-card">';
    if (!D.sickness) s += '<span class="mh-muted">Could not load this just now.</span>';
    else {
      s += '<div class="mh-muted">Last 12 months: ' + D.sickness.occasions_12m + (D.sickness.occasions_12m === 1 ? ' time' : ' times') + ', ' + D.sickness.days_12m + ' days. Only you and managers see this.</div>';
      s += D.sickness.items.length ? D.sickness.items.map(function (x) {
        var rtw = x.form_id ? 'Return-to-work form' + (x.staff_signed_at ? ' signed by you' : ' waiting for your signature') : (x.rtw_form_at || x.rtw_interview_at ? 'Return-to-work recorded' : 'No return-to-work form on file');
        var more = x.form_id ? '<details><summary>Show the form</summary><div class="mh-muted">Back on ' + esc(day(x.returned_on)) + (x.fit_to_work === true ? ' · fit to work' : x.fit_to_work === false ? ' · not yet fully fit' : '') + (x.adjustments ? '<br>Adjustments: ' + esc(x.adjustments) : '') + (x.staff_comment ? '<br>Your comment: ' + esc(x.staff_comment) : '') + '</div></details>' : '';
        return '<div class="mh-row"><span>' + esc(day(x.start)) + (x.end !== x.start ? ' to ' + esc(day(x.end)) : '') + '<small>' + esc(rtw) + '</small>' + more + '</span><span>' + (x.days != null ? x.days + (x.days === 1 ? ' day' : ' days') : '') + '</span></div>';
      }).join('') : '<div class="mh-row"><span>Nothing in the last two years.</span><span></span></div>';
    }
    s += '</div>';

    s += '<h2>My contract and documents</h2><div class="mh-card">';
    var docs = D.contracts.map(function (c) { return '<div class="mh-row"><span>Contract' + (c.job_title ? ': ' + esc(c.job_title) : '') + '<small>From ' + esc(day(c.start_date)) + (c.contracted_hours ? ' · ' + c.contracted_hours + ' h a week' : '') + (c.staff_signature_at ? ' · signed ' + esc(day(c.staff_signature_at)) : '') + '</small></span><span>' + (c.has_pdf ? '<button type="button" class="mh-btn" data-file="/api/my-hr/contract/' + c.id + '/pdf">Open</button>' : '<small>No copy on file</small>') + '</span></div>'; })
      .concat(D.documents.map(function (d) { return '<div class="mh-row"><span>' + esc(d.title || d.filename || 'Document') + '<small>' + esc(d.category) + ' · ' + esc(day(d.uploaded_at)) + '</small></span><span><button type="button" class="mh-btn" data-file="/api/person-documents/' + d.id + '/file">Open</button></span></div>'; }))
      .concat(D.signed.map(function (d) { return '<div class="mh-row"><span>' + esc(d.title || 'Signed document') + '<small>Signed ' + esc(day(d.signed_at)) + '</small></span><span></span></div>'; }));
    s += docs.length ? docs.join('') : '<div class="mh-muted">Nothing on file yet. If you have a signed contract that is not here, tell the owner below.</div>';
    if (!OPT.manager) s += '<div class="mh-row"><span><a href="/seed/documents.html" style="color:var(--c-blue)">Documents to read and sign ›</a></span><span></span></div>';
    s += '</div>';

    if (!OPT.manager) {
      s += '<h2>Something looks wrong? Tell the owner</h2><div class="mh-card"><div class="mh-muted" style="margin-bottom:8px">This puts a note on the owner’s task list. It does not send an email.</div>'
        + '<label class="mh-muted" for="mh-topic">What is it about?</label><select id="mh-topic"><option value="holiday">Holiday hours</option><option value="bank_holiday">Bank-holiday hours</option><option value="toil">TOIL</option><option value="rota">Rota or hours</option><option value="contract">Contract or working pattern</option><option value="sickness">Sickness record</option><option value="documents">Documents</option><option value="other">Something else</option></select>'
        + '<label class="mh-muted" for="mh-msg">What looks wrong?</label><textarea id="mh-msg" rows="3" maxlength="1000"></textarea><button type="button" class="mh-btn pri" id="mh-send">Tell the owner</button> <span class="mh-muted" id="mh-said" role="status"></span>'
        + (D.raised.length ? '<div style="margin-top:10px">' + D.raised.map(function (r) { return '<div class="mh-row"><span>Note sent ' + esc(day(r.created_at)) + (r.completion_note ? '<small>' + esc(r.completion_note) + '</small>' : '') + '</span><span>' + (r.status === 'done' ? 'Sorted' : r.status === 'cancelled' ? 'Closed' : 'With the owner') + '</span></div>'; }).join('') + '</div>' : '') + '</div>';
    }
    el.innerHTML = '<div class="mh">' + s + '</div>';
    var card = D.leave[YEAR];
    if (card) {
      var shaped = { staff_name: card.year + (card.model === 'weeks_plus_bh' ? ' holiday' : ''), balance: card.balance, buckets: card.buckets, floor: card.floor, allowance: { notSetReason: card.balance.notSetReason, contractWeeks: card.model === 'weeks_plus_bh' ? 5 : 5.6 },
        pattern: { weekly_hours: pt.weekly_hours, days_per_week: pt.days_per_week, has_times: pt.set }, in_days: pt.average_day && card.balance.set ? {
          allowance: Math.round(card.balance.totalAvailableHours / pt.average_day * 2) / 2, taken: Math.round(card.balance.takenHours / pt.average_day * 2) / 2,
          booked: Math.round(card.balance.bookedHours / pt.average_day * 2) / 2, remaining: Math.round(card.balance.remainingHours / pt.average_day * 2) / 2 } : {} };
      LC.render(el.querySelector('#mh-card'), shaped, {});
      LC.renderWorkings(el.querySelector('#mh-workings'), card.allowance.workings);
      var L = el.querySelector('#mh-lines');
      if (card.buckets) LC.renderBuckets(L, shaped, {}); else LC.renderLedger(L, card.ledger.map(function (l, i) { return { id: 'x' + i, kind: l.kind, entry_date: l.date, end_date: l.end, hours: l.hours, label: l.label, status: l.status, is_void: l.is_void, detail: l.why, void_reason: l.why }; }), {});
    }
  }

  async function openFile(url, btn) {
    btn.disabled = true;
    try {
      var r = await fetch(url, { headers: { Authorization: 'Bearer ' + sessionStorage.getItem('wrenToken') } });
      if (!r.ok) { var j = await r.json().catch(function () { return {}; }); throw new Error(j.error || 'It could not be opened.'); }
      var u = URL.createObjectURL(await r.blob()); var a = document.createElement('a'); a.href = u; a.target = '_blank'; a.rel = 'noopener'; a.download = ''; a.click();
      setTimeout(function () { URL.revokeObjectURL(u); }, 60000);
    } catch (e) { alert(e.message); } finally { btn.disabled = false; }
  }

  async function mount(el, opts) {
    OPT = opts || {}; LC = w.WrenLeaveCard;
    if (!document.getElementById('mh-css')) { var st = document.createElement('style'); st.id = 'mh-css'; st.textContent = CSS; document.head.appendChild(st); }
    el.innerHTML = '<div class="mh mh-muted" aria-busy="true">Looking up your record…</div>';
    try { D = await w.Wren.api(OPT.staffId ? '/api/my-hr/staff/' + OPT.staffId : '/api/my-hr'); }
    catch (e) { el.innerHTML = '<div class="mh mh-card">' + esc((e && (e.error || e.message)) || 'Could not load this just now.') + '</div>'; return; }
    // On or after the new rule's first day "now" is already the new year.
    YEAR = OPT.year === 'next' && D.leave.next ? 'next' : 'now';
    draw(el);
    el.onclick = async function (e) {
      var t = e.target.closest('[data-year],[data-month],[data-file],#mh-send'); if (!t) return;
      if (t.dataset.year) { YEAR = t.dataset.year; MONTH = null; draw(el); }
      else if (t.dataset.month) { var m = new Date(MONTH + '-15T00:00:00Z'); m.setUTCMonth(m.getUTCMonth() + Number(t.dataset.month)); MONTH = m.toISOString().slice(0, 7); draw(el); }
      else if (t.dataset.file) openFile(t.dataset.file, t);
      else {
        var said = el.querySelector('#mh-said'); t.disabled = true;
        try { await w.Wren.api('/api/my-hr/wrong', { method: 'POST', body: { topic: el.querySelector('#mh-topic').value, message: el.querySelector('#mh-msg').value } });
          el.querySelector('#mh-msg').value = ''; said.textContent = 'Done. It is on the owner’s list.'; }
        catch (err) { said.textContent = (err && (err.error || err.message)) || 'That did not send.'; }
        t.disabled = false;
      }
    };
    return D;
  }
  w.WrenMyHr = { mount: mount };
})(window);
