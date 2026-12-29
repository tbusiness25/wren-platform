'use strict';
/**
 * anonymise-pdf.js — 26 Dec 2026. The copy of a record that is printed when somebody ticks "Anonymise (for sharing outside the nursery)"
 * on a PDF download (src/routes/export.js).
 *
 * Until today these PDFs went through anonymiseRows() (anonymise.js) alone. That works column by column, so it changed "child_name" but let
 * through everything a column name does not give away: the observation itself, the answers inside a form, the name under a signature, the
 * photo and its file name. Checked with made-up records on 26 Dec: every kind of PDF still named people.
 *
 * So this works the other way round. NOTHING goes on the page unless it is listed here, and only what cannot name anybody is listed: dates,
 * yes or no, numbers, a choice from a fixed list, and a label for each person ("Child C-4F2A", "Staff S-19B0", different in every download).
 * Free writing and pictures are left out, and the page says which. A new field stays off the page until somebody adds it here.
 */
const crypto = require('crypto');
const { pseudonym } = require('./anonymise');
const { classifyColumn } = require('./pii-registry');

const obj = v => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch (_) { return null; } };
const filled = v => v !== null && v !== undefined && !(typeof v === 'string' && !v.trim()) && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !Object.keys(v).length);
const take = (from, keys) => { const o = {}; for (const k of keys) if (from[k] !== undefined) o[k] = from[k]; return o; };
const aNumber = v => (typeof v === 'number' || (typeof v === 'string' && /^\s*-?\d{1,7}(?:\.\d{1,3})?\s*$/.test(v)));
const aDate = v => v instanceof Date || (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-][\d:]+)?)?$/.test(v));

/** Plain columns that are the setting's own words or a fixed choice, never something typed about a person. */
const SAFE = {
  observation: ['id', 'room_name', 'observed_at', 'created_at', 'observation_type', 'shared_with_parents', 'eyfs_areas'],
  incident: ['id', 'room_name', 'incident_date', 'incident_time', 'incident_type', 'status', 'riddor_reportable', 'follow_up_required', 'parent_notified', 'parent_notified_at', 'parent_signed_at', 'manager_reviewed', 'manager_reviewed_at'],
  daily_diary_day: ['id', 'date'],
  supervision: ['id', 'staff_role', 'scheduled_date', 'conducted_date', 'status', 'wellbeing_score', 'wellbeing_rag'],
  module_record: ['id', 'entity_type', 'submitted_at', 'submitted_portal'],
};
/** What is left out, in the words the page uses for it. Named on the page only when the record really has it. */
const LEFT_OUT = {
  observation: { observation_text: 'the observation', analysis: 'the analysis', next_steps: 'next steps', additional_comments: 'additional comments', staff_notes: 'staff notes', photo_urls: 'photos' },
  incident: { location: 'where it happened', description: 'the description', injury_description: 'the injury', body_map_area: 'the body map area', first_aid_given: 'first aid given', witness_name: 'the witness', parent_app_signature: 'the parent’s signature' },
  daily_diary_day: { mood: 'mood', meals: 'meals', naps: 'naps', activities: 'activities', notes: 'notes', photo_urls: 'photos' },
  supervision: { wellbeing_rag_reason: 'wellbeing notes', discussion_notes: 'discussion notes', manager_notes: 'manager notes', ai_summary: 'the summary', pre_questionnaire_responses: 'the questionnaire', _targets: 'targets', agreed_targets: 'targets' },
  module_record: {},
};

/**
 * @param {string}   entity    the kind of record, as in export.js
 * @param {object}   data      the whole record, as fetched. Never changed.
 * @param {object}   o
 * @param {Buffer}   o.salt    one per download, so the same child has the same label all through it and a different one next time
 * @param {(s: string) => boolean} o.namesSomebody  is there a name in this wording? For the few words somebody at the setting chose:
 *                             a form's title, its questions and the choices in its lists
 */
function anonymisedCopy(entity, data, { salt = crypto.randomBytes(16), namesSomebody = () => false } = {}) {
  if (!SAFE[entity]) throw new Error('anonymisedCopy: no rule for this kind of record');
  const label = (kind, id) => { const p = pseudonym(salt, kind, id); return p ? p.label : undefined; };
  const out = take(data, SAFE[entity]), left = Object.entries(LEFT_OUT[entity]).filter(([k]) => filled(obj(data[k]) === null ? data[k] : obj(data[k]))).map(([, words]) => words);

  if (['observation', 'incident', 'daily_diary_day'].includes(entity)) out.child_name = label('child', data.child_id);
  if (entity === 'observation') { out.staff_name = label('staff', data.staff_id); if (!Array.isArray(out.eyfs_areas)) delete out.eyfs_areas; }
  if (entity === 'incident') out.reporter_name = label('staff', data.reported_by);
  if (entity === 'supervision') { out.staff_name = label('staff', data.staff_id); out.supervisor_name = label('staff', data.supervisor_id); }

  if (entity === 'module_record') {
    const plain = s => typeof s === 'string' && !namesSomebody(s), said = obj(data.data) || {}, uploads = data._uploads || [];
    out.module_name = plain(data.module_name) ? data.module_name : 'Form';
    if (data.entity_id && ['child', 'staff'].includes(data.entity_type)) out._entity_name = label(data.entity_type, data.entity_id);
    out._submitted_by_name = label('staff', data.submitted_by);
    out.fields = []; out.data = {}; out._uploads = [];
    (obj(data.fields) || []).forEach((f, i) => {
      const v = said[f.key], asked = f.label || f.key, name = plain(asked) ? asked : `Question ${i + 1}`;
      if (!filled(v) && !uploads.some(u => u.field_key === f.key)) return;
      const personal = [f.key, String(asked).toLowerCase().replace(/[^a-z0-9]+/g, '_')].some(c => classifyColumn('module_record', c) !== null);
      const fine = !personal && (f.type === 'yes_no' ? [true, false, 'true', 'false'].includes(v) : f.type === 'number' ? aNumber(v) : ['date', 'datetime', 'timestamp_auto'].includes(f.type) ? aDate(v)
        : ['dropdown', 'radio'].includes(f.type) ? plain(v) && (f.options || []).map(x => (x && typeof x === 'object' ? x.value : x)).includes(v) : false);
      if (!fine) { left.push(`“${name}”`); return; }
      const key = 'q' + i; out.fields.push({ key, label: name, type: f.type }); out.data[key] = v;
    });
  }
  out._anonymised = 'Anonymised copy. People are shown as labels, not names.' + (left.length ? ` Left out, because free writing and pictures can show who somebody is: ${[...new Set(left)].join(', ')}.` : '') +
    ' Read it before you share it: dates and rare events can still point to somebody.';
  return out;
}

module.exports = { anonymisedCopy, SAFE };
