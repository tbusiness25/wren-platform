'use strict';
/**
 * cot-cam-onvif.js — b714 (3 Dec 2026). A very small ONVIF PTZ client for the Baby Room cot cam.
 *
 * Pan/tilt and presets only: control messages, never a picture (no snapshot or stream call exists here).
 *
 * Why not through Frigate (checked against 0.14.1's source on the AI workstation):
 *   • an `onvif:` block needs a `cameras:` entry, and every enabled camera gets a PreviewRecorder
 *     (output/output.py, output/preview.py) that writes stills to disk at least twice a minute and an
 *     hourly clip, whatever `record:` says. The cot cam is live view only: nothing may be stored.
 *   • there is no HTTP move command (only GET /api/<camera>/ptz/info; moves go over MQTT or /ws);
 *   • it cannot save a preset, and it reads the preset list only once.
 * So Wren speaks ONVIF to the camera itself (wren-server is on the nursery LAN).
 *
 * The password is never logged and never part of an error message.
 */
const crypto = require('crypto');

const NS = 'xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tds="http://www.onvif.org/ver10/device/wsdl" '
  + 'xmlns:trt="http://www.onvif.org/ver10/media/wsdl" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" '
  + 'xmlns:tt="http://www.onvif.org/ver10/schema"';
const WSSE = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd';
const WSU = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd';
const PWTYPE = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest';
const B64 = 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary';

