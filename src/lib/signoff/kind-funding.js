'use strict';
const S = require('./index');
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

function termId(period) {
  const m = /^term-(\d+)$/.exec(period || '');
  if (!m) throw new Error('funding period must be term-<id>');
  return Number(m[1]);
}
async function loadTerm(db, id) {
  const { rows } = await db.query('SELECT id, name, start_date, end_date, funding_eligible_date FROM funding_terms WHERE id=$1', [id]);
  if (!rows.length) throw new Error('funding term not found');
  return rows[0];
}
async function schedule(db, period, dates) {
  const t = await loadTerm(db, termId(period));
  const h = S.ymdOfDate(t.funding_eligible_date);
  return {
    title: `Funding headcount: ${t.name}`,
    draft_on: h ? S.workingDaysBefore(h, dates.funding_headcount.draft_working_days_before) : null,
    send_on: h,
  };
}
async function laCode(db) {
  const set = await S.getSetting(db, 'signoff_funding_la_code', '');
  if (set) return set;
  const { rows } = await db.query(`SELECT la_code FROM funding_portal_templates ORDER BY (la_code='ealing') DESC, id LIMIT 1`).catch(() => ({ rows: [] }));
  return rows.length ? rows[0].la_code : 'ealing';
}

/** The fill data, reduced to ids and numbers. */
function reduce(body) {
  const rates = body.rates || {};
  const children = (body.children || []).map(c => ({
    id: Number(c.id), group: c.portal_group || null, type: c.funding_type || null,
    uni: r2(c.universal_hours_week), ext: r2(c.extended_hours_week), total: r2(c.total_hours_week),
    weeks: r2(c.weeks_in_term), stretched: !!c.stretched_funding, declaration_signed: !!c.declaration_signed,
    code: c.thirty_hour_code ? true : false, code_expiry: c.thirty_hour_code_expiry || null,   // DD/MM/YYYY
  }));
  const excluded = (body.excluded || []).map(c => ({ id: Number(c.id), group: c.portal_group || null,
    reason: String(c.reason || '').replace(/[^0-9A-Za-z ,.:\-()/]/g, '').slice(0, 120) }));
  return { children, excluded, rates };
}
/** Ealing claims month by month: the claim month is the headcount date's month (the term's first month without one). */
function claimMonth(term) {
  return (S.ymdOfDate(term.funding_eligible_date) || S.ymdOfDate(term.start_date) || '').slice(0, 7) || null;
}
async function fillData(db, tId, month) {
  const fp = require('../../routes/funding-portal');
  const owner = await S.staffUser(db, (await S.ownerIds(db))[0]);
  const r = await S.callRoute(fp, 'get', '/data-for-submission', { query: { la_code: await laCode(db), term_id: String(tId), ...(month ? { month } : {}) }, user: { ...owner, _signoff_internal: true } });
  if (r.status >= 400) throw new Error('funding data refused: ' + ((r.body && r.body.error) || r.status));
  return reduce(r.body || {});
}
function fpOf(children) {
  const detail = {};
  // Who is claimed, their age group and their weekly hours. The number of weeks is not part of
  // the tick: it follows whichever claim month the portal is being filled for.
  for (const c of children) detail[c.id] = { g: c.group, u: c.uni, e: c.ext, t: c.total };
  return { hash: S.sha(children.map(c => [c.id, c.group, c.uni, c.ext, c.total].join(':')).sort().join('\n')), detail };
}
async function fingerprint(db, pack) {
  const tId = termId(pack.period);
  return fpOf((await fillData(db, tId, claimMonth(await loadTerm(db, tId)))).children);
}
function diff(a, b) {
  const out = { changed: [], added: [], removed: [] };
  for (const id of Object.keys(b)) {
    if (!a[id]) out.added.push({ id: Number(id), hours_week: b[id].t });
    else if (JSON.stringify(a[id]) !== JSON.stringify(b[id])) out.changed.push({ id: Number(id), from_hours_week: a[id].t, to_hours_week: b[id].t, from_group: a[id].g, to_group: b[id].g });
  }
  for (const id of Object.keys(a)) if (!b[id]) out.removed.push({ id: Number(id), hours_week: a[id].t });
  return out;
}
function diffText(h) {
  const bits = [];
  if (h.changed.length) bits.push('Hours changed: ' + h.changed.map(x => `child ${x.id} ${x.from_hours_week} → ${x.to_hours_week} h a week`).join(', ') + '.');
  if (h.added.length) bits.push('New on the claim: ' + h.added.map(x => `child ${x.id} (${x.hours_week} h)`).join(', ') + '.');
  if (h.removed.length) bits.push('No longer on the claim: ' + h.removed.map(x => `child ${x.id}`).join(', ') + '.');
  return bits.join(' ') || 'The claim changed.';
}
function dmyToYmd(s) { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s || ''); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; }

