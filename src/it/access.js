'use strict';
// Wren IT (25 Dec 2026): who may come in.
//
// Two kinds of person, both signed in with their Wren PIN and the second step (a six-digit code), every time:
//   admin    a member of staff who holds the "it.admin" permission AND may use Roost. Never wider than Roost. Taking the permission
//            away works for everybody except staff id 1 (the owner), who can't be locked out of his own system.
//   support  role it_support: an outside IT company. Works in Wren IT only, only while a manager has opened support access, and only
//            for the paths in SUPPORT_API: no children, no families, no staff names. The list says what is allowed; everything else is refused.
// The person's row is read from the database, not from the token, so leaving or losing the permission takes effect within 10 seconds.
const { getPool } = require('../db/pool');
const { isRoostAllowed } = require('../lib/roost-allowlist');

const SESSION_HOURS = 4;                       // sign in again after four hours
const CACHE_MS = 10 * 1000;
const cache = new Map();                       // staff id -> { at, value }

const SUPPORT_API = [
  ['GET', /^\/me$/], ['POST', /^\/sign-out$/],
  ['GET', /^\/home$/], ['GET', /^\/home\/changes$/], ['POST', /^\/home\/check$/],
  ['GET', /^\/audit\/feed$/], ['GET', /^\/audit\/options$/], ['GET', /^\/audit\/tamper$/],
  ['GET', /^\/network(\/devices|\/addresses|\/rules|\/changes)?$/], ['POST', /^\/network\/changes$/],
  ['GET', /^\/system(\/assistant|\/models|\/jobs|\/keys|\/modules|\/updates|\/logs|\/connections)?$/],
];
const supportMay = (method, path) => SUPPORT_API.some(([m, rx]) => (m === method || (method === 'HEAD' && m === 'GET')) && rx.test(path));

/** Pure: is support access open now? value = the it_support_access setting. */
function supportOpen(value, now = Date.now()) {
  let v = value; if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return false; } }
  if (!v || typeof v !== 'object') return false;
  if (v.mode === 'always') return true;
  return v.mode === 'window' && Date.parse(v.until) > now;
}
async function setting(key) {
  const { rows } = await getPool().query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows.length ? rows[0].value : null;
}
const isOn = v => ['true', 'on', '1', 'yes'].includes(String(v == null ? '' : v).trim().toLowerCase());

/** { level: 'admin' | 'support' | null, reason, person } for a staff id. */
async function accessFor(staffId, { fresh = false } = {}) {
  const id = Number(staffId);
  if (!Number.isInteger(id) || id < 1) return { level: null, reason: 'unknown' };
  const hit = cache.get(id);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  let value = { level: null, reason: 'unknown' };
  const db = getPool();
  const { rows: [s] } = await db.query(`SELECT id, role, first_name, is_active, COALESCE(terminated, false) AS gone, COALESCE(totp_verified, false) AS second_step FROM staff WHERE id = $1`, [id]);
  if (s && s.is_active && !s.gone) {
    const person = { id: s.id, role: s.role, first_name: s.first_name, second_step: s.second_step };
    if (s.role === 'it_support') {
      value = supportOpen(await setting('it_support_access')) ? { level: 'support', person } : { level: null, reason: 'support_closed', person };
    } else if (s.role === 'parent') {
      value = { level: null, reason: 'not_allowed', person };
    } else if (id === 1) {
      value = { level: 'admin', person };
    } else {
      const { rows } = await db.query(`SELECT 1 FROM capabilities c WHERE c.key = 'it.admin' AND (
          EXISTS (SELECT 1 FROM role_capabilities rc JOIN roles r ON r.id = rc.role_id WHERE rc.capability_id = c.id AND r.key = $2 AND COALESCE(rc.level, '') NOT IN ('', 'none'))
          OR EXISTS (SELECT 1 FROM staff_capabilities sc WHERE sc.capability_id = c.id AND sc.staff_id = $1 AND COALESCE(sc.level, '') NOT IN ('', 'none')))`,
        [id, require('../lib/capabilities').roleKeyFor({ id, role: s.role })]);
      value = rows.length && await isRoostAllowed(id) ? { level: 'admin', person } : { level: null, reason: 'not_allowed', person };
    }
  }
  cache.set(id, { at: Date.now(), value });
  return value;
}
const forget = () => cache.clear();

/** Pure: is this decoded token a finished Wren IT sign-in (this portal, second step done, not too old)? */
function goodToken(dec, now = Date.now()) {
  return !!(dec && dec.aud === 'it' && dec.id != null && dec.role !== 'parent' && !dec.vas && dec.mfa === 'totp'
    && !['totp_only', 'totp_enroll_required'].includes(dec.scope) && dec.iat && now - dec.iat * 1000 < SESSION_HOURS * 3600 * 1000);
}

module.exports = { accessFor, supportOpen, supportMay, goodToken, setting, isOn, forget, SESSION_HOURS, SUPPORT_API };
