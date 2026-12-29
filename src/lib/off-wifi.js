'use strict';
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const roots = require('./key-roots');
const { getPool } = require('../db/pool');

const SIGN_IN_MS = 12 * 3600000, SLACK = 2 * 60000, OLDEST = 14 * 86400000;
const QUEUE_ADDS = ['client_key', 'entered_ago_ms', 'tapped_ago_ms'];          // added when it is sent, so never part of the seal
const NOT_ON_THE_FLOOR = new Set(['cook', 'chef', 'accountant', 'parent']);    // turned away from the register and diary at the door (server-unified.js)

const hmac = (key, text) => crypto.createHmac('sha256', key).update(text, 'utf8').digest('hex');
const sealingKey = (id, device, iat, until) => hmac(roots.deriveKey('off-wifi-maker', process.env.JWT_SECRET), `v1|${id}|${device}|${iat}|${until}`);

/** The trusted tablet's own number, from its enrolment token. '' where tablets are not enrolled (the demos). */
function deviceOf(req) {
  const raw = String(req.headers['x-wren-device'] || '');
  if (raw) for (const s of roots.deviceTokenVerifySecrets()) { try { return String(jwt.verify(raw, s, { issuer: 'wren-device', ignoreExpiration: true }).device_uuid || ''); } catch { /* the next key */ } }
  return '';
}

/** GET /api/attendance/off-wifi-key: the sealing key for the person signed in, on this tablet, until their sign-in ends. */
function issue(req, res) {
  const u = req.user || {};
  if (req.viewAs || u.vas || !(Number(u.id) > 0) || NOT_ON_THE_FLOOR.has(u.role) || (u.aud && u.aud !== 'learning')) return res.status(403).json({ error: 'Not for this sign-in.' });
  const iat = Date.now(), until = Math.min(u.exp ? u.exp * 1000 : iat + SIGN_IN_MS, iat + SIGN_IN_MS);
  res.set('Cache-Control', 'no-store');
  return res.json({ id: Number(u.id), iat, until, key: sealingKey(Number(u.id), deviceOf(req), iat, until) });
}

/** X-Wren-Made: v1.<who>.<iat>.<until>.<made at>.<entry's number>.<seal or ->. Who 0 = the older page did not say. */
function claimOf(req) {
  const m = /^v1\.(\d{1,9})\.(\d{1,15})\.(\d{1,15})\.(\d{1,15})\.([A-Za-z0-9:_-]{8,80})\.([0-9a-f]{64}|-)$/.exec(String(req.headers['x-wren-made'] || ''));
  return m ? { id: Number(m[1]), iat: Number(m[2]), until: Number(m[3]), at: Number(m[4]), key: m[5], seal: m[6] } : null;
}
function sealedText(req, c) {
  let body = '';
  if (req.method !== 'DELETE') { const b = Object.assign({}, req.body); for (const k of QUEUE_ADDS) delete b[k]; body = JSON.stringify(b); }
  return ['v1', req.method, String(req.originalUrl || '').split('?')[0], c.at, c.key, body].join('\n');
}
/** Does the seal fit this very request, from this tablet, at a moment inside that person's sign-in? */
function fits(req, c) {
  const now = Date.now();
  if (!c || !c.id || c.seal === '-' || c.iat > now + SLACK || c.until - c.iat > SIGN_IN_MS || c.at < c.iat - SLACK || c.at > Math.min(c.until, now) + SLACK || now - c.at > OLDEST) return false;
  const want = hmac(sealingKey(c.id, deviceOf(req), c.iat, c.until), sealedText(req, c));
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(c.seal));
}
/** For the kitchen's own gate: a register tap with a good seal goes even when it is the cook who signs in next. */
const provenRegisterTap = (req) => req.method === 'POST' && /^\/api\/attendance\/(sign-in|sign-out|mark-absent)$/.test(String(req.originalUrl || '').split('?')[0]) && fits(req, claimOf(req));

