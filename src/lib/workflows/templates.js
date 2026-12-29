'use strict';
/**
 * workflows/templates.js — 24 Dec 2026. Ready-made workflows. Every one arrives switched OFF: using one makes a copy
 * the nursery owns, still off, to read, try on real dates and change first.
 *
 * Words to families are starting points for a person to read and edit. No figures, no law quoted at them, no names
 * beyond the first names filled in from the record when it is written.
 */
const ST = require('./steps');
const task = (who, title, note, due_days = 3, priority = 'medium') => ({ kind: 'task', who, title, note, due_days, priority });
const tell = (who, title, text = '') => ({ kind: 'tell', who, title, text });
const wait = (days) => ({ kind: 'wait', days });
const until = (days) => ({ kind: 'wait', until: 'before', days });
const still = { kind: 'check', still: true };
const email = (to, subject, body) => ({ kind: 'draft', channel: 'email', to, subject, body });
const on = (source, days, dir, params = {}) => ({ type: 'record', source, days, dir, params });
const when = (source, params = {}) => ({ type: 'record', source, params });
const time = (every, o) => ({ type: 'time', every, time: '08:00', ...o });
const hasEmail = [{ fact: 'has_email', op: 'is', value: 'yes' }];

const T = [
  // ── families ──────────────────────────────────────────────────────────────
  { key: 'new_enquiry', group: 'families', name: 'New enquiry', what: 'Makes sure every new enquiry gets a reply, and chases if nobody has replied after two days.',
    trigger: when('enquiry'), steps: [
      task('managers', 'Reply to {who}', 'A new enquiry has come in. Reply today if you can, and offer a visit.', 1, 'high'),
      wait(2), still, tell('managers', 'Nobody has replied to {who} yet', 'It came in two days ago.')] },
  { key: 'viewing_follow_up', group: 'families', name: 'After a visit', what: 'Writes a thank-you email the day after a family looks round, for you to approve. Reminds you a week later if they have not decided.',
    trigger: on('viewing', 1, 'after'), conditions: hasEmail, steps: [
      email('family', 'Thank you for visiting {nursery}', 'Dear {parent},\n\nThank you for coming to see us. It was lovely to meet you and {child}.\n\nIf you have any questions, just reply to this email. If you would like a place, tell us the days you need and when you would like to start, and we will tell you what we have.\n\nBest wishes,\n{nursery}'),
      wait(7), still, task('managers', 'Follow up with the family from {who}', 'They visited on {date} and have not decided. A quick phone call often helps.', 2)] },
  { key: 'child_starts', group: 'children', name: 'New child starting', what: 'Two weeks before a child starts: the checks to finish, their key person told, and a settling-in chat two weeks after.',
    trigger: on('child_starts', 14, 'before'), steps: [
      task('managers', 'Get ready for {who}, starting {date}', 'Check: allergies and medicines, emergency contacts, who can collect, permissions signed, funding code if they have one, key person chosen, settling-in visits booked.', 7, 'high'),
      tell('key_person', 'Your new key child ({who}) starts on {date}', 'Open their profile to read about them before the first visit.'),
      { kind: 'wait', until: 'after', days: 14 },
      task('key_person', 'Settling-in chat with the family of {who}', 'They started two weeks ago. Ask how it is going at home, and write down what you agree.', 5)] },
  { key: 'child_leaves', group: 'children', name: 'Child leaving', what: 'Three weeks before a child’s last day: the records to pass on, the last bill and a goodbye letter for you to approve.',
    trigger: on('child_leaves', 21, 'before'), steps: [
      task('managers', '{who} leaves on {date}: records and last bill', 'Send the learning record and any two-year check to the next setting or school. Work out the last bill and any deposit to give back. Pass safeguarding records on separately, by the safeguarding lead only.', 14, 'high'),
      task('key_person', 'Goodbye for {who} on {date}', 'Finish the learning record, plan a goodbye with the group and give the family their things.', 18),
      { kind: 'draft', channel: 'letter', to: 'family', subject: 'Goodbye from {nursery}', body: 'Dear {parent},\n\n{child}’s last day with us is {date}. We have loved having {child} here.\n\nBefore you go, please check the last bill, take home any spare clothes, and tell us the name of the next nursery or school so we can pass on {child}’s learning record.\n\nThank you for choosing us, and please keep in touch.\n\n{nursery}' }] },
  { key: 'form_unsigned', group: 'families', name: 'Form not signed', what: 'When a form has waited five days for a parent’s signature, tells the office, then makes a task after ten.',
    trigger: when('form_asked'), steps: [wait(5), still, tell('managers', 'Not signed yet: {what}, {who}', 'It has been waiting five days.'), wait(5), still, task('managers', 'Ask the family of {who} to sign: {what}', 'It has been waiting ten days. Ask at the door or by phone.', 2)] },
  { key: 'funding_code', group: 'families', name: 'Funding code runs out', what: 'Four weeks before a child’s funding code runs out, writes to the parent to confirm it again. You approve it first.',
    trigger: on('funding_code', 28, 'before'), steps: [
      email('family', 'Please confirm {child}’s funding code', 'Dear {parent},\n\n{child}’s funding code needs confirming again by {date}. Please sign in to your childcare account on GOV.UK and confirm your details are still right. It only takes a few minutes.\n\nIf the code runs out, we may not be able to claim {child}’s funded hours. Ask us if you need any help.\n\nThank you,\n{nursery}'),
      until(7), still, task('managers', 'Funding code for {who} runs out on {date}', 'It has not been confirmed yet. Phone the family.', 2, 'high')] },
  // ── the team ──────────────────────────────────────────────────────────────
  { key: 'staff_starts', group: 'staff', name: 'New starter', what: 'A week before somebody starts: the checks that must be done first, and their first-week plan.',
    trigger: on('staff_starts', 7, 'before'), steps: [
      task('managers', 'Checks before {who} starts on {date}', 'Must be done before they work with children: DBS, identity, right to work, references, qualifications seen, health declaration. Record each one in Wren.', 5, 'urgent'),
      task('deputy', 'First week for {who}', 'Induction, safeguarding and whistleblowing talk, fire exits, room and buddy, a Wren sign-in, uniform and fob.', 7),
      { kind: 'wait', until: 'after', days: 5 }, task('managers', 'First-week chat with {who}', 'How has it gone? What do they still need?', 2)] },
  { key: 'staff_leaves', group: 'staff', name: 'Somebody leaving', what: 'Two weeks before a last day: handover and last pay. On the day: keys, fob and access.',
    trigger: on('staff_leaves', 14, 'before'), steps: [
      task('managers', '{who} leaves on {date}: handover and last pay', 'Accrued holiday, last pay, reference wording, key children to hand over, an exit chat.', 7, 'high'),
      { kind: 'wait', until: 'before', days: 0 }, task('managers', 'Last day for {who}: keys, fob and access', 'Take back keys, fob, uniform and any device. Close their Wren sign-in, email and the door fob today.', 0, 'urgent')] },
  { key: 'probation_review', group: 'staff', name: 'Probation review', what: 'Two weeks before a probation review: a task to book it, and a nudge if the day passes without one.', clash: 'probation',
    trigger: on('probation_review', 14, 'before'), steps: [
      task('managers', 'Probation review ({review}) for {who}, due {date}', 'Book the time, gather examples of what is going well and what needs work, and tell them in good time.', 7),
      { kind: 'wait', until: 'after', days: 1 }, still, tell('managers', 'The probation review for {who} was due on {date}', 'It has not been recorded. Hold it, or extend the probation in writing.')] },
  { key: 'certificate', group: 'staff', name: 'Certificate running out', what: 'Two months before a first aid, safeguarding or other certificate runs out: tells the person, makes a task to book, and warns you two weeks before.',
    trigger: on('certificate', 60, 'before', { kinds: ['paediatric_first_aid', 'safeguarding_training', 'mandatory_training'] }), steps: [
      tell('them', 'Your {what} runs out on {date}', 'We will book you a course. Tell the office about any dates you cannot do.'),
      task('managers', 'Book {what} for {who}, runs out {date}', 'Book a course that finishes before that date.', 14),
      until(14), still, tell('managers', '{who}: {what} runs out in two weeks', 'There is no new certificate on their record. Without it they may not count for first aid cover.')] },
  { key: 'right_to_work', group: 'staff', name: 'Visa or right to work', what: 'Three months before a visa or right-to-work date: a private task for the managers, and a last warning a month before.',
    trigger: on('certificate', 90, 'before', { kinds: ['right_to_work', 'visa'] }), steps: [
      task('managers', '{what} check for {who}, due {date}', 'Do the follow-up check on GOV.UK and keep the dated result. Talk to them early, and in private.', 21, 'high'),
      until(30), still, tell('managers', '{who}: {what} date is a month away', 'No new date is on their record yet.')] },
  { key: 'supervision', group: 'staff', name: 'Supervision due', what: 'A week before a supervision is due, makes a task to hold it and tells the person.',
    trigger: on('supervision', 7, 'before'), steps: [task('managers', 'Supervision with {who}, due {date}', 'Find a quiet time for you both.', 7), tell('them', 'Your supervision is due on {date}', 'Have a think about how things are going and anything you would like to talk about.')] },
  { key: 'time_off', group: 'staff', name: 'Time off asked for', what: 'If somebody asks for time off and nobody has answered in three days, tells the managers.',
    trigger: when('absence'), conditions: [{ fact: 'kind', op: 'is_not', value: 'sick' }], steps: [wait(3), still, tell('managers', '{who} is still waiting for an answer about time off', 'First day off asked for: {first_day}.')] },
  { key: 'sick_back', group: 'staff', name: 'Back from being off sick', what: 'On the day somebody is due back: a private task for a return-to-work chat.', clash: 'sick',
    trigger: on('sick_back', 0, 'after'), steps: [task('managers', 'Return-to-work chat with {who}', 'Hold it in private on their first day back. Record it in Wren.', 1)] },
  { key: 'staff_birthday', group: 'staff', name: 'Colleague’s birthday', what: 'Tells the managers on the morning of a colleague’s birthday. People who have hidden theirs are left out.',
    trigger: on('staff_birthday', 0, 'after'), steps: [tell('managers', 'It is {who}’s birthday today', 'A card or a kind word goes a long way.')] },
  // ── children ──────────────────────────────────────────────────────────────
  { key: 'two_year_check', group: 'children', name: 'Two-year check', what: 'Six weeks before a child is 30 months old: a task for their key person, then a nudge to the managers if it has not been shared.',
    trigger: on('two_year_check', 42, 'before'), steps: [
      task('key_person', 'Two-year check for {who}', 'Write the progress check with the family and share it with them. It must be done between two and three years old.', 28),
      { kind: 'wait', until: 'after', days: 0 }, still, tell('managers', 'The two-year check for {who} has not been shared yet', 'They are 30 months old. It has to be done before they turn three.')] },
  { key: 'accident', group: 'children', name: 'After an accident', what: 'If a parent has not signed an accident form by the next day, tells the managers. Makes a task after three.',
    trigger: when('accident'), steps: [
      wait(1), still, tell('managers', 'Accident form not signed yet ({who})', 'Parents must be told the same day. Check they were, and ask them to sign.'),
      wait(2), still, task('managers', 'Get the accident form signed for {who}', 'It has been three days. Ask at the door, or phone.', 1, 'high')] },
  { key: 'accident_follow_up', group: 'children', name: 'Accident marked for follow-up', what: 'When an accident needs following up, or a child went to hospital, makes an urgent task for the managers.',
    trigger: when('accident'), conditions: [{ fact: 'follow_up', op: 'is', value: 'yes' }], steps: [
      task('managers', 'Follow up the accident for {who}', 'Check with the family how the child is. Look at the space or the toy that caused it. Decide whether Ofsted or the Health and Safety Executive must be told.', 1, 'urgent')] },
  { key: 'child_birthday', group: 'children', name: 'Child’s birthday', what: 'Tells the key person the day before, so the group can make a card.',
    trigger: on('child_birthday', 1, 'before'), steps: [tell('key_person', 'A key child’s birthday is on {date} ({who})', 'They will be {age}. Check first that the family is happy for it to be celebrated.')] },
  // ── money ─────────────────────────────────────────────────────────────────
  // Task 1538 (25 Dec 2026): reminders at 3 and 10 days, each one waiting for a person to approve it. The sum is the bill's own.
  { key: 'unpaid_bill', group: 'money', name: 'Unpaid bill', what: 'Three days after a bill was due: a polite reminder for you to approve. A second one a week after the first has gone, about ten days, and a week after that a task to phone. It stops as soon as the bill is paid. Families paying by Direct Debit are left alone.', clash: 'fees',
    trigger: on('unpaid_bill', 3, 'after'), conditions: [{ fact: 'direct_debit', op: 'is', value: 'no' }], steps: [
      still, email('family', 'A reminder about your nursery bill', 'Dear {parent},\n\nOur records show that bill {bill} was due on {date} and £{amount} is still to pay. If you have already paid, thank you, and please ignore this.\n\nIf anything is making it hard to pay, please talk to us. We would much rather help than chase.\n\nThank you,\n{nursery}'),
      wait(7), still, email('family', 'Your nursery bill is still to pay', 'Dear {parent},\n\nBill {bill} was due on {date} and £{amount} is still to pay. If you have paid in the last few days, thank you, and please ignore this.\n\nIf you would like to pay in smaller amounts, or if something on the bill looks wrong, please reply to this email or call us.\n\nThank you,\n{nursery}'),
      wait(7), still, task('managers', 'Phone about bill {bill} ({who})', '£{amount} is still to pay after two reminders. Ask if they need a payment plan.', 2)] },
  { key: 'headcount', group: 'money', name: 'Funding headcount', what: 'Two weeks before the headcount date: a task to get declarations and codes right. A last nudge three days before.',
    trigger: on('headcount', 14, 'before'), steps: [
      task('managers', 'Get ready for the {term} headcount on {date}', 'Every funded child: declaration signed, code checked, hours right, start and leave dates right. Send the headcount to your council by its own deadline.', 9, 'high'),
      until(3), tell('managers', 'The {term} headcount is in three days', 'Check nobody is missing before you send it.')] },
  { key: 'invoices_due', group: 'money', name: 'Monthly bills', what: 'On the 20th of each month: a task to check and send the bills. Wren does not send them.',
    trigger: time('month', { dom: 20 }), steps: [task('managers', 'Check and send this month’s bills', 'Look at new starters, leavers, extra days and funding before you send them.', 3, 'high')] },
  // ── the nursery ───────────────────────────────────────────────────────────
  { key: 'fire_drill', group: 'setting', name: 'Fire drill', what: 'A week before the next fire drill is due: a task to hold it and write it up.',
    trigger: on('fire_drill', 7, 'before'), steps: [task('managers', 'Hold a fire drill by {date}', 'The last one was on {last_drill}. Pick a different day and time. Record how long it took, who was in and anything to put right.', 7), { kind: 'wait', until: 'after', days: 1 }, still, tell('managers', 'No fire drill has been recorded', 'It was due on {date}.')] },
  { key: 'policy_review', group: 'setting', name: 'Policy review', what: 'A month before a policy is due its review: a task to read and update it. Families and staff are not told by this.',
    trigger: on('policy_review', 30, 'before'), steps: [task('managers', 'Review the policy: {what}', 'Due {date}. Read it against how you really do things now, and against the latest guidance. Then set the next review date.', 21)] },
  { key: 'risk_review', group: 'setting', name: 'Risk assessment review', what: 'Three weeks before a risk assessment is due its review: a task to walk round and update it.',
    trigger: on('risk_review', 21, 'before'), steps: [task('managers', 'Review the risk assessment: {what}', 'Due {date}. Walk round with it in your hand.', 14)] },
  { key: 'monday_list', group: 'setting', name: 'Monday list: what runs out soon', what: 'Every Monday: a list of every certificate and check that runs out in the next 60 days.',
    trigger: time('week', { dow: 1 }), steps: [{ kind: 'report', source: 'certificate', days: 60, params: {} }, tell('managers', 'This week’s certificate list is ready', 'Open Workflows, then “Monday list”, to read or print it.')] },
  { key: 'newsletter', group: 'setting', name: 'Monthly newsletter', what: 'On the first of the month: hands the first draft to the assistant, or to you as a task if you have no assistant.',
    trigger: time('month', { dom: 1 }), steps: [{ kind: 'assistant', who: 'managers', title: 'Draft this month’s newsletter', note: 'Use what is on the calendar and the planning. No child’s name or photo. Leave it as a draft for a manager to read.', days: 5 }] },
  { key: 'web_post', group: 'setting', name: 'Idea for a post', what: 'On the 10th of each month: a card for the assistant, or a task for you, to draft one short post.', replaces: 'the n8n Content Creator',
    trigger: time('month', { dom: 10 }), steps: [{ kind: 'assistant', who: 'managers', title: 'Draft one short post for our website or social page', note: 'One thing families would find useful this month. No child’s name or photo. Health advice only from the NHS website, with the link. A person reads it and posts it.', days: 4 }] },
  // ── surveys (these ran as “automations” before) ───────────────────────────
  { key: 'quarterly_survey_send', group: 'families', name: 'Family survey, every quarter', what: 'In January, April, July and October: gets the family survey ready. You approve before it goes.', trigger: time('quarter', { dom: 1 }), steps: [{ kind: 'survey', recipe: 'quarterly_survey_send' }] },
  { key: 'starter_survey_send', group: 'families', name: 'Settling-in survey', what: 'Six weeks after a child starts: gets the settling-in survey ready. You approve before it goes.', trigger: on('child_starts', 42, 'after'), steps: [{ kind: 'survey', recipe: 'starter_survey_send' }] },
  { key: 'leaver_survey_send', group: 'families', name: 'Leavers’ survey', what: 'A week before a child’s last day: gets the leavers’ survey ready. You approve before it goes.', trigger: on('child_leaves', 7, 'before'), steps: [{ kind: 'survey', recipe: 'leaver_survey_send' }] },
];
for (const t of T) { t.conditions = t.conditions || []; t.steps = t.steps.map(ST.clean); }

