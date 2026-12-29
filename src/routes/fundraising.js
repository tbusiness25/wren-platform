'use strict';
const express = require('express');
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { hasRole } = require('../middleware/auth');
const { requireParentIdentity, parentEmailOf } = require('../lib/parent-identity');
const F = require('../lib/fundraising');

const wrap = fn => (req, res) => fn(req, res).catch(e => {
  if (e && (e.code === '42P01' || e.code === '42703')) return res.status(503).json({ error: 'not_ready' });
  if (e && e.code === '23505' && /one_live/.test(e.constraint || '')) return res.status(409).json({ error: 'Another appeal is already open. Close it first.' });
  if (e && e.status) return res.status(e.status).json({ error: e.message });
  console.error('fundraising:', e.message);
  res.status(500).json({ error: 'Something went wrong' });
});
const bad = (status, message) => Object.assign(new Error(message), { status });
const intId = v => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 && String(n) === String(v) ? n : null; };
const isOwner = u => Number(u && u.id) === 1;

// ═══ staff ═══════════════════════════════════════════════════════════════════════════════════════════
const staffRouter = express.Router();
staffRouter.use(authenticate);
staffRouter.use((req, res, next) => {
  if (!hasRole(req.user, 'manager', 'admin', 'owner')) return res.status(403).json({ error: 'Managers only.' });
  next();
});

function appealOut(a) {
  return {
    id: a.id, title: a.title, menu_label: a.menu_label, partner: a.partner, why: a.why,
    why_approved: !!a.why_approved_at, why_approved_at: a.why_approved_at,
    starts_on: F.ymd(a.starts_on), ends_on: F.ymd(a.ends_on),
    dropoff_place: a.dropoff_place, dropoff_times: a.dropoff_times, dropoff_last_date: F.ymd(a.dropoff_last_date),
    item_rules: a.item_rules, giving_url: a.giving_url, giving_label: a.giving_label,
    match_on: a.match_on, match_cap_pence: a.match_cap_pence, match_ends_on: F.ymd(a.match_ends_on), match_wording: a.match_wording,
    status: a.status, published_at: a.published_at, closed_at: a.closed_at,
  };
}
async function loadAppeal(db, id) {
  const n = intId(id);
  if (!n) throw bad(404, 'Not found');
  const { rows } = await db.query('SELECT * FROM fundraising_appeals WHERE id = $1', [n]);
  if (!rows[0]) throw bad(404, 'Not found');
  return rows[0];
}
async function fullAppeal(db, a) {
  const [t, lines, needCount] = await Promise.all([
    F.totals(db, a),
    db.query(`SELECT g.id, g.kind, g.need_id, g.category, g.age_band, g.quantity, g.amount_pence, g.method, g.given_on, g.note,
                     g.created_at, (g.voided_at IS NOT NULL) AS voided, n.label AS need_label
                FROM fundraising_gifts g LEFT JOIN fundraising_needs n ON n.id = g.need_id
               WHERE g.appeal_id = $1 AND g.kind IN ('items','money') ORDER BY g.given_on DESC, g.id DESC LIMIT 500`, [a.id]),
    db.query('SELECT count(*)::int AS n FROM fundraising_needs WHERE appeal_id = $1 AND archived_at IS NULL', [a.id]),
  ]);
  return {
    appeal: appealOut(a), clock: F.clock(a), totals: t,
    lines: lines.rows.map(r => ({ ...r, given_on: F.ymd(r.given_on) })),
    blockers: a.status === 'draft' ? F.publishBlockers(a, needCount.rows[0].n) : [],
    suggested_match_wording: F.suggestedMatchWording(a),
    showing_to_families: F.showing(a),
    // the "paid" line is typed only after the match has finished, when the families' total is final
    match_last_day: F.ymd(a.match_ends_on || a.ends_on),
    match_can_be_recorded: !!(a.match_on && a.status !== 'draft' && (!(a.match_ends_on || a.ends_on) || F.todayLondon() > F.ymd(a.match_ends_on || a.ends_on))),
  };
}

