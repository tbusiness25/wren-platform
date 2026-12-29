'use strict';
/* ===========================================================================
 * sign-off.js — b661 (2026-11-27)   mounted at /api/sign-off
 *
 * Staff sign-off pop-ups. See src/lib/sign-off.js for what the queue is.
 *
 * FOR THE SIGNED-IN PERSON (any member of staff, Nest or Seed):
 *   GET  /pending            what is waiting for ME, with the words to read
 *   GET  /:id/file           the file, when the document is a file (mine only)
 *   POST /:id/later          "Later" (refused once overdue, unless emergency mode)
 *   POST /:id/sign           "I have read and understood this" + typed name / drawn signature
 *   GET  /mine               everything I have signed through the queue
 *
 * FOR A MANAGER (Roost):
 *   GET  /options            what can be asked about, and who can be asked
 *   GET  /options/person/:staffId   that person's training records and documents
 *   POST /request            put a document in front of people
 *   GET  /tracker            one line per ask: asked / signed / waiting / overdue
 *   GET  /tracker/:batchKey  who has and has not signed
 *   POST /:id/nudge          one bell row for one person (in-app only)
 *   POST /batch/:batchKey/nudge     ...for everybody still waiting on that ask
 *   POST /:id/revoke         withdraw an ask nobody has signed yet
 *   GET  /emergency  POST /emergency   the switch that lets overdue people through
 *
 * BOTH:
 *   GET  /:id/record.pdf     the signed record (a manager, or the person themselves)
 *
 * Every read a non-manager can reach is scoped to req.user.id from the token.
 * There is no staff_id parameter on any of them. The router reads no child or
 * family table, which is why it can be on HR_ALLOW and COOK_ALLOW.
 * ===========================================================================*/

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const SO = require('../lib/sign-off');

const S = SO.SCHEMA;
const isManager = req => SO.MANAGER_ROLES.includes(req.user && req.user.role);
const hashIp = req => {
  const raw = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || '';
  return raw ? crypto.createHash('sha256').update(raw).digest('hex').slice(0, 32) : null;
};
const ua = req => String(req.headers['user-agent'] || '').slice(0, 400);
const intId = v => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const fail = (res, e, where) => { console.error(`[sign-off${where ? '/' + where : ''}]`, e.message); res.status(500).json({ error: 'Something went wrong. Nothing was changed.' }); };

router.use(authenticate);
router.use((req, res, next) => {
  if (!req.user || !req.user.id || req.user.role === 'parent') return res.status(403).json({ error: 'Forbidden' });
  next();
});
const managerOnly = (req, res, next) => (isManager(req) ? next() : res.status(403).json({ error: 'Only a manager can do this.' }));

// ═══════════════════════════════════════════════════════════════════════════
// THE SIGNED-IN PERSON
// ═══════════════════════════════════════════════════════════════════════════

// GET /pending — what the pop-up shows. `items` are the ones to show now; `waiting` counts all of them.
router.get('/pending', async (req, res) => {
  try {
    const db = getPool();
    const { emergency, items } = await SO.pendingFor(db, req.user.id);
    const showing = items.filter(i => i.show);
    if (showing.length) {
      await db.query(
        `UPDATE ${S()}.document_signatures SET opened_at = now() WHERE id = ANY($1::int[]) AND opened_at IS NULL`,
        [showing.map(i => i.id)]).catch(() => {});
    }
    res.set('Cache-Control', 'private, no-store');
    res.json({
      emergency: !!emergency.on,
      waiting: items.length,
      overdue: items.filter(i => i.overdue).length,
      items: showing.map(i => {
        const { _row, show, ...pub } = i;
        return Object.assign(pub, { html: SO.bodyHtml(_row) });
      }),
    });
  } catch (e) { fail(res, e, 'pending'); }
});

