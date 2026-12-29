'use strict';
// b104 — Documents on staff & child profiles (Roost / Nest / Egg).
// One shared router, mounted at /api/person-documents. Portal-aware via req._portal:
//   admin    (Roost)  → managers: full access to every staff/child document.
//   learning (Nest)   → staff: own staff docs (any visibility) + child docs (staff /
//                       staff_and_parents). Upload to self + any child. Managers see all.
//   hr                → staff self docs only (no child data on the HR portal).
//   parents  (Egg)    → strictly scoped to the parent's linked child(ren); docs with
//                       visibility parents / staff_and_parents. Uploads land as 'staff'
//                       and notify the key person + managers.
//
// Files stored on disk under /app/data/person-documents/<subject_type>/<subject_id>/
// following the document-workspaces multer pattern (tmp dir → rename to final).

const express = require('express');
const router  = express.Router();
const path    = require('path');
const fs      = require('fs');
const multer  = require('multer');

const { getPool }  = require('../db/pool');
const authenticate = require('../middleware/auth');
// b321 — the family photo / peg portrait / allergy / medicine upload types, the
// retention class each one runs on, the content-sniff-and-EXIF-strip pipeline,
// and the "an allergy document must not be a dead end" rule.
const CD = require('../lib/child-documents');
// b569 — the red book / birth certificate a family sends so we can CHECK a
// detail off it. The file is destroyed after the check; the check is the record.
const IDD = require('../lib/id-documents');
const { requireCapability, requireCapabilityLevel } = require('../lib/capabilities');
const IMG = require('../lib/image-safety');
const PRINT = require('../lib/photo-print');
// b693 — identity documents are encrypted on disk and every view is logged.
const SEC = require('../lib/secure-docs');
const { recordAudit } = require('../utils/audit');
const { capabilityLevel, CAPABILITY_LEVELS } = require('../lib/capabilities');

const SCHEMA = () => process.env.PG_SCHEMA || 'ladn';
// In container: /app/data → drop the ../../ up to /app, then data/…
const STORE_BASE = process.env.PERSON_DOC_BASE
  || path.join(__dirname, '../../data/person-documents');

// ── Upload constraints ────────────────────────────────────────────────────────
const MAX_BYTES = 30 * 1024 * 1024; // 30MB (short mp4 ceiling)
const ALLOWED_EXT = {
  '.pdf':  'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.heic': 'image/heic',
  '.webp': 'image/webp',   // b321 — phones and scanners produce these
  '.mp4':  'video/mp4',
};
// b155 added 'ehcp'. b321 added the five child-document types — every earlier
// category is preserved; this list is only ever appended to, because a category
// that disappears leaves existing rows failing the CHECK constraint.
const CATEGORIES  = ['certificate','contract','report','medical','photo_consent','ehcp','other']
  .concat(Object.keys(CD.DOC_TYPES));
const VISIBILITIES = ['confidential','staff','parents','staff_and_parents'];

