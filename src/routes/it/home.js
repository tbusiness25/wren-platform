'use strict';
const checks = require('../../lib/it/checks');
const W = require('../../lib/it/audit-words');

module.exports = (r, { h, did }) => {
  r.get('/home', h(async (req, res, db) => {
    await checks.refresh(db).catch(e => console.error('[wren-it] checks:', e.message));
    const out = await checks.all(db);
    if (req.it.level === 'support') out.checks = out.checks.filter(c => c.key !== 'sign_ins');
    return { ...out, at: new Date().toISOString() };
  }));
  r.post('/home/check', h(async (req, res, db) => { await checks.refresh(db, true); did(req, 'it_check', 'it_portal', null); return checks.all(db); }));

  // What changed today: health, releases, permissions, devices and settings. Counts and names of things, never a record.
  r.get('/home/changes', h(async (req, res, db) => {
    const safe = (sql, args) => db.query(sql, args).then(x => x.rows).catch(e => { if (['42P01', '42703'].includes(e.code)) return []; throw e; });
    const today = `(date_trunc('day', now() AT TIME ZONE 'Europe/London')) AT TIME ZONE 'Europe/London'`;
    const [health, releases, perms, settings, actions, devices] = await Promise.all([
      safe(`SELECT label, was, now_is, summary, at FROM it_check_events WHERE at >= ${today} ORDER BY at DESC LIMIT 30`),
      safe(`SELECT title, published_at AS at FROM wren_updates WHERE published_at >= ${today} AND archived_at IS NULL ORDER BY published_at DESC LIMIT 10`),
      safe(`SELECT count(*)::int AS n, max(changed_at) AS at FROM permissions_audit WHERE changed_at >= ${today}`),
      safe(`SELECT key, updated_at AS at FROM settings WHERE updated_at >= ${today} ORDER BY updated_at DESC LIMIT 20`),
      safe(`SELECT action, entity_type, count(*)::int AS n, max(occurred_at) AS at FROM audit_log WHERE occurred_at >= ${today} AND action NOT IN ('view','page_view','click','heartbeat','denied','failed') GROUP BY 1, 2`),
      safe(`SELECT count(*) FILTER (WHERE created_at >= ${today})::int AS added, count(*) FILTER (WHERE locked_at >= ${today})::int AS locked, GREATEST(max(created_at), max(locked_at)) AS at FROM enrolled_devices`),
    ]);
    const list = [];
    for (const e of health) list.push({ at: e.at, what: `${e.label}: ${e.now_is === 'ok' ? 'working again' : e.now_is === 'bad' ? 'needs fixing' : e.now_is === 'warn' ? 'needs a look' : 'not known'}`, more: e.summary, status: e.now_is });
    for (const u of releases) list.push({ at: u.at, what: 'New version note published', more: u.title });
    if (perms[0] && perms[0].n) list.push({ at: perms[0].at, what: `${perms[0].n} permission change${perms[0].n === 1 ? '' : 's'}`, link: '/audit?kind=permissions' });
    if (settings.length) list.push({ at: settings[0].at, what: `${settings.length} setting${settings.length === 1 ? '' : 's'} changed`, more: settings.map(s => W.words(s.key)).join(', ') });
    if (devices[0] && devices[0].added) list.push({ at: devices[0].at, what: `${devices[0].added} tablet${devices[0].added === 1 ? '' : 's'} set up`, link: '/devices' });
    if (devices[0] && devices[0].locked) list.push({ at: devices[0].at, what: `${devices[0].locked} device${devices[0].locked === 1 ? '' : 's'} locked`, link: '/devices' });
    const areas = new Map(); for (const a of actions) { const id = W.areaOf(a.entity_type), k = W.kindOf(a.action); if (k !== 'changes') continue; const x = areas.get(id) || { area: id, label: W.areaLabel(id), n: 0 }; x.n += a.n; areas.set(id, x); }
    return { list: list.sort((a, b) => new Date(b.at) - new Date(a.at)), busy: [...areas.values()].sort((a, b) => b.n - a.n) };
  }));
};