const _ready = new WeakMap();
async function ready(db) {
  const c = _ready.get(db);
  if (c && (c.ok || Date.now() - c.at < 60000)) return c.ok;
  let ok = false; try { ok = (await db.query(`SELECT to_regclass('off_wifi_entries') IS NOT NULL AS ok`)).rows[0].ok; } catch { ok = false; }
  _ready.set(db, { ok, at: Date.now() });
  return ok;
}

async function person(db, id) {
  const { rows: [s] } = await db.query(`SELECT id, first_name, last_name, role, room_id, is_active, to_jsonb(s)->>'scope' AS scope, to_jsonb(s)->>'scope_value' AS scope_value FROM staff s WHERE id = $1`, [id]);
  if (!s) return null;
  const u = { id: s.id, name: `${s.first_name} ${s.last_name}`, role: s.role, room_id: s.room_id, scope: s.scope || 'all', scope_value: s.scope_value || null };
  if (u.role === 'headteacher') { u.role_original = 'headteacher'; u.role = 'manager'; }      // the same rule as src/middleware/auth.js
  return { user: u, here: s.is_active !== false };
}

/**
 * Before a route that takes something kept on a tablet. kind: 'register' | 'diary'. may(user, req): may that person do this?
 * Afterwards req.user is who it is recorded under, req.offWifi says who made it and who sent it, req.madeAt when (proven times only).
 */
function carried(kind, may) {
  return async function offWifi(req, res, next) {
    const c = claimOf(req);
    if (!c) return next();
    try {
      const db = getPool(), sender = req.user, path = String(req.originalUrl || '').split('?')[0];
      if (!sender || !(Number(sender.id) > 0) || !(await ready(db))) return next();
      const proven = fits(req, c);
      let maker = null, why = null;
      if (!c.id) why = 'not_said';
      else if (c.id === Number(sender.id)) maker = sender;
      else {
        const p = await person(db, c.id);
        if (!proven || !p) why = 'unproven';
        else if (!p.here) why = 'left';
        else if (NOT_ON_THE_FLOOR.has(p.user.role) || (may && !(await may(p.user, req)))) why = 'no_right';
        else maker = Object.assign({ aud: sender.aud }, p.user);
      }
      const madeBy = c.id && (proven || maker || await person(db, c.id)) ? c.id : null;          // a number that is nobody's is not written down
      const ago = Number(req.body && (req.body.tapped_ago_ms ?? req.body.entered_ago_ms));
      const madeAt = proven ? new Date(c.at) : Number.isFinite(ago) && ago >= 0 && ago < 400 * 86400000 ? new Date(Date.now() - ago) : null;

      // Once each. A copy already stored is answered with a yes, so the tablet lets go of it; one being stored this second is asked to wait.
      const { rows: [mine] } = await db.query(`
        INSERT INTO off_wifi_entries AS o (client_key, kind, method, path, made_by, made_at, sent_by, recorded_by, why)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (client_key) DO UPDATE SET sent_by = EXCLUDED.sent_by, sent_at = now(), recorded_by = EXCLUDED.recorded_by, why = EXCLUDED.why, state = 'sending', said = NULL, tries = o.tries + 1
          WHERE o.state = 'refused' OR (o.state = 'sending' AND o.sent_at < now() - interval '2 minutes')
        RETURNING id`, [c.key, kind, req.method, path, madeBy, madeAt, sender.id, (maker || sender).id, why]);
      if (!mine) {
        const { rows: [o] } = await db.query('SELECT state, entry_ids FROM off_wifi_entries WHERE client_key = $1', [c.key]);
        if (o && o.state === 'done') return res.json({ ok: true, repeated: true, ids: o.entry_ids });
        return res.status(503).json({ error: 'This one is being saved already.', code: 'being_sent' });
      }

      req.offWifi = { made_by: madeBy, made_at: madeAt, sent_by: Number(sender.id), recorded_by: (maker || sender).id, why };
      if (maker && maker !== sender) { req.sentBy = sender; req.user = maker; }
      if (proven) {
        req.madeAt = new Date(c.at);                                                              // the sealed time, not the sender's word for it
        if (req.method !== 'DELETE') req.body[kind === 'register' ? 'tapped_ago_ms' : 'entered_ago_ms'] = Math.max(0, Date.now() - c.at);
      }
      const send = res.json.bind(res);
      res.json = (body) => {
        res.json = send;
        const good = res.statusCode < 400, b = body || {}, own = /\/entries\/(\d+)$/.exec(path);
        const had = new Set(Array.isArray(b.repeated) ? b.repeated.map(Number) : []);                // stored already by the maker's own page as it closed: nobody else sent those
        const ids = (Array.isArray(b.ids) ? b.ids : [b.id, b.added_id, own && own[1]]).map(Number).filter((n) => Number.isInteger(n) && n > 0 && !had.has(n));
        db.query(`UPDATE off_wifi_entries SET state = $2, entry_ids = $3, said = $4 WHERE id = $1`, [mine.id, good ? 'done' : 'refused', good ? [...new Set(ids)] : [], good ? null : String(b.error || res.statusCode).slice(0, 200)])
          .catch((e) => console.error('[off-wifi]', e.message)).then(() => send(body));
        return res;
      };
      // A change to something already written, by somebody who may not make it, does not go through on the next person's powers: it stays on
      // the tablet with this reason. (A new entry is different: it is kept, under the sender, and says who made it.)
      if (why === 'no_right' && req.method !== 'POST') return res.status(403).json({ error: 'The person who made this change off Wi-Fi may not change this entry.' });
      return next();
    } catch (e) {
      console.error('[off-wifi]', e.message);           // never the reason an entry is lost: carry on as before, under the person signed in
      return req.sentBy ? res.status(500).json({ error: 'Not saved. The tablet tries again.' }) : next();
    }
  };
}