async function build(db, pack, ctx = {}) {
  const tId = termId(pack.period);
  const term = await loadTerm(db, tId);
  const start = S.ymdOfDate(term.start_date), end = S.ymdOfDate(term.end_date), head = S.ymdOfDate(term.funding_eligible_date);
  const today = S.londonYmd(ctx.now);
  const month = claimMonth(term);
  const { children, excluded, rates } = await fillData(db, tId, month);
  const ids = children.map(c => c.id);
  const checks = [];

  // Expected £: hours a week × weeks × the council's hourly rate for the age group
  let hours = 0, pence = 0, noRate = 0, weekly = 0;
  const weeksSet = new Set();
  const byGroup = {};
  for (const c of children) {
    const h = r2(c.total * c.weeks);
    hours += h; weekly += c.total; if (c.total) weeksSet.add(c.weeks);
    const rate = c.group && rates[c.group] != null ? Number(rates[c.group]) : null;
    if (rate == null) noRate++; else pence += Math.round(h * rate * 100);
    const g = byGroup[c.group || 'unknown'] = byGroup[c.group || 'unknown'] || { children: 0, hours: 0 };
    g.children++; g.hours = r2(g.hours + h);
  }

  // The claim against attendance: the last four weeks on the register
  const from = S.addDays(today < end ? today : end, -28), to = today < end ? today : end;
  let attItems = [], attNote = '';
  if (to <= start) attNote = 'The term has not started, so there is no attendance to compare yet.';
  else if (ids.length) {
    const { rows } = await db.query(
      `SELECT child_id, count(DISTINCT date)::int AS days,
              COALESCE(sum(EXTRACT(EPOCH FROM (sign_out_time - sign_in_time))/3600.0) FILTER (WHERE sign_out_time > sign_in_time), 0)::float AS hours
         FROM attendance
        WHERE child_id = ANY($1::int[]) AND date >= $2::date AND date < $3::date AND COALESCE(absent,false)=false
        GROUP BY child_id`, [ids, from > start ? from : start, to]);
    const att = new Map(rows.map(r => [r.child_id, r]));
    const span = Math.max(1, S.daysBetween(from > start ? from : start, to) / 7);
    for (const c of children) {
      if (!c.total) continue;
      const a = att.get(c.id);
      if (!a || !a.days) { attItems.push({ type: 'child', id: c.id, note: `claiming ${c.total} h a week; not signed in once in the last four weeks` }); continue; }
      const perWeek = r2(a.hours / span);
      // a stretched child's weekly figure is already spread over the year, so it compares like for like
      if (a.hours > 0 && perWeek + 1 < c.total) attItems.push({ type: 'child', id: c.id, note: `claiming ${c.total} h a week; attended about ${perWeek} h a week over the last four weeks` });
    }
    attNote = `${S.niceDate(from > start ? from : start)} to ${S.niceDate(to)}. Holiday weeks and days off sick pull the average down: check before changing a claim.`;
  }
  checks.push({ key: 'attendance', label: 'Nobody is claimed for more hours than they attend', result: attItems.length ? 'flag' : 'pass', count: attItems.length, items: attItems, note: attNote });

  // Funding but no booking
  let noBooking = [];
  if (ids.length) {
    const { rows } = await db.query(
      `SELECT c.id FROM children c WHERE c.id = ANY($1::int[])
          AND NOT EXISTS (SELECT 1 FROM child_bookings b WHERE b.child_id=c.id AND b.is_active
                             AND (b.mon OR b.tue OR b.wed OR b.thu OR b.fri)
                             AND b.start_date <= $3::date AND (b.end_date IS NULL OR b.end_date >= $2::date))`, [ids, start, end]);
    noBooking = rows.map(r => ({ type: 'child', id: r.id, note: 'funding on the claim but no booking in this term' }));
  }
  checks.push({ key: 'no_booking', label: 'Every funded child has a booking', result: noBooking.length ? 'flag' : 'pass', count: noBooking.length, items: noBooking });

  // Eligibility codes
  const codeItems = [];
  for (const c of children) {
    const needs = c.ext > 0 || /working|extended|under_2/.test(String(c.type || ''));
    if (!needs) continue;
    const exp = dmyToYmd(c.code_expiry);
    if (!c.code) codeItems.push({ type: 'child', id: c.id, note: 'working-parent hours claimed but no eligibility code on file' });
    else if (!exp) codeItems.push({ type: 'child', id: c.id, note: 'eligibility code has no end date on file' });
    else if (exp < start) codeItems.push({ type: 'child', id: c.id, note: `eligibility code ended ${S.niceDate(exp)}, before the term starts` });
    else if (exp < end) codeItems.push({ type: 'child', id: c.id, info: exp >= (head || start), note: `eligibility code ends ${S.niceDate(exp)}, during the term: the family must reconfirm` });
  }
  const realCodes = codeItems.filter(i => !i.info);
  checks.push({ key: 'codes', label: 'Eligibility codes are in date', result: realCodes.length ? 'flag' : 'pass', count: realCodes.length, items: codeItems });

  const unsigned = children.filter(c => !c.declaration_signed).map(c => ({ type: 'child', id: c.id, note: 'no signed parent declaration for this term' }));
  checks.push({ key: 'declarations', label: 'Every family has signed the declaration', result: unsigned.length ? 'flag' : 'pass', count: unsigned.length, items: unsigned });
  checks.push({ key: 'excluded', label: 'Children left off the claim', result: 'info', count: 0,
    items: excluded.map(c => ({ type: 'child', id: c.id, info: true, note: 'left off: a leaver (see the funding page for the date and reason)' })),
    note: `${excluded.length} left off.` });
  // The same month, costed by the b524 forecast (the sum the "is the council's payment short?" watch uses).
  // Two engines, one claim: when they disagree by more than 5%, one of them is wrong about somebody.
  let forecast = null;
  try {
    const rows = await require('../accounts-store').fundingExpectedVsReceived(db, { year: Number(month.slice(0, 4)), month: Number(month.slice(5, 7)) });
    const m = (Array.isArray(rows) ? rows : []).find(x => Number(x.term_id) === tId);
    if (m) {
      forecast = { expected_pence: Number(m.expected_pence) || 0, children: m.children, weeks: Number(m.weeks), weeks_confirmed: !!m.weeks_confirmed,
        hours_week: r2((m.bands || []).reduce((a, b) => a + (Number(b.hours_week) || 0), 0)) };
      const gap = forecast.expected_pence ? Math.abs(pence - forecast.expected_pence) / forecast.expected_pence : (pence ? 1 : 0);
      checks.push({ key: 'forecast', label: 'The claim agrees with Wren\'s own funding forecast for the month', result: gap > 0.05 ? 'flag' : 'pass', count: gap > 0.05 ? 1 : 0, items: [],
        note: `The claim: ${children.length} children, ${r2(weekly)} h a week, ${S.gbp(pence)}. The forecast: ${forecast.children} children, ${forecast.hours_week} h a week over ${forecast.weeks} weeks${forecast.weeks_confirmed ? '' : ' (the council\'s week count is not confirmed)'}, ${S.gbp(forecast.expected_pence)}.` });
    }
  } catch (_) { /* no b524 tables on this copy: nothing to compare with */ }
  if (noRate) checks.push({ key: 'rates', label: 'The council\'s hourly rates are loaded', result: 'flag', count: noRate, items: [], note: `${noRate} children have no rate for their age group, so the expected £ leaves them out.` });
  if (!head) checks.push({ key: 'headcount_date', label: 'The term has a headcount date', result: 'flag', count: 1, items: [], note: 'No headcount date is recorded for this term (Funding dates), so this pack has no send date and no reminders.' });

  const summary = {
    period: pack.period, term_id: tId, headcount_date: head, children: children.length, hours: r2(hours),
    forecast, hours_week: r2(weekly), claim_month: month, claim_weeks: weeksSet.size === 1 ? [...weeksSet][0] : null,
    expected_pence: pence, rates_provisional: !!rates.provisional, by_group: byGroup, excluded: excluded.length,
    to_look_at: S.flaggedCount(checks),
  };
  const files = [{ kind: 'fill_data', label: `Ready for "Fill from Wren": ${children.length} children`, term_id: tId,
    children: children.map(c => ({ id: c.id, group: c.group, universal_hours_week: c.uni, extended_hours_week: c.ext, total_hours_week: c.total, weeks: c.weeks })) }];
  return { summary, checks, files, fingerprint: fpOf(children) };
}

