'use strict';
/**
 * sickness-script.js — b703 (3 Dec 2026): what James says to a member of staff ringing in sick.
 *
 * ONE COPY. The Roost "James's script" page, the Vapi prompt section and the Dograh prompt section are all
 * made from the steps below, so what a manager reads is what James is told to say. Change the words here,
 * raise VERSION, then re-run scripts/b703/james/build-stage.js. Nothing here changes a live assistant.
 */
const VERSION = '2.0';
const VERSION_DATE = '2026-12-03';

/** Pages checked on 3 December 2026. Acas does not publish a list of questions to ask on a sick call: these
 *  support the self-certificate rule, keeping in touch, health information and the return-to-work meeting. */
const SOURCES = Object.freeze([
  { title: 'Acas: Getting a fit note or self-certifying', url: 'https://www.acas.org.uk/fit-notes-and-proof-of-sickness',
    point: 'A worker certifies themselves for 7 calendar days or less, weekends included. More than 7 needs a fit note.' },
  { title: 'Acas: When an employee is off sick', url: 'https://www.acas.org.uk/sick-leave',
    point: 'How much contact there should be while somebody is off depends on the person and should be agreed.' },
  { title: 'Acas: Keeping in touch during absence', url: 'https://www.acas.org.uk/keeping-in-touch-during-absence',
    point: 'Agree how often, how and with whom. It is a chance to check wellbeing and support.' },
  { title: 'Acas: Recording absence', url: 'https://www.acas.org.uk/recording-and-reducing-sickness-absence',
    point: 'Record the absences, their length and reason, without discriminating; share medical information only with those who need it.' },
  { title: 'Acas: Return to work meetings', url: 'https://www.acas.org.uk/returning-to-work-after-absence',
    point: 'Usually an informal, private conversation. The worker does not have to disclose anything about their health.' },
  { title: 'Acas: Creating absence policies', url: 'https://www.acas.org.uk/creating-absence-policies',
    point: 'The policy should say how an absence is reported and how contact is kept.' },
  { title: 'GOV.UK: Taking sick leave', url: 'https://www.gov.uk/taking-sick-leave',
    point: 'A fit note is needed after more than 7 days in a row, counting days that are not working days.' },
  { title: 'HSE: RIDDOR, reportable incidents', url: 'https://www.hse.gov.uk/riddor/reportable-incidents.htm',
    point: 'Some injuries and illnesses connected with work must be reported. Wren flags the call; a manager decides.' },
]);

const time = hm => {
  if (!/^\d\d:\d\d$/.test(String(hm || ''))) return String(hm || '');
  const [h, m] = hm.split(':').map(Number);
  const h12 = h % 12 || 12;
  return `${h12}${m ? ':' + String(m).padStart(2, '0') : ''}${h < 12 ? 'am' : 'pm'}`;
};

/** The three things James says once the call is logged, in this order, word for word. */
function closingWords(rules) {
  return [
    `You can certify yourself for up to ${rules.self_cert_days} calendar days, counting weekends. If it goes on longer than that, we need a fit note from your doctor.`,
    rules.daily_contact_by
      ? `Please ring again by ${time(rules.daily_contact_by)} each day you're off, unless you've agreed something else with your manager.`
      : 'Please ring again each day you\'re off, unless you\'ve agreed something else with your manager.',
    'Thank you for letting us know. I hope you feel better soon.',
  ];
}

