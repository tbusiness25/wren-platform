'use strict';
const { getPool } = require('../db/pool');
const { waitingSql } = require('./training-confirm');

const SETTINGS_KEY = 'training_matrix_courses';

const DEFAULT_COURSES = [
  { key: 'paediatric_first_aid', name: 'Paediatric First Aid',              validity_months: 36, mandatory: true,  patterns: ['paediatric first aid', 'pfa', 'first aid'] },
  { key: 'safeguarding',         name: 'Safeguarding / Child Protection',    validity_months: 24, mandatory: true,  patterns: ['safeguarding', 'child protection'] },
  { key: 'dsl',                  name: 'DSL / Designated Lead',             validity_months: 24, mandatory: false, patterns: ['designated safeguarding lead', 'designated lead', 'dsl'] },
  { key: 'food_hygiene',         name: 'Food Hygiene L2',                   validity_months: 36, mandatory: true,  patterns: ['food hygiene'] },
  { key: 'fire_safety',          name: 'Fire Safety / Fire Marshal',        validity_months: 12, mandatory: true,  patterns: ['fire safety', 'fire marshal', 'fire warden'] },
  { key: 'prevent',              name: 'Prevent',                          validity_months: 24, mandatory: false, patterns: ['prevent', 'wrap training'] },
  { key: 'health_safety',        name: 'Health & Safety',                   validity_months: 36, mandatory: true,  patterns: ['health and safety', 'health & safety', 'health safety'] },
  { key: 'allergen',             name: 'Allergen Awareness',                validity_months: 12, mandatory: true,  patterns: ['allergen', 'allergy awareness'] },
  { key: 'manual_handling',      name: 'Manual Handling',                   validity_months: 36, mandatory: true,  patterns: ['manual handling'] },
  { key: 'gdpr',                 name: 'GDPR / Data Protection',            validity_months: 24, mandatory: true,  patterns: ['gdpr', 'data protection'] },
  { key: 'senco',                name: 'SENCO',                             validity_months: null, mandatory: false, patterns: ['senco'] },
];

// 27 Dec 2026: safeguarding training has to be renewed every two years (EYFS 3.33). It used to be counted for three, and a certificate
// with a later end date written on it was believed. So two years from the day it was done is the most it can count for, whatever is
// written down or typed into the course list; a shorter time stands. A record with no date done keeps the end date it has.
// Messages: a nightly notice, a weekly task and the duties the managers' digest reads would suddenly name everybody whose training is
// between two and three years old. They keep the old dates (LONGER) until settings.training_limits_in_notices is 'true'.
const LIMIT_MONTHS = { safeguarding: 24 }, LONGER = { safeguarding: 36 }, NOTICES_KEY = 'training_limits_in_notices';
const withLimit = c => (LIMIT_MONTHS[c.key] && !(c.validity_months && c.validity_months <= LIMIT_MONTHS[c.key]) ? { ...c, validity_months: LIMIT_MONTHS[c.key] } : c);
async function limitsInNotices(db) {
  try { const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [NOTICES_KEY]); return rows.length > 0 && String(rows[0].value).trim().toLowerCase() === 'true'; }
  catch (_) { return false; }
}

