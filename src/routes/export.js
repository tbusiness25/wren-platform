'use strict';
const express  = require('express');
const router   = express.Router();
const PDFDoc   = require('pdfkit');
const crypto   = require('crypto');
const { getPool }   = require('../db/pool');
const authenticate  = require('../middleware/auth');
const { renderEntityToPDF } = require('../../shared/pdf-renderer');
const { shouldAnonymise } = require('../lib/pii-anon-mode');
const { anonymisedCopy } = require('../lib/anonymise-pdf');
const { hasRole } = require('../middleware/auth');
const { hasCapability } = require('../lib/capabilities');
const accidentScope = require('../lib/accident-scope');
const { canReadRecord } = require('./modules');
const { forSubject } = require('../lib/supervision-subject');

router.use(authenticate);

const VALID_ENTITIES = new Set([
  'module_record', 'observation', 'supervision', 'incident', 'daily_diary_day'
]);

// ─── Data fetchers ────────────────────────────────────────────────────────────

async function fetchModuleRecord(id, db) {
  const { rows: [rec] } = await db.query(`
    SELECT mr.*, m.name AS module_name, m.fields, m.icon, m.slug
    FROM module_records mr
    JOIN modules m ON m.id = mr.module_id
    WHERE mr.id = $1 AND mr.is_deleted = false
  `, [id]);
  if (!rec) return null;

  const { rows: uploads } = await db.query(
    'SELECT id, field_key, filename, storage_path, mime_type FROM module_uploads WHERE record_id = $1',
    [id]
  );
  rec._uploads = uploads;

  if (rec.entity_type === 'child' && rec.entity_id) {
    const { rows: [c] } = await db.query(
      'SELECT first_name, last_name FROM children WHERE id = $1', [rec.entity_id]
    );
    if (c) rec._entity_name = `${c.first_name} ${c.last_name}`;
  } else if (rec.entity_type === 'staff' && rec.entity_id) {
    const { rows: [s] } = await db.query(
      'SELECT first_name, last_name FROM staff WHERE id = $1', [rec.entity_id]
    );
    if (s) rec._entity_name = `${s.first_name} ${s.last_name}`;
  }

  if (rec.submitted_by) {
    const { rows: [sub] } = await db.query(
      'SELECT first_name, last_name FROM staff WHERE id = $1', [rec.submitted_by]
    );
    if (sub) rec._submitted_by_name = `${sub.first_name} ${sub.last_name}`;
  }
  return rec;
}

async function fetchObservation(id, db) {
  const { rows: [obs] } = await db.query(`
    SELECT o.*,
      c.first_name || ' ' || c.last_name AS child_name,
      r.name AS room_name,
      s.first_name || ' ' || s.last_name AS staff_name
    FROM observations o
    JOIN children c ON c.id = o.child_id
    LEFT JOIN rooms r ON r.id = c.room_id
    LEFT JOIN staff s ON s.id = o.staff_id
    WHERE o.id = $1 AND o.deleted_at IS NULL
  `, [id]); // a removed observation can't be opened on screen, so there is no PDF of it either
  return obs || null;
}

async function fetchSupervision(id, db) {
  const { rows: [sv] } = await db.query(`
    SELECT sv.*,
      st.first_name || ' ' || st.last_name AS staff_name,
      st.role AS staff_role,
      s2.first_name || ' ' || s2.last_name AS supervisor_name
    FROM supervisions sv
    JOIN staff st ON st.id = sv.staff_id
    LEFT JOIN staff s2 ON s2.id = sv.supervisor_id
    WHERE sv.id = $1
  `, [id]);
  if (!sv) return null;
  const { rows: targets } = await db.query(
    'SELECT * FROM supervision_targets WHERE supervision_id = $1 ORDER BY id', [id]
  );
  sv._targets = targets;
  return sv;
}

async function fetchIncident(id, db) {
  const { rows: [inc] } = await db.query(`
    SELECT i.*,
      c.first_name || ' ' || c.last_name AS child_name,
      r.name AS room_name,
      s.first_name || ' ' || s.last_name AS reporter_name
    FROM incidents i
    JOIN children c ON c.id = i.child_id
    LEFT JOIN rooms r ON r.id = c.room_id
    LEFT JOIN staff s ON s.id = i.reported_by
    WHERE i.id = $1
  `, [id]);
  // b343 — the parent's signature, if they signed in the app. Its own try/catch: before the b343 migration the table does not exist.
  if (inc) {
    try {
      const { rows: [sg] } = await db.query(
        `SELECT typed_name, signed_at FROM parent_form_signatures
          WHERE form_kind = 'accident' AND source_table = 'incidents' AND source_id = $1 ORDER BY signed_at DESC LIMIT 1`, [id]);
      if (sg) inc.parent_app_signature = sg;
    } catch (_) { /* migration not run */ }
  }
  return inc || null;
}

