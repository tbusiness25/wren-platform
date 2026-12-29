'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// b793 (22 Dec 2026): client for clamd's INSTREAM command over its unix socket.
// No npm dependency. Nothing here throws: every scan answers one of
//   { status: 'clean' }
//   { status: 'infected', name }            name = the signature clamd matched
//   { status: 'unavailable', reason }       clamd down, timed out or replied oddly
//   { status: 'skipped', reason: 'too_large' }   over the limit here, or over what clamd is set to look at
//
// 26 Dec 2026 (task 2373): files up to 100 MB. They always went over in 64 KB pieces, so size costs no memory here; what
// stopped them was the 25 MB limit, here and in clamd. A file over 25 MB (BIG) now goes one at a time and has longer, but
// never so long that nginx (60 s) gives up on the person. And clamd answers "OK" to a file larger than its MaxFileSize
// WITHOUT LOOKING at it, so before the first big file it is asked to find the harmless EICAR text at the front of a stream
// of the full size. Until it can, a big file is 'too_large' exactly as before, never 'clean'.
// What to DO with those answers lives in virus-scan-hook.js.
// ─────────────────────────────────────────────────────────────────────────────
const net = require('net');
const fs = require('fs');

const DEFAULT_SOCKET = '/var/run/clamav/clamd.ctl';
// Files up to here are scanned if the HOST's clamd is set for it (/etc/clamav/clamd.conf: StreamMaxLength and MaxFileSize
// at least 101M, MaxScanSize at least as much). With clamd at 25M nothing breaks: larger files stay 'too_large'.
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const BIG = 25 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20000;
const BIG_TIMEOUT_MS = 45000;            // waiting for a turn AND the scan, for somebody watching a progress bar
const PATIENT_TIMEOUT_MS = 180000;       // the second look, when nobody is waiting (virus-scan-pending.js)
const PROBE_GOOD_MS = 24 * 3600 * 1000, PROBE_BAD_MS = 3600 * 1000;
const MAX_CONCURRENT = 3;          // clamd has 12 threads; leave room for the host's own jobs
const RETRY_AFTER_DOWN_MS = 30000; // after a failure, don't make every upload wait out a timeout
const CHUNK = 64 * 1024;

const cfg = () => ({
  socketPath: process.env.CLAMD_SOCKET || DEFAULT_SOCKET,
  maxBytes: Number(process.env.CLAMD_MAX_BYTES) || DEFAULT_MAX_BYTES,
  timeoutMs: Number(process.env.CLAMD_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
  bigTimeoutMs: Number(process.env.CLAMD_BIG_TIMEOUT_MS) || BIG_TIMEOUT_MS,
  big: Number(process.env.CLAMD_BIG_BYTES) || BIG,
});

let running = 0;
const waiting = [];
let downSince = 0;

async function withSlot(fn) {
  if (running >= MAX_CONCURRENT) await new Promise((r) => waiting.push(r));
  else running++;
  try { return await fn(); } finally {
    const next = waiting.shift();
    if (next) next(); else running--;   // hand the slot straight over
  }
}

function parseReply(reply) {
  const text = reply.replace(/\0+$/, '').trim();
  const found = /^stream:\s*(.+?)\s+FOUND$/.exec(text);
  // clamd with AlertExceedsMax on: "I did not look at all of it", not a virus
  if (found && /^Heuristics\.Limits\.Exceeded/i.test(found[1])) return { status: 'skipped', reason: 'too_large' };
  if (found) return { status: 'infected', name: found[1] };
  if (text === 'stream: OK') return { status: 'clean' };
  if (/size limit exceeded/i.test(text)) return { status: 'skipped', reason: 'too_large' };
  return { status: 'unavailable', reason: text ? 'bad_reply' : 'no_reply' };
}

function instream(chunks, timeoutMs = cfg().timeoutMs) {
  const { socketPath } = cfg();
  return new Promise((resolve) => {
    let reply = '';
    let done = false;
    const sock = net.createConnection(socketPath);
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ status: 'unavailable', reason: 'timeout' }), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('data', (d) => { reply += d; if (reply.includes('\0')) finish(parseReply(reply)); });
    sock.on('error', (e) => finish(reply ? parseReply(reply) : { status: 'unavailable', reason: e.code || 'socket_error' }));
    sock.on('close', () => finish(parseReply(reply)));

    const send = (buf) => new Promise((res) => {
      if (done || sock.destroyed) return res();
      if (sock.write(buf)) return res();
      const go = () => { sock.off('drain', go); sock.off('close', go); res(); };
      sock.on('drain', go); sock.on('close', go);
    });
    sock.on('connect', async () => {
      try {
        await send(Buffer.from('zINSTREAM\0'));
        for await (const chunk of chunks) {
          if (done) return;
          if (!chunk.length) continue;
          const len = Buffer.alloc(4);
          len.writeUInt32BE(chunk.length);
          await send(len);
          await send(chunk);
        }
        await send(Buffer.alloc(4));   // zero length = end of stream
      } catch (e) {
        finish({ status: 'unavailable', reason: e.code || 'read_error' });
      }
    });
  });
}

