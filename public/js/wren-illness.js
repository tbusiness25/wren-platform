/* b719 (8 Dec 2026) — the illness tracker on the staff apps.
 *
 *   WrenIllness.managerPage(el)   Roost → Illness tracker: cases, Confirm / Not infectious / Cleared / Change return date,
 *                                 Log a case, what families have been told, health protection team alerts, history, CSV.
 *   WrenIllness.rulesPage(el)     Roost → Illness rules: UKHSA's rule beside the setting's own, per illness; settings.
 *   WrenIllness.staffPage(el, o)  Seed and Nest → Illnesses at nursery: read only. o.nest = a room tablet.
 *
 * Built with DOM nodes and textContent: nothing a parent typed can become markup.
 * Colours come from tokens (public/css/wren-illness.css). No colour literal in this file.
 */
(function () {
  'use strict';
  function h(tag, attrs, kids) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    });
    (Array.isArray(kids) ? kids : kids === undefined ? [] : [kids]).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    });
    return el;
  }
  function api(path, opt) { return window.Wren.api('/api/infection' + path, opt); }
  function errText(e) { return (e && (e.error || e.message)) || 'Something went wrong. Try again.'; }
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function day(ymd) {
    if (!ymd) return '';
    var p = String(ymd).slice(0, 10).split('-').map(Number);
    return DAYS[new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay()] + ' ' + p[2] + ' ' + MONTHS[p[1] - 1];
  }
  function stamp(iso) { try { return new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/London' }); } catch (e) { return ''; } }
  function today() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
  function lowerName(n) { return /^(E\. coli|COVID|[A-Z]{2,})/.test(n || '') ? n : String(n || '').charAt(0).toLowerCase() + String(n || '').slice(1); }
  function pill(text, kind) { return h('span', { class: 'il-pill' + (kind ? ' ' + kind : ''), text: text }); }
  function dl(pairs) {
    var el = h('dl', { class: 'il-dl' });
    pairs.forEach(function (p) { if (p && p[1] !== null && p[1] !== undefined && p[1] !== '') { el.appendChild(h('dt', { text: p[0] })); el.appendChild(h('dd', null, p[1])); } });
    return el;
  }
  function dialog(title, body, buttons) {
    var d = h('dialog', { class: 'il-dialog', 'aria-label': title });
    var msg = h('div', { class: 'il-msg', role: 'status', 'aria-live': 'polite' });
    var foot = h('div', { class: 'il-dialog-foot' });
    function close() { try { d.close(); } catch (e) {} d.remove(); }
    (buttons || []).forEach(function (b) {
      var btn = h('button', { type: 'button', class: 'il-btn' + (b.primary ? ' primary' : ''), text: b.label });
      btn.addEventListener('click', function () {
        btn.disabled = true; msg.className = 'il-msg'; msg.textContent = 'Working…';
        Promise.resolve().then(function () { return b.run(); }).then(function (keep) { if (keep !== true) close(); else { btn.disabled = false; msg.textContent = ''; } })
          .catch(function (e) { btn.disabled = false; msg.className = 'il-msg err'; msg.textContent = errText(e); });
      });
      foot.appendChild(btn);
    });
    foot.appendChild(h('button', { type: 'button', class: 'il-btn', text: 'Close', onclick: close }));
    d.appendChild(h('h2', { text: title })); d.appendChild(body); d.appendChild(msg); d.appendChild(foot);
    document.body.appendChild(d);
    try { d.showModal(); } catch (e) { d.setAttribute('open', ''); }
    return { el: d, close: close };
  }
  function field(label, input, hint) { return h('div', { class: 'il-f' }, [h('label', null, [label, input]), hint ? h('div', { class: 'il-note', text: hint }) : null]); }
  function select(opts, value) {
    var s = h('select');
    opts.forEach(function (o) { var op = h('option', { value: o[0], text: o[1] }); if (String(o[0]) === String(value == null ? '' : value)) op.selected = true; s.appendChild(op); });
    return s;
  }
  var SEEN_BY = { gp: 'GP', '111': 'NHS 111', pharmacist: 'Pharmacist', hospital: 'Hospital', other: 'Someone else' };
  var STATUS = { reported: ['Reported', 'warn'], confirmed: ['Confirmed', 'bad'], cleared: ['Cleared to return', 'ok'], not_infectious: ['Not infectious', ''] };
  var BASIS = { ukhsa: 'UKHSA rule', nursery: 'our rule', antibiotics: 'our rule after starting treatment', manager: 'set by a manager', no_exclusion: 'no time off needed', when_well: 'when well',
    clinician: 'when their doctor says', ask: 'to agree', needs_date: 'needs a date', unset: 'to confirm' };
  function returnWords(k) { return k.earliest_return_on ? 'Earliest return ' + day(k.earliest_return_on) + (BASIS[k.return_basis] ? ' (' + BASIS[k.return_basis] + ')' : '') : 'Return date: ' + (BASIS[k.return_basis] || 'to confirm'); }

  function summaryCards(sum, staff, opts) {
    opts = opts || {};
    var box = h('div');
    if (!sum.length) box.appendChild(h('div', { class: 'il-card' }, [h('h2', { text: 'No current cases' }), h('p', { class: 'il-sub', text: 'Nothing catching has been reported for a child at the moment.' })]));
    sum.forEach(function (s) {
      var n = s.reported + s.confirmed;
      var rooms = Object.keys(s.rooms).map(function (r) { return r + ': ' + s.rooms[r]; }).join(' · ');
      box.appendChild(h('div', { class: 'il-card', 'data-condition': s.condition_key }, [
        h('h2', null, [s.name + ' ', pill(n === 1 ? '1 case' : n + ' cases', s.confirmed ? 'bad' : 'warn')]),
        h('p', { class: 'il-sub', text: (s.confirmed ? s.confirmed + ' confirmed by a manager' : 'Not yet confirmed by a manager') + (s.reported && s.confirmed ? ', ' + s.reported + ' reported' : '') + ' · ' + rooms + ' · latest ' + day(s.latest_on) }),
        s.what_to_look_for ? h('p', null, [h('strong', { text: 'Watch for: ' }), s.what_to_look_for]) : null,
        s.rule ? h('p', null, [h('strong', { text: 'When they can come back: ' }), s.rule]) : null,
        s.pregnancy || s.immunosuppressed ? h('details', { class: 'il-fold' }, [h('summary', { text: 'If you are pregnant, or have a weakened immune system' }),
          s.pregnancy ? h('p', { text: s.pregnancy }) : null, s.immunosuppressed ? h('p', { text: s.immunosuppressed }) : null,
          h('p', { class: 'il-note', text: 'Speak to your manager as well: they can look at where you work while this is going round.' })]) : null,
        opts.manager && s.hpt ? h('p', { class: 'il-note', text: 'Health protection team: ' + s.hpt }) : null
      ]));
    });
    if (staff && (staff.dv || staff.other)) {
      box.appendChild(h('div', { class: 'il-card' }, [h('h2', { text: 'Staff' }), h('p', { class: 'il-sub', text: 'From the sickness line in the last 14 days. Numbers only.' }),
        h('p', { text: (staff.dv ? staff.dv + ' off with sickness or diarrhoea' : '') + (staff.dv && staff.other ? ' · ' : '') + (staff.other ? staff.other + ' off with something else catching' : '') })]));
    }
    return box;
  }
  function noticesCard(notices, manager) {
    var c = h('div', { class: 'il-card', id: 'il-notices' }, [h('h2', { text: 'What families have been told' })]);
    if (!notices.length) { c.appendChild(h('p', { class: 'il-sub', text: 'Nothing at the moment. Families are told only after a manager confirms a case, and never who it is.' })); return c; }
    notices.forEach(function (n) {
      var line = n.status === 'published' ? 'On the parents app since ' + stamp(n.published_at) : 'Not sent yet: waiting on the review queue';
      if (manager && n.status === 'published' && n.families != null) line += ' · read by ' + n.families_read + ' of ' + n.families + ' families';
      if (n.update_waiting) line += ' · an update (more cases) is waiting on the review queue';
      if (n.window_ends_on) line += ' · closes after ' + day(n.window_ends_on);
      c.appendChild(h('div', { class: 'il-row' }, [h('div', null, [h('div', { class: 'il-row-t', text: n.headline }), h('div', { class: 'il-row-m', text: line })]),
        manager && (n.status === 'pending_review' || n.update_waiting) ? h('a', { class: 'il-btn small', href: '/to-review.html', text: 'Open To review' }) : null]));
    });
    return c;
  }

  // ═══ managers ═══════════════════════════════════════════════════════════════════════════════
  function managerPage(root) {
    var state = { history: false, data: null, conds: null };
    function load() {
      return api('/tracker' + (state.history ? '?history=1&days=180' : '')).then(function (d) { state.data = d; draw(); }).catch(function (e) {
        root.replaceChildren(h('h1', { text: 'Illness tracker' }), h('div', { class: 'il-card' }, h('p', { text: e && e.error === 'not_enabled' ? 'The illness tracker is switched off for this setting.' : errText(e) })));
      });
    }
    function conds() { return state.conds ? Promise.resolve(state.conds) : api('/conditions').then(function (d) { state.conds = d.conditions.filter(function (c) { return c.active && c.category !== 'private'; }); return state.conds; }); }

    function act(k, action, body) { return api('/cases/' + k.id + '/' + action, { method: 'POST', body: body || {} }).then(load); }
    function confirmCase(k) {
      var d = state.data;
      dialog('Confirm this case', h('div', null, [
        h('p', { text: 'You have checked this with the family and it is ' + k.condition_name + '.' }),
        h('p', { text: d.mode === 'on_confirm' ? 'Families will be told straight away, in the parents app: “We have a case of ' + lowerName(k.condition_name) + ' at nursery”. No child is named.'
          : 'A notice for families (“We have a case of ' + lowerName(k.condition_name) + ' at nursery”, no child named) will go on the review queue. It is sent only when it is approved there.' }),
        h('p', { class: 'il-note', text: 'Nothing is emailed or texted.' })]),
      [{ label: 'Confirm the case', primary: true, run: function () { return act(k, 'confirm'); } }]);
    }
    function changeDate(k) {
      var date = h('input', { type: 'date', value: k.earliest_return_on || today() });
      var why = h('input', { type: 'text', maxlength: '300', placeholder: 'For example: GP says all spots have crusted' });
      dialog('Change the return date', h('div', null, [field('Earliest return', date), field('Why', why, 'Kept on the case history. The parent sees the new date on their report.')]),
        [{ label: 'Save the date', primary: true, run: function () { return act(k, 'return_date', { date: date.value, reason: why.value }); } }]);
    }
    function details(k) {
      var body = h('div', null, [dl([
        ['Child', (k.first_name || '') + ' ' + (k.last_name || '') + ' (child ' + k.child_id + ')'], ['Room when reported', k.room_name], ['Illness', k.condition_name + (k.other_text ? ': ' + k.other_text : '')],
        ['Reported', day(k.reported_on) + (k.source === 'staff' ? ', logged by staff' : ', by a parent')], ['Symptoms started', day(k.symptoms_started)],
        [k.start_question === 'episode' ? 'Last episode' : k.start_question === 'swelling' ? 'Swelling started' : 'Rash first appeared', k.rash_or_last_episode_on ? day(k.rash_or_last_episode_on) + (k.rash_or_last_episode_part ? (k.rash_or_last_episode_part === 'am' ? ', morning' : ', afternoon or evening') : '') : null],
        ['Seen by', k.seen_state === 'yes' ? (SEEN_BY[k.seen_by] || 'Yes') + (k.seen_on ? ' on ' + day(k.seen_on) : '') : k.seen_state === 'booked' ? 'Not yet, it is booked' : k.seen_state === 'no' ? 'No' : null],
        ['Diagnosed', k.confirmed === 'yes' ? 'Yes' + (k.confirmed_on ? ', ' + day(k.confirmed_on) : '') : k.confirmed === 'waiting' ? 'Waiting to hear' : k.confirmed === 'no' ? 'No' : null],
        ['Treatment started', k.antibiotics_started_at ? day(k.antibiotics_started_at) + ' at ' + k.antibiotics_started_at.slice(11, 16) : null],
        ['Someone else at home unwell', k.household_unwell === true ? 'Yes' : k.household_unwell === false ? 'No' : null],
        ['Parent’s note', k.parent_notes], ['Return', returnWords(k)], ['Why the date was changed', k.return_override_reason]])]);
      var hist = h('div', { class: 'il-note', text: 'Loading the history…' }); body.appendChild(h('h3', { text: 'History' })); body.appendChild(hist);
      api('/cases/' + k.id + '/audit').then(function (rows) {
        hist.replaceChildren.apply(hist, rows.map(function (r) { return h('div', { text: stamp(r.created_at) + ': ' + r.action.replace(/_/g, ' ') + ' by ' + (r.actor_kind === 'parent' ? 'a parent' : r.by || 'staff') + (Object.keys(r.changes || {}).length && r.action === 'updated' ? ' (' + Object.keys(r.changes).join(', ').replace(/_/g, ' ') + ')' : '') }); }));
      }).catch(function () { hist.textContent = 'The history could not be loaded.'; });
      dialog('Case ' + k.id, body, ['reported', 'confirmed'].includes(k.status) ? [{ label: 'Change details', run: function () { caseForm(k); } }] : []);
    }
    function caseForm(k) {
      Promise.all([conds(), k ? Promise.resolve(null) : window.Wren.api('/api/children')]).then(function (r) {
        var list = r[0], kids = r[1] ? (Array.isArray(r[1]) ? r[1] : r[1].children || []) : [];
        var a = k || {};
        var child = k ? null : select([['', 'Choose a child']].concat(kids.filter(function (c) { return c.is_active !== false; }).sort(function (x, y) { return String(x.first_name).localeCompare(String(y.first_name)); })
          .map(function (c) { return [c.id, (c.preferred_name || c.first_name) + ' ' + (c.last_name || '')]; })), '');
        var cond = select([['', 'Choose the illness']].concat(list.map(function (c) { return [c.key, c.name]; })), a.condition_key);
        var other = h('input', { type: 'text', maxlength: '120', value: a.other_text || '' });
        var started = h('input', { type: 'date', max: today(), value: a.symptoms_started || '' });
        var marker = h('input', { type: 'date', max: today(), value: a.rash_or_last_episode_on || '' });
        var part = select([['', 'Time of day'], ['am', 'Morning'], ['pm', 'Afternoon or evening']], a.rash_or_last_episode_part);
        var seen = select([['', 'Not asked'], ['yes', 'Yes'], ['booked', 'Not yet, it is booked'], ['no', 'No']], a.seen_state);
        var seenBy = select([['', 'Who'], ['gp', 'GP'], ['111', 'NHS 111'], ['pharmacist', 'Pharmacist'], ['hospital', 'Hospital'], ['other', 'Someone else']], a.seen_by);
        var seenOn = h('input', { type: 'date', max: today(), value: a.seen_on || '' });
        var conf = select([['', 'Not asked'], ['yes', 'Yes'], ['waiting', 'Waiting to hear'], ['no', 'No']], a.confirmed);
        var confOn = h('input', { type: 'date', max: today(), value: a.confirmed_on || '' });
        var abx = h('input', { type: 'datetime-local', value: a.antibiotics_started_at || '' });
        var home = select([['', 'Not asked'], ['yes', 'Yes'], ['no', 'No']], a.household_unwell === true ? 'yes' : a.household_unwell === false ? 'no' : '');
        var notes = h('textarea', { rows: '3', maxlength: '500' }); notes.value = a.parent_notes || '';
        var markerF = field('Rash first appeared / last episode / swelling started', h('div', { class: 'il-grid' }, [marker, part]));
        var otherF = field('What is the illness?', other);
        var out = h('div', { class: 'il-warn', hidden: true });
        function answers() { return { condition_key: cond.value, other_text: other.value, symptoms_started: started.value, rash_or_last_episode_on: marker.value, rash_or_last_episode_part: part.value, seen_state: seen.value, seen_by: seenBy.value,
          seen_on: seenOn.value, confirmed: conf.value, confirmed_on: confOn.value, antibiotics_started_at: abx.value, household_unwell: home.value || null, parent_notes: notes.value }; }
        function sync() {
          var c = list.filter(function (x) { return x.key === cond.value; })[0];
          otherF.hidden = cond.value !== 'other'; markerF.hidden = !(c && c.start_question);
          if (!cond.value) { out.hidden = true; return; }
          api('/preview', { method: 'POST', body: { answers: answers() } }).then(function (p) { out.hidden = false; out.textContent = (p.date ? 'Earliest return: ' + day(p.date) + '. ' : p.words + ' ') + (p.rule || ''); }).catch(function () { out.hidden = true; });
        }
        [cond, started, marker, part, abx].forEach(function (i) { i.addEventListener('change', sync); });
        var body = h('div', null, [k ? null : field('Child', child), field('Illness', cond), otherF, field('Symptoms started', started), markerF,
          h('div', { class: 'il-grid' }, [field('Seen by a GP, 111, a pharmacist or hospital?', seen), field('Who', seenBy)]), field('Seen on', seenOn),
          h('div', { class: 'il-grid' }, [field('Diagnosed by them?', conf), field('Date confirmed', confOn)]),
          field('First dose of antibiotics or prescribed treatment', abx, 'Leave empty if none.'), field('Anyone else at home unwell with it?', home), field('Notes', notes), out]);
        sync();
        dialog(k ? 'Change case ' + k.id : 'Log a case', body, [{ label: k ? 'Save' : 'Log the case', primary: true, run: function () {
          if (!k && !child.value) throw { error: 'Choose the child' };
          return (k ? api('/cases/' + k.id, { method: 'PUT', body: { answers: answers() } }) : api('/cases', { method: 'POST', body: { child_id: Number(child.value), answers: answers() } })).then(load);
        } }]);
      }).catch(function (e) { dialog('Log a case', h('p', { text: errText(e) }), []); });
    }
    function downloadCsv() {
      var t = ''; try { t = sessionStorage.getItem('wrenToken') || localStorage.getItem('wrenToken') || ''; } catch (e) {}
      fetch('/api/infection/export.csv', { headers: t ? { Authorization: 'Bearer ' + t } : {}, credentials: 'same-origin' }).then(function (r) { if (!r.ok) throw 0; return r.blob(); }).then(function (b) {
        var a = h('a', { href: URL.createObjectURL(b), download: 'illness-counts.csv' }); document.body.appendChild(a); a.click(); a.remove();
      }).catch(function () { dialog('Download', h('p', { text: 'The file could not be made. Try again.' }), []); });
    }

    function draw() {
      var d = state.data;
      var open = d.cases.filter(function (k) { return ['reported', 'confirmed'].includes(k.status); });
      var closed = d.cases.filter(function (k) { return !['reported', 'confirmed'].includes(k.status); });
      var kids = [h('h1', { text: 'Illness tracker' }),
        h('p', { class: 'il-sub', text: 'Infectious illnesses reported by parents or logged by staff. Families are told there is a case only after you confirm it' + (d.mode === 'review' ? ' and the notice is approved on To review' : '') + ', and never who it is.' }),
        h('div', { class: 'il-actions' }, [h('button', { type: 'button', class: 'il-btn primary', text: 'Log a case', onclick: function () { caseForm(null); } }),
          h('a', { class: 'il-btn', href: '/illness-rules.html', text: 'Illness rules' }),
          h('button', { type: 'button', class: 'il-btn', text: 'Download counts (CSV)', onclick: downloadCsv }),
          h('button', { type: 'button', class: 'il-btn', 'aria-pressed': String(state.history), text: state.history ? 'Hide history' : 'Show history', onclick: function () { state.history = !state.history; load(); } })])];
      var alerts = (d.alerts || []).filter(function (a) { return a.task_status !== 'done' && a.task_status !== 'cancelled'; });
      if (alerts.length) {
        kids.push(h('div', { class: 'il-card il-alert', id: 'alerts' }, [h('h2', { text: 'Action needed' })].concat(alerts.map(function (a) {
          return h('div', { class: 'il-row' }, [h('div', null, [h('div', { class: 'il-row-t', text: a.task_title || (a.kind === 'hpt' ? 'Contact the health protection team' : 'Tell Ofsted') }),
            h('div', { class: 'il-row-m', text: 'Raised ' + stamp(a.created_at) + ' · task ' + a.task_id })]), h('a', { class: 'il-btn small', href: '/tasks.html#task-' + a.task_id, text: 'Open the task' })]);
        })).concat([h('p', null, [h('strong', { text: (d.hpt.name || 'Your local UKHSA health protection team') + ': ' }), d.hpt.phone || 'number not saved yet (Illness rules → Settings; find it at gov.uk/health-protection-team)']),
          h('details', { class: 'il-fold' }, [h('summary', { text: 'What they will ask' }), h('ul', null, d.hpt.checklist.map(function (x) { return h('li', { text: x }); }))])])));
      }
      kids.push(summaryCards(d.summary, d.staff, { manager: true }));
      var list = h('div', { class: 'il-card' }, [h('h2', { text: 'Current cases' })]);
      if (!open.length) list.appendChild(h('p', { class: 'il-sub', text: 'None.' }));
      function row(k) {
        var st = STATUS[k.status] || [k.status, ''];
        var btns = [];
        if (k.status === 'reported') btns.push(h('button', { type: 'button', class: 'il-btn small primary', text: 'Confirm', onclick: function () { confirmCase(k); } }));
        if (k.status === 'confirmed') btns.push(h('button', { type: 'button', class: 'il-btn small primary', text: 'Cleared to return', onclick: function () { dialog('Cleared to return', h('p', { text: 'The child is well and can come back. The case closes; the notice to families stays up for the watch period.' }), [{ label: 'Cleared to return', primary: true, run: function () { return act(k, 'clear'); } }]); } }));
        if (['reported', 'confirmed'].includes(k.status)) {
          btns.push(h('button', { type: 'button', class: 'il-btn small', text: 'Change return date', onclick: function () { changeDate(k); } }));
          btns.push(h('button', { type: 'button', class: 'il-btn small', text: 'Not infectious after all', onclick: function () { dialog('Not infectious after all', h('p', { text: 'Use this when it turned out not to be catching (for example an allergy rash). It comes off the counts. If families were already told, the notice is corrected or closed.' }), [{ label: 'Mark as not infectious', primary: true, run: function () { return act(k, 'not_infectious'); } }]); } }));
        }
        btns.push(h('button', { type: 'button', class: 'il-btn small', text: 'Details', onclick: function () { details(k); } }));
        return h('div', { class: 'il-row', id: 'case-' + k.id }, [h('div', null, [
          h('div', { class: 'il-row-t' }, [(k.first_name || 'Child ' + k.child_id) + ' ' + (k.last_name || '') + ' ', pill(k.condition_name), pill(st[0], st[1]),
            k.status === 'reported' && k.confirmed === 'yes' ? pill('Parent says diagnosed') : null]),
          h('div', { class: 'il-row-m', text: (k.room_name || 'No room') + ' · reported ' + day(k.reported_on) + (k.source === 'staff' ? ' by staff' : ' by a parent') + ' · ' + returnWords(k) })]),
        h('div', { class: 'il-row-a' }, btns)]);
      }
      open.forEach(function (k) { list.appendChild(row(k)); });
      kids.push(list);
      kids.push(noticesCard(d.notices, true));
      if (closed.length) { var c2 = h('div', { class: 'il-card' }, [h('h2', { text: state.history ? 'History (last 6 months)' : 'Closed in the last 14 days' })]); closed.forEach(function (k) { c2.appendChild(row(k)); }); kids.push(c2); }
      root.replaceChildren.apply(root, kids);
      if (location.hash) { var t = document.getElementById(location.hash.slice(1)); if (t) { try { t.scrollIntoView({ block: 'center' }); t.classList.add('il-flash'); } catch (e) {} } }
    }
    root.replaceChildren(h('h1', { text: 'Illness tracker' }), h('p', { class: 'il-sub', text: 'Loading…' }));
    return load();
  }

  // ═══ the rules ══════════════════════════════════════════════════════════════════════════════
  var KINDS = [['', 'Follow UKHSA'], ['none', 'No time off needed'], ['rash_onset', 'Days after the rash, spots or swelling first appear'], ['symptoms_start', 'Days after the symptoms start'],
    ['symptoms_stop', 'Hours after the last episode'], ['treatment_start', 'Hours after prescribed treatment starts'], ['until_well', 'Until well and no temperature'], ['clinician', 'Until their doctor says it is safe'], ['ask', 'We agree a date each time']];
  function rulesPage(root) {
    var D = null;
    function load() { return api('/conditions').then(function (d) { D = d; draw(); }).catch(function (e) { root.replaceChildren(h('h1', { text: 'Illness rules' }), h('div', { class: 'il-card' }, h('p', { text: e && e.error === 'not_enabled' ? 'The illness tracker is switched off for this setting.' : errText(e) }))); }); }
    function edit(c) {
      var r = c.nursery_rule || {};
      var kind = select(KINDS, c.nursery_rule ? r.from : '');
      var num = h('input', { type: 'number', min: '0', max: '720', value: r.days != null ? r.days : r.hours != null ? r.hours : '' });
      var otherwise = select([['', 'Otherwise: needs a date'], ['none', 'Otherwise: no time off'], ['ask', 'Otherwise: we agree a date'], ['until_well', 'Otherwise: until well']], r.otherwise);
      var text = h('textarea', { rows: '3', maxlength: '400' }); text.value = c.nursery_rule_text || '';
      var watch = h('input', { type: 'number', min: '0', max: '120', value: c.watch_days });
      var ofsted = h('input', { type: 'checkbox' }); ofsted.checked = !!c.ofsted_task;
      var active = h('input', { type: 'checkbox' }); active.checked = !!c.active;
      var numF = field('How many', num), othF = field('If no treatment was started', otherwise);
      function sync() { var k = kind.value; numF.hidden = !['rash_onset', 'symptoms_start', 'symptoms_stop', 'treatment_start'].includes(k); othF.hidden = k !== 'treatment_start';
        numF.querySelector('label').firstChild.textContent = ['rash_onset', 'symptoms_start'].includes(k) ? 'Days' : 'Hours'; }
      kind.addEventListener('change', sync); sync();
      dialog(c.name, h('div', null, [h('div', { class: 'il-warn' }, [h('strong', { text: 'UKHSA says: ' }), c.ukhsa_exclusion_text || 'Nothing (this row is not on the UKHSA list).']),
        field('Our rule', kind, 'Our rule can only make the return later than UKHSA’s, never earlier.'), numF, othF,
        field('Our rule in plain words (shown to parents)', text, 'Leave empty to use the standard wording.'),
        field('Days a notice stays up after the last case is cleared', watch),
        h('label', { class: 'il-check' }, [ofsted, ' Raise a “Tell Ofsted” task when a case is confirmed' + (c.notifiable ? ' (this is a notifiable disease)' : '')]),
        h('label', { class: 'il-check' }, [active, ' Offered when a case is reported'])]),
      [{ label: 'Save', primary: true, run: function () {
        var k = kind.value, rule = null;
        if (k) { rule = { from: k }; var n = Number(num.value);
          if (['rash_onset', 'symptoms_start'].includes(k)) rule.days = n; else if (['symptoms_stop', 'treatment_start'].includes(k)) rule.hours = n;
          if (k === 'treatment_start' && otherwise.value) rule.otherwise = otherwise.value;
          if (!numF.hidden && !(num.value !== '' && n >= 0)) throw { error: 'Say how many' }; }
        return api('/conditions/' + encodeURIComponent(c.key), { method: 'PUT', body: { nursery_rule: rule, nursery_rule_text: text.value, watch_days: Number(watch.value), ofsted_task: ofsted.checked, active: active.checked } }).then(load);
      } }]);
    }
    function settings() {
      var s = D.settings;
      var name = h('input', { type: 'text', maxlength: '120', value: s.hpt_name }), phone = h('input', { type: 'tel', maxlength: '40', value: s.hpt_phone });
      var room = h('input', { type: 'number', min: '3', max: '60', value: s.min_room }), abx = h('input', { type: 'number', min: '0', max: '96', value: s.antibiotics_hours });
      var mode = select([['review', 'After a manager confirms AND it is approved on To review'], ['on_confirm', 'As soon as a manager confirms a case']], s.mode); if (!s.can_set_mode) mode.disabled = true;
      dialog('Settings', h('div', null, [field('Your health protection team', name, 'Find yours at gov.uk/health-protection-team'), field('Their phone number', phone),
        field('Smallest room that is named in a notice (children booked that week)', room, 'A smaller room is never named: the notice says “at nursery”.'),
        field('Hours at home after starting antibiotics or prescribed treatment', abx, '0 = no extra rule.'),
        field('When families are told', mode, s.can_set_mode ? 'Either way: no name, in the app only.' : 'Only the owner can change this.')]),
      [{ label: 'Save', primary: true, run: function () {
        var b = { hpt_name: name.value, hpt_phone: phone.value, min_room: Number(room.value), antibiotics_hours: Number(abx.value) }; if (s.can_set_mode && mode.value !== s.mode) b.mode = mode.value;
        return api('/settings', { method: 'PUT', body: b }).then(load);
      } }]);
    }
    function draw() {
      var kids = [h('h1', { text: 'Illness rules' }), h('p', { class: 'il-sub', text: 'When a child with something catching can come back. UKHSA’s rule is beside your own for every illness. Parents see this list in their app as “When to keep your child at home”.' })];
      var top = h('div', { class: 'il-card' }, [h('h2', { text: 'Checked against GOV.UK' }),
        h('p', null, ['Last checked on ', h('strong', { text: D.checked_on ? day(D.checked_on) + ' ' + D.checked_on.slice(0, 4) : 'never' }), '. GOV.UK last changed the list on ' + day(D.source.govuk_updated) + ' ' + D.source.govuk_updated.slice(0, 4) + '.']),
        h('p', null, h('a', { href: D.source.url, target: '_blank', rel: 'noopener', text: D.source.title + ' (GOV.UK)' }))]);
      if (D.manager) top.appendChild(h('div', { class: 'il-actions' }, [h('button', { type: 'button', class: 'il-btn', text: 'Checked today', onclick: function () { api('/rules-checked', { method: 'POST', body: {} }).then(load); } }),
        h('button', { type: 'button', class: 'il-btn', text: 'Settings', onclick: settings }), h('a', { class: 'il-btn', href: '/illness-tracker.html', text: 'Illness tracker' })]));
      kids.push(top);
      var hfm = D.conditions.filter(function (c) { return c.key === 'hand_foot_mouth' && !c.nursery_rule; })[0];
      if (hfm && D.manager) kids.push(h('div', { class: 'il-warn' }, [h('strong', { text: 'Decision needed: hand, foot and mouth. ' }), 'UKHSA says no time off is needed. No rule of your own is set, so parents are told “the nursery will confirm when they can come back”. Set one with Edit on that row.']));
      var list = h('div', { class: 'il-card' });
      D.conditions.filter(function (c) { return !['not_sure', 'other'].includes(c.key); }).forEach(function (c) {
        list.appendChild(h('div', { class: 'il-row', 'data-key': c.key }, [h('div', null, [
          h('div', { class: 'il-row-t' }, [c.name + ' ', c.notifiable ? pill('Notifiable', 'warn') : null, c.nursery_rule ? pill('Our rule', 'ok') : null, c.active ? null : pill('Hidden'), c.category === 'private' ? pill('Never told to families') : null]),
          h('div', { class: 'il-row-m' }, [h('strong', { text: 'UKHSA: ' }), c.ukhsa_exclusion_text || '']),
          c.nursery_rule ? h('div', { class: 'il-row-m' }, [h('strong', { text: 'Ours: ' }), c.rule_words]) : null,
          h('div', { class: 'il-row-m' }, [h('strong', { text: 'Health protection team: ' }), c.hpt_contact_text || ''])]),
        D.manager && c.category !== 'private' ? h('div', { class: 'il-row-a' }, h('button', { type: 'button', class: 'il-btn small', text: 'Edit', 'aria-label': 'Edit ' + c.name, onclick: function () { edit(c); } })) : null]));
      });
      kids.push(list);
      kids.push(h('p', { class: 'il-note', text: D.source.licence + ' The words “UKHSA:” and “Health protection team:” are GOV.UK’s.' }));
      root.replaceChildren.apply(root, kids);
    }
    root.replaceChildren(h('h1', { text: 'Illness rules' }), h('p', { class: 'il-sub', text: 'Loading…' }));
    return load();
  }

  // ═══ everyone else: read only ═══════════════════════════════════════════════════════════════
  function staffPage(root, opts) {
    opts = opts || {};
    var room = null; try { room = localStorage.getItem('wren.illness.room'); } catch (e) {}
    function load() {
      return api('/tracker?view=staff').then(function (d) {
        var rooms = []; d.cases.forEach(function (k) { if (k.room_name && rooms.indexOf(k.room_name) === -1) rooms.push(k.room_name); });
        if (room && rooms.indexOf(room) === -1) room = null;
        var kids = [h('h1', { text: 'Illnesses at nursery' }), h('p', { class: 'il-sub', text: 'What is going round, what to watch for, and who is due back when. Read only: managers confirm cases on Roost.' })];
        kids.push(summaryCards(d.summary, d.staff));
        var open = d.cases.filter(function (k) { return ['reported', 'confirmed'].includes(k.status) && (!room || k.room_name === room); });
        var card = h('div', { class: 'il-card' }, [h('h2', { text: 'Children off, and when they are due back' })]);
        if (rooms.length > 1) card.appendChild(h('div', { class: 'il-actions' }, [['', 'All rooms']].concat(rooms.map(function (r) { return [r, r]; })).map(function (r) {
          return h('button', { type: 'button', class: 'il-btn small', 'aria-pressed': String((room || '') === r[0]), text: r[1], onclick: function () { room = r[0] || null; try { room ? localStorage.setItem('wren.illness.room', room) : localStorage.removeItem('wren.illness.room'); } catch (e) {} load(); } });
        })));
        if (!open.length) card.appendChild(h('p', { class: 'il-sub', text: 'Nobody is off with something catching' + (room ? ' in ' + room : '') + '.' }));
        open.forEach(function (k) {
          card.appendChild(h('div', { class: 'il-row' }, h('div', null, [h('div', { class: 'il-row-t' }, [(k.first_name || 'A child') + ' ', pill(k.condition_name), k.status === 'reported' ? pill('Not yet confirmed', 'warn') : null]),
            h('div', { class: 'il-row-m', text: (k.room_name || '') + ' · ' + (k.earliest_return_on ? 'due back ' + day(k.earliest_return_on) + ' at the earliest' : 'return date to be confirmed by a manager') })])));
        });
        kids.push(card);
        kids.push(noticesCard(d.notices, false));
        kids.push(h('p', { class: 'il-note' }, [h('a', { href: opts.nest ? '/ey/illnesses?rules=1' : '/illness-rules.html', text: 'When a child can come back: the full list' })]));
        root.replaceChildren.apply(root, kids);
      }).catch(function (e) { root.replaceChildren(h('h1', { text: 'Illnesses at nursery' }), h('div', { class: 'il-card' }, h('p', { text: e && e.error === 'not_enabled' ? 'The illness tracker is switched off for this setting.' : errText(e) }))); });
    }
    root.replaceChildren(h('h1', { text: 'Illnesses at nursery' }), h('p', { class: 'il-sub', text: 'Loading…' }));
    return load();
  }

  window.WrenIllness = { managerPage: managerPage, rulesPage: rulesPage, staffPage: staffPage };
})();
