'use strict';
const crypto = require('crypto');

const KINDS = {
  invoices:          () => require('./kind-invoices'),
  newsletter:        () => require('./kind-newsletter'),
  payroll:           () => require('./kind-payroll'),
  funding_headcount: () => require('./kind-funding'),
  invoice_reissue:   () => require('./kind-reissue'),   // b674: one child's bill, asked for in the assistant; no schedule, no switch
  payroll_file:      () => require('./kind-payroll-file'),   // b675: the monthly file for Paycheck, in Paycheck's own sheet
};
const KIND_SWITCH = {
  invoices: 'signoff_invoices_enabled', newsletter: 'signoff_newsletter_enabled',
  payroll: 'signoff_payroll_enabled', funding_headcount: 'signoff_funding_enabled',
  payroll_file: 'signoff_payroll_file_enabled',   // b675
};
const DEFAULT_DATES = {
  invoices: { draft_dom: 15, send_dom: 26 },
  newsletter: { draft_dom: 1, send_dom: 26 },
  payroll: { draft_dom: 22, send_dom: 24 },
  funding_headcount: { draft_working_days_before: 10 },
  send_time: '09:00',
};
const REMIND_MARKS = [7, 3, 1];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// ── small helpers ───────────────────────────────────────────────────────────
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const pad = n => String(n).padStart(2, '0');
const gbp = p => {
  const n = Math.round(Number(p) || 0), a = Math.abs(n);
  const whole = Math.floor(a / 100).toLocaleString('en-GB'), pence = a % 100;
  return (n < 0 ? '-' : '') + '£' + whole + (pence ? '.' + pad(pence) : '');
};
const signedGbp = p => (Number(p) >= 0 ? '+' : '-') + gbp(Math.abs(Number(p) || 0));

/** Today in Europe/London as 'YYYY-MM-DD' (the server clock is UTC). */
function londonYmd(now) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now || new Date());
}
function parseYmd(s) { const [y, m, d] = String(s).slice(0, 10).split('-').map(Number); return { y, m, d }; }
function ymdOf(y, m, d) { return `${y}-${pad(m)}-${pad(d)}`; }
function addDays(ymd, n) {
  const { y, m, d } = parseYmd(ymd);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function daysBetween(a, b) {   // b - a, whole days
  const A = parseYmd(a), B = parseYmd(b);
  return Math.round((Date.UTC(B.y, B.m - 1, B.d) - Date.UTC(A.y, A.m - 1, A.d)) / 86400000);
}
function isWeekend(ymd) { const { y, m, d } = parseYmd(ymd); const w = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); return w === 0 || w === 6; }
/** n working days (Mon–Fri) before a date. Bank holidays are not known here, so this errs early by at most a day or two. */
function workingDaysBefore(ymd, n) {
  let d = ymd, left = n;
  while (left > 0) { d = addDays(d, -1); if (!isWeekend(d)) left--; }
  return d;
}
function nextMonth(y, m) { return m === 12 ? { y: y + 1, m: 1 } : { y, m: m + 1 }; }
function prevMonth(y, m) { return m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 }; }
function periodLabel(period) {
  const m = /^(\d{4})-(\d{2})$/.exec(period || '');
  return m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : String(period);
}
function niceDate(ymd) {
  if (!ymd) return '';
  const { y, m, d } = parseYmd(ymd instanceof Date ? ymdOfDate(ymd) : ymd);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}
/** A pg DATE arrives as a JS Date at local midnight; never toISOString() it (memory: pg DATE → ymd trap). */
function ymdOfDate(v) {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  return ymdOf(v.getFullYear(), v.getMonth() + 1, v.getDate());
}

