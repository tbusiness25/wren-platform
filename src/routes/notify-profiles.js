'use strict';
/**
 * b705 — /api/notifications/profiles: every member of staff, for themselves only. Mounted inside routes/notifications.js
 * (already behind authenticate). There is no way here to read or change anybody else's, and nothing reaches a family.
 */
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const { hasRole } = require('../middleware/auth');
const P = require('../lib/notify-profiles');
const { savePreferences } = require('../services/notification-prefs-store');
const TAXONOMY = require('../services/notification-taxonomy');
const { CATEGORIES, CATEGORY_KEYS } = require('../services/notification-categories');

const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
const int = v => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
const isManager = u => hasRole(u, ['manager', 'deputy_manager', 'admin']);
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  if (e.status) return res.status(e.status).json({ error: e.message });
  console.error('[notify-profiles]', e.message);
  res.status(500).json({ error: 'Something went wrong saving or reading your notification settings.' });
});
const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; throw e; };

router.use(async (req, res, next) => {
  if (!req.user || req.user.role === 'parent' || !int(req.user.id)) return bad(res, 'Staff only.', 403);
  try { if (!(await P.ready(getPool()))) return bad(res, 'Notification profiles are not set up on this server yet.', 503); }
  catch (e) { return bad(res, 'Notification profiles are not available.', 503); }
  next();
});

/** The kinds this person can be sent. Families' own kinds are never listed. */
function kindsFor(req) {
  const mgr = isManager(req.user) || req.user.role === 'room_leader';
  return P.CATALOGUE.types.filter(t => {
    if (t.audience === 'parent' || t.no_prefs) return false;
    if (t.opt_in && !isManager(req.user)) return false;
    if (!mgr && t.floor !== 'sickness' && (/^(Managers|the owner|Inbox managers)/.test(t.who) || (CATEGORIES[t.key] && CATEGORIES[t.key].managerOnly))) return false;
    if (/^the owner/.test(t.who) && Number(req.user.id) !== 1) return false;
    if (req._portal === 'hr' && !TAXONOMY.seedAllows(t.key)) return false;
    return true;
  });
}

/** What the old switches say today, for every kind: this is "In nursery" until somebody edits it. */
async function usualFor(db, staffId) {
  const [{ rows: modes }, { rows: prefs }] = await Promise.all([
    db.query('SELECT category, mode FROM user_notification_prefs WHERE staff_id=$1', [staffId]),
    db.query('SELECT event_category, channels, enabled FROM notification_preferences WHERE staff_id=$1', [staffId]),
  ]);
  const mode = new Map(modes.map(r => [r.category, r.mode])), pref = new Map(prefs.map(r => [r.event_category, r]));
  const out = {};
  for (const t of P.CATALOGUE.types) {
    const known = CATEGORY_KEYS.includes(t.key);
    const m = mode.get(t.key) || (known ? P.defaultModeForCategory(t.key) : 'inapp');
    const p = pref.get(t.key);
    if (t.opt_in) { out[t.key] = { bucket: 'off', channels: [] }; continue; }
    if (m === 'off' || (p && p.enabled === false)) { out[t.key] = { bucket: 'off', channels: [] }; continue; }
    const ch = ['inapp'];
    const have = (p && p.channels) || [];
    if (m === 'inapp_push' || (m !== 'inapp' && have.includes('webpush'))) ch.push('push');
    if (have.includes('email')) ch.push('email');
    if (have.includes('telegram') && !P.isInAppOnly(t.key)) ch.push('telegram');
    out[t.key] = { bucket: m === 'digest' ? 'digest' : 'always', channels: ch };
  }
  return out;
}

async function floorsFor(db, staffId, kinds) {
  const out = {};
  for (const t of kinds) if (t.floor) { const f = await P.floorFor(db, staffId, t.key); if (f) out[t.key] = f; }
  return out;
}