/** SQL for a list of diary entries: who sent it, when that was not the person who made it. '' until the migration has run. */
async function diaryJoin(db) {
  if (!(await ready(db))) return { cols: '', join: '' };
  return { cols: `, ow.why AS off_wifi_why, ow.made_by_name AS off_wifi_made_by, ow.sent_by_name AS off_wifi_sent_by`, join: `
      LEFT JOIN LATERAL (
        SELECT o.why, m.first_name || ' ' || m.last_name AS made_by_name, b.first_name || ' ' || b.last_name AS sent_by_name
          FROM off_wifi_entries o LEFT JOIN staff m ON m.id = o.made_by LEFT JOIN staff b ON b.id = o.sent_by
         WHERE o.entry_ids @> ARRAY[de.id] AND o.kind = 'diary' AND o.method = 'POST' AND o.state = 'done' AND o.made_by <> o.sent_by AND o.recorded_by = de.staff_id
         ORDER BY o.id DESC LIMIT 1) ow ON true` };
}
/** The plain line under an entry. The name beside it is already the person it is recorded under. */
function note(row) {
  if (!row || !row.off_wifi_sent_by) return null;
  if (!row.off_wifi_why) return `Made off Wi-Fi. ${row.off_wifi_sent_by} was signed in when it was sent.`;
  const made = row.off_wifi_made_by;
  if (row.off_wifi_why === 'left') return `Made off Wi-Fi by ${made}, who has since left. Sent by ${row.off_wifi_sent_by}.`;
  if (row.off_wifi_why === 'no_right') return `Made off Wi-Fi by ${made}, who may no longer write in the diary. Sent by ${row.off_wifi_sent_by}.`;
  return `The tablet says ${made} made this off Wi-Fi. Wren could not check that. Sent by ${row.off_wifi_sent_by}.`;
}

module.exports = { issue, carried, provenRegisterTap, diaryJoin, note, ready, _sealingKey: sealingKey };
