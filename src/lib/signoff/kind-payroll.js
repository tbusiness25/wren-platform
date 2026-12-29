'use strict';
const fs = require('fs');
const path = require('path');
const S = require('./index');

const DIR = path.resolve(process.env.SIGNOFF_DIR || '/app/data/signoff');
// The columns named in the brief. The bureau's sheet has more between Unpaid Hours and SMP;
// that file is behind the data wall, so the middle is a setting (signoff_payroll_columns).
const DEFAULT_COLUMNS = ['CompanyName', 'EmployeeNumber', 'Forename', 'Surname', 'Annual', 'Hours per week', 'Monthly', 'Hourly',
  'Unpaid Hours', 'Hours worked (hourly paid)', 'Sick days', 'Holiday days', 'SMP', 'Comments'];
// National Minimum Wage, £ an hour. From 1 April 2026: 21+ 12.71, 18–20 10.85, under 18 and
// apprentices 8.00. Override with settings.signoff_nmw_rates when the rates change.
const DEFAULT_NMW = [
  { from: '2025-04-01', adult21: 12.21, age18: 10.00, under18: 7.55, apprentice: 7.55 },
  { from: '2026-04-01', adult21: 12.71, age18: 10.85, under18: 8.00, apprentice: 8.00 },
];
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDate = ymd => { const { m, d } = S.parseYmd(ymd); return `${d} ${SHORT[m - 1]}`; };
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

function ym(period) {
  const m = /^(\d{4})-(\d{2})$/.exec(period || '');
  if (!m) throw new Error('payroll period must be YYYY-MM');
  return { y: Number(m[1]), m: Number(m[2]) };
}
function range(period) {
  const { y, m } = ym(period);
  const p = S.prevMonth(y, m);
  return { from: S.addDays(S.ymdOf(p.y, p.m, 28), 1), to: S.ymdOf(y, m, 28) };
}
async function schedule(db, period, dates) {
  const { y, m } = ym(period);
  return { title: `${S.periodLabel(period)} payroll`, draft_on: S.ymdOf(y, m, dates.payroll.draft_dom), send_on: S.ymdOf(y, m, dates.payroll.send_dom) };
}
async function nmwFor(db, ymd) {
  let table = DEFAULT_NMW;
  try { const v = JSON.parse(await S.getSetting(db, 'signoff_nmw_rates', 'null')); if (Array.isArray(v) && v.length) table = v; } catch (_) {}
  return [...table].sort((a, b) => a.from.localeCompare(b.from)).filter(r => r.from <= ymd).pop() || table[0];
}
function ageOn(dob, ymd) {
  if (!dob) return null;
  const b = S.parseYmd(S.ymdOfDate(dob)), t = S.parseYmd(ymd);
  return t.y - b.y - ((t.m < b.m || (t.m === b.m && t.d < b.d)) ? 1 : 0);
}

