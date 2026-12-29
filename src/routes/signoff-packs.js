'use strict';
// b666 (27 Nov 2026) — "Ready for you to sign off": the packs Wren prepares (invoices, the
// parents' newsletter, payroll, the funding headcount), the tick, and the switches.
// Mounted at /api/signoff-packs. Managers only, and only the people in settings.signoff_owner_ids
// (seeded [1]): the tick is a money / sending decision.
//
// Nothing here sends anything. The tick records who, when, a fingerprint of the content and a
// send time; src/lib/signoff (called by the automation runner) does the sending, on the date,
// and only when settings.signoff_autosend_enabled is on.
const fs = require('fs');
const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { recordAudit } = require('../utils/audit');
const S = require('../lib/signoff');

router.use(authenticate);
router.use(async (req, res, next) => {
  try {
    if (!hasRole(req.user, ['manager', 'admin'])) return res.status(403).json({ error: 'Managers only.' });
    const owners = await S.ownerIds(getPool());
    if (!owners.includes(Number(req.user.id))) return res.status(403).json({ error: 'Only the owner can sign these off.' });
    next();
  } catch (e) { res.status(500).json({ error: 'Internal error' }); }
});
router.param('id', (req, res, next, v) => (/^\d+$/.test(v) ? next() : res.status(404).json({ error: 'Not found' })));
const audit = (req, action, id, meta) => recordAudit({ req, action, entity_type: 'signoff_pack', entity_id: id, meta }).catch(() => {});
const fail = (res, e) => res.status(e.status || 500).json({ error: e.status ? e.message : 'Internal error', code: e.code });

const STATE = { preparing: 'Being prepared', ready: 'Waiting for your tick', approved: 'Ticked', sending: 'Sending now', done: 'Sent', held: 'Held: changed after the tick', failed: 'Could not be prepared or sent' };
function pub(p, full) {
  const out = {
    id: p.id, kind: p.kind, period: p.period, title: p.title, status: p.status, state: STATE[p.status] || p.status,
    summary: p.summary_json || {}, draft_on: S.ymdOfDate(p.draft_on), send_on: S.ymdOfDate(p.send_on), send_at: p.send_at,
    approved_by: p.approved_by, approved_at: p.approved_at, sent_at: p.sent_at, held_reason: p.held_reason,
    error: p.error, options: p.options || {}, updated_at: p.updated_at,
    flagged: S.flaggedCount(p.checks_json), blocked: (p.checks_json || []).some(c => c.blocking && c.result === 'fail'),
  };
  if (p.kind === 'invoices' && out.summary.invoice_ids) out.summary = { ...out.summary, invoice_ids: undefined };
  if (full) {
    out.checks = p.checks_json || [];
    out.files = (p.files || []).map(f => (f.kind === 'fill_data' ? { ...f, children: undefined, count: (f.children || []).length } : f));
    out.sent_result = p.sent_result; out.messages = p.messages || [];
    try { out.headline = S.KINDS[p.kind]().headline(p); } catch (_) {}
    if (p.held_reason) { try { out.held_text = S.KINDS[p.kind]().diffText(p.held_reason); } catch (_) {} }
  }
  return out;
}

