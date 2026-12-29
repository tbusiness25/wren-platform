'use strict';

const fs = require('fs');
const path = require('path');

const CD = require('./child-documents');

const SCHEMA = () => process.env.PG_SCHEMA || 'ladn';

/** The retention class these documents run on. One string, one place. */
const RETENTION_CLASS = 'verify_then_delete';

/** The two categories. Derived, so a third one is one edit in child-documents.js. */
const CATEGORIES = CD.VERIFY_ONLY_CATEGORIES;

/** Which invite tick each category sets when a manager confirms it. */
const INVITE_TICK = {
  id_red_book:   'red_book_seen',
  id_birth_cert: 'birth_cert_seen',
};

const FEATURE_FLAG  = 'id_docs_upload';
const DAYS_SETTING  = 'id_docs_retention_days';
const DEFAULT_DAYS  = 30;

// ── is the migration here yet? ───────────────────────────────────────────────
// A deploy lands before its SQL does — that gap is real and it is exactly the
// state prod is in between `docker restart` and somebody running the migration.
// A SELECT naming check_status on a database that has not got the column fails
// the whole statement, so the column is CHECKED and the SELECT is built to
// match, rather than the error being caught after the fact. (See the reference
// note "A missing column aborts the transaction".)
const _colCache = new Map();
async function hasCheckColumns(db) {
  const key = `${SCHEMA()}.person_documents.check_status`;
  const hit = _colCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.v;
  try {
    const { rows: [r] } = await db.query(
      `SELECT 1 AS ok FROM information_schema.columns
        WHERE table_schema=$1 AND table_name='person_documents' AND column_name='check_status'`,
      [SCHEMA()]);
    const v = !!r;
    _colCache.set(key, { v, at: Date.now() });
    return v;
  } catch (_) { return false; }
}

// ── config ───────────────────────────────────────────────────────────────────

/**
 * Is the family-facing half switched on?
 *
 * Fails OFF — an unreachable feature_flags table means a family is not offered
 * an upload, which is the harmless direction. The STAFF half never consults
 * this: a document that arrived while the flag was on must still be checkable
 * (and deletable) after it is turned off, or turning it off would strand files
 * on disk, which is the opposite of what the switch is for.
 */
async function isEnabled(db) {
  try {
    const { rows } = await db.query(
      `SELECT is_enabled FROM ${SCHEMA()}.feature_flags WHERE key=$1`, [FEATURE_FLAG]);
    return !!(rows.length && rows[0].is_enabled);
  } catch (_) { return false; }
}

/**
 * How many days after the check the file dies. Roost → Data governance →
 * Retention schedule writes the setting; this clamps it, because a 0 would mean
 * "delete a file the same day it is checked" (defensible, but it should be a
 * decision somebody typed deliberately, not a blank box) and a 3650 would mean
 * the class had quietly stopped being what it says it is.
 */
async function retentionDays(db) {
  try {
    const { rows } = await db.query(
      `SELECT value FROM ${SCHEMA()}.settings WHERE key=$1`, [DAYS_SETTING]);
    const n = parseInt((rows[0] && rows[0].value) || '', 10);
    if (!Number.isFinite(n)) return DEFAULT_DAYS;
    return Math.min(365, Math.max(1, n));
  } catch (_) { return DEFAULT_DAYS; }
}

// ── dates ────────────────────────────────────────────────────────────────────

