'use strict';
// Tablets, phones and computers that hold a way into Wren. Lock a lost one, end a person's sessions, tick off the set-up.
const sessions = require('../../it/sessions');
const STEPS = require('../../lib/it/setup-steps');
const W = require('../../lib/it/audit-words');

module.exports = (r, { h, did, adminOnly, stop, idOf, txt }) => {
  r.get('/devices', adminOnly, h(async (req, res, db) => {
    const safe = (sql, args) => db.query(sql, args).then(x => x.rows).catch(e => { if (['42P01', '42703'].includes(e.code)) return []; throw e; });
    const [tablets, remembered, phones, cuts, assets] = await Promise.all([
      db.query(`SELECT d.id::int, d.label, d.device_type, d.created_at, d.last_seen_at, COALESCE(d.revoked, false) AS revoked, d.locked_at, d.lock_reason, CASE WHEN d.bound_subject_type = 'staff' THEN d.bound_subject_id END AS staff_id,
          d.bound_subject_type AS bound, (SELECT p.user_agent FROM phone_devices p WHERE p.enrolled_device_uuid = d.device_uuid ORDER BY p.last_seen_at DESC NULLS LAST LIMIT 1) AS ua
        FROM enrolled_devices d WHERE d.device_type <> 'parents' ORDER BY d.locked_at IS NULL, COALESCE(d.revoked, false), d.last_seen_at DESC NULLS LAST`).then(x => x.rows),
      safe(`SELECT staff_id, portal, device_hint, max(issued_at) AS at, count(*)::int AS n FROM refresh_tokens WHERE staff_id IS NOT NULL AND revoked = false AND expires_at > now() GROUP BY 1, 2, 3 ORDER BY 4 DESC`),
      safe(`SELECT id::int, label, kind, staff_id, room_id, is_office, last_seen_at, user_agent FROM phone_devices WHERE retired_at IS NULL ORDER BY last_seen_at DESC NULLS LAST LIMIT 200`),
      safe('SELECT staff_id, not_before, reason FROM session_cutoffs ORDER BY not_before DESC LIMIT 20'),
      db.query(`SELECT id, label, kind, enrolled_device_id::int, netwatch_id, checklist FROM it_assets WHERE status <> 'retired'`).then(x => x.rows),
    ]);
    const ids = new Set([...tablets, ...remembered, ...phones, ...cuts].map(x => Number(x.staff_id)).filter(Boolean));
    const people = new Map((await db.query(`SELECT id, COALESCE(NULLIF(preferred_name, ''), first_name) || ' ' || left(COALESCE(last_name, ''), 1) AS n FROM staff WHERE id = ANY($1::int[])`, [[...ids]])).rows.map(s => [s.id, s.n]));
    const name = id => id ? people.get(Number(id)) || `Person ${id}` : null, byEnrolled = new Map(assets.filter(a => a.enrolled_device_id).map(a => [a.enrolled_device_id, a]));
    const done = a => a ? Object.keys(a.checklist || {}).length : 0;
    return {
      tablets: tablets.map(({ ua, bound, ...t }) => { const a = byEnrolled.get(t.id); return { ...t, person: name(t.staff_id), software: ua ? W.browser(ua) : null, asset_id: a ? a.id : null, steps_done: done(a), quiet_days: t.last_seen_at ? Math.floor((Date.now() - new Date(t.last_seen_at)) / 86400000) : null }; }),
      remembered: remembered.map(x => ({ staff_id: x.staff_id, person: name(x.staff_id), portal: { admin: 'Roost', hr: 'Seed', learning: 'Nest' }[x.portal] || x.portal, software: W.browser(x.device_hint), at: x.at, n: x.n })),
      phones: phones.map(({ user_agent, ...p }) => ({ ...p, person: name(p.staff_id), software: W.browser(user_agent) })),
      ended: cuts.map(c => ({ ...c, person: name(c.staff_id) })),
      steps: STEPS, assets,
    };
  }));

  // A lost device. The device's key stops working everywhere at once; the person's sessions end too when asked.
  r.post('/devices/:id/lock', adminOnly, h(async (req, res, db) => {
    const id = idOf(req.params.id), reason = txt((req.body || {}).reason, 200) || stop(400, 'Say what happened, for example “lost on the bus”.');
    const { rows: [d] } = await db.query(`UPDATE enrolled_devices SET locked_at = now(), locked_by = $2, lock_reason = $3, revoked = true WHERE id = $1 AND locked_at IS NULL RETURNING device_uuid, bound_subject_type, bound_subject_id`, [id, req.it.person.id, reason]);
    if (!d) stop(409, 'That device is already locked, or is not on the list.');
    await sessions.forget();
    await db.query('UPDATE phone_devices SET retired_at = now() WHERE enrolled_device_uuid = $1 AND retired_at IS NULL', [d.device_uuid]).catch(() => {});
    let ended = null;
    if ((req.body || {}).end_sessions === true && d.bound_subject_type === 'staff' && Number(d.bound_subject_id)) ended = await sessions.endSessions(db, Number(d.bound_subject_id), 'Lost device', req.it.person.id);
    did(req, 'it_device_locked', 'device', id, { sessions_ended_for: ended ? Number(d.bound_subject_id) : null });
    return { ok: true, sessions_ended: !!ended };
  }));
  r.post('/devices/:id/unlock', adminOnly, h(async (req, res, db) => {
    const id = idOf(req.params.id);
    // Unlocking never brings the old key back to life (it may have been copied while it was lost): the tablet is set up again.
    const { rowCount } = await db.query('UPDATE enrolled_devices SET locked_at = NULL, lock_reason = NULL WHERE id = $1 AND locked_at IS NOT NULL', [id]);
    if (!rowCount) stop(409, 'That device is not locked.');
    await sessions.forget(); did(req, 'it_device_unlocked', 'device', id); return { ok: true, note: 'Found. Its old key stays off, so set it up again as a new device.' };
  }));
  // A lost phone, or somebody who has left: sign them out everywhere.
  r.post('/people/:id/end-sessions', adminOnly, h(async (req, res, db) => {
    const id = idOf(req.params.id), reason = txt((req.body || {}).reason, 200) || stop(400, 'Say why.');
    if (id === 1 && req.it.person.id !== 1) stop(403, 'Only the owner can end the owner’s sessions.');
    if (!(await db.query('SELECT 1 FROM staff WHERE id = $1', [id])).rowCount) stop(404, 'That person is not on the staff list.');
    const o = await sessions.endSessions(db, id, reason, req.it.person.id);
    let alerts = 0; if ((req.body || {}).lost_phone === true) {   // a lost phone must not keep showing messages on its lock screen
      alerts = (await db.query('DELETE FROM push_subscriptions WHERE staff_id = $1', [id]).catch(() => ({ rowCount: 0 }))).rowCount;
      await db.query('UPDATE phone_devices SET retired_at = now() WHERE staff_id = $1 AND retired_at IS NULL', [id]).catch(() => {});
    }
    did(req, 'it_sessions_ended', 'staff', id, { remembered_devices: o.remembered_devices, alerts_stopped: alerts });
    return { ok: true, remembered_devices: o.remembered_devices, alerts_stopped: alerts };
  }));
  r.put('/devices/checklist/:asset', adminOnly, h(async (req, res, db) => {
    const id = idOf(req.params.asset), step = txt((req.body || {}).step, 40), on = (req.body || {}).done === true;
    if (!Object.values(STEPS).some(l => l.some(s => s.id === step))) stop(400, 'That step is not on the list.');
    const { rows: [a] } = on ? await db.query(`UPDATE it_assets SET checklist = checklist || jsonb_build_object($2::text, jsonb_build_object('at', now(), 'by', $3::int)), updated_at = now() WHERE id = $1 RETURNING checklist`, [id, step, req.it.person.id])
      : await db.query('UPDATE it_assets SET checklist = checklist - $2::text, updated_at = now() WHERE id = $1 RETURNING checklist', [id, step]);
    if (!a) stop(404, 'That entry is not there.');
    did(req, 'update', 'it_device', id, { step, done: on }); return { checklist: a.checklist };
  }));
};