staffRouter.get('/meta', (req, res) => {
  res.json({ categories: F.CATEGORIES, age_bands: F.AGE_BANDS, methods: F.METHODS, default_item_rules: F.DEFAULT_ITEM_RULES, is_owner: isOwner(req.user) });
});

/** The Roost dashboard card: days left, items against target, money and match so far, pledges to expect. */
staffRouter.get('/summary', wrap(async (req, res) => {
  const db = getPool();
  const a = await F.liveAppeal(db);
  if (!a) {
    const d = await db.query(`SELECT count(*)::int AS n FROM fundraising_appeals WHERE status = 'draft'`);
    return res.json({ live: null, drafts: d.rows[0].n });
  }
  const t = await F.totals(db, a), c = F.clock(a);
  res.json({ live: {
    id: a.id, title: a.title, partner: a.partner, ends_on: F.ymd(a.ends_on), days_left: c.days_left, ended: c.ended, not_started: c.not_started,
    items_received: t.items_received, items_target: t.items_target, items_pledged: t.items_pledged, pledging_families: t.pledging_families,
    money_pence: t.money_pence, match_on: t.match_on, match_pence: t.match_pence, match_cap_pence: t.match_cap_pence,
    match_paid: !!t.match_paid, match_to_pay: !!(t.match_on && c.ended && t.match_pence > 0 && !t.match_paid),
    categories: t.categories.map(k => ({ key: k.key, label: k.label, received: k.received, target: k.target, pledged: k.pledged })),
  } });
}));

staffRouter.get('/appeals', wrap(async (req, res) => {
  const db = getPool();
  const { rows } = await db.query(`SELECT * FROM fundraising_appeals ORDER BY (status = 'live') DESC, (status = 'draft') DESC, coalesce(ends_on, created_at::date) DESC, id DESC`);
  const out = [];
  for (const a of rows) {
    const t = await F.totals(db, a);
    out.push({ ...appealOut(a), clock: F.clock(a), items_received: t.items_received, items_target: t.items_target, items_pledged: t.items_pledged,
      money_pence: t.money_pence, match_pence: t.match_pence, match_paid: !!t.match_paid });
  }
  res.json({ appeals: out });
}));

/** The fields an edit may carry, cleaned. Throws 400 on anything malformed. */
function readFields(b, cur) {
  const set = {};
  const text = (k, max) => { if (b[k] !== undefined) set[k] = F.clean(b[k], max); };
  const date = k => { if (b[k] !== undefined) { if (b[k] === null || b[k] === '') set[k] = null; else if (F.isDate(b[k])) set[k] = b[k]; else throw bad(400, 'That date is not a date.'); } };
  text('title', 200); text('menu_label', 40); text('partner', 200); text('why', 4000);
  text('dropoff_place', 300); text('dropoff_times', 300); text('item_rules', 1000); text('giving_label', 120); text('match_wording', 2000);
  date('starts_on'); date('ends_on'); date('dropoff_last_date'); date('match_ends_on');
  if (b.giving_url !== undefined) {
    const u = F.httpsUrl(b.giving_url);
    if (u === undefined) throw bad(400, 'The giving link must be a full https:// address.');
    set.giving_url = u;
  }
  if (b.match_on !== undefined) set.match_on = b.match_on === true;
  if (b.match_cap !== undefined) {
    if (b.match_cap === null || b.match_cap === '') set.match_cap_pence = null;
    else { const p = F.toPence(b.match_cap); if (!Number.isFinite(p) || p <= 0) throw bad(400, 'The cap must be an amount in pounds.'); set.match_cap_pence = p; }
  }
  if (set.title === null) throw bad(400, 'An appeal needs a title.');
  if (set.menu_label === null) delete set.menu_label;
  const s = set.starts_on !== undefined ? set.starts_on : F.ymd(cur && cur.starts_on);
  const e = set.ends_on !== undefined ? set.ends_on : F.ymd(cur && cur.ends_on);
  if (s && e && e < s) throw bad(400, 'The end date is before the start date.');
  return set;
}

