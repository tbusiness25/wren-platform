'use strict';
// Wren IT: the address book. The network watch (schema netwatch) stays the only store of what is on the network; this reads it through
// four views as a role that can do nothing else, and adds what a person knows: what a thing is for, whose it is, where it lives.
// Privacy, as the network watch has it: a personal phone, a device that hides its address and a device nobody has identified show a day,
// never a time, and never what they looked up.
const ROLE = 'it_netwatch_ro';
const NEVER_BLOCK = ['server', 'network', 'hub'];
const isDev = () => process.env.PG_DB === 'wren_dev';   // roles belong to the whole database server, so the test copy reads the views directly

/** Runs fn(q) reading as the read-only role. Returns { on: false, why } when the network watch isn't installed. */
async function asWatcher(db, fn) {
  const c = await db.connect();
  try {
    await c.query('BEGIN READ ONLY'); await c.query('SET LOCAL statement_timeout = 8000');
    const { rows: [h] } = await c.query(`SELECT to_regclass('netwatch.it_devices') IS NOT NULL AS views, EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS role`, [ROLE]);
    if (!h.views) { await c.query('ROLLBACK'); return { on: false, why: 'The network watch is not installed here. You can still keep the address book by hand.' }; }
    if (h.role) await c.query(`SET LOCAL ROLE ${ROLE}`);
    else if (!isDev()) { await c.query('ROLLBACK'); return { on: false, why: 'The read-only role for the network watch is missing, so nothing is read.' }; }
    const out = await fn((s, a) => c.query(s, a).then(r => r.rows));
    await c.query('COMMIT');
    return { on: true, ...out };
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}
const readAll = db => asWatcher(db, async q => ({ devices: await q('SELECT * FROM netwatch.it_devices ORDER BY id'), roles: await q('SELECT * FROM netwatch.it_roles ORDER BY label'), state: await q('SELECT * FROM netwatch.it_state ORDER BY at DESC NULLS LAST LIMIT 40') }));

// ── addresses, pure ──────────────────────────────────────────────────────────
const toInt = ip => { const p = String(ip).split('/')[0].split('.').map(Number); return p.length === 4 && p.every(n => Number.isInteger(n) && n >= 0 && n < 256) ? ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3] : null; };
const toIp = n => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
function range(cidr) { const [ip, b] = String(cidr).split('/'); const bits = Number(b), base = toInt(ip); if (base == null || !(bits >= 22 && bits <= 30)) return null; const size = 2 ** (32 - bits), start = base - (base % size); return { start, end: start + size - 1, first: start + 1, last: start + size - 2, size: size - 2 }; }
const inside = (ip, r) => { const n = toInt(ip); return n != null && n >= r.first && n <= r.last; };