async function loadCourses(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = $1`, [SETTINGS_KEY]);
    if (rows.length && rows[0].value) {
      const parsed = JSON.parse(rows[0].value);
      if (Array.isArray(parsed)) {
        const ok = parsed.filter(c => c && typeof c.key === 'string' && c.key).map(withLimit);
        if (ok.length) return ok;
      }
    }
  } catch (_) { /* fall through to defaults */ }
  return DEFAULT_COURSES.map(c => ({ ...c, patterns: c.patterns.slice() }));
}

async function saveCourses(db, courses, updatedBy) {
  const json = JSON.stringify(courses);
  await db.query(`
    INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,NOW())
    ON CONFLICT (key) DO UPDATE SET value = $2, updated_by = $3, updated_at = NOW()
  `, [SETTINGS_KEY, json, updatedBy || null]);
}

// Validates + normalises a course list coming from the "Manage courses" modal /
// the "Not mapped → map to…" action. A malformed list would otherwise be stored
// as-is and break the matrix for everyone (and `key` is echoed into HTML attributes).
// Returns { courses } or { error }.
function validateCourses(input) {
  if (!Array.isArray(input) || !input.length) return { error: 'courses array required' };
  if (input.length > 40) return { error: 'Too many courses (max 40)' };
  const seen = new Set();
  const out = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') return { error: 'Each course must be an object' };
    const key = String(raw.key || '');
    if (!/^[a-z][a-z0-9_]{1,40}$/.test(key)) return { error: `Invalid course key "${key.slice(0, 40)}"` };
    if (seen.has(key)) return { error: `Duplicate course key "${key}"` };
    seen.add(key);
    const name = String(raw.name == null ? '' : raw.name).trim();
    if (!name || name.length > 80) return { error: `Course name for "${key}" must be 1–80 characters` };
    let validity = null;
    if (raw.validity_months !== null && raw.validity_months !== undefined && raw.validity_months !== '') {
      validity = Number(raw.validity_months);
      if (!Number.isInteger(validity) || validity < 1 || validity > 240) {
        return { error: `Validity for "${name}" must be a whole number of months (1–240), or blank for no expiry` };
      }
    }
    if (LIMIT_MONTHS[key] && !(validity && validity <= LIMIT_MONTHS[key])) return { error: `${name} must be renewed at least every ${LIMIT_MONTHS[key]} months (EYFS 3.33)` };
    if (raw.patterns !== undefined && !Array.isArray(raw.patterns)) return { error: `Patterns for "${name}" must be a list` };
    const patterns = Array.from(new Set((raw.patterns || [])
      .map(p => String(p == null ? '' : p).trim().toLowerCase())
      .filter(Boolean)));
    if (patterns.length > 30 || patterns.some(p => p.length > 80)) {
      return { error: `Patterns for "${name}": at most 30, each up to 80 characters` };
    }
    out.push({ key, name, validity_months: validity, mandatory: !!raw.mandatory, patterns });
  }
  return { courses: out };
}

const ADULT_FIRST_AID = /\bat work\b|\be?faw\b/;

function matchCourseKey(courseName, courses) {
  const n = String(courseName || '').toLowerCase();
  if (!n) return null;
  let best = null, bestLen = 0;
  for (const c of courses) {
    for (const p of (c.patterns || [])) {
      const pl = String(p || '').toLowerCase();
      // "First Aid at Work" is the adult course: the bare words "first aid" do not make it paediatric. It goes to
      // "Not mapped" on the Training tab, where a manager can still say it counts (that adds the full name).
      if (c.key === 'paediatric_first_aid' && pl === 'first aid' && ADULT_FIRST_AID.test(n)) continue;
      if (pl && n.includes(pl) && pl.length > bestLen) { best = c.key; bestLen = pl.length; }
    }
  }
  return best;
}

// pg returns DATE columns as JS Date objects, not strings — String(date) calls
// Date.prototype.toString() ("Thu Oct 11 2029 00:00:00 GMT…"), which happened to
// slice(0,10) into a plausible-looking but WRONG and unparseable "Thu Oct 11".
// Always go through this instead of String()/slice() on a date that may have
// come straight off a query.
function isoDate(v) {
  if (!v) return null;
  if (v instanceof Date) return isNaN(v) ? null : v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

// Calendar-month arithmetic in UTC, clamped to month end (31 Aug + 6 months = 28/29 Feb,
// not 3 Mar), so the result never depends on the server's timezone.
function addMonthsIso(dateStr, months) {
  const iso = isoDate(dateStr);
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  if (isNaN(first)) return null;
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, lastDay));
  return first.toISOString().slice(0, 10);
}

function addDaysIso(iso, days) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ISO-string comparison (YYYY-MM-DD sorts lexically) — no timezone arithmetic.
function bucketStatus(expiryIso) {
  if (!expiryIso) return 'current'; // has a record, course never expires
  const today = new Date().toISOString().slice(0, 10);
  if (expiryIso < today) return 'overdue';
  if (expiryIso <= addDaysIso(today, 60)) return 'expiring_soon';
  return 'current';
}

// An edition without one of the two lists reads the other. Any other failure is raised:
// a list that could not be read must never look like "nobody has a certificate".
const emptyIfNoTable = (e) => { if (e.code === '42P01' || e.code === '42703') return { rows: [] }; throw e; };

async function trainingRecords(db, { mustHave = [], notices = false } = {}) {
  const courses = await loadCourses(db), old = notices && !(await limitsInNotices(db));
  for (const k of mustHave) {
    const d = !courses.some(c => c.key === k) && DEFAULT_COURSES.find(c => c.key === k);
    if (d) courses.push({ ...d, patterns: d.patterns.slice() });
  }
  const { rows: cpd } = await db.query(`
    SELECT id, staff_id, course_name, provider, completion_date::text AS completion_date, expiry_date::text AS expiry_date,
           notes, certificate_url, category, ${waitingSql('cpd_records')} AS waiting
    FROM cpd_records
    WHERE staff_id IS NOT NULL AND completion_date IS NOT NULL AND completion_date <= CURRENT_DATE
  `).catch(emptyIfNoTable);
  const { rows: mandatory } = await db.query(`
    SELECT id, staff_id, training_type, provider, completed_date::text AS completed_date, expiry_date::text AS expiry_date, certificate_url,
           ${waitingSql('mandatory_training')} AS waiting
    FROM mandatory_training
    WHERE staff_id IS NOT NULL AND (completed_date IS NOT NULL OR expiry_date IS NOT NULL)
      AND (completed_date IS NULL OR completed_date <= CURRENT_DATE)
  `).catch(emptyIfNoTable);

  // One shape for both stores.
  const records = [];
  cpd.forEach(r => records.push({
    source: 'cpd_records', rank: 1, id: r.id, staff_id: r.staff_id, label: r.course_name, category: r.category,
    provider: r.provider, completion_date: isoDate(r.completion_date), expiry_date: isoDate(r.expiry_date),
    notes: r.notes, certificate_url: r.certificate_url, waiting: r.waiting,
  }));
  mandatory.forEach(r => records.push({
    source: 'mandatory_training', rank: 0, id: r.id, staff_id: r.staff_id,
    label: String(r.training_type || '').replace(/[_-]+/g, ' ').trim(), category: null,
    provider: r.provider, completion_date: isoDate(r.completed_date), expiry_date: isoDate(r.expiry_date),
    notes: null, certificate_url: r.certificate_url, waiting: r.waiting,
  }));
  // ascending by when it was done; on a tie the cpd_records row (what this page writes) wins
  records.sort((a, b) => {
    const da = a.completion_date || a.expiry_date || '', db_ = b.completion_date || b.expiry_date || '';
    return da < db_ ? -1 : da > db_ ? 1 : (a.rank - b.rank) || (a.id - b.id);
  });

  const byKey = new Map(courses.map(c => [c.key, c]));
  const latest = new Map(); // `${staff_id}:${key}` -> record (kept: the LATEST completion)
  const keyOf = r => ((r.category && byKey.has(r.category)) ? r.category : matchCourseKey(r.label, courses));
  // Added by the person themselves and not confirmed by a manager yet (training-confirm.js): in no sum anywhere, handed over on its own.
  const counted = records.filter(r => !r.waiting), waiting = records.filter(r => r.waiting);
  for (const r of waiting) r.key = keyOf(r);
  for (const r of counted) {
    r.key = keyOf(r);
    r.latest = false;
    const course = r.key ? byKey.get(r.key) : null;
    if (course) {
      // the end date on the certificate always counts, also for a course set to "no expiry": never "current" past its own date
      const months = old && LONGER[r.key] && course.validity_months >= LIMIT_MONTHS[r.key] ? LONGER[r.key] : course.validity_months;
      r.expires = r.expiry_date || (months && r.completion_date ? addMonthsIso(r.completion_date, months) : null);
      r.worked_out = !r.expiry_date && !!r.expires;
      if (!old && LIMIT_MONTHS[r.key] && r.completion_date) {
        const last = addMonthsIso(r.completion_date, LIMIT_MONTHS[r.key]);
        if (last && (!r.expires || r.expires > last)) { r.expires = last; r.worked_out = true; }
      }
      // a record with a validity period but nothing to work an expiry from is not "current"
      r.status = (course.validity_months && !r.expires) ? 'overdue' : bucketStatus(r.expires);
      latest.set(`${r.staff_id}:${r.key}`, r); // sorted ascending → last write is the latest
    } else {
      r.expires = r.expiry_date; // no course to say how long it lasts: only what is written on it
      r.worked_out = false;
      r.status = bucketStatus(r.expires);
    }
  }
  latest.forEach(r => { r.latest = true; });
  return { courses, records: counted, waiting };
}

// "Who holds these certificates, and when does each run out" for the Single Central Record, the
// expiry list, the report card, the rota and the inspection pack. A person with no record of a
// course simply has no entry: say "missing", never guess. Staff names are the caller's business.
//   byStaff   Map staff_id -> { course_key: record }
//   recordIds Set of 'source:id', every record of these courses, old ones included
//   waiting   Map staff_id -> { course_key: record } added by the person, not confirmed by a manager yet: not held
async function certificatesFor(db, keys, { notices = false } = {}) {
  const { records, waiting: unconfirmed } = await trainingRecords(db, { mustHave: keys, notices });
  const byStaff = new Map(), recordIds = new Set(), waiting = new Map();
  for (const r of unconfirmed) {
    if (keys.includes(r.key)) waiting.set(Number(r.staff_id), { ...waiting.get(Number(r.staff_id)), [r.key]: r });
  }
  for (const r of records) {
    if (!keys.includes(r.key)) continue;
    recordIds.add(`${r.source}:${r.id}`);
    if (!r.latest) continue;
    const id = Number(r.staff_id);
    if (!byStaff.has(id)) byStaff.set(id, {});
    byStaff.get(id)[r.key] = r;
  }
  return { byStaff, recordIds, waiting, records: records.filter(r => keys.includes(r.key)) };
}

/** Held today: a record on file that has not run out. A tick on the person is not a record. */
const inDate = (rec) => !!rec && (rec.status === 'current' || rec.status === 'expiring_soon');

// The Training tab's grid. `db` is any object with pg's query() (pool or client).
async function computeTrainingMatrix(db, { includeInactive = false, notices = false } = {}) {
  const { rows: staff } = await db.query(`
    SELECT id, first_name, last_name, role
    FROM staff
    WHERE COALESCE(is_demo,false) = false ${includeInactive ? '' : 'AND is_active = true'}
    ORDER BY first_name, last_name
  `);
  const { courses, records, waiting } = await trainingRecords(db, { notices });

  const unmatched = new Map(); // lowercased label -> { course_name, count }
  const latest = {};
  for (const r of records) {
    if (r.latest) { latest[`${r.staff_id}:${r.key}`] = r; continue; }
    const name = r.key ? '' : String(r.label || '').trim();
    if (!name) continue;
    const entry = unmatched.get(name.toLowerCase()) || { course_name: name, count: 0 };
    entry.count++;
    unmatched.set(name.toLowerCase(), entry);
  }

  const matrix = staff.map(s => {
    const cells = {};
    courses.forEach(c => {
      const rec = latest[`${s.id}:${c.key}`];
      if (!rec) { cells[c.key] = { status: 'missing' }; return; }
      cells[c.key] = {
        record_id: rec.id,
        source: rec.source,
        completion_date: rec.completion_date,
        provider: rec.provider,
        notes: rec.notes,
        certificate_url: rec.certificate_url,
        expiry_date: rec.expires,
        status: rec.status,
      };
    });
    return { staff_id: s.id, name: `${s.first_name || ''} ${s.last_name || ''}`.trim(), role: s.role, cells };
  });

  // The Training tab's "Waiting for you to confirm", newest first; the person's square says so too.
  const people = new Map(matrix.map(m => [Number(m.staff_id), m])), nameOf = new Map(courses.map(c => [c.key, c.name])), toConfirm = [];
  for (const r of waiting) {
    const who = people.get(Number(r.staff_id));
    if (!who) continue;
    if (r.key) who.cells[r.key].waiting = true;
    toConfirm.unshift({ source: r.source, id: r.id, staff_id: who.staff_id, name: who.name, course_name: r.label, counts_for: nameOf.get(r.key) || null,
      completion_date: r.completion_date, expiry_date: r.expiry_date, provider: r.provider, certificate_url: r.certificate_url });
  }

  return {
    courses,
    waiting: toConfirm,
    staff: matrix,
    unmapped: Array.from(unmatched.values()).sort((a, b) => b.count - a.count),
  };
}

module.exports = {
  computeTrainingMatrix, trainingRecords, certificatesFor, inDate, loadCourses, saveCourses, validateCourses, matchCourseKey,
  addMonthsIso, addDaysIso, isoDate, bucketStatus,
  SETTINGS_KEY, DEFAULT_COURSES, LIMIT_MONTHS, NOTICES_KEY, limitsInNotices,
};
