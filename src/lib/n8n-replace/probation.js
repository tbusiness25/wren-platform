'use strict';
// b792 — the n8n weekday probation reminder. Same query and window, but ids and counts only.
const S = require('./switches');

const SQL = `
SELECT r.id AS review_id, (r.scheduled_date - CURRENT_DATE)::int AS days_until
  FROM probation_reviews r
  JOIN probation_periods p ON p.id = r.probation_id
  JOIN staff s ON s.id = p.staff_id
 WHERE r.completed_date IS NULL AND r.scheduled_date IS NOT NULL
   AND r.scheduled_date <= CURRENT_DATE + INTERVAL '14 days' AND p.status = 'active'
 ORDER BY r.scheduled_date, r.id`;

function words(rows) {
  const over = rows.filter((r) => r.days_until < 0);
  const ids = (l) => l.map((r) => r.review_id).join(', ');
  return `Probation: ${rows.length} review${rows.length === 1 ? '' : 's'} due in 14 days`
    + (over.length ? `, ${over.length} overdue (review ids ${ids(over)})` : '')
    + (rows.length > over.length ? `; coming up: review ids ${ids(rows.filter((r) => r.days_until >= 0))}` : '') + '.';
}

async function run(db, today) {
  const { rows } = await db.query(SQL);
  if (!rows.length) return { due: 0 };
  if (!(await S.claim(db, 'probation', today))) return { due: rows.length, sent: false };
  await S.alert(words(rows), 'https://ey.example-nursery.co.uk/ey/new-starters.html');
  return { due: rows.length, sent: true };
}
module.exports = { run, words, SQL };
