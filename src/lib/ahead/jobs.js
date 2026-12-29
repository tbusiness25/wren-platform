'use strict';
/**
 * ahead/jobs.js (24 Dec 2026, night build "insight") — the office jobs Wren can see being done, and what "done" looks
 * like in the records. Reads only. Every checklist line is a COUNT: never a name, an amount or a word anybody wrote.
 *
 * A job:
 *   slug, title       the task's title when Ahead has to make one ("Send the January 2027 bills")
 *   does / thing      the words of the sentence: "You normally {does}" · "{Thing} not sent yet"
 *   area, owner, link, pages (the screens this job is done on, for "how long it took last time")
 *   rhythm            the slug of the same job in the management rhythm: its task is used, never a second one
 *   rings             settings that mean another part of Wren already reminds people: Ahead then never rings the bell
 *   over              true when nothing can be done after the date (the portal has shut)
 *   cycle, lead       days in a cycle; open days before the usual day at which Ahead starts to speak
 *   periods(db, ctx)  [{ key, label, anchor, done, deadline, started }] oldest first, past and next. `done` and
 *                     `anchor` are days; history offsets are done − anchor.
 *   steps(db, ctx, p) [{ text, ok, link }]  what is ready and what is missing, for the one that is next
 */
const S = require('../signoff');
const { addDays, daysBetween, parseYmd, ymdOf, pad } = S;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const label = (key) => { const [y, m] = key.split('-').map(Number); return `${MONTHS[m - 1]} ${y}`; };
const months = (today, back, on) => { const { y, m } = parseYmd(today), out = []; for (let i = -back; i <= on; i++) { const d = new Date(Date.UTC(y, m - 1 + i, 1)); out.push(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`); } return out; };
const n1 = async (db, sql, args) => Number((await db.query(sql, args)).rows[0].n) || 0;
const many = (n, one, more) => `${n} ${n === 1 ? one : (more || one + 's')}`;
const num = async (db, key, dflt) => { const v = parseInt(await S.getSetting(db, key, String(dflt)), 10); return Number.isFinite(v) ? v : dflt; };
const ACTIVE_CHILD = `COALESCE(c.is_active, true) AND NOT COALESCE(c.is_demo, false) AND c.erased_at IS NULL`;

/** Half terms from the term dates: [{ key, label, start, end, year, term, half }]. */
async function halves(db) {
  const { rows } = await db.query(`SELECT academic_year, term, half, start_date::text AS s, end_date::text AS e FROM school_terms ORDER BY start_date`);
  return rows.map(r => ({ key: `${r.academic_year}-${r.term}-${r.half}`, start: r.s, end: r.e, year: r.academic_year, term: r.term, half: Number(r.half) }));
}
async function terms(db) {
  const by = new Map();
  for (const h of await halves(db)) { const k = `${h.year}-${h.term}`, t = by.get(k) || { key: k, label: `${h.term.toLowerCase()} term`, start: h.start, end: h.end }; if (h.end > t.end) t.end = h.end; if (h.start < t.start) t.start = h.start; by.set(k, t); }
  return [...by.values()].sort((a, b) => (a.start < b.start ? -1 : 1));
}

const invoices = {
  slug: 'invoices', area: 'Money', owner: 'owner', link: '/invoices.html', rhythm: 'invoices-tick', rings: ['invoice_send_enabled'],
  pages: /invoice|\/money|fee-schedule|finance|signoff/i, cycle: 30, lead: 3,
  title: (p) => `Send the ${p.label} bills`, does: (p) => `send the ${p.label} bills`, thing: (p) => `the ${p.label} bills`,
  // a bill counts for its own month; the day it was done is the middle send date, once half as many are out as the month before
  async periods(db, ctx) {
    const keys = months(ctx.today, 13, 1);
    const { rows } = await db.query(
      `SELECT period_year || '-' || lpad(period_month::text, 2, '0') AS key, count(*)::int AS made, count(sent_at)::int AS sent,
              (percentile_disc(0.5) WITHIN GROUP (ORDER BY (sent_at AT TIME ZONE 'Europe/London')::date))::text AS day
         FROM invoices WHERE period_year IS NOT NULL AND period_month BETWEEN 1 AND 12 AND credit_note_for_id IS NULL AND COALESCE(source, '') NOT LIKE 'eylog%'
        GROUP BY 1`);
    const by = new Map(rows.map(r => [r.key, r])), usual = Math.max(0, ...rows.filter(r => keys.includes(r.key)).map(r => r.sent));
    return keys.map(key => { const r = by.get(key) || { made: 0, sent: 0 }; return { key, label: label(key), anchor: `${key}-01`, deadline: `${key}-01`, deadline_words: 'They are dated',
      done: r.sent && r.sent >= Math.max(1, usual / 2) ? r.day : null, started: r.made > 0, made: r.made, sent: r.sent, usual }; });
  },
  async steps(db, ctx, p) {
    const prev = months(p.anchor, 1, 0)[0], [y, m] = p.key.split('-').map(Number), [py, pm] = prev.split('-').map(Number);
    const none = await n1(db,
      `SELECT count(DISTINCT i.child_id)::int AS n FROM invoices i JOIN children c ON c.id = i.child_id AND ${ACTIVE_CHILD} AND (c.leave_date IS NULL OR c.leave_date >= make_date($3, $4, 1))
        WHERE i.period_year = $1 AND i.period_month = $2 AND i.credit_note_for_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM invoices n WHERE n.child_id = i.child_id AND n.period_year = $3 AND n.period_month = $4 AND n.credit_note_for_id IS NULL)`, [py, pm, y, m]);
    const out = [];
    if (p.made) out.push({ ok: true, text: `${many(p.made, 'bill')} made` });
    if (none) out.push({ ok: false, text: `${many(none, 'child', 'children')} billed last month ${none === 1 ? 'has' : 'have'} no ${MONTHS[m - 1]} bill yet`, link: '/invoices.html' });
    if (p.made > p.sent) out.push({ ok: false, text: `${many(p.made - p.sent, 'bill')} not sent yet`, link: '/invoices.html' });
    const unmatched = await n1(db, `SELECT count(*)::int AS n FROM bank_statement_lines WHERE amount_pence > 0 AND reconciled = false AND excluded_reason IS NULL`).catch(() => null);
    if (unmatched != null) out.push(unmatched ? { ok: false, text: `${many(unmatched, 'payment')} in the bank not matched to a family yet`, link: '/money.html' } : { ok: true, text: 'every bank payment is matched' });
    return out;
  },
};

const payroll = {
  slug: 'payroll', area: 'Staff & HR', owner: 'owner', link: '/admin/payroll', rhythm: 'payroll-tick', rings: [], pages: /payroll|timesheet|\/rota/i, cycle: 30, lead: 4,
  title: (p) => `Do the ${p.label} payroll`, does: (p) => `do the ${p.label} payroll`, thing: (p) => `the ${p.label} payroll`,
  async periods(db, ctx) {
    const P = require('../payroll-file');
    const { rows } = await db.query(`SELECT period_year || '-' || lpad(period_month::text, 2, '0') AS key, min((created_at AT TIME ZONE 'Europe/London')::date)::text AS day FROM payroll_runs GROUP BY 1`);
    const by = new Map(rows.map(r => [r.key, r.day])), out = [];
    for (const key of months(ctx.today, 13, 1)) { const { payday } = await P.paydayFor(db, key); const due = ctx.openOnOrBefore(payday); out.push({ key, label: label(key), anchor: payday, deadline: due, deadline_words: 'Pay day is', done: by.get(key) || null, started: false }); }
    return out;
  },
  async steps(db, ctx, p) {
    const from = `${p.key}-01`, to = p.deadline;
    const wks = await n1(db, `SELECT count(*)::int AS n FROM rota_weeks WHERE status = 'published' AND week_start BETWEEN date_trunc('week', $1::date)::date AND $2::date`, [from, to]);
    const all = await n1(db, `SELECT count(*)::int AS n FROM generate_series(date_trunc('week', $1::date), $2::date, '7 days')`, [from, to]);
    const waiting = await n1(db, `SELECT count(*)::int AS n FROM absence_requests WHERE status = 'pending' AND start_date <= $2::date AND COALESCE(end_date, start_date) >= $1::date`, [from, to]);
    return [
      wks >= all ? { ok: true, text: 'the rota is published for every week' } : { ok: false, text: `the rota is published for ${wks} of ${many(all, 'week')}`, link: '/rota.html' },
      waiting ? { ok: false, text: `${many(waiting, 'time off request')} still waiting for an answer`, link: '/staff/absence-mgmt.html' } : { ok: true, text: 'no time off request is waiting' },
    ];
  },
};

const headcount = {
  slug: 'headcount', area: 'Money', owner: 'owner', link: '/funding-claims.html', rhythm: 'funding-claim', rings: [], pages: /funding|stretch|claims/i, cycle: 25, lead: 5, over: true,
  title: (p) => `Send the ${p.label} funding claim on the council portal`, does: (p) => `send the ${p.label} funding claim`, thing: (p) => `the ${p.label} funding claim`,
  async periods(db, ctx) {
    const { rows } = await db.query(
      `SELECT DISTINCT ON (portal_opens, portal_closes) portal_opens::text AS o, portal_closes::text AS c FROM funding_claim_periods
        WHERE portal_opens IS NOT NULL AND portal_closes IS NOT NULL AND portal_closes BETWEEN $1::date - 400 AND $1::date + 60 ORDER BY portal_opens, portal_closes`, [ctx.today]);
    const { rows: subs } = await db.query(
      `SELECT DISTINCT (COALESCE(completed_at, attempted_at) AT TIME ZONE 'Europe/London')::date::text AS d FROM funding_portal_submissions WHERE status IN ('completed', 'complete', 'success', 'submitted', 'partial')`);
    return rows.map(r => ({ key: r.c, label: MONTHS[Number(r.c.slice(5, 7)) - 1], anchor: r.c, deadline: ctx.openOnOrBefore(r.c), deadline_words: 'The portal closes on', opens: r.o,
      done: subs.map(s => s.d).filter(d => d >= r.o && d <= r.c).sort().pop() || null, started: false }));
  },
  async steps(db, ctx, p) {
    const out = [p.opens <= ctx.today ? { ok: true, text: 'the portal is open' } : { ok: false, text: `the portal opens on ${S.niceDate(p.opens)}` }];
    const n = await n1(db, `SELECT count(DISTINCT f.child_id)::int AS n FROM child_funding f JOIN funding_terms t ON t.id = f.term_id AND t.is_current JOIN children c ON c.id = f.child_id AND ${ACTIVE_CHILD} WHERE f.funding_type <> 'none'`).catch(() => null);
    if (n) out.push({ ok: true, text: `${many(n, 'child', 'children')} on this term's funding list` });
    return out;
  },
};