async function getSetting(db, key, fallback) {
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key=$1', [key]);
    return rows.length && rows[0].value != null ? rows[0].value : fallback;
  } catch (_) { return fallback; }
}
async function setSetting(db, key, value, staffId) {
  await db.query(
    `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now())
     ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=now()`,
    [key, String(value), staffId || null]);
}
async function isOn(db, key) { return String(await getSetting(db, key, 'false')).toLowerCase() === 'true'; }
async function getDates(db) {
  let v = {};
  try { v = JSON.parse(await getSetting(db, 'signoff_dates', '{}')) || {}; } catch (_) { v = {}; }
  const out = { send_time: /^\d{2}:\d{2}$/.test(v.send_time || '') ? v.send_time : DEFAULT_DATES.send_time };
  for (const k of Object.keys(KINDS)) out[k] = { ...DEFAULT_DATES[k], ...(v[k] || {}) };
  for (const k of ['invoices', 'newsletter', 'payroll']) {
    out[k].draft_dom = Math.min(28, Math.max(1, parseInt(out[k].draft_dom, 10) || DEFAULT_DATES[k].draft_dom));
    out[k].send_dom = Math.min(28, Math.max(1, parseInt(out[k].send_dom, 10) || DEFAULT_DATES[k].send_dom));
  }
  return out;
}
async function ownerIds(db) {
  try {
    const v = JSON.parse(await getSetting(db, 'signoff_owner_ids', '[1]'));
    return Array.isArray(v) && v.length ? v.map(Number).filter(Number.isFinite) : [1];
  } catch (_) { return [1]; }
}
async function getSwitches(db) {
  const out = {};
  for (const [kind, key] of Object.entries(KIND_SWITCH)) out[kind] = await isOn(db, key);
  out.autosend = await isOn(db, 'signoff_autosend_enabled');
  return out;
}
function isDev() {
  try { return require('../notifications').isDevEnvironment(); }
  catch (_) { return /_dev$/i.test(process.env.PG_DB || '') || String(process.env.MAIL_DISABLED || '').toLowerCase() === 'true'; }
}
function roostBase() {
  return (process.env.ROOST_PUBLIC_URL || process.env.ADMIN_PUBLIC_URL || 'https://admin.example-nursery.co.uk').replace(/\/+$/, '');
}
function packLink(pack) { return `${roostBase()}/signoff-packs.html#pack-${pack.id}`; }

// ── calling an existing Roost route handler in-process ──────────────────────
/**
 * Find the handler the Roost button calls and run it as a given member of staff, so the
 * audit rows, PDFs, payment references and app notices are exactly the button's.
 * `req.app.get` is there because src/utils/audit.js reads the edition from it (27 Nov lesson).
 */
function routeHandler(router, method, path) {
  const layer = router.stack.find(l => l.route && l.route.path === path && l.route.methods[method]);
  if (!layer) throw new Error(`route not found: ${method.toUpperCase()} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
function callRoute(router, method, path, { params = {}, body = {}, query = {}, user } = {}) {
  const handle = routeHandler(router, method, path);
  return new Promise((resolve, reject) => {
    const req = {
      method: method.toUpperCase(), params, body, query, user, headers: {}, ip: '127.0.0.1', socket: {},
      get: () => undefined, header: () => undefined,
      app: { get: k => (k === 'wren_edition' ? 'admin' : undefined) },
    };
    const res = {
      _s: 200, headersSent: false,
      status(s) { this._s = s; return this; },
      set() { return this; }, setHeader() { return this; },
      json(o) { this.headersSent = true; resolve({ status: this._s, body: o }); },
      send(o) { this.headersSent = true; resolve({ status: this._s, body: o }); },
    };
    Promise.resolve(handle(req, res, reject)).catch(reject);
  });
}
async function staffUser(db, staffId) {
  const { rows } = await db.query('SELECT id, role FROM staff WHERE id=$1', [staffId]);
  const s = rows[0] || { id: staffId, role: 'manager' };
  return { id: s.id, staff_id: s.id, role: s.role || 'manager', via: 'signoff-autopilot' };
}

// ── packs ───────────────────────────────────────────────────────────────────
async function loadPack(db, id) {
  const { rows } = await db.query('SELECT * FROM signoff_packs WHERE id=$1', [id]);
  return rows[0] || null;
}
async function findPack(db, kind, period) {
  const { rows } = await db.query('SELECT * FROM signoff_packs WHERE kind=$1 AND period=$2', [kind, period]);
  return rows[0] || null;
}
async function logMessage(db, packId, entry) {
  await db.query(
    `UPDATE signoff_packs SET messages = COALESCE(messages,'[]'::jsonb) || $2::jsonb, updated_at=now() WHERE id=$1`,
    [packId, JSON.stringify([entry])]);
}

async function tellToby(db, pack, what, text, ctx = {}) {
  const entry = { at: (ctx.now || new Date()).toISOString(), what, text, delivered: 'dry_run' };
  if (ctx.dryRun) {
    (ctx.log || console.log)(`[signoff] DRY RUN, not sent → ${text}`);
  } else if (typeof ctx.telegram === 'function') {
    entry.delivered = (await ctx.telegram(text, pack)) || 'custom';
  } else {
    try {
      const r = await require('../notifications').sendTelegramNow({ text, parse_mode: null, link: `/signoff-packs.html#pack-${pack.id}` });
      entry.delivered = r && r.skipped ? r.skipped : (r && r.ok ? 'telegram' : 'failed');
    } catch (e) { entry.delivered = 'failed'; }
  }
  if (pack && pack.id) await logMessage(db, pack.id, entry);
  return entry;
}

