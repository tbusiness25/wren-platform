'use strict';
/**
 * staff-usage-notice.js (24 Dec 2026, night build "insight") — may a manager look at ONE person's screen time?
 *
 * Today they can: b551 put a table of names on Roost (Staff performance → Time & activity), and the notice telling staff about
 * it was drafted and never published (task 1099). That table is left working. Agreeing THIS notice closes it. The ICO says workers must be told about monitoring before it happens, so the answer here is no
 * until the owner has agreed the notice and the impact assessment. Then: yes, for a stated reason, for days after that
 * date, and the person sees who looked and why.
 *
 *   settings.staff_usage_notice   { version, approved_at, approved_by, heard }   one row, written by approve() only
 *   settings.staff_usage_team_view   'true' shows the team page (nobody named). Off, and cannot be switched on before the notice.
 *
 * A changed notice (a new version in content/staff-usage/notice.json) shuts the view again until it is agreed.
 * The look-ups are written to audit_log (entity_type 'staff_usage_look'), which the app cannot change or delete.
 */
const S = require('./signoff');
const NOTICE = require('../content/staff-usage/notice.json');
const ASSESSMENT = require('../content/staff-usage/impact-assessment.json');
const KEY = 'staff_usage_notice', TEAM_KEY = 'staff_usage_team_view';
const REASONS = { supervision: 'Getting ready for supervision', workload: 'Checking a workload', training: 'Planning training', asked: 'They asked' };
const fail = (status, message) => Object.assign(new Error(message), { status });

/** { approved, from: 'YYYY-MM-DD'|null, version, out_of_date } */
async function status(db) {
  let v = null;
  try { v = JSON.parse((await S.getSetting(db, KEY)) || 'null'); } catch (_) { v = null; }
  const agreed = !!(v && v.approved_at && v.approved_by);
  const ok = agreed && v.version === NOTICE.version;
  return { approved: ok, from: ok ? S.londonYmd(new Date(v.approved_at)) : null, version: NOTICE.version, out_of_date: agreed && !ok, approved_by: ok ? v.approved_by : null };
}
/** The first day one person's figures may cover, or null when nobody may look. */
const personFrom = async (db) => (await status(db)).from;

/** The owner's one yes. Needs both: staff have been shown it and heard, and the assessment has been read. */
async function approve(db, { by, heard, read, note }) {
  if (!(await S.ownerIds(db)).includes(Number(by))) throw fail(403, 'Only the owner can agree this.');
  if (!heard) throw fail(400, 'Show staff the notice first, and tick that you have heard what they think.');
  if (!read) throw fail(400, 'Read the impact assessment first, and tick that you agree with it.');
  await S.setSetting(db, KEY, JSON.stringify({ version: NOTICE.version, approved_at: new Date().toISOString(), approved_by: Number(by), heard: String(note || '').trim().slice(0, 600) || null }), by);
  return status(db);
}
async function withdraw(db, by) {
  if (!(await S.ownerIds(db)).includes(Number(by))) throw fail(403, 'Only the owner can change this.');
  await S.setSetting(db, KEY, 'null', by);
  return status(db);
}

/** Write down that somebody looked, before they see anything. No reason, no look. */
async function look(db, { staff_id, viewer, reason }) {
  if (!REASONS[reason]) throw fail(400, 'Say why you are looking: supervision, workload, training, or they asked.');
  const from = await personFrom(db);
  if (!from) throw fail(403, 'One person\'s time stays closed until staff have been told about it and the owner has agreed the notice.');
  const { rows: seen } = await db.query(
    `SELECT 1 FROM audit_log WHERE entity_type = 'staff_usage_look' AND entity_id = $1 AND actor_id = $2 AND meta->>'reason' = $3 AND occurred_at > now() - interval '30 minutes' LIMIT 1`, [String(staff_id), viewer.id, reason]);
  if (!seen.length) {
    await db.query(`INSERT INTO audit_log (actor_type, actor_id, actor_email, action, entity_type, entity_id, edition, meta) VALUES ($1, $2, $3, 'view', 'staff_usage_look', $4, 'admin', $5)`,
      [viewer.role || 'staff', viewer.id, viewer.email || null, String(staff_id), JSON.stringify({ reason })]);
  }
  return from;
}
/** Who has looked at this person's figures: shown to that person. */
async function looks(db, staffId) {
  const { rows } = await db.query(
    `SELECT a.occurred_at AS at, a.meta->>'reason' AS reason, COALESCE(NULLIF(btrim(concat_ws(' ', s.first_name, s.last_name)), ''), 'A manager') AS who
       FROM audit_log a LEFT JOIN staff s ON s.id = a.actor_id WHERE a.entity_type = 'staff_usage_look' AND a.entity_id = $1 ORDER BY a.occurred_at DESC LIMIT 20`, [String(staffId)]);
  return rows.map(r => ({ at: r.at, who: r.who, why: REASONS[r.reason] || 'No reason recorded' }));
}

module.exports = { status, personFrom, approve, withdraw, look, looks, REASONS, NOTICE, ASSESSMENT, KEY, TEAM_KEY };
