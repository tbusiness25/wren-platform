'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// Task 2373 (25 Dec 2026): uploads the virus scanner could not look at.
//
// b793 keeps an upload when the scanner is away, but nothing remembered WHICH uploads those were. Now each one gets a
// row in upload_scans and a private copy of the exact bytes, and is looked at again every five minutes until there is
// an answer:
//   waiting    not scanned yet, will be tried again
//   clean      scanned later, nothing found
//   infected   scanned later, something found: marked here and managers told in Wren. The saved file is NOT deleted.
//   too_large  bigger than the scanner takes (100 MB, or 25 MB while clamd is still set to that), or it never finished: kept, never scanned
//   no_copy    no copy could be kept for a second look: kept as saved, never scanned
// The private copies live in <data folder>/uploads-not-scanned (folder 0700, files 0600), which nothing serves, and go
// as soon as there is an answer. The row holds ids, sizes, the route pattern and, only when something was found, where
// the saved file is (`saved_paths`: may contain a file name, so it is never put in a notice, a card or a log).
//
// OFF SWITCH: the scanner's own (settings virus_scan_uploads = 'off'). Without the table nothing here does anything.
// ─────────────────────────────────────────────────────────────────────────────
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const scanner = require('./virus-scan');

const RETRY_EVERY_MS = 5 * 60 * 1000;
const BATCH = 25;
const MAX_HELD_BYTES = 1024 * 1024 * 1024;   // 1 GB of copies: the server's disk is small
const LEFTOVER_MS = 60 * 60 * 1000;
const LOCK_KEY = 2373;
const SLOW_TRIES = 3;   // a large file the scanner never finishes is not tried for ever

const APP = path.join(__dirname, '../..');
const DATA = () => process.env.DATA_DIR || path.join(APP, 'data');
const holdDir = () => path.join(DATA(), 'uploads-not-scanned');
const searchRoots = () => [...new Set([DATA(), path.join(APP, 'uploads')])];
const heldFile = (id) => path.join(holdDir(), `${Number(id)}.bin`);
const unlink = (p) => fs.promises.unlink(p).catch(() => {});

/** No scanner on this machine at all (a demo, the standby): nothing would ever come back to these. */
function scannerExpected() {
  return fs.existsSync(path.dirname(process.env.CLAMD_SOCKET || '/var/run/clamav/clamd.ctl'));
}

function shaFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}
/** Is this file still exactly those bytes? Size first, so almost nothing is read. */
async function sameFile(p, size, hash) {
  try { return (await fs.promises.stat(p)).size === Number(size) && (await shaFile(p)) === hash; } catch (_) { return false; }
}

async function heldFiles() {
  const out = [];
  let names = [];
  try { names = await fs.promises.readdir(holdDir()); } catch (_) { return out; }
  for (const name of names) {
    const file = path.join(holdDir(), name);
    try { const s = await fs.promises.stat(file); if (s.isFile()) out.push({ name, file, size: s.size, age: Date.now() - s.mtimeMs }); } catch (_) { /* went meanwhile */ }
  }
  return out;
}

// A JSON body is read before anybody has signed in, so while the scanner is away a stranger could fill the disk or the
// table from outside. They get a quarter of the room and 200 rows an hour; staff and families are never held up by it.
const STRANGERS_AN_HOUR = 200;
let strangers = { since: 0, n: 0 };
function strangerMay() {
  if (Date.now() - strangers.since > 3600e3) strangers = { since: Date.now(), n: 0 };
  return ++strangers.n <= STRANGERS_AN_HOUR;
}

/**
 * Write down one upload that was kept without a scan. item = { buffer } or { path }.
 * Called BEFORE the route runs, because a route may move, shrink or delete the file.
 * Never throws: failing to write it down must not lose the upload.
 */