function headline(pack) {
  const s = pack.summary_json || {};
  const look = s.to_look_at ? ` ${s.to_look_at} to look at.` : ' Nothing flagged.';
  const m = s.claim_month ? S.periodLabel(s.claim_month) : 'the claim month';
  return `${pack.title} is drafted: ${s.children} children, ${s.hours_week} funded hours a week; for ${m}${s.claim_weeks ? ` (${s.claim_weeks} weeks)` : ''} that is ${s.hours} hours, about ${S.gbp(s.expected_pence)} expected.${look}`;
}

function whenText(pack) { return `The headcount date is ${S.niceDate(S.ymdOfDate(pack.send_on))}. Tick it and "Fill from Wren" uses exactly this claim; Wren never presses Submit.`; }

/** Nothing is sent anywhere. The pack is marked ready for the extension; the portal's Submit stays a person's click. */
async function send(db, pack) {
  return { ok: true, ready_for_fill: true, children: Object.keys(pack.approved_detail || {}).length, portal_touched: false };
}
function sentText(pack, r) {
  return `today is the headcount date. The ticked claim (${r.children} children) is ready: open the council portal and press "Fill from Wren". Wren has not touched the portal; Save and Submit are yours.`;
}

/**
 * For the "Fill from Wren" response: is there a ticked pack for this term, and is what the
 * extension is about to type exactly what was ticked? `liveBody` is the handler's own response.
 */
async function tickStatus(db, tId, liveBody) {
  const pack = await S.findPack(db, 'funding_headcount', `term-${Number(tId)}`);
  if (!pack) return null;
  const live = fpOf(reduce(liveBody).children);
  const ticked = ['approved', 'done', 'sending'].includes(pack.status) || (pack.status === 'held' && !!pack.approved_fingerprint);
  return {
    pack_id: pack.id, status: pack.status, ticked,
    approved_at: pack.approved_at, approved_by: pack.approved_by,
    matches_tick: ticked ? live.hash === pack.approved_fingerprint : null,
    changed: ticked && live.hash !== pack.approved_fingerprint ? diff(pack.approved_detail || {}, live.detail) : null,
  };
}

module.exports = { schedule, build, fingerprint, diff, diffText, headline, whenText, send, sentText, tickStatus, reduce };
