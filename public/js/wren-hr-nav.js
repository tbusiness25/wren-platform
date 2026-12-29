(function () {
  'use strict';

  /* ── Roles ────────────────────────────────────────────────────────────────
   * The three lists NAV_MPA uses on every MPA edition. Anything else resolves
   * through navMpaRoleList's alias map (deputy / admin / headteacher ->
   * manager, room-leader -> room_leader) or falls back to practitioner. */
  var MANAGER_ROLES  = 'manager,deputy_manager,admin,headteacher,business_manager';
  var ROOMLEAD_ROLES = MANAGER_ROLES + ',room_leader';

  /* ── Groups, in the order they appear under More ──────────────────────────
   * `tab` marks the two groups that are also bottom-tab destinations, so the
   * Documents tab and the More page cannot drift apart. */
  var GROUPS = [
    { key: 'g-my-time',    label: 'My time',           slug: 'my-time',    icon: '⏰',
      blurb: 'Holiday, hours, shifts, overtime and TOIL' },
    { key: 'g-documents',  label: 'Documents',         slug: 'documents',  icon: '📄',
      blurb: 'Policies, the handbook, and anything waiting for your signature', tab: 'documents' },
    { key: 'g-development',label: 'Development',       slug: 'development',icon: '🎓',
      blurb: 'CPD, supervisions and induction' },
    { key: 'g-wellbeing',  label: 'Wellbeing & surveys', slug: 'wellbeing', icon: '💚',
      blurb: 'Your monthly check-in, and having your say' },
    { key: 'g-nursery',    label: 'Nursery',           slug: 'nursery',    icon: '🏠',
      blurb: 'What is on, what has been said, and what needs fixing' },
    { key: 'g-team',       label: 'Team',              slug: 'team',       icon: '👥',
      blurb: 'Approvals, the rota and everyone’s records', role: MANAGER_ROLES },
    /* Its own group, NOT inside Team, and with NO role gate. b512's whole point
       is that an office manager may hold no manager role, so the server's
       allow-list (ladn.settings away_assistant_office_manager_ids) is the only
       list: the row ships hidden and is revealed when GET
       /api/away-assistant/access says yes. The pre-b525 more.html had this as
       a separate section for exactly this reason — filing it under Team took it
       away from practitioners, which scripts/b525-verify-hr-nav.js caught. */
    { key: 'g-away',       label: 'When the owner’s away',  slug: 'away',       icon: '🕊️',
      blurb: 'What to do while he is out' },
    { key: 'g-me',         label: 'Me',                slug: 'me',         icon: '👤',
      blurb: 'Your details, your sign-in and how Wren looks' },
    { key: 'g-help',       label: 'Help',              slug: 'help',       icon: '❓',
      blurb: 'The staff guide, and telling us something is wrong' },
  ];

  /* ── Every destination, in page order within its group ───────────────────
   * key      — the _mpaKey() of the href, so ladn.nav_layout rows line up
   * role     — null = everyone; otherwise a comma list of staff.role values
   * gate     — a named runtime gate the page applies on top of `role`
   *            ('away-api' = reveal only when GET /api/away-assistant/access says yes)
   * action   — a button rather than a link; the More page wires it by id
   * tabOnly  — reached from a bottom tab, listed here so the matrix can see it
   */
  var ITEMS = [
    /* b711 (3 Dec 2026): "what am I owed?" — holiday and bank-holiday hours, TOIL, rota hours, contract, documents. */
    { group: 'g-me', key: 'p-my-hr', label: 'My HR', href: '/my-hr.html', icon: 'person', fallback: '🧾', role: null, gate: 'my-hr-api',   // rc8: hidden until My HR is switched on
      blurb: 'What am I owed? Holiday, hours, contract and documents' },

    /* b705 (4 Dec 2026): my notifications. ADDED; nothing above or below moved. */
    { group: 'g-me', key: 'p-my-notifications', label: 'My notifications', href: '/my-notifications.html', icon: 'bell', fallback: '🎚️', role: null,
      blurb: 'What reaches you, how and when' },

    /* b703 (3 Dec 2026): the sickness line. ADDED; nothing above or below moved. */
    { group: 'g-my-time', key: 'p-being-off-sick', label: 'Being off sick', href: '/being-off-sick.html',
      icon: 'heart', fallback: '🤒', role: null,
      blurb: 'How to ring in, your sickness calls and your return-to-work form' },
    /* b770 (18 Dec 2026): Staff cover. "Report that I'm off" without phoning. ADDED; nothing above or below moved. */
    { group: 'g-my-time', key: 'p-im-off', label: "Report that I'm off", href: '/im-off.html',
      icon: 'calendar', fallback: '🙋', role: null,
      blurb: 'Tell the nursery you will not be in: unwell, family or something else' },
    /* b774 (20 Dec 2026): my own absence-line code, for ringing James. ADDED; nothing moved. */
    { group: 'g-my-time', key: 'p-my-absence-code', label: 'My absence line code', href: '/my-absence-code.html',
      icon: 'key', fallback: '🔑', role: null,
      blurb: 'The code James asks for when you ring in to say you are off' },
    { group: 'g-help', key: 'p-absence-help', label: 'Staff absence: where things are', href: '/absence-help.html',
      icon: 'map', fallback: '🧭', role: null,
      blurb: 'The policy, ringing in, your record and your forms' },
    { group: 'g-team', key: 'p-absence-alert', label: 'Absence calls', href: '/absence-alert.html',
      icon: 'clock', fallback: '📟', role: MANAGER_ROLES,
      blurb: 'Somebody has rung in sick: say you have got this' },
    /* b719 (8 Dec 2026): children's infectious illnesses, read only. ADDED; nothing above or below moved. */
    { group: 'g-nursery', key: 'p-illnesses', label: 'Illnesses at nursery', href: '/illnesses.html',
      icon: 'heart', fallback: '🌡️', role: null,
      blurb: 'What is going round, what to watch for, and who is due back' },
    { group: 'g-nursery', key: 'p-illness-rules', label: 'When a child can come back', href: '/illness-rules.html',
      icon: 'map', fallback: '📋', role: null,
      blurb: 'The list of illnesses and how long a child stays at home' },

    /* ── My time ─────────────────────────────────────────────────────────── */
    { group: 'g-my-time', key: 'p-my-absences', label: 'My Holiday & Absence', href: '/my-absences.html',
      icon: 'palm', fallback: '🏖️', role: null,
      blurb: 'Your allowance, what you have booked, and the form to book more' },
    /* b675 (30 Nov 2026): what staff used to look up in BrightHR, on one page and for themselves only. */
    { group: 'g-my-time', key: 'p-my-time', label: 'My Record: absence, TOIL, shifts', href: '/my-time.html',
      icon: 'clock', fallback: '🗂️', role: null,
      blurb: 'Your absence history, holiday and TOIL left, your own shifts and your working pattern' },
    { group: 'g-my-time', key: 'p-absences', label: 'Team Absence Calendar', href: '/absences.html',
      icon: 'calendar', fallback: '🗓️', role: null,
      blurb: 'Who is off, and when — names and dates only' },
    { group: 'g-my-time', key: 'p-my-shifts', label: 'My Shifts', href: '/my-shifts.html',
      icon: 'calendar', fallback: '📆', role: null,
      blurb: 'The published rota, and any shift going spare' },
    { group: 'g-my-time', key: 'p-my-clock', label: 'My Hours', href: '/my-clock.html',
      icon: 'clock', fallback: '⏰', role: null,
      blurb: 'Every tap in and out, and the week’s worked time' },
    // b680 (2026-12-01) — a person's own fob taps on the room readers and the door. Additive.
    { group: 'g-my-time', key: 'p-my-taps', label: 'My Fob Taps', href: '/my-taps.html',
      icon: 'clock', fallback: '🏷️', role: null,
      blurb: 'Each time you tapped into or out of a room' },
    { group: 'g-my-time', key: 'p-my-overtime', label: 'My Overtime', href: '/my-overtime.html',
      icon: 'clock', fallback: '⏱️', role: null,
      blurb: 'Hours claimed, and where each claim has got to' },
    { group: 'g-my-time', key: 'p-my-toil', label: 'My TOIL', href: '/my-toil.html',
      icon: 'clock', fallback: '⏰', role: null,
      blurb: 'Time owed back to you, and what you have spent' },
    { group: 'g-my-time', key: 'p-my-leave-weights', label: 'My Leave Weights', href: '/my-leave-weights.html',
      icon: 'scale', fallback: '⚖️', role: null,
      blurb: 'Which weeks you would rather not be off' },

    /* ── Documents (also the Documents tab) ──────────────────────────────── */
    { group: 'g-documents', key: 'p-policies', label: 'Policies to Sign', href: '/policies.html',
      icon: 'document', fallback: '📄', role: null,
      blurb: 'The policies you are asked to read and sign' },
    { group: 'g-documents', key: 'p-handbook', label: 'Employee Handbook', href: '/handbook.html',
      icon: 'book', fallback: '📕', role: null,
      blurb: 'The rules, searchable' },
    { group: 'g-documents', key: 'p-my-documents', label: 'Documents to Sign', href: '/my-documents.html',
      icon: 'document', fallback: '✍️', role: null,
      blurb: 'Contracts and letters waiting for your signature' },
    { group: 'g-documents', key: 'p-library', label: 'Reading Room', href: '/library.html',
      icon: 'book', fallback: '📖', role: null,
      blurb: 'Everything filed: policies, training, articles' },

    /* ── Development ─────────────────────────────────────────────────────── */
    { group: 'g-development', key: 'p-my-cpd', label: 'My CPD', href: '/my-cpd.html',
      icon: 'graduation-cap', fallback: '🎓', role: null,
      blurb: 'Courses done, courses due' },
    { group: 'g-development', key: 'p-cpd-catalogue', label: 'Ealing Training', href: '/cpd-catalogue.html',
      icon: 'map', fallback: '🏫', role: null,
      blurb: 'What the borough is running, and how to get on it' },
    /* seed-gdpr-20261030 — the deep-dive CPD programme (b262), the same page Nest has.
       Everyone. ADDED; nothing above moved. */
    { group: 'g-development', key: 'p-deep-dive', label: 'Deep Dive', href: '/deep-dive.html',
      icon: 'compass', fallback: '🧭', role: null,
      blurb: 'This half-term’s theme and this week’s 15-minute read' },
    /* planning-seed-20261030 — each room's published half-term plans (Baby Room, Pre-school),
       readable in the holidays too, with a tab per half-term topic. Everyone. ADDED; nothing above moved. */
    { group: 'g-development', key: 'p-room-planning', label: 'Room Planning', href: '/room-planning.html',
      icon: 'calendar', fallback: '📋', role: null,
      blurb: 'What each room is doing, half-term by half-term' },
    /* seed-gdpr-20261030 — the INSET room reflection workbooks, also linked from the
       INSET agenda (section 9). Everyone. ADDED; nothing above moved. */
    { group: 'g-development', key: 'p-inset-workbook-html-room-baby', label: 'Baby Room Reflective Workbook', href: '/inset-workbook.html?room=baby',
      icon: 'checklist', fallback: '🍼', role: null,
      blurb: 'The room reflective practice pack — saves on your phone as you go' },
    { group: 'g-development', key: 'p-inset-workbook-html-room-preschool', label: 'Pre-school Reflective Workbook', href: '/inset-workbook.html?room=preschool',
      icon: 'checklist', fallback: '🎨', role: null,
      blurb: 'The room reflective practice pack — saves on your phone as you go' },
    { group: 'g-development', key: 'p-my-supervisions', label: 'My Supervisions', href: '/my-supervisions.html',
      icon: 'handshake', fallback: '🤝', role: null,
      blurb: 'Your one-to-ones and the targets from them' },
    { group: 'g-development', key: 'p-my-tasks', label: 'My Action Plan', href: '/my-tasks.html',
      icon: 'checklist', fallback: '✅', role: null,
      blurb: 'What is on your list, and what is overdue' },
    { group: 'g-development', key: 'p-my-induction', label: 'My Induction', href: '/my-induction.html',
      icon: 'sprout', fallback: '🌱', role: null,
      blurb: 'Your first weeks, step by step' },
    { group: 'g-development', key: 'p-my-apprenticeship', label: 'My Apprenticeship', href: '/my-apprenticeship.html',
      icon: 'milestone', fallback: '🎓', role: 'apprentice,' + MANAGER_ROLES,
      blurb: 'Off-the-job hours, if you are on a programme' },
    { group: 'g-development', key: 'p-cpd-ai-creator', label: 'AI CPD Creator', href: '/cpd/ai-creator.html',
      icon: 'graduation-cap', fallback: '✨', role: MANAGER_ROLES,
      blurb: 'Write a course from a prompt' },
    { group: 'g-development', key: 'p-inset', label: 'INSET Day Agenda', href: '/inset.html',
      icon: 'checklist', fallback: '🗒️', role: null,
      blurb: 'Read the agenda, and send the owner your thoughts' },
    { group: 'g-development', key: 'p-room-meetings', label: 'Room Meetings', href: '/room-meetings.html',
      icon: 'handshake', fallback: '🗣️', role: null,
      blurb: 'Your room’s meetings, minutes and actions' },

    /* ── Wellbeing & surveys ─────────────────────────────────────────────── */
    { group: 'g-wellbeing', key: 'p-my-wellbeing', label: 'My Wellbeing', href: '/my-wellbeing.html',
      icon: 'heart', fallback: '💚', role: null,
      blurb: 'Your monthly check-in — private to you' },
    { group: 'g-wellbeing', key: 'p-my-surveys', label: 'My Surveys', href: '/my-surveys.html',
      icon: 'document-chart', fallback: '📝', role: null,
      blurb: 'Open surveys, answered anonymously' },

    /* ── Nursery ─────────────────────────────────────────────────────────── */
    /* b518's calendar and b503's briefings were declared ONLY in the dead
       NAV_MPA.hr, so neither was reachable from the live menu. Added here. */
    { group: 'g-nursery', key: 'p-calendar', label: 'Events & Calendar', href: '/calendar.html',
      icon: 'calendar', fallback: '📅', role: null,
      blurb: 'What is on at the nursery, read-only' },
    { group: 'g-nursery', key: 'p-briefings', label: 'Briefings', href: '/briefings.html',
      icon: 'broadcast', fallback: '📰', role: ROOMLEAD_ROLES,
      blurb: 'The day’s briefing for the team' },
    { group: 'g-nursery', key: 'p-messages', label: 'Messages', href: '/messages.html',
      icon: 'message', fallback: '💬', role: null,
      blurb: 'Your threads with the office' },
    // b583 (2026-11-11) — the staff noticeboard, open to everyone (posting is
    // server-gated, manager/deputy_manager/admin only). Replaces the staff
    // newsletter email; see src/routes/staff-noticeboard.js.
    { group: 'g-nursery', key: 'p-noticeboard', label: 'Staff Noticeboard', href: '/noticeboard.html',
      icon: 'pin', fallback: '📌', role: null,
      blurb: 'What the office wants the team to know' },
    { group: 'g-nursery', key: 'p-ealing-partnership', label: 'Ealing EY Partnership', href: '/ealing-partnership.html',
      icon: 'handshake', fallback: '🏛️', role: null,
      blurb: 'The borough’s board for early years settings' },
    { group: 'g-nursery', key: 'p-repairs', label: 'Repairs & Maintenance', href: '/repairs.html',
      icon: 'wrench', fallback: '🔧', role: ROOMLEAD_ROLES,
      blurb: 'Report something broken, or close one off' },

    /* ── Team (managers) ─────────────────────────────────────────────────── */
    { group: 'g-team', key: 'p-absence-mgmt', label: 'Absence Approval', href: '/absence-mgmt.html',
      icon: 'palm', fallback: '🏖️', role: MANAGER_ROLES,
      blurb: 'Requests waiting on you' },
    { group: 'g-team', key: 'p-overtime-approval', label: 'Overtime Approval', href: '/overtime-approval.html',
      icon: 'clock', fallback: '🕒', role: MANAGER_ROLES,
      blurb: 'Claims waiting on you' },
    { group: 'g-team', key: 'p-toil', label: 'TOIL Adjustments', href: '/toil.html',
      icon: 'clock', fallback: '⏱️', role: MANAGER_ROLES,
      blurb: 'Add or take back time owed' },
    { group: 'g-team', key: 'p-rota', label: 'Rota', href: '/rota.html',
      icon: 'calendar', fallback: '📅', role: MANAGER_ROLES,
      blurb: 'Build and publish the week' },
    { group: 'g-team', key: 'p-staff', label: 'All Staff', href: '/staff.html',
      icon: 'users', fallback: '👥', role: MANAGER_ROLES,
      blurb: 'The team, and each person’s record' },
    { group: 'g-team', key: 'p-supervisions', label: 'Supervisions', href: '/supervisions.html',
      icon: 'handshake', fallback: '📋', role: MANAGER_ROLES,
      blurb: 'Who is due, and what was agreed' },
    { group: 'g-team', key: 'p-performance', label: 'Performance', href: '/performance.html',
      icon: 'chart-up', fallback: '📈', role: MANAGER_ROLES,
      blurb: 'How the team is doing, by the numbers' },
    { group: 'g-team', key: 'p-warnings', label: 'Attendance Warnings', href: '/warnings.html',
      icon: 'flag-search', fallback: '⚠️', role: MANAGER_ROLES,
      blurb: 'The warning ladder, verbal to final' },
    { group: 'g-team', key: 'p-induction-oversight', label: 'Induction & Onboarding', href: '/induction-oversight.html',
      icon: 'user-plus', fallback: '🌱', role: MANAGER_ROLES,
      blurb: 'New starters, and where each has got to' },
    { group: 'g-team', key: 'p-my-tasks-html-projects-1', label: 'Tasks (incl. action plans)', href: '/my-tasks.html?projects=1',
      icon: 'target', fallback: '🎯', role: MANAGER_ROLES,
      blurb: 'Everybody’s list, and the plans behind it' },
    { group: 'g-team', key: 'p-cpd-matrix', label: 'CPD Matrix', href: '/cpd-matrix.html',
      icon: 'graduation-cap', fallback: '🧩', role: MANAGER_ROLES,
      blurb: 'Who holds which certificate' },
    { group: 'g-team', key: 'p-policies-admin', label: 'Policies Admin', href: '/policies-admin.html',
      icon: 'document', fallback: '🗂️', role: MANAGER_ROLES,
      blurb: 'Publish a policy and chase the signatures' },
    { group: 'g-team', key: 'p-audit', label: 'Audit & Staff Usage', href: '/audit.html',
      icon: 'search', fallback: '🔍', role: MANAGER_ROLES,
      blurb: 'Who did what, and when' },

    { group: 'g-away', key: 'p-away-assistant', label: 'Ask what to do', href: '/away-assistant.html',
      icon: 'help', fallback: '🕊️', role: null, gate: 'away-api',
      blurb: 'The answer the owner would give, while he is out' },

    /* ── Me ──────────────────────────────────────────────────────────────── */
    { group: 'g-me', key: 'p-my-profile', label: 'My Profile', href: '/my-profile.html',
      icon: 'person', fallback: '👤', role: null,
      blurb: 'Your details, and who to ring in an emergency' },
    { group: 'g-me', key: 'p-totp-setup', label: 'Two-step sign-in', href: '/totp-setup.html',
      icon: 'shield-lock', fallback: '🔐', role: null,
      blurb: 'The six-digit code on your phone' },
    { group: 'g-me', key: 'g-appearance', label: 'Appearance', action: 'appearance',
      icon: 'palette', fallback: '🎨', role: null,
      blurb: 'Light or dark, and bigger text' },
    { group: 'g-me', key: 'g-enable-push', label: 'Enable notifications', action: 'enable-push',
      icon: 'bell', fallback: '🔔', role: null,
      blurb: 'Get told on this device' },
    { group: 'g-me', key: 'g-sign-out', label: 'Sign Out', action: 'sign-out',
      icon: 'logout', fallback: '↩', role: null, danger: true },

    /* ── Help ────────────────────────────────────────────────────────────── */
    /* b527 (2026-10-26) — Ask Wren. ADDED at the top of Help, above the staff
       guide, because it is the thing to try first when you are stuck: it reads
       the guide, the policies and the EYFS corpus for you and gives you the
       page. Nothing in this group was removed. On this portal it answers about
       the rota, who is off, our policies and how to use Wren — the child tools
       are absent because the HR allow-list (b491) refuses child data here. */
    /* b684 (2026-12-01): Layout. Every Seed page this person can open on one screen, each a button,
       with a search that knows everyday words. ADDED as the first Help row; nothing removed. */
    { group: 'g-help', key: 'p-layout', label: 'Layout: every page', href: '/layout.html',
      icon: 'grid-plus', fallback: '🗺️', role: null,
      blurb: 'Every page on one screen, and a search that knows everyday words' },
    { group: 'g-help', key: 'p-ask-wren', label: 'Ask Wren', href: '/ask-wren.html',
      icon: 'sparkles', fallback: '✨', role: null,
      blurb: 'Ask a question about your shifts, our policies or how Wren works' },
    { group: 'g-help', key: 'p-guides-staff-guide', label: 'Staff guide', href: '/guides/staff-guide.html',
      icon: 'book', fallback: '📗', role: null,
      blurb: 'How to do the things you do most' },
    /* b692 (2026-12-02): Ideas board. Ideas from the team that everyone can see, add to and vote on, with a
       status from the managers. ADDED above "Report a problem" (that one is for something broken); nothing removed. */
    { group: 'g-help', key: 'p-ideas', label: 'Ideas board', href: '/ideas.html',
      icon: 'sparkles', fallback: '💡', role: null,
      blurb: 'Suggest an idea, and vote for the ones you would like most' },
    { group: 'g-help', key: 'g-report-a-problem', label: 'Report a problem', action: 'report-bug',
      icon: 'bug', fallback: '🐞', role: null,
      blurb: 'Tell us what went wrong' },
  ];

  /* ── The bottom tab bar ──────────────────────────────────────────────────
   * Five slots. `centre: true` is the action slot the app shell already draws
   * for the EY ＋ button, reused here so starting a request is a thumb-reach
   * action in the middle of the bar rather than a buried menu item.
   * `page` matches <meta name="wren-app-page"> so the active tab lights up. */
  var TABS = [
    { key: 't-home',      label: 'Home',      href: '/index.html',      page: 'home',
      icon: 'home',     fallback: '🏠' },
    { key: 't-calendar',  label: 'Calendar',  href: '/my-calendar.html', page: 'my-calendar',
      icon: 'calendar', fallback: '📆',
      /* My Shifts and the team grid are the full views behind this one. */
      alsoActiveOn: ['my-shifts', 'absences', 'calendar'] },
    { key: 't-request',   label: 'Request',   href: '/request.html',    page: 'request',
      icon: 'calendar-plus', fallback: '+', centre: true },
    { key: 't-documents', label: 'Documents', href: '/documents.html',  page: 'documents',
      icon: 'document', fallback: '📄',
      alsoActiveOn: ['policies', 'handbook', 'my-documents', 'library'] },
    { key: 't-more',      label: 'More',      href: '/more.html',       page: 'more',
      icon: null,       fallback: '•••' },
  ];

  var SEED_MERGES = [
    // b686:rows-begin
    // b686:s-timeoff begin — My time off
    { card: "s-timeoff", key: "p-seed-time-off", label: "My time off", href: "/seed/time-off.html", group: "g-me", icon: "palm", fallback: "🏖️", role: null, blurb: "Holiday left, what is booked, who else is off, TOIL and overtime", replaces: ["p-my-absences","p-my-time","p-absences","p-my-overtime","p-my-toil","p-my-leave-weights"] },
    // b686:s-timeoff end
    // b686:s-development begin — My development; INSET and meetings
    { card: "s-development", key: "p-seed-development", label: "My development", href: "/seed/development.html", group: "g-me", icon: "compass", fallback: "🎓", role: null, blurb: "Training, supervisions and targets, induction or apprenticeship", replaces: ["p-my-cpd","p-cpd-catalogue","p-deep-dive","p-my-supervisions","p-my-tasks","p-my-induction","p-my-apprenticeship","p-cpd-ai-creator"] },
    { card: "s-development", key: "p-seed-inset", label: "INSET and meetings", href: "/seed/inset.html", group: "g-nursery", icon: "clipboard-check", fallback: "🗓️", role: null, blurb: "The INSET agenda, workbooks, room meetings and room plans", replaces: ["p-inset","p-inset-workbook-html-room-baby","p-inset-workbook-html-room-preschool","p-room-meetings","p-room-planning"] },
    // b686:s-development end
    // b686:s-team begin — Approvals, Rota and Team (the rest opens Roost)
    { card: "s-team", key: "p-seed-approvals", label: "Approvals", href: "/seed/approvals.html", group: "g-team", icon: "clipboard-check", fallback: "✅", role: "manager,deputy_manager,admin,headteacher,business_manager", blurb: "Say yes or no: time off, overtime and TOIL", replaces: ["p-absence-mgmt","p-overtime-approval","p-toil"] },
    { card: "s-team", key: "p-seed-team", label: "Team", href: "/seed/team.html", group: "g-team", icon: "users", fallback: "👥", role: "manager,deputy_manager,admin,headteacher,business_manager", blurb: "Look someone up, warnings, and the team’s records", replaces: ["p-staff","p-supervisions","p-performance","p-warnings","p-induction-oversight","p-my-tasks-html-projects-1","p-cpd-matrix","p-policies-admin","p-audit"] },
    // b686:s-team end
    // b686:s-docs begin — Documents tab holds all the reading
    { card: "s-docs", key: "p-seed-documents", label: "Documents", href: "/seed/documents.html", tab: "t-documents", group: "g-documents", icon: "document", fallback: "📄", role: null, blurb: "Everything waiting for your signature, the employee handbook, and the reading room.", replaces: ["p-policies","p-handbook","p-my-documents","p-library"] },
    // b686:s-docs end
    // b686:s-nursery begin — Calendar in layers; Noticeboard; Me; Help
    { card: "s-nursery", key: "p-seed-calendar", label: "Calendar", href: "/seed/calendar.html", tab: "t-calendar", group: "g-my-time", icon: "calendar", fallback: "📆", role: null, blurb: "Your shifts, who is off, and what is on at nursery.", replaces: ["p-my-shifts","p-calendar"] },
    { card: "s-nursery", key: "p-seed-noticeboard", label: "Noticeboard", href: "/seed/noticeboard.html", group: "g-nursery", icon: "megaphone", fallback: "📌", role: null, blurb: "Notices, briefings and the Ealing partnership", replaces: ["p-briefings","p-noticeboard","p-ealing-partnership"] },
    { card: "s-nursery", key: "p-seed-me", label: "Me", href: "/seed/me.html", group: "g-me", icon: "person", fallback: "👤", role: null, blurb: "Your details, your photo and two-step sign-in", replaces: ["p-my-profile","p-totp-setup"] },
    { card: "s-nursery", key: "p-seed-voice", label: "My voice", href: "/seed/my-voice.html", group: "g-me", icon: "heart", fallback: "💚", role: null, blurb: "Your private wellbeing check-in, and surveys", replaces: ["p-my-wellbeing","p-my-surveys"] },
    { card: "s-nursery", key: "p-seed-help", label: "Help", href: "/seed/help.html", group: "g-help", icon: "sparkles", fallback: "❓", role: null, blurb: "Ask Wren, the staff guide, and what to do while The manager is away", replaces: ["p-ask-wren","p-away-assistant","p-guides-staff-guide"] },
    // b686:s-nursery end
    // b686:rows-end
  ];
  // b686:layout-begin
  var SEED_GROUP_ORDER = ["g-me","g-nursery","g-team","g-help"],
      SEED_GROUP_LABELS = {"g-me":["Me","Your time off, your hours, your development and your details"],"g-nursery":["Nursery","INSET and meetings, what has been said, and what needs fixing"],"g-help":["Help","Ask Wren, the staff guide, and telling us something is wrong"]},
      SEED_MOVES = {"p-my-clock":"g-me","p-my-taps":"g-me","g-sign-out":"g-help"},
      SEED_ORDER = {
       "g-me": [
        "p-seed-time-off",
        "p-my-clock",
        "p-my-taps",
        "p-seed-development",
        "p-seed-voice",
        "p-seed-me",
        "g-appearance",
        "g-enable-push"
       ],
       "g-nursery": [
        "p-seed-inset",
        "p-seed-noticeboard",
        "p-messages",
        "p-repairs"
       ],
       "g-team": [
        "p-seed-approvals",
        "p-rota",
        "p-seed-team"
       ],
       "g-help": [
        "p-seed-help",
        "p-layout",
        "p-ideas",
        "g-report-a-problem",
        "g-sign-out"
       ]
      };
  // b686:layout-end
  (function () {
    SEED_MERGES.forEach(function (m) {
      var was = m.replaces || [], at = -1;
      ITEMS.forEach(function (it, i) {
        if (was.indexOf(it.key) === -1) return;
        it.mergedInto = m.key;
        if (at === -1 && it.group === m.group) at = i;
      });
      if (m.tab) {
        TABS.forEach(function (t) { if (t.key === m.tab) { t.href = m.href; t.mergedKey = m.key; } });
        return;
      }
      var row = { group: m.group, key: m.key, label: m.label, href: m.href, icon: m.icon || null, fallback: m.fallback || '',
                  role: m.role || null, blurb: m.blurb || '', replaces: was, merged: true };
      if (m.gate) row.gate = m.gate;
      if (at === -1) ITEMS.push(row); else ITEMS.splice(at, 0, row);
    });
    Object.keys(SEED_MOVES).forEach(function (k) { ITEMS.forEach(function (it) { if (it.key === k) it.group = SEED_MOVES[k]; }); });
    GROUPS.forEach(function (g) { if (SEED_GROUP_LABELS[g.key]) { g.label = SEED_GROUP_LABELS[g.key][0]; g.blurb = SEED_GROUP_LABELS[g.key][1]; } });
    if (SEED_GROUP_ORDER) GROUPS.sort(function (a, b) {
      var ia = SEED_GROUP_ORDER.indexOf(a.key), ib = SEED_GROUP_ORDER.indexOf(b.key);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
    // the approved order inside a group; a row the list does not name keeps its place after the named ones
    var pos = {}; ITEMS.forEach(function (it, i) { pos[it.key] = i; });
    var rank = function (it) { var o = SEED_ORDER[it.group]; var i = o ? o.indexOf(it.key) : -1; return i === -1 ? 1000 + pos[it.key] : i; };
    var gpos = {}; GROUPS.forEach(function (g, i) { gpos[g.key] = i; });
    ITEMS.sort(function (a, b) { return a.group === b.group ? rank(a) - rank(b) : (gpos[a.group] || 0) - (gpos[b.group] || 0); });
  }());

  /* b711 — My HR leads the "Me" group. */
  (function () {
    var i = ITEMS.map(function (it) { return it.key; }).indexOf('p-my-hr');
    var row = ITEMS.splice(i, 1)[0];
    var at = ITEMS.map(function (it) { return it.group; }).indexOf('g-me');
    ITEMS.splice(at < 0 ? ITEMS.length : at, 0, row);
  }());

  /* ── Role resolution ─────────────────────────────────────────────────────
   * Same alias map navMpaRoleList uses, so "deputy manager" sees the manager
   * nav here and in the matrix without a second table of synonyms. */
  function roleKey(role) {
    var r = String(role || '').toLowerCase().replace(/-/g, '_');
    if (['manager', 'deputy_manager', 'admin', 'headteacher', 'business_manager', 'owner'].indexOf(r) !== -1) return 'manager';
    if (r === 'room_leader') return 'room_leader';
    return 'practitioner';
  }

  /** Does `item.role` admit this staff.role? null/'' means everyone. */
  function roleAdmits(item, role) {
    if (!item.role) return true;
    var r = String(role || '').toLowerCase().replace(/-/g, '_');
    return item.role.split(',').map(function (x) { return x.trim().toLowerCase(); }).indexOf(r) !== -1;
  }

  /* ── The cook (27 Dec 2026, question 26) ─────────────────────────────────
   * A cook uses Seed for their own holiday, policies and training, and nothing else. The server decides
   * (src/lib/cook-on-seed.js); this only keeps the menu, the bottom bar and the tabs to pages that work for them.
   * COOK_PAGES is that file's PAGES: scripts/yes27-staff/test-cook.js checks the two agree. */
  var COOK_PAGES = ['/seed/time-off.html', '/my-absences.html', '/seed/documents.html', '/policies.html', '/handbook.html', '/seed/development.html', '/my-cpd.html',
        '/being-off-sick.html', '/im-off.html', '/my-absence-code.html', '/absence-help.html', '/my-notifications.html', '/more.html', '/layout.html'],
      COOK_MENU = [['g-my-time', ['p-being-off-sick', 'p-im-off', 'p-my-absence-code', 'p-absence-help']],
        ['g-me', ['p-my-notifications', 'g-appearance', 'g-enable-push']], ['g-help', ['p-layout', 'g-sign-out']]],
      COOK_TABS = [
        { key: 't-cook-holiday',  label: 'Holiday',  href: '/seed/time-off.html',    page: 'cook-holiday',  icon: 'palm',           fallback: '🏖️' },
        { key: 't-cook-policies', label: 'Policies', href: '/seed/documents.html',   page: 'documents',     icon: 'document',       fallback: '📄' },
        { key: 't-cook-training', label: 'Training', href: '/seed/development.html', page: 'cook-training', icon: 'graduation-cap', fallback: '🎓' },
        TABS[TABS.length - 1]];
  function isCook(role) { return ['cook', 'chef'].indexOf(String(role || '').toLowerCase()) !== -1; }
  function cookMay(url) { return COOK_PAGES.indexOf(String(url || '').split(/[?#]/)[0]) !== -1; }
  function cookGroups() {
    return COOK_MENU.map(function (m) {
      var g = GROUPS.filter(function (x) { return x.key === m[0]; })[0];
      return Object.assign({}, g, { items: m[1].map(function (k) { return ITEMS.filter(function (it) { return it.key === k; })[0]; }).filter(Boolean) });
    });
  }
  /** Who is signed in, before the shell has said so: the same two places the shell looks. */
  function signedInRole() {
    try { var u = JSON.parse(sessionStorage.getItem('wrenUser') || 'null'); if (u && u.role) return u.role; } catch (_) {}
    try { return JSON.parse(atob(sessionStorage.getItem('wrenToken').split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).role || ''; } catch (_) { return ''; }
  }
  function tabsFor(role) { return isCook(role) ? COOK_TABS : TABS; }
  /** A tabbed page (window.WREN_MERGE) keeps only the tabs that work for a cook; the nursery's home page is not one of theirs. */
  function forCook(role) {
    if (!isCook(role) || !window.document || !document.body || document.body.dataset.portal !== 'hr') return;
    if (/^\/(index(\.html)?)?$/.test(window.location.pathname)) return void window.location.replace('/seed/time-off.html');
    var here = COOK_TABS.filter(function (t) { return t.href === window.location.pathname; })[0], meta = document.querySelector('meta[name="wren-app-page"]');
    if (here && meta) meta.setAttribute('content', here.page);   // lights the right button in the bar
    // the round button at the top goes to My profile, which is not one of a cook's pages
    Array.prototype.forEach.call(document.querySelectorAll('a[href="/my-profile.html"]'), function (a) { a.setAttribute('href', '/more.html'); a.setAttribute('aria-label', 'More'); a.title = 'More'; });
    var M = window.WREN_MERGE; if (!M || M.app !== 'seed' || M.cookOnly || !Array.isArray(M.tabs)) return;
    M.cookOnly = true; M.blurb = '';
    M.tabs = M.tabs.map(function (t) { return t.views ? Object.assign({}, t, { views: t.views.filter(function (v) { return cookMay(v.src); }) }) : t; })
      .filter(function (t) { return t.views ? t.views.length : cookMay(t.src); });
  }

  /**
   * The menu for one role, as [{key,label,slug,icon,blurb,items:[...]}].
   * Groups whose every item is filtered out are dropped — a dead heading is
   * worse than no heading. `gate`d items are INCLUDED here and hidden by the
   * page at runtime, because only the server knows who may see them.
   */
  function groupsFor(role) {
    if (isCook(role)) return cookGroups();
    return GROUPS
      .filter(function (g) { return roleAdmits(g, role); })
      .map(function (g) {
        var items = ITEMS.filter(function (it) {
          return it.group === g.key && roleAdmits(it, role) && !it.mergedInto;   // b686: a merged-away row stays declared, not shown
        });
        return Object.assign({}, g, { items: items });
      })
      .filter(function (g) { return g.items.length; });
  }

  /* ── NAV_MPA shape, for wren-shell-v2.js and the b242 matrix screen ──────
   * One {icon,label,children:[{label,href}]} per group, per role — identical
   * in shape to NAV_MPA.hr, which stays in wren-shell-v2.js as the fallback
   * for anything that loads the shell without this file. */
  function mpaFor(role) {
    return groupsFor(role).map(function (g) {
      return {
        icon: g.icon,
        label: g.label,
        children: g.items.map(function (it) {
          var o = { label: it.label };
          if (it.href) o.href = it.href;
          return o;
        }),
      };
    });
  }

  window.WREN_HR_GROUPS = GROUPS;
  window.WREN_HR_ITEMS  = ITEMS;
  // a cook has their own four; asked for when the shell draws the bar, so it is right for whoever is signed in
  Object.defineProperty(window, 'WREN_HR_TABS', { configurable: true, enumerable: true, get: function () { return tabsFor(signedInRole()); } });
  forCook(signedInRole());
  if (window.addEventListener) window.addEventListener('wren:ready', function (e) { forCook((e.detail && e.detail.user && e.detail.user.role) || signedInRole()); }, true);   // before any page's own listener
  window.WREN_HR_NAV    = {
    practitioner: mpaFor('practitioner'),
    room_leader:  mpaFor('room_leader'),
    manager:      mpaFor('manager'),
  };

  window.WrenHrNav = {
    GROUPS: GROUPS, ITEMS: ITEMS, TABS: TABS, MERGES: SEED_MERGES,
    roleKey: roleKey, roleAdmits: roleAdmits, groupsFor: groupsFor, mpaFor: mpaFor,
    tabsFor: tabsFor, isCook: isCook, cookMay: cookMay, COOK_PAGES: COOK_PAGES,

    /** Every href this declaration can reach for `role` — the reachability set
     *  scripts/b525-verify-hr-nav.js counts before and after. */
    hrefsFor: function (role) {
      var out = tabsFor(role).map(function (t) { return t.href; });
      groupsFor(role).forEach(function (g) {
        g.items.forEach(function (it) { if (it.href) out.push(it.href); });
      });
      return out.filter(function (h, i, a) { return a.indexOf(h) === i; });
    },

    /**
     * Fold /api/nav-layout/resolved?edition=hr over a groupsFor() result.
     * `sections` is that endpoint's map, keyed by the same _mpaKey() ids as
     * ITEMS.key. hidden removes, group_label moves, sort_order reorders.
     *
     * A layout that empties the whole menu is treated as broken and ignored —
     * the same rule _applyMpaOverrides and _resolveNavGroups already apply, so
     * nobody is ever stranded on a menu with no way out.
     */
    applyOverrides: function (groups, sections) {
      if (!sections || !Object.keys(sections).length) return groups;
      var byLabel = {};
      groups.forEach(function (g) { byLabel[g.label] = g; });

      var out = groups.map(function (g) { return Object.assign({}, g, { items: [] }); });
      var outByLabel = {};
      out.forEach(function (g) { outByLabel[g.label] = g; });

      var n = 0;
      groups.forEach(function (g) {
        g.items.forEach(function (it) {
          var o = sections[it.key] || null;
          var base = n++;
          if (o && o.hidden === true) return;
          // b686: a merged row with no saved row of its own goes when every row it replaced is hidden
          if (!o && it.merged && it.replaces && it.replaces.length &&
              it.replaces.every(function (k) { return sections[k] && sections[k].hidden === true; })) return;
          var target = g.label;
          if (o && o.group_label != null && String(o.group_label).trim()) {
            var want = String(o.group_label).trim();
            // Only a group that exists on THIS portal can be a parent, so a
            // layout copied from Roost degrades to "leave it where it was"
            // rather than silently swallowing the item.
            if (outByLabel[want]) target = want;
          }
          outByLabel[target].items.push(Object.assign({}, it, {
            _sort: (o && o.sort_order != null) ? Number(o.sort_order) : null,
            _base: base,
          }));
        });
      });

      out.forEach(function (g) {
        g.items.sort(function (a, b) {
          var as = a._sort == null ? Infinity : a._sort;
          var bs = b._sort == null ? Infinity : b._sort;
          return as !== bs ? as - bs : a._base - b._base;
        });
      });
      var kept = out.filter(function (g) { return g.items.length; });
      return kept.length ? kept : groups;
    },

    /** rc8 — is My HR switched on for this person (settings.my_hr_enabled, or a manager looking ahead)? Asked once a session. */
    myHrGate: function () {
      var KEY = 'wrenHrMyHrGate';
      try { var c = sessionStorage.getItem(KEY); if (c === '1') return Promise.resolve(true); if (c === '0') return Promise.resolve(false); } catch (_) {}
      var t = '';
      try { t = (window.Wren && Wren.getToken && Wren.getToken()) || sessionStorage.getItem('wrenToken') || ''; } catch (_) {}
      return fetch('/api/leave/switch', { headers: t ? { Authorization: 'Bearer ' + t } : {} })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (s) { var on = !!(s && s.my_hr === true); try { sessionStorage.setItem(KEY, on ? '1' : '0'); } catch (_) {} return on; })
        .catch(function () { return false; });
    },

    awayGate: function () {
      var KEY = 'wrenHrAwayGate';
      try {
        var cached = sessionStorage.getItem(KEY);
        if (cached === '1') return Promise.resolve(true);
        if (cached === '0') return Promise.resolve(false);
      } catch (_) { /* storage blocked — just ask */ }
      var t = '';
      try {
        t = (window.Wren && Wren.getToken && Wren.getToken()) || sessionStorage.getItem('wrenToken') || '';
      } catch (_) {}
      return fetch('/api/away-assistant/access', { headers: t ? { Authorization: 'Bearer ' + t } : {} })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          var allowed = !!(d && d.access);
          try { sessionStorage.setItem(KEY, allowed ? '1' : '0'); } catch (_) {}
          return allowed;
        })
        .catch(function () { return false; });     // hidden is the safe default
    },

    /** GET the resolved overrides for this portal. Never rejects: a failure
     *  means "no overrides", and the shipped layout renders. */
    fetchOverrides: function () {
      var t = '';
      try {
        t = (window.Wren && Wren.getToken && Wren.getToken()) || sessionStorage.getItem('wrenToken') || '';
      } catch (_) { /* storage blocked */ }
      return fetch('/api/nav-layout/resolved?edition=hr', {
        headers: t ? { Authorization: 'Bearer ' + t } : {},
      })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) { return (d && d.sections) || {}; })
        .catch(function () { return {}; });
    },
  };
}());