/**
 * Does something else in Wren already do this here? Then the page says so, and `stop` refuses to switch on a second one,
 * so nobody is told twice. Each check reads a switch; a setting without it has no clash.
 */
const CLASH = {
  probation: ['n8n_replace_probation', 'Wren’s weekday probation reminder is on, and it covers the same reviews. Switch that off first, or leave this one off.'],
  fees: ['fees_overdue_banner', 'Families with an unpaid bill already see a notice in the parents’ app. This would write to them as well.', 'warn'],
  sick: ['sickness_line', 'Wren’s sickness line already makes a return-to-work task. This would make a second one.', 'warn'],
};
async function clash(db, key) {
  const t = T.find((x) => x.key === key); const c = t && t.clash && CLASH[t.clash]; if (!c) return null;
  const { rows: [r] } = await db.query('SELECT value FROM settings WHERE key = $1', [c[0]]);
  let v = r ? String(r.value) : '';
  if (v.startsWith('{')) { try { const j = JSON.parse(v); v = String(!!(j.enabled && j.rtw_auto_task)); } catch (_) { v = ''; } }
  return ['true', 'on', '1', 'yes'].includes(v.replace(/"/g, '').trim().toLowerCase()) ? { text: c[1], stop: c[2] !== 'warn' } : null;
}
module.exports = { TEMPLATES: T, clash };
