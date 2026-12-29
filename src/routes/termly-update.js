'use strict';
/**
 * termly-update.js — b246 (2026-08-28). Mounted at /api/termly-update.
 *
 * The termly update a keyperson fills in and a parent reads: five sections,
 * scheduled on Ealing's half-terms, and never reaching a family without a named
 * practitioner approving it.
 *
 * ── WHERE THE DOCUMENT LIVES ────────────────────────────────────────────────
 * ladn.reports, report_type='termly_update', cycle_key='2026-2027/autumn-1'.
 * NOT a new table. It reuses b243's workflow columns (status / assigned_staff_id
 * / sent_at / updated_at), b244's lifecycle_status, shared_with_parents, and the
 * b238 PDF pipeline — so a termly update appears on the reports screen, in the
 * parents app and in the PDF cache exactly like every other report, and b244's
 * "Reports due" board is the only place that chases it.
 *
 * The pre-b246 marker is untouched: a practitioner who writes a termly update
 * the old way, by flagging an observation, still satisfies the cycle. See
 * src/services/termly-status.js, which now counts BOTH.
 *
 * ── WHY THERE IS NO NIGHTLY JOB ─────────────────────────────────────────────
 * b93's engine wrote 63 drafts nobody ever finalised and its toggles were turned
 * off on the morning of 2026-08-28. There is deliberately no cron here, no
 * "draft everything due" endpoint, and no way to produce a document without a
 * practitioner opening a child. The schedule chases a PERSON; the person writes.
 *
 * ── ACCESS ──────────────────────────────────────────────────────────────────
 * Child developmental records by name. Same class as /api/reports,
 * /api/two-year-check and /api/report-cycle: staff session required, and the
 * mount is listed in server-unified.js's PARENT_DENY / HR_DENY / on-site /
 * off-site sets alongside them.
 *
 * Within that, the gate is the RELATIONSHIP, not a capability — the same
 * reasoning as b243. On prod `reports.send-to-parents` is granted at level
 * 'view' to `practitioner`, and hasCapability ignores the level (see
 * memory/reference_hascapability_ignores_level.md), so gating on it would be
 * both too loose for strangers and, if tightened, would 403 the key person who
 * has to write the thing. You may read, edit and send an update if you are the
 * assigned staff member, the child's key person, or manager-level.
 */

const express = require('express');
const fsp = require('fs').promises;
const nodePath = require('path');

const router = express.Router();

const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { notify } = require('../services/notification-dispatcher');
const { renderReportPdf, reportFilename } = require('../lib/report-pdf');
const TU = require('../lib/termly-update');
const TC = require('../lib/termly-cycle');

let resolveRoomLeader;
try { ({ resolveRoomLeader } = require('../lib/offratio')); } catch (_) { resolveRoomLeader = null; }

// One cache directory, the same one src/routes/reports.js and b243 use.
const REPORTS_PDF_DIR = process.env.REPORTS_PDF_DIR
  || nodePath.join(process.env.UPLOAD_ROOT || '/app/uploads', 'reports');

const REPORT_TYPE = 'termly_update';
const OPEN_STATUSES = ['drafting', 'awaiting_review'];
const MANAGER_ROLES = new Set(['manager', 'deputy_manager', 'admin', 'headteacher', 'business_manager']);
const LEAD_ROLES = new Set([...MANAGER_ROLES, 'room_leader', 'senior_practitioner']);
const isManager = u => !!(u && MANAGER_ROLES.has(u.role));
const isLead = u => !!(u && LEAD_ROLES.has(u.role));

function mayApprove(user, row) {
  if (!user) return false;
  if (isManager(user)) return true;
  if (user._can_publish === true && row && (Number(row.key_person_id) === Number(user.id)
      || Number(row.assigned_staff_id) === Number(user.id))) return true;
  if (user.role !== 'room_leader') return false;
  // A room leader approves for their own room. When either room is unknown (a
  // leader with no room set, a child with none) don't strand the update: any
  // room leader may — the audit trail records who approved.
  if (!user._room_id || !row || !row.room_id) return true;
  return Number(user._room_id) === Number(row.room_id);
}
/** Problems the writer must fix. The name/role signature is the APPROVER's, so
 *  it is only asked of someone who can approve. */
function problemsFor(user, row, content) {
  return mayApprove(user, row)
    ? TU.sendProblems(content)
    : TU.sendProblems(Object.assign({}, content, { approved_by: { name: '-', role: '-' } }));
}

function requireEyfsEdition(req, res, next) {
  if (!TU.isEyfsEdition()) {
    return res.status(404).json({ error: 'Progress updates apply to early years settings only.' });
  }
  next();
}

router.use(requireEyfsEdition);
router.use(authenticate);
// b404-C — a room leader's room, read once per request, so mayHandle()/mayApprove()
// can stay synchronous. Never throws: a failure just leaves _room_id unset.
//
// b568 (2026-11-06) — now read for EVERY signed-in member of staff, not only a
// room leader, because the queue's "my room" switch needs a practitioner's own
// room and nothing else may decide it. This does not widen any gate: both
// mayHandle() and mayApprove() test `role === 'room_leader'` BEFORE they look at
// _room_id, so a practitioner having one changes neither answer.
router.use(async (req, _res, next) => {
  try {
    if (req.user && req.user._room_id === undefined) {
      const { rows } = await getPool().query('SELECT room_id, can_publish FROM staff WHERE id = $1', [req.user.id]);
      req.user._room_id = rows[0] ? rows[0].room_id : null;
      req.user._can_publish = Number(req.user.id) === 1 || (rows[0] ? rows[0].can_publish !== false : false);
    }
  } catch (_) { /* leave unset */ }
  next();
});

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════
const onParam = req => (/^\d{4}-\d{2}-\d{2}$/.test(req.query.on || '') ? req.query.on : null);

async function settingHeader(db) {
  try {
    const { rows } = await db.query(
      `SELECT key, value FROM settings WHERE key IN ('nursery_name','setting_name','nursery_address')`);
    const m = Object.fromEntries(rows.map(r => [r.key, r.value]));
    return { name: m.nursery_name || m.setting_name || 'Your Nursery',
             address: m.nursery_address || '' };
  } catch { return { name: 'Your Nursery', address: '' }; }
}

/** One update plus everything needed to render or gate it. */
async function loadUpdate(db, id) {
  const { rows } = await db.query(`
    SELECT r.*,
           c.first_name, c.last_name, c.preferred_name, c.date_of_birth,
           c.key_person_id, c.room_id, c.start_date, c.leave_date,
           c.first_name || ' ' || c.last_name AS child_name,
           rm.name AS room_name,
           s.first_name || ' ' || s.last_name AS author_name,
           a.first_name || ' ' || a.last_name AS assigned_name,
           a.role AS assigned_role
      FROM reports r
      JOIN children c    ON c.id = r.child_id
      LEFT JOIN rooms rm ON rm.id = c.room_id
      LEFT JOIN staff s  ON s.id = r.staff_id
      LEFT JOIN staff a  ON a.id = r.assigned_staff_id
     WHERE r.id = $1 AND r.report_type = $2`, [id, REPORT_TYPE]);
  return rows[0] || null;
}

function mayHandle(user, row) {
  if (!user || !row) return false;
  if (isManager(user)) return true;
  if (Number(row.assigned_staff_id) === Number(user.id)) return true;
  if (Number(row.key_person_id) === Number(user.id)) return true;
  // b404-C — the room leader of the child's room reads, edits and approves.
  if (user.role === 'room_leader' && user._room_id && row.room_id
      && Number(user._room_id) === Number(row.room_id)) return true;
  return false;
}

const parseContent = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return {}; } })() : (v || {}));

function docState(r) {
  if (!r || !r.report_id) return 'not_started';
  // b574 — a discarded "unfinished from an earlier term" draft. Kept (never
  // deleted), just out of everyone's way.
  if (r.report_status === 'cancelled') return 'discarded';
  if (r.report_status === 'sent') return 'shared';
  if (r.report_status === 'drafting') return 'drafting';
  // b404-C's approval handshake: the key person has sent it on and is waiting.
  if (r.approval_state === 'with_room_leader') return 'awaiting_review';
  return 'draft';
}

/** A cycle_key ('2026-2027/autumn-1') in the words on the calendar. */
function cycleLabel(cycles, key) {
  if (!key) return null;
  const c = TC.cycleByKey(cycles, key);
  return c ? c.label : key;
}

/** { id: name } for the room ids asked about. Never throws; missing ids are absent. */
async function roomNamesFor(db, ids) {
  const want = [...new Set((ids || []).filter(n => Number.isInteger(n)))];
  if (!want.length) return {};
  try {
    const { rows } = await db.query('SELECT id, name FROM rooms WHERE id = ANY($1::int[])', [want]);
    return Object.fromEntries(rows.map(r => [r.id, r.name]));
  } catch (_) { return {}; }
}

/** Key person; failing that the room lead; failing that the managers. */
async function routeTo(db, child) {
  if (child.key_person_id) return { staff_id: child.key_person_id, via: 'key_person', reason: null };
  if (resolveRoomLeader && child.room_id) {
    try {
      const lead = await resolveRoomLeader(db, child.room_id);
      if (lead) return { staff_id: lead.id, via: 'room_lead',
        reason: `${child.first_name || 'This child'} has no key person, so this update has come to you as the room lead.` };
    } catch (_) { /* fall through */ }
  }
  return { staff_id: null, via: 'managers',
    reason: 'This child has no key person and no room lead could be identified, so the update has gone to the management team.' };
}

/**
 * The row as the PDF renderer wants it: parent-facing sections only, citations
 * stripped, a real title rather than titleCase('termly_update').
 */
function renderable(row) {
  const content = parseContent(row.content);
  if (content.kind !== 'termly_update') {
    // Not one of ours — an imported document that happens to share the type.
    // Hand it back untouched so b238's own shape-flattening deals with it.
    return Object.assign({}, row, { display_title: 'Progress Update' });
  }
  const signed = content.approved_by || null;
  const author = signed && signed.name
    ? `${signed.name}${signed.role ? ', ' + signed.role : ''}`
    : row.author_name;
  const title = content.cycle && content.cycle.label
    ? `Progress Update — ${content.cycle.label}` : 'Progress Update';
  return Object.assign({}, row, {
    display_title: title,
    author_name: author,
    content: { sections: TU.printableSections(content) },
  });
}

/** Render, cache to disk, record on the row. Mirrors b238/b243. */
async function writePdf(db, row) {
  if (row.source === 'eylog' && row.pdf_path) {
    const abs = nodePath.resolve(REPORTS_PDF_DIR, nodePath.basename(row.pdf_path));
    return fsp.readFile(abs);
  }
  const setting = await settingHeader(db);
  const buf = await renderReportPdf(renderable(row), setting);
  const stored = `report-${row.id}.pdf`;
  try {
    await fsp.mkdir(REPORTS_PDF_DIR, { recursive: true });
    await fsp.writeFile(nodePath.join(REPORTS_PDF_DIR, stored), buf);
    await db.query(
      `UPDATE reports SET pdf_path=$2, pdf_generated_at=now(), pdf_bytes=$3,
                          source=COALESCE(source,'wren')
        WHERE id=$1`, [row.id, stored, buf.length]);
  } catch (e) {
    console.error('[b246] could not cache update PDF', row.id, e.message);
  }
  return buf;
}