// GET /mine — my own history (signed and waiting), no bodies.
router.get('/mine', async (req, res) => {
  try {
    const { rows } = await getPool().query(`
      SELECT id, subject_kind AS kind, document_title AS title, version_ref, requirement, due_date,
             signed_at, read_at, created_at
        FROM ${S()}.document_signatures
       WHERE staff_id=$1 AND batch_key IS NOT NULL AND revoked_at IS NULL
       ORDER BY (signed_at IS NULL AND read_at IS NULL) DESC, created_at DESC LIMIT 300`, [req.user.id]);
    res.json(rows.map(r => Object.assign(r, { due_date: SO.ymd(r.due_date) })));
  } catch (e) { fail(res, e, 'mine'); }
});

/** My own open row, or null. */
async function myOpenRow(db, id, staffId) {
  const { rows } = await db.query(`SELECT * FROM ${S()}.document_signatures WHERE id=$1`, [id]);
  const r = rows[0];
  if (!r || r.revoked_at || r.staff_id !== staffId || !r.batch_key) return null;
  return r;
}

// GET /:id/file — the file behind a 'person_document' ask. Mine only (a manager uses the documents screen).
router.get('/:id/file', async (req, res) => {
  const id = intId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool();
    const row = await myOpenRow(db, id, req.user.id);
    if (!row || row.subject_kind !== 'person_document') return res.status(404).json({ error: 'Not found' });
    const snap = await SO.snapshot(db, 'person_document', row.subject_id);
    // The receipt names the file as it was when asked. A re-uploaded file is a different document.
    if (!snap || snap.version_ref !== row.version_ref) return res.status(409).json({ error: 'This document has been replaced since you were asked. Tell your manager.' });
    const p = snap.file && snap.file.path;
    if (!p || !fs.existsSync(p)) return res.status(404).json({ error: 'The file is not available.' });
    res.setHeader('Content-Type', snap.file.mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${String(snap.file.name || 'document').replace(/[^\w.\- ]/g, '_')}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.sendFile(path.resolve(p));
  } catch (e) { fail(res, e, 'file'); }
});

// POST /:id/later — put it off. Offered up to and including the due date.
router.post('/:id/later', async (req, res) => {
  const id = intId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool();
    const { emergency, items } = await SO.pendingFor(db, req.user.id);
    const it = items.find(i => i.id === id);
    if (!it) return res.status(404).json({ error: 'Not found' });
    if (!it.can_later) {
      return res.status(409).json({ error: 'This was due on ' + it.due_label + '. It has to be signed before you carry on.', overdue: true });
    }
    await db.query(
      `UPDATE ${S()}.document_signatures SET later_count = later_count + 1, last_later_at = now() WHERE id=$1`, [id]);
    res.json({ ok: true, later_count: it.later_count + 1, emergency: !!emergency.on });
  } catch (e) { fail(res, e, 'later'); }
});

