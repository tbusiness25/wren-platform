'use strict';
const path = require('path');
const CATALOGUE = require(path.join(__dirname, '../content/notification-types.json'));
const { isComplianceLocked, isInAppOnly, defaultModeForCategory } = require('../services/notification-categories');

const BY_KEY = new Map(CATALOGUE.types.map(t => [t.key, t]));
const CHANNELS = ['inapp', 'push', 'email', 'telegram'];
const BUCKETS = ['always', 'digest', 'off'];
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

function meta(key) {
  return BY_KEY.get(key) || { key, portal: 'roost', name: String(key || '').replace(/_/g, ' '), example: '', priority: 'normal', audience: 'staff', who: 'Varies', channels: ['inapp'], can_switch_off: true };
}
const isLocked = key => !meta(key).can_switch_off || isComplianceLocked(key);

// ── time, London ────────────────────────────────────────────────────────────────
function london(now) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(now).reduce((a, x) => (a[x.type] = x.value, a), {});
  return { ymd: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, dow: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday) + 1 };
}
/** The instant of a London wall-clock time. */
function londonInstant(ymd, hm) {
  const guess = new Date(`${ymd}T${hm}:00Z`);
  const seen = london(guess);
  const diff = (Date.parse(`${seen.ymd}T${seen.hm}:00Z`) - guess.getTime());
  return new Date(guess.getTime() - diff);
}
const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const dowOf = ymd => ((new Date(ymd + 'T12:00:00Z').getUTCDay() + 6) % 7) + 1;

const hasDates = p => !!(p.date_from || p.date_to);
const hasHours = p => (p.days || []).length > 0;

/** Does a scheduled profile cover this moment? A profile with no days and no dates is only ever switched on by hand. */
function covers(p, now) {
  if (!p.enabled || p.kind === 'base' || (!hasDates(p) && !hasHours(p))) return false;
  const l = london(now);
  const inDates = d => (!p.date_from || d >= p.date_from) && (!p.date_to || d <= p.date_to);
  const from = p.from_time || '00:00', to = p.to_time || '24:00';
  const dayOk = d => inDates(d) && (!hasHours(p) || p.days.includes(dowOf(d)));
  if (from === to) return dayOk(l.ymd);
  if (from < to) return dayOk(l.ymd) && l.hm >= from && l.hm < to;
  // past midnight: the early hours belong to the day it started
  return (l.hm >= from && dayOk(l.ymd)) || (l.hm < to && dayOk(addDays(l.ymd, -1)));
}

/** Which profile is in force: chosen by hand, then dates, then days and hours, then "In nursery". */
function activeProfile(person, now = new Date()) {
  const list = person.profiles || [];
  const base = list.find(p => p.kind === 'base') || null;
  const st = person.state || {};
  if (st.manual_profile_id && (!st.manual_until || new Date(st.manual_until) > now)) {
    const p = list.find(x => x.id === st.manual_profile_id);
    if (p) return { profile: p, why: 'chosen' };
  }
  const ordered = list.slice().sort((a, b) => (a.position - b.position) || (a.id - b.id));
  const byDate = ordered.find(p => hasDates(p) && covers(p, now));
  if (byDate) return { profile: byDate, why: 'dates' };
  const byHour = ordered.find(p => !hasDates(p) && covers(p, now));
  if (byHour) return { profile: byHour, why: 'hours' };
  return { profile: base, why: 'default' };
}

const uniq = a => [...new Set(a)];
const cleanChannels = a => uniq((a || []).filter(c => CHANNELS.includes(c)));

/**
 * The decision for one person and one kind. null = no opinion: behave as before.
 * { bucket, channels, digest_id, profile_id, profile_name, rule, hidden, ignoreQuiet }
 */