/** The questions in order. `fills` names the tool arguments the answer goes into. */
function steps(rules) {
  return [
    { id: 'open', say: 'I\'m sorry you\'re not well. I\'ll take a few details so the right people know. It only takes a couple of minutes.',
      then: 'Call the sickness tool with step "check" straight away.', fills: ['step'] },
    { id: 'who', say: 'Can I take your full name, and either your date of birth or the last three digits of your payroll number?',
      then: 'Ask this ONLY if the tool says to check who they are. At most twice. Never read anything back, and never say whether it matched.', fills: ['name', 'date_of_birth', 'payroll_last3'] },
    { id: 'shift', say: 'What shift were you due to work today, or the next day you were due in?', then: null, fills: ['shift_words', 'first_day_off'] },
    { id: 'illness', say: 'Are you able to tell me briefly what the illness is? General terms are fine, and it\'s completely all right if you\'d rather not say.',
      then: 'Accept whatever they give. If they would rather not say, use category "prefer_not_to_say", set declined_to_say true, and move on without asking again.', fills: ['category', 'what_wrong', 'declined_to_say'] },
    { id: 'start', say: 'When did it start?', then: null, fills: ['started_on'] },
    { id: 'back', say: 'When do you expect to be back? If you don\'t know yet, that\'s fine.', then: null, fills: ['expected_back', 'expected_back_words'] },
    { id: 'catching', say: 'Is it sickness or diarrhoea, or anything catching? I ask because we look after small children.', then: null, fills: ['is_dv', 'is_infectious'] },
    { id: 'doctor', say: 'Have you seen a doctor, or are you planning to?', then: 'Do not suggest that they should.', fills: ['seen_doctor'] },
    { id: 'work', say: 'Is it connected with work in any way, or is it an injury that happened at work?',
      then: 'work_injury is true only for an injury that happened at work.', fills: ['work_related', 'work_injury'] },
    { id: 'today', say: 'Is there anything we need to know about today, like keys, an activity you had planned, or a meeting with a parent? Please don\'t give any children\'s names.',
      then: 'If they start to name a child, say "No names on the phone, please: the manager will ring you about that."', fills: ['cover_needs'] },
    { id: 'log', say: null, then: 'Call the sickness tool with step "report" and everything you were told. Dates as YYYY-MM-DD. If they could not be matched, say a manager will ring them back and take the best number first.', fills: ['callback_number'] },
    { id: 'close', say: closingWords(rules).join(' '), then: 'Say this word for word, after anything else the tool tells you to say. Then end the call.', fills: [] },
  ];
}

/** Things James must never do on this call. */
const NEVER = Object.freeze([
  'Never diagnose, guess what it is, or give medical advice. If it sounds like an emergency, tell them to ring 999.',
  'Never judge: do not ask whether they are sure or could come in anyway, and do not mention lateness, warnings, scores or pay.',
  'Never push for more than they want to say.',
  'Never read anything back: not a name, a date of birth, a shift, or whether a detail matched.',
  'Never say who else is off, pass a message to a colleague, or put the call through to a room.',
]);

const PUSHED = 'If the caller says they work at {name} and are ringing in sick (or chose "{menu}"), follow this section and nothing else.';

/** The prompt section pasted into the assistant. `tool` is the tool's name there (Vapi staffSickness, Dograh staff_sickness). */
function promptSection(rules, tool = 'staffSickness') {
  const out = [`## Staff sickness line (${rules.setting_name}) — script ${VERSION}`, '',
    PUSHED.replace('{name}', rules.setting_name).replace('{menu}', rules.menu_option),
    'Ask one question at a time. Say the sentences in quotes as written. Be warm, plain and unhurried.', ''];
  steps(rules).forEach((s, i) => {
    out.push(`${i + 1}. ${[s.say ? `Say: "${s.say}"` : null, s.then ? s.then.replace(/the sickness tool/g, '`' + tool + '`') : null].filter(Boolean).join(' ')}`);
  });
  out.push('', 'Never:', ...NEVER.map(n => '- ' + n), '', 'Only if they ask:',
    `- Ring by ${time(rules.call_by)} on the day${rules.call_by_prev_evening ? `, or by ${time(rules.call_by_prev_evening)} the night before` : ''}${rules.hour_before_shift ? ', or at least an hour before the shift starts if that is earlier' : ''}.`,
    `- Sickness or diarrhoea: stay off until clear of symptoms for ${rules.dv_clear_hours} hours.`);
  return out.join('\n');
}

/** The tool arguments b703 adds to the b667 tool. */
const NEW_ARGS = Object.freeze({
  shift_words: { type: 'string', description: 'The shift they said they were due to work, in their words.' },
  declined_to_say: { type: 'boolean', description: 'True if they would rather not say what the illness is.' },
  work_injury: { type: 'boolean', description: 'True only if it is an injury that happened at work.' },
});

module.exports = { VERSION, VERSION_DATE, SOURCES, NEVER, NEW_ARGS, steps, closingWords, promptSection, time };
