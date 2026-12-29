'use strict';
/* ===========================================================================
 * absence-policy.js — b676 (2026-11-30)
 *
 * The staff Absence Management Policy: where its words come from, how it is
 * put into policies as a DRAFT, and the one step that makes it live.
 *
 * THE TEXT is src/content/policies/absence-management-policy.md. It is a NEW
 * DRAFT (no absence-management policy existed in Wren), written from the
 * Employee Handbook's own sections and from what Wren already enforces. The
 * numbers in it are not typed into the file: they are read from the database
 * when the draft is installed, so the policy says what the system does:
 *   - call-by times, daily contact, self-certification  <- employment_rules (handbook rows)
 *   - D&V hours, the sickness line number               <- settings.sickness_line (b667)
 *   - Bradford and lateness trigger points              <- hr_warning_stages (active rows)
 *   - the lateness grace                                <- settings.lateness_grace_minutes
 * The facts used are remembered (settings.absence_policy_b676), so status()
 * can say when a rule has been changed since the words were written.
 *
 * NOTHING HERE TELLS STAFF ANYTHING. install() makes an INACTIVE policy row
 * (staff lists only show active policies) and a "ready to send" sign-off that
 * puts nothing on any screen. approve() makes the policy readable; sending the
 * sign-off is a separate step (src/lib/sign-off-tracker.js sendPrepared).
 *
 * TENANT-AWARE: every table is addressed through PG_SCHEMA.
 * ===========================================================================*/

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const S = () => process.env.PG_SCHEMA || 'ladn';
const TITLE = 'Absence Management Policy';
const CATEGORY = 'Staffing & organisation';
const DRAFT_LABEL = 'DRAFT for approval';
const SETTING_KEY = 'absence_policy_b676';
const TEMPLATE = path.join(__dirname, '..', 'content', 'policies', 'absence-management-policy.md');
// Everyone who works here. The accountant login is not a member of staff.
const BASE_ROLES = ['practitioner', 'room_leader', 'manager', 'deputy_manager', 'admin', 'apprentice', 'cook', 'chef'];
const NOT_STAFF = ['accountant', 'parent', 'it_support'];

const sha = s => crypto.createHash('sha256').update(String(s || ''), 'utf8').digest('hex');
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
/** '06:30' -> '6:30am', '22:00' -> '10pm'. */
function clock(hm) {
  if (!HM.test(String(hm || ''))) return '';
  const [h, m] = hm.split(':').map(Number);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return h12 + (m ? ':' + String(m).padStart(2, '0') : '') + (h < 12 ? 'am' : 'pm');
}
const parseJson = (v, fb) => { try { return v ? JSON.parse(v) : fb; } catch (_) { return fb; } };

async function readSetting(db, key) {
  try {
    const { rows } = await db.query(`SELECT value FROM ${S()}.settings WHERE key=$1`, [key]);
    return rows.length ? rows[0].value : null;
  } catch (_) { return null; }
}
async function tableExists(db, name) {
  const { rows } = await db.query(`SELECT to_regclass($1) AS t`, [`${S()}.${name}`]);
  return !!rows[0].t;
}

// ── the facts the words are built from ───────────────────────────────────────

async function facts(db) {
  const s = S();
  const rule = {};
  if (await tableExists(db, 'employment_rules')) {
    const { rows } = await db.query(
      `SELECT rule_key, config FROM ${s}.employment_rules
        WHERE rule_key IN ('sickness.report_deadline','sickness.daily_contact','sickness.self_cert_limit') AND is_active = true`);
    rows.forEach(r => { rule[r.rule_key] = r.config || {}; });
  }
  const dl = rule['sickness.report_deadline'] || {}, dc = rule['sickness.daily_contact'] || {}, sc = rule['sickness.self_cert_limit'] || {};
  const cfg = parseJson(await readSetting(db, 'sickness_line'), {}) || {};
  let stages = [];
  if (await tableExists(db, 'hr_warning_stages')) {
    ({ rows: stages } = await db.query(
      `SELECT stage_key, kind, label, threshold, lookback_weeks FROM ${s}.hr_warning_stages
        WHERE is_active = true ORDER BY sort_order, threshold`));
  }
  const grace = Number(await readSetting(db, 'lateness_grace_minutes'));
  return {
    setting_name: (await readSetting(db, 'nursery_name')) || (await readSetting(db, 'setting_name')) || 'Your Nursery',
    // 07:00 is b667's own default where a setting has no handbook rule; LADN's handbook rule says 06:30 and 22:00.
    call_by: HM.test(String(dl.same_day || '')) ? dl.same_day : '07:00',
    call_by_prev_evening: HM.test(String(dl.prev_evening || '')) ? dl.prev_evening : '',
    hour_before_shift: cfg.hour_before_shift !== false,
    daily_contact_by: HM.test(String(dc.by || '')) ? dc.by : '',
    self_cert_days: Number(sc.self_cert_days) > 0 ? Number(sc.self_cert_days) : 7,
    dv_clear_hours: Number(cfg.dv_clear_hours) > 0 ? Number(cfg.dv_clear_hours) : 48,
    sickness_number: String(cfg.sickness_number || '').trim() || String((await readSetting(db, 'nursery_phone')) || '').trim(),
    menu_option: String(cfg.menu_option || 'staff sickness'),
    lateness_grace_minutes: Number.isFinite(grace) && grace > 0 ? grace : 5,
    stages: stages.map(r => ({ key: r.stage_key, kind: r.kind, label: r.label, threshold: Number(r.threshold), weeks: Number(r.lookback_weeks) })),
  };
}