staffRouter.post('/appeals', wrap(async (req, res) => {
  const b = req.body || {}, db = getPool();
  const set = readFields(b, null);
  if (!set.title) throw bad(400, 'An appeal needs a title.');
  if (set.item_rules === undefined) set.item_rules = F.DEFAULT_ITEM_RULES;
  // the owner writing the words is the owner approving them
  const cols = Object.keys(set), vals = cols.map(k => set[k]);
  cols.push('created_by'); vals.push(req.user.id);
  if (set.why && isOwner(req.user)) { cols.push('why_approved_by', 'why_approved_at'); vals.push(req.user.id, new Date()); }
  const { rows } = await db.query(`INSERT INTO fundraising_appeals (${cols.join(', ')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING *`, vals);
  const a = rows[0];
  if (b.template === 'christmas') {
    let i = 0;
    for (const [category, age, label] of F.CHRISTMAS_NEEDS) {
      await db.query('INSERT INTO fundraising_needs (appeal_id, category, age_band, label, sort) VALUES ($1, $2, $3, $4, $5)', [a.id, category, age, label, (i += 10)]);
    }
  }
  res.status(201).json(await fullAppeal(db, a));
}));

staffRouter.get('/appeals/:id', wrap(async (req, res) => {
  const db = getPool();
  res.json(await fullAppeal(db, await loadAppeal(db, req.params.id)));
}));

const MATCH_FIELDS = ['match_on', 'match_cap_pence', 'match_ends_on', 'match_wording'];
staffRouter.put('/appeals/:id', wrap(async (req, res) => {
  const db = getPool();
  const a = await loadAppeal(db, req.params.id);
  if (a.status === 'closed') throw bad(409, 'This appeal is closed.');
  const set = readFields(req.body || {}, a);
  const DATES = new Set(['starts_on', 'ends_on', 'dropoff_last_date', 'match_ends_on']);
  const same = (k) => { const was = DATES.has(k) ? F.ymd(a[k]) : a[k]; return (was == null ? null : was) === (set[k] == null ? null : set[k]); };
  Object.keys(set).forEach(k => { if (same(k)) delete set[k]; });
  if (a.status === 'live') {
    // the cap, the end date and the wording were promised to families when the appeal opened
    if (MATCH_FIELDS.some(k => k in set)) throw bad(409, 'The match cannot be changed while the appeal is open: its cap, end date and wording were promised to families.');
    if ('why' in set && !isOwner(req.user)) throw bad(409, 'Families can already read the “why”. Only the owner can change it while the appeal is open.');
    if ('starts_on' in set) throw bad(409, 'The start date cannot be changed while the appeal is open.');
    if (('title' in set && !set.title) || ('why' in set && !set.why) || ('ends_on' in set && !set.ends_on)) throw bad(400, 'That cannot be left empty while the appeal is open.');
    // the match is fixed, and the giving link is what makes it possible
    if (a.match_on && 'giving_url' in set && !set.giving_url) throw bad(409, 'The match is on, so the giving link cannot be removed.');
  }
  const cols = Object.keys(set);
  if (!cols.length) return res.json(await fullAppeal(db, a));
  const vals = cols.map(k => set[k]);
  let extra = '';
  if ('why' in set) {
    // new words need the owner's yes again (the owner changing them is that yes)
    if (isOwner(req.user) && set.why) { extra = `, why_approved_by = ${Number(req.user.id)}, why_approved_at = now()`; }
    else extra = ', why_approved_by = NULL, why_approved_at = NULL';
  }
  const { rows } = await db.query(`UPDATE fundraising_appeals SET ${cols.map((k, i) => `${k} = $${i + 1}`).join(', ')}${extra}, updated_at = now()
     WHERE id = $${cols.length + 1} RETURNING *`, [...vals, a.id]);
  res.json(await fullAppeal(db, rows[0]));
}));

staffRouter.post('/appeals/:id/approve-why', wrap(async (req, res) => {
  if (!isOwner(req.user)) throw bad(403, 'Only the owner can approve the “why”.');
  const db = getPool();
  const a = await loadAppeal(db, req.params.id);
  if (!F.clean(a.why, 4000)) throw bad(400, 'There are no words to approve yet.');
  // approve exactly the words that were on screen: a change made meanwhile is not approved by this click
  if (typeof (req.body || {}).why === 'string' && F.clean(req.body.why, 4000) !== a.why) throw bad(409, 'The words have changed since you opened them. Read them again.');
  const { rows } = await db.query(`UPDATE fundraising_appeals SET why_approved_by = $2, why_approved_at = now(), updated_at = now() WHERE id = $1 RETURNING *`, [a.id, req.user.id]);
  res.json(await fullAppeal(db, rows[0]));
}));

