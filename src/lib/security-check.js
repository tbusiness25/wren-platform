'use strict';
// b727 (10 Dec 2026) — "Run security check": the part of Wren's security scan that works in EVERY edition
// and on ANY machine, because it runs inside Wren itself and needs nothing installed on the host.
//
// It asks Wren the questions an outsider would ask (can I read children's records without signing in? does
// the server hand out its own settings file?) and the questions an owner should ask (is two-step sign-in on?
// is anyone still on the starter PIN? is the setup wizard closed? is this software still supported?).
//
// The deeper host scans (b660: Trivy, Lynis, open ports, Docker, nmap, ZAP, testssl) stay in
// scripts/security-scan/ and write to the same findings table. Where a machine has the box helper
// (src/lib/box.js) the button asks for those as well; where it has not, the report says so plainly.
//
// Privacy: every result is a count, a status code, a header name, a version or a date. No names, no rows,
// no secret values. PIN hashes are compared in memory and only a count leaves this file.
const http = require('http');
const tls = require('tls');

const MANAGER_ROLES = ['manager', 'deputy_manager', 'headteacher', 'admin', 'business_manager', 'owner'];
const WEAK = ['changeme', 'change-me', 'secret', 'password', 'wren', 'dev', 'test', 'jwt_secret', 'your-secret', 'supersecret'];
const NODE_EOL = { 16: '2023-09-11', 18: '2025-04-30', 20: '2026-04-30', 22: '2027-04-30', 24: '2028-04-30', 26: '2029-04-30' };
const PG_EOL = { 12: '2024-11-21', 13: '2025-11-13', 14: '2026-11-12', 15: '2027-11-11', 16: '2028-11-09', 17: '2029-11-08', 18: '2030-11-14' };
const GATED = [
  ['/api/children', 'children\'s records'], ['/api/staff', 'staff records'], ['/api/safeguarding', 'safeguarding records'],
  ['/api/observations', 'observations'], ['/api/medicine', 'medicine records'], ['/api/finance/dashboard', 'money'],
  ['/api/messages', 'messages'], ['/api/security-scans/summary', 'this security report'],
];
const LEAK_PATHS = ['/.env', '/.git/config', '/package.json', '/docker-compose.yml', '/backup.sql', '/server-status'];
const NEED_HEADERS = ['x-content-type-options', 'content-security-policy', 'referrer-policy'];

