'use strict';
const express = require('express');
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const R = require('../lib/notification-rules');
const W = require('../lib/notification-words');

const router = express.Router();

function isInternal(req) {
  const t = req.headers['x-wren-internal'] || '';
  return !!t && !!process.env.WREN_INTERNAL_TOKEN && t === process.env.WREN_INTERNAL_TOKEN;
}
router.use((req, res, next) => {
  if (isInternal(req)) {
    const sid = Number((req.body && req.body.staff_id) || req.query.staff_id || 1);
    if (!Number.isInteger(sid) || sid < 1) return res.status(400).json({ error: 'bad_staff_id' });
    req.user = { id: sid, role: 'internal' };
    req.viaHermes = true;
    return next();
  }
  return authenticate(req, res, next);
});
router.use((req, res, next) => {
  if (!req.user || req.user.role === 'parent' || req._portal === 'parents') return res.status(403).json({ error: 'staff_only' });
  next();
});
router.use(async (req, res, next) => {
  if (!(await R.ready(getPool()))) return res.status(503).json({ error: 'not_installed', message: 'Run migrations/2026-12-15-b750-notification-rules.sql first.' });
  next();
});

async function staffExists(db, id) {
  const { rows } = await db.query(`SELECT 1 FROM staff WHERE id = $1 AND is_active`, [id]);
  return rows.length > 0;
}

async function described(db, rules) {
  const areas = await R.areas(db);
  const out = [];
  for (const r of rules) {
    const t = r.scope === 'type' ? await R.typeOf(db, r.target) : null;
    const a = r.scope === 'area' ? areas.find(x => x.key === r.target) : null;
    out.push(Object.assign({}, r, { id: Number(r.id), words: R.describe(r, { typeLabel: t && t.label, areaLabel: a && a.label }),
      added_by_hermes: r.source === 'hermes' }));
  }
  return out;
}

