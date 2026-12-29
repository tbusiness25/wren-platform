/* late-collection.js — 26 December 2026 (task 771).
 * After a child is signed out past closing time, ask who stayed and write it down; then, if slips are switched on, show the late slip.
 * The server decides whether to ask (`late` in the answer to POST /api/attendance/sign-out). With the switch off there is no `late`, and
 * nothing here ever opens.
 *   LateCollection.ask({ child_id, name, collected_by, late: { minutes, closing, now } })
 */
(function () {
  'use strict';
  var CSS = '.lcd{margin:auto;border:1px solid var(--c-border);background:var(--c-surface);color:var(--c-text);border-radius:16px;padding:16px;width:min(480px,calc(100vw - 24px));max-height:88vh;overflow:auto;box-sizing:border-box}' +
    '.lcd::backdrop{background:color-mix(in srgb,var(--c-bg) 70%,transparent)}.lcd h2{margin:0 0 6px;font-size:1.08rem}.lcd p{margin:0 0 12px;color:var(--c-muted);font-size:.88rem;line-height:1.5}' +
    '.lcd label{display:block;font-size:.8rem;font-weight:600;color:var(--c-muted);margin:12px 0 5px}.lcd input,.lcd select{width:100%;box-sizing:border-box;min-height:46px;border:1px solid var(--c-border);background:var(--c-bg);color:var(--c-text);border-radius:10px;padding:9px 12px;font:inherit}' +
    '.lcd-row{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px}.lcd button{min-height:46px;border:1px solid var(--c-border);background:var(--c-bg);color:var(--c-text);border-radius:12px;padding:9px 16px;font:inherit;font-weight:600;cursor:pointer;flex:1 1 140px}' +
    '.lcd button.go{background:var(--c-blue);border-color:var(--c-blue);color:var(--c-on-blue)}.lcd-msg{min-height:1.3em;margin:10px 0 0!important}.lcd-msg.bad{color:var(--c-danger)}' +
    '.lcd-slip{border:1px solid var(--c-border);border-radius:12px;padding:14px;margin:0 0 4px;line-height:1.6;font-size:.94rem}.lcd-slip b{font-size:1.02rem}' +
    '@media print{body>*:not(.lcd){display:none!important}.lcd{margin:0;position:static;border:0;width:auto;max-height:none}.lcd-row,.lcd-msg{display:none!important}}';
  var dlg;
  function pounds(p) { return '£' + (p % 100 ? (p / 100).toFixed(2) : p / 100); }
  function make(tag, text, props) { var e = document.createElement(tag); if (text != null) e.textContent = text; return Object.assign(e, props || {}); }
  function shell(title) {
    if (!document.getElementById('lcd-css')) document.head.appendChild(make('style', CSS, { id: 'lcd-css' }));
    if (dlg) dlg.remove();
    dlg = make('dialog', null, { className: 'lcd' }); dlg.setAttribute('aria-label', title); dlg.appendChild(make('h2', title));
    document.body.appendChild(dlg); return dlg;
  }

  function ask(o) {
    var d = shell('Collected after ' + o.late.closing);
    d.appendChild(make('p', (o.name || 'This child') + ' is signed out. Write down the late collection, or choose “Not late” if the child had already gone.'));
    d.appendChild(make('label', 'Time the child left', { htmlFor: 'lcd-at' }));
    var at = make('input', null, { type: 'time', id: 'lcd-at', value: o.late.now, min: o.late.closing, max: o.late.now }); d.appendChild(at);
    d.appendChild(make('label', 'The two people who stayed', { htmlFor: 'lcd-one' }));
    var one = make('select', null, { id: 'lcd-one' }), two = make('select', null, { id: 'lcd-two' });
    two.setAttribute('aria-label', 'Second person who stayed'); two.style.marginTop = '8px'; d.append(one, two);
    d.appendChild(make('label', 'Reason, if they gave one', { htmlFor: 'lcd-why' }));
    var why = make('input', null, { id: 'lcd-why', maxLength: 300, placeholder: 'For example: train delayed, rang at 17:50' }); d.appendChild(why);
    var row = make('div', null, { className: 'lcd-row' }), go = make('button', 'Write it down', { type: 'button', className: 'go' }), no = make('button', 'Not late', { type: 'button' });
    row.append(go, no); d.appendChild(row); var msg = make('p', '', { className: 'lcd-msg' }); msg.setAttribute('role', 'status'); d.appendChild(msg);
    no.addEventListener('click', function () { d.close(); });
    function options(rows) {
      var me = (Wren.getUser && Wren.getUser()) || {};
      // whoever is still at work first, then everybody else, in case somebody forgot to clock in
      rows.sort(function (a, b) { return (!!(b.clock_in && !b.clock_out) - !!(a.clock_in && !a.clock_out)) || String(a.first_name).localeCompare(String(b.first_name)); });
      [[one, 'Choose the first person'], [two, 'Choose the second person']].forEach(function (x) {
        x[0].textContent = ''; x[0].appendChild(make('option', x[1], { value: '' }));
        rows.forEach(function (s) { x[0].appendChild(make('option', (s.shown_first_name || s.first_name) + ' ' + (s.last_name || ''), { value: s.id })); });
      });
      one.value = rows.some(function (s) { return Number(s.id) === Number(me.id); }) ? me.id : '';
    }
    Wren.api('/api/attendance/staff/today').then(function (r) { options(Array.isArray(r) ? r : (r.staff || [])); })
      .catch(function () { msg.className = 'lcd-msg bad'; msg.textContent = 'The staff list could not be loaded. Close this and tell a manager.'; });
    go.addEventListener('click', function () {
      var ids = [one.value, two.value].filter(Boolean).map(Number);
      if (ids.length < 2 || ids[0] === ids[1]) { msg.className = 'lcd-msg bad'; msg.textContent = 'Choose the two people who stayed. If only one did, tell a manager.'; (one.value ? two : one).focus(); return; }
      go.disabled = true; msg.className = 'lcd-msg'; msg.textContent = 'Saving…';
      Wren.api('/api/attendance/late', { method: 'POST', body: { child_id: Number(o.child_id), collected_at: at.value, stayed_ids: ids, reason: why.value, collected_by: o.collected_by || null } })
        .then(function (r) { if (r.slip) slip(r, o); else { d.close(); if (Wren.toast) Wren.toast('Late collection written down', 'success'); } })
        .catch(function (e) { go.disabled = false; msg.className = 'lcd-msg bad'; msg.textContent = (e && (e.error || e.message)) || 'That did not save. Please try again.'; });
    });
    d.showModal();
  }

  function slip(r, o) {
    var d = shell('Late slip'), box = make('div', null, { className: 'lcd-slip' });
    var day = new Date(r.date + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    box.append(make('b', o.name || ''), make('div', day), make('div', 'Collected at ' + r.collected_at + '. We close at ' + r.closing + '.'),
      make('div', 'Late collection charge: ' + pounds(r.charge_pence) + '.'),
      make('div', 'Two members of staff stayed with your child. The charge goes to them in full. The nursery does not keep it.'),
      make('div', 'A bad journey happens to everyone. Please ring us if you are held up.'));
    d.appendChild(box);
    var row = make('div', null, { className: 'lcd-row' }), pr = make('button', 'Print', { type: 'button' }), ok = make('button', 'Slip given', { type: 'button', className: 'go' }), x = make('button', 'Close without giving it', { type: 'button' });
    row.append(ok, pr, x); d.appendChild(row);
    var msg = make('p', 'A manager can still let this off.', { className: 'lcd-msg' }); d.appendChild(msg);
    pr.addEventListener('click', function () { window.print(); }); x.addEventListener('click', function () { d.close(); });
    ok.addEventListener('click', function () {
      Wren.api('/api/attendance/late/' + r.id + '/slip-given', { method: 'POST' }).then(function () { d.close(); if (Wren.toast) Wren.toast('Late slip given', 'success'); })
        .catch(function (e) { msg.className = 'lcd-msg bad'; msg.textContent = (e && e.error) || 'That did not save. Please try again.'; });
    });
    d.showModal();
  }

  window.LateCollection = { ask: ask, slip: slip, pounds: pounds };
})();
