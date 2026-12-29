'use strict';
const ER = require('./employment-rules');
const SL = require('./sickness-line');

const CHANNELS = Object.freeze(['push', 'telegram', 'sms', 'call', 'email']);
const EXTERNAL = Object.freeze(['telegram', 'sms', 'call', 'email']);
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const EXPIRES_HOURS = 24;

const isTestDb = () => /_dev$/i.test(String(process.env.PG_DB || process.env.PG_DATABASE || '')) || String(process.env.MAIL_DISABLED || '').toLowerCase() === 'true';
const NAME = `COALESCE(NULLIF(s.preferred_name, ''), s.first_name) || ' ' || s.last_name`;

// ── the list ────────────────────────────────────────────────────────────────────────────────────
async function listContacts(db, { all = false } = {}) {
  const { rows } = await db.query(
    `SELECT c.id, c.staff_id, c.position, c.channels, c.phone, c.days, c.from_time, c.to_time, c.keep_trying, c.wait_minutes, c.active,
            ${NAME} AS name, s.role, (COALESCE(s.telegram_chat_id::text, '') NOT IN ('', '000000000')) AS has_telegram,
            (COALESCE(NULLIF(c.phone, ''), s.phone) IS NOT NULL) AS has_phone, (s.email IS NOT NULL) AS has_email,
            (SELECT count(*)::int FROM push_subscriptions p WHERE p.staff_id = c.staff_id) AS phones_signed_up
       FROM sickness_contacts c JOIN staff s ON s.id = c.staff_id
      WHERE s.is_active = true ${all ? '' : 'AND c.active'}
      ORDER BY c.position, c.id`);
  return rows;
}

function cleanContact(c, i) {
  const bad = m => { const e = new Error(m); e.status = 400; throw e; };
  const staffId = Number(c.staff_id);
  if (!Number.isInteger(staffId) || staffId < 1) bad(`Person ${i + 1}: pick who it is.`);
  const channels = [...new Set((Array.isArray(c.channels) ? c.channels : []).filter(x => CHANNELS.includes(x)))];
  const days = [...new Set((Array.isArray(c.days) ? c.days : []).map(Number).filter(d => d >= 1 && d <= 7))].sort();
  if (!days.length) bad(`Person ${i + 1}: pick at least one day.`);
  const from = String(c.from_time || ''), to = String(c.to_time || '');
  if (!HM.test(from) || !HM.test(to) || from >= to) bad(`Person ${i + 1}: the hours need to be like 06:00 to 18:00.`);
  const wait = Number(c.wait_minutes == null ? 10 : c.wait_minutes);
  if (!Number.isInteger(wait) || wait < 2 || wait > 120) bad(`Person ${i + 1}: wait between 2 and 120 minutes.`);
  const phone = String(c.phone || '').trim();
  if (phone && !/^\+?[\d ()-]{9,20}$/.test(phone)) bad(`Person ${i + 1}: that phone number does not look right.`);
  return { staff_id: staffId, position: i + 1, channels, phone: phone || null, days, from_time: from, to_time: to, keep_trying: c.keep_trying !== false, wait_minutes: wait };
}

