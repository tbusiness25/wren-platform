'use strict';
/**
 * ofsted-framework.js — b772 (2026-12-18). THE one definition of Ofsted's early years
 * evaluation areas, grades and grading guidance. Before b772 the areas lived in three places
 * (src/lib/report-card.js DOMAINS, the hard-coded themes in src/routes/inspection.js and the
 * b356 toolkit seed), all on the 2019 framework. Those three now read this file.
 *
 * ── WHAT IS HERE ─────────────────────────────────────────────────────────────
 *   VERSIONS['ey-2026-06']  the renewed framework as Ofsted inspects it from 1 September 2026:
 *                           seven evaluation areas, five grades, safeguarding met / not met.
 *                           The "what inspectors look at" text is Ofsted's own, verbatim, held as
 *                           data in src/content/ofsted/ey-toolkit-2026-06.json (toolkit v2.0,
 *                           "Updated: June 2026"), never retyped here.
 *   VERSIONS['ey-2019']     the four judgements Wren used until b772. ARCHIVED: readable so old
 *                           answers and old report-card snapshots still make sense, never offered
 *                           for new answers.
 *
 * ── A NEW TOOLKIT IS A DATA CHANGE ─────────────────────────────────────────────
 * Ofsted announced on 10 December 2026 a move from "secure fit" to "secure judgement" from
 * January 2027 and streamlined toolkits from September 2027. When that lands: add a content file,
 * add a VERSIONS entry, move CURRENT. Answers are stored against (area ref_code, version) in
 * inspection_toolkit_* so the old ones stay, read-only, under the old version.
 *
 * ── HONESTY ────────────────────────────────────────────────────────────────
 * Nothing in Wren awards, predicts or simulates an Ofsted grade. The grade names below are used
 * for two things only: the LEADER's own view of where the setting sits (which Ofsted asks for on
 * the planning call), and "Wren's draft" beside it, which is a reading of the setting's own
 * records and is labelled as such everywhere it appears.
 */
const path = require('path');

const CURRENT = 'ey-2026-06';

/* ── grades ────────────────────────────────────────────────────────────────── */
// Definitions: Education inspection framework (for use from November 2025), gov.uk. Short exact
// fragments are in double quotes inside `ofsted`; `plain` is Wren's own wording.
const GRADES_2026 = [
  { key: 'exceptional', label: 'Exceptional', order: 5, tone: 'strong',
    ofsted: 'Awarded "when all the strong standards have been met" and the exceptional standards in the toolkit are also met.',
    plain: 'Everything in strong standard, sustained over time, with clear evidence of the toolkit’s exceptional standard.' },
  { key: 'strong_standard', label: 'Strong standard', order: 4, tone: 'strong',
    ofsted: '"when all the expected standards and all the strong standards have been met"',
    plain: 'Every expected standard and every strong standard is securely in place.' },
  { key: 'expected_standard', label: 'Expected standard', order: 3, tone: 'ok',
    ofsted: '"when all the standards are met" — this includes the legal requirements and statutory guidance.',
    plain: 'Every expected standard is met, including every EYFS requirement.' },
  { key: 'needs_attention', label: 'Needs attention', order: 2, tone: 'warn',
    ofsted: 'The expected standard is not met because some aspects are "inconsistent, limited in scope or impact and/or not fully meeting the legal requirements".',
    plain: 'Something in the expected standard is not yet consistent, or an EYFS requirement is not fully met, without a significant impact on children.' },
  { key: 'urgent_improvement', label: 'Urgent improvement', order: 1, tone: 'bad',
    ofsted: '"when it needs urgent action to provide a suitable standard of education and/or care for children and learners"',
    plain: 'A breach with a significant impact on children’s safety, wellbeing or learning, or a concern about suitability.' },
];
const SAFEGUARDING_GRADES = [
  { key: 'met', label: 'Met', order: 2, tone: 'ok',
    ofsted: 'Safeguarding standards are ‘met’ when relevant EYFS requirements are met and all the ‘met’ standards in the toolkit apply.',
    plain: 'Every safeguarding standard is in place and every relevant EYFS requirement is met.' },
  { key: 'not_met', label: 'Not met', order: 1, tone: 'bad',
    ofsted: 'Safeguarding standards are likely to be ‘not met’ if relevant EYFS requirements are not met and/or any of the ‘not met’ statements in the toolkit apply.',
    plain: 'A safeguarding requirement is not met, or one of the toolkit’s ‘not met’ statements applies.' },
];