// POST /:id/sign — body: { read_all:true, signature_name?, signature_data? }
router.post('/:id/sign', async (req, res) => {
  const id = intId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad id' });
  const b = req.body || {};
  try {
    const db = getPool();
    const row = await myOpenRow(db, id, req.user.id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (row.signed_at || row.read_at) return res.json({ ok: true, already_done: true });
    if (b.read_all !== true) return res.status(400).json({ error: 'Read it to the end first, then tick the box.' });

    const drawn = b.signature_data ? String(b.signature_data) : '';
    if (drawn && !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(drawn)) return res.status(400).json({ error: 'The drawn signature did not save. Try again or type your name.' });
    if (drawn.length > 400000) return res.status(400).json({ error: 'The drawn signature is too large. Clear it and sign again.' });
    let name = String(b.signature_name || '').trim().slice(0, 200);

    if (row.requirement === 'sign') {
      if (name.length < 2 && !drawn) return res.status(400).json({ error: 'Type your full name or sign with your finger.' });
      if (name.length < 2) {
        // A drawn signature on its own: the name on the record is the staff record's name.
        const { rows: st } = await db.query(`SELECT first_name, last_name FROM ${S()}.staff WHERE id=$1`, [req.user.id]);
        name = st[0] ? `${st[0].first_name || ''} ${st[0].last_name || ''}`.trim() : '';
        if (name.length < 2) return res.status(400).json({ error: 'Type your full name as well.' });
      }
      await db.query(
        `UPDATE ${S()}.document_signatures
            SET signed_at=now(), read_at=COALESCE(read_at, now()), signature_name=$1, signature_data=$2,
                ip_hash=$3, user_agent=$4
          WHERE id=$5 AND signed_at IS NULL`,
        [name, drawn || null, hashIp(req), ua(req), id]);
    } else {
      await db.query(
        `UPDATE ${S()}.document_signatures SET read_at=now(), ip_hash=$1, user_agent=$2 WHERE id=$3 AND read_at IS NULL`,
        [hashIp(req), ua(req), id]);
    }
    await SO.mirror(db, Object.assign({}, row, { ip_hash: hashIp(req), user_agent: ua(req) }));

    // When the last person signs, the manager who asked gets one bell row. In-app only.
    try {
      const { rows: left } = await db.query(
        `SELECT COUNT(*)::int AS n FROM ${S()}.document_signatures
          WHERE batch_key=$1 AND revoked_at IS NULL AND signed_at IS NULL AND read_at IS NULL`, [row.batch_key]);
      // b730f: not for an internal kind (a supervision record). Its own page shows it as signed, it is not on the Sign-offs
      // page this bell links to, and the supervision cycle promises that nothing is sent to anybody.
      if (left[0].n === 0 && row.requested_by && row.requested_by !== req.user.id && !(SO.KINDS[row.subject_kind] || {}).internal) {
        await SO.bell(db, row.requested_by, `Everyone has signed: ${row.document_title}`,
          'Everyone you asked has now signed. The signed records are on the Sign-offs page.',
          '/sign-offs.html?batch=' + encodeURIComponent(row.batch_key), row.id, 'normal');
      }
    } catch (_) { /* never fail a signature on a bell row */ }

    const { items } = await SO.pendingFor(db, req.user.id);
    res.json({ ok: true, left: items.filter(i => i.show).length });
  } catch (e) { fail(res, e, 'sign'); }
});

// ═══════════════════════════════════════════════════════════════════════════
// THE MANAGER
// ═══════════════════════════════════════════════════════════════════════════

// GET /options — what can be asked about, and who can be asked. Names of staff, no personal details.
router.get('/options', managerOnly, async (req, res) => {
  try {
    const db = getPool(), s = S();
    const [pol, hb, ra, rooms, staff] = await Promise.all([
      db.query(`SELECT id, title, version, version_label, category, required_roles, requires_acknowledgment
                  FROM ${s}.policies WHERE is_active = true ORDER BY sort_order NULLS LAST, title`),
      db.query(`SELECT id, version, title, is_current FROM ${s}.staff_handbook_versions
                 WHERE COALESCE(NULLIF(TRIM(body_html),''), NULLIF(TRIM(content_md),'')) IS NOT NULL
                 ORDER BY is_current DESC, (source_slug IS NOT NULL) DESC, version DESC LIMIT 10`),
      db.query(`SELECT id, title, category, status, review_date FROM ${s}.risk_assessments
                 WHERE COALESCE(status,'') <> 'archived' ORDER BY updated_at DESC NULLS LAST LIMIT 300`),
      db.query(`SELECT id, name FROM ${s}.rooms ORDER BY id`),
      db.query(`SELECT id, TRIM(COALESCE(first_name,'') || ' ' || COALESCE(last_name,'')) AS name, role, room_id
                  FROM ${s}.staff
                 WHERE is_active = true AND COALESCE(terminated,false) = false AND role NOT IN ('accountant','it_support')
                 ORDER BY first_name, last_name`),
    ]);
    const roles = {};
    staff.rows.forEach(r => { roles[r.role] = (roles[r.role] || 0) + 1; });
    res.json({
      kinds: Object.keys(SO.KINDS).filter(k => !SO.KINDS[k].internal).map(k => Object.assign({ key: k }, SO.KINDS[k])),   // b730: internal kinds are asked for by their own module
      policies: pol.rows,
      handbooks: hb.rows,
      risk_assessments: ra.rows.map(r => Object.assign(r, { review_date: SO.ymd(r.review_date) })),
      rooms: rooms.rows,
      roles: Object.keys(roles).sort().map(k => ({ key: k, label: SO.ROLE_LABEL[k] || k, count: roles[k] })),
      staff: staff.rows,
      emergency: await SO.getEmergency(db),
    });
  } catch (e) { fail(res, e, 'options'); }
});

// GET /options/person/:staffId — the per-person kinds: their training records and documents on file.
router.get('/options/person/:staffId', managerOnly, async (req, res) => {
  const sid = intId(req.params.staffId);
  if (!sid) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool(), s = S();
    const [tr, docs] = await Promise.all([
      db.query(`SELECT id, course_name, completion_date FROM ${s}.cpd_records WHERE staff_id=$1
                 ORDER BY completion_date DESC NULLS LAST, id DESC LIMIT 200`, [sid]),
      db.query(`SELECT id, COALESCE(NULLIF(title,''), filename) AS title, category, uploaded_at
                  FROM ${s}.person_documents
                 WHERE subject_type='staff' AND subject_id=$1 AND COALESCE(deleted,false) = false AND file_deleted_at IS NULL
                 ORDER BY uploaded_at DESC LIMIT 200`, [sid]).catch(() => ({ rows: [] })),
    ]);
    res.json({
      training: tr.rows.map(r => Object.assign(r, { completion_date: SO.ymd(r.completion_date) })),
      documents: docs.rows,
    });
  } catch (e) { fail(res, e, 'options-person'); }
});