const newsletter = {
  slug: 'newsletter', area: 'Children & families', owner: 'owner', link: '/newsletter.html', rhythm: 'newsletter-tick', rings: [], pages: /newsletter/i, cycle: 30, lead: 5,
  title: (p) => `Send the ${p.label} newsletter`, does: () => 'send the newsletter', thing: (p) => `the ${p.label} newsletter`,
  async periods(db, ctx) {
    const { rows } = await db.query(`SELECT to_char(sent_at AT TIME ZONE 'Europe/London', 'YYYY-MM') AS key, min((sent_at AT TIME ZONE 'Europe/London')::date)::text AS day FROM newsletters WHERE status = 'sent' AND sent_at IS NOT NULL GROUP BY 1`);
    const by = new Map(rows.map(r => [r.key, r.day]));
    return months(ctx.today, 13, 1).map(key => ({ key, label: label(key), anchor: `${key}-01`, deadline: null, done: by.get(key) || null, started: false }));
  },
  async steps(db, ctx) {
    const n = await n1(db, `SELECT count(*)::int AS n FROM newsletters WHERE status = 'draft' AND updated_at >= $1::date - 30`, [ctx.today]);
    return [n ? { ok: true, text: `${many(n, 'draft')} started in the last month` } : { ok: false, text: 'no draft started in the last month', link: '/newsletter.html' }];
  },
};