/** The whole list, in order. Anybody left off is switched off, not deleted. */
async function saveContacts(db, list, by) {
  if (!Array.isArray(list) || list.length > 12) { const e = new Error('Send the list, up to 12 people.'); e.status = 400; throw e; }
  const clean = list.map(cleanContact);
  if (new Set(clean.map(c => c.staff_id)).size !== clean.length) { const e = new Error('Somebody is on the list twice.'); e.status = 400; throw e; }
  if (clean.length) {
    const { rows } = await db.query('SELECT count(*)::int AS n FROM staff WHERE id = ANY($1::int[]) AND is_active = true', [clean.map(c => c.staff_id)]);
    if (rows[0].n !== clean.length) { const e = new Error('Somebody on the list is not an active member of staff.'); e.status = 400; throw e; }
  }
  await db.query('UPDATE sickness_contacts SET active = false, updated_by = $2, updated_at = now() WHERE active AND NOT (staff_id = ANY($1::int[]))', [clean.map(c => c.staff_id), by || null]);
  for (const c of clean) {
    await db.query(
      `INSERT INTO sickness_contacts (staff_id, position, channels, phone, days, from_time, to_time, keep_trying, wait_minutes, active, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10,now())
       ON CONFLICT (staff_id) DO UPDATE SET position=$2, channels=$3, phone=$4, days=$5, from_time=$6, to_time=$7, keep_trying=$8, wait_minutes=$9, active=true, updated_by=$10, updated_at=now()`,
      [c.staff_id, c.position, c.channels, c.phone, c.days, c.from_time, c.to_time, c.keep_trying, c.wait_minutes, by || null]);
  }
  return listContacts(db);
}

// ── hours ───────────────────────────────────────────────────────────────────────────────────────
function inHours(c, now) {
  const lp = ER.londonParts(now);
  return (c.days || []).includes(ER.isoDow(lp.ymd)) && lp.hm >= c.from_time && lp.hm < c.to_time;
}
/** The next moment anybody on the list is within their hours (looks 8 days ahead). Null if never. */
function nextOpening(contacts, now) {
  const lp = ER.londonParts(now);
  let best = null;
  for (let i = 0; i < 9; i++) {
    const day = ER.addDays(lp.ymd, i);
    for (const c of contacts) {
      if (!(c.days || []).includes(ER.isoDow(day))) continue;
      const at = ER.londonInstant(day, c.from_time);
      if (at.getTime() > now.getTime() && (!best || at < best)) best = at;
    }
    if (best) return best;
  }
  return null;
}

// ── what an alert says ──────────────────────────────────────────────────────────────────────────
async function describe(db, alert) {
  const { rows } = await db.query(
    `SELECT r.id AS report_id, r.staff_id, r.status, r.rota_gap, r.cover_needs IS NOT NULL AS has_cover_needs, ${NAME} AS name,
            a.start_date::text AS start_date, a.end_date::text AS end_date, r.reported_at
       FROM sickness_reports r LEFT JOIN staff s ON s.id = r.staff_id LEFT JOIN absence_requests a ON a.id = r.absence_request_id
      WHERE r.id = $1`, [alert.report_id]);
  const r = rows[0];
  const today = ER.londonParts(new Date()).ymd;
  if (!r || !r.staff_id) {
    return { report_id: Number(alert.report_id), who: null, title: 'Sickness line: somebody rang and could not be matched', line: 'Ring them back.',
      outside: 'Wren: somebody rang the sickness line and could not be matched. Open Wren and press "I\'ve got this".' };
  }
  const day = SL.shortDay(r.start_date || today, today);
  const gap = (r.rota_gap || []).length ? r.rota_gap.map(g => `${g.start}–${g.end}${g.room ? ' ' + g.room : ''}`).join(', ') : 'no shift on the rota';
  return {
    report_id: Number(r.report_id), staff_id: r.staff_id, who: r.name, start_date: r.start_date, end_date: r.end_date, shifts: gap,
    title: `Absence call: ${r.name}, ${day}. Please take it on`,
    line: `Shift to cover: ${gap}.${r.has_cover_needs ? ' They said there is something to pick up today.' : ''} Press "I've got this" so the others stop being told.`,
    outside: `Wren: a member of staff has rung in absent for ${day}. Open Wren and press "I've got this".`,
  };
}

// ── sending ─────────────────────────────────────────────────────────────────────────────────────
function e164(n) {
  const d = String(n || '').replace(/[^\d+]/g, '');
  if (/^\+\d{10,15}$/.test(d)) return d;
  if (/^0\d{9,10}$/.test(d)) return '+44' + d.slice(1);
  return null;
}

