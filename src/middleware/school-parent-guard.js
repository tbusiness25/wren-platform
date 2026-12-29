'use strict';
/**
 * 27 Dec 2026 for the school server; 29 Dec 2026 for the nursery, primary and secondary editions too: what a signed-in parent may ask for
 * on any address except the parents' own.
 *
 * The parents' address has a list of what is refused there. The other addresses had nothing, and those editions' parent pages
 * (/parent/…, /parent.html) are on the ordinary one, so a parent signed in there could read every child, every member of staff and every
 * observation by asking for it. Here it is the other way round: everything under /api is refused unless it is on the list below, and
 * the list is what those pages ask for.
 *
 * own(req)  gives the child the request is about; it must be one of this parent's children.
 * trim      changes the answer on its way out, where the shared route says more than a parent may see.
 * An observation's address holds the observation's own number, so the child it belongs to is looked up.
 */
const jwt = require('jsonwebtoken');
const { getPool } = require('../db/pool');

const fromPath = (req, m) => m[1];
const fromQuery = (req) => req.query.child_id;
const fromBody = (req) => (req.body || {}).child_id;
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));
const eachRow = (fn) => (body, own) => (Array.isArray(body) ? fn(body, own) : body);

const MAY = [
  // signing in, and out again (the page may still be sending an old token)
  ['POST', /^\/auth\/(?:login|parent-login|parent-otp|parent-otp-verify|parent-code|parent-code\/verify|refresh|logout)$/],
  ['GET', /^\/(?:edition|public\/branding)$/],
  // the parent's own routes: each finds the parent's children from the sign-in
  ['GET', /^\/parents\/(?:children|weekly-menu)$/],
  ['GET', /^\/parents\/messages\/(\d+)$/, fromPath],
  ['POST', /^\/parents\/messages\/(\d+)$/, fromPath],
  ['GET', /^\/parents\/child\/(\d+)\/(?:diary|observations|invoices)$/, fromPath],
  ['GET', /^\/payments\/(?:invoices|mandates|history)$/],
  ['POST', /^\/payments\/(?:stripe\/session|gocardless\/start)$/],
  ['GET', /^\/fee-items-parent\/(?:schedule|my-optouts)$/],
  ['POST', /^\/fee-items-parent\/(?:calculate|optout-request)$/],
  // the secondary edition's parent pages: every one finds the child from the sign-in
  ['POST', /^\/secondary-parent\/(?:parent-login|parent-otp|parent-otp-verify)$/],
  ['GET', /^\/secondary-parent\/parent\/(?:child|timetable|attendance|behaviour|homework|assessments|parents-evening|messages|invoices)$/],
  ['POST', /^\/secondary-parent\/parent\/(?:messages|parents-evening\/\d+)$/],
  ['DELETE', /^\/secondary-parent\/parent\/parents-evening\/\d+$/],
  // the children's area has its own sign-in (a parent link, then the child's PIN)
  ['GET', /^\/childrens-area\/(?:children|session|points|homework|reading-log|portfolio)$/],
  ['POST', /^\/childrens-area\/(?:parent-login|pin-setup|pin-verify|reading-log|homework\/\d+\/submit)$/],
  // shared routes, for their own child only
  ['GET', /^\/children\/(\d+)$/, fromPath, (c) => (c && typeof c === 'object' && !Array.isArray(c) ? pick(c, ['id', 'first_name', 'last_name', 'preferred_name', 'error']) : {})],
  ['GET', /^\/points\/child\/(\d+)$/, fromPath],
  ['GET', /^\/behaviour-primary$/, fromQuery, eachRow((rows) => rows.map((r) => pick(r, ['id', 'child_id', 'date', 'event_date', 'type', 'behaviour_type', 'category', 'notes', 'points', 'created_at'])))],
  ['GET', /^\/homework$/, fromQuery, eachRow((rows, own) => rows.map((h) => ({ ...h, submissions: (h.submissions || []).filter((s) => own.has(Number(s.pupil_id))) })))],
  ['GET', /^\/messages$/, fromQuery],
  ['POST', /^\/messages$/, fromBody],
  ['GET', /^\/observations$/, fromQuery, eachRow((rows) => rows.filter((o) => o.shared_with_parents === true))],
  ['GET', /^\/observations\/(\d+)$/, async (req, m) => {
    const { rows: [o] } = await getPool().query('SELECT child_id FROM observations WHERE id = $1 AND deleted_at IS NULL AND shared_with_parents', [m[1]]);
    return o && o.child_id;
  }],
];

// Every place a route may take a sign-in from. A cookie is not one: the shared routes do not read it, and a tablet that a parent once
// used must still let staff sign in.
function parentOf(req) {
  const h = String(req.headers.authorization || '');
  for (const t of [h.startsWith('Bearer ') ? h.slice(7) : null, req.headers['x-wren-token'], req.query.token, req.query.t]) {
    if (!t || typeof t !== 'string') continue;
    try { const d = jwt.verify(t, process.env.JWT_SECRET); if (d && (d.role === 'parent' || d.type === 'parent' || d.type === 'secondary_parent')) return d; } catch { /* not a sign-in of ours */ }
  }
  return null;
}

async function childrenOf(parent) {
  const own = new Set([].concat(parent.child_ids || [], parent.child_id || []).map(Number).filter((n) => n > 0));
  const email = String(parent.email || parent.name || '').trim().toLowerCase();
  if (email.includes('@')) {   // a parent of two children may have signed in with one of them named
    const { rows } = await getPool().query('SELECT child_id FROM parent_portal_access WHERE lower(email) = $1 AND is_active = true', [email]);
    rows.forEach((r) => own.add(Number(r.child_id)));
  }
  return own;
}

module.exports = async function schoolParentGuard(req, res, next) {
  const parent = parentOf(req);
  if (!parent) return next();
  if (req._portal === 'parents') {   // has its own list, above this one; but homework came with every pupil's hand-ins and grades there too
    if (req.method === 'GET' && /^\/homework(\/\d+)?\/?$/i.test(req.path)) {
      try { const own = await childrenOf(parent), json = res.json.bind(res), mine = (h) => (h && Array.isArray(h.submissions) ? { ...h, submissions: h.submissions.filter((x) => own.has(Number(x.pupil_id))) } : h); res.json = (b) => json(Array.isArray(b) ? b.map(mine) : mine(b)); } catch (e) { return next(e); }
    }
    return next();
  }
  const no = () => res.status(403).json({ error: 'not_for_parents', message: 'A parent sign-in can only be used for your own children.' });
  const p = req.path.length > 1 ? req.path.replace(/\/$/, '') : req.path, method = req.method === 'HEAD' ? 'GET' : req.method;
  for (const [verb, re, about, trim] of MAY) {
    const m = verb === method && p.match(re);
    if (!m) continue;
    if (!about) return next();
    try {
      const own = await childrenOf(parent), child = await about(req, m);
      if (!['string', 'number'].includes(typeof child) || !own.has(Number(child))) return no();
      if (trim) { const json = res.json.bind(res); res.json = (body) => json(trim(body, own)); }
      return next();
    } catch (e) { console.error('[school-parent-guard]', e.message); return no(); }
  }
  return no();
};
module.exports.MAY = MAY;
module.exports.childrenOf = childrenOf;
