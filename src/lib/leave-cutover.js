'use strict';
/**
 * b711 (3 Dec 2026) — moving off BrightHR: the cutover date, the opening balances and the reconcile check.
 *
 * Settings: brighthr_absence_cutover_date (empty = BrightHR is still the source), brighthr_golive_at / _by.
 * Wren takes over only when BOTH are true: today is on/after the date AND somebody pressed Go live, which is
 * refused while any person's Wren figure and BrightHR figure at the day before differ by more than half an
 * hour and have not been accepted. Until then the nightly import carries on, so nothing is lost.
 *
 * Read by scripts/brighthr-sync.js, which runs every night against the LIVE database: with no setting this
 * module answers "not live" and the sync behaves exactly as before.
 */
const S = () => process.env.PG_SCHEMA || 'ladn';
const TOLERANCE = 0.5;                       // hours
const BANNER_DAYS = 14;
const isDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const num = v => (v == null || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
const londonToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const longDate = d => new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Pure: what the switch means on a given day. */
function describe({ cutoverDate, goliveAt }, today) {
  const date = isDate(cutoverDate) ? cutoverDate : null;
  const go = isDate(String(goliveAt || '').slice(0, 10)) ? String(goliveAt).slice(0, 10) : null;
  const due = !!(date && today >= date);
  const live = due && !!go;
  const liveFrom = live ? (go > date ? go : date) : null;
  const banner = live && today < addDays(liveFrom, BANNER_DAYS);
  let message = null;
  if (date && !live) message = due
    ? 'Keep booking holiday in BrightHR for a little longer. We are still checking everyone’s balances, and we will tell you when to switch.'
    : `Keep booking holiday in BrightHR until ${longDate(date)}.`;
  else if (banner) message = 'Holiday is now booked in Wren, not BrightHR. Your balances are on My HR.';
  else if (!date) message = 'Keep booking holiday in BrightHR for now. Holiday is still approved there. We’ll let you know when to switch to Wren.';   // rc8: the sentence staff see today
  return { cutover_date: date, golive_date: go, due, live, live_from: liveFrom, banner, message };
}

async function settings(db) {
  const { rows } = await db.query(`SELECT key, value FROM ${S()}.settings WHERE key IN ('brighthr_absence_cutover_date','brighthr_golive_at','brighthr_golive_by')`);
  const m = Object.fromEntries(rows.map(r => [r.key, r.value]));
  return { cutoverDate: m.brighthr_absence_cutover_date || null, goliveAt: m.brighthr_golive_at || null, goliveBy: num(m.brighthr_golive_by) };
}
async function state(db, today = londonToday()) { return describe(await settings(db), today); }
// rc8 gate (15 Dec 2026): My HR and the new approver bell wait for settings.my_hr_enabled = 'true' (no row = off).
async function myHrOn(db) {
  try { const { rows } = await db.query(`SELECT value FROM ${S()}.settings WHERE key = 'my_hr_enabled'`); return rows.length > 0 && String(rows[0].value).trim().toLowerCase() === 'true'; }
  catch (e) { return false; }
}

async function setSetting(db, key, value, by) {
  await db.query(`INSERT INTO ${S()}.settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now())
      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=now()`, [key, value, by || null]);
}

/** The balances are compared at the end of the day before the cutover (31 December 2026). */
const asAtFor = cutoverDate => addDays(isDate(cutoverDate) ? cutoverDate : '2027-01-01', -1);

/** Pure: the leave year that holds the day after `asAt`. */
const leaveYearAfter = asAt => { const y = addDays(asAt, 1).slice(0, 4); return { start: `${y}-01-01`, end: `${y}-12-31` }; };

/** Everyone who has to be reconciled: current, real staff who were here before the switch. Not the owner (id 1). */
async function people(db, asAt) {
  const { rows } = await db.query(
    `SELECT id, first_name, last_name, email FROM ${S()}.staff
      WHERE COALESCE(is_active,true) AND NOT COALESCE(terminated,false) AND NOT COALESCE(is_demo,false) AND id <> 1
        AND (termination_date IS NULL OR termination_date > $1::date) AND (contract_start IS NULL OR contract_start <= $1::date)
      ORDER BY first_name, last_name`, [asAt]);
  return rows;
}

async function toilBalance(db, staffId) {
  const T = require('../routes/toil');
  const inc = await T.includeHistoricalToil(db);
  const { rows: [r] } = await db.query(`SELECT ${T.BALANCE_SQL('t', inc)} AS b FROM ${T.TOIL_LEDGER} t WHERE staff_id=$1`, [staffId]);
  return r2(r && r.b || 0);
}

/** Pure: one person's status. */
function rowStatus(wrenHours, wrenToil, row) {
  const bh = row ? num(row.brighthr_hours) : null;
  const diff = bh == null || wrenHours == null ? null : r2(wrenHours - bh);
  const toilDiff = !row || num(row.brighthr_toil_hours) == null ? null : r2(wrenToil - num(row.brighthr_toil_hours));
  let status;
  if (bh == null) status = 'missing';
  else if (diff == null) status = 'differs';
  else status = Math.abs(diff) > TOLERANCE || (toilDiff != null && Math.abs(toilDiff) > TOLERANCE) ? 'differs' : 'matches';
  if (row && row.accepted_at) {
    // An acceptance is of the two figures seen at the time. If either has moved since, it has to be looked at again.
    const same = (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(a - b) <= 0.01);
    if (same(num(row.accepted_wren_hours), wrenHours) && same(num(row.accepted_brighthr_hours), bh)) status = 'accepted';
  }
  return { status, difference_hours: diff, toil_difference_hours: toilDiff };
}

async function reconcile(db, asAtOpt) {
  const sw = await state(db);
  const asAt = isDate(asAtOpt) ? asAtOpt : asAtFor(sw.cutover_date);
  const LHS = require('../services/leave-hours-service');
  const saved = new Map((await db.query(`SELECT * FROM ${S()}.leave_cutover_rows WHERE as_at=$1::date`, [asAt])).rows.map(r => [r.staff_id, r]));
  const out = [];
  for (const p of await people(db, asAt)) {
    let card = null;
    try { card = await LHS.allowanceFor(db, p.id, { on: asAt, ledger: false }); } catch (e) { console.error('[cutover] card', p.id, e.message); }
    const wren = card && card.balance.set ? card.balance.remainingHours : null;
    const toil = await toilBalance(db, p.id);
    const row = saved.get(p.id) || null;
    const { rows: [docs] } = await db.query(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE category='contract')::int AS contracts
         FROM ${S()}.person_documents WHERE subject_type='staff' AND subject_id=$1 AND NOT COALESCE(deleted,false)`, [p.id]);
    out.push({
      staff_id: p.id, name: `${p.first_name} ${p.last_name}`.trim(),
      wren_hours: wren, wren_reason: wren == null ? (card && card.balance.notSetReason) || 'No figure' : null, wren_toil_hours: toil,
      weekly_hours: card && card.pattern.weekly_hours, days_per_week: card && card.pattern.days_per_week,
      brighthr_value: row && num(row.brighthr_value), brighthr_unit: row ? row.brighthr_unit : null,
      brighthr_hours: row && num(row.brighthr_hours), brighthr_toil_hours: row && num(row.brighthr_toil_hours),
      carry_hours: row ? num(row.carry_hours) || 0 : 0, accept_note: row ? row.accept_note : null, accepted_at: row ? row.accepted_at : null,
      documents: docs.n, contracts: docs.contracts,
      ...rowStatus(wren, toil, row),
    });
  }
  const blocking = out.filter(r => !['matches', 'accepted'].includes(r.status));
  return { as_at: asAt, tolerance_hours: TOLERANCE, switch: sw, rows: out, blocking: blocking.length, can_go_live: out.length > 0 && !blocking.length };
}

/** Save one person's BrightHR figure. Days are turned into hours with their own average day. */
async function saveFigure(db, { staffId, asAt, value, unit, toil, carry, source, by }) {
  const v = num(value);
  if (v == null || v < -500 || v > 2000) throw Object.assign(new Error('Holiday remaining must be a number'), { code: 'bad' });
  const u = unit === 'days' ? 'days' : 'hours';
  let hours = v;
  if (u === 'days') {
    const p = await require('../services/leave-entitlement-service').workPatternFor(db, staffId);
    if (!(p.weeklyHours > 0 && p.daysPerWeek > 0)) throw Object.assign(new Error('No working pattern on file, so days cannot be turned into hours. Enter hours instead.'), { code: 'bad' });
    hours = r2(v * p.weeklyHours / p.daysPerWeek);
  }
  await db.query(
    `INSERT INTO ${S()}.leave_cutover_rows (staff_id, as_at, brighthr_value, brighthr_unit, brighthr_hours, brighthr_toil_hours, carry_hours, source, entered_by)
     VALUES ($1,$2::date,$3,$4,$5,$6,COALESCE($7,0),$8,$9)
     ON CONFLICT (staff_id, as_at) DO UPDATE SET brighthr_value=EXCLUDED.brighthr_value, brighthr_unit=EXCLUDED.brighthr_unit,
       brighthr_hours=EXCLUDED.brighthr_hours, brighthr_toil_hours=COALESCE($6, leave_cutover_rows.brighthr_toil_hours),
       carry_hours=COALESCE($7, leave_cutover_rows.carry_hours), source=EXCLUDED.source, entered_by=EXCLUDED.entered_by, entered_at=now(),
       accepted_at=NULL, accepted_by=NULL`,
    [staffId, asAt, v, u, hours, num(toil), num(carry), source || 'keyed', by || null]);
}

async function accept(db, { staffId, asAt, note, carry, by }) {
  const all = await reconcile(db, asAt);
  const row = all.rows.find(r => r.staff_id === staffId);
  if (!row) throw Object.assign(new Error('That person is not on the list'), { code: 'bad' });
  const clean = String(note || '').trim().slice(0, 500);
  if (row.status !== 'matches' && !clean) throw Object.assign(new Error('Say why you are accepting a row that does not match'), { code: 'bad' });
  const c = num(carry) != null ? num(carry) : row.carry_hours;
  if (c < 0 || c > 400) throw Object.assign(new Error('Carry-over must be between 0 and 400 hours'), { code: 'bad' });
  await db.query(
    `INSERT INTO ${S()}.leave_cutover_rows (staff_id, as_at, carry_hours, source, entered_by, accepted_by, accepted_at, accept_note, accepted_wren_hours, accepted_brighthr_hours)
     VALUES ($1,$2::date,$3,'accepted',$4,$4,now(),$5,$6,$7)
     ON CONFLICT (staff_id, as_at) DO UPDATE SET carry_hours=$3, accepted_by=$4, accepted_at=now(), accept_note=$5, accepted_wren_hours=$6, accepted_brighthr_hours=$7`,
    [staffId, asAt, c, by, clean || null, row.wren_hours, row.brighthr_hours]);
  // Carry-over into the leave year the cutover date falls in. Only ever overwrites a figure this screen wrote.
  // 27 Dec 2026: always the 1st of January. A date such as 4 January used to write a second, stray leave year from the 4th.
  const { start, end } = leaveYearAfter(asAt);
  await db.query(
    `INSERT INTO ${S()}.staff_leave_years (staff_id, year_start, year_end, unit, opening_balance_hours, opening_balance_mode, opening_balance_as_at, opening_balance_note, opening_balance_source, opening_balance_by, opening_balance_at, created_at, updated_at)
     VALUES ($1,$2::date,$3::date,'hours',NULLIF($4::numeric,0),CASE WHEN $4::numeric>0 THEN 'carry_in' END,CASE WHEN $4::numeric>0 THEN $2::date END,'Carried over from BrightHR','cutover',$5,now(),now(),now())
     ON CONFLICT (staff_id, year_start) DO UPDATE SET opening_balance_hours=EXCLUDED.opening_balance_hours, opening_balance_mode=EXCLUDED.opening_balance_mode,
       opening_balance_as_at=EXCLUDED.opening_balance_as_at, opening_balance_note=EXCLUDED.opening_balance_note, opening_balance_source='cutover', opening_balance_by=EXCLUDED.opening_balance_by, opening_balance_at=now(), updated_at=now()
     WHERE staff_leave_years.opening_balance_source IS NULL OR staff_leave_years.opening_balance_source='cutover'`,
    [staffId, start, end, c, by]);
  let toilAdjusted = 0;
  if (row.brighthr_toil_hours != null) {
    toilAdjusted = r2(row.brighthr_toil_hours - row.wren_toil_hours);
    if (Math.abs(toilAdjusted) > 0.01) await db.query(
      `INSERT INTO ${S()}.toil_entries (staff_id, type, hours, occurred_on, reason, approved_by) VALUES ($1,'adjustment',$2,$3::date,$4,$5)`,
      [staffId, toilAdjusted, asAt, 'Opening balance from BrightHR at the switch', by]);
  }
  // The TOIL ledger now agrees, so the accepted figures are the ones on screen.
  return { ok: true, carry_hours: c, toil_adjusted: toilAdjusted };
}

async function goLive(db, by) {
  const r = await reconcile(db);
  if (!r.switch.cutover_date) throw Object.assign(new Error('Set the cutover date first'), { code: 'bad' });
  if (!r.can_go_live) throw Object.assign(new Error(`${r.blocking} ${r.blocking === 1 ? 'person still differs or has' : 'people still differ or have'} no BrightHR figure. Fix or accept each one first.`), { code: 'blocked', blocking: r.blocking });
  await setSetting(db, 'brighthr_golive_at', new Date().toISOString(), by);
  await setSetting(db, 'brighthr_golive_by', String(by || ''), by);
  return state(db);
}

/* ── Pasted or uploaded export ─────────────────────────────────────────────── */
/** Comma or tab separated, quoted or not, columns in any order. */
function parseExport(text) {
  const clean = String(text || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n').trim();
  const lines = clean.split('\n').filter(l => l.trim());
  if (lines.length < 2) return { errors: ['Paste the header row and at least one person.'], rows: [] };
  const sep = lines[0].includes('\t') ? '\t' : (lines[0].includes(';') && !lines[0].includes(',') ? ';' : ',');
  const split = line => {
    const cells = []; let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
      else if (c === '"') q = true; else if (c === sep) { cells.push(cur); cur = ''; } else cur += c;
    }
    cells.push(cur); return cells.map(x => x.trim());
  };
  const head = split(lines[0]).map(h => h.toLowerCase().replace(/[()_-]+/g, ' ').replace(/\s+/g, ' ').trim());
  const find = (...res) => { for (const re of res) { const i = head.findIndex(h => re.test(h)); if (i >= 0) return i; } return -1; };
  const who = find(/^staff id$/, /^(employee )?(full )?name$/, /^employee$/, /^staff$/);
  const first = find(/^first ?name$/, /^forename$/), last = find(/^last ?name$/, /^surname$/);
  const hol = find(/holiday.*remaining/, /remaining.*holiday/, /entitlement.*remaining/, /^remaining/, /remaining/, /^balance$/, /^hours$/);
  const unit = find(/^unit/, /measured in/);
  const toil = find(/toil|lieu/);
  const errors = [];
  if (who < 0 && (first < 0 || last < 0)) errors.push(`No name column. The header was: ${head.join(', ')}`);
  if (hol < 0) errors.push(`No "holiday remaining" column. The header was: ${head.join(', ')}`);
  if (errors.length) return { errors, rows: [] };
  // One plain number, with or without its unit. "2h 30m" used to be read as 230, "3 days 4 hours" as 34 and "(6)" as 6: no number is better than a wrong one.
  const toNum = raw => { const m = /^(-?\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h|days?|d)?\.?$/i.exec(String(raw || '').trim()); return m ? Number(m[1]) : null; };
  const rows = lines.slice(1).map((l, n) => {
    const c = split(l);
    const raw = c[hol] || '';
    const uraw = unit >= 0 ? c[unit] : `${raw} ${head[hol]}`;
    return { line: n + 2, who: who >= 0 ? c[who] : `${c[first] || ''} ${c[last] || ''}`.trim(), value: toNum(raw),
      unit: /\bdays?\b/i.test(uraw) ? 'days' : (/\bhours?\b|\bhrs?\b|\bh\b/i.test(uraw) ? 'hours' : null), toil: toil >= 0 ? toNum(c[toil]) : null };
  }).filter(r => r.who || r.value != null);
  return { errors: [], rows, head };
}

async function matchPerson(db, who) {
  const w = String(who || '').trim();
  if (/^\d+$/.test(w)) return { ids: [Number(w)] };
  const norm = w.includes(',') ? w.split(',').map(x => x.trim()).reverse().join(' ') : w;
  const { rows } = await db.query(
    `SELECT id FROM ${S()}.staff WHERE COALESCE(is_active,true) AND NOT COALESCE(is_demo,false)
        AND (lower(btrim(first_name)||' '||btrim(last_name))=lower($1) OR lower(COALESCE(preferred_name,'')||' '||btrim(last_name))=lower($1) OR lower(COALESCE(email,''))=lower($1))
     UNION
     SELECT s.id FROM ${S()}.brighthr_employees b JOIN ${S()}.staff s ON s.id=b.staff_id
      WHERE COALESCE(s.is_active,true) AND lower(btrim(b.given_name)||' '||btrim(b.family_name))=lower($1)`, [norm]);
  return { ids: rows.map(r => r.id) };
}

/** Parse, match and (if apply) save. Nothing is written when any line is unclear. */
async function importExport(db, { text, unit, asAt, apply, by }) {
  const parsed = parseExport(text);
  if (parsed.errors.length) return { errors: parsed.errors, rows: [] };
  const listed = new Set((await people(db, asAt)).map(p => p.id));
  const rows = [];
  for (const r of parsed.rows) {
    const m = await matchPerson(db, r.who);
    const u = r.unit || (['days', 'hours'].includes(unit) ? unit : null);
    const problem = m.ids.length === 0 ? 'No current member of staff matches this name'
      : m.ids.length > 1 ? `Matches ${m.ids.length} people: use the staff id`
      : !listed.has(m.ids[0]) ? 'Not on the reconcile list'
      : r.value == null ? 'No plain number in the holiday column. Write 7.5 hours, not 7h 30m' : !u ? 'Choose whether the figures are hours or days' : null;
    rows.push({ line: r.line, who: r.who, staff_id: m.ids.length === 1 ? m.ids[0] : null, value: r.value, unit: u, toil: r.toil, problem });
  }
  const problems = rows.filter(r => r.problem).length;
  let written = 0;
  if (apply && !problems) for (const r of rows) {
    await saveFigure(db, { staffId: r.staff_id, asAt, value: r.value, unit: r.unit, toil: r.toil, source: 'export', by }); written++;
  }
  return { errors: [], rows, problems, written };
}

/* ── Telling the approvers (bell and push only, never email) ───────────────── */
async function tellApprovers(db, { absenceId, staffId, type, from, to, status }) {
  const ids = new Set(await require('./staffing-approvers').approverIds(db));
  const { rows: extra } = await db.query(`SELECT value FROM ${S()}.settings WHERE key='leave_extra_approver_ids'`);
  try { for (const i of JSON.parse(extra[0] ? extra[0].value : '[]')) if (Number.isInteger(Number(i))) ids.add(Number(i)); } catch (_) { /* a bad setting adds nobody */ }
  ids.delete(staffId);
  const { rows: [s] } = await db.query(`SELECT first_name FROM ${S()}.staff WHERE id=$1`, [staffId]);
  const kind = type === 'sick' ? 'sickness' : (type || 'time off');
  const title = status === 'pending' ? 'Time off to decide' : `Time off request: ${status}`;
  const body = `${(s && s.first_name) || 'Someone'}: ${kind}, ${longDate(from)}${to && to !== from ? ' to ' + longDate(to) : ''}.`;
  const dev = /_dev|test/i.test(process.env.PG_DB || '');
  let bells = 0, pushes = 0;
  for (const id of ids) {
    // Written directly, with only a webpush delivery, so no preference or later change can turn this into an email.
    const { rows: [n] } = await db.query(
      `INSERT INTO ${S()}.notifications (recipient_type, recipient_id, category, title, body, link, related_table, related_id, priority)
       VALUES ('staff',$1,'absence_request',$2,$3,'/seed/approvals.html','absence_requests',$4,'normal') RETURNING id`, [id, title, body, absenceId || null]);
    bells++;
    if (dev) continue;                      // a dev database never pushes: its subscriptions are copies of real phones
    const { rows: sub } = await db.query(`SELECT 1 FROM ${S()}.push_subscriptions WHERE staff_id=$1 LIMIT 1`, [id]);
    if (sub.length) { await db.query(`INSERT INTO ${S()}.notification_deliveries (notification_id, recipient_id, channel, status, attempted_at) VALUES ($1,$2,'webpush','queued',now())`, [n.id, id]); pushes++; }
  }
  return { bells, pushes };
}

module.exports = { myHrOn, describe, state, settings, setSetting, asAtFor, leaveYearAfter, people, reconcile, rowStatus, saveFigure, accept, goLive, parseExport, importExport, tellApprovers, toilBalance, TOLERANCE, BANNER_DAYS, londonToday, addDays };