/** Every address of a subnet with what is known about it, and the clashes. */
function plan(subnet, devices, kept) {
  const r = range(subnet.cidr); if (!r) return { ...subnet, addresses: [], counts: {}, clashes: [], too_big: true };
  const by = new Map(); for (const d of devices) if (d.ip && inside(d.ip, r)) by.set(d.ip, [...(by.get(d.ip) || []), d]);
  const keep = new Map(kept.map(k => [k.ip, k]));
  const lo = subnet.dhcp_from ? toInt(subnet.dhcp_from) : null, hi = subnet.dhcp_to ? toInt(subnet.dhcp_to) : null;
  const addresses = [], clashes = [], counts = { used: 0, seen: 0, kept: 0, free: 0 };
  for (let n = r.first; n <= r.last; n++) {
    const ip = toIp(n), here = by.get(ip) || [], k = keep.get(ip), online = here.filter(d => d.online), now = online[0] || here[0] || null;
    const gateway = subnet.gateway === ip, dns = subnet.dns === ip;
    const state = online.length ? 'used' : k || gateway || dns ? 'kept' : here.length ? 'seen' : 'free';
    counts[state]++;
    if (online.length > 1) clashes.push({ ip, what: `${online.length} devices are using this address at the same time`, devices: online.map(d => d.id) });
    if (k && k.netwatch_id && online.length && !online.some(d => d.id === k.netwatch_id)) clashes.push({ ip, what: `Kept for device ${k.netwatch_id}, but device ${online[0].id} is using it`, devices: online.map(d => d.id) });
    if (k && k.use === 'do_not_use' && online.length) clashes.push({ ip, what: `Marked "do not use", but device ${online[0].id} is using it`, devices: online.map(d => d.id) });
    addresses.push({ ip, state, device: now ? now.id : null, name: now ? now.name : k ? k.label : gateway ? 'Router' : dns ? 'DNS' : null, use: k ? k.use : null, kept_id: k ? k.id : null, pool: lo != null && hi != null && n >= lo && n <= hi });
  }
  const free = addresses.filter(a => a.state === 'free' && !a.pool);
  return { ...subnet, addresses, counts, clashes, next_free: (free[0] || addresses.find(a => a.state === 'free') || {}).ip || null };
}
/** The networks in use, guessed from the devices when nobody has written them down. */
function guessSubnets(devices) {
  const seen = new Map(); for (const d of devices) { const n = toInt(d.ip); if (n != null) { const c = toIp(n - (n % 256)) + '/24'; seen.set(c, (seen.get(c) || 0) + 1); } }
  return [...seen].filter(([, n]) => n >= 2).map(([cidr]) => ({ id: null, name: 'Found by the network watch', cidr, guessed: true, gateway: null, dns: null, dhcp_from: null, dhcp_to: null, note: '' }));
}
/** What a person should look at, for one device. */
function risks(d, a) {
  const r = [];
  if (a && a.status === 'not_ours') r.push('Marked as not ours');
  if (!a || a.status === 'unknown') { if (!d.private) r.push('Nobody has said what this is'); else if (d.role === 'unknown' && !d.hides_address) r.push('Not identified'); }
  if (d.override === 'allow') r.push('Let through every rule');
  if (a && a.warranty_until && Date.parse(a.warranty_until) < Date.now()) r.push('Out of warranty');
  if (a && a.risk && a.risk !== 'none') r.push(a.risk_note || `Marked ${a.risk} risk`);
  return r;
}
/** Which fixed device had which address on which days. Never for private devices. */
async function rememberAddresses(db, devices) {
  const list = devices.filter(d => !d.private && d.ip && d.online).map(d => ({ id: d.id, ip: d.ip }));
  if (!list.length) return;
  await db.query(`WITH d AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(id int, ip inet)),
      up AS (UPDATE it_address_history h SET last_day = current_date FROM d WHERE h.netwatch_id = d.id AND h.ip = d.ip AND h.last_day >= current_date - 14
        AND NOT EXISTS (SELECT 1 FROM it_address_history n WHERE n.netwatch_id = h.netwatch_id AND n.first_day > h.first_day) RETURNING h.netwatch_id)
    INSERT INTO it_address_history (netwatch_id, ip, first_day, last_day) SELECT d.id, d.ip, current_date, current_date FROM d WHERE d.id NOT IN (SELECT netwatch_id FROM up) ON CONFLICT DO NOTHING`, [JSON.stringify(list)]);
}
/** Pure: may this change be asked for? Returns a refusal in plain words, or null. */
function refuseChange(kind, change, device, roles) {
  if (['block', 'allow', 'clear', 'device_type', 'address'].includes(kind) && !device) return 'That device is not on the network list.';
  if (kind === 'block' && NEVER_BLOCK.includes(device.role)) return `${device.role_label || device.role} can’t be blocked: it would stop the nursery working.`;
  if (kind === 'device_type') { if (!roles.some(r => r.role === change.role)) return 'Pick a type from the list.'; if (change.role === device.role) return 'It is already that type.'; if (device.override === 'block' && NEVER_BLOCK.includes(change.role)) return 'Clear the block first.'; }
  if (kind === 'type_rules') {
    const r = roles.find(x => x.role === change.role); if (!r) return 'Pick a type from the list.';
    if (change.mode && !['observe', 'enforce'].includes(change.mode)) return 'Pick watch only or enforce.';
    if (change.mode === 'enforce' && NEVER_BLOCK.includes(r.role) && r.role !== 'hub') return `${r.label} is never blocked.`;
    if (change.allow && (!Array.isArray(change.allow) || change.allow.length > 200 || change.allow.some(n => !/^(?=.{3,253}$)([a-z0-9_-]{1,63}\.)+[a-z]{2,63}$/i.test(n)))) return 'Each allowed name must look like example.co.uk.';
    if (change.mode === 'enforce' && r.policy === 'allow_list' && !((change.allow || r.allow || []).length)) return 'An empty allowed list would cut these devices off. Add the names first.';
    if (!change.mode && !change.allow) return 'Nothing to change.';
  }
  if (kind === 'address' && toInt(change.ip) == null) return 'That is not an address.';
  return null;
}
module.exports = { asWatcher, readAll, plan, range, toInt, toIp, guessSubnets, risks, rememberAddresses, refuseChange, NEVER_BLOCK, ROLE };