staffRouter.post('/appeals/:id/publish', wrap(async (req, res) => {
  const db = getPool();
  const a = await loadAppeal(db, req.params.id);
  if (a.status !== 'draft') throw bad(409, a.status === 'live' ? 'This appeal is already open.' : 'This appeal is closed.');
  const n = (await db.query('SELECT count(*)::int AS n FROM fundraising_needs WHERE appeal_id = $1 AND archived_at IS NULL', [a.id])).rows[0].n;
  const why = F.publishBlockers(a, n);
  if (why.length) return res.status(409).json({ error: 'Not ready to open yet.', blockers: why });
  const { rows } = await db.query(`UPDATE fundraising_appeals SET status = 'live', published_at = now(), published_by = $2, updated_at = now()
     WHERE id = $1 AND status = 'draft' RETURNING *`, [a.id, req.user.id]);
  if (!rows[0]) throw bad(409, 'This appeal is already open.');
  res.json(await fullAppeal(db, rows[0]));
}));

staffRouter.post('/appeals/:id/close', wrap(async (req, res) => {
  const db = getPool();
  const a = await loadAppeal(db, req.params.id);
  if (a.status === 'closed') return res.json(await fullAppeal(db, a));
  const { rows } = await db.query(`UPDATE fundraising_appeals SET status = 'closed', closed_at = now(), closed_by = $2, updated_at = now() WHERE id = $1 RETURNING *`, [a.id, req.user.id]);
  // the pledges stay as counts; who made them is no longer needed
  const wiped = await db.query(`UPDATE fundraising_gifts SET parent_email = NULL WHERE appeal_id = $1 AND kind = 'pledge' AND parent_email IS NOT NULL`, [a.id]);
  res.json({ ...(await fullAppeal(db, rows[0])), pledger_addresses_blanked: wiped.rowCount });
}));

// ── what's needed ──
function readNeed(b, cur) {
  const n = {};
  if (b.category !== undefined || !cur) { if (!F.CAT.has(b.category)) throw bad(400, 'Pick a category.'); n.category = b.category; }
  if (b.age_band !== undefined || !cur) { const k = b.age_band || 'any'; if (!F.AGE.has(k)) throw bad(400, 'Pick an age band.'); n.age_band = k; }
  if (b.label !== undefined || !cur) { n.label = F.clean(b.label, 120); if (!n.label) throw bad(400, 'Say what is needed.'); }
  if (b.target !== undefined) {
    if (b.target === null || b.target === '') n.target_count = null;
    else { const t = parseInt(b.target, 10); if (!Number.isInteger(t) || t < 1 || t > 100000 || String(t) !== String(b.target).trim()) throw bad(400, 'The target is a whole number.'); n.target_count = t; }
  }
  if (b.note !== undefined) n.note = F.clean(b.note, 300);
  if (b.sort !== undefined && Number.isInteger(b.sort)) n.sort = b.sort;
  return n;
}
staffRouter.post('/appeals/:id/needs', wrap(async (req, res) => {
  const db = getPool();
  const a = await loadAppeal(db, req.params.id);
  if (a.status === 'closed') throw bad(409, 'This appeal is closed.');
  const n = readNeed(req.body || {}, null);
  if (n.sort === undefined) n.sort = (await db.query('SELECT coalesce(max(sort), 0) + 10 AS s FROM fundraising_needs WHERE appeal_id = $1', [a.id])).rows[0].s;
  const cols = Object.keys(n);
  await db.query(`INSERT INTO fundraising_needs (appeal_id, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, i) => '$' + (i + 2)).join(', ')})`, [a.id, ...cols.map(k => n[k])]);
  res.status(201).json(await fullAppeal(db, a));
}));
async function loadNeed(db, id) {
  const n = intId(id); if (!n) throw bad(404, 'Not found');
  const { rows } = await db.query('SELECT * FROM fundraising_needs WHERE id = $1 AND archived_at IS NULL', [n]);
  if (!rows[0]) throw bad(404, 'Not found');
  return rows[0];
}
staffRouter.put('/needs/:id', wrap(async (req, res) => {
  const db = getPool();
  const cur = await loadNeed(db, req.params.id);
  const a = await loadAppeal(db, cur.appeal_id);
  if (a.status === 'closed') throw bad(409, 'This appeal is closed.');
  const n = readNeed(req.body || {}, cur);
  const cols = Object.keys(n);
  if (cols.length) await db.query(`UPDATE fundraising_needs SET ${cols.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${cols.length + 1}`, [...cols.map(k => n[k]), cur.id]);
  res.json(await fullAppeal(db, a));
}));
staffRouter.delete('/needs/:id', wrap(async (req, res) => {
  const db = getPool();
  const cur = await loadNeed(db, req.params.id);
  const a = await loadAppeal(db, cur.appeal_id);
  if (a.status === 'closed') throw bad(409, 'This appeal is closed.');
  await db.query('UPDATE fundraising_needs SET archived_at = now() WHERE id = $1', [cur.id]);   // kept: lines already logged against it still count
  res.json(await fullAppeal(db, a));
}));

