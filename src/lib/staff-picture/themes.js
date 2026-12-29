'use strict';
/**
 * b757 — the staff picture: turns the collected facts into SEVEN compact theme tables (ids, numbers and labels
 * only; no names, no free text about people), a one-line headline per theme worked out in code, and the chart
 * data for the page. The model (analyse.js) only ever sees what this file returns.
 */
const S = require('../rota-statutory');

const r1 = x => Math.round(x * 10) / 10;
const r0 = x => Math.round(x);
const money = x => `£${Math.round(x).toLocaleString('en-GB')}`;
const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
const sum = a => a.reduce((x, y) => x + y, 0);
const EDGE = new Set([0, 1, 18, 19]);   // 08:00–09:00 and 17:00–18:00

/** Fewest 8-hour shifts (8–4, 9–5, 10–6, each with a 30-minute lunch) that meet demand d[0..19]. */
function staggered(d, lunchCover) {
  const mx = (a, b) => Math.max(0, ...d.slice(a, b + 1));
  const x8 = mx(0, 1), x10 = mx(18, 19);
  let x9 = Math.max(0, mx(2, 3) - x8, mx(16, 17) - x10, mx(4, 15) - x8 - x10);
  // lunches 11:00–14:00: one person away at a time, so the middle of the day needs one more than the peak
  if (lunchCover && mx(6, 11) > 0 && x8 + x9 + x10 < mx(6, 11) + 1) x9 += mx(6, 11) + 1 - (x8 + x9 + x10);
  const cover = d.map((_, i) => (i <= 15 ? x8 : 0) + (i >= 2 && i <= 17 ? x9 : 0) + (i >= 4 ? x10 : 0));
  return { x8, x9, x10, people: x8 + x9 + x10, paid_hours: (x8 + x9 + x10) * 7.5, cover };
}