function resolve(person, category, now = new Date(), { floor = null, forceProfileId = null } = {}) {
  if (!person || !(person.profiles || []).length) return null;
  if (category === 'notify_digest') return null;
  const m = meta(category);
  if (m.audience === 'parent') return null;
  const base = person.profiles.find(p => p.kind === 'base') || null;
  let act;
  if (forceProfileId != null) act = person.profiles.find(p => p.id === forceProfileId) || base;
  else act = activeProfile(person, now).profile;
  const name = act ? act.name : 'In nursery';
  const out = (bucket, channels, rule, extra = {}) => Object.assign({ bucket, channels: cleanChannels(channels), digest_id: null, profile_id: act ? act.id : null, profile_name: name, rule, ignoreQuiet: false }, extra);

  let r = act && act.rules ? act.rules[category] : null;
  let how = r ? `your choice in "${name}"` : '';
  if (!r && act && act.kind !== 'base') {
    if (act.other_bucket === 'base') {
      r = base && base.rules ? base.rules[category] : null;
      if (r) how = `"${name}" leaves this as your choice in "In nursery"`;
    } else if (!m.opt_in) {
      r = { bucket: act.other_bucket, channels: act.other_bucket === 'digest' ? act.digest_channels : [] };
      how = `"${name}" puts everything else in ${act.other_bucket === 'digest' ? 'the summary' : 'Off'}`;
    }
  }
  // Kinds nobody gets unless they ask: no explicit choice means nothing.
  if (!r && m.opt_in) r = { bucket: 'off', channels: [] }, how = 'only sent to people who ask for it';

  let plan = null;
  if (r) {
    plan = out(r.bucket, r.bucket === 'off' ? [] : r.channels, how, { digest_id: r.bucket === 'digest' ? (r.digest_id || null) : null });
    if (plan.bucket === 'always') plan.channels = uniq(['inapp', ...plan.channels]);
    if (plan.bucket === 'digest' && !plan.channels.length) plan.channels = ['inapp'];
  }
  if (floor) {
    const had = plan ? plan.channels : [];
    return out('always', ['inapp', 'push', ...had], floor.reason, { ignoreQuiet: true, locked: true });
  }
  if (plan && plan.bucket !== 'always' && isLocked(category)) {
    return out('always', ['inapp'], `${m.locked_why || 'This one cannot be switched off or delayed.'} (Kept on the bell.)`, { locked: true });
  }
  if (plan) plan.hidden = plan.bucket !== 'always';
  return plan;
}

// ── database ────────────────────────────────────────────────────────────────────
let readyCache = { ok: false, at: 0 };
/** Are the b705 tables there? (A demo or a database without the migration behaves as before.) */
async function ready(db) {
  if (readyCache.ok || Date.now() - readyCache.at < 60000) return readyCache.ok;
  try {
    const { rows } = await db.query(`SELECT to_regclass('notify_decisions') IS NOT NULL AND to_regclass('notify_held') IS NOT NULL AS ok`);
    readyCache = { ok: !!(rows[0] && rows[0].ok), at: Date.now() };
  } catch (e) { readyCache = { ok: false, at: Date.now() }; }
  return readyCache.ok;
}

async function loadPerson(db, staffId) {
  const { rows: profiles } = await db.query(
    `SELECT id, staff_id, name, kind, position, enabled, days, from_time, to_time, date_from::text AS date_from, date_to::text AS date_to,
            other_bucket, digest_times, digest_channels
       FROM notify_profiles WHERE staff_id = $1 ORDER BY (kind = 'base') DESC, position, id`, [staffId]);
  if (!profiles.length) return { staff_id: staffId, profiles: [], state: {} };
  const ids = profiles.map(p => p.id);
  const [{ rows: rules }, { rows: digests }, { rows: st }] = await Promise.all([
    db.query('SELECT profile_id, category, bucket, channels, digest_id FROM notify_profile_rules WHERE profile_id = ANY($1::int[])', [ids]),
    db.query('SELECT id, profile_id, name, times, channels FROM notify_digests WHERE profile_id = ANY($1::int[]) ORDER BY id', [ids]),
    db.query('SELECT manual_profile_id, manual_until, swept_to FROM notify_state WHERE staff_id = $1', [staffId]),
  ]);
  for (const p of profiles) {
    p.rules = {};
    p.digests = digests.filter(d => d.profile_id === p.id).map(d => ({ id: Number(d.id), name: d.name, times: d.times, channels: d.channels }));
  }
  for (const r of rules) profiles.find(p => p.id === r.profile_id).rules[r.category] = { bucket: r.bucket, channels: r.channels, digest_id: r.digest_id == null ? null : Number(r.digest_id) };
  return { staff_id: staffId, profiles, state: st[0] || {} };
}