/** Local-midnight yyyy-mm-dd, the same reading as src/lib/archive-classes.js ymd(). */
function ymd(d) {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * The date this file's bytes are destroyed.
 *
 * The anchor is the CHECK, with the upload as the fallback — an upload nobody
 * ever looks at must still die, or "we delete it after we check it" would mean
 * "we keep it forever if we forget". Both halves are in the brief and both are
 * here rather than in the sweep's SQL, so the staff card and the sweep can never
 * disagree about when a given file goes.
 *
 * @param {{checked_at?:any, uploaded_at?:any}} row
 * @param {number} days
 * @returns {string|null} yyyy-mm-dd, or null if the row has neither date
 */
function deleteDueOn(row, days) {
  // b693 — `days` may be a policy: { days, mode, leftOn }. In 'attending' mode a
  // file that has been CHECKED is kept while the child attends and is due on
  // the day they left (null = not due yet). Everything else — an unchecked
  // upload, a mismatch — stays on the days rule in both modes, so a file nobody
  // confirmed never outlives the b569 promise.
  let policy = null;
  if (days && typeof days === 'object') { policy = days; days = policy.days; }
  if (policy && policy.mode === 'attending' && row && row.checked_at && row.check_status === 'checked') {
    return policy.leftOn ? ymd(policy.leftOn) : null;
  }
  const anchor = row && (row.checked_at || row.uploaded_at);
  if (!anchor) return null;
  const d = anchor instanceof Date ? new Date(anchor.getTime()) : new Date(anchor);
  if (isNaN(d.getTime())) return null;
  const n = Number(days) > 0 ? Math.round(Number(days)) : DEFAULT_DAYS;
  const out = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  out.setDate(out.getDate() + n);
  return ymd(out);
}

/** The sentence on the staff card, before and after. */
function deletionLine(row, days) {
  if (row && row.file_deleted_at) {
    return `File deleted on ${fmt(ymd(row.file_deleted_at))} — check kept`;
  }
  const due = deleteDueOn(row, days);
  // b693 — 'keep while the child attends': there is no date yet, and saying so
  // is the honest line.
  if (!due && days && typeof days === 'object' && days.mode === 'attending'
      && row && row.checked_at && row.check_status === 'checked') {
    return 'File kept securely while the child attends, deleted when they leave — check kept';
  }
  if (!due) return null;
  return row && row.checked_at
    ? `File deleted on ${fmt(due)} — check kept`
    : `File deleted on ${fmt(due)} if nobody has checked it`;
}

function fmt(d) {
  if (!d) return '';
  const [y, m, dd] = String(d).slice(0, 10).split('-').map(Number);
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${dd} ${MON[m - 1]}${y !== new Date().getFullYear() ? ' ' + y : ''}`;
}

// ── destruction ──────────────────────────────────────────────────────────────

/**
 * Remove the bytes. Everything about this function is "and prove it".
 *
 * DERIVATIVES. person_documents has no thumbnail pipeline today — the Roost
 * panel paints its 44px box from the file route itself, and the A4 print is
 * generated per request. But "today" is the wrong basis for a deletion routine:
 * the first time somebody adds a cache next to the original, a deletion that
 * only unlinked stored_path would leave a copy of a birth certificate behind and
 * nothing would say so. So this unlinks every sibling whose name starts with the
 * stored file's basename — `doc_123.jpg`, `doc_123_thumb.webp`, `doc_123.pdf` —
 * and reports what it removed. Those names are server-generated (multer's
 * `doc_<ts>_<rand>` / `reg_<ts>_<rand>`), never the family's filename, so the
 * prefix cannot be steered by an uploader.
 *
 * It returns rather than throws: a file already gone (two sweeps racing, a
 * restored backup, somebody's rm) is a SUCCESS for this function's purpose. The
 * only failure is a file still on disk afterwards, and that is what `ok` means.
 *
 * @param {{stored_path?:string}} row
 * @returns {{ok:boolean, removed:string[], missing:boolean, error?:string}}
 */
function destroyFile(row) {
  const stored = row && row.stored_path;
  if (!stored) return { ok: true, removed: [], missing: true };

  const removed = [];
  let error = null;
  const unlink = (p) => {
    try {
      if (fs.existsSync(p)) { fs.unlinkSync(p); removed.push(path.basename(p)); }
    } catch (e) { error = e.message; }
  };

  unlink(stored);

  // Derivatives: same directory, same stem.
  try {
    const dir = path.dirname(stored);
    const base = path.basename(stored);
    const stem = base.replace(/\.[^.]*$/, '');
    // `startsWith(stem)` alone would be a bug waiting for a coincidence: the
    // stored names are `doc_<ms>_<rand>` / `reg_<ms>_<rand>`, and
    // Math.random().toString(36).slice(2,8) can occasionally be SHORTER than six
    // characters — so one document's stem can be a strict prefix of another's.
    // Require a separator after the stem, which is what every derivative naming
    // convention produces anyway (`stem.ext`, `stem_thumb.ext`, `stem-600.ext`)
    // and what a different document's name never does.
    if (stem && fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        if (name === base) continue;
        if (name.startsWith(stem + '.') || name.startsWith(stem + '_') || name.startsWith(stem + '-')) {
          unlink(path.join(dir, name));
        }
      }
    }
  } catch (e) { error = error || e.message; }

  // The honest answer to "is it gone?" is a stat, not the absence of an
  // exception. An EPERM on unlink leaves the file there and must not report ok.
  let stillThere = false;
  try { stillThere = fs.existsSync(stored); } catch (_) { stillThere = false; }

  return { ok: !stillThere, removed, missing: removed.length === 0, error: error || undefined };
}

// ── the sweep ────────────────────────────────────────────────────────────────

/**
 * Destroy every b569 file that is past its date.
 *
 * ONE implementation, called by the in-container cron (src/jobs/
 * id-doc-retention-sweep.js) and by scripts/b569-id-doc-sweep.js. `asOf` exists
 * so the verification can move the clock forward 31 days without touching the
 * system clock or inserting back-dated rows.
 *
 * Counts only, in the return value and in the log the caller writes. A sweep
 * that logged which child's birth certificate it had just deleted would be a
 * second copy of the thing it was deleting.
 *
 * @param {object} db      pg pool
 * @param {object} opts    { asOf?: Date|string, apply?: boolean (default true) }
 */
async function sweep(db, opts = {}) {
  const apply = opts.apply !== false;
  const asOf = opts.asOf ? (opts.asOf instanceof Date ? opts.asOf : new Date(opts.asOf)) : new Date();
  const today = ymd(asOf);
  const days = await retentionDays(db);
  // b693 — 'days' (b569's rule) or 'attending' (kept until the child leaves).
  const mode = await keepMode(db);

  // Both conditions, deliberately: the stored class (the fact about this file)
  // AND the category still being one of the two. A row would have to be wrong
  // twice over before a file that is not an identity screenshot is deleted.
  const { rows } = await db.query(
    `SELECT id, subject_id, category, stored_path, uploaded_at, checked_at, check_status
       FROM ${SCHEMA()}.person_documents
      WHERE retention_class = $1
        AND category = ANY($2::text[])
        AND stored_path IS NOT NULL
      ORDER BY id`,
    [RETENTION_CLASS, CATEGORIES]);

  const out = {
    as_of: today, retention_days: days, apply,
    candidates: rows.length,
    due: 0, deleted: 0, failed: 0, already_gone: 0,
    after_check: 0, never_checked: 0, held: 0,
  };

  // b693 — who has left, for 'attending' mode. One query, ids and dates only.
  const leftOn = {};
  if (mode === 'attending' && rows.length) {
    try {
      const { rows: ch } = await db.query(
        `SELECT id, status, leave_date FROM ${SCHEMA()}.children WHERE id = ANY($1::int[])`,
        [[...new Set(rows.map(r => Number(r.subject_id)))]]);
      const seen = new Set();
      ch.forEach(c => {
        seen.add(Number(c.id));
        const ld = c.leave_date ? ymd(c.leave_date) : null;
        if (ld && ld <= today) leftOn[c.id] = ld;
        else if (!ld && c.status === 'inactive') leftOn[c.id] = today;
      });
      // A document whose child row no longer exists has nobody attending.
      rows.forEach(r => { if (!seen.has(Number(r.subject_id))) leftOn[r.subject_id] = today; });
    } catch (e) { console.error('[b693] sweep: could not read leaving dates:', e.message); }
  }
  out.keep_mode = mode;

  for (const r of rows) {
    const due = deleteDueOn(r, { days, mode, leftOn: leftOn[r.subject_id] || null });
    if (!due || due > today) { out.held++; continue; }
    out.due++;
    if (r.checked_at) out.after_check++; else out.never_checked++;
    if (!apply) continue;

    const res = destroyFile(r);
    if (!res.ok) { out.failed++; continue; }
    if (res.missing) out.already_gone++;

    // The path goes to NULL in the same statement that records the destruction,
    // so there is no window in which the row claims a file that is not there.
    // deleted=false stays as it is: the ROW is not deleted, it is the evidence.
    await db.query(
      `UPDATE ${SCHEMA()}.person_documents
          SET stored_path = NULL,
              file_deleted_at = now(),
              file_delete_reason = $2
        WHERE id = $1`,
      [r.id, (mode === 'attending' && r.check_status === 'checked')
        ? 'b693 retention sweep — the child has left'
        : r.checked_at
        ? `b569 retention sweep — ${days} days after the check`
        : `b569 retention sweep — ${days} days after upload, never checked`]);

    try {
      await db.query(
        `INSERT INTO ${SCHEMA()}.person_document_audit(doc_id, action, actor_kind, actor_id, detail)
         VALUES ($1,'file-destroyed','system',0,$2)`,
        [r.id, `b569 sweep · ${r.category} · ${res.missing ? 'already absent from disk' : res.removed.length + ' file(s)'}`]);
    } catch (e) { console.error('[b569] sweep audit failed:', e.message); }

    out.deleted++;
  }

  return out;
}

// ── the details a manager confirms against ───────────────────────────────────

/**
 * What Wren already believes about this child, for the manager to read off the
 * document and agree with. Prefilled, never editable from here: the point of the
 * check is "does the document agree with the record", and a box a manager can
 * type into turns that into "does the record agree with itself".
 *
 * The parent named on the birth certificate is `parental_responsibility` on
 * ladn.contacts where we hold it — that flag is already the nursery's answer to
 * "whose name is on the certificate" — with children.parent_1_name /
 * parent_2_name as the fallback for a child whose contacts were never split out.
 */
async function prefillDetails(db, childId) {
  const { rows } = await db.query(
    `SELECT id, first_name, middle_name, last_name, preferred_name, date_of_birth,
            parent_1_name, parent_2_name
       FROM ${SCHEMA()}.children WHERE id=$1`, [childId]);
  if (!rows.length) return null;
  const c = rows[0];

  let prParents = [];
  try {
    const { rows: pr } = await db.query(
      `SELECT full_name FROM ${SCHEMA()}.contacts
        WHERE parental_responsibility = true
          AND $1 = ANY(child_ids)
          AND archived_at IS NULL
        ORDER BY priority_order NULLS LAST, id`, [childId]);
    prParents = pr.map(r => (r.full_name || '').trim()).filter(Boolean);
  } catch (_) { /* contacts not split out on this tenant — fall through */ }
  if (!prParents.length) {
    prParents = [c.parent_1_name, c.parent_2_name].map(v => (v || '').trim()).filter(Boolean);
  }

  const full = [c.first_name, c.middle_name, c.last_name]
    .map(v => (v || '').trim()).filter(Boolean).join(' ');

  return {
    child_id: c.id,
    full_name: full,
    preferred_name: (c.preferred_name || '').trim() || null,
    date_of_birth: ymd(c.date_of_birth),
    // Named "on the birth certificate if Wren holds it" — an empty array is the
    // honest answer and the card says so rather than showing a blank row.
    parents_with_responsibility: prParents,
  };
}

// ── the tick on the admissions card ──────────────────────────────────────────

async function tickInvite(db, childId, category, staffId) {
  const col = INVITE_TICK[category];
  if (!col) return null;
  try {
    const { rows } = await db.query(
      `SELECT id FROM ${SCHEMA()}.onboarding_invites
        WHERE type='child' AND submitted_entity_id=$1
        ORDER BY id DESC LIMIT 1`, [childId]);
    if (!rows.length) return null;
    const id = rows[0].id;
    await db.query(
      `UPDATE ${SCHEMA()}.onboarding_invites
          SET ${col} = true,
              seen_by = COALESCE($2, seen_by),
              seen_at = now()
        WHERE id = $1`, [id, staffId || null]);
    return id;
  } catch (e) {
    console.error('[b569] invite tick failed:', e.message);
    return null;
  }
}

// ── "Doesn't match" → a DRAFT, never a send ──────────────────────────────────

async function draftRecheckRequest(db, { childId, category, reason, staffId }) {
  const spec = CD.DOC_TYPES[category] || {};
  const what = (spec.label || 'document').replace(/\s*—\s*for checking$/i, '');
  try {
    const { rows: [child] } = await db.query(
      `SELECT first_name, preferred_name FROM ${SCHEMA()}.children WHERE id=$1`, [childId]);
    const name = child ? ((child.preferred_name || child.first_name || '').trim() || 'your child') : 'your child';

    // Reuse the family's open thread where there is one — a second thread per
    // mismatch would bury the conversation the family actually reads.
    const { rows: existing } = await db.query(
      `SELECT id FROM ${SCHEMA()}.message_threads
        WHERE child_id=$1 AND COALESCE(broadcast_target,'')=''
        ORDER BY last_message_at DESC NULLS LAST, id DESC LIMIT 1`, [childId]);
    let threadId = existing.length ? existing[0].id : null;
    if (!threadId) {
      const { rows: [t] } = await db.query(
        `INSERT INTO ${SCHEMA()}.message_threads (child_id, subject, recipient_type)
         VALUES ($1,$2,'nursery') RETURNING id`,
        [childId, `${what} — could we have another look?`]);
      threadId = t.id;
    }

    const body =
      `Hello,\n\n`
      + `Thank you for sending ${name}'s ${what.toLowerCase()}. We have not been able to `
      + `confirm the details from it, so could we ask you to send it again?\n\n`
      + (reason ? `${String(reason).trim()}\n\n` : '')
      + `You can upload it from the parents app under "Upload for checking". As before, `
      + `we only need to see it to check ${name}'s details — we delete the file once we have `
      + `checked it and keep only a note that we saw it.\n\n`
      + `Thank you,\nYour Nursery`;

    await db.query('ALTER TABLE messages ADD COLUMN IF NOT EXISTS draft_kind text').catch(() => {});
    const { rows: [m] } = await db.query(
      `INSERT INTO ${SCHEMA()}.messages
         (thread_id, sender_type, sender_id, body, ai_draft, pending_review, review_decision, draft_kind)
       VALUES ($1,'staff',$2,$3,true,true,'pending','approval') RETURNING id`,
      [threadId, staffId || null, body.slice(0, 10000)]);

    return { thread_id: threadId, message_id: m.id };
  } catch (e) {
    console.error('[b569] recheck draft failed:', e.message);   // never a field value
    return null;
  }
}

