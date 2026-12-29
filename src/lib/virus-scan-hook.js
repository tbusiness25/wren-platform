'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// b793 (22 Dec 2026): every upload is virus-scanned before the route keeps it.
//
// install() is called once at the top of each edition server, BEFORE any route is
// required. It wraps, for the whole process:
//   * multer .single/.array/.fields/.any  (every multipart upload, memory or disk)
//   * express.json  (files sent as base64 / data: URIs inside JSON)
//   * express.raw   (application/octet-stream bodies)
// so a new route is covered without anyone remembering. A route that builds a
// file itself (video joined from pieces) calls checkSavedFile().
//
// OFF SWITCH (default ON), either one:
//   * settings row  virus_scan_uploads = 'off'   (no restart, picked up in 30 s)
//   * env           VIRUS_SCAN=off               (needs the container recreating)
//
// Events go to security_alerts (ids and route patterns only, never a file name or
// a person's name). The ten-minute scripts/security-alerts.sh already reports
// that table by type and count.
// ─────────────────────────────────────────────────────────────────────────────
const fs = require('fs');
const path = require('path');
const scanner = require('./virus-scan');
const pending = require('./virus-scan-pending');   // 2373: the list of uploads kept without a scan, and the second look

// THE RULE when clamd cannot be asked: true = keep the upload (staff must still be
// able to add photos), raise one 'virus_scanner_down' alert per outage, and scan it later.
// false would refuse every upload while the scanner is down.
const LET_THROUGH_WHEN_SCANNER_DOWN = true;

const INFECTED_MESSAGE = 'This file didn\'t pass the virus check, so it wasn\'t saved.';
const DOWN_MESSAGE = 'Wren could not check this file for viruses just now, so it wasn\'t saved. Please try again shortly.';
const SETTING_KEY = 'virus_scan_uploads';
const SETTING_TTL_MS = 30000;
const MAX_INLINE_PAYLOADS = 50;

let db = null;                       // injectable for tests
const getDb = () => db || require('../db/pool').getPool();
let setting = { at: 0, off: false };
let outageReported = false;

