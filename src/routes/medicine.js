const express = require('express');
const router = express.Router();
const { getPool } = require('../db/pool');
const authenticate = require('../middleware/auth');
const { notify } = require('../services/notification-dispatcher');
const { hasCapability } = require('../lib/capabilities');
const { recordAudit } = require('../utils/audit');

router.use(authenticate);

const MEDICINE_TOKEN = process.env.MEDICINE_TOKEN;
router.use(async (req, res, next) => {
  try {
    if (!(await hasCapability(req.user, 'medicine_record'))) {
      return res.status(403).json({ error: 'Medicine capability required (medicine_record)' });
    }
  } catch (e) {
    return res.status(500).json({ error: 'Capability check failed' });
  }
  if (MEDICINE_TOKEN && req.headers['x-medicine-token'] !== MEDICINE_TOKEN) {
    return res.status(401).json({ error: 'Medicine token required' });
  }
  next();
});

// ── b605 (2026-11-17, task 1434): medicine-record amendments ────────────────
// A saved medicine_records row is never overwritten (EYFS/medication-record
// rule). A correction is one or more rows in medicine_record_amendments,
// sharing one batch_id so a single "Correct this record" submission (which
// may touch several fields) renders as one amendment entry. Gated by the
// SAME medicine_record capability as every other route in this file — see
// wren-docs/decisions/2026-06-06-medicine-per-staff-permissions.md.
const AMENDABLE_FIELDS = ['medicine_name', 'dose', 'time_given', 'temperature', 'notes'];

// Corrections beside the record: src/lib/medicine-corrections.js (task 1437). On the cards staff work from, the row's own fields read
// as they are now and `original` holds what was first written.
const corrections = require('../lib/medicine-corrections');
const { ownName } = require('../lib/setting-name');   // another setting's own name; Your Nursery' words are untouched
const attachAmendments = (db, rows) => corrections.attach(db, rows, { apply: true });

// GET /today
router.get('/today', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT m.*, c.first_name || ' ' || c.last_name as child_name, c.room_id,
             s.first_name || ' ' || s.last_name as staff_name
      FROM medicine_records m
      JOIN children c ON c.id = m.child_id
      LEFT JOIN staff s ON s.id = m.staff_id
      WHERE m.time_given >= CURRENT_DATE OR m.created_at >= CURRENT_DATE
      ORDER BY m.created_at DESC
    `);
    res.json(await attachAmendments(db, rows));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /child/:childId
router.get('/child/:childId', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT m.*, s.first_name || ' ' || s.last_name as staff_name
      FROM medicine_records m
      LEFT JOIN staff s ON s.id = m.staff_id
      WHERE m.child_id=$1
      ORDER BY m.created_at DESC LIMIT 50
    `, [req.params.childId]);
    res.json(await attachAmendments(db, rows));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /
router.post('/', async (req, res) => {
  const { child_id, medicine_name, dose, time_given, parent_consent, notes,
          temperature, consent_method, staff_signature,
          staff_signature_img, witness_signature, witness_signature_img } = req.body;
  if (!child_id || !medicine_name) {
    return res.status(400).json({ error: 'child_id and medicine_name required' });
  }
  // Signature captures (item 10): typed names are short strings; drawn signatures
  // arrive as base64 PNG data URLs — cap length so a malformed value can't bloat a row.
  const clampImg = v => (typeof v === 'string' && v.startsWith('data:image/') ? v.slice(0, 400000) : null);
  try {
    const db = getPool();
    const { rows } = await db.query(`
      INSERT INTO medicine_records (child_id, staff_id, medicine_name, dose, time_given, parent_consent, notes,
                                    temperature, consent_method, staff_signature,
                                    staff_signature_img, witness_signature, witness_signature_img)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      RETURNING *
    `, [child_id, req.user.id, medicine_name, dose,
        time_given || new Date(), parent_consent || false, notes,
        temperature != null && temperature !== '' ? temperature : null,
        consent_method || (parent_consent ? 'written' : null),
        staff_signature ? String(staff_signature).slice(0, 120) : null,
        clampImg(staff_signature_img),
        witness_signature ? String(witness_signature).slice(0, 120) : null,
        clampImg(witness_signature_img)]);
    // Notify all-managers (and key person via my_keychildren scope in prefs)
    const { rows: childRow } = await db.query(
      `SELECT first_name || ' ' || last_name as name FROM children WHERE id=$1`, [child_id]
    ).catch(() => ({ rows: [] }));
    notify('medicine_given', 'all-managers', null,
      `Medicine given: ${medicine_name}`,
      `Child: ${childRow[0]?.name || child_id}. Dose: ${dose || 'not recorded'}. Given at ${new Date(time_given || Date.now()).toLocaleTimeString('en-GB')}.`,
      { priority: 'normal', relatedTable: 'children', relatedId: parseInt(child_id) }
    );
    recordAudit({ req, action: 'create', entity_type: 'medicine_record', entity_id: rows[0].id,
      meta: { child_id, medicine_name, dose: dose || null, parent_consent: !!parent_consent } });
    res.status(201).json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /:id/sign-off — manager signs off medicine record
router.post('/:id/sign-off', async (req, res) => {
  if (!(await hasCapability(req.user, 'medicine_signoff'))) return res.status(403).json({ error: 'Medicine sign-off capability required' });
  try {
    const db = getPool();
    const { rows } = await db.query(
      `UPDATE medicine_records SET manager_sign_off_at=NOW(), manager_signed_by=$2 WHERE id=$1 RETURNING *`,
      [req.params.id, req.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    recordAudit({ req, action: 'sign-off', entity_type: 'medicine_record', entity_id: req.params.id });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /export — export medicine records for a month
router.get('/export', async (req, res) => {
  if (!(await hasCapability(req.user, 'medicine_signoff'))) return res.status(403).json({ error: 'Medicine sign-off capability required' });
  const month = req.query.month; // YYYY-MM
  try {
    const db = getPool();
    let q = `
      SELECT m.*, c.first_name||' '||c.last_name as child_name,
             s.first_name||' '||s.last_name as given_by_name,
             sm.first_name||' '||sm.last_name as manager_name
      FROM medicine_records m
      JOIN children c ON c.id=m.child_id
      LEFT JOIN staff s ON s.id=m.staff_id
      LEFT JOIN staff sm ON sm.id=m.manager_signed_by
    `;
    const params = [];
    if (month) {
      q += ` WHERE TO_CHAR(m.created_at, 'YYYY-MM')=$1`;
      params.push(month);
    } else {
      q += ` WHERE m.created_at >= DATE_TRUNC('month', NOW())`;
    }
    q += ' ORDER BY m.created_at ASC';
    const { rows } = await db.query(q, params);
    res.json(await corrections.attach(db, rows));   // 1437: as first written, with every correction beside it
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /bulk-export — combined printable HTML of filtered medicine records
router.get('/bulk-export', async (req, res) => {
  if (!(await hasCapability(req.user, 'medicine_signoff'))) return res.status(403).json({ error: 'Medicine sign-off capability required' });
  const { from, to, child_id } = req.query;
  try {
    const db = getPool();
    let q = `
      SELECT m.*, c.first_name||' '||c.last_name as child_name, c.date_of_birth,
             s.first_name||' '||s.last_name as given_by_name,
             sm.first_name||' '||sm.last_name as manager_name
      FROM medicine_records m
      JOIN children c ON c.id=m.child_id
      LEFT JOIN staff s ON s.id=m.staff_id
      LEFT JOIN staff sm ON sm.id=m.manager_signed_by
      WHERE 1=1
    `;
    const params = [];
    if (from) { params.push(from); q += ` AND m.created_at >= $${params.length}::date`; }
    if (to) { params.push(to); q += ` AND m.created_at < ($${params.length}::date + INTERVAL '1 day')`; }
    if (child_id) { params.push(child_id); q += ` AND m.child_id = $${params.length}`; }
    q += ' ORDER BY m.created_at ASC';
    const { rows } = await db.query(q, params);
    await corrections.attach(db, rows);   // 1437: the form prints what was first written, and every correction under it

    // b343 — where the paper form had an empty line for the parent's signature, print who signed it in the parents app.
    // Its own try/catch: before the b343 migration the table does not exist, and the export must not stop working for that.
    const appSig = {};
    try {
      const ids = rows.map(r => r.id);
      if (ids.length) {
        const sg = await db.query(
          `SELECT DISTINCT ON (source_id) source_id, typed_name, signed_at FROM parent_form_signatures
            WHERE form_kind = 'medicine' AND source_table = 'medicine_records' AND source_id = ANY($1)
            ORDER BY source_id, signed_at DESC`, [ids]);
        sg.rows.forEach(s => { appSig[s.source_id] = s; });
      }
    } catch (_) { /* migration not run: nothing to print */ }

    // Generate combined printable HTML
    const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const fmt = d => d ? new Date(d).toLocaleString('en-GB', {day:'numeric',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}) : '—';
    const at = d => d ? corrections.when(d) : '—';   // the nursery's clock, whatever the server's is
    // One line of the form: what was first written, then each correction to it, oldest first.
    const line = (m, field, label, first) => {
      const changes = [...(m.corrections || [])].reverse().flatMap(b => b.changes.filter(c => c.field_name === field).map(c => ({ ...b, to: corrections.words(field, c.new_value) })));
      if (!first && !changes.length) return '';
      return `<div class="field"><span class="field-label">${label}</span><span class="field-value">${esc(first || 'Nothing written')}${changes.map(c =>
        `<span class="corr">Corrected to ${esc(c.to)} on ${esc(at(c.created_at))} by ${esc(c.amended_by_name || 'staff')}, witnessed by ${esc(c.witness_name || 'not recorded')}${c.reason ? `. Reason: ${esc(c.reason)}` : ''}</span>`).join('')}</span></div>`;
    };
    const nCorrected = rows.filter(m => m.corrections.length).length;
    const title = `Medicine Records ${from||''} ${to||''} ${child_id?'(filtered)':''}`.trim();

    const html = `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>${esc(title)}</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;max-width:800px;margin:20px auto;padding:20px;background:#f8fafc}
h1{font-size:22px;margin-bottom:6px;color:#0f172a}
.setting{font-size:15px;font-weight:600;color:#0f172a}
.setting span{font-weight:400;font-size:13px;color:#64748b}
.meta{font-size:13px;color:#64748b;margin-bottom:20px}
.record{background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:16px;margin-bottom:12px;page-break-inside:avoid}
.record-header{font-weight:600;font-size:16px;margin-bottom:8px;color:#0f172a}
.field{display:grid;grid-template-columns:140px 1fr;gap:8px;padding:6px 0;border-bottom:1px solid #f1f5f9;font-size:14px}
.field:last-child{border:none}
.field-label{color:#64748b;font-weight:500}
.field-value{color:#0f172a}
.signed{color:#22c55e;font-weight:600}
.unsigned{color:#f59e0b;font-weight:600}
.corr{display:block;margin-top:4px;padding-left:10px;border-left:3px solid #92400e;color:#92400e;font-size:13px}
@media print{body{background:#fff;margin:0}}
</style>
</head><body>
<div class="setting">${esc(ownName('Your Nursery'))} <span>${esc(ownName('123 Example Lane, Your Town, AB1 2CD'))}</span></div>
<h1>${esc(title)}</h1>
<div class="meta">Generated ${new Date().toLocaleString('en-GB')} | ${rows.length} record(s)${nCorrected ? ` | ${nCorrected} with a correction, shown under what was first written` : ''}</div>
${rows.length === 0 ? '<p style="color:#64748b">No medicine records found for the selected filters.</p>' :
  rows.map((m, i) => `<div class="record">
  <div class="record-header">#${i+1} — ${esc(m.child_name)} — ${esc(m.medicine_name)}${m.corrections.length ? ' (corrected)' : ''}</div>
  <div class="field"><span class="field-label">Child</span><span class="field-value">${esc(m.child_name)} (born ${m.date_of_birth ? new Date(m.date_of_birth).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'})</span></div>
  ${line(m, 'medicine_name', 'Medicine', m.medicine_name)}
  ${line(m, 'dose', 'Dose', m.dose || '—')}
  ${line(m, 'time_given', 'Time given', at(m.time_given || m.created_at))}
  <div class="field"><span class="field-label">Given by</span><span class="field-value">${esc(m.given_by_name || '—')}</span></div>
  ${m.staff_signature ? `<div class="field"><span class="field-label">Staff signature</span><span class="field-value">${esc(m.staff_signature)}${m.staff_signature_img ? ' <img src="'+esc(m.staff_signature_img)+'" alt="signature" style="height:36px;vertical-align:middle;border:1px solid #e2e8f0;border-radius:4px;background:#fff">' : ''}</span></div>` : ''}
  ${(m.witness_signature || m.witness_signature_img) ? `<div class="field"><span class="field-label">Witness signature</span><span class="field-value">${esc(m.witness_signature || '—')}${m.witness_signature_img ? ' <img src="'+esc(m.witness_signature_img)+'" alt="witness signature" style="height:36px;vertical-align:middle;border:1px solid #e2e8f0;border-radius:4px;background:#fff">' : ''}</span></div>` : ''}
  <div class="field"><span class="field-label">Parent consent</span><span class="field-value">${m.parent_consent ? 'Yes' : 'No'}${m.consent_method ? ' ('+esc(m.consent_method)+')' : ''}</span></div>
  <div class="field"><span class="field-label">Parent signature</span><span class="field-value ${appSig[m.id] ? 'signed' : 'unsigned'}">${appSig[m.id] ? 'Signed in the parents app by '+esc(appSig[m.id].typed_name)+' at '+fmt(appSig[m.id].signed_at) : 'Not signed in the app'}</span></div>
  ${line(m, 'temperature', 'Temperature', m.temperature ? `${m.temperature}°C` : '')}
  ${line(m, 'notes', 'Notes', m.notes)}
  <div class="field"><span class="field-label">Manager sign-off</span><span class="field-value ${m.manager_sign_off_at ? 'signed' : 'unsigned'}">${m.manager_sign_off_at ? '✓ Signed by '+esc(m.manager_name)+' at '+fmt(m.manager_sign_off_at) : 'Awaiting sign-off'}</span></div>
</div>`).join('')}
</body></html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `inline; filename="medicine-records-${from||'all'}-${to||'all'}.html"`);
    res.send(html);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /parent-consents — staff view pending parent medicine consents
router.get('/parent-consents', async (req, res) => {
  try {
    const db = getPool();
    const status = req.query.status || 'submitted';
    const { rows } = await db.query(`
      SELECT p.*, c.first_name || ' ' || c.last_name as child_name,
             s.first_name || ' ' || s.last_name as acknowledged_by_name
      FROM parent_medicine_consents p
      JOIN children c ON c.id = p.child_id
      LEFT JOIN staff s ON s.id = p.acknowledged_by
      WHERE p.status = $1
      ORDER BY p.created_at DESC
    `, [status]);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /parent-consents/child/:childId — staff view parent consents for a specific child
router.get('/parent-consents/child/:childId', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT p.*, s.first_name || ' ' || s.last_name as acknowledged_by_name
      FROM parent_medicine_consents p
      LEFT JOIN staff s ON s.id = p.acknowledged_by
      WHERE p.child_id = $1
      ORDER BY p.created_at DESC
    `, [req.params.childId]);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /parent-consents/:id/acknowledge — staff acknowledges a parent consent
router.post('/parent-consents/:id/acknowledge', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(`
      UPDATE parent_medicine_consents
      SET status='acknowledged', acknowledged_by=$1, acknowledged_at=NOW()
      WHERE id=$2
      RETURNING *
    `, [req.user.id, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Consent not found' });
    res.json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /parent-consents/:id/decline — b613: staff declines a parent's medicine request
// (parent sees "Declined" in the app). Same capability gate as acknowledge; sends nothing.
router.post('/parent-consents/:id/decline', async (req, res) => {
  try {
    const { rows } = await getPool().query(`
      UPDATE parent_medicine_consents
      SET status='declined', acknowledged_by=$1, acknowledged_at=NOW()
      WHERE id=$2 AND status='submitted'
      RETURNING *`, [req.user.id, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Pending consent not found' });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const _c1203Name = v => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 80);

// POST /parent-consents/:id/accept { label_checked: true, accepted_by_name }
router.post('/parent-consents/:id/accept', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const name = _c1203Name(req.body && req.body.accepted_by_name);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad form id' });
  if (!(req.body && req.body.label_checked === true)) return res.status(400).json({ error: 'Tick to confirm the prescription label has been checked' });
  if (name.length < 2) return res.status(400).json({ error: 'Type the full name of who accepted and checked it' });
  try {
    const { rows } = await getPool().query(`
      UPDATE parent_medicine_consents
         SET status='acknowledged', acknowledged_by=$1, acknowledged_at=NOW(), label_checked=true, accepted_by_name=$2
       WHERE id=$3 AND status='submitted'
       RETURNING *`, [req.user.id, name, id]);
    if (!rows.length) return res.status(404).json({ error: 'This form is not waiting to be accepted' });
    recordAudit({ req, action: 'update', entity_type: 'parent_medicine_consent', entity_id: id,
      meta: { action_detail: 'accepted', label_checked: true } });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /parent-consents/:id/doses — the doses recorded against one form, oldest first.
router.get('/parent-consents/:id/doses', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad form id' });
  try {
    const { rows } = await getPool().query(`
      SELECT m.id, m.time_given, m.dose_ml, m.dose, m.staff_signature AS given_by_name,
             m.witness_signature AS witnessed_by_name, m.notes, m.created_at
        FROM medicine_records m
       WHERE m.parent_consent_id = $1
       ORDER BY m.time_given, m.id`, [id]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /parent-consents/:id/doses { time_given, dose_ml, given_by_name, witness_name, notes? }
router.post('/parent-consents/:id/doses', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const b = req.body || {};
  const ml = Number(b.dose_ml);
  const givenBy = _c1203Name(b.given_by_name);
  const witness = _c1203Name(b.witness_name);
  const when = b.time_given ? new Date(b.time_given) : new Date();
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad form id' });
  if (!(ml > 0 && ml <= 100)) return res.status(400).json({ error: 'Enter the amount given in ml (more than 0, up to 100)' });
  if (givenBy.length < 2) return res.status(400).json({ error: 'Type the full name of who gave the dose' });
  if (witness.length < 2) return res.status(400).json({ error: 'Type the full name of who witnessed the dose' });
  if (givenBy.toLowerCase() === witness.toLowerCase()) return res.status(400).json({ error: 'The witness must be a different person' });
  if (isNaN(when.getTime())) return res.status(400).json({ error: 'Bad time given' });
  if (when.getTime() > Date.now() + 5 * 60 * 1000) return res.status(400).json({ error: 'The time given cannot be in the future' });
  try {
    const db = getPool();
    const { rows: f } = await db.query(`
      SELECT p.*, (($2::timestamptz AT TIME ZONE 'Europe/London')::date BETWEEN p.valid_from AND p.valid_to) AS in_dates,
             to_char(p.valid_from, 'FMDD Mon YYYY') AS from_txt, to_char(p.valid_to, 'FMDD Mon YYYY') AS to_txt
        FROM parent_medicine_consents p WHERE p.id = $1`, [id, when.toISOString()]);
    if (!f.length) return res.status(404).json({ error: 'Form not found' });
    const form = f[0];
    if (form.status !== 'acknowledged') return res.status(409).json({ error: 'Accept the form before adding a dose' });
    if (form.completed_at) return res.status(409).json({ error: 'This medicine form has been completed - no more doses can be added' });
    if (!form.in_dates) return res.status(409).json({ error: 'The parent gave consent for ' +
      (form.from_txt === form.to_txt ? form.from_txt : form.from_txt + ' to ' + form.to_txt) + ' only' });
    const notes = b.notes ? String(b.notes).slice(0, 1000) : null;
    const { rows } = await db.query(`
      INSERT INTO medicine_records (child_id, staff_id, given_by_id, medicine_name, dose, time_given, parent_consent,
                                    parent_consent_obtained, consent_method, reason, notes,
                                    staff_signature, witness_signature, parent_consent_id, dose_ml)
      VALUES ($1,$2,$2,$3,$4,$5,true,true,'written',$6,$7,$8,$9,$10,$11)
      RETURNING *`,
      [form.child_id, req.user.id, form.medicine_name, `${ml} ml`, when, form.reason || null, notes,
       givenBy, witness, id, ml]);
    const { rows: childRow } = await db.query(
      `SELECT first_name || ' ' || last_name as name FROM children WHERE id=$1`, [form.child_id]).catch(() => ({ rows: [] }));
    notify('medicine_given', 'all-managers', null,
      `Medicine given: ${form.medicine_name}`,
      `Child: ${childRow[0]?.name || form.child_id}. Dose: ${ml} ml. Given at ${when.toLocaleTimeString('en-GB', { timeZone: 'Europe/London' })}.`,
      { priority: 'normal', relatedTable: 'children', relatedId: parseInt(form.child_id, 10) });
    recordAudit({ req, action: 'create', entity_type: 'medicine_record', entity_id: rows[0].id,
      meta: { child_id: form.child_id, parent_consent_id: id, dose_ml: ml } });
    res.status(201).json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /parent-consents/:id/complete { completed_by_name } — end of the course; no more doses after this.
router.post('/parent-consents/:id/complete', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const name = _c1203Name(req.body && req.body.completed_by_name);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad form id' });
  if (name.length < 2) return res.status(400).json({ error: 'Type the full name of who is completing the form' });
  try {
    const { rows } = await getPool().query(`
      UPDATE parent_medicine_consents SET completed_at=NOW(), completed_by=$1, completed_by_name=$2
       WHERE id=$3 AND status='acknowledged' AND completed_at IS NULL
       RETURNING *`, [req.user.id, name, id]);
    if (!rows.length) return res.status(404).json({ error: 'Only an accepted, open form can be completed' });
    recordAudit({ req, action: 'update', entity_type: 'parent_medicine_consent', entity_id: id,
      meta: { action_detail: 'completed' } });
    res.json(rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── b605 (2026-11-17, task 1434) amendment routes ────────────────────────────
// Registered last: GET /:id is a single-segment param route and must come
// after every literal single-segment route above (/today, /export,
// /bulk-export, /parent-consents) or it would shadow them.

// GET /:id/amendments — correction history for one record, newest first.
router.get('/:id/amendments', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT a.*, s.first_name || ' ' || s.last_name AS amended_by_name
      FROM medicine_record_amendments a
      LEFT JOIN staff s ON s.id = a.amended_by
      WHERE a.medicine_record_id = $1
      ORDER BY a.created_at DESC, a.id DESC
    `, [req.params.id]);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /:id/amend — correct one or more fields on a saved record. Body:
//   { fields: [{ field_name, new_value }], reason, witness_name, witness_signature_img? }
// The original row is never written to. Requires a reason and a witness —
// the SECOND member of staff who confirms the correction — using the same
// name+signature mechanism the medicine form itself already captures for
// staff/witness signatures (no separate PIN check exists for this today).
router.post('/:id/amend', async (req, res) => {
  const { fields, reason, witness_staff_id, witness_signature_img } = req.body || {};
  // b605 review (17 Nov): the record id must be a number (a non-numeric id 500'd).
  if (!/^\d+$/.test(String(req.params.id))) return res.status(400).json({ error: 'bad id' });
  if (!Array.isArray(fields) || !fields.length) {
    return res.status(400).json({ error: 'fields (at least one correction) required' });
  }
  const reasonTrim = String(reason || '').trim();
  if (!reasonTrim) return res.status(400).json({ error: 'A reason for the correction is required' });
  // b605 review (17 Nov): the witness is a real, different member of staff picked from the staff list, who
  // signs — never free text (a typed name let the amender witness themselves).
  const witnessId = Number(witness_staff_id);
  if (!Number.isInteger(witnessId) || witnessId <= 0) return res.status(400).json({ error: 'Pick the witness (a second member of staff)' });
  if (witnessId === Number(req.user.id)) return res.status(400).json({ error: 'The witness must be a different member of staff' });
  if (!(typeof witness_signature_img === 'string' && witness_signature_img.startsWith('data:image/'))) {
    return res.status(400).json({ error: 'The witness must sign' });
  }
  const { rows: [wit] } = await getPool().query(
    `SELECT first_name || ' ' || last_name AS name FROM staff WHERE id=$1 AND is_active=true AND COALESCE(is_demo,false)=false`, [witnessId]).catch(() => ({ rows: [] }));
  if (!wit) return res.status(400).json({ error: 'The witness must be an active member of staff' });
  const witnessTrim = wit.name;
  for (const f of fields) {
    if (!f || !AMENDABLE_FIELDS.includes(f.field_name)) {
      return res.status(400).json({ error: `field_name must be one of: ${AMENDABLE_FIELDS.join(', ')}` });
    }
    // b605 review: check the values like the medicine form would.
    const v = f.new_value == null ? '' : String(f.new_value).trim();
    if (f.field_name === 'temperature' && v !== '' && !(/^\d{2}(\.\d)?$/.test(v) && Number(v) >= 30 && Number(v) <= 45)) {
      return res.status(400).json({ error: 'Temperature must be a number of °C, like 37.9' });
    }
    if (f.field_name === 'time_given' && v !== '' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) {
      return res.status(400).json({ error: 'Time given must be HH:MM, like 14:30' });
    }
    if ((f.field_name === 'medicine_name' || f.field_name === 'dose') && !v) {
      return res.status(400).json({ error: `${f.field_name === 'dose' ? 'Dose' : 'Medicine'} cannot be blank` });
    }
    if (v.length > 500) return res.status(400).json({ error: 'That value is too long' });
  }
  const clampImg = v => (typeof v === 'string' && v.startsWith('data:image/') ? v.slice(0, 400000) : null);
  try {
    const db = getPool();
    const { rows: existing } = await db.query('SELECT * FROM medicine_records WHERE id=$1', [req.params.id]);
    if (!existing.length) return res.status(404).json({ error: 'Not found' });
    const record = existing[0];
    const client = await db.connect();
    const batchId = require('crypto').randomUUID();
    try {
      await client.query('BEGIN');
      for (const f of fields) {
        // b605 review: "corrected from X" must be the value before THIS correction, not always the original.
        const { rows: [prev] } = await client.query(
          `SELECT new_value FROM medicine_record_amendments WHERE medicine_record_id=$1 AND field_name=$2
            ORDER BY created_at DESC, id DESC LIMIT 1`, [record.id, f.field_name]);
        const was = record[f.field_name];
        const before = prev ? prev.new_value : (was == null ? null : was instanceof Date ? was.toISOString() : String(was));
        await client.query(`
          INSERT INTO medicine_record_amendments
            (medicine_record_id, batch_id, field_name, old_value, new_value, reason, amended_by, witness_name, witness_signature_img, witness_staff_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        `, [record.id, batchId, f.field_name,
            before,
            f.new_value != null ? String(f.new_value) : null,
            reasonTrim, req.user.id, witnessTrim.slice(0, 120), clampImg(witness_signature_img), witnessId]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    recordAudit({ req, action: 'amend', entity_type: 'medicine_record', entity_id: record.id,
      meta: { batch_id: batchId, fields: fields.map(f => f.field_name), reason: reasonTrim, witness_name: witnessTrim } });
    const [corrected] = await attachAmendments(db, [record]);
    res.status(201).json(corrected);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /:id — one record, corrected values applied (used by the EY "correct
// this record" page to show the current state before editing).
router.get('/:id', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
  try {
    const db = getPool();
    const { rows } = await db.query(`
      SELECT m.*, c.first_name || ' ' || c.last_name as child_name,
             s.first_name || ' ' || s.last_name as staff_name
      FROM medicine_records m
      JOIN children c ON c.id = m.child_id
      LEFT JOIN staff s ON s.id = m.staff_id
      WHERE m.id=$1
    `, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    const [row] = await attachAmendments(db, rows);
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
