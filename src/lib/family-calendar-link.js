'use strict';
const crypto = require('crypto');
const { stillOursSql } = require('./calendar-layers');

const ROUTE = /^\/api\/calendar\/family\/[0-9a-f]{64}\.ics$/;
const SCOPE = 'family', KIND = 'parent_access';
const newToken = () => crypto.randomBytes(32).toString('hex');

let seen = { at: 0, on: false };
async function linksOn(db) {
  if (Date.now() - seen.at < 30 * 1000) return seen.on;
  let on = false;
  try { const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'family_calendar_links'`); on = !!rows.length && String(rows[0].value).replace(/"/g, '') === 'on'; }
  catch (e) { console.error('[family-calendar-link]', e.message); }   // no answer = off
  seen = { at: Date.now(), on };
  return on;
}

/** Is this request the one address a phone may open without signing in? */
const isLinkRequest = (req) => (req.method === 'GET' || req.method === 'HEAD') && ROUTE.test(req.path);

async function accessRow(db, email) {
  const { rows } = await db.query('SELECT id FROM parent_portal_access WHERE lower(email) = $1 AND is_active = true ORDER BY id LIMIT 1', [String(email).toLowerCase()]);
  return rows.length ? rows[0].id : null;
}

/** The parent's link, made the first time it is asked for. null when they have no access row to hang it on. */
async function linkFor(db, email) {
  const id = await accessRow(db, email); if (!id) return null;
  const { rows } = await db.query('SELECT token FROM calendar_feed_tokens WHERE entity_type = $1 AND entity_id = $2 AND scope = $3 ORDER BY id LIMIT 1', [KIND, id, SCOPE]);
  if (rows.length) return `/api/calendar/family/${rows[0].token}.ics`;
  const t = newToken();
  await db.query('INSERT INTO calendar_feed_tokens (token, scope, entity_type, entity_id) VALUES ($1, $2, $3, $4)', [t, SCOPE, KIND, id]);
  return `/api/calendar/family/${t}.ics`;
}

/** A new link; the old one opens nothing from now on. */
async function replaceLink(db, email) {
  const id = await accessRow(db, email); if (!id) return null;
  const t = newToken();
  // Every link this parent has goes and one takes its place, in one statement: two made at the same moment would both go.
  await db.query(`WITH gone AS (DELETE FROM calendar_feed_tokens WHERE entity_type = $2 AND entity_id = $3 AND scope = $4)
    INSERT INTO calendar_feed_tokens (token, scope, entity_type, entity_id, regenerated_at) VALUES ($1, $4, $2, $3, now())`, [t, KIND, id, SCOPE]);
  return `/api/calendar/family/${t}.ics`;
}

/** Whose link this is and the children it opens today: null when it is made up, replaced, its parent's access is off, or every child has left. */
async function opens(db, token) {
  if (!/^[0-9a-f]{64}$/.test(String(token || ''))) return null;
  const { rows } = await db.query(
    `SELECT lower(pa.email) AS email FROM calendar_feed_tokens t JOIN parent_portal_access pa ON pa.id = t.entity_id AND pa.is_active = true
      WHERE t.token = $1 AND t.scope = $2 AND t.entity_type = $3`, [token, SCOPE, KIND]);
  if (!rows.length) return null;
  // Only children this parent's access is switched on for today, read afresh each time. Not by the address on a child's
  // record as well (signing in accepts that): taking one parent off one child must take that child off their link.
  const { rows: here } = await db.query(
    `SELECT DISTINCT c.id FROM parent_portal_access pa JOIN children c ON c.id = pa.child_id
      WHERE lower(pa.email) = $1 AND pa.is_active = true AND c.is_active = true AND ${stillOursSql('c')} ORDER BY c.id`, [rows[0].email]);
  return here.length ? { email: rows[0].email, ids: here.map((r) => r.id) } : null;
}

module.exports = { linksOn, isLinkRequest, linkFor, replaceLink, opens, _reset: () => { seen = { at: 0, on: false }; } };