module.exports = {
  RETENTION_CLASS, CATEGORIES, INVITE_TICK,
  hasCheckColumns,
  FEATURE_FLAG, DAYS_SETTING, DEFAULT_DAYS,
  isEnabled, retentionDays,
  ymd, deleteDueOn, deletionLine,
  destroyFile, sweep,
  prefillDetails, tickInvite, draftRecheckRequest,
};

// ═════════════════════════════════════════════════════════════════════════════
// b693 — asked for at registration, before a place is confirmed.
//
// b569 built the upload, the check and the sweep. b693 adds three things:
//   * the FACTS of the check stay on the child's record (child_id_checks):
//     date of birth matches, immunisations seen, when and by whom;
//   * a family may say "I'll bring them in instead", which makes an office task;
//   * one answer to "ID and immunisations: checked / waiting / bringing in" for
//     the admissions card and the enrol warning.
// ═════════════════════════════════════════════════════════════════════════════

const KEEP_MODE_SETTING = 'id_docs_keep_mode';
const CERT_REF_SETTING  = 'id_docs_record_cert_ref';
const IMMUNISATION_CHOICES = {
  up_to_date: 'Up to date for age',
  partly:     'Partly',
  none:       'None',
  not_shown:  'Not shown',
};
const BRING_IN_TASK_SOURCE = 'b693_id_bring_in';

