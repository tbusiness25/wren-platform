'use strict';
const express      = require('express');
const router       = express.Router();
const { getPool }  = require('../db/pool');
const authenticate = require('../middleware/auth');
const AdmZip       = require('adm-zip');

router.use(authenticate);

// 29 Oct: these routes had no role check, and 'inspection' is on HR_ALLOW (staff's own phones):
// any member of staff could open anyone's briefing — a leader's briefing lists the open
// safeguarding concerns and the last 90 days' referrals — plus the readiness, gap analysis,
// crib sheet and export. Outside Roost only the shell's inspection-day banner (GET /active,
// wren-shell-v2.js) is used. Non-managers keep that and their OWN briefing; the rest is
// manager-only.
const { hasRole } = require('../middleware/auth');
const { certificatesFor, computeTrainingMatrix } = require('../lib/training-matrix');
const { firstAid } = require('../lib/rota-data');
router.use((req, res, next) => {
  if (hasRole(req.user, 'manager', 'deputy_manager', 'admin', 'owner', 'headteacher')) return next();
  if (req.method === 'GET' && req.path === '/active') return next();
  const own = req.path.match(/^\/[^/]+\/briefing\/(\d+)(\/acknowledge)?$/);
  if (own && Number(own[1]) === Number(req.user && req.user.id)
      && ((req.method === 'GET' && !own[2]) || (req.method === 'POST' && own[2]))) return next();
  return res.status(403).json({ error: 'Managers only' });
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function rag(score, max) {
  const pct = score / max;
  if (pct >= 0.9) return 'green';
  if (pct >= 0.5) return 'amber';
  return 'red';
}

function daysDiff(dateA, dateB = new Date()) {
  return Math.floor((new Date(dateA) - new Date(dateB)) / 86400000);
}

async function logAccess(db, inspectionId, staffId, action, entityType, entityId, ip) {
  try {
    await db.query(
      `INSERT INTO inspection_access_log(inspection_id,staff_id,action,entity_type,entity_id,ip)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [inspectionId || null, staffId || null, action, entityType || null, entityId || null, ip || null]
    );
  } catch {}
}

// ── Readiness score computation ───────────────────────────────────────────────
// Returns { score: 0-100, categories: [{id,label,rag,score,max,issues:[],link}] }

async function computeReadiness(db, schema) {
  const s = schema || 'ladn';
  const cats = [];

  // 1. DSL / Safeguarding lead training (15pts)
  {
    const { rows: mgrs } = await db.query(
      `SELECT s.id, s.first_name||' '||s.last_name AS name
       FROM ${s}.staff s
       WHERE s.is_active = true AND s.role IN ('manager','room_leader')`
    );
    // The same records and dates as the Training tab and the Single Central Record (task 726).
    const { byStaff } = await certificatesFor(db, ['dsl', 'safeguarding']);
    for (const m of mgrs) {
      const c = byStaff.get(Number(m.id)) || {};
      m.held = [c.dsl, c.safeguarding].filter(Boolean);
      m.latest_expiry = m.held.map(r => r.expires).filter(Boolean).sort().pop() || null;
      m.no_end = m.held.some(r => !r.expires && r.status === 'current');
    }
    const issues = [];
    let pts = 15;
    for (const m of mgrs) {
      if (m.no_end) continue;   // held, and the course never runs out
      if (!m.latest_expiry) {
        issues.push(`${m.name} has no DSL/safeguarding training on record`);
        pts = 0;
      } else if (daysDiff(m.latest_expiry) < 0) {
        issues.push(`${m.name} DSL training expired ${Math.abs(daysDiff(m.latest_expiry))} days ago`);
        pts = Math.min(pts, 0);
      } else if (daysDiff(m.latest_expiry) < 60) {
        issues.push(`${m.name} DSL training expires in ${daysDiff(m.latest_expiry)} days`);
        pts = Math.min(pts, 7);
      }
    }
    cats.push({ id: 'dsl-training', label: 'DSL Safeguarding Training', rag: issues.length === 0 ? 'green' : pts === 0 ? 'red' : 'amber', score: pts, max: 15, issues, link: '/admin/staff/training' });
  }

  // 2. All-staff mandatory training (15pts)
  {
    // The Training tab's grid (task 726). This read one of the two lists, and counted a certificate as run out after it was renewed.
    const { courses, staff } = await computeTrainingMatrix(db);
    const rows = courses.filter(c => c.mandatory !== false).flatMap(c => staff.map(p => ({ name: p.name, course_name: c.name, expiry_date: p.cells[c.key].expiry_date })))
      .filter(r => r.expiry_date && daysDiff(r.expiry_date) < 30);
    const expiredNow  = rows.filter(r => daysDiff(r.expiry_date) < 0);
    const expiringSoon = rows.filter(r => daysDiff(r.expiry_date) >= 0 && daysDiff(r.expiry_date) < 30);
    // 27 Dec 2026 (question 18): a course with nothing on record counts like one that has run out, as a missing DBS does below. It used to
    // cost nothing, so 848 empty squares still scored 15 out of 15. One line a course, not one a person: each line becomes a job to do.
    const gaps = courses.filter(c => c.mandatory !== false).map(c => {
      const none = staff.filter(p => p.cells[c.key].status === 'missing');
      return { course: c.name, none: none.length, waiting: none.filter(p => p.cells[c.key].waiting).length };
    }).filter(g => g.none > 0);
    const issues = [
      ...expiredNow.map(r => `${r.name}: ${r.course_name} expired`),
      ...gaps.map(g => `${g.course}: ${g.none} of ${staff.length} staff have nothing on record${g.waiting ? ` (${g.waiting} waiting for a manager to confirm)` : ''}`),
      ...expiringSoon.map(r => `${r.name}: ${r.course_name} expires in ${daysDiff(r.expiry_date)} days`),
    ];
    const pts = expiredNow.length > 0 || gaps.length > 0 ? 0 : expiringSoon.length > 0 ? 8 : 15;
    cats.push({ id: 'mandatory-training', label: 'Mandatory Training Currency', rag: pts === 15 ? 'green' : pts === 8 ? 'amber' : 'red', score: pts, max: 15, issues, link: '/admin/staff/training' });
  }

  // 3. DBS checks (15pts)
  {
    const { rows } = await db.query(
      `SELECT first_name||' '||last_name AS name, dbs_expiry
       FROM ${s}.staff WHERE is_active = true AND (dbs_expiry IS NULL OR dbs_expiry < CURRENT_DATE + 90)`
    );
    const noRecord   = rows.filter(r => !r.dbs_expiry);
    const expired    = rows.filter(r => r.dbs_expiry && daysDiff(r.dbs_expiry) < 0);
    const expireSoon = rows.filter(r => r.dbs_expiry && daysDiff(r.dbs_expiry) >= 0);
    const issues = [
      ...noRecord.map(r => `${r.name}: no DBS expiry recorded`),
      ...expired.map(r => `${r.name}: DBS expired ${Math.abs(daysDiff(r.dbs_expiry))} days ago`),
      ...expireSoon.map(r => `${r.name}: DBS expires in ${daysDiff(r.dbs_expiry)} days`),
    ];
    const pts = expired.length > 0 || noRecord.length > 0 ? 0 : expireSoon.length > 0 ? 8 : 15;
    cats.push({ id: 'dbs-checks', label: 'DBS Checks', rag: pts === 15 ? 'green' : pts === 8 ? 'amber' : 'red', score: pts, max: 15, issues, link: '/admin/staff/documents' });
  }

  // 4. Risk assessments (10pts)
  {
    const { rows } = await db.query(
      `SELECT title, review_date FROM ${s}.risk_assessments
       WHERE status != 'archived' AND review_date IS NOT NULL AND review_date < CURRENT_DATE`
    );
    const pts = rows.length === 0 ? 10 : rows.length <= 2 ? 5 : 0;
    const issues = rows.map(r => `${r.title}: review overdue since ${new Date(r.review_date).toLocaleDateString('en-GB')}`);
    cats.push({ id: 'risk-assessments', label: 'Risk Assessment Reviews', rag: pts === 10 ? 'green' : pts === 5 ? 'amber' : 'red', score: pts, max: 10, issues, link: '/admin/operations/health-safety' });
  }

  // 5. Fire safety (10pts)
  {
    const { rows } = await db.query(
      `SELECT MAX(drill_date) AS last_drill FROM ${s}.fire_drills`
    );
    const lastDrill = rows[0]?.last_drill;
    const daysAgo = lastDrill ? -daysDiff(lastDrill) : 9999;
    const issues = [];
    let pts = 10;
    if (!lastDrill) {
      issues.push('No fire drill on record');
      pts = 0;
    } else if (daysAgo > 180) {
      issues.push(`Last fire drill was ${daysAgo} days ago (over 6 months)`);
      pts = 0;
    } else if (daysAgo > 90) {
      issues.push(`Last fire drill was ${daysAgo} days ago — consider scheduling another`);
      pts = 5;
    }
    cats.push({ id: 'fire-safety', label: 'Fire Safety (Drills)', rag: pts === 10 ? 'green' : pts === 5 ? 'amber' : 'red', score: pts, max: 10, issues, link: '/admin/operations/health-safety' });
  }

  // 6. Open safeguarding concerns (10pts)
  {
    const { rows } = await db.query(
      `SELECT COUNT(*) AS total,
              COUNT(CASE WHEN escalation_level IN ('lado','mash','police') THEN 1 END) AS escalated,
              COUNT(CASE WHEN dsl_signoff_at IS NULL THEN 1 END) AS unsigned
       FROM ${s}.safeguarding_concerns
       WHERE status NOT IN ('closed','resolved')`
    );
    const r = rows[0];
    const total = parseInt(r.total, 10);
    const escalated = parseInt(r.escalated, 10);
    const unsigned = parseInt(r.unsigned, 10);
    const issues = [];
    let pts = 10;
    if (escalated > 0) { issues.push(`${escalated} concern(s) at LADO/MASH/police escalation level`); pts = 0; }
    if (unsigned > 0)  { issues.push(`${unsigned} concern(s) awaiting DSL sign-off`); pts = Math.min(pts, 5); }
    if (total > 0 && issues.length === 0) { issues.push(`${total} open concern(s) — all signed off`); pts = 8; }
    cats.push({ id: 'safeguarding-concerns', label: 'Safeguarding Concerns Backlog', rag: pts === 10 ? 'green' : pts >= 8 ? 'amber' : 'red', score: pts, max: 10, issues, link: '/admin/safeguarding/concerns' });
  }

  // 7. Compliance events (10pts)
  {
    const { rows } = await db.query(
      `SELECT title, next_due FROM ${s}.compliance_events
       WHERE is_active = true AND next_due < CURRENT_DATE`
    );
    const pts = rows.length === 0 ? 10 : rows.length <= 2 ? 5 : 0;
    const issues = rows.map(r => `${r.title}: overdue since ${new Date(r.next_due).toLocaleDateString('en-GB')}`);
    cats.push({ id: 'compliance-events', label: 'Compliance Events', rag: pts === 10 ? 'green' : pts === 5 ? 'amber' : 'red', score: pts, max: 10, issues, link: '/admin/operations/compliance' });
  }

  // 8. First aid coverage (10pts)
  {
    // The rota's own list of paediatric first aiders (task 726). This read one of the two training lists by course name, so a
    // certificate kept on the other one was reported to an inspector as "no current certificates".
    const { until } = await firstAid(db);
    const { rows: active } = await db.query(`SELECT id FROM ${s}.staff WHERE is_active = true AND COALESCE(is_demo, false) = false`);
    const todayIso = new Date().toISOString().slice(0, 10);
    const rows = active.filter(p => (until.get(Number(p.id)) || '') >= todayIso);
    const issues = [];
    let pts = 10;
    if (rows.length === 0) {
      issues.push('No current paediatric/first aid certificates on record');
      pts = 0;
    } else if (rows.length < 2) {
      issues.push('Only one first-aider — recommend at least 2 current');
      pts = 5;
    }
    cats.push({ id: 'first-aid', label: 'First Aid Coverage', rag: pts === 10 ? 'green' : pts === 5 ? 'amber' : 'red', score: pts, max: 10, issues, link: '/admin/staff/training' });
  }

  // 9. Single Central Record / policies (5pts — simple flag)
  {
    const { rows } = await db.query(
      `SELECT COUNT(*) AS cnt FROM ${s}.staff WHERE is_active = true AND dbs_number IS NULL`
    );
    const missing = parseInt(rows[0].cnt, 10);
    const pts = missing === 0 ? 5 : 0;
    const issues = missing > 0 ? [`${missing} active staff member(s) have no DBS number recorded (SCR gap)`] : [];
    cats.push({ id: 'scr', label: 'Single Central Record', rag: pts === 5 ? 'green' : 'red', score: pts, max: 5, issues, link: '/admin/staff/documents' });
  }

  const total = cats.reduce((s, c) => s + c.score, 0);
  const maxTotal = cats.reduce((s, c) => s + c.max, 0);
  return { score: total, max: maxTotal, pct: Math.round((total / maxTotal) * 100), categories: cats };
}

// ── Generate action items for an inspection ───────────────────────────────────

async function generateActionItems(db, inspectionId, schema) {
  const readiness = await computeReadiness(db, schema);
  await db.query('DELETE FROM inspection_action_items WHERE inspection_id = $1', [inspectionId]);
  for (const cat of readiness.categories) {
    if (cat.rag === 'green') {
      await db.query(
        `INSERT INTO inspection_action_items(inspection_id,category,description,rag_status,evidence_link)
         VALUES($1,$2,$3,$4,$5)`,
        [inspectionId, cat.id, cat.label + ': compliant ✓', 'green', cat.link]
      );
    } else {
      for (const issue of cat.issues) {
        await db.query(
          `INSERT INTO inspection_action_items(inspection_id,category,description,rag_status,evidence_link)
           VALUES($1,$2,$3,$4,$5)`,
          [inspectionId, cat.id, issue, cat.rag, cat.link]
        );
      }
      if (cat.issues.length === 0) {
        await db.query(
          `INSERT INTO inspection_action_items(inspection_id,category,description,rag_status,evidence_link)
           VALUES($1,$2,$3,$4,$5)`,
          [inspectionId, cat.id, cat.label + ': review required', cat.rag, cat.link]
        );
      }
    }
  }
  return readiness;
}

// ── EIF / EYFS gap analysis ───────────────────────────────────────────────────

// b772 (2026-12-18): the early years gap analysis is no longer four hard-coded 2019 judgements with
// stock strengths. It is the ONE self-evaluation (src/lib/quality.js): the renewed evaluation areas
// from src/lib/ofsted-framework.js, the leaders' own strengths and gaps where they have saved them,
// and otherwise Wren's draft from the evidence cards (labelled as a draft). The school editions'
// themes below are unchanged (out of scope for b772).
async function earlyYearsGapAnalysis(db) {
  const FW = require('../lib/ofsted-framework');
  const Q = require('../lib/quality');
  const fw = FW.framework();
  let r = null;
  try { r = await Q.readiness(db, {}); } catch (e) { /* b772 migration not applied on this schema: areas only */ }
  const themes = [];
  for (const a of fw.areas) {
    let d = null;
    if (r) { try { d = await Q.areaDetail(db, a.key, {}); } catch (_) { d = null; } }
    const leader = d && (d.leader.grade || d.leader.strengths || d.leader.gaps.length) ? d.leader : null;
    const lines = s => String(s || '').split('\n').map(x => x.replace(/^[•\-\s]+/, '').trim()).filter(Boolean);
    themes.push({
      id: a.key, label: a.label, grade_type: a.grade_type,
      leader_grade: leader && leader.grade ? (FW.grade(a.key, leader.grade) || {}).label : null,
      wren_draft: d && d.draft.band_label ? d.draft.band_label : null,
      source: leader ? 'leaders' : d ? 'wren_draft' : 'none',
      strengths: leader ? lines(leader.strengths) : d ? d.draft.strengths.map(s => s.text) : [],
      weaknesses: leader ? leader.gaps.map(g => g.text + (g.root_cause ? ` (why: ${g.root_cause})` : '')) : d ? d.draft.gaps.map(g => g.text) : [],
      narrative: leader
        ? `The leaders’ own view${leader.updated_at ? ', last saved ' + String(leader.updated_at).slice(0, 10) : ''}. Not an Ofsted grade.`
        : d ? `Wren’s draft from the setting’s records: ${d.draft.basis} The leaders have not saved their own view of this area yet.`
            : 'Nothing saved for this area yet. Open Quality and inspection to self-evaluate it.',
      actions_open: d ? d.actions.filter(t => t.status === 'open' || t.status === 'in_progress').length : 0,
    });
  }
  return { framework: fw.version, framework_label: fw.label, guidance_notice: fw.guidance.change_ahead.notice, themes };
}

async function computeGapAnalysis(db, schema, framework) {
  const isEYFS = !framework || /eyfs|^ey-/.test(framework);
  if (isEYFS) return earlyYearsGapAnalysis(db);

  const themes = [
    {
      id: 'quality-education',
      label: 'Quality of Education',
      strengths: ['Curriculum planned sequentially across year groups', 'Assessment data tracked termly'],
      weaknesses: [],
      narrative: 'The curriculum is designed to give all pupils the knowledge and skills to succeed. Assessment informs intervention and catch-up.',
    },
    {
      id: 'behaviour-attitudes',
      label: 'Behaviour & Attitudes',
      strengths: ['Behaviour policy clear and consistently applied', 'Exclusion data reviewed regularly'],
      weaknesses: [],
      narrative: 'Behaviour expectations are high and consistently upheld. Pupils feel safe and respected.',
    },
    {
      id: 'personal-development',
      label: 'Personal Development',
      strengths: ['SMSC embedded across curriculum', 'Attendance monitored with early intervention'],
      weaknesses: [],
      narrative: 'Pupils\' wider development — including careers, citizenship and wellbeing — is actively promoted.',
    },
    {
      id: 'leadership',
      label: 'Leadership & Management',
      strengths: ['SIP evidence-based and ambitious', 'Governance robust and challenging'],
      weaknesses: [],
      narrative: 'Leaders are clear about the school\'s strengths and areas for development, and have the capacity to drive improvement.',
    },
  ];

  return { framework: framework, themes };
}

// ── Build briefing data per staff role ────────────────────────────────────────

async function buildBriefingData(db, schema, staffId, inspectionId) {
  const s = schema || 'ladn';
  const { rows: [staff] } = await db.query(
    `SELECT id, first_name, last_name, role FROM ${s}.staff WHERE id = $1`, [staffId]
  );
  if (!staff) return null;

  const role = staff.role;
  const name = `${staff.first_name} ${staff.last_name}`;

  // Common: today's planned activities
  const { rows: activities } = await db.query(
    `SELECT title, room_id FROM ${s}.curriculum_activities WHERE activity_date = CURRENT_DATE LIMIT 5`
  ).catch(() => ({ rows: [] }));

  const briefing = { staffId, name, role, generatedAt: new Date().toISOString(), sections: [] };

  if (['manager', 'admin', 'room_leader'].includes(role)) {
    // DSL / leadership briefing
    const { rows: concerns } = await db.query(
      `SELECT id, category, status, severity, escalation_level, created_at
       FROM ${s}.safeguarding_concerns WHERE status NOT IN ('closed','resolved') ORDER BY created_at DESC LIMIT 20`
    ).catch(() => ({ rows: [] }));
    const { rows: recentReferrals } = await db.query(
      `SELECT id, category, referral_agency, referral_date FROM ${s}.safeguarding_concerns
       WHERE is_referral = true AND referral_date >= CURRENT_DATE - 90 ORDER BY referral_date DESC LIMIT 10`
    ).catch(() => ({ rows: [] }));
    const readiness = await computeReadiness(db, s);

    briefing.sections = [
      { title: 'Your Role During the Inspection', body: 'As manager/DSL, you are the main point of contact for the inspector. Remain calm, factual, and refer to the evidence in Wren.' },
      { title: 'Whole-Setting Readiness Score', body: `Current readiness: ${readiness.pct}%. Key gaps: ${readiness.categories.filter(c => c.rag !== 'green').map(c => c.label).join(', ') || 'None identified'}.` },
      { title: 'Open Safeguarding Concerns', items: concerns.map(c => `#${c.id} — ${c.category} (${c.status}${c.escalation_level ? ', ' + c.escalation_level : ''})`) },
      { title: 'Recent Referrals (last 90 days)', items: recentReferrals.map(r => `${r.referral_agency} — ${r.category} — ${new Date(r.referral_date).toLocaleDateString('en-GB')}`) },
      { title: 'What Inspectors Are Likely to Ask', items: ['How do you ensure all staff training is current?', 'Walk me through your last safeguarding referral.', 'How do you monitor ratios?', 'What is your self-evaluation process?', 'How do you support children with SEND?'] },
      { title: "Today's Activities", items: activities.map(a => a.title) },
    ];
  } else {
    // Practitioner briefing
    const { rows: myObs } = await db.query(
      `SELECT c.first_name||' '||c.last_name AS child_name, o.obs_type, o.created_at
       FROM ${s}.observations o JOIN ${s}.children c ON c.id = o.child_id
       WHERE o.created_by = $1 AND o.created_at >= CURRENT_DATE - 30 ORDER BY o.created_at DESC LIMIT 5`,
      [staffId]
    ).catch(() => ({ rows: [] }));

    briefing.sections = [
      { title: 'Your Role During the Inspection', body: 'Be natural and continue with your normal day. If an inspector speaks to you, answer honestly. You don\'t need to have every answer — "I\'ll check with the manager" is always fine.' },
      { title: 'What Inspectors Might Ask You', items: ['Tell me about a recent observation you made.', 'How do you decide on activities for the children?', 'How do you support a child\'s next steps?', 'What do you do if you have a safeguarding concern?', 'How do you involve parents in their child\'s learning?'] },
      { title: 'Where to Find Your Evidence', body: 'Your observations are in Wren → EY Learning → Observations. Learning journeys are per-child. Your planning is in Wren → Curriculum.' },
      { title: 'Your Recent Observations', items: myObs.map(o => `${o.child_name} — ${o.obs_type} (${new Date(o.created_at).toLocaleDateString('en-GB')})`) },
      { title: "Today's Planned Activities", items: activities.map(a => a.title) },
      { title: 'A Few Things You\'ve Done Well', body: `You have ${myObs.length} observations in the last 30 days. Keep going — that evidence matters.` },
    ];
  }

  return briefing;
}

// ── Routes ────────────────────────────────────────────────────────────────────

// GET /api/inspection/readiness — real-time score (no active inspection needed)
router.get('/readiness', async (req, res) => {
  try {
    const db = getPool();
    const schema = req.user?.schema || 'ladn';
    const result = await computeReadiness(db, schema);
    await logAccess(db, null, req.user?.id, 'readiness_check', null, null, req.ip);
    res.json(result);
  } catch (err) {
    console.error('readiness error', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/inspection/active — currently active inspection (if any)
router.get('/active', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT * FROM inspection_modes WHERE status = 'active' ORDER BY created_at DESC LIMIT 1`
    );
    res.json({ inspection: rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/inspection — list inspections
router.get('/', async (req, res) => {
  try {
    const db = getPool();
    const { rows } = await db.query(
      `SELECT im.*, s.first_name||' '||s.last_name AS created_by_name
       FROM inspection_modes im
       LEFT JOIN staff s ON s.id = im.created_by
       ORDER BY im.created_at DESC LIMIT 50`
    );
    res.json({ inspections: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/inspection — create new inspection
router.post('/', async (req, res) => {
  try {
    const db = getPool();
    const { type, notified_at, expected_arrival, inspector_name, inspector_org, framework_used } = req.body;
    if (!type) return res.status(400).json({ error: 'type required' });
    const schema = req.user?.schema || 'ladn';

    // Cancel any currently active inspections first
    await db.query(
      `UPDATE inspection_modes SET status = 'cancelled' WHERE status = 'active'`
    );

    const { rows: [inspection] } = await db.query(
      `INSERT INTO inspection_modes(type,notified_at,expected_arrival,inspector_name,inspector_org,framework_used,created_by)
       VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [type, notified_at || new Date(), expected_arrival || null, inspector_name || null, inspector_org || 'Ofsted', framework_used || 'ofsted-eyfs-2025', req.user?.id || null]
    );

    // Generate action items
    const readiness = await generateActionItems(db, inspection.id, schema);

    await logAccess(db, inspection.id, req.user?.id, 'inspection_created', 'inspection_modes', String(inspection.id), req.ip);

    // Write audit log entry
    await db.query(
      `INSERT INTO audit_log(actor_type,actor_id,actor_email,action,entity_type,entity_id,edition,ip)
       VALUES('staff',$1,$2,'inspection_started','inspection_modes',$3,$4,$5)`,
      [req.user?.id, req.user?.email, String(inspection.id), req.app.get('wren_edition') || 'admin', req.ip]
    ).catch(() => {});

    res.json({ inspection, readiness });
  } catch (err) {
    console.error('inspection create error', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Ofsted Crib Sheet (phone-call one-pager) ──────────────────────────────────

router.get('/crib-sheet', async (req, res) => {
  try {
    const schema = req.user?.schema || 'ladn';
    const db = getPool();

    // Opening hours (from settings if available, otherwise default)
    const { rows: settingsRows } = await db.query(
      `SELECT key, value FROM ${schema}.settings WHERE key IN ('opening_time', 'closing_time', 'opening_days')`
    );
    const settings = settingsRows.reduce((acc, r) => ({ ...acc, [r.key]: r.value }), {});
    const openingHours = settings.opening_time && settings.closing_time
      ? `${settings.opening_time} - ${settings.closing_time}`
      : '8:00am - 6:00pm'; // LADN default from CLAUDE.md
    const openingDays = settings.opening_days || 'Monday - Friday';

    // Total staff on roll (active)
    const { rows: [{ total_staff }] } = await db.query(
      `SELECT COUNT(*) AS total_staff FROM ${schema}.staff WHERE is_active = true`
    );

    // Total children on roll (active)
    const { rows: [{ total_children }] } = await db.query(
      `SELECT COUNT(*) AS total_children FROM ${schema}.children WHERE is_active = true`
    );

    // EAL (English as Additional Language)
    const { rows: [{ eal_count }] } = await db.query(
      `SELECT COUNT(*) AS eal_count
       FROM ${schema}.children c
       LEFT JOIN ${schema}.child_about_me a ON c.id = a.child_id
       WHERE c.is_active = true AND a.eal = true`
    );

    // Pupil Premium / EYPP
    const { rows: [{ pp_count }] } = await db.query(
      `SELECT COUNT(*) AS pp_count
       FROM ${schema}.children c
       LEFT JOIN ${schema}.child_about_me a ON c.id = a.child_id
       WHERE c.is_active = true AND (a.pupil_premium = true OR c.pupil_premium = true OR c.eypp_eligible = true)`
    );

    // 2-year funded
    const { rows: [{ two_year_funded }] } = await db.query(
      `SELECT COUNT(*) AS two_year_funded
       FROM ${schema}.children c
       LEFT JOIN ${schema}.child_about_me a ON c.id = a.child_id
       WHERE c.is_active = true AND (c.two_year_funded = true OR a.two_year_funded = true)`
    );

    // 3&4-year funded (15 or 30 hours)
    const { rows: [{ three_four_funded }] } = await db.query(
      `SELECT COUNT(*) AS three_four_funded
       FROM ${schema}.children c
       LEFT JOIN ${schema}.child_about_me a ON c.id = a.child_id
       WHERE c.is_active = true
         AND (c.funded_hours_15 = true OR c.funded_hours_30 = true
              OR a.three_four_year_funded = true OR a.thirty_hour_funded = true)`
    );

    // b724 (9 Dec 2026): who is funded is recorded on the funding allocation for the current
    // term (child_funding), which is what bills and the claim to the council are worked out from.
    // The tick-boxes read above (children.funded_hours_15/_30, two_year_funded and the About Me
    // copies) are not kept up: on live they said 2 two-year-olds and no 3-4s when 21 children
    // were funded. Where the setting has allocations for the current term they are the answer;
    // a setting with none (a demo, a new install) keeps the tick-box counts.
    let fundedByAllocation = null;
    try {
      const { rows: fa } = await db.query(
        `SELECT f.funding_type, COUNT(DISTINCT f.child_id)::int AS n
           FROM ${schema}.child_funding f
           JOIN ${schema}.funding_terms t ON t.id = f.term_id AND t.is_current = true
           JOIN ${schema}.children c ON c.id = f.child_id AND c.is_active = true
          WHERE COALESCE(f.funding_type, 'none') <> 'none'
          GROUP BY 1`
      );
      if (fa.length) {
        const BAND = { under_2: 'under2', '2yr_working': 'two', '2yr_disadvantaged': 'two', two_year: 'two', extended: 'threeFour', universal: 'threeFour' };
        fundedByAllocation = { under2: 0, two: 0, threeFour: 0 };
        for (const r of fa) if (BAND[r.funding_type]) fundedByAllocation[BAND[r.funding_type]] += r.n;
      }
    } catch (_) { /* no funding tables in this schema: keep the tick-box counts */ }

    // Aged 2 (2-3 years old)
    const { rows: [{ aged_2 }] } = await db.query(
      `SELECT COUNT(*) AS aged_2
       FROM ${schema}.children
       WHERE is_active = true
         AND date_of_birth >= CURRENT_DATE - INTERVAL '3 years'
         AND date_of_birth < CURRENT_DATE - INTERVAL '2 years'`
    );

    // Aged 3&4 (3-5 years old)
    const { rows: [{ aged_3_4 }] } = await db.query(
      `SELECT COUNT(*) AS aged_3_4
       FROM ${schema}.children
       WHERE is_active = true
         AND date_of_birth >= CURRENT_DATE - INTERVAL '5 years'
         AND date_of_birth < CURRENT_DATE - INTERVAL '3 years'`
    );

    // SEND (Special Educational Needs)
    const { rows: [{ send_count }] } = await db.query(
      `SELECT COUNT(*) AS send_count
       FROM ${schema}.children c
       LEFT JOIN ${schema}.child_about_me a ON c.id = a.child_id
       WHERE c.is_active = true AND (a.send = true OR c.send_needs = true OR c.sen_status IS NOT NULL)`
    );

    // Child protection / safeguarding flagged
    const { rows: [{ safeguarding_count }] } = await db.query(
      `SELECT COUNT(*) AS safeguarding_count
       FROM ${schema}.children c
       LEFT JOIN ${schema}.child_about_me a ON c.id = a.child_id
       WHERE c.is_active = true
         AND (a.safeguarding_flag = true OR c.looked_after = true OR a.children_of_concern = true)`
    );

    res.json({
      openingHours,
      openingDays,
      totalStaff: parseInt(total_staff, 10),
      totalChildren: parseInt(total_children, 10),
      eal: parseInt(eal_count, 10),
      pupilPremium: parseInt(pp_count, 10),
      twoYearFunded: fundedByAllocation ? fundedByAllocation.two : parseInt(two_year_funded, 10),
      threeFourFunded: fundedByAllocation ? fundedByAllocation.threeFour : parseInt(three_four_funded, 10),
      underTwoFunded: fundedByAllocation ? fundedByAllocation.under2 : null,   // b724: new, shown where a page asks for it
      fundedSource: fundedByAllocation ? 'allocation' : 'tick-boxes',
      aged2: parseInt(aged_2, 10),
      aged3_4: parseInt(aged_3_4, 10),
      send: parseInt(send_count, 10),
      safeguarding: parseInt(safeguarding_count, 10),
      // b772: the planning-call brief, from the one self-evaluation (leaders' own grade per area,
      // priorities with root causes, actions and what they changed, curriculum ambition, inclusion,
      // counts of children with EYPP / SEND / EHC plan / known to social care). null where the
      // b772 tables are not applied. Counts only; no child is named.
      planningCall: await require('../lib/quality').planningCall(db).catch(() => null),
    });
  } catch (err) {
    console.error('crib-sheet error', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/inspection/:id — get inspection with action items
router.get('/:id', async (req, res) => {
  try {
    const db = getPool();
    const { rows: [inspection] } = await db.query(
      `SELECT im.*, s.first_name||' '||s.last_name AS created_by_name
       FROM inspection_modes im
       LEFT JOIN staff s ON s.id = im.created_by
       WHERE im.id = $1`, [req.params.id]
    );
    if (!inspection) return res.status(404).json({ error: 'Not found' });

    const { rows: actionItems } = await db.query(
      `SELECT ai.*, s.first_name||' '||s.last_name AS resolved_by_name
       FROM inspection_action_items ai
       LEFT JOIN staff s ON s.id = ai.resolved_by
       WHERE ai.inspection_id = $1 ORDER BY
         CASE rag_status WHEN 'red' THEN 0 WHEN 'amber' THEN 1 ELSE 2 END, category, id`,
      [req.params.id]
    );

    await logAccess(db, req.params.id, req.user?.id, 'inspection_viewed', 'inspection_modes', req.params.id, req.ip);

    res.json({ inspection, actionItems });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/inspection/:id — update inspection metadata
router.put('/:id', async (req, res) => {
  try {
    const db = getPool();
    const { inspector_name, inspector_org, expected_arrival, actual_arrival, framework_used } = req.body;
    const { rows: [inspection] } = await db.query(
      `UPDATE inspection_modes
       SET inspector_name = COALESCE($2, inspector_name),
           inspector_org  = COALESCE($3, inspector_org),
           expected_arrival = COALESCE($4, expected_arrival),
           actual_arrival   = COALESCE($5, actual_arrival),
           framework_used   = COALESCE($6, framework_used)
       WHERE id = $1 RETURNING *`,
      [req.params.id, inspector_name, inspector_org, expected_arrival, actual_arrival, framework_used]
    );
    if (!inspection) return res.status(404).json({ error: 'Not found' });
    res.json({ inspection });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/inspection/:id/refresh — re-run readiness and regenerate action items
router.post('/:id/refresh', async (req, res) => {
  try {
    const db = getPool();
    const schema = req.user?.schema || 'ladn';
    const readiness = await generateActionItems(db, req.params.id, schema);
    await logAccess(db, req.params.id, req.user?.id, 'readiness_refreshed', null, null, req.ip);
    res.json({ readiness });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/inspection/:id/action-items/:itemId/resolve
router.patch('/:id/action-items/:itemId/resolve', async (req, res) => {
  try {
    const db = getPool();
    const { rows: [item] } = await db.query(
      `UPDATE inspection_action_items
       SET resolved_at = NOW(), resolved_by = $3
       WHERE id = $1 AND inspection_id = $2 RETURNING *`,
      [req.params.itemId, req.params.id, req.user?.id || null]
    );
    if (!item) return res.status(404).json({ error: 'Not found' });
    await logAccess(db, req.params.id, req.user?.id, 'action_item_resolved', 'inspection_action_items', req.params.itemId, req.ip);
    res.json({ item });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/inspection/:id/gap-analysis
router.get('/:id/gap-analysis', async (req, res) => {
  try {
    const db = getPool();
    const schema = req.user?.schema || 'ladn';
    const { rows: [inspection] } = await db.query(
      'SELECT framework_used FROM inspection_modes WHERE id = $1', [req.params.id]
    );
    const result = await computeGapAnalysis(db, schema, inspection?.framework_used);
    await logAccess(db, req.params.id, req.user?.id, 'gap_analysis_viewed', null, null, req.ip);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/inspection/:id/briefings — list briefings
router.get('/:id/briefings', async (req, res) => {
  try {
    const db = getPool();
    const schema = req.user?.schema || 'ladn';
    // Get all active staff
    const { rows: staffList } = await db.query(
      `SELECT s.id, s.first_name||' '||s.last_name AS name, s.role,
              b.id AS briefing_id, b.generated_at, b.acknowledged_at
       FROM ${schema}.staff s
       LEFT JOIN inspection_briefings b ON b.staff_id = s.id AND b.inspection_id = $1
       WHERE s.is_active = true ORDER BY s.role, s.first_name`,
      [req.params.id]
    );
    res.json({ staff: staffList });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/inspection/:id/briefing/:staffId — generate briefing data
router.get('/:id/briefing/:staffId', async (req, res) => {
  try {
    const db = getPool();
    const schema = req.user?.schema || 'ladn';
    const data = await buildBriefingData(db, schema, req.params.staffId, req.params.id);
    if (!data) return res.status(404).json({ error: 'Staff not found' });

    // Upsert briefing record
    await db.query(
      `INSERT INTO inspection_briefings(inspection_id, staff_id, role, generated_at)
       VALUES($1, $2, $3, NOW())
       ON CONFLICT DO NOTHING`,
      [req.params.id, req.params.staffId, data.role]
    ).catch(() => {});

    await logAccess(db, req.params.id, req.user?.id, 'briefing_viewed', 'staff', req.params.staffId, req.ip);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/inspection/:id/briefing/:staffId/acknowledge
router.post('/:id/briefing/:staffId/acknowledge', async (req, res) => {
  try {
    const db = getPool();
    await db.query(
      `UPDATE inspection_briefings SET acknowledged_at = NOW()
       WHERE inspection_id = $1 AND staff_id = $2`,
      [req.params.id, req.params.staffId]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/inspection/:id/close — close the inspection
router.post('/:id/close', async (req, res) => {
  try {
    const db = getPool();
    const { outcome_judgement, outcome_summary } = req.body;
    const { rows: [inspection] } = await db.query(
      `UPDATE inspection_modes
       SET status = 'complete', closed_at = NOW(), closed_by = $2,
           outcome_judgement = $3, outcome_summary = $4
       WHERE id = $1 RETURNING *`,
      [req.params.id, req.user?.id || null, outcome_judgement || null, outcome_summary || null]
    );
    if (!inspection) return res.status(404).json({ error: 'Not found' });

    await logAccess(db, req.params.id, req.user?.id, 'inspection_closed', 'inspection_modes', req.params.id, req.ip);
    await db.query(
      `INSERT INTO audit_log(actor_type,actor_id,actor_email,action,entity_type,entity_id,edition,ip)
       VALUES('staff',$1,$2,'inspection_closed','inspection_modes',$3,$4,$5)`,
      [req.user?.id, req.user?.email, String(req.params.id), req.app.get('wren_edition') || 'admin', req.ip]
    ).catch(() => {});

    res.json({ inspection });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/inspection/:id/retrospective — post-inspection review data
router.get('/:id/retrospective', async (req, res) => {
  try {
    const db = getPool();
    const { rows: accessLog } = await db.query(
      `SELECT al.action, al.entity_type, al.entity_id, al.accessed_at,
              s.first_name||' '||s.last_name AS staff_name
       FROM inspection_access_log al
       LEFT JOIN staff s ON s.id = al.staff_id
       WHERE al.inspection_id = $1 ORDER BY al.accessed_at ASC`,
      [req.params.id]
    );
    const { rows: actionItems } = await db.query(
      `SELECT * FROM inspection_action_items WHERE inspection_id = $1 ORDER BY rag_status, category`,
      [req.params.id]
    );
    const { rows: [inspection] } = await db.query(
      `SELECT * FROM inspection_modes WHERE id = $1`, [req.params.id]
    );
    res.json({ inspection, accessLog, actionItems });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/inspection/:id/export — generate evidence pack ZIP
router.post('/:id/export', async (req, res) => {
  try {
    const db = getPool();
    const schema = req.user?.schema || 'ladn';
    const { password } = req.body;

    const { rows: [inspection] } = await db.query(
      `SELECT * FROM inspection_modes WHERE id = $1`, [req.params.id]
    );
    if (!inspection) return res.status(404).json({ error: 'Not found' });

    const readiness  = await computeReadiness(db, schema);
    const gapAnalysis = await computeGapAnalysis(db, schema, inspection.framework_used);

    const { rows: actionItems } = await db.query(
      `SELECT * FROM inspection_action_items WHERE inspection_id = $1 ORDER BY rag_status, category`,
      [req.params.id]
    );
    const { rows: accessLog } = await db.query(
      `SELECT al.*, s.first_name||' '||s.last_name AS staff_name
       FROM inspection_access_log al LEFT JOIN staff s ON s.id = al.staff_id
       WHERE al.inspection_id = $1 ORDER BY al.accessed_at`,
      [req.params.id]
    );
    const { rows: staffList } = await db.query(
      `SELECT id, first_name||' '||last_name AS name, role, dbs_expiry FROM ${schema}.staff WHERE is_active = true ORDER BY role, first_name`
    );
    const { rows: concerns } = await db.query(
      `SELECT id, category, status, severity, created_at FROM ${schema}.safeguarding_concerns ORDER BY created_at DESC LIMIT 50`
    ).catch(() => ({ rows: [] }));

    const zip = new AdmZip();

    // Manifest
    const manifest = {
      school: 'Your Nursery',
      generated: new Date().toISOString(),
      inspection: {
        id: inspection.id,
        type: inspection.type,
        framework: inspection.framework_used,
        inspector: inspection.inspector_name,
        notified_at: inspection.notified_at,
        expected_arrival: inspection.expected_arrival,
      },
      readiness_score: readiness.pct,
      notice: 'This pack contains controlled school data. Do not distribute outside the inspection team.',
    };
    zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2)));

    // Readiness report HTML
    const readinessHtml = `<!DOCTYPE html><html><head><title>Inspection Readiness Report</title>
<style>body{font-family:Arial,sans-serif;margin:40px;color:#333}h1{color:#1e3a5f}
.green{color:#22c55e}.amber{color:#f59e0b}.red{color:#ef4444}
table{width:100%;border-collapse:collapse}td,th{padding:8px;border:1px solid #ddd}
.footer{margin-top:40px;font-size:0.8em;color:#666;border-top:1px solid #ddd;padding-top:10px}
</style></head><body>
<h1>Inspection Readiness Report</h1>
<p><strong>Setting:</strong> Your Nursery, 123 Example Lane, AB1 2CD</p>
<p><strong>Date generated:</strong> ${new Date().toLocaleString('en-GB')}</p>
<p><strong>Readiness score:</strong> <strong>${readiness.pct}%</strong> (${readiness.score}/${readiness.max})</p>
<h2>Compliance Categories</h2>
<table><tr><th>Category</th><th>Status</th><th>Score</th><th>Issues</th></tr>
${readiness.categories.map(c => `<tr>
  <td>${c.label}</td>
  <td class="${c.rag}">${c.rag.toUpperCase()}</td>
  <td>${c.score}/${c.max}</td>
  <td>${c.issues.join('<br>') || '—'}</td>
</tr>`).join('')}
</table>
<div class="footer">This pack contains controlled school data. Do not distribute outside the inspection team.</div>
</body></html>`;
    zip.addFile('01-readiness-report.html', Buffer.from(readinessHtml));

    // Gap analysis
    const gapHtml = `<!DOCTYPE html><html><head><title>EIF Gap Analysis</title>
<style>body{font-family:Arial,sans-serif;margin:40px;color:#333}h1,h2{color:#1e3a5f}
ul{padding-left:20px}.strength{color:#22c55e}.weakness{color:#ef4444}
.narrative{background:#f5f5f5;padding:12px;border-left:4px solid #1e3a5f;margin:10px 0}
.footer{margin-top:40px;font-size:0.8em;color:#666;border-top:1px solid #ddd;padding-top:10px}
</style></head><body>
<h1>Gap Analysis — ${gapAnalysis.framework}</h1>
<p><strong>Generated:</strong> ${new Date().toLocaleString('en-GB')}</p>
${gapAnalysis.themes.map(t => `<h2>${t.label}</h2>
<h3 class="strength">Strengths</h3><ul>${t.strengths.map(s => `<li>${s}</li>`).join('')}</ul>
${t.weaknesses.length ? `<h3 class="weakness">Areas to address</h3><ul>${t.weaknesses.map(w => `<li>${w}</li>`).join('')}</ul>` : ''}
<div class="narrative"><strong>Suggested narrative:</strong> ${t.narrative}</div>`).join('')}
<div class="footer">This pack contains controlled school data. Do not distribute outside the inspection team.</div>
</body></html>`;
    zip.addFile('02-gap-analysis.html', Buffer.from(gapHtml));

    // Action items
    const actionsJson = JSON.stringify({ inspection_id: inspection.id, generated: new Date().toISOString(), items: actionItems }, null, 2);
    zip.addFile('03-action-items.json', Buffer.from(actionsJson));

    // Staff list (SCR-style)
    const staffJson = JSON.stringify({ generated: new Date().toISOString(), staff: staffList }, null, 2);
    zip.addFile('04-staff-register.json', Buffer.from(staffJson));

    // Safeguarding concerns snapshot (anonymised IDs only for export)
    const concernsExport = concerns.map(c => ({ id: c.id, category: c.category, status: c.status, severity: c.severity, created: new Date(c.created_at).toLocaleDateString('en-GB') }));
    zip.addFile('05-safeguarding-concerns-snapshot.json', Buffer.from(JSON.stringify(concernsExport, null, 2)));

    // Access log
    zip.addFile('06-access-audit-log.json', Buffer.from(JSON.stringify(accessLog, null, 2)));

    // b772: the pack regrouped by Ofsted's evaluation areas. One folder per area: the leaders' own
    // view (grade, strengths, gaps with root causes), the evidence cards (counts, with the Wren page
    // behind each) and the improvement actions. Plus the planning-call brief. No child is named.
    try {
      const FW = require('../lib/ofsted-framework');
      const Q = require('../lib/quality');
      const fw = FW.framework();
      let n = 0;
      for (const a of fw.areas) {
        n++;
        const d = await Q.areaDetail(db, a.key, {});
        if (!d) continue;
        const dir = `by-area/${String(n).padStart(2, '0')}-${a.key.replace(/_/g, '-')}/`;
        zip.addFile(dir + 'self-evaluation.json', Buffer.from(JSON.stringify({
          area: a.label, framework: fw.label, note: 'The leaders’ own view. Not an Ofsted grade.',
          leaders_grade: (FW.grade(a.key, d.leader.grade) || {}).label || null, strengths: d.leader.strengths, gaps: d.leader.gaps,
          last_saved: d.leader.updated_at, wrens_draft: { band: d.draft.band_label, basis: d.draft.basis, label: 'Wren’s draft from the records. Not an Ofsted grade.' },
        }, null, 2)));
        zip.addFile(dir + 'evidence-cards.json', Buffer.from(JSON.stringify(d.evidence.cards.map(c => ({
          card: c.label, shows: c.detail || c.no_data, says: c.direction, where_in_wren: c.link })), null, 2)));
        zip.addFile(dir + 'actions.json', Buffer.from(JSON.stringify(d.actions.map(t => ({
          task: t.id, action: t.title, root_cause: t.root_cause, due: t.due_date, status: t.status, done_on: t.completed_on })), null, 2)));
      }
      zip.addFile('00-planning-call-brief.json', Buffer.from(JSON.stringify(await Q.planningCall(db), null, 2)));
    } catch (e) { console.error('export: by-area pack skipped:', e.message); }

    await logAccess(db, req.params.id, req.user?.id, 'evidence_pack_exported', 'inspection_modes', req.params.id, req.ip);
    await db.query(
      `INSERT INTO audit_log(actor_type,actor_id,actor_email,action,entity_type,entity_id,edition,ip)
       VALUES('staff',$1,$2,'evidence_pack_exported','inspection_modes',$3,$4,$5)`,
      [req.user?.id, req.user?.email, String(req.params.id), req.app.get('wren_edition') || 'admin', req.ip]
    ).catch(() => {});

    const zipBuffer = zip.toBuffer();
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="inspection-evidence-${inspection.id}-${new Date().toISOString().slice(0,10)}.zip"`,
      'Content-Length': zipBuffer.length,
    });
    res.send(zipBuffer);
  } catch (err) {
    console.error('export error', err);
    res.status(500).json({ error: err.message });
  }
});

// ── b772 (2026-12-18): after the notification call, and the reflective discussion ─────────────
// The checklist items are Wren's wording of what the early years inspection information asks a
// provider to do once notified; the reflective discussion is the halfway point where the inspector
// asks "how the emerging evidence aligns with their self-evaluation". Both are saved on the
// inspection row (notification_checklist, reflective_notes: additive columns).
const NOTIFICATION_CHECKLIST = [
  { key: 'parents', label: 'Tell parents the inspection is happening', hint: 'Ofsted asks you to let parents know, so they can give their views.' },
  { key: 'poster', label: 'Put up the inspection notice where parents will see it', hint: 'The notice Ofsted sends with the notification.' },
  { key: 'nominee', label: 'Decide who the nominee is', hint: 'The person who is the inspector’s main contact on the day.' },
  { key: 'adjustments', label: 'Tell the inspector about any reasonable adjustments', hint: 'For leaders or staff who need them, including for the conversations on the day.' },
  { key: 'planning_call', label: 'Have the planning-call brief open for the call', hint: 'Your own grade for each area, curriculum ambition, inclusion approach and the children counts.' },
  { key: 'case_samples', label: 'Agree the case samples and tell the key persons', hint: 'Usually a child with an EHC plan, a child known to social care and a child who gets EYPP.' },
  { key: 'meet', label: 'Arrange for the DSL and the SENCo to be free, and a time for parents', hint: 'The inspector arranges to meet each of them.' },
  { key: 'documents', label: 'Have DBS and vetting records and paediatric first-aid certificates to hand', hint: 'These are the documents inspectors must see.' },
  { key: 'staff', label: 'Tell the team, calmly', hint: 'Normal day. Nobody is graded individually.' },
];
router.get('/:id/day', async (req, res) => {
  try {
    const { rows: [row] } = await getPool().query(`SELECT id, status, notification_checklist, reflective_notes FROM inspection_modes WHERE id = $1`, [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Not found' });
    const FW = require('../lib/ofsted-framework');
    res.json({ checklist: NOTIFICATION_CHECKLIST.map(c => Object.assign({}, c, { done: !!(row.notification_checklist || {})[c.key] })),
      reflective: row.reflective_notes || {}, areas: FW.areas().map(a => ({ key: a.key, label: a.label, grades: FW.gradesFor(a.key).map(g => ({ key: g.key, label: g.label })) })),
      reflective_note: 'Halfway through, the inspector discusses how the emerging evidence lines up with your own view. Note what was said for each area, and any indicative grade the inspector shared. These are your notes, not Ofsted’s record.' });
  } catch (err) {
    if (err && err.code === '42703') return res.status(503).json({ error: 'schema_not_applied', message: 'Needs migrations/2026-12-18-b772-quality-inspection.sql.' });
    res.status(500).json({ error: 'Something went wrong.' });
  }
});
router.put('/:id/day', async (req, res) => {
  try {
    const b = req.body || {}; const db = getPool();
    const { rows: [row] } = await db.query(`SELECT notification_checklist, reflective_notes FROM inspection_modes WHERE id = $1`, [req.params.id]);
    if (!row) return res.status(404).json({ error: 'Not found' });
    const checklist = Object.assign({}, row.notification_checklist || {});
    for (const c of NOTIFICATION_CHECKLIST) if (b.checklist && c.key in b.checklist) { if (b.checklist[c.key]) checklist[c.key] = checklist[c.key] || new Date().toISOString(); else delete checklist[c.key]; }
    const FW = require('../lib/ofsted-framework');
    const reflective = Object.assign({}, row.reflective_notes || {});
    for (const a of FW.areas()) {
      const x = b.reflective && b.reflective[a.key];
      if (!x) continue;
      reflective[a.key] = { note: String(x.note || '').slice(0, 2000), indicative: FW.grade(a.key, x.indicative) ? x.indicative : null, at: new Date().toISOString() };
    }
    await db.query(`UPDATE inspection_modes SET notification_checklist = $2::jsonb, reflective_notes = $3::jsonb WHERE id = $1`, [req.params.id, JSON.stringify(checklist), JSON.stringify(reflective)]);
    await logAccess(db, req.params.id, req.user?.id, 'inspection_day_notes_saved', 'inspection_modes', req.params.id, req.ip);
    res.json({ ok: true });
  } catch (err) {
    if (err && err.code === '42703') return res.status(503).json({ error: 'schema_not_applied', message: 'Needs migrations/2026-12-18-b772-quality-inspection.sql.' });
    res.status(500).json({ error: 'Something went wrong.' });
  }
});

module.exports = router;
// b356 (2026-09-24): the inspection toolkit's evidence dispatcher reuses this Setting Report
// Card scoring rather than re-implementing DSL/DBS/mandatory-training checks — see
// src/routes/inspection-toolkit.js. Attaching a property to the exported router does not change
// what require('./inspection') returns to any existing mount (an Express router is a function,
// and this just adds a named property to it).
module.exports.computeReadiness = computeReadiness;