/** Everything the sheet and the checks need, computed once. Holds names: never log or store it. */
async function compute(db, period) {
  const engine = require('../payroll-engine');
  const { from, to } = range(period);
  const run = await engine.computeRun(db, { from, to });
  const lineBy = new Map(run.lines.map(l => [Number(l.staff_id), l]));
  const { rows: staff } = await db.query(
    `SELECT s.id, s.first_name, s.last_name, s.role, s.is_active, s.payroll_reference, s.date_of_birth,
            s.contract_start, s.termination_date, s.contract_type, s.employment_type,
            COALESCE(s.hours_per_week, s.contracted_hours) AS hours_week, s.hourly_rate,
            COALESCE(s.fixed_annual_salary, s.annual_salary) AS annual
       FROM staff s
      WHERE COALESCE(s.is_demo,false)=false AND COALESCE(s.is_volunteer,false)=false
        AND (s.is_active OR (s.termination_date IS NOT NULL AND s.termination_date >= $1::date))
        AND (s.contract_start IS NULL OR s.contract_start <= $2::date)
      ORDER BY s.payroll_reference NULLS LAST, s.id`, [from, to]);
  const { rows: abs } = await db.query(
    `SELECT staff_id, GREATEST(start_date, $1::date)::text AS s, LEAST(COALESCE(end_date, start_date), $2::date)::text AS e,
            lower(COALESCE(absence_type, request_type, 'absence')) AS type,
            duration_hours, COALESCE(days_count, duration_days) AS days, half_day,
            (start_date < $1::date OR COALESCE(end_date,start_date) > $2::date) AS clipped
       FROM absence_requests
      WHERE status='approved' AND start_date <= $2::date AND COALESCE(end_date, start_date) >= $1::date
      ORDER BY staff_id, start_date`, [from, to]);
  const absBy = new Map();
  for (const a of abs) { if (!absBy.has(a.staff_id)) absBy.set(a.staff_id, []); absBy.get(a.staff_id).push(a); }
  const weekdays = (s, e) => { let n = 0; for (let d = s; d <= e; d = S.addDays(d, 1)) if (!S.isWeekend(d)) n++; return n; };
  const company = await S.getSetting(db, 'signoff_payroll_company', 'Your Nursery');

  const people = staff.map(s => {
    const line = lineBy.get(Number(s.id)) || null;
    const list = absBy.get(s.id) || [];
    const hoursWeek = s.hours_week != null ? Number(s.hours_week) : null;
    const dayHours = hoursWeek ? hoursWeek / 5 : 8;
    const byType = {};
    const comments = [];
    for (const a of list) {
      const days = a.clipped || a.days == null ? weekdays(a.s, a.e) * (a.half_day ? 0.5 : 1) : Number(a.days);
      const hours = !a.clipped && a.duration_hours != null ? Number(a.duration_hours) : r2(days * dayHours);
      const t = /sick/.test(a.type) ? 'sick' : /holiday|annual/.test(a.type) ? 'holiday' : /unpaid|unauthori/.test(a.type) ? 'unpaid'
        : /matern/.test(a.type) ? 'maternity' : /patern/.test(a.type) ? 'paternity' : /toil/.test(a.type) ? 'toil' : a.type;
      byType[t] = byType[t] || { days: 0, hours: 0 };
      byType[t].days = r2(byType[t].days + days); byType[t].hours = r2(byType[t].hours + hours);
      if (t !== 'holiday') comments.push(`${t[0].toUpperCase() + t.slice(1)} ${a.s === a.e ? shortDate(a.s) : shortDate(a.s) + ' to ' + shortDate(a.e)} (${days} day${days === 1 ? '' : 's'})`);
    }
    const start = S.ymdOfDate(s.contract_start), left = S.ymdOfDate(s.termination_date);
    const starter = start && start >= from && start <= to, leaver = left && left >= from && left <= to;
    if (starter) comments.unshift(`Started ${shortDate(start)}`);
    if (leaver) comments.unshift(`Left ${shortDate(left)}`);
    if (byType.maternity) comments.push('On maternity leave: SMP for the bureau to work out');
    const annual = s.annual != null ? Number(s.annual) : null;
    const hourly = s.hourly_rate != null ? Number(s.hourly_rate) : (annual && hoursWeek ? r2(annual / 52 / hoursWeek) : null);
    const salaried = annual != null && !(line && line.pay_basis === 'hourly');
    return {
      id: Number(s.id), role: s.role, payroll_reference: s.payroll_reference ? String(s.payroll_reference).trim() : null,
      forename: s.first_name, surname: s.last_name, dob: s.date_of_birth, annual, hoursWeek, hourly, salaried,
      monthly: annual != null ? r2(annual / 12) : null,
      unpaidHours: byType.unpaid ? byType.unpaid.hours : 0,
      hoursWorked: !salaried && line ? r2(line.paid_hours) : null,
      sickDays: byType.sick ? byType.sick.days : 0, holidayDays: byType.holiday ? byType.holiday.days : 0,
      smp: '', comments: comments.join('; '), byType, starter, leaver, start, left, line, company,
      apprentice: /apprentice/i.test(`${s.role || ''} ${s.contract_type || ''} ${s.employment_type || ''}`),
    };
  });
  return { from, to, run, people };
}