async function setting(db, key) {
  try {
    const { rows } = await db.query(`SELECT value FROM ${SCHEMA()}.settings WHERE key=$1`, [key]);
    return rows.length ? String(rows[0].value == null ? '' : rows[0].value).trim() : '';
  } catch (_) { return ''; }
}

/** 'days' (b569's rule, the default) or 'attending'. */
async function keepMode(db) {
  return (await setting(db, KEEP_MODE_SETTING)).toLowerCase() === 'attending' ? 'attending' : 'days';
}

/** Does this setting record the birth certificate's reference? Default no. */
async function certRefWanted(db) {
  return (await setting(db, CERT_REF_SETTING)).toLowerCase() === 'true';
}

/** { days, mode } — pass it wherever a number of days was passed before. */
async function retentionPolicy(db) {
  return { days: await retentionDays(db), mode: await keepMode(db) };
}

/** The day a child left, or null while they attend (or are yet to start). */
async function childLeftOn(db, childId) {
  try {
    const { rows } = await db.query(
      `SELECT status, leave_date FROM ${SCHEMA()}.children WHERE id=$1`, [childId]);
    if (!rows.length) return null;
    const today = ymd(new Date());
    const ld = rows[0].leave_date ? ymd(rows[0].leave_date) : null;
    if (ld && ld <= today) return ld;
    if (!ld && rows[0].status === 'inactive') return today;
    return null;
  } catch (_) { return null; }
}

