'use strict';
const DEFAULT_DAYS = 7, MAX_DAYS = 21;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

const londonToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(now);
const addDays = (ymd, n) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
/** "Sunday 17 January", in words a parent reads. */
const inWords = ymd => new Date(ymd + 'T00:00:00Z').toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });

/** Pure: where today sits against the claim dates. `periods` = [{ label, opens, closes }] as YYYY-MM-DD, any order. */
function windowOf(periods, today, days = DEFAULT_DAYS) {
  const list = (periods || []).filter(p => p && YMD.test(p.closes || '')).sort((a, b) => a.closes.localeCompare(b.closes));
  const i = list.findIndex(p => p.closes >= today);
  if (i < 0) return { state: 'open', claim: null, claim_closes: null, last_open: null, locks_on: null, reopens_on: null };
  const p = list[i], locks = addDays(p.closes, -days);
  return { state: today >= locks ? 'locked' : 'open', claim: p.label || null, claim_closes: p.closes, last_open: addDays(locks, -1), locks_on: locks, reopens_on: addDays(p.closes, 1) };
}

function parseDays(v) { const n = parseInt(v, 10); return Number.isInteger(n) && n >= 1 && n <= MAX_DAYS ? n : DEFAULT_DAYS; }

async function settings(db) {
  const { rows } = await db.query(`SELECT key, value FROM settings WHERE key IN ('funding_declaration_lock','funding_declaration_lock_days')`);
  const m = Object.fromEntries(rows.map(r => [r.key, r.value]));
  return { on: ['on', 'true', '1'].includes(String(m.funding_declaration_lock || '').toLowerCase()), days: parseDays(m.funding_declaration_lock_days) };
}

async function windowFor(db, termId, { now = new Date(), force = false } = {}) {
  const s = await settings(db);
  const off = { on: s.on, days: s.days, state: 'open', claim: null, claim_closes: null, last_open: null, locks_on: null, reopens_on: null };
  if ((!s.on && !force) || !termId) return off;
  const { rows } = await db.query(
    `SELECT period_label AS label, to_char(portal_closes,'YYYY-MM-DD') AS closes FROM funding_claim_periods WHERE term_id = $1`, [termId]);
  return Object.assign(off, windowOf(rows, londonToday(now), s.days));
}

/** The children in `ids` the office has let change their answers today. A database without the table yet has none. */
async function unlocked(db, termId, ids, today) {
  try {
    const { rows } = await db.query(
      `SELECT child_id FROM funding_declaration_unlocks WHERE term_id = $1 AND child_id = ANY($2::int[]) AND until_date >= $3::date`, [termId, ids, today]);
    return new Set(rows.map(r => Number(r.child_id)));
  } catch (e) { if (e.code === '42P01') return new Set(); throw e; }
}

/** When each family last pressed "Nothing has changed" this term: Map(child_id -> time). A database without the column yet has none. */
async function confirmed(db, termId, ids) {
  try {
    const { rows } = await db.query(
      `SELECT child_id, max(reconfirmed_at) AS at FROM funding_declarations
        WHERE term_id = $1 AND child_id = ANY($2::int[]) AND status = 'signed' AND reconfirmed_at IS NOT NULL GROUP BY child_id`, [termId, ids]);
    return new Map(rows.map(r => [Number(r.child_id), r.at]));
  } catch (e) { if (e.code === '42703') return new Map(); throw e; }
}

/** May this family sign or change the declaration today? { ok:true } or { ok:false, error } in words a parent reads. */
async function mayChange(db, { childId, termId, now = new Date() }) {
  const w = await windowFor(db, termId, { now });
  if (!w.on || w.state !== 'locked') return { ok: true, window: w };
  const { rows: [signed] } = await db.query(`SELECT 1 AS yes FROM funding_declarations WHERE child_id = $1 AND term_id = $2 AND status = 'signed' LIMIT 1`, [childId, termId]);
  if (!signed) return { ok: true, window: w };                                   // the first signature of the term is never refused
  if ((await unlocked(db, termId, [Number(childId)], londonToday(now))).has(Number(childId))) return { ok: true, window: w };
  return { ok: false, window: w,
    error: `Your declaration is locked until ${inWords(w.claim_closes)} while we claim your funded hours. You can change it from ${inWords(w.reopens_on)}. If something has changed now, please tell the office.` };
}

/** What the parent's page shows for each of their children: the dates, and whether this child's form is open. */
async function forParent(db, { termId, childIds, now = new Date() }) {
  const w = await windowFor(db, termId, { now });
  if (!w.on || !w.claim_closes || !childIds.length) return { on: false, children: [] };
  const today = londonToday(now);
  const { rows } = await db.query(
    `SELECT DISTINCT child_id FROM funding_declarations WHERE child_id = ANY($1::int[]) AND term_id = $2 AND status = 'signed'`, [childIds, termId]);
  const signed = new Set(rows.map(r => Number(r.child_id))), free = await unlocked(db, termId, childIds, today), said = await confirmed(db, termId, childIds);
  return Object.assign({}, w, { today,
    children: childIds.map(Number).map(id => ({ child_id: id, signed: signed.has(id), confirmed_at: said.get(id) || null,
      can_change: w.state !== 'locked' || !signed.has(id) || free.has(id) })) });
}

/** "Nothing has changed": the date is kept beside the signed copy, which stays as it was. Returns the time, or null if nothing is signed. */
async function confirm(db, { childId, termId }) {
  const { rows } = await db.query(
    `UPDATE funding_declarations SET reconfirmed_at = now()
      WHERE id = (SELECT id FROM funding_declarations WHERE child_id = $1 AND term_id = $2 AND status = 'signed' ORDER BY signed_at DESC, id DESC LIMIT 1)
      RETURNING reconfirmed_at`, [childId, termId]);
  return rows.length ? rows[0].reconfirmed_at : null;
}

module.exports = { DEFAULT_DAYS, MAX_DAYS, londonToday, addDays, inWords, windowOf, parseDays, settings, windowFor, unlocked, confirmed, mayChange, forParent, confirm };