// ── small helpers ────────────────────────────────────────────────────────────
// Node's fetch drops a Host header, and the portal is chosen by Host, so this uses http.request.
function selfGet(path, host) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: Number(process.env.PORT || 3000), path, method: 'GET',
      headers: Object.assign({ 'user-agent': 'wren-security-check/1' }, host ? { host } : {}), timeout: 8000 }, (res) => {
      let head = ''; let size = 0;
      res.on('data', (c) => { size += c.length; if (head.length < 400) head += c.toString('utf8', 0, 400); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, size, html: /<html|<!doctype/i.test(head) }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0 }); });
    req.on('error', () => resolve({ status: 0 }));
    req.end();
  });
}
function tlsProbe(host, port, opts) {
  return new Promise((resolve) => {
    const s = tls.connect(Object.assign({ host, port, servername: host, rejectUnauthorized: false, timeout: 8000 }, opts || {}), () => {
      const c = s.getPeerCertificate() || {};
      const out = { ok: true, authorized: s.authorized, protocol: s.getProtocol(), valid_to: c.valid_to || null, self_signed: !!(c.issuer && c.subject && JSON.stringify(c.issuer) === JSON.stringify(c.subject)) };
      s.end(); resolve(out);
    });
    s.on('timeout', () => { s.destroy(); resolve({ ok: false, why: 'timeout' }); });
    s.on('error', (e) => resolve({ ok: false, why: e.code || e.message }));
  });
}
const daysUntil = (d) => Math.floor((new Date(d).getTime() - Date.now()) / 86400000);
const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;
async function getSetting(db, key) {
  try { const { rows } = await db.query('SELECT value FROM settings WHERE key=$1', [key]); return rows[0] ? rows[0].value : null; } catch (_) { return null; }
}
async function setSetting(db, key, value) {
  await db.query(`INSERT INTO settings (key, value, updated_at) VALUES ($1,$2,NOW())
                  ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=NOW()`, [key, String(value)]);
}
async function hasColumn(db, table, col) {
  const { rows } = await db.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name=$1 AND column_name=$2`, [table, col]);
  return rows.length > 0;
}

// Additive, and in whatever schema this edition uses (the pool's search_path). LADN already has the two
// b660 tables; every other edition gets them the first time the check runs.
async function ensureTables(db) {
  // LADN's app login may not make tables: migrations/2026-12-26-security-check.sql makes them there, and this finds them
  const { rows: [t] } = await db.query("SELECT to_regclass('security_scan_runs') IS NOT NULL AND to_regclass('security_scan_findings') IS NOT NULL AND to_regclass('wren_self_check_runs') IS NOT NULL AS ok");
  if (t.ok) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS security_scan_runs (
      scan_date date PRIMARY KEY, internal_ran boolean NOT NULL DEFAULT false, external_ran boolean NOT NULL DEFAULT false,
      counts jsonb NOT NULL DEFAULT '{}'::jsonb, report_path text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS security_scan_findings (
      key text PRIMARY KEY, kind text NOT NULL, tool text NOT NULL, target text, severity text NOT NULL, title text NOT NULL,
      detail text, fix text, status text NOT NULL, triage text, triage_note text, first_seen date, last_seen date, fixed_on date,
      task_id integer, updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS wren_self_check_runs (
      id serial PRIMARY KEY, ran_at timestamptz NOT NULL DEFAULT now(), started_by text, host text,
      red integer NOT NULL DEFAULT 0, amber integer NOT NULL DEFAULT 0, green integer NOT NULL DEFAULT 0, skipped integer NOT NULL DEFAULT 0,
      checks jsonb NOT NULL DEFAULT '[]'::jsonb);`);
}