const STAGE_WORDS = {
  informal_chat: 'an informal chat with your manager',
  verbal_warning: 'Stage 1, a formal meeting that may lead to a verbal warning',
  first_written: 'Stage 2, a formal meeting that may lead to a first written warning',
  final_written: 'Stage 3, a formal meeting that may lead to a final written warning',
  lateness_chat: 'an informal chat about timekeeping',
  lateness_formal: 'a formal meeting about timekeeping, which may lead to a verbal warning',
};

/** The policy text for these facts. Plain text with ## headings and - bullets (what the sign-off pop-up renders). */
function render(f) {
  const tpl = fs.readFileSync(TEMPLATE, 'utf8');
  const brad = f.stages.filter(x => x.kind === 'bradford');
  const late = f.stages.filter(x => x.kind === 'lateness');
  const map = {
    SETTING_NAME: f.setting_name,
    SICKNESS_NUMBER_CLAUSE: f.sickness_number ? ` on ${f.sickness_number} and choose "${f.menu_option}"` : '',
    CALL_BY: clock(f.call_by),
    PREV_EVENING_CLAUSE: f.call_by_prev_evening ? `, or by ${clock(f.call_by_prev_evening)} the evening before` : '',
    HOUR_BEFORE_CLAUSE: f.hour_before_shift ? '. If your shift starts early, ring at least an hour before it starts' : '',
    DAILY_CONTACT_LINE: f.daily_contact_by
      ? `- Unless a fit note covers you, ring by ${clock(f.daily_contact_by)} on each day you are off, to say whether you will be in the next day. If we do not hear from you we will arrange cover for the next day.`
      : '- Unless a fit note covers you, ring each day you are off, to say whether you will be in the next day.',
    SELF_CERT_DAYS: String(f.self_cert_days),
    DV_CLEAR_HOURS: String(f.dv_clear_hours),
    LATENESS_GRACE: String(f.lateness_grace_minutes),
    BRADFORD_TRIGGERS: brad.length
      ? brad.map(x => `- A score of ${x.threshold} or more in the last ${x.weeks} weeks: ${STAGE_WORDS[x.key] || x.label}.`).join('\n')
      : '- The trigger points are set by the manager and shown in Seed under My Holiday & Absence.',
    LATENESS_TRIGGERS: late.length
      ? late.map(x => `- Late ${x.threshold} or more times in ${x.weeks} weeks: ${STAGE_WORDS[x.key] || x.label}.`).join('\n')
      : '- Repeated lateness will be raised with you by your manager.',
  };
  const out = tpl.replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(map, k) ? map[k] : m));
  if (/\{\{[A-Z_]+\}\}/.test(out)) throw new Error('absence policy template has an unfilled placeholder');
  return out.replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// ── install: an inactive DRAFT and a "ready to send" sign-off ────────────────

async function policyRow(db) {
  const { rows } = await db.query(
    `SELECT id, title, content, version, version_label, category, required_roles, is_active, requires_acknowledgment,
            show_in_handbook, effective_date, published_at, review_due
       FROM ${S()}.policies WHERE title=$1`, [TITLE]);
  return rows[0] || null;
}

/**
 * Idempotent. If a policy with this title already exists it is left exactly as it is
 * (its words may have been edited by a manager) and only a missing "ready to send" row is added.
 */