const reports = {
  slug: 'reports', area: 'Children & families', owner: 'deputy', link: '/reports.html', rhythm: 'termly-assessment', rings: [], pages: /report|termly/i, cycle: 80, lead: 10,
  title: (p) => `Finish the ${p.label} reports`, does: (p) => `finish the ${p.label} reports`, thing: (p) => `the ${p.label} reports`,
  // done when at least six in ten children on the books have this term's report
  async periods(db, ctx) {
    const kids = await n1(db, `SELECT count(*)::int AS n FROM children c WHERE ${ACTIVE_CHILD} AND (c.leave_date IS NULL OR c.leave_date >= $1::date) AND COALESCE(c.start_date, $1::date) <= $1::date`, [ctx.today]);
    const out = [];
    for (const t of await terms(db)) {
      if (t.end < addDays(ctx.today, -500) || t.start > addDays(ctx.today, 30)) continue;
      const { rows: [r] } = await db.query(
        `SELECT count(DISTINCT child_id)::int AS n, (percentile_disc(0.5) WITHIN GROUP (ORDER BY (created_at AT TIME ZONE 'Europe/London')::date))::text AS day
           FROM reports WHERE report_type IN ('termly_update', 'termly_progress') AND duplicate_of IS NULL AND (created_at AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date`, [t.start, addDays(t.end, 14)]);
      out.push({ key: t.key, label: t.label, anchor: t.end, deadline: ctx.openOnOrBefore(t.end), deadline_words: 'Term ends on', done: kids && r.n >= kids * 0.6 ? r.day : null, started: r.n > 0, made: r.n, kids });
    }
    return out;
  },
  async steps(db, ctx, p) { return [{ ok: p.made >= p.kids, text: `${p.made} of ${many(p.kids, 'child', 'children')} ${p.made === 1 ? 'has' : 'have'} a report this term`, link: '/reports.html' }]; },
};