// ── The drafting job ─────────────────────────────────────────────────────────
// In-process and fire-and-forget, like b243: the practitioner gets the row back
// immediately and the model takes as long as it takes. The in-flight set stops a
// double-tap starting two runs against the same row.
const _drafting = new Set();

/* b359 (2026-09-29) — runDraft gained an options bag so ONE drafting path can
 * serve both b246's per-child button and b359's per-key-person run. Called with
 * no second argument it does exactly what it did before, line for line:
 *
 *   opts.evidence   → TU.gatherEvidence  (b359 passes { allHistory, historyLimit })
 *   opts.draft      → TU.buildDraft      (b359 passes { redactor, onPrompt })
 *   opts.afterDraft → hook run with the finished content BEFORE it is stored,
 *                     so b359 can attach the card/activity suggestions without
 *                     a second UPDATE and without a half-written row ever
 *                     existing
 *   opts.notify     → false suppresses the per-child notification. Twenty
 *                     children is twenty bells otherwise, and b359 rings once
 *                     for the run.
 *
 * It now RETURNS a small result object. Nothing read the old undefined. */
async function runDraft(reportId, opts = {}) {
  if (_drafting.has(reportId)) return { ok: false, reason: 'already_drafting' };
  _drafting.add(reportId);
  const db = getPool();
  try {
    const row = await loadUpdate(db, reportId);
    if (!row) return { ok: false, reason: 'not_found' };
    if (row.status !== 'drafting') return { ok: false, reason: 'not_drafting', status: row.status };

    const { cycles, config } = await TC.loadCycles(db);
    const cycle = TC.cycleByKey(cycles, row.cycle_key);
    if (!cycle) throw new Error(`the term calendar no longer has a half-term for ${row.cycle_key}`);

    const ev = await TU.gatherEvidence(db, row.child_id, cycle, opts.evidence || {});
    /* b688 (1 Dec 2026) — Wren no longer drafts a termly update unless it is asked to.
     * settings.termly_ai_draft_default (false after b688) decides for every caller that
     * does not say; opts.ai === true is an explicit ask (b359's per-key-person run). With
     * the model off the written sections come back empty for the key person, who picks
     * their evidence and writes on /ey/termly-write. */
    let useModel = true;
    try { useModel = opts.ai != null ? !!opts.ai : await require('../lib/termly-evidence').aiDraftDefault(db); }
    catch (_) { useModel = true; }      // b688's library missing: behave exactly as before
    const content = await TU.buildDraft(ev,
      useModel ? (opts.draft || {}) : Object.assign({}, opts.draft || {}, { noModel: true }));
    if (typeof opts.afterDraft === 'function') {
      await opts.afterDraft({ db, row, cycle, ev, content });
    }
    const dest = await routeTo(db, row);
    content.routing = dest;
    content.config = { due_weeks: config.due_weeks, overdue_weeks: config.overdue_weeks,
                       min_days: config.min_days, anchor: config.anchor };

    await db.query(`
      UPDATE reports
         SET content = $2, status = 'awaiting_review', assigned_staff_id = COALESCE(assigned_staff_id, $3),
             ai_generated = $4, lifecycle_status = 'draft', updated_at = now()
       WHERE id = $1`, [reportId, JSON.stringify(content), dest.staff_id, useModel]);

    const childName = `${row.first_name || ''} ${row.last_name || ''}`.trim();
    const target = row.assigned_staff_id || dest.staff_id;
    const title = useModel
      ? `Progress update ready to review — ${childName}`
      : `Progress update ready to write — ${childName}`;
    const body = (useModel ? [
      `Wren has drafted ${childName}'s ${cycle.label} progress update from their own records.`,
      'Read it, add the next steps and the cards you want to use, then approve and send it.',
      dest.reason,
    ] : [
      `${childName}'s records for the ${cycle.label} progress update are ready.`,
      'Pick the evidence you want to see, then write it in your own words.',
      dest.reason,
    ]).filter(Boolean).join(' ');
    const link = useModel ? `/ey/termly-update?id=${reportId}` : `/ey/termly-write?id=${reportId}`;
    if (opts.notify === false) {
      // b359 — the run tells the key person once, about all of them.
    } else if (target) {
      notify('termly_update_draft', 'staff', target, title, body,
        { priority: 'normal', relatedTable: 'children', relatedId: row.child_id, link });
    } else {
      notify('termly_update_draft', 'all-managers', null, title, body,
        { priority: 'normal', relatedTable: 'children', relatedId: row.child_id, link });
    }
    return { ok: true, id: reportId, child_id: row.child_id, content };
  } catch (e) {
    console.error('[b246] draft failed for report', reportId, e.message);
    // Never leave an update stuck in 'drafting'. Put it in front of the person it
    // belongs to, with the failure written down.
    try {
      await db.query(`
        UPDATE reports
           SET status='awaiting_review',
               content = COALESCE(content,'{}'::jsonb) ||
                         jsonb_build_object('draft_error', $2::text, 'kind', 'termly_update'),
               updated_at = now()
         WHERE id=$1 AND status='drafting'`, [reportId, e.message]);
    } catch (e2) { console.error('[b246] could not record draft failure', e2.message); }
    return { ok: false, reason: 'draft_failed', error: e.message, id: reportId };
  } finally {
    _drafting.delete(reportId);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// GET /cycle — the schedule, straight off Ealing's dates
// ═══════════════════════════════════════════════════════════════════════════
router.get('/cycle', async (req, res) => {
  try {
    const db = getPool();
    const { cycles, config, terms } = await TC.loadCycles(db);
    const on = onParam(req) || TC.ymd(new Date());
    const current = TC.currentCycle(cycles, on);
    const next = TC.nextCycle(cycles, on);
    res.json({
      on,
      config,
      current, next,
      // Said out loud rather than logged: an exhausted calendar produces an empty
      // board, which reads exactly like a board with nothing outstanding.
      calendar: TC.calendarHealth(cycles, on),
      source: terms.length ? (terms[0].source || null) : null,
      cycles: cycles.map(c => ({
        key: c.key, label: c.label, name: c.name, academic_year: c.academic_year,
        term_start: c.term_start, term_end: c.term_end,
        opens_on: c.opens_on, due_on: c.due_on, overdue_on: c.overdue_on,
        reviews: c.reviews, closures: c.closures,
      })),
      sections: TU.SECTIONS.map(s => ({ key: s.key, heading: s.heading, modelled: s.modelled })),
    });
  } catch (e) {
    console.error('termly-update cycle:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /queue — who is owed one, and where each has got to
// ═══════════════════════════════════════════════════════════════════════════
router.get('/queue', async (req, res) => {
  try {
    const db = getPool();
    const on = onParam(req) || TC.ymd(new Date());
    const { cycles, config } = await TC.loadCycles(db);
    const cycle = req.query.cycle_key
      ? TC.cycleByKey(cycles, String(req.query.cycle_key))
      : TC.currentCycle(cycles, on);

    // b568 — which scope was asked for, and which one this person may actually
    // have. Resolved before the WHERE is built so the answer can report it.
    const ownRoom = Number.isInteger(req.user._room_id) ? req.user._room_id : null;
    const askedRoom = /^\d+$/.test(req.query.room_id || '') ? parseInt(req.query.room_id, 10) : null;
    const wantsRoom = String(req.query.scope || '') === 'room';
    let scopeMode = 'mine';
    let scopeRoomId = null;
    if (wantsRoom) {
      if (isLead(req.user)) {
        scopeRoomId = askedRoom != null ? askedRoom : ownRoom;   // a lead with no room sees every room
        scopeMode = 'room';
      } else if (ownRoom != null) {
        scopeRoomId = ownRoom;                                   // never the posted one
        scopeMode = 'room';
      } // else: no room on file — stay on 'mine' and say so below
    }

    const params = [];
    const conds = ['c.is_active = true'];
    if (scopeMode === 'room') {
      if (scopeRoomId != null) { params.push(scopeRoomId); conds.push(`c.room_id = $${params.length}`); }
    } else if (!isLead(req.user)) {
      params.push(req.user.id); conds.push(`c.key_person_id = $${params.length}`);
    } else if (req.query.mine === '1') {
      params.push(req.user.id); conds.push(`c.key_person_id = $${params.length}`);
    } else if (/^\d+$/.test(req.query.key_person_id || '')) {
      params.push(parseInt(req.query.key_person_id, 10)); conds.push(`c.key_person_id = $${params.length}`);
    }
    // The pre-b568 ?room_id= filter, unchanged — it NARROWS whatever scope is in
    // force. Skipped when scope=room has already applied the same column, so a
    // lead passing both does not get the predicate twice.
    if (scopeMode !== 'room' && askedRoom != null) {
      params.push(askedRoom); conds.push(`c.room_id = $${params.length}`);
    }

    // The child list, their last termly update from EITHER source, and the b246
    // document for this cycle if one has been started. One query rather than
    // three round trips per child.
    params.push(cycle ? cycle.key : null);
    const cycleParam = `$${params.length}`;
    const { rows } = await db.query(`
      SELECT c.id AS child_id, c.first_name, c.last_name, c.preferred_name,
             c.room_id, c.key_person_id,
             to_char(c.start_date,'YYYY-MM-DD') AS start_date,
             to_char(c.leave_date,'YYYY-MM-DD') AS leave_date,
             rm.name AS room_name,
             kp.first_name || ' ' || kp.last_name AS key_person_name,
             obs.last_obs_date, obs.last_obs_id,
             doc.id AS report_id, doc.status AS report_status,
             to_char(doc.sent_at,'YYYY-MM-DD') AS report_sent_on,
             doc.assigned_staff_id, doc.approval_state, doc.staff_id AS author_staff_id,
             a.first_name || ' ' || a.last_name AS assigned_name,
             au.first_name || ' ' || au.last_name AS author_name,
             sent.last_sent_date, sent.last_sent_id, sent.last_sent_cycle,
             other.other_id, other.other_cycle, other.other_status,
             dup.dup_id, dup.dup_status
        FROM children c
        LEFT JOIN rooms rm ON rm.id = c.room_id
        LEFT JOIN staff kp ON kp.id = c.key_person_id
        LEFT JOIN LATERAL (
          SELECT to_char(o.created_at,'YYYY-MM-DD') AS last_obs_date, o.id AS last_obs_id
            FROM observations o
           WHERE o.child_id = c.id AND o.termly_update = true AND o.moved_to_report_id IS NULL AND o.deleted_at IS NULL
           ORDER BY o.created_at DESC LIMIT 1) obs ON true
        LEFT JOIN LATERAL (
          SELECT r.id, r.status, r.sent_at, r.assigned_staff_id, r.staff_id,
                 r.content->'approval'->>'state' AS approval_state
            FROM reports r
           WHERE r.child_id = c.id AND r.report_type = 'termly_update'
             AND r.cycle_key = ${cycleParam}
           /* b574 — prefer the canonical row (duplicate_of IS NULL) when the
              move script left two for the same cycle; see the dup join below. */
           /* bugs-1124 — but a SENT row always wins: when the observation form
              and the termly page both wrote this half-term's update, the one the
              family already has is the real one. Preferring the unsent canonical
              draft showed "Draft · 2 versions" for 5 children whose update had
              gone home on 2–10 Nov, and invited a second send. */
           ORDER BY (r.status = 'sent') DESC, (r.duplicate_of IS NULL) DESC, r.id DESC LIMIT 1) doc ON true
        /* b574 — the OTHER row, when this cycle holds a migrated duplicate
           alongside the one already there. "2 versions — open both, keep one." */
        LEFT JOIN LATERAL (
          SELECT r4.id AS dup_id, r4.status AS dup_status
            FROM reports r4
           WHERE r4.child_id = c.id AND r4.report_type = 'termly_update'
             AND r4.cycle_key = ${cycleParam} AND r4.id <> doc.id
             -- b574 — a discarded duplicate has been dealt with; stop saying "2 versions".
             AND r4.status <> 'cancelled'
           ORDER BY r4.id DESC LIMIT 1) dup ON true
        LEFT JOIN LATERAL (
          SELECT to_char(r2.sent_at,'YYYY-MM-DD') AS last_sent_date,
                 r2.id AS last_sent_id, r2.cycle_key AS last_sent_cycle
            FROM reports r2
           WHERE r2.child_id = c.id AND r2.report_type = 'termly_update'
             AND r2.sent_at IS NOT NULL
           ORDER BY r2.sent_at DESC, r2.id DESC LIMIT 1) sent ON true
        /* b568 — the draft that is open in a DIFFERENT half-term. Nine of prod's
           drafts were written for Autumn 1; the board is scoped to the cycle that
           is live, so from November they were invisible and the room read as "no
           termly updates". The row now points at them instead of hiding them.
           b574 — also excludes a discarded ("Unfinished from earlier terms")
           draft someone has already dealt with. */
        LEFT JOIN LATERAL (
          SELECT r3.id AS other_id, r3.cycle_key AS other_cycle, r3.status AS other_status
            FROM reports r3
           WHERE r3.child_id = c.id AND r3.report_type = 'termly_update'
             AND r3.status NOT IN ('sent', 'cancelled')
             AND r3.cycle_key IS DISTINCT FROM ${cycleParam}
           ORDER BY r3.cycle_key DESC, r3.id DESC LIMIT 1) other ON true
        LEFT JOIN staff a  ON a.id = doc.assigned_staff_id
        LEFT JOIN staff au ON au.id = doc.staff_id
       WHERE ${conds.join(' AND ')}
       ORDER BY c.first_name, c.last_name
       LIMIT 400`, params);

    const counts = { done: 0, in_progress: 0, due: 0, overdue: 0, upcoming: 0, not_applicable: 0 };
    const children = rows.map(r => {
      // The cycle is satisfied by EITHER path: a sent b246 document, or the
      // pre-b246 observation flag. Whichever is later.
      const last = [r.last_obs_date, r.last_sent_date].filter(Boolean).sort().pop() || null;
      // …and a document written FOR this half-term satisfies it on any date it
      // was sent. Same rule as src/services/termly-status.js, and the reason is
      // the same: an update sent in the last week of the holiday for the term
      // that is about to start would otherwise leave the cycle looking open.
      const sentThisCycle = (r.report_id && r.report_status === 'sent') ? cycle.opens_on : null;
      const effective = [last, sentThisCycle].filter(Boolean).sort().pop() || null;
      const st = TC.statusFor(cycle, { start_date: r.start_date, leave_date: r.leave_date }, effective, on, config);
      // b568 — read BEFORE the in_progress override below, which only ever
      // rewrites due/overdue/upcoming, so this stays the honest answer to "is
      // this child owed this half-term's update at all".
      const owed = st.state !== 'not_applicable';
      // A draft in hand outranks "overdue": somebody is on it.
      if (r.report_id && r.report_status !== 'sent' && ['due', 'overdue', 'upcoming'].includes(st.state)) {
        st.state = 'in_progress';
      }
      counts[st.state] = (counts[st.state] || 0) + 1;
      return {
        child_id: r.child_id,
        name: [(r.preferred_name || r.first_name), r.last_name].filter(Boolean).join(' '),
        room_id: r.room_id, room_name: r.room_name,
        key_person_id: r.key_person_id, key_person_name: r.key_person_name,
        last_update: last,
        last_update_source: last && last === r.last_sent_date ? 'termly_update' : (last ? 'observation' : null),
        report_id: r.report_id || null,
        report_status: r.report_status || null,
        report_sent_on: r.report_sent_on || null,
        approval_state: r.approval_state || null,
        assigned_staff_id: r.assigned_staff_id || null,
        assigned_name: r.assigned_name || null,
        // b574 — who actually wrote it, so a practitioner can tell a drafts
        // list is showing someone else's work (e.g. after the move script, or
        // a room-leader covering another key person's caseload).
        author_staff_id: r.author_staff_id || null,
        author_name: r.author_name || null,
        state: st.state, reason: st.reason, days_over: st.days_over,
        // b568 — the document's OWN state, in the four words a practitioner
        // reads on the tablet. `state` above is the schedule's verdict (due /
        // overdue / …) and the two answer different questions; conflating them
        // is why a child with a draft on file still showed a "Start" button.
        doc_state: docState(r),
        shared_on: r.report_status === 'sent' ? (r.report_sent_on || null) : null,
        owed,
        last_shared: r.last_sent_id
          ? { id: r.last_sent_id, cycle_key: r.last_sent_cycle,
              cycle_label: cycleLabel(cycles, r.last_sent_cycle), sent_on: r.last_sent_date }
          : null,
        other_open: r.other_id
          ? { id: r.other_id, cycle_key: r.other_cycle,
              cycle_label: cycleLabel(cycles, r.other_cycle), status: r.other_status }
          : null,
        // b574 — "2 versions" for this exact cycle. See the dup LATERAL above.
        duplicate: r.dup_id ? { id: r.dup_id, status: r.dup_status } : null,
        // b568 — what this person may DO with this row, decided by the SAME
        // rules the endpoints enforce (mayHandle / POST start's key-person
        // check), so the room view can show a colleague's child's state without
        // offering a button that is going to 403. ?scope=room widens what you
        // can SEE; it widens nothing about what you can open.
        can_open: isManager(req.user)
          || Number(r.assigned_staff_id) === Number(req.user.id)
          || Number(r.key_person_id) === Number(req.user.id)
          || (req.user.role === 'room_leader' && req.user._room_id && r.room_id
              && Number(req.user._room_id) === Number(r.room_id)),
        can_start: isLead(req.user) || Number(r.key_person_id) === Number(req.user.id),
      };
    });

    const ORDER = { overdue: 0, due: 1, in_progress: 2, upcoming: 3, done: 4, not_applicable: 5 };
    children.sort((a, b) => (ORDER[a.state] - ORDER[b.state]) || a.name.localeCompare(b.name));

    // b568 — "9 of 22 started · 0 shared", counted over the children actually
    // in the answer so the figure and the list below it can never disagree.
    const summary = {
      children: children.length,
      owed: children.filter(c => c.owed).length,
      started: children.filter(c => c.doc_state !== 'not_started').length,
      shared: children.filter(c => c.doc_state === 'shared').length,
      drafts_in_other_cycles: children.filter(c => c.doc_state === 'not_started' && c.other_open).length,
    };

    // Room names for the switch. Read from the rooms table, not from the rows
    // above: an empty room still needs a label, and so does "my room" when the
    // answer happens to be scoped to key children.
    const roomNames = await roomNamesFor(db, [scopeRoomId, ownRoom]);
    const scopeRoomName = scopeRoomId != null ? (roomNames[scopeRoomId] || null) : null;
    const ownRoomName = ownRoom != null ? (roomNames[ownRoom] || null) : null;

    res.json({
      on, cycle, config, counts, children, summary,
      // Which scope the answer is actually in, and which ones this person may
      // ask for. The page draws its switch from this rather than guessing from
      // the role — a practitioner with no room gets no switch, not a dead one.
      scope: {
        mode: scopeMode,
        room_id: scopeRoomId,
        room_name: scopeRoomName,
        own_room_id: ownRoom,
        own_room_name: ownRoomName,
        can_room: isLead(req.user) || ownRoom != null,
        asked: String(req.query.scope || '') || null,
      },
      cycles: cycles.map(c => ({ key: c.key, label: c.label, opens_on: c.opens_on,
                                 due_on: c.due_on, closes_on: c.closes_on })),
      calendar: TC.calendarHealth(cycles, on),
    });
  } catch (e) {
    console.error('termly-update queue:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /child/:childId/state — one child, in words (b568, 2026-11-06)
// ═══════════════════════════════════════════════════════════════════════════
router.get('/child/:childId/state', async (req, res) => {
  const childId = parseInt(req.params.childId, 10);
  if (!Number.isInteger(childId)) return res.status(400).json({ error: 'child id required' });
  try {
    const db = getPool();
    const { rows: kids } = await db.query(`
      SELECT c.id, c.key_person_id, c.room_id, rm.name AS room_name,
             kp.first_name || ' ' || kp.last_name AS key_person_name,
             to_char(c.start_date,'YYYY-MM-DD') AS start_date,
             to_char(c.leave_date,'YYYY-MM-DD') AS leave_date
        FROM children c
        LEFT JOIN rooms rm ON rm.id = c.room_id
        LEFT JOIN staff kp ON kp.id = c.key_person_id
       WHERE c.id = $1`, [childId]);
    if (!kids.length) return res.status(404).json({ error: 'Not found' });
    const child = kids[0];

    const isKeyPerson = Number(child.key_person_id) === Number(req.user.id);
    const sameRoom = child.room_id != null && Number(req.user._room_id) === Number(child.room_id);
    if (!isLead(req.user) && !isKeyPerson && !sameRoom) {
      // the child page only asks whether to draw the card (bug 113): answer no instead of refusing
      if (req.query.card === '1') return res.json({ not_yours: true });
      return res.status(403).json({ error: 'This child is not in your room and is not one of your key children.' });
    }

    const on = onParam(req) || TC.ymd(new Date());
    const { cycles, config } = await TC.loadCycles(db);
    const cycle = req.query.cycle_key
      ? TC.cycleByKey(cycles, String(req.query.cycle_key))
      : TC.currentCycle(cycles, on);

    // This cycle's document, the last one SENT, and any open draft elsewhere —
    // the same three facts /queue reports per row, read for one child.
    const { rows: docs } = await db.query(`
      SELECT id, cycle_key, status, assigned_staff_id, duplicate_of,
             to_char(sent_at,'YYYY-MM-DD') AS sent_on,
             content->'approval'->>'state' AS approval_state
        FROM reports
       WHERE child_id = $1 AND report_type = $2
       ORDER BY id DESC`, [childId, REPORT_TYPE]);

    // b574 — a cycle can (briefly, after the move script) hold two rows: the
    // one that was already there and the one moved in alongside it. The one
    // with duplicate_of IS NULL is "this cycle's" document; the other is
    // reported separately so the card can say "2 versions" rather than
    // picking one arbitrarily.
    const sameCycle = cycle ? docs.filter(d => d.cycle_key === cycle.key) : [];
    // bugs-1124 — a sent row wins over an unsent draft for the same cycle (same rule as /queue).
    const thisCycle = sameCycle.find(d => d.status === 'sent')
      || sameCycle.find(d => d.duplicate_of == null) || sameCycle[0] || null;
    // b574 — a discarded duplicate has been dealt with; stop saying "2 versions".
    const duplicate = sameCycle.find(d => d !== thisCycle && d.status !== 'cancelled') || null;
    const lastShared = docs.filter(d => d.status === 'sent' && d.sent_on)
      .sort((a, b) => (a.sent_on < b.sent_on ? 1 : a.sent_on > b.sent_on ? -1 : 0))[0] || null;
    const otherOpen = docs.find(d => d.status !== 'sent' && d.status !== 'cancelled'
      && (!cycle || d.cycle_key !== cycle.key)) || null;

    const doc_state = docState(thisCycle ? {
      report_id: thisCycle.id, report_status: thisCycle.status, approval_state: thisCycle.approval_state,
    } : null);

    // Observations: how many exist, and how many a family can see. COUNTS ONLY —
    // no row content leaves this endpoint (CLAUDE.md §8 DB working rule).
    let obs = { total: 0, shared: 0, unshared: 0 };
    try {
      const { rows: o } = await db.query(`
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE shared_with_parents IS TRUE)::int AS shared
          FROM observations WHERE child_id = $1 AND deleted_at IS NULL`, [childId]);
      obs = { total: o[0].total, shared: o[0].shared, unshared: o[0].total - o[0].shared };
    } catch (_) { /* leave the zeros; the card degrades to "no update" wording */ }

    const owed = cycle ? TC.owedBy(cycle, child, config) : { owed: false, reason: null };

    res.json({
      child_id: childId,
      room_id: child.room_id, room_name: child.room_name,
      key_person_id: child.key_person_id, key_person_name: child.key_person_name || null,
      cycle: cycle ? { key: cycle.key, label: cycle.label, opens_on: cycle.opens_on,
                       due_on: cycle.due_on, overdue_on: cycle.overdue_on } : null,
      calendar: TC.calendarHealth(cycles, on),
      doc_state,
      report_id: thisCycle ? thisCycle.id : null,
      report_status: thisCycle ? thisCycle.status : null,
      shared_on: doc_state === 'shared' && thisCycle ? thisCycle.sent_on : null,
      owed: owed.owed, owed_reason: owed.reason,
      last_shared: lastShared
        ? { id: lastShared.id, cycle_key: lastShared.cycle_key,
            cycle_label: cycleLabel(cycles, lastShared.cycle_key), sent_on: lastShared.sent_on }
        : null,
      other_open: otherOpen
        ? { id: otherOpen.id, cycle_key: otherOpen.cycle_key,
            cycle_label: cycleLabel(cycles, otherOpen.cycle_key), status: otherOpen.status }
        : null,
      // b574 — "2 versions, open both, keep one". Only ever set in the window
      // between the move script running and someone resolving it.
      duplicate: duplicate ? { id: duplicate.id, status: duplicate.status } : null,
      observations: obs,
      // What this person may DO, decided here so the page never offers a button
      // that is going to 403. Mirrors POST /child/:id/start and GET /:id.
      can_start: isLead(req.user) || isKeyPerson,
      can_open: isLead(req.user) || isKeyPerson
        || (req.user.role === 'room_leader' && sameRoom)
        || (thisCycle ? Number(thisCycle.assigned_staff_id) === Number(req.user.id) : false),
    });
  } catch (e) {
    console.error('termly-update child state:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /child/:childId/start — open (or reopen) this child's update
// ═══════════════════════════════════════════════════════════════════════════
/**
 * The ONLY way a termly update comes into existence. A practitioner opens a
 * child; the model then drafts from that child's records. There is no nightly
 * job and no bulk button — see the note at the top of this file.
 *
 * Idempotent by construction: reports_termly_update_cycle_uq makes one update per
 * child per cycle a database fact, and the ON CONFLICT below returns the existing
 * row rather than erroring. Three people opening the same child on the first
 * Monday of term get the same document.
 */
router.post('/child/:childId/start', async (req, res) => {
  const childId = parseInt(req.params.childId, 10);
  if (!Number.isInteger(childId)) return res.status(400).json({ error: 'child id required' });
  try {
    const db = getPool();
    const { rows: kids } = await db.query(`
      SELECT c.id, c.first_name, c.last_name, c.key_person_id, c.room_id,
             to_char(c.start_date,'YYYY-MM-DD') AS start_date,
             to_char(c.leave_date,'YYYY-MM-DD') AS leave_date
        FROM children c WHERE c.id = $1`, [childId]);
    if (!kids.length) return res.status(404).json({ error: 'Not found' });
    const child = kids[0];
    if (!isLead(req.user) && Number(child.key_person_id) !== Number(req.user.id)) {
      return res.status(403).json({ error: 'This is not one of your key children.' });
    }

    const on = (req.body && /^\d{4}-\d{2}-\d{2}$/.test(req.body.on)) ? req.body.on : TC.ymd(new Date());
    const { cycles, config } = await TC.loadCycles(db);
    const wanted = (req.body && req.body.cycle_key) ? String(req.body.cycle_key) : null;
    const cycle = wanted ? TC.cycleByKey(cycles, wanted) : TC.currentCycle(cycles, on);
    if (!cycle) {
      return res.status(409).json({
        error: 'No termly-update cycle covers this date.',
        calendar: TC.calendarHealth(cycles, on),
      });
    }
    // A child not owed this cycle is not blocked from having one — a keyperson
    // may have a good reason — but the reason is recorded on the row so the
    // review screen can say why it exists out of turn.
    const owed = TC.owedBy(cycle, child, config);

    const dest = await routeTo(db, child);
    const { rows } = await db.query(`
      INSERT INTO reports (child_id, staff_id, report_type, cycle_key, status,
                           assigned_staff_id, lifecycle_status, ai_generated,
                           shared_with_parents, content, created_at, updated_at)
      VALUES ($1, $2, $3, $4, 'drafting', $5, 'draft', false, false, $6::jsonb, now(), now())
      ON CONFLICT (child_id, cycle_key) WHERE report_type = 'termly_update' AND cycle_key IS NOT NULL AND duplicate_of IS NULL
        DO UPDATE SET updated_at = now()
      RETURNING id, status, cycle_key, (xmax = 0) AS inserted`,
      [childId, req.user.id, REPORT_TYPE, cycle.key, dest.staff_id,
       JSON.stringify({ kind: 'termly_update', version: 1, status_note: 'Gathering the records…',
                        cycle: { key: cycle.key, label: cycle.label },
                        out_of_turn: owed.owed ? null : owed.reason })]);

    const row = rows[0];
    if (row.inserted) setImmediate(() => runDraft(row.id));
    // b688 — tells the page whether Wren is drafting this, or the key person writes it.
    let draftsOn = true;
    try { draftsOn = await require('../lib/termly-evidence').aiDraftDefault(db); } catch (_) { draftsOn = true; }
    res.status(row.inserted ? 201 : 200).json({
      ok: true, id: row.id, status: row.status, cycle_key: row.cycle_key,
      created: !!row.inserted, cycle,
      ai_draft_default: draftsOn, write_url: `/ey/termly-write?id=${row.id}`,
      out_of_turn: owed.owed ? null : owed.reason,
    });
  } catch (e) {
    console.error('termly-update start:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// b611 (23 Nov 2026) — tracking and planning INSIDE the termly update
// ═══════════════════════════════════════════════════════════════════════════
let FS_SWITCH = null;
try { FS_SWITCH = require('../lib/fledge-switch'); } catch (_) { FS_SWITCH = null; }

const TRACKER_STATUSES = ['not_yet', 'emerging', 'observed', 'developing', 'secure'];
const PLAN_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const FW_LABELS = {
  birth_to_5_la: 'Imported framework', birth_to_5: 'Imported framework (legacy)',
  eyfs_statutory: 'Early Learning Goals', development_matters: 'Development Matters',
  eylog_dev_matters: 'Development Matters (EyLog)', fledge: 'Fledge',
  eydj: 'EYDJ (SEN)', custom_meadowbrook_curriculum: 'Meadowbrook Curriculum',
};

/** [loMonths, hiMonths) from a band label — null when it has no age in it. */
function bandMonths(label) {
  const s = String(label || '');
  let m = s.match(/(\d+)\s*(?:-|–|to)\s*(\d+)\s*\+?\s*months/i);
  if (m) return [parseInt(m[1], 10), parseInt(m[2], 10)];
  m = s.match(/(\d+)\s*\+\s*months/i);
  if (m) return [parseInt(m[1], 10), 999];
  return null;
}
function ageMonths(dob, on) {
  if (!dob) return null;
  const d = new Date(dob), t = on ? new Date(on) : new Date();
  if (isNaN(d)) return null;
  let m = (t.getUTCFullYear() - d.getUTCFullYear()) * 12 + (t.getUTCMonth() - d.getUTCMonth());
  if (t.getUTCDate() < d.getUTCDate()) m--;
  return Math.max(0, m);
}
/** The Monday on or before a YYYY-MM-DD date, as YYYY-MM-DD. */
function mondayOf(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return null;
  const d = new Date(s + 'T00:00:00Z');
  if (isNaN(d)) return null;
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

async function defaultFrameworkFor(db) {
  let fw = null;
  try { const { rows } = await db.query(`SELECT value FROM settings WHERE key='default_framework'`); fw = rows[0] && rows[0].value; } catch (_) {}
  fw = fw || 'birth_to_5_la';
  try {
    if (FS_SWITCH && FS_SWITCH.isFledgeKey(fw) && !(await FS_SWITCH.isFledgeEnabled(db))) fw = FS_SWITCH.OFF_FALLBACK;
  } catch (_) {}
  return fw;
}

/** Regenerate content.tracking + the tracking section from the tracker table. */
async function refreshTracking(db, reportId, staffId) {
  const row = await loadUpdate(db, reportId);
  const content = parseContent(row.content);
  const { cycles } = await TC.loadCycles(db);
  const cycle = TC.cycleByKey(cycles, row.cycle_key) || TC.currentCycle(cycles, TC.ymd(new Date()));
  const ev = await TU.gatherEvidence(db, row.child_id, cycle, {});
  content.tracking = {
    framework: ev.tracker.framework, total: ev.tracker.total, by_status: ev.tracker.by_status,
    areas: ev.tracker.areas, moved: ev.tracker.moved.slice(0, 40),
  };
  const hasTracking = ev.tracker.total > 0 || !!(ev.ranges && ev.ranges.areas.length);
  content.sections = (Array.isArray(content.sections) ? content.sections : []).map(s => {
    if (s.key !== 'tracking') return s;
    // bugs-1124 — "Leave it out" empties the section (edited, blank). Adding a
    // statement afterwards should bring it back, not leave it blank forever;
    // a section with the practitioner's own words in it is still never touched.
    const leftOut = s.edited_by_practitioner && !String(s.body || '').trim();
    if (s.edited_by_practitioner && !(leftOut && hasTracking)) return s;
    return Object.assign({}, s, {
      body: TU.renderTracking(ev),
      sufficient: hasTracking,
      placeholder: !hasTracking,
      edited_by_practitioner: false,
    });
  });
  content.last_edited_by = { staff_id: staffId, at: new Date().toISOString() };
  await db.query('UPDATE reports SET content=$2, updated_at=now() WHERE id=$1', [reportId, JSON.stringify(content)]);
  return content;
}

async function loadHandled(req, res) {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) { res.status(404).json({ error: 'Not found' }); return null; }
  const db = getPool();
  const row = await loadUpdate(db, id);
  if (!row) { res.status(404).json({ error: 'Not found' }); return null; }
  if (!mayHandle(req.user, row)) { res.status(403).json({ error: 'This update belongs to another key person' }); return null; }
  return { db, row, id };
}

// GET /:id/tracking — this child's tracker rows + statements still on offer for their age
router.get('/:id/tracking', async (req, res) => {
  try {
    const h = await loadHandled(req, res); if (!h) return;
    const { db, row } = h;
    const { rows: [kid] } = await db.query(`SELECT first_name, date_of_birth FROM children WHERE id=$1`, [row.child_id]);
    const age = ageMonths(kid && kid.date_of_birth);
    const framework = await defaultFrameworkFor(db);
    const { rows: tracked } = await db.query(`
      SELECT id, framework, area, aspect, age_range, statement, status, statement_id,
             to_char(assessed_at,'YYYY-MM-DD') AS assessed_on
        FROM framework_tracker
       WHERE child_id=$1 AND COALESCE(framework,'') <> 'coel'
       ORDER BY area, aspect, assessed_at DESC NULLS LAST, id DESC LIMIT 400`, [row.child_id]);

    let offered = [], bandNote = null;
    if (age == null) bandNote = 'No date of birth on file, so Wren cannot pick the age band — search the statements instead.';
    else {
      const { rows: stmts } = await db.query(`
        SELECT id, area, aspect, age_range, statement_text, ordinal
          FROM framework_statements
         WHERE framework=$1 AND is_active AND statement_text NOT LIKE '(stub%'
         ORDER BY ordinal, id LIMIT 3000`, [framework]);
      const have = new Set(tracked.filter(t => t.statement_id).map(t => t.statement_id));
      const haveText = new Set(tracked.map(t => String(t.statement || '').trim().toLowerCase()));
      const bands = [...new Set(stmts.map(s => s.age_range))].map(b => ({ b, m: bandMonths(b) })).filter(x => x.m);
      // The band the child is in, and the one below it ("working in" is often a step behind their age).
      const inBand = bands.filter(x => age >= x.m[0] && age < x.m[1]).map(x => x.b);
      const below = bands.filter(x => x.m[1] <= age).sort((a, b) => b.m[1] - a.m[1]).slice(0, 1).map(x => x.b);
      const want = new Set([...inBand, ...below]);
      if (!want.size) bandNote = `${FW_LABELS[framework] || framework} has no age bands, so statements are not filtered by age — search them.`;
      offered = stmts.filter(s => want.has(s.age_range) && !have.has(s.id)
          && !haveText.has(String(s.statement_text || '').trim().toLowerCase()))
        .slice(0, 200).map(s => ({ statement_id: s.id, area: s.area, aspect: s.aspect, age_range: s.age_range, statement: s.statement_text }));
      if (want.size) bandNote = `Offered from ${FW_LABELS[framework] || framework}, the bands for ${age} months: ${[...want].join(' · ')}.`;
    }
    res.json({
      update_id: row.id, child_id: row.child_id, first_name: kid && kid.first_name, age_months: age,
      framework, framework_label: FW_LABELS[framework] || framework,
      statuses: TRACKER_STATUSES, locked: row.status === 'sent',
      tracked, offered, band_note: bandNote,
    });
  } catch (e) { console.error('termly-update tracking get:', e.message); res.status(500).json({ error: e.message }); }
});

// POST /:id/tracking {statement_id, status} — put a statement on this child's tracker (or move it)
router.post('/:id/tracking', async (req, res) => {
  try {
    const h = await loadHandled(req, res); if (!h) return;
    const { db, row, id } = h;
    if (row.status === 'sent') return res.status(409).json({ error: 'This update has already been sent.' });
    const sid = parseInt(req.body && req.body.statement_id, 10);
    const status = String((req.body && req.body.status) || 'emerging');
    if (!Number.isInteger(sid)) return res.status(400).json({ error: 'statement_id required' });
    if (!TRACKER_STATUSES.includes(status)) return res.status(400).json({ error: 'status must be one of ' + TRACKER_STATUSES.join(', ') });
    const { rows: [st] } = await db.query('SELECT * FROM framework_statements WHERE id=$1', [sid]);
    if (!st) return res.status(404).json({ error: 'No such statement' });
    if (FS_SWITCH && FS_SWITCH.isFledgeKey(st.framework) && !(await FS_SWITCH.isFledgeEnabled(db))) {
      return res.status(409).json({ error: 'framework_not_available', framework: st.framework });
    }
    const { rows: [t] } = await db.query(`
      INSERT INTO framework_tracker (child_id, framework, area, aspect, age_range, statement, statement_id,
                                     status, assessed_by, assessed_at, created_at, updated_at)
      VALUES ($1,$2,COALESCE($3,''),COALESCE($4,''),$5,$6,$7,$8,$9,NOW(),NOW(),NOW())
      ON CONFLICT (child_id, framework, area, aspect, statement) DO UPDATE
        SET statement_id=EXCLUDED.statement_id, status=EXCLUDED.status,
            assessed_by=EXCLUDED.assessed_by, assessed_at=NOW(), updated_at=NOW()
      RETURNING id, status`,
      [row.child_id, st.framework, st.area, st.aspect, st.age_range, st.statement_text, sid, status, req.user.id]);
    const content = await refreshTracking(db, id, req.user.id);
    res.status(201).json({ ok: true, tracker_id: t.id, status: t.status, tracking: content.tracking,
      section: (content.sections || []).find(s => s.key === 'tracking') || null });
  } catch (e) { console.error('termly-update tracking post:', e.message); res.status(500).json({ error: e.message }); }
});

// PATCH /:id/tracking/:trackerId {status} — move one tracked statement
router.patch('/:id/tracking/:trackerId', async (req, res) => {
  try {
    const h = await loadHandled(req, res); if (!h) return;
    const { db, row, id } = h;
    if (row.status === 'sent') return res.status(409).json({ error: 'This update has already been sent.' });
    const tid = parseInt(req.params.trackerId, 10);
    const status = String((req.body && req.body.status) || '');
    if (!Number.isInteger(tid)) return res.status(404).json({ error: 'Not found' });
    if (!TRACKER_STATUSES.includes(status)) return res.status(400).json({ error: 'status must be one of ' + TRACKER_STATUSES.join(', ') });
    const { rowCount } = await db.query(
      `UPDATE framework_tracker SET status=$1, assessed_by=$2, assessed_at=NOW(), updated_at=NOW()
        WHERE id=$3 AND child_id=$4`, [status, req.user.id, tid, row.child_id]);
    if (!rowCount) return res.status(404).json({ error: 'That statement is not on this child\'s tracker' });
    const content = await refreshTracking(db, id, req.user.id);
    res.json({ ok: true, tracker_id: tid, status, tracking: content.tracking,
      section: (content.sections || []).find(s => s.key === 'tracking') || null });
  } catch (e) { console.error('termly-update tracking patch:', e.message); res.status(500).json({ error: e.message }); }
});

// ── Planning: attach an activity / card to a week, for a child or a small group ──
const PLAN_ITEM_SELECT = `
  SELECT i.id, i.report_id, i.next_step_id, i.kind, i.title, i.note, i.scope, i.room_id,
         to_char(i.week_commencing,'YYYY-MM-DD') AS week_commencing, i.day,
         i.library_activity_id, i.resource_card_slug, i.resource_card_title,
         ns.description AS next_step,
         COALESCE((SELECT json_agg(json_build_object('id', c.id, 'name', c.first_name) ORDER BY c.first_name)
                     FROM next_step_plan_item_children pc JOIN children c ON c.id = pc.child_id
                    WHERE pc.item_id = i.id), '[]'::json) AS children
    FROM next_step_plan_items i
    LEFT JOIN next_steps ns ON ns.id = i.next_step_id`;

// GET /plan-items?room_id=&week=YYYY-MM-DD — what the room has planned for individuals and small groups that week
router.get('/plan-items', async (req, res) => {
  try {
    const db = getPool();
    const week = mondayOf(req.query.week || TC.ymd(new Date()));
    if (!week) return res.status(400).json({ error: 'week must be YYYY-MM-DD' });
    const own = Number.isInteger(req.user._room_id) ? req.user._room_id : null;
    const asked = /^\d+$/.test(req.query.room_id || '') ? parseInt(req.query.room_id, 10) : null;
    const room = isLead(req.user) ? (asked != null ? asked : own) : own;   // a practitioner: their own room only
    const params = [week];
    let sql = PLAN_ITEM_SELECT + ' WHERE i.removed_at IS NULL AND i.week_commencing = $1::date';
    if (room != null) { params.push(room); sql += ` AND i.room_id = $${params.length}`; }
    else if (!isLead(req.user)) { params.push(req.user.id); sql += ` AND i.created_by = $${params.length}`; }
    sql += ` ORDER BY CASE i.day WHEN 'Monday' THEN 1 WHEN 'Tuesday' THEN 2 WHEN 'Wednesday' THEN 3 WHEN 'Thursday' THEN 4 WHEN 'Friday' THEN 5 ELSE 6 END, i.id`;
    const { rows } = await db.query(sql, params);
    res.json({ week_commencing: week, room_id: room, items: rows });
  } catch (e) {
    if (e.code === '42P01') return res.json({ week_commencing: null, room_id: null, items: [], not_set_up: true });
    console.error('termly-update plan-items:', e.message); res.status(500).json({ error: e.message });
  }
});

// GET /:id/plan-items — what this child's update has planned (this child, or a group they are in)
router.get('/:id/plan-items', async (req, res) => {
  try {
    const h = await loadHandled(req, res); if (!h) return;
    const { rows } = await h.db.query(PLAN_ITEM_SELECT + `
      WHERE i.removed_at IS NULL AND i.id IN (SELECT item_id FROM next_step_plan_item_children WHERE child_id = $1)
        AND i.week_commencing >= (CURRENT_DATE - 7)
      ORDER BY i.week_commencing, i.id`, [h.row.child_id]);
    // First names of OTHER children are shown to staff only on their own room's plan; here a group is "with: Vale, Dev".
    const { rows: room } = await h.db.query(`SELECT id, first_name FROM children
        WHERE room_id = (SELECT room_id FROM children WHERE id=$1) AND (leave_date IS NULL OR leave_date > CURRENT_DATE)
        ORDER BY first_name`, [h.row.child_id]);
    // ?next_step_id= → which room-mates have a similar open next step (same statement, same
    // area, or the same activity/card already attached), so a small group is one tap away.
    let similar = [];
    const nsq = parseInt(req.query.next_step_id, 10);
    if (Number.isInteger(nsq) && room.length) {
      const { rows: sim } = await h.db.query(`
        SELECT DISTINCT n2.child_id
          FROM next_steps me
          JOIN next_steps n2 ON n2.status='pending' AND n2.child_id <> me.child_id AND n2.child_id = ANY($2::int[])
          LEFT JOIN framework_statements f1 ON f1.id = me.framework_statement_id
          LEFT JOIN framework_statements f2 ON f2.id = n2.framework_statement_id
         WHERE me.id = $1 AND me.child_id = $3
           AND ( (me.framework_statement_id IS NOT NULL AND n2.framework_statement_id = me.framework_statement_id)
              OR (f1.area IS NOT NULL AND f2.area = f1.area)
              OR (me.library_activity_id IS NOT NULL AND n2.library_activity_id = me.library_activity_id)
              OR (me.resource_card_slug IS NOT NULL AND n2.resource_card_slug = me.resource_card_slug) )`,
        [nsq, room.map(r => r.id), h.row.child_id]);
      similar = sim.map(r => r.child_id);
    }
    res.json({ items: rows, room_children: room, similar });
  } catch (e) {
    if (e.code === '42P01') return res.json({ items: [], room_children: [], similar: [], not_set_up: true });
    console.error('termly-update plan-items get:', e.message); res.status(500).json({ error: e.message });
  }
});

// POST /:id/plan-items {next_step_id?, library_activity_id? | resource_card_slug?+title? | title, scope, child_ids[], week, day, note}
router.post('/:id/plan-items', async (req, res) => {
  try {
    const h = await loadHandled(req, res); if (!h) return;
    const { db, row } = h;
    const b = req.body || {};
    const week = mondayOf(b.week);
    if (!week) return res.status(400).json({ error: 'Pick a week.' });
    const scope = b.scope === 'group' ? 'group' : 'child';
    const day = PLAN_DAYS.includes(b.day) ? b.day : null;

    let nsId = b.next_step_id ? parseInt(b.next_step_id, 10) : null;
    let step = null;
    if (nsId) {
      const { rows: [n] } = await db.query('SELECT id, child_id, description, library_activity_id, resource_card_slug, resource_card_title FROM next_steps WHERE id=$1', [nsId]);
      if (!n || Number(n.child_id) !== Number(row.child_id)) return res.status(404).json({ error: 'That next step is not on this child.' });
      step = n;
    }
    // What is being planned: an explicit pick wins, else whatever the step already carries.
    let kind = 'custom', actId = null, slug = null, ctitle = null, title = String(b.title || '').trim();
    const reqAct = b.library_activity_id ? parseInt(b.library_activity_id, 10) : (step && step.library_activity_id) || null;
    const reqSlug = b.resource_card_slug && /^[a-z0-9-]+$/.test(String(b.resource_card_slug)) ? String(b.resource_card_slug)
      : (!b.library_activity_id && step && step.resource_card_slug) || null;
    if (Number.isInteger(reqAct) && reqAct) {
      const { rows: [a] } = await db.query('SELECT id, name FROM curriculum_activities WHERE id=$1', [reqAct]);
      if (a) { kind = 'activity'; actId = a.id; title = title || a.name; }
    } else if (reqSlug) {
      kind = 'card'; slug = reqSlug;
      ctitle = (b.resource_card_title ? String(b.resource_card_title) : (step && step.resource_card_title) || reqSlug).slice(0, 200);
      title = title || ctitle;
    }
    if (!title && step) title = step.description.slice(0, 160);
    if (!title) return res.status(400).json({ error: 'Choose an activity or card, or write what you are planning.' });

    // Children: this one, or this one plus the group. Same-room, still attending, de-duplicated.
    let ids = scope === 'group' && Array.isArray(b.child_ids) ? b.child_ids.map(n => parseInt(n, 10)).filter(Number.isInteger) : [];
    ids = [...new Set([row.child_id, ...ids])];
    if (scope === 'group' && ids.length < 2) return res.status(400).json({ error: 'Pick at least one other child for a small group.' });
    const { rows: ok } = await db.query(
      `SELECT id FROM children WHERE id = ANY($1::int[]) AND room_id IS NOT DISTINCT FROM $2 AND (leave_date IS NULL OR leave_date > CURRENT_DATE)`,
      [ids, row.room_id]);
    const okSet = new Set(ok.map(r => r.id));
    if (!okSet.has(row.child_id)) { okSet.add(row.child_id); }       // the update's own child is always in
    const finalIds = ids.filter(i => okSet.has(i));

    const { rows: [it] } = await db.query(`
      INSERT INTO next_step_plan_items (report_id, next_step_id, kind, library_activity_id, resource_card_slug, resource_card_title,
                                        title, note, scope, room_id, week_commencing, day, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::date,$12,$13) RETURNING id`,
      [row.id, nsId, kind, actId, slug, ctitle, title.slice(0, 300), b.note ? String(b.note).slice(0, 1000) : null,
       scope, row.room_id || null, week, day, req.user.id]);
    for (const cid of finalIds) {
      await db.query('INSERT INTO next_step_plan_item_children (item_id, child_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [it.id, cid]);
    }
    const { rows: [full] } = await db.query(PLAN_ITEM_SELECT + ' WHERE i.id=$1', [it.id]);
    res.status(201).json({ ok: true, item: full });
  } catch (e) {
    if (e.code === '42P01') return res.status(503).json({ error: 'Planning for individuals and groups is not set up here yet (migration b611 pending).' });
    console.error('termly-update plan-items post:', e.message); res.status(500).json({ error: e.message });
  }
});

// DELETE /:id/plan-items/:itemId — take it off the plan (soft: removed_at)
router.delete('/:id/plan-items/:itemId', async (req, res) => {
  try {
    const h = await loadHandled(req, res); if (!h) return;
    const iid = parseInt(req.params.itemId, 10);
    const { rowCount } = await h.db.query(`
      UPDATE next_step_plan_items SET removed_at = now()
       WHERE id=$1 AND removed_at IS NULL
         AND id IN (SELECT item_id FROM next_step_plan_item_children WHERE child_id=$2)`, [iid, h.row.child_id]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true });
  } catch (e) { console.error('termly-update plan-items delete:', e.message); res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// GET /:id — the draft, its evidence, its next steps and its tracking data
// ═══════════════════════════════════════════════════════════════════════════
router.get('/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Not found' });
  try {
    const db = getPool();
    const row = await loadUpdate(db, id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (!mayHandle(req.user, row)) {
      return res.status(403).json({ error: 'This update belongs to another key person' });
    }
    const content = parseContent(row.content);
    res.json({
      id: row.id,
      child_id: row.child_id,
      child_name: row.child_name,
      room_name: row.room_name,
      cycle_key: row.cycle_key,
      status: row.status,
      lifecycle_status: row.lifecycle_status,
      sent_at: row.sent_at,
      updated_at: row.updated_at,
      created_at: row.created_at,
      assigned_staff_id: row.assigned_staff_id,
      assigned_name: row.assigned_name,
      assigned_role: row.assigned_role ? TU.roleLabel(row.assigned_role) : null,
      shared_with_parents: row.shared_with_parents,
      has_pdf: !!row.pdf_generated_at,
      section_keys: TU.SECTION_KEYS,
      problems: row.status === 'sent' ? [] : problemsFor(req.user, row, content),
      can_approve: mayApprove(req.user, row),
      approval: content.approval || null,
      // b688 — does Wren draft these, and where the key person writes when it does not.
      ai_draft_default: await (async () => { try { return await require('../lib/termly-evidence').aiDraftDefault(db); } catch (_) { return true; } })(),
      write_url: `/ey/termly-write?id=${row.id}`,
      content,
    });
  } catch (e) {
    console.error('termly-update get:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// PUT /:id — the practitioner's edits
// ═══════════════════════════════════════════════════════════════════════════
/**
 * Deliberately narrow. Section bodies, their own name and role, and a note to
 * the family. The evidence index, the model metadata, the tracking figures and
 * the child block are ours and stay exactly as recorded — a practitioner
 * disagreeing with the tracker fixes the tracker, not the copy of it in a PDF.
 */
router.put('/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Not found' });
  try {
    const db = getPool();
    const row = await loadUpdate(db, id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (!mayHandle(req.user, row)) return res.status(403).json({ error: 'This update belongs to another key person' });
    if (row.status === 'sent') return res.status(409).json({ error: 'This update has already been sent to the family.' });

    const content = parseContent(row.content);
    const incoming = req.body || {};

    /* b688 — "Suggest wording" may help with a section, but the words that are saved
     * must be the person's own: a section still holding a suggestion they put in and
     * have not changed is refused, and nothing in this request is stored. */
    if (incoming.sections && typeof incoming.sections === 'object') {
      let unedited = [];
      try { unedited = await require('../lib/termly-evidence').uneditedSuggestions(db, row, req.user.id, incoming.sections); }
      catch (_) { unedited = []; }
      if (unedited.length) {
        return res.status(422).json({
          error: 'Make the suggested wording your own before saving: change it so it says what you know about this child.',
          unedited_suggestions: unedited,
        });
      }
    }

    if (incoming.sections && typeof incoming.sections === 'object') {
      const existing = Array.isArray(content.sections) ? content.sections : [];
      content.sections = existing.map(s => {
        if (!Object.prototype.hasOwnProperty.call(incoming.sections, s.key)) return s;
        const body = String(incoming.sections[s.key] == null ? '' : incoming.sections[s.key]).slice(0, 12000);
        const edited = body.trim() !== String(s.body || '').trim();
        return Object.assign({}, s, { body, edited_by_practitioner: edited || !!s.edited_by_practitioner });
      });
    }
    // b404-C — the "Reviewed and approved by" line on the PDF is the approver's, so only
    // someone who can approve may set it.
    if (incoming.approved_by && typeof incoming.approved_by === 'object' && mayApprove(req.user, row)) {
      content.approved_by = {
        name: String(incoming.approved_by.name || '').slice(0, 120).trim(),
        role: String(incoming.approved_by.role || '').slice(0, 120).trim(),
        staff_id: req.user.id,
        at: new Date().toISOString(),
      };
    }
    if (typeof incoming.parent_note === 'string') content.parent_note = incoming.parent_note.slice(0, 2000);
    content.last_edited_by = { staff_id: req.user.id, at: new Date().toISOString() };

    const { rows } = await db.query(
      `UPDATE reports SET content=$2, staff_id=COALESCE(staff_id,$3), updated_at=now()
        WHERE id=$1 RETURNING id, updated_at`,
      [id, JSON.stringify(content), req.user.id]);
    res.json({ ok: true, id: rows[0].id, updated_at: rows[0].updated_at,
               problems: problemsFor(req.user, row, content), content });
  } catch (e) {
    console.error('termly-update put:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// Next steps — section 3, and the b245 link
// ═══════════════════════════════════════════════════════════════════════════
/**
 * POST /:id/next-step — add a next step to this update, optionally carrying a
 * resource card or a library activity.
 *
 * Writes a real ladn.next_steps row, with source_report_id pointing back here.
 * It is NOT a copy living inside the report jsonb: a next step is a live thing
 * the room works on, appears in the child's profile and in the planner, and gets
 * marked complete against an observation. A second private copy would be stale
 * the first time somebody completed one.
 *
 * The card and activity are the same two libraries the room planner uses
 * (/api/next-steps/libraries — src/content/resource-cards/*.json and
 * curriculum_activities WHERE is_library). Same card types, chosen for one child
 * rather than the room, which is exactly what b246 was asked for.
 */
router.post('/:id/next-step', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Not found' });
  const description = String((req.body && req.body.description) || '').trim();
  if (!description) return res.status(400).json({ error: 'description required' });
  try {
    const db = getPool();
    const row = await loadUpdate(db, id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (!mayHandle(req.user, row)) return res.status(403).json({ error: 'This update belongs to another key person' });
    if (row.status === 'sent') return res.status(409).json({ error: 'This update has already been sent.' });

    const b = req.body || {};
    const slug = b.resource_card_slug && /^[a-z0-9-]+$/.test(String(b.resource_card_slug))
      ? String(b.resource_card_slug) : null;
    const actId = b.library_activity_id ? parseInt(b.library_activity_id, 10) : null;
    const { rows } = await db.query(`
      INSERT INTO next_steps (child_id, staff_id, description, status, due_by,
                              resource_card_slug, resource_card_title, library_activity_id,
                              source_report_id, created_at, updated_at)
      VALUES ($1,$2,$3,'pending',$4::date,$5,$6,$7,$8, now(), now())
      RETURNING id, description, status, due_by, resource_card_slug, resource_card_title,
                library_activity_id`,
      [row.child_id, req.user.id, description.slice(0, 2000),
       /^\d{4}-\d{2}-\d{2}$/.test(b.due_by || '') ? b.due_by : null,
       slug, b.resource_card_title ? String(b.resource_card_title).slice(0, 200) : null,
       Number.isInteger(actId) ? actId : null, id]);

    const refreshed = await refreshNextSteps(db, id, req.user.id);
    res.status(201).json({ ok: true, next_step: rows[0], next_steps: refreshed.next_steps,
                           section: refreshed.section });
  } catch (e) {
    console.error('termly-update next-step:', e.message);
    res.status(500).json({ error: e.message });
  }
});

/**
 * PATCH /:id/next-step/:nsId — attach or change the card/activity on one step,
 * or remove it from the update.
 */
router.patch('/:id/next-step/:nsId', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const nsId = parseInt(req.params.nsId, 10);
  if (!Number.isInteger(id) || !Number.isInteger(nsId)) return res.status(404).json({ error: 'Not found' });
  try {
    const db = getPool();
    const row = await loadUpdate(db, id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (!mayHandle(req.user, row)) return res.status(403).json({ error: 'This update belongs to another key person' });
    if (row.status === 'sent') return res.status(409).json({ error: 'This update has already been sent.' });

    const { rows: owned } = await db.query(
      'SELECT id, child_id FROM next_steps WHERE id=$1', [nsId]);
    if (!owned.length || Number(owned[0].child_id) !== Number(row.child_id)) {
      return res.status(404).json({ error: 'That next step is not on this child.' });
    }

    const b = req.body || {};
    const sets = [], params = [nsId];
    const add = (col, val) => { params.push(val); sets.push(`${col} = $${params.length}`); };
    if (Object.prototype.hasOwnProperty.call(b, 'resource_card_slug')) {
      const slug = b.resource_card_slug && /^[a-z0-9-]+$/.test(String(b.resource_card_slug))
        ? String(b.resource_card_slug) : null;
      add('resource_card_slug', slug);
      add('resource_card_title', slug && b.resource_card_title ? String(b.resource_card_title).slice(0, 200) : null);
    }
    if (Object.prototype.hasOwnProperty.call(b, 'library_activity_id')) {
      const n = b.library_activity_id == null ? null : parseInt(b.library_activity_id, 10);
      add('library_activity_id', Number.isInteger(n) ? n : null);
    }
    if (typeof b.description === 'string' && b.description.trim()) add('description', b.description.trim().slice(0, 2000));
    if (Object.prototype.hasOwnProperty.call(b, 'due_by')) {
      add('due_by', /^\d{4}-\d{2}-\d{2}$/.test(b.due_by || '') ? b.due_by : null);
    }
    // "Take it off this update" — the step itself is left alone, only its link to
    // this document is cleared. Deleting a live next step because it was dropped
    // from one term's write-up would lose work the room is still doing.
    if (b.detach === true) add('source_report_id', null);
    if (!sets.length) return res.status(400).json({ error: 'nothing to change' });
    sets.push('updated_at = now()');

    const { rows } = await db.query(
      `UPDATE next_steps SET ${sets.join(', ')} WHERE id = $1
       RETURNING id, description, status, due_by, resource_card_slug, resource_card_title, library_activity_id`,
      params);

    const refreshed = await refreshNextSteps(db, id, req.user.id);
    res.json({ ok: true, next_step: rows[0], next_steps: refreshed.next_steps, section: refreshed.section });
  } catch (e) {
    console.error('termly-update next-step patch:', e.message);
    res.status(500).json({ error: e.message });
  }
});

/**
 * Re-read the child's open next steps and rewrite section 3 and
 * content.next_steps from them.
 *
 * The prose and the structure are regenerated TOGETHER, from the database, every
 * time either changes. Editing one and leaving the other is how a PDF ends up
 * listing a next step that was removed twenty minutes earlier.
 *
 * A section the practitioner has hand-edited is left alone — their words win over
 * a regenerated list, and edited_by_practitioner is how we know.
 */
async function refreshNextSteps(db, reportId, staffId) {
  const row = await loadUpdate(db, reportId);
  const content = parseContent(row.content);
  const { cycles } = await TC.loadCycles(db);
  const cycle = TC.cycleByKey(cycles, row.cycle_key) || TC.currentCycle(cycles, TC.ymd(new Date()));

  const { rows: steps } = await db.query(`
    SELECT n.id, n.description, n.status, to_char(n.due_by,'YYYY-MM-DD') AS due_by,
           n.resource_card_slug, n.resource_card_title, n.library_activity_id,
           n.framework_statement_id, fs.area AS fs_area,
           ca.name AS activity_name,
           o.eyfs_areas AS obs_areas
      FROM next_steps n
      LEFT JOIN framework_statements fs ON fs.id = n.framework_statement_id
      LEFT JOIN curriculum_activities ca ON ca.id = n.library_activity_id
      LEFT JOIN observations o ON o.id = n.observation_id
     WHERE n.child_id = $1 AND n.status = 'pending'
     ORDER BY (n.source_report_id = $2) DESC, n.created_at DESC
     LIMIT 40`, [row.child_id, reportId]);

  const items = steps.map(n => {
    let key = TU.areaKey(n.fs_area);
    if (!key && Array.isArray(n.obs_areas)) { for (const a of n.obs_areas) { key = TU.areaKey(a); if (key) break; } }
    return {
      ref: `NS-${n.id}`, id: n.id, next_step_id: n.id,
      description: n.description, status: n.status, due_by: n.due_by,
      area: key, area_label: key ? TU.AREA_BY_KEY[key].heading : null,
      resource_card_slug: n.resource_card_slug, resource_card_title: n.resource_card_title,
      library_activity_id: n.library_activity_id, library_activity_name: n.activity_name,
    };
  });

  content.next_steps = { items };
  const evStub = {
    child: content.child || { known_as: (row.preferred_name || row.first_name || 'your child') },
    keyperson: content.keyperson || null,
    open_next_steps: items,
    windows: content.windows || { last_term: {}, this_term: { label: cycle ? cycle.name : 'this term' } },
  };
  const sections = Array.isArray(content.sections) ? content.sections : [];
  content.sections = sections.map(s => {
    if (s.key !== 'next_steps') return s;
    // their words win — except a section they emptied with "Leave it out",
    // which comes back once there is a next step to list (bugs-1124).
    const leftOut = s.edited_by_practitioner && !String(s.body || '').trim();
    if (s.edited_by_practitioner && !(leftOut && items.length)) return s;
    return Object.assign({}, s, {
      body: TU.renderNextSteps(items, evStub),
      evidence: items.map(i => i.ref),
      sufficient: items.length > 0,
      placeholder: items.length === 0,
      edited_by_practitioner: false,
    });
  });
  content.last_edited_by = { staff_id: staffId, at: new Date().toISOString() };

  await db.query('UPDATE reports SET content=$2, updated_at=now() WHERE id=$1',
    [reportId, JSON.stringify(content)]);
  return { next_steps: content.next_steps,
           section: content.sections.find(s => s.key === 'next_steps') || null };
}

// ═══════════════════════════════════════════════════════════════════════════
// POST /:id/submit — the key person sends it to the room leader (b404-C)
// ═══════════════════════════════════════════════════════════════════════════
router.post('/:id/submit', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Not found' });
  try {
    const db = getPool();
    const row = await loadUpdate(db, id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (!mayHandle(req.user, row)) return res.status(403).json({ error: 'This update belongs to another key person' });
    if (row.status === 'sent') return res.status(409).json({ error: 'Already sent' });
    if (row.status === 'drafting') return res.status(409).json({ error: 'Wren is still drafting this — give it a minute.' });

    const content = parseContent(row.content);
    const problems = TU.sendProblems(Object.assign({}, content, { approved_by: { name: '-', role: '-' } }));
    if (problems.length) return res.status(422).json({ error: 'Not ready to send to your room leader', problems });

    content.approval = {
      state: 'with_room_leader',
      submitted_by_staff_id: req.user.id,
      submitted_at: new Date().toISOString(),
    };
    await db.query(`UPDATE reports SET content=$2, status='awaiting_review', updated_at=now() WHERE id=$1`,
      [id, JSON.stringify(content)]);

    // Who to tell: every active room leader of the child's room (a room can have two);
    // failing that whoever resolveRoomLeader() finds (senior / deputy); failing that every manager.
    let leaderIds = [];
    if (row.room_id) {
      try {
        const { rows: ls } = await db.query(
          `SELECT id FROM staff WHERE COALESCE(is_active, true) = true AND COALESCE(is_demo, false) = false
              AND room_id = $1 AND role = 'room_leader' AND id <> $2`, [row.room_id, req.user.id]);
        leaderIds = ls.map(l => l.id);
        if (!leaderIds.length && resolveRoomLeader) {
          const lead = await resolveRoomLeader(db, row.room_id);
          if (lead && Number(lead.id) !== Number(req.user.id)) leaderIds = [lead.id];
        }
      } catch (_) { /* fall through to managers */ }
    }
    try {
      const link = `/ey/termly-update?id=${id}`;
      const title = 'A termly update is waiting for your approval';
      const body = `A key person has sent a termly update${row.room_name ? ' for ' + row.room_name : ''} for you to read. `
        + 'A family only sees it once you approve it.';
      const opts = { priority: 'normal', relatedTable: 'reports', relatedId: id, link };
      if (leaderIds.length) leaderIds.forEach(lid => notify('termly_update_draft', 'staff', lid, title, body, opts));
      else notify('termly_update_draft', 'all-managers', null, title, body, opts);
    } catch (_) { /* the submit already succeeded */ }

    res.json({ ok: true, id, approval: content.approval, notified: leaderIds.length ? 'room_leader' : 'managers' });
  } catch (e) {
    console.error('termly-update submit:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /:id/send — the human gate
// ═══════════════════════════════════════════════════════════════════════════
router.post('/:id/send', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Not found' });
  try {
    const db = getPool();
    const row = await loadUpdate(db, id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (!mayHandle(req.user, row)) return res.status(403).json({ error: 'This update belongs to another key person' });
    if (row.status === 'sent') return res.status(409).json({ error: 'Already sent' });
    // b404-C — a room leader approves before a family sees it. The key person's
    // route is POST /:id/submit.
    if (!mayApprove(req.user, row)) {
      return res.status(403).json({
        error: 'A room leader approves termly updates before families see them. Use "Send to room leader".',
        needs_approval: true,
      });
    }

    const content = parseContent(row.content);
    const problems = TU.sendProblems(content);
    if (problems.length) return res.status(422).json({ error: 'Not ready to send', problems });

    const submittedBy = content.approval && content.approval.submitted_by_staff_id;
    content.sent = { by_staff_id: req.user.id, at: new Date().toISOString() };
    content.approval = {
      state: 'approved',
      submitted_by_staff_id: submittedBy || null,
      submitted_at: (content.approval && content.approval.submitted_at) || null,
      approved_by_staff_id: req.user.id,
      approved_at: content.sent.at,
    };
    delete content.status_note;

    const { rows } = await db.query(`
      UPDATE reports
         SET status='sent', sent_at=now(), shared_with_parents=true,
             lifecycle_status='pending_parent_review',
             staff_id=$3, content=$2, updated_at=now()
       WHERE id=$1 AND status IS DISTINCT FROM 'sent' RETURNING *`, [id, JSON.stringify(content), req.user.id]);
    // bughunt2-1124: a double tap on "Send to family" ran two sends side by side —
    // both passed the 'already sent' check above and the family got two
    // notifications. Only the request whose UPDATE flipped the status carries on.
    if (!rows[0]) return res.status(409).json({ error: 'Already sent' });
    const sent = Object.assign({}, row, rows[0]);

    let pdfBytes = null;
    try { pdfBytes = (await writePdf(db, sent)).length; }
    catch (e) { console.error('[b246] PDF render failed on send', id, e.message); }

    try {
      notify('report_shared', 'parent', row.child_id,
        `${row.child_name}'s progress update`,
        `${(content.cycle && content.cycle.label) || 'This term'}'s update is ready — what went well last term, `
        + 'what we are working on now, and some things you could try at home. You can read it in the app.',
        { relatedTable: 'reports', relatedId: id, link: '/welcome/termly-update' });
    } catch (_) { /* the send already succeeded */ }

    res.json({ ok: true, id, status: 'sent', pdf_bytes: pdfBytes,
               pdf_url: `/api/termly-update/${id}/pdf` });
  } catch (e) {
    console.error('termly-update send:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// POST /:id/discard — b574 (2026-11-10): "Unfinished from earlier terms"
// ═══════════════════════════════════════════════════════════════════════════
/**
 * For a draft the move script carried in from the old parent_reports
 * generator (or an old half-term's abandoned draft) that nobody is going to
 * finish. Never a delete — the row stays, status='cancelled', out of every
 * active list (docState() reads it as 'discarded'; /queue's `other` join and
 * report-cycle.js's board both exclude it already).
 */
router.post('/:id/discard', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Not found' });
  try {
    const db = getPool();
    const row = await loadUpdate(db, id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (!mayHandle(req.user, row)) return res.status(403).json({ error: 'This update belongs to another key person' });
    if (row.status === 'sent') return res.status(409).json({ error: 'This update has already been sent to the family.' });
    await db.query(
      `UPDATE reports SET status='cancelled', updated_at=now() WHERE id=$1`, [id]);
    res.json({ ok: true, id, status: 'cancelled' });
  } catch (e) {
    console.error('termly-update discard:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /:id/redraft — ask the model again after new records. Never after sending:
// a sent update is a record of what the family was told.
router.post('/:id/redraft', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Not found' });
  try {
    const db = getPool();
    const row = await loadUpdate(db, id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (!mayHandle(req.user, row)) return res.status(403).json({ error: 'This update belongs to another key person' });
    if (row.status !== 'awaiting_review') {
      return res.status(409).json({ error: 'Only a draft awaiting review can be redrafted.' });
    }
    // b688 — "Draft again" asks the model, and replaces what is there. With drafting
    // switched off (the default) it must not run: it would wipe the key person's words.
    let draftsOn = true;
    try { draftsOn = await require('../lib/termly-evidence').aiDraftDefault(db); } catch (_) { draftsOn = true; }
    if (!draftsOn) {
      return res.status(409).json({
        error: 'Wren does not draft termly updates now: you pick the evidence and write it. A manager can turn drafting back on in Roost.',
        write_url: `/ey/termly-write?id=${id}`,
      });
    }
    await db.query(`UPDATE reports SET status='drafting', updated_at=now() WHERE id=$1`, [id]);
    setImmediate(() => runDraft(id, { ai: true }));
    res.json({ ok: true, status: 'drafting' });
  } catch (e) {
    console.error('termly-update redraft:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /:id/pdf — the document, for the practitioner.
router.get('/:id/pdf', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Not found' });
  try {
    const db = getPool();
    const row = await loadUpdate(db, id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    if (!mayHandle(req.user, row)) return res.status(403).json({ error: 'This update belongs to another key person' });
    const buf = await writePdf(db, row);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition',
      (req.query.download === '1' ? 'attachment' : 'inline') +
      '; filename="' + reportFilename(renderable(row)).replace(/"/g, '') + '"');
    res.end(buf);
  } catch (e) {
    console.error('termly-update pdf:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// PARENT ROUTES — mounted at /welcome/termly-update/api on the parents portal
//
// Identity is already established: the portal-wide gate in server-unified.js runs
// requireParentIdentity for every /welcome/<x>/api/* path before these are
// reached, and parentEmailOf(req) reads only what that resolver established.
// Ownership is re-checked per request against parent_portal_access — a child who
// left between login and request is not in the answer.
//
// Two endpoints and no more. A parent LISTS the updates that have been sent to
// them and DOWNLOADS one. There is deliberately no HTML rendering of the body
// here: the b238 spec is "no report content living as a web page", and a termly
// update is a report.
// ═══════════════════════════════════════════════════════════════════════════
const parentRouter = express.Router();
const { parentEmailOf } = require('../lib/parent-identity');

parentRouter.use(requireEyfsEdition);

async function parentChildren(db, email) {
  const { rows } = await db.query(`
    SELECT DISTINCT c.id, c.first_name, c.last_name, c.preferred_name,
           kp.first_name AS kp_first, kp.last_name AS kp_last
      FROM children c
      LEFT JOIN parent_portal_access pa ON pa.child_id = c.id AND pa.is_active = true
      LEFT JOIN staff kp ON kp.id = c.key_person_id
     WHERE (lower(pa.email) = $1
            OR lower(COALESCE(c.parent_1_email,'')) = $1
            OR lower(COALESCE(c.parent_2_email,'')) = $1)
       AND COALESCE(c.is_active, true) = true
     ORDER BY c.first_name`, [email]);
  return rows;
}

/** GET /context — this family's sent updates, newest first, per child. */
parentRouter.get('/context', async (req, res) => {
  const email = parentEmailOf(req);
  if (!email) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const db = getPool();
    const kids = await parentChildren(db, email);
    if (!kids.length) return res.json({ children: [] });

    const { cycles } = await TC.loadCycles(db);
    const current = TC.currentCycle(cycles, TC.ymd(new Date()));

    // SENT only. A draft is the key person's working copy and is not the
    // family's to read — that is the whole point of the review gate.
    const { rows } = await db.query(`
      SELECT id, child_id, cycle_key, sent_at, pdf_generated_at,
             content->'cycle'->>'label' AS cycle_label,
             content->'approved_by'->>'name' AS approved_by
        FROM reports
       WHERE report_type = 'termly_update' AND status = 'sent'
         AND child_id = ANY($1::int[])
       ORDER BY sent_at DESC NULLS LAST, id DESC`, [kids.map(k => k.id)]);

    res.json({
      current_cycle: current ? { key: current.key, label: current.label } : null,
      children: kids.map(k => ({
        id: k.id,
        name: (k.preferred_name || k.first_name),
        key_person: k.kp_first ? `${k.kp_first} ${k.kp_last || ''}`.trim() : null,
        updates: rows.filter(r => r.child_id === k.id).map(r => ({
          id: r.id, cycle_key: r.cycle_key,
          cycle_label: r.cycle_label || r.cycle_key,
          sent_at: r.sent_at, written_by: r.approved_by || null,
          pdf_url: `/welcome/termly-update/api/pdf/${r.id}`,
        })),
      })),
    });
  } catch (e) {
    console.error('[b246] parent context:', e.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

/** GET /pdf/:id — the finished update, for the family it was sent to. */
parentRouter.get('/pdf/:id', async (req, res) => {
  const email = parentEmailOf(req);
  if (!email) return res.status(401).json({ error: 'Not authenticated' });
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Not found' });
  try {
    const db = getPool();
    const row = await loadUpdate(db, id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    const mine = await parentChildren(db, email);
    if (!mine.some(c => c.id === row.child_id)) return res.status(403).json({ error: 'Not your child' });
    if (row.status !== 'sent') {
      return res.status(403).json({ error: 'This update has not been sent to you yet.' });
    }
    const buf = await writePdf(db, row);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition',
      (req.query.download === '1' ? 'attachment' : 'inline') +
      '; filename="' + reportFilename(renderable(row)).replace(/"/g, '') + '"');
    res.end(buf);
  } catch (e) {
    console.error('[b246] parent pdf:', e.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

/* ── b359 reuse hooks ────────────────────────────────────────────────────────
 * src/routes/termly-drafts.js drafts for a whole key-person caseload. It does it
 * through THESE, not through a copy of them, so there is exactly one place a
 * termly update is created, one place it is drafted, and one review screen. The
 * underscore prefix is the convention this codebase already uses for a router
 * that lends its internals (see resource-cards.js's _loadCards, areas.js's
 * _gather, planning.js's _periodWeeks). */
router._runDraft   = runDraft;
router._routeTo    = routeTo;
router._loadUpdate = loadUpdate;
router._REPORT_TYPE = REPORT_TYPE;
router._isLead     = isLead;
router._isManager  = isManager;
router._mayHandle  = mayHandle;   // b688 — src/routes/termly-evidence.js uses the same gate

module.exports = router;
module.exports.parentRouter = parentRouter;
module.exports.renderable = renderable;
module.exports.runDraft = runDraft;
