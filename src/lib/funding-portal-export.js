'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// b734 (10 Dec 2026) — portal exports: keep one, list them, and compare one with Wren.
//
// The export is made by the Wren browser extension ("Export the whole portal": a read-only walk of the
// council funding portal). This module stores it (funding_portal_exports) and sets the portal's lists of
// children beside Wren's own claim for a month (src/lib/funding-claims.js — the same figures as
// Money → Funding → Claims, month by month).
//
// READ-ONLY towards everything except its own table. No bill, claim, child or setting is changed.
// Matching a portal row to a Wren child: the portal reference against the child's URN first
// (children.eylog_ref — memory: the funding reports key on the URN), then surname + first name + date
// of birth, done here in memory. Names never leave in the totals-only answer.
// ─────────────────────────────────────────────────────────────────────────────
const FC = require('./funding-claims');

const MAX_PAGES = 2000;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const str = (v, n) => String(v == null ? '' : v).slice(0, n || 300);
const int = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : 0; };

function cleanMeta(m) {
  m = m && typeof m === 'object' ? m : {};
  return {
    portal_host: str(m.portal_host, 200), la_code: m.la_code ? str(m.la_code, 40) : null, la_name: m.la_name ? str(m.la_name, 120) : null,
    started_at: Number(m.started_at) || null, finished_at: Number(m.finished_at) || null, unfinished: m.unfinished === true,
    extension_version: m.extension_version ? str(m.extension_version, 20) : null, run_id: m.run_id ? str(m.run_id, 40) : null,
    failed: Array.isArray(m.failed) ? m.failed.slice(0, 200).map((f) => ({ label: str(f && f.label, 200), why: str(f && f.why, 200) })) : [],
  };
}
const countRows = (pages) => pages.reduce((a, p) => a + (Array.isArray(p && p.blocks) ? p.blocks.reduce((x, b) => x + (Array.isArray(b.rows) ? b.rows.length : Array.isArray(b.pairs) ? b.pairs.length : 0), 0) : 0), 0);

/**
 * Keep an export, whole or in parts. First call: no id → a new row. Later calls: the id → pages are added.
 * The last call carries done:true and the summary.
 */
async function store(db, body, userId) {
  const pages = Array.isArray(body.pages) ? body.pages.filter((p) => p && typeof p === 'object') : [];
  let id = body.id != null ? int(body.id) : null;
  if (!id) {
    const meta = cleanMeta(body.meta);
    const { rows: [row] } = await db.query(
      `INSERT INTO funding_portal_exports (created_by, portal_host, la_code, meta) VALUES ($1, $2, $3, $4::jsonb) RETURNING id`,
      [userId || null, meta.portal_host || null, meta.la_code, JSON.stringify(meta)]);
    id = row.id;
  }
  const { rows: [cur] } = await db.query('SELECT id, pages, complete FROM funding_portal_exports WHERE id = $1', [id]);
  if (!cur) { const e = new Error('No such export.'); e.status = 404; throw e; }
  if (cur.complete) { const e = new Error('That export is already finished.'); e.status = 409; throw e; }
  if (cur.pages + pages.length > MAX_PAGES) { const e = new Error('That export is too big to keep.'); e.status = 413; throw e; }
  if (pages.length) {
    await db.query(
      `UPDATE funding_portal_exports
          SET payload = jsonb_set(payload, '{pages}', COALESCE(payload->'pages', '[]'::jsonb) || $2::jsonb),
              pages = pages + $3, rows = rows + $4
        WHERE id = $1`, [id, JSON.stringify(pages), pages.length, countRows(pages)]);
  }
  if (body.done) {
    await db.query('UPDATE funding_portal_exports SET complete = true, summary = $2::jsonb WHERE id = $1',
      [id, body.summary && typeof body.summary === 'object' ? JSON.stringify(body.summary) : null]);
  }
  const { rows: [out] } = await db.query('SELECT id, pages, rows, complete FROM funding_portal_exports WHERE id = $1', [id]);
  return { id: Number(out.id), pages: out.pages, rows: out.rows, done: out.complete };
}