/** The real senders. Tests replace them. Each returns { outcome, note }. */
const SENDERS = {
  async inapp(db, c, msg, { push, alertId }) {
    const nd = require('../services/notification-dispatcher');
    const id = await nd.notifyAsync('staff_sick_priority', 'staff', c.staff_id, msg.title, msg.line,
      { priority: 'urgent', ignoreQuiet: true, skipUserGate: true, skipDedup: true, push: push && !isTestDb(), email: false,
        link: '/absence-alert.html#alert-' + alertId, relatedTable: 'sickness_alerts', relatedId: Number(alertId) });
    return id;
  },
  async telegram(db, c, msg) {
    if (String(process.env.TELEGRAM_ALERTS || '').toLowerCase() !== 'on') return { outcome: 'unavailable', note: 'Telegram alerts are switched off on this server.' };
    const { rows } = await db.query('SELECT telegram_chat_id::text AS chat FROM staff WHERE id = $1', [c.staff_id]);
    if (!rows[0] || !rows[0].chat || rows[0].chat === '000000000') return { outcome: 'unavailable', note: 'No Telegram linked for them.' };
    const r = await require('./notifications').sendTelegramNow({ chat_id: rows[0].chat, text: msg.outside, parse_mode: null });
    return r.ok ? { outcome: r.skipped ? 'test_only' : 'sent' } : { outcome: 'failed', note: 'Telegram did not accept it.' };
  },
  async sms(db, c, msg) { return phoneSend(db, c, msg, 'sms'); },
  async call(db, c, msg) { return phoneSend(db, c, msg, 'call'); },
  async email(db, c, msg) {
    const { rows } = await db.query(`SELECT s.email, (SELECT value FROM settings WHERE key = 'staff_email_enabled') AS on FROM staff s WHERE s.id = $1`, [c.staff_id]);
    if (!rows[0] || !rows[0].email) return { outcome: 'unavailable', note: 'No email address on their record.' };
    if (rows[0].on !== 'true') return { outcome: 'unavailable', note: 'Staff email is switched off in Wren.' };
    const r = await require('../utils/email').sendEmail({ to: rows[0].email, subject: 'Wren: please take on an absence call', text: msg.outside, eventType: 'sickness_alert' });
    return r && r.skipped ? { outcome: 'unavailable', note: r.reason || 'not sent' } : { outcome: 'sent' };
  },
};

async function phoneSend(db, c, msg, kind) {
  const { rows } = await db.query('SELECT phone FROM staff WHERE id = $1', [c.staff_id]);
  const to = e164(c.phone || (rows[0] && rows[0].phone));
  if (!to) return { outcome: 'unavailable', note: 'No usable phone number.' };
  const store = require('./phone/store');
  const cfg = await store.getConfig();
  const creds = await store.getCredentials('twilio');
  const from = e164(cfg.caller_id);
  if (!creds.account_sid || !creds.api_key_sid || !creds.api_key_secret || !from) return { outcome: 'unavailable', note: 'The phone line is not set up to text or ring (Roost → Phone → Connect).' };
  const tw = require('./phone/twilio');
  if (kind === 'sms') await tw.sendText(creds, { from, to, body: msg.outside });
  else await tw.ringAndSay(creds, { from, to, text: msg.outside });
  return { outcome: 'sent' };
}

async function externalAllowed(db) {
  if (isTestDb()) return { ok: false, outcome: 'test_only', note: 'Test system: nothing leaves Wren.' };
  const v = await SL.readSetting(db, 'sickness_alert_send');
  if (v !== 'true') return { ok: false, outcome: 'switched_off', note: 'Sending outside Wren is not switched on (Who Wren tells).' };
  return { ok: true };
}

async function attempt(db, alertId, staffId, channel, outcome, note) {
  await db.query('INSERT INTO sickness_alert_attempts (alert_id, staff_id, channel, outcome, note) VALUES ($1,$2,$3,$4,$5)', [alertId, staffId, channel, outcome, note || null]);
}