const _tblCache = { v: null, at: 0 };
/** Is b693's migration here? (A deploy can land before its SQL.) */
async function hasFactsTable(db) {
  if (_tblCache.v && Date.now() - _tblCache.at < 60000) return true;
  try {
    const { rows: [r] } = await db.query(`SELECT to_regclass($1) AS t`, [`${SCHEMA()}.child_id_checks`]);
    _tblCache.v = !!(r && r.t); _tblCache.at = Date.now();
    return _tblCache.v;
  } catch (_) { return false; }
}

const DOC_COL = { id_red_book: 'red_book', id_birth_cert: 'birth_cert' };

/**
 * Write the facts of a check onto the child's record.
 *
 * @param {object} o { childId, category ('id_red_book'|'id_birth_cert'),
 *                     how ('upload'|'in_person'), staffId, dobMatches?,
 *                     immunisations?, certRef? }
 */
async function recordSeen(db, o) {
  if (!(await hasFactsTable(db))) return false;
  const col = DOC_COL[o.category];
  if (!col) return false;
  const imm = Object.prototype.hasOwnProperty.call(IMMUNISATION_CHOICES, o.immunisations) ? o.immunisations : null;
  const dob = o.dobMatches === true ? true : (o.dobMatches === false ? false : null);
  const ref = o.certRef && (await certRefWanted(db)) ? String(o.certRef).trim().slice(0, 60) : null;
  await db.query(
    `INSERT INTO ${SCHEMA()}.child_id_checks
       (child_id, ${col}_seen_on, ${col}_seen_by, ${col}_how,
        dob_matches, immunisations, immunisations_seen_on, immunisations_seen_by, birth_cert_ref)
     VALUES ($1, CURRENT_DATE, $2, $3, $4, $5,
             CASE WHEN $5::text IS NULL THEN NULL ELSE CURRENT_DATE END,
             CASE WHEN $5::text IS NULL THEN NULL ELSE $2::int END, $6)
     ON CONFLICT (child_id) DO UPDATE SET
       ${col}_seen_on = CURRENT_DATE, ${col}_seen_by = $2, ${col}_how = $3,
       dob_matches = COALESCE($4, child_id_checks.dob_matches),
       immunisations = COALESCE($5, child_id_checks.immunisations),
       immunisations_seen_on = CASE WHEN $5::text IS NULL THEN child_id_checks.immunisations_seen_on ELSE CURRENT_DATE END,
       immunisations_seen_by = CASE WHEN $5::text IS NULL THEN child_id_checks.immunisations_seen_by ELSE $2::int END,
       birth_cert_ref = COALESCE($6, child_id_checks.birth_cert_ref),
       updated_at = now()`,
    [o.childId, o.staffId || null, o.how === 'in_person' ? 'in_person' : 'upload', dob, imm, ref]);
  return true;
}