async function fetchDailyDiaryDay(id, db) {
  const { rows: [dd] } = await db.query(`
    SELECT d.*,
      c.first_name || ' ' || c.last_name AS child_name
    FROM daily_diary d
    JOIN children c ON c.id = d.child_id
    WHERE d.id = $1
  `, [id]);
  return dd || null;
}

async function fetchEntity(entityType, id, db) {
  switch (entityType) {
    case 'module_record':   return fetchModuleRecord(id, db);
    case 'observation':     return fetchObservation(id, db);
    case 'supervision':     return fetchSupervision(id, db);
    case 'incident':        return fetchIncident(id, db);
    case 'daily_diary_day': return fetchDailyDiaryDay(id, db);
    default:                return null;
  }
}

// ─── Who may have the PDF (25 Dec 2026) ───────────────────────────────────────
// A PDF is the record itself, so it follows the rule of the screen that shows it, and one of these two functions says no
// before anything is written. Until now every member of staff who was signed in could have any of these by its number, a
// colleague's supervision included. A kind of record without a rule here is refused.

// Families: only a record from their own Records page (/welcome/records, my-records in the server file): a module that is
// switched on and shown to families, about one of their own children.
function parentCanAccess(mod, data, user) {
  const list = v => Array.isArray(v) ? v : [];
  const mine = (Array.isArray(user.child_ids) ? user.child_ids : [user.child_id]).map(Number).filter(n => n > 0);
  const perms = mod && mod.permissions && mod.permissions.parents;
  if (!mod || !mod.is_active || !['child', 'multi'].includes(mod.attaches_to)) return false;
  if (!list(mod.portals).includes('parents') || !list(perms && perms.parent).includes('view_own_child')) return false;
  if (data.entity_type === 'child' && mine.includes(Number(data.entity_id))) return true;
  const rel = typeof data.related_ids === 'string'
    ? (() => { try { return JSON.parse(data.related_ids); } catch { return {}; } })()
    : (data.related_ids || {});
  return list(rel && rel.child).some(i => mine.includes(Number(i)));
}

const MODULE_PORTAL = { learning: 'ey', admin: 'admin', hr: 'hr', parents: 'parents' }; // the names modules.permissions uses

/** null = yes. Otherwise the sentence that says why not. */
async function whyNot(req, entity, data, db) {
  const user = req.user;
  const parent = user.role === 'parent';
  if (parent && entity !== 'module_record') return 'This can’t be downloaded here. Please ask the nursery for a copy.';
  switch (entity) {
    case 'supervision': // GET /api/supervisions/:id
      return hasRole(user, ['manager', 'deputy_manager', 'admin']) || Number(data.staff_id) === Number(user.id)
        ? null : 'A supervision record is only for managers and the person it is about.';
    case 'incident':    // GET /api/incidents/:id
      if (!(await hasCapability(user, 'accidents.create'))) return 'Your role does not open accident forms. Please ask a manager.';
      return await accidentScope.mayReadAccident(user, data) ? null : accidentScope.REFUSED;
    case 'module_record': { // GET /api/modules/:id/records/:recordId, and a family's Records page
      const { rows: [mod] } = await db.query('SELECT id, is_active, attaches_to, portals, permissions FROM modules WHERE id = $1', [data.module_id]);
      const yes = parent ? parentCanAccess(mod, data, user)
        : !!mod && canReadRecord(mod, data, user, MODULE_PORTAL[req._portal] || process.env.WREN_EDITION || '');
      return yes ? null : 'Your sign-in does not open this record. Please ask a manager.';
    }
    case 'observation':     // GET /api/observations/:id and /api/diary/child/:id: any member of staff, at the nursery (atTheNursery)
    case 'daily_diary_day':
      return null;
    default:
      return 'This kind of record can’t be downloaded.';
  }
}

// The place rule (on the nursery's network, not on the room tablets, and so on) is the server file's, not ours: it is asked
// about the address the screen itself reads from. Editions without that rule have no req.asScreen and nothing to ask.
const SCREEN_ADDRESS = {
  module_record:   '/modules/0/records/0',
  observation:     '/observations/0',
  supervision:     '/supervisions/0',
  incident:        '/incidents/0',
  daily_diary_day: '/diary/child/0',
};
function placeRule(entityOf) {
  return (req, res, next) => {
    const entity = entityOf(req);
    if (!VALID_ENTITIES.has(entity)) return res.status(403).json({ error: 'This kind of record can’t be downloaded.' });
    if (typeof req.asScreen !== 'function') return next();
    return req.asScreen(SCREEN_ADDRESS[entity], next);
  };
}

// ─── PDF builder helper ───────────────────────────────────────────────────────
// Awaits callback (which may be async) before calling doc.end()