async function tell(db, alert, c, senders) {
  const msg = await describe(db, alert);
  const wantsPush = c.channels.includes('push');
  try {
    await senders.inapp(db, c, msg, { push: wantsPush, alertId: alert.id });
    await attempt(db, alert.id, c.staff_id, 'bell', 'sent');
    if (wantsPush) {
      const { rows } = await db.query('SELECT count(*)::int AS n FROM push_subscriptions WHERE staff_id = $1', [c.staff_id]);
      if (isTestDb()) await attempt(db, alert.id, c.staff_id, 'push', 'test_only', 'Test system: no phone is buzzed.');
      else await attempt(db, alert.id, c.staff_id, 'push', rows[0].n ? 'queued' : 'unavailable', rows[0].n ? null : 'None of their phones has notifications turned on.');
    }
  } catch (e) { await attempt(db, alert.id, c.staff_id, 'bell', 'failed', 'Wren could not write the notification.'); console.error('[sickness-alerts] bell failed:', e.message); }
  for (const ch of c.channels.filter(x => EXTERNAL.includes(x))) {
    const gate = await externalAllowed(db);
    if (!gate.ok) { await attempt(db, alert.id, c.staff_id, ch, gate.outcome, gate.note); continue; }
    try { const r = await senders[ch](db, c, msg); await attempt(db, alert.id, c.staff_id, ch, r.outcome, r.note); }
    catch (e) { console.error(`[sickness-alerts] ${ch} failed:`, e.message); await attempt(db, alert.id, c.staff_id, ch, 'failed', 'It did not go.'); }
  }
}

/** Move one alert on by one person, if it is due. */
async function advance(db, alertId, { now = new Date(), senders = SENDERS } = {}) {
  // claimed first, so two ticks cannot both ring the same person
  const { rows } = await db.query(
    `UPDATE sickness_alerts SET next_try_at = $2::timestamptz + interval '5 minutes', updated_at = now()
      WHERE id = $1 AND state = 'open' AND (next_try_at IS NULL OR next_try_at <= $2::timestamptz) RETURNING *`, [alertId, now]);
  const a = rows[0];
  if (!a) return { moved: false };
  const set = (state, step, next) => db.query('UPDATE sickness_alerts SET state = $2, step = $3, next_try_at = $4, updated_at = now() WHERE id = $1', [a.id, state, step, next]);
  if (now.getTime() - new Date(a.created_at).getTime() > EXPIRES_HOURS * 3600000) return giveUp(db, a, set);
  const { rows: rep } = await db.query('SELECT staff_id FROM sickness_reports WHERE id = $1', [a.report_id]);
  const all = (await listContacts(db)).filter(c => c.staff_id !== (rep[0] && rep[0].staff_id));   // never tell the person who is off
  if (!all.length) { await set('nobody_listed', a.step, null); return { moved: false, state: 'nobody_listed' }; }
  const { rows: tried } = await db.query('SELECT DISTINCT staff_id FROM sickness_alert_attempts WHERE alert_id = $1', [a.id]);
  const done = new Set(tried.map(t => t.staff_id));
  const open = all.filter(c => inHours(c, now));
  // First round: everybody once, in order. Once there is nobody new within their hours, go round again among
  // the "keep trying" people who are (also while somebody further down the list has not started their day).
  let next = open.find(c => !done.has(c.staff_id));
  if (!next) {
    const keen = open.filter(c => c.keep_trying && done.has(c.staff_id));
    if (keen.length) {
      const { rows: last } = await db.query(`SELECT staff_id, max(id) AS m FROM sickness_alert_attempts WHERE alert_id = $1 GROUP BY staff_id`, [a.id]);
      const when = new Map(last.map(l => [l.staff_id, Number(l.m)]));
      next = keen.slice().sort((x, y) => (when.get(x.staff_id) || 0) - (when.get(y.staff_id) || 0) || x.position - y.position)[0];
    } else if (all.every(c => done.has(c.staff_id)) && !all.some(c => c.keep_trying)) return giveUp(db, a, set);
  }
  if (!next) {   // nobody who is still to be told is within their hours
    const waiting = all.filter(c => !done.has(c.staff_id) || c.keep_trying);
    const at = nextOpening(waiting, now);
    if (!at) return giveUp(db, a, set);
    await set('open', a.step, at);
    return { moved: false, waiting_until: at };
  }
  await tell(db, a, next, senders);
  await set('open', a.step + 1, new Date(now.getTime() + next.wait_minutes * 60000));
  return { moved: true, told: next.staff_id };
}

