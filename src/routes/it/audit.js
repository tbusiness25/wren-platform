'use strict';
const F = require('../../lib/it/audit-feed');
const W = require('../../lib/it/audit-words');
const L = require('../../lib/it/child-lookups');
const S = require('../../lib/it/seal');
const WHY = { family: 'A family asked', concern: 'Checking a concern', routine: 'Routine check', other: 'Something else' };
/** A cell that a spreadsheet can't run as a formula. */
const cell = v => { let s = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };

module.exports = (r, { h, did, adminOnly, stop, idOf }) => {
  r.get('/audit/options', h(async (req, res, db) => {
    const people = req.it.level === 'admin' ? (await db.query(`SELECT id, COALESCE(NULLIF(preferred_name, ''), first_name) || ' ' || left(COALESCE(last_name, ''), 1) AS name, role, is_active FROM staff ORDER BY is_active DESC, 2`)).rows : [];
    return { kinds: W.KINDS, areas: W.AREAS, people, why: Object.entries(WHY).map(([id, label]) => ({ id, label })) };
  }));
  r.get('/audit/feed', h((req, res, db) => F.feed(db, req.query, req.it)));

  r.get('/audit/export', adminOnly, h(async (req, res, db) => {
    const rows = []; let after = null;
    for (let i = 0; i < 25; i++) { const page = await F.feed(db, { ...req.query, limit: 200, after }, req.it); rows.push(...page.rows); after = page.next; if (!after) break; }
    did(req, 'export', 'audit_log', null, { rows: rows.length, whole: !after, kind: String(req.query.kind || 'all').slice(0, 60), from: req.query.from || null, to: req.query.to || null, about_person: Number(req.query.person) || null });
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="wren-audit-${new Date().toISOString().slice(0, 10)}.csv"` });
    res.send('\ufeff' + [['When (UTC)', 'Who', 'What', 'Area', 'Record', 'Allowed', 'Where', 'Address', 'IP', 'Browser'], ...rows.map(x => [x.at, x.who, x.what, x.area_label, x.record, x.ok ? 'yes' : 'no', x.portal, x.detail.path, x.detail.ip, x.detail.browser])].map(l => l.map(cell).join(',')).join('\r\n')
      + (after ? '\r\n' + cell(`Stopped at ${rows.length} rows. Pick a shorter time for the rest.`) : ''));
  }));

  r.get('/audit/child/:id', adminOnly, h(async (req, res, db) => {
    const id = idOf(req.params.id), why = WHY[req.query.why] ? req.query.why : stop(400, 'Say why you are looking.');
    const out = await L.lookups(db, id, { from: req.query.from, to: req.query.to });
    did(req, 'it_child_lookup', 'children', id, { why, child_id: String(id), found: out.rows.length });
    return out;
  }));

  r.get('/audit/tamper', h(async (req, res, db) => {
    const after = /^\d{1,9}$/.test(String(req.query.after || '')) ? Number(req.query.after) : 0;
    const log = await S.verify(db, after, 4);
    if (!log.next) did(req, 'it_tamper_check', 'audit_log', null, { seals: log.seals, problems: log.problems.length });
    return { log, safeguarding: after ? null : await S.safeguardingChain(db) };
  }));
  r.post('/audit/seal', adminOnly, h(async (req, res, db) => { const o = await S.sealNew(db, req.it.person.id, { maxSeals: 4 }); did(req, 'it_audit_sealed', 'audit_log', null, { made: o.made }); return o; }));
};
