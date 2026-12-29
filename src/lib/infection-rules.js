'use strict';
/**
 * b719 — the illness rules as sums. Pure: no database, no clock unless one is passed in.
 *
 * A rule (infection_conditions.ukhsa_exclusion_rule / nursery_rule) is one of:
 *   { from: 'none' }                              no exclusion
 *   { from: 'until_well' | 'clinician' | 'ask' }  no date can be worked out: when well / when a clinician says / the setting decides
 *   { from: 'rash_onset', days: 5 }               from the day the rash, spots or swelling first appeared
 *   { from: 'symptoms_start', days: 7 }           from the day the symptoms started
 *   { from: 'symptoms_stop', hours: 48 }          from the last episode (date + morning/afternoon)
 *   { from: 'treatment_start', hours: 24 | days: 14, otherwise: 'ask' | 'until_well' | 'clinician' | 'none' }
 *   { any: [rule, rule] }                         whichever comes first
 *
 * The setting's own rule can only ever make the answer LATER than UKHSA's, never earlier.
 */
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const STAMP = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/;
const MANUAL = ['until_well', 'clinician', 'ask'];
const FROMS = ['none', 'until_well', 'clinician', 'ask', 'rash_onset', 'symptoms_start', 'symptoms_stop', 'treatment_start'];

const toUtc = (ymd, h = 0, m = 0) => { const [y, mo, d] = ymd.split('-').map(Number); return Date.UTC(y, mo - 1, d, h, m); };
const ymdOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (ymd, n) => ymdOf(toUtc(ymd) + n * 86400000);
const later = (a, b) => (!a ? b : !b ? a : a > b ? a : b);
const isYmd = (s) => typeof s === 'string' && YMD.test(s) && ymdOf(toUtc(s)) === s;

/** First day the setting is open on or after `ymd`. openDays = JS weekdays (1 = Monday). */
function nextOpenDay(ymd, openDays = [1, 2, 3, 4, 5], closed = []) {
  let d = ymd;
  for (let i = 0; i < 30; i++, d = addDays(d, 1)) {
    if (openDays.includes(new Date(toUtc(d)).getUTCDay()) && !closed.includes(d)) return d;
  }
  return ymd;
}

/** A moment + hours -> the first day the child could be in: that day if the hours are up by noon, else the next. */
function dayAfterHours(ms, hours) {
  const clear = ms + hours * 3600000;
  const d = new Date(clear);
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  return mins <= 12 * 60 ? ymdOf(clear) : addDays(ymdOf(clear), 1);
}
/** A date with only "morning" or "afternoon": taken as the END of that half-day, so the answer is never early. */
const partMoment = (ymd, part) => (part === 'am' ? toUtc(ymd, 11, 59) : toUtc(ymd, 17, 59));

function validRule(r) {
  if (r == null) return true;
  if (typeof r !== 'object' || Array.isArray(r)) return false;
  if (Array.isArray(r.any)) return r.any.length > 0 && r.any.length <= 4 && r.any.every((x) => x && !x.any && validRule(x));
  if (!FROMS.includes(r.from)) return false;
  for (const k of ['days', 'hours']) if (r[k] != null && !(Number.isFinite(r[k]) && r[k] >= 0 && r[k] <= 366 * (k === 'hours' ? 24 : 1))) return false;
  if (r.otherwise != null && ![...MANUAL, 'none'].includes(r.otherwise)) return false;
  if (['rash_onset', 'symptoms_start'].includes(r.from) && r.days == null) return false;
  if (r.from === 'symptoms_stop' && r.hours == null && r.days == null) return false;
  if (r.from === 'treatment_start' && r.hours == null && r.days == null) return false;
  return true;
}

