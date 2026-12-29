/* b719 (2026-12-08) — the infectious-illness questions inside "Report an absence" (parents app).
 *
 * Inert unless GET /welcome/illnesses/api/form answers (module flag on, family with a current child): then
 * the Type control gains "Illness", and choosing it asks "could it spread?". Yes / Not sure opens the
 * questions one screen at a time and ends on "When [name] can come back". The report itself is still sent
 * by absence.html's own submit, to the same /welcome/absence/api/report, with an `illness` block added.
 * Colours: tokens only (css/lap-illness.css).
 */
(function () {
  'use strict';
  var API = '/welcome/illnesses/api';
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var niceDate = function (ymd) { return ymd ? new Date(ymd + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }) : ''; };
  var addDays = function (ymd, n) { var d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  var S = { on: false, conds: [], kids: [], today: null, spread: null, a: {}, step: 0, steps: [], result: null, editing: null, more: false, done: false };
  var api = function (path, opt) {
    opt = opt || {}; opt.credentials = 'same-origin';
    if (opt.body) { opt.headers = { 'Content-Type': 'application/json' }; opt.body = JSON.stringify(opt.body); }
    return fetch(API + path, opt).then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok) throw new Error(d.error || 'Something went wrong'); return d; }); });
  };
  var cond = function () { for (var i = 0; i < S.conds.length; i++) if (S.conds[i].key === S.a.condition_key) return S.conds[i]; return null; };
  var childName = function () {
    var id = S.editing ? S.editing.child_id : parseInt(($('child') || {}).value, 10);
    for (var i = 0; i < S.kids.length; i++) if (S.kids[i].id === id) return S.kids[i].first_name;
    return 'your child';
  };

  // ── which questions this illness needs ────────────────────────────────────────────────────────
  function buildSteps() {
    var c = cond(), s = ['what', 'started'];
    if (c && c.start_question) s.push('marker');
    s.push('seen', 'confirmed', 'treatment', 'home', 'notes', 'result');
    S.steps = s;
  }
  var Q = {
    what: function () {
      var common = S.conds.filter(function (c) { return c.common_rank; }).sort(function (a, b) { return a.common_rank - b.common_rank; });
      var rest = S.conds.filter(function (c) { return !c.common_rank; });
      if (S.spread === 'unsure') common.sort(function (a, b) { return (b.key === 'not_sure') - (a.key === 'not_sure'); });
      var btn = function (c) { return '<button type="button" class="ill-opt' + (S.a.condition_key === c.key ? ' on' : '') + '" data-set="condition_key" data-v="' + esc(c.key) + '" aria-pressed="' + (S.a.condition_key === c.key) + '">' + esc(c.name) + '</button>'; };
      var open = S.more || rest.some(function (c) { return c.key === S.a.condition_key; });
      return '<h2>What is it?</h2><div class="ill-opts">' + common.map(btn).join('') + '</div>' +
        (open ? '<div class="ill-sub">Other illnesses</div><div class="ill-opts">' + rest.map(btn).join('') + '</div>'
          : '<button type="button" class="ill-link" data-more>Show more illnesses</button>') +
        (S.a.condition_key === 'other' ? '<label for="ill-other">What is the illness?</label><input id="ill-other" maxlength="120" data-in="other_text" value="' + esc(S.a.other_text || '') + '">' : '') +
        (cond() && cond().what_to_look_for ? '<p class="ill-hint">' + esc(cond().what_to_look_for) + '</p>' : '');
    },
    started: function () { return '<h2>When did the symptoms start?</h2>' + dateIn('symptoms_started') + '<p class="ill-hint">Your best guess is fine.</p>'; },
    marker: function () {
      var k = cond().start_question;
      var h = k === 'episode' ? 'When was the last time they were sick or had diarrhoea?' : k === 'swelling' ? 'When did the swelling start?' : 'When did the rash, spots or blisters first appear?';
      return '<h2>' + h + '</h2>' + dateIn('rash_or_last_episode_on') +
        (k === 'episode' ? seg('rash_or_last_episode_part', [['am', 'Morning'], ['pm', 'Afternoon or evening']], 'What time of day was that?') +
          '<p class="ill-hint">If it happens again, come back to this report and change the date.</p>' : '<p class="ill-hint">Leave it empty if there is no rash yet.</p>');
    },
    seen: function () {
      return '<h2>Has ' + esc(childName()) + ' been seen by a GP, NHS 111, a pharmacist or the hospital?</h2>' +
        seg('seen_state', [['yes', 'Yes'], ['booked', 'Not yet, it is booked'], ['no', 'No']]) +
        (S.a.seen_state === 'yes' ? seg('seen_by', [['gp', 'GP'], ['111', 'NHS 111'], ['pharmacist', 'Pharmacist'], ['hospital', 'Hospital'], ['other', 'Someone else']], 'Who saw them?') + '<label for="ill-seen_on">When?</label>' + dateIn('seen_on', true) : '');
    },
    confirmed: function () {
      return '<h2>Has it been confirmed (diagnosed) by them?</h2>' + seg('confirmed', [['yes', 'Yes'], ['waiting', 'Waiting to hear'], ['no', 'No']]) +
        (S.a.confirmed === 'yes' ? '<label for="ill-confirmed_on">What date was it confirmed?</label>' + dateIn('confirmed_on', true) : '');
    },
    treatment: function () {
      var on = !!S.a._treated;
      return '<h2>Have they started antibiotics or other prescribed treatment?</h2>' +
        '<div class="ill-seg" role="radiogroup"><button type="button" class="' + (S.a._treated === true ? 'on' : '') + '" data-treated="1" role="radio" aria-checked="' + (S.a._treated === true) + '">Yes</button>' +
        '<button type="button" class="' + (S.a._treated === false ? 'on' : '') + '" data-treated="0" role="radio" aria-checked="' + (S.a._treated === false) + '">No</button></div>' +
        (on ? '<div class="ill-row"><div><label for="ill-abx-d">Date of the first dose</label><input type="date" id="ill-abx-d" max="' + S.today + '" value="' + esc((S.a.antibiotics_started_at || '').slice(0, 10)) + '"></div>' +
          '<div><label for="ill-abx-t">Time</label><input type="time" id="ill-abx-t" value="' + esc((S.a.antibiotics_started_at || '').slice(11, 16)) + '"></div></div>' +
          '<p class="ill-hint">We use this to work out when they can come back.</p>' : '');
    },
    home: function () {
      return '<h2>Is anyone else at home unwell with the same thing?</h2>' + seg('household_unwell', [['yes', 'Yes'], ['no', 'No']]) +
        '<p class="ill-hint">Only the nursery team sees this.</p>';
    },
    notes: function () { return '<h2>Anything else we should know?</h2><textarea id="ill-notes" rows="4" maxlength="500" data-in="parent_notes" placeholder="Optional">' + esc(S.a.parent_notes || '') + '</textarea>'; },
    result: function () {
      var r = S.result, n = esc(childName());
      if (!r) return '<h2>When ' + n + ' can come back</h2><div class="ill-skel"></div>';
      var h = '<h2>When ' + n + ' can come back</h2>';
      h += r.date ? '<div class="ill-return"><div class="ill-return-k">Earliest return</div><div class="ill-return-d" id="ill-return-date">' + esc(niceDate(r.date)) + '</div></div>'
        : '<div class="ill-return"><div class="ill-return-d ill-return-w" id="ill-return-date">' + esc(r.words || 'We’ll confirm the return date with you.') + '</div>' +
          (r.not_before ? '<div class="ill-return-k">Not before ' + esc(niceDate(r.not_before)) + '</div>' : '') + '</div>';
      if (r.rule) h += '<p class="ill-rule"><strong>The rule:</strong> ' + esc(r.rule) + '</p>';
      if (S.a.condition_key === 'hand_foot_mouth' || S.a.condition_key === 'not_sure' || S.a.condition_key === 'other' || !r.date) {
        h += '<p class="ill-rule">Please keep ' + n + ' at home while unwell with a temperature; the nursery will confirm when they can come back.</p>';
      }
      if (r.link) h += '<p class="ill-rule"><a href="' + esc(r.link) + '" target="_blank" rel="noopener">The UK Health Security Agency guidance on GOV.UK</a></p>';
      if (r.notice) h += '<p class="ill-privacy">We’ll let other families know there is a case of ' + esc(lower(r.condition)) + ' at nursery, without saying who.</p>';
      if (S.editing) return h + '<div id="ill-msg" class="msg" role="status"></div>';
      return h + '<div class="ill-row"><div><label for="ill-start">First day off</label><input type="date" id="ill-start" value="' + esc($('start').value) + '" min="' + S.today + '"></div>' +
        '<div><label for="ill-end">Last day off</label><input type="date" id="ill-end" value="' + esc($('end').value) + '"></div></div><div id="ill-msg" class="msg" role="status"></div>';
    }
  };
  function lower(name) { return /^(E\. coli|COVID|[A-Z]{2,})/.test(name || '') ? name : String(name || '').charAt(0).toLowerCase() + String(name || '').slice(1); }
  function dateIn(key, bare) {
    return (bare ? '' : '<label class="ill-vh" for="ill-' + key + '">Date</label>') + '<input type="date" id="ill-' + key + '" data-in="' + key + '" max="' + S.today + '" value="' + esc(S.a[key] || '') + '">' +
      '<div class="ill-quick"><button type="button" data-day="0" data-for="' + key + '">Today</button><button type="button" data-day="-1" data-for="' + key + '">Yesterday</button></div>';
  }
  function seg(key, opts, label) {
    return (label ? '<div class="ill-sub">' + esc(label) + '</div>' : '') + '<div class="ill-seg' + (opts.length > 3 ? ' ill-seg-wrap' : '') + '" role="radiogroup">' + opts.map(function (o) {
      var on = String(S.a[key]) === o[0] || (key === 'household_unwell' && ((S.a[key] === true && o[0] === 'yes') || (S.a[key] === false && o[0] === 'no')));
      return '<button type="button" class="' + (on ? 'on' : '') + '" data-set="' + key + '" data-v="' + o[0] + '" role="radio" aria-checked="' + on + '">' + esc(o[1]) + '</button>';
    }).join('') + '</div>';
  }

  // ── drawing ───────────────────────────────────────────────────────────────────────────────────
  function box() { return $('ill-wizard'); }
  function draw() {
    var id = S.steps[S.step], last = id === 'result';
    var total = S.steps.length - 1;
    box().innerHTML = '<div class="ill-top"><button type="button" class="ill-back" data-back>' + (S.step === 0 ? 'Cancel' : '‹ Back') + '</button>' +
      '<span class="ill-count">' + (last ? 'All done' : 'Question ' + (S.step + 1) + ' of ' + total) + '</span></div>' +
      '<div class="ill-bar" aria-hidden="true"><i style="width:' + Math.round(100 * (S.step + (last ? 0 : 1)) / S.steps.length) + '%"></i></div>' +
      '<div class="ill-q" id="ill-q">' + Q[id]() + '</div>' +
      '<div id="ill-err" class="msg" role="alert"></div>' +
      '<button type="button" class="btn" data-next>' + (last ? (S.editing ? 'Save changes' : 'Send to the nursery') : 'Next') + '</button>';
    var h = box().querySelector('h2'); if (h) { h.setAttribute('tabindex', '-1'); try { h.focus({ preventScroll: true }); } catch (e) {} }
    try { box().scrollIntoView({ block: 'start' }); } catch (e) {}
    if (last && !S.result) preview();
  }
  function payload() {
    var a = {}; for (var k in S.a) if (k.charAt(0) !== '_') a[k] = S.a[k];
    if (S.a._treated !== true) a.antibiotics_started_at = null;
    return a;
  }
  function preview() {
    api('/preview', { method: 'POST', body: { answers: payload() } }).then(function (r) {
      S.result = r;
      if (!S.editing) {
        var start = $('start').value || S.today;
        var end = r.date ? addDays(r.date, -1) : start;
        if (end < start) end = start;
        $('end').min = start; $('end').value = end;
      }
      draw();
    }).catch(function (e) { S.result = { words: 'We’ll confirm the return date with you.' }; draw(); err(e.message); });
  }
  function err(t) { var m = $('ill-err'); if (m) { m.textContent = t || ''; m.className = 'msg' + (t ? ' err' : ''); } }
  function collect() {
    var q = $('ill-q'); if (!q) return;
    q.querySelectorAll('[data-in]').forEach(function (i) { S.a[i.getAttribute('data-in')] = i.value.trim() || null; });
    var d = $('ill-abx-d'), t = $('ill-abx-t');
    if (d) S.a.antibiotics_started_at = d.value ? d.value + 'T' + (t && t.value ? t.value : '09:00') : null;
  }
  function check() {
    var id = S.steps[S.step], a = S.a;
    if (id === 'what') { if (!a.condition_key) return 'Choose one, or “Not sure yet”.'; if (a.condition_key === 'other' && !a.other_text) return 'Tell us what the illness is.'; }
    if (id === 'started' && !a.symptoms_started) return 'Choose the date the symptoms started.';
    if (id === 'marker' && cond().start_question === 'episode') { if (!a.rash_or_last_episode_on) return 'Choose the date of the last episode.'; if (!a.rash_or_last_episode_part) return 'Was that in the morning, or the afternoon or evening?'; }
    if (id === 'seen') { if (!a.seen_state) return 'Choose one.'; if (a.seen_state === 'yes' && !a.seen_by) return 'Who saw them?'; }
    if (id === 'confirmed' && !a.confirmed) return 'Choose one.';
    if (id === 'treatment') { if (a._treated == null) return 'Choose yes or no.'; if (a._treated && !(a.antibiotics_started_at || '').slice(0, 10)) return 'Choose the date of the first dose.'; }
    if (id === 'home' && a.household_unwell == null) return 'Choose yes or no.';
    for (var k in { symptoms_started: 1, rash_or_last_episode_on: 1, seen_on: 1, confirmed_on: 1 }) if (a[k] && a[k] > S.today) return 'That date is in the future.';
    return '';
  }
  function next() {
    collect();
    var id = S.steps[S.step];
    if (id === 'result') return finish();
    var e = check(); if (e) return err(e);
    if (id === 'what') buildSteps();
    S.step++; S.result = null; draw();
  }
  function back() {
    collect();
    if (S.step === 0) return close(true);
    S.step--; S.result = null; draw();
  }
  function finish() {
    if (S.editing) {
      var b = box().querySelector('[data-next]'); b.disabled = true;
      return api('/case/' + S.editing.id, { method: 'PUT', body: { answers: payload() } }).then(function () {
        S.done = true;
        box().innerHTML = '<div class="ill-q"><h2>Saved</h2><p class="ill-rule">Thank you. The nursery team can see the change.</p></div><button type="button" class="btn" data-close>Done</button>';
      }).catch(function (e) { b.disabled = false; err(e.message); });
    }
    var s = $('ill-start').value, e = $('ill-end').value;
    if (!s || !e) return err('Choose the first and last day off.');
    if (e < s) return err('The last day off cannot be before the first.');
    $('start').value = s; $('end').min = s; $('end').value = e;
    $('reason').value = 'Illness: ' + (S.a.condition_key === 'other' ? (S.a.other_text || 'other') : (cond() || {}).name || '');
    var f = $('form');
    if (f.requestSubmit) f.requestSubmit(); else f.dispatchEvent(new Event('submit', { cancelable: true }));
  }
  function close(reset) {
    box().hidden = true; box().innerHTML = '';
    $('form').hidden = false;
    S.editing = null; S.done = false;
    if (reset) { S.spread = null; S.a = {}; S.result = null; paintSpread(); }
  }
  function openWizard() {
    S.step = 0; S.result = null; S.done = false; buildSteps();
    $('form').hidden = true; box().hidden = false; draw();
  }

  // ── the form's own controls ───────────────────────────────────────────────────────────────────
  function paintSpread() {
    var ill = $('absence_type').value === 'absence' && $('type-seg').querySelector('button.on') && $('type-seg').querySelector('button.on').hasAttribute('data-ill');
    $('ill-spread').hidden = !ill;
    $('ill-spread').querySelectorAll('button').forEach(function (b) { var on = b.getAttribute('data-spread') === S.spread; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
  }
  function enhance() {
    var seg = $('type-seg'), first = seg.querySelector('[data-t="absence"]');
    first.setAttribute('data-ill', '1'); first.textContent = '🤒 Illness';
    var other = document.createElement('button'); other.type = 'button'; other.setAttribute('data-t', 'absence'); other.setAttribute('role', 'radio'); other.setAttribute('aria-checked', 'false'); other.textContent = 'Something else';
    seg.appendChild(other);
    var q = document.createElement('div'); q.id = 'ill-spread'; q.className = 'ill-spread';
    q.innerHTML = '<div class="ill-spread-q" id="ill-spread-lbl">Is it something that could spread to other children (for example chickenpox, sickness and diarrhoea, hand foot and mouth)?</div>' +
      '<div class="ill-seg" role="radiogroup" aria-labelledby="ill-spread-lbl"><button type="button" data-spread="yes" role="radio">Yes</button><button type="button" data-spread="no" role="radio">No</button><button type="button" data-spread="unsure" role="radio">Not sure</button></div>';
    seg.parentNode.insertBefore(q, seg.nextSibling);
    var w = document.createElement('div'); w.id = 'ill-wizard'; w.className = 'ill-wizard'; w.hidden = true;
    $('form').parentNode.insertBefore(w, $('form').nextSibling);
    seg.addEventListener('click', function () { setTimeout(paintSpread, 0); });
    q.addEventListener('click', function (e) {
      var b = e.target.closest('[data-spread]'); if (!b) return;
      S.spread = b.getAttribute('data-spread'); paintSpread();
      if (S.spread !== 'no') { if (S.spread === 'unsure' && !S.a.condition_key) S.a.condition_key = 'not_sure'; openWizard(); }
    });
    w.addEventListener('click', function (e) {
      var t = e.target;
      if (t.closest('[data-next]')) return next();
      if (t.closest('[data-back]')) return back();
      if (t.closest('[data-close]')) { close(true); if (window.load) window.load(); return; }
      if (t.closest('[data-more]')) { collect(); S.more = true; return draw(); }
      var d = t.closest('[data-day]');
      if (d) { var i = $('ill-' + d.getAttribute('data-for')); i.value = addDays(S.today, parseInt(d.getAttribute('data-day'), 10)); return; }
      var tr = t.closest('[data-treated]');
      if (tr) { collect(); S.a._treated = tr.getAttribute('data-treated') === '1'; return draw(); }
      var s = t.closest('[data-set]');
      if (s) {
        collect();
        var k = s.getAttribute('data-set'), v = s.getAttribute('data-v');
        S.a[k] = k === 'household_unwell' ? v === 'yes' : v;
        if (k === 'condition_key') { S.a.rash_or_last_episode_on = null; S.a.rash_or_last_episode_part = null; }
        err(''); draw();
      }
    });
    paintSpread();
  }

  // ── what absence.html calls ───────────────────────────────────────────────────────────────────
  window.LapIllness = {
    /** the `illness` block for the report, or null when this absence is not a catching illness */
    payload: function () { return S.on && S.spread && S.spread !== 'no' && $('absence_type').value === 'absence' && !box().hidden && S.a.condition_key ? payload() : null; },
    /** after the report was saved */
    saved: function (d) {
      if (!S.on || box().hidden) return false;
      var c = d && d.illness_case, n = esc(childName());
      var when = c && c.date ? 'Earliest return: <strong>' + esc(niceDate(c.date)) + '</strong>.' : esc((c && c.words) || 'We’ll confirm the return date with you.');
      box().innerHTML = '<div class="ill-q"><h2>Thank you. We’ve told the team</h2><p class="ill-rule">' + when + '</p>' +
        (c && c.notice ? '<p class="ill-privacy">Other families will be told there is a case at nursery, never who.</p>' : '') +
        '<p class="ill-rule">If anything changes (for example the GP confirms it), open this report below and choose “Update the illness details”.</p>' +
        '<p class="ill-rule"><a href="/welcome/illnesses" target="_top">Illnesses at nursery and when to keep your child at home</a></p></div><button type="button" class="btn" data-close>Done</button>';
      S.done = true;
      return true;
    },
    failed: function (msg) { if (S.on && !box().hidden) { var m = $('ill-msg'); if (m) { m.textContent = msg; m.className = 'msg err'; } return true; } return false; },
    /** add "Update the illness details" to the family's own illness reports in the list */
    decorate: function (listEl) {
      if (!S.on) return;
      api('/summary').then(function (d) {
        (d.mine || []).forEach(function (k) {
          var row = listEl.querySelector('[data-abs="' + k.absence_id + '"] .ab-main');
          if (!row || row.querySelector('.ill-upd')) return;
          var open = k.status === 'reported' || k.status === 'confirmed';
          var div = document.createElement('div'); div.className = 'bottom ill-upd';
          div.innerHTML = (k.earliest_return_on && open ? '<div class="ab-when">Earliest return: ' + esc(niceDate(k.earliest_return_on)) + '</div>' : '') +
            (open ? '<button type="button" class="ill-upd-btn" data-ill-edit="' + k.id + '">Update the illness details</button>' : '');
          row.appendChild(div);
        });
      }).catch(function () {});
    }
  };
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-ill-edit]'); if (!b) return;
    api('/case/' + b.getAttribute('data-ill-edit')).then(function (k) {
      S.editing = { id: k.id, child_id: k.child_id };
      S.a = { condition_key: k.condition_key, other_text: k.other_text, symptoms_started: k.symptoms_started, rash_or_last_episode_on: k.rash_or_last_episode_on, rash_or_last_episode_part: k.rash_or_last_episode_part,
        seen_state: k.seen_state, seen_by: k.seen_by, seen_on: k.seen_on, confirmed: k.confirmed, confirmed_on: k.confirmed_on, antibiotics_started_at: k.antibiotics_started_at,
        household_unwell: k.household_unwell, parent_notes: k.parent_notes, _treated: !!k.antibiotics_started_at };
      openWizard();
    }).catch(function () {});
  });

  function init() {
    if (!$('form') || !$('type-seg')) return;
    api('/form').then(function (d) {
      S.on = true; S.conds = d.conditions || []; S.kids = d.children || []; S.today = d.today;
      enhance();
      var l = $('list'); if (l && l.querySelector('[data-abs]')) window.LapIllness.decorate(l);
    }).catch(function () { /* module off, or not a current family: the form stays exactly as it was */ });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
