
const { getPool } = require('../db/pool');

// Map the role string carried in the JWT (req.user.role) onto the key used in
// roles. The staff table uses 'deputy_manager' but the roles table key is
// 'deputy'; 'admin' is treated as manager-equivalent for capability purposes.
//
// b271 (2026-09-04) — DECISION: the roles TABLE keys are NOT renamed. staff.role
// and roles.key stay separate namespaces and this map stays the only bridge.
// Renaming roles.key would silently orphan every row in another table that
// stores a role key as a string (nav_layout, per-role settings), for no gain:
// the matrix is a permissions surface, not the staff hierarchy. Instead:
//   staff.role 'admin'   -> roles.key 'manager'  (the top matrix row; unchanged)
//   staff.role 'manager' -> roles.key 'deputy'   (NEW — the floor manager, the
//                            ex-deputy; keeps all 52 deputy grants incl. the 7
//                            paperwork.* ones roles.key 'manager' never had)
// Keeping the two rows distinct is also what keeps pay owner-only: 'deputy' has
// no view_staff_salaries grant and 'manager' does. Collapsing them would hand
// three floor managers everyone's salary.
// roles.display_name is updated by migrations/2026-09-04-b271-roles.sql so the
// Permissions screen reads "Admin / Owner" and "Manager" despite the old keys.
const ROLE_KEY_ALIASES = {
  deputy_manager: 'deputy',   // legacy: pre-b271 JWTs still in flight
  manager: 'deputy',          // b271: staff.role 'manager' = floor manager
  admin: 'manager',
  owner: 'manager',
  headteacher: 'manager',     // school top role (auth.js rewrites role, keeps role_original)
  // b237 (2026-08-27): staff.role stores 'room_leader' but the roles table key is
  // 'room-leader'. Without this alias a room leader resolved to a role key that
  // does not exist, so they held NONE of their 43 matrix grants — harmless while
  // nothing read the matrix, actively wrong now that routes do.
  room_leader: 'room-leader',
};

// b271: auth.js rewrites a headteacher's role to 'manager' and stashes the
// original on role_original. After b271 'manager' means FLOOR manager, so
// reading user.role alone would quietly demote every headteacher to the deputy
// matrix row. Always resolve from the original role where one was kept.
function rawRole(user) {
  return String((user && (user.role_original || user.role)) || '');
}

function roleKeyFor(user) {
  const r = rawRole(user);
  return ROLE_KEY_ALIASES[r] || r;
}

const OWNER_ROLES = ['admin', 'owner', 'headteacher'];
function isOwnerRole(user) {
  if (!user) return false;
  if (Number(user.id) === 1) return true;
  return OWNER_ROLES.includes(rawRole(user));
}

const OWNER_ONLY_CAPS = new Set(['view_staff_salaries']);

const MATRIX_REQUIRED_CAPS = new Set([
  'it.admin',                    // Wren IT (25 Dec 2026): never by rank alone; the owner gives it by name or by role
  'security.cameras-view',
  'security.recordings-view',
  'security.building-control',
  'building.devices.view',
  'building.devices.manage',
  'building.view',
  'building.manage',
  // b549 (2026-11-04): the manager-only Ask Wren knowledge layer (ladn_manager_v1
  // — the Bible, policy drafts). This is already the away assistant's own gate
  // (ALLOWED_ROLES + officeManagerIds), and matrix-required for the same reason
  // as casework.manage: a revoke from the floor manager via the Permissions
  // screen must actually remove it, not be a no-op the blanket pass papers over.
  // Granted to roles.key 'deputy' + 'manager' by
  // migrations/2026-11-04-b549-ask-wren-layers.sql.
  'askwren.layer.manager_docs',
  // b552 (2026-11-04): the Roost Phone page — the nursery's call log, its missed
  // calls, and voicemails with their transcripts. Matrix-required for the b505
  // reason and one of its own: a voicemail transcript is a parent speaking, often
  // naming their child and sometimes saying something medical or safeguarding-
  // shaped, so "who can read the messages" has to be a switch that works. Granted
  // to roles.key 'deputy' + 'manager' by migrations/2026-11-04-b552-wren-phone.sql.
  //
  // phone.use (answer a ringing call, dial out) is deliberately NOT here: it is
  // granted to every role in the building on purpose, and the blanket manager pass
  // giving it to a manager too is the correct answer rather than a hole.
  'phone.manage',
  'wren-chat.claude',
  // b547 (2026-11-02): the staff casework dossier in Wren AI — absence timeline,
  // lateness, supervisions, prior warnings — and the ACAS letter drafts. Matrix-
  // required for the strongest version of the b505 reason: this is the one screen
  // in Wren where a manager reads a colleague's whole record in one place, so a
  // revoke has to be real, and the floor manager's blanket pass must not be what
  // grants it. Granted to roles.key 'deputy' + 'manager' by
  // migrations/2026-11-02-b547-casework.sql.
  'casework.manage',
]);
const _blanketPassApplies = capKey => !OWNER_ONLY_CAPS.has(capKey) && !MATRIX_REQUIRED_CAPS.has(capKey);