/**
 * POST /request — put a document in front of people.
 * body: { kind, subject_id?, title?, body?, requirement:'sign'|'read', due_date:'YYYY-MM-DD'?,
 *         audience:{ type:'everyone'|'people'|'room'|'role'|'policy_roles', staff_ids?, room_id?, roles? } }
 * One OPEN ask per (document version, person): somebody already asked (signed or not) is skipped, not asked twice.
 */
router.post('/request', managerOnly, async (req, res) => {
  const b = req.body || {};
  try {
    // b676: the work moved to SO.createAsk so a prepared ask ("ready to send") makes exactly the same rows.
    const out = await SO.createAsk(getPool(), {
      kind: String(b.kind || ''), subject_id: b.subject_id, typed: { title: b.title, body: b.body },
      requirement: b.requirement, due_date: b.due_date, audience: b.audience, requested_by: req.user.id });
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    res.status(201).json(out);
  } catch (e) { fail(res, e, 'request'); }
});

// GET /tracker — one line per ask.
router.get('/tracker', managerOnly, async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT batch_key, MIN(subject_kind) AS kind, MIN(document_title) AS title, MIN(version_ref) AS version_ref,
             MIN(requirement) AS requirement, MIN(due_date) AS due_date, MIN(audience_label) AS audience_label,
             MIN(created_at) AS asked_at, MIN(requested_by) AS requested_by,
             COUNT(*)::int AS asked,
             COUNT(*) FILTER (WHERE signed_at IS NOT NULL OR read_at IS NOT NULL)::int AS done,
             COUNT(*) FILTER (WHERE signed_at IS NULL AND read_at IS NULL)::int AS waiting,
             COUNT(*) FILTER (WHERE signed_at IS NULL AND read_at IS NULL
                                AND due_date < (now() AT TIME ZONE '${SO.TZ}')::date)::int AS overdue
        FROM ${S()}.document_signatures
       WHERE batch_key IS NOT NULL AND revoked_at IS NULL
       GROUP BY batch_key
       ORDER BY (COUNT(*) FILTER (WHERE signed_at IS NULL AND read_at IS NULL) > 0) DESC, MIN(created_at) DESC
       LIMIT 400`);
    res.json({
      emergency: await SO.getEmergency(db),
      asks: rows.map(r => Object.assign(r, { due_date: SO.ymd(r.due_date), kind_label: (SO.KINDS[r.kind] || {}).label || r.kind })),
    });
  } catch (e) { fail(res, e, 'tracker'); }
});

// GET /tracker/:batchKey — who has and has not signed.
router.get('/tracker/:batchKey', managerOnly, async (req, res) => {
  const key = String(req.params.batchKey || '');
  if (!/^[a-f0-9]{18}$/.test(key)) return res.status(400).json({ error: 'Bad key' });
  try {
    const { rows } = await getPool().query(`
      SELECT ds.id, ds.staff_id, TRIM(COALESCE(s.first_name,'') || ' ' || COALESCE(s.last_name,'')) AS staff_name,
             s.role, ds.requirement, ds.due_date, ds.opened_at, ds.read_at, ds.signed_at, ds.signature_name,
             (ds.signature_data IS NOT NULL) AS has_drawn_signature, ds.later_count, ds.last_later_at,
             ds.nudge_count, ds.nudged_at, ds.document_title AS title, ds.version_ref, ds.subject_kind AS kind,
             ds.audience_label, ds.content_hash,
             (ds.signed_at IS NULL AND ds.read_at IS NULL AND ds.due_date < (now() AT TIME ZONE '${SO.TZ}')::date) AS overdue
        FROM ${S()}.document_signatures ds
        JOIN ${S()}.staff s ON s.id = ds.staff_id
       WHERE ds.batch_key=$1 AND ds.revoked_at IS NULL
       ORDER BY (ds.signed_at IS NULL AND ds.read_at IS NULL) DESC, s.first_name, s.last_name`, [key]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ batch_key: key, people: rows.map(r => Object.assign(r, { due_date: SO.ymd(r.due_date) })) });
  } catch (e) { fail(res, e, 'tracker-batch'); }
});

/** One nudge = one bell row. At most one per person per document per hour. Returns 'sent' | 'recent' | 'done'. */
async function nudgeRow(db, row) {
  if (row.signed_at || row.read_at || row.revoked_at) return 'done';
  if (row.nudged_at && Date.now() - new Date(row.nudged_at).getTime() < 3600 * 1000) return 'recent';
  const due = SO.ymd(row.due_date);
  await SO.bell(db, row.staff_id, `Please sign: ${row.document_title}`,
    due ? `This needs your signature by ${SO.fmtDate(due)}. It will show when you next open Wren.`
        : 'This needs your signature. It will show when you next open Wren.',
    null, row.id, 'high');
  await db.query(`UPDATE ${S()}.document_signatures SET nudge_count = nudge_count + 1, nudged_at = now(), last_later_at = NULL WHERE id=$1`, [row.id]);
  return 'sent';
}

// POST /:id/nudge — in-app only. Also clears today's "Later", so the pop-up shows on their next page.
router.post('/:id/nudge', managerOnly, async (req, res) => {
  const id = intId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool();
    const { rows } = await db.query(`SELECT * FROM ${S()}.document_signatures WHERE id=$1 AND batch_key IS NOT NULL`, [id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const r = await nudgeRow(db, rows[0]);
    if (r === 'done') return res.status(409).json({ error: 'They have already signed.' });
    if (r === 'recent') return res.status(429).json({ error: 'They were nudged in the last hour.' });
    res.json({ ok: true, nudged: 1 });
  } catch (e) { fail(res, e, 'nudge'); }
});

router.post('/batch/:batchKey/nudge', managerOnly, async (req, res) => {
  const key = String(req.params.batchKey || '');
  if (!/^[a-f0-9]{18}$/.test(key)) return res.status(400).json({ error: 'Bad key' });
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT * FROM ${S()}.document_signatures
        WHERE batch_key=$1 AND revoked_at IS NULL AND signed_at IS NULL AND read_at IS NULL`, [key]);
    let sent = 0, recent = 0;
    for (const r of rows) { const x = await nudgeRow(db, r); if (x === 'sent') sent++; else if (x === 'recent') recent++; }
    res.json({ ok: true, nudged: sent, nudged_recently: recent });
  } catch (e) { fail(res, e, 'nudge-batch'); }
});

