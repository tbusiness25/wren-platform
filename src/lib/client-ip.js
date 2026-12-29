'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// The real client address, for rate limits and source checks — without
// believing a header the client wrote itself (b580 port to release, 10 Nov).
//
// How a request reaches wren-ladn in production:
//   internet → Cloudflare edge → cloudflared (host network) → localhost:80xx
//     → docker-proxy → wren-nginx (sees $remote_addr = the wren-net gateway,
//     172.31.0.1) → wren-ladn
//   LAN / Tailscale → wren-server:80xx → wren-nginx (sees the real LAN or
//     Tailscale address; DNAT keeps the source) → wren-ladn
// wren-ladn publishes no host port, so its socket peer is always wren-nginx
// (or another container on one of its docker networks).
//
// What can be believed, in order:
//   1. The socket peer. Nobody can forge it. If it is not wren-nginx, no header
//      is believed at all and the peer IS the client.
//   2. The LAST X-Forwarded-For entry — but only when the peer is wren-nginx
//      AND the path starts with a literal "/api/". nginx's /api/ locations
//      (ports 84–87) set `X-Forwarded-For $proxy_add_x_forwarded_for`, which
//      appends its own $remote_addr after whatever the client sent; its
//      `location /` blocks set no X-Forwarded-For at all, so there the header
//      is the client's own text. Express routes "/API/auth/login" to the same
//      handler as "/api/auth/login" while nginx sends it to `location /` —
//      hence the case-sensitive literal check, not a lowercase one.
//   3. CF-Connecting-IP — only when the address nginx saw is a local hop
//      (loopback / the docker bridge range): that means the request came from
//      a process on wren-server itself, i.e. cloudflared, and Cloudflare's edge
//      overwrites any client-supplied CF-Connecting-IP. From a LAN or Tailscale
//      address the header is just text the caller typed, and is ignored.
//
// The b580 dev version believed CF-Connecting-IP from anyone, which since the
// portals came off Cloudflare Access (31 Oct) is one forged header per request
// = a fresh rate-limit bucket per request, from any LAN/Tailscale device.
//
// Config (all optional):
//   WREN_TRUSTED_PROXY_HOSTS  comma list of hostnames resolved to the proxy's
//                             address(es). Default "wren-nginx,wren-landing" (the getwren
//                             site passes its forms straight to Wren; 25 Dec 2026).
//   WREN_TRUSTED_PROXY_IPS    comma list of literal proxy IPs, added to the above.
//   WREN_LOCAL_HOP_CIDRS      what counts as "came from wren-server itself" at
//                             the nginx hop. Default loopback + 172.16.0.0/12.
// ─────────────────────────────────────────────────────────────────────────────
const net = require('net');
const dns = require('dns');

function norm(ip) {
  let s = String(ip || '').trim();
  if (s.startsWith('[') && s.includes(']')) s = s.slice(1, s.indexOf(']'));
  if (s.toLowerCase().startsWith('::ffff:') && net.isIPv4(s.slice(7))) s = s.slice(7);
  return s;
}