async function upsertTask(db, pack, headline) {
  const owner = (await ownerIds(db))[0];
  const ref = `signoff:${pack.id}`;
  const title = `Sign off: ${pack.title}`;
  const due = ymdOfDate(pack.send_on);
  try {
    const { rows: have } = await db.query(
      `SELECT id FROM tasks WHERE source='signoff' AND source_ref=$1 AND status IN ('open','in_progress') ORDER BY id LIMIT 1`, [ref]);
    if (have.length) {
      // b669: a task the management rhythm plans keeps its own date (the approve-by, or the day a manager moved
      // it to); the send date is its hard deadline instead.
      await db.query(
        `UPDATE tasks SET title=$2, description=$3, updated_at=now(),
                due_date = CASE WHEN 'rhythm' = ANY(tags) THEN due_date ELSE $4::date END,
                hard_deadline = CASE WHEN 'rhythm' = ANY(tags) THEN COALESCE($4::date, hard_deadline) ELSE hard_deadline END
          WHERE id=$1`, [have[0].id, title, headline, due]);
      return have[0].id;
    }
    // b669 (28 Nov 2026): the management rhythm may already have made this pack's tick task, weeks ahead of the
    // pack. Adopt that row (re-keyed so the lookups above and closeTask find it) rather than making a second one.
    try {
      const { rows: rh } = await db.query(
        `SELECT t.id FROM rhythm_occurrences o JOIN tasks t ON t.id = o.task_id
          WHERE o.pack_kind=$1 AND o.pack_period=$2 AND t.status IN ('open','in_progress') ORDER BY t.id LIMIT 1`, [pack.kind, pack.period]);
      if (rh.length) {
        await db.query(
          `UPDATE tasks SET title=$2, description=$3, priority='high', source='signoff', source_ref=$4, linked_to='signoff_pack', linked_id=$5,
                  hard_deadline=COALESCE($6::date, hard_deadline), updated_at=now() WHERE id=$1`, [rh[0].id, title, headline, ref, pack.id, due]);
        await db.query('UPDATE signoff_packs SET task_id=$2 WHERE id=$1', [pack.id, rh[0].id]);
        return rh[0].id;
      }
    } catch (e) { if (e.code !== '42P01') console.error('[signoff] rhythm task lookup failed:', e.message); }
    const { rows } = await db.query(
      `INSERT INTO tasks (title, description, status, priority, due_date, owner_staff_id, source, source_ref, category, linked_to, linked_id)
       VALUES ($1,$2,'open','high',$3,$4,'signoff',$5,'nursery','signoff_pack',$6) RETURNING id`,
      [title, headline, due, owner, ref, pack.id]);
    await db.query(`INSERT INTO task_assignees (task_id, staff_id, via) VALUES ($1,$2,'person') ON CONFLICT DO NOTHING`, [rows[0].id, owner]).catch(() => {});
    await db.query('UPDATE signoff_packs SET task_id=$2 WHERE id=$1', [pack.id, rows[0].id]);
    return rows[0].id;
  } catch (e) { console.error('[signoff] task row failed:', e.message); return null; }
}
async function closeTask(db, pack, note) {
  await db.query(
    `UPDATE tasks SET status='done', completed_at=now(), completion_note=$2, updated_at=now()
      WHERE source='signoff' AND source_ref=$1 AND status IN ('open','in_progress')`,
    [`signoff:${pack.id}`, note || null]).catch(() => {});
}

