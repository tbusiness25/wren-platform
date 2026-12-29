'use strict';


const { CATEGORIES } = require('./notification-categories');

// tone drives the row tint on the centre + the dropdown. Never colour alone —
// every tone also carries a label/icon (see sections/notifications.html).
//   critical → red     (safeguarding, severe incident)
//   warn     → amber   (money owed, ratio/headcount, overdue)
//   info     → blue    (system, product-ish, reports)
//   neutral  → default surface
const TABS = [
  { key: 'all',           label: 'All',                icon: '🔔', tone: 'neutral' },
  { key: 'safeguarding',  label: 'Safeguarding',       icon: '🛡️', tone: 'critical' },
  { key: 'accidents',     label: 'Accidents & incidents', icon: '🚑', tone: 'warn' },   // acc-tab-20261103
  { key: 'enquiries',     label: 'Enquiries',          icon: '📩', tone: 'neutral' },
  { key: 'forms',         label: 'Registration & Forms', icon: '📝', tone: 'neutral' },
  { key: 'payments',      label: 'Payments',           icon: '💷', tone: 'warn' },
  { key: 'absence',       label: 'Absence',            icon: '🌡️', tone: 'warn' },
  { key: 'children',      label: 'Children & Learning', icon: '👶', tone: 'neutral' },
  { key: 'staff',         label: 'Staff & Rota',       icon: '👥', tone: 'neutral' },
  { key: 'messages',      label: 'Messages',           icon: '💬', tone: 'neutral' },
  { key: 'system',        label: 'Warnings & System',  icon: '⚠️', tone: 'info' },
];

const TAB_KEYS = TABS.map(t => t.key);
const TAB_BY_KEY = Object.fromEntries(TABS.map(t => [t.key, t]));

/**
 * Explicit category → tab. Left-hand side is every category observed firing in
 * wren, wren_dev or the source tree, plus the rest of the CATEGORIES catalog.
 */