/** Is this kind a floor for this person? */
async function floorFor(db, staffId, category) {
  const f = meta(category).floor;
  if (!f) return null;
  try {
    if (f === 'dsl') {
      if (Number(staffId) === 1) return { reason: 'Safeguarding alerts always reach you: you are the owner. This cannot be switched off.' };
      const { rows } = await db.query('SELECT is_dsl, is_deputy_dsl FROM staff WHERE id = $1', [staffId]);
      if (rows[0] && (rows[0].is_dsl || rows[0].is_deputy_dsl)) return { reason: `Safeguarding alerts always reach the ${rows[0].is_dsl ? 'safeguarding lead' : 'deputy safeguarding lead'}. This cannot be switched off.` };
    }
    if (f === 'sickness') {
      const { rows } = await db.query('SELECT 1 FROM sickness_contacts WHERE staff_id = $1 AND active', [staffId]);
      if (rows[0]) return { reason: 'You are on the "Who Wren tells" list for sickness calls. This cannot be switched off.' };
    }
  } catch (e) {
    // If we cannot tell, keep the floor: a missed safeguarding alert is worse than an extra one.
    if (!/does not exist/.test(e.message)) return { reason: 'This alert cannot be switched off.' };
  }
  return null;
}

/** The dispatcher's question. Never throws: on any fault it returns null and the old behaviour applies. */
async function decide(db, staffId, category, now = new Date()) {
  try {
    if (!(await ready(db))) return null;
    const person = await loadPerson(db, staffId);
    if (!person.profiles.length) return null;
    return resolve(person, category, now, { floor: await floorFor(db, staffId, category) });
  } catch (e) { console.error('[notify-profiles] decide failed:', e.message); return null; }
}

/** Write down what was decided; hold it for a summary if that is the bucket. */
async function record(db, notificationId, staffId, category, plan, note) {
  const hidden = plan.bucket !== 'always';
  const { rowCount } = await db.query(
    `INSERT INTO notify_decisions (notification_id, staff_id, category, profile_id, profile_name, bucket, channels, rule, hidden)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (notification_id, staff_id) DO NOTHING`,
    [notificationId, staffId, category, plan.profile_id, plan.profile_name, plan.bucket, plan.channels, plan.rule + (note ? ` ${note}` : ''), hidden]);
  if (rowCount && plan.bucket === 'digest' && plan.profile_id) {
    await db.query('INSERT INTO notify_held (staff_id, profile_id, digest_id, category, notification_id) VALUES ($1,$2,$3,$4,$5)',
      [staffId, plan.profile_id, plan.digest_id, category, notificationId]);
  }
  return !!rowCount;
}

// ── merged summaries ────────────────────────────────────────────────────────────
/** The first summary time after an instant, or null if the list is empty. */
function nextSlot(times, after) {
  const list = (times || []).filter(t => HM.test(t)).sort();
  if (!list.length) return null;
  const start = london(after).ymd;
  for (let i = 0; i < 3; i++) for (const t of list) {
    const at = londonInstant(addDays(start, i), t);
    if (at > after) return at;
  }
  return null;
}
function summaryText(counts, since) {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((s, e) => s + e[1], 0);
  const l = london(since), today = london(new Date()).ymd;
  const when = l.ymd === today ? l.hm : `${new Date(since).toLocaleDateString('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short' })} ${l.hm}`;
  return { total, title: `${total} update${total === 1 ? '' : 's'} since ${when}`, body: entries.map(([k, n]) => `${n} × ${meta(k).name}`).join('\n') };
}

/** Send every summary that has come due. `send(db, staffId, title, body, link, channels)` returns the new notification id. */
async function sweepDigests(db, send, now = new Date()) {
  if (!(await ready(db))) return { sent: 0 };
  const { rows } = await db.query(`SELECT staff_id, profile_id, digest_id, min(created_at) AS oldest FROM notify_held WHERE sent_at IS NULL GROUP BY 1,2,3 LIMIT 200`);
  let sent = 0;
  for (const g of rows) {
    const person = await loadPerson(db, g.staff_id);
    const prof = person.profiles.find(p => p.id === g.profile_id);
    if (!prof) continue;
    const card = g.digest_id == null ? null : prof.digests.find(d => d.id === Number(g.digest_id));
    const due = nextSlot(card ? card.times : prof.digest_times, new Date(g.oldest));
    if (!due || due > now) continue;
    const claim = await db.query(
      `UPDATE notify_held SET sent_at = now() WHERE sent_at IS NULL AND staff_id = $1 AND profile_id = $2 AND digest_id IS NOT DISTINCT FROM $3 AND created_at <= $4 RETURNING id, category`,
      [g.staff_id, g.profile_id, g.digest_id, now]);
    if (!claim.rows.length) continue;
    const counts = {};
    for (const r of claim.rows) counts[r.category] = (counts[r.category] || 0) + 1;
    const t = summaryText(counts, new Date(g.oldest));
    // Only buzz on the channels of a summary while its own profile is the one in force; otherwise it waits quietly on the bell.
    const act = activeProfile(person, now).profile;
    const channels = act && act.id === prof.id ? cleanChannels(card ? card.channels : prof.digest_channels) : ['inapp'];
    try {
      const id = await send(db, g.staff_id, `${card ? card.name + ': ' : ''}${t.title}`, t.body, uniq(['inapp', ...channels]), claim.rows.map(r => Number(r.id)));
      await db.query('UPDATE notify_held SET summary_id = $2 WHERE id = ANY($1::bigint[])', [claim.rows.map(r => r.id), id]);
      sent++;
    } catch (e) {
      await db.query('UPDATE notify_held SET sent_at = NULL WHERE id = ANY($1::bigint[])', [claim.rows.map(r => r.id)]);
      console.error('[notify-profiles] summary failed:', e.message);
    }
  }
  return { sent };
}