async function giveUp(db, a, set) {
  await set('exhausted', a.step, null);
  try {
    require('../services/notification-dispatcher').notify('staff_sick', 'all-managers', null, 'Nobody has taken on an absence call',
      'Wren has stopped trying. Open Roost → Sickness line.', { priority: 'high', link: '/sickness-line.html#report-' + a.report_id, skipDedup: true });
  } catch (e) { console.error('[sickness-alerts] give-up notify failed:', e.message); }
  return { moved: false, state: 'exhausted' };
}

/** A new call: one alert, and the first person told straight away. */
async function raise(db, reportId, opt = {}) {
  const now = opt.now || new Date();
  const { rows } = await db.query(
    `INSERT INTO sickness_alerts (report_id, next_try_at, created_at) VALUES ($1, $2, $2) ON CONFLICT (report_id) DO NOTHING RETURNING id`, [reportId, now]);
  if (!rows[0]) return { alert_id: null };
  const r = await advance(db, rows[0].id, { now, senders: opt.senders });
  return Object.assign({ alert_id: Number(rows[0].id) }, r);
}

async function tick(db, opt = {}) {
  const now = opt.now || new Date();
  const { rows } = await db.query(`SELECT id FROM sickness_alerts WHERE state = 'open' AND next_try_at <= $1 ORDER BY id LIMIT 20`, [now]);
  let told = 0;
  for (const r of rows) { const x = await advance(db, r.id, { now, senders: opt.senders }); if (x.moved) told++; }
  return { due: rows.length, told };
}

/** "I've got this." Anybody on the list, or a manager on Roost. Stops the trying and tells those already told. */
async function acknowledge(db, alertId, staffId, { isManager = false, now = new Date() } = {}) {
  const { rows: a0 } = await db.query('SELECT * FROM sickness_alerts WHERE id = $1', [alertId]);
  if (!a0[0]) { const e = new Error('No such alert'); e.status = 404; throw e; }
  const { rows: on } = await db.query('SELECT 1 FROM sickness_contacts WHERE staff_id = $1 AND active', [staffId]);
  if (!on[0] && !isManager) { const e = new Error('You are not on the list of people Wren tells.'); e.status = 403; throw e; }
  const { rows: rep } = await db.query('SELECT staff_id FROM sickness_reports WHERE id = $1', [a0[0].report_id]);
  if (rep[0] && rep[0].staff_id === staffId) { const e = new Error('Somebody else has to take on your own absence.'); e.status = 403; throw e; }
  const { rows } = await db.query(
    `UPDATE sickness_alerts SET state = 'acknowledged', acknowledged_by = $2, acknowledged_at = $3, next_try_at = NULL, updated_at = now()
      WHERE id = $1 AND acknowledged_by IS NULL AND state IN ('open','exhausted','nobody_listed') RETURNING *`, [alertId, staffId, now]);
  const { rows: who } = await db.query(`SELECT ${NAME} AS name FROM staff s WHERE s.id = $1`, [a0[0].acknowledged_by || staffId]);
  if (!rows[0]) return { already: true, by: a0[0].acknowledged_by ? who[0].name : null, state: a0[0].state };
  const { rows: told } = await db.query('SELECT DISTINCT staff_id FROM sickness_alert_attempts WHERE alert_id = $1 AND staff_id <> $2', [alertId, staffId]);
  for (const t of told) {
    try {
      require('../services/notification-dispatcher').notify('staff_sick', 'staff', t.staff_id, `${who[0].name} has taken on the absence call`,
        'Nothing more for you to do unless they ask.', { link: '/absence-alert.html#alert-' + alertId, skipDedup: true, push: false });
    } catch (e) { console.error('[sickness-alerts] ack notify failed:', e.message); }
  }
  return { already: false, by: who[0].name, state: 'acknowledged' };
}

