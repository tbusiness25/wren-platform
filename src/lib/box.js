'use strict';
// b727 (10 Dec 2026) — how Wren (in its container) asks the MACHINE it runs on to do something.
//
// A Wren box (deploy/image) mounts one folder into the app container: WREN_BOX_DIR (default /box).
//   requests/<id>.json   Wren writes a request here: { id, action, args, at }
//   status/<name>.json   the machine writes results here: hostname, backup, disk, remote-support, security-scan…
//   helper.json          the machine's heartbeat (written every minute by wren-box-helper)
// The machine side (deploy/image/files/wren-box-helper, root, a systemd path unit) accepts ONLY the actions
// listed below and checks every argument again itself. Wren never gets the Docker socket, sudo or a shell.
//
// No box folder (the nursery's own site, a demo container, somebody's laptop): isBox() is false and none of the machine's
// pages, routes or wizard steps exist. A box whose helper has stopped: hasHelper() is false and every caller says so.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = process.env.WREN_BOX_DIR || '/box';
const ACTIONS = {
  hostname: ['name'],
  'backup-setup': ['mode', 'nas_url', 'nas_user', 'nas_password'],   // mode: usb | nas | none
  'backup-run': [],
  'backup-test-restore': [],
  'remote-support': ['enabled', 'server_url', 'auth_key', 'hours'],
  'scan-schedule': ['schedule', 'public_name'],                       // weekly | monthly | off
  'security-scan': [],
  'recovery-key-shown': [],                                            // the school has written the disk key down: shred it
  'certificate': ['names'],
  'ai-local': ['enabled'],
  'ups': ['mode', 'server', 'user', 'password'],                       // b781: UPS shutdown signal (NUT), off unless configured
  'update-check': [],                                                  // b781: is the newest signed update file genuine, and would it apply
  'update-apply': [],                                                  // b781: install it (database saved first, automatic rollback)
  'school-seed': ['kind'],                                             // b781: load the empty primary-school database (only while the box is still empty)
};

// A Wren box: another edition's Wren, with the box folder mounted. NEVER the nursery's own site: whatever is or is not on that
// machine, edition 'ladn' says no here, and everything that can ask a machine to do something asks this first.
function isBox() {
  if (String(process.env.WREN_EDITION || '').toLowerCase() === 'ladn') return false;
  try { return fs.statSync(DIR).isDirectory(); } catch (_) { return false; }
}
function hasHelper() {
  if (!isBox()) return false;
  try { return Date.now() - fs.statSync(path.join(DIR, 'helper.json')).mtimeMs < 10 * 60 * 1000; } catch (_) { return false; }
}
function info() { try { return JSON.parse(fs.readFileSync(path.join(DIR, 'helper.json'), 'utf8')); } catch (_) { return null; } }
function status(name) {
  if (!isBox() || !/^[a-z0-9-]+$/.test(String(name))) return null;
  try { return JSON.parse(fs.readFileSync(path.join(DIR, 'status', name + '.json'), 'utf8')); } catch (_) { return null; }
}
function request(action, args) {
  if (!ACTIONS[action]) throw new Error('unknown box action');
  if (!hasHelper()) { const e = new Error('no_box_helper'); e.code = 'no_box_helper'; throw e; }
  const clean = {};
  // values, never commands: one line of text each, no control characters. The helper checks every one again itself.
  for (const k of ACTIONS[action]) if (args && args[k] != null) {
    if (typeof args[k] === 'object' || /[\x00-\x1f\x7f]/.test(String(args[k]))) throw Object.assign(new Error('That has a character in it that cannot be used here.'), { status: 400 });
    clean[k] = typeof args[k] === 'boolean' ? args[k] : String(args[k]).slice(0, 400);
  }
  const id = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
  const dir = path.join(DIR, 'requests'); fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.' + id + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify({ id, action, args: clean, at: new Date().toISOString() }), { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, id + '.json'));   // the helper only ever sees a whole file
  return id;
}
// what happened to one request (the helper writes status/req-<id>.json when it has finished)
function result(id) { return status('req-' + String(id).replace(/[^a-z0-9-]/g, '')); }

module.exports = { isBox, hasHelper, info, status, request, result, ACTIONS, DIR };
