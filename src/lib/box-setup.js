'use strict';
// b727 (10 Dec 2026) — the "machine" steps of the first-run wizard, and the same steps again later in
// Settings → This Wren box. One set of rules, two doors:
//   /api/setup/box…   before setup is finished (no account exists yet; guarded by the setup code on the box's screen)
//   /api/box…         afterwards, managers only
// Answers are kept in the settings table. Anything the MACHINE must do (rename itself, mount a backup disk,
// join remote support) is passed to the box helper through src/lib/box.js. On a machine with no helper
// those steps explain that they need a Wren box, and the Wren-only steps (email, AI, check schedule) still work.
const box = require('./box');

const STEPS = ['network', 'email', 'backups', 'ai', 'support', 'scans'];
const ACTIONS = ['backup-run', 'backup-test-restore', 'recovery-key-shown', 'security-scan'];

async function get(db, key) { const { rows } = await db.query('SELECT value FROM settings WHERE key=$1', [key]); return rows[0] ? rows[0].value : null; }
async function set(db, key, value) {
  await db.query(`INSERT INTO settings (key, value, updated_at) VALUES ($1,$2,NOW())
                  ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=NOW()`, [key, value == null ? '' : String(value)]);
}
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const needsBox = () => Object.assign(new Error('This needs a Wren box. On this machine, whoever looks after it sets this up outside Wren.'), { status: 409, code: 'no_box_helper' });

// SMTP details are read from the environment by the mailer at send time, so applying them is setting
// process.env. The password is stored encrypted (field-crypto) and never sent back to a browser.
async function applyEmail(db) {
  if (!box.isBox()) return;                              // only a box takes its mail settings from here: the nursery's come from its own files
  try {
    const mode = await get(db, 'email_mode');
    if (!mode) return;                                   // never chosen here: leave whatever the environment says
    if (mode !== 'smtp') { process.env.MAIL_DISABLED = 'true'; return; }
    process.env.SMTP_HOST = await get(db, 'smtp_host') || '';
    process.env.SMTP_PORT = await get(db, 'smtp_port') || '587';
    process.env.SMTP_USER = await get(db, 'smtp_user') || '';
    process.env.SMTP_FROM = await get(db, 'smtp_from') || '';
    process.env.SMTP_SECURE = (await get(db, 'smtp_port')) === '465' ? 'true' : 'false';
    const enc = await get(db, 'smtp_pass_enc');
    if (enc) { const j = JSON.parse(enc); process.env.SMTP_PASS = require('./field-crypto').decrypt(j.enc_value, j.iv, j.tag, 'smtp'); }
    process.env.MAIL_DISABLED = 'false';
  } catch (e) { console.error('[box-setup] email settings not applied:', e.message); }
}

async function state(db) {
  const helper = box.hasHelper();
  const s = {};
  for (const k of ['box_hostname', 'box_public_name', 'email_mode', 'smtp_host', 'smtp_port', 'smtp_user', 'smtp_from', 'backup_mode', 'backup_nas_url', 'backup_nas_user',
    'ai_mode', 'remote_support', 'remote_support_server', 'security_check_schedule', 'box_steps_done']) s[k] = await get(db, k);
  s.smtp_password_saved = !!(await get(db, 'smtp_pass_enc'));
  let done = []; try { done = JSON.parse(s.box_steps_done || '[]'); } catch (_) { /* fresh */ }
  const st = (n) => (helper ? box.status(n) : null);
  const disk = st('disk');
  return {
    helper, machine: helper ? box.info() : null, steps: STEPS, steps_done: done, settings: s,
    status: { hostname: st('hostname'), certificate: st('certificate'), backup: st('backup'), disk: disk ? { mode: disk.mode } : null, remote_support: st('remote-support'), security_scan: st('security-scan'), ai_local: st('ai-local') },
    recovery_key_waiting: !!(helper && box.status('recovery-key')),
  };
}
// The disk recovery key is shown once, on its own request, and only until the school says it is written down.
function recoveryKey() { const k = box.hasHelper() ? box.status('recovery-key') : null; return k && k.key ? k.key : null; }

async function markDone(db, step) {
  let done = []; try { done = JSON.parse(await get(db, 'box_steps_done') || '[]'); } catch (_) { /* fresh */ }
  if (!done.includes(step)) { done.push(step); await set(db, 'box_steps_done', JSON.stringify(done)); }
}