/** The absence has ended: nothing left to chase. */
async function closeFor(db, absenceId) {
  await db.query(`UPDATE sickness_alerts SET state = 'closed', next_try_at = NULL, updated_at = now()
    WHERE state = 'open' AND report_id IN (SELECT id FROM sickness_reports WHERE absence_request_id = $1)`, [absenceId]);
}

async function attemptsFor(db, alertIds) {
  if (!alertIds.length) return new Map();
  const { rows } = await db.query(
    `SELECT t.alert_id, t.channel, t.outcome, t.note, t.attempted_at, ${NAME} AS name FROM sickness_alert_attempts t JOIN staff s ON s.id = t.staff_id
      WHERE t.alert_id = ANY($1::bigint[]) ORDER BY t.id`, [alertIds]);
  const m = new Map();
  for (const r of rows) { const k = Number(r.alert_id); if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
  return m;
}

/** The alerts one person should see: the open ones and the last two days'. Names and shifts, never health. */
async function forPerson(db, staffId, { isManager = false } = {}) {
  const { rows: on } = await db.query('SELECT 1 FROM sickness_contacts WHERE staff_id = $1 AND active', [staffId]);
  if (!on[0] && !isManager) return { listed: false, alerts: [] };
  const { rows } = await db.query(
    `SELECT a.*, (SELECT ${NAME} FROM staff s WHERE s.id = a.acknowledged_by) AS acknowledged_name
       FROM sickness_alerts a JOIN sickness_reports r ON r.id = a.report_id
      WHERE (a.state = 'open' OR a.created_at > now() - interval '2 days') AND COALESCE(r.staff_id, 0) <> $1
        AND ($2 OR EXISTS (SELECT 1 FROM sickness_alert_attempts t WHERE t.alert_id = a.id AND t.staff_id = $1) OR a.state = 'open')
      ORDER BY (a.state IN ('open','exhausted','nobody_listed')) DESC, a.id DESC LIMIT 20`, [staffId, isManager]);
  const tries = isManager ? await attemptsFor(db, rows.map(r => r.id)) : new Map();
  const alerts = [];
  for (const a of rows) {
    const d = await describe(db, a);
    alerts.push({ id: Number(a.id), report_id: Number(a.report_id), state: a.state, created_at: a.created_at, who: d.who, shifts: d.shifts || null,
      start_date: d.start_date || null, end_date: d.end_date || null, acknowledged_by: a.acknowledged_name, acknowledged_at: a.acknowledged_at,
      next_try_at: a.next_try_at, attempts: tries.get(Number(a.id)) || [] });
  }
  return { listed: !!on[0], alerts };
}

let timer = null;
/** Once a minute, in the running server. */
function start(getPool) {
  if (timer) return;
  timer = setInterval(() => { tick(getPool()).catch(e => { if (!/does not exist/.test(e.message)) console.error('[sickness-alerts] tick failed:', e.message); }); }, 60000);
  if (timer.unref) timer.unref();
}

module.exports = { CHANNELS, EXTERNAL, SENDERS, isTestDb, listContacts, saveContacts, inHours, nextOpening, describe, e164, raise, advance, tick, acknowledge, closeFor, attemptsFor, forPerson, externalAllowed, start };
