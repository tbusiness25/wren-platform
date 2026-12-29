'use strict';
const C = require('./chance');

const DAY = 86400000;
const WD = ['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SHORT_DAYS = 3;           // a "short" spell: three working days or fewer
const WAVE_DAYS = 4;            // others who went off within four days either side …
const WAVE_OTHERS = 3;          // … three or more of them, and more than usual, is illness going round
const TEAM_MIN_SPELLS = 30;     // fewer than this and the team's own rate is not used as a yardstick
const SEASON_YEARS = 5;

const ymd = d => d.toISOString().slice(0, 10);
const addDays = (s, n) => ymd(new Date(Date.parse(s + 'T00:00:00Z') + n * DAY));
const isoDow = s => { const d = new Date(s + 'T00:00:00Z').getUTCDay(); return d === 0 ? 7 : d; };
const gap = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const nice = s => new Date(s + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const pl = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;

// ── what staff-patterns.js does not already load ────────────────────────────────────────────────────────────────
async function loadExtra(db, today, ids, protectedRe) {
  const q = async (sql, params) => { try { return (await db.query(sql, params)).rows; } catch (_) { return null; } };
  const from12m = addDays(today, -365);
  const [rooms, stages, rules, rtw, history, childSessions] = [
    await q(`SELECT s.id AS staff_id, s.room_id, COALESCE(NULLIF(r.display_name, ''), r.name) AS room, s.contract_start::text AS started
               FROM staff s LEFT JOIN rooms r ON r.id = s.room_id WHERE s.id = ANY($1::int[])`, [ids]),
    await q(`SELECT threshold, lookback_weeks, is_active FROM hr_warning_stages WHERE kind = 'bradford' ORDER BY threshold`, []),
    await q(`SELECT value FROM settings WHERE key = 'sickness_rtw_rules'`, []),
    await q(`SELECT a.staff_id, a.start_date::text AS s, COALESCE(a.end_date, a.start_date)::text AS e,
                    bool_or(f.manager_signed_at IS NOT NULL OR f.interview_at IS NOT NULL) AS held,
                    bool_or(f.self_filled_at IS NOT NULL OR f.staff_signed_at IS NOT NULL) AS theirs
               FROM absence_requests a LEFT JOIN return_to_work_forms f ON f.absence_request_id = a.id
              WHERE a.staff_id = ANY($1::int[]) AND lower(COALESCE(NULLIF(a.absence_type, ''), a.request_type)) LIKE 'sick%'
                AND COALESCE(a.status, '') NOT IN ('cancelled', 'withdrawn', 'rejected', 'declined', 'refused')
                AND COALESCE(a.end_date, a.start_date) BETWEEN $2::date AND $3::date - 1
              GROUP BY a.id, a.staff_id, a.start_date, a.end_date`, [ids, from12m, today]),
    // the team's sickness for the season: dates and staff id only, everyone who worked here, protected rows left out
    await q(`SELECT a.staff_id, a.start_date::text AS s, COALESCE(a.end_date, a.start_date)::text AS e FROM hr_absences a
              WHERE a.absence_type ILIKE 'sick%' AND a.start_date >= $1::date AND a.start_date <= $2::date
                AND NOT (COALESCE(a.reason, '') ~* $3)
                AND NOT EXISTS (SELECT 1 FROM staff_absence_protected p WHERE p.source = 'hr_absences' AND p.absence_id = a.id AND p.cleared_at IS NULL)
             UNION ALL
             SELECT r.staff_id, r.start_date::text, COALESCE(r.end_date, r.start_date)::text FROM absence_requests r
              WHERE lower(COALESCE(NULLIF(r.absence_type, ''), r.request_type)) LIKE 'sick%' AND r.start_date >= $1::date AND r.start_date <= $2::date
                AND COALESCE(r.status, '') NOT IN ('cancelled', 'withdrawn', 'rejected', 'declined', 'refused')
                AND NOT ((COALESCE(r.notes, '') || ' ' || COALESCE(r.report_note, '')) ~* $3)
                AND NOT EXISTS (SELECT 1 FROM staff_absence_protected p WHERE p.source = 'absence_requests' AND p.absence_id = r.id AND p.cleared_at IS NULL)`,
    [`${Number(today.slice(0, 4)) - SEASON_YEARS}-01-01`, today, protectedRe]),
    await q(`SELECT c.room_id, count(*)::int AS booked, count(*) FILTER (WHERE COALESCE(a.absent, false))::int AS away
               FROM attendance a JOIN children c ON c.id = a.child_id AND NOT COALESCE(c.is_demo, false)
              WHERE a.date > $1::date - 14 AND a.date <= $1::date AND (COALESCE(a.absent, false) OR a.sign_in_time IS NOT NULL)
                AND NOT (COALESCE(a.absent, false) AND COALESCE(a.absence_reason, '') ~* 'holiday|annual leave')
              GROUP BY 1`, [today]),
  ];
  let rule = { spells: 3, spells_weeks: 13 };
  try { const v = rules && rules[0] ? JSON.parse(rules[0].value) : null; if (v && v.spells) rule = { spells: Number(v.spells), spells_weeks: Number(v.spells_weeks) || 13 }; } catch (_) { /* the default */ }
  const roomBy = new Map((rooms || []).map(r => [r.staff_id, r]));
  const rtwBy = new Map();
  // one chat per illness: a run of one-day rows is one absence, and one written chat covers it
  for (const sp of mergeSpells(rtw || [])) {
    const mine = (rtw || []).filter(r => r.staff_id === sp.staff_id && r.s <= sp.end && r.e >= sp.start);
    if (!rtwBy.has(sp.staff_id)) rtwBy.set(sp.staff_id, []);
    rtwBy.get(sp.staff_id).push({ held: mine.some(r => r.held), theirs: mine.some(r => r.theirs) });
  }
  const START = require('./sickness-start'), first = START.floor('', today, await START.startDate(db)) || null;   // question 10: the score's fresh start
  return { scoresFrom: first, roomBy, stages: stages || [], rule, rtwBy, rtwKnown: !!rtw, history: history || [], childSessions: childSessions || [] };
}

// ── waves: weeks when several people were ill ───────────────────────────────────────────────────────────────────
/** Mark each sick spell with how many OTHER people went off sick within four days of it. */
function markWaves(all, today, from) {
  const starts = [];
  all.forEach(p => p.abs.spells.forEach(sp => { if (sp.sick) starts.push({ id: p.staff_id, d: sp.start }); }));
  const span = Math.max(1, gap(from, today) + 1);
  all.forEach(p => p.abs.spells.forEach(sp => {
    sp.others = new Set(starts.filter(x => x.id !== p.staff_id && Math.abs(gap(x.d, sp.start)) <= WAVE_DAYS).map(x => x.id)).size;
    const expected = starts.filter(x => x.id !== p.staff_id).length * (2 * WAVE_DAYS + 1) / span;
    sp.wave = !!sp.sick && sp.others >= WAVE_OTHERS && C.poissonTail(sp.others, expected) < 0.05;
  }));
}

/**
 * What the rest of the team's own spells look like: the fair yardstick for "how often would this happen anyway?"
 * Nobody counts for more than three spells, so one person with a strong pattern cannot make it look normal.
 */
function teamRates(all, exceptId) {
  const w = [0, 0, 0, 0, 0]; let brk = 0, n = 0, total = 0;
  for (const p of all) {
    if (p.staff_id === exceptId) continue;
    const sp = p.abs.spells.filter(s => !s.wave && s.len <= SHORT_DAYS);
    if (!sp.length) continue;
    n += sp.length;
    const each = Math.min(3, sp.length) / sp.length; total += Math.min(3, sp.length);
    sp.forEach(s => { w[isoDow(s.start) - 1] += each; if (s.next_to.length) brk += each; });
  }
  if (n < TEAM_MIN_SPELLS) return null;
  return { n, weekday: w.map(x => x / total), next_to_break: brk / total };
}

// ── the tests for one person: numbers and a chance figure, no verdict yet ───────────────────────────────────────
function personTests(p, all, today) {
  const a = p.abs, tests = [];
  const team = teamRates(all, p.staff_id);
  const usable = a.spells.filter(s => !s.wave);
  const short = usable.filter(s => s.len <= SHORT_DAYS);
  const word = usable.every(s => s.sick) ? 'sick spells' : 'spells of unplanned absence';

  if (short.length >= 4) {
    const by = [0, 0, 0, 0, 0]; short.forEach(s => { by[isoDow(s.start) - 1]++; });
    let best = null;
    by.forEach((k, w) => {
      if (k < 3 || !(a.weights.w[w] > 0)) return;
      const usual = Math.max(a.weights.w[w], team ? team.weekday[w] : 0);
      const P = C.binomTail(short.length, k, usual);
      if (!best || P < best.P) best = { w, k, usual, P };
    });
    // five weekdays were looked at to find the best one, so its chance is five times as large
    if (best) tests.push({ key: 'same_weekday', area: 'absence', p: Math.min(1, best.P * a.weights.w.filter(x => x > 0).length), k: best.k, n: short.length, usual: best.usual, dates: short.filter(s => isoDow(s.start) - 1 === best.w).map(s => s.start),
      label: `${best.k} of ${short.length} short ${word} started on ${WD[best.w]}; ${C.oneIn(best.usual)} would be usual` });
  }
  if (usable.length >= 3) {
    const k = usable.filter(s => s.next_to.length).length;
    const own = usable.reduce((x, s) => x + s.placement, 0) / usable.length;
    const usual = Math.max(own, team ? team.next_to_break : 0);
    if (k >= 3) {
      const kinds = {}; usable.forEach(s => s.next_to.forEach(x => { kinds[x] = (kinds[x] || 0) + 1; }));
      const top = Object.entries(kinds).sort((x, y) => y[1] - x[1]).map(x => x[0]).slice(0, 3).join(', ');
      tests.push({ key: 'next_to_break', area: 'absence', p: C.binomTail(usable.length, k, usual), k, n: usable.length, usual, dates: usable.filter(s => s.next_to.length).map(s => s.start),
        label: `${k} of ${usable.length} ${word} were next to a break (${top}); ${C.oneIn(usual)} would be usual` });
    }
  }
  if (usable.length && a.special.size) {
    const hit = usable.filter(s => s.days.some(d => a.special.has(d)));
    if (hit.length >= 1) {
      const lam = usable.reduce((x, s) => x + Math.min(1, a.special.size * s.len / Math.max(1, a.work_days)), 0);
      const r = hit.filter(s => s.days.some(d => a.refused.has(d))).length, ch = hit.length - r;
      const what = [r ? `${r} on a day they had asked for as leave and been refused` : '', ch ? `${ch} on a shift the rota had just changed` : ''].filter(Boolean).join(', ');
      // once is a coincidence anybody can have, so a single one is shown but never stands out
      tests.push({ key: 'after_change', area: 'absence', p: hit.length >= 2 ? C.poissonTail(hit.length, lam) : Math.max(0.051, C.poissonTail(1, lam)), k: hit.length, n: usable.length, usual: lam / usable.length, dates: hit.map(s => s.start),
        label: `${hit.length} of ${usable.length} ${word} fell on a changed or refused day (${what}); by chance ${C.byChance(lam)}` });
    }
  }
  const d28 = addDays(today, -28), d182 = addDays(today, -182);
  const now = usable.filter(s => s.start >= d28).length, before = usable.filter(s => s.start >= d182 && s.start < d28).length;
  if (now >= 2) {
    const lam = Math.max(0.2, before / 22 * 4);
    tests.push({ key: 'absence_up', area: 'absence', p: C.poissonTail(now, lam), k: now, n: now + before, usual: lam, dates: usable.filter(s => s.start >= d28).map(s => s.start),
      label: `${now} separate ${word} in the last 4 weeks (usually ${C.byChance(lam)} in 4 weeks)` });
  }
  tests.forEach(t => { t.staff_id = p.staff_id; });
  return tests;
}

/** Two people whose spells overlap more than luck explains. Whole spells are compared, and wave weeks are left out. */
function pairTests(all, today, from) {
  const out = [];
  const W = Math.max(1, Math.round((gap(from, today) + 1) * 5 / 7));
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
    const A = all[i].abs.spells.filter(s => !s.wave), B = all[j].abs.spells.filter(s => !s.wave);
    if (A.length < 3 || B.length < 3) continue;
    let lam = 0;
    const pairs = [];
    A.forEach((x, xi) => B.forEach((y, yi) => {
      lam += Math.min(1, (x.len + y.len - 1) / W);
      if (x.days.some(d => y.days.includes(d))) pairs.push([xi, yi]);
    }));
    const k = Math.min(new Set(pairs.map(z => z[0])).size, new Set(pairs.map(z => z[1])).size);
    if (k < 2) continue;
    out.push({ key: 'off_together', a: all[i].staff_id, b: all[j].staff_id, k, lam, p: k >= 3 ? C.poissonTail(k, lam) : Math.max(0.051, C.poissonTail(k, lam)) });
  }
  return out;
}

// ── what a manager reads, in the order they read it ─────────────────────────────────────────────────────────────
/** Everything that might make the pattern mean nothing. Always at least one line. */
function innocent(p, X, today) {
  const a = p.abs, out = [], n = a.spells.length;
  const waves = a.spells.filter(s => s.wave).length;
  if (n && n < 4) out.push(`Only ${pl(n, 'spell')} in 12 months. That is too few to say anything about a pattern.`);
  if (waves) out.push(`${waves} of the ${pl(n, 'spell')} came in a week when several other people were ill too. Illness was going round, so ${waves === 1 ? 'it is' : 'they are'} left out of the pattern checks.`);
  if (a.left_out_protected) out.push(`${pl(a.left_out_protected, 'absence')} left out of every count: disability, pregnancy, a medical appointment, dependants' or family leave.`);
  if (a.left_out_compassionate) out.push(`${pl(a.left_out_compassionate, 'compassionate or bereavement absence')} left out too.`);
  const nWork = a.weights.w.filter(x => x > 0).length;
  if (n && a.weights.from !== 'even' && nWork < 5) out.push(`They work ${pl(nWork, 'day')} a week, so most of their days are next to a day off anyway.`);
  if (n) out.push(`Nobody may have asked yet whether any of this was linked to a disability, a pregnancy, a long-term condition or looking after someone. If it was, mark it protected and it leaves the counts.`);
  if (n) out.push('Illness that starts at a weekend shows up as a Monday, and more than two in five working days are next to a weekend.');
  const st = (X.roomBy.get(p.staff_id) || {}).started;
  if (n && st && gap(st, today) < 365) out.push('They have been here less than a year. New staff in nurseries catch more in their first year.');
  return out;
}

/** The return-to-work chats the policy asks for after every absence. Missing ones are the nursery's to put right. */
function rtwState(p, X) {
  const rows = X.rtwBy.get(p.staff_id) || [];
  const held = rows.filter(r => r.held).length, half = rows.filter(r => !r.held && r.theirs).length;
  return { known: X.rtwKnown, absences: rows.length, held, waiting_for_us: half, missing: rows.length - held - half };
}

/** Which of OUR policy's review points this record has reached. Sickness only, protected absence already out. */
function policyPoints(p, X) {
  const use = X.stages.filter(s => s.is_active).length ? X.stages.filter(s => s.is_active) : X.stages;
  const sick = p.abs.spells.filter(s => s.sick && (!X.scoresFrom || s.start >= X.scoresFrom));
  const S = sick.length, Dd = sick.reduce((n, s) => n + s.len, 0), score = S * S * Dd;
  const points = use.map((s, i) => ({ n: i + 1, score: Number(s.threshold), reached: score >= Number(s.threshold) }));
  const reached = points.filter(x => x.reached).length;
  return { score, spells: S, days: Dd, points, reached, of: points.length, next: (points.find(x => !x.reached) || {}).score || null, in_use: X.stages.some(s => s.is_active) };
}

function shortRepeats(p, X, today) {
  const from = addDays(today, -7 * X.rule.spells_weeks);
  const k = p.abs.spells.filter(s => s.start >= from && s.len <= SHORT_DAYS && s.sick && !s.wave).length;
  return { count: k, weeks: X.rule.spells_weeks, at: X.rule.spells, reached: k >= X.rule.spells };
}

const OPENERS = [
  'How are you feeling now, and is there anything we should know to make coming back easier?',
  'Is anything here making it harder: the room, the hours, the lifting, the journey?',
  'Would a change help, even a small one or for a short while?',
];

function finish(p, X, tests, today) {
  const a = p.abs;
  const mine = tests.filter(t => t.staff_id === p.staff_id);
  const policy = policyPoints(p, X), rtw = rtwState(p, X), repeats = shortRepeats(p, X, today);
  const steps = [];
  if (a.spells.length && (mine.some(t => t.stands_out) || policy.reached || repeats.reached || rtw.missing || rtw.waiting_for_us)) {
    steps.push('Have a relaxed, private conversation: ask how they are and what would help. Listen before you look at any numbers.');
    if (rtw.missing || rtw.waiting_for_us) steps.push(`Our policy asks for a short return-to-work chat after every absence. ${rtw.missing + rtw.waiting_for_us} of ${rtw.absences} in the last 12 months ${rtw.missing + rtw.waiting_for_us === 1 ? 'has' : 'have'} none written down. That is ours to put right, not theirs.`);
    if (repeats.reached) steps.push(`${repeats.count} short spells in ${repeats.weeks} weeks is the point (${repeats.at} or more) where our policy offers a longer return-to-work conversation.`);
    if (policy.reached) steps.push(`The record has reached review point ${policy.reached} of ${policy.of} in our absence policy (Bradford factor ${policy.score}; the point is ${policy.points[policy.reached - 1].score}). The policy calls that a prompt to read the record and talk. It is never an automatic decision. Read the dates and ask about protected reasons first.`);
  }
  return {
    innocent: innocent(p, X, today),
    spells: [...a.spells].reverse().map(s => ({ start: s.start, end: s.end, days: s.len, kind: s.sick ? 'sick' : 'other', next_to: s.next_to, several_off: s.wave, refused_day: s.days.some(d => a.refused.has(d)) })),
    stands_out: mine.filter(t => t.stands_out).map(t => ({ key: t.key, label: t.label, p: t.p, once_in: onceIn(t.p), dates: t.dates || [] })),
    could_be_chance: mine.filter(t => !t.stands_out).map(t => ({ key: t.key, label: t.label, p: t.p })),
    policy, rtw, short_repeats: repeats, steps, openers: steps.length ? OPENERS : [],
  };
}
const onceIn = p => (p < 0.001 ? 'less than 1 in 1,000' : `about 1 in ${Math.round(1 / p)}`);

// ── the team: the season, the rooms, the chats. No names anywhere in it ─────────────────────────────────────────
function mergeSpells(rows) {
  const days = new Map();
  rows.forEach(r => {
    if (!days.has(r.staff_id)) days.set(r.staff_id, new Set());
    for (let d = r.s, i = 0; d <= (r.e < r.s ? r.s : r.e) && i < 200; d = addDays(d, 1), i++) if (isoDow(d) <= 5) days.get(r.staff_id).add(d);
  });
  const out = [];
  for (const [id, set] of days) {
    let last = null;
    for (const d of [...set].sort()) {
      let nx = last && addDays(last.end, 1); while (nx && isoDow(nx) > 5) nx = addDays(nx, 1);
      if (last && nx === d) last.end = d; else out.push(last = { staff_id: id, start: d, end: d });
    }
  }
  return out;
}

function season(X, today) {
  const spells = mergeSpells(X.history);
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7)), dom = today.slice(8, 10);
  const inYear = yy => spells.filter(s => s.start.startsWith(String(yy)));
  // a year counts only if it was really being written down: six spells or more, in four different months or more
  const years = []; for (let yy = y - SEASON_YEARS; yy < y; yy++) { const l = inYear(yy); if (l.length >= 6 && new Set(l.map(s => s.start.slice(5, 7))).size >= 4) years.push(yy); }
  const count = (yy, mm, toDay) => spells.filter(s => s.start.startsWith(`${yy}-${String(mm).padStart(2, '0')}`) && (!toDay || s.start.slice(8, 10) <= toDay)).length;
  const now = count(y, m, dom);
  if (years.length < 2) return { enough: false, now, month: MONTHS[m - 1] };
  const same = years.map(yy => count(yy, m, dom)), usual = same.reduce((a, b) => a + b, 0) / same.length;
  const byMonth = MONTHS.map((name, i) => ({ month: name, usual: Math.round(years.reduce((a, yy) => a + count(yy, i + 1), 0) / years.length * 10) / 10 }));
  const next = byMonth[m % 12];
  const p = C.poissonTail(now, Math.max(0.5, usual));
  const verdict = now > usual && p < 0.05 ? 'more' : 'usual';
  return { enough: true, month: MONTHS[m - 1], now, usual: Math.round(usual * 10) / 10, low: Math.min(...same), high: Math.max(...same), years: years.length, p, verdict, by_month: byMonth,
    next_month: next,
    text: `${pl(now, 'spell')} of sickness started so far this ${MONTHS[m - 1]}. By this date in the last ${years.length} years it was between ${Math.min(...same)} and ${Math.max(...same)}. ${verdict === 'more' ? 'That is more than the time of year explains.' : 'That is ordinary for the time of year.'} ${next.month} usually brings about ${Math.round(next.usual)}.` };
}