const recentlyDown = () => downSince && Date.now() - downSince < RETRY_AFTER_DOWN_MS;

// ── big files ────────────────────────────────────────────────────────────────
// One at a time: clamd writes each stream to its own temporary file and reads all of it.
let bigTurn = Promise.resolve();
let probe = { at: 0, ok: false };

/** Does clamd really look at files this size? Built at run time so the test text is never whole in a file. */
function* probeStream(size) {
  const eicar = Buffer.from(['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-', 'ANTIVIRUS-TEST-FILE!$H+H*'].join(''));
  const zeros = Buffer.alloc(CHUNK);
  yield eicar;
  for (let left = size - eicar.length; left > 0; left -= CHUNK) yield left >= CHUNK ? zeros : zeros.subarray(0, left);
}
async function looksAtBig(timeoutMs) {
  if (probe.at && Date.now() - probe.at < (probe.ok ? PROBE_GOOD_MS : PROBE_BAD_MS)) return { ok: probe.ok };
  const r = await instream(probeStream(cfg().maxBytes), timeoutMs);
  if (r.status === 'unavailable') return { ok: false, result: r };            // no answer is not an answer: ask again next time
  probe = { at: Date.now(), ok: r.status === 'infected' };
  if (!probe.ok) console.warn(`[virus-scan] clamd does not look at files over ${Math.round(cfg().big / 1048576)} MB (${r.status === 'clean' ? 'MaxFileSize' : 'StreamMaxLength'} in clamd.conf): they are kept and listed as too large to scan`);
  return { ok: probe.ok };
}

async function runBig(makeChunks, patient) {
  const until = Date.now() + (patient ? PATIENT_TIMEOUT_MS : cfg().bigTimeoutMs);
  const before = bigTurn; let done;
  bigTurn = new Promise((r) => { done = r; });
  try {
    let timer;
    const myTurn = await Promise.race([before.then(() => true), new Promise((r) => { timer = setTimeout(() => r(false), until - Date.now()); })]);
    clearTimeout(timer);
    if (!myTurn) { const mine = done; done = () => before.then(mine); return { status: 'unavailable', reason: 'busy' }; }
    if (recentlyDown()) return { status: 'unavailable', reason: 'recently_down' };
    const left = () => Math.max(1, until - Date.now());
    const able = await looksAtBig(left());
    const result = able.result || (able.ok ? await instream(makeChunks(), left()) : { status: 'skipped', reason: 'too_large' });
    // Slow on one large film does not mean the scanner is away: only a refused connection counts against everybody else.
    if (result.status === 'unavailable' && result.reason === 'timeout') return { status: 'unavailable', reason: 'slow' };
    if (result.status === 'unavailable' && result.reason !== 'read_error') downSince = Date.now();
    if (result.status === 'clean' || result.status === 'infected') downSince = 0;
    return result;
  } finally { done(); }
}

async function run(size, makeChunks, { patient = false } = {}) {
  const c = cfg();
  if (size > c.maxBytes) return { status: 'skipped', reason: 'too_large' };
  if (size > c.big) return runBig(makeChunks, patient);
  return withSlot(async () => {
    if (recentlyDown()) return { status: 'unavailable', reason: 'recently_down' };
    const result = await instream(makeChunks());
    downSince = result.status === 'unavailable' && result.reason !== 'read_error' ? Date.now() : 0;
    return result;
  });
}

function scanBuffer(buf, opts) {
  return run(buf.length, function* () {
    for (let i = 0; i < buf.length; i += CHUNK) yield buf.subarray(i, i + CHUNK);
  }, opts);
}

async function scanFile(file, opts) {
  let size;
  try { size = (await fs.promises.stat(file)).size; } catch (e) { return { status: 'unavailable', reason: e.code || 'stat_error' }; }
  return run(size, () => fs.createReadStream(file, { highWaterMark: CHUNK }), opts);
}

/** Tests only. */
function _reset() { downSince = 0; probe = { at: 0, ok: false }; }

module.exports = { scanBuffer, scanFile, parseReply, MAX_CONCURRENT, _reset };
