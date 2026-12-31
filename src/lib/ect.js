'use strict';
/**
 * Early career teacher induction: what has to happen, and by when.
 * From the DfE's statutory guidance "Induction for early career teachers (England)", June 2026, in force until 31 August 2027 (paragraph numbers below).
 * https://www.gov.uk/government/publications/induction-for-early-career-teachers-england
 * Induction is two school years, full-time equivalent (2.30): six terms. A formal assessment ends each of the two years (2.55) and there is a progress review
 * in every other term (2.48). Somebody part-time takes longer, but still has a review every term. The appropriate body has the last word on every date.
 */
const DAY = 86400000, ymd = (d) => d.toISOString().slice(0, 10), date = (s) => new Date(`${String(s).slice(0, 10)}T00:00:00Z`);
const TERMS = [['09-01', '12-18'], ['01-04', '03-26'], ['04-12', '07-20']];   // a usual school year. Every date can be changed on the page
const SCHOOL_DAYS = 65;   // in a term: 195 in a year, over three

const term = (i) => { const y = Math.floor(i / 3), t = ((i % 3) + 3) % 3, year = y + (t ? 1 : 0); return { from: date(`${year}-${TERMS[t][0]}`), to: date(`${year}-${TERMS[t][1]}`) }; };
/** Where a day falls, counted in terms: 6081.5 is half way through the spring term of 2027-28. A holiday counts as the start of the term after it. */
function place(day) {
  const d = date(day), y = d.getUTCFullYear() - (d.getUTCMonth() < 8 ? 1 : 0);
  for (let i = y * 3; i < y * 3 + 4; i++) { const t = term(i); if (d < t.from) return i; if (d <= t.to) return i + (d - t.from) / (t.to - t.from + DAY); }
  return y * 3 + 3;
}
/** The day a place falls on. A whole number is the end of the term before it. Never a weekend. */
function dayAt(p) {
  let r = Math.round(p * 1000) / 1000; if (r % 1 && r % 1 < 0.05) r = Math.floor(r);   // the first days of a term mean the end of the one before
  const i = Math.ceil(r) - 1, t = term(i), d = new Date(t.from.getTime() + Math.round((r - i) * (t.to - t.from) / DAY) * DAY);
  while ([0, 6].includes(d.getUTCDay())) d.setTime(d.getTime() - DAY);
  return ymd(d);
}

const pct = (v) => Math.min(1, Math.max(0.1, Number(v) || 1));
/** 30 days or more away in one year of induction, other than statutory leave, adds every one of those days to that year (3.6). */
const extension = (days) => (Number(days) >= 30 ? Number(days) : 0);

/**
 * @param {{start_date:string, fte?:number, terms_done?:number, days_absent_y1?:number, days_absent_y2?:number}} x
 * @returns {{items:{kind:string,n:number,due:string,year:number}[], year_one_ends:string|null, ends:string}}
 */
function plan(x) {
  const fte = pct(x.fte), done = Math.min(5.9, Math.max(0, Number(x.terms_done) || 0)); let s = place(x.start_date);
  if (s % 1 <= 0.2) s = Math.floor(s);   // the first two or three weeks of a term count as its start
  const later = [extension(x.days_absent_y1) / SCHOOL_DAYS, extension(x.days_absent_y2) / SCHOOL_DAYS];
  const first = done < 3 ? s + (3 - done) / fte + later[0] : null, last = (first === null ? s + (6 - done) / fte : first + 3 / fte) + later[1];
  const items = [], count = { review: 0, assessment: done < 3 ? 0 : 1 };
  const year = (from, to, n) => {
    for (let p = from + 1; to - p >= 0.999; p++) items.push({ kind: 'review', n: ++count.review, due: dayAt(p), year: n });   // not one within a term of a formal assessment (2.49)
    items.push({ kind: 'assessment', n: ++count.assessment, due: dayAt(to), year: n });
  };
  if (first !== null) year(s, first, 1);
  year(first === null ? s : first, last, 2);
  return { items, year_one_ends: first === null ? null : dayAt(first), ends: dayAt(last) };
}

/** The most lessons a week: 90% of a full timetable in the first year and 95% in the second (2.20), on top of PPA time. */
const mostLessons = (full, fte, year) => (Number(full) > 0 ? Math.floor(Number(full) * pct(fte) * (year === 1 ? 0.9 : 0.95) + 1e-9) : null);

/** Everything the page shows about one person: the dates, what was written down, what is late, and what to put right. */
function picture(x, rows, today = ymd(new Date())) {
  const p = plan(x), by = new Map((rows || []).map((r) => [`${r.kind} ${r.n}`, r]));
  const items = p.items.map((i) => {
    const r = by.get(`${i.kind} ${i.n}`) || {}, due = r.due_date || i.due, held = r.held_on || null, away = Math.round((date(due) - date(today)) / DAY);
    return { ...i, due, usual: i.due, held_on: held, on_track: r.on_track ?? null, summary: r.summary || '', targets: r.targets || '', comments: r.comments || '', given_on: r.given_on || null, sent_on: r.sent_on || null,
      state: held ? 'done' : away < 0 ? 'late' : away <= 28 ? 'soon' : 'later' };
  });
  const year = p.year_one_ends && !items.some((i) => i.kind === 'assessment' && i.n === 1 && i.held_on) && today <= (items.find((i) => i.kind === 'assessment' && i.n === 1) || {}).due ? 1 : p.year_one_ends && today < x.start_date ? 1 : (p.year_one_ends && today <= p.year_one_ends ? 1 : 2);
  const ready = x.ready || {}, fix = [];
  const need = { qts: 'Check their QTS on “Check a teacher’s record”', body: 'Register them with the appropriate body before induction starts', time: `Cut their timetable to ${year === 1 ? 90 : 95}% of a full one, on top of PPA time` };
  for (const k of Object.keys(need)) if (!ready[k]) fix.push(need[k]);
  if (!x.tutor_id) fix.push('Choose an induction tutor'); if (!x.mentor_id) fix.push('Choose a mentor');
  if (x.tutor_id && x.tutor_id === x.mentor_id) fix.push('The tutor and the mentor are the same person. They are meant to be two people unless there is no other way');
  for (const i of items) {
    const what = i.kind === 'review' ? 'progress review' : 'formal assessment';
    if (i.state === 'late') fix.push(`The ${what} was due on ${nice(i.due)}`);
    if (i.held_on && !i.given_on) fix.push(`Give them their copy of the ${what} from ${nice(i.held_on)}`);
    if (i.held_on && !i.sent_on) fix.push(`Tell the appropriate body how the ${what} from ${nice(i.held_on)} went`);
    if (i.held_on && i.on_track === false && !i.targets) fix.push(`Write down the support plan from the ${what} on ${nice(i.held_on)}`);
  }
  const added = [1, 2].map((n) => extension(x[`days_absent_y${n}`])).reduce((a, b) => a + b, 0);
  return { items, year, ends: (items[items.length - 1] || {}).due || p.ends, most_lessons: mostLessons(x.full_load, x.fte, year), days_added: added, fix, next: items.find((i) => !i.held_on) || null };
}
const nice = (s) => date(s).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

module.exports = { plan, picture, mostLessons, place, dayAt, nice };
