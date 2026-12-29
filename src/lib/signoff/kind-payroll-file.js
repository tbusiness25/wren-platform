'use strict';
/**
 * b675 (30 Nov 2026) — sign-off pack "Payroll file": the monthly file for Paycheck, in Paycheck's own sheet.
 *
 *   period   'YYYY-MM' = the month the file is submitted in (payday is the 1st of the next month)
 *   covers   the day after the last file → the cut-off (settings.payroll_cutoff_day, default the 23rd)
 *   drafted  on the cut-off day, when settings.signoff_payroll_file_enabled is on
 *   the tick marks it READY TO UPLOAD. Nothing is emailed and nothing goes to Paycheck from here: the
 *   uploader (src/lib/paycheck-upload.js) is a separate, switched-off step that only takes a ticked pack.
 *
 * This is a different pack from b666's 'payroll' (an estimate sheet in guessed columns): that one is left
 * as it was, switched off.
 *
 * The pack row holds staff ids, hours, pence and dates. Names and pay rates live only in the file
 * (mode 600, under SIGNOFF_DIR) and reach the screen through the owner-only download.
 */
const fs = require('fs');
const path = require('path');
const S = require('./index');
const PF = require('../payroll-file');

const DIR = path.resolve(process.env.SIGNOFF_DIR || '/app/data/signoff');
const fileName = pack => `payroll-file-${pack.period}.xlsx`;
const filePath = pack => path.join(DIR, `pack-${Number(pack.id)}`, fileName(pack));
const pence = pounds => Math.round((Number(pounds) || 0) * 100);

async function schedule(db, period) {
  const per = await PF.resolvePeriod(db, period);
  return { title: `Payroll file: ${per.label}`, draft_on: per.submit_on || per.to, send_on: per.to };   // b760: drafted on the day it is due (a week before payday once payroll_period_end is set)
}

/** ctx.staffIds (tests only) keeps the file to those people. It is remembered on the pack so the tick and the send see the same file. */
function scope(pack, ctx) {
  const ids = (ctx && ctx.staffIds) || (pack.options && pack.options.staff_ids) || null;
  return Array.isArray(ids) && ids.length ? ids.map(Number) : null;
}
async function make(db, pack, ctx) {
  const per = await PF.resolvePeriod(db, pack.period);
  const model = await PF.compute(db, { from: per.from, to: per.to, payday: per.payday, staffIds: scope(pack, ctx) });
  return { per, model, sm: PF.sheetModel(model) };
}
/** One hash per person over exactly what their row says, so a held pack can name whose row moved. */
function fpOf(per, model, sm) {
  const detail = { from: per.from, to: per.to, people: model.people.length, rows: {}, hours: {} };
  model.people.forEach((p, i) => {
    const r = 2 + i;
    const row = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'M'].map(c => sm.cells[c + r] || null);
    detail.rows[p.id] = S.sha(JSON.stringify(row)).slice(0, 16);
    detail.hours[p.id] = p.net;
  });
  const order = model.people.map(p => p.id + ':' + detail.rows[p.id]).join('\n');
  return { hash: S.sha(`${per.from}|${per.to}\n${order}`), detail };
}
async function fingerprint(db, pack, ctx) { const m = await make(db, pack, ctx); return fpOf(m.per, m.model, m.sm); }

function diff(a, b) {
  const A = (a && a.rows) || {}, B = (b && b.rows) || {};
  const out = { changed: [], added: [], removed: [], dates: null };
  for (const id of Object.keys(B)) {
    if (!A[id]) out.added.push(Number(id));
    else if (A[id] !== B[id]) out.changed.push({ id: Number(id), was: ((a.hours || {})[id]) ?? null, now: ((b.hours || {})[id]) ?? null });
  }
  for (const id of Object.keys(A)) if (!B[id]) out.removed.push(Number(id));
  if (a && b && (a.from !== b.from || a.to !== b.to)) out.dates = { was: [a.from, a.to], now: [b.from, b.to] };
  return out;
}
function diffText(h) {
  const bits = [];
  if (h.dates) bits.push(`The dates moved from ${PF.periodLabel(h.dates.was[0], h.dates.was[1])} to ${PF.periodLabel(h.dates.now[0], h.dates.now[1])}.`);
  for (const c of h.changed || []) bits.push(c.was !== c.now ? `Staff ${c.id}: unpaid hours ${c.was ?? 0} → ${c.now ?? 0}.` : `Staff ${c.id}: their row changed (pay, hours a week or comments).`);
  if ((h.added || []).length) bits.push(`New on the file: staff ${h.added.join(', ')}.`);
  if ((h.removed || []).length) bits.push(`No longer on the file: staff ${h.removed.join(', ')}.`);
  return bits.join(' ') || 'The file changed.';
}

