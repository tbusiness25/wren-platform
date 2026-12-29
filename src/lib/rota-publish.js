'use strict';
const data = require('./rota-data');
const { snapshotOf } = require('./rota-builder');

const LONDON = 'Europe/London';
function londonParts(d) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: LONDON, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
    .formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute), weekday: p.weekday };
}
/** When a rota push may leave: null = now; otherwise the next 07:00 London. */
function quietUntil(now = new Date()) {
  const p = londonParts(now);
  if (p.hour >= 7 && p.hour < 20) return null;
  const day = p.hour >= 20 ? data.addDays(p.date, 1) : p.date;
  const guess = new Date(`${day}T07:00:00Z`);
  return new Date(guess.getTime() - (londonParts(guess).hour - 7) * 3600000);
}

async function isOn(db, key, dflt = false) {
  const v = await data.setting(db, key);
  return v == null ? dflt : String(v).trim().toLowerCase() === 'true';
}

const fmtDay = d => new Date(d + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).replace(',', '');
const weekWords = ws => new Date(ws + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const plus = (t, mins) => { const [h, m] = t.split(':').map(Number); const x = h * 60 + m + mins; return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`; };

/** "08:00–18:00 Baby Room, lunch 12:30–13:30, Pre-school 13:30–14:00" */
function shiftText(s, rooms) {
  if (!s) return 'not working';
  if (s.is_absent) return 'away';
  const room = id => (rooms.find(r => r.id === Number(id)) || {}).name || 'room to be confirmed';
  let t = `${s.planned_start || '?'}–${s.planned_end || '?'} ${room(s.room_id)}`;
  if (s.break_start && s.break_mins) t += `, lunch ${s.break_start}–${plus(s.break_start, s.break_mins)}`;
  for (const c of s.covers || []) t += `, ${room(c.room_id)} ${c.from}–${c.to}`;
  return t;
}

const key = s => `${s.staff_id}|${s.shift_date}|${s.slot || 'FULL'}`;
const face = s => JSON.stringify([s.planned_start, s.planned_end, s.room_id || null, s.break_start || null, s.break_mins || 0, !!s.is_absent, (s.covers || []).map(c => [c.from, c.to, c.room_id])]);
/** Shift-by-shift differences between two snapshots. */
function changesBetween(before, after) {
  const a = new Map(before.map(s => [key(s), s])), b = new Map(after.map(s => [key(s), s]));
  const out = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const o = a.get(k) || null, n = b.get(k) || null;
    if (o && n && face(o) === face(n)) continue;
    const any = n || o;
    out.push({ staff_id: any.staff_id, shift_date: any.shift_date, slot: any.slot || 'FULL', old: o, new: n });
  }
  return out.sort((x, y) => x.shift_date.localeCompare(y.shift_date) || x.staff_id - y.staff_id);
}

/** The message for one person: their own shifts and nothing about anybody else. */
function messageFor(staffId, { ws, version, shifts, changes, rooms, detail }) {
  const changed = version > 1;
  if (!detail) {
    return { category: changed ? 'rota_changed' : 'rota_published',
      title: changed ? `Your rota has changed — w/c ${weekWords(ws)}` : `Your rota is published — w/c ${weekWords(ws)}`,
      body: 'Tap to view your shifts for the week.' };
  }
  if (changed) {
    return { category: 'rota_changed', title: `Your rota has changed — w/c ${weekWords(ws)}`,
      body: changes.filter(c => c.staff_id === staffId).map(c => `${fmtDay(c.shift_date)}: ${shiftText(c.old, rooms)} → ${shiftText(c.new, rooms)}`).join('\n') };
  }
  return { category: 'rota_published', title: `Your shifts — w/c ${weekWords(ws)}`,
    body: shifts.filter(s => s.staff_id === staffId).sort((a, b) => a.shift_date.localeCompare(b.shift_date)).map(s => `${fmtDay(s.shift_date)}: ${shiftText(s, rooms)}`).join('\n') };
}

/** The one answer to "who hears about this": everybody with a shift the first time, after that only people whose shifts changed. */
const peopleToTell = (again, shifts, changes) =>
  [...new Set((again ? changes : shifts.filter(s => !s.is_absent)).map(s => s.staff_id))].sort((a, b) => a - b);

/** 2233: what onPublish would do, asked before anything goes. Reads only. */
async function wouldTell(db, weekId, weekStart) {
  const shifts = snapshotOf(await data.weekShifts(db, data.mondayOf(weekStart)));
  const { rows: prev } = await db.query('SELECT version, shifts FROM rota_publications WHERE rota_week_id = $1 ORDER BY version DESC LIMIT 1', [weekId]);
  const again = prev.length > 0;
  return { again, people: peopleToTell(again, shifts, again ? changesBetween(prev[0].shifts, shifts) : []) };
}

/** Record the version and tell the people concerned. deps.notify is injected in tests. */
async function onPublish(db, weekId, weekStart, { userId = null, urgent = false, now = new Date(), notify } = {}) {
  const ws = data.mondayOf(weekStart);
  const shifts = snapshotOf(await data.weekShifts(db, ws));
  const { rows: prev } = await db.query('SELECT version, shifts FROM rota_publications WHERE rota_week_id = $1 ORDER BY version DESC LIMIT 1', [weekId]);
  const changes = prev.length ? changesBetween(prev[0].shifts, shifts) : [];
  // publishing again with nothing changed is not a new version and tells nobody
  if (prev.length && !changes.length) return { version: prev[0].version, changes: 0, told: [], push: false };
  const version = prev.length ? prev[0].version + 1 : 1;
  await db.query('INSERT INTO rota_publications (rota_week_id, week_start, version, published_by, urgent, shifts) VALUES ($1,$2,$3,$4,$5,$6)',
    [weekId, ws, version, userId, !!urgent, JSON.stringify(shifts)]);
  await db.query('UPDATE rota_weeks SET version = $1 WHERE id = $2', [version, weekId]);
  for (const c of changes) {
    await db.query('INSERT INTO rota_changes (rota_week_id, version, staff_id, shift_date, slot, old_shift, new_shift) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [weekId, version, c.staff_id, c.shift_date, c.slot, c.old ? JSON.stringify(c.old) : null, c.new ? JSON.stringify(c.new) : null]);
  }
  const detail = await isOn(db, 'rota_publish_push');
  const rooms = await data.loadRooms(db);
  const people = peopleToTell(version > 1, shifts, changes);
  const send = notify || require('../services/notification-dispatcher').notifyAsync;
  const notBefore = urgent ? null : quietUntil(now);
  const told = [];
  for (const staffId of people) {
    const m = messageFor(staffId, { ws, version, shifts, changes, rooms, detail });
    const options = { relatedTable: 'rota_weeks', relatedId: weekId, link: '/my-shifts.html', skipDedup: version > 1 };
    if (notBefore) options.pushNotBefore = notBefore;
    try { await send(m.category, 'staff', staffId, m.title, m.body, options); told.push(staffId); }
    catch (e) { console.error('[rota-publish] could not tell staff', staffId, e.message); }
  }
  return { version, changes: changes.length, told, push: detail, push_not_before: notBefore };
}

// ── What a member of staff sees ──────────────────────────────────────────────
/** { published, version, being_edited, shifts, changes } for one week; published=false hides it. */
async function visibleWeek(db, weekStart) {
  const ws = data.mondayOf(weekStart);
  const none = { week_start: ws, published: false, version: 0, being_edited: false, shifts: [], changes: [] };
  const { rows: w } = await db.query('SELECT id, status, published_at FROM rota_weeks WHERE week_start = $1', [ws]);
  if (!w.length) return none;
  const { rows: p } = await db.query('SELECT version, shifts, published_at FROM rota_publications WHERE rota_week_id = $1 ORDER BY version DESC LIMIT 1', [w[0].id]);
  const locked = !!w[0].published_at;
  if (!locked && !(p.length && w[0].status === 'published')) return none;
  const shifts = locked ? snapshotOf(await data.weekShifts(db, ws)) : p[0].shifts;
  let changes = [];
  if (p.length) {
    const { rows: rec } = await db.query(`SELECT staff_id, shift_date::text AS shift_date, slot, old_shift, new_shift FROM rota_changes WHERE rota_week_id = $1 AND version = $2`, [w[0].id, p[0].version]);
    const m = new Map(rec.map(c => [`${c.staff_id}|${c.shift_date}|${c.slot}`, { staff_id: c.staff_id, shift_date: c.shift_date, slot: c.slot, old: c.old_shift, new: c.new_shift }]));
    if (locked) for (const c of changesBetween(p[0].shifts, shifts)) {          // changed since, without a republish (absence, claimed shift)
      const k = `${c.staff_id}|${c.shift_date}|${c.slot}`;
      m.set(k, { ...c, old: m.has(k) ? m.get(k).old : c.old });
    }
    changes = [...m.values()].filter(c => !(c.old && c.new && face(c.old) === face(c.new)));
  }
  return { week_start: ws, published: true, version: p.length ? p[0].version : 0, being_edited: !locked, shifts, changes };
}

// ── The Friday reminder ──────────────────────────────────────────────────────
/**
 * Friday from 14:00 London: if next week is not published, tell the rota approver(s) once.
 * Runs on the notification poller. Never on a dev database unless a test injects the senders.
 */
async function remindIfUnpublished(db, { now = new Date(), notify, telegram } = {}) {
  const p = londonParts(now);
  if (p.weekday !== 'Fri' || p.hour < 14 || p.hour >= 18) return { sent: false, why: 'not Friday afternoon' };
  if (!notify && require('./notifications').isDevEnvironment()) return { sent: false, why: 'dev' };
  if (!(await isOn(db, 'rota_builder_enabled'))) return { sent: false, why: 'rota builder not switched on' };   // rc8 gate
  if (!(await isOn(db, 'rota_publish_reminder', true))) return { sent: false, why: 'switched off' };
  const next = data.addDays(data.mondayOf(p.date), 7);
  const { rows: w } = await db.query('SELECT published_at FROM rota_weeks WHERE week_start = $1', [next]);
  if (w.length && w[0].published_at) return { sent: false, why: 'published', week_start: next };
  const ratio = require('../services/ratio-engine');
  let open = 0;
  for (let i = 0; i < 5; i++) if (!(await ratio.closedReason(db, data.addDays(next, i)))) open++;
  if (!open) return { sent: false, why: 'closed all week', week_start: next };
  const claimed = await db.query('INSERT INTO rota_publish_reminders (week_start) VALUES ($1) ON CONFLICT DO NOTHING', [next]);
  if (!claimed.rowCount) return { sent: false, why: 'already reminded', week_start: next };
  const title = `Next week's rota is not published — w/c ${weekWords(next)}`;
  const body = 'Staff have been told it will be out by 6 pm today.';
  const ids = await require('./staffing-approvers').approverIds(db);
  const send = notify || require('../services/notification-dispatcher').notifyAsync;
  for (const id of ids) await send('rota_publish_due', 'staff', id, title, body, { relatedTable: 'rota_publish_reminders', link: '/rota.html' });
  if (telegram || process.env.TELEGRAM_ALERTS === 'on') {
    const tg = telegram || require('./notifications').sendTelegramNow;
    await tg({ text: `${title}. ${body}`, parse_mode: null });
  }
  return { sent: true, week_start: next, told: ids };
}

module.exports = { londonParts, quietUntil, isOn, shiftText, changesBetween, messageFor, wouldTell, onPublish, visibleWeek, remindIfUnpublished, weekWords };
