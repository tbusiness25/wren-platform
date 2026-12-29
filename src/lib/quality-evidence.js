'use strict';
/**
 * quality-evidence.js — b772 (2026-12-18). The evidence cards the report card did not already
 * compute, one list per renewed Ofsted evaluation area. They are METRICS in the report card's own
 * shape and run inside its engine (src/lib/report-card.js loads this file), so there is ONE
 * computation, ONE nightly snapshot and ONE cache for every number on Quality and inspection.
 *
 * Rules these cards keep (same as the report card's HONESTY block):
 *  · counts and percentages only. No child, parent or staff name, id or free text ever leaves here;
 *  · a source that does not exist or has never been used is `no data`, never a zero;
 *  · an INFO card (weight 0) carries a fact and a direction but no score: it never moves an
 *    area's number. Used where "more" is not "better" (accidents, behaviour logs, sickness).
 *  · every card names the Wren page that holds the rows behind it.
 *
 * Reads only. Nothing here writes.
 */
const trendsLib = (() => { try { return require('./setting-trends'); } catch (_) { return null; } })();

module.exports = function extraMetrics(h) {
  const { share, againstTarget, noData } = h;
  /** An information card: a fact, a direction ('supports' | 'weakens' | 'neutral'), no score. */
  const info = (detail, direction, extra) => Object.assign({ score: null, info: true, direction: direction || 'neutral', detail }, extra || {});
  const one = async (ctx, sql, params) => (await ctx.db.query(sql, params || [])).rows[0];
  const LIVE_CHILD = `c.is_active = true AND COALESCE(c.is_demo, false) = false`;
  const LIVE_STAFF = `s.is_active = true AND COALESCE(s.is_demo, false) = false`;
  const areaCov = (tr, short) => (tr.coverage.areas || []).find(a => a.area_short === short && !a.suppressed && a.value != null) || null;
  const trendWord = (now, before) => before === 0 && now === 0 ? 'none in either period' : now > before ? `up from ${before}` : now < before ? `down from ${before}` : `the same as the ${before} before`;

  return [
    /* ══════════ CURRICULUM AND TEACHING ══════════ */
    {
      key: 'ct_areas_evidenced', domain: 'curriculum_teaching', weight: 2,
      label: 'Areas of learning evidenced this term',
      why: 'The curriculum has to cover all seven areas of learning. An area few children have any recorded learning in is an area the curriculum may be leaving to chance.',
      link: '/lookback.html', sources: ['observations', 'framework_statements', 'observation_standards'],
      async run(ctx) {
        const tr = await ctx.trends(); if (!tr) return noData('The term trends could not be built.');
        const rows = (tr.coverage.areas || []).filter(a => !a.suppressed && a.value != null);
        if (!rows.length || !tr.cohort.children) return noData('No children on roll this term, or too few to show.');
        const avg = rows.reduce((s, a) => s + a.value, 0) / rows.length;
        const low = rows.slice().sort((a, b) => a.value - b.value)[0], high = rows.slice().sort((a, b) => b.value - a.value)[0];
        return { score: Math.round(avg), value: Math.round(avg * 10) / 10, unit: '%', numerator: null, denominator: tr.cohort.children,
          detail: `In ${tr.term.label}, on average ${Math.round(avg)}% of the ${tr.cohort.children} children have an observation in each area of learning. Most: ${high.area} (${high.value}%). Least: ${low.area} (${low.value}%).` };
      },
    },
    {
      key: 'ct_comm_language', domain: 'curriculum_teaching', weight: 2,
      label: 'Communication and language evidenced',
      why: 'The toolkit asks for "a strong focus on English vocabulary, oral language and language comprehension". It underpins the other six areas.',
      link: '/lookback.html', sources: ['observations', 'framework_statements'],
      async run(ctx) {
        const tr = await ctx.trends(); const a = tr && areaCov(tr, 'C&L');
        if (!a) return noData('Too few children, or no observations tagged to an area this term.');
        return share(a.children_evidenced, a.of, { detail: `${a.children_evidenced} of ${a.of} children have an observation tagged to Communication and Language in ${tr.term.label}.` });
      },
    },
    {
      key: 'ct_maths_literacy', domain: 'curriculum_teaching', weight: 2,
      label: 'Early maths and literacy evidenced',
      why: 'The June 2026 toolkit added a prompt on teaching mathematics explicitly. Wren’s September 2026 curriculum review found maths under-covered here.',
      link: '/lookback.html', sources: ['observations', 'framework_statements'],
      async run(ctx) {
        const tr = await ctx.trends(); const m = tr && areaCov(tr, 'Maths'), l = tr && areaCov(tr, 'Lit');
        if (!m || !l) return noData('Too few children, or no observations tagged to an area this term.');
        const num = Math.min(m.children_evidenced, l.children_evidenced);
        return share(num, m.of, { detail: `Mathematics: ${m.children_evidenced} of ${m.of} children (${m.value}%). Literacy: ${l.children_evidenced} of ${l.of} (${l.value}%). The middle figure across the seven areas is ${tr.coverage.median_pct}%. Scored on the lower of the two.` });
      },
    },
    {
      key: 'ct_intent_published', domain: 'curriculum_teaching', weight: 1,
      label: 'Rooms with a published curriculum intent',
      why: 'Inspectors ask leaders about their curriculum ambition on the planning call, and practitioners what they want children to learn and why.',
      link: '/roost/curriculum.html', sources: ['curriculum_intent', 'rooms'],
      async run(ctx) {
        const r = await one(ctx, `SELECT (SELECT count(*)::int FROM rooms) AS den,
          (SELECT count(DISTINCT room_id)::int FROM curriculum_intent WHERE status = 'published') AS num,
          (SELECT count(DISTINCT room_id)::int FROM curriculum_intent WHERE status <> 'published') AS drafts`);
        if (!r.den) return noData('No rooms set up.');
        return share(Math.min(r.num, r.den), r.den, { detail: `${r.num} of ${r.den} rooms have a published curriculum intent${r.drafts ? `; ${r.drafts} more ${r.drafts === 1 ? 'is' : 'are'} in draft` : ''}.` });
      },
    },
    {
      key: 'ct_walkrounds', domain: 'curriculum_teaching', weight: 1,
      label: 'Rooms with a shared observation this term',
      why: 'Inspectors observe alongside leaders. Leaders who walk the rooms regularly know what teaching is typically like, which is what the grading discussion rests on.',
      link: '/quality-practice.html#walk', sources: ['quality_walkrounds', 'rooms'],
      async run(ctx) {
        const r = await one(ctx, `SELECT (SELECT count(*)::int FROM rooms) AS den,
          (SELECT count(DISTINCT room_id)::int FROM quality_walkrounds WHERE walked_on > current_date - 120 AND room_id IS NOT NULL) AS num,
          (SELECT count(*)::int FROM quality_walkrounds WHERE walked_on > current_date - 120) AS n`);
        if (!r.den) return noData('No rooms set up.');
        return share(Math.min(r.num, r.den), r.den, { detail: `${r.n} walk-round ${r.n === 1 ? 'note' : 'notes'} in the last four months, covering ${r.num} of ${r.den} rooms.` });
      },
    },
    {
      key: 'ct_environment', domain: 'curriculum_teaching', weight: 1,
      label: 'Rooms with an environment audit in 12 months',
      why: 'The toolkit counts "the equipment adults provide" and "the physical environment" as part of teaching.',
      link: '/quality-practice.html#environment', sources: ['environment_assessments', 'rooms'],
      async run(ctx) {
        const r = await one(ctx, `SELECT (SELECT count(*)::int FROM rooms) AS den,
          (SELECT count(DISTINCT room_id)::int FROM environment_assessments WHERE assessed_at > current_date - 365 AND room_id IS NOT NULL) AS num`);
        if (!r.den) return noData('No rooms set up.');
        return share(Math.min(r.num, r.den), r.den, { detail: `${r.num} of ${r.den} rooms have an environment audit dated in the last 12 months.` });
      },
    },

    /* ══════════ ACHIEVEMENT ══════════ */
    {
      key: 'ach_assessed_progress', domain: 'achievement', weight: 0,
      label: 'Progress Wren can show this term',
      why: 'Achievement is "the progress that children make from their starting points". Wren can only show it for children whose tracking has been assessed.',
      link: '/lookback.html', sources: ['framework_tracker'],
      async run(ctx) {
        const tr = await ctx.trends(); if (!tr || !tr.attainment) return noData('The term trends could not be built.');
        const a = tr.attainment;
        if (!a.available) return info(a.why || 'Wren can’t show progress yet because the tracking isn’t assessed.', 'weakens');
        const pct = a.cohort ? Math.round(100 * a.assessed_children / a.cohort) : 0;
        return info(`${a.assessed_children} of ${a.cohort} children (${pct}%) have assessed tracking in ${tr.term.label}. Data confidence: ${tr.confidence ? tr.confidence.label.toLowerCase() : 'not rated'}.`,
          pct >= 80 ? 'supports' : pct < 50 ? 'weakens' : 'neutral', { numerator: a.assessed_children, denominator: a.cohort });
      },
    },
    {
      key: 'ach_group_gaps', domain: 'achievement', weight: 0,
      label: 'Gaps between groups of children',
      why: 'Inspectors look hardest at disadvantaged children, children with SEND and those known to social care. A group 20 points behind the rest is a question you will be asked.',
      link: '/lookback.html', sources: ['observations', 'children'],
      async run(ctx) {
        const tr = await ctx.trends(); if (!tr) return noData('The term trends could not be built.');
        const gaps = (tr.flags || []).filter(f => f.kind === 'group_gap'), blind = (tr.flags || []).filter(f => f.kind === 'attribute_missing');
        const blindNote = blind.length ? ` ${blind.length} child ${blind.length === 1 ? 'detail is' : 'details are'} too often blank to compare on (see Look back).` : '';
        if (!gaps.length) return info(`No group of five or more children is more than 20 points behind the rest in any area this term.${blindNote}`, blind.length ? 'neutral' : 'supports');
        return info(`${gaps.length} gap${gaps.length === 1 ? '' : 's'} of more than 20 points between a group and the rest this term (groups of five or more only).${blindNote}`, 'weakens', { numerator: gaps.length });
      },
    },
    {
      key: 'ach_two_year_checks', domain: 'achievement', weight: 2,
      label: 'Progress checks at age 2 on file',
      why: 'The progress check at age two is an EYFS requirement and one of the things an inspector looks at when case sampling.',
      link: '/reports.html', sources: ['children', 'reports'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*)::int AS den,
            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM reports r WHERE r.child_id = c.id AND r.report_type = 'two_year_check'))::int AS num
          FROM children c
         WHERE ${LIVE_CHILD} AND c.date_of_birth IS NOT NULL
           AND c.date_of_birth <= current_date - interval '36 months' AND c.date_of_birth > current_date - interval '48 months'
           AND c.start_date IS NOT NULL AND c.start_date < c.date_of_birth + interval '33 months'`);
        if (!r.den) return noData('No children aged three who were here before they turned 2 years 9 months.');
        return share(r.num, r.den, { detail: `${r.num} of ${r.den} three-year-olds who joined before 2 years 9 months have a progress check at age 2 saved in Wren. A check kept on paper or in another system is not counted.` });
      },
    },
    {
      key: 'ach_termly_reports', domain: 'achievement', weight: 1,
      label: 'Children with a progress update this term',
      why: 'A written update each term is how parents and the next key person know what a child can now do.',
      link: '/reports.html', sources: ['children', 'reports'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*)::int AS den,
            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM reports r WHERE r.child_id = c.id
              AND r.report_type IN ('termly_update','termly_progress','summative','two_year_check','transition') AND r.created_at > current_date - 150))::int AS num
          FROM children c WHERE ${LIVE_CHILD} AND c.start_date IS NOT NULL AND c.start_date < current_date - 56`);
        if (!r.den) return noData('No children who have been on roll for eight weeks.');
        return share(r.num, r.den, { detail: `${r.num} of ${r.den} children on roll for eight weeks or more have a progress update or report written in the last five months.` });
      },
    },

    /* ══════════ INCLUSION ══════════ */
    {
      key: 'inc_support_plans', domain: 'inclusion', weight: 2,
      label: 'Children on the SEN register with a written plan',
      why: 'The toolkit looks at whether needs are identified "quickly and accurately" and met. A register entry without a plan is a label, not support.',
      link: '/roost/sen.html', sources: ['sen_register', 'sen_play_plans'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*)::int AS den,
            count(*) FILTER (WHERE (g.support_plan IS NOT NULL AND btrim(g.support_plan::text) NOT IN ('', '{}', '[]', 'null'))
               OR g.first_plan_date IS NOT NULL OR COALESCE(g.current_plan_number, 0) > 0)::int AS num
          FROM sen_register g WHERE g.is_active IS NOT FALSE`);
        if (!r.den) return noData('No children on the SEN register.');
        return share(r.num, r.den, { detail: `${r.num} of ${r.den} children on the SEN register have a support plan recorded.` });
      },
    },
    {
      key: 'inc_home_language', domain: 'inclusion', weight: 1,
      label: 'Children with a home language recorded',
      why: 'You cannot plan for a child learning English as an additional language if the record does not say what they speak at home.',
      link: '/children.html', sources: ['children'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*)::int AS den,
            count(*) FILTER (WHERE c.home_language IS NOT NULL AND btrim(c.home_language) <> '')::int AS num,
            count(*) FILTER (WHERE c.home_language IS NOT NULL AND btrim(c.home_language) <> '' AND c.home_language !~* '^\\s*english')::int AS eal
          FROM children c WHERE ${LIVE_CHILD}`);
        if (!r.den) return noData('No active children on roll.');
        return share(r.num, r.den, { detail: `${r.num} of ${r.den} children have a home language on their record; ${r.eal} of those speak a language other than English at home.` });
      },
    },
    {
      key: 'inc_eypp', domain: 'inclusion', weight: 0,
      label: 'Early years pupil premium',
      why: 'On the planning call the inspector asks how EYPP is spent and what difference it makes, and may pick a child who gets it as a case sample.',
      link: '/funding.html', sources: ['children'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*) FILTER (WHERE c.eypp_eligible)::int AS n, count(*)::int AS den FROM children c WHERE ${LIVE_CHILD}`);
        if (!r.den) return noData('No active children on roll.');
        if (!r.n) return info(`No child is recorded as eligible for EYPP out of ${r.den}. If that is wrong, the funding record needs correcting before the planning call.`, 'neutral', { numerator: 0, denominator: r.den });
        return info(`${r.n} of ${r.den} children are recorded as eligible for EYPP. Wren does not hold what the money was spent on: keep a line per child (what, why, what changed) with the self-evaluation.`, 'neutral', { numerator: r.n, denominator: r.den });
      },
    },
    {
      key: 'inc_social_care', domain: 'inclusion', weight: 0,
      label: 'Children known to social care',
      why: 'The inclusion area names children "known (or previously known) to children’s social care". The inspector will ask how many and may case-sample one.',
      link: '/children.html', sources: ['children'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*) FILTER (WHERE c.looked_after IS TRUE OR (c.social_worker_name IS NOT NULL AND btrim(c.social_worker_name) <> ''))::int AS n, count(*)::int AS den FROM children c WHERE ${LIVE_CHILD}`);
        if (!r.den) return noData('No active children on roll.');
        return info(`${r.n} of ${r.den} children have a social worker or looked-after status on their record. A count only: who they are is on the child record.`, 'neutral', { numerator: r.n, denominator: r.den });
      },
    },

    /* ══════════ BEHAVIOUR, ATTITUDES AND ESTABLISHING ROUTINES ══════════ */
    {
      key: 'bar_behaviour_trend', domain: 'behaviour_routines', weight: 0,
      label: 'Behaviour logs and incidents, last 90 days',
      why: 'Leaders are expected to "know how effective their practice is, including through analysing patterns and trends". The number matters less than knowing why it moved.',
      link: '/roost/accidents.html', sources: ['behaviour_log', 'incidents'],
      async run(ctx) {
        if (!ctx.counts.incidents && !(await ctx.count('behaviour_log'))) return noData('No incident or behaviour log has ever been recorded.');
        const r = await one(ctx, `SELECT
          (SELECT count(*)::int FROM incidents WHERE incident_type !~* 'accident|injury' AND incident_date > current_date - 90) AS inc_now,
          (SELECT count(*)::int FROM incidents WHERE incident_type !~* 'accident|injury' AND incident_date <= current_date - 90 AND incident_date > current_date - 180) AS inc_before`);
        let b = { now: 0, before: 0 };
        try { const x = await one(ctx, `SELECT count(*) FILTER (WHERE log_date > current_date - 90)::int AS now, count(*) FILTER (WHERE log_date <= current_date - 90 AND log_date > current_date - 180)::int AS before FROM behaviour_log`); b = x; } catch (_) { /* no behaviour log on this edition */ }
        const now = r.inc_now + b.now, before = r.inc_before + b.before;
        return info(`${now} behaviour ${now === 1 ? 'record' : 'records'} (incidents that were not accidents, plus behaviour logs) in the last 90 days, ${trendWord(now, before)} in the 90 days before.`, 'neutral', { numerator: now, denominator: before });
      },
    },
    {
      key: 'bar_absence_reasons', domain: 'behaviour_routines', weight: 2,
      label: 'Absences with a reason recorded',
      why: 'The toolkit says "children missing early years education might indicate safeguarding concerns". An absence nobody asked about is the one that matters.',
      link: '/attendance-monitoring.html', sources: ['attendance'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*) FILTER (WHERE absent)::int AS den,
            count(*) FILTER (WHERE absent AND absence_reason IS NOT NULL AND btrim(absence_reason) <> '')::int AS num
          FROM attendance WHERE date > current_date - 60`);
        if (!r.den) return noData('No absence has been recorded in the last 60 days.');
        return share(r.num, r.den, { detail: `${r.num} of ${r.den} absences in the last 60 days have a reason recorded.` });
      },
    },

    /* ══════════ CHILDREN'S WELFARE AND WELLBEING ══════════ */
    {
      key: 'ww_accident_trend', domain: 'welfare_wellbeing', weight: 0,
      label: 'Accidents, last 90 days',
      why: 'Inspectors may ask for accident records. What they want to hear is that leaders look at the pattern (where, when, which room) and changed something.',
      link: '/roost/accidents.html#tab=trends', sources: ['incidents'],
      async run(ctx) {
        if (!ctx.counts.incidents) return noData('No accident has ever been recorded.');
        const r = await one(ctx, `SELECT count(*) FILTER (WHERE incident_date > current_date - 90)::int AS now,
            count(*) FILTER (WHERE incident_date <= current_date - 90 AND incident_date > current_date - 180)::int AS before
          FROM incidents WHERE incident_type ~* 'accident|injury'`);
        return info(`${r.now} ${r.now === 1 ? 'accident' : 'accidents'} recorded in the last 90 days, ${trendWord(r.now, r.before)} in the 90 days before.`, 'neutral', { numerator: r.now, denominator: r.before });
      },
    },
    {
      key: 'ww_accident_parent_told', domain: 'welfare_wellbeing', weight: 2,
      label: 'Accidents where the parent was told',
      why: 'The EYFS requires parents to be told of any accident or injury, and first aid given, the same day or as soon as reasonably practicable.',
      link: '/roost/accidents.html', sources: ['incidents'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*)::int AS den,
            count(*) FILTER (WHERE parent_notified IS TRUE OR parent_notified_at IS NOT NULL OR parent_signed_at IS NOT NULL)::int AS num
          FROM incidents WHERE incident_date > current_date - 90`);
        if (!r.den) return noData('No accident or incident in the last 90 days.');
        return share(r.num, r.den, { detail: `${r.num} of ${r.den} accident and incident records in the last 90 days show the parent was told.` });
      },
    },
    {
      key: 'ww_medicine_consent', domain: 'welfare_wellbeing', weight: 2,
      label: 'Medicine given with consent on record',
      why: 'The EYFS allows medicine only with written permission for that medicine from the parent, with a record each time it is given.',
      link: '/roost/accidents.html#tab=medicine', sources: ['medicine_records'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*)::int AS den,
            count(*) FILTER (WHERE (to_jsonb(m) ->> 'parent_consent') = 'true' OR (to_jsonb(m) ->> 'parent_consent_obtained') = 'true' OR (to_jsonb(m) ->> 'parent_consent_id') IS NOT NULL)::int AS num
          FROM medicine_records m WHERE created_at > current_date - 180`);
        if (!r.den) return noData('No medicine has been recorded in the last six months.');
        return share(r.num, r.den, { detail: `${r.num} of ${r.den} medicine records in the last six months have the parent’s consent recorded.` });
      },
    },
    {
      key: 'ww_sleep_checks', domain: 'welfare_wellbeing', weight: 0,
      label: 'Sleep checks recorded',
      why: 'Safe sleeping is one of the first things an inspector looks at on the day, and the June 2026 toolkit added a standard on safer sleeping, eating and weaning.',
      link: '/room-headcounts.html', sources: ['sleep_checks'],
      async run(ctx) {
        const n = await ctx.count('sleep_checks');
        if (n === null) return noData('Sleep checks are not available on this edition.');
        if (n === 0) return info('No sleep check has ever been recorded in Wren. If checks are kept on paper, say so in the self-evaluation.', 'neutral');
        const r = await one(ctx, `SELECT count(*)::int AS n, count(DISTINCT COALESCE(checked_at, check_time, created_at)::date)::int AS days
          FROM sleep_checks WHERE COALESCE(checked_at, check_time, created_at) > current_date - 30`);
        return info(`${r.n} sleep ${r.n === 1 ? 'check' : 'checks'} recorded on ${r.days} ${r.days === 1 ? 'day' : 'days'} in the last 30 days.`, r.n ? 'supports' : 'weakens', { numerator: r.n });
      },
    },
    {
      key: 'ww_allergies', domain: 'welfare_wellbeing', weight: 1,
      label: 'Allergies recorded so the kitchen can use them',
      why: 'Safer eating: the EYFS requires allergy information to be obtained before a child starts and shared with everyone preparing and serving food.',
      link: '/roost/kitchen.html', sources: ['children'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*)::int AS den,
            count(*) FILTER (WHERE COALESCE(array_length(c.allergens, 1), 0) > 0)::int AS num
          FROM children c
         WHERE ${LIVE_CHILD} AND ((c.allergies IS NOT NULL AND btrim(c.allergies) <> '' AND c.allergies !~* '^\\s*(none|no|n/a|nil|nka)\\b')
            OR COALESCE(array_length(c.allergens, 1), 0) > 0)`);
        if (!r.den) return noData('No active child has an allergy on their record.');
        return share(r.num, r.den, { detail: `${r.den} children have an allergy on their record; for ${r.num} the allergens are ticked, which is what the kitchen day sheet reads.` });
      },
    },
    {
      key: 'ww_illness', domain: 'welfare_wellbeing', weight: 0,
      label: 'Infectious illness, last 90 days',
      why: 'Shows that exclusion periods are followed and outbreaks are noticed. Two or more linked cases may need reporting.',
      link: '/illness-tracker.html', sources: ['infection_cases'],
      async run(ctx) {
        const n = await ctx.count('infection_cases');
        if (n === null) return noData('The illness tracker is not available on this edition.');
        const r = await one(ctx, `SELECT count(*) FILTER (WHERE created_at > current_date - 90)::int AS n,
            count(*) FILTER (WHERE cleared_at IS NULL AND created_at > current_date - 90)::int AS open FROM infection_cases`);
        return info(`${r.n} infectious illness ${r.n === 1 ? 'case' : 'cases'} logged in the last 90 days; ${r.open} not yet cleared to return.`, 'neutral', { numerator: r.n });
      },
    },

    /* ══════════ LEADERSHIP AND GOVERNANCE ══════════ */
    {
      key: 'lg_actions_closed', domain: 'leadership_governance', weight: 2,
      label: 'Improvement actions done by their date',
      why: 'The leadership standards look for actions that are precise and followed through. An action list that only grows is evidence against you.',
      link: '/roost/inspection-ready.html', sources: ['tasks'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*) FILTER (WHERE due_date <= current_date)::int AS den,
            count(*) FILTER (WHERE due_date <= current_date AND status = 'done')::int AS num,
            count(*) FILTER (WHERE status IN ('open','in_progress'))::int AS open,
            count(*) FILTER (WHERE status IN ('open','in_progress') AND (root_cause IS NULL OR btrim(root_cause) = ''))::int AS no_cause
          FROM tasks t WHERE archived_at IS NULL AND status <> 'cancelled'
            AND EXISTS (SELECT 1 FROM unnest(t.tags) g WHERE g LIKE 'ofsted:%')`);
        if (!r.den) return r.open ? Object.assign(noData(`${r.open} improvement ${r.open === 1 ? 'action is' : 'actions are'} open, none due yet.`), { numerator: r.open }) : noData('No improvement action has been made from a gap yet.');
        return share(r.num, r.den, { detail: `${r.num} of ${r.den} improvement actions due by today are done. ${r.open} open${r.no_cause ? `, ${r.no_cause} of them with no root cause written` : ''}.` });
      },
    },
    {
      key: 'lg_staff_turnover', domain: 'leadership_governance', weight: 0,
      label: 'Staff who left in the last 12 months',
      why: 'The toolkit looks at staff wellbeing and workload. Turnover is the number inspectors and parents both notice: know it and know why.',
      link: '/roost/people.html', sources: ['staff'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*) FILTER (WHERE s.is_active)::int AS active,
            count(*) FILTER (WHERE s.termination_date > current_date - 365 AND s.termination_date <= current_date)::int AS left
          FROM staff s WHERE COALESCE(s.is_demo, false) = false AND COALESCE(s.is_volunteer, false) = false`);
        if (!r.active) return noData('No active staff.');
        return info(`${r.left} ${r.left === 1 ? 'person' : 'people'} left in the last 12 months, against a team of ${r.active} today.`, 'neutral', { numerator: r.left, denominator: r.active });
      },
    },
    {
      key: 'lg_staff_sickness', domain: 'leadership_governance', weight: 0,
      label: 'Staff sickness, last 90 days',
      why: 'A count for leaders to read alongside workload and wellbeing. Not a measure of any one person.',
      link: '/roost/time-off.html', sources: ['absence_requests'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*) FILTER (WHERE start_date > current_date - 90)::int AS now,
            count(*) FILTER (WHERE start_date <= current_date - 90 AND start_date > current_date - 180)::int AS before
          FROM absence_requests WHERE absence_type = 'sick' AND COALESCE(status, '') NOT IN ('rejected', 'cancelled')`);
        return info(`${r.now} sickness ${r.now === 1 ? 'absence' : 'absences'} in the last 90 days, ${trendWord(r.now, r.before)} in the 90 days before.`, 'neutral', { numerator: r.now, denominator: r.before });
      },
    },
    {
      key: 'lg_parent_feedback', domain: 'leadership_governance', weight: 0,
      label: 'Parent feedback in the last 12 months',
      why: 'The toolkit looks at "parental and community engagement". The inspector will speak to parents; it helps to already know what they say.',
      link: '/roost/feedback.html', sources: ['survey_responses'],
      async run(ctx) {
        const n = await ctx.count('survey_responses');
        if (n === null) return noData('Surveys are not available on this edition.');
        const r = await one(ctx, `SELECT count(*)::int AS n FROM survey_responses WHERE submitted_at > current_date - 365 AND staff_id IS NULL`);
        return r.n ? info(`${r.n} parent survey ${r.n === 1 ? 'response' : 'responses'} in the last 12 months.`, 'supports', { numerator: r.n })
          : info('No parent survey response in the last 12 months.', 'weakens', { numerator: 0 });
      },
    },
    {
      key: 'lg_practice', domain: 'leadership_governance', weight: 0,
      label: 'Staff who practised inspection questions this month',
      why: 'Inspectors talk to practitioners, not just leaders. A head count only: Ofsted does not grade individual staff and neither does Wren.',
      link: '/quality-practice.html', sources: ['inspection_practice_log', 'staff'],
      async run(ctx) {
        const r = await one(ctx, `SELECT (SELECT count(DISTINCT p.staff_id)::int FROM inspection_practice_log p JOIN staff s ON s.id = p.staff_id AND ${LIVE_STAFF}
              WHERE p.practised_on >= date_trunc('month', current_date)) AS n,
            (SELECT count(*)::int FROM staff s WHERE ${LIVE_STAFF}) AS den`);
        if (!r.den) return noData('No active staff.');
        return info(`Practised this month: ${r.n} of ${r.den}.`, r.n ? 'supports' : 'neutral', { numerator: r.n, denominator: r.den });
      },
    },

    /* ══════════ SAFEGUARDING ══════════ */
    {
      key: 'sg_dsl_cover', domain: 'safeguarding', weight: 3,
      label: 'A safeguarding lead and a deputy named',
      why: 'The toolkit looks for "an appropriate senior member of staff" as designated safeguarding lead, and cover when they are away.',
      link: '/single-central-record.html', sources: ['staff'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*) FILTER (WHERE s.is_dsl)::int AS dsl, count(*) FILTER (WHERE s.is_deputy_dsl AND NOT COALESCE(s.is_dsl, false))::int AS dep FROM staff s WHERE ${LIVE_STAFF}`);
        const n = Math.min(1, r.dsl) + Math.min(1, r.dep);
        return againstTarget(n, 2, { unit: '', detail: `${r.dsl} designated safeguarding ${r.dsl === 1 ? 'lead' : 'leads'} and ${r.dep} ${r.dep === 1 ? 'deputy' : 'deputies'} are marked on the staff records.${r.dep ? '' : ' With no deputy marked, there is no named cover when the lead is away.'}` });
      },
    },
    {
      key: 'sg_concerns_reviewed', domain: 'safeguarding', weight: 3,
      label: 'Concerns looked at by the safeguarding lead',
      why: 'Concerns must be acted on "in a timely way". A concern nobody has reviewed is the record an inspector will open.',
      link: '/admin/safeguarding/concerns', sources: ['safeguarding_concerns'],
      async run(ctx) {
        const n = await ctx.count('safeguarding_concerns');
        if (n === null) return noData('Safeguarding records are not available on this edition.');
        if (n === 0) return noData('No safeguarding concern has ever been logged in Wren.');
        const r = await one(ctx, `SELECT count(*)::int AS den,
            count(*) FILTER (WHERE dsl_reviewed_at IS NOT NULL OR dsl_signoff_at IS NOT NULL OR status IN ('action_taken','closed'))::int AS num,
            count(*) FILTER (WHERE status IN ('new','under_review'))::int AS open,
            count(*) FILTER (WHERE status IN ('new','under_review') AND created_at < now() - interval '7 days')::int AS old
          FROM safeguarding_concerns WHERE created_at > now() - interval '12 months'`);
        if (!r.den) return noData('No safeguarding concern logged in the last 12 months.');
        return share(r.num, r.den, { detail: `${r.num} of ${r.den} concerns logged in the last 12 months have been reviewed or acted on. ${r.open} still open, ${r.old} of them for more than a week. Counts only.` });
      },
    },
    {
      key: 'sg_references', domain: 'safeguarding', weight: 2,
      label: 'Staff with references marked complete',
      why: 'Safer recruitment: inspectors must see vetting records. References are the part most often missing from a single central record.',
      link: '/single-central-record.html', sources: ['staff'],
      async run(ctx) {
        const r = await one(ctx, `SELECT count(*)::int AS den, count(*) FILTER (WHERE s.references_complete IS TRUE)::int AS num,
            count(*) FILTER (WHERE s.references_complete IS NOT NULL)::int AS known FROM staff s WHERE ${LIVE_STAFF}`);
        if (!r.den) return noData('No active staff.');
        if (!r.known) return noData('References have not been recorded for anyone yet.');
        return share(r.num, r.den, { detail: `${r.num} of ${r.den} active staff have references marked complete on the single central record.` });
      },
    },
  ];
};
module.exports.buildTrendsSafe = async function buildTrendsSafe(db) {
  if (!trendsLib) return null;
  try { return await trendsLib.buildTrends(db, { compare: false }); } catch (e) { console.warn('[quality-evidence] trends skipped:', e.message); return null; }
};