const twoYear = {
  slug: 'two-year-checks', area: 'Children & families', owner: 'deputy', link: '/reports.html', rhythm: 'two-year-checks', rings: null, pages: /two-year|report/i, cycle: 80, lead: 10,
  title: (p) => `Two-year checks: who is due in the ${p.label}`, does: (p) => `do the two-year checks for the ${p.label}`, thing: (p) => `the two-year checks for the ${p.label}`,
  async due(db, today) {
    return n1(db, `SELECT count(*)::int AS n FROM children c WHERE ${ACTIVE_CHILD} AND (c.leave_date IS NULL OR c.leave_date >= $1::date) AND COALESCE(c.start_date, $1::date) <= $1::date
        AND c.date_of_birth <= $1::date - interval '24 months' AND c.date_of_birth > $1::date - interval '36 months' AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.child_id = c.id AND r.report_type = 'two_year_check')`, [today]);
  },
  async periods(db, ctx) {
    const left = await twoYear.due(db, ctx.today), out = [];
    for (const t of await terms(db)) {
      if (t.end < addDays(ctx.today, -500) || t.start > addDays(ctx.today, 30)) continue;
      const { rows: [r] } = await db.query(`SELECT max((created_at AT TIME ZONE 'Europe/London')::date)::text AS day FROM reports WHERE report_type = 'two_year_check' AND (created_at AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date`, [t.start, t.end]);
      const now = t.start <= ctx.today && ctx.today <= t.end;
      out.push({ key: t.key, label: t.label, anchor: t.end, deadline: null, done: now ? (left ? null : (r.day || ctx.today)) : r.day, started: !!r.day, left });
    }
    return out;
  },
  async steps(db, ctx, p) { return p.left ? [{ ok: false, text: `${many(p.left, 'child', 'children')} aged two ${p.left === 1 ? 'has' : 'have'} no check yet`, link: '/reports.html' }] : []; },
};

