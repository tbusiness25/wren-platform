'use strict';
const GROUPS = { under2: 'Under twos', older: 'Twos and over' };
const DAYS = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const MONTHS = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const mins = t => { const m = String(t || '').match(/^(\d{1,2}):(\d{2})/); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const clock = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.round(m) % 60).padStart(2, '0')}`;

/** One row per day and group: { date, grp, children, unknown, last_min }. */
async function dayRows(db, from, to) {
  const { rows } = await db.query(`
    WITH a AS (
      SELECT a.date, a.child_id, min(a.sign_in_time) AS i, max(a.sign_out_time) AS o, bool_or(a.sign_out_time IS NULL OR a.sign_out_time <= a.sign_in_time) AS bad
        FROM attendance a
       WHERE a.date BETWEEN $1::date AND $2::date AND a.sign_in_time IS NOT NULL AND COALESCE(a.absent, false) = false AND EXTRACT(isodow FROM a.date) < 6
       GROUP BY 1, 2)
    SELECT a.date::text AS date, count(*)::int AS children, count(*) FILTER (WHERE a.bad)::int AS unknown,
           CASE WHEN COALESCE(mv.youngest, a.date < (date_trunc('week', (c.date_of_birth + interval '2 years') + interval '6 days'))::date) THEN 'under2' ELSE 'older' END AS grp,
           max(EXTRACT(epoch FROM (a.o AT TIME ZONE 'Europe/London')::time) / 60)::int AS last_min
      FROM a JOIN children c ON c.id = a.child_id AND COALESCE(c.is_demo, false) = false AND c.date_of_birth IS NOT NULL
      LEFT JOIN LATERAL (
        SELECT m.to_room_id = (SELECT id FROM rooms ORDER BY ratio_children_per_staff NULLS LAST, id LIMIT 1) AS youngest
          FROM child_room_moves m WHERE m.child_id = a.child_id AND m.moved_on <= a.date ORDER BY m.moved_on DESC, m.id DESC LIMIT 1) mv ON true
     GROUP BY a.date, grp ORDER BY a.date`, [from, to]);
  return rows;
}

const blank = () => ({ days: 0, early30: 0, early60: 0, early_min: 0, finish: [] });
const middle = a => { const s = [...a].sort((x, y) => x - y), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };   // the middle day: one odd finish does not move it
function tally(t, r, close) { const e = Math.max(0, close - r.last_min); t.days++; t.finish.push(r.last_min); t.early_min += e; if (e >= 30) t.early30++; if (e >= 60) t.early60++; }
const show = (name, t) => ({ name, days: t.days, usual_finish: t.days ? clock(middle(t.finish)) : null, early30: t.early30, early60: t.early60,
  early30_pct: t.days ? Math.round(t.early30 / t.days * 100) : null, hours: Math.round(t.early_min / 6) / 10 });

/** The sums, from the day rows. Pure, so it can be checked by hand. */
function summarise(rows, close) {
  const byDate = new Map(); for (const r of rows) { if (!byDate.has(r.date)) byDate.set(r.date, []); byDate.get(r.date).push(r); }
  const out = {};
  for (const g of Object.keys(GROUPS)) out[g] = { group: GROUPS[g], all: blank(), years: new Map(), months: new Map(), weekdays: new Map(), weeks: new Set(), left_out: { no_sign_out: 0, closed_early: 0 } };
  for (const [date, list] of byDate) {
    const known = list.filter(r => r.last_min != null), last = known.length ? Math.max(...known.map(r => r.last_min)) : null;
    const shut = list.every(r => !r.unknown) && last != null && last <= close - 120;
    for (const r of list) {
      const o = out[r.grp];
      if (r.unknown || r.last_min == null || r.last_min > close + 60) { o.left_out.no_sign_out++; continue; }
      if (shut) { o.left_out.closed_early++; continue; }
      const [y, m] = date.split('-').map(Number), dt = new Date(date + 'T12:00:00Z'), dow = dt.getUTCDay();
      dt.setUTCDate(dt.getUTCDate() - (dow + 6) % 7); o.weeks.add(dt.toISOString().slice(0, 10));
      for (const [map, k] of [[o.years, y], [o.months, m], [o.weekdays, dow]]) { if (!map.has(k)) map.set(k, blank()); tally(map.get(k), r, close); }
      tally(o.all, r, close);
    }
  }
  return Object.values(out).map(o => { const h = o.all.early_min / 60, wk = o.weeks.size;
    return { group: o.group, total: show('All', o.all), per_week: wk ? Math.round(h / wk * 10) / 10 : null, per_month: wk ? Math.round(h / wk * 52 / 12 * 10) / 10 : null, per_year: wk ? Math.round(h / wk * 52) : null,
      years: [...o.years].sort((a, b) => a[0] - b[0]).map(([k, t]) => show(String(k), t)), months: [...o.months].sort((a, b) => a[0] - b[0]).map(([k, t]) => show(MONTHS[k], t)),
      weekdays: [...o.weekdays].sort((a, b) => a[0] - b[0]).map(([k, t]) => show(DAYS[k], t)), left_out: o.left_out }; });
}

async function report(db, from, to) {
  const { rows: [s] } = await db.query("SELECT value FROM settings WHERE key = 'closing_time'");
  const close = mins(s && s.value) || 18 * 60;
  return { from, to, closing_time: clock(close), groups: summarise(await dayRows(db, from, to), close) };
}
module.exports = { dayRows, summarise, report, mins, clock };