/** One rule against the facts -> { state, date?, needs? }. state: date | no_exclusion | when_well | clinician | ask | needs_date | unset */
function evalRule(rule, f) {
  if (!rule) return { state: 'unset' };
  if (Array.isArray(rule.any)) {
    const parts = rule.any.map((r) => evalRule(r, f));
    const dated = parts.filter((p) => p.state === 'date').sort((a, b) => (a.date < b.date ? -1 : 1));
    return dated[0] || parts.find((p) => p.state === 'needs_date') || parts[0];
  }
  const manual = (s) => ({ state: s === 'until_well' ? 'when_well' : s === 'none' ? 'no_exclusion' : s });
  switch (rule.from) {
    case 'none': return { state: 'no_exclusion' };
    case 'until_well': case 'clinician': case 'ask': return manual(rule.from);
    case 'rash_onset':
      return isYmd(f.marker_on) ? { state: 'date', date: addDays(f.marker_on, rule.days) } : { state: 'needs_date', needs: 'marker' };
    case 'symptoms_start':
      return isYmd(f.symptoms_started) ? { state: 'date', date: addDays(f.symptoms_started, rule.days) } : { state: 'needs_date', needs: 'symptoms_started' };
    case 'symptoms_stop': {
      if (!isYmd(f.marker_on)) return { state: 'needs_date', needs: 'marker' };
      const hours = rule.hours != null ? rule.hours : rule.days * 24;
      return { state: 'date', date: dayAfterHours(partMoment(f.marker_on, f.marker_part), hours) };
    }
    case 'treatment_start': {
      const m = STAMP.exec(String(f.treatment_started_at || ''));
      if (!m || !isYmd(m[1])) return rule.otherwise ? manual(rule.otherwise) : { state: 'needs_date', needs: 'treatment' };
      const at = toUtc(m[1], Number(m[2]), Number(m[3]));
      return { state: 'date', date: rule.hours != null ? dayAfterHours(at, rule.hours) : addDays(m[1], rule.days) };
    }
    default: return { state: 'unset' };
  }
}

/**
 * When can the child come back?
 * cond: { ukhsa_exclusion_rule, nursery_rule }   facts: { symptoms_started, marker_on, marker_part, treatment_started_at }
 * opts: { antibioticsMinHours, openDays, closed }
 * -> { state, date, basis: 'ukhsa'|'nursery'|'antibiotics', not_before, needs }
 */