const CATEGORY_TAB = {
  // ── Safeguarding — deliberately TIGHT. This tab is the one a manager opens
  // in a hurry; padding it with routine child admin would defeat the point.
  safeguarding_logged: 'safeguarding',
  safeguarding_assigned: 'safeguarding',
  safeguarding: 'safeguarding',
  sen_flag: 'safeguarding',

  incident_severe: 'accidents',
  incident_reported: 'accidents',
  incident: 'accidents',
  accident: 'accidents',

  // ── Enquiries / new business
  enquiry: 'enquiries',
  'waiting-list': 'enquiries',
  waiting_list: 'enquiries',
  viewing_booked: 'enquiries',
  booking: 'enquiries',
  recruit_application: 'enquiries',
  call_escalated: 'enquiries',
  // b552 (2026-11-04) — Wren Phone. 'messages' rather than 'enquiries': a
  // voicemail is most often an existing family (running late, an absence, a
  // collection change), not somebody enquiring about a place. call_escalated
  // above stays on enquiries because that one IS James handing over a caller.
  phone_voicemail: 'messages',
  phone_missed_calls: 'messages',

  // ── Registration & forms — anything a parent or applicant SUBMITS
  funding_declaration_signed: 'forms',
  funding_decision: 'forms',
  funding: 'forms',
  parent_change_request: 'forms',
  parent_app_feedback: 'forms',
  bug_report: 'forms',
  report_fixed: 'forms',
  contract_action_required: 'forms',
  parent_permission: 'forms',
  permission_slip: 'forms',
  trip_consent: 'forms',   // 28 Dec 2026

  // ── Payments
  payment_received: 'payments',
  payment_overdue: 'payments',
  payment: 'payments',
  invoice: 'payments',
  finance: 'payments',
  funding_receipt_short: 'payments',   // b524 — money owed to us that did not arrive

  // ── Absence — staff and children alike; it is the same question ("who is
  // not here today") whichever side it came from.
  staff_sick: 'absence',
  staff_sick_priority: 'absence',   // b703
  staff_cover_fyi: 'absence',       // b770
  staff_late: 'absence',
  staff_absent_unauthorised: 'absence',
  parent_reported_absence: 'absence',
  infection_reported: 'absence', infection_changed: 'absence', infection_notice_published: 'absence', infection_hpt_threshold: 'absence', infection_notifiable: 'absence', infection_notice: 'absence',   // b719
  absence: 'absence',
  toil_used: 'absence',

  // ── Children & learning — the room floor's own routine
  child_arrived: 'children',
  child_departed: 'children',
  collection: 'children',
  final_check: 'children',
  medicine: 'children',
  medicine_given: 'children',
  medicine_due: 'children',
  room_move: 'children',
  observation_pending_review: 'children',
  observation_returned: 'children',
  observation_published: 'children',
  observation_comment: 'children',   // b606
  report_shared: 'children',
  form_needs_signature: 'forms',   // b343 — parent-directed: a form is waiting for a parent's signature
  termly_update_due: 'children',
  termly_update_summary: 'children',
  termly_review_due: 'children',
  termly_plan_evaluation_due: 'children',
  termly_next_steps_due: 'children',   // b277
  termly_update_report: 'children',    // b277
  area_contribution_due: 'children',
  first_words: 'children',

  // ── Staff & rota — the HR/CPD side
  course_completed: 'staff',
  inset_feedback: 'staff',   // inset-20261026 — a colleague's comment on the INSET agenda
  inset_agenda: 'staff',     // inset-20261026 — "the INSET agenda is ready"
  course_due: 'staff',
  knowledge_check_due: 'staff',
  supervision_due: 'staff',
  supervision_scheduled: 'staff',
  dbs_expiring: 'staff',
  compliance_expiry: 'staff',
  compliance: 'staff',
  policy: 'staff',
  sign_off_reminder: 'staff',   // b676
  rota_published: 'staff',
  rota_changed: 'staff',        // b712
  rota_publish_due: 'staff',    // b712 — to the rota approver
  rota_open_shift: 'staff',
  rota_shift_claimed: 'staff',
  staff_clock_forgot_in: 'staff',
  staff_clock_forgot_out: 'staff',
  offratio_account_due: 'staff',
  celebration_dayb4_reminder: 'staff',

  // ── Messages
  parent_message_received: 'messages',
  parent_message_urgent: 'messages',
  message_received: 'messages',
  staff_message: 'messages',        // b713
  staff_announcement: 'messages',   // b713
  message: 'messages',
  email_gateway_pending: 'messages',
  email_gateway_reply: 'messages',
  email_gateway_result: 'messages',
  gmail: 'messages',

  framework_effective: 'system',
  policy_must_change: 'system',
  legislation_change: 'system',

  room_ratio_breach: 'system',
  headcount_due: 'system',
  headcount_missed: 'system',
  doorbell_pressed: 'system',
  system_critical: 'system',
  system: 'system',
  task_assigned: 'system',
  task_due: 'system',
  task_overdue: 'system',
  task_nudge: 'system',
  briefing_ready: 'system',
  task_escalated: 'system',
  task_reminder: 'system',
  ai_reminder: 'system',
  event_reminder: 'system',
  calendar: 'system',
  reports: 'system',
  report_card_monthly: 'system',
  owner_digest_monthly: 'system',
  automation: 'system',
  repair: 'system',
  'action-plan': 'system',
  test_notification: 'system',
  test_webpush: 'system',
  verification_test: 'system',
};

/**
 * Prefix rules for categories nobody has mapped yet. A new category added by a
 * future build must still land SOMEWHERE — silently dropping it from every tab
 * is how a notification goes missing without anyone noticing.
 */
const PREFIX_RULES = [
  [/^safeguard/,                        'safeguarding'],
  [/^(incident|accident)/,              'accidents'],   // acc-tab-20261103 (was 'safeguarding')
  [/(^|_)(payment|invoice|billing)/,    'payments'],
  [/(^|_)absen/,                        'absence'],
  [/(^|_)messag/,                       'messages'],
  [/^email_gateway/,                    'messages'],
  [/(^|_)enquir/,                       'enquiries'],
  [/^observation/,                      'children'],
  [/^termly/,                           'children'],
  [/^medicine/,                         'children'],
  [/^(course|supervision|rota|staff)/,  'staff'],
  [/(^|_)task/,                         'system'],
];

/** Which tab does this category belong on? Unknown categories → 'system'. */
function tabForCategory(category) {
  const key = String(category || '').trim();
  if (CATEGORY_TAB[key]) return CATEGORY_TAB[key];
  for (const [re, tab] of PREFIX_RULES) if (re.test(key)) return tab;
  return 'system';
}

/** Categories this tab collects. 'all' returns null (meaning "do not filter"). */
function categoriesForTab(tab) {
  if (!tab || tab === 'all') return null;
  if (!TAB_BY_KEY[tab]) return null;
  return Object.keys(CATEGORY_TAB).filter(k => CATEGORY_TAB[k] === tab);
}