function flaggedCount(checks) {
  return (checks || []).filter(c => c.result === 'flag' || c.result === 'fail').reduce((n, c) => n + (c.count || (c.items || []).length || 1), 0);
}

/**
 * Prepare (or refresh) the pack for a kind + period. Running it twice updates the same row.
 * A ticked pack is refreshed too: if its content no longer matches the tick it is held.
 * A sent pack is left alone.
 */
async function preparePack(db, kind, period, ctx = {}) {
  if (!KINDS[kind]) throw new Error('unknown kind: ' + kind);
  const mod = KINDS[kind]();
  const now = ctx.now || new Date();
  const dates = await getDates(db);
  const sched = await mod.schedule(db, period, dates, ctx);
  const title = sched.title;

  const { rows: [pack0] } = await db.query(
    `INSERT INTO signoff_packs (kind, period, status, title, draft_on, send_on)
     VALUES ($1,$2,'preparing',$3,$4,$5)
     ON CONFLICT (kind, period) DO UPDATE SET title=EXCLUDED.title, updated_at=now(),
       draft_on=COALESCE(signoff_packs.draft_on, EXCLUDED.draft_on),
       send_on=CASE WHEN signoff_packs.status IN ('approved','sending','done') THEN signoff_packs.send_on ELSE EXCLUDED.send_on END
     RETURNING *`, [kind, period, title, sched.draft_on, sched.send_on]);
  if (['done', 'sending'].includes(pack0.status)) return { pack: pack0, skipped: 'already ' + pack0.status };

  let built;
  try {
    built = await mod.build(db, pack0, ctx);
  } catch (e) {
    const { rows: [p] } = await db.query(
      `UPDATE signoff_packs SET status = CASE WHEN status IN ('approved','held') THEN status ELSE 'failed' END,
              error=$2, updated_at=now() WHERE id=$1 RETURNING *`, [pack0.id, String(e.message).slice(0, 500)]);
    console.error(`[signoff] ${kind} ${period} failed to prepare: ${e.message}`);
    return { pack: p, error: e.message };
  }
  const fp = built.fingerprint;            // { hash, detail }
  const wasTicked = pack0.status === 'approved' || pack0.status === 'held';
  let status = 'ready', held = null;
  if (wasTicked) {
    if (fp.hash === pack0.approved_fingerprint) status = 'approved';
    else { status = 'held'; held = mod.diff(pack0.approved_detail || {}, fp.detail || {}); }
  }
  const { rows: [pack] } = await db.query(
    `UPDATE signoff_packs SET status=$2, summary_json=$3, checks_json=$4, files=$5, fingerprint=$6,
            held_reason=$7, error=NULL, updated_at=now() WHERE id=$1 RETURNING *`,
    [pack0.id, status, JSON.stringify(built.summary || {}), JSON.stringify(built.checks || []),
     JSON.stringify(built.files || []), fp.hash, held ? JSON.stringify(held) : null]);

  const headline = mod.headline(pack);
  await upsertTask(db, pack, headline);
  const out = { pack, headline };
  if (status === 'held' && pack0.status !== 'held') {
    out.message = await tellToby(db, pack, 'held', heldText(mod, pack, held), ctx);
  } else if (status === 'ready' && !pack.notified_at && !ctx.quiet) {
    const when = pack.send_on ? ' ' + (mod.whenText ? mod.whenText(pack) : `It goes out on ${niceDate(ymdOfDate(pack.send_on))} if you tick it.`) : '';
    const text = `${headline}${when} Check and approve: ${packLink(pack)}`;
    out.message = await tellToby(db, pack, 'ready', text, ctx);
    if (!ctx.dryRun) await db.query('UPDATE signoff_packs SET notified_at=$2 WHERE id=$1', [pack.id, now]);
  }
  return out;
}
function heldText(mod, pack, held) {
  return `${pack.title}: NOT SENT. It changed after you ticked it. ${mod.diffText(held)} Look again and tick it again: ${packLink(pack)}`;
}

/**
 * The tick. Records who and when, locks the fingerprint of the content AS IT IS NOW
 * (recomputed here, not the one from the last build), and sets the send time.
 */