function rooms(all, X, today) {
  const from = addDays(today, -28), by = new Map();
  all.forEach(p => {
    const r = X.roomBy.get(p.staff_id); if (!r || r.room_id == null) return;
    const g = by.get(r.room_id) || by.set(r.room_id, { room_id: r.room_id, room: r.room, staff: 0, off: 0 }).get(r.room_id);
    g.staff++; if (p.abs.spells.some(s => s.sick && s.end >= from)) g.off++;
  });
  const kids = new Map(X.childSessions.map(r => [r.room_id, r]));
  const list = [...by.values()];
  const tot = (f, not) => list.filter(x => x !== not).reduce((a, x) => a + f(x), 0);
  return list.map(g => {
    const rs = tot(x => x.staff, g), ro = tot(x => x.off, g);
    const k = kids.get(g.room_id) || { booked: 0, away: 0 };
    const kb = X.childSessions.filter(r => r.room_id !== g.room_id).reduce((a, r) => a + r.booked, 0), ka = X.childSessions.filter(r => r.room_id !== g.room_id).reduce((a, r) => a + r.away, 0);
    const pStaff = C.fisherTail(g.off, g.staff, ro, rs), pKids = C.fisherTail(k.away, k.booked, ka, kb);
    const going = (g.off >= 2 && pStaff < 0.05) || (k.away >= 5 && pKids < 0.02);
    return { room_id: g.room_id, room: g.room, staff: g.staff, staff_off: g.off, children_away: k.away, children_booked: k.booked, rest_away: ka, rest_booked: kb, p_staff: pStaff, p_children: pKids, going_round: going,
      text: `${g.off} of ${g.staff} staff off sick in the last 4 weeks; children missed ${k.away} of ${k.booked} sessions in 2 weeks${kb ? ` (${ka} of ${kb} in the other rooms)` : ''}. ${going ? 'More than the rest of the nursery: something may be going round this room.' : 'In line with the rest of the nursery, or too few to say.'}` };
  }).sort((a, b) => b.going_round - a.going_round || a.room_id - b.room_id);
}