const menus = {
  slug: 'menus', area: 'Admin', owner: 'owner', link: '/kitchen.html', rhythm: null, rings: [], pages: /menu|kitchen/i, cycle: null, lead: 15,
  title: (p) => `Plan the menus from ${p.label}`, does: () => 'plan the menus', thing: (p) => `menus from ${p.label}`,
  // the period is the day the planned menus run out: planning more moves it, and the old one is finished
  async periods(db, ctx) {
    const { rows: [r] } = await db.query(`SELECT max(w)::text AS w FROM (SELECT week_start_date AS w FROM menu_plans GROUP BY 1 HAVING count(*) >= 5) x`);
    if (!r.w) return [];
    const out = addDays(r.w, 7);
    return [{ key: out, label: S.niceDate(out), anchor: out, deadline: out, deadline_words: 'The planned menus run out on', done: null, started: false, runs_out: true }];
  },
  async steps() { return []; },
};

const termStart = {
  slug: 'term-start', area: 'Children & families', owner: 'admissions', link: '/admissions/index.html', rhythm: null, rings: [], pages: /admission|planning|rota/i, cycle: null, lead: 8, over: true,
  title: (p) => `Get ready for the new half term on ${p.label}`, does: () => 'get ready for the new half term', thing: (p) => `getting ready for ${p.label}`,
  async periods(db, ctx) {
    const out = [];
    for (const h of await halves(db)) {
      if (h.start < ctx.today || h.start > addDays(ctx.today, 60)) continue;
      const p = { key: h.key, label: S.niceDate(h.start), anchor: h.start, deadline: h.start, deadline_words: 'It starts on', started: false, checklist: true };
      if (daysBetween(ctx.today, h.start) <= 21) { p.checks = await termStart.checks(db, h.start); p.done = p.checks.every(s => s.ok) ? ctx.today : null; } else p.done = null;
      out.push(p);
    }
    return out;
  },
  async checks(db, start) {
    const NEW = `FROM children c WHERE ${ACTIVE_CHILD} AND c.start_date BETWEEN $1::date - 3 AND $1::date + 14`, args = [start];
    const news = await n1(db, `SELECT count(*)::int AS n ${NEW}`, args), out = [];
    if (!news) out.push({ ok: true, text: 'no child starts in the first two weeks' });
    else {
      out.push({ ok: true, text: `${many(news, 'child', 'children')} ${news === 1 ? 'starts' : 'start'} in the first two weeks` });
      const ask = async (extra, words, link) => { const n = await n1(db, `SELECT count(*)::int AS n ${NEW} AND ${extra}`, args); if (n) out.push({ ok: false, text: `${n} of them ${words(n)}`, link }); };
      await ask('c.room_id IS NULL', (n) => `${n === 1 ? 'has' : 'have'} no room`, '/admin/children');
      await ask('c.key_person_id IS NULL', (n) => `${n === 1 ? 'has' : 'have'} no key person`, '/admin/children');
      await ask(`NOT EXISTS (SELECT 1 FROM child_bookings b WHERE b.child_id = c.id AND b.is_active AND COALESCE(b.end_date, DATE '2100-01-01') >= c.start_date)`, (n) => `${n === 1 ? 'has' : 'have'} no booked days`, '/admin/children');
    }
    const rota = await n1(db, `SELECT count(*)::int AS n FROM rota_weeks WHERE status = 'published' AND week_start = date_trunc('week', $1::date)::date`, args);
    out.push(rota ? { ok: true, text: 'the first week\'s rota is published' } : { ok: false, text: 'the first week\'s rota is not published', link: '/rota.html' });
    const menu = await n1(db, `SELECT count(*)::int AS n FROM menu_plans WHERE week_start_date = date_trunc('week', $1::date)::date`, args);
    out.push(menu ? { ok: true, text: 'the first week\'s menu is planned' } : { ok: false, text: 'the first week\'s menu is not planned', link: '/kitchen.html' });
    return out;
  },
  async steps(db, ctx, p) { return p.checks || termStart.checks(db, p.anchor); },
};