/** A mismatch on the date of birth is a fact too. Nothing is marked seen. */
async function recordDobMismatch(db, childId) {
  if (!(await hasFactsTable(db))) return;
  await db.query(
    `INSERT INTO ${SCHEMA()}.child_id_checks (child_id, dob_matches) VALUES ($1, false)
     ON CONFLICT (child_id) DO UPDATE SET dob_matches = false, updated_at = now()`, [childId]);
}

/**
 * The family says how they will show us the documents.
 *
 * 'bring_in' makes ONE open office task per child (title and text carry the
 * child's id only, never a name). 'upload' just records the choice and closes
 * nothing: the task, if there is one, closes when somebody records the check.
 *
 * @returns {{choice:string, task_id:number|null}}
 */
async function recordFamilyChoice(db, childId, choice, via) {
  if (!(await hasFactsTable(db))) return { choice, task_id: null };
  const c = choice === 'bring_in' ? 'bring_in' : 'upload';
  let taskId = null;
  if (c === 'bring_in') {
    const ref = `child:${childId}`;
    const { rows: open } = await db.query(
      `SELECT id FROM ${SCHEMA()}.tasks
        WHERE source=$1 AND source_ref=$2 AND status NOT IN ('done','cancelled')
        ORDER BY id DESC LIMIT 1`, [BRING_IN_TASK_SOURCE, ref]);
    if (open.length) taskId = open[0].id;
    else {
      const { rows } = await db.query(
        `INSERT INTO ${SCHEMA()}.tasks
           (title, description, status, priority, due_date, owner_staff_id, created_by,
            source, source_ref, linked_to, linked_id, category)
         VALUES ($1,$2,'open','medium',
                 (SELECT LEAST(COALESCE(start_date, CURRENT_DATE + 14), CURRENT_DATE + 14)
                    FROM ${SCHEMA()}.children WHERE id=$4),
                 NULL, NULL, $3, $5, 'children', $4, 'nursery')
         RETURNING id`,
        ['Check the Red Book and birth certificate in person',
         `The family of child #${childId} chose to bring the Red Book and birth certificate in `
         + 'instead of uploading them.\n\nWhen you have seen them, open the child in Roost → '
         + 'Documents → "Sent for checking" and press "Seen in person". Record whether the date '
         + 'of birth matches and what the immunisation page shows. This task closes itself then.',
         BRING_IN_TASK_SOURCE, childId, ref]);
      taskId = rows[0].id;
    }
  }
  await db.query(
    `INSERT INTO ${SCHEMA()}.child_id_checks (child_id, family_choice, family_choice_at, family_choice_via, bring_in_task_id)
     VALUES ($1,$2,now(),$3,$4)
     ON CONFLICT (child_id) DO UPDATE SET
       family_choice=$2, family_choice_at=now(), family_choice_via=$3,
       bring_in_task_id=COALESCE($4, child_id_checks.bring_in_task_id), updated_at=now()`,
    [childId, c, via || null, taskId]);
  return { choice: c, task_id: taskId };
}

