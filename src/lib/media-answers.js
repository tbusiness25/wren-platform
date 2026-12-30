'use strict';
/**
 * media-answers.js — 30 Dec 2026. The photo part of the nursery's own server (the nursery server: the answer signer, the
 * address stripper and the two photo folders), for the servers that never had it: a school's (editions/ht, editions/secondary,
 * editions/primary), which is also what the box and the Windows installer run. Without it every photo on an observation, incident or
 * message came up blank there: an <img> cannot send a sign-in, so its address has to carry a ticket.
 *
 *   app.use(media.signAnswers);      before the routes, after the address of the request is known (req._portal)
 *   app.use(media.bareAddresses);    after express.json()
 *   media.photoFolders(app);         children's and staff's own photos
 */
const express = require('express');
const mediaUrl = require('./media-url');

const portalOf = (req) => req._portal || 'learning';   // the photo routes use the same word on a server with one address

// Put a ticket on every photo address in an answer to somebody signed in. The photo routes still check whose child it is on every request.
function signAnswers(req, res, next) {
  const send = res.json.bind(res);
  res.json = (body) => {
    if (req.user && req.user.id != null && req.user.role !== 'accountant') {
      try {
        const portal = portalOf(req), uid = req.user.role === 'parent' ? 0 : req.user.id, seen = new WeakSet();
        let signed = false;
        const visit = (v, depth) => {
          if (depth > 8 || v == null) return v;
          if (typeof v === 'string') {
            if (v[0] !== '/') return v;
            const bare = v.split('?')[0];
            if (mediaUrl.HMAC_PATH_RE.test(bare) && uid !== 0) { signed = true; return mediaUrl.sign(bare, { uid, portal }); }
            if (mediaUrl.SESSION_TOKEN_PATH_RE.test(bare)) { signed = true; return mediaUrl.ticketLink(bare, mediaUrl.mintFileTicket({ ...req.user, aud: portal }, bare)); }
            return v;
          }
          if (typeof v !== 'object' || v instanceof Date || Buffer.isBuffer(v) || seen.has(v)) return v;
          seen.add(v);
          for (const k of Object.keys(v)) v[k] = visit(v[k], depth + 1);
          return v;
        };
        body = visit(body, 0);
        if (signed && !res.headersSent && !res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'private, no-store');   // the links run out, so the answer must not be kept
      } catch (e) { console.error('[media-answers]', e.message); }   // a photo without a ticket is better than no answer
    }
    return send(body);
  };
  next();
}

// A page that saves an address back must not store its ticket: keep the plain address only.
function bareAddresses(req, _res, next) {
  if (!req.body || typeof req.body !== 'object' || !['POST', 'PUT', 'PATCH'].includes(req.method)) return next();
  const strip = (v, depth) => {
    if (depth > 8 || v == null) return v;
    if (typeof v === 'string') { const bare = v.split('?')[0]; return bare.length !== v.length && mediaUrl.MEDIA_PATH_RE.test(bare) ? bare : v; }
    if (typeof v !== 'object' || Buffer.isBuffer(v)) return v;
    for (const k of Object.keys(v)) v[k] = strip(v[k], depth + 1);
    return v;
  };
  req.body = strip(req.body, 0);
  next();
}

// Children's and staff's own photos. The file names are ids, so a plain open folder could be walked through: only a signed address opens one.
function photoFolders(app) {
  for (const kind of ['child-photos', 'staff-photos']) {
    const files = express.static('/app/uploads/' + kind, { fallthrough: false });
    app.use('/uploads/' + kind, (req, res) => {
      const had = req._portal; req._portal = portalOf(req);
      const check = req._portal === 'parents' ? { ok: false } : mediaUrl.verify(req);
      req._portal = had;
      if (!check.ok) return res.status(check.reason === 'missing_params' ? 401 : 403).json({ error: 'This photo link has run out. Open the page again.' });
      files(req, res, () => res.status(404).end());
    });
  }
}

module.exports = { signAnswers, bareAddresses, photoFolders };