// POST /:id/revoke — withdraw an ask. A signed record is evidence and is never withdrawn.
router.post('/:id/revoke', managerOnly, async (req, res) => {
  const id = intId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool();
    const { rows } = await db.query(`SELECT signed_at, read_at FROM ${S()}.document_signatures WHERE id=$1 AND batch_key IS NOT NULL`, [id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    if (rows[0].signed_at || rows[0].read_at) return res.status(409).json({ error: 'This has been signed. A signed record is kept.' });
    await db.query(`UPDATE ${S()}.document_signatures SET revoked_at=now() WHERE id=$1`, [id]);
    res.json({ ok: true });
  } catch (e) { fail(res, e, 'revoke'); }
});

// GET /emergency — anyone signed in may read it (the pop-up needs it); only a manager may switch it.
router.get('/emergency', async (req, res) => {
  try { const e = await SO.getEmergency(getPool()); res.json({ on: !!e.on, until: e.until || null }); }
  catch (e) { fail(res, e, 'emergency'); }
});
router.post('/emergency', managerOnly, async (req, res) => {
  try {
    const db = getPool();
    const on = (req.body || {}).on === true;
    const e = await SO.setEmergency(db, on, req.user.id);
    try {
      await db.query(
        `INSERT INTO ${S()}.audit_log (actor_type, actor_id, action, entity_type, entity_id, meta)
         VALUES ('staff', $1, $2, 'settings', $3, $4)`,
        [req.user.id, on ? 'sign_off_emergency_on' : 'sign_off_emergency_off', SO.EMERGENCY_KEY, JSON.stringify({ until: e.until || null })]);
    } catch (_) { /* the audit table differs between editions; the setting row carries who and when */ }
    res.json({ ok: true, on: !!e.on, until: e.until || null });
  } catch (e) { fail(res, e, 'emergency-set'); }
});

// GET /:id/record.pdf — the signed record. A manager, or the person whose record it is.
router.get('/:id/record.pdf', async (req, res) => {
  const id = intId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad id' });
  try {
    const db = getPool(), s = S();
    const { rows } = await db.query(`
      SELECT ds.*, TRIM(COALESCE(st.first_name,'') || ' ' || COALESCE(st.last_name,'')) AS _staff_name, st.role AS _staff_role,
             NULLIF(TRIM(COALESCE(rq.first_name,'') || ' ' || COALESCE(rq.last_name,'')), '') AS _requested_by_name
        FROM ${s}.document_signatures ds
        JOIN ${s}.staff st ON st.id = ds.staff_id
        LEFT JOIN ${s}.staff rq ON rq.id = ds.requested_by
       WHERE ds.id=$1 AND ds.batch_key IS NOT NULL`, [id]);
    const row = rows[0];
    if (!row || row.revoked_at) return res.status(404).json({ error: 'Not found' });
    if (!isManager(req) && row.staff_id !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
    if (!row.signed_at && !row.read_at) return res.status(409).json({ error: 'Not signed yet, so there is no record to print.' });
    let nursery = '';
    try {
      const { rows: n } = await db.query(`SELECT value FROM ${s}.settings WHERE key='nursery_name'`);
      nursery = (n[0] && n[0].value) || '';
    } catch (_) {}
    const pdf = await require('../lib/sign-off-pdf').render({
      row, staff_name: row._staff_name, staff_role: SO.ROLE_LABEL[row._staff_role] ? SO.ROLE_LABEL[row._staff_role].replace(/s$/, '') : row._staff_role,
      requested_by_name: row._requested_by_name, nursery_name: nursery });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="signed-record-${row.id}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  } catch (e) { fail(res, e, 'record'); }
});

module.exports = router;