/** Totals only: the periods table, never a child row. */
function totalsOf(summary) {
  const s = summary && typeof summary === 'object' ? summary : {};
  return {
    periods: Array.isArray(s.periods) ? s.periods.map((p) => ({ key: p.key, area: p.area, period: p.period, label: p.label, groups: p.groups, children: p.children, hours: p.hours, amount: p.amount, split: p.split })) : [],
    totals_shown: Array.isArray(s.totals_shown) ? s.totals_shown.filter((t) => !/child|pupil/i.test(String(t.where || ''))).slice(0, 100) : [],
    children: [], child_rows: int(s.child_rows),
  };
}

async function list(db) {
  const { rows } = await db.query(
    `SELECT e.id, e.created_at, e.created_by, e.portal_host, e.la_code, e.pages, e.rows, e.complete, e.meta->>'la_name' AS la_name,
            e.meta->>'extension_version' AS extension_version, e.summary->'periods' AS periods
       FROM funding_portal_exports e ORDER BY e.created_at DESC LIMIT 60`);
  return rows.map((r) => ({
    id: Number(r.id), created_at: r.created_at, created_by: r.created_by, portal_host: r.portal_host, la_code: r.la_code, la_name: r.la_name,
    pages: r.pages, rows: r.rows, complete: r.complete, extension_version: r.extension_version,
    periods: Array.isArray(r.periods) ? r.periods.map((p) => ({ key: p.key, label: p.label, children: p.children, hours: p.hours, amount: p.amount })) : [],
  }));
}

async function get(db, id, opts = {}) {
  const cols = opts.totalsOnly ? 'id, created_at, portal_host, la_code, pages, rows, complete, meta, summary' : 'id, created_at, created_by, portal_host, la_code, pages, rows, complete, meta, summary, payload';
  const { rows: [r] } = await db.query(`SELECT ${cols} FROM funding_portal_exports WHERE id = $1`, [int(id)]);
  if (!r) return null;
  const meta = Object.assign({}, r.meta || {}, { portal_host: r.portal_host, la_code: r.la_code, pages: r.pages, rows: r.rows, unfinished: !r.complete || !!(r.meta && r.meta.unfinished) });
  if (opts.totalsOnly) { delete meta.failed; return { id: Number(r.id), created_at: r.created_at, totals_only: true, meta, summary: totalsOf(r.summary), pages: [] }; }
  return { id: Number(r.id), created_at: r.created_at, created_by: r.created_by, totals_only: false, meta, summary: r.summary || null, pages: (r.payload && r.payload.pages) || [] };
}

