'use strict';
/* ===========================================================================
 * sign-off.js — b661 (2026-11-27)
 *
 * "It just pops up on the screen and they sign off."
 *
 * The queue is ladn.document_signatures (b309), one row per (document, person).
 * This module adds no store of its own. It knows:
 *   - which kinds of document can be put in front of somebody, and how to turn
 *     each into words pinned at the moment of asking (snapshot);
 *   - who "room", "role" and "everyone" mean today (audience);
 *   - what a given person has waiting, what is overdue and whether "Later" is
 *     still on offer (pending);
 *   - emergency mode, the manager's switch that lets an overdue person through.
 *
 * WHAT A PERSON SIGNS IS PINNED. body_text is copied onto the row when the
 * request is made, with its sha256. Editing the policy afterwards changes what
 * the next request shows, never what somebody already signed.
 *
 * NOTHING HERE SENDS ANYTHING. A nudge is one row in ladn.notifications (the
 * bell). No email, no push, no Telegram: the notification dispatcher is not
 * called from this module at all.
 * ===========================================================================*/

const crypto = require('crypto');

const SCHEMA = () => process.env.PG_SCHEMA || 'ladn';
const MANAGER_ROLES = ['manager', 'deputy_manager', 'admin'];
const EMERGENCY_KEY = 'sign_off_emergency';
const TZ = 'Europe/London';

/** kind -> how it reads in the UI and on the record. */
const KINDS = {
  policy:           { label: 'Policy' },
  handbook:         { label: 'Staff handbook' },
  risk_assessment:  { label: 'Risk assessment' },
  training:         { label: 'Training record', onePerson: true },
  contract_change:  { label: 'Contract change', onePerson: true, typed: true },
  notice:           { label: 'Notice', typed: true },
  person_document:  { label: 'Document on file', file: true },
  // b730: a supervision record. Asked for by src/routes/supervision-cycle.js only (internal), never from the Sign-offs page.
  supervision:      { label: 'Supervision record', onePerson: true, internal: true },
};
const REQUIREMENTS = ['sign', 'read'];

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sha = s => crypto.createHash('sha256').update(String(s || ''), 'utf8').digest('hex');
const ymd = d => {
  if (!d) return null;
  if (typeof d === 'string') return /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10) : null;
  // pg hands a DATE back as a local-midnight Date: use local getters (pg DATE -> ymd trap).
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
};
const fmtDate = v => {
  const s = ymd(v); if (!s) return '';
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
};

// ── words on a screen ────────────────────────────────────────────────────────

const inline = s => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