async function save(db, step, b) {
  b = b || {};
  const out = { ok: true, step };
  if (step === 'network') {
    const name = String(b.hostname || '').trim().toLowerCase();
    const pub = String(b.public_name || '').trim().toLowerCase();
    if (name && !/^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/.test(name)) throw bad('The box name can use letters, numbers and hyphens only, for example wren.');
    if (pub && !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(pub)) throw bad('That does not look like a web address. Example: wren.yourschool.sch.uk');
    if (name) await set(db, 'box_hostname', name);
    await set(db, 'box_public_name', pub);
    if (pub) await set(db, 'public_base_url', 'https://' + pub);
    if (box.hasHelper()) {
      if (name) out.request = box.request('hostname', { name });
      box.request('certificate', { names: [name ? name + '.local' : '', pub].filter(Boolean).join(',') });
      if (pub) box.request('scan-schedule', { schedule: await get(db, 'security_check_schedule') || 'weekly', public_name: pub });
    } else out.note = 'Saved. This machine is not a Wren box, so its name was not changed.';
  } else if (step === 'email') {
    const mode = String(b.mode || '');
    if (!['none', 'smtp'].includes(mode)) throw bad('Choose send email, or no email.');
    if (mode === 'smtp') {
      const host = String(b.host || '').trim(), port = String(b.port || '587').trim(), user = String(b.user || '').trim(), from = String(b.from || '').trim();
      if (!/^[a-z0-9.-]{3,200}$/i.test(host)) throw bad('Give the name of your email server, for example smtp.office365.com.');
      if (!/^\d{2,5}$/.test(port)) throw bad('The port is a number, usually 587.');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(from)) throw bad('Give the address Wren sends from, for example office@yourschool.sch.uk.');
      await set(db, 'smtp_host', host); await set(db, 'smtp_port', port); await set(db, 'smtp_user', user); await set(db, 'smtp_from', from);
      if (b.password) {
        let enc; try { enc = require('./field-crypto').encrypt(String(b.password), 'smtp'); } catch (e) { throw bad('This Wren has no encryption key set, so it cannot keep an email password safely. Tell Wren support.'); }
        await set(db, 'smtp_pass_enc', JSON.stringify(enc));
      }
    }
    await set(db, 'email_mode', mode);
    await applyEmail(db);
    out.note = mode === 'smtp' ? 'Saved. Wren sends nothing until you send something: nothing has gone out.' : 'Saved. Wren will not send any email.';
  } else if (step === 'backups') {
    const mode = String(b.mode || '');
    if (!['none', 'usb', 'nas'].includes(mode)) throw bad('Choose a USB disk, the school\'s storage, or no backup for now.');
    const url = String(b.nas_url || '').trim();
    if (mode === 'nas' && !/^\/\/[A-Za-z0-9._-]+\/[A-Za-z0-9._$ -]+(\/[A-Za-z0-9._ -]+)*$/.test(url)) throw bad('Give the shared folder like this: //server/share or //server/share/folder');
    if (mode === 'nas' && !/^[A-Za-z0-9._@\\ -]{1,100}$/.test(String(b.nas_user || '').trim())) throw bad('The account name can use letters, numbers, spaces and . _ @ \\ - only.');
    // the machine writes down whatever it is given, so a blank here would wipe a password that works
    if (mode === 'nas' && !String(b.nas_password || '')) throw bad('Type the password for the shared folder. Wren does not keep it, so it is needed each time you save this part.');
    if (!box.hasHelper()) throw needsBox();
    await set(db, 'backup_mode', mode); await set(db, 'backup_nas_url', mode === 'nas' ? url : ''); await set(db, 'backup_nas_user', mode === 'nas' ? String(b.nas_user || '').trim().slice(0, 100) : '');
    out.request = box.request('backup-setup', { mode, nas_url: url, nas_user: b.nas_user, nas_password: b.nas_password });   // the password goes to the machine only; Wren does not keep it
  } else if (step === 'ai') {
    const mode = String(b.mode || '');
    if (!['none', 'local', 'cloud'].includes(mode)) throw bad('Choose no AI, AI on this box, or cloud AI.');
    if (mode === 'local' && !box.hasHelper()) throw needsBox();
    await set(db, 'ai_mode', mode);
    if (box.hasHelper()) out.request = box.request('ai-local', { enabled: mode === 'local' });
    out.note = mode === 'none' ? 'Saved. Wren works fully without AI; the AI buttons say it is switched off.'
      : mode === 'local' ? 'Saved. The box is fetching a small AI model. That can take half an hour; AI features switch on when it is ready.'
        : 'Saved as your choice. Cloud AI only switches on once the anonymiser (which strips names before anything leaves the building) is part of your Wren version. Until then Wren stays with no AI.';
  } else if (step === 'support') {
    const on = b.enabled === true || b.enabled === 'true';
    if (!box.hasHelper()) throw needsBox();
    const server = String(b.server_url || '').trim();
    if (on && !/^https:\/\/[a-z0-9.-]+(:\d+)?\/?$/i.test(server)) throw bad('Give the support address Wren support sent you. It starts with https://');
    if (on && !/^[A-Za-z0-9_-]{16,200}$/.test(String(b.auth_key || ''))) throw bad('Paste the one-time support key Wren support sent you.');
    await set(db, 'remote_support', on ? 'on' : 'off'); await set(db, 'remote_support_server', on ? server : '');
    out.request = box.request('remote-support', { enabled: on, server_url: server, auth_key: b.auth_key, hours: b.hours });   // b781: the window closes itself (8 hours unless asked; most 72) and every opening is logged on the box
    out.note = on ? 'Saved. Support can reach this box until the time shown on this page, or until you switch this off here.' : 'Saved. Nobody outside the building can reach this box.';
  } else if (step === 'ups') {   // b781: the UPS shutdown signal (no screen draws this yet; support or a later build does)
    const mode = String(b.mode || '');
    if (!['none', 'usb', 'network'].includes(mode)) throw bad('Choose no UPS, a UPS plugged into this box, or a UPS on the network.');
    if (!box.hasHelper()) throw needsBox();
    await set(db, 'ups_mode', mode);
    out.request = box.request('ups', { mode, server: b.server, user: b.user, password: b.password });   // the password goes to the machine only
    out.note = mode === 'none' ? 'Saved. No UPS signal.' : 'Saved. The box shuts itself down cleanly when the UPS battery is low.';
  } else if (step === 'scans') {
    const sched = String(b.schedule || '');
    if (!['weekly', 'monthly', 'off'].includes(sched)) throw bad('Choose weekly, monthly or off.');
    await set(db, 'security_check_schedule', sched);
    if (box.hasHelper()) out.request = box.request('scan-schedule', { schedule: sched, public_name: await get(db, 'box_public_name') || '' });
  } else throw bad('Unknown step.');
  await markDone(db, step);
  return out;
}