async function columns(db) {
  try { const v = JSON.parse(await S.getSetting(db, 'signoff_payroll_columns', 'null')); if (Array.isArray(v) && v.length) return v.map(String); } catch (_) {}
  return DEFAULT_COLUMNS;
}
function cell(p, col) {
  const k = col.trim().toLowerCase();
  if (k === 'companyname') return p.company;
  if (k === 'employeenumber') return p.payroll_reference || '';
  if (k === 'forename') return p.forename || '';
  if (k === 'surname') return p.surname || '';
  if (k === 'annual') return p.annual != null ? p.annual : '';
  if (k === 'hours per week') return p.hoursWeek != null ? p.hoursWeek : '';
  if (k === 'monthly') return p.monthly != null ? p.monthly : '';
  if (k === 'hourly') return p.hourly != null ? p.hourly : '';
  if (k === 'unpaid hours') return p.unpaidHours || '';
  if (/^hours worked/.test(k)) return p.hoursWorked != null ? p.hoursWorked : '';
  if (k === 'sick days') return p.sickDays || '';
  if (k === 'holiday days') return p.holidayDays || '';
  if (k === 'smp') return p.smp;
  if (/^comments?$/.test(k)) return p.comments;
  return '';   // a bureau column Wren has no figure for stays blank
}
async function sheetRows(db, c) {
  const cols = await columns(db);
  return { cols, rows: c.people.map(p => ({ id: p.id, cells: cols.map(col => cell(p, col)) })) };
}
function fpOf(sheet, c) {
  const detail = { rows: {}, people: sheet.rows.length, gross_pence: c.run.totals.gross_pence };
  for (const r of sheet.rows) detail.rows[r.id] = S.sha(JSON.stringify(r.cells)).slice(0, 16);
  return { hash: S.sha(JSON.stringify(sheet.cols) + '\n' + sheet.rows.map(r => r.id + ':' + detail.rows[r.id]).join('\n')), detail };
}
async function fingerprint(db, pack) {
  const c = await compute(db, pack.period);
  return fpOf(await sheetRows(db, c), c);
}
function diff(a, b) {
  const A = a.rows || {}, B = b.rows || {};
  const out = { changed: [], added: [], removed: [], gross_from_pence: a.gross_pence, gross_to_pence: b.gross_pence };
  for (const id of Object.keys(B)) { if (!A[id]) out.added.push(Number(id)); else if (A[id] !== B[id]) out.changed.push(Number(id)); }
  for (const id of Object.keys(A)) if (!B[id]) out.removed.push(Number(id));
  return out;
}
function diffText(h) {
  const bits = [];
  if (h.changed.length) bits.push(`The row changed for staff ${h.changed.join(', ')}.`);
  if (h.added.length) bits.push(`New on the sheet: staff ${h.added.join(', ')}.`);
  if (h.removed.length) bits.push(`No longer on the sheet: staff ${h.removed.join(', ')}.`);
  if (h.gross_from_pence !== h.gross_to_pence) bits.push(`Estimated gross ${S.gbp(h.gross_from_pence)} → ${S.gbp(h.gross_to_pence)}.`);
  return bits.join(' ') || 'The sheet changed.';
}

function fileName(pack) { return `payroll-${pack.period}.xlsx`; }
function filePath(pack) { return path.join(DIR, `pack-${Number(pack.id)}`, fileName(pack)); }
async function writeSheet(db, pack, c) {
  const XLSX = require('xlsx');
  const sheet = await sheetRows(db, c);
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([sheet.cols, ...sheet.rows.map(r => r.cells)]);
  ws['!cols'] = sheet.cols.map(cn => ({ wch: /comments/i.test(cn) ? 60 : Math.max(12, cn.length + 2) }));
  XLSX.utils.book_append_sheet(wb, ws, `Payroll ${shortDate(c.from)} - ${shortDate(c.to)}`.slice(0, 31));
  const full = filePath(pack);
  fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
  try { fs.chmodSync(DIR, 0o700); } catch (_) {}
  fs.writeFileSync(full, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), { mode: 0o600 });
  return { sheet, bytes: fs.statSync(full).size };
}