async function enabled() {
  if (String(process.env.VIRUS_SCAN || '').toLowerCase() === 'off') return false;
  if (Date.now() - setting.at > SETTING_TTL_MS) {
    setting.at = Date.now();
    try {
      const { rows } = await getDb().query('SELECT value FROM settings WHERE key = $1', [SETTING_KEY]);
      setting.off = String((rows[0] && rows[0].value) || '').replace(/"/g, '').toLowerCase() === 'off';
    } catch (_) { /* no database answer: stay on */ setting.off = false; }
  }
  return !setting.off;
}

// '/api/children/12/photo' -> '/api/children/:x/photo'. Anything that is not a plain
// word is blanked, so no id, token or file name in a URL reaches the record.
function safePath(req) {
  const raw = String(req.originalUrl || req.url || '').split('?')[0];
  return raw.split('/').map((s) => (s === '' || /^[a-z_-]{1,30}$/i.test(s) ? s : ':x')).join('/').slice(0, 200);
}

function actorOf(req) {
  let u = req.user;
  if (!u) {   // body parsers run before the route's own sign-in check
    try {
      const h = req.headers.authorization || '';
      const t = h.startsWith('Bearer ') ? h.slice(7) : req.headers['x-wren-token'];
      if (t) u = require('jsonwebtoken').verify(t, process.env.JWT_SECRET);
    } catch (_) { u = null; }
  }
  if (!u) return { actor_type: 'anonymous', actor_id: null };
  const parent = u.role === 'parent' || u.aud === 'parents';
  const id = Number(parent ? (u.parent_id || u.contact_id || u.id || u.child_id) : u.id);
  return { actor_type: parent ? 'parent' : 'staff', actor_id: Number.isInteger(id) ? id : null };
}

async function record(type, req, details) {
  const actor = actorOf(req);
  const route = safePath(req);
  const sql = 'INSERT INTO security_alerts (alert_type, staff_id, path, details) VALUES ($1,$2,$3,$4)';
  const json = JSON.stringify({ ...details, ...actor });
  const staffId = actor.actor_type === 'staff' && actor.actor_id > 0 ? actor.actor_id : null;
  console.warn(`[virus-scan] ${type} ${route} ${json}`);
  try {
    await getDb().query(sql, [type, staffId, route, json])
      .catch((e) => { if (e.code !== '23503') throw e; return getDb().query(sql, [type, null, route, json]); });
  } catch (e) { console.error('[virus-scan] could not record the event:', e.message); }
}

/**
 * Scan a list of { buffer } / { path } items. Returns null to carry on, or
 * { status, error } to refuse the request.
 */
async function judge(req, items) {
  if (!items.length || !(await enabled())) return null;
  const results = await Promise.all(items.map((f) => (f.buffer ? scanner.scanBuffer(f.buffer) : scanner.scanFile(f.path))));

  const bad = results.find((r) => r.status === 'infected');
  if (bad) {
    await record('upload_infected', req, { signature: bad.name, files: items.length });
    return { status: 422, error: INFECTED_MESSAGE };
  }
  // 'busy' and 'slow' are about one large file, not the scanner being away: kept and looked at again like the rest, no alarm.
  const down = results.find((r) => r.status === 'unavailable' && r.reason !== 'busy' && r.reason !== 'slow');
  if (down) {
    if (!outageReported) {
      outageReported = true;
      await record('virus_scanner_down', req, { reason: down.reason });
    }
  } else if (results.some((r) => r.status === 'clean')) {
    outageReported = false;
  }
  if (!LET_THROUGH_WHEN_SCANNER_DOWN && results.some((r) => r.status === 'unavailable')) return { status: 503, error: DOWN_MESSAGE };
  if (results.some((r) => r.status === 'skipped')) console.warn(`[virus-scan] not scanned, too large: ${safePath(req)}`);
  // 2373: whatever is being kept without a scan is written down, and scanned later if it can be.
  for (let i = 0; i < items.length; i++) {
    if (results[i].status === 'unavailable' || results[i].status === 'skipped') {
      await pending.remember(getDb(), { item: items[i], result: results[i], route: safePath(req), actor: actorOf(req) });
    }
  }
  return null;
}

function refuse(res, verdict) {
  res.status(verdict.status).json({ error: verdict.error, code: verdict.status === 422 ? 'virus_check_failed' : 'virus_check_unavailable' });
}

function remove(files) {
  for (const f of files) {
    if (f.path) { try { fs.unlinkSync(f.path); } catch (_) { /* already gone */ } }
    if (f.buffer) f.buffer = Buffer.alloc(0);
  }
}

function filesOf(req) {
  if (req.file) return [req.file];
  if (Array.isArray(req.files)) return req.files;
  return req.files ? Object.values(req.files).flat() : [];
}

// A failure inside the check itself must not quietly keep the file.
function guard(req, res, next, items) {
  judge(req, items).then((verdict) => {
    if (!verdict) return next();
    remove(items);
    refuse(res, verdict);
  }).catch((e) => { remove(items); next(e); });
}

/** base64 files inside a parsed JSON body: data: URIs, *_b64 / *base64 keys, and {data, mimeType}. */
function inlinePayloads(body) {
  const out = [];
  let budget = 20000;
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 6) return;
    for (const [key, v] of Object.entries(node)) {
      if (--budget < 0 || out.length >= MAX_INLINE_PAYLOADS) return;
      if (typeof v === 'string') {
        if (v.length < 24) continue;
        let b64 = null;
        const at = v.startsWith('data:') ? v.slice(0, 200).indexOf(';base64,') : -1;
        if (at > 0) b64 = v.slice(at + 8);
        else if (/(_b64|base64)$/i.test(key) || (key === 'data' && typeof node.mimeType === 'string')) b64 = v;
        if (b64) out.push({ buffer: Buffer.from(b64, 'base64') });
      } else walk(v, depth + 1);
    }
  };
  walk(body, 0);
  return out;
}