/** Both documents seen → the bring-in task (if any) is done. */
async function closeBringInTaskIfDone(db, childId, staffId) {
  try {
    const { rows: [f] } = await db.query(
      `SELECT red_book_seen_on, birth_cert_seen_on FROM ${SCHEMA()}.child_id_checks WHERE child_id=$1`, [childId]);
    if (!f || !f.red_book_seen_on || !f.birth_cert_seen_on) return 0;
    const { rowCount } = await db.query(
      `UPDATE ${SCHEMA()}.tasks
          SET status='done', completed_at=now(), updated_at=now(),
              completion_note=COALESCE(completion_note, 'Both documents checked' || CASE WHEN $3::int IS NULL THEN '' ELSE ' (staff #' || $3::int || ')' END)
        WHERE source=$1 AND source_ref=$2 AND status NOT IN ('done','cancelled')`,
      [BRING_IN_TASK_SOURCE, `child:${childId}`, staffId || null]);
    return rowCount;
  } catch (e) { console.error('[b693] close bring-in task:', e.message); return 0; }
}

const STATE_LABEL = {
  checked:  'Checked',
  waiting:  'Waiting',
  bring_in: 'Bringing them in',
};

/**
 * "ID and immunisations: checked / waiting / bringing in", for many children.
 *
 * A document counts as seen if the facts table says so, if an upload was
 * confirmed (b569), or if the b405 tick on the registration invite is set
 * (a manager ticking "Red book seen" by hand is a check in person).
 *
 * @returns {Object<number, object>} keyed by child id
 */
