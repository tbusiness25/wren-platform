'use strict';
/**
 * b705 — kinds nobody gets unless they ask for them: staff signed in/out, children signed in/out, invoices sent,
 * new enquiry, gate used after hours. Read from the tables once a tick, and ONLY while somebody has chosen the kind
 * in a profile. A source starts from the moment it is first switched on: no history is replayed.
 * Children and families are counted, never named.
 */
const P = require('./notify-profiles');

const NAME = `COALESCE(NULLIF(s.preferred_name, ''), s.first_name)`;
const hm = d => P.london(new Date(d)).hm;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const outOfHours = at => { const l = P.london(new Date(at)); return l.dow > 5 || l.hm < '07:00' || l.hm >= '19:00'; };

const SOURCES = {
  async staff_signed_in_out(db, from, to) {
    const { rows } = await db.query(
      `SELECT e.event_type, e.event_time, ${NAME} AS name FROM staff_clock_events e JOIN staff s ON s.id = e.staff_id
        WHERE e.created_at::timestamptz > $1 AND e.created_at::timestamptz <= $2 AND e.event_type IN ('clock_in','clock_out') ORDER BY e.id LIMIT 20`, [from, to]);
    return rows.map(r => ({ title: `${r.name} signed ${r.event_type === 'clock_in' ? 'in' : 'out'} at ${hm(r.event_time)}`, body: null, link: '/app.html#staffing' }));
  },
  async child_signed_in_out(db, from, to) {
    const { rows } = await db.query(
      `SELECT count(*) FILTER (WHERE sign_in_time > $1 AND sign_in_time <= $2)::int AS i, count(*) FILTER (WHERE sign_out_time > $1 AND sign_out_time <= $2)::int AS o
         FROM attendance WHERE (sign_in_time > $1 AND sign_in_time <= $2) OR (sign_out_time > $1 AND sign_out_time <= $2)`, [from, to]);
    const { i, o } = rows[0];
    if (!i && !o) return [];
    return [{ title: [i ? plural(i, 'child signed in', 'children signed in') : '', o ? plural(o, 'child signed out', 'children signed out') : ''].filter(Boolean).join(', '), body: 'Open the register to see who.', link: '/weekly-register.html' }];
  },
  async invoices_sent(db, from, to) {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM invoices WHERE sent_at > $1 AND sent_at <= $2`, [from, to]);
    return rows[0].n ? [{ title: plural(rows[0].n, 'invoice sent out', 'invoices sent out'), body: null, link: '/app.html#finance' }] : [];
  },
  async enquiry_received(db, from, to) {
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM enquiries WHERE created_at > $1 AND created_at <= $2`, [from, to]);
    return rows[0].n ? [{ title: plural(rows[0].n, 'new enquiry', 'new enquiries'), body: 'Open Enquiries to read.', link: '/app.html#enquiries' }] : [];
  },
  async gate_after_hours(db, from, to) {
    const { rows } = await db.query(
      `SELECT door_name, event_time FROM staff_clock_events WHERE method = 'fob' AND created_at::timestamptz > $1 AND created_at::timestamptz <= $2 ORDER BY id LIMIT 50`, [from, to]);
    return rows.filter(r => outOfHours(r.event_time)).slice(0, 10).map(r => ({ title: `Fob used out of hours at ${hm(r.event_time)}${r.door_name ? ' (' + r.door_name + ')' : ''}`, body: null, link: '/app.html#staffing', priority: 'high' }));
  },
};

/** Managers who have chosen this kind in at least one of their profiles. */
async function askers(db, key) {
  const { rows } = await db.query(
    `SELECT DISTINCT p.staff_id FROM notify_profile_rules r JOIN notify_profiles p ON p.id = r.profile_id JOIN staff s ON s.id = p.staff_id
      WHERE r.category = $1 AND r.bucket <> 'off' AND s.is_active AND s.role = ANY($2::text[])`, [key, P.MANAGER_ROLES]);
  return rows.map(r => r.staff_id);
}

/** `send(category, staffId, title, body, options)` */
async function sweep(db, send, now = new Date()) {
  if (!(await P.ready(db))) return { sent: 0 };
  let sent = 0;
  for (const [key, read] of Object.entries(SOURCES)) {
    try {
      const who = await askers(db, key);
      if (!who.length) { await db.query('DELETE FROM notify_optin_marks WHERE source = $1', [key]); continue; }
      const { rows } = await db.query('SELECT mark FROM notify_optin_marks WHERE source = $1', [key]);
      const to = new Date(now.getTime() - 5000);
      await db.query(`INSERT INTO notify_optin_marks (source, mark) VALUES ($1,$2) ON CONFLICT (source) DO UPDATE SET mark = $2, updated_at = now()`, [key, to]);
      if (!rows[0]) continue;
      for (const item of await read(db, rows[0].mark, to)) {
        for (const sid of who) { await send(key, sid, item.title, item.body, { link: item.link, priority: item.priority || 'normal', skipDedup: true }); sent++; }
      }
    } catch (e) { console.error(`[notify-optin] ${key} failed:`, e.message); }
  }
  return { sent };
}

module.exports = { SOURCES, askers, sweep, outOfHours };