async function install(db, { by = null } = {}) {
  const s = S();
  let pol = await policyRow(db);
  let created = false;
  if (!pol) {
    const f = await facts(db);
    const content = render(f);
    const { rows: rr } = await db.query(
      `SELECT DISTINCT role FROM ${s}.staff WHERE is_active = true AND COALESCE(terminated,false) = false AND role IS NOT NULL`);
    const roles = Array.from(new Set(BASE_ROLES.concat(rr.map(r => r.role)))).filter(r => !NOT_STAFF.includes(r));
    const { rows } = await db.query(
      `INSERT INTO ${s}.policies
         (title, content, version, category, required_roles, is_active, requires_acknowledgment, show_in_handbook,
          version_label, review_interval_months)
       VALUES ($1,$2,1,$3,$4,false,true,true,$5,12)
       ON CONFLICT (title) DO NOTHING RETURNING id`,
      [TITLE, content, CATEGORY, roles, DRAFT_LABEL]);
    if (rows.length) {
      created = true;
      const value = JSON.stringify({ policy_id: rows[0].id, installed_at: new Date().toISOString(), content_hash: sha(content), facts_hash: sha(JSON.stringify(f)), facts: f });
      await db.query(
        `INSERT INTO ${s}.settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now())
         ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=now()`,
        [SETTING_KEY, value, by]);
    }
    pol = await policyRow(db);
  }
  let prepared = false;
  const { rows: had } = await db.query(
    `SELECT id FROM ${s}.sign_off_prepared WHERE subject_kind='policy' AND subject_id=$1 LIMIT 1`, [pol.id]);
  if (!had.length) {
    await db.query(
      `INSERT INTO ${s}.sign_off_prepared (subject_kind, subject_id, title, requirement, audience, due_days, note, prepared_by)
       VALUES ('policy', $1, $2, 'sign', '{"type":"everyone"}'::jsonb, 14, $3, $4)`,
      [pol.id, `${TITLE} v${pol.version}`,
       'Every active member of staff reads the policy and signs it. Prepared by b676; nothing is shown to anyone until Send is pressed.', by]);
    prepared = true;
  }
  return { policy_id: pol.id, created, prepared_created: prepared, is_active: pol.is_active, version: pol.version, version_label: pol.version_label };
}

// ── status: what a manager must look at before approving ─────────────────────