/* ── the renewed areas (toolkit order) ─────────────────────────────────────── */
const AREAS_2026 = [
  { key: 'safeguarding', ref: 'EY26-SG', label: 'Safeguarding', short: 'Safeguarding', icon: '🛡️', grade_type: 'met',
    plain: 'Whether children are safe here: an open culture, trained staff, safer recruitment, and concerns acted on quickly.' },
  { key: 'inclusion', ref: 'EY26-INC', label: 'Inclusion', short: 'Inclusion', icon: '🤝', grade_type: 'five',
    plain: 'How well the setting spots and supports children who are disadvantaged (EYPP), have SEND, are known to social care, or face other barriers.' },
  { key: 'curriculum_teaching', ref: 'EY26-CT', label: 'Curriculum and teaching', short: 'Curriculum', icon: '📚', grade_type: 'five',
    plain: 'What you want children to learn, in what order, and how well adults teach it: with communication and language first.' },
  { key: 'achievement', ref: 'EY26-ACH', label: 'Achievement', short: 'Achievement', icon: '🌱', grade_type: 'five',
    plain: 'The progress children make from their starting points across the seven areas of learning, so they are ready for what comes next.' },
  { key: 'behaviour_routines', ref: 'EY26-BAR', label: 'Behaviour, attitudes and establishing routines', short: 'Behaviour and routines', icon: '🧸', grade_type: 'five',
    plain: 'Warm relationships, key person care, children learning to manage feelings, good attendance and settled routines.' },
  { key: 'welfare_wellbeing', ref: 'EY26-WW', label: 'Children’s welfare and wellbeing', short: 'Welfare and wellbeing', icon: '💛', grade_type: 'five',
    plain: 'Day-to-day care: health, safe sleeping, safer eating, medicines, accidents, ratios and how well children are known and looked after.' },
  { key: 'leadership_governance', ref: 'EY26-LG', label: 'Leadership and governance', short: 'Leadership', icon: '🧭', grade_type: 'five',
    plain: 'Whether leaders know the setting’s strengths and weaknesses, meet the EYFS, develop and look after staff, and work with parents.' },
];

/* ── the archived 2019 areas ───────────────────────────────────────────────── */
// ref codes are the b356 seed's own (safeguarding, quality_of_education, …) so the old rows line up.
const AREAS_2019 = [
  { key: 'quality_of_education',      ref: 'quality_of_education', label: 'Quality of education',      icon: '📚', became: ['curriculum_teaching', 'achievement'] },
  { key: 'behaviour_and_attitudes',   ref: 'behaviour_attitudes', label: 'Behaviour and attitudes',   icon: '🧸', became: ['behaviour_routines'] },
  { key: 'personal_development',      ref: 'personal_development', label: 'Personal development',      icon: '🌱', became: ['welfare_wellbeing', 'inclusion'] },
  { key: 'leadership_and_management', ref: 'leadership_management', label: 'Leadership and management', icon: '🧭', became: ['leadership_governance'] },
  { key: 'safeguarding',              ref: 'safeguarding', label: 'Safeguarding',              icon: '🛡️', became: ['safeguarding'] },
  { key: 'overall_effectiveness',     ref: 'overall_effectiveness', label: 'Overall effectiveness',     icon: '⭐', became: [] },
];

