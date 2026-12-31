/* Early career teachers (31 Dec 2026): one page for the primary and the secondary. The rules and dates come from the server (src/lib/ect.js). */
(function () {
  'use strict';
  var data = null, box, GUIDE = 'https://www.gov.uk/government/publications/induction-for-early-career-teachers-england';
  function h(tag, at, kids) {
    var e = document.createElement(tag); at = at || {};
    Object.keys(at).forEach(function (k) { if (k === 'on') e.addEventListener('click', at.on); else if (at[k] !== null && at[k] !== false && at[k] !== undefined) e.setAttribute(k, at[k] === true ? '' : at[k]); });
    [].concat(kids === undefined ? [] : kids).forEach(function (c) { if (c || c === 0) e.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c))); }); return e;
  }
  function day(s) { return s ? new Date(s + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : ''; }
  function said(e) { Wren.toast(String((e && (e.error || e.message)) || 'That did not work. Please try again.'), 'error'); }
  function kindName(i) { return i.kind === 'review' ? 'Progress review ' + i.n : i.n === 1 ? 'Formal assessment, end of year 1' : 'Final assessment, end of year 2'; }
  var STATE = { done: ['Done', 'badge-green'], late: ['Late', 'badge-red'], soon: ['Coming up', 'badge-amber'], later: ['Later', 'badge-grey'] };
  function put(r) { data.inductions = data.inductions.map(function (x) { return x.id === r.id ? r : x; }); draw(); }

  // ── one box to fill in ──
  function dialog(title, fields, save, extra) {
    var d = h('dialog', { class: 'ect-d', 'aria-label': title }), err = h('p', { class: 'ect-err', role: 'alert', hidden: true }), go = h('button', { class: 'btn btn-primary', type: 'submit' }, 'Save');
    var f = h('form', { method: 'dialog' }, [h('h2', {}, title)].concat(fields, [err, h('div', { class: 'ect-foot' }, [extra || null, h('span', { class: 'ect-gap' }), h('button', { class: 'btn btn-secondary', type: 'button', on: function () { d.close(); } }, 'Cancel'), go])]));
    f.addEventListener('submit', function (ev) { ev.preventDefault(); go.disabled = true; err.hidden = true; Promise.resolve(save(f)).then(function () { d.close(); }, function (e) { err.textContent = (e && (e.error || e.message)) || 'That did not work. Please try again.'; err.hidden = false; go.disabled = false; }); });
    d.appendChild(f); d.addEventListener('close', function () { d.remove(); }); document.body.appendChild(d); d.showModal(); return d;
  }
  var nid = 0;
  function field(label, input, hint) { var id = 'ect-f' + (++nid); input.id = id; return h('div', { class: 'ect-field' }, [h('label', { for: id }, label), input, hint ? h('small', {}, hint) : null]); }
  function text(name, v, at) { return h('input', Object.assign({ class: 'form-control', name: name, value: v === null || v === undefined ? '' : v }, at || {})); }
  function area(name, v, at) { var t = h('textarea', Object.assign({ class: 'form-control', name: name, rows: 3 }, at || {})); t.value = v || ''; return t; }
  function pick(name, v, list, none) { var s = h('select', { class: 'form-control', name: name }, [h('option', { value: '' }, none)].concat(list.map(function (o) { return h('option', { value: o.id, selected: String(o.id) === String(v) }, o.name); }))); return s; }
  function tick(name, v, label) { return h('label', { class: 'ect-tick' }, [h('input', { type: 'checkbox', name: name, checked: !!v }), h('span', {}, label)]); }
  function val(f, n) { return f.elements[n] ? f.elements[n].value : undefined; }

  function edit(r) {
    var x = r || { fte: 1, terms_done: 0, ready: {} }, on = data.inductions.map(function (i) { return i.status === 'active' ? i.staff_id : 0; });
    var fields = [
      r ? null : field('Who is starting induction?', pick('staff_id', '', data.staff.filter(function (s) { return on.indexOf(s.id) < 0; }), 'Choose')),
      h('div', { class: 'ect-two' }, [field('Induction starts', text('start_date', x.start_date, { type: 'date', required: true }), 'Agreed with the appropriate body'), field('How much of full time?', text('fte', x.fte, { type: 'number', min: 0.1, max: 1, step: 'any' }), '1 is full time, 0.6 is three days')]),
      h('div', { class: 'ect-two' }, [field('Induction tutor', pick('tutor_id', x.tutor_id, data.staff, 'Not chosen yet'), 'Does the reviews and assessments'), field('Mentor', pick('mentor_id', x.mentor_id, data.staff, 'Not chosen yet'), 'Meets them regularly to help. A different person if you can')]),
      h('div', { class: 'ect-two' }, [field('Appropriate body', text('appropriate_body', x.appropriate_body, { placeholder: 'Your teaching school hub, usually' })), field('Training programme', text('programme', x.programme, { placeholder: 'Who provides it' }))]),
      h('div', { class: 'ect-two' }, [field('Lessons in a full timetable here', text('full_load', x.full_load, { type: 'number', min: 1, max: 80, step: 'any' }), 'What a teacher on the main pay range teaches in a week'), field('Terms already done elsewhere', text('terms_done', x.terms_done || 0, { type: 'number', min: 0, max: 5.5, step: 'any' }), 'Leave at 0 if this is their first school')]),
      r ? h('div', { class: 'ect-two' }, [field('Days away, year 1', text('days_absent_y1', x.days_absent_y1, { type: 'number', min: 0, max: 250 })), field('Days away, year 2', text('days_absent_y2', x.days_absent_y2, { type: 'number', min: 0, max: 250 }))]) : null,
      r ? h('p', { class: 'ect-small' }, 'Thirty days or more in a year adds all of them to that year. Leave out maternity, paternity, adoption, shared parental, parental bereavement, carer’s and neonatal care leave: they have their own rule, so ask the appropriate body.') : null,
      h('fieldset', { class: 'ect-ready' }, [h('legend', {}, 'Before they start'), tick('qts', x.ready.qts, 'Their QTS is checked on “Check a teacher’s record”'), tick('body', x.ready.body, 'They are registered with the appropriate body'), tick('time', x.ready.time, 'Their timetable is cut, on top of PPA time')]),
      r ? field('Where they are now', pick('status', x.status, [{ id: 'active', name: 'On induction' }, { id: 'finished', name: 'Finished' }, { id: 'left', name: 'Left the school' }], 'Choose')) : null
    ];
    var off = r ? h('button', { class: 'btn btn-secondary', type: 'button', on: function (ev) { if (!confirm('Take ' + r.name + ' off this list? Use this only if they were added by mistake.')) return; var d = ev.target.closest('dialog'); Wren.api('/api/ect/' + r.id, { method: 'PUT', body: { status: 'removed' } }).then(function () { d.close(); load(); }, said); } }, 'Added by mistake') : null;
    dialog(r ? r.name : 'Add an early career teacher', fields, function (f) {
      var b = { ready: { qts: f.elements.qts.checked, body: f.elements.body.checked, time: f.elements.time.checked } };
      ['staff_id', 'start_date', 'fte', 'tutor_id', 'mentor_id', 'appropriate_body', 'programme', 'full_load', 'terms_done', 'days_absent_y1', 'days_absent_y2', 'status'].forEach(function (k) { var v = val(f, k); if (v !== undefined) b[k] = v; });
      if (r && !b.status) delete b.status;
      return Wren.api('/api/ect' + (r ? '/' + r.id : ''), { method: r ? 'PUT' : 'POST', body: b }).then(function () { Wren.toast('Saved', 'success'); return load(); });
    }, off);
  }

  function review(r, i) {
    var url = '/api/ect/' + r.id + '/reviews/' + i.kind + '/' + i.n, own = r.can.self && !r.can.write, today = new Date(); today = new Date(today - today.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    if (!r.can.write && !own) return dialogRead(r, i);
    if (own) return dialog(kindName(i), [summary(i), field('Your comments', area('comments', i.comments, { rows: 4 }), 'Your tutor and the school’s leaders can read these')], function (f) { return Wren.api(url, { method: 'PUT', body: { comments: val(f, 'comments') } }).then(function (x) { Wren.toast('Saved', 'success'); put(x); }); });
    var track = h('fieldset', { class: 'ect-ready' }, [h('legend', {}, i.kind === 'review' ? 'Are they on track to finish induction?' : 'Are they meeting the Teachers’ Standards?'),
      h('label', { class: 'ect-tick' }, [h('input', { type: 'radio', name: 'on_track', value: 'true', checked: i.on_track === true }), h('span', {}, 'Yes')]), h('label', { class: 'ect-tick' }, [h('input', { type: 'radio', name: 'on_track', value: 'false', checked: i.on_track === false }), h('span', {}, 'Not yet')])]);
    return dialog(kindName(i) + ': ' + r.name, [
      h('div', { class: 'ect-two' }, [field('Due', text('due_date', i.due, { type: 'date' }), i.due === i.usual ? 'From a usual school year. Change it to fit yours' : 'Usually ' + day(i.usual)), field('Held on', text('held_on', i.held_on, { type: 'date', max: today }), 'Leave empty until it happens')]), track,
      field('What the evidence shows', area('summary', i.summary), 'Short, from work they already have. Nothing new needs making'), field(i.on_track === false ? 'The support plan' : 'Targets agreed', area('targets', i.targets), 'If they are not on track, this is the support plan'),
      i.comments ? h('div', { class: 'ect-read' }, [h('strong', {}, 'Their comments'), h('p', {}, i.comments)]) : null,
      h('div', { class: 'ect-two' }, [field('Copy given to them on', text('given_on', i.given_on, { type: 'date' })), field('Appropriate body told on', text('sent_on', i.sent_on, { type: 'date' }), i.kind === 'assessment' && i.n === 2 ? 'Within 10 working days of the final meeting' : null)])
    ], function (f) {
      var t = f.querySelector('[name=on_track]:checked'), b = { due_date: val(f, 'due_date') === i.usual ? '' : val(f, 'due_date'), held_on: val(f, 'held_on'), summary: val(f, 'summary'), targets: val(f, 'targets'), given_on: val(f, 'given_on'), sent_on: val(f, 'sent_on'), on_track: t ? t.value : '' };
      return Wren.api(url, { method: 'PUT', body: b }).then(function (x) { Wren.toast('Saved', 'success'); put(x); });
    });
  }
  function summary(i) {
    if (!i.held_on) return h('p', {}, 'Due ' + day(i.due) + '. Nothing has been written yet.');
    return h('div', { class: 'ect-read' }, [h('p', {}, 'Held ' + day(i.held_on) + '. ' + (i.on_track ? 'On track.' : 'Not on track yet.')), i.summary ? h('p', {}, i.summary) : null, i.targets ? h('p', {}, [h('strong', {}, i.on_track === false ? 'Support plan: ' : 'Targets: '), i.targets]) : null]);
  }
  function dialogRead(r, i) { var d = h('dialog', { class: 'ect-d', 'aria-label': kindName(i) }, [h('h2', {}, kindName(i) + ': ' + r.name), summary(i), i.comments ? h('div', { class: 'ect-read' }, [h('strong', {}, 'Their comments'), h('p', {}, i.comments)]) : null, h('div', { class: 'ect-foot' }, [h('span', { class: 'ect-gap' }), h('button', { class: 'btn btn-primary', type: 'button', on: function () { d.close(); } }, 'Close')])]); d.addEventListener('close', function () { d.remove(); }); document.body.appendChild(d); d.showModal(); }

  // ── the record on paper ──
  function print(r) {
    var old = document.getElementById('ect-print'); if (old) old.remove();
    var row = function (a, b) { return h('tr', {}, [h('th', {}, a), h('td', {}, b || 'Not filled in')]); };
    var p = h('div', { id: 'ect-print' }, [h('h1', {}, 'Induction record: ' + r.name), h('table', {}, [row('Induction starts', day(r.start_date)), row('Expected to finish', day(r.ends)), row('Working', r.fte === 1 ? 'Full time' : r.fte + ' of full time'), row('Appropriate body', r.appropriate_body), row('Induction tutor', r.tutor), row('Mentor', r.mentor), row('Training programme', r.programme), row('Most lessons a week', r.most_lessons === null ? '' : String(r.most_lessons))])]
      .concat(r.items.map(function (i) { return h('section', {}, [h('h2', {}, kindName(i)), summary(i), i.comments ? h('p', {}, [h('strong', {}, 'Their comments: '), i.comments]) : null, i.kind === 'assessment' && i.held_on ? h('p', { class: 'ect-sign' }, 'Signed: induction tutor ____________________  headteacher ____________________  teacher ____________________') : null]); })));
    document.body.appendChild(p); document.documentElement.classList.add('ect-printing'); window.print(); setTimeout(function () { document.documentElement.classList.remove('ect-printing'); p.remove(); }, 500);
  }

  function card(r) {
    var on = r.status === 'active', about = [r.fte === 1 ? 'Full time' : r.fte + ' of full time', on ? 'Year ' + r.year + ' of induction' : r.status === 'finished' ? 'Finished' : 'Left', 'ends ' + day(r.ends)];
    return h('section', { class: 'card ect-c', 'data-id': r.id }, [
      h('div', { class: 'ect-top' }, [h('div', {}, [h('h2', {}, r.name || 'Somebody who has left'), h('p', { class: 'ect-small' }, about.join(' · '))]), h('div', { class: 'ect-btns' }, [h('button', { class: 'btn btn-secondary', type: 'button', on: function () { print(r); } }, 'Print the record'), r.can.lead ? h('button', { class: 'btn btn-secondary', type: 'button', on: function () { edit(r); } }, 'Edit') : null])]),
      h('dl', { class: 'ect-facts' }, [['Induction tutor', r.tutor || 'Not chosen yet'], ['Mentor', r.mentor || 'Not chosen yet'], ['Appropriate body', r.appropriate_body || 'Not filled in'], ['Most lessons a week', r.most_lessons === null ? 'Add your full timetable to see it' : r.most_lessons + ', on top of PPA time']].map(function (x) { return h('div', {}, [h('dt', {}, x[0]), h('dd', {}, x[1])]); })),
      on && !r.can.self && r.fix.length ? h('div', { class: 'ect-fix' }, [h('h3', {}, r.fix.length === 1 ? 'One thing to do' : r.fix.length + ' things to do'), h('ul', {}, r.fix.map(function (t) { return h('li', {}, t); }))]) : on && !r.can.self ? h('p', { class: 'ect-ok' }, 'Everything is up to date.') : null,
      r.days_added ? h('p', { class: 'ect-small' }, 'Dates moved on by ' + r.days_added + ' school days for time away. The appropriate body has the last word.') : null,
      h('ol', { class: 'ect-line' }, r.items.map(function (i) { return h('li', {}, h('button', { type: 'button', class: 'ect-i ect-' + i.state, on: function () { review(r, i); } }, [h('strong', {}, kindName(i)), h('span', {}, i.held_on ? 'Held ' + day(i.held_on) : 'Due ' + day(i.due)), h('span', { class: 'badge ' + (i.held_on && i.on_track === false ? 'badge-amber' : STATE[i.state][1]) }, i.held_on && i.on_track === false ? 'Done, needs support' : STATE[i.state][0])])); }))
    ]);
  }
  function draw() {
    box.textContent = ''; document.getElementById('ect-add').hidden = !data.lead;
    var now = data.inductions.filter(function (r) { return r.status === 'active'; }), then = data.inductions.filter(function (r) { return r.status !== 'active'; });
    if (!data.inductions.length) box.appendChild(h('div', { class: 'card ect-none' }, data.lead ? [h('h2', {}, 'Nobody on induction yet'), h('p', {}, 'Add a new teacher and Wren works out every progress review and assessment for their two years, tells you what is late, and keeps the record.'), h('button', { class: 'btn btn-primary', type: 'button', on: function () { edit(null); } }, 'Add somebody')] : [h('h2', {}, 'Nothing here for you'), h('p', {}, 'You would see your own induction here, or the people you are tutor or mentor to.')]));
    now.forEach(function (r) { box.appendChild(card(r)); });
    if (then.length) box.appendChild(h('details', { class: 'ect-then' }, [h('summary', {}, 'Finished or left (' + then.length + ')')].concat(then.map(card))));
    box.appendChild(h('p', { class: 'ect-small ect-src' }, ['From the government’s ', h('a', { href: GUIDE, target: '_blank', rel: 'noopener' }, 'guidance on induction for early career teachers'), ' (June 2026, in force until 31 August 2027; new rules start on 1 September 2027). It used to be called the NQT year. People on induction do not have an appraisal as well.']));
  }
  function load() { return Wren.api('/api/ect').then(function (d) { data = d; draw(); }, function (e) { box.textContent = ''; box.appendChild(h('div', { class: 'card ect-none' }, h('p', {}, (e && (e.error || e.message)) || 'This page could not load. Please try again.'))); }); }
  function begin() { if (box) return; box = document.getElementById('ect'); document.getElementById('ect-add').addEventListener('click', function () { edit(null); }); load(); }
  // Coming from another page the menu can be ready before this file has run, and it only says so once
  if (window._wrenReady || (window.Wren && Wren.user)) begin(); else document.addEventListener('wren:ready', begin);
})();
