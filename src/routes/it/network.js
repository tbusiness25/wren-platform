'use strict';
const N = require('../../lib/it/network');
const checks = require('../../lib/it/checks');
const access = require('../../it/access');
const KINDS = ['tablet', 'phone', 'computer', 'printer', 'camera', 'door', 'sensor', 'server', 'network', 'heating', 'desk_phone', 'screen', 'other'];
const KIND_FROM_ROLE = { camera: 'camera', zigbee: 'sensor', printer: 'printer', door: 'door', phone: 'desk_phone', hub: 'heating', tablet: 'tablet', server: 'server', network: 'network' };
const ASSET_COLS = `id, label, kind, status, owner_kind, owner_staff_id, room_id, place, make, model, serial, bought_on::text, warranty_until::text, supplier, risk, risk_note, note, netwatch_id, enrolled_device_id::int, checklist, created_at, updated_at`;

module.exports = (r, { h, did, adminOnly, stop, idOf, txt }) => {
  const assets = db => db.query(`SELECT ${ASSET_COLS} FROM it_assets ORDER BY label`).then(x => x.rows);
  const rooms = db => db.query('SELECT id, COALESCE(display_name, name) AS name FROM rooms ORDER BY id').then(x => x.rows).catch(() => []);
  const cutOver = async db => { const c = await checks.one(db, 'dns_box'); return !!(c && c.detail && c.detail.handing_out_addresses === true && !c.stale); };

  async function book(req, db) {
    const [net, own, roomList] = await Promise.all([N.readAll(db), assets(db), rooms(db)]);
    const admin = req.it.level === 'admin', room = new Map(roomList.map(x => [x.id, x.name]));
    const byNet = new Map(own.filter(a => a.netwatch_id).map(a => [a.netwatch_id, a]));
    const people = admin ? new Map((await db.query(`SELECT id, COALESCE(NULLIF(preferred_name, ''), first_name) AS n FROM staff WHERE id = ANY($1::int[])`, [own.map(a => a.owner_staff_id).filter(Boolean)])).rows.map(s => [s.id, s.n])) : new Map();
    const view = a => a && { ...a, room: room.get(a.room_id) || null, owner: a.owner_kind === 'staff' ? (admin ? people.get(a.owner_staff_id) || 'A member of staff' : 'A member of staff') : { setting: 'Us', supplier: 'A supplier', visitor: 'A visitor', unknown: 'Not known' }[a.owner_kind], owner_staff_id: admin ? a.owner_staff_id : null };
    const devices = (net.devices || []).map(d => { const a = byNet.get(d.id); return { ...d, name: (a && a.label) || d.label || (d.hides_address ? 'Hides its address' : d.maker || 'Not identified'), asset: view(a) || null, risks: N.risks(d, a) }; });
    // Outside support never reads what a person called their own phone or laptop.
    if (!admin) for (const d of devices) if (d.private || (d.asset && d.asset.owner_kind === 'staff')) Object.assign(d, { name: d.hides_address ? 'Hides its address' : d.private ? 'Personal or not identified' : 'Staff device', label: null, asset: d.asset ? { id: d.asset.id, status: d.asset.status, kind: d.asset.kind, owner: d.asset.owner } : null, risks: [] });
    if (net.on) await N.rememberAddresses(db, devices).catch(e => console.error('[wren-it] address history:', e.message));
    const by_hand = own.filter(a => !a.netwatch_id).map(a => ({ ...(admin || a.owner_kind !== 'staff' ? view(a) : { id: a.id, status: a.status, kind: a.kind, label: 'Staff device ' + a.id }), risks: admin ? N.risks({ private: false }, a) : [] }));
    return { on: net.on, why: net.why || null, devices, by_hand, roles: net.roles || [], state: net.state || [], rooms: roomList, kinds: KINDS };
  }
  const subnets = async (db, devices) => { const { rows } = await db.query(`SELECT id, name, cidr::text, host(gateway) AS gateway, host(dns) AS dns, host(dhcp_from) AS dhcp_from, host(dhcp_to) AS dhcp_to, vlan, note FROM it_subnets ORDER BY cidr`); return rows.length ? rows : N.guessSubnets(devices); };
  const kept = db => db.query(`SELECT id, host(ip) AS ip, use, label, netwatch_id FROM it_addresses`).then(x => x.rows);
  const changes = (db, open) => db.query(`SELECT id, kind, target_id, target, change, reason, status, asked_by, asked_at, decided_by, decided_at, decided_note, applied_at, result FROM it_change_requests ${open ? `WHERE status IN ('waiting','approved')` : ''} ORDER BY asked_at DESC LIMIT 100`).then(x => x.rows);

  r.get('/network', h(async (req, res, db) => {
    const b = await book(req, db), subs = await subnets(db, b.devices), k = await kept(db), plans = subs.map(s => N.plan(s, b.devices, k));
    const scan = b.state.find(s => s.key === 'last_scan'), waiting = await changes(db, true);
    return { on: b.on, why: b.why, last_scan: scan ? scan.at : null, observe_only: !(await cutOver(db)), applying: access.isOn(await access.setting('it_network_apply')),
      total: b.devices.length + b.by_hand.length, online: b.devices.filter(d => d.online).length, not_identified: b.devices.filter(d => !d.hides_address && (d.role === 'unknown' || !d.asset || d.asset.status === 'unknown')).length, hidden: b.devices.filter(d => d.hides_address).length,
      clashes: plans.flatMap(p => p.clashes), waiting: waiting.filter(c => c.status === 'waiting').length, held: waiting.filter(c => c.status === 'approved').length,
      watch: b.state.filter(s => s.key !== 'last_scan').slice(0, 15) };
  }));
  r.get('/network/devices', h(async (req, res, db) => { const b = await book(req, db); return { on: b.on, why: b.why, devices: b.devices, by_hand: b.by_hand, roles: b.roles.map(({ role, label }) => ({ role, label })), rooms: b.rooms, kinds: b.kinds }; }));
  r.get('/network/devices/:id', adminOnly, h(async (req, res, db) => {
    const id = idOf(req.params.id), b = await book(req, db), d = b.devices.find(x => x.id === id) || stop(404, 'That device is not on the list.');
    const history = (await db.query('SELECT host(ip) AS ip, first_day::text, last_day::text FROM it_address_history WHERE netwatch_id = $1 ORDER BY first_day DESC LIMIT 50', [id])).rows;
    const looked = d.private || !d.log_lookups ? null : (await N.asWatcher(db, async q => ({ rows: await q(`SELECT name, hits, would_block, blocked, last_seen FROM netwatch.it_lookups WHERE device_id = $1 AND last_seen > now() - interval '7 days' ORDER BY hits DESC LIMIT 60`, [id]) }))).rows;
    const mine = (await changes(db)).filter(c => c.target_id === id);
    did(req, 'view', 'it_network_device', id);
    return { device: d, history, looked_up: looked, why_not: looked ? null : d.private ? 'What a personal or unidentified device looks up is never kept.' : 'Lookups are not kept for this type.', changes: mine, rooms: b.rooms, kinds: b.kinds, roles: b.roles };
  }));
  r.get('/network/addresses', h(async (req, res, db) => {
    const b = await book(req, db), subs = await subnets(db, b.devices), k = await kept(db);
    const history = (await db.query('SELECT host(ip) AS ip, netwatch_id, first_day::text, last_day::text FROM it_address_history ORDER BY last_day DESC, ip LIMIT 200')).rows;
    return { on: b.on, why: b.why, subnets: subs.map(s => N.plan(s, b.devices, k)), kept: k, history };
  }));
  r.get('/network/rules', h(async (req, res, db) => { const net = await N.readAll(db); return { on: net.on, why: net.why || null, observe_only: !(await cutOver(db)), roles: net.roles || [], devices: (net.devices || []).filter(d => d.override).map(d => ({ id: d.id, name: d.label || d.maker, override: d.override })) }; }));
  r.get('/network/changes', h(async (req, res, db) => ({ observe_only: !(await cutOver(db)), applying: access.isOn(await access.setting('it_network_apply')), changes: await changes(db) })));

  // ── what a person adds ─────────────────────────────────────────────────────
  const pick = (v, list, d) => list.includes(v) ? v : d;
  const date = v => v == null || v === '' ? null : require('../../lib/it/audit-feed').day(v) ? v : stop(400, 'A date should look like 2026-12-25.');
  async function saveAsset(req, db, id) {
    const b = req.body || {}, label = txt(b.label, 80) || stop(400, 'Give it a name.');
    const nid = b.netwatch_id == null ? null : idOf(b.netwatch_id), eid = b.enrolled_device_id == null ? null : idOf(b.enrolled_device_id);
    if (nid) { const net = await N.readAll(db); const d = (net.devices || []).find(x => x.id === nid) || stop(404, 'That device is not on the list.'); if (!b.kind) b.kind = KIND_FROM_ROLE[d.role] || 'other'; }
    const staff = b.owner_kind === 'staff' && b.owner_staff_id ? idOf(b.owner_staff_id) : null;
    if (staff && !(await db.query('SELECT 1 FROM staff WHERE id = $1', [staff])).rowCount) stop(400, 'That person is not on the staff list.');
    const room = b.room_id ? idOf(b.room_id) : null;
    const vals = [label, pick(b.kind, KINDS, 'other'), pick(b.status, ['approved', 'unknown', 'not_ours', 'retired'], 'approved'), pick(b.owner_kind, ['setting', 'staff', 'supplier', 'visitor', 'unknown'], 'setting'), staff, room, txt(b.place, 80), txt(b.make, 60), txt(b.model, 60), txt(b.serial, 80), date(b.bought_on), date(b.warranty_until), txt(b.supplier, 80), pick(b.risk, ['none', 'low', 'medium', 'high'], 'none'), txt(b.risk_note, 300), txt(b.note, 600), nid, eid, req.it.person.id];
    const cols = 'label, kind, status, owner_kind, owner_staff_id, room_id, place, make, model, serial, bought_on, warranty_until, supplier, risk, risk_note, note, netwatch_id, enrolled_device_id';
    const ph = vals.slice(0, 18).map((_, i) => '$' + (i + 1)).join(', ');
    let row;
    try {
      if (id) row = (await db.query(`UPDATE it_assets SET (${cols}) = ROW(${ph}), updated_by = $19, updated_at = now() WHERE id = $20 RETURNING ${ASSET_COLS}`, [...vals, id])).rows[0] || stop(404, 'That entry is not there.');
      else row = (await db.query(`INSERT INTO it_assets (${cols}, created_by, updated_by) VALUES (${ph}, $19, $19) RETURNING ${ASSET_COLS}`, vals)).rows[0];
    } catch (e) { if (e.code === '23505') stop(409, 'That device already has an entry.'); throw e; }
    did(req, id ? 'update' : 'create', 'it_device', row.id, { status: row.status, kind: row.kind, netwatch_id: row.netwatch_id });
    return row;
  }
  r.post('/network/assets', adminOnly, h((req, res, db) => saveAsset(req, db, null)));
  r.put('/network/assets/:id', adminOnly, h((req, res, db) => saveAsset(req, db, idOf(req.params.id))));

  const ip = v => v == null || v === '' ? null : N.toInt(v) != null && /^\d+\.\d+\.\d+\.\d+$/.test(v) ? v : stop(400, `${txt(v, 40)} is not an address.`);
  async function saveSubnet(req, db, id) {
    const b = req.body || {}, name = txt(b.name, 60) || stop(400, 'Give the network a name.'), rg = N.range(b.cidr) || stop(400, 'Write the network like 192.0.2.0/24 (from /22 to /30).');
    const cidr = N.toIp(rg.start) + '/' + String(b.cidr).split('/')[1], v = [ip(b.gateway), ip(b.dns), ip(b.dhcp_from), ip(b.dhcp_to)];
    for (const x of v) if (x && !(N.toInt(x) >= rg.first && N.toInt(x) <= rg.last)) stop(400, `${x} is not inside ${cidr}.`);
    if (!!v[2] !== !!v[3] || (v[2] && N.toInt(v[2]) > N.toInt(v[3]))) stop(400, 'Give the first and the last address of the range, in that order.');
    const vlan = b.vlan === '' || b.vlan == null ? null : Number(b.vlan) >= 1 && Number(b.vlan) <= 4094 ? Math.round(Number(b.vlan)) : stop(400, 'A VLAN is a number from 1 to 4094.');
    const args = [name, cidr, ...v, vlan, txt(b.note, 300)];
    try {
      const { rows: [row] } = id ? await db.query('UPDATE it_subnets SET name=$1, cidr=$2, gateway=$3, dns=$4, dhcp_from=$5, dhcp_to=$6, vlan=$7, note=$8, updated_at=now() WHERE id=$9 RETURNING id', [...args, id])
        : await db.query('INSERT INTO it_subnets (name, cidr, gateway, dns, dhcp_from, dhcp_to, vlan, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id', [...args, req.it.person.id]);
      if (!row) stop(404, 'That network is not there.');
      did(req, id ? 'update' : 'create', 'it_subnet', row.id, { cidr }); return { id: row.id };
    } catch (e) { if (e.code === '23505') stop(409, 'That network is already written down.'); throw e; }
  }
  r.post('/network/subnets', adminOnly, h((req, res, db) => saveSubnet(req, db, null)));
  r.put('/network/subnets/:id', adminOnly, h((req, res, db) => saveSubnet(req, db, idOf(req.params.id))));
  r.put('/network/addresses', adminOnly, h(async (req, res, db) => {
    const b = req.body || {}, a = ip(b.ip) || stop(400, 'Which address?'), use = pick(b.use, ['reserved', 'fixed', 'do_not_use'], 'reserved'), nid = b.netwatch_id ? idOf(b.netwatch_id) : null;
    const { rows: [row] } = await db.query(`INSERT INTO it_addresses (ip, use, label, netwatch_id, created_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (ip) DO UPDATE SET use=$2, label=$3, netwatch_id=$4, updated_at=now() RETURNING id`, [a, use, txt(b.label, 80), nid, req.it.person.id]);
    did(req, 'update', 'it_address', row.id, { use }); return { id: row.id };
  }));
  r.delete('/network/addresses/:id', adminOnly, h(async (req, res, db) => { const id = idOf(req.params.id); const { rowCount } = await db.query('DELETE FROM it_addresses WHERE id = $1', [id]); if (!rowCount) stop(404, 'That is not kept.'); did(req, 'delete', 'it_address', id); return { ok: true }; }));

  // ── changes wait for a yes, and then for the DNS cut-over ──────────────────
  r.post('/network/changes', h(async (req, res, db) => {
    const b = req.body || {}, kind = pick(b.kind, ['device_type', 'block', 'allow', 'clear', 'type_rules', 'address'], null) || stop(400, 'What should change?');
    const net = await N.readAll(db); if (!net.on) stop(409, net.why);
    const target = b.target_id == null ? null : idOf(b.target_id), d = target ? net.devices.find(x => x.id === target) : null;
    const c = b.change && typeof b.change === 'object' ? b.change : {};
    const change = kind === 'device_type' ? { role: txt(c.role, 20) } : kind === 'type_rules' ? { role: txt(c.role, 20), ...(c.mode ? { mode: txt(c.mode, 10) } : {}), ...(c.allow ? { allow: Array.isArray(c.allow) ? c.allow.map(x => txt(x, 253).toLowerCase()).filter(Boolean) : c.allow } : {}) } : kind === 'address' ? { ip: txt(c.ip, 15) } : {};
    const no = N.refuseChange(kind, change, d, net.roles); if (no) stop(422, no);
    const { rows: [n] } = await db.query(`SELECT count(*)::int AS n FROM it_change_requests WHERE asked_by = $1 AND asked_at > now() - interval '1 hour'`, [req.it.person.id]);
    if (n.n >= (req.it.level === 'support' ? 10 : 60)) stop(429, 'That is a lot of requests for one hour. Try again later.');
    const label = kind === 'type_rules' ? `All: ${(net.roles.find(x => x.role === change.role) || {}).label}` : `Device ${d.id}${d.private ? '' : ', ' + (d.label || d.maker || 'not identified')}`;
    const { rows: [row] } = await db.query('INSERT INTO it_change_requests (kind, target_id, target, change, reason, asked_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [kind, target, txt(label, 120), JSON.stringify(change), txt(b.reason, 300), req.it.person.id]);
    did(req, 'it_change_asked', 'it_network_change', row.id, { kind, target }); return { id: row.id, status: 'waiting' };
  }));
  r.post('/network/changes/:id/decide', adminOnly, h(async (req, res, db) => {
    const id = idOf(req.params.id), say = pick((req.body || {}).decision, ['approved', 'refused', 'withdrawn'], null) || stop(400, 'Approve, refuse or withdraw.');
    const { rows: [c] } = await db.query('SELECT * FROM it_change_requests WHERE id = $1', [id]); if (!c) stop(404, 'That change is not there.');
    if (say === 'approved') { const net = await N.readAll(db); if (!net.on) stop(409, net.why); const no = N.refuseChange(c.kind, c.change, net.devices.find(x => x.id === c.target_id), net.roles); if (no) stop(422, no); }
    const { rowCount } = await db.query(`UPDATE it_change_requests SET status = $2, decided_by = $3, decided_at = now(), decided_note = $4 WHERE id = $1 AND status = ANY($5::text[])`, [id, say, req.it.person.id, txt((req.body || {}).note, 300), say === 'withdrawn' ? ['waiting', 'approved'] : ['waiting']]);
    if (!rowCount) stop(409, 'That one has already been decided.');
    did(req, 'it_change_' + say, 'it_network_change', id, { kind: c.kind });
    return { ok: true, status: say, held: say === 'approved' && !(await cutOver(db)) };
  }));
};