const esc = (v) => String(v).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const unesc = (v) => String(v).replace(/&(lt|gt|amp|apos|quot|#x?[0-9a-fA-F]+);/g, (m, e) => {
  const named = { lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' }[e];
  if (named) return named;
  const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return Number.isFinite(n) && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});
// namespace-agnostic: every <x:Tag …>inner</x:Tag> (or self-closed), as { attrs, inner }
function tags(xml, name) {
  const re = new RegExp(`<(?:[\\w-]+:)?${name}(\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>)`, 'g');
  const out = []; let m;
  while ((m = re.exec(xml))) out.push({ attrs: m[1] || '', inner: m[2] || '' });
  return out;
}
const first = (xml, name) => (tags(xml, name)[0] || { inner: '', attrs: '', missing: true });
const attr = (t, name) => { const m = new RegExp(`\\s${name}="([^"]*)"`).exec(t.attrs); return m ? unesc(m[1]) : ''; };

class OnvifError extends Error {
  constructor(message, { auth = false } = {}) { super(message); this.name = 'OnvifError'; this.auth = auth; }
}

function createClient({ url, user, password, timeoutMs = 4000, fetchImpl }) {
  const base = new URL(url);
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  let session = null;                       // { media, ptz, profile, skewMs }

  function security(skewMs) {
    const nonce = crypto.randomBytes(16);
    const created = new Date(Date.now() + skewMs).toISOString();
    const digest = crypto.createHash('sha1').update(Buffer.concat([nonce, Buffer.from(created + password, 'utf8')])).digest('base64');
    return `<s:Header><Security s:mustUnderstand="1" xmlns="${WSSE}"><UsernameToken><Username>${esc(user)}</Username>`
      + `<Password Type="${PWTYPE}">${digest}</Password><Nonce EncodingType="${B64}">${nonce.toString('base64')}</Nonce>`
      + `<Created xmlns="${WSU}">${created}</Created></UsernameToken></Security></s:Header>`;
  }

  async function call(path, body, { auth = true, skewMs = 0 } = {}) {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><s:Envelope ${NS}>${auth ? security(skewMs) : ''}<s:Body>${body}</s:Body></s:Envelope>`;
    let res; let text;
    try {
      res = await doFetch(`${base.protocol}//${base.host}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/soap+xml; charset=utf-8' },
        body: xml, signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch (e) {
      throw new OnvifError(e && e.name === 'TimeoutError' ? 'the camera did not answer' : 'could not reach the camera');
    }
    const fault = tags(text, 'Fault')[0];
    if (res.status === 401 || (fault && /NotAuthorized|FailedAuthentication|not\s*authori[sz]ed/i.test(fault.inner))) {
      throw new OnvifError('the camera refused the login', { auth: true });
    }
    if (!res.ok || fault) {
      const why = fault ? unesc(first(fault.inner, 'Text').inner).slice(0, 160) : `HTTP ${res.status}`;
      throw new OnvifError(`the camera refused the command (${why})`);
    }
    return text;
  }

  // Cameras report service addresses with whatever IP they think they have: keep only the path.
  const pathOf = (xaddr, fallback) => { try { return new URL(unesc(xaddr).trim()).pathname || fallback; } catch { return fallback; } };

  async function open() {
    if (session) return session;
    const device = '/onvif/device_service';
    let skewMs = 0;                          // the digest is time-stamped: follow the camera's clock
    try {
      const t = await call(device, '<tds:GetSystemDateAndTime/>', { auth: false });
      const utc = first(t, 'UTCDateTime').inner;
      const n = (k) => Number(first(utc, k).inner);
      const at = Date.UTC(n('Year'), n('Month') - 1, n('Day'), n('Hour'), n('Minute'), n('Second'));
      if (utc && Number.isFinite(at)) skewMs = at - Date.now();
    } catch (e) { if (/reach|answer/.test(e.message)) throw e; }
    const caps = await call(device, '<tds:GetCapabilities><tds:Category>All</tds:Category></tds:GetCapabilities>', { skewMs });
    const media = pathOf(first(first(caps, 'Media').inner, 'XAddr').inner, '/onvif/media_service');
    const ptz = pathOf(first(first(caps, 'PTZ').inner, 'XAddr').inner, '/onvif/ptz_service');
    const profiles = await call(media, '<trt:GetProfiles/>', { skewMs });
    const withPtz = tags(profiles, 'Profiles').find((p) => !first(p.inner, 'PTZConfiguration').missing);
    if (!withPtz) throw new OnvifError('the camera offers no pan/tilt');
    session = { media, ptz, profile: attr(withPtz, 'token'), skewMs };
    return session;
  }

  async function ptzCall(inner) {
    const s = await open();
    try { return await call(s.ptz, inner(esc(s.profile)), { skewMs: s.skewMs }); }
    catch (e) { session = null; throw e; }       // re-read the camera next time (it may have rebooted)
  }

  return {
    // x, y in -1..1. The camera itself stops after `seconds` even if our Stop never arrives.
    move: (x, y, seconds) => ptzCall((p) => `<tptz:ContinuousMove><tptz:ProfileToken>${p}</tptz:ProfileToken>`
      + `<tptz:Velocity><tt:PanTilt x="${Number(x)}" y="${Number(y)}"/></tptz:Velocity>`
      + `<tptz:Timeout>PT${Math.max(1, Math.ceil(seconds))}S</tptz:Timeout></tptz:ContinuousMove>`),
    stop: () => ptzCall((p) => `<tptz:Stop><tptz:ProfileToken>${p}</tptz:ProfileToken><tptz:PanTilt>true</tptz:PanTilt><tptz:Zoom>false</tptz:Zoom></tptz:Stop>`),
    async presets() {
      const x = await ptzCall((p) => `<tptz:GetPresets><tptz:ProfileToken>${p}</tptz:ProfileToken></tptz:GetPresets>`);
      return tags(x, 'Preset').map((t) => ({ id: attr(t, 'token'), name: unesc(first(t.inner, 'Name').inner).trim() }))
        .filter((p) => p.id && p.name);          // unnamed = an empty slot
    },
    goto: (token) => ptzCall((p) => `<tptz:GotoPreset><tptz:ProfileToken>${p}</tptz:ProfileToken><tptz:PresetToken>${esc(token)}</tptz:PresetToken></tptz:GotoPreset>`),
    // Saves where the camera points now. With `token`, overwrites that preset.
    async setPreset(name, token) {
      const x = await ptzCall((p) => `<tptz:SetPreset><tptz:ProfileToken>${p}</tptz:ProfileToken><tptz:PresetName>${esc(name)}</tptz:PresetName>`
        + `${token ? `<tptz:PresetToken>${esc(token)}</tptz:PresetToken>` : ''}</tptz:SetPreset>`);
      const made = unesc(first(x, 'PresetToken').inner).trim() || token;
      if (!made) throw new OnvifError('the camera did not say where it saved the position');
      return made;
    },
  };
}

module.exports = { createClient, OnvifError };
