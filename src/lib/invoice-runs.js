'use strict';

const PRICING = require('./invoice-pricing');

const TZ = 'Europe/London';
const SEND_WINDOW_MS = 12 * 3600 * 1000;      // a ready run older than this is not sent late by surprise
const STUCK_MS = 15 * 60 * 1000;              // a run left in 'sending' this long is picked up again
const OWNER_ROLES = ['manager', 'admin', 'owner'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON3 = MONTHS.map(m => m.slice(0, 3));

const isDev = () => /_dev$/i.test(String(process.env.PG_DB || process.env.PG_DATABASE || ''));
const FI = () => require('../routes/finance-invoices');   // lazy: that file requires this one
const gbp = p => (Number(p) < 0 ? '-' : '') + '£' + (Math.abs(Number(p) || 0) / 100).toFixed(2);
const pad = n => String(n).padStart(2, '0');
const bad = (status, message, code) => Object.assign(new Error(message), { status, code: code || 'bad_request' });

// ── dates, all in nursery (London) time ──────────────────────────────────────
function london(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now).map(x => [x.type, x.value]));
  const hh = p.hour === '24' ? '00' : p.hour;
  return { ymd: `${p.year}-${p.month}-${p.day}`, hm: `${hh}:${p.minute}`, year: Number(p.year), month: Number(p.month), day: Number(p.day) };
}
const ymdOf = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
const dowOf = ymd => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
const prevMonth = (y, m) => (m === 1 ? { year: y - 1, month: 12 } : { year: y, month: m - 1 });
const nextMonth = (y, m) => (m === 12 ? { year: y + 1, month: 1 } : { year: y, month: m + 1 });
const monthName = (y, m) => MONTHS[m - 1];
const periodLabel = (y, m) => `${MONTHS[m - 1]} ${y}`;
/** "Wed 23 Dec" */
function dayWords(ymd) { const [, m, d] = ymd.split('-').map(Number); return `${DAYS[dowOf(ymd)]} ${d} ${MON3[m - 1]}`; }

/** A London wall-clock date and time as a real instant. */
function londonInstant(ymd, hm) {
  // Try the two offsets London can have and keep the one that reads back right.
  for (const off of ['+00:00', '+01:00']) {
    const d = new Date(`${ymd}T${hm}:00${off}`);
    const l = london(d);
    if (l.ymd === ymd && l.hm === hm) return d;
  }
  return new Date(`${ymd}T${hm}:00Z`);
}

// ── settings ─────────────────────────────────────────────────────────────────
const SETTING_KEYS = ['invoice_send_enabled', 'invoice_send_day', 'invoice_send_time', 'invoice_send_weekend_friday', 'invoice_send_alert_staff_ids'];

async function getSettings(db) {
  const { rows } = await db.query('SELECT key, value FROM settings WHERE key = ANY($1::text[])', [SETTING_KEYS]);
  const s = Object.fromEntries(rows.map(r => [r.key, r.value]));
  const day = Math.min(28, Math.max(1, parseInt(s.invoice_send_day, 10) || 23));
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s.invoice_send_time || '')) ? s.invoice_send_time : '08:00';
  const ids = String(s.invoice_send_alert_staff_ids || '').split(/[\s,]+/).map(n => parseInt(n, 10)).filter(n => Number.isInteger(n) && n > 0);
  return {
    enabled: String(s.invoice_send_enabled || '').toLowerCase() === 'true',
    day, time,
    // b782: ON unless somebody has switched it off (a 23rd on a Saturday or Sunday sends on the Friday before)
    weekend_friday: String(s.invoice_send_weekend_friday == null || s.invoice_send_weekend_friday === '' ? 'true' : s.invoice_send_weekend_friday).toLowerCase() !== 'false',
    alert_staff_ids: [...new Set(ids)],
  };
}