// ── the checks ───────────────────────────────────────────────────────────────
// Each returns one or more { id, title, result: green|amber|red|skipped, note, fix, sev }.
async function checkGates(host) {
  const open = []; let answered = 0;
  for (const [p, what] of GATED) {
    const r = await selfGet(p, host); if (r.status) answered++;
    if (r.status === 200) open.push(what);
  }
  if (!answered) return [{ id: 'gates', title: 'Records need a sign-in', result: 'skipped', note: 'Wren could not call itself to test this.' }];
  if (open.length) return [{ id: 'gates', title: 'Records need a sign-in', result: 'red', sev: 'CRITICAL',
    note: `Wren answered a request with no sign-in for: ${open.join(', ')}.`, fix: 'Tell Wren support today. Until it is fixed, keep Wren off the internet.' }];
  return [{ id: 'gates', title: 'Records need a sign-in', result: 'green', note: `${GATED.length} kinds of record were asked for with no sign-in. Every one was refused.` }];
}
async function checkLeaks(host) {
  const bad = [];
  for (const p of LEAK_PATHS) { const r = await selfGet(p, host); if (r.status === 200 && !r.html && r.size > 0) bad.push(p); }
  if (bad.length) return [{ id: 'files', title: 'Private files are not handed out', result: 'red', sev: 'HIGH',
    note: `Wren served ${plural(bad.length, 'file')} that should never be public: ${bad.join(', ')}.`, fix: 'Tell Wren support. These files can hold passwords.' }];
  return [{ id: 'files', title: 'Private files are not handed out', result: 'green', note: `${LEAK_PATHS.length} file names that attackers try were all refused.` }];
}
async function checkHeaders(host) {
  let r = await selfGet('/login.html', host); if (r.status !== 200) r = await selfGet('/', host);
  if (!r.status || !r.headers) return [{ id: 'headers', title: 'Browser protections are switched on', result: 'skipped', note: 'Wren could not call itself to test this.' }];
  const missing = NEED_HEADERS.filter((h) => !r.headers[h]);
  const framed = r.headers['x-frame-options'] || /frame-ancestors/.test(String(r.headers['content-security-policy'] || ''));
  if (!framed) missing.push('x-frame-options');
  if (missing.length) return [{ id: 'headers', title: 'Browser protections are switched on', result: 'amber', sev: 'LOW',
    note: `${plural(missing.length, 'protection')} missing on the sign-in page: ${missing.join(', ')}.`, fix: 'Nothing for you to do. Send this report to Wren support so the next update adds them.' }];
  return [{ id: 'headers', title: 'Browser protections are switched on', result: 'green', note: 'The sign-in page sends all four protective headers.' }];
}
function publicHosts(extra) {
  const out = new Set();
  for (const v of [extra, process.env.PUBLIC_BASE_URL, process.env.ADMIN_BASE_URL, process.env.PARENTS_BASE_URL, process.env.WREN_PUBLIC_URL]) {
    try { const u = new URL(String(v || '')); if (u.protocol === 'https:' && !/^(localhost|127\.|\[?::1)/.test(u.hostname)) out.add(u.host); } catch (_) { /* not a URL */ }
  }
  return [...out].slice(0, 4);
}
async function checkTls(db) {
  const hosts = publicHosts(await getSetting(db, 'public_base_url'));
  if (!hosts.length) return [{ id: 'tls', title: 'The connection is encrypted (HTTPS)', result: 'skipped',
    note: 'This Wren has no web address of its own set up, so there is nothing to test from outside. If staff reach it only inside the building, that is expected.' }];
  const out = [];
  for (const h of hosts) {
    const [name, port] = h.includes(':') ? [h.split(':')[0], Number(h.split(':')[1])] : [h, 443];
    const r = await tlsProbe(name, port);
    if (!r.ok) { out.push({ id: `tls:${h}`, title: `The connection to ${h} is encrypted`, result: 'skipped', note: `Wren could not reach ${h} from where it runs (${r.why}). The outside check needs the weekly host scan.` }); continue; }
    const old = await tlsProbe(name, port, { maxVersion: 'TLSv1.1', minVersion: 'TLSv1' });
    const days = r.valid_to ? daysUntil(r.valid_to) : null;
    if (days !== null && days < 0) out.push({ id: `tls:${h}`, title: `The connection to ${h} is encrypted`, result: 'red', sev: 'HIGH', note: 'The security certificate has run out. Browsers will warn everyone.', fix: 'Renew the certificate (on a Wren box: Settings, This Wren box, Network).' });
    else if (old.ok) out.push({ id: `tls:${h}`, title: `The connection to ${h} is encrypted`, result: 'amber', sev: 'MEDIUM', note: 'The server still accepts an old, weak kind of encryption (TLS 1.0 or 1.1).', fix: 'Switch off TLS 1.0 and 1.1 where HTTPS ends (the web server or Cloudflare).' });
    else if (days !== null && days < 21) out.push({ id: `tls:${h}`, title: `The connection to ${h} is encrypted`, result: 'amber', sev: 'MEDIUM', note: `The security certificate runs out in ${plural(days, 'day')}.`, fix: 'Check that it renews itself. If it does not, renew it by hand.' });
    else if (!r.authorized && r.self_signed === false) out.push({ id: `tls:${h}`, title: `The connection to ${h} is encrypted`, result: 'green', note: `Encrypted with ${r.protocol}, using this box's own certificate. Staff devices need the Wren certificate installed once so they do not see a warning.` });
    else out.push({ id: `tls:${h}`, title: `The connection to ${h} is encrypted`, result: 'green', note: `Encrypted with ${r.protocol}. The certificate is good for ${days === null ? 'some time' : plural(days, 'more day')}.` });
  }
  return out;
}
function checkSecrets() {
  const out = [];
  const jwt = String(process.env.JWT_SECRET || '');
  const weak = (s) => s.length < 24 || WEAK.some((w) => s.toLowerCase().includes(w));
  out.push(!jwt || weak(jwt)
    ? { id: 'secret:jwt', title: 'The sign-in key is strong', result: 'red', sev: 'HIGH', note: 'The key Wren uses to prove who is signed in is missing, short or a well-known default.', fix: 'Wren support needs to set a new long random key. Everyone signs in again afterwards.' }
    : { id: 'secret:jwt', title: 'The sign-in key is strong', result: 'green', note: 'Long and not a known default.' });
  const pg = String(process.env.PG_PASSWORD || '');
  if (pg) out.push(pg.length < 12 || WEAK.some((w) => pg.toLowerCase() === w)
    ? { id: 'secret:db', title: 'The database password is strong', result: 'amber', sev: 'MEDIUM', note: 'The database password is short.', fix: 'Wren support should change it at the next maintenance visit.' }
    : { id: 'secret:db', title: 'The database password is strong', result: 'green', note: 'Long enough.' });
  return out;
}
async function checkAccounts(db) {
  const out = []; const demo = process.env.DEMO_MODE === 'true';
  const { rows: m } = await db.query('SELECT count(*)::int AS n FROM staff WHERE is_active = true AND role = ANY($1)', [MANAGER_ROLES]);
  if (await hasColumn(db, 'staff', 'totp_verified')) {
    const { rows } = await db.query('SELECT count(*)::int AS n FROM staff WHERE is_active = true AND role = ANY($1) AND totp_verified IS NOT TRUE', [MANAGER_ROLES]);
    const off = process.env.WREN_TOTP_DISABLED === 'true';
    if (off) out.push({ id: 'accounts:2fa', title: 'Managers use two-step sign-in', result: demo ? 'skipped' : 'red', sev: 'HIGH', note: demo ? 'Two-step sign-in is switched off on purpose on a demo.' : 'Two-step sign-in is switched off for the whole of this Wren.', fix: 'Ask Wren support to switch it back on.' });
    else if (rows[0].n > 0) out.push({ id: 'accounts:2fa', title: 'Managers use two-step sign-in', result: 'amber', sev: 'MEDIUM', note: `${rows[0].n} of ${plural(m[0].n, 'manager account')} ${rows[0].n === 1 ? 'has' : 'have'} not set up an authenticator app yet.`, fix: 'Each manager is asked to set it up the next time they sign in. Chase anyone who has not signed in.' });
    else out.push({ id: 'accounts:2fa', title: 'Managers use two-step sign-in', result: 'green', note: `All ${plural(m[0].n, 'manager account')} use an authenticator app.` });
  }
  if (await hasColumn(db, 'staff', 'pin_hash')) {
    const bcrypt = require('bcryptjs');
    const { rows } = await db.query('SELECT pin_hash FROM staff WHERE is_active = true AND pin_hash IS NOT NULL LIMIT 120');
    let starter = 0;
    for (const r of rows) { try { if (await bcrypt.compare('1234', r.pin_hash)) starter++; } catch (_) { /* not a bcrypt hash */ } }
    if (starter && demo) out.push({ id: 'accounts:pin', title: 'Nobody is on the starter PIN', result: 'skipped', note: 'Demo logins are public on purpose.' });
    else if (starter) out.push({ id: 'accounts:pin', title: 'Nobody is on the starter PIN', result: 'red', sev: 'HIGH', note: `${plural(starter, 'active account')} can still be opened with the PIN 1234.`, fix: 'Ask those staff to change their PIN today (their profile, Change my PIN), or reset it for them in Staff.' });
    else out.push({ id: 'accounts:pin', title: 'Nobody is on the starter PIN', result: 'green', note: `${plural(rows.length, 'account')} checked.` });
  }
  const done = String(await getSetting(db, 'setup_complete')).toLowerCase() === 'true';
  out.push(done ? { id: 'setup', title: 'The setup wizard is closed', result: 'green', note: 'Set-up was finished, so the wizard no longer accepts changes without a sign-in.' }
    : { id: 'setup', title: 'The setup wizard is closed', result: 'red', sev: 'HIGH', note: 'Set-up was never finished. Until it is, the first-run wizard can add staff accounts with no sign-in.', fix: 'Open /setup and press Finish setup.' });
  return out;
}
async function checkVersions(db) {
  const out = []; const warn = 120;
  const eolNote = (label, eol) => {
    if (!eol) return { result: 'skipped', note: `${label}: Wren does not know this version's end date.` };
    const d = daysUntil(eol);
    if (d < 0) return { result: 'red', sev: 'HIGH', note: `${label} stopped getting security fixes on ${eol}.`, fix: 'Install the next Wren update, which moves to a supported version.' };
    if (d < warn) return { result: 'amber', sev: 'LOW', note: `${label} stops getting security fixes on ${eol}.`, fix: 'Plan the next Wren update before then.' };
    return { result: 'green', note: `${label} is supported until ${eol}.` };
  };
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  out.push(Object.assign({ id: 'version:node', title: 'The software Wren runs on is still supported' }, eolNote(`Node.js ${nodeMajor}`, NODE_EOL[nodeMajor])));
  try {
    const { rows } = await db.query("SELECT current_setting('server_version_num')::int AS v");
    const major = Math.floor(rows[0].v / 10000);
    out.push(Object.assign({ id: 'version:postgres', title: 'The database is still supported' }, eolNote(`PostgreSQL ${major}`, PG_EOL[major])));
  } catch (_) { /* no rights to ask: leave it out */ }
  return out;
}
async function checkBox() {
  const box = require('./box');
  if (!box.hasHelper()) return [
    { id: 'backup', title: 'Backups are running', result: 'skipped', note: 'On this machine backups are run outside Wren, so Wren cannot see them from here. Check them with whoever looks after the machine.' },
    { id: 'host', title: 'The machine itself was scanned', result: 'skipped', note: 'The deeper scan (open ports, known flaws in the installed software, the firewall, a scan from outside) runs on the machine, not inside Wren. On a Wren box it runs every week by itself. On other machines it is run by whoever looks after the machine (scripts/security-scan).' },
  ];
  const out = [];
  const b = box.status('backup');
  if (!b || !b.mode || b.mode === 'none') out.push({ id: 'backup', title: 'Backups are running', result: 'red', sev: 'HIGH', note: 'No backup is set up. If this box fails, the records are gone.', fix: 'Settings, This Wren box, Backups: plug in a USB disk or give the address of the school\'s storage.' });
  else if (!b.last_ok || daysUntil(b.last_ok) < -2) out.push({ id: 'backup', title: 'Backups are running', result: 'red', sev: 'HIGH', note: b.last_ok ? `The last good backup was on ${String(b.last_ok).slice(0, 10)}.` : 'A backup is set up but has never finished.', fix: 'Settings, This Wren box, Backups: press Back up now and read the message.' });
  else if (!b.last_restore_test_ok) out.push({ id: 'backup', title: 'Backups are running', result: 'amber', sev: 'MEDIUM', note: 'Backups run every night, but nobody has tested that one can be restored.', fix: 'Settings, This Wren box, Backups: press Test a restore. It takes a few minutes and changes nothing.' });
  else out.push({ id: 'backup', title: 'Backups are running', result: 'green', note: `Last good backup ${String(b.last_ok).slice(0, 10)}. Restore last tested ${String(b.last_restore_test_ok).slice(0, 10)}.` });
  const d = box.status('disk');
  if (d && d.mode) out.push(d.mode === 'luks2-tpm2' ? { id: 'disk', title: 'The disk is encrypted', result: 'green', note: 'Records on this box are encrypted. A stolen box or disk cannot be read.' }
    : { id: 'disk', title: 'The disk is encrypted', result: 'red', sev: 'HIGH', note: 'The records on this box are not encrypted, because the box had no security chip (TPM) switched on when Wren was installed.', fix: 'Switch on the TPM in the box\'s start-up settings (often called PTT or fTPM), then reinstall from the Wren stick and restore the backup.' });
  const s = box.status('security-scan');
  if (!s || !s.finished_at) out.push({ id: 'host', title: 'The machine itself was scanned', result: 'amber', sev: 'LOW', note: 'The weekly machine scan has not run yet.', fix: 'It was asked for just now and takes up to an hour. Look again later.' });
  else if (daysUntil(s.finished_at) < -10) out.push({ id: 'host', title: 'The machine itself was scanned', result: 'amber', sev: 'MEDIUM', note: `The last machine scan was on ${String(s.finished_at).slice(0, 10)}.`, fix: 'It was asked for just now. If this message is still here tomorrow, tell Wren support.' });
  else out.push({ id: 'host', title: 'The machine itself was scanned', result: 'green', note: `Last machine scan ${String(s.finished_at).slice(0, 10)}. Anything it found is listed below.` });
  return out;
}

// ── run + store ──────────────────────────────────────────────────────────────
let running = null, finished = 0, latest = null;
async function run(db, opts) {
  if (running) return running;
  if (latest && Date.now() - finished < 30000) return latest;   // pressed again at once: the same answer, not the work again
  running = (async () => {
    const o = opts || {};
    await ensureTables(db);
    // the name decides which portal answers; Wren only ever calls itself (127.0.0.1), whatever the name says
    if (o.host && !/^[a-z0-9.-]{1,200}(:\d{1,5})?$/i.test(o.host)) o.host = null;
    const host = o.host || await getSetting(db, 'security_check_host') || undefined;
    const checks = [];
    for (const fn of [() => checkGates(host), () => checkLeaks(host), () => checkHeaders(host), () => checkTls(db), () => checkSecrets(), () => checkAccounts(db), () => checkVersions(db), () => checkBox()]) {
      try { checks.push(...await fn()); } catch (e) { checks.push({ id: 'error:' + checks.length, title: 'A check could not run', result: 'skipped', note: String(e.message).slice(0, 160) }); }
    }
    const n = (r) => checks.filter((c) => c.result === r).length;
    const today = new Date().toISOString().slice(0, 10);
    // findings table: the same one the host scans write, so the existing card and report show both
    const bad = checks.filter((c) => c.result === 'red' || c.result === 'amber');
    for (const c of bad) {
      await db.query(`
        INSERT INTO security_scan_findings (key, kind, tool, target, severity, title, detail, fix, status, first_seen, last_seen, fixed_on, updated_at)
        VALUES ($1,'app','wren-check','this Wren',$2,$3,$4,$5,'new',$6,$6,NULL,now())
        ON CONFLICT (key) DO UPDATE SET severity=EXCLUDED.severity, title=EXCLUDED.title, detail=EXCLUDED.detail, fix=EXCLUDED.fix, last_seen=EXCLUDED.last_seen, fixed_on=NULL, updated_at=now(),
          status = CASE WHEN security_scan_findings.status = 'fixed' THEN 'new' WHEN security_scan_findings.first_seen = EXCLUDED.last_seen THEN 'new' ELSE 'open' END,
          first_seen = CASE WHEN security_scan_findings.status = 'fixed' THEN EXCLUDED.first_seen ELSE security_scan_findings.first_seen END`,
        ['app:' + c.id, c.sev || (c.result === 'red' ? 'HIGH' : 'MEDIUM'), c.title + ': needs attention', c.note || '', c.fix || '', today]);
    }
    await db.query(`UPDATE security_scan_findings SET status='fixed', fixed_on=$1, updated_at=now() WHERE kind='app' AND status <> 'fixed' AND NOT (key = ANY($2))`, [today, bad.map((c) => 'app:' + c.id)]);
    const { rows } = await db.query(`INSERT INTO wren_self_check_runs (started_by, host, red, amber, green, skipped, checks) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) RETURNING id, ran_at`,
      [o.by || 'schedule', host || null, n('red'), n('amber'), n('green'), n('skipped'), JSON.stringify(checks)]);
    await setSetting(db, 'security_check_last', rows[0].ran_at.toISOString());
    if (o.host) await setSetting(db, 'security_check_host', o.host);
    if (!o.by || o.by === 'schedule') await alertManagers(db, checks).catch(() => {});   // whoever pressed the button is looking at the answer: nobody else is told
    // ask the machine for its own scan too, where there is a helper to ask
    let host_scan = 'none';
    try { const box = require('./box'); if (box.hasHelper() && o.host_scan !== false) { box.request('security-scan', {}); host_scan = 'asked'; } } catch (_) { /* no helper */ }
    return { id: rows[0].id, ran_at: rows[0].ran_at, red: n('red'), amber: n('amber'), green: n('green'), skipped: n('skipped'), checks, host_scan };
  })();
  try { latest = await running; finished = Date.now(); return latest; } finally { running = null; }
}

// One bell notification per manager when the list of red items CHANGES (not every week for the same thing).
async function alertManagers(db, checks) {
  const red = checks.filter((c) => c.result === 'red').map((c) => c.id).sort();
  const sig = red.join(',');
  if ((await getSetting(db, 'security_check_alerted') || '') === sig) return;
  await setSetting(db, 'security_check_alerted', sig);
  if (!red.length) return;
  await db.query(`
    INSERT INTO notifications (recipient_type, recipient_id, category, title, body, link, priority)
    SELECT 'staff', id, 'security_check', $1, $2, '/security-check.html', 'high' FROM staff WHERE is_active = true AND role = ANY($3)`,
    [`Security check: ${plural(red.length, 'thing needs', 'things need')} fixing`, 'Open the report to see what to do. Each item says what is wrong and how to put it right.', MANAGER_ROLES]);
}

async function report(db) {
  await ensureTables(db);
  const last = (await db.query('SELECT id, ran_at, started_by, red, amber, green, skipped, checks FROM wren_self_check_runs ORDER BY id DESC LIMIT 1')).rows[0] || null;
  const { rows: findings } = await db.query(`
    SELECT key, kind, tool, target, severity, title, detail, fix, status, triage, first_seen::text AS first_seen, last_seen::text AS last_seen
      FROM security_scan_findings WHERE status <> 'fixed' AND kind <> 'app' AND coalesce(triage,'') NOT IN ('accepted','false_positive')
     ORDER BY array_position(array['CRITICAL','HIGH','MEDIUM','LOW','INFO'], severity), key`);
  const hostRun = (await db.query('SELECT scan_date::text AS scan_date, internal_ran, external_ran FROM security_scan_runs ORDER BY scan_date DESC LIMIT 1')).rows[0] || null;
  const rag = (s) => (s === 'CRITICAL' || s === 'HIGH' ? 'red' : s === 'MEDIUM' ? 'amber' : 'low');
  const host = findings.map((f) => ({ key: f.key, rag: rag(f.severity), where: f.kind === 'external' ? 'From outside' : 'On the machine', title: f.title, detail: f.detail, fix: f.fix, first_seen: f.first_seen }));
  const red = (last ? last.red : 0) + host.filter((h) => h.rag === 'red').length;
  const amber = (last ? last.amber : 0) + host.filter((h) => h.rag === 'amber').length;
  let helper = false; try { helper = require('./box').hasHelper(); } catch (_) { /* none */ }
  return { overall: !last ? 'none' : red ? 'red' : amber ? 'amber' : 'green', red, amber, last, host_run: hostRun, host_findings: host, host_helper: helper,
    schedule: await getSetting(db, 'security_check_schedule') || usual() };
}

// ── the schedule: off until a manager chooses one on the page; on a Wren box, weekly, because nobody else is looking ──
function usual() { try { return require('./box').isBox() ? 'weekly' : 'off'; } catch (_) { return 'off'; } }
const PERIOD_DAYS = { weekly: 7, monthly: 30 };
async function dueCheck(db) {
  const sched = await getSetting(db, 'security_check_schedule') || usual();
  if (!PERIOD_DAYS[sched]) return false;
  const last = await getSetting(db, 'security_check_last');
  return !last || (Date.now() - new Date(last).getTime()) > PERIOD_DAYS[sched] * 86400000;
}
let timer = null;
function startSchedule(getDb) {
  if (timer || process.env.WREN_SECURITY_CHECK_AUTO === '0') return;
  const tick = async () => { try { const db = getDb(); if (await dueCheck(db)) await run(db, { by: 'schedule' }); } catch (_) { /* tables or settings not there yet: try again next time */ } };
  timer = setInterval(tick, 6 * 3600 * 1000); timer.unref();
  setTimeout(tick, 5 * 60 * 1000).unref();   // five minutes after start, so a restart never slows sign-in
}

module.exports = { run, report, startSchedule, dueCheck, ensureTables, PERIOD_DAYS, _test: { publicHosts, checkSecrets } };
