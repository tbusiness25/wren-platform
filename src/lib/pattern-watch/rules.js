'use strict';
/**
 * rules.js (24 Dec 2026, night build "insight") — for every kind of finding: why Wren looks at it, the line it has to
 * cross, and what else it might be. The page shows these under "Why Wren looks at this", and the innocent
 * explanations are shown with every finding, not hidden behind it. `ask` is a kind way to open the conversation: a finding is
 * a question, never a verdict.
 *
 * scripts/insight/watch-test.js fails if a kind has no entry here, or if the numbers in `line` drift from the code.
 */
const { T } = require('./more-watchers');

// EYFS statutory framework for group and school-based providers, September 2026, safeguarding section, on child absences:
// https://assets.publishing.service.gov.uk/media/6a5f8e4fb00f3323bf1a23a1/EYFS_group_and_school_based_from_September_2026.pdf
const EYFS_ABSENCE = 'The EYFS framework says we must follow up absences promptly, contact the family when a child is away without notice or for a long time, and consider patterns in a child\'s absences.';

module.exports = {
  // ── staff ─────────────────────────────────────────────────────────────────────────────────────────────────────
  staff_bradford: { ask: '“How are you doing, and is there anything that would make things easier?”', because: 'Our absence policy has review points. Reaching one means a manager reads the record and has a conversation. It is never an automatic decision.',
    line: 'The first review point in the absence policy, with protected and compassionate absence left out and each illness counted once.',
    innocent: ['A disability, a pregnancy or a long-term condition nobody has asked about.', 'Looking after a child or a relative.', 'A bad winter: illness goes round nurseries.'] },
  staff_sickness_edges: { ask: '“Is there anything about those days that is hard at the moment?”', because: 'Days off that keep falling in the same place can mean something at work or at home is hard on those days.',
    line: 'Unlikely to be luck, after allowing for everybody checked and for how often anyone\'s days off touch a weekend.',
    innocent: ['Illness that starts at a weekend shows up as a Monday.', 'Treatment, or caring for someone, on a fixed day.', 'Few spells: small numbers make patterns by themselves.'] },
  staff_same_reason: { ask: '“Is this something that keeps coming back, and is there anything at work we could change?”', because: 'The same kind of illness coming back may mean an adjustment or occupational health advice would help them.',
    line: 'Three times in 12 months. The reason itself is not kept or shown here.',
    innocent: ['A long-term condition that should be marked protected.', 'Something at work that sets it off, which would be ours to fix.'] },
  room_absence_cluster: { because: 'Several people ill in one room can be an infection going round, or a team under strain.',
    line: 'Three or more of a room\'s staff in four weeks, at least two in five of them, and twice the rate in the other rooms.',
    innocent: ['A bug the children brought in.', 'A small room: two or three people is most of the team.'] },
  staff_lateness: { ask: '“Have your mornings changed? Would a different start time help?”', because: 'A change in someone\'s arrival times is often the first sign that something else has changed.',
    line: 'Three or more late clock-ins in four weeks against the rota, after the grace period.',
    innocent: ['The rota has the wrong start time for them.', 'The clock was used late, not the person.', 'School runs, buses, caring for someone.'] },
  staff_supervision_overdue: { because: 'Regular supervision is an EYFS requirement and the place these things should be talked about.', line: 'Past the date set for the next one.', innocent: ['It happened and was not written up.'] },
  staff_dbs_expiring: { because: 'Our own renewal date for checks.', line: 'Runs out within 60 days, or has run out.', innocent: ['They are on the update service and the date was never moved.'] },
  staff_first_aid_expiring: { because: 'Someone with paediatric first aid must be here whenever children are.', line: 'Runs out within 60 days, or has run out.', innocent: ['They have renewed and the certificate is not on file.'] },
  staff_food_hygiene_expiring: { because: 'Anyone preparing food needs training.', line: 'Runs out within 60 days, or has run out.', innocent: ['They have renewed and the certificate is not on file.'] },
  // ── children ──────────────────────────────────────────────────────────────────────────────────────────────────
  child_area_gap: { because: 'An area nobody has written about is an area we cannot say anything about.', line: 'No observation in an area for six weeks or more.', innocent: ['It is being seen and not written down.', 'The child has been away.'] },
  room_observation_gap: { because: 'Children with no observation at all are easy to miss from one screen.', line: 'No observation at all in six weeks.', innocent: ['Drafts waiting to be finished.', 'New or part-time children.'] },
  child_progress_flat: { because: 'Two assessment points with no movement is worth a question.', line: 'Nothing on the tracker has moved across two assessment points.', innocent: ['The tracker has not been filled in.', 'Children learn in jumps, not lines.'] },
  child_two_year_check_due: { because: 'The progress check at age two is a statutory duty with a closing date.', line: 'Due within 30 days, or late, and not started.', innocent: ['It is written on paper and not yet in Wren.'] },
  child_attendance_dropping: { ask: '“We have missed them. Is everything all right at home?”', because: EYFS_ABSENCE, line: `Missed at least ${T.reg_share * 100}% of booked days in four weeks, ${T.reg_rise * 100} points more than the four before, and unlikely to be luck among all the children looked at. If nobody knows the reason for ${T.reg_no_reason} of the days, the line is lower. Holidays are left out.`,
    innocent: ['Winter colds: most small children have several.', 'A change at home the family has already told somebody about.', 'The register was not marked.'] },
  child_absence_unexplained: { ask: '“We have missed them. How are they, and how are you?”', because: EYFS_ABSENCE, line: `${T.unexplained_run} booked days in a row with no reason, or ${T.unexplained_28} in four weeks (at least one booked day in five), or away for more than a week whatever the reason. Holidays are left out.`,
    innocent: ['The family rang and nobody wrote it down.', 'The booked days are out of date.', 'The child was here and the register was missed.'] },
  child_repeat_accidents: { ask: '“Have you noticed them bumping into things or tripping at home?”', because: 'Several bumps to one child can mean a tiring time of day, a new skill, eyesight, or something we should ask about.',
    line: `${T.acc_child} or more in six weeks, and far enough above the other children in the room that it is unlikely to be luck.`,
    innocent: ['Learning to walk, run or climb.', 'A key person who writes everything down.', 'More hours here than other children.'] },
  place_repeat_accidents: { because: 'The same spot over and over is usually the spot, not the children.', line: `${T.acc_group} or more in six weeks, and more than that place had in the half year before.`,
    innocent: ['Good weather: more time outside means more bumps outside.', 'Better recording.'] },
  accident_time_cluster: { because: 'Accidents that bunch at one time often follow a handover, a tidy-up or tired children, and that can be planned for.',
    line: `${T.acc_group} or more in the same two hours in six weeks, against how accidents are usually spread over the day.`,
    innocent: ['That is simply when the most children are there.', 'Forms filled in later with a rounded time.'] },
  child_funded_under_attending: { because: 'The council funds hours that are used. A long gap can mean money to pay back.', line: 'Attending under 80% of the claimed hours over four weeks.', innocent: ['Illness or a holiday.', 'Sign-out times not recorded.'] },
  // ── money ─────────────────────────────────────────────────────────────────────────────────────────────────────
  family_paying_later: { because: 'Paying later each time is often the first sign a family is struggling.', line: 'Three bills in a row, each paid later than the one before, the last at least a week late.', innocent: ['A changed pay day.', 'Childcare vouchers or Tax-Free Childcare arriving slowly.'] },
  family_balance_rising: { because: 'Early is kind: a small balance is easier to talk about than a large one.', line: '£100 or more past its due date, and more than it was one and two months ago.', innocent: ['A payment waiting to be matched.', 'Funding not yet taken off the bill.'] },
  family_bill_unpaid: { ask: '“Has the bill reached you, and is there anything about it you want to talk through?”', because: 'A bill nobody has mentioned for a month gets harder to raise each week.', line: `A balance owed, with a bill more than ${T.bill_days} days past its due date. Direct Debits about to collect are left out.`,
    innocent: ['A payment waiting to be matched.', 'A question about the bill that nobody answered.', 'An agreed plan that is not in Wren.'] },
  supplier_spend_up: { because: 'Price rises and double charges hide in monthly totals.', line: 'Up by more than 20% and £50 on the three months before.', innocent: ['A one-off order.', 'More children.'] },
  funding_not_received: { because: 'Funding is most of the income. A missing payment should be asked about in days, not months.', line: 'Three days past the expected date with nothing matched.', innocent: ['It arrived and has not been matched.'] },
  funding_declared_no_record: { because: 'The family has done their part, and their bill is wrong until we do ours.', line: 'A signed declaration with no funding entered for the term.', innocent: ['The family changed their mind.'] },
  funding_record_no_declaration: { because: 'The council can ask to see a signed declaration for every funded child.', line: 'A funding record with nothing signed in Wren.', innocent: ['It is signed on paper.'] },
  // ── premises ──────────────────────────────────────────────────────────────────────────────────────────────────
  repair_repeat: { because: 'The third repair of the same thing usually costs more than replacing it.', line: 'Three or more in six months, the same place and the same words.', innocent: ['Several people reported one fault.'] },
  temp_logs_missing: { because: 'Fridge and freezer records are part of the kitchen\'s food safety system.', line: 'Two or more of the last ten open days with no reading.', innocent: ['Written on paper.', 'The fridge was off for cleaning.'] },
  // ── operations ────────────────────────────────────────────────────────────────────────────────────────────────
  ratio_same_time: { because: 'Being one short at the same hour every day is a rota problem, and it can be fixed on the rota.', line: 'Short on paper in the same hour on three or more of the last twenty open days.', innocent: ['Someone stepped in and the rota was not changed.', 'Children booked and not there.'] },
  enquiries_not_followed_up: { because: 'Families choose whoever answers first.', line: 'No reply after 48 hours.', innocent: ['Answered by phone and not written down.'] },
  family_late_collection: { ask: '“Do the hours still suit you? Is there a better finish time?”', because: 'Late collection keeps staff on past their hours, and can be a sign a family needs different hours or some help.', line: `${T.late_times} or more in four weeks, each at least ${T.late_grace_min} minutes after the booked finish.`,
    innocent: ['Signed out late, collected on time.', 'A finish time agreed by word of mouth.', 'Traffic, trains, work.'] },
  room_pressure: { because: 'Seeing a tight week early means moving leave or a start date, not covering on the morning.', line: `In the next ${T.room_open_days} open days: more children booked than the room holds, or a full room with two in five of its team on leave on ${T.room_thin_days} days or more.`,
    innocent: ['A child who has left is still booked.', 'The room size in Settings is out of date.'] },
  drafts_piling_up: { because: 'Work started and not finished is work done for nothing, and the family never sees it. A pile means people are short of time, not effort.', line: `${T.draft_min} or more older than ${T.draft_days} days.`,
    innocent: ['Finished on another tablet.', 'Waiting for one person to check them all.'] },
};