async function approvePack(db, id, staffId, ctx = {}) {
  const pack = await loadPack(db, id);
  if (!pack) { const e = new Error('Pack not found'); e.status = 404; throw e; }
  if (!['ready', 'held'].includes(pack.status)) {
    const e = new Error(`This pack is "${pack.status}"; only a pack that is waiting for a tick can be ticked.`); e.status = 409; throw e;
  }
  const blocking = (pack.checks_json || []).filter(c => c.blocking && c.result === 'fail');
  if (blocking.length) {
    const e = new Error('This pack cannot be ticked yet: ' + blocking.map(c => c.label).join('; ')); e.status = 409; throw e;
  }
  const mod = KINDS[pack.kind]();
  const fp = await mod.fingerprint(db, pack, ctx);
  if (fp.hash !== pack.fingerprint && !ctx.acceptChanged) {
    // What is on the screen is older than the data: rebuild so the tick covers what was seen.
    const e = new Error('The figures changed since this pack was prepared. It has been refreshed: check it again, then tick.');
    e.status = 409; e.code = 'stale';
    await preparePack(db, pack.kind, pack.period, { ...ctx, quiet: true });
    throw e;
  }
  const dates = await getDates(db);
  const options = { ...(pack.options || {}), ...(ctx.options || {}) };
  if (pack.kind === 'payroll' && options.email_bureau !== true) options.email_bureau = false;
  const { rows: [p] } = await db.query(
    `UPDATE signoff_packs SET status='approved', approved_by=$2, approved_at=$3, approved_fingerprint=$4,
            approved_detail=$5, options=$6, held_reason=NULL,
            send_at = ((send_on::text || ' ' || $7)::timestamp AT TIME ZONE 'Europe/London'), updated_at=now()
      WHERE id=$1 AND status IN ('ready','held') RETURNING *`,
    [id, staffId, ctx.now || new Date(), fp.hash, JSON.stringify(fp.detail || {}), JSON.stringify(options), dates.send_time]);
  if (!p) { const e = new Error('Someone else changed this pack; reload.'); e.status = 409; throw e; }
  if (typeof mod.onApprove === 'function') await mod.onApprove(db, p, ctx);
  return p;
}
/** Take the tick back (before it has gone). */
async function withdrawTick(db, id) {
  const { rows: [p] } = await db.query(
    `UPDATE signoff_packs SET status='ready', approved_by=NULL, approved_at=NULL, approved_fingerprint=NULL,
            approved_detail=NULL, send_at=NULL, held_reason=NULL, updated_at=now()
      WHERE id=$1 AND status IN ('approved','held') AND sent_at IS NULL RETURNING *`, [id]);
  if (!p) { const e = new Error('Only a ticked pack that has not gone out can have its tick taken back.'); e.status = 409; throw e; }
  return p;
}

// ── the scheduler (called by the automation runner every 5 minutes) ─────────
/** Which packs should exist today. */
async function duePacks(db, today, dates) {
  const { y, m, d } = parseYmd(today);
  const out = [];
  if (d >= dates.invoices.draft_dom) { const n = nextMonth(y, m); out.push({ kind: 'invoices', period: `${n.y}-${pad(n.m)}` }); }
  if (d >= dates.newsletter.draft_dom) out.push({ kind: 'newsletter', period: `${y}-${pad(m)}` });
  if (d >= dates.payroll.draft_dom) out.push({ kind: 'payroll', period: `${y}-${pad(m)}` });
  try {
    const { rows } = await db.query(
      `SELECT id, funding_eligible_date FROM funding_terms
        WHERE funding_eligible_date IS NOT NULL AND COALESCE(is_archived,false)=false
          AND funding_eligible_date >= $1::date AND funding_eligible_date <= ($1::date + interval '40 days')`, [today]);
    for (const t of rows) {
      const h = ymdOfDate(t.funding_eligible_date);
      if (today >= workingDaysBefore(h, dates.funding_headcount.draft_working_days_before)) out.push({ kind: 'funding_headcount', period: `term-${t.id}` });
    }
  } catch (e) { if (e.code !== '42P01' && e.code !== '42703') throw e; }
  // b675: the Payroll file for Paycheck, from its cut-off day (settings.payroll_cutoff_day) to the end of that month.
  try {
    const cut = await require('../payroll-file').cutoffFor(db, `${y}-${pad(m)}`);
    if (today >= (cut.submit_on || cut.to)) out.push({ kind: 'payroll_file', period: `${y}-${pad(m)}` });   // b760: the day the file is due
  } catch (e) { console.error('[signoff] payroll file cut-off:', e.message); }
  return out;
}