function action(name) {
  if (!ACTIONS.includes(name)) throw bad('Unknown action.');
  if (!box.hasHelper()) throw needsBox();
  return { ok: true, request: box.request(name, {}) };
}

// b781 (task 1816): the wizard's "primary school" answer loads the empty primary-school database. The helper swaps it
// in only while the box is empty and set-up is not finished (one transaction; on failure nothing changes). The few
// settings the wizard has already written (name, time zone, steps done) live in the database that is swapped, so they
// are read first and written back. Waits for the helper (up to 3 minutes) and says what happened.
const KEEP_KEYS = ['setting_name', 'timezone', 'term_dates', 'setup_logo', 'setup_steps_done', 'setting_type', 'key_stages', 'email_mode', 'smtp_host', 'smtp_port', 'smtp_user',
  'smtp_from', 'smtp_pass_enc', 'ai_mode', 'remote_support', 'remote_support_server', 'security_check_schedule'];
async function loadSchoolSeed(db, kind) {
  if (!box.hasHelper()) return { skipped: 'no_box_helper' };
  const { rows: keep } = await db.query(`SELECT key, value FROM settings WHERE key = ANY($1) OR key LIKE 'box\\_%'`, [KEEP_KEYS]);
  const id = box.request('school-seed', { kind });
  const until = Date.now() + 180000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 2000));
    let r = null; try { r = box.result(id); } catch (_) { /* the app may be restarting */ }
    if (r && typeof r.ok === 'boolean') {
      if (!r.ok) throw bad(r.message || 'The school database could not be loaded.');
      for (const k of keep) await set(db, k.key, k.value);
      await set(db, 'school_seed_kind', kind);
      // The database under the running app was replaced: restart so nothing cached from the old one lingers. The wizard has its answer first;
      // Docker (restart: unless-stopped) starts the app again in a few seconds and the wizard page retries until it is back.
      setTimeout(() => { console.log('[box-setup] primary-school database loaded: restarting to pick it up'); process.exit(0); }, 1500).unref();
      return { ok: true, message: r.message, restarting: true };
    }
  }
  throw bad('The box did not answer in time. Try again in a minute.');
}
// call from a wizard step that has just learned the school type
async function maybeLoadPrimarySeed(db, settingType) {
  if (settingType !== 'primary' || !box.hasHelper()) return null;
  if (await get(db, 'school_seed_kind')) return null;
  return loadSchoolSeed(db, 'primary');
}

module.exports = { STEPS, ACTIONS, state, save, action, recoveryKey, applyEmail, loadSchoolSeed, maybeLoadPrimarySeed, result: box.result };