async function statusFor(db, childIds) {
  const ids = [...new Set((childIds || []).map(Number).filter(Number.isInteger))];
  const out = {};
  if (!ids.length) return out;
  const blank = () => ({ seen: false, how: null, seen_on: null, uploads: 0, to_check: 0, mismatch: false });
  ids.forEach(id => {
    out[id] = { child_id: id, red_book: blank(), birth_cert: blank(),
      dob_matches: null, immunisations: null, immunisations_label: null,
      immunisations_seen_on: null, family_choice: null, state: 'waiting', detail: 'not_sent' };
  });

  if (await hasFactsTable(db)) {
    const { rows } = await db.query(
      `SELECT * FROM ${SCHEMA()}.child_id_checks WHERE child_id = ANY($1::int[])`, [ids]);
    rows.forEach(f => {
      const o = out[f.child_id];
      for (const k of ['red_book', 'birth_cert']) {
        if (f[`${k}_seen_on`]) { o[k].seen = true; o[k].how = f[`${k}_how`]; o[k].seen_on = ymd(f[`${k}_seen_on`]); }
      }
      o.dob_matches = f.dob_matches;
      o.immunisations = f.immunisations;
      o.immunisations_label = f.immunisations ? IMMUNISATION_CHOICES[f.immunisations] : null;
      o.immunisations_seen_on = f.immunisations_seen_on ? ymd(f.immunisations_seen_on) : null;
      o.family_choice = f.family_choice;
    });
  }

  if (await hasCheckColumns(db)) {
    const { rows } = await db.query(
      `SELECT DISTINCT ON (subject_id, category)
              subject_id, category, check_status, checked_at, stored_path IS NOT NULL AS on_disk
         FROM ${SCHEMA()}.person_documents
        WHERE subject_type='child' AND subject_id = ANY($1::int[]) AND deleted=false
          AND category = ANY($2::text[])
        ORDER BY subject_id, category, uploaded_at DESC`, [ids, CATEGORIES]);
    rows.forEach(d => {
      const o = out[d.subject_id]; const k = DOC_COL[d.category];
      if (!o || !k) return;
      o[k].uploads++;
      if (d.check_status === 'checked') {
        if (!o[k].seen) { o[k].seen = true; o[k].how = 'upload'; o[k].seen_on = ymd(d.checked_at); }
      } else if (d.check_status === 'mismatch') o[k].mismatch = true;
      else if (d.on_disk) o[k].to_check++;
    });
  }

  try {
    const { rows } = await db.query(
      `SELECT DISTINCT ON (submitted_entity_id) submitted_entity_id AS child_id,
              red_book_seen, birth_cert_seen, seen_at
         FROM ${SCHEMA()}.onboarding_invites
        WHERE type='child' AND submitted_entity_id = ANY($1::int[])
        ORDER BY submitted_entity_id, id DESC`, [ids]);
    rows.forEach(i => {
      const o = out[i.child_id]; if (!o) return;
      if (i.red_book_seen && !o.red_book.seen)     { o.red_book.seen = true;   o.red_book.how = 'in_person';   o.red_book.seen_on = ymd(i.seen_at); }
      if (i.birth_cert_seen && !o.birth_cert.seen) { o.birth_cert.seen = true; o.birth_cert.how = 'in_person'; o.birth_cert.seen_on = ymd(i.seen_at); }
    });
  } catch (_) { /* no invites table on this tenant */ }

  ids.forEach(id => {
    const o = out[id];
    const both = o.red_book.seen && o.birth_cert.seen;
    const toCheck = (!o.red_book.seen && o.red_book.to_check) || (!o.birth_cert.seen && o.birth_cert.to_check);
    const mismatch = (!o.red_book.seen && o.red_book.mismatch) || (!o.birth_cert.seen && o.birth_cert.mismatch);
    if (both)                               { o.state = 'checked';  o.detail = 'checked'; }
    else if (toCheck)                       { o.state = 'waiting';  o.detail = 'to_check'; }
    else if (o.family_choice === 'bring_in'){ o.state = 'bring_in'; o.detail = 'bring_in'; }
    else if (mismatch)                      { o.state = 'waiting';  o.detail = 'asked_again'; }
    else                                    { o.state = 'waiting';  o.detail = 'not_sent'; }
    o.label = STATE_LABEL[o.state];
    o.line = {
      checked:     'ID and immunisations: checked',
      to_check:    'ID and immunisations: waiting — sent, ready for you to check',
      bring_in:    'ID and immunisations: the family is bringing them in',
      asked_again: 'ID and immunisations: waiting — the family was asked to send it again',
      not_sent:    'ID and immunisations: waiting — nothing sent yet',
    }[o.detail];
  });
  return out;
}

Object.assign(module.exports, {
  KEEP_MODE_SETTING, CERT_REF_SETTING, IMMUNISATION_CHOICES, BRING_IN_TASK_SOURCE,
  keepMode, certRefWanted, retentionPolicy, childLeftOn, hasFactsTable,
  recordSeen, recordDobMismatch, recordFamilyChoice, closeBringInTaskIfDone, statusFor,
});