/**
 * Resolve whether a user holds a capability.
 * @param {object} user  req.user (must have id and role)
 * @param {string} capKey  capability key, e.g. 'medicine_record'
 * @returns {Promise<boolean>}
 */
async function hasCapability(user, capKey) {
  if (!user) return false;
  if (isOwnerRole(user)) return true;
  // b271: the floor manager keeps the blanket pass for everything EXCEPT the
  // owner-only capabilities, which fall through to the matrix (roles.key
  // 'deputy', which grants no salary access).
  if (rawRole(user) === 'manager' && _blanketPassApplies(capKey)) return true;

  const roleKey = roleKeyFor(user);
  const db = getPool();
  try {
    const { rows } = await db.query(
      `
      SELECT 1
      FROM capabilities c
      WHERE c.key = $1
        AND (
          EXISTS (
            SELECT 1
            FROM role_capabilities rc
            JOIN roles r ON r.id = rc.role_id
            WHERE rc.capability_id = c.id
              AND r.key = $2
              AND rc.level IS NOT NULL
              AND rc.level <> ''
          )
          OR EXISTS (
            SELECT 1
            FROM staff_capabilities sc
            WHERE sc.capability_id = c.id
              AND sc.staff_id = $3
              AND sc.level IS NOT NULL
              AND sc.level <> ''
          )
        )
      LIMIT 1
      `,
      [capKey, roleKey, Number(user.id)]
    );
    return rows.length > 0;
  } catch (e) {
    // Fail closed for capability checks — better to deny than wrongly grant
    // access to medical records on a transient DB error.
    return false;
  }
}

// ── Capability middleware (b237, 2026-08-27) ────────────────────────────────
// The 47-capability x 5-role matrix in role_capabilities was almost entirely
// decorative: only children.js, kitchen.js, medicine.js and permissions.js ever
// read it, so an apprentice's response on /api/incidents was byte-identical to a
// manager's. requireCapability() is the gate the matrix was always missing.
//
// Deliberately mirrors requireSalaryView's shape (a plain express middleware that
// resolves a promise and 403s on rejection) so the two read the same way at the
// call site. hasCapability()'s signature is untouched — b202/b228 depend on it.

// Level ordering for requireCapabilityLevel. A grant of 'manage' satisfies a
// requirement of 'view'; a grant of 'view' does not satisfy 'edit'.
const CAPABILITY_LEVELS = ['view', 'edit', 'approve', 'manage'];
function levelRank(level) {
  const i = CAPABILITY_LEVELS.indexOf(String(level || '').trim());
  return i < 0 ? -1 : i;
}

async function capabilityLevel(user, capKey) {
  if (!user) return null;
  if (isOwnerRole(user)) return 'manage';
  if (rawRole(user) === 'manager' && _blanketPassApplies(capKey)) return 'manage';

  const roleKey = roleKeyFor(user);
  const db = getPool();
  try {
    const { rows } = await db.query(
      `
      SELECT rc.level
      FROM capabilities c
      JOIN role_capabilities rc ON rc.capability_id = c.id
      JOIN roles r ON r.id = rc.role_id
      WHERE c.key = $1 AND r.key = $2 AND rc.level IS NOT NULL AND rc.level <> ''
      UNION ALL
      SELECT sc.level
      FROM capabilities c
      JOIN staff_capabilities sc ON sc.capability_id = c.id
      WHERE c.key = $1 AND sc.staff_id = $3 AND sc.level IS NOT NULL AND sc.level <> ''
      `,
      [capKey, roleKey, Number(user.id)]
    );
    let best = null;
    for (const row of rows) {
      if (levelRank(row.level) > levelRank(best)) best = row.level;
    }
    return best;
  } catch (e) {
    // Fail closed, same as hasCapability — a transient DB error must never widen
    // access. Callers treat null as "holds nothing".
    return null;
  }
}