/**
 * A tab's tone is the default for its rows, but some categories are plainly good
 * news sitting in an otherwise anxious tab — "Payment received" tinted amber and
 * labelled "Attention" reads as a problem when it is the opposite. These pin the
 * row tone regardless of the tab, unless priority/urgency overrides upward.
 */
const CATEGORY_TONE = {
  payment_received:            'neutral',
  funding_declaration_signed:  'neutral',
  course_completed:            'neutral',
  rota_shift_claimed:          'neutral',
  observation_published:       'neutral',
  observation_comment:         'neutral',   // b606
  report_shared:               'neutral',
  form_needs_signature:        'neutral',
  report_fixed:                'neutral',
  payment_overdue:             'warn',
};

/**
 * Row tint. `priority` is the notifications column ('low'|'normal'|'high'|
 * 'urgent'); `urgent` on the catalog entry is the category's own severity.
 * Safeguarding always wins — it must never be tinted as routine.
 */
function toneFor(category, priority) {
  const tab = tabForCategory(category);
  if (tab === 'safeguarding') return 'critical';
  if (priority === 'urgent') return 'critical';
  if (CATEGORIES[category] && CATEGORIES[category].urgent) return 'critical';
  if (priority === 'high') return 'warn';
  if (CATEGORY_TONE[category]) return CATEGORY_TONE[category];
  const t = TAB_BY_KEY[tab];
  return (t && t.tone) || 'neutral';
}

/** True for the categories "Dismiss all" must not silently clear. */
function needsDismissConfirm(category) {
  return tabForCategory(category) === 'safeguarding';
}

/** Human label for a raw category, falling back to a de-underscored word. */
function labelForCategory(category) {
  if (CATEGORIES[category] && CATEGORIES[category].label) return CATEGORIES[category].label;
  return String(category || '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());
}

const SEED_CATEGORIES = [
  'absence_request', 'absence_approved', 'absence_declined', 'absence_reminder',
  'rota_published', 'rota_changed', 'rota_publish_due', 'rota_open_shift', 'rota_shift_claimed',
  'shift_reminder', 'shift_swap',
  'staff_clock_forgot_in', 'staff_clock_forgot_out',
  'training_due', 'training_expiring', 'cpd_due', 'course_due', 'course_completed',
  'knowledge_check_due',
  'supervision_due', 'supervision_scheduled', 'probation_due', 'appraisal_due',
  'dbs_expiring', 'compliance_expiry',
  'policy', 'policy_signature_due',
  // b676: "you have N documents to read and sign". A count and nothing else, so it is safe on Seed.
  'sign_off_reminder',
  'staff_celebration', 'celebration_dayb4_reminder', 'staff_notice_newsletter',
  'briefing_ready', 'reading_corner_digest',
  'inset_agenda', 'inset_feedback',
  // b713: "New message from <colleague>" / "Announcement from <colleague>". A name of a member of staff, nothing else.
  'staff_message', 'staff_announcement',
  'hr_warning_stage_reached', 'repair',
  'system', 'test_notification', 'test_webpush',
  // b770 (Staff cover): the absence lead is told on their own phone, which may only have Seed installed.
  // staff_sick_priority = "X is off Monday: cover plan ready" (b751/b770: a colleague's name, dates, times and
  // rooms) or the b703 absence-call alert (its own words, no name). staff_cover_fyi = "X is off today: no cover
  // needed", plus counts. Neither can carry the reason for an absence, a child's name or a parent's: the reason
  // category and note live only on absence_cover_plans and are never put in a notification
  // (src/routes/absence-line.js). The link opens Roost, where the lead signs in as usual.
  'staff_sick_priority', 'staff_cover_fyi',
  // b705: a merged summary. Kind names and counts only; what went into it is filtered again when it is opened on Seed.
  'notify_digest',
];
const _SEED_SET = new Set(SEED_CATEGORIES);
/** May this category be shown on Seed (the HR app)? Unknown → no. */
function seedAllows(category) { return _SEED_SET.has(String(category || '')); }

module.exports = {
  TABS, TAB_KEYS, TAB_BY_KEY, CATEGORY_TAB, CATEGORY_TONE,
  tabForCategory, categoriesForTab, toneFor, needsDismissConfirm, labelForCategory,
  SEED_CATEGORIES, seedAllows,
};