/* ── grading guidance: DATA WITH A DATE ────────────────────────────────────── */
const GUIDANCE_2026 = {
  approach: 'secure_fit',
  as_at: 'June 2026 toolkit (v2.0); operating guide updated 28 August 2026',
  one_line: 'Secure fit: a grade is given only when every standard for it is reached. Start at expected standard, then ask whether every strong standard is reached too.',
  steps: [
    { n: 1, q: 'Does the setting reach all expected grading standards for this area?', no: 'Below expected: needs attention, or urgent improvement where children are significantly affected.', yes: 'Go to step 2.' },
    { n: 2, q: 'Does the setting also reach all the strong grading standards?', no: 'Expected standard.', yes: 'Go to step 3.' },
    { n: 3, q: 'Is there clear evidence of the standards that define ‘exceptional’ practice?', no: 'Strong standard.', yes: 'Exceptional.' },
  ],
  quotes: [
    { text: 'Some minor inconsistencies may lead to priorities for improvement but do not lower the grade.', source: 'Early years inspection operating guide (updated 28 August 2026)' },
  ],
  source_url: 'https://www.gov.uk/government/publications/early-years-inspection-toolkit-operating-guide-and-information/early-years-inspection-operating-guide-for-inspectors-for-use-from-september-2026',
  // What changes next. Shown on every self-evaluation screen until the new guidance is out.
  change_ahead: {
    announced: '2026-12-10',
    notice: 'Guidance as at the June 2026 toolkit. Ofsted changes this in January 2027.',
    detail: 'Ofsted announced on 10 December 2026 that early years grading moves "from an emphasis on secure fit to secure judgement, from January 2027", and that toolkits will be streamlined from September 2027. The detailed guidance is not published yet, so Wren still shows the secure fit steps.',
    source_url: 'https://www.gov.uk/government/news/changes-to-early-years-further-education-and-skills-independent-schools-and-initial-teacher-education-inspections',
  },
  // What Ofsted says about self-evaluation: the design rule of the whole module.
  self_evaluation: [
    'We do not expect providers to have completed any formal self-evaluation using the toolkit. Leaders will not be at a disadvantage if they do not have a written self-evaluation.',
    'We do not expect leaders to produce written evidence to support each standard in each evaluation area.',
    'We do not grade individual staff or activities.',
  ],
  self_evaluation_source: 'Early years inspection information (for use from September 2026)',
  self_evaluation_url: 'https://www.gov.uk/government/publications/early-years-inspection-toolkit-operating-guide-and-information/early-years-inspection-information-for-use-from-september-2026',
};

/* ── funding risk (DfE early education and childcare guidance, from 1 April 2026) ──────────── */
const FUNDING_RISK = {
  source: 'DfE, Early education and childcare (statutory guidance for local authorities), valid from 1 April 2026',
  source_url: 'https://www.gov.uk/government/publications/early-education-and-childcare--2/early-education-and-childcare-valid-from-1-april-2026',
  rules: [
    { area: 'safeguarding', grades: ['not_met'], who: 'all funded children',
      text: 'Safeguarding “not met”: the local authority withdraws funding.' },
    { area: 'leadership_governance', grades: ['urgent_improvement'], who: 'all funded children',
      text: 'Leadership and governance “urgent improvement”: the local authority withdraws funding.' },
    { area: 'leadership_governance', grades: ['needs_attention'], who: 'funded 2-year-olds',
      text: 'Leadership and governance “needs attention”: funding for 2-year-olds is at risk.' },
  ],
};

function loadToolkit(file) {
  try { return require(path.join(__dirname, '..', 'content', 'ofsted', file)); }
  catch (e) { return { source: null, areas: {} }; }
}

const VERSIONS = {
  'ey-2026-06': {
    version: 'ey-2026-06', label: 'Renewed framework (toolkit v2.0, June 2026)', status: 'current',
    in_use_from: '2026-09-01', toolkit_file: 'ey-toolkit-2026-06.json',
    checked: { on: '2026-12-18', found: 'No toolkit newer than v2.0 (June 2026) on gov.uk. The August 2026 update changed the operating guide and the inspection information only.' },
    areas: AREAS_2026, grades: GRADES_2026, safeguarding_grades: SAFEGUARDING_GRADES,
    guidance: GUIDANCE_2026, funding_risk: FUNDING_RISK, overall_grade: false,
  },
  'ey-2019': {
    version: 'ey-2019', label: 'Education inspection framework 2019 (archived)', status: 'archived',
    in_use_from: '2019-09-01', retired_on: '2025-11-10', toolkit_file: null,
    areas: AREAS_2019,
    grades: ['Outstanding', 'Good', 'Requires improvement', 'Inadequate'].map((l, i) => ({ key: l.toLowerCase().replace(/ /g, '_'), label: l, order: 4 - i })),
    guidance: null, funding_risk: null, overall_grade: true,
  },
};