function _capabilityForbidden(res, capKey, minLevel) {
  return res.status(403).json({
    error: 'capability_forbidden',
    capability: capKey,
    ...(minLevel ? { required_level: minLevel } : {}),
  });
}

function requireCapability(capKey) {
  return function (req, res, next) {
    hasCapability(req.user, capKey)
      .then(ok => (ok ? next() : _capabilityForbidden(res, capKey)))
      .catch(() => _capabilityForbidden(res, capKey));
  };
}

/**
 * Express middleware: 403 unless the user holds `capKey` at `minLevel` or above
 * (view < edit < approve < manage). Use where a route needs write-vs-read
 * separation on the SAME capability key — e.g. accidents.create is 'view' to
 * list accidents but 'edit' to file one.
 * @param {string} capKey
 * @param {'view'|'edit'|'approve'|'manage'} minLevel
 */
function requireCapabilityLevel(capKey, minLevel) {
  const need = levelRank(minLevel);
  if (need < 0) throw new Error(`requireCapabilityLevel: unknown level "${minLevel}"`);
  return function (req, res, next) {
    capabilityLevel(req.user, capKey)
      .then(level => (levelRank(level) >= need
        ? next()
        : _capabilityForbidden(res, capKey, minLevel)))
      .catch(() => _capabilityForbidden(res, capKey, minLevel));
  };
}

// ── Staff salary / pay visibility (added 2026-06-30, PROMPT 35) ──────────────
// Pay/salary is confidential and manager-only. Deputy managers keep HOURS and
// work patterns but must NOT see pay. These are the staff columns considered
// "pay" — stripped from staff records / 403'd on finance routes for anyone who
// is not a salary-viewer. ('salary' is listed defensively; LADN only has
// annual_salary, but other editions may add it.)
// b303 (2026-09-10): the HMRC starter-checklist answers join this list. They are
// what the employer needs to operate PAYE for a named employee — the same
// confidentiality as tax_code, which was already here. `payroll_starter` is the
// derived block src/routes/staff.js builds from them; it is stripped by name so
// the shape can change without reopening the hole.
const SALARY_PAY_FIELDS = [
  'annual_salary', 'fixed_annual_salary', 'salary', 'hourly_rate', 'hourly_rate_pence', 'tax_code',
  'payroll_reference', 'pension_eligible',
  'pension_employee_contribution', 'pension_employer_contribution',
  'starter_declaration', 'student_loan_plan', 'postgrad_loan', 'p45_provided',
  'payroll_starter',
];

const SALARY_VIEW_ROLES = ['admin', 'owner', 'headteacher', 'business_manager'];

async function canViewSalaries(user) {
  if (!user) return false;
  if (Number(user.id) === 1) return true;
  if (SALARY_VIEW_ROLES.includes(rawRole(user))) return true;
  return hasCapability(user, 'view_staff_salaries');
}

/** Express middleware: 403 unless the user can view salaries. */
function requireSalaryView(req, res, next) {
  canViewSalaries(req.user)
    .then(ok => ok
      ? next()
      : res.status(403).json({ error: 'salary_view_forbidden',
          message: 'Salary and pay data is restricted to managers.' }))
    .catch(() => res.status(403).json({ error: 'salary_view_forbidden' }));
}

/** Strip the pay fields from an object in place; returns the same object. */
function stripSalaryFields(obj) {
  if (obj) for (const f of SALARY_PAY_FIELDS) delete obj[f];
  return obj;
}

module.exports = {
  hasCapability, roleKeyFor,
  // b271 — the owner/floor-manager split.
  rawRole, isOwnerRole, OWNER_ROLES, OWNER_ONLY_CAPS, ROLE_KEY_ALIASES,
  // b505 — the three capabilities the floor-manager blanket pass does not cover.
  MATRIX_REQUIRED_CAPS,
  // b237 — the capability gate + its level-aware sibling.
  capabilityLevel, requireCapability, requireCapabilityLevel, CAPABILITY_LEVELS,
  // b429 — exported so a route handler can do its own inline level check
  // (one action, two different required levels depending on what it's about
  // to do) without duplicating the ordering logic.
  levelRank,
  canViewSalaries, requireSalaryView, stripSalaryFields,
  SALARY_PAY_FIELDS, SALARY_VIEW_ROLES,
};
