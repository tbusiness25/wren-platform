'use strict';
/**
 * How much holiday comes with somebody into a new leave year (question 28, 27 Dec 2026: at most two days, more only when a
 * manager says so, by name and with a reason).
 *
 * ONE setting decides: settings.leave_carry_over = {"days":2,"from":"2027-01-01"}. It rules every leave year that starts on or
 * after `from`, in both leave engines. The two older caps that disagreed (leave_carry_over_cap_days and leave_carry_over_cap_hours)
 * are read only for the years before it, so no 2026 figure moves. With no setting nothing changes at all.
 *
 * The cap is applied when a balance is READ. What was left over is kept as it was typed or imported, so an exception given later
 * brings the right hours back, and nothing has to be imported again.
 */
const KEY = 'leave_carry_over';
const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s));
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

function parse(v) {
  try {
    const j = typeof v === 'string' ? JSON.parse(v) : v;
    if (!j || num(j.days) == null || num(j.days) < 0 || !isDate(j.from)) return null;
    return { days: num(j.days), from: j.from };
  } catch (_) { return null; }
}

/** The most that may be carried into the leave year starting `yearStart`. Null when the rule does not cover that year. */
function limitFor(rule, yearStart, stored) {
  if (!rule || !yearStart || yearStart < rule.from) return null;
  const more = stored ? num(stored.carry_exception_days) : null;
  const exception = more != null && more > rule.days
    ? { days: more, reason: stored.carry_exception_reason || null, by: stored.carry_exception_by || null, at: stored.carry_exception_at || null } : null;
  return { days: exception ? exception.days : rule.days, standard_days: rule.days, exception };
}

/**
 * `typed` (hours a manager typed as carried in) and `opening` (hours left over, from the opening balance) share one limit.
 * A day is their own average contracted day at the start of the year. Below zero (took more than they had) always comes along in full.
 */
function apply(limit, { typed = 0, opening = null, weeklyHours, daysPerWeek }) {
  const day = weeklyHours > 0 && daysPerWeek > 0 ? weeklyHours / daysPerWeek : null;
  const cap = day == null ? null : r2(limit.days * day);
  const t = Math.max(0, Number(typed) || 0), o = opening == null ? 0 : Number(opening) || 0;
  const typedApplied = cap == null ? t : r2(Math.min(t, cap));
  const openingApplied = cap == null ? o : r2(Math.min(o, cap - typedApplied));
  const left = r2(t + o), applied = r2(typedApplied + openingApplied);
  return { limit_days: limit.days, standard_days: limit.standard_days, limit_hours: cap, exception: limit.exception,
    left_over_hours: left, applied_hours: applied, not_carried_hours: r2(Math.max(0, left - applied)), typed_applied: typedApplied, opening_applied: openingApplied };
}

/** One line for the workings. */
function words(c) {
  const most = c.limit_hours == null ? `their working days are not set, so the limit of ${plural(c.limit_days, 'day')} could not be worked out`
    : c.exception ? `up to ${plural(c.limit_days, 'day')} (${c.limit_hours} h) was agreed${c.exception.by_name ? ` by ${c.exception.by_name}` : ''}: ${c.exception.reason || 'no reason given'}`
    : `at most ${plural(c.limit_days, 'day')} (${c.limit_hours} h) can be carried over`;
  return { label: 'Carried over from last year', detail: `${c.left_over_hours} h left; ${most}`, value: `${c.applied_hours < 0 ? '' : '+'}${c.applied_hours} h holiday` };
}

module.exports = { KEY, parse, limitFor, apply, words };