function buildList(spec) {
  const bl = new net.BlockList();
  for (const raw of String(spec || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const [addr, bitsRaw] = raw.split('/');
    const a = norm(addr);
    const type = net.isIPv6(a) ? 'ipv6' : net.isIPv4(a) ? 'ipv4' : null;
    if (!type) continue;
    try {
      if (bitsRaw != null && bitsRaw !== '') bl.addSubnet(a, Number(bitsRaw), type);
      else bl.addAddress(a, type);
    } catch (_) { /* bad entry: skip */ }
  }
  return bl;
}
function inList(bl, ip) {
  const a = norm(ip);
  const type = net.isIPv6(a) ? 'ipv6' : net.isIPv4(a) ? 'ipv4' : null;
  if (!type) return false;
  try { return bl.check(a, type); } catch (_) { return false; }
}

const LOCAL_HOPS = buildList(process.env.WREN_LOCAL_HOP_CIDRS || '127.0.0.0/8,::1/128,172.16.0.0/12');
const PROXY_HOSTS = String(process.env.WREN_TRUSTED_PROXY_HOSTS == null ? 'wren-nginx,wren-landing' : process.env.WREN_TRUSTED_PROXY_HOSTS)
  .split(',').map((s) => s.trim()).filter(Boolean);
const STATIC_PROXY_IPS = String(process.env.WREN_TRUSTED_PROXY_IPS || '')
  .split(',').map((s) => norm(s)).filter((s) => net.isIP(s));

let _proxyIps = new Set(STATIC_PROXY_IPS);
let _lastRefresh = 0;
let _refreshing = null;
// wren-nginx gets a new address when it is recreated, so re-resolve every 15 s,
// and early (at most every 2 s) when a request arrives from an unknown bridge
// address that could be a just-recreated nginx. Until it resolves, requests are
// keyed on the peer address: tighter, never looser.
function refreshProxies() {
  if (_refreshing) return _refreshing;
  _lastRefresh = Date.now();
  _refreshing = Promise.all(PROXY_HOSTS.map((h) =>
    dns.promises.lookup(h, { all: true }).then((rs) => rs.map((r) => norm(r.address))).catch(() => [])))
    .then((lists) => {
      const next = new Set(STATIC_PROXY_IPS);
      lists.flat().forEach((ip) => next.add(ip));
      // Keep the previous set if every lookup failed this time (a DNS hiccup must
      // not collapse every client onto nginx's address for 15 seconds).
      if (next.size > STATIC_PROXY_IPS.length || !PROXY_HOSTS.length) _proxyIps = next;
    })
    .finally(() => { _refreshing = null; });
  return _refreshing;
}
if (PROXY_HOSTS.length) {
  refreshProxies();
  const t = setInterval(refreshProxies, 15000);
  if (t.unref) t.unref();
}

function isTrustedProxy(ip) {
  const a = norm(ip);
  if (_proxyIps.has(a)) return true;
  if (PROXY_HOSTS.length && inList(LOCAL_HOPS, a) && Date.now() - _lastRefresh > 2000) refreshProxies();
  return false;
}

function firstIp(v) {
  const s = norm(String(v || '').split(',')[0]);
  return net.isIP(s) ? s : '';
}

/** The client's address, never taken from a header the client controls. */
function clientIp(req) {
  const peer = norm(req.socket && req.socket.remoteAddress) || norm(req.ip) || 'unknown';
  if (!isTrustedProxy(peer)) return peer;
  const url = String(req.originalUrl || req.url || '');
  if (!url.startsWith('/api/')) return peer;
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const hop = norm(xff[xff.length - 1]);
  if (!net.isIP(hop)) return peer;
  if (inList(LOCAL_HOPS, hop)) {
    const cf = firstIp(req.headers['cf-connecting-ip']);
    if (cf) return cf;
  }
  return hop;
}

// A page (not /api/): nginx adds no address of its own there, so clientIp() can only name the proxy, which would put every family in one
// bucket. Cloudflare's header names the visitor. Somebody inside our own network could write it, which wins them page views, nothing more.
function pageVisitor(req) {
  const peer = norm(req.socket && req.socket.remoteAddress);
  return (isTrustedProxy(peer) && firstIp(req.headers['cf-connecting-ip'])) || norm(req.ip) || peer || 'unknown';
}

/**
 * For express-rate-limit: one bucket per visitor. Without it the library uses req.ip, which behind the tunnel is our own proxy's
 * address, so everybody in the world shared one bucket (25 Dec 2026: 8 website enquiries in 10 minutes, for all visitors together).
 * One household has a whole IPv6 /64, so those count as one.
 */
function perVisitor(req) {
  const ip = String(req.originalUrl || req.url || '').startsWith('/api/') ? clientIp(req) : pageVisitor(req);
  if (!net.isIPv6(ip)) return ip;
  const [a, b] = ip.toLowerCase().split('::'), left = a ? a.split(':') : [];
  const right = b ? b.split(':') : [], full = b === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

module.exports = { perVisitor, clientIp, isTrustedProxy, refreshProxies, _norm: norm };
