'use strict';
// photo-refresh-20261126 — POST /api/media/refresh { urls: [...] } → { urls: { <old>: <new or null> } }.
// Re-signs media links that this server signed for the same person on the same portal and that expired in the
// last 12 hours (src/lib/media-url.js refresh()). Used by wren-core.js when a photo fails to load because a page
// was open longer than the 10-minute link life. Never grants access a person did not already have.
const express = require('express');
const authenticate = require('../middleware/auth');
const mediaUrl = require('../lib/media-url');
const router = express.Router();
router.use(authenticate);
router.post('/refresh', express.json({ limit: '32kb' }), (req, res) => {
  const list = Array.isArray(req.body && req.body.urls) ? req.body.urls.slice(0, 40) : [];
  const uid = req.user && req.user.id != null ? req.user.id : null;
  const portal = req._portal || 'learning';   // a server with one address signs as this (src/lib/media-answers.js)
  if (uid == null || !portal) return res.status(401).json({ error: 'Unauthorised' });
  const out = {};
  for (const u of list) out[u] = typeof u === 'string' ? mediaUrl.refresh(u, { uid, portal }) : null;
  res.json({ urls: out });
});
module.exports = router;