async function channelStatus(db, staffId) {
  const [{ rows: s }, { rows: n }, { rows: e }] = await Promise.all([
    db.query('SELECT email, telegram_chat_id::text AS chat FROM staff WHERE id=$1', [staffId]),
    db.query('SELECT count(*)::int AS n FROM push_subscriptions WHERE staff_id=$1', [staffId]),
    db.query(`SELECT value FROM settings WHERE key='staff_email_enabled'`),
  ]);
  const me = s[0] || {};
  const tgOn = String(process.env.TELEGRAM_ALERTS || '').toLowerCase() === 'on';
  const linked = !!me.chat && me.chat !== '000000000';
  const emailOn = !!(e[0] && e[0].value === 'true');
  return {
    inapp: { ready: true, label: 'Bell', why: null },
    push: { ready: n[0].n > 0, label: 'Phone', why: n[0].n ? null : 'No phone or computer of yours has notifications turned on yet.' },
    email: { ready: emailOn && !!me.email, label: 'Email', why: !emailOn ? 'Staff email is switched off in Wren, so nothing is emailed yet. Your choice is kept.' : !me.email ? 'There is no email address on your record.' : null },
    telegram: { ready: tgOn && linked, label: 'Telegram', why: !tgOn ? 'Telegram alerts are switched off on this server. Your choice is kept.' : !linked ? 'Your Telegram is not linked.' : null },
  };
}

async function overview(req) {
  const db = getPool(), me = Number(req.user.id);
  const person = await P.loadPerson(db, me);
  const act = P.activeProfile(person, new Date());
  // sickness calls only ever go to the people on "Who Wren tells": nobody else is offered the row
  const kinds = [];
  for (const t of kindsFor(req)) if (t.floor !== 'sickness' || await P.floorFor(db, me, t.key)) kinds.push(t);
  const [usual, floors, channels, { rows: q }] = await Promise.all([
    usualFor(db, me), floorsFor(db, me, kinds), channelStatus(db, me),
    db.query('SELECT quiet_hours_enabled, quiet_hours_start, quiet_hours_end FROM user_notification_settings WHERE staff_id=$1', [me]),
  ]);
  const qh = q[0] || { quiet_hours_enabled: true, quiet_hours_start: '20:00', quiet_hours_end: '07:00' };
  const base = person.profiles.find(p => p.kind === 'base') || { id: 'base', name: 'In nursery', kind: 'base', rules: {}, digests: [], days: [], digest_times: ['08:00', '16:00'], digest_channels: ['inapp'], other_bucket: 'base', enabled: true };
  const manual = person.state.manual_profile_id && (!person.state.manual_until || new Date(person.state.manual_until) > new Date());
  return {
    portals: P.CATALOGUE.portals,
    kinds: kinds.map(t => ({ key: t.key, portal: t.portal, name: t.name, example: t.example, priority: t.priority, who: t.who, opt_in: !!t.opt_in,
      locked: floors[t.key] ? floors[t.key].reason : P.isLocked(t.key) ? (t.locked_why || 'This cannot be switched off or delayed.') : null,
      floor: !!floors[t.key], no_telegram: P.isInAppOnly(t.key) })),
    usual: Object.fromEntries(kinds.map(t => [t.key, usual[t.key]])),
    profiles: [base, ...person.profiles.filter(p => p.kind !== 'base')],
    templates: Object.entries(P.TEMPLATES).map(([key, t]) => ({ key, name: t.name, blurb: t.blurb })),
    channels,
    quiet_hours: { enabled: qh.quiet_hours_enabled, start: String(qh.quiet_hours_start).slice(0, 5), end: String(qh.quiet_hours_end).slice(0, 5) },
    active: { id: act.profile && act.profile.kind !== 'base' ? act.profile.id : 'base', name: act.profile ? act.profile.name : 'In nursery', why: act.why },
    manual: manual ? { profile_id: person.state.manual_profile_id, until: person.state.manual_until } : null,
  };
}

router.get('/', wrap(async (req, res) => res.json(await overview(req))));