function teamPicture(all, X, judged, today) {
  const r = all.map(p => rtwState(p, X)).reduce((a, x) => ({ absences: a.absences + x.absences, held: a.held + x.held, waiting: a.waiting + x.waiting_for_us, missing: a.missing + x.missing }), { absences: 0, held: 0, waiting: 0, missing: 0 });
  const waves = [];
  all.forEach(p => p.abs.spells.filter(s => s.wave).forEach(s => { waves.push(s.start); }));
  waves.sort();
  const weeks = []; waves.forEach(d => { const l = weeks[weeks.length - 1]; if (l && gap(l.to, d) <= WAVE_DAYS) { l.to = d; l.spells++; } else weeks.push({ from: d, to: d, spells: 1 }); });
  return {
    season: season(X, today), rooms: rooms(all, X, today),
    chats: { ...r, text: !X.rtwKnown ? null : (r.absences ? `${r.held} of ${pl(r.absences, 'sickness absence')} in the last 12 months ${r.held === 1 ? 'has' : 'have'} a return-to-work chat written down in Wren. Our policy asks for one after every absence, however short.` : 'No sickness absences to follow up.') },
    waves: weeks.map(w => ({ ...w, text: `${nice(w.from)}${w.to !== w.from ? ` to ${nice(w.to)}` : ''}: ${pl(w.spells, 'spell')} close together` })),
    checked: { ...judged, text: `${pl(judged.count, 'pattern check')} made across ${pl(all.length, 'person', 'people')}. Luck alone would make about ${judged.by_luck} of them look odd, so only the ones that would still be unusual after allowing for that are called a pattern.` },
  };
}

module.exports = { loadExtra, markWaves, teamRates, personTests, pairTests, finish, teamPicture, season, rooms, policyPoints, rtwState, shortRepeats, innocent, mergeSpells, onceIn, SHORT_DAYS, OPENERS };