// ── what has come in ──
staffRouter.post('/appeals/:id/gifts', wrap(async (req, res) => {
  const db = getPool(), b = req.body || {};
  const a = await loadAppeal(db, req.params.id);
  if (a.status === 'draft') throw bad(409, 'Open the appeal before logging what comes in.');
  const given = b.given_on === undefined || b.given_on === '' ? F.todayLondon() : b.given_on;
  if (!F.isDate(given) || given > F.todayLondon()) throw bad(400, 'The date must be today or earlier.');
  const note = F.clean(b.note, 200);
  if (b.kind === 'money') {
    const p = F.toPence(b.amount);
    if (!Number.isFinite(p) || p <= 0) throw bad(400, 'Type the amount in pounds.');
    const method = b.method || 'giving_page';
    if (!F.METHOD.has(method)) throw bad(400, 'Pick how it was given.');
    await db.query(`INSERT INTO fundraising_gifts (appeal_id, kind, amount_pence, method, given_on, note, logged_by) VALUES ($1, 'money', $2, $3, $4, $5, $6)`,
      [a.id, p, method, given, note, req.user.id]);
  } else if (b.kind === 'items') {
    const q = parseInt(b.quantity, 10);
    if (!Number.isInteger(q) || q < 1 || q > 10000 || String(q) !== String(b.quantity).trim()) throw bad(400, 'How many? A whole number.');
    let need = null, category = b.category, age = b.age_band || 'any';
    if (b.need_id != null && b.need_id !== '') {
      const nid = intId(b.need_id);
      need = nid && (await db.query('SELECT * FROM fundraising_needs WHERE id = $1 AND appeal_id = $2', [nid, a.id])).rows[0];
      if (!need) throw bad(400, 'That is not on this appeal’s list.');
      category = need.category; age = need.age_band;
    }
    if (!F.CAT.has(category)) throw bad(400, 'Pick a category.');
    if (!F.AGE.has(age)) throw bad(400, 'Pick an age band.');
    await db.query(`INSERT INTO fundraising_gifts (appeal_id, kind, need_id, category, age_band, quantity, given_on, note, logged_by) VALUES ($1, 'items', $2, $3, $4, $5, $6, $7, $8)`,
      [a.id, need ? need.id : null, category, age, q, given, note, req.user.id]);
  } else throw bad(400, 'Log items or money.');
  res.status(201).json(await fullAppeal(db, a));
}));
staffRouter.post('/gifts/:id/void', wrap(async (req, res) => {
  const db = getPool();
  const id = intId(req.params.id); if (!id) throw bad(404, 'Not found');
  const { rows } = await db.query(`UPDATE fundraising_gifts SET voided_at = now(), voided_by = $2 WHERE id = $1 AND voided_at IS NULL AND kind IN ('items','money') RETURNING appeal_id`, [id, req.user.id]);
  if (!rows[0]) throw bad(404, 'Not found');
  res.json(await fullAppeal(db, await loadAppeal(db, rows[0].appeal_id)));
}));

