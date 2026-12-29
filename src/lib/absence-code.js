'use strict';
/* ═══════════════════════════════════════════════════════════════════════════════════════════════
   b774 (20 Dec 2026) — the personal absence-line code.

   Staff ring the ordinary nursery number and say "absence line". James asks for their name and their
   own code. Only a correct code gives him a CALL TOKEN, and only a call token lets him write an absence.

   The code:  4 to 6 digits (setting absence_line.code_length, default 4), set by the person in Nest or
              Seed after their normal PIN. bcrypt hash only; the digits are never stored, logged or shown.
              Refused: their Nest PIN, runs like 1234 / 4321, one repeated digit, their birth year.
   The token: signed, 15 minutes, bound to the call id AND the staff member. Nothing about the caller is
              ever read out; a wrong name and a wrong code get the same answer.
   Limits:    3 wrong on one call -> James stops; 5 wrong in a day -> locked until a manager resets it
              (the lead is told, by the route, with the first name only).
   This file only touches staff_phone_codes and staff_phone_code_attempts. It never writes ladn.staff.
   ═══════════════════════════════════════════════════════════════════════════════════════════════ */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const TOKEN_MIN = 15;
const DEFAULTS = { code_length: 4, max_wrong_per_call: 3, max_wrong_per_day: 5, james_phrase: 'absence line' };

/** Settings for the code, always inside safe bounds (a manager cannot make it shorter than 4 or longer than 6). */
function codeSettings(st) {
  const s = st || {};
  const clampInt = (v, lo, hi, d) => { const n = parseInt(v, 10); return Number.isInteger(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  return {
    code_length: clampInt(s.code_length, 4, 6, DEFAULTS.code_length),
    max_wrong_per_call: clampInt(s.max_wrong_per_call, 2, 5, DEFAULTS.max_wrong_per_call),
    max_wrong_per_day: clampInt(s.max_wrong_per_day, 3, 10, DEFAULTS.max_wrong_per_day),
    james_phrase: String(s.james_phrase || DEFAULTS.james_phrase).trim().slice(0, 40) || DEFAULTS.james_phrase,
  };
}

// ── the call token ───────────────────────────────────────────────────────────────────────────────
function key() { return crypto.createHash('sha256').update('b774:' + String(process.env.DOGRAH_WEBHOOK_SECRET || process.env.VAPI_WEBHOOK_SECRET || process.env.JWT_SECRET || 'dev')).digest(); }
const sig = body => crypto.createHmac('sha256', key()).update(body).digest('base64url').slice(0, 27);
function makeToken(staffId, callId, now) {
  const body = Buffer.from(JSON.stringify({ s: Number(staffId), c: String(callId), e: (now || Date.now()) + TOKEN_MIN * 60000 })).toString('base64url');
  return body + '.' + sig(body);
}
/** { s } when the token is genuine, unexpired AND was made for THIS call id; otherwise null. */
function readToken(token, callId, now) {
  const [body, got] = String(token || '').split('.');
  if (!body || !got || !callId) return null;
  const want = sig(body);
  if (want.length !== got.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got))) return null;
  try {
    const o = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!(o.e > (now || Date.now())) || String(o.c) !== String(callId) || !Number.isInteger(o.s)) return null;
    return { s: o.s, c: o.c };
  } catch (_) { return null; }
}

