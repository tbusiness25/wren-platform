'use strict';
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { operationalChildFilter } = require('../utils/enrolment');

router.use(authenticate);

function _allergyMedicalFlag(c) {
  const bits = [];
  const allergens = Array.isArray(c.allergens) ? c.allergens.filter(Boolean) : [];
  if (c.allergies && c.allergies.trim()) bits.push(c.allergies.trim());
  else if (allergens.length) bits.push(allergens.join(', '));
  if (c.medical_notes && c.medical_notes.trim()) bits.push(c.medical_notes.trim());
  return bits.length ? bits.join(' · ') : null;
}

function _contactsFor(c) {
  const contacts = [];
  if (c.parent_1_name || c.parent_1_phone) {
    contacts.push({ name: c.parent_1_name || 'Parent 1', phone: c.parent_1_phone, relation: 'Parent' });
  }
  if (c.parent_2_name || c.parent_2_phone) {
    contacts.push({ name: c.parent_2_name || 'Parent 2', phone: c.parent_2_phone, relation: 'Parent' });
  }
  if (c.emergency_contact_1_name || c.emergency_contact_1_phone) {
    contacts.push({ name: c.emergency_contact_1_name, phone: c.emergency_contact_1_phone, relation: c.emergency_contact_1_relation });
  }
  if (c.emergency_contact_2_name || c.emergency_contact_2_phone) {
    contacts.push({ name: c.emergency_contact_2_name, phone: c.emergency_contact_2_phone, relation: null });
  }
  return contacts;
}

function _fmtDate(d) {
  if (!d) return '';
  try { return new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); }
  catch (_) { return ''; }
}

// b591c: the odd-row flags fix #1 asks for — never drop the child, just say why
// this row looks unusual.
function _oddRowNote(c) {
  const bits = [];
  if (c.absent) bits.push('Marked absent but signed in');
  if (c.start_date) {
    const startStr = new Date(c.start_date).toISOString().slice(0, 10);
    const todayStr = new Date().toISOString().slice(0, 10);
    if (startStr > todayStr) bits.push('Starts on ' + _fmtDate(c.start_date));
  }
  return bits.length ? bits.join(' · ') : null;
}