async function sendPack(db, pack, ctx) {
  const mod = KINDS[pack.kind]();
  // Guard 3 — one send per pack, ever. Only the caller that flips approved → sending goes on.
  const { rows: [claimed] } = await db.query(
    `UPDATE signoff_packs SET status='sending', updated_at=now()
      WHERE id=$1 AND status='approved' AND sent_at IS NULL RETURNING *`, [pack.id]);
  if (!claimed) return { skipped: 'not claimable' };
  let result, status = 'done';
  try {
    const sender = (ctx.senders && ctx.senders[pack.kind]) || mod.send;
    result = await sender(db, claimed, ctx);
    if (!result || result.ok === false) status = 'failed';
  } catch (e) { result = { ok: false, error: String(e.message).slice(0, 300) }; status = 'failed'; }
  // sent_at is stamped on failure too: a half-sent pack must never be sent again by itself.
  const { rows: [p] } = await db.query(
    `UPDATE signoff_packs SET status=$2, sent_at=$3, sent_result=$4, error=$5, updated_at=now() WHERE id=$1 RETURNING *`,
    [pack.id, status, ctx.now || new Date(), JSON.stringify(result || {}), status === 'failed' ? (result && result.error) || 'send failed' : null]);
  if (status === 'done') {
    await closeTask(db, p, 'Sent by the sign-off autopilot.');
    await tellToby(db, p, 'sent', `${p.title}: ${mod.sentText(p, result)}`, ctx);
  } else {
    await tellToby(db, p, 'failed', `${p.title}: the send did NOT complete (${(result && result.error) || 'see the pack'}). Wren will not try again by itself. ${packLink(p)}`, ctx);
  }
  return { pack: p, result };
}

/**
 * One pass: draft what is due, remind about what is unticked, send what is ticked and due.
 * ctx: { now, dryRun, senders, telegram, only:[kinds], log }
 */