function bodyItems(req) {
  if (req._virusChecked || req.body == null) return [];
  if (Buffer.isBuffer(req.body)) {
    // Payment webhooks also use express.raw, with a JSON content type: not files.
    if (!/^application\/octet-stream/i.test(req.headers['content-type'] || '') || !req.body.length) return [];
    req._virusChecked = true;
    return [{ buffer: req.body }];
  }
  if (typeof req.body !== 'object') return [];
  req._virusChecked = true;
  return inlinePayloads(req.body);
}

/** For a file a route has assembled itself. Returns true if it answered (and deleted the file). */
async function checkSavedFile(req, res, file) {
  const verdict = await judge(req, [{ path: file }]);
  if (!verdict) return false;
  remove([{ path: file }]);
  refuse(res, verdict);
  return true;
}

// Some disk routes save under a fixed name (staff photo <id>.jpg, a phonics sound), so the new file lands on top of
// the old one before anything can check it. Keep the old one until the request is answered: if the new file was
// refused (virus, wrong type, upload error) and is gone, put the old one back; otherwise drop the copy.
function keepOldFile(req, target) {
  const res = req.res;
  if (!res) return;
  const kept = `${target}.before-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    if (!fs.lstatSync(target).isFile()) return;
    fs.copyFileSync(target, kept);
  } catch (_) { return; /* nothing there to keep */ }
  res.once('close', () => {
    try {
      if (res.statusCode >= 400 && !fs.existsSync(target)) fs.renameSync(kept, target);
      else fs.unlinkSync(kept);
    } catch (e) { console.error('[virus-scan] could not tidy a kept file:', e.code || e.message); }
  });
}

function wrapDiskStorage(multer) {
  const original = multer.diskStorage;
  multer.diskStorage = function (options) {
    const storage = original(options);
    const { getFilename, getDestination } = storage;
    if (typeof getFilename !== 'function' || typeof getDestination !== 'function') return storage;
    const folder = new WeakMap();
    storage.getDestination = (req, file, cb) => getDestination(req, file, (e, dir) => { if (!e && dir) folder.set(file, dir); cb(e, dir); });
    storage.getFilename = (req, file, cb) => getFilename(req, file, (e, name) => {
      if (!e && name && folder.has(file)) keepOldFile(req, path.join(folder.get(file), name));
      cb(e, name);
    });
    return storage;
  };
}

let installed = false;
function install() {
  if (installed) return;
  installed = true;
  pending.start(getDb, enabled);

  wrapDiskStorage(require('multer'));
  const proto = Object.getPrototypeOf(require('multer')());
  for (const method of ['single', 'array', 'fields', 'any']) {
    const original = proto[method];
    proto[method] = function (...args) {
      const parse = original.apply(this, args);
      return function virusScannedUpload(req, res, next) {
        parse(req, res, (err) => (err ? next(err) : guard(req, res, next, filesOf(req))));
      };
    };
  }

  const express = require('express');
  for (const method of ['json', 'raw']) {
    const original = express[method];
    express[method] = function (options) {
      const parse = original(options);
      return function virusScannedBody(req, res, next) {
        parse(req, res, (err) => {
          if (err) return next(err);
          const items = bodyItems(req);
          if (!items.length) return next();
          guard(req, res, next, items);
        });
      };
    };
  }
}

/** Tests only. */
function _setDb(fake) { db = fake; setting = { at: 0, off: false }; outageReported = false; scanner._reset(); }

module.exports = { install, checkSavedFile, inlinePayloads, safePath, INFECTED_MESSAGE, LET_THROUGH_WHEN_SCANNER_DOWN, _setDb };
