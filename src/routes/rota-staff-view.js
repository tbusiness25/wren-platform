'use strict';
/**
 * rota-staff-view — b712: what a member of staff sees on Seed. Mounted by routes/rota.js at
 * /api/rota/staff-view (already authenticated). Read only. PUBLISHED rotas only, never a draft.
 * No pay, no contract, no email address, and no reason for anybody's absence.
 * Your own shifts; the whole rota only for managers, or for everybody when rota_settings.staff_see_whole_rota is on (1827).
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const data = require('../lib/rota-data');
const publish = require('../lib/rota-publish');
const ratioEngine = require('../services/ratio-engine');

router.use((req, res, next) => (req.user && Number(req.user.id) && !['parent', 'child'].includes(req.user.role)
  ? next() : res.status(403).json({ error: 'Staff only' })));

const wrap = fn => async (req, res) => {
  try { await fn(req, res, getPool()); }
  catch (e) {
    if (e.code === '42P01' || e.code === '42703') return res.status(503).json({ error: 'not_migrated' });
    console.error(`rota staff view ${req.path}:`, e.message);
    res.status(500).json({ error: 'The rota could not be loaded.' });
  }
};
const today = () => publish.londonParts(new Date()).date;

const tidy = (s, rooms) => (s ? {
  start: s.planned_start, end: s.planned_end, room: (rooms.find(r => r.id === Number(s.room_id)) || {}).name || null,
  lunch: s.break_start, lunch_mins: s.break_mins, away: !!s.is_absent,
  covers: (s.covers || []).map(c => ({ from: c.from, to: c.to, room: (rooms.find(r => r.id === Number(c.room_id)) || {}).name || null })),
} : null);

async function mine(db, staffId, from, to) {
  const rooms = await data.loadRooms(db);
  const shifts = [], weeks = [];
  for (let ws = data.mondayOf(from); ws <= to; ws = data.addDays(ws, 7)) {
    const v = await publish.visibleWeek(db, ws);
    weeks.push({ week_start: ws, published: v.published, version: v.version, being_edited: v.being_edited });
    const changed = new Map(v.changes.filter(c => c.staff_id === staffId).map(c => [`${c.shift_date}|${c.slot}`, c]));
    for (const s of v.shifts.filter(x => x.staff_id === staffId)) {
      const k = `${s.shift_date}|${s.slot}`;
      const c = changed.get(k); changed.delete(k);
      shifts.push({ date: s.shift_date, ...tidy(s, rooms), changed: c ? { old: publish.shiftText(c.old, rooms), new: publish.shiftText(c.new, rooms) } : null, removed: false });
    }
    for (const c of changed.values()) if (!c.new) shifts.push({ date: c.shift_date, ...tidy(c.old, rooms), changed: { old: publish.shiftText(c.old, rooms), new: 'not working' }, removed: true });
  }
  return { from, to, weeks, shifts: shifts.filter(s => s.date >= from && s.date <= to).sort((a, b) => a.date.localeCompare(b.date) || String(a.start).localeCompare(String(b.start))) };
}

router.get('/mine', wrap(async (req, res, db) => {
  const from = today();
  res.json({ ...(await mine(db, Number(req.user.id), from, data.addDays(from, 13))), push_on: await publish.isOn(db, 'rota_publish_push'), whole: req.rotaWhole === true });
}));

router.get('/whole', wrap(async (req, res, db) => {
  if (req.rotaWhole !== true) return res.status(403).json({ error: 'own_only', message: 'You can see your own shifts here. Ask the office if you need to know who else is in.' });
  const q = String(req.query.week || '');
  const ws = data.mondayOf(/^\d{4}-\d{2}-\d{2}$/.test(q) && !Number.isNaN(Date.parse(q)) ? q : today());
  const v = await publish.visibleWeek(db, ws);
  const rooms = await data.loadRooms(db);
  const names = new Map((await data.loadStaff(db)).map(s => [s.id, data.nameOf(s)]));
  const days = [];
  for (let i = 0; i < 5; i++) {
    const date = data.addDays(ws, i);
    const closed = await ratioEngine.closedReason(db, date);
    const here = v.shifts.filter(s => s.shift_date === date && !s.is_absent);
    const row = s => ({ name: names.get(s.staff_id) || 'Colleague', me: s.staff_id === Number(req.user.id), ...tidy(s, rooms) });
    const groups = rooms.map(r => ({ room: r.name, people: here.filter(s => Number(s.room_id) === r.id).map(row) }));
    const none = here.filter(s => !rooms.some(r => r.id === Number(s.room_id))).map(row);
    if (none.length) groups.push({ room: 'No room', people: none });
    days.push({ date, closed, rooms: groups.map(g => ({ ...g, people: g.people.sort((a, b) => String(a.start).localeCompare(String(b.start)) || a.name.localeCompare(b.name)) })) });
  }
  res.json({ week_start: ws, published: v.published, being_edited: v.being_edited, version: v.version, days });
}));

// Add to calendar: your own published shifts, as a file.
router.get('/mine.ics', wrap(async (req, res, db) => {
  const from = data.addDays(today(), -7);
  const m = await mine(db, Number(req.user.id), from, data.addDays(from, 63));
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const esc = t => String(t).replace(/\\/g, '\\\\').replace(/([,;])/g, '\\$1').replace(/\n/g, '\\n');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Wren//Rota//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:My shifts', 'X-WR-TIMEZONE:Europe/London'];
  const seen = new Map();
  for (const s of m.shifts) {
    if (s.removed || s.away || !s.start || !s.end) continue;
    const d = s.date.replace(/-/g, '');
    const n = (seen.get(d) || 0) + 1; seen.set(d, n);
    const detail = [s.lunch ? `Lunch from ${s.lunch} (${s.lunch_mins} minutes)` : null, ...s.covers.map(c => `${c.room} ${c.from}–${c.to}`)].filter(Boolean).join('\n');
    lines.push('BEGIN:VEVENT', `UID:wren-rota-${req.user.id}-${d}-${n}@wren`, `DTSTAMP:${stamp}`,
      `DTSTART;TZID=Europe/London:${d}T${s.start.replace(':', '')}00`, `DTEND;TZID=Europe/London:${d}T${s.end.replace(':', '')}00`,
      `SUMMARY:${esc('Shift' + (s.room ? ' — ' + s.room : ''))}`, ...(detail ? [`DESCRIPTION:${esc(detail)}`] : []), 'END:VEVENT');
  }
  lines.push('END:VCALENDAR', '');
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="my-shifts.ics"');
  res.send(lines.join('\r\n'));
}));

module.exports = router;
