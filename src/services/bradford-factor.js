// Bradford Factor: B = S² × D
// S = distinct absence spells, D = total sick days
// Sources: hr_absences (historical) + absence_requests (Wren-era)
// Rolling 52-week window ending at windowEndDate

const CLASSIFY = score =>
  score > 200 ? 'very_high' :
  score > 100 ? 'high' :
  score > 50  ? 'moderate' : 'low';

// b596 / task 1430 (25 Dec 2026) — ONE score. lib/hr-warnings.js has the corrected engine (one illness is
// one spell; weekends do not break it; the two stores are one set of days) and the warning ladder has used
// it since 1 October. The leave check, the self page and the cockpit still used the older count below, so
// one person could have two scores. settings.hr_one_attendance_score = 'on' moves everything to the
// corrected engine. It is off until a manager switches it on (Roost, Absence warnings), because people's
// scores change on that day.
const SWITCH = 'hr_one_attendance_score';
async function oneScoreOn(db) {
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [SWITCH]);
    return !!rows.length && String(rows[0].value) === 'on';
  } catch (_) { return false; }
}

async function calculateBradfordFactor(db, staffId, windowEndDate = new Date()) {
  return (await oneScoreOn(db)) ? correctedScore(db, staffId, windowEndDate) : olderScore(db, staffId, windowEndDate);
}

async function correctedScore(db, staffId, windowEndDate = new Date()) {
  const { bradford, weeksBefore, ymd } = require('../lib/hr-warnings');
  const to = ymd(windowEndDate);
  const m = await bradford(db, staffId, weeksBefore(to, 52), to);
  return { score: m.score, instances: m.instances, days_total: m.days, classification: CLASSIFY(m.score),
    ...(m.counted_from > weeksBefore(to, 52) ? { counted_from: m.counted_from } : {}),
    detail: m.episodes.map(ep => ({ start: ep.from, end: ep.to, days: ep.days })) };
}

async function olderScore(db, staffId, windowEndDate = new Date()) {
  const end = new Date(windowEndDate);
  const start = new Date(end);
  start.setFullYear(start.getFullYear() - 1);
  const s = start.toISOString().split('T')[0];
  const e = end.toISOString().split('T')[0];

  const [{ rows: hist }, { rows: reqs }] = await Promise.all([
    db.query(`
      SELECT start_date, end_date, duration_days AS days
      FROM hr_absences
      WHERE staff_id=$1 AND LOWER(absence_type) LIKE 'sick%'
        AND start_date >= $2::date AND start_date <= $3::date
    `, [staffId, s, e]),
    db.query(`
      SELECT start_date, end_date, days_count AS days
      FROM absence_requests
      WHERE staff_id=$1 AND status='approved'
        AND (LOWER(request_type)='sick' OR LOWER(absence_type)='sick')
        AND start_date >= $2::date AND start_date <= $3::date
    `, [staffId, s, e]),
  ]);

  // Merge; avoid double-counting overlapping date ranges between the two sources.
  // absence_requests are authoritative for Wren-era records — drop hr_absences
  // entries whose start_date appears in absence_requests.
  const wrenDates = new Set(reqs.map(r => new Date(r.start_date).toISOString().split('T')[0]));
  const filtered = hist.filter(h => !wrenDates.has(new Date(h.start_date).toISOString().split('T')[0]));
  // Question 10: a fresh start for scores (src/lib/sickness-start.js). An illness that began before the day is not counted.
  const START = require('../lib/sickness-start'), { ymd } = require('../lib/hr-warnings');
  const first = START.floor(s, e, await START.startDate(db));
  const episodes = [...filtered, ...reqs].filter(ep => ymd(ep.start_date) >= first);

  const S = episodes.length;
  const D = episodes.reduce((sum, ep) => sum + (parseFloat(ep.days) || 1), 0);
  const score = S * S * D;

  return {
    score: Math.round(score),
    instances: S,
    days_total: Math.round(D * 10) / 10,
    classification: CLASSIFY(score),
    ...(first > s ? { counted_from: first } : {}),
    detail: episodes.map(ep => ({
      start: ep.start_date,
      end: ep.end_date,
      days: parseFloat(ep.days) || 1,
    })),
  };
}

module.exports = { calculateBradfordFactor, correctedScore, olderScore, oneScoreOn, SWITCH };