async function build(db, pack, ctx = {}) {
  const c = await compute(db, pack.period);
  const { from, to, run, people } = c;
  const nmw = await nmwFor(db, to);
  const checks = [];

  // Signed-in days against contracted days
  const dayItems = [];
  let measured = 0;
  for (const p of people) {
    const l = p.line; if (!l) continue;
    const expected = Math.max(0, (Number(l.contracted_days) || 0) - (Number(l.absence_days) || 0));
    const clocked = Number(l.clocked_days) || 0;
    if (clocked) measured++;
    if (!expected && !clocked) continue;
    if (Math.abs(clocked - expected) >= 2) {
      dayItems.push({ type: 'staff', id: p.id, note: `contracted ${l.contracted_days || 0} days, ${l.absence_days || 0} off, signed in on ${clocked}` + (clocked ? '' : ' (no sign-ins at all)') });
    }
  }
  checks.push({ key: 'days', label: 'Signed-in days match contracted days', result: dayItems.length ? 'flag' : 'pass', count: dayItems.length, items: dayItems,
    note: `${measured} of ${people.length} people have sign-ins in the period. A difference of one day is let through.` });

  // Leave and sickness in the period
  const leaveItems = [];
  for (const p of people) for (const [t, v] of Object.entries(p.byType)) leaveItems.push({ type: 'staff', id: p.id, info: true, note: `${t}: ${v.days} day${v.days === 1 ? '' : 's'} (${v.hours} h)` });
  const sickPeople = people.filter(p => p.byType.sick).length;
  checks.push({ key: 'leave', label: 'Leave and sickness in the period', result: 'info', count: 0, items: leaveItems,
    note: `${leaveItems.length} entr${leaveItems.length === 1 ? 'y' : 'ies'}; ${sickPeople} ${sickPeople === 1 ? 'person' : 'people'} off sick. Each is on that person's Comments cell.` });

  const noRef = people.filter(p => !p.payroll_reference).map(p => ({ type: 'staff', id: p.id, note: 'no payroll number on their record' }));
  checks.push({ key: 'payroll_reference', label: 'Everyone has a payroll number', result: noRef.length ? 'flag' : 'pass', count: noRef.length, items: noRef });

  const moves = people.filter(p => p.starter || p.leaver).map(p => ({ type: 'staff', id: p.id, info: true, note: p.leaver ? `left ${S.niceDate(p.left)}` : `started ${S.niceDate(p.start)}` }));
  checks.push({ key: 'starters_leavers', label: 'Starters and leavers', result: moves.length ? 'flag' : 'pass', count: moves.length, items: moves.map(i => ({ ...i, info: false })),
    note: moves.length ? 'Check the bureau has their starter or leaver details.' : 'Nobody started or left in the period.' });

  const nmwItems = [];
  for (const p of people) {
    if (p.hourly == null) continue;
    const age = ageOn(p.dob, to);
    if (age == null) { nmwItems.push({ type: 'staff', id: p.id, note: 'no date of birth, so the minimum wage band cannot be checked' }); continue; }
    const band = p.apprentice && age < 19 ? 'apprentice' : age >= 21 ? 'adult21' : age >= 18 ? 'age18' : 'under18';
    const floor = Number(nmw[band]);
    if (p.hourly + 0.001 < floor) nmwItems.push({ type: 'staff', id: p.id, note: `${S.gbp(Math.round(p.hourly * 100))} an hour; the minimum for their age band (${band === 'adult21' ? '21 and over' : band === 'age18' ? '18 to 20' : band === 'apprentice' ? 'apprentice under 19' : 'under 18'}) is ${S.gbp(Math.round(floor * 100))}`
      + (p.apprentice && age >= 19 ? '. An apprentice aged 19 or over can be on the apprentice rate only in their first year: check which year they are in' : '') });
    // A birthday inside the period that moves them up a band
    const before = ageOn(p.dob, S.addDays(from, -1));
    if ((before === 17 && age >= 18) || (before === 20 && age >= 21)) nmwItems.push({ type: 'staff', id: p.id, note: `turned ${age} in this period: a higher minimum wage band applies from the next pay period` });
  }
  const noRate = people.filter(p => p.hourly == null && p.annual == null).map(p => ({ type: 'staff', id: p.id, note: 'no pay rate on their record' }));
  checks.push({ key: 'nmw', label: 'Everyone is at or above the minimum wage for their age', result: nmwItems.length ? 'flag' : 'pass', count: nmwItems.length, items: nmwItems,
    note: `Rates from ${S.niceDate(nmw.from)}: ${S.gbp(nmw.adult21 * 100)} (21+), ${S.gbp(nmw.age18 * 100)} (18 to 20), ${S.gbp(nmw.under18 * 100)} (under 18 and apprentices).` });
  checks.push({ key: 'pay_rate', label: 'Everyone has a pay rate', result: noRate.length ? 'flag' : 'pass', count: noRate.length, items: noRate });

  const { sheet, bytes } = await writeSheet(db, pack, c);
  const fp = fpOf(sheet, c);

  // Last month, for the comparison: the last pack if there is one, else the engine for that period.
  const { y, m } = ym(pack.period); const pm = S.prevMonth(y, m); const prevPeriod = `${pm.y}-${S.pad(pm.m)}`;
  let lastGross = null;
  const prevPack = await S.findPack(db, 'payroll', prevPeriod);
  if (prevPack && prevPack.summary_json && prevPack.summary_json.gross_pence != null) lastGross = Number(prevPack.summary_json.gross_pence);
  else { try { lastGross = (await require('../payroll-engine').computeRun(db, range(prevPeriod))).totals.gross_pence; } catch (_) {} }

  const summary = {
    period: pack.period, period_from: from, period_to: to, people: people.length,
    gross_pence: run.totals.gross_pence, last_month_gross_pence: lastGross,
    change_pence: lastGross != null ? run.totals.gross_pence - lastGross : null,
    gross_is_estimate: true, hours_sources: run.hours_sources,
    unpaid_hours: r2(people.reduce((a, p) => a + (p.unpaidHours || 0), 0)),
    sick_days: r2(people.reduce((a, p) => a + (p.sickDays || 0), 0)),
    sheet_bytes: bytes, to_look_at: S.flaggedCount(checks),
  };
  const files = [{ kind: 'payroll_sheet', label: `The bureau sheet (${people.length} people)`, name: fileName(pack), download: true, bytes }];
  return { summary, checks, files, fingerprint: fp };
}