function computeReturn(cond, facts = {}, opts = {}) {
  const u = evalRule(cond && cond.ukhsa_exclusion_rule, facts);
  const hasOwn = !!(cond && cond.nursery_rule);
  const n = hasOwn ? evalRule(cond.nursery_rule, facts) : null;
  let out;
  if (!n) out = { ...u, basis: 'ukhsa' };
  else if (n.state === 'date' && u.state === 'date') out = n.date >= u.date ? { ...n, basis: 'nursery' } : { ...u, basis: 'ukhsa' };
  else if (n.state === 'date') out = ['no_exclusion', 'unset'].includes(u.state) ? { ...n, basis: 'nursery' } : { ...u, basis: 'ukhsa', not_before: n.date };
  else if (n.state === 'no_exclusion' || n.state === 'unset') out = { ...u, basis: 'ukhsa' };               // the setting's rule never makes it earlier
  else if (n.state === 'needs_date') out = u.state === 'date' ? { ...n, basis: 'nursery', not_before: u.date } : (u.state === 'no_exclusion' || u.state === 'unset' ? { ...n, basis: 'nursery' } : { ...u, basis: 'ukhsa' });
  else out = { ...n, basis: 'nursery', not_before: u.state === 'date' ? u.date : undefined };            // the setting says: when well / a clinician / we decide

  // the setting's blanket "N hours at home after starting antibiotics or prescribed treatment"
  const min = Number(opts.antibioticsMinHours) || 0;
  const m = STAMP.exec(String(facts.treatment_started_at || ''));
  if (min > 0 && m && isYmd(m[1])) {
    const floor = dayAfterHours(toUtc(m[1], Number(m[2]), Number(m[3])), min);
    if (out.state === 'date') { if (floor > out.date) out = { ...out, date: floor, basis: 'antibiotics' }; }
    else if (out.state === 'no_exclusion') out = { state: 'date', date: floor, basis: 'antibiotics' };
    else out.not_before = later(out.not_before, floor);
  }
  if (out.state === 'date') out.date = nextOpenDay(out.date, opts.openDays, opts.closed);
  if (out.not_before) out.not_before = nextOpenDay(out.not_before, opts.openDays, opts.closed);
  else delete out.not_before;
  if (out.state !== 'date') out.date = null;
  return out;
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
/** A rule in plain words, for a parent. `ask` = the condition's start_question (rash | episode | swelling). */
function ruleInWords(rule, ask) {
  if (!rule) return '';
  if (Array.isArray(rule.any)) return rule.any.map((r) => ruleInWords(r, ask)).filter(Boolean).join(', or ');
  const marker = ask === 'swelling' ? 'the swelling started' : ask === 'episode' ? 'the last episode' : 'the rash or spots first appeared';
  const span = rule.hours != null ? (rule.hours === 0 ? null : rule.hours % 24 === 0 && rule.hours > 24 ? `${rule.hours} hours (${plural(rule.hours / 24, 'day')})` : plural(rule.hours, 'hour')) : plural(rule.days, 'day');
  const tail = { ask: 'otherwise we will agree a date with you', until_well: 'otherwise when they are well again', clinician: 'otherwise when their doctor says it is safe', none: 'otherwise they can come in when well' }[rule.otherwise];
  const withTail = (s) => (tail ? `${s}; ${tail}` : s);
  switch (rule.from) {
    case 'none': return 'No time off is needed, as long as they feel well enough to come in';
    case 'until_well': return 'At home until they are well again and no longer have a temperature';
    case 'clinician': return 'At home until their doctor or health professional says it is safe to come back';
    case 'ask': return 'It depends: we will agree a return date with you';
    case 'rash_onset': return `At home until ${span} after ${marker}`;
    case 'symptoms_start': return `At home until ${span} after the symptoms started`;
    case 'symptoms_stop': return `At home until ${span} after ${ask === 'episode' ? 'the last episode of sickness or diarrhoea' : 'the symptoms stopped'}`;
    case 'treatment_start': return withTail(span ? `At home until ${span} after starting the prescribed treatment` : 'At home until the treatment has started');
    default: return '';
  }
}

const KEEP_CAPS = /^(E\. coli|COVID|HIV|MRSA|PVL|RSV|[A-Z]{2,})/;
/** "Chickenpox" -> "chickenpox" inside a sentence; "E. coli (STEC)" and "COVID-19" keep their capitals. */
const inSentence = (name) => (KEEP_CAPS.test(name) ? name : name.charAt(0).toLowerCase() + name.slice(1));
const countWords = (n) => (n === 1 ? 'one case' : `${n} cases`);

/**
 * Health protection team thresholds.
 * conditions: [{ key, hpt_contact_rule, watch_days }]   cases: [{ condition_key, on: 'YYYY-MM-DD' }] (children and staff, not "not infectious")
 * -> [{ condition_key, reason: 'single'|'cluster'|'together', count, with, window_key }]
 * window_key is the first day of the run of cases, so one outbreak raises one alert however long it lasts.
 */
function evaluateHpt(conditions, cases, today) {
  const by = new Map();
  for (const c of cases) if (isYmd(c.on) && c.on <= today) { if (!by.has(c.condition_key)) by.set(c.condition_key, []); by.get(c.condition_key).push(c.on); }
  const run = (key, windowDays) => {            // the latest unbroken run of cases, each within windowDays of the next
    const d = (by.get(key) || []).slice().sort();
    if (!d.length || toUtc(today) - toUtc(d[d.length - 1]) > windowDays * 86400000) return [];
    let i = d.length - 1;
    while (i > 0 && toUtc(d[i]) - toUtc(d[i - 1]) <= windowDays * 86400000) i--;
    return d.slice(i);
  };
  const out = [];
  for (const c of conditions) {
    const r = c.hpt_contact_rule;
    if (!r || r.advice) continue;
    const w = r.window_days || c.watch_days || 14;
    const mine = run(c.key, w);
    if (!mine.length) continue;
    if (r.always) out.push({ condition_key: c.key, reason: 'single', count: mine.length, window_key: mine[0] });
    else if (r.min_cases && mine.length >= r.min_cases) out.push({ condition_key: c.key, reason: 'cluster', count: mine.length, window_key: mine[0] });
    else if (Array.isArray(r.with)) {
      const others = r.with.filter((k) => run(k, w).length);
      if (others.length) out.push({ condition_key: c.key, reason: 'together', count: mine.length, with: others, window_key: mine[0] });
    }
  }
  return out;
}

/** The questions UKHSA's "Managing outbreaks and incidents" says a health protection team will ask. */
const HPT_CHECKLIST = [
  'The type of setting (for example a nursery)',
  'Total numbers affected: children and staff',
  'Total numbers attending: children and staff',
  'Whether anyone who handles or prepares food is affected',
  'How many rooms or groups are affected',
  'The symptoms',
  'The date symptoms started, and how the number of new cases has changed since',
  'Any sign of severe illness, such as an overnight stay in hospital',
  'Any events or trips in the week before it started',
  'Whether any tests or clinical assessments have been done',
  'Vaccination uptake, where known (for example MMR)',
  'Whether anyone in the affected group is at higher risk of severe illness',
];

const NOTICE_KEYS = ['condition_key', 'condition_name', 'count', 'headline', 'latest_case_on', 'where', 'what_to_look_for', 'exclusion', 'exclusion_source', 'pregnancy', 'immunosuppressed', 'link', 'staff_cases'];

/**
 * What families are told. Takes numbers and words only: there is no parameter a child could arrive in.
 * room: { name, booked } or null. The room is named only when at least minRoomSize children are booked into it that week.
 */
function buildNotice({ condition, count, latestOn, room, minRoomSize = 6, exclusion, place = 'at nursery', link }) {
  const n = Math.max(1, parseInt(count, 10) || 1);
  const showRoom = !!(room && room.name && Number(room.booked) >= Number(minRoomSize));
  const where = showRoom ? `in ${room.name}` : place;
  return {
    condition_key: condition.key,
    condition_name: condition.name,
    count: n,
    headline: `We have ${countWords(n)} of ${inSentence(condition.name)} ${where}`,
    latest_case_on: latestOn,
    where,
    what_to_look_for: condition.what_to_look_for || null,
    exclusion: exclusion || null,
    exclusion_source: condition.nursery_rule ? 'nursery' : 'ukhsa',
    pregnancy: condition.advice_for_pregnant || null,
    immunosuppressed: condition.advice_for_immunosuppressed || null,
    link: link || condition.source_url || null,
  };
}

/**
 * The privacy check every notice passes before it is stored or shown.
 * forbidden: words that must not appear (every current child's first name, last name and initials pair).
 * -> list of problems; empty = safe.
 */
function noticeLeaks(payload, forbidden = []) {
  const bad = [];
  for (const k of Object.keys(payload || {})) if (!NOTICE_KEYS.includes(k)) bad.push(`unexpected field ${k}`);
  for (const k of ['child_id', 'child', 'child_ids', 'name', 'first_name', 'initials', 'age', 'dob', 'days', 'case_ids', 'absence_id']) if (payload && k in payload) bad.push(`field ${k}`);
  const fixed = ['what_to_look_for', 'exclusion', 'pregnancy', 'immunosuppressed', 'condition_name', 'link', 'condition_key'];   // library text, not about any child
  const text = Object.entries(payload || {}).filter(([k, v]) => typeof v === 'string' && !fixed.includes(k)).map(([, v]) => v).join(' \n ');
  for (const w of forbidden) {
    const s = String(w || '').trim();
    if (s.length < 2) continue;
    if (new RegExp(`(^|[^\\p{L}])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\p{L}]|$)`, 'iu').test(text)) bad.push(`contains "${s.slice(0, 1)}…"`);
  }
  if (/\b(aged?\s+\d|\d+\s*(months?|years?)\s*old|key ?person|attends? on|siblings?)\b/i.test(text)) bad.push('narrows it to one child');
  return bad;
}

/** The day a notice closes: the last case cleared + the watch window. */
const noticeWindowEnd = (lastClearedOn, watchDays) => addDays(lastClearedOn, Math.max(0, parseInt(watchDays, 10) || 14));

module.exports = { computeReturn, evalRule, validRule, ruleInWords, evaluateHpt, buildNotice, noticeLeaks, noticeWindowEnd, nextOpenDay, addDays, isYmd, inSentence, countWords,
  HPT_CHECKLIST, NOTICE_KEYS, FROMS };