/** Just enough for the switch in the header. */
router.get('/active', wrap(async (req, res) => {
  const person = await P.loadPerson(getPool(), Number(req.user.id));
  const act = P.activeProfile(person, new Date());
  const manual = person.state.manual_profile_id && (!person.state.manual_until || new Date(person.state.manual_until) > new Date());
  res.json({
    active: { id: act.profile && act.profile.kind !== 'base' ? act.profile.id : 'base', name: act.profile ? act.profile.name : 'In nursery', why: act.why },
    manual: !!manual,
    profiles: [{ id: 'base', name: 'In nursery' }, ...person.profiles.filter(p => p.kind !== 'base').map(p => ({ id: p.id, name: p.name }))],
  });
}));

/** The base row appears the first time something is edited; the bell-only sweep starts from here, not from history. */
async function ensureBase(db, staffId) {
  await db.query(`INSERT INTO notify_profiles (staff_id, name, kind) VALUES ($1,'In nursery','base') ON CONFLICT (staff_id) WHERE kind = 'base' DO NOTHING`, [staffId]);
  await db.query(`INSERT INTO notify_state (staff_id, swept_to) SELECT $1, COALESCE(max(id), 0) FROM notifications ON CONFLICT (staff_id) DO NOTHING`, [staffId]);
  const { rows } = await db.query(`SELECT * FROM notify_profiles WHERE staff_id=$1 AND kind='base'`, [staffId]);
  return rows[0];
}
/** A profile of mine, by id or 'base'. */
async function mine(db, staffId, id) {
  if (id === 'base') return ensureBase(db, staffId);
  const { rows } = await db.query('SELECT * FROM notify_profiles WHERE id=$1 AND staff_id=$2', [int(id) || 0, staffId]);
  if (!rows[0]) fail('No such profile.', 404);
  return rows[0];
}

const times = a => {
  const t = [...new Set((Array.isArray(a) ? a : []).map(String))].sort();
  if (!t.length || t.length > 6 || !t.every(x => P.HM.test(x))) fail('Give between one and six times, like 10:00.');
  return t;
};
const channels = (a, fallback = ['inapp']) => { const c = [...new Set((Array.isArray(a) ? a : fallback).filter(x => P.CHANNELS.includes(x)))]; return c.length ? c : ['inapp']; };
const dateOrNull = v => { if (!v) return null; if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v)) || Number.isNaN(Date.parse(v))) fail('Dates need to be like 2027-04-03.'); return String(v); };
const timeOrNull = v => { if (!v) return null; if (!P.HM.test(String(v))) fail('Times need to be like 08:00.'); return String(v); };
const nameOf = v => { const n = String(v || '').trim(); if (!n || n.length > 60) fail('Give it a name (up to 60 letters).'); return n; };

async function insertDigest(db, profileId, d) {
  const { rows: n } = await db.query('SELECT count(*)::int AS n FROM notify_digests WHERE profile_id=$1', [profileId]);
  if (n[0].n >= 12) fail('Twelve merged summaries is the most for one profile.');
  const { rows } = await db.query('INSERT INTO notify_digests (profile_id, name, times, channels) VALUES ($1,$2,$3,$4) RETURNING id',
    [profileId, nameOf(d.name), times(d.times || ['16:00']), channels(d.channels)]);
  return Number(rows[0].id);
}

async function putRule(db, staffId, prof, kind, r) {
  await db.query(
    `INSERT INTO notify_profile_rules (profile_id, category, bucket, channels, digest_id) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (profile_id, category) DO UPDATE SET bucket=$3, channels=$4, digest_id=$5, updated_at=now()`,
    [prof.id, kind, r.bucket, r.channels, r.digest_id]);
  // "In nursery" is the old switches: keep them saying the same thing, through the one write path.
  if (prof.kind === 'base' && CATEGORY_KEYS.includes(kind)) {
    const mode = r.bucket === 'off' ? 'off' : r.bucket === 'digest' ? 'digest' : r.channels.includes('push') ? 'inapp_push' : 'inapp';
    const legacy = ['inapp', ...r.channels.filter(c => c === 'email' || c === 'telegram'), ...(r.channels.includes('push') ? ['webpush'] : [])];
    await savePreferences(db, staffId, { fromProfiles: true, categories: [r.bucket === 'always' ? { key: kind, mode, channels: legacy } : { key: kind, mode }] });
  }
}