/** Who said they will bring something. Managers only, asked for on purpose; never sent to a family. */
staffRouter.get('/appeals/:id/pledges', wrap(async (req, res) => {
  const db = getPool();
  const a = await loadAppeal(db, req.params.id);
  const { rows } = await db.query(`SELECT g.id, g.category, g.age_band, g.quantity, g.created_at, g.parent_email, n.label AS need_label
      FROM fundraising_gifts g LEFT JOIN fundraising_needs n ON n.id = g.need_id
     WHERE g.appeal_id = $1 AND g.kind = 'pledge' AND g.voided_at IS NULL ORDER BY g.created_at DESC`, [a.id]);
  res.set('Cache-Control', 'no-store');
  res.json({ pledges: rows.map(r => ({ id: r.id, category: r.category, category_label: (F.CAT.get(r.category) || {}).label, age_band: r.age_band, quantity: r.quantity,
    need_label: r.need_label, on: F.ymd(r.created_at), who: r.parent_email })) });
}));

// ── the match ledger ──
staffRouter.post('/appeals/:id/match-paid', wrap(async (req, res) => {
  const db = getPool(), b = req.body || {};
  const a = await loadAppeal(db, req.params.id);
  if (!a.match_on) throw bad(409, 'This appeal has no match.');
  if (a.status === 'draft') throw bad(409, 'This appeal has not opened.');
  const lastDay = F.ymd(a.match_ends_on || a.ends_on);
  if (lastDay && F.todayLondon() <= lastDay) throw bad(409, 'The match runs until ' + F.niceDate(lastDay) + '. Record the payment after that, when the families’ total is final.');
  if (!F.isDate(b.paid_on) || b.paid_on > F.todayLondon()) throw bad(400, 'The date it was paid: today or earlier.');
  const ref = F.clean(b.paid_ref, 120);
  if (!ref) throw bad(400, 'Type the payment reference from the bank.');
  const t = await F.totals(db, a);
  if (t.match_paid) throw bad(409, 'The match is already recorded as paid.');
  if (t.match_pence <= 0) throw bad(409, 'There is nothing to match yet.');
  await db.query(`INSERT INTO fundraising_match_ledger (appeal_id, families_total_pence, cap_pence, match_pence, paid_on, paid_ref, paid_to, recorded_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [a.id, t.match_base_pence, a.match_cap_pence, t.match_pence, b.paid_on, ref, F.clean(b.paid_to, 200) || a.partner, req.user.id]);
  res.status(201).json(await fullAppeal(db, a));
}));
staffRouter.post('/match-paid/:id/void', wrap(async (req, res) => {
  const db = getPool();
  const id = intId(req.params.id); if (!id) throw bad(404, 'Not found');
  const { rows } = await db.query('UPDATE fundraising_match_ledger SET voided_at = now(), voided_by = $2 WHERE id = $1 AND voided_at IS NULL RETURNING appeal_id', [id, req.user.id]);
  if (!rows[0]) throw bad(404, 'Not found');
  res.json(await fullAppeal(db, await loadAppeal(db, rows[0].appeal_id)));
}));

// ── Shop and support us ──
const SHOP_WHY_OFF = 'easyfundraising only accepts charities or a parents’ fund with its own bank account. Set one up first, then paste its link here.';
staffRouter.get('/shop', wrap(async (req, res) => {
  res.json({ ...(await F.shop(getPool())), why_off: SHOP_WHY_OFF });
}));
staffRouter.put('/shop', wrap(async (req, res) => {
  const db = getPool(), b = req.body || {};
  const put = (k, v) => db.query(`INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [k, v, req.user.id]);
  if (b.link !== undefined) {
    const u = F.httpsUrl(b.link);
    if (u === undefined) throw bad(400, 'The cause link must be a full https:// address.');
    await put('fundraising_shop_link', u || '');
  }
  if (b.cause_name !== undefined) await put('fundraising_shop_cause_name', F.clean(b.cause_name, 120) || '');
  if (b.raised !== undefined) {
    if (b.raised === null || b.raised === '') { await put('fundraising_shop_raised_pence', ''); await put('fundraising_shop_raised_on', ''); }
    else {
      const p = F.toPence(b.raised);
      if (!Number.isFinite(p) || p < 0) throw bad(400, 'Type the figure from the cause dashboard, in pounds.');
      const on = b.raised_on || F.todayLondon();
      if (!F.isDate(on) || on > F.todayLondon()) throw bad(400, 'The date of the figure: today or earlier.');
      await put('fundraising_shop_raised_pence', String(p)); await put('fundraising_shop_raised_on', on);
    }
  }
  res.json({ ...(await F.shop(db)), why_off: SHOP_WHY_OFF });
}));