function build(F) {
  const roomName = id => (F.rooms.find(r => r.id === id) || {}).name || `room ${id}`;
  const counting = F.staff.filter(s => s.counts);
  const rateOf = id => (F.staffBy.get(id) || {}).rate;
  const known = F.grid.cells.filter(c => !c.noChildrenData);
  const openDays = [...new Set(known.map(c => c.d))];
  const weeks = Math.max(1, openDays.length / 5);

  // ── Theme 1: do we need this many staff, and when? ──
  const t1rooms = F.rooms.map(room => {
    const cs = known.filter(c => c.room === room.id);
    const slots = [];
    for (let i = 0; i < S.SLOTS; i++) {
      const x = cs.filter(c => c.i === i);
      if (!x.length) continue;
      slots.push({ t: S.hhmm(S.slotStart(i)), children: r1(avg(x.map(c => c.children))), need: r1(avg(x.map(c => c.required))), on_floor: r1(avg(x.map(c => c.floor.length))),
        spare: r1(avg(x.map(c => c.surplus))), short_days: x.filter(c => c.short > 0).length });
    }
    const roomRate = avg(counting.filter(s => s.home_room === room.id && s.rate).map(s => s.rate)) || avg(counting.filter(s => s.rate).map(s => s.rate)) || 0;
    // paid floor hours per open day: the room's people, from clock-ins
    const days = [...new Set(cs.map(c => c.d))];
    let paidNow = 0, costNow = 0, stagLetter = 0, stagSpare = 0;
    const coverLetter = new Array(S.SLOTS).fill(0), coverNeed = new Array(S.SLOTS).fill(0);
    for (const d of days) {
      const ids = new Set(cs.filter(c => c.d === d).flatMap(c => c.floor));
      for (const id of ids) { const ck = F.clock.byKey.get(`${id}|${d}`); const h = ck ? (ck.worked || 0) / 60 : 0; paidNow += h; costNow += h * (rateOf(id) || roomRate); }
      const dem = []; for (let i = 0; i < S.SLOTS; i++) { const c = cs.find(z => z.d === d && z.i === i); dem.push(c ? c.required : 0); }
      const a = staggered(dem, true), b = staggered(dem.map(v => v ? v + 1 : 0), true);
      stagLetter += a.paid_hours; stagSpare += b.paid_hours;
      a.cover.forEach((v, i) => { coverLetter[i] += v; coverNeed[i] += dem[i]; });
    }
    const n = Math.max(1, days.length);
    const edge = slots.filter(s => EDGE.has((S.toMin(s.t) - S.DAY_START) / S.SLOT));
    return {
      room_id: room.id, room: roomName(room.id), open_days: days.length, slots,
      edge_spare_adult_hours_per_week: r1(sum(cs.filter(c => EDGE.has(c.i)).map(c => c.surplus * 0.5)) / weeks),
      edge_avg_children: r1(avg(edge.map(s => s.children))), edge_avg_on_floor: r1(avg(edge.map(s => s.on_floor))), edge_avg_need: r1(avg(edge.map(s => s.need))),
      short_half_hours: cs.filter(c => c.short > 0).length,
      pattern_today: { paid_floor_hours_per_week: r1(paidNow / weeks), cost_per_week: r0(costNow / weeks) },
      staggered_8_4_9_5_10_6_to_the_letter: { paid_floor_hours_per_week: r1(stagLetter / weeks), cost_per_week: r0(stagLetter / weeks * roomRate) },
      staggered_with_one_spare: { paid_floor_hours_per_week: r1(stagSpare / weeks), cost_per_week: r0(stagSpare / weeks * roomRate) },
      staggered_cover_vs_need: coverLetter.map((v, i) => ({ t: S.hhmm(S.slotStart(i)), cover: r1(v / n), need: r1(coverNeed[i] / n) })),
      avg_rate: r1(roomRate),
    };
  });
  const edgeTotal = sum(t1rooms.map(r => r.edge_spare_adult_hours_per_week));
  const worst = [...t1rooms].sort((a, b) => b.edge_spare_adult_hours_per_week - a.edge_spare_adult_hours_per_week)[0];
  const t1 = {
    key: 'staffing', title: 'Do we need this many staff, and when?',
    table: { weeks: r1(weeks), rooms: t1rooms.map(r => ({ ...r, slots: r.slots.filter(s => s.spare > 0.4 || s.short_days > 0 || EDGE.has((S.toMin(s.t) - S.DAY_START) / S.SLOT)) })) },
    headline: worst ? `${r1(edgeTotal)} adult-hours a week above the legal need between 08:00–09:00 and 17:00–18:00; most in ${worst.room} (${worst.edge_spare_adult_hours_per_week} h a week: on average ${worst.edge_avg_on_floor} adults for ${worst.edge_avg_children} children who need ${worst.edge_avg_need}).` : 'No room data.',
  };

  // ── Theme 2: what off-ratio time is used for ──
  const kinds = F.activity.kinds;
  const perPerson = [];
  for (const [id, p] of F.off.perPerson) {
    const s = F.staffBy.get(id); if (!s) continue;
    const ev = F.activity.byStaff.get(id) || [];
    const tally = set => { const o = {}; kinds.forEach(k => { o[k] = 0; }); ev.forEach(e => { if (set.has(`${e.d}|${e.i}`)) o[e.kind]++; }); return o; };
    const appM = set => { let m = 0; for (const k of set) { const [d, i] = k.split('|'); const x = F.activity.appMinutes.get(`${id}|${d}|${i}`); if (x) m += x.mins.size; } return m; };
    const offH = p.offSlots.size * 0.5, onH = p.onSlots.size * 0.5;
    const tOff = tally(p.offSlots), tOn = tally(p.onSlots);
    const per = (o, h) => { const r = {}; Object.keys(o).forEach(k => { r[k] = h ? r1(o[k] / h) : null; }); return r; };
    const areas = {}; for (const k of p.offSlots) { const [d, i] = k.split('|'); const x = F.activity.appMinutes.get(`${id}|${d}|${i}`); if (x) Object.entries(x.areas).forEach(([a, n]) => { areas[a] = (areas[a] || 0) + n; }); }
    perPerson.push({ staff_id: id, role: s.role, level: s.level, off_ratio_hours_in_range: r1(p.off_h), hours_in_spare_half_hours: offH, hours_in_needed_half_hours: onH,
      records_per_hour_spare: r1(sum(Object.values(tOff)) / (offH || 1)), records_per_hour_needed: r1(sum(Object.values(tOn)) / (onH || 1)),
      app_minutes_per_hour_spare: offH ? r1(appM(p.offSlots) / offH) : null, app_minutes_per_hour_needed: onH ? r1(appM(p.onSlots) / onH) : null,
      per_hour_spare: per(tOff, offH), per_hour_needed: per(tOn, onH), app_events_by_area_in_spare_time: areas });
  }
  perPerson.sort((a, b) => b.off_ratio_hours_in_range - a.off_ratio_hours_in_range);
  // by time of day: spare half hours at the start, the middle and the end of the day
  const BANDS = [['08:00–09:00', 0, 1], ['09:00–16:00', 2, 15], ['16:00–17:00', 16, 17], ['17:00–18:00', 18, 19]];
  const bands = BANDS.map(([label, a, b]) => {
    let adultH = 0, offH = 0, rec = 0, app = 0;
    for (const c of known) {
      if (c.i < a || c.i > b || !c.floor.length || !c.surplus) continue;
      adultH += c.floor.length * 0.5; offH += c.surplus * 0.5;
      for (const id of c.floor) {
        rec += F.activity.countAt.get(`${id}|${c.d}|${c.i}`) || 0;
        const x = F.activity.appMinutes.get(`${id}|${c.d}|${c.i}`); if (x) app += x.mins.size;
      }
    }
    return { time: label, off_ratio_hours_per_week: r1(offH / weeks), records_per_adult_hour: adultH ? r1(rec / adultH) : null, app_minutes_per_adult_hour: adultH ? r1(app / adultH) : null };
  });
  const byRoom = F.rooms.map(room => ({ room: roomName(room.id), off_ratio_hours_per_week: r1(sum(known.filter(c => c.room === room.id).map(c => c.surplus * 0.5)) / weeks) }));
  const totOff = sum(perPerson.map(p => p.off_ratio_hours_in_range));
  const spareH = sum(perPerson.map(p => p.hours_in_spare_half_hours)), neededH = sum(perPerson.map(p => p.hours_in_needed_half_hours));
  const recSpare = sum(perPerson.map(p => p.records_per_hour_spare * p.hours_in_spare_half_hours)), recNeeded = sum(perPerson.map(p => p.records_per_hour_needed * p.hours_in_needed_half_hours));
  const appSpare = sum(perPerson.map(p => (p.app_minutes_per_hour_spare || 0) * p.hours_in_spare_half_hours));
  // 24 Dec 2026: once the staff notice is agreed, one person's screen minutes are only opened for a stated reason, so they leave
  // this picture. The team figures above are worked out first and do not change. Until then: exactly as before.
  if (F.staff_notice_agreed) perPerson.forEach(p => { delete p.app_minutes_per_hour_spare; delete p.app_minutes_per_hour_needed; delete p.app_events_by_area_in_spare_time; });
  const t2 = {
    key: 'off_ratio', title: 'What off-ratio time is used for',
    table: { record_kinds: kinds, off_ratio_adult_hours_per_week: r1(totOff / weeks),
      team_records_per_hour_spare: r1(recSpare / (spareH || 1)), team_records_per_hour_needed: r1(recNeeded / (neededH || 1)),
      team_app_minutes_per_hour_spare: r1(appSpare / (spareH || 1)), by_time_of_day: bands, by_room: byRoom, people: perPerson.slice(0, 25) },
    headline: `${r1(totOff / weeks)} off-ratio adult-hours a week (${byRoom.map(b => `${b.room} ${b.off_ratio_hours_per_week}`).join(', ')}); at 08:00–09:00 staff saved ${bands[0].records_per_adult_hour ?? 0} records and used the app ${bands[0].app_minutes_per_adult_hour ?? 0} minutes per adult-hour; overall in spare half hours staff saved ${r1(recSpare / (spareH || 1))} records an hour and used the app ${r1(appSpare / (spareH || 1))} minutes an hour, against ${r1(recNeeded / (neededH || 1))} records an hour when they were needed for ratio.`,
  };

  // ── Theme 3: absence patterns and what they cost ──
  const pats = F.absence.patterns.people.filter(p => p.flags.some(f => f.area === 'absence'))
    .map(p => ({ staff_id: p.staff_id, patterns: p.flags.filter(f => f.area === 'absence').map(f => f.label) }));
  const byPerson = {}; F.absence.unplanned.forEach(u => { byPerson[u.staff_id] = (byPerson[u.staff_id] || 0) + 1; });
  const t3 = {
    key: 'absence', title: 'Absence patterns and what they cost',
    table: { range_days: openDays.length, unplanned_staff_days: F.absence.cost.unplanned_days, by_staff: byPerson, cost: F.absence.cost,
      protected_days_left_out: F.absence.protectedLeftOut, patterns_12_months: pats, off_together: F.absence.patterns.together.map(t => ({ staff_a: t.a, staff_b: t.b, days_off_together_in_12_months: t.days, days_expected_if_by_chance: t.by_chance })),
      note: 'Absence reason is a category only (sick, family, other). Protected absence is left out of every count.' },
    headline: `${F.absence.cost.unplanned_days} unplanned staff-days in the range (${F.absence.cost.unplanned_hours} h, about ${money(F.absence.cost.paid_cost_if_paid)} if paid, ${F.absence.cost.overtime_hours_on_absence_days} h of overtime on those days); ${pats.length} people show a 12-month pattern worth a kind conversation.`,
  };

  // ── Theme 4: qualified and unqualified balance ──
  const comfortable = F.comfortableL3 || 0.5;
  const t4rooms = F.rooms.map(room => {
    const cs = known.filter(c => c.room === room.id && c.children > 0);
    const slots = [];
    for (let i = 0; i < S.SLOTS; i++) {
      const x = cs.filter(c => c.i === i); if (!x.length) continue;
      slots.push({ t: S.hhmm(S.slotStart(i)), l3: r1(avg(x.map(c => c.levels.l3))), l2: r1(avg(x.map(c => c.levels.l2))), unqualified: r1(avg(x.map(c => c.levels.unq))),
        unknown: r1(avg(x.map(c => c.levels.unknown))), apprentices: r1(avg(x.map(c => c.levels.appr))), statutory_rule_missed_days: x.filter(c => c.qual === 'fail').length,
        below_comfortable_mix_days: x.filter(c => c.floor.length && c.levels.l3 / c.floor.length < comfortable).length });
    }
    const fails = slots.filter(s => s.statutory_rule_missed_days > 0);
    return { room_id: room.id, room: roomName(room.id), under_2s: cs.some(c => c.bands.under2 > 0), slots, statutory_under2s_level3_rule_missed_half_hours: sum(fails.map(s => s.statutory_rule_missed_days)),
      statutory_under2s_level3_rule_missed_at: fails.map(s => `${s.t} (${s.statutory_rule_missed_days} days)`), below_comfortable_mix_half_hours: sum(slots.map(s => s.below_comfortable_mix_days)) };
  });
  const pfaFail = [...new Set(known.filter(c => c.pfa === 'fail').map(c => `${c.d} ${c.t}`))].length;
  const team = { l3: counting.filter(s => s.level >= 3).length, l2: counting.filter(s => s.level === 2).length, unqualified: counting.filter(s => s.level != null && s.level < 2).length,
    unknown: counting.filter(s => s.level == null).length, apprentices: counting.filter(s => s.apprentice).length };
  const near = counting.filter(s => s.apprenticeship && Number(s.apprenticeship.level) >= 3).map(s => ({ staff_id: s.id, apprenticeship_level: s.apprenticeship.level, ends: s.apprenticeship.ends }));
  const worstQ = [...t4rooms].sort((a, b) => b.statutory_under2s_level3_rule_missed_half_hours - a.statutory_under2s_level3_rule_missed_half_hours)[0];
  const t4 = {
    key: 'qualifications', title: 'Qualified and unqualified balance',
    table: { comfortable_rule: `at least ${Math.round(comfortable * 100)}% of the people on the floor are level 3 or above (a setting, not the law)`, team_counting_on_ratio: team, rooms: t4rooms.map(r => ({ ...r, slots: r.slots.filter(s => s.statutory_rule_missed_days || s.below_comfortable_mix_days) })), half_hours_with_no_paediatric_first_aider_on_site: pfaFail, near_level_3: near },
    headline: worstQ && worstQ.statutory_under2s_level3_rule_missed_half_hours ? `${worstQ.room} missed the under-2s level 3 rule in ${worstQ.statutory_under2s_level3_rule_missed_half_hours} half hours, at ${worstQ.statutory_under2s_level3_rule_missed_at.slice(0, 3).join(', ')}; the team has ${team.l3} level 3+, ${team.l2} level 2, ${team.unqualified} unqualified, ${team.unknown} not recorded.`
      : `No half hour missed the under-2s level 3 rule; the team has ${team.l3} level 3+, ${team.l2} level 2, ${team.unqualified} unqualified, ${team.unknown} not recorded.`,
  };

  // ── Theme 5: observations and children's progress per key group ──
  const groups = F.obs.per.filter(p => p.key_children || p.written).map(p => ({ ...p }));
  const withKids = groups.filter(g => g.key_children);
  const low = withKids.filter(g => g.obs_per_key_child_per_month != null).sort((a, b) => a.obs_per_key_child_per_month - b.obs_per_key_child_per_month)[0];
  const t5 = {
    key: 'observations', title: 'Observations and children\'s progress per key group',
    table: { months: F.obs.months, key_groups: groups, written_by_hour: F.obs.byHour },
    headline: withKids.length ? `${withKids.length} key groups: ${r1(avg(withKids.map(g => g.obs_per_key_child_per_month || 0)))} observations per key child per month on average${low ? `, lowest ${low.obs_per_key_child_per_month} (staff ${low.staff_id}'s group of ${low.key_children})` : ''}; ${sum(withKids.map(g => g.key_children_with_obs))} of ${sum(withKids.map(g => g.key_children))} key children had at least one.` : 'No key groups recorded.',
  };

  // ── Theme 6: communication ──
  const cm = F.comms.per.filter(p => p.notices_sent || p.parent_replies || p.supervisions);
  const sent = sum(cm.map(p => p.notices_sent)), read = sum(cm.map(p => p.notices_read));
  const missers = cm.filter(p => p.notices_sent >= 2 && p.pct_read != null && p.pct_read < 50).map(p => p.staff_id);
  const t6 = {
    key: 'communication', title: 'Communication: are notices read, and who misses them',
    table: { notices_posted: F.comms.posts, team_pct_read: sent ? Math.round(100 * read / sent) : null, unanswered_parent_messages: F.comms.unansweredParentMessages, people: cm, read_under_half: missers },
    headline: sent ? `${Math.round(100 * read / sent)}% of staff notices were read (${read} of ${sent}); ${missers.length} people read fewer than half; ${F.comms.unansweredParentMessages} parent messages in the range have no staff reply.` : 'No staff notices were posted in the range.',
  };

  const t7 = { key: 'try', title: 'Three things to try this month', table: { from_themes: [t1, t2, t3, t4, t5, t6].map(t => ({ theme: t.title, headline: t.headline })) }, headline: '' };

  // ── charts (page only) ──
  const heat = F.rooms.map(room => ({ room_id: room.id, room: roomName(room.id), slots: Array.from({ length: S.SLOTS }, (_, i) => {
    const x = F.off.perRoomSlot.get(`${room.id}|${i}`);
    return { t: S.hhmm(S.slotStart(i)), spare: x ? r1((x.surplus_h - x.short_h) * 2 / x.days) : null, children: x ? r1(x.children / x.days) : null, need: x ? r1(x.required / x.days) : null, on: x ? r1(x.floor / x.days) : null };
  }) }));
  const charts = {
    heatmap: heat,
    off_ratio: perPerson.slice(0, 20).map(p => ({ staff_id: p.staff_id, off_ratio_hours: p.off_ratio_hours_in_range, records_spare: p.records_per_hour_spare, records_needed: p.records_per_hour_needed, app_spare: p.app_minutes_per_hour_spare, app_needed: p.app_minutes_per_hour_needed })),
    qualifications: t4rooms.map(r => ({ room: r.room, slots: r.slots.map(s => ({ t: s.t, l3: s.l3, l2: s.l2, unqualified: s.unqualified, unknown: s.unknown })) })),
  };
  return { themes: [t1, t2, t3, t4, t5, t6, t7], charts, weeks: r1(weeks), open_days: openDays.length };
}

module.exports = { build, staggered };