/** The framework for a version (default: current), with Ofsted's own text attached per area. */
function framework(version) {
  const v = VERSIONS[version || CURRENT];
  if (!v) return null;
  const tk = v.toolkit_file ? loadToolkit(v.toolkit_file) : { source: null, areas: {} };
  return Object.assign({}, v, {
    toolkit_source: tk.source || null,
    areas: v.areas.map((a, i) => Object.assign({ sort_order: i + 1 }, a, { toolkit: tk.areas[a.key] || null })),
  });
}
const areas = version => (framework(version) || { areas: [] }).areas;
const area = (key, version) => areas(version).find(a => a.key === key || a.ref === key) || null;
const areaKeys = version => areas(version).map(a => a.key);
function gradesFor(areaKey, version) {
  const f = VERSIONS[version || CURRENT]; const a = area(areaKey, version);
  if (!f || !a) return [];
  return a.grade_type === 'met' ? f.safeguarding_grades : f.grades;
}
const grade = (areaKey, gradeKey, version) => gradesFor(areaKey, version).find(g => g.key === gradeKey) || null;

/** Funding-risk flags raised by a set of leader grades: { area_key: grade_key }. */
function fundingRisks(gradesByArea, version) {
  const f = VERSIONS[version || CURRENT];
  if (!f || !f.funding_risk) return [];
  return f.funding_risk.rules
    .filter(r => r.grades.includes((gradesByArea || {})[r.area]))
    .map(r => Object.assign({ source: f.funding_risk.source, source_url: f.funding_risk.source_url }, r));
}

/* ── where each report-card metric sits under the renewed areas ────────────── */
// The report card's 30 metrics were filed under the 2019 domains. Same computations, new homes.
const METRIC_AREA = {
  // curriculum and teaching
  qe_obs_volume: 'curriculum_teaching', qe_obs_next_steps: 'curriculum_teaching', qe_framework_linked: 'curriculum_teaching',
  qe_planning: 'curriculum_teaching', qe_next_steps_actioned: 'curriculum_teaching',
  // achievement
  qe_framework_coverage: 'achievement',
  // inclusion
  qe_obs_coverage: 'inclusion', pd_sen_reviews: 'inclusion', pd_sen_register_current: 'inclusion',
  // behaviour, attitudes and establishing routines
  ba_attendance_rate: 'behaviour_routines', ba_register_completeness: 'behaviour_routines',
  ba_key_person: 'behaviour_routines', ba_settling: 'behaviour_routines',
  // children's welfare and wellbeing
  lm_paediatric_first_aid: 'welfare_wellbeing', lm_risk_assessments: 'welfare_wellbeing', lm_ratio_compliance: 'welfare_wellbeing',
  lm_headcount_completion: 'welfare_wellbeing', lm_offratio_accounted: 'welfare_wellbeing', lm_incident_followup: 'welfare_wellbeing',
  // leadership and governance
  pd_cpd_completion: 'leadership_governance', pd_knowledge_quiz: 'leadership_governance', pd_knowledge_checks: 'leadership_governance',
  lm_supervisions: 'leadership_governance', lm_policy_reviews: 'leadership_governance', lm_ofsted_notifications: 'leadership_governance',
  lm_setting_incident_learning: 'leadership_governance', lm_rtw_current: 'leadership_governance',
  // safeguarding
  lm_safeguarding_training: 'safeguarding', lm_dbs_current: 'safeguarding',
};
/** 2019 domain → the renewed area it mostly became (for reading old snapshots). */
const LEGACY_DOMAIN = {
  quality_of_education: 'curriculum_teaching', behaviour_and_attitudes: 'behaviour_routines',
  personal_development: 'welfare_wellbeing', leadership_and_management: 'leadership_governance',
};

module.exports = {
  CURRENT, VERSIONS, framework, areas, area, areaKeys, gradesFor, grade, fundingRisks,
  METRIC_AREA, LEGACY_DOMAIN, GUIDANCE_2026, FUNDING_RISK,
};