// ═══ families ════════════════════════════════════════════════════════════════════════════════════════
const familiesRouter = express.Router();
familiesRouter.use(requireParentIdentity);

async function showingAppeal(db) {
  const a = await F.liveAppeal(db);
  return a && F.showing(a) ? a : null;
}
// the switches fail closed: any error is "off"
familiesRouter.get('/switch', async (req, res) => {
  const db = getPool();
  let a = null, s = null;
  try { a = await showingAppeal(db); } catch (_) {}
  try { s = await F.shop(db); } catch (_) {}
  res.set('Cache-Control', 'no-store');
  res.json({ appeal: !!a, label: a ? a.menu_label : null, shop: !!(s && s.on) });
});
familiesRouter.get('/switch/appeal', async (req, res) => {
  try { res.json({ enabled: !!(await showingAppeal(getPool())) }); } catch (_) { res.json({ enabled: false }); }
});
familiesRouter.get('/switch/shop', async (req, res) => {
  try { res.json({ enabled: (await F.shop(getPool())).on }); } catch (_) { res.json({ enabled: false }); }
});

const MAX_OPEN_PLEDGES = 12;       // per parent, per appeal
async function myPledges(db, appealId, email) {
  const { rows } = await db.query(`SELECT g.id, g.category, g.age_band, g.quantity, g.need_id, n.label AS need_label
      FROM fundraising_gifts g LEFT JOIN fundraising_needs n ON n.id = g.need_id
     WHERE g.appeal_id = $1 AND g.kind = 'pledge' AND g.voided_at IS NULL AND lower(g.parent_email) = $2 ORDER BY g.id`, [appealId, email]);
  return rows.map(r => ({ id: r.id, category: r.category, category_label: (F.CAT.get(r.category) || {}).label, age_band: r.age_band,
    age_label: (F.AGE.get(r.age_band) || {}).label, quantity: r.quantity, need_id: r.need_id, need_label: r.need_label }));
}
/** What a family is sent: the appeal's own words, counts and amounts. No names, no addresses but their own pledges. */
async function familyView(db, a, email) {
  const t = await F.totals(db, a), c = F.clock(a);
  return {
    appeal: {
      title: a.title, partner: a.partner, why: a.why_approved_at ? a.why : null,
      starts_on: F.ymd(a.starts_on), ends_on: F.ymd(a.ends_on), days_left: c.days_left, ended: c.ended,
      dropoff_place: a.dropoff_place, dropoff_times: a.dropoff_times, dropoff_last_date: F.ymd(a.dropoff_last_date),
      item_rules: a.item_rules, giving_url: a.giving_url, giving_label: a.giving_label,
      match: a.match_on ? { cap_pence: a.match_cap_pence, ends_on: F.ymd(a.match_ends_on || a.ends_on), wording: a.match_wording } : null,
    },
    categories: t.categories.filter(k => k.needs.length).map(k => ({
      key: k.key, label: k.label, icon: k.icon, hint: k.hint, target: k.target, received: k.received, pledged: k.pledged,
      needs: k.needs.map(n => ({ id: n.id, label: n.label, age_band: n.age_band, age_label: n.age_label, target: n.target, received: n.received, note: n.note })),
    })),
    age_bands: F.AGE_BANDS,
    totals: { items_received: t.items_received, items_target: t.items_target, money_pence: t.money_pence,
      match_pence: a.match_on ? t.match_pence : null, match_left_pence: t.match_left_pence },
    my_pledges: await myPledges(db, a.id, email),
    can_pledge: !c.ended,
  };
}