function headline(pack) {
  const s = pack.summary_json || {};
  const ch = s.change_pence != null ? ` (${S.signedGbp(s.change_pence)} on last month)` : '';
  const look = s.to_look_at ? ` ${s.to_look_at} to look at.` : ' Nothing flagged.';
  return `${S.periodLabel(pack.period)} payroll sheet is drafted (${shortDate(s.period_from)} to ${shortDate(s.period_to)}): ${s.people} people, about ${S.gbp(s.gross_pence)} gross${ch}.${look}`;
}

function whenText(pack) { return `Tick it and the sheet is marked ready on ${S.niceDate(S.ymdOfDate(pack.send_on))}. Nothing is emailed to the bureau.`; }

/** The tick re-writes the file so the sheet on disk is exactly what was ticked. */
async function onApprove(db, pack) { await writeSheet(db, pack, await compute(db, pack.period)); }

async function send(db, pack) {
  const c = await compute(db, pack.period);
  const { sheet, bytes } = await writeSheet(db, pack, c);
  return { ok: true, sheet_ready: true, people: sheet.rows.length, bytes,
    emailed_bureau: false, email_bureau_asked: !!(pack.options && pack.options.email_bureau) };
}
function sentText(pack, r) {
  return `the sheet is ready (${r.people} people). Download it from Ready to sign off. Nothing has been emailed to the bureau.`
    + (r.email_bureau_asked ? ' (Emailing the bureau from Wren is not built yet.)' : '');
}

module.exports = { schedule, build, fingerprint, diff, diffText, headline, whenText, send, sentText, onApprove, range, filePath, fileName, DEFAULT_COLUMNS, DIR };
