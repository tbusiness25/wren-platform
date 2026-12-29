'use strict';
/* b711 — "Log sickness or TOIL" after the day, defaulting to yesterday. Mounted on Roost Time off and on the
 * HR approvals page into [data-leave-log]. Managers only: the server refuses anyone else. */
(function (w) {
  function mount() {
    var el = document.querySelector('[data-leave-log]');
    if (!el || el.dataset.done || !w.Wren || !w.Wren.user) return;
    if (['manager', 'deputy_manager', 'admin', 'owner'].indexOf(w.Wren.user.role) < 0) return;
    el.dataset.done = '1';
    var y = new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
    var F = 'min-height:44px;width:100%;box-sizing:border-box;background:var(--c-surface-2);color:var(--c-text);border:1px solid var(--c-border-strong);border-radius:10px;padding:8px 10px;font:inherit';
    var L = 'display:block;font-size:.78rem;color:var(--c-muted)';
    el.innerHTML = '<details style="background:var(--c-surface);border:1px solid var(--c-border);border-radius:14px;padding:6px 14px;margin-bottom:16px;color:var(--c-text)">'
      + '<summary style="cursor:pointer;min-height:44px;display:flex;align-items:center;font-weight:700">Log sickness or TOIL</summary>'
      + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:6px 0 10px">'
      + '<label style="' + L + '">Who<select data-f="staff" style="' + F + '"><option value="">Choose…</option></select></label>'
      + '<label style="' + L + '">What<select data-f="type" style="' + F + '"><option value="sick">Sickness</option><option value="toil_earned">TOIL earned</option><option value="toil_used">TOIL used</option></select></label>'
      + '<label style="' + L + '">Day<input data-f="date" type="date" value="' + y + '" max="' + new Date().toLocaleDateString('en-CA') + '" style="' + F + '"></label>'
      + '<label style="' + L + '" data-w="end">Last day (if more than one)<input data-f="end" type="date" style="' + F + '"></label>'
      + '<label style="' + L + '" data-w="hours" hidden>Hours<input data-f="hours" type="number" min="0.25" max="24" step="0.25" style="' + F + '"></label>'
      + '<label style="' + L + '">Note (optional)<input data-f="note" maxlength="500" style="' + F + '"></label></div>'
      + '<button type="button" class="btn btn-primary" style="min-height:44px;margin-bottom:8px">Save</button> <span role="status" style="font-size:.85rem;color:var(--c-muted)"></span></details>';
    var f = function (n) { return el.querySelector('[data-f="' + n + '"]'); };
    f('type').onchange = function () {
      var s = f('type').value === 'sick';
      el.querySelector('[data-w="end"]').hidden = !s; el.querySelector('[data-w="hours"]').hidden = s;
      el.querySelector('[data-w="end"]').style.display = s ? 'block' : 'none'; el.querySelector('[data-w="hours"]').style.display = s ? 'none' : 'block';
    };
    f('type').onchange();
    w.Wren.api('/api/staff').then(function (r) {
      (Array.isArray(r) ? r : r.staff || []).filter(function (p) { return p.is_active !== false && !p.is_demo; }).forEach(function (p) {
        var o = document.createElement('option'); o.value = p.id; o.textContent = ((p.first_name || '') + ' ' + (p.last_name || '')).trim() || p.name || ('Staff ' + p.id); f('staff').appendChild(o);
      });
    }).catch(function () {});
    el.querySelector('button').onclick = async function () {
      var btn = this, said = el.querySelector('[role="status"]'); btn.disabled = true; said.textContent = '';
      try {
        var r = await w.Wren.api('/api/leave/log', { method: 'POST', body: { staff_id: f('staff').value, type: f('type').value, date: f('date').value, end_date: f('type').value === 'sick' ? f('end').value : undefined, hours: f('hours').value, note: f('note').value } });
        said.textContent = 'Saved for ' + r.date + '.' + (r.type === 'sick' ? ' The return-to-work follow-up is on the absence page.' : '');
        f('note').value = ''; f('hours').value = ''; f('end').value = '';
      } catch (e) { said.textContent = (e && (e.error || e.message)) || 'That did not save.'; }
      btn.disabled = false;
    };
  }
  document.addEventListener('wren:ready', mount);
  if (document.readyState === 'complete') mount(); else w.addEventListener('load', mount);
})(window);