// GET /catalogue — groups, every kind (with its lock), areas, presets, deliveries.
router.get('/catalogue', async (req, res) => {
  try {
    const db = getPool();
    const types = await R.catalogue(db);
    res.json({
      groups: R.GROUPS, types, areas: await R.areas(db),
      deliveries: R.DELIVERIES.map(k => ({ key: k, label: R.DELIVERY_LABEL[k] })),
      presets: Object.entries(R.PRESETS).map(([key, p]) => ({ key, label: p.label, blurb: p.blurb })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /mine — my live rules in plain words, my push devices, and the latest batches (for Undo).
router.get('/mine', async (req, res) => {
  try {
    const db = getPool();
    const rules = await R.liveRules(db, req.user.id);
    const { rows: subs } = await db.query(`SELECT portal, count(*)::int AS n FROM push_subscriptions WHERE staff_id = $1 GROUP BY portal`, [req.user.id]);
    const { rows: batches } = await db.query(
      `SELECT batch, source, min(created_at) AS at, count(*)::int AS n FROM notification_rules WHERE staff_id = $1 AND created_at > now() - interval '30 days'
        GROUP BY batch, source ORDER BY min(created_at) DESC LIMIT 5`, [req.user.id]);
    res.json({ staff_id: req.user.id, rules: await described(db, rules), has_rules: rules.length > 0, push_devices: subs, recent_batches: batches,
      note: rules.length ? 'Most specific rule wins: one kind, then an area, then a group, then everything.' : 'No rules yet: your notifications behave as they always have.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /rules { rules: [...] } — save (replaces a rule with the same scope and target). Manual edits.
router.post('/rules', async (req, res) => {
  try {
    const db = getPool();
    const list = Array.isArray(req.body && req.body.rules) ? req.body.rules.slice(0, 60) : [];
    if (!list.length) return res.status(400).json({ error: 'no_rules' });
    const source = req.viaHermes ? 'hermes' : (['manual', 'words'].includes(req.body.source) ? req.body.source : 'manual');
    const out = await R.saveRules(db, req.user.id, list, { source, createdBy: req.viaHermes ? null : req.user.id });
    res.status(out.saved.length ? 200 : 422).json(Object.assign(out, { saved: await described(db, out.saved) }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /rules/:id/remove — take one rule away (Undo brings it back).
router.post('/rules/:id/remove', async (req, res) => {
  try {
    const out = await R.removeRule(getPool(), req.user.id, Number(req.params.id));
    if (!out.batch) return res.status(404).json({ error: 'not_found' });
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /preset { name } — one tap: replaces all my rules with the preset's.
router.post('/preset', async (req, res) => {
  try {
    const db = getPool();
    const out = await R.applyPreset(db, req.user.id, String(req.body && req.body.name || ''), { createdBy: req.viaHermes ? null : req.user.id, source: req.viaHermes ? 'hermes' : 'preset' });
    if (out.error) return res.status(400).json(out);
    res.json(Object.assign(out, { saved: await described(db, out.saved) }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /undo { batch }
router.post('/undo', async (req, res) => {
  try {
    const batch = String(req.body && req.body.batch || '');
    if (!/^b[0-9a-z]{6,30}$/.test(batch)) return res.status(400).json({ error: 'bad_batch' });
    res.json(await R.undo(getPool(), req.user.id, batch));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /from-words { text, save? } — drafts in plain words. From the page nothing is saved (Save sends
// the drafts to /rules). From Hermes the drafts are saved at once for that person, labelled "added by Hermes".
router.post('/from-words', async (req, res) => {
  try {
    const db = getPool();
    if (!(await staffExists(db, req.user.id))) return res.status(404).json({ error: 'no_such_staff' });
    const text = String(req.body && req.body.text || '').slice(0, 1200);
    const useModel = !(req.body && req.body.simple === true);
    const out = await W.fromWords(db, text, { useModel });
    if (req.viaHermes && out.drafts.length) {
      const saved = await R.saveRules(db, req.user.id, out.drafts.map(d => Object.assign({}, d.rule, { note: (d.rule.note || '') + ' (added by Hermes)' })), { source: 'hermes' });
      return res.json(Object.assign(out, { saved: await described(db, saved.saved), batch: saved.batch, live: true,
        undo: { method: 'POST', path: '/api/notification-rules/undo', body: { batch: saved.batch, staff_id: req.user.id } },
        message: `Saved ${saved.saved.length} rule(s) for staff ${req.user.id}. They are live now and show on My notifications as “added by Hermes”, with Undo.` }));
    }
    res.json(Object.assign(out, { live: false }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /dry-run { category, area?, related_table?, related_id?, at?, rules? } — what would happen. Never delivers.
router.post('/dry-run', async (req, res) => {
  try {
    const db = getPool();
    const b = req.body || {};
    const type = await R.typeOf(db, String(b.category || ''));
    const area = b.area || await R.areaOf(db, type, b.related_table || null, b.related_id || null);
    const rules = Array.isArray(b.rules) ? b.rules : await R.liveRules(db, req.user.id);
    const at = b.at ? new Date(b.at) : new Date();
    const d = R.resolve(rules, type, area, at, { floor: await require('../lib/notify-profiles').floorFor(db, req.user.id, type.key) });
    res.json({ dry_run: true, delivered: false, category: type.key, group: type.grp, area,
      decision: d ? d.delivery : 'as_before', label: d ? R.DELIVERY_LABEL[d.delivery] : 'As before (no rule of yours)',
      wanted: d ? d.wanted : null, locked: d ? d.locked : false, why: d ? d.why : 'You have no rule that covers this, so your older settings decide.',
      rule: d ? d.rule : null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /preview?days=7 — per group: how many would have buzzed before vs under my rules. Counts only.
router.get('/preview', async (req, res) => {
  try {
    const days = Math.max(1, Math.min(31, Number(req.query.days) || 7));
    res.json(await R.preview(getPool(), req.user.id, { days }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