familiesRouter.get('/appeal', wrap(async (req, res) => {
  const email = parentEmailOf(req);
  if (!email) return res.status(401).json({ error: 'Unauthorised' });
  const db = getPool();
  const a = await showingAppeal(db);
  res.set('Cache-Control', 'no-store');
  if (!a) return res.status(404).json({ error: 'no_appeal' });
  res.json(await familyView(db, a, email));
}));

familiesRouter.post('/pledge', wrap(async (req, res) => {
  const email = parentEmailOf(req);
  if (!email) return res.status(401).json({ error: 'Unauthorised' });
  if (req.parent && req.parent.view_as) return res.status(403).json({ error: 'read_only' });   // a manager looking as this parent reads only
  const db = getPool(), b = req.body || {};
  const a = await showingAppeal(db);
  if (!a) return res.status(404).json({ error: 'no_appeal' });
  if (F.clock(a).ended) return res.status(409).json({ error: 'This appeal has finished.' });
  const q = b.quantity === undefined ? 1 : parseInt(b.quantity, 10);
  if (!Number.isInteger(q) || q < 1 || q > 20) return res.status(400).json({ error: 'How many? Between 1 and 20.' });
  let need = null, category = b.category, age = b.age_band || 'any';
  if (b.need_id != null && b.need_id !== '') {
    const nid = intId(b.need_id);
    need = nid && (await db.query('SELECT * FROM fundraising_needs WHERE id = $1 AND appeal_id = $2 AND archived_at IS NULL', [nid, a.id])).rows[0];
    if (!need) return res.status(400).json({ error: 'That is not on the list.' });
    category = need.category; age = need.age_band;
  }
  if (!F.CAT.has(category)) return res.status(400).json({ error: 'Pick what you will bring.' });
  if (!F.AGE.has(age)) return res.status(400).json({ error: 'Pick an age band.' });
  const open = (await db.query(`SELECT count(*)::int AS n FROM fundraising_gifts WHERE appeal_id = $1 AND kind = 'pledge' AND voided_at IS NULL AND lower(parent_email) = $2`, [a.id, email])).rows[0].n;
  if (open >= MAX_OPEN_PLEDGES) return res.status(409).json({ error: 'That is plenty, thank you. Take one off the list to change it.' });
  await db.query(`INSERT INTO fundraising_gifts (appeal_id, kind, need_id, category, age_band, quantity, parent_email) VALUES ($1, 'pledge', $2, $3, $4, $5, $6)`,
    [a.id, need ? need.id : null, category, age, q, email]);
  res.status(201).json(await familyView(db, a, email));
}));

familiesRouter.post('/pledge/:id/withdraw', wrap(async (req, res) => {
  const email = parentEmailOf(req);
  if (!email) return res.status(401).json({ error: 'Unauthorised' });
  if (req.parent && req.parent.view_as) return res.status(403).json({ error: 'read_only' });
  const db = getPool();
  const id = intId(req.params.id);
  // only ever this parent's own pledge
  const { rows } = id ? await db.query(`UPDATE fundraising_gifts SET voided_at = now() WHERE id = $1 AND kind = 'pledge' AND voided_at IS NULL AND lower(parent_email) = $2 RETURNING appeal_id`, [id, email]) : { rows: [] };
  if (!rows[0]) return res.status(404).json({ error: 'Not found' });
  const a = await showingAppeal(db);
  if (!a || a.id !== rows[0].appeal_id) return res.json({ ok: true });
  res.json(await familyView(db, a, email));
}));

familiesRouter.get('/shop', wrap(async (req, res) => {
  const s = await F.shop(getPool());
  res.set('Cache-Control', 'no-store');
  if (!s.on) return res.status(404).json({ error: 'not_set_up' });
  res.json({ link: s.link, cause_name: s.cause_name, raised_pence: s.raised_pence, raised_on: s.raised_on });
}));

module.exports = { staffRouter, familiesRouter };