async function buildPDF(callback) {
  return new Promise(async (resolve, reject) => {
    const doc    = new PDFDoc({ size: 'A4', margins: { top: 50, bottom: 50, left: 50, right: 50 }, autoFirstPage: false });
    const chunks = [];
    doc.on('data',  c => chunks.push(c));
    doc.on('end',   () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      await callback(doc);
    } catch (e) {
      reject(e);
      return;
    }
    doc.end();
  });
}

// 26 Dec 2026 — for the few words on an anonymised copy that somebody at the setting chose (a form's title, its questions): is there
// a name in them, by the same check as Hide names? If the list cannot be read, the answer is yes and those words stay off the page.
async function anonOptions(db) {
  const salt = crypto.randomBytes(16);
  try {
    const list = require('../lib/pseudonymise').createSession({ people: await require('../lib/hide-names').peopleFor(db) });
    return { salt, namesSomebody: s => list.swap(s).parts.some(p => p.kind) };
  } catch (_) { return { salt, namesSomebody: () => true }; }
}

// ─── GET /pdf/:entity/:id ─────────────────────────────────────────────────────

router.get('/pdf/:entity/:id', placeRule(req => req.params.entity), async (req, res) => {
  const { entity } = req.params;
  const id = parseInt(req.params.id);

  if (!id) return res.status(400).json({ error: 'Invalid id' });

  try {
    const db   = getPool();
    let data = await fetchEntity(entity, id, db);
    if (!data) return res.status(404).json({ error: 'Record not found' });

    const no = await whyNot(req, entity, data, db);
    if (no) return res.status(403).json({ error: no });
    if (entity === 'supervision') data = forSubject(data, req.user);   // your own record, without the manager's private notes

    // b402: anon mode, staff only — a parent's own PDF already names a child
    // they know, so anonymising it would be pointless (and the opt-in flag
    // isn't exposed to the parent portal anyway). For staff this is for
    // pulling a redacted copy to share outside the building — ?anon=1 only,
    // never on by default for an operational record. See src/lib/anonymise-pdf.js.
    const anon = req.user.role !== 'parent' && await shouldAnonymise(req);
    const pdfData = anon ? anonymisedCopy(entity, data, await anonOptions(db)) : data;

    const dateStr  = new Date().toISOString().slice(0, 10);
    const filename = `${entity.replace(/_/g, '-')}-${id}${anon ? '-anon' : ''}-${dateStr}.pdf`;

    const buf = await buildPDF(doc => {
      doc.addPage();
      renderEntityToPDF(doc, entity, pdfData);
    });

    res.set({
      'Content-Type':        'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length':      buf.length,
    });
    res.send(buf);
  } catch (e) {
    console.error('export pdf:', e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

// ─── POST /pdf/bulk ───────────────────────────────────────────────────────────

router.post('/pdf/bulk', placeRule(req => (req.body || {}).entity), async (req, res) => {
  const { entity, ids } = req.body;

  if (!Array.isArray(ids) || !ids.length) {
    return res.status(400).json({ error: 'ids array required' });
  }
  if (ids.length > 30) {
    return res.status(400).json({ error: 'Maximum 30 records per bulk export' });
  }

  try {
    const db = getPool();
    let count = 0;

    // Every record is asked about before the first page is written. One no stops the whole file: leaving that one out quietly
    // would hand over a file that looks complete.
    const found = [];
    for (const rawId of ids) {
      const id = parseInt(rawId);
      if (!id) continue;
      const data = await fetchEntity(entity, id, db);
      if (!data) continue;
      const no = await whyNot(req, entity, data, db);
      if (no) return res.status(403).json({ error: `${no} Nothing was downloaded: take that record off your list and try again.`, refused_id: id });
      found.push(entity === 'supervision' ? forSubject(data, req.user) : data);
    }

    // 26 Dec 2026 — the same choice as one record at a time ({ anon: true } in the body, or ?anon=1). One set of labels for the whole file.
    const anon = req.user.role !== 'parent' && await shouldAnonymise(req);
    const how = anon ? await anonOptions(db) : null;

    const buf = await buildPDF(async doc => {
      for (const data of found) {
        doc.addPage();
        renderEntityToPDF(doc, entity, anon ? anonymisedCopy(entity, data, how) : data);
        count++;
      }
      if (count === 0) {
        doc.addPage();
        doc.fontSize(11).fillColor('#64748b')
           .text('No records found or accessible.', { align: 'center' });
      }
    });

    const dateStr  = new Date().toISOString().slice(0, 10);
    const filename = `bulk-${entity.replace(/_/g, '-')}${anon ? '-anon' : ''}-${dateStr}.pdf`;

    res.set({
      'Content-Type':        'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length':      buf.length,
    });
    res.send(buf);
  } catch (e) {
    console.error('export pdf bulk:', e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

module.exports = router;