async function saveSettings(db, body, userId) {
  const out = {};
  if (body.enabled != null) out.invoice_send_enabled = body.enabled === true || body.enabled === 'true' ? 'true' : 'false';
  if (body.day != null) {
    const d = parseInt(body.day, 10);
    if (!(d >= 1 && d <= 28)) throw bad(400, 'The send day must be between 1 and 28.');
    out.invoice_send_day = String(d);
  }
  if (body.time != null) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(body.time))) throw bad(400, 'The send time must look like 08:00.');
    out.invoice_send_time = String(body.time);
  }
  if (body.weekend_friday != null) out.invoice_send_weekend_friday = body.weekend_friday === true || body.weekend_friday === 'true' ? 'true' : 'false';
  if (body.alert_staff_ids != null) {
    const ids = (Array.isArray(body.alert_staff_ids) ? body.alert_staff_ids : String(body.alert_staff_ids).split(/[\s,]+/))
      .map(n => parseInt(n, 10)).filter(n => Number.isInteger(n) && n > 0);
    out.invoice_send_alert_staff_ids = [...new Set(ids)].join(',');
  }
  for (const [k, v] of Object.entries(out)) {
    await db.query(
      `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [k, v, userId || null]);
  }
  // A run that is waiting keeps in step with a changed day or time.
  const s = await getSettings(db);
  const { rows } = await db.query(`SELECT id, period_year, period_month FROM invoice_runs WHERE status IN ('draft','ready') AND sent_at IS NULL`);
  for (const r of rows) {
    const sch = scheduleFor(r.period_year, r.period_month, s);
    if (sch.send_at.getTime() > Date.now()) await db.query('UPDATE invoice_runs SET send_at = $1, updated_at = now() WHERE id = $2', [sch.send_at, r.id]);
  }
  return s;
}

/** Who gets the alerts: the chosen people, or (nobody chosen) the longest-standing active manager. */
async function alertStaff(db, s) {
  if (s.alert_staff_ids.length) {
    const { rows } = await db.query('SELECT id FROM staff WHERE id = ANY($1::int[]) AND COALESCE(is_active, true) ORDER BY id', [s.alert_staff_ids]);
    if (rows.length) return rows.map(r => r.id);
  }
  const { rows } = await db.query(`SELECT id FROM staff WHERE role = ANY($1::text[]) AND COALESCE(is_active, true) ORDER BY id LIMIT 1`, [OWNER_ROLES]);
  return rows.map(r => r.id);
}

/**
 * When the bills for a billing month go out: the send day of the month BEFORE it
 * (January's bills go on 23 December), moved to the Friday before when that is a
 * weekend and the setting says so.
 */
function scheduleFor(year, month, s) {
  const pm = prevMonth(year, month);
  let ymd = ymdOf(pm.year, pm.month, s.day);
  let moved = false;
  if (s.weekend_friday) {
    const dow = dowOf(ymd);
    if (dow === 6) { ymd = addDays(ymd, -1); moved = true; }
    if (dow === 0) { ymd = addDays(ymd, -2); moved = true; }
  }
  return { send_date: ymd, send_time: s.time, send_at: londonInstant(ymd, s.time), moved,
           words: `${dayWords(ymd)} at ${s.time}` };
}

/** The billing month the page opens on: the next one to be sent. */
function defaultPeriod(now, s) {
  const l = london(now);
  const next = nextMonth(l.year, l.month);
  const sch = scheduleFor(next.year, next.month, s);
  // Until this month's send day has gone by, the month in hand is next month's bills.
  if (l.ymd <= addDays(sch.send_date, 7)) return next;
  return nextMonth(next.year, next.month);
}

// ── calling the generator's own handlers ─────────────────────────────────────
function callHandler(handler, req) {
  return new Promise((resolve, reject) => {
    let code = 200;
    const res = {
      status(c) { code = c; return res; },
      json(body) { resolve({ status: code, body }); return res; },
      setHeader() { return res; },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}
const fakeReq = (user, extra) => Object.assign({ user, headers: {}, ip: 'invoice-run', _b771run: true, body: {}, params: {}, query: {},
  get() { return 'invoice-run'; }, app: { get() { return undefined; } }, connection: {}, socket: {} }, extra);   // recordAudit reads req.get('user-agent')

// ── the run row ──────────────────────────────────────────────────────────────
async function getRun(db, year, month) {
  const { rows: [r] } = await db.query('SELECT * FROM invoice_runs WHERE period_year = $1 AND period_month = $2', [year, month]);
  return r || null;
}
async function getRunById(db, id) {
  const { rows: [r] } = await db.query('SELECT * FROM invoice_runs WHERE id = $1', [id]);
  return r || null;
}

/**
 * Keep the ticks honest. Run before every read, every tick and every send:
 *  • a bill somebody sent by hand from the Invoices list is marked sent;
 *  • a ticked bill whose total or lines no longer match what was ticked is un-ticked
 *    ("edited after the tick"). Whatever route made the edit, this notices.
 * Returns the invoice ids it un-ticked.
 */
async function syncItems(db, runId) {
  await db.query(`
    UPDATE invoice_run_items it
       SET state = 'sent', sent_at = i.sent_at, held_code = NULL, held_reason = NULL,
           result = COALESCE(it.result, '{}'::jsonb) || '{"by_hand":true}'::jsonb, updated_at = now()
      FROM invoices i
     WHERE it.run_id = $1 AND i.id = it.invoice_id AND i.sent_at IS NOT NULL
       AND it.state IN ('draft','ready','held','held_dev','failed')`, [runId]);
  const { rows } = await db.query(`
    UPDATE invoice_run_items it
       SET state = 'draft', held_code = 'edited',
           held_reason = 'Edited after it was ticked. Tick this bill again when it is right.',
           ready_at = NULL, ready_by = NULL, updated_at = now()
      FROM invoices i
     WHERE it.run_id = $1 AND i.id = it.invoice_id AND it.state = 'ready'
       AND (i.amount_pence IS DISTINCT FROM it.ready_pence OR md5(COALESCE(i.line_items, '[]'::jsonb)::text) IS DISTINCT FROM it.ready_lines_hash)
    RETURNING it.invoice_id`, [runId]);
  return rows.map(r => r.invoice_id);
}

/** After an edit route has changed a bill: the sentence to show, or null. */
async function editNote(db, invoiceId) {
  const { rows: [it] } = await db.query(`
    SELECT it.run_id, r.status FROM invoice_run_items it JOIN invoice_runs r ON r.id = it.run_id
     WHERE it.invoice_id = $1 AND it.state = 'ready' AND r.status IN ('ready','draft','held') ORDER BY it.id DESC LIMIT 1`, [invoiceId]);
  if (!it) return null;
  const unticked = await syncItems(db, it.run_id);
  if (!unticked.map(Number).includes(Number(invoiceId))) return null;
  const { rows: [c] } = await db.query(`SELECT count(*)::int AS n FROM invoice_run_items WHERE run_id = $1 AND state = 'ready'`, [it.run_id]);
  return `This bill was ticked ready to send. Your change has un-ticked this one bill; the other ${c.n} stay ticked. Tick it again on the Invoice run page when it is right.`;
}

// ── prepare ──────────────────────────────────────────────────────────────────
/**
 * Make (or re-make) the month's drafts. Nothing is sent and families see nothing.
 * Bills already sent are left alone; drafts not yet sent are re-priced in place.
 */
async function prepare(db, { year, month, user, reprice = [] }) {
  // b782: a bill a person edited by hand (billing_basis 'manual') is NOT re-priced here; "Re-price this bill" does that,
  // one bill at a time (repriceItem). `reprice` lists invoice ids to re-price anyway.
  const repriceIds = new Set((reprice || []).map(Number));
  year = parseInt(year, 10); month = parseInt(month, 10);
  if (!(year >= 2020 && year <= 2100) || !(month >= 1 && month <= 12)) throw bad(400, 'Choose a month.');
  const s = await getSettings(db);
  const sch = scheduleFor(year, month, s);
  let run = await getRun(db, year, month);
  if (run && run.status === 'sending') throw bad(409, 'Wren is sending this run right now. Try again in a few minutes.', 'sending');
  if (!run) {
    ({ rows: [run] } = await db.query(
      `INSERT INTO invoice_runs (period_year, period_month, status, send_at) VALUES ($1, $2, 'draft', $3)
       ON CONFLICT (period_year, period_month) DO UPDATE SET updated_at = now() RETURNING *`, [year, month, sch.send_at]));
  }
  const wasReady = run.status === 'ready';
  await syncItems(db, run.id);

  // 1. Bills raised for this month before the run existed (the Generate button) and not yet
  //    sent join the run as they are. Imported (EyLog) bills are the historic record: never.
  const { rows: adoptable } = await db.query(`
    SELECT i.id, i.child_id FROM invoices i
     WHERE i.period_year = $1 AND i.period_month = $2 AND i.sent_at IS NULL AND i.locked_at IS NULL
       AND i.eylog_ref IS NULL AND i.status IN ('draft','sent') AND i.credit_note_for_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM invoice_run_items it WHERE it.invoice_id = i.id AND it.run_id = $3)`, [year, month, run.id]);
  for (const a of adoptable) {
    await db.query(`INSERT INTO invoice_run_items (run_id, invoice_id, child_id, origin) VALUES ($1, $2, $3, 'adopted')
                    ON CONFLICT (run_id, invoice_id) DO NOTHING`, [run.id, a.id, a.child_id]);
  }

  // 2. Every unsent bill in the run is re-priced by /regenerate's own code.
  const { rows: items } = await db.query(
    `SELECT it.id, it.invoice_id, it.child_id, it.origin, i.billing_basis FROM invoice_run_items it JOIN invoices i ON i.id = it.invoice_id
      WHERE it.run_id = $1 AND it.state IN ('draft','ready','held','held_dev','failed','withdrawn') ORDER BY it.id`, [run.id]);
  const adoptedNow = new Set(adoptable.map(a => Number(a.id)));
  let repriced = 0, changed = 0, withdrawn = 0, kept_by_hand = 0;
  const problems = [];
  for (const it of items) {
    if (it.billing_basis === 'manual' && !repriceIds.has(Number(it.invoice_id))) {
      kept_by_hand++;   // left exactly as the person made it; only the tick is cleared (Prepare always un-ticks)
      await db.query(`UPDATE invoice_run_items SET state = CASE WHEN state IN ('ready','held','failed','held_dev') THEN 'draft' ELSE state END, held_code = NULL, held_reason = NULL,
                             ready_at = NULL, ready_by = NULL, ready_pence = NULL, ready_lines_hash = NULL, ready_engine_pence = NULL, updated_at = now() WHERE id = $1`, [it.id]);
      continue;
    }
    const r = await callHandler(FI().__regenerateHandler, fakeReq(user, { params: { id: String(it.invoice_id) }, body: { reason: 'Invoice run prepared again' } }));
    if (r.status === 200) {
      repriced++; if (r.body.changed) changed++;
      await db.query(`UPDATE invoice_run_items SET state = 'draft', held_code = NULL, held_reason = NULL, ready_at = NULL, ready_by = NULL,
                             ready_pence = NULL, ready_lines_hash = NULL, ready_engine_pence = NULL, updated_at = now() WHERE id = $1`, [it.id]);
    } else if (r.status === 409 && /cannot be billed/.test(String(r.body && r.body.error))) {
      withdrawn++;
      await db.query(`UPDATE invoice_run_items SET state = 'withdrawn', held_code = 'cannot_bill',
                             held_reason = 'This child cannot be billed for this month any more (left, not started, or no longer active). The draft is left out of the run.',
                             ready_at = NULL, ready_by = NULL, updated_at = now() WHERE id = $1`, [it.id]);
    } else {
      problems.push({ child_id: it.child_id, invoice_id: it.invoice_id, code: (r.body && r.body.code) || 'error' });
      await db.query(`UPDATE invoice_run_items SET state = 'draft', ready_at = NULL, ready_by = NULL, updated_at = now() WHERE id = $1 AND state = 'ready'`, [it.id]);
    }
  }

  // 3. Everybody who has no bill for the month yet gets a draft from the generator.
  const g = await callHandler(FI().__generateHandler, fakeReq(user, { body: { year, month, preview: false, draft: true } }));
  if (g.status !== 200) throw bad(g.status, (g.body && g.body.error) || 'The generator could not run.', 'generator');
  for (const inv of (g.body.invoices || [])) {
    await db.query(`INSERT INTO invoice_run_items (run_id, invoice_id, child_id, origin) VALUES ($1, $2, $3, 'prepared')
                    ON CONFLICT (run_id, invoice_id) DO NOTHING`, [run.id, inv.id, inv.child_id]);
  }
  const failed = (g.body.failed || []).map(f => ({ child_id: f.child_id }));   // ids only: the generator's reply carries a name

  const { rows: [n] } = await db.query(
    `SELECT count(*) FILTER (WHERE state <> 'withdrawn')::int AS bills, count(*) FILTER (WHERE state = 'sent')::int AS sent
       FROM invoice_run_items WHERE run_id = $1`, [run.id]);
  const counts = { bills: n.bills, already_sent: n.sent, new: (g.body.invoices || []).length, adopted: adoptedNow.size,
                   repriced, changed, withdrawn, kept_by_hand, failed, problems, prepared_times: ((run.counts && run.counts.prepared_times) || 0) + 1 };
  // A run that was already sent and has had more bills added goes back to draft for the new ones only.
  const nextStatus = (run.status === 'sent' && n.bills === n.sent) ? 'sent' : 'draft';
  await db.query(
    `UPDATE invoice_runs SET status = $2, prepared_at = now(), prepared_by = $3, ready_at = NULL, ready_by = NULL,
            send_at = CASE WHEN sent_at IS NULL THEN $4 ELSE send_at END, counts = $5::jsonb, updated_at = now() WHERE id = $1`,
    [run.id, nextStatus, user && user.id, sch.send_at, JSON.stringify(counts)]);
  return { run_id: run.id, counts, unticked: wasReady };
}

/**
 * b782 — "Re-price this bill": the one way a hand-edited draft is recalculated. One bill, by a person pressing the button;
 * the tick on it is cleared so it is looked at again.
 */
async function repriceItem(db, runId, itemId, user) {
  const run = await getRunById(db, runId);
  if (!run) throw bad(404, 'No such run.');
  if (run.status === 'sending') throw bad(409, 'Wren is sending this run right now.', 'sending');
  const { rows: [it] } = await db.query(
    `SELECT it.id, it.invoice_id, it.state FROM invoice_run_items it WHERE it.id = $1 AND it.run_id = $2`, [itemId, runId]);
  if (!it) throw bad(404, 'That bill is not in this run.');
  if (!['draft', 'ready', 'held', 'failed', 'held_dev'].includes(it.state)) throw bad(409, 'This bill has already gone, or is left out of the run.');
  const r = await callHandler(FI().__regenerateHandler, fakeReq(user, { params: { id: String(it.invoice_id) }, body: { reason: 'Re-priced on the invoice run, by hand' } }));
  if (r.status !== 200) throw bad(r.status === 409 ? 409 : 500, (r.body && r.body.error) || 'The bill could not be re-priced.');
  await db.query(`UPDATE invoice_run_items SET state = 'draft', held_code = NULL, held_reason = NULL, ready_at = NULL, ready_by = NULL,
                         ready_pence = NULL, ready_lines_hash = NULL, ready_engine_pence = NULL, updated_at = now() WHERE id = $1`, [it.id]);
  if (run.status === 'ready') await db.query(`UPDATE invoice_runs SET status = 'draft', ready_at = NULL, ready_by = NULL, updated_at = now() WHERE id = $1 AND status = 'ready'`, [runId]);
  return { ok: true, changed: !!r.body.changed, untick_note: run.status === 'ready' ? 'The run was ticked; it is not ticked now. Look through it and tick it again.' : null };
}

// ── the tick ─────────────────────────────────────────────────────────────────
/**
 * Tick bills ready. For each one: record its total, its lines and what the generator
 * prices it at today. A draft that is out of date (the generator now gives a different
 * figure, and nobody edited the bill by hand) is NOT ticked: prepare again first.
 */
async function tickItems(db, runId, userId, itemIds) {
  const params = [runId];
  let where = `it.run_id = $1 AND it.state IN ('draft','held','held_dev','failed') AND i.sent_at IS NULL`;
  if (itemIds) { params.push(itemIds); where += ` AND it.id = ANY($2::int[])`; }
  const { rows } = await db.query(`
    SELECT it.id AS item_id, i.*, md5(COALESCE(i.line_items, '[]'::jsonb)::text) AS lines_hash,
           (NULLIF(btrim(COALESCE(i.bill_payer_email, '')), '') IS NULL AND NULLIF(btrim(COALESCE(c.primary_contact_email, '')), '') IS NULL) AS no_email
      FROM invoice_run_items it JOIN invoices i ON i.id = it.invoice_id LEFT JOIN children c ON c.id = i.child_id
     WHERE ${where} ORDER BY it.id`, params);
  const cdb = PRICING.cachedDb(db);
  let ticked = 0; const left = [];
  for (const inv of rows) {
    let now = null;
    try { now = await PRICING.priceInvoiceToday(cdb, inv); } catch (e) { console.error('[invoice-run] pricing failed for invoice', inv.id, '-', e.message); }
    let why = null, code = null;
    if (!['draft', 'sent'].includes(inv.status)) { code = 'cannot_bill'; why = `This bill is ${String(inv.status).replace('_', ' ')}, so it is not sent by the run.`; }
    else if (inv.no_email) { code = 'no_email'; why = 'No bill-payer email, so this bill cannot be emailed. Add the email on the child, then tick this bill.'; }
    else if (!now) { code = 'cannot_bill'; why = 'This child cannot be billed for this month today (left, not started, or no longer active).'; }
    else if (Number(now.amount_pence) !== Number(inv.amount_pence) && inv.billing_basis !== 'manual') {
      const r = PRICING.changeReason(inv.line_items || [], now.line_items);
      code = 'out_of_date';
      why = `Out of date: the draft says ${gbp(inv.amount_pence)}, today it would be ${gbp(now.amount_pence)} (${r.reason || 'recalculated'}). Prepare again, then tick.`;
    }
    if (why) {
      left.push({ invoice_id: inv.id, child_id: inv.child_id, code });
      await db.query(`UPDATE invoice_run_items SET state = 'draft', held_code = $2, held_reason = $3, updated_at = now() WHERE id = $1`, [inv.item_id, code, why]);
      continue;
    }
    await db.query(
      `UPDATE invoice_run_items SET state = 'ready', ready_at = now(), ready_by = $2, ready_pence = $3, ready_lines_hash = $4,
              ready_engine_pence = $5, held_code = NULL, held_reason = NULL, updated_at = now() WHERE id = $1`,
      [inv.item_id, userId, inv.amount_pence, inv.lines_hash, now.amount_pence]);
    ticked++;
  }
  return { ticked, left };
}

async function setReady(db, runId, ready, user, opts = {}) {
  const run = await getRunById(db, runId);
  if (!run) throw bad(404, 'No such run.');
  if (run.status === 'sending') throw bad(409, 'Wren is sending this run right now.', 'sending');
  await syncItems(db, run.id);
  const now = opts.now || new Date();
  if (!ready) {
    if (run.status === 'sent') throw bad(409, 'This run has been sent.', 'sent');
    await db.query(`UPDATE invoice_run_items SET state = 'draft', ready_at = NULL, ready_by = NULL, updated_at = now() WHERE run_id = $1 AND state = 'ready'`, [run.id]);
    await db.query(`UPDATE invoice_runs SET status = 'draft', ready_at = NULL, ready_by = NULL, updated_at = now() WHERE id = $1`, [run.id]);
    return { ok: true, ready: false };
  }
  const t = await tickItems(db, run.id, user.id, null);
  const { rows: [c] } = await db.query(`SELECT count(*)::int AS n FROM invoice_run_items WHERE run_id = $1 AND state = 'ready'`, [run.id]);
  if (!c.n) throw bad(409, t.left.length ? 'None of these bills can be ticked yet: see the note on each one.' : 'There are no bills to tick. Prepare the month first.', 'nothing_to_tick');
  const s = await getSettings(db);
  const sch = scheduleFor(run.period_year, run.period_month, s);
  // Ticked after the send time: it goes on the next beat (within five minutes), and the page said so first.
  const sendAt = sch.send_at.getTime() > now.getTime() ? sch.send_at : now;
  await db.query(`UPDATE invoice_runs SET status = 'ready', ready_at = now(), ready_by = $2, send_at = $3, updated_at = now() WHERE id = $1`, [run.id, user.id, sendAt]);
  return { ok: true, ready: true, ticked: c.n, left: t.left, send_at: sendAt, late: sendAt !== sch.send_at };
}

async function setItemReady(db, runId, itemId, ready, user, opts = {}) {
  const run = await getRunById(db, runId);
  if (!run) throw bad(404, 'No such run.');
  if (run.status === 'sending') throw bad(409, 'Wren is sending this run right now.', 'sending');
  await syncItems(db, run.id);
  if (!ready) {
    await db.query(`UPDATE invoice_run_items SET state = 'draft', ready_at = NULL, ready_by = NULL, held_code = 'left_out',
                           held_reason = 'Left out by hand. It will not be sent until it is ticked.', updated_at = now()
                     WHERE id = $1 AND run_id = $2 AND state = 'ready'`, [itemId, run.id]);
    return { ok: true, ready: false };
  }
  if (!['ready', 'sent'].includes(run.status)) throw bad(409, 'Tick the whole run ready first. One bill is ticked on its own only after that.', 'run_not_ready');
  const t = await tickItems(db, run.id, user.id, [parseInt(itemId, 10)]);
  if (!t.ticked) {
    const { rows: [it] } = await db.query('SELECT held_reason FROM invoice_run_items WHERE id = $1 AND run_id = $2', [itemId, run.id]);
    throw bad(409, (it && it.held_reason) || 'This bill cannot be ticked.', 'cannot_tick');
  }
  if (run.status === 'sent') {
    // A bill held on send day, put right and ticked: the run opens again for that bill only.
    const now = opts.now || new Date();
    await db.query(`UPDATE invoice_runs SET status = 'ready', send_at = $2, updated_at = now() WHERE id = $1`, [run.id, now]);
    return { ok: true, ready: true, late: true };
  }
  return { ok: true, ready: true };
}

// ── the page ─────────────────────────────────────────────────────────────────
const DFE_OK = new Set(['funded_entitlement_hours', 'additional_private_paid_hours', 'food', 'non_food_consumables', 'activities',
  'funded_entitlement', 'additional_paid_hours', 'account_credit']);
const lineIsDfe = li => !!(li && (li.is_credit || li.is_discount || li.is_extra_session || li.is_funded || li.is_deduction
  || DFE_OK.has(li.category) || DFE_OK.has(li.statutory_category)));

async function view(db, { year, month, now = new Date() } = {}) {
  const s = await getSettings(db);
  if (!year || !month) ({ year, month } = defaultPeriod(now, s));
  year = parseInt(year, 10); month = parseInt(month, 10);
  const sch = scheduleFor(year, month, s);
  const run = await getRun(db, year, month);
  const base = {
    period: { year, month, label: periodLabel(year, month), ym: `${year}-${pad(month)}` },
    settings: s, dev: isDev(),
    schedule: { send_date: sch.send_date, send_time: sch.send_time, words: sch.words, moved_for_weekend: sch.moved,
                passed: sch.send_at.getTime() <= now.getTime() },
  };
  const { rows: [outside] } = await db.query(`
    SELECT count(*)::int AS n FROM invoices i
     WHERE i.period_year = $1 AND i.period_month = $2 AND i.sent_at IS NOT NULL AND i.status NOT IN ('credit_note','written_off')
       AND NOT EXISTS (SELECT 1 FROM invoice_run_items it WHERE it.invoice_id = i.id)`, [year, month]);
  base.sent_outside_run = outside.n;
  if (!run) return Object.assign(base, { run: null, items: [], checks: [], summary: { bills: 0 } });

  await syncItems(db, run.id);
  const pm = prevMonth(year, month);
  const mFirst = ymdOf(year, month, 1), mLast = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  const { rows } = await db.query(`
    SELECT it.id AS item_id, it.state, it.origin, it.held_code, it.held_reason, it.ready_at, it.ready_by, it.ready_engine_pence, it.sent_at AS item_sent_at,
           i.id, i.child_id, i.invoice_number, i.amount_pence, i.funding_deduction_pence, i.status, i.sent_at, i.locked_at, i.line_items,
           i.period_year, i.period_month, i.billing_basis, i.eylog_ref,
           upper(left(COALESCE(c.first_name, ''), 1) || left(COALESCE(c.last_name, ''), 1)) AS initials,
           COALESCE(r.name, '') AS room,
           (NULLIF(btrim(COALESCE(i.bill_payer_email, '')), '') IS NULL AND NULLIF(btrim(COALESCE(c.primary_contact_email, '')), '') IS NULL) AS no_email,
           to_jsonb(it)->>'send_key' AS send_key,   -- b782: read through to_jsonb so a database that has not had the b782 migration yet still opens the page
           (c.start_date BETWEEN $2::date AND $3::date) AS starts_in_month, to_char(c.start_date, 'YYYY-MM-DD') AS start_date,
           (c.leave_date BETWEEN $2::date AND $3::date) AS leaves_in_month, to_char(c.leave_date, 'YYYY-MM-DD') AS leave_date,
           prev.total_pence AS prev_pence, prev.line_items AS prev_lines
      FROM invoice_run_items it
      JOIN invoices i ON i.id = it.invoice_id
      LEFT JOIN children c ON c.id = i.child_id
      LEFT JOIN rooms r ON r.id = i.room_id
      LEFT JOIN LATERAL (
        SELECT sum(p.amount_pence)::int AS total_pence,
               (array_agg(p.line_items ORDER BY p.amount_pence DESC))[1] AS line_items
          FROM invoices p
         WHERE p.child_id = i.child_id AND p.period_year = $4 AND p.period_month = $5
           AND p.status NOT IN ('draft','written_off','credit_note','brought_forward')) prev ON true
     WHERE it.run_id = $1
     ORDER BY room, initials, i.child_id`, [run.id, mFirst, mLast, pm.year, pm.month]);

  // b782: the send log for the bills Wren has tried to email (the table may not exist yet: then there is nothing to show)
  const logs = new Map();
  try {
    const keys = rows.map(r => r.send_key).filter(Boolean);
    if (keys.length) for (const l of (await db.query('SELECT send_key, started_at, mailed_at, error FROM invoice_send_log WHERE send_key = ANY($1::text[])', [keys])).rows) logs.set(l.send_key, l);
  } catch (_) { /* no send log yet */ }

  // What each unsent bill would be today (the same question the send job asks).
  const cdb = PRICING.cachedDb(db);
  const items = [];
  for (const r of rows) {
    const open = ['draft', 'ready', 'held', 'held_dev', 'failed'].includes(r.state);
    let today = null, priceErr = false;
    if (open) { try { today = await PRICING.priceInvoiceToday(cdb, r); } catch (_) { priceErr = true; } }
    const manual = r.billing_basis === 'manual';
    const item = {
      item_id: r.item_id, invoice_id: r.id, invoice_number: r.invoice_number, child_id: r.child_id, initials: r.initials || '', room: r.room,
      amount_pence: r.amount_pence, funding_deduction_pence: r.funding_deduction_pence || 0,
      state: r.state, origin: r.origin, note: r.held_reason || null, note_code: r.held_code || null,
      hand_edited: manual, send_log: logs.get(r.send_key) || null, sent_at: r.sent_at || r.item_sent_at || null,
      prev_pence: r.prev_pence == null ? null : Number(r.prev_pence),
      today_pence: today ? today.amount_pence : null,
      out_of_date: !!(open && today && !manual && Number(today.amount_pence) !== Number(r.amount_pence)),
      changed_since_tick: !!(r.state === 'ready' && today && r.ready_engine_pence != null && Number(today.amount_pence) !== Number(r.ready_engine_pence)),
      cannot_bill_today: !!(open && !today && !priceErr),
      flags: [],
    };
    // the checks, per bill
    if (r.state !== 'withdrawn') {
      if (Number(r.amount_pence) === 0) item.flags.push({ code: 'zero', level: 'warn', text: 'The bill is £0.00.' });
      if (r.prev_pence != null) {
        const prev = Number(r.prev_pence), cur = Number(r.amount_pence);
        const pct = prev === 0 ? (cur === 0 ? 0 : 100) : Math.abs(cur - prev) / Math.abs(prev) * 100;
        if (pct > 15) {
          const why = PRICING.changeReason(Array.isArray(r.prev_lines) ? r.prev_lines : [], r.line_items || []).reason;
          item.flags.push({ code: 'changed_15', level: 'warn', pct: Math.round(pct),
            text: `${cur > prev ? 'Up' : 'Down'} ${Math.round(pct)}% on ${monthName(pm.year, pm.month)} (${gbp(prev)} to ${gbp(cur)})${why ? ': ' + why : ''}.` });
        }
      } else if (!r.starts_in_month) {
        item.flags.push({ code: 'first_bill', level: 'info', text: `No ${monthName(pm.year, pm.month)} bill to compare with.` });
      }
      if (r.starts_in_month) item.flags.push({ code: 'starter', level: 'info', text: `Starts on ${dayWords(r.start_date)}.` });
      if (r.leaves_in_month) item.flags.push({ code: 'leaver', level: 'info', text: `Leaves on ${dayWords(r.leave_date)}.` });
      if (r.no_email) item.flags.push({ code: 'no_email', level: 'bad', text: 'No bill-payer email: this bill cannot be emailed.' });
      const lines = Array.isArray(r.line_items) ? r.line_items : [];
      const stray = lines.filter(li => !lineIsDfe(li)).length;
      if (!lines.length) item.flags.push({ code: 'not_dfe', level: 'warn', text: 'The bill has no lines, so it cannot show the DfE headings.' });
      else if (stray) item.flags.push({ code: 'not_dfe', level: 'warn', text: `${stray} line${stray === 1 ? ' is' : 's are'} not under a DfE heading (funded hours, paid hours, food, consumables, activities).` });
      if (item.out_of_date) item.flags.push({ code: 'out_of_date', level: 'bad', text: `Out of date: today it would be ${gbp(today.amount_pence)}. Prepare again.` });
      if (item.changed_since_tick) item.flags.push({ code: 'changed_since_tick', level: 'bad', text: `Changed since you ticked: today it would be ${gbp(today.amount_pence)}. Wren will hold this bill unless it is prepared and ticked again.` });
      if (item.cannot_bill_today) item.flags.push({ code: 'cannot_bill', level: 'bad', text: 'This child cannot be billed for this month today (left, not started, or no longer active).' });
      if (manual && open) item.flags.push({ code: 'hand_edited', level: 'info', text: 'Edited by hand. Preparing again recalculates it.' });
    }
    items.push(item);
  }

  // 775: the bill that does not match the others for the same room, days, age and funding, and anyone booked in with no bill. Never stops the page.
  let missing = [];
  try {
    const ALIKE = require('./invoice-alike'), on = items.filter(i => i.state !== 'withdrawn' && !i.hand_edited);
    const keys = await ALIKE.keysFor(db, on.map(i => Number(i.child_id)), year, month), linesOf = new Map(rows.map(r => [r.item_id, r.line_items]));
    const odd = ALIKE.alike(on.map(i => Object.assign({ id: i.item_id, amount_pence: i.amount_pence, lines: Array.isArray(linesOf.get(i.item_id)) ? linesOf.get(i.item_id) : [] }, keys.get(Number(i.child_id)))));
    for (const i of on) { const o = odd.get(i.item_id); if (o) i.flags.push({ code: 'unlike', level: o.level, text: o.text }); }
    missing = await ALIKE.noBill(db, year, month, ((run.counts && run.counts.failed) || []).map(f => Number(f.child_id)).filter(Number.isInteger));
  } catch (e) { base.alike_check_error = true; console.error('[invoice-runs] comparing bills failed:', e.message); }

  // Funding: the b723 check's findings for the month, and open funding tasks that name a child id.
  const byChild = new Map(items.map(i => [Number(i.child_id), i]));
  try {
    const fc = await require('./funding-claims').fundingCheck(db, { ym: base.period.ym });
    for (const c of (fc.children || [])) {
      const it = byChild.get(Number(c.child_id));
      if (!it || it.state === 'withdrawn') continue;
      // The check cannot see a draft bill, so its "no bill" and "bill against the calculator" findings do not apply here.
      for (const f of c.flags.filter(f => ['high', 'medium'].includes(f.level) && !['no_invoice', 'charge_fees', 'charge_consumables', 'days_differ', 'bill_hours_differ'].includes(f.code))) {
        it.flags.push({ code: 'funding', level: f.level === 'high' ? 'bad' : 'warn', text: 'Funding check: ' + f.text });
      }
    }
  } catch (e) { base.funding_check_error = true; }
  try {
    const { rows: tasks } = await db.query(`
      SELECT id, title FROM tasks
       WHERE status IN ('open','in_progress') AND archived_at IS NULL AND title ~* 'fund' AND title ~* 'child' LIMIT 200`);
    for (const t of tasks) {
      const nums = new Set((String(t.title).match(/\b\d{1,6}\b/g) || []).map(Number));
      for (const id of nums) {
        const it = byChild.get(id);
        if (it && it.state !== 'withdrawn') it.flags.push({ code: 'funding_task', level: 'warn', task_id: t.id, text: `Open funding question: task ${t.id}.` });
      }
    }
  } catch (_) { /* no tasks table here */ }

  // The checks panel: one line per kind, in plain English, with the bills it is about.
  const live = items.filter(i => i.state !== 'withdrawn');
  const group = (code) => live.filter(i => i.flags.some(f => f.code === code));
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const checks = [];
  const add = (code, level, n, title, okTitle) => checks.push({ code, level: n ? level : 'ok', count: n, title: n ? title : okTitle,
    children: group(code).map(i => ({ child_id: i.child_id, initials: i.initials, item_id: i.item_id, text: i.flags.filter(f => f.code === code).map(f => f.text).join(' ') })) });
  let n;
  n = group('zero').length;         add('zero', 'warn', n, `${plural(n, 'bill is', 'bills are')} £0.00.`, 'No £0.00 bills.');
  n = group('changed_15').length;   add('changed_15', 'warn', n, `${plural(n, 'bill has', 'bills have')} changed by more than 15% since ${monthName(pm.year, pm.month)}.`, `No bill has changed by more than 15% since ${monthName(pm.year, pm.month)}.`);
  if (base.alike_check_error) checks.push({ code: 'unlike', level: 'warn', count: 0, title: 'Wren could not compare the bills with each other this time.', children: [] });
  else {
    n = group('unlike').length;     add('unlike', 'warn', n, `${plural(n, 'bill is', 'bills are')} different from the others for the same room, days, age and funding.`, 'Children with the same room, days, age and funding have the same bill.');
    checks.push({ code: 'no_bill', level: missing.length ? 'bad' : 'ok', count: missing.length, children: missing,
      title: missing.length ? `${plural(missing.length, 'child is', 'children are')} booked in for ${monthName(year, month)} with no bill.` : `Everyone booked in for ${monthName(year, month)} has a bill.` });
  }
  n = live.filter(i => i.flags.some(f => f.code === 'funding' || f.code === 'funding_task')).length;
  checks.push({ code: 'funding', level: n ? 'warn' : 'ok', count: n,
    title: n ? `${plural(n, 'child has', 'children have')} an open funding question.` : (base.funding_check_error ? 'The funding check could not run here.' : 'No open funding questions for these children.'),
    children: live.filter(i => i.flags.some(f => f.code === 'funding' || f.code === 'funding_task'))
      .map(i => ({ child_id: i.child_id, initials: i.initials, item_id: i.item_id, text: i.flags.filter(f => f.code === 'funding' || f.code === 'funding_task').map(f => f.text).join(' ') })) });
  n = group('starter').length + group('leaver').length;
  checks.push({ code: 'start_leave', level: n ? 'info' : 'ok', count: n,
    title: n ? `${plural(group('starter').length, 'child starts', 'children start')} and ${plural(group('leaver').length, 'child leaves', 'children leave')} in ${monthName(year, month)}: their bills are for part of the month.` : `Nobody starts or leaves in ${monthName(year, month)}.`,
    children: live.filter(i => i.flags.some(f => f.code === 'starter' || f.code === 'leaver'))
      .map(i => ({ child_id: i.child_id, initials: i.initials, item_id: i.item_id, text: i.flags.filter(f => f.code === 'starter' || f.code === 'leaver').map(f => f.text).join(' ') })) });
  n = group('no_email').length;     add('no_email', 'bad', n, `${plural(n, 'bill has', 'bills have')} no bill-payer email and cannot be sent.`, 'Every bill has a bill-payer email.');
  n = group('not_dfe').length;      add('not_dfe', 'warn', n, `${plural(n, 'bill is', 'bills are')} not laid out under the DfE headings.`, 'Every bill is laid out under the DfE headings.');
  n = group('out_of_date').length;  if (n) add('out_of_date', 'bad', n, `${plural(n, 'draft is', 'drafts are')} out of date (something changed after you prepared). Press Prepare again.`, '');
  n = group('changed_since_tick').length; if (n) add('changed_since_tick', 'bad', n, `${plural(n, 'bill has', 'bills have')} changed since you ticked. Wren will hold ${n === 1 ? 'it' : 'them'} on send day unless you prepare and tick again.`, '');
  n = group('cannot_bill').length;  if (n) add('cannot_bill', 'bad', n, `${plural(n, 'child', 'children')} cannot be billed for this month today.`, '');
  const failed = (run.counts && run.counts.failed) || [];
  if (failed.length) checks.push({ code: 'failed', level: 'bad', count: failed.length,
    title: `${plural(failed.length, 'child', 'children')} could not be given a bill when the run was prepared.`,
    children: failed.map(f => ({ child_id: f.child_id, initials: '', text: 'The generator could not raise this bill. Open the child and check the booking and fees.' })) });

  const count = st => items.filter(i => i.state === st).length;
  const summary = {
    bills: live.length, ready: count('ready'), draft: count('draft'), sent: count('sent'), held: count('held'),
    held_dev: count('held_dev'), failed: count('failed'), withdrawn: count('withdrawn'),
    total_pence: live.reduce((t, i) => t + (Number(i.amount_pence) || 0), 0),
    hand_edited: live.filter(i => i.hand_edited && ['draft', 'ready', 'held', 'failed'].includes(i.state)).length,
  };
  let sentence;
  const late = base.schedule.passed;
  if (run.status === 'ready') {
    sentence = (run.send_at && new Date(run.send_at).getTime() <= now.getTime() + 60000)
      ? `${plural(summary.ready, 'invoice is', 'invoices are')} ticked. The send time has passed, so Wren sends ${summary.ready === 1 ? 'it' : 'them'} within five minutes.`
      : `${summary.ready === 1 ? 'This 1 invoice' : `These ${summary.ready} invoices`} will be sent on ${sch.words}.`;
    if (summary.draft) sentence += ` ${plural(summary.draft, 'bill is', 'bills are')} not ticked and will not be sent.`;
  } else if (run.status === 'sending') sentence = 'Wren is sending this run now.';
  else if (run.status === 'sent') {
    const c = run.counts || {};
    sentence = isDev() && (c.held_dev || 0) > 0
      ? `This is a test copy of Wren: ${c.held_dev} would have been sent, and nothing left the building.${c.held ? ` ${c.held} held.` : ''}`
      : `Sent ${c.sent || summary.sent}${c.held ? `, held ${c.held}` : ''}${c.failed_send ? `, ${c.failed_send} could not be sent` : ''}.`;
  } else if (run.status === 'held') sentence = `These invoices were NOT sent on ${sch.words}: the run was not ticked. Nothing went to families.`;
  else sentence = late
    ? `Prepared, not ticked. The send time (${sch.words}) has passed: when you tick, Wren sends within five minutes.`
    : `Prepared, not ticked. Tick "Ready to send" and Wren sends them on ${sch.words}.`;
  if (!s.enabled && !['sent'].includes(run.status)) sentence += ' Automatic sending is switched off in Settings below, so nothing will go until it is switched on.';

  const names = new Map();
  const whoIds = [run.prepared_by, run.ready_by].filter(Boolean);
  if (whoIds.length) {
    const { rows: st } = await db.query(`SELECT id, btrim(COALESCE(first_name, '')) AS first_name FROM staff WHERE id = ANY($1::int[])`, [whoIds]).catch(() => ({ rows: [] }));
    st.forEach(x => names.set(x.id, x.first_name || ('Staff ' + x.id)));
  }
  return Object.assign(base, {
    run: { id: run.id, status: run.status, prepared_at: run.prepared_at, prepared_by: run.prepared_by, prepared_by_name: names.get(run.prepared_by) || null,
           ready_at: run.ready_at, ready_by: run.ready_by, ready_by_name: names.get(run.ready_by) || null,
           send_at: run.send_at, sent_at: run.sent_at, counts: run.counts || {} },
    sentence, summary, checks, items,
  });
}

// ── alerts ───────────────────────────────────────────────────────────────────
/** One alert per (month, kind, day, slot, person), ever. Delivered through the dispatcher; on dev only recorded. */
async function raise(db, s, { year, month, kind, onDate, slot = '', title, body }) {
  const staff = await alertStaff(db, s);
  let made = 0;
  for (const sid of staff) {
    const status = isDev() ? 'held_dev' : 'sent';
    const { rows } = await db.query(
      `INSERT INTO invoice_run_alerts (period_year, period_month, kind, on_date, slot, staff_id, title, body, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (period_year, period_month, kind, on_date, slot, staff_id) DO NOTHING RETURNING id`,
      [year, month, kind, onDate, slot, sid, title, body, status]);
    if (!rows.length) continue;
    made++;
    if (isDev()) continue;
    try {
      require('../services/notification-dispatcher').notify('ops_alert', 'staff', sid, title, body, { link: '/roost/money.html#tab=families/run' });
    } catch (e) {
      console.error('[invoice-run] alert not delivered to staff', sid, '-', e.message);
      await db.query(`UPDATE invoice_run_alerts SET status = 'failed' WHERE id = $1`, [rows[0].id]).catch(() => {});
    }
  }
  return made;
}

// ── sending ──────────────────────────────────────────────────────────────────
/**
 * b782 — a bill the last attempt claimed ('sending') and never finished is NEVER sent again by guesswork. It is read
 * against the send log: the invoice itself says sent -> sent; the log says the mail server accepted it -> stamped as sent
 * (the stamp was all that was missing); the log says the server refused it, or there is no log row at all (the email was
 * never attempted) -> safe to tick again; the log says started and nothing else -> not known, a person checks first.
 */
async function recoverSending(db, runId) {
  const { rows } = await db.query(
    `SELECT it.id, it.send_key, i.id AS invoice_id, i.sent_at AS inv_sent_at FROM invoice_run_items it JOIN invoices i ON i.id = it.invoice_id
      WHERE it.run_id = $1 AND it.state = 'sending'`, [runId]);
  for (const r of rows) {
    let log = null;
    if (r.send_key) { try { log = (await db.query('SELECT started_at, mailed_at, error FROM invoice_send_log WHERE send_key = $1', [r.send_key])).rows[0] || null; } catch (_) { log = null; } }
    if (r.inv_sent_at) {
      await db.query(`UPDATE invoice_run_items SET state = 'sent', sent_at = $2, updated_at = now() WHERE id = $1`, [r.id, r.inv_sent_at]);
    } else if (log && log.mailed_at) {
      await db.query(`UPDATE invoices SET sent_at = $2, locked_at = COALESCE(locked_at, $2), status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END, updated_at = now()
                       WHERE id = $1 AND sent_at IS NULL`, [r.invoice_id, log.mailed_at]);
      await db.query(`UPDATE invoice_run_items SET state = 'sent', sent_at = $2, result = '{"recovered":true}'::jsonb, updated_at = now() WHERE id = $1`, [r.id, log.mailed_at]);
    } else if (log && !log.error) {
      await db.query(`UPDATE invoice_run_items SET state = 'failed', held_code = 'interrupted_unknown',
                             held_reason = 'Wren stopped while this bill was being emailed, so it is not known whether the email went. Check the sent log first (below, and the nursery mailbox Sent folder). Only tick it again if it did not go.',
                             updated_at = now() WHERE id = $1`, [r.id]);
    } else {
      await db.query(`UPDATE invoice_run_items SET state = 'failed', held_code = 'interrupted',
                             held_reason = $2, updated_at = now() WHERE id = $1`,
        [r.id, log ? 'The email was refused by the mail server and did not go. Tick it again to retry.' : 'Wren stopped before this bill was emailed. Nothing went. Tick it again to retry.']);
    }
  }
  return rows.length;
}

async function sendRun(db, runId, { now = new Date(), resume = false, deps: depsIn } = {}) {
  // b782: every outside effect goes through `deps`, so the proof can run the real send path without sending anything.
  const deps = Object.assign({
    dev: isDev(),
    deposit: async (it) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await require('./deposits').applyDepositsOnBill(client, it.child_id, it.id, { onDate: new Date(it.issued_on).toISOString().slice(0, 10), source: 'invoice-run' });
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    },
    email: (id, o) => FI().__emailOneInvoice(db, id, o),
    notify: (id, r) => FI().__notifyParentOfInvoice(db, id, r),
  }, depsIn || {});
  // Claim the run. A second job arriving here gets nothing back and sends nothing.
  const { rows: [run] } = await db.query(
    resume
      ? `UPDATE invoice_runs SET updated_at = now() WHERE id = $1 AND status = 'sending' AND updated_at < now() - interval '15 minutes' RETURNING *`
      : `UPDATE invoice_runs SET status = 'sending', updated_at = now() WHERE id = $1 AND status = 'ready' RETURNING *`, [runId]);
  if (!run) return null;
  // A bill the last attempt claimed and never finished is not sent again by guesswork (see recoverSending).
  await recoverSending(db, run.id);
  await syncItems(db, run.id);
  const out = { sent: 0, held: 0, held_dev: 0, failed_send: 0, held_children: [] };
  // A bill edited after the tick and never ticked again is held, and named in the summary (by child id).
  const { rows: edited } = await db.query(
    `UPDATE invoice_run_items SET state = 'held', held_reason = 'Edited after it was ticked and not ticked again, so it was not sent. Check it and tick this bill.',
            updated_at = now() WHERE run_id = $1 AND state = 'draft' AND held_code = 'edited' RETURNING child_id`, [run.id]);
  for (const e of edited) { out.held++; out.held_children.push({ child_id: e.child_id, code: 'edited' }); }

  const { rows: items } = await db.query(
    `SELECT it.id AS item_id, it.ready_engine_pence, i.* FROM invoice_run_items it JOIN invoices i ON i.id = it.invoice_id
      WHERE it.run_id = $1 AND it.state = 'ready' ORDER BY it.id`, [run.id]);
  const hold = async (it, code, reason, state = 'held') => {
    await db.query(`UPDATE invoice_run_items SET state = $2, held_code = $3, held_reason = $4, updated_at = now() WHERE id = $1`, [it.item_id, state, code, reason]);
    if (state === 'held') { out.held++; out.held_children.push({ child_id: it.child_id, code }); }
    else out.failed_send++;
  };
  for (const it of items) {
    // b782 — the way to stop a run part-way: switch "Wren sends ticked invoices" off in Settings. It is read before EVERY bill,
    // so at most the bill already being emailed goes; the rest stay ticked, the run goes back to "ready", nothing is lost.
    if (!deps.ignoreSwitch && !(await getSettings(db)).enabled) { out.stopped = true; break; }
    try {
      if (it.sent_at) { await db.query(`UPDATE invoice_run_items SET state = 'sent', sent_at = $2, updated_at = now() WHERE id = $1`, [it.item_id, it.sent_at]); continue; }
      // Re-price with today's data. Unchanged since the tick: it goes. Changed: it waits for a person.
      const today = await PRICING.priceInvoiceToday(db, it);
      if (!today) { await hold(it, 'cannot_bill', 'This child cannot be billed for this month any more (left, not started, or no longer active).'); continue; }
      if (Number(today.amount_pence) !== Number(it.ready_engine_pence)) {
        const r = PRICING.changeReason(it.line_items || [], today.line_items);
        await hold(it, 'changed', `The bill changed since you ticked: it was ${gbp(it.ready_engine_pence)}, today it would be ${gbp(today.amount_pence)} (${r.reason || 'recalculated'}). Prepare again, check it and tick it.`);
        continue;
      }
      // Claim the bill.
      // b782: the claim carries an idempotency key; the email path writes it to the send log before the mail goes.
      const sendKey = `run${run.id}-item${it.item_id}-${require('crypto').randomBytes(8).toString('hex')}`;
      const { rows: [mine] } = await db.query(`UPDATE invoice_run_items SET state = 'sending', send_key = $2, updated_at = now() WHERE id = $1 AND state = 'ready' RETURNING id`, [it.item_id, sendKey]);
      if (!mine) continue;
      if (deps.dev) {
        // A dev database never reaches the email path: nothing leaves the building, the bill stays a draft.
        await db.query(`UPDATE invoice_run_items SET state = 'held_dev', result = $2::jsonb, updated_at = now() WHERE id = $1`,
          [it.item_id, JSON.stringify({ would_send: true, amount_pence: it.amount_pence, at: now.toISOString() })]);
        out.held_dev++;
        continue;
      }
      // The deposit reaches the bill as it goes out (the generator leaves it for a draft).
      // b782: if the deposit step fails the bill is HELD with the reason and never sent without it (the email's
      // "amount due" is worked out after the deposit, so a family with a deposit on account would be told to pay in full).
      try { await deps.deposit(it); }
      catch (e) {
        console.error('[invoice-run] deposit step failed for invoice', it.id, '-', e.message);
        await hold(it, 'deposit_failed', 'The deposit could not be applied to this bill, so it was NOT sent (the family would have been asked for too much). Look at the family\'s account, then tick this bill again.');
        continue;
      }
      const r = await deps.email(it.id, { userId: run.ready_by, sendKey });
      if (r.ok) {
        await deps.notify(it.id, r);
        await db.query(`UPDATE invoice_run_items SET state = 'sent', sent_at = now(), result = $2::jsonb, updated_at = now() WHERE id = $1`,
          [it.item_id, JSON.stringify({ ok: true, due_pence: r.due_pence })]);
        out.sent++;
      } else if (r.code === 'already_sent') {
        await db.query(`UPDATE invoice_run_items SET state = 'sent', sent_at = now(), updated_at = now() WHERE id = $1`, [it.item_id]);
      } else {
        console.error('[invoice-run] invoice', it.id, 'not sent:', r.code);
        const noEmail = /no (bill|email)|recipient|address/i.test(String(r.error || ''));
        await hold(it, noEmail ? 'no_email' : 'send_failed',
          noEmail ? 'There is no bill-payer email for this bill, so it was not sent.' : 'The email could not be sent. Check the sent log first, then tick it again or use "Send selected" on the Invoices list.', 'failed');
      }
    } catch (e) {
      console.error('[invoice-run] invoice', it.id, 'failed:', e.message);
      await hold(it, 'send_failed', 'Wren hit an error on this bill and did not send it. Tick it again to retry.', 'failed').catch(() => {});
    }
    await db.query('UPDATE invoice_runs SET updated_at = now() WHERE id = $1', [run.id]).catch(() => {});   // heartbeat
  }

  if (out.stopped) {
    await db.query(`UPDATE invoice_runs SET status = 'ready', updated_at = now() WHERE id = $1 AND status = 'sending'`, [run.id]);
    const l0 = london(now), label0 = monthName(run.period_year, run.period_month);
    const { rows: [left] } = await db.query(`SELECT count(*) FILTER (WHERE state = 'ready')::int AS n FROM invoice_run_items WHERE run_id = $1`, [run.id]);
    await raise(db, await getSettings(db), { year: run.period_year, month: run.period_month, kind: 'not_sent', onDate: l0.ymd, slot: 'stopped-' + l0.hm,
      title: `${label0} invoices: sending was STOPPED`,
      body: `${label0} invoices: sending was stopped because the switch was turned off. ${out.sent} went, ${left.n} are still ticked and have NOT been sent. Switch it back on to carry on, or untick the run.` });
    console.log(`[invoice-run] ${run.period_year}-${pad(run.period_month)}: STOPPED by the switch after ${out.sent} sent, ${left.n} still ticked`);
    return Object.assign({ run_id: run.id }, out);
  }

  const { rows: [n] } = await db.query(
    `SELECT count(*) FILTER (WHERE state = 'sent')::int AS sent, count(*) FILTER (WHERE state = 'held')::int AS held,
            count(*) FILTER (WHERE state = 'held_dev')::int AS held_dev, count(*) FILTER (WHERE state = 'failed')::int AS failed,
            count(*) FILTER (WHERE state = 'draft')::int AS not_ticked FROM invoice_run_items WHERE run_id = $1`, [run.id]);
  const counts = Object.assign({}, run.counts || {}, { sent: n.sent, held: n.held, held_dev: n.held_dev, failed_send: n.failed, not_ticked: n.not_ticked,
    last_send: { at: now.toISOString(), sent: out.sent, held: out.held, held_dev: out.held_dev, failed: out.failed_send } });
  await db.query(`UPDATE invoice_runs SET status = 'sent', sent_at = COALESCE(sent_at, now()), counts = $2::jsonb, updated_at = now() WHERE id = $1`, [run.id, JSON.stringify(counts)]);

  // The summary to the people who do money: counts, child ids and the reason. Never a name.
  const WHY = { changed: 'the bill changed since you ticked', cannot_bill: 'the child cannot be billed this month', edited: 'it was edited after the tick', deposit_failed: 'the deposit could not be applied' };
  const heldWords = out.held_children.slice(0, 6).map(h => `child ${h.child_id}, ${WHY[h.code] || 'held'}`).join('; ');
  const l = london(now);
  const label = monthName(run.period_year, run.period_month);
  const s = await getSettings(db);
  const parts = [isDev() ? `test copy, nothing left the building: ${out.held_dev} would have been sent` : `sent ${out.sent}`];
  if (out.held) parts.push(`held ${out.held} (${heldWords}${out.held_children.length > 6 ? '; and more' : ''})`);
  if (out.failed_send) parts.push(`${out.failed_send} could not be sent`);
  if (n.not_ticked) parts.push(`${n.not_ticked} not ticked, not sent`);
  await raise(db, s, { year: run.period_year, month: run.period_month, kind: 'sent_summary', onDate: l.ymd, slot: l.hm,
    title: `${label} invoices: ${parts[0]}${out.held ? `, held ${out.held}` : ''}`,
    body: `${label} invoices: ${parts.join(', ')}.${out.held || out.failed_send ? ' Open Money, Families, Invoice run to put them right.' : ''}` });
  console.log(`[invoice-run] ${run.period_year}-${pad(run.period_month)}: sent ${out.sent}, held ${out.held}, held_dev ${out.held_dev}, failed ${out.failed_send}`);
  return Object.assign({ run_id: run.id }, out);
}

// ── the beat: every five minutes from the automation runner ──────────────────
/**
 * Sends a ticked run whose time has come, and raises the alerts. `now` can be fixed
 * (the proof and the tests move the clock this way). Safe to call any number of times.
 */
async function beat(db, { now = new Date() } = {}) {
  const s = await getSettings(db);
  if (!s.enabled) return { off: true };
  const result = { sent_runs: [], alerts: 0 };
  const l = london(now);
  const stamp = `${l.ymd} ${l.hm}`;

  // 1. Ticked runs whose send time has come. One that is more than 12 hours late is not sent by surprise
  //    (the switch was off, or Wren was down): it is put on hold and the people who do money are told.
  const { rows: due } = await db.query(`SELECT id, send_at, period_year, period_month FROM invoice_runs WHERE status = 'ready' AND send_at <= $1 ORDER BY send_at`, [now]);
  for (const r of due) {
    if (now.getTime() - new Date(r.send_at).getTime() > SEND_WINDOW_MS) {
      await db.query(`UPDATE invoice_run_items SET state = 'draft', ready_at = NULL, ready_by = NULL, held_code = 'late',
                             held_reason = 'Not sent: Wren was not running at the send time. Tick again to send.', updated_at = now()
                       WHERE run_id = $1 AND state = 'ready'`, [r.id]);
      await db.query(`UPDATE invoice_runs SET status = 'held', ready_at = NULL, ready_by = NULL, updated_at = now() WHERE id = $1 AND status = 'ready'`, [r.id]);
      const label = monthName(r.period_year, r.period_month);
      result.alerts += await raise(db, s, { year: r.period_year, month: r.period_month, kind: 'not_sent', onDate: l.ymd, slot: 'late',
        title: `${label} invoices were NOT sent`,
        body: `${label} invoices were NOT sent. Nothing went to families. They were ticked, but Wren was not running at the send time. Open Money, Families, Invoice run and tick again to send.` });
      continue;
    }
    const sent = await sendRun(db, r.id, { now });
    if (sent) result.sent_runs.push(sent);
  }
  const { rows: stuck } = await db.query(`SELECT id FROM invoice_runs WHERE status = 'sending' AND updated_at < now() - interval '15 minutes'`);
  for (const r of stuck) { const sent = await sendRun(db, r.id, { now, resume: true }); if (sent) result.sent_runs.push(sent); }

  // 2. The alerts, for the month whose send day falls in this calendar month and the one before it
  //    (so the daily "still not sent" reminder carries on into the billing month itself).
  const thisCycle = nextMonth(l.year, l.month);
  for (const p of [thisCycle, { year: l.year, month: l.month }]) {
    const sch = scheduleFor(p.year, p.month, s);
    const S = sch.send_date, T = sch.send_time;
    const label = monthName(p.year, p.month);
    const run = await getRun(db, p.year, p.month);
    const { rows: [c] } = await db.query(`
      SELECT (SELECT count(*)::int FROM invoice_run_items it WHERE it.run_id = $3 AND it.state <> 'withdrawn') AS items,
             (SELECT count(*)::int FROM invoices i WHERE i.period_year = $1 AND i.period_month = $2 AND i.sent_at IS NOT NULL
                 AND i.status NOT IN ('credit_note','written_off')
                 AND NOT EXISTS (SELECT 1 FROM invoice_run_items it WHERE it.invoice_id = i.id)) AS outside`, [p.year, p.month, run ? run.id : null]);
    const prepared = !!run && c.items > 0;
    const done = (run && ['sent', 'sending'].includes(run.status)) || (!prepared && c.outside > 0);   // sent by the run, or by hand the old way
    if (done) continue;
    const ready = !!run && run.status === 'ready';
    const at = (d, hm) => stamp >= `${d} ${hm}`;
    const mk = (kind, onDate, slot, title, body) => raise(db, s, { year: p.year, month: p.month, kind, onDate, slot, title, body });
    const when = `Wren sends them on ${sch.words} once they are prepared and ticked ready.`;

    const d5 = addDays(S, -5), d2 = addDays(S, -2), d1 = addDays(S, -1);
    if (!prepared && at(d5, '09:00') && l.ymd < d2) {
      result.alerts += await mk('not_prepared', d5, '09:00', `${label} invoices are not prepared yet`, `${label} invoices are not prepared yet. ${when}`);
    }
    for (const [d, hm] of [[d2, '09:00'], [d1, '12:00']]) {
      if (l.ymd === d && l.hm >= hm && !ready) {
        result.alerts += prepared
          ? await mk('not_ready', d, hm, `${label} invoices are prepared but not ticked ready`, `${label} invoices are prepared but not ticked ready. Wren sends them on ${sch.words} once they are ticked.`)
          : await mk('not_prepared', d, hm, `${label} invoices are not prepared yet`, `${label} invoices are not prepared yet. ${when}`);
      }
    }
    if (l.ymd === S && l.hm >= T && !ready) {
      if (run && run.status === 'draft') await db.query(`UPDATE invoice_runs SET status = 'held', updated_at = now() WHERE id = $1 AND status = 'draft'`, [run.id]);
      result.alerts += await mk('not_sent', S, T, `${label} invoices were NOT sent`,
        `${label} invoices were NOT sent. Nothing went to families. ${prepared ? 'They are prepared but were not ticked ready.' : 'They have not been prepared.'} Open Money, Families, Invoice run.`);
    }
    const lastDay = new Date(Date.UTC(p.year, p.month, 0)).toISOString().slice(0, 10);
    if (l.ymd > S && l.ymd <= lastDay && l.hm >= '09:00' && !ready) {
      if (run && run.status === 'draft') await db.query(`UPDATE invoice_runs SET status = 'held', updated_at = now() WHERE id = $1 AND status = 'draft'`, [run.id]);
      result.alerts += await mk('not_sent_reminder', l.ymd, '09:00', `${label} invoices have still not been sent`,
        `${label} invoices have still not been sent. Nothing has gone to families. ${prepared ? 'Tick them ready and Wren sends them within five minutes.' : 'Prepare them, tick them ready and Wren sends them within five minutes.'}`);
    }
  }
  return result;
}

module.exports = {
  OWNER_ROLES, isDev, london, londonInstant, scheduleFor, defaultPeriod, periodLabel,
  getSettings, saveSettings, alertStaff,
  getRun, getRunById, prepare, view, setReady, setItemReady, syncItems, editNote,
  sendRun, recoverSending, repriceItem, beat,
};