const bank = {
  slug: 'bank-matching', area: 'Money', owner: 'owner', link: '/money.html', rhythm: 'reconcile-weekly', rings: [], pages: /money|bank|finance/i, cycle: 5, lead: 0, keep: 10,
  title: () => 'Match this week\'s bank payments', does: () => 'match the bank payments', thing: () => 'this week\'s bank payments',
  async periods(db, ctx) {
    const mon = ctx.mondayOf(ctx.today);
    const { rows } = await db.query(
      `SELECT date_trunc('week', d)::date::text AS wk, min(d)::text AS day FROM (SELECT DISTINCT (created_at AT TIME ZONE 'Europe/London')::date AS d FROM reconciliation_audit
          WHERE actor_id IS NOT NULL AND event_type IN ('manual_match', 'split_match', 'deposit_recorded', 'line_removed', 'rejected', 'match_undone')) x WHERE d >= $1::date - 84 AND EXTRACT(ISODOW FROM d) < 6 GROUP BY 1`, [mon]);
    const by = new Map(rows.map(r => [r.wk, r.day])), out = [];
    for (let w = addDays(mon, -84); w <= mon; w = addDays(w, 7)) out.push({ key: w, label: `the week of ${S.niceDate(w)}`, anchor: w, deadline: null, done: by.get(w) || null, started: false });
    return out;
  },
  async steps(db) {
    const n = await n1(db, `SELECT count(*)::int AS n FROM bank_statement_lines WHERE amount_pence > 0 AND reconciled = false AND excluded_reason IS NULL`);
    return [n ? { ok: false, text: `${many(n, 'payment')} not matched yet`, link: '/money.html' } : { ok: true, text: 'every payment is matched' }];
  },
};

/**
 * What else the office works on, for "Wren has noticed" (nothing is asked of anybody from these). Only kinds of record
 * listed here are ever named; anything else in the log is left out. key = audit_log.entity_type.
 */
const WORK = [
  { slug: 'kitchen', name: 'the kitchen pages', kinds: ['kitchen'] }, { slug: 'money', name: 'money', kinds: ['finance', 'invoice', 'invoices', 'payment', 'payments'] },
  { slug: 'enquiries', name: 'enquiries', kinds: ['enquiry', 'enquiries', 'admissions-contacts', 'contacts', 'viewings'] }, { slug: 'places', name: 'the occupancy planner', kinds: ['occupancy-v2', 'occupancy-sandbox', 'occupancy'] },
  { slug: 'children', name: 'children\'s records', kinds: ['child', 'children', 'bookings'] }, { slug: 'staff', name: 'staff records', kinds: ['staff'] }, { slug: 'rota', name: 'the rota', kinds: ['rota', 'rota_week', 'rota_shift'] },
  { slug: 'attendance', name: 'the register', kinds: ['attendance', 'room-headcounts'] }, { slug: 'observations', name: 'observations', kinds: ['observation', 'observations'] },
  { slug: 'supervisions', name: 'supervisions', kinds: ['supervision', 'supervisions'] }, { slug: 'fees', name: 'the fee planner', kinds: ['fee-sandbox'] }, { slug: 'news', name: 'the newsletter', kinds: ['newsletter', 'newsletters'] },
];

const JOBS = [invoices, payroll, headcount, newsletter, reports, twoYear, menus, termStart, bank];
module.exports = { JOBS, WORK, halves, terms, months, label, MONTHS, many, num };