const storage = multer.diskStorage({
  destination(req, file, cb) {
    const dir = path.join(STORE_BASE, 'tmp');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    cb(null, dir);
  },
  filename(req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase() || '.bin';
    cb(null, `doc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_BYTES },
  fileFilter(req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_EXT[ext]) return cb(null, true);
    cb(new Error(`Unsupported file type "${ext}". Accepted: ${Object.keys(ALLOWED_EXT).join(', ')}`));
  },
});

router.use(authenticate);

// ── Role / scope helpers ──────────────────────────────────────────────────────
function isManager(req) {
  return ['manager', 'deputy_manager', 'admin'].includes(req.user && req.user.role);
}
function portal(req) { return req._portal || 'learning'; }

// The set of child ids a parent token is linked to (siblings). Trust the signed
// token's child_ids/child_id; fall back to a DB lookup by email for older tokens.
async function parentChildIds(req, db) {
  const ids = new Set();
  if (Array.isArray(req.user.child_ids)) req.user.child_ids.forEach(i => ids.add(Number(i)));
  if (req.user.child_id != null) ids.add(Number(req.user.child_id));
  if (ids.size) return ids;
  const email = (req.user.email || req.user.name || '').toLowerCase();
  if (email) {
    try {
      const { rows } = await db.query(
        `SELECT child_id FROM ${SCHEMA()}.parent_portal_access
         WHERE lower(email)=$1 AND is_active=true AND child_id IS NOT NULL`, [email]);
      rows.forEach(r => ids.add(Number(r.child_id)));
    } catch (_) {}
  }
  return ids;
}

async function audit(db, docId, action, req, detail) {
  const kind = portal(req) === 'parents' ? 'parent' : 'staff';
  try {
    await db.query(
      `INSERT INTO ${SCHEMA()}.person_document_audit(doc_id, action, actor_kind, actor_id, detail)
       VALUES ($1,$2,$3,$4,$5)`,
      [docId, action, kind, req.user.id || 0, detail ? String(detail).slice(0, 500) : null]);
  } catch (e) { console.error('[person-documents] audit failed:', e.message); }
}

async function canViewIdDocs(req) {
  if (portal(req) !== 'admin') return false;
  if (isManager(req)) return true;
  try {
    const level = await capabilityLevel(req.user, 'admissions.accept');
    const rank = CAPABILITY_LEVELS.indexOf(level);
    return rank >= 0 && rank >= CAPABILITY_LEVELS.indexOf('approve');
  } catch (_) { return false; }
}

// Can the current requester READ this document row? (used by list + file serve)
async function canRead(req, db, doc) {
  const p = portal(req);
  // ── b693 — the Red Book and birth certificate are Roost-only ───────────────
  // Before this, a family's upload landed as visibility='staff', which the rule
  // further down shows to every practitioner on the room tablets. For these two
  // categories the answer is decided here and nowhere else:
  //   Roost   → a manager, or staff holding the admissions permission
  //   parents → their own child's ROW (the status), never the file — the file
  //             route refuses separately
  //   Nest, Seed, HR → no
  if (IDD.CATEGORIES.includes(doc.category)) {
    if (p === 'admin') return canViewIdDocs(req);
    if (p === 'parents') {
      if (doc.subject_type !== 'child') return false;
      const ids = await parentChildIds(req, db);
      return ids.has(Number(doc.subject_id)) && doc.visibility !== 'confidential'
        && ['parent', 'registration'].includes(doc.uploaded_by_kind);
    }
    return false;
  }
  if (p === 'admin') return isManager(req);           // Roost = managers only
  if (p === 'hr') {                                    // HR: own staff docs only
    if (doc.subject_type !== 'staff') return false;
    if (isManager(req)) return true;
    return Number(doc.subject_id) === Number(req.user.id);
  }
  if (p === 'parents') {
    if (doc.subject_type !== 'child') return false;
    const ids = await parentChildIds(req, db);
    if (!ids.has(Number(doc.subject_id))) return false;
    if (['parents', 'staff_and_parents'].includes(doc.visibility)) return true;
    // b321 — a family can see what THEY sent us.
    //
    // A parent upload lands as visibility='staff' (b104, deliberately: a file a
    // parent sends is for the nursery, not for publication). The side effect was
    // that a family who uploaded a peg photo then saw "No documents yet" on the
    // very page they uploaded it from, with no way to tell whether it had
    // arrived — which produces the email to the office this build exists to
    // remove. Their own file is not someone else's data.
    //
    // 'confidential' still wins: a manager moving a parent's upload there is a
    // deliberate act, usually because it turned out to hold something about
    // another family or a safeguarding matter.
    if (doc.visibility !== 'confidential'
        && ['parent', 'registration'].includes(doc.uploaded_by_kind)) return true;
    return false;
  }
  // learning (Nest / EY staff)
  // 2026-10-05: staff documents are HR-only — the EY portal is the shared room tablets.
  if (doc.subject_type === 'staff') return false;
  if (isManager(req)) return true;                     // managers see all
  if (doc.subject_type === 'staff') {
    return Number(doc.subject_id) === Number(req.user.id); // own staff docs, any visibility
  }
  // child docs → staff / staff_and_parents (never confidential / parents-only)
  return ['staff', 'staff_and_parents'].includes(doc.visibility);
}

// Build the WHERE/visibility clause for the LIST endpoint (portal-scoped).
async function listRows(req, db, subjectType, subjectId) {
  const p = portal(req);
  const base = `SELECT * FROM ${SCHEMA()}.person_documents
                WHERE deleted=false AND subject_type=$1 AND subject_id=$2`;
  const { rows } = await db.query(`${base} ORDER BY uploaded_at DESC`, [subjectType, subjectId]);
  const out = [];
  for (const r of rows) { if (await canRead(req, db, r)) out.push(r); }
  return out;
}

function pub(r, idDays) {
  return {
    id: r.id, subject_type: r.subject_type, subject_id: r.subject_id,
    title: r.title, category: r.category, visibility: r.visibility,
    filename: r.filename, mime: r.mime, size_bytes: r.size_bytes != null ? Number(r.size_bytes) : null,
    uploaded_by_kind: r.uploaded_by_kind, uploaded_by_id: r.uploaded_by_id,
    uploaded_at: r.uploaded_at, notes: r.notes,
    // b321 — the class is shown, not just stored. A manager looking at a list of
    // uploads should be able to see that the health care plan is the one with a
    // 25-year clock on it without going to read the retention policy.
    retention_class: r.retention_class || null,
    retention_note: r.retention_class ? (CD.CLASS_NOTE[r.retention_class] || null) : null,
    exif_stripped: r.exif_stripped == null ? null : !!r.exif_stripped,
    image_width: r.image_width != null ? Number(r.image_width) : null,
    image_height: r.image_height != null ? Number(r.image_height) : null,
    is_photo: CD.PHOTO_CATEGORIES.includes(r.category),
    from_family: ['parent', 'registration'].includes(r.uploaded_by_kind),
    file_url: r.stored_path ? `/api/person-documents/${r.id}/file` : null,
    // ── b569 — a file that is going to be destroyed says so ────────────────
    // check_status is what a family's "uploaded → checked" chip reads, and what
    // the staff card reads to know whether to offer the two buttons. The
    // deletion line is computed from the live setting, never stored: see
    // src/lib/id-documents.js deleteDueOn().
    verify_only: IDD.CATEGORIES.includes(r.category) || null,
    check_status: r.check_status || null,
    checked_at: r.checked_at || null,
    file_deleted_at: r.file_deleted_at || null,
    file_delete_due_on: IDD.CATEGORIES.includes(r.category) && !r.file_deleted_at
      ? IDD.deleteDueOn(r, idDays || IDD.DEFAULT_DAYS) : null,
    deletion_line: IDD.CATEGORIES.includes(r.category)
      ? IDD.deletionLine(r, idDays || IDD.DEFAULT_DAYS) : null,
    encrypted: r.encrypted === true ? true : undefined,   // b693
    print_url: (r.category === 'family_photo' && r.stored_path)
      ? `/api/person-documents/${r.id}/print/a4` : null,
  };
}

// ── GET /  — list documents for a subject ─────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const subjectType = String(req.query.subject_type || '');
    const subjectId   = parseInt(req.query.subject_id, 10);
    if (!['staff', 'child'].includes(subjectType) || !Number.isInteger(subjectId))
      return res.status(400).json({ error: 'subject_type (staff|child) and subject_id required' });

    const p = portal(req);
    if (p === 'admin' && !isManager(req)) return res.status(403).json({ error: 'Manager access required' });
    if (p === 'hr' && subjectType !== 'staff')
      return res.status(403).json({ error: 'Child documents are not available on the HR portal' });
    if (p === 'learning' && subjectType === 'staff')   // 2026-10-05: HR portal only
      return res.status(403).json({ error: 'Staff documents are not available on the EY portal' });
    if (p === 'parents') {
      if (subjectType !== 'child') return res.status(403).json({ error: 'Forbidden' });
      const ids = await parentChildIds(req, getPool());
      if (!ids.has(subjectId)) return res.status(403).json({ error: 'Forbidden' });
    }
    const rows = await listRows(req, getPool(), subjectType, subjectId);
    // b569 — one read of the retention setting for the whole list, so every row's
    // "File deleted on …" line is computed from the same number.
    let idDays = IDD.DEFAULT_DAYS;
    if (rows.some(r => IDD.CATEGORIES.includes(r.category))) {
      // b693 — the policy (days + 'days'|'attending'), and the day the child left.
      idDays = await IDD.retentionPolicy(getPool());
      if (subjectType === 'child') idDays.leftOn = await IDD.childLeftOn(getPool(), subjectId);
    }
    res.json(rows.map(r => {
      const o = pub(r, idDays);
      // b693 — off Roost there is no file to open: a family sees the status of
      // what they sent and nothing else.
      if (o.verify_only && p !== 'admin') { o.file_url = null; o.filename = null; o.sha256 = undefined; }
      return o;
    }));
  } catch (e) {
    console.error('[person-documents] list:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /  — upload (multipart) ──────────────────────────────────────────────
router.post('/', (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    const tmpPath = req.file && req.file.path;
    const cleanup = () => { if (tmpPath) { try { fs.unlinkSync(tmpPath); } catch (_) {} } };
    try {
      const db = getPool();
      const p  = portal(req);
      const subjectType = String(req.body.subject_type || '');
      const subjectId   = parseInt(req.body.subject_id, 10);
      let   title       = (req.body.title || '').trim();
      let   category    = String(req.body.category || 'other');
      let   visibility  = String(req.body.visibility || '');
      const notes       = (req.body.notes || '').trim() || null;

      if (!req.file) { return res.status(400).json({ error: 'file is required' }); }
      if (!['staff', 'child'].includes(subjectType) || !Number.isInteger(subjectId)) {
        cleanup(); return res.status(400).json({ error: 'subject_type and subject_id required' });
      }
      if (!CATEGORIES.includes(category)) category = 'other';
      if (!title) title = req.file.originalname;

      // ── b569 — the switch is a door, not a hidden link ─────────────────────
      // The parents app and the registration link only OFFER these two when the
      // flag is on; this is what makes turning it off actually close the door,
      // for a saved page, a cached app shell or a hand-made request. The staff
      // routes below are deliberately NOT gated on the flag: a file that
      // arrived while it was on must stay checkable and deletable after it is
      // off, or the switch would strand files on disk.
      if (IDD.CATEGORIES.includes(category) && !(await IDD.isEnabled(db))) {
        cleanup();
        return res.status(403).json({ error: 'Document checking is not switched on.' });
      }

      // ── Authorisation + visibility defaulting per portal ───────────────────
      let uploaderKind = 'staff';
      if (p === 'admin') {
        if (!isManager(req)) { cleanup(); return res.status(403).json({ error: 'Manager access required' }); }
        if (!VISIBILITIES.includes(visibility)) visibility = 'confidential';
      } else if (p === 'hr') {
        if (subjectType !== 'staff') { cleanup(); return res.status(403).json({ error: 'Child documents are not available on the HR portal' }); }
        if (!isManager(req) && subjectId !== Number(req.user.id)) { cleanup(); return res.status(403).json({ error: 'Forbidden' }); }
        if (!VISIBILITIES.includes(visibility)) visibility = 'staff';
      } else if (p === 'parents') {
        if (subjectType !== 'child') { cleanup(); return res.status(403).json({ error: 'Parents can only upload child documents' }); }
        const ids = await parentChildIds(req, db);
        if (!ids.has(subjectId)) { cleanup(); return res.status(403).json({ error: 'Forbidden' }); }
        visibility   = 'staff';       // parent uploads always land as staff-visible
        uploaderKind = 'parent';
        category     = CATEGORIES.includes(category) ? category : 'other';
      } else { // learning (Nest / EY staff)
        if (subjectType === 'staff') { cleanup(); return res.status(403).json({ error: 'Staff documents are not available on the EY portal' }); }
        if (subjectType === 'staff' && !isManager(req) && subjectId !== Number(req.user.id)) {
          cleanup(); return res.status(403).json({ error: 'Staff can only upload to their own file' });
        }
        if (!VISIBILITIES.includes(visibility)) visibility = 'staff';
      }
      // 'parents' visibility is invalid for staff subjects
      if (subjectType === 'staff' && visibility === 'parents') visibility = 'staff';

      // ── b321: what it IS, and what it carries ──────────────────────────────
      // Everything the extension said up to here was a claim. Read the bytes.
      //
      // The strict pipeline runs for the b321 child-document types only. The
      // b104 categories still accept .docx/.xlsx/.mp4, which the sniffer does
      // not (and should not) recognise — putting them through it would break
      // staff document uploads that have worked for a year. But an IMAGE gets
      // its metadata stripped whatever category it was filed under, because a
      // phone photo filed as "other" has exactly the same GPS in it.
      const ext = path.extname(req.file.originalname).toLowerCase();
      let bytes = fs.readFileSync(req.file.path);
      let mime = ALLOWED_EXT[ext] || req.file.mimetype;
      let sniffed = null, exifStripped = null, dim = null, sha = null;

      if (CD.DOC_TYPES[category]) {
        const chk = CD.inspectAndClean(bytes, category);
        if (!chk.ok) { cleanup(); return res.status(400).json({ error: chk.error }); }
        bytes = chk.buffer; mime = chk.mime; sniffed = chk.mime;
        exifStripped = chk.exifStripped; sha = chk.sha256;
        dim = { width: chk.width, height: chk.height };
      } else {
        const seen = IMG.sniff(bytes);
        if (seen) sniffed = seen.mime;
        if (seen && seen.kind === 'image') {
          const r = IMG.strip(bytes, seen.mime);
          if (r.stripped) { bytes = r.buffer; exifStripped = true; }
          dim = IMG.dimensions(bytes, seen.mime);
        }
      }
      const retentionClass = CD.classFor(category);

      // ── Move file into place ───────────────────────────────────────────────
      // The stored extension comes from what the file IS where we could tell,
      // not from what it was called: the serve route echoes the stored mime into
      // Content-Type, so an uploader who could pick the extension could pick
      // what the browser does with the bytes.
      const finalDir = path.join(STORE_BASE, subjectType, String(subjectId));
      fs.mkdirSync(finalDir, { recursive: true });
      const storedExt = (CD.DOC_TYPES[category] && sniffed)
        ? { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf' }[sniffed] || ext
        : ext;
      // b693 — an identity document never touches its final place in the clear.
      // (multer's tmp copy is removed straight after; it exists for the length
      // of this request because that is how this route has always received files.)
      const isIdDoc = IDD.CATEGORIES.includes(category);
      if (isIdDoc && subjectType !== 'child') { cleanup(); return res.status(400).json({ error: 'That document type is for a child.' }); }
      if (isIdDoc && !SEC.available()) {
        cleanup();
        console.error('[b693] upload refused: no document key —', SEC.keyProblem());
        return res.status(503).json({ error: 'We cannot take this document just now. Please bring it in to the office instead.' });
      }
      const finalName = req.file.filename.replace(/\.[^.]*$/, '') + storedExt + (isIdDoc ? '.enc' : '');
      const finalPath = path.join(finalDir, finalName);
      if (isIdDoc) SEC.writeEncrypted(finalPath, bytes);
      else fs.writeFileSync(finalPath, bytes);
      try { fs.unlinkSync(req.file.path); } catch (_) {}

      const { rows: [doc] } = await db.query(
        `INSERT INTO ${SCHEMA()}.person_documents
           (subject_type, subject_id, title, category, filename, stored_path, mime, size_bytes,
            visibility, uploaded_by_kind, uploaded_by_id, notes,
            retention_class, exif_stripped, sniffed_mime, image_width, image_height, sha256${isIdDoc ? ', encrypted' : ''})
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18${isIdDoc ? ', true' : ''}) RETURNING *`,
        [subjectType, subjectId,
         // b693 — an identity document is filed under its type, not under the
         // name the family's phone gave the photo.
         isIdDoc ? CD.DOC_TYPES[category].label : title, category,
         isIdDoc ? null : req.file.originalname, finalPath,
         mime, bytes.length, visibility,
         uploaderKind, req.user.id || 0, notes,
         retentionClass, exifStripped, sniffed,
         dim && dim.width ? dim.width : null, dim && dim.height ? dim.height : null, sha]);

      // b321 — an allergy document that leaves the allergy field empty never
      // reaches the chef's day sheet. Raise the task now, while someone is
      // looking at this child. No-ops for every other category.
      if (subjectType === 'child') await CD.ensureAllergyTask(db, subjectId, doc.id, category);

      await audit(db, doc.id, 'upload', req, `${subjectType}#${subjectId} vis=${visibility}`);
      // b693 — sending one is the family saying "upload", which replaces an
      // earlier "I'll bring them in".
      if (isIdDoc && uploaderKind === 'parent') {
        try { await IDD.recordFamilyChoice(db, subjectId, 'upload', 'parents_app'); }
        catch (e) { console.error('[b693] family choice:', e.message); }
      }

      // Parent upload → notify key person + managers
      if (uploaderKind === 'parent') {
        try {
          const { rows: [ch] } = await db.query(
            `SELECT first_name, last_name, key_person_id FROM ${SCHEMA()}.children WHERE id=$1`, [subjectId]);
          const childName = ch ? `${ch.first_name} ${ch.last_name}`.trim() : `child #${subjectId}`;
          const t = `New document from a parent`;
          const b = isIdDoc
            ? `A family sent a document for checking (child #${subjectId}). Open the child in Roost to check it.`
            : `A parent uploaded "${title}" to ${childName}'s file.`;
          const link = `/child-profile.html?id=${subjectId}`;
          // b693 — the key person cannot open an identity document, so they are
          // not told about one; managers are.
          if (ch && ch.key_person_id && !isIdDoc) {
            await db.query(
              `INSERT INTO ${SCHEMA()}.notifications
                 (recipient_type, recipient_id, category, title, body, link, related_table, related_id, priority)
               VALUES ('staff',$1,'parent_upload',$2,$3,$4,'person_documents',$5,'normal')`,
              [ch.key_person_id, t, b, link, doc.id]);
          }
          await db.query(
            `INSERT INTO ${SCHEMA()}.notifications
               (recipient_type, category, title, body, link, related_table, related_id, priority)
             VALUES ('all-managers','parent_upload',$1,$2,$3,'person_documents',$4,'normal')`,
            [t, b, link, doc.id]);
        } catch (e) { console.error('[person-documents] notify failed:', e.message); }
      }

      // b569 — the live setting, so the response's "file deleted on …" agrees
      // with the card and the sweep rather than quoting the 30-day default.
      const upDays = IDD.CATEGORIES.includes(category) ? await IDD.retentionPolicy(db) : IDD.DEFAULT_DAYS;
      const upOut = pub(doc, upDays);
      if (isIdDoc && p !== 'admin') { upOut.file_url = null; upOut.filename = null; }
      res.status(201).json(upOut);
    } catch (e) {
      cleanup();
      console.error('[person-documents] upload:', e.message);
      res.status(500).json({ error: e.message });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// b321 — PRINTING. "Staff can download and print" is the whole reason a family
// sends us these photos, so the printable artefact is a route, not a suggestion
// that someone open the JPEG and fight with a printer dialogue.
//
// Registered BEFORE /:id/file. Neither /print/peg-sheet nor /:id/print/a4 can
// collide with it (the second segment is never the literal "file"), but reading
// order matters more than the router's matching rules when someone adds the
// next route here.
//
// WHO MAY PRINT: staff on Roost and Nest. Not the HR portal — it holds no child
// data by design — and not parents: a family may see their own child's file,
// but a printable sheet of other children's faces is a different object
// entirely, and the peg sheet is by definition a whole room.
// ─────────────────────────────────────────────────────────────────────────────
function canPrint(req) {
  const p = portal(req);
  if (p === 'admin') return isManager(req);
  return p === 'learning';                 // any practitioner in the room
}

function displayName(c) {
  return String(c.preferred_name || c.first_name || '').trim() || `#${c.id}`;
}

/** Read a stored document off disk, but only if it is really there. */
function readStored(doc) {
  try {
    if (!doc || !doc.stored_path || !fs.existsSync(doc.stored_path)) return null;
    return fs.readFileSync(doc.stored_path);
  } catch (_) { return null; }
}

// ── GET /:id/print/a4 — one family photo, fitted to a sheet of A4 ────────────
router.get('/:id/print/a4', async (req, res) => {
  if (!canPrint(req)) return res.status(403).json({ error: 'Staff access required' });
  // A non-numeric id must be a 404, not a 500: postgres raises "invalid input
  // syntax for type integer" on the parameter and the handler turns that into a
  // server error, which reads to whoever is looking as though the print engine
  // broke rather than as though the link was wrong.
  if (!/^\d+$/.test(String(req.params.id))) return res.status(404).json({ error: 'Not found' });
  try {
    const db = getPool();
    const { rows: [doc] } = await db.query(
      `SELECT * FROM ${SCHEMA()}.person_documents WHERE id=$1 AND deleted=false`, [req.params.id]);
    if (!doc) return res.status(404).json({ error: 'Not found' });
    if (!(await canRead(req, db, doc))) return res.status(403).json({ error: 'Forbidden' });
    if (!CD.PHOTO_CATEGORIES.includes(doc.category)) {
      return res.status(400).json({ error: 'Only a family photo or peg portrait can be laid out on A4.' });
    }
    const bytes = readStored(doc);
    if (!bytes) return res.status(404).json({ error: 'File not on disk' });

    let caption = null, subtitle = null;
    if (doc.subject_type === 'child' && String(req.query.caption || '1') !== '0') {
      const { rows: [c] } = await db.query(
        `SELECT id, first_name, preferred_name, room FROM ${SCHEMA()}.children WHERE id=$1`,
        [doc.subject_id]);
      // FIRST NAME ONLY on a wall display, and that is a rule, not a default:
      // a full name pinned up in a room is readable by every visitor, delivery
      // driver and contractor who walks through it.
      if (c) { caption = displayName(c); subtitle = c.room || null; }
    }

    const pdf = await PRINT.a4Photo(bytes, {
      caption, subtitle,
      width: doc.image_width, height: doc.image_height,
    });
    await audit(db, doc.id, 'print', req, 'a4');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition',
      `inline; filename="family-photo-a4-${doc.id}.pdf"`);
    res.send(pdf);
  } catch (e) {
    console.error('[person-documents] print a4:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /print/peg-sheet — many peg labels on one sheet ──────────────────────
// ?room=Pre-school | ?room_id=2 | ?child_ids=1,2,3 | (nothing) = every enrolled
// child. `include_missing=1` prints a blank label for a child with no photo yet,
// which is how a room leader sees WHO still owes us one.
router.get('/print/peg-sheet', async (req, res) => {
  if (!canPrint(req)) return res.status(403).json({ error: 'Staff access required' });
  try {
    const db = getPool();
    const where = [`c.is_active = true`, `COALESCE(c.status,'active') <> 'pending'`];
    const vals = [];
    if (req.query.child_ids) {
      const ids = String(req.query.child_ids).split(',')
        .map(n => parseInt(n, 10)).filter(Number.isInteger).slice(0, 300);
      if (!ids.length) return res.status(400).json({ error: 'child_ids had no valid ids' });
      vals.push(ids); where.push(`c.id = ANY($${vals.length}::int[])`);
    } else if (req.query.room_id) {
      vals.push(parseInt(req.query.room_id, 10)); where.push(`c.room_id = $${vals.length}`);
    } else if (req.query.room) {
      vals.push(String(req.query.room)); where.push(`c.room = $${vals.length}`);
    }

    // The photo is picked with DISTINCT ON … ORDER BY uploaded_at DESC: a family
    // who sends a better picture in the spring should get the spring one on the
    // peg, without anyone having to delete the old one first.
    const { rows } = await db.query(`
      SELECT c.id, c.first_name, c.preferred_name, c.room,
             d.id AS doc_id, d.stored_path, d.image_width, d.image_height, d.mime
        FROM ${SCHEMA()}.children c
        LEFT JOIN LATERAL (
          SELECT id, stored_path, image_width, image_height, mime
            FROM ${SCHEMA()}.person_documents
           WHERE subject_type='child' AND subject_id=c.id
             AND category='peg_portrait' AND deleted=false AND stored_path IS NOT NULL
           ORDER BY uploaded_at DESC LIMIT 1
        ) d ON true
       WHERE ${where.join(' AND ')}
       ORDER BY COALESCE(NULLIF(c.preferred_name,''), c.first_name), c.id`, vals);

    const includeMissing = String(req.query.include_missing || '0') === '1';
    const entries = [];
    for (const r of rows) {
      const bytes = r.doc_id ? readStored(r) : null;
      if (!bytes && !includeMissing) continue;
      entries.push({
        name: displayName(r),
        image: bytes || null,
        width: r.image_width, height: r.image_height,
        note: bytes ? null : 'photo needed',
      });
    }

    const scope = req.query.room ? String(req.query.room)
      : (rows.length && rows[0].room ? rows[0].room : 'All rooms');
    const pdf = await PRINT.pegSheet(entries, {
      heading: `Peg labels · ${scope} · cut along the dotted lines`,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="peg-labels.pdf"');
    res.send(pdf);
  } catch (e) {
    console.error('[person-documents] peg sheet:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /child-summary?child_id= — what this child has, and what is missing ──
// Drives the Roost panel's "still to come" line. Counts and categories only.
router.get('/child-summary', async (req, res) => {
  const childId = parseInt(req.query.child_id, 10);
  if (!Number.isInteger(childId)) return res.status(400).json({ error: 'child_id required' });
  const p = portal(req);
  if (p === 'admin' && !isManager(req)) return res.status(403).json({ error: 'Manager access required' });
  if (p === 'hr') return res.status(403).json({ error: 'Not available on the HR portal' });
  try {
    const db = getPool();
    if (p === 'parents') {
      const ids = await parentChildIds(req, db);
      if (!ids.has(childId)) return res.status(403).json({ error: 'Forbidden' });
    }
    const { rows } = await db.query(
      `SELECT category, count(*)::int AS n, max(uploaded_at) AS latest
         FROM ${SCHEMA()}.person_documents
        WHERE subject_type='child' AND subject_id=$1 AND deleted=false
        GROUP BY category`, [childId]);
    const have = {}; rows.forEach(r => { have[r.category] = { count: r.n, latest: r.latest }; });
    const types = Object.keys(CD.DOC_TYPES).map(k => ({
      key: k, label: CD.DOC_TYPES[k].label, icon: CD.DOC_TYPES[k].icon,
      retention: CD.DOC_TYPES[k].retention,
      count: have[k] ? have[k].count : 0,
      latest: have[k] ? have[k].latest : null,
    }));
    // The allergy dead-end, surfaced where a manager is already looking.
    const allergyRecorded = await CD.hasStructuredAllergy(db, childId);
    // b569 — the promise, and the number of days in it, served from the one
    // place that knows: the live Roost setting. The parents' "Upload for
    // checking" page reads it from here rather than restating "30 days" in its
    // own markup, because a page that promises 30 while the setting says 45 is
    // worse than a page with no promise on it. This endpoint is already
    // parent-scoped (above), so it needs no new gate.
    const idDays = await IDD.retentionDays(db);
    const idMode = await IDD.keepMode(db);                       // b693
    const idStatus = (await IDD.statusFor(db, [childId]))[childId] || {};
    res.json({
      child_id: childId, types,
      allergy_documents: (have.allergy_doc ? have.allergy_doc.count : 0)
                       + (have.health_care_plan ? have.health_care_plan.count : 0),
      allergy_recorded: allergyRecorded,
      id_docs: {
        enabled: await IDD.isEnabled(db),
        retention_days: idDays,
        promise: CD.verifyOnlyPromise(idDays, idMode),
        // b693 — what the family chose, and whether each has been seen. States
        // only; nothing here says what a document showed.
        keep_mode: idMode,
        family_choice: idStatus.family_choice || null,
        state: idStatus.state || null,
        seen: { id_red_book: !!(idStatus.red_book && idStatus.red_book.seen),
                id_birth_cert: !!(idStatus.birth_cert && idStatus.birth_cert.seen) },
        max_mb: 10,
        types: IDD.CATEGORIES.map(k => ({
          key: k, label: CD.DOC_TYPES[k].label, icon: CD.DOC_TYPES[k].icon,
          blurb: CD.DOC_TYPES[k].blurb, hint: CD.DOC_TYPES[k].hint,
        })),
      },
    });
  } catch (e) {
    console.error('[person-documents] child-summary:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// b569 — THE CHECK. Roost only, managers only.
//
// Two routes. The first says what there is to look at and what to look for; the
// second records that somebody looked. Both are mounted HERE rather than in a
// router of their own because the thing they act on is a person_documents row,
// and a second router would have had to re-earn canRead(), the audit trail, the
// file-serving route and the retention class — which is the b321 argument for
// not building a second store, one level up.
//
// WHY THE PARENTS HOST CAN NEVER SERVE THESE
//
// portal(req) is set from the HOSTNAME by server-unified.js's dispatch, so a
// parent token presented to parents.example-nursery.co.uk arrives with
// _portal='parents' and fails `p !== 'admin'` before anything else runs. A
// parent token presented to admin.* fails isManager (req.user.role is 'parent').
// Both are refusals by the gate, not by a lookup that could be forgotten.
//
// The capability is children.view / children.edit, which every role in the
// shipped matrix holds at some level — so this grants nobody anything new on the
// day it ships. What it adds is that revoking children.edit now takes the
// confirm button away, which is the b237 point. The manager role check stays as
// well: the stricter of the two wins.
// ─────────────────────────────────────────────────────────────────────────────

/** Roost + manager, or nothing. Used by both b569 routes. */
function idCheckGate(req, res, next) {
  if (portal(req) !== 'admin') {
    return res.status(403).json({ error: 'Document checking is on the Roost portal only' });
  }
  // b693 — a manager, or staff holding the admissions permission.
  canViewIdDocs(req).then(ok => {
    if (!ok) return res.status(403).json({ error: 'Manager or admissions access required' });
    next();
  }).catch(() => res.status(403).json({ error: 'Manager or admissions access required' }));
}

// ── GET /id-checks?child_id=  — the card ─────────────────────────────────────
// Returns the documents (newest first), the details to confirm them against, and
// the retention wording. Registered before /:id/file for the same reason
// /child-summary is: 'id-checks' is a single segment and cannot collide, but
// reading order is what the next person edits by.
router.get('/id-checks', idCheckGate, requireCapability('children.view'), async (req, res) => {
  const childId = parseInt(req.query.child_id, 10);
  if (!Number.isInteger(childId)) return res.status(400).json({ error: 'child_id required' });
  try {
    const db = getPool();
    // b569 — a deploy can land before its SQL. Say so plainly rather than 500ing
    // with a column name a manager cannot act on.
    if (!(await IDD.hasCheckColumns(db))) {
      return res.json({ enabled: false, migration_pending: true, retention_days: IDD.DEFAULT_DAYS,
        promise: null, details: null, types: [], documents: [] });
    }
    // b693 — the policy, not just the number: { days, mode, leftOn }.
    const days = await IDD.retentionPolicy(db);
    days.leftOn = await IDD.childLeftOn(db, childId);
    const { rows } = await db.query(
      `SELECT * FROM ${SCHEMA()}.person_documents
        WHERE subject_type='child' AND subject_id=$1 AND deleted=false
          AND category = ANY($2::text[])
        ORDER BY uploaded_at DESC`, [childId, IDD.CATEGORIES]);
    const b693Status = (await IDD.statusFor(db, [childId]))[childId] || null;
    const b693CertRef = await IDD.certRefWanted(db);

    const details = await IDD.prefillDetails(db, childId);

    // Who checked it, by name — the evidence is useless as "staff #7".
    const ids = [...new Set(rows.map(r => r.checked_by_id).filter(Boolean))];
    const names = {};
    if (ids.length) {
      try {
        const { rows: st } = await db.query(
          `SELECT id, first_name, last_name FROM ${SCHEMA()}.staff WHERE id = ANY($1::int[])`, [ids]);
        st.forEach(x => { names[x.id] = `${x.first_name || ''} ${x.last_name || ''}`.trim(); });
      } catch (_) {}
    }

    res.json({
      enabled: await IDD.isEnabled(db),
      retention_days: days.days,
      keep_mode: days.mode,
      promise: CD.verifyOnlyPromise(days.days, days.mode),
      details,
      // b693 — the facts kept on the child's record, and what to ask for.
      status: b693Status,
      facts_ready: await IDD.hasFactsTable(db),
      immunisation_choices: IDD.IMMUNISATION_CHOICES,
      record_cert_ref: b693CertRef,
      types: IDD.CATEGORIES.map(k => ({
        key: k, label: CD.DOC_TYPES[k].label, icon: CD.DOC_TYPES[k].icon,
        blurb: CD.DOC_TYPES[k].blurb,
      })),
      documents: rows.map(r => ({
        ...pub(r, days),
        check_reason: r.check_reason || null,
        check_details: r.check_details || null,
        checked_by_name: r.checked_by_id ? (names[r.checked_by_id] || `staff #${r.checked_by_id}`) : null,
        file_on_disk: !!r.stored_path,
      })),
    });
  } catch (e) {
    console.error('[b569] id-checks:', e.message);
    res.status(500).json({ error: e.message });
  }
});

router.post('/:id/id-check', idCheckGate, requireCapabilityLevel('children.edit', 'edit'), async (req, res) => {
  const docId = parseInt(req.params.id, 10);
  if (!Number.isInteger(docId)) return res.status(404).json({ error: 'Not found' });
  const outcome = String((req.body || {}).outcome || '');
  if (!['match', 'mismatch'].includes(outcome)) {
    return res.status(400).json({ error: "outcome must be 'match' or 'mismatch'" });
  }
  const reason = String((req.body || {}).reason || '').trim().slice(0, 1000);
  if (outcome === 'mismatch' && !reason) {
    return res.status(400).json({ error: 'Please say briefly what does not match — the family is being asked to send it again.' });
  }
  try {
    const db = getPool();
    const { rows: [doc] } = await db.query(
      `SELECT * FROM ${SCHEMA()}.person_documents WHERE id=$1 AND deleted=false`, [docId]);
    if (!doc) return res.status(404).json({ error: 'Not found' });
    if (doc.subject_type !== 'child' || !IDD.CATEGORIES.includes(doc.category)) {
      return res.status(400).json({ error: 'That document is not one of the documents sent for checking.' });
    }

    const childId = Number(doc.subject_id);
    const details = await IDD.prefillDetails(db, childId);
    const m = (req.body || {}).matched || {};

    // b693 — what the immunisation page showed is part of the Red Book check.
    // Asked for on a match only, and only once the facts table is here (a deploy
    // can land before its SQL; b569's check must keep working in that gap).
    const immunisations = String((req.body || {}).immunisations || '');
    const factsReady = await IDD.hasFactsTable(db);
    if (factsReady && outcome === 'match' && doc.category === 'id_red_book'
        && !Object.prototype.hasOwnProperty.call(IDD.IMMUNISATION_CHOICES, immunisations)) {
      return res.status(400).json({ error: 'Please say what the immunisation page shows: up to date for age, partly, none or not shown.' });
    }

    // WHAT MATCHED, and WHAT IT WAS MATCHED AGAINST. Storing only the booleans
    // would leave "the name matched" with nothing to say which name — and by the
    // time anybody asks, the document it matched is gone. The values come from
    // the record, never from the request body: this is evidence about what Wren
    // held at the moment of the check, and a client-supplied name would make it
    // evidence about what a browser sent.
    const checkDetails = {
      name_matched:   m.name   === true,
      dob_matched:    m.dob    === true,
      parent_matched: m.parent === true ? true : (m.parent === false ? false : null),
      confirmed_name: details ? details.full_name : null,
      confirmed_dob:  details ? details.date_of_birth : null,
      confirmed_parent: details && details.parents_with_responsibility.length
        ? details.parents_with_responsibility.join(', ') : null,
      document: doc.category,
      outcome,
      ...(doc.category === 'id_red_book' && outcome === 'match' && immunisations ? { immunisations } : {}),
    };

    const { rows: [updated] } = await db.query(
      `UPDATE ${SCHEMA()}.person_documents
          SET check_status=$2, checked_at=now(), checked_by_id=$3,
              check_details=$4::jsonb, check_reason=$5
        WHERE id=$1 RETURNING *`,
      [docId, outcome === 'match' ? 'checked' : 'mismatch', req.user.id || null,
       JSON.stringify(checkDetails), outcome === 'mismatch' ? reason : null]);

    await audit(db, docId, 'id-check', req,
      `${outcome} · ${doc.category} · name=${checkDetails.name_matched} dob=${checkDetails.dob_matched} parent=${checkDetails.parent_matched}`);

    let invite = null, draft = null;
    // b693 — the facts go onto the child's record, where they outlive the file.
    try {
      if (outcome === 'match') {
        await IDD.recordSeen(db, {
          childId, category: doc.category, how: 'upload', staffId: req.user.id || null,
          dobMatches: m.dob === true,
          immunisations: doc.category === 'id_red_book' ? immunisations : null,
          certRef: doc.category === 'id_birth_cert' ? (req.body || {}).cert_ref : null,
        });
        await IDD.closeBringInTaskIfDone(db, childId, req.user.id || null);
      } else if (m.dob === false) {
        await IDD.recordDobMismatch(db, childId);
      }
    } catch (e) { console.error('[b693] record facts:', e.message); }
    if (outcome === 'match') {
      invite = await IDD.tickInvite(db, childId, doc.category, req.user.id);
    } else {
      draft = await IDD.draftRecheckRequest(db, {
        childId, category: doc.category, reason, staffId: req.user.id || null });
    }

    const days = await IDD.retentionPolicy(db);
    days.leftOn = await IDD.childLeftOn(db, childId);
    res.json({
      ok: true,
      status: (await IDD.statusFor(db, [childId]))[childId] || null,
      document: pub(updated, days),
      invite_id: invite,
      // The caller shows "Draft saved — send it from Messages", so it has to be
      // told honestly whether the draft was actually written.
      draft,
      draft_saved: !!draft,
      file_delete_due_on: IDD.deleteDueOn(updated, days),
      deletion_line: IDD.deletionLine(updated, days),
    });
  } catch (e) {
    console.error('[b569] id-check:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// b693 — three small routes around the check.
// ─────────────────────────────────────────────────────────────────────────────

// ── GET /id-check-status?child_ids=1,2,3 — the admissions card's line ────────
// "ID and immunisations: checked / waiting / bringing them in". Ids and states
// only. Roost, manager or admissions.
router.get('/id-check-status', idCheckGate, async (req, res) => {
  const ids = String(req.query.child_ids || req.query.child_id || '')
    .split(',').map(v => parseInt(v, 10)).filter(Number.isInteger).slice(0, 300);
  if (!ids.length) return res.json({ enabled: false, children: {} });
  try {
    const db = getPool();
    res.json({ enabled: await IDD.isEnabled(db), children: await IDD.statusFor(db, ids) });
  } catch (e) {
    console.error('[b693] id-check-status:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /id-checks/in-person — "Seen in person" ─────────────────────────────
// body { child_id, red_book?:bool, birth_cert?:bool, dob_matches:bool,
//        immunisations?: up_to_date|partly|none|not_shown, cert_ref? }
// For a family who brought them in. No file exists and none is made: the facts
// are the record. Ticks the same invite columns b405/b569 use and closes the
// bring-in task.
router.post('/id-checks/in-person', idCheckGate, requireCapabilityLevel('children.edit', 'edit'), async (req, res) => {
  const b = req.body || {};
  const childId = parseInt(b.child_id, 10);
  if (!Number.isInteger(childId)) return res.status(400).json({ error: 'child_id required' });
  const cats = [b.red_book === true && 'id_red_book', b.birth_cert === true && 'id_birth_cert'].filter(Boolean);
  if (!cats.length) return res.status(400).json({ error: 'Tick the Red Book, the birth certificate, or both.' });
  if (typeof b.dob_matches !== 'boolean') return res.status(400).json({ error: 'Please say whether the date of birth matches.' });
  if (cats.includes('id_red_book')
      && !Object.prototype.hasOwnProperty.call(IDD.IMMUNISATION_CHOICES, String(b.immunisations || ''))) {
    return res.status(400).json({ error: 'Please say what the immunisation page shows: up to date for age, partly, none or not shown.' });
  }
  try {
    const db = getPool();
    if (!(await IDD.hasFactsTable(db))) {
      return res.status(503).json({ error: 'This needs its migration applied (migrations/2026-12-02-b693-id-docs-registration.sql).' });
    }
    const { rows: [child] } = await db.query(`SELECT id FROM ${SCHEMA()}.children WHERE id=$1`, [childId]);
    if (!child) return res.status(404).json({ error: 'Child not found' });
    for (const category of cats) {
      await IDD.recordSeen(db, {
        childId, category, how: 'in_person', staffId: req.user.id || null,
        dobMatches: b.dob_matches,
        immunisations: category === 'id_red_book' ? String(b.immunisations) : null,
        certRef: category === 'id_birth_cert' ? b.cert_ref : null,
      });
      // A date of birth that does not match is recorded, but the invite is not
      // ticked "seen and fine" on the strength of it.
      if (b.dob_matches) await IDD.tickInvite(db, childId, category, req.user.id);
    }
    await IDD.closeBringInTaskIfDone(db, childId, req.user.id || null);
    recordAudit({ req, action: 'update', entity_type: 'child_id_check', entity_id: childId,
      meta: { how: 'in_person', documents: cats, dob_matches: b.dob_matches,
              immunisations: cats.includes('id_red_book') ? String(b.immunisations) : undefined } });
    res.json({ ok: true, status: (await IDD.statusFor(db, [childId]))[childId] || null });
  } catch (e) {
    console.error('[b693] in-person check:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /id-docs/choice — a parent in the parents app: upload, or bring in ──
// body { child_id, choice: 'bring_in' | 'upload' }. 'bring_in' makes one office
// task. Parents portal only, own child only.
router.post('/id-docs/choice', async (req, res) => {
  if (portal(req) !== 'parents') return res.status(403).json({ error: 'Forbidden' });
  const childId = parseInt((req.body || {}).child_id, 10);
  const choice = String((req.body || {}).choice || '');
  if (!Number.isInteger(childId) || !['bring_in', 'upload'].includes(choice)) {
    return res.status(400).json({ error: 'child_id and choice required' });
  }
  try {
    const db = getPool();
    const ids = await parentChildIds(req, db);
    if (!ids.has(childId)) return res.status(403).json({ error: 'Forbidden' });
    if (!(await IDD.isEnabled(db))) return res.status(403).json({ error: 'Document checking is not switched on.' });
    const r = await IDD.recordFamilyChoice(db, childId, choice, 'parents_app');
    res.json({ ok: true, choice: r.choice });
  } catch (e) {
    console.error('[b693] choice:', e.message);
    res.status(500).json({ error: 'We could not save that. Please try again.' });
  }
});

// ── GET /id-docs/mine?child_id= — what a parent may know: states only ────────
router.get('/id-docs/mine', async (req, res) => {
  if (portal(req) !== 'parents') return res.status(403).json({ error: 'Forbidden' });
  const childId = parseInt(req.query.child_id, 10);
  if (!Number.isInteger(childId)) return res.status(400).json({ error: 'child_id required' });
  try {
    const db = getPool();
    const ids = await parentChildIds(req, db);
    if (!ids.has(childId)) return res.status(403).json({ error: 'Forbidden' });
    const s = (await IDD.statusFor(db, [childId]))[childId];
    res.json({
      state: s.state, detail: s.detail, family_choice: s.family_choice,
      red_book:   { seen: s.red_book.seen,   sent: s.red_book.uploads > 0 },
      birth_cert: { seen: s.birth_cert.seen, sent: s.birth_cert.uploads > 0 },
    });
  } catch (e) {
    console.error('[b693] mine:', e.message);
    res.status(500).json({ error: 'Could not load.' });
  }
});

// ── GET /:id/file  — stream the file (scoped) ─────────────────────────────────
router.get('/:id/file', async (req, res) => {
  try {
    const db = getPool();
    const { rows: [doc] } = await db.query(
      `SELECT * FROM ${SCHEMA()}.person_documents WHERE id=$1 AND deleted=false`, [req.params.id]);
    if (!doc) return res.status(404).json({ error: 'Not found' });
    if (!(await canRead(req, db, doc))) return res.status(403).json({ error: 'Forbidden' });
    if (!doc.stored_path || !fs.existsSync(doc.stored_path)) {
      // b569 — "File not on disk" is the wrong sentence for a file we destroyed
      // on purpose. A document whose retention sweep has run is not a broken
      // link, and whoever is looking needs to be told which of the two it is.
      if (doc.file_deleted_at) {
        return res.status(410).json({
          error: 'This file was deleted after it had been checked — the record of the check is kept.',
          file_deleted_at: doc.file_deleted_at,
          reason: doc.file_delete_reason || null,
        });
      }
      return res.status(404).json({ error: 'File not on disk' });
    }
    // ── b693 — an identity document: Roost only, logged, decrypted in memory ──
    if (IDD.CATEGORIES.includes(doc.category)) {
      // canRead() lets a parent see their own ROW; the FILE is never theirs to
      // open once it is sent, and it is never served off Roost.
      if (!(await canViewIdDocs(req))) return res.status(403).json({ error: 'This document can only be opened in Roost by a manager or the admissions team.' });
      let bytes;
      try { bytes = SEC.readStored(doc.stored_path); }
      catch (e) {
        console.error('[b693] could not open document', doc.id, '-', e.message);
        return res.status(500).json({ error: 'This document could not be opened. The document key may have changed.' });
      }
      // Logged BEFORE the bytes go out: a view that could not be logged does not happen.
      try {
        await db.query(
          `INSERT INTO ${SCHEMA()}.audit_log (actor_type, actor_id, action, entity_type, entity_id, edition, ip, user_agent, meta)
           VALUES ('staff',$1,'view','id_document',$2,$3,$4,$5,$6)`,
          [req.user.id || null, String(doc.id), process.env.WREN_EDITION || null,
           req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || null,
           req.headers['user-agent'] || null,
           JSON.stringify({ child_id: Number(doc.subject_id), category: doc.category,
             ...(req.viewAs ? { view_as: { by_staff_id: req.viewAs.by, session: req.viewAs.jti } } : {}) })]);
      } catch (e) {
        console.error('[b693] view NOT served, audit failed:', e.message);
        return res.status(500).json({ error: 'This view could not be logged, so the document was not opened.' });
      }
      await audit(db, doc.id, 'view', req, doc.category);
      res.setHeader('Content-Type', doc.mime || 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', 'inline; filename="document"');
      return res.end(bytes);
    }
    if (doc.mime) res.setHeader('Content-Type', doc.mime);
    const dl = String(req.query.download || '') === '1';
    res.setHeader('Content-Disposition',
      `${dl ? 'attachment' : 'inline'}; filename="${(doc.filename || 'document').replace(/["\\]/g, '')}"`);
    fs.createReadStream(doc.stored_path).pipe(res);
  } catch (e) {
    console.error('[person-documents] file:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── PATCH /:id  — edit visibility / title / category / notes ──────────────────
router.patch('/:id', async (req, res) => {
  try {
    const db = getPool();
    const { rows: [doc] } = await db.query(
      `SELECT * FROM ${SCHEMA()}.person_documents WHERE id=$1 AND deleted=false`, [req.params.id]);
    if (!doc) return res.status(404).json({ error: 'Not found' });

    const p = portal(req);
    if (p === 'learning' && doc.subject_type === 'staff') return res.status(403).json({ error: 'Forbidden' }); // 2026-10-05: HR only
    const manager = (p === 'admin' || p === 'learning' || p === 'hr') && isManager(req);
    let owner   = doc.uploaded_by_kind === (p === 'parents' ? 'parent' : 'staff')
                    && Number(doc.uploaded_by_id) === Number(req.user.id);
    // Every parent JWT shares uploaded_by_id=0, so the check above is vacuously true for
    // ANY parent on ANY parent-uploaded doc — scope it to the caller's own child(ren) too.
    if (owner && p === 'parents') {
      const ids = await parentChildIds(req, db);
      owner = ids.has(Number(doc.subject_id));
    }
    if (!manager && !owner) return res.status(403).json({ error: 'Forbidden' });
    if (p === 'admin' && !isManager(req)) return res.status(403).json({ error: 'Manager access required' });

    const sets = [], vals = []; let i = 1;
    if (req.body.title != null)    { sets.push(`title=$${i++}`);    vals.push(String(req.body.title).trim()); }
    if (req.body.notes != null)    { sets.push(`notes=$${i++}`);    vals.push(String(req.body.notes).trim() || null); }
    if (req.body.category != null && CATEGORIES.includes(req.body.category)) {
      // b693 — a document cannot be moved into or out of the two identity
      // categories: the category is what decides who may open it, whether it is
      // encrypted and when it is destroyed.
      if (req.body.category !== doc.category
          && (IDD.CATEGORIES.includes(doc.category) || IDD.CATEGORIES.includes(req.body.category))) {
        return res.status(400).json({ error: 'An identity document cannot be re-filed under another type.' });
      }
      sets.push(`category=$${i++}`); vals.push(req.body.category);
    }
    if (req.body.visibility != null && IDD.CATEGORIES.includes(doc.category)) {
      return res.status(400).json({ error: 'Who can see an identity document is fixed: Roost only.' });
    }
    if (req.body.visibility != null) {
      if (!manager) return res.status(403).json({ error: 'Only managers can change visibility' });
      let v = String(req.body.visibility);
      if (!VISIBILITIES.includes(v)) return res.status(400).json({ error: 'Invalid visibility' });
      if (doc.subject_type === 'staff' && v === 'parents')
        return res.status(400).json({ error: "'parents' visibility is not valid for staff documents" });
      sets.push(`visibility=$${i++}`); vals.push(v);
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    vals.push(doc.id);
    const { rows: [updated] } = await db.query(
      `UPDATE ${SCHEMA()}.person_documents SET ${sets.join(', ')} WHERE id=$${i} RETURNING *`, vals);
    // Audit the field names changed (not the "$N" placeholders).
    await audit(db, doc.id, 'edit', req, sets.map(s => s.split('=')[0]).join(','));
    res.json(pub(updated));
  } catch (e) {
    console.error('[person-documents] patch:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE /:id  — soft delete (keep file) ────────────────────────────────────
router.delete('/:id', async (req, res) => {
  try {
    const db = getPool();
    const { rows: [doc] } = await db.query(
      `SELECT * FROM ${SCHEMA()}.person_documents WHERE id=$1 AND deleted=false`, [req.params.id]);
    if (!doc) return res.status(404).json({ error: 'Not found' });

    const p = portal(req);
    if (p === 'learning' && doc.subject_type === 'staff') return res.status(403).json({ error: 'Forbidden' }); // 2026-10-05: HR only
    const manager = (p === 'admin' || p === 'learning' || p === 'hr') && isManager(req);
    let owner   = doc.uploaded_by_kind === (p === 'parents' ? 'parent' : 'staff')
                    && Number(doc.uploaded_by_id) === Number(req.user.id);
    // Every parent JWT shares uploaded_by_id=0 — scope to the caller's own child(ren) too.
    if (owner && p === 'parents') {
      const ids = await parentChildIds(req, db);
      owner = ids.has(Number(doc.subject_id));
    }
    if (!manager && !owner) return res.status(403).json({ error: 'Forbidden' });

    await db.query(
      `UPDATE ${SCHEMA()}.person_documents
         SET deleted=true, deleted_at=now(), deleted_by_id=$2 WHERE id=$1`,
      [doc.id, req.user.id || 0]);
    await audit(db, doc.id, 'delete', req, null);
    res.json({ ok: true });
  } catch (e) {
    console.error('[person-documents] delete:', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