async function writeFile(pack, model) {
  const buf = await PF.render(model);
  const full = filePath(pack);
  fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
  try { fs.chmodSync(DIR, 0o700); } catch (_) {}
  fs.writeFileSync(full, buf, { mode: 0o600 });
  return { bytes: buf.length, sha256: require('crypto').createHash('sha256').update(buf).digest('hex') };
}

const itemText = i => `${i.label} ${i.from === i.to ? PF.shortDay(i.from) : PF.shortDay(i.from) + ' to ' + PF.shortDay(i.to)}: ${PF.r2(i.hours)} h`
  + (i.effect === 'unpaid' ? ' unpaid' : i.effect === 'extra' ? ' extra, to pay' : i.effect === 'statutory' ? ' (statutory pay: not deducted here)' : ' (paid: not deducted)')
  + (i.how ? ` (${i.how})` : '') + (i.straddles ? '; only the days inside this period are counted' : '');

async function build(db, pack, ctx = {}) {
  if (ctx.staffIds) {
    await db.query(`UPDATE signoff_packs SET options = COALESCE(options,'{}'::jsonb) || $2::jsonb WHERE id=$1`, [pack.id, JSON.stringify({ staff_ids: ctx.staffIds.map(Number) })]);
    pack = { ...pack, options: { ...(pack.options || {}), staff_ids: ctx.staffIds.map(Number) } };
  }
  const { per, model, sm } = await make(db, pack, ctx);
  const people = model.people;
  const checks = [];
  const staff = (p, note, info) => ({ type: 'staff', id: p.id, note, ...(info ? { info: true } : {}) });

  // The per-person breakdown: how each Unpaid Hours figure was reached.
  const moved = people.filter(p => p.net || p.items.some(i => i.effect === 'unpaid' || i.effect === 'extra' || i.effect === 'statutory'));
  checks.push({ key: 'breakdown', label: 'How each Unpaid Hours figure was reached', result: 'info', count: 0,
    items: moved.map(p => staff(p, `Column I = ${p.net} (${p.unpaidHours} h unpaid${p.extraHours ? ` less ${p.extraHours} h extra` : ''}`
      + (p.basis === 'hourly' ? `; column J ${S.signedGbp(pence(-p.net * p.hourly))}` : p.adjustment ? `; column J ${S.signedGbp(pence(p.adjustment))}` : '') + '). '
      + p.items.filter(i => i.effect !== 'paid').map(itemText).join('. ') + '.', true)),
    note: moved.length ? `${moved.length} of ${people.length} people have something in column I. Everyone else is on their usual pay.` : 'Nobody has unpaid or extra hours in this period.' });
  const paid = people.filter(p => p.items.some(i => i.effect === 'paid'));
  checks.push({ key: 'paid_leave', label: 'Paid time off in the period (nothing deducted)', result: 'info', count: 0,
    items: paid.map(p => staff(p, p.items.filter(i => i.effect === 'paid').map(itemText).join('. ') + '.', true)),
    note: 'Holiday, TOIL taken, public holidays and training are paid as usual.' });

  const zero = people.filter(p => p.items.some(i => i.effect === 'unpaid' && !(i.hours > 0)));
  checks.push({ key: 'no_hours', label: 'Every unpaid absence could be turned into hours', result: zero.length ? 'flag' : 'pass', count: zero.length,
    items: zero.map(p => staff(p, p.hasPattern || p.hoursWeek ? 'an unpaid absence falls only on days they do not work, so it counts as 0 hours: check the dates'
      : 'no working pattern and no weekly hours on their record, so their unpaid absence counts as 0 hours: add the hours by hand')) });
  const stat = people.filter(p => p.items.some(i => i.effect === 'statutory'));
  if (stat.length) checks.push({ key: 'statutory', label: 'Maternity or paternity leave in the period', result: 'flag', count: stat.length,
    items: stat.map(p => staff(p, 'on statutory leave: nothing is deducted in column I, and column L (SMP) is left for Paycheck. Check their row before you tick.')) });
  const salNoHours = people.filter(p => p.basis === 'salaried' && p.net && !p.hoursWeek);
  if (salNoHours.length) checks.push({ key: 'salaried_adjustment', label: 'Salaried people with unpaid hours have weekly hours to price them', result: 'flag', count: salNoHours.length,
    items: salNoHours.map(p => staff(p, `${p.net} unpaid hours but no weekly hours on their record, so column J is 0: work it out by hand`)) });
  const noNum = people.filter(p => !p.number);
  checks.push({ key: 'employee_number', label: 'Everyone has an employee number', result: noNum.length ? 'flag' : 'pass', count: noNum.length,
    items: noNum.map(p => staff(p, 'no payroll number on their record (Staff → their profile → Pay)')) });
  const noPay = people.filter(p => p.basis === 'unknown');
  checks.push({ key: 'pay_rate', label: 'Everyone has a pay rate and weekly hours', result: noPay.length ? 'flag' : 'pass', count: noPay.length,
    items: noPay.map(p => staff(p, 'no hourly rate with weekly hours, and no salary: columns E to J are blank on their row')) });
  const moves = people.filter(p => p.starter || p.leaver || p.startsSoon);
  checks.push({ key: 'starters_leavers', label: 'Starters and leavers', result: moves.length ? 'flag' : 'pass', count: moves.length,
    items: moves.map(p => staff(p, p.leaver ? `left ${S.niceDate(p.left)}` : p.starter ? `started ${S.niceDate(p.start)}` : `starts ${S.niceDate(p.start)}, before payday`)),
    note: moves.length ? 'Each is on their Comments cell. Paycheck need their starter or leaver details too.' : 'Nobody started or left in the period.' });
  const changed = people.filter(p => p.payChanges.length);
  checks.push({ key: 'pay_changes', label: 'Pay or hours changes in the period', result: changed.length ? 'flag' : 'pass', count: changed.length,
    items: changed.map(p => staff(p, p.payChanges.map(c => `${c.field === 'hours' ? 'hours a week' : c.field === 'hourly' ? 'hourly rate' : 'salary'} ${c.from} → ${c.to}, effective ${S.niceDate(c.effective)}`).join('; ')
      + '. If the effective date is wrong, correct it before you tick.')),
    note: changed.length ? 'The effective date is the day the change was entered in Wren unless someone corrected it.' : 'No changes recorded.' });
  if (model.pending.length) checks.push({ key: 'pending', label: 'Requests still waiting for a decision are not on the file', result: 'flag', count: model.pending.length,
    items: model.pending.map(p => ({ type: 'staff', id: p.id, note: `${p.n} request${p.n === 1 ? '' : 's'} in the period not yet approved or declined` })) });
  if (per.to > S.londonYmd(ctx.now)) checks.push({ key: 'early', label: 'The period has finished', result: 'flag', count: 1,
    items: [{ text: `The period runs to ${S.niceDate(per.to)}. Sickness after today is not known yet: press Check again on the day you submit.` }] });
  // ── b760 ──
  // Minimum wage, on the period's dates. Ids and a pass/fail only: no age, no date of birth.
  const below = people.filter(p => p.minWage && p.minWage.status === 'below');
  const cant = people.filter(p => p.minWage && p.minWage.status === 'cant_check' && p.basis !== 'unknown');
  checks.push({ key: 'min_wage', label: 'Everyone is paid at least the minimum wage for their age or apprenticeship', result: below.length || cant.length ? 'flag' : 'pass', count: below.length + cant.length,
    items: [...below.map(p => staff(p, p.minWage.message)), ...cant.map(p => staff(p, p.minWage.message))],
    note: below.length ? 'Put the rate right on their staff record (Pay or hours change from a date) before you tick.'
      : cant.length ? "Wren never passes someone it cannot check. Add the date of birth or the apprenticeship start date." : (model.rates && model.rates.lines ? model.rates.lines[model.rates.lines.length - 1] : '') });
  // Sickness: the hours are in column I, and Statutory Sick Pay is due from the first day. Said out loud, never a silent deduction.
  const sick = people.filter(p => p.sickHours > 0);
  if (sick.length) checks.push({ key: 'sick_pay', label: 'Sick hours, with Statutory Sick Pay due', result: 'info', count: 0,
    items: sick.map(p => staff(p, `${p.sickHours} sick hours in column I. Statutory Sick Pay estimate ${S.signedGbp(pence(p.sspEstimate)).replace(/^\+/, '')}: `
      + p.items.filter(i => i.ssp).map(i => `${PF.shortDay(i.from)}${i.from === i.to ? '' : ' to ' + PF.shortDay(i.to)} ${i.sspHow}`).join('; ') + '. Paycheck works out the real figure.', true)),
    note: 'Statutory Sick Pay has been due from the first day of sickness since 6 April 2026. Each Comments cell says "SSP due".' });
  const conf = people.filter(p => (p.confirm || []).length);
  if (conf.length) checks.push({ key: 'confirm_kinds', label: 'Leave the policy gives no pay rule for', result: 'flag', count: conf.length,
    items: conf.map(p => staff(p, p.confirm.map(c => `${c.label} ${PF.shortDay(c.from)}${c.from === c.to ? '' : ' to ' + PF.shortDay(c.to)}: ${c.hours} h ${c.effect === 'unpaid' ? 'taken off as unpaid' : 'paid in full (nothing taken off)'}`).join('; ') + '. Check that is what you want.')),
    note: 'Bereavement leave and jury service are paid in full; appointments and "other" absence are taken off as unpaid. Change the list in settings.payroll_file_unpaid_kinds.' });
  const split = people.filter(p => p.splitChange || p.partPeriod);
  if (split.length) checks.push({ key: 'pro_rata', label: 'Pay split part-way through the period', result: 'flag', count: split.length,
    items: split.map(p => staff(p, `The sheet shows the figure in force on the last day (column G ${S.signedGbp(pence(p.monthly)).replace(/^\+/, '')}). Split by the days each figure applied, this period's pay is ${S.signedGbp(pence(p.pay)).replace(/^\+/, '')}. `
      + p.payNotes.join(' '))),
    note: 'Paycheck applies the change from the date in the Comments cell. The split figure is what Staff → Payroll shows.' });

  checks.push({ key: 'template', label: "The sheet is Paycheck's template", result: 'pass', count: 0,
    note: `Formulas as on your sheet. Its totals row adds columns F and G for rows 2 to 13 only, and divides F and H by 19: kept as it is.`
      + (sm.shift ? ` There are ${people.length} people, more than the template's 19 rows, so the totals row is row ${sm.total}.` : '') });

  const { bytes, sha256 } = await writeFile(pack, model);
  const fp = fpOf(per, model, sm);
  const summary = {
    period: pack.period, period_from: per.from, period_to: per.to, period_label: per.label, payday: per.payday,
    from_basis: per.from_basis, cutoff_rule: per.cutoff_rule, people: people.length,
    people_with_hours: moved.length, unpaid_hours: PF.r2(people.reduce((n, p) => n + p.unpaidHours, 0)),
    extra_hours: PF.r2(people.reduce((n, p) => n + p.extraHours, 0)), net_hours: PF.r2(people.reduce((n, p) => n + p.net, 0)),
    adjustment_pence: pence(sm.cells['J' + sm.total].v), starters: people.filter(p => p.starter || p.startsSoon).length, leavers: people.filter(p => p.leaver).length,
    file_bytes: bytes, file_sha256: sha256, to_look_at: S.flaggedCount(checks),
  };
  const files = [{ kind: 'payroll_file', label: `the Paycheck file (${people.length} people)`, name: fileName(pack), download: true, bytes }];
  return { summary, checks, files, fingerprint: fp };
}