// ── bell rows written straight into the table (about thirty places do) ───────────
const MANAGER_ROLES = ['manager', 'deputy_manager', 'admin'];
async function sweepBellOnly(db, queuePush, now = new Date()) {
  if (!(await ready(db))) return { looked: 0 };
  const { rows: people } = await db.query(
    `SELECT DISTINCT p.staff_id, s.role, COALESCE(st.swept_to, 0) AS swept_to FROM notify_profiles p JOIN staff s ON s.id = p.staff_id AND s.is_active
       LEFT JOIN notify_state st ON st.staff_id = p.staff_id`);
  let looked = 0;
  for (const who of people) {
    // 45 s old: long enough for the dispatcher to have written its own decision first.
    const { rows } = await db.query(
      `SELECT n.id, n.category, n.created_at::timestamptz AS at FROM notifications n
        WHERE n.id > $2 AND n.created_at < LOCALTIMESTAMP - interval '45 seconds'
          AND ((n.recipient_type = 'staff' AND n.recipient_id = $1) OR n.recipient_type = 'all-staff' OR (n.recipient_type = 'all-managers' AND $3))
          AND NOT EXISTS (SELECT 1 FROM notify_decisions d WHERE d.notification_id = n.id AND d.staff_id = $1)
          AND NOT EXISTS (SELECT 1 FROM notification_deliveries nd WHERE nd.notification_id = n.id AND nd.recipient_id = $1)
        ORDER BY n.id LIMIT 200`, [who.staff_id, who.swept_to, MANAGER_ROLES.includes(who.role)]);
    if (!rows.length) continue;
    const person = await loadPerson(db, who.staff_id);
    for (const n of rows) {
      const plan = resolve(person, n.category, new Date(n.at), { floor: await floorFor(db, who.staff_id, n.category) });
      looked++;
      if (!plan) continue;
      if (await record(db, n.id, who.staff_id, n.category, plan) && plan.bucket === 'always' && plan.channels.includes('push')) await queuePush(db, n.id, who.staff_id, plan);
    }
    await db.query(`INSERT INTO notify_state (staff_id, swept_to) VALUES ($1,$2) ON CONFLICT (staff_id) DO UPDATE SET swept_to = GREATEST(notify_state.swept_to, $2)`,
      [who.staff_id, rows[rows.length - 1].id]);
  }
  return { looked };
}

// ── "last week you got X; this profile would have sent Y" ───────────────────────
/**
 * Pure. rows: [{category, at, phone, other}] — one per notification the person could see.
 * forceProfileId null = follow the schedule as it stands.
 */
function simulate(person, rows, { forceProfileId = null, floors = {} } = {}) {
  const tally = { before: { bell: 0, phone: 0, other: 0 }, after: { bell: 0, phone: 0, other: 0, summaries: 0, held: 0, off: 0 }, kinds: {} };
  const slots = new Set();
  for (const r of rows) {
    const at = new Date(r.at);
    const k = tally.kinds[r.category] || (tally.kinds[r.category] = { category: r.category, name: meta(r.category).name, portal: meta(r.category).portal, before: 0, now: 0, summary: 0, off: 0 });
    k.before++; tally.before.bell++; tally.before.phone += r.phone ? 1 : 0; tally.before.other += r.other || 0;
    const plan = resolve(person, r.category, at, { floor: floors[r.category] || null, forceProfileId });
    if (!plan) { k.now++; tally.after.bell++; tally.after.phone += r.phone ? 1 : 0; tally.after.other += r.other || 0; continue; }
    if (plan.bucket === 'off') { k.off++; tally.after.off++; continue; }
    if (plan.bucket === 'always') {
      k.now++; tally.after.bell++;
      tally.after.phone += plan.channels.includes('push') ? 1 : 0;
      tally.after.other += plan.channels.filter(c => c === 'email' || c === 'telegram').length;
      continue;
    }
    k.summary++; tally.after.held++;
    const prof = person.profiles.find(p => p.id === plan.profile_id);
    const card = plan.digest_id && prof ? (prof.digests || []).find(d => d.id === plan.digest_id) : null;
    const due = prof ? nextSlot(card ? card.times : prof.digest_times, at) : null;
    const key = `${plan.profile_id}|${plan.digest_id || 0}|${due ? due.getTime() : 0}`;
    if (!slots.has(key)) {
      slots.add(key);
      const ch = cleanChannels(card ? card.channels : prof && prof.digest_channels);
      tally.after.summaries++; tally.after.bell++;
      tally.after.phone += ch.includes('push') ? 1 : 0;
      tally.after.other += ch.filter(c => c === 'email' || c === 'telegram').length;
    }
  }
  tally.kinds = Object.values(tally.kinds).sort((a, b) => b.before - a.before);
  return tally;
}

