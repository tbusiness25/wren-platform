'use strict';
// b609 (2026-11-20) — SEN/EHCP/CAMHS/Local Offer guide, STAFF side.
//
// Same shape of file as sen-toolkit.js and for the same reason: this is
// generic practice content, nothing here is about a particular child, and any
// member of staff should be able to read it without a SENCO gate — it is
// exactly what you'd want open on a tablet the moment a parent asks "how do I
// get an EHCP". So: no requireCapabilityLevel, just authenticate.
//
// The family-facing read of the SAME content (src/content/sen-guide/
// sen-guide.json, via src/lib/sen-guide-content.js) is a separate route in
// src/routes/parents.js — 'sen-guide' is NOT on PARENT_ALLOW in
// server-unified.js, so a parent token 404s here regardless of the belt-and-
// braces role check below (same pattern sen-toolkit.js uses).

const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { getGuide } = require('../lib/sen-guide-content');

router.use(authenticate);

router.use((req, res, next) => {
  if (req.user && req.user.role === 'parent') {
    return res.status(403).json({ error: 'Forbidden' });
  }
  next();
});

router.get('/', async (req, res) => {
  try {
    const guide = await getGuide(getPool(), 'staff');
    res.json(guide);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