function headline(pack) {
  const s = pack.summary_json || {};
  const look = s.to_look_at ? ` ${s.to_look_at} to look at.` : ' Nothing flagged.';
  return `Payroll file for ${s.period_label || pack.period} is ready to check: ${s.people} people, ${s.unpaid_hours || 0} unpaid hours`
    + (s.extra_hours ? `, ${s.extra_hours} extra hours to pay` : '') + `, pay adjustment ${S.signedGbp(s.adjustment_pence || 0)}.${look}`;
}
function whenText() { return 'Tick it and it is marked ready to upload to Paycheck. Nothing is sent anywhere by the tick.'; }

/** The tick re-writes the file, so the file on disk is exactly what was ticked. */
async function onApprove(db, pack, ctx) { const m = await make(db, pack, ctx); await writeFile(pack, m.model); }

async function send(db, pack, ctx) {
  const m = await make(db, pack, ctx);
  const f = await writeFile(pack, m.model);
  return { ok: true, ready_to_upload: true, people: m.model.people.length, bytes: f.bytes, file_sha256: f.sha256, uploaded: false };
}
function sentText(pack, r) {
  return `the file is ready to upload to Paycheck (${r.people} people). Download it from Ready to sign off. Wren has not uploaded it.`;
}

module.exports = { schedule, build, fingerprint, diff, diffText, headline, whenText, send, sentText, onApprove, filePath, fileName, DIR, make, fpOf };