// ── ready-made starting points ──────────────────────────────────────────────────
const A = (...channels) => ({ bucket: 'always', channels: ['inapp', ...channels] });
const TEMPLATES = {
  wfh: { name: 'Working from home', blurb: 'Weekdays 08:00–18:00. Parents (bell and email), safeguarding and staff absence (bell, phone and email) straight away; the rest merged at 12:00 and 16:00.',
    profile: { days: [1, 2, 3, 4, 5], from_time: '08:00', to_time: '18:00', other_bucket: 'digest', digest_times: ['12:00', '16:00'], digest_channels: ['inapp'] },
    rules: { parent_message_received: A('email'), parent_message_urgent: A('push', 'email'), safeguarding_logged: A('push', 'email'), safeguarding_assigned: A('push', 'email'),
      staff_sick: A('push', 'email'), staff_sick_priority: A('push', 'email'), staff_absent_unauthorised: A('push', 'email') },
    digests: [] },
  holiday: { name: 'On holiday', blurb: 'Set the dates. Only safeguarding and sickness calls; everything else is off (locked alerts stay quietly on the bell).',
    profile: { days: [], from_time: null, to_time: null, other_bucket: 'off', digest_times: ['08:00'], digest_channels: ['inapp'] },
    rules: { safeguarding_logged: A('push'), safeguarding_assigned: A('push'), staff_sick_priority: A('push') }, digests: [] },
  evenings: { name: 'Evenings', blurb: 'Every day 18:00–07:00. Urgent things straight away; the rest waits for 07:30.',
    profile: { days: [1, 2, 3, 4, 5, 6, 7], from_time: '18:00', to_time: '07:00', other_bucket: 'digest', digest_times: ['07:30'], digest_channels: ['inapp'] },
    rules: { safeguarding_logged: A('push'), safeguarding_assigned: A('push'), incident_severe: A('push'), parent_message_urgent: A('push'), staff_sick_priority: A('push'), doorbell_pressed: { bucket: 'off', channels: [] } },
    digests: [] },
  quieter: { name: 'In nursery, quieter', blurb: 'Your usual settings, but sign-ins, clock reminders, task nudges and observations merged into summaries.',
    profile: { days: [], from_time: null, to_time: null, other_bucket: 'base', digest_times: ['16:00'], digest_channels: ['inapp'] },
    rules: {},
    digests: [
      { name: 'Sign-ins and outs', times: ['10:00', '16:00'], channels: ['inapp'], kinds: ['staff_signed_in_out', 'child_signed_in_out', 'staff_clock_forgot_in', 'staff_clock_forgot_out'] },
      { name: 'Observations today', times: ['16:30'], channels: ['inapp'], kinds: ['observation_published', 'observation_pending_review', 'observation_comment'] },
      { name: 'Tasks', times: ['08:30', '15:00'], channels: ['inapp'], kinds: ['task_nudge', 'task_due', 'task_reminder'] },
    ] },
};

module.exports = {
  CATALOGUE, CHANNELS, BUCKETS, HM, TEMPLATES, MANAGER_ROLES,
  meta, isLocked, london, londonInstant, covers, activeProfile, resolve, simulate, nextSlot, summaryText,
  ready, loadPerson, floorFor, decide, record, sweepDigests, sweepBellOnly,
  _resetReady: () => { readyCache = { ok: false, at: 0 }; },
  isInAppOnly, defaultModeForCategory,
};