async function schedulerTick(db, ctx = {}) {
  const now = ctx.now || new Date();
  const today = londonYmd(now);
  const report = { today, drafted: [], reminded: [], sent: [], held: [], waiting: [], skipped: [] };
  let dates, sw;
  try { dates = await getDates(db); sw = await getSwitches(db); await db.query('SELECT 1 FROM signoff_packs LIMIT 1'); }
  catch (e) { if (e.code === '42P01') return { ...report, note: 'b666 migration not applied' }; throw e; }
  const only = k => !ctx.only || ctx.only.includes(k);
  const mine = p => only(p.kind) && (typeof ctx.filter !== 'function' || ctx.filter(p));   // ctx.filter: tests keep to their own packs

  // 1. Draft
  for (const due of await duePacks(db, today, dates)) {
    if (!only(due.kind)) continue;
    if (!sw[due.kind]) { report.skipped.push({ ...due, why: 'switch off' }); continue; }
    const have = await findPack(db, due.kind, due.period);
    if (have && !['preparing', 'failed'].includes(have.status)) continue;          // already drafted
    if (have && have.status === 'failed' && londonYmd(new Date(have.updated_at)) === today && !ctx.retryFailed) continue; // one try a day
    const r = await preparePack(db, due.kind, due.period, ctx);
    report.drafted.push({ kind: due.kind, period: due.period, id: r.pack.id, status: r.pack.status });
  }

  // 2. Remind (unticked) — and say so on the day
  const { rows: waiting } = await db.query(
    `SELECT * FROM signoff_packs WHERE status IN ('ready','held') AND send_on IS NOT NULL AND sent_at IS NULL ORDER BY send_on, id`);
  for (const p of waiting) {
    if (!mine(p)) continue;
    if (report.drafted.some(d => d.id === p.id)) continue;      // told "it's ready" a moment ago
    const sendOn = ymdOfDate(p.send_on), left = daysBetween(today, sendOn);
    const rem = p.reminders || {};
    const set = {};
    if (left > 0) {
      const hit = REMIND_MARKS.filter(mk => left <= mk);
      if (hit.length) {
        const mark = Math.min(...hit);
        const readyToday = p.notified_at && londonYmd(new Date(p.notified_at)) === today;
        if (!rem['t' + mark] && !readyToday) {
          const text = `${p.title}: still waiting for your tick. It goes out in ${left} day${left === 1 ? '' : 's'} (${niceDate(sendOn)}) only if you tick it. ${packLink(p)}`;
          await tellToby(db, p, 't' + mark, text, ctx);
          report.reminded.push({ id: p.id, mark: 't' + mark, days_left: left });
        }
        hit.forEach(mk => { if (!rem['t' + mk]) set['t' + mk] = now.toISOString(); });
      }
    } else if (!rem.day) {
      const sendAt = await sendMoment(db, sendOn, dates.send_time);
      if (now >= sendAt) {
        const text = `${p.title}: not sent: waiting for your tick. ${p.status === 'held' ? 'It changed after you ticked it. ' : ''}Tick it and it goes straight away. ${packLink(p)}`;
        await tellToby(db, p, 'day', text, ctx);
        report.waiting.push({ id: p.id });
        set.day = now.toISOString();
      }
    }
    if (Object.keys(set).length && !ctx.dryRun) {
      await db.query(`UPDATE signoff_packs SET reminders = COALESCE(reminders,'{}'::jsonb) || $2::jsonb WHERE id=$1`, [p.id, JSON.stringify(set)]);
    }
  }

  // 3. Send (ticked and due)
  const { rows: due } = await db.query(
    `SELECT * FROM signoff_packs WHERE status='approved' AND sent_at IS NULL AND send_at IS NOT NULL AND send_at <= $1 ORDER BY send_at, id`, [now]);
  for (const p of due) {
    if (!mine(p)) continue;
    if (!sw.autosend) {                                                             // guard 4
      report.skipped.push({ id: p.id, why: 'signoff_autosend_enabled is off' });
      if (!(p.reminders || {}).autosend_off) {
        await tellToby(db, p, 'autosend_off', `${p.title}: ticked and due, but automatic sending is switched off, so nothing went. Switch it on (Ready to sign off → Switches) or send it yourself. ${packLink(p)}`, ctx);
        if (!ctx.dryRun) await db.query(`UPDATE signoff_packs SET reminders = COALESCE(reminders,'{}'::jsonb) || $2::jsonb WHERE id=$1`, [p.id, JSON.stringify({ autosend_off: now.toISOString() })]);
      }
      continue;
    }
    const mod = KINDS[p.kind]();
    const fp = await mod.fingerprint(db, p, ctx);                                   // guard 1
    if (fp.hash !== p.approved_fingerprint) {
      const held = mod.diff(p.approved_detail || {}, fp.detail || {});
      const { rows: [hp] } = await db.query(
        `UPDATE signoff_packs SET status='held', held_reason=$2, fingerprint=$3, updated_at=now()
          WHERE id=$1 AND status='approved' AND sent_at IS NULL RETURNING *`, [p.id, JSON.stringify(held), fp.hash]);
      if (hp) { await tellToby(db, hp, 'held', heldText(mod, hp, held), ctx); report.held.push({ id: p.id, changed: held }); }
      continue;
    }
    if (ctx.dryRun) { report.sent.push({ id: p.id, dry_run: true }); continue; }
    const r = await sendPack(db, p, ctx);
    if (r.pack) report.sent.push({ id: p.id, status: r.pack.status, result: r.result });
  }
  return report;
}
async function sendMoment(db, ymd, time) {
  const { rows } = await db.query(`SELECT (($1::text || ' ' || $2)::timestamp AT TIME ZONE 'Europe/London') AS t`, [ymd, time]);
  return new Date(rows[0].t);
}

module.exports = {
  KINDS, KIND_SWITCH, DEFAULT_DATES,
  sha, gbp, signedGbp, pad, londonYmd, parseYmd, ymdOf, ymdOfDate, addDays, daysBetween, isWeekend, workingDaysBefore,
  nextMonth, prevMonth, periodLabel, niceDate,
  getSetting, setSetting, isOn, getDates, ownerIds, getSwitches, isDev, packLink,
  routeHandler, callRoute, staffUser,
  loadPack, findPack, preparePack, approvePack, withdrawTick, sendPack, schedulerTick, duePacks, tellToby, flaggedCount,
  upsertTask,   // b669: exported for scripts/b669/rhythm-test.js (the one-task-per-pack proof)
};
