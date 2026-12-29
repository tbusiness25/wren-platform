(function () {
  'use strict';
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  var BANDS = [['overdue', 'Overdue', true], ['today', 'Due today', true], ['this_week', 'This week', true],
    ['next_week', 'Next week', false], ['this_month', 'This month', false], ['later', 'Later', false],
    ['none', 'No date', false]];
  var KIND = { do: 'To do', decide: 'Decision', waiting: 'Waiting on someone', claude: 'Claude is building' };
  function fmt(d) {
    if (!d) return '';
    var x = new Date(String(d).slice(0, 10) + 'T12:00:00');
    return isNaN(x) ? '' : x.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  }
  function css() {
    if (document.getElementById('wov-css')) return;
    var st = document.createElement('style'); st.id = 'wov-css';
    st.textContent =
      '#tk-owner-view{margin-top:24px}' +
      '.wov-head{font-size:13px;font-weight:800;text-transform:uppercase;letter-spacing:.05em;color:var(--c-text-dim,#94a3b8);margin:0 0 4px}' +
      '.wov-note{font-size:12px;color:var(--c-text-dim,#94a3b8);margin:0 0 10px;line-height:1.4}' +
      '.wov-band{background:var(--c-surface);border:1px solid var(--c-border);border-radius:12px;margin-bottom:8px}' +
      '.wov-band>summary{cursor:pointer;min-height:44px;display:flex;align-items:center;padding:0 14px;font-weight:700;color:var(--c-text);list-style:none}' +
      '.wov-band>summary::-webkit-details-marker{display:none}' +
      '.wov-band.od>summary{color:#ef4444}' +
      '.wov-row{padding:10px 14px;border-top:1px solid var(--c-border)}' +
      '.wov-t{font-size:15px;font-weight:600;color:var(--c-text);line-height:1.3}' +
      '.wov-m{font-size:12px;color:var(--c-text-dim,#94a3b8);margin-top:4px}';
    document.head.appendChild(st);
  }
  async function load() {
    var host = document.getElementById('tk-owner-view');
    if (!host || !window.Wren || !window.Wren.api) return;
    var d;
    try { d = await window.Wren.api('/api/tasks/owner-view'); } catch (e) { return; }
    if (!d || !Array.isArray(d.tasks)) return;
    css();
    var who = (d.owner && d.owner.name) || 'the owner';
    var by = {};
    d.tasks.forEach(function (t) { (by[t.due_band || 'none'] = by[t.due_band || 'none'] || []).push(t); });
    var html = '<div class="wov-head">' + esc(who) + '’s list · read-only (' + d.tasks.length + ')</div>'
      + '<div class="wov-note">What ' + esc(who) + ' is working on, so you can see it. You can’t change these.'
      + (d.hidden_count ? ' Money, staff/HR, IT/security and unsorted items (' + d.hidden_count + ') aren’t shown.' : '')
      + '</div>';
    BANDS.forEach(function (b) {
      var list = by[b[0]]; if (!list || !list.length) return;
      html += '<details class="wov-band' + (b[0] === 'overdue' ? ' od' : '') + '"' + (b[2] ? ' open' : '') + '>'
        + '<summary>' + esc(b[1]) + ' (' + list.length + ')</summary>'
        + list.map(function (t) {
          var due = t.hard_deadline && (!t.due_date || String(t.hard_deadline) < String(t.due_date)) ? t.hard_deadline : t.due_date;
          var meta = [t.area, KIND[t.action_kind] || '', due ? 'due ' + fmt(due) : '',
            t.priority === 'urgent' ? 'urgent' : ''].filter(Boolean).join(' · ');
          return '<div class="wov-row"><div class="wov-t">' + esc(t.title) + '</div>'
            + (meta ? '<div class="wov-m">' + esc(meta) + '</div>' : '') + '</div>';
        }).join('')
        + '</details>';
    });
    host.innerHTML = html;
  }
  document.addEventListener('wren:ready', load);
}());