// ── the name ─────────────────────────────────────────────────────────────────────────────────────
const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '');
function lev(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
const near = (t, h) => t.length >= 2 && h.length >= 2 && lev(t, h) <= (Math.min(t.length, h.length) <= 4 ? 1 : 2);
const digits10 = v => String(v || '').replace(/\D/g, '').slice(-10);

/** The ONE active member of staff the spoken name matches, or null. First + last name when both are said
 *  (a preferred name counts as a first name); one word only if it is unique. The caller's number is a hint
 *  that breaks a tie and never proves anything. */
async function matchStaff(db, nameSaid, callerNumber) {
  const tokens = String(nameSaid || '').toLowerCase().split(/[^a-z'’-]+/i).map(norm).filter(t => t.length >= 2);
  if (!tokens.length) return null;
  const { rows } = await db.query(
    `SELECT id, first_name, preferred_name, last_name, phone FROM staff WHERE is_active = true AND COALESCE(terminated, false) = false`);
  const hits = rows.filter(s => {
    const firsts = [s.first_name, s.preferred_name].map(norm).filter(Boolean);
    const last = norm(s.last_name);
    const f = tokens.some(t => firsts.some(h => near(t, h)));
    const l = last && tokens.some(t => near(t, last));
    return tokens.length >= 2 ? (f && l) : (f || l);
  });
  if (hits.length === 1) return hits[0];
  if (hits.length > 1 && digits10(callerNumber)) {
    const byNo = hits.filter(s => digits10(s.phone) === digits10(callerNumber));
    if (byNo.length === 1) return byNo[0];
  }
  return null;
}

// ── choosing and checking a code ─────────────────────────────────────────────────────────────────
function codeProblem(code, len, ctx) {
  const c = String(code == null ? '' : code).trim();
  if (!/^\d+$/.test(c)) return 'Use digits only.';
  if (c.length !== len) return `Use exactly ${len} digits.`;
  if (/^(\d)\1+$/.test(c)) return 'Do not use one digit repeated (such as 0000 or 1111).';
  const d = c.split('').map(Number);
  const step = d[1] - d[0];
  if (Math.abs(step) === 1 && d.every((x, i) => i === 0 || x - d[i - 1] === step)) return 'Do not use a run of numbers (such as 1234 or 4321).';
  if (['2580', '1212', '1010', '2000', '2001', '1122', '6969', '4321', '1004'].includes(c)) return 'That one is too easy to guess. Pick another.';
  const dob = ctx && ctx.date_of_birth ? String(ctx.date_of_birth).slice(0, 10) : '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(dob)) {
    const [y, m, dd] = dob.split('-');
    const bad = [y, dd + m, m + dd, dd + m + y.slice(2), m + dd + y.slice(2), y.slice(2) + m + dd];
    if (bad.some(b => c === b) || c.includes(y)) return 'Do not use your birth year or birthday.';
  }
  return null;
}

/** Why this code may not be set, or null if it can. `ctx.pin_ok` is a bcrypt.compare of the code against their Nest PIN hash. */
async function checkNewCode(db, staffId, code, st) {
  const cfg = codeSettings(st);
  const { rows } = await db.query(`SELECT pin_hash, date_of_birth::text AS date_of_birth FROM staff WHERE id = $1`, [staffId]);
  if (!rows[0]) return 'Not found.';
  const p = codeProblem(code, cfg.code_length, rows[0]);
  if (p) return p;
  try { if (rows[0].pin_hash && await bcrypt.compare(String(code).trim(), rows[0].pin_hash)) return 'Use something different from your Nest PIN.'; } catch (_) { /* a hash that cannot be compared is not a match */ }
  return null;
}

async function setCode(db, staffId, code, st) {
  const bad = await checkNewCode(db, staffId, code, st);
  if (bad) return { ok: false, error: bad };
  const hash = await bcrypt.hash(String(code).trim(), 10);
  await db.query(
    `INSERT INTO staff_phone_codes (staff_id, code_hash, set_at, failed_today, failed_day, locked, locked_at)
     VALUES ($1, $2, now(), 0, NULL, false, NULL)
     ON CONFLICT (staff_id) DO UPDATE SET code_hash = EXCLUDED.code_hash, set_at = now(), failed_today = 0, failed_day = NULL, locked = false, locked_at = NULL`,
    [staffId, hash]);
  return { ok: true };
}

/** A manager clears a code: the person must set a new one. The only manager action; the digits are never seen. */
async function resetCode(db, staffId, byId) {
  const { rowCount } = await db.query(
    `INSERT INTO staff_phone_codes (staff_id, code_hash, set_at, failed_today, locked, reset_by, reset_at)
     VALUES ($1, NULL, NULL, 0, false, $2, now())
     ON CONFLICT (staff_id) DO UPDATE SET code_hash = NULL, set_at = NULL, failed_today = 0, failed_day = NULL, locked = false, locked_at = NULL, reset_by = $2, reset_at = now()`,
    [staffId, byId]);
  return { ok: rowCount > 0 };
}

async function statusFor(db, staffId) {
  const { rows } = await db.query(`SELECT code_hash IS NOT NULL AS is_set, set_at, locked FROM staff_phone_codes WHERE staff_id = $1`, [staffId]);
  const r = rows[0] || {};
  return { is_set: !!r.is_set, set_at: r.set_at || null, locked: !!r.locked };
}

async function listStatus(db) {
  const { rows } = await db.query(
    `SELECT s.id, COALESCE(NULLIF(s.preferred_name,''), s.first_name) AS first_name, s.last_name,
            (c.code_hash IS NOT NULL) AS is_set, c.set_at, COALESCE(c.locked, false) AS locked, c.failed_today
       FROM staff s LEFT JOIN staff_phone_codes c ON c.staff_id = s.id
      WHERE s.is_active = true AND COALESCE(s.terminated, false) = false ORDER BY s.first_name, s.last_name`);
  return rows;
}

/**
 * The check James's verify_caller tool makes.
 * @returns {{status:string, staff?:object, token?:string, locked_now?:boolean, wrong_on_call?:number}}
 *   status: ok | wrong (also for an unknown name: same words) | stopped | locked | no_code | bad_call
 */
async function verifyCaller(db, a, st, now) {
  const cfg = codeSettings(st);
  const callId = String(a.call_id || '').trim().slice(0, 80);
  if (!callId) return { status: 'bad_call' };
  const day = (now || new Date()).toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  const wrongOnCall = async () => Number((await db.query(`SELECT count(*)::int AS n FROM staff_phone_code_attempts WHERE call_id = $1 AND ok = false`, [callId])).rows[0].n);
  if (await wrongOnCall() >= cfg.max_wrong_per_call) return { status: 'stopped', wrong_on_call: cfg.max_wrong_per_call };

  const staff = await matchStaff(db, a.name_said, a.caller_number);
  const miss = async staffId => {
    await db.query(`INSERT INTO staff_phone_code_attempts (call_id, staff_id, ok) VALUES ($1, $2, false)`, [callId, staffId]);
    const n = await wrongOnCall();
    return { status: n >= cfg.max_wrong_per_call ? 'stopped' : 'wrong', wrong_on_call: n };
  };
  if (!staff) return miss(null);

  const { rows } = await db.query(`SELECT code_hash, locked, failed_today, failed_day::text AS failed_day FROM staff_phone_codes WHERE staff_id = $1`, [staff.id]);
  const row = rows[0];
  if (row && row.locked) return { status: 'locked', staff };
  if (!row || !row.code_hash) return { status: 'no_code', staff };
  const code = String(a.code == null ? '' : a.code).replace(/\D/g, '');
  const good = code.length >= 4 && code.length <= 6 && await bcrypt.compare(code, row.code_hash);
  if (!good) {
    const before = row.failed_day === day ? row.failed_today : 0;
    const n = before + 1;
    const lockNow = n >= cfg.max_wrong_per_day;
    await db.query(`UPDATE staff_phone_codes SET failed_today = $2, failed_day = $3::date, locked = $4, locked_at = CASE WHEN $4 THEN now() ELSE locked_at END WHERE staff_id = $1`, [staff.id, n, day, lockNow]);
    const r = await miss(staff.id);
    return Object.assign(r, { staff, locked_now: lockNow, status: lockNow ? 'locked' : r.status });
  }
  await db.query(`UPDATE staff_phone_codes SET failed_today = 0, failed_day = NULL WHERE staff_id = $1`, [staff.id]);
  await db.query(`INSERT INTO staff_phone_code_attempts (call_id, staff_id, ok) VALUES ($1, $2, true)`, [callId, staff.id]);
  return { status: 'ok', staff, token: makeToken(staff.id, callId, now ? now.getTime() : undefined) };
}

module.exports = { DEFAULTS, TOKEN_MIN, codeSettings, makeToken, readToken, matchStaff, codeProblem, checkNewCode, setCode, resetCode, statusFor, listStatus, verifyCaller };
