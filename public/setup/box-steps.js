/* b727 (10 Dec 2026) — the machine steps (network, email, backups, AI, remote support, security check).
   One renderer, two hosts: the first-run wizard (/setup) and Settings → This Wren box (/this-box.html).
   Plain ES5, no inline handlers. The host gives an api(path, opts) function and styles the bx-* classes.
   WrenBoxSteps.render(step, container, state, api)  draws one step
   WrenBoxSteps.save(step, container, api)           saves it; resolves with the server's answer */
(function () {
  'use strict';
  function el(tag, cls, txt) { var e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; }
  function field(label, input, hint) { var l = el('label', 'bx-field'); l.appendChild(el('span', 'bx-label', label)); l.appendChild(input); if (hint) l.appendChild(el('span', 'bx-hint', hint)); return l; }
  function input(name, value, placeholder, type) { var i = el('input', 'bx-input'); i.name = name; i.type = type || 'text'; i.value = value || ''; if (placeholder) i.placeholder = placeholder; i.autocomplete = 'off'; return i; }
  // Every step is on one page in This Wren box, and email, backups and AI all call their choice 'mode': each set gets its own group,
  // or ticking one would untick the others. val() finds a set by data-f, and a set with nothing ticked says '', never its first choice.
  var groups = 0;
  function radios(name, options, value, onchange) {
    var group = name + '-' + (++groups);
    var wrap = el('div', 'bx-radios'); wrap.setAttribute('role', 'radiogroup');
    options.forEach(function (o) {
      var l = el('label', 'bx-radio'); var r = el('input'); r.type = 'radio'; r.name = group; r.setAttribute('data-f', name); r.value = o[0]; r.checked = o[0] === value;
      r.addEventListener('change', function () { if (onchange) onchange(o[0]); });
      var t = el('span'); t.appendChild(el('strong', null, o[1])); if (o[2]) { t.appendChild(el('br')); t.appendChild(el('span', 'bx-hint', o[2])); }
      l.appendChild(r); l.appendChild(t); wrap.appendChild(l);
    });
    return wrap;
  }
  function val(c, name) {
    if (c.querySelector('[data-f="' + name + '"]')) { var t = c.querySelector('[data-f="' + name + '"]:checked'); return t ? t.value : ''; }
    var r = c.querySelector('[name="' + name + '"]'); return r ? (r.type === 'checkbox' ? r.checked : r.value.trim()) : ''; }
  function note(text, cls) { return el('p', 'bx-note' + (cls ? ' ' + cls : ''), text); }
  function noBox() { return note('This part needs a Wren box. On this machine, whoever looks after it sets this up outside Wren, so there is nothing to do here.', 'warn'); }
  function day(t) { return t ? new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'never'; }
  function button(text, fn, cls) { var b = el('button', 'bx-btn' + (cls ? ' ' + cls : ''), text); b.type = 'button'; b.addEventListener('click', function () { fn(b); }); return b; }
  // press → ask the machine → poll until it answers (up to ten minutes), showing its one-line message
  function runAction(api, name, btn, out) {
    btn.disabled = true; out.textContent = 'Working…';
    api('/action/' + name, { method: 'POST', body: '{}' }).then(function (d) {
      var tries = 0;
      (function poll() {
        api('/request/' + d.request).then(function (r) {
          if (r && !r.pending) { btn.disabled = false; out.textContent = (r.ok ? 'Done. ' : 'That did not work. ') + (r.message || ''); return; }
          if (++tries > 200) { btn.disabled = false; out.textContent = 'Still working. Look again in a few minutes.'; return; }
          setTimeout(poll, 3000);
        }).catch(function () { btn.disabled = false; out.textContent = 'Could not ask the box. Try again.'; });
      })();
    }).catch(function (e) { btn.disabled = false; out.textContent = (e && (e.error || e.message)) || 'Could not ask the box.'; });
  }

  var R = {
    network: function (c, st) {
      var s = st.settings, name = s.box_hostname || (st.status.hostname && st.status.hostname.name) || 'wren';
      c.appendChild(el('h1', null, 'Network and name'));
      c.appendChild(el('p', 'bx-lead', 'Give the box a short name. Staff then open Wren by that name instead of a row of numbers. Plug the box into the school network with a cable; it does not use Wi-Fi.'));
      if (!st.helper) c.appendChild(noBox());
      c.appendChild(field('Name of this box', input('hostname', name, 'wren'), 'Letters, numbers and hyphens. Staff open https://' + name + '.local on the school network.'));
      c.appendChild(field('Its address on the school network (optional)', input('public_name', s.box_public_name, 'wren.yourschool.sch.uk'), 'If your IT team gives the box a proper name, type it here. Wren then makes its security certificate for that name and checks it every week.'));
      var cert = st.status.certificate;
      if (cert && cert.fingerprint) {
        var card = el('div', 'bx-card'); card.appendChild(el('strong', null, 'So that browsers trust this box'));
        card.appendChild(note('Wren made its own security certificate on this box. Install it once on each staff device and the browser warning goes away. Until then, staff see a warning and can choose to continue.'));
        var a = el('a', 'bx-link', 'Download the Wren certificate'); a.href = '/wren-box-ca.crt'; a.setAttribute('download', 'wren-box-ca.crt'); card.appendChild(a);
        card.appendChild(note('Check it is the right one: its fingerprint ends ' + String(cert.fingerprint).slice(-23) + '. Good until ' + String(cert.not_after || '').slice(0, 10) + '.'));
        c.appendChild(card);
      }
    },
    email: function (c, st) {
      var s = st.settings, mode = s.email_mode || 'none';
      c.appendChild(el('h1', null, 'Sending email'));
      c.appendChild(el('p', 'bx-lead', 'Wren can send sign-in codes to parents and reminders to staff through your school\'s own email. Or it can send nothing at all: everything still works inside Wren.'));
      var more = el('div', 'bx-more'); more.hidden = mode !== 'smtp';
      c.appendChild(radios('mode', [['none', 'No email', 'Nothing leaves the box. Parents cannot sign in by email code until you turn this on.'], ['smtp', 'Send through our school email', 'You need the server name and an account from your IT team.']], mode, function (v) { more.hidden = v !== 'smtp'; }));
      more.appendChild(field('Email server', input('host', s.smtp_host, 'smtp.office365.com')));
      more.appendChild(field('Port', input('port', s.smtp_port || '587', '587'), 'Usually 587.'));
      more.appendChild(field('Account name', input('user', s.smtp_user, 'wren@yourschool.sch.uk')));
      more.appendChild(field('Password', input('password', '', s.smtp_password_saved ? 'Saved. Leave empty to keep it.' : '', 'password'), 'Kept encrypted on this box. Never shown again.'));
      more.appendChild(field('Send as', input('from', s.smtp_from, 'office@yourschool.sch.uk')));
      c.appendChild(more);
    },
    backups: function (c, st, api) {
      var s = st.settings, b = st.status.backup || {}, mode = s.backup_mode || b.mode || 'none';
      c.appendChild(el('h1', null, 'Backups'));
      c.appendChild(el('p', 'bx-lead', 'Every night Wren copies its records, encrypted, somewhere other than this box. If the box breaks or is stolen, you get everything back from that copy.'));
      if (st.recovery_key_waiting) c.appendChild(recovery(api));
      if (!st.helper) { c.appendChild(noBox()); return; }
      var more = el('div', 'bx-more'); more.hidden = mode !== 'nas';
      c.appendChild(radios('mode', [['usb', 'A USB disk plugged into the box', 'Plug it in first. Wren uses the first USB disk it finds and keeps the last 14 nights.'], ['nas', 'The school\'s shared storage', 'A shared folder your IT team sets aside for Wren.'], ['none', 'Not yet', 'You can finish setup without one, but Wren will keep reminding you. Do not put real records in until a backup works.']], mode, function (v) { more.hidden = v !== 'nas'; }));
      more.appendChild(field('Shared folder', input('nas_url', s.backup_nas_url, '//server/share/wren')));
      more.appendChild(field('Account name', input('nas_user', s.backup_nas_user, 'wren-backup')));
      more.appendChild(field('Password', input('nas_password', '', '', 'password'), 'Kept on the box, outside Wren. Never shown again.'));
      c.appendChild(more);
      var card = el('div', 'bx-card');
      card.appendChild(note('Last good backup: ' + day(b.last_ok) + '. Last restore test: ' + day(b.last_restore_test_ok) + '.' + (b.message ? ' ' + b.message : '')));
      var out = el('span', 'bx-hint'); out.setAttribute('role', 'status');
      var row = el('div', 'bx-row');
      row.appendChild(button('Back up now', function (btn) { runAction(api, 'backup-run', btn, out); }));
      row.appendChild(button('Test a restore', function (btn) { runAction(api, 'backup-test-restore', btn, out); }));
      card.appendChild(row); card.appendChild(out);
      card.appendChild(note('Save your choice first (Next), then press Back up now. Test a restore loads last night\'s copy into a spare, empty database and counts what is in it. It changes nothing.'));
      c.appendChild(card);
    },
    ai: function (c, st) {
      var mode = st.settings.ai_mode || 'none';
      c.appendChild(el('h1', null, 'AI'));
      c.appendChild(el('p', 'bx-lead', 'Wren works fully without AI. AI adds drafting help (reports, letters, summaries). You can change this at any time.'));
      c.appendChild(radios('mode', [
        ['none', 'No AI (recommended to start)', 'Nothing is sent anywhere and the box stays fast.'],
        ['local', 'AI on this box', 'A small model that runs on the box itself. Nothing leaves the building. It is slow on a mini PC (a paragraph takes a minute or two) and needs 16 GB of memory.'],
        ['cloud', 'Cloud AI, with names removed first', 'Faster and better, but text leaves the building after Wren strips out names. Only switches on once your Wren version includes the anonymiser; until then this choice is remembered and Wren stays with no AI.'],
      ], mode));
      if (!st.helper) c.appendChild(note('AI on this box needs a Wren box.', 'warn'));
    },
    support: function (c, st) {
      var s = st.settings, on = s.remote_support === 'on', rs = st.status.remote_support || {};
      c.appendChild(el('h1', null, 'Help from Wren support'));
      c.appendChild(el('p', 'bx-lead', 'Normally nobody outside your building can reach this box, including us. If you want Wren support to look at a problem, switch this on, and off again afterwards. You stay in control.'));
      if (!st.helper) { c.appendChild(noBox()); return; }
      var more = el('div', 'bx-more'); more.hidden = !on;
      c.appendChild(radios('enabled', [['false', 'Off', 'Nobody outside the building can connect.'], ['true', 'On, for a few hours', 'Wren support can connect through an encrypted private link. It closes by itself at the time shown here, or sooner if you choose Off. Every connection is listed on the box.']], on ? 'true' : 'false', function (v) { more.hidden = v !== 'true'; }));
      more.appendChild(field('Support address', input('server_url', s.remote_support_server, 'https://support.example'), 'Wren support sends you this.'));
      more.appendChild(field('One-time support key', input('auth_key', '', '', 'password'), 'Wren support sends you this. It works once.'));
      c.appendChild(more);
      if (rs.state) c.appendChild(note('Right now: ' + (rs.state === 'on' ? 'support can connect.' : 'nobody outside can connect.') + (rs.message ? ' ' + rs.message : '')));
    },
    scans: function (c, st) {
      var sched = st.settings.security_check_schedule || 'weekly', sc = st.status.security_scan || {};
      c.appendChild(el('h1', null, 'Security check'));
      c.appendChild(el('p', 'bx-lead', 'Wren checks itself and the box for known weaknesses: open ports, out-of-date software, weak settings, and what an outsider could see. You get a plain report with red, amber and green, and managers are told when something turns red.'));
      c.appendChild(radios('schedule', [['weekly', 'Every week (recommended)', 'Early on Sunday morning.'], ['monthly', 'Every month'], ['off', 'Only when I press the button']], sched));
      c.appendChild(note(st.helper ? 'Last machine scan: ' + day(sc.finished_at) + '.' : 'On this machine Wren checks itself. The deeper machine scan is run by whoever looks after the machine.'));
      var a = el('a', 'bx-link', 'Open the security report'); a.href = '/security-check.html'; a.target = '_blank'; a.rel = 'noopener';
      if (st.signed_in) c.appendChild(a);
    },
  };

  // The disk recovery key: fetched only when asked for, shown once, shredded on the box once it is written down.
  function recovery(api) {
    var card = el('div', 'bx-card bx-key');
    card.appendChild(el('strong', null, 'The disk recovery key'));
    card.appendChild(note('The records on this box are encrypted, and the box unlocks itself when it starts. If its main board is ever replaced, or its start-up settings change, it will ask for this key. Without the key the records cannot be read by anyone, including Wren support. Write it down or print it, and keep it in the school safe.'));
    var out = el('div', 'bx-keytext'); out.hidden = true; out.setAttribute('aria-live', 'polite');
    var done = el('div', 'bx-row'); done.hidden = true;
    card.appendChild(button('Show the recovery key', function (btn) {
      api('/recovery-key').then(function (d) { out.textContent = d.key; out.hidden = false; done.hidden = false; btn.hidden = true; })
        .catch(function (e) { out.textContent = (e && (e.error || e.message)) || 'Could not read the key.'; out.hidden = false; });
    }));
    card.appendChild(out);
    done.appendChild(button('Print this page', function () { window.print(); }, 'ghost'));
    var msg = el('span', 'bx-hint');
    done.appendChild(button('I have written it down and put it somewhere safe', function (btn) {
      if (!window.confirm('Wren will now wipe the key from the box\'s screen and memory. You will not be able to see it here again. Is it written down?')) return;
      btn.disabled = true;
      api('/action/recovery-key-shown', { method: 'POST', body: '{}' }).then(function () { card.textContent = ''; card.appendChild(note('Thank you. The key has been wiped from the box. The only copy is the one you wrote down.')); })
        .catch(function () { btn.disabled = false; msg.textContent = 'Could not tell the box. Try again.'; });
    }));
    done.appendChild(msg); card.appendChild(done);
    return card;
  }

  var FIELDS = { network: ['hostname', 'public_name'], email: ['mode', 'host', 'port', 'user', 'password', 'from'], backups: ['mode', 'nas_url', 'nas_user', 'nas_password'], ai: ['mode'], support: ['enabled', 'server_url', 'auth_key'], scans: ['schedule'] };
  window.WrenBoxSteps = {
    STEPS: ['network', 'email', 'backups', 'ai', 'support', 'scans'],
    TITLES: { network: 'Network and name', email: 'Sending email', backups: 'Backups', ai: 'AI', support: 'Help from Wren support', scans: 'Security check' },
    // steps that can be skipped safely on first run; none of them is needed to sign in
    SKIPPABLE: ['network', 'email', 'backups', 'ai', 'support', 'scans'],
    render: function (step, container, state, api) { container.textContent = ''; R[step](container, state, api); },
    hasForm: function (container) { return !!container.querySelector('input'); },
    save: function (step, container, api) {
      if (!container.querySelector('input')) return Promise.resolve({ ok: true, skipped: true });
      var body = {}; FIELDS[step].forEach(function (f) { var v = val(container, f); if (v !== '') body[f] = v; });
      return api('/step/' + step, { method: 'POST', body: JSON.stringify(body) });
    },
  };
})();