router.post('/', wrap(async (req, res) => {
  const db = getPool(), me = Number(req.user.id), b = req.body || {};
  const tpl = b.template ? P.TEMPLATES[b.template] : null;
  if (b.template && !tpl) return bad(res, 'No such starting point.');
  const name = nameOf(b.name || (tpl && tpl.name));
  await ensureBase(db, me);
  const { rows: n } = await db.query('SELECT count(*)::int AS n, COALESCE(max(position),0)::int AS p FROM notify_profiles WHERE staff_id=$1', [me]);
  if (n[0].n >= 12) return bad(res, 'Twelve profiles is the most.');
  const s = (tpl && tpl.profile) || { days: [], other_bucket: 'base', digest_times: ['08:00', '16:00'], digest_channels: ['inapp'] };
  const { rows } = await db.query(
    `INSERT INTO notify_profiles (staff_id, name, position, days, from_time, to_time, other_bucket, digest_times, digest_channels)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [me, name, n[0].p + 1, s.days || [], s.from_time || null, s.to_time || null, s.other_bucket, s.digest_times, s.digest_channels]);
  const prof = rows[0];
  if (tpl) {
    const allowed = new Set(kindsFor(req).map(k => k.key));
    for (const [k, r] of Object.entries(tpl.rules)) if (allowed.has(k)) await putRule(db, me, prof, k, { bucket: r.bucket, channels: r.channels, digest_id: null });
    for (const d of tpl.digests) {
      const kinds = d.kinds.filter(k => allowed.has(k) && !P.isLocked(k) && !P.meta(k).opt_in);
      if (!kinds.length) continue;
      const id = await insertDigest(db, prof.id, d);
      for (const k of kinds) await putRule(db, me, prof, k, { bucket: 'digest', channels: ['inapp'], digest_id: id });
    }
  }
  res.status(201).json({ id: prof.id, overview: await overview(req) });
}));

router.put('/rules/reset', wrap(async (req, res) => bad(res, 'Say which profile.')));

router.put('/:id/rules', wrap(async (req, res) => {
  const db = getPool(), me = Number(req.user.id);
  const list = req.body && req.body.rules;
  if (!Array.isArray(list) || !list.length || list.length > 250) return bad(res, 'Send the changes as a list.');
  const prof = await mine(db, me, req.params.id);
  const allowed = new Map(kindsFor(req).map(k => [k.key, k]));
  const rejected = []; let saved = 0;
  for (const r of list) {
    const kind = String(r.category || '');
    if (!allowed.has(kind)) { rejected.push({ category: kind, why: 'That kind is not one of yours.' }); continue; }
    if (r.reset) { await db.query('DELETE FROM notify_profile_rules WHERE profile_id=$1 AND category=$2', [prof.id, kind]); saved++; continue; }
    if (!P.BUCKETS.includes(r.bucket)) { rejected.push({ category: kind, why: 'Pick Always, Summary or Off.' }); continue; }
    const floor = await P.floorFor(db, me, kind);
    if ((floor || P.isLocked(kind)) && r.bucket !== 'always') { rejected.push({ category: kind, why: (floor && floor.reason) || P.meta(kind).locked_why || 'This cannot be switched off or delayed.' }); continue; }
    let digestId = null;
    if (r.bucket === 'digest' && r.digest_id) {
      const { rows } = await db.query('SELECT id FROM notify_digests WHERE id=$1 AND profile_id=$2', [int(r.digest_id) || 0, prof.id]);
      if (!rows[0]) { rejected.push({ category: kind, why: 'That summary is not in this profile.' }); continue; }
      digestId = Number(rows[0].id);
    }
    let ch = r.bucket === 'off' ? [] : channels(r.channels);
    if (r.bucket === 'always') ch = [...new Set(['inapp', ...ch, ...(floor ? ['push'] : [])])];
    if (P.isInAppOnly(kind)) ch = ch.filter(c => c !== 'telegram');
    await putRule(db, me, prof, kind, { bucket: r.bucket, channels: ch, digest_id: digestId });
    saved++;
  }
  res.status(saved || !rejected.length ? 200 : 400).json({ saved, rejected, error: saved ? undefined : rejected[0] && rejected[0].why, overview: await overview(req) });
}));

router.put('/:id', wrap(async (req, res) => {
  const db = getPool(), me = Number(req.user.id), b = req.body || {};
  const prof = await mine(db, me, req.params.id);
  const set = [], val = [];
  const put = (col, v) => { val.push(v); set.push(`${col}=$${val.length}`); };
  if (b.digest_times !== undefined) put('digest_times', times(b.digest_times));
  if (b.digest_channels !== undefined) put('digest_channels', channels(b.digest_channels));
  if (prof.kind !== 'base') {
    if (b.name !== undefined) put('name', nameOf(b.name));
    if (b.enabled !== undefined) put('enabled', !!b.enabled);
    if (b.days !== undefined) put('days', [...new Set((Array.isArray(b.days) ? b.days : []).map(Number).filter(d => d >= 1 && d <= 7))].sort());
    if (b.from_time !== undefined) put('from_time', timeOrNull(b.from_time));
    if (b.to_time !== undefined) put('to_time', timeOrNull(b.to_time));
    const from = b.date_from !== undefined ? dateOrNull(b.date_from) : undefined, to = b.date_to !== undefined ? dateOrNull(b.date_to) : undefined;
    if (from && to && to < from) return bad(res, 'The last day is before the first.');
    if (from !== undefined) put('date_from', from);
    if (to !== undefined) put('date_to', to);
    if (b.other_bucket !== undefined) { if (!['base', 'digest', 'off'].includes(b.other_bucket)) return bad(res, 'Pick what happens to everything else.'); put('other_bucket', b.other_bucket); }
    if (b.position !== undefined) put('position', Math.max(0, Math.min(99, Number(b.position) || 0)));
  }
  if (set.length) { val.push(prof.id); await db.query(`UPDATE notify_profiles SET ${set.join(', ')}, updated_at=now() WHERE id=$${val.length}`, val); }
  res.json({ overview: await overview(req) });
}));

/** Removes one of my own profiles (its choices and summaries go with it). Anything it was holding is put back on the bell. */
router.delete('/:id', wrap(async (req, res) => {
  const db = getPool(), me = Number(req.user.id);
  const prof = await mine(db, me, int(req.params.id) || 0);
  if (prof.kind === 'base') return bad(res, '"In nursery" is your usual settings and stays.');
  await db.query(`UPDATE notify_decisions d SET hidden=false FROM notify_held h WHERE h.profile_id=$1 AND h.sent_at IS NULL AND d.notification_id=h.notification_id AND d.staff_id=h.staff_id`, [prof.id]);
  await db.query('DELETE FROM notify_profiles WHERE id=$1 AND staff_id=$2', [prof.id, me]);
  res.json({ overview: await overview(req) });
}));

router.post('/:id/digests', wrap(async (req, res) => {
  const db = getPool(), me = Number(req.user.id);
  const prof = await mine(db, me, req.params.id);
  const id = await insertDigest(db, prof.id, req.body || {});
  res.status(201).json({ digest_id: id, overview: await overview(req) });
}));

async function myDigest(db, me, id) {
  const { rows } = await db.query('SELECT d.* FROM notify_digests d JOIN notify_profiles p ON p.id=d.profile_id WHERE d.id=$1 AND p.staff_id=$2', [int(id) || 0, me]);
  if (!rows[0]) fail('No such summary.', 404);
  return rows[0];
}
router.put('/digests/:digestId', wrap(async (req, res) => {
  const db = getPool(), d = await myDigest(db, Number(req.user.id), req.params.digestId), b = req.body || {};
  await db.query('UPDATE notify_digests SET name=$2, times=$3, channels=$4 WHERE id=$1',
    [d.id, b.name !== undefined ? nameOf(b.name) : d.name, b.times !== undefined ? times(b.times) : d.times, b.channels !== undefined ? channels(b.channels) : d.channels]);
  res.json({ overview: await overview(req) });
}));
router.delete('/digests/:digestId', wrap(async (req, res) => {
  const db = getPool(), d = await myDigest(db, Number(req.user.id), req.params.digestId);
  await db.query('DELETE FROM notify_digests WHERE id=$1', [d.id]);   // its kinds stay in Summary, at the profile's usual times
  res.json({ overview: await overview(req) });
}));

/** The quick switch. profile_id null = back to automatic (dates, then days and hours). */
router.post('/switch', wrap(async (req, res) => {
  const db = getPool(), me = Number(req.user.id), b = req.body || {};
  let id = null, until = null;
  if (b.profile_id !== null && b.profile_id !== undefined && b.profile_id !== 'auto') {
    id = (await mine(db, me, b.profile_id)).id;
    if (b.until === 'tonight') {
      const l = P.london(new Date());
      until = P.londonInstant(l.ymd, '23:59');
    } else if (b.until) { until = new Date(b.until); if (Number.isNaN(until.getTime()) || until <= new Date()) return bad(res, 'That end time has passed.'); }
  } else await ensureBase(db, me);
  await db.query(`INSERT INTO notify_state (staff_id, manual_profile_id, manual_until) VALUES ($1,$2,$3)
     ON CONFLICT (staff_id) DO UPDATE SET manual_profile_id=$2, manual_until=$3, updated_at=now()`, [me, id, until]);
  res.json({ overview: await overview(req) });
}));

// ── what last week looked like, and what a profile would have sent ───────────────
async function lastWeek(db, req) {
  const me = Number(req.user.id);
  const managerRows = isManager(req.user);
  // With Telegram switched off, the old rows still read "sent": do not count messages that never left.
  const outside = String(process.env.TELEGRAM_ALERTS || '').toLowerCase() === 'on' ? ['email', 'telegram'] : ['email'];
  const { rows } = await db.query(
    `SELECT n.category, n.created_at::timestamptz AS at,
            EXISTS (SELECT 1 FROM notification_deliveries d WHERE d.notification_id=n.id AND d.recipient_id=$1 AND d.channel='webpush' AND d.status='sent') AS phone,
            (SELECT count(*)::int FROM notification_deliveries d WHERE d.notification_id=n.id AND d.recipient_id=$1 AND d.channel = ANY($3::text[]) AND d.status='sent') AS other
       FROM notifications n
      WHERE n.created_at > LOCALTIMESTAMP - interval '7 days' AND n.category <> 'notify_digest'
        AND ((n.recipient_type='staff' AND n.recipient_id=$1) OR n.recipient_type='all-staff' OR (n.recipient_type='all-managers' AND $2))
      ORDER BY n.id`, [me, managerRows, outside]);
  return rows;
}
router.get('/preview', wrap(async (req, res) => {
  const db = getPool(), me = Number(req.user.id);
  const rows = await lastWeek(db, req);
  let person = await P.loadPerson(db, me), force = null, label = 'your profiles, switching by their hours';
  if (!person.profiles.length) person = { staff_id: me, state: {}, profiles: [{ id: 'base', kind: 'base', name: 'In nursery', rules: {}, digests: [], days: [], enabled: true, digest_times: ['08:00', '16:00'], digest_channels: ['inapp'] }] };
  const tpl = req.query.template ? P.TEMPLATES[req.query.template] : null;
  if (tpl) {
    const rules = Object.assign({}, tpl.rules), digests = [];
    tpl.digests.forEach((d, i) => { digests.push({ id: i + 1, name: d.name, times: d.times, channels: d.channels }); d.kinds.forEach(k => { if (!P.isLocked(k) && !P.meta(k).opt_in) rules[k] = { bucket: 'digest', channels: ['inapp'], digest_id: i + 1 }; }); });
    const t = Object.assign({ id: -1, kind: 'custom', name: tpl.name, enabled: true, rules, digests, position: 1 }, tpl.profile);
    person = { staff_id: me, state: {}, profiles: [...person.profiles, t] }; force = -1; label = `"${tpl.name}" all week`;
  } else if (req.query.profile && req.query.profile !== 'auto') {
    const want = req.query.profile === 'base' ? (person.profiles.find(p => p.kind === 'base') || {}).id : int(req.query.profile);
    const p = person.profiles.find(x => x.id === want);
    if (!p) return bad(res, 'No such profile.', 404);
    force = p.id; label = `"${p.name}" all week`;
  }
  const floors = await floorsFor(db, me, P.CATALOGUE.types);
  const noState = Object.assign({}, person, { state: {} });   // "automatic" ignores a switch flicked by hand today
  res.json(Object.assign({ days: 7, label }, P.simulate(force == null ? noState : person, rows, { forceProfileId: force, floors })));
}));

// ── why did I get this? ─────────────────────────────────────────────────────────
function visible(n, user) {
  if (n.recipient_type === 'staff') return Number(n.recipient_id) === Number(user.id);
  if (n.recipient_type === 'all-staff') return true;
  return n.recipient_type === 'all-managers' && isManager(user);
}
router.get('/why/:notificationId', wrap(async (req, res) => {
  const db = getPool(), me = Number(req.user.id);
  const { rows } = await db.query('SELECT id, recipient_type, recipient_id, category, priority FROM notifications WHERE id=$1', [int(req.params.notificationId) || 0]);
  const n = rows[0];
  if (!n || !visible(n, req.user)) return bad(res, 'Not one of your notifications.', 404);
  const [{ rows: d }, { rows: sent }] = await Promise.all([
    db.query('SELECT profile_name, bucket, channels, rule FROM notify_decisions WHERE notification_id=$1 AND staff_id=$2', [n.id, me]),
    db.query('SELECT channel, status FROM notification_deliveries WHERE notification_id=$1 AND recipient_id=$2 ORDER BY id', [n.id, me]),
  ]);
  const m = P.meta(n.category), floor = await P.floorFor(db, me, n.category);
  let profile = 'In nursery', rule;
  if (n.category === 'notify_digest') rule = 'This is a merged summary you set up: several notifications in one.';
  else if (d[0]) { profile = d[0].profile_name || profile; rule = d[0].rule; }
  else {
    const u = (await usualFor(db, me))[n.category];
    rule = !u ? 'Your usual settings.' : `Your usual settings: ${u.bucket === 'off' ? 'off (the bell still shows messages sent to everyone)' : u.bucket === 'digest' ? 'in the daily summary' : 'on the bell' + (u.channels.includes('push') ? ' and your phone' : '')}.`;
  }
  res.json({
    notification_id: n.id, category: n.category, kind: m.name, portal: P.CATALOGUE.portals[m.portal], who: m.who,
    addressed: n.recipient_type === 'staff' ? 'to you' : n.recipient_type === 'all-staff' ? 'to all staff' : 'to all managers',
    profile, rule, locked: floor ? floor.reason : P.isLocked(n.category) ? m.locked_why : null,
    deliveries: sent, settings_url: n.category === 'notify_digest' ? '/my-notifications.html' : '/my-notifications.html#kind-' + encodeURIComponent(n.category),
  });
}));

/** What went into a merged summary. */
router.get('/summary/:notificationId', wrap(async (req, res) => {
  const db = getPool(), me = Number(req.user.id), id = int(req.params.notificationId) || 0;
  const { rows: own } = await db.query(`SELECT id, title, created_at FROM notifications WHERE id=$1 AND recipient_type='staff' AND recipient_id=$2 AND category='notify_digest'`, [id, me]);
  if (!own[0]) return bad(res, 'Not one of your summaries.', 404);
  const { rows } = await db.query(
    `SELECT n.id, n.category, n.title, n.link, n.created_at FROM notify_held h JOIN notifications n ON n.id=h.notification_id WHERE h.summary_id=$1 AND h.staff_id=$2 ORDER BY n.id`, [id, me]);
  res.json({ title: own[0].title, items: rows.filter(r => req._portal !== 'hr' || TAXONOMY.seedAllows(r.category)).map(r => Object.assign(r, { kind: P.meta(r.category).name })) });
}));

module.exports = router;
module.exports.kindsFor = kindsFor;
module.exports.usualFor = usualFor;