async function remember(db, { item, result, route, actor }) {
  let id = null;
  try {
    const stranger = actor.actor_type === 'anonymous';
    if (stranger && !strangerMay()) { console.warn('[virus-scan] not written down: over the hourly limit for people who are not signed in'); return null; }
    const size = item.buffer ? item.buffer.length : (await fs.promises.stat(item.path)).size;
    let status = 'waiting', reason = result.reason || null;
    if (result.status === 'skipped') status = 'too_large';
    else if (!scannerExpected()) status = 'no_copy';
    else if ((await heldFiles()).reduce((n, f) => n + f.size, 0) + size > (stranger ? MAX_HELD_BYTES / 4 : MAX_HELD_BYTES)) { status = 'no_copy'; reason = 'no_room'; }
    const hash = status !== 'waiting' ? null
      : item.buffer ? crypto.createHash('sha256').update(item.buffer).digest('hex') : await shaFile(item.path);
    const { rows } = await db.query(
      `INSERT INTO upload_scans (status, reason, route, actor_type, actor_id, size_bytes, sha256)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [status, reason, route, actor.actor_type, actor.actor_id, size, hash]);
    id = rows[0].id;
    if (status !== 'waiting') return id;
    // Under another name until it is whole, so half a file is never scanned and called clean.
    const part = `${heldFile(id)}.part`;
    try {
      await fs.promises.mkdir(holdDir(), { recursive: true, mode: 0o700 });
      await fs.promises.chmod(holdDir(), 0o700);
      if (item.buffer) await fs.promises.writeFile(part, item.buffer, { mode: 0o600 });
      else { await fs.promises.copyFile(item.path, part); await fs.promises.chmod(part, 0o600); }
      await fs.promises.rename(part, heldFile(id));
    } catch (e) {
      await unlink(part);
      await db.query(`UPDATE upload_scans SET status = 'no_copy', reason = $2, done_at = now() WHERE id = $1`, [id, e.code || 'copy_failed']);
      throw e;
    }
  } catch (e) {
    console.error('[virus-scan] could not keep an unscanned upload for later:', e.code || e.message);
  }
  return id;
}

/** Every stored file with exactly these bytes. */
async function savedCopies(size, hash) {
  const hits = [];
  const walk = async (dir) => {
    let entries = [];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (p === holdDir()) continue;
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && await sameFile(p, size, hash)) hits.push(p);
    }
  };
  for (const root of searchRoots()) await walk(root);
  return [...new Set(hits)];
}

const when = (d) => new Date(d).toLocaleString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).replace(', ', ' at ');
/** The one sentence about where it is. Used by the notice and by the "What needs me" card. */
const whereItIs = (n) => n > 0
  ? `${n} saved ${n === 1 ? 'copy is' : 'copies are'} still in Wren. Nothing was deleted: do not open it, and have it removed.`
  : 'No identical copy was found in Wren\'s folders. It may have been refused, changed when it was saved, or kept in the database.';

async function found(db, row, name) {
  const saved = await savedCopies(row.size_bytes, row.sha256);
  await db.query(
    `UPDATE upload_scans SET status = 'infected', reason = NULL, signature = $2, files_found = $3, files_left = $3, saved_paths = $4,
            tries = tries + 1, last_try_at = now(), done_at = now() WHERE id = $1`, [row.id, name, saved.length, saved]);
  // The security list first (counted in the ten-minute alert), then the bell for managers. In Wren only: no email, no push.
  const staffId = row.actor_type === 'staff' && row.actor_id > 0 ? row.actor_id : null;
  const details = JSON.stringify({ signature: name, upload_scan_id: row.id, found_later: true, files_found: saved.length, actor_type: row.actor_type, actor_id: row.actor_id });
  const sql = 'INSERT INTO security_alerts (alert_type, staff_id, path, details) VALUES ($1,$2,$3,$4)';
  await db.query(sql, ['upload_infected', staffId, row.route, details])
    .catch((e) => { if (e.code !== '23503') throw e; return db.query(sql, ['upload_infected', null, row.route, details]); })
    .catch((e) => console.error('[virus-scan] could not record the event:', e.code || e.message));
  await db.query(
    `INSERT INTO notifications (recipient_type, recipient_id, category, title, body, link, related_table, related_id, priority)
     VALUES ('all-managers', NULL, 'security_check', $1, $2, '/security.html', 'upload_scans', $3, 'high')`,
    ['A file did not pass the virus check', `Upload ${row.id}, sent on ${when(row.created_at)} while the virus scanner was away, has now been checked and something was found. ${whereItIs(saved.length)}`, row.id])
    .catch((e) => console.error('[virus-scan] could not tell managers:', e.code || e.message));
}

/** Try the waiting ones again. Returns what happened, as counts. */
async function retry(db, { limit = BATCH } = {}) {
  const out = { tried: 0, clean: 0, infected: 0, too_large: 0, waiting: 0, no_copy: 0 };
  const { rows } = await db.query(
    `SELECT id, created_at, route, actor_type, actor_id, size_bytes, sha256, tries FROM upload_scans
      WHERE status = 'waiting' ORDER BY last_try_at NULLS FIRST, id LIMIT $1`, [limit]);
  for (const row of rows) {
    const file = heldFile(row.id);
    if (!fs.existsSync(file)) {
      // It may still be being written, so give it a day before saying it is gone.
      const gone = await db.query(
        `UPDATE upload_scans SET status = 'no_copy', reason = 'copy_missing', done_at = now(), last_try_at = now()
          WHERE id = $1 AND created_at < now() - interval '1 day'`, [row.id]);
      if (gone.rowCount) out.no_copy++; else await db.query('UPDATE upload_scans SET last_try_at = now() WHERE id = $1', [row.id]);
      continue;
    }
    out.tried++;
    const r = await scanner.scanFile(file, { patient: true });
    if (r.status === 'unavailable' && r.reason === 'slow' && row.tries + 1 >= SLOW_TRIES) {
      await db.query(`UPDATE upload_scans SET status = 'too_large', reason = 'never_finished', tries = tries + 1, last_try_at = now(), done_at = now() WHERE id = $1`, [row.id]);
      out.too_large++; await unlink(file);
      continue;
    }
    if (r.status === 'unavailable') {
      await db.query('UPDATE upload_scans SET tries = tries + 1, last_try_at = now(), reason = $2 WHERE id = $1', [row.id, r.reason || null]);
      out.waiting++;
      if (!['read_error', 'slow', 'busy'].includes(r.reason)) break;   // still away: the rest can wait too
      continue;
    }
    if (r.status === 'infected') { await found(db, row, r.name); out.infected++; } else {
      const status = r.status === 'clean' ? 'clean' : 'too_large';
      await db.query('UPDATE upload_scans SET status = $2, reason = NULL, tries = tries + 1, last_try_at = now(), done_at = now() WHERE id = $1', [row.id, status]);
      out[status]++;
    }
    await unlink(file);
  }
  await recheckFound(db);
  await tidy(db);
  return out;
}

/** Something found earlier: is the saved file still there? The card goes by itself once somebody has removed it. */
async function recheckFound(db) {
  const { rows } = await db.query(`SELECT id, size_bytes, sha256, files_left, saved_paths FROM upload_scans WHERE status = 'infected' AND files_left > 0`);
  for (const r of rows) {
    let left = 0;
    for (const p of r.saved_paths || []) if (await sameFile(p, r.size_bytes, r.sha256)) left++;
    if (left !== r.files_left) await db.query('UPDATE upload_scans SET files_left = $2 WHERE id = $1', [r.id, left]);
  }
}

/** A restart half way can leave a private copy behind: half-written ones, and ones whose answer is already in. */
async function tidy(db) {
  for (const f of await heldFiles()) {
    if (f.age < LEFTOVER_MS) continue;
    if (f.name.endsWith('.part')) { await unlink(f.file); continue; }
    const id = Number((/^(\d+)\.bin$/.exec(f.name) || [])[1]);
    if (!id) continue;
    const { rows: [r] } = await db.query(`SELECT 1 FROM upload_scans WHERE id = $1 AND status <> 'waiting' AND size_bytes = $2`, [id, f.size]);
    if (r) await unlink(f.file);
  }
}

/** Counts only. Null when they cannot be read (no table yet), which is not the same as none. */
async function summary(db) {
  try {
    const { rows } = await db.query(
      `SELECT count(*) FILTER (WHERE status = 'waiting')::int waiting,
              count(*) FILTER (WHERE status = 'waiting' AND created_at < now() - interval '1 day')::int waiting_over_a_day,
              count(*) FILTER (WHERE status = 'clean')::int clean_later,
              count(*) FILTER (WHERE status = 'too_large')::int too_large,
              count(*) FILTER (WHERE status = 'no_copy')::int no_copy,
              count(*) FILTER (WHERE status = 'infected')::int infected,
              count(*) FILTER (WHERE status = 'infected' AND files_left > 0)::int infected_still_saved
         FROM upload_scans`);
    return rows[0];
  } catch (_) { return null; }
}

/** Can a private copy be kept here at all? Makes the folder if it can. Says yes or no, never what is in it. */
async function canHold() {
  try {
    await fs.promises.mkdir(holdDir(), { recursive: true, mode: 0o700 });
    await fs.promises.access(holdDir(), fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch (_) { return false; }
}

let timer = null;
let busy = false;
/** One look every five minutes. Costs two small queries while nothing is waiting. */
function start(getDb, enabled = async () => true) {
  if (timer) return;
  // Said at start-up, not on the day the scanner is away: without the folder, those uploads could never be scanned.
  if (scannerExpected()) canHold().then((ok) => console.log(ok ? '[virus-scan] second look ready' : '[virus-scan] second look NOT ready: the folder for unscanned uploads cannot be written'));
  timer = setInterval(async () => {
    if (busy || !scannerExpected()) return;
    busy = true;
    let client = null;
    try {
      if (!(await enabled())) return;
      client = await getDb().connect();
      // One server at a time for each nursery's list.
      const { rows } = await client.query('SELECT pg_try_advisory_lock($1, hashtext(current_schema())) AS ok', [LOCK_KEY]);
      if (rows[0].ok) {
        try {
          const r = await retry(client);
          if (r.tried || r.no_copy) console.log(`[virus-scan] second look: ${JSON.stringify(r)}`);
        } finally { await client.query('SELECT pg_advisory_unlock($1, hashtext(current_schema()))', [LOCK_KEY]); }
      }
    } catch (e) {
      if (e.code !== '42P01') console.error('[virus-scan] second look failed:', e.code || e.message);
    } finally { if (client) client.release(); busy = false; }
  }, RETRY_EVERY_MS);
  timer.unref();
}

module.exports = { remember, retry, summary, canHold, start, when, whereItIs, holdDir, heldFile, MAX_HELD_BYTES };