// GET / — every pack, newest first, with the switches and the dates
router.get('/', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT * FROM signoff_packs ORDER BY (status IN ('ready','held','failed')) DESC, COALESCE(send_on, created_at::date) DESC, id DESC LIMIT 60`);
    res.json({ packs: rows.map(p => pub(p, false)), switches: await S.getSwitches(db), dates: await S.getDates(db),
      today: S.londonYmd(), dev: S.isDev() });
  } catch (e) {
    if (e.code === '42P01') return res.json({ packs: [], available: false });
    fail(res, e);
  }
});

router.get('/:id', async (req, res) => {
  try {
    const p = await S.loadPack(getPool(), req.params.id);
    if (!p) return res.status(404).json({ error: 'Pack not found' });
    res.json(pub(p, true));
  } catch (e) { fail(res, e); }
});

// POST /prepare { kind, period } — prepare one now (the same job the scheduler runs on the draft date)
router.post('/prepare', async (req, res) => {
  try {
    const { kind, period } = req.body || {};
    if (!S.KINDS[kind]) return res.status(400).json({ error: 'Unknown kind' });
    if (!/^(\d{4}-\d{2}|term-\d+)$/.test(String(period || ''))) return res.status(400).json({ error: 'period must be YYYY-MM or term-<id>' });
    const r = await S.preparePack(getPool(), kind, period, { quiet: true });
    audit(req, 'prepare', r.pack.id, { kind, period, status: r.pack.status });
    if (r.error) return res.status(500).json({ error: 'Could not prepare this pack: ' + r.error, pack: pub(r.pack, true) });
    res.json(pub(r.pack, true));
  } catch (e) { fail(res, e); }
});

// POST /:id/refresh — run the checks again (a ticked pack that no longer matches goes to Held)
router.post('/:id/refresh', async (req, res) => {
  try {
    const db = getPool();
    const p = await S.loadPack(db, req.params.id);
    if (!p) return res.status(404).json({ error: 'Pack not found' });
    const r = await S.preparePack(db, p.kind, p.period, { quiet: true });
    audit(req, 'refresh', p.id, { status: r.pack.status });
    res.json(pub(r.pack, true));
  } catch (e) { fail(res, e); }
});

// POST /:id/approve — the tick
router.post('/:id/approve', async (req, res) => {
  try {
    const db = getPool();
    const options = {};
    if (req.body && typeof req.body.email_bureau === 'boolean') options.email_bureau = req.body.email_bureau;
    const p = await S.approvePack(db, req.params.id, req.user.id, { options });
    audit(req, 'approve', p.id, { kind: p.kind, period: p.period, fingerprint: p.approved_fingerprint, send_at: p.send_at });
    res.json({ ...pub(p, true), autosend: (await S.getSwitches(db)).autosend });
  } catch (e) { fail(res, e); }
});

// POST /:id/withdraw — take the tick back, before it has gone
router.post('/:id/withdraw', async (req, res) => {
  try {
    const p = await S.withdrawTick(getPool(), req.params.id);
    audit(req, 'withdraw', p.id, { kind: p.kind, period: p.period });
    res.json(pub(p, true));
  } catch (e) { fail(res, e); }
});

// PUT /switches { invoices?, newsletter?, payroll?, funding_headcount?, autosend? }
router.put('/switches', async (req, res) => {
  try {
    const db = getPool(), b = req.body || {}, changed = {};
    for (const [kind, key] of Object.entries({ ...S.KIND_SWITCH, autosend: 'signoff_autosend_enabled' })) {
      if (typeof b[kind] !== 'boolean') continue;
      await S.setSetting(db, key, b[kind] ? 'true' : 'false', req.user.id);
      changed[key] = b[kind];
    }
    audit(req, 'switches', null, changed);
    res.json({ switches: await S.getSwitches(db) });
  } catch (e) { fail(res, e); }
});

// PUT /dates — the draft and send days, and the time of day a ticked pack goes
router.put('/dates', async (req, res) => {
  try {
    const db = getPool(), b = req.body || {}, cur = await S.getDates(db);
    const dom = v => Math.min(28, Math.max(1, parseInt(v, 10)));
    for (const k of ['invoices', 'newsletter', 'payroll']) {
      if (!b[k]) continue;
      if (b[k].draft_dom != null && Number.isFinite(dom(b[k].draft_dom))) cur[k].draft_dom = dom(b[k].draft_dom);
      if (b[k].send_dom != null && Number.isFinite(dom(b[k].send_dom))) cur[k].send_dom = dom(b[k].send_dom);
    }
    if (b.funding_headcount && b.funding_headcount.draft_working_days_before != null) {
      cur.funding_headcount.draft_working_days_before = Math.min(30, Math.max(1, parseInt(b.funding_headcount.draft_working_days_before, 10) || 10));
    }
    if (/^\d{2}:\d{2}$/.test(String(b.send_time || ''))) cur.send_time = b.send_time;
    await S.setSetting(db, 'signoff_dates', JSON.stringify(cur), req.user.id);
    audit(req, 'dates', null, cur);
    res.json({ dates: await S.getDates(db) });
  } catch (e) { fail(res, e); }
});

// GET /:id/file — the payroll sheet (names and pay: owner only, every download audited)
router.get('/:id/file', async (req, res) => {
  try {
    const p = await S.loadPack(getPool(), req.params.id);
    if (!p || !['payroll', 'payroll_file'].includes(p.kind)) return res.status(404).json({ error: 'No file for this pack' });
    const mod = p.kind === 'payroll_file' ? require('../lib/signoff/kind-payroll-file') : require('../lib/signoff/kind-payroll');   // b675
    const full = mod.filePath(p);
    if (!full.startsWith(mod.DIR) || !fs.existsSync(full)) return res.status(410).json({ error: 'The sheet is missing. Press Check again to rebuild it.' });
    audit(req, 'download', p.id, { kind: p.kind, period: p.period, status: p.status });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${mod.fileName(p)}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    fs.createReadStream(full).pipe(res);
  } catch (e) { fail(res, e); }
});

// ── b675 (30 Nov 2026): the Payroll file for Paycheck ───────────────────────
// GET /payroll-file/status — this month's dates, the switches, whether the Paycheck sign-in is set (yes/no only,
// never the values), the last uploader runs and the pay changes the file will mention.
router.get('/payroll-file/status', async (req, res) => {
  try {
    const db = getPool(), PF = require('../lib/payroll-file');
    const period = /^\d{4}-\d{2}$/.test(String(req.query.period || '')) ? req.query.period : S.londonYmd().slice(0, 7);
    const per = await PF.resolvePeriod(db, period);
    const uploads = await db.query(
      `SELECT id, pack_id, period, mode, status, stopped_at, reason, started_at, finished_at FROM payroll_file_uploads ORDER BY id DESC LIMIT 10`)
      .then(r => r.rows).catch(() => []);
    const changes = await db.query(
      `SELECT id, staff_id, field, old_value, new_value, effective_date::text AS effective_date, recorded_at, source, voided_at
         FROM staff_pay_changes WHERE effective_date >= ($1::date - 62) OR recorded_at >= ($1::date - 62) ORDER BY id DESC LIMIT 100`, [per.from])
      .then(r => r.rows).catch(() => []);
    res.json({
      period: per, cutoff_day: await S.getSetting(db, 'payroll_cutoff_day', '23'),
      drafting_on: await S.isOn(db, 'signoff_payroll_file_enabled'), upload_on: await S.isOn(db, 'paycheck_upload_enabled'),
      paycheck_sign_in_set: !!(process.env.PAYCHECK_USER && process.env.PAYCHECK_PASS), paycheck_2fa_set: !!process.env.PAYCHECK_TOTP_SECRET,
      uploads, pay_changes: changes,
    });
  } catch (e) { fail(res, e); }
});
// PUT /payroll-file/settings { cutoff_day?: 1..28 | 'payday-N', upload_enabled?: boolean }
router.put('/payroll-file/settings', async (req, res) => {
  try {
    const db = getPool(), b = req.body || {}, changed = {};
    if (b.cutoff_day != null) {
      const v = String(b.cutoff_day).trim().toLowerCase();
      if (!/^payday-([1-9]|1\d|2[0-1])$/.test(v) && !(/^\d{1,2}$/.test(v) && Number(v) >= 1 && Number(v) <= 28)) return res.status(400).json({ error: "The cut-off is a day from 1 to 28, or 'payday-7' for a week before payday." });
      await S.setSetting(db, 'payroll_cutoff_day', v, req.user.id); changed.payroll_cutoff_day = v;
    }
    if (typeof b.upload_enabled === 'boolean') { await S.setSetting(db, 'paycheck_upload_enabled', b.upload_enabled ? 'true' : 'false', req.user.id); changed.paycheck_upload_enabled = b.upload_enabled; }
    audit(req, 'payroll_file_settings', null, changed);
    res.json({ ok: true, changed });
  } catch (e) { fail(res, e); }
});
// PUT /payroll-file/pay-changes/:cid { effective_date?: 'YYYY-MM-DD', void?: boolean } — correct the date a rise took effect
router.put('/payroll-file/pay-changes/:cid', async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.cid)) return res.status(404).json({ error: 'Not found' });
    const b = req.body || {}, db = getPool();
    if (b.effective_date != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(b.effective_date))) return res.status(400).json({ error: 'effective_date must be YYYY-MM-DD' });
    const { rows } = await db.query(
      `UPDATE staff_pay_changes SET effective_date = COALESCE($2::date, effective_date),
              voided_at = CASE WHEN $3::boolean IS TRUE THEN now() WHEN $3::boolean IS FALSE THEN NULL ELSE voided_at END
        WHERE id=$1 RETURNING id, staff_id, field, effective_date::text AS effective_date, voided_at`,
      [req.params.cid, b.effective_date || null, typeof b.void === 'boolean' ? b.void : null]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    audit(req, 'pay_change_edit', null, { change_id: rows[0].id, staff_id: rows[0].staff_id, effective_date: rows[0].effective_date, voided: !!rows[0].voided_at });
    res.json(rows[0]);
  } catch (e) { fail(res, e); }
});

module.exports = router;