// GET /api/evacuation/roster — children in, by room; today's booked children
// (for offline reconciliation); staff in; visitors in.
router.get('/roster', async (req, res) => {
  try {
    const db = getPool();

    // b591c (must-fix #1): no operationalChildFilter, no "NOT absent" — a child
    // physically signed in and not signed out belongs on this sheet full stop.
    // The only exclusion is is_demo (never real, never in the building).
    const { rows: children } = await db.query(`
      SELECT c.id, c.first_name, c.last_name, r.name AS room_name,
             c.allergies, c.allergens, c.medical_notes, c.start_date,
             c.parent_1_name, c.parent_1_phone, c.parent_2_name, c.parent_2_phone,
             c.emergency_contact_1_name, c.emergency_contact_1_phone, c.emergency_contact_1_relation,
             c.emergency_contact_2_name, c.emergency_contact_2_phone,
             a.sign_in_time, a.absent,
             EXISTS (SELECT 1 FROM carer_restrictions cr WHERE cr.child_id = c.id AND cr.active = true) AS has_restriction
        FROM children c
        LEFT JOIN rooms r ON r.id = c.room_id
        JOIN LATERAL (
          SELECT a0.sign_in_time, a0.sign_out_time, a0.absent
            FROM attendance a0
           WHERE a0.child_id = c.id AND a0.date = CURRENT_DATE
           ORDER BY (a0.sign_in_time IS NOT NULL) DESC, (a0.sign_out_time IS NULL) DESC, a0.id DESC
           LIMIT 1
        ) a ON true
       WHERE COALESCE(c.is_demo, false) = false
         AND a.sign_in_time IS NOT NULL AND a.sign_out_time IS NULL
       ORDER BY r.name NULLS LAST, c.first_name
    `);

    // b591c (must-fix #3): every operational child, with an `in` flag and
    // their contacts — lets the tablet reconcile its own offline sign-in/out
    // queue (wren-reg-outbox, shared with register.html) against this roster,
    // so a child signed in while offline is never missing from the sheet just
    // because the server never heard about it. Scoped to operational children,
    // same as register.html's own /api/attendance/today — those are the only
    // children that page's Sign In button could ever have queued an action for.
    // b591d (12 Nov review): no child_bookings join — about 1.4 children a day
    // are signed in with no booking that day, and the register still lets staff
    // sign them in offline.
    const { rows: bookedRows } = await db.query(`
      SELECT c.id, c.first_name, c.last_name, r.name AS room_name,
             c.allergies, c.allergens, c.medical_notes, c.start_date,
             c.parent_1_name, c.parent_1_phone, c.parent_2_name, c.parent_2_phone,
             c.emergency_contact_1_name, c.emergency_contact_1_phone, c.emergency_contact_1_relation,
             c.emergency_contact_2_name, c.emergency_contact_2_phone,
             (a.sign_in_time IS NOT NULL AND a.sign_out_time IS NULL) AS is_in,
             EXISTS (SELECT 1 FROM carer_restrictions cr WHERE cr.child_id = c.id AND cr.active = true) AS has_restriction
        FROM children c
        LEFT JOIN rooms r ON r.id = c.room_id
        LEFT JOIN LATERAL (
          SELECT a0.sign_in_time, a0.sign_out_time
            FROM attendance a0
           WHERE a0.child_id = c.id AND a0.date = CURRENT_DATE
           ORDER BY (a0.sign_in_time IS NOT NULL) DESC, (a0.sign_out_time IS NULL) DESC, a0.id DESC
           LIMIT 1
        ) a ON true
       WHERE ${operationalChildFilter('c')}
         AND COALESCE(c.is_demo, false) = false
       ORDER BY r.name NULLS LAST, c.first_name
    `);

    const allChildIds = [...new Set([...children.map(c => c.id), ...bookedRows.map(c => c.id)])];
    let collectorsByChild = {};
    if (allChildIds.length) {
      const { rows: collectors } = await db.query(
        `SELECT child_id, name, relationship, phone
           FROM authorised_collectors
          WHERE child_id = ANY($1::int[]) AND can_collect = true
          ORDER BY name`,
        [allChildIds]
      );
      collectors.forEach(col => {
        (collectorsByChild[col.child_id] = collectorsByChild[col.child_id] || []).push({
          name: col.name, relationship: col.relationship, phone: col.phone,
        });
      });
    }

    const rooms = {};
    const order = [];
    const unassigned = [];
    children.forEach(c => {
      const row = {
        id: c.id,
        name: `${c.first_name} ${c.last_name || ''}`.trim(),
        room_name: c.room_name || null,
        contacts: _contactsFor(c),
        collectors: collectorsByChild[c.id] || [],
        flag: _allergyMedicalFlag(c),
        restricted: !!c.has_restriction,
        sign_in_time: c.sign_in_time,
        note: _oddRowNote(c),
      };
      if (!c.room_name) { unassigned.push(row); return; }
      if (!rooms[c.room_name]) { rooms[c.room_name] = []; order.push(c.room_name); }
      rooms[c.room_name].push(row);
    });

    const booked = bookedRows.map(c => ({
      id: c.id,
      name: `${c.first_name} ${c.last_name || ''}`.trim(),
      room_name: c.room_name || null,
      contacts: _contactsFor(c),
      collectors: collectorsByChild[c.id] || [],
      flag: _allergyMedicalFlag(c),
      restricted: !!c.has_restriction,
      in: !!c.is_in,
    }));

    const { rows: staffRows } = await db.query(`
      SELECT s.id, s.first_name, s.last_name, s.role, r.name AS room_name,
        CASE WHEN ce.last_type IS NULL THEN sa.clock_in ELSE ce.first_in END AS clock_in,
        CASE WHEN ce.last_type IS NULL THEN sa.clock_out
             WHEN ce.last_type = 'clock_out' THEN ce.last_out END AS clock_out
      FROM staff s
      LEFT JOIN rooms r ON r.id = s.room_id
      LEFT JOIN staff_attendance sa ON sa.staff_id = s.id AND sa.date = CURRENT_DATE
      LEFT JOIN LATERAL (
        SELECT
          MIN(event_time) FILTER (WHERE event_type = 'clock_in')  AS first_in,
          MAX(event_time) FILTER (WHERE event_type = 'clock_out') AS last_out,
          (ARRAY_AGG(event_type ORDER BY event_time DESC, id DESC))[1] AS last_type
        FROM staff_clock_events_current e
        WHERE e.staff_id = s.id
          AND (e.event_time AT TIME ZONE 'Europe/London')::date = CURRENT_DATE
      ) ce ON true
      WHERE s.is_active = true
      ORDER BY r.name NULLS LAST, s.first_name
    `);
    const staff = staffRows
      .filter(s => s.clock_in && !s.clock_out)
      .map(s => ({ id: s.id, name: `${s.first_name} ${s.last_name || ''}`.trim(), role: s.role, room_name: s.room_name }));

    const { rows: visitorRows } = await db.query(`
      SELECT id, name, organisation
        FROM visitor_log
       WHERE DATE(arrived_at) = CURRENT_DATE AND left_at IS NULL
       ORDER BY arrived_at
    `);
    const visitors = visitorRows.map(v => ({ id: v.id, name: v.name, organisation: v.organisation }));

    res.json({
      generated_at: new Date().toISOString(),
      rooms: order.map(name => ({ room_name: name, children: rooms[name] })),
      unassigned,
      booked,
      staff,
      visitors,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