// ── compare with Wren ─────────────────────────────────────────────────────────
const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '');
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
/** A portal date ("03-Feb-2025", "03/02/2025", "2025-02-03") as YYYY-MM-DD, or ''. */
function dateKey(v) {
  const t = String(v || '').trim(); let m;
  if ((m = t.match(/^(\d{4})-(\d{2})-(\d{2})/))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = t.match(/^(\d{1,2})[-\/ .](\d{1,2})[-\/ .](\d{4})$/))) return `${m[3]}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  if ((m = t.match(/^(\d{1,2})[-\/ ]([A-Za-z]{3})[A-Za-z]*[-\/ ](\d{4})$/)) && MONTHS[m[2].toLowerCase()]) return `${m[3]}-${String(MONTHS[m[2].toLowerCase()]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  return '';
}
/** "Surname, First" or "First Surname" → "first|surname" keys, letters only. */
function nameKeys(name) {
  const t = String(name || '');
  if (t.includes(',')) { const [l, f] = t.split(','); return [norm(f) + '|' + norm(l)]; }
  const parts = t.trim().split(/\s+/); if (parts.length < 2) return [];
  return [norm(parts[0]) + '|' + norm(parts[parts.length - 1]), norm(parts.slice(0, -1).join('')) + '|' + norm(parts[parts.length - 1])];
}
const WREN_GROUP_OF_TYPE = { under_2: ['under_2'], two: ['two'], three_four: ['three_four_15', 'three_four_30'], other: ['other'] };
const TYPE_OF_WREN_GROUP = { under_2: 'under_2', two: 'two', three_four_15: 'three_four', three_four_30: 'three_four', other: 'other' };
const TYPE_WORD = { under_2: 'Under 2', two: '2-year-old', three_four: '3 and 4', other: 'Other' };

/** Everyone on roll, for matching only. Kept in this process; never returned as a list. */
async function loadPeople(db) {
  const { rows } = await db.query(
    `SELECT id, eylog_ref, first_name, last_name, preferred_name, to_char(date_of_birth, 'YYYY-MM-DD') AS dob FROM children`);
  return rows;
}

/**
 * One export's list of children (one claim period) beside Wren's claim for a month.
 * @param opts.ym          Wren's claim month 'YYYY-MM'
 * @param opts.period      the export period key ("Actuals|Month 6"); default: the period with the most children
 * @param opts.totalsOnly  true → no child rows at all (the accountant)
 */
async function compare(db, id, opts = {}) {
  const { rows: [r] } = opts.summary ? { rows: [{ id: int(id), summary: opts.summary }] } : await db.query('SELECT id, summary FROM funding_portal_exports WHERE id = $1', [int(id)]);
  if (!r) return null;
  const s = r.summary || {}; const periods = Array.isArray(s.periods) ? s.periods : [];
  const period = periods.find((p) => p.key === opts.period) || periods.slice().sort((a, b) => (b.children || 0) - (a.children || 0))[0] || null;
  const months = await FC.monthly(db);
  const monthList = months.months.filter((m) => m.claim_source === 'wren').map((m) => ({ ym: m.ym, label: m.label }));
  const ym = /^\d{4}-\d{2}$/.test(String(opts.ym || '')) ? opts.ym : (months.summary.next_claim ? months.summary.next_claim.ym : (monthList.length ? monthList[monthList.length - 1].ym : null));
  const out = { ok: true, id: Number(r.id), periods: periods.map((p) => ({ key: p.key, label: p.label, children: p.children })), period: period ? { key: period.key, label: period.label } : null, months: monthList, month: null, totals: [], rows: [], counts: {} };
  if (!period || !ym) { out.message = !period ? 'This export has no list of children with hours or amounts, so there is nothing to compare.' : 'Wren has no claim month to compare with.'; return out; }
  const month = await FC.monthDetail(db, ym);
  if (!month) { out.message = 'Wren has no claim month for ' + ym + '.'; return out; }
  out.month = { ym, label: month.label };
  const portalKids = (Array.isArray(s.children) ? s.children : []).filter((c) => `${c.area}|${c.period}` === period.key);
  const wrenKids = month.children || [];

  // who is who: URN first, then name + date of birth
  const people = await loadPeople(db);
  const byUrn = new Map(), byNameDob = new Map(), byDob = new Map(), nameOf = new Map();
  for (const p of people) {
    nameOf.set(p.id, `${p.first_name || ''} ${p.last_name || ''}`.trim());
    if (p.eylog_ref) byUrn.set(String(p.eylog_ref).trim().toUpperCase(), p.id);
    for (const f of [p.first_name, p.preferred_name].filter(Boolean)) { const k = norm(f) + '|' + norm(p.last_name) + '|' + p.dob; if (!byNameDob.has(k)) byNameDob.set(k, []); byNameDob.get(k).push(p.id); }
    if (p.dob) { if (!byDob.has(p.dob)) byDob.set(p.dob, []); byDob.get(p.dob).push(p.id); }
  }
  const claimIds = new Set(wrenKids.map((c) => c.child_id));
  const pick = (list) => { if (!list || !list.length) return null; const inClaim = list.filter((x) => claimIds.has(x)); if (inClaim.length === 1) return inClaim[0]; return list.length === 1 ? list[0] : null; };
  function whoIs(c) {
    const ref = String(c.ref || '').trim().toUpperCase();
    if (ref && byUrn.has(ref)) return { id: byUrn.get(ref), by: 'reference' };
    const dob = dateKey(c.dob);
    for (const nk of nameKeys(c.name)) { const hit = pick(byNameDob.get(nk + '|' + dob)); if (hit) return { id: hit, by: 'name and date of birth' }; }
    if (dob) {
      const sameDay = (byDob.get(dob) || []).filter((x) => claimIds.has(x));
      if (sameDay.length === 1) { const last = nameKeys(c.name).map((k) => k.split('|')[1]); const p = people.find((x) => x.id === sameDay[0]); if (p && last.includes(norm(p.last_name))) return { id: p.id, by: 'surname and date of birth' }; }
    }
    return { id: null, by: null };
  }

  const wrenById = new Map(wrenKids.map((c) => [c.child_id, c]));
  const wrenSide = (w) => ({ type: TYPE_OF_WREN_GROUP[w.group] || 'other', type_label: w.group_label || TYPE_WORD[TYPE_OF_WREN_GROUP[w.group]] || '', hours: r2(w.hours), hours_week: r2(w.hours_week), weeks: w.weeks, amount: r2(w.expected_pence / 100) });
  const seen = new Set(); const rows = [];
  for (const c of portalKids) {
    const who = whoIs(c); const w = who.id != null ? wrenById.get(who.id) : null;
    if (who.id != null) seen.add(who.id);
    const portal = { type: c.type, type_label: TYPE_WORD[c.type] || 'Not stated', hours: c.total_hours == null ? null : r2(c.total_hours), hours_week: c.hours_week == null ? null : r2(c.hours_week), weeks: c.weeks == null ? null : c.weeks, amount: c.amount == null ? null : r2(c.amount) };
    const wren = w ? wrenSide(w) : null;
    const diffs = [];
    if (!w) diffs.push(who.id == null ? 'Wren could not tell which child this is' : 'On the portal, not in Wren\'s claim for this month');
    else {
      if (portal.type !== 'other' && portal.type !== wren.type) diffs.push('funding type');
      if (portal.hours != null && Math.abs(portal.hours - wren.hours) > 0.01) diffs.push('hours');
      if (portal.amount != null && Math.abs(portal.amount - wren.amount) > 0.01) diffs.push('amount');
    }
    rows.push({ status: !w ? (who.id == null ? 'unmatched' : 'portal_only') : diffs.length ? 'differs' : 'same', child_id: who.id, matched_by: who.by, portal_ref: c.ref || '', portal_name: c.name || '', diffs, portal, wren,
      hours_diff: w && portal.hours != null ? r2(portal.hours - wren.hours) : null, amount_diff: w && portal.amount != null ? r2(portal.amount - wren.amount) : null });
  }
  for (const w of wrenKids) {
    if (seen.has(w.child_id)) continue;
    rows.push({ status: 'wren_only', child_id: w.child_id, matched_by: null, portal_ref: '', portal_name: nameOf.get(w.child_id) || '', diffs: ['In Wren\'s claim, not on this portal list'], portal: null, wren: wrenSide(w), hours_diff: null, amount_diff: null });
  }
  const order = { unmatched: 0, portal_only: 1, wren_only: 2, differs: 3, same: 4 };
  rows.sort((a, b) => order[a.status] - order[b.status] || Math.abs(b.amount_diff || 0) - Math.abs(a.amount_diff || 0) || (a.child_id || 0) - (b.child_id || 0));

  for (const t of ['under_2', 'two', 'three_four', 'other']) {
    const pk = portalKids.filter((c) => (c.type || 'other') === t); const wk = wrenKids.filter((c) => WREN_GROUP_OF_TYPE[t].includes(c.group));
    if (!pk.length && !wk.length) continue;
    const pAmt = pk.some((c) => c.amount != null) ? r2(pk.reduce((a, c) => a + (c.amount || 0), 0)) : null;
    const pHrs = pk.some((c) => c.total_hours != null) ? r2(pk.reduce((a, c) => a + (c.total_hours || 0), 0)) : null;
    const wAmt = r2(wk.reduce((a, c) => a + c.expected_pence, 0) / 100), wHrs = r2(wk.reduce((a, c) => a + c.hours, 0));
    out.totals.push({ type: t, label: TYPE_WORD[t], portal: { children: pk.length, hours: pHrs, amount: pAmt }, wren: { children: wk.length, hours: wHrs, amount: wAmt },
      children_diff: pk.length - wk.length, hours_diff: pHrs == null ? null : r2(pHrs - wHrs), amount_diff: pAmt == null ? null : r2(pAmt - wAmt) });
  }
  const sum = (f) => r2(out.totals.reduce((a, t) => a + (f(t) || 0), 0));
  out.total = { portal: { children: portalKids.length, hours: sum((t) => t.portal.hours), amount: sum((t) => t.portal.amount) }, wren: { children: wrenKids.length, hours: sum((t) => t.wren.hours), amount: sum((t) => t.wren.amount) } };
  out.total.amount_diff = r2(out.total.portal.amount - out.total.wren.amount); out.total.hours_diff = r2(out.total.portal.hours - out.total.wren.hours);
  out.counts = { same: rows.filter((x) => x.status === 'same').length, differs: rows.filter((x) => x.status === 'differs').length, portal_only: rows.filter((x) => x.status === 'portal_only').length,
    wren_only: rows.filter((x) => x.status === 'wren_only').length, unmatched: rows.filter((x) => x.status === 'unmatched').length };
  out.sources = { portal: 'The portal\'s own list, as the export read it: hours a week × weeks where the portal gives both.', wren: month.sources && month.sources.claim };
  out.rows = opts.totalsOnly ? [] : rows;
  out.totals_only = !!opts.totalsOnly;
  return out;
}


function ymOfPeriod(label, fallbackFyStart) {
  const t = String(label || '');
  const m = t.match(/(20\d\d)\s*\/\s*\d\d[^0-9]{0,20}month\s*(\d{1,2})/i);
  const fy = m ? Number(m[1]) : fallbackFyStart; let n = m ? Number(m[2]) : null;
  if (n == null) { const k = t.match(/month\s*(\d{1,2})/i); if (!k) return null; n = Number(k[1]); }
  if (!(n >= 1 && n <= 11) || !fy) return null;
  const MO = [null, 4, 5, 6, 7, 9, 10, 11, 12, 1, 2, 3][n];
  const y = n >= 5 && n <= 8 ? fy : fy + 1;
  return `${y}-${String(MO).padStart(2, '0')}`;
}
async function accountantSheets(db, opts = {}) {
  const from = opts.fromYm || '2026-04';
  const months = await FC.monthly(db);
  const byMonth = (months.months || []).filter((m) => m.ym >= from && m.claim_source !== 'none').map((m) => ({
    month: m.ym, label: m.label, term: m.term_name || null,
    claim_worked_out_by: m.claim_source === 'wren' ? 'Wren, from its records' : m.claim_source === 'eylog' ? 'EyLog history' : (m.claim_source || null),
    portal_opens: m.portal_opens || null, claim_deadline: m.portal_closes || null, payment_expected: m.payment_expected || null,
    adjustments_close: m.adj_portal_closes || null, adjustment_payment_expected: m.adj_payment_expected || null,
    children: m.children || 0, hours: r2(m.hours), wren_claim_gbp: r2((m.claim_pence || 0) / 100),
    received_gbp: m.actual_pence == null ? null : r2(m.actual_pence / 100), difference_gbp: m.difference_pence == null ? null : r2(m.difference_pence / 100),
    status: m.status || null,
    note: [m.claim_note, ...(Array.isArray(m.todo) ? m.todo.map((x) => (typeof x === 'string' ? x : x && (x.text || x.label))) : [])].filter(Boolean).join(' · ').slice(0, 400) || null,
  }));
  const s = months.summary || {};
  byMonth.push({ month: 'TOTAL compared', label: `${s.compared_from || ''} to ${s.compared_to || ''}`, wren_claim_gbp: r2((s.claimed_pence || 0) / 100),
    received_gbp: r2((s.received_pence || 0) / 100), difference_gbp: r2((s.difference_pence || 0) / 100),
    note: `Months with nothing received: ${(s.months_missing || []).join(', ') || 'none'}. Short: ${(s.months_short || []).join(', ') || 'none'}. Receipts not matched to a month: £${r2((s.unmatched_pence || 0) / 100)}.` });

  const portal = [];
  const { rows: exs } = await db.query('SELECT id, created_at, summary, meta FROM funding_portal_exports WHERE complete ORDER BY created_at ASC');
  const ex = exs.length ? { ...exs[exs.length - 1] } : null;
  if (ex) {
    const keep = new Map(), labelOf = new Map(), fromEx = new Map();
    for (const e of exs) {
      const s0 = e.summary || {}; const seenRow = new Set(); const fresh = new Map();
      for (const p of (Array.isArray(s0.periods) ? s0.periods : [])) labelOf.set(p.key, p);
      for (const c of (Array.isArray(s0.children) ? s0.children : [])) {
        const rk = JSON.stringify({ ...c, page: undefined });   // the same row read on a second visit differs only in page
        if (seenRow.has(rk)) continue; seenRow.add(rk);
        const gk = `${c.area}|${c.period}|${c.type || 'other'}`;
        if (!fresh.has(gk)) fresh.set(gk, []); fresh.get(gk).push(c);
      }
      for (const [gk, list] of fresh) { keep.set(gk, list); fromEx.set(gk, Number(e.id)); }
    }
    const children = [...keep.values()].flat();
    const pk = new Map();
    for (const c of children) {
      const k = `${c.area}|${c.period}`;
      if (!pk.has(k)) { const L = labelOf.get(k) || {}; pk.set(k, { key: k, area: c.area, period: c.period, label: L.label || c.period, children: 0, hours: 0, amount: 0 }); }
      const q = pk.get(k); q.children++; q.hours += Number(c.total_hours) || 0; q.amount += Number(c.amount) || 0;
    }
    ex.summary = { periods: [...pk.values()], children };
    ex.fromEx = fromEx;
    ex.meta = { failed: exs.flatMap((e) => ((e.meta || {}).failed || [])) };
    const d = new Date(ex.created_at); const fy = d.getUTCMonth() >= 8 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;   // the SCHOOL year a label without one belongs to (Ealing labels by school year)
    const ymP = (p) => String(ymOfPeriod(`${p.label || ''} ${p.period || ''}`, fy));
    const periods = ex.summary.periods.slice().sort((a, b) => ymP(a).localeCompare(ymP(b)) || String(a.area).localeCompare(String(b.area)));
    for (const p of periods) {
      const ym = ymOfPeriod(`${p.label || ''} ${p.period || ''}`, fy);
      const base = { export_id: [...new Set([...ex.fromEx].filter(([k]) => k.startsWith(p.key + '|')).map(([, v]) => v))].join('+') || Number(ex.id), exported_at: d.toISOString().slice(0, 16).replace('T', ' '), portal_tab: p.area || null, portal_list: p.label || p.period || null, wren_month: ym };
      const own = { portal_children: p.children, portal_hours: p.hours == null ? null : r2(p.hours), portal_gbp: p.amount == null ? null : r2(p.amount) };
      if (!ym) { portal.push({ ...base, type: 'ALL', ...own, note: 'Wren could not tell which month this list is for' }); continue; }
      let c; try { c = await compare(db, ex.id, { ym, period: p.key, totalsOnly: true, summary: ex.summary }); } catch (e) { c = { message: e.message }; }
      if (!c || !c.totals || !c.totals.length) { portal.push({ ...base, type: 'ALL', ...own, note: (c && c.message) || 'nothing to compare' }); continue; }
      for (const t of c.totals) portal.push({ ...base, type: t.label, portal_children: t.portal.children, wren_children: t.wren.children, portal_hours: t.portal.hours, wren_hours: t.wren.hours, hours_difference: t.hours_diff, portal_gbp: t.portal.amount, wren_gbp: t.wren.amount, difference_gbp: t.amount_diff });
      portal.push({ ...base, type: 'LIST TOTAL', portal_children: c.total.portal.children, wren_children: c.total.wren.children, portal_hours: c.total.portal.hours, wren_hours: c.total.wren.hours, hours_difference: c.total.hours_diff, portal_gbp: c.total.portal.amount, wren_gbp: c.total.wren.amount, difference_gbp: c.total.amount_diff,
        note: `same ${c.counts.same || 0}, differ ${c.counts.differs || 0}, only on the portal ${c.counts.portal_only || 0}, only in Wren ${c.counts.wren_only || 0}, not matched ${c.counts.unmatched || 0}` });
    }
    const failed = ((ex.meta || {}).failed || []).length;
    if (failed) portal.push({ export_id: Number(ex.id), type: 'NOTE', note: `${failed} portal entries could not be opened by the export (Roost → Money → Funding → Portal export lists them).` });
  }
  return { byMonth, portal, exportId: ex ? Number(ex.id) : null };
}

module.exports = { store, list, get, compare, totalsOf, dateKey, nameKeys, ymOfPeriod, accountantSheets };