async function status(db) {
  const s = S();
  const pol = await policyRow(db);
  if (!pol) return { installed: false };
  const saved = parseJson(await readSetting(db, SETTING_KEY), null);
  const now = await facts(db);
  const changed = [];
  if (saved && saved.facts) {
    const a = saved.facts;
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    if (a.call_by !== now.call_by || a.call_by_prev_evening !== now.call_by_prev_evening) changed.push('the time to ring in by');
    if (a.daily_contact_by !== now.daily_contact_by) changed.push('the daily contact time');
    if (a.self_cert_days !== now.self_cert_days) changed.push('the self-certification limit');
    if (a.dv_clear_hours !== now.dv_clear_hours) changed.push('the sickness and diarrhoea hours');
    if (a.sickness_number !== now.sickness_number || a.menu_option !== now.menu_option) changed.push('the sickness line number');
    if (a.lateness_grace_minutes !== now.lateness_grace_minutes) changed.push('the lateness grace');
    if (!same(a.stages, now.stages)) changed.push('the warning trigger points');
  }
  const draft = !pol.is_active;
  const lineLive = await tableExists(db, 'sickness_reports');
  const checks = [];
  checks.push({ key: 'new_draft', text: 'This is a new draft. Wren held no absence management policy, so it was written from the Employee Handbook, the warning stages already set in Wren, and ACAS guidance. Have your HR adviser read it before it is relied on for a warning or a dismissal.' });
  if (!lineLive) checks.push({ key: 'sickness_line', text: 'Section 2 tells staff to ring the sickness line (James). The sickness line is not live on this system yet. Approve the policy once it is, or change section 2 first.' });
  checks.push({ key: 'phone_not_text', text: 'The handbook says a text or a phone call to the deputy manager is acceptable. This policy says ring the sickness line yourself and that a text does not count. If the policy is right, the handbook needs the same change.' });
  checks.push({ key: 'stages', text: 'The handbook lists the disciplinary steps as a formal written warning, a second written warning, then termination. This policy follows the stages set in Wren: informal chat, verbal warning, first written warning, final written warning, then a dismissal hearing.' });
  checks.push({ key: 'pregnancy', text: 'The policy promises that pregnancy-related sickness, time off for dependants and agreed appointments are never counted. Wren scores every absence recorded as "sick", so a pregnancy-related sickness must be recorded as such by a manager, and any trigger that includes one must be dismissed by hand.' });
  checks.push({ key: 'holiday', text: 'Section 12 says holiday lost to sickness can be taken later and may carry over where the law requires. The handbook says holiday is never carried forward.' });
  if (changed.length) checks.push({ key: 'facts_changed', text: `Rules have changed in Wren since these words were written: ${changed.join(', ')}. The policy text still shows the old values. Edit it before approving.` });

  const { rows: cnt } = await db.query(
    `SELECT COUNT(*)::int AS applies_to,
            COUNT(pa.id)::int AS signed
       FROM ${s}.staff st
       LEFT JOIN ${s}.policy_acknowledgments pa ON pa.staff_id = st.id AND pa.policy_id = $1 AND pa.policy_version = $2
      WHERE st.is_active = true AND COALESCE(st.terminated,false) = false AND st.role = ANY($3::text[])`,
    [pol.id, pol.version, pol.required_roles || []]);
  const { rows: prep } = await db.query(
    `SELECT id, title, requirement, audience, due_days, prepared_at, sent_at, sent_batch_key, sent_asked, cancelled_at
       FROM ${s}.sign_off_prepared WHERE subject_kind='policy' AND subject_id=$1 ORDER BY id DESC LIMIT 1`, [pol.id]);
  return {
    installed: true, draft,
    policy: { id: pol.id, title: pol.title, version: pol.version, version_label: pol.version_label, category: pol.category,
      is_active: pol.is_active, requires_acknowledgment: pol.requires_acknowledgment, show_in_handbook: pol.show_in_handbook,
      effective_date: pol.effective_date, words: String(pol.content || '').trim().split(/\s+/).length },
    text_edited_since_install: !!(saved && saved.content_hash && saved.content_hash !== sha(pol.content)),
    rules_changed: changed,
    sickness_line_live: lineLive,
    checks,
    applies_to: cnt[0].applies_to, signed: cnt[0].signed,
    prepared: prep[0] || null,
  };
}

// ── approve: the draft becomes the policy ────────────────────────────────────

/**
 * Makes the DRAFT live: readable by staff on their policies page and listed with the handbook.
 * It asks nobody to sign and creates no notification. Returns { ok, policy } or { ok:false, status, error }.
 */
async function approve(db, { by, byName = null } = {}) {
  const s = S();
  const pol = await policyRow(db);
  if (!pol) return { ok: false, status: 404, error: 'The policy has not been installed.' };
  if (pol.is_active) return { ok: false, status: 409, error: 'This policy is already approved.' };
  const { rows } = await db.query(
    `UPDATE ${s}.policies
        SET is_active = true, version_label = NULL, effective_date = COALESCE(effective_date, CURRENT_DATE),
            published_at = now(), review_due = COALESCE(review_due, (CURRENT_DATE + interval '12 months')::date)
      WHERE id = $1 AND is_active = false
      RETURNING id, title, content, version, category, effective_date`, [pol.id]);
  if (!rows.length) return { ok: false, status: 409, error: 'This policy is already approved.' };
  const p = rows[0];
  // The same history every other policy has: one row per published version.
  await db.query(
    `INSERT INTO ${s}.policy_versions (policy_id, version, title, content, category, effective_date, change_note, edited_by, edited_by_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (policy_id, version) DO NOTHING`,
    [p.id, p.version, p.title, p.content, p.category, p.effective_date, 'Approved as written (b676 draft).', by || null, byName]).catch(e => {
    console.error('[absence-policy] version history row failed:', e.message);
  });
  // The prepared sign-off names the version that will actually be sent.
  await db.query(
    `UPDATE ${s}.sign_off_prepared SET title = $2 WHERE subject_kind='policy' AND subject_id=$1 AND sent_at IS NULL AND cancelled_at IS NULL`,
    [p.id, `${p.title} v${p.version}`]).catch(() => {});
  return { ok: true, policy: { id: p.id, title: p.title, version: p.version, effective_date: p.effective_date } };
}

module.exports = { TITLE, CATEGORY, DRAFT_LABEL, SETTING_KEY, BASE_ROLES, clock, facts, render, policyRow, install, status, approve };