/** Plain text or light markdown -> safe HTML. Everything typed is escaped first. */
function textToHtml(text) {
  const blocks = String(text || '').replace(/\r\n/g, '\n').split(/\n\s*\n/);
  return blocks.map(block => {
    const lines = block.split('\n').map(l => l.replace(/\s+$/, '')).filter(l => l.trim());
    if (!lines.length) return '';
    const out = [];
    let para = [], list = [];
    const flushP = () => { if (para.length) { out.push('<p>' + para.map(inline).join('<br>') + '</p>'); para = []; } };
    const flushL = () => { if (list.length) { out.push('<ul>' + list.map(l => '<li>' + inline(l) + '</li>').join('') + '</ul>'); list = []; } };
    for (const l of lines) {
      const h = l.match(/^\s*(#{1,6})\s+(.*)$/);
      const b = l.match(/^\s*(?:[-*•])\s+(.*)$/);
      if (h) { flushP(); flushL(); out.push('<h3>' + inline(h[2].replace(/\s*#+\s*$/, '')) + '</h3>'); }
      else if (b) { flushP(); list.push(b[1]); }
      else { flushL(); para.push(l); }
    }
    flushP(); flushL();
    return out.join('');
  }).join('\n');
}

/** The handbook is stored as HTML a manager published. Strip anything that could run. */
function cleanHtml(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|iframe|object|embed|form|link|meta|base)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(script|style|iframe|object|embed|form|input|button|link|meta|base)\b[^>]*>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s+(href|src|xlink:href|action|formaction)\s*=\s*("\s*(?:javascript|data|vbscript):[^"]*"|'\s*(?:javascript|data|vbscript):[^']*'|(?:javascript|data|vbscript):[^\s>]+)/gi, '')
    .replace(/\s+style\s*=\s*("[^"]*"|'[^']*')/gi, '');
}

/** HTML -> readable plain text, for the PDF record. */
function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '\n- ')
    .replace(/<\s*\/\s*(p|div|h[1-6]|li|tr|ul|ol|table|section)\s*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&pound;/g, '£')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const bodyHtml = row => (row.body_format === 'html' ? cleanHtml(row.body_text) : textToHtml(row.body_text));
const bodyPlain = row => (row.body_format === 'html' ? htmlToText(row.body_text) : String(row.body_text || ''));

// ── the document, as it stands right now ─────────────────────────────────────

/**
 * Returns { kind, subject_id, title, version_ref, body_text, body_format, staff_id?, file? }
 * or null when the document does not exist. `typed` = { title, body } from the manager,
 * used by the kinds that have no stored text of their own.
 */
async function snapshot(db, kind, subjectId, typed = {}) {
  const s = SCHEMA();
  const id = Number.isInteger(subjectId) ? subjectId : parseInt(subjectId, 10);
  if (!KINDS[kind]) return null;
  if (KINDS[kind].internal) return null;   // b730: built by its own module, with its own pinned words

  if (kind === 'policy') {
    const { rows } = await db.query(
      `SELECT id, title, content, version, version_label, required_roles FROM ${s}.policies WHERE id=$1`, [id]);
    if (!rows.length) return null;
    const p = rows[0];
    return { kind, subject_id: p.id, title: p.title, body_text: p.content || '', body_format: 'text',
      // The same string doc-signing.js writes, so one policy version is one request whichever screen asked.
      version_ref: `policy:v${p.version == null ? '?' : p.version}${p.version_label ? ` (${p.version_label})` : ''}`,
      required_roles: p.required_roles || [] };
  }
  if (kind === 'handbook') {
    const { rows } = await db.query(
      Number.isInteger(id) && id > 0
        ? `SELECT id, version, title, body_html, content_md FROM ${s}.staff_handbook_versions WHERE id=$1`
        : `SELECT id, version, title, body_html, content_md FROM ${s}.staff_handbook_versions
            ORDER BY is_current DESC, version DESC LIMIT 1`,
      Number.isInteger(id) && id > 0 ? [id] : []);
    if (!rows.length) return null;
    const h = rows[0];
    const html = h.body_html && h.body_html.trim();
    if (!html && !(h.content_md && h.content_md.trim())) return null;
    return { kind, subject_id: h.id, title: h.title || 'Staff Handbook', version_ref: `handbook:v${h.version}`,
      body_text: html ? h.body_html : h.content_md, body_format: html ? 'html' : 'text' };
  }
  if (kind === 'risk_assessment') {
    const { rows } = await db.query(
      `SELECT id, title, category, location, activity, persons_at_risk, assessment_date, review_date,
              severity_before, severity_after, notes, updated_at
         FROM ${s}.risk_assessments WHERE id=$1`, [id]);
    if (!rows.length) return null;
    const r = rows[0];
    const { rows: hz } = await db.query(
      `SELECT hazard, who_at_risk, existing_controls, residual_risk, additional_controls
         FROM ${s}.risk_assessment_hazards WHERE risk_assessment_id=$1 ORDER BY display_order, id`, [id]);
    const L = [];
    const add = (k, v) => { if (v != null && String(v).trim()) L.push(`**${k}:** ${String(v).trim()}`); };
    add('Category', r.category); add('Where', r.location); add('Activity', r.activity);
    add('Who could be harmed', (r.persons_at_risk || []).join(', '));
    add('Assessed on', fmtDate(r.assessment_date)); add('Review due', fmtDate(r.review_date));
    add('Risk before controls', r.severity_before); add('Risk after controls', r.severity_after);
    const parts = [L.join('\n')];
    hz.forEach((h, i) => {
      const H = [`## Hazard ${i + 1}: ${h.hazard}`];
      const sub = [];
      if (h.who_at_risk) sub.push(`**Who is at risk:** ${h.who_at_risk}`);
      if (h.existing_controls) sub.push(`**What we already do:** ${h.existing_controls}`);
      if (h.additional_controls) sub.push(`**What else we will do:** ${h.additional_controls}`);
      if (h.residual_risk) sub.push(`**Risk that remains:** ${h.residual_risk}`);
      parts.push(H.join('\n') + (sub.length ? '\n' + sub.join('\n') : ''));
    });
    if (r.notes && r.notes.trim()) parts.push('## Notes\n' + r.notes.trim());
    const stamp = r.updated_at ? new Date(r.updated_at).toISOString() : 'unknown';
    return { kind, subject_id: r.id, title: `Risk assessment: ${r.title}`, version_ref: `risk_assessment:${r.id}@${stamp}`,
      body_text: parts.filter(Boolean).join('\n\n'), body_format: 'text' };
  }
  if (kind === 'training') {
    const { rows } = await db.query(
      `SELECT id, staff_id, course_name, provider, completion_date, expiry_date, hours, is_mandatory, category
         FROM ${s}.cpd_records WHERE id=$1`, [id]);
    if (!rows.length || !rows[0].staff_id) return null;
    const c = rows[0];
    const L = ['This is the record of training held for you. Please check it is right, then sign to confirm you took part and understood it.', ''];
    L.push(`**Course:** ${c.course_name}`);
    if (c.provider) L.push(`**Provider:** ${c.provider}`);
    if (c.category) L.push(`**Area:** ${c.category}`);
    if (c.completion_date) L.push(`**Completed on:** ${fmtDate(c.completion_date)}`);
    if (c.hours != null) L.push(`**Hours:** ${Number(c.hours)}`);
    if (c.expiry_date) L.push(`**Runs out on:** ${fmtDate(c.expiry_date)}`);
    if (c.is_mandatory) L.push('**Mandatory training:** yes');
    L.push('', 'If anything here is wrong, choose Later and tell your manager.');
    return { kind, subject_id: c.id, title: `Training record: ${c.course_name}`, version_ref: `training:${c.id}`,
      body_text: L.join('\n'), body_format: 'text', staff_id: c.staff_id };
  }
  if (kind === 'person_document') {
    const { rows } = await db.query(
      `SELECT id, title, filename, stored_path, mime, uploaded_at, deleted FROM ${s}.person_documents WHERE id=$1`, [id]);
    if (!rows.length || rows[0].deleted) return null;
    const d = rows[0];
    const stamp = d.uploaded_at ? new Date(d.uploaded_at).toISOString() : 'unknown';
    return { kind, subject_id: d.id, title: d.title || d.filename || `Document #${d.id}`,
      version_ref: `person_document:${d.id}@${stamp}`,
      body_text: String(typed.body || '').trim() || 'Open the document with the button below and read it all before you sign.',
      body_format: 'text', file: { path: d.stored_path, name: d.filename, mime: d.mime } };
  }
  // notice, contract_change: the manager typed the words.
  const title = String(typed.title || '').trim();
  const body = String(typed.body || '').trim();
  if (title.length < 3 || body.length < 10) return null;
  return { kind, subject_id: Number.isInteger(id) && id > 0 ? id : 0, title: title.slice(0, 200),
    version_ref: null /* set to kind:batch_key by the caller */, body_text: body.slice(0, 200000), body_format: 'text' };
}

// ── who ──────────────────────────────────────────────────────────────────────

const ROLE_LABEL = { practitioner: 'Practitioners', room_leader: 'Room leaders', manager: 'Managers', admin: 'Admins',
  apprentice: 'Apprentices', cook: 'Cooks', chef: 'Chefs', deputy_manager: 'Deputy managers' };

/**
 * audience: { type:'everyone' } | { type:'people', staff_ids:[] } | { type:'room', room_id }
 *         | { type:'role', roles:[] } | { type:'policy_roles' }
 * Returns { ids:[], label } — active staff only. The accountant login is not a member of staff
 * and never signs in to Nest or Seed, so "everyone" and "role" never include it.
 */
async function resolveAudience(db, audience, snap) {
  const s = SCHEMA();
  const a = audience || {};
  const active = `is_active = true AND COALESCE(terminated, false) = false AND role NOT IN ('accountant','it_support')`;
  if (a.type === 'people') {
    const want = (Array.isArray(a.staff_ids) ? a.staff_ids : []).map(n => parseInt(n, 10)).filter(Number.isInteger);
    if (!want.length) return { ids: [], label: '' };
    const { rows } = await db.query(`SELECT id FROM ${s}.staff WHERE id = ANY($1::int[]) AND is_active = true AND COALESCE(terminated,false) = false ORDER BY id`, [want]);
    return { ids: rows.map(r => r.id), label: rows.length === 1 ? 'One person' : `${rows.length} people` };
  }
  if (a.type === 'room') {
    const rid = parseInt(a.room_id, 10);
    if (!Number.isInteger(rid)) return { ids: [], label: '' };
    const { rows: rm } = await db.query(`SELECT name FROM ${s}.rooms WHERE id=$1`, [rid]);
    const { rows } = await db.query(`SELECT id FROM ${s}.staff WHERE ${active} AND room_id=$1 ORDER BY id`, [rid]);
    return { ids: rows.map(r => r.id), label: rm[0] ? rm[0].name : `Room ${rid}` };
  }
  if (a.type === 'role' || a.type === 'policy_roles') {
    const roles = (a.type === 'policy_roles' ? (snap && snap.required_roles) || [] : (Array.isArray(a.roles) ? a.roles : []))
      .map(r => String(r).toLowerCase()).filter(r => /^[a-z_]{2,40}$/.test(r));
    if (!roles.length) return { ids: [], label: '' };
    const { rows } = await db.query(`SELECT id FROM ${s}.staff WHERE ${active} AND role = ANY($1::text[]) ORDER BY id`, [roles]);
    return { ids: rows.map(r => r.id), label: roles.map(r => ROLE_LABEL[r] || r).join(', ') };
  }
  if (a.type === 'everyone') {
    const { rows } = await db.query(`SELECT id FROM ${s}.staff WHERE ${active} ORDER BY id`);
    return { ids: rows.map(r => r.id), label: 'Everyone' };
  }
  return { ids: [], label: '' };
}

// ── emergency mode ───────────────────────────────────────────────────────────

/**
 * { on, until, by, at }. It switches itself off: `until` is the end of the day it was
 * switched on (London), so a forgotten switch cannot leave sign-off unenforced for weeks.
 */
async function getEmergency(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM ${SCHEMA()}.settings WHERE key=$1`, [EMERGENCY_KEY]);
    if (!rows.length || !rows[0].value) return { on: false };
    const v = JSON.parse(rows[0].value);
    if (!v || v.on !== true) return { on: false, by: v && v.by, at: v && v.at };
    if (v.until && new Date(v.until).getTime() < Date.now()) return { on: false, expired: true, by: v.by, at: v.at, until: v.until };
    return { on: true, until: v.until || null, by: v.by || null, at: v.at || null };
  } catch (_) { return { on: false }; }
}

async function setEmergency(db, on, staffId) {
  let until = null;
  if (on) {
    const { rows } = await db.query(
      `SELECT ((date_trunc('day', now() AT TIME ZONE '${TZ}') + interval '1 day') AT TIME ZONE '${TZ}') AS until`);
    until = rows[0].until;
  }
  const value = JSON.stringify({ on: !!on, by: staffId || null, at: new Date().toISOString(), until });
  await db.query(
    `INSERT INTO ${SCHEMA()}.settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now())
     ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=now()`,
    [EMERGENCY_KEY, value, staffId || null]);
  return getEmergency(db);
}

// ── what one person has waiting ──────────────────────────────────────────────

/**
 * Everything the queue has put in front of this person and they have not signed.
 * Only rows made through the queue (batch_key set) pop up. Each row says whether it is
 * overdue, whether "Later" is offered and whether it should show now:
 *   - not overdue, and "Later" chosen today  -> not shown again today
 *   - overdue                                 -> always shown, no "Later" (unless emergency mode)
 */
async function pendingFor(db, staffId) {
  const s = SCHEMA();
  const emergency = await getEmergency(db);
  const { rows } = await db.query(`
    SELECT ds.id, ds.subject_kind, ds.subject_id, ds.requirement, ds.version_ref, ds.document_title,
           ds.due_date, ds.later_count, ds.last_later_at, ds.body_text, ds.body_format, ds.created_at,
           (now() AT TIME ZONE '${TZ}')::date AS today,
           (ds.last_later_at AT TIME ZONE '${TZ}')::date AS later_day,
           NULLIF(TRIM(COALESCE(r.first_name,'') || ' ' || COALESCE(r.last_name,'')), '') AS requested_by_name
      FROM ${s}.document_signatures ds
      LEFT JOIN ${s}.staff r ON r.id = ds.requested_by
     WHERE ds.staff_id = $1 AND ds.batch_key IS NOT NULL AND ds.revoked_at IS NULL
       AND ds.signed_at IS NULL AND ds.read_at IS NULL
     ORDER BY ds.due_date ASC NULLS LAST, ds.created_at ASC
     LIMIT 50`, [staffId]);
  const items = rows.map(r => {
    const due = ymd(r.due_date), today = ymd(r.today);
    const daysLeft = due ? Math.round((Date.parse(due + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000) : null;
    const overdue = daysLeft != null && daysLeft < 0;
    const laterToday = !!r.later_day && ymd(r.later_day) === today;
    const canLater = !overdue || emergency.on;
    return {
      id: r.id, kind: r.subject_kind, kind_label: (KINDS[r.subject_kind] || {}).label || 'Document',
      title: r.document_title, version_ref: r.version_ref, requirement: r.requirement,
      due_date: due, due_label: due ? fmtDate(due) : null, days_left: daysLeft, overdue,
      can_later: canLater, later_count: r.later_count, requested_by_name: r.requested_by_name,
      has_file: r.subject_kind === 'person_document',
      show: overdue ? !(emergency.on && laterToday) : !laterToday,
      _row: r,
    };
  });
  return { emergency, items };
}

// ── after a signature ────────────────────────────────────────────────────────

/** Keep the older, single-purpose tables in step so the screens that read them stay true. */
async function mirror(db, row) {
  const s = SCHEMA();
  try {
    if (row.subject_kind === 'policy') {
      const m = /^policy:v(\d+)/.exec(row.version_ref || '');
      // Only the version that was actually signed. If the policy has moved on, the old
      // acknowledgement table must not be told the new version was read.
      if (!m) return;
      await db.query(
        `INSERT INTO ${s}.policy_acknowledgments (policy_id, staff_id, acknowledged_at, policy_version)
         VALUES ($1,$2,now(),$3) ON CONFLICT (policy_id, staff_id, policy_version) DO NOTHING`,
        [row.subject_id, row.staff_id, parseInt(m[1], 10)]);
    } else if (row.subject_kind === 'handbook') {
      await db.query(
        `INSERT INTO ${s}.handbook_acknowledgements (version_id, staff_id, acknowledged_at, ip_hash, user_agent, note)
         VALUES ($1,$2,now(),$3,$4,'Signed in the sign-off pop-up') ON CONFLICT (version_id, staff_id) DO NOTHING`,
        [row.subject_id, row.staff_id, row.ip_hash || null, row.user_agent || null]);
    } else if (row.subject_kind === 'supervision') {
      // b730: when both people have signed, the supervision record locks. Required here, not at the top: the two modules need each other.
      await require('./supervision-cycle').lockIfBothSigned(db, row.subject_id);
    }
  } catch (e) { console.error('[sign-off] mirror failed:', e.message); }
}

/** One bell row. Never the dispatcher: no push, no email, no Telegram. */
async function bell(db, staffId, title, body, link, relatedId, priority) {
  await db.query(
    `INSERT INTO ${SCHEMA()}.notifications (recipient_type, recipient_id, category, title, body, link, related_table, related_id, priority)
     VALUES ('staff', $1, 'sign_off', $2, $3, $4, 'document_signatures', $5, $6)`,
    [staffId, title, body, link || null, relatedId || null, priority || 'normal']);
}

// ── asking (b676: the one place a request becomes rows, shared by POST /request and a prepared send) ─────────

/**
 * Put one document in front of people. Returns
 *   { ok:true, batch_key, title, version_ref, asked, already_asked, audience_label, due_date }
 * or { ok:false, status, error } with nothing written.
 * One OPEN ask per (document version, person): somebody already asked (signed or not) is skipped, not asked twice.
 */
async function createAsk(db, { kind, subject_id, typed, requirement, due_date, audience, requested_by }) {
  const s = SCHEMA();
  if (!KINDS[kind]) return { ok: false, status: 400, error: 'Choose what kind of document this is.' };
  const req = REQUIREMENTS.includes(requirement) ? requirement : 'sign';
  let due = null;
  if (due_date) {
    due = ymd(String(due_date));
    if (!due || isNaN(Date.parse(due + 'T00:00:00Z'))) return { ok: false, status: 400, error: 'The date must be a real date.' };
    const { rows } = await db.query(`SELECT (now() AT TIME ZONE '${TZ}')::date AS today`);
    if (due < ymd(rows[0].today)) return { ok: false, status: 400, error: 'The date to sign by is in the past.' };
  }
  const snap = await snapshot(db, kind, parseInt(subject_id, 10), typed || {});
  if (!snap) {
    return { ok: false, status: KINDS[kind].typed ? 400 : 404,
      error: KINDS[kind].typed ? 'Give it a title and write what people are signing.' : 'That document could not be found, or it has no words to show.' };
  }
  if (!snap.body_text || !String(snap.body_text).trim()) return { ok: false, status: 400, error: 'That document has no words to show.' };

  let aud = audience || {};
  if (kind === 'training') aud = { type: 'people', staff_ids: [snap.staff_id] };   // a training record is its owner's alone
  const who = await resolveAudience(db, aud, snap);
  if (!who.ids.length) return { ok: false, status: 400, error: 'Nobody matches that choice. Pick who must sign.' };
  if (KINDS[kind].onePerson && who.ids.length !== 1) return { ok: false, status: 400, error: `A ${KINDS[kind].label.toLowerCase()} is for one person. Pick one person.` };

  const batchKey = crypto.randomBytes(9).toString('hex');
  const versionRef = snap.version_ref || `${kind}:${batchKey}`;
  const hash = sha(snap.body_text);
  const created = [], skipped = [];
  for (const sid of who.ids) {
    const { rows: dup } = await db.query(
      `SELECT id FROM ${s}.document_signatures
        WHERE subject_kind=$1 AND subject_id=$2 AND staff_id=$3 AND version_ref=$4 AND revoked_at IS NULL LIMIT 1`,
      [kind, snap.subject_id, sid, versionRef]);
    if (dup.length) { skipped.push(sid); continue; }
    const { rows } = await db.query(`
      INSERT INTO ${s}.document_signatures
        (subject_kind, subject_id, staff_id, requirement, version_ref, document_title, token, sent_at,
         requested_by, due_date, body_text, body_format, content_hash, batch_key, audience_label)
      VALUES ($1,$2,$3,$4,$5,$6,$7,now(),$8,$9::date,$10,$11,$12,$13,$14) RETURNING id`,
      [kind, snap.subject_id, sid, req, versionRef, snap.title, crypto.randomBytes(32).toString('hex'),
       requested_by || null, due, snap.body_text, snap.body_format, hash, batchKey, who.label]);
    created.push(rows[0].id);
  }
  return { ok: true, batch_key: created.length ? batchKey : null, title: snap.title, version_ref: versionRef,
    asked: created.length, already_asked: skipped.length, audience_label: who.label, due_date: due };
}

module.exports = {
  SCHEMA, KINDS, REQUIREMENTS, MANAGER_ROLES, EMERGENCY_KEY, TZ, ROLE_LABEL,
  esc, sha, ymd, fmtDate, textToHtml, cleanHtml, htmlToText, bodyHtml, bodyPlain,
  snapshot, resolveAudience, createAsk, getEmergency, setEmergency, pendingFor, mirror, bell,
};
