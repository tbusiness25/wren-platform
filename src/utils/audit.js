'use strict';
const { getPool } = require('../db/pool');

/**
 * recordAudit — fire-and-forget audit entry. Never throws; failures are logged to stderr.
 *
 * @param {object} opts
 * @param {object} opts.req          — Express request (provides user, ip, user_agent)
 * @param {string} opts.action       — create | update | delete | view | export | login | logout
 * @param {string} opts.entity_type  — child | staff | module_record | observation | etc.
 * @param {string|number} [opts.entity_id]
 * @param {object} [opts.diff]       — { old: {...}, new: {...} } (trimmed to changed keys only)
 * @param {object} [opts.meta]       — arbitrary extra data
 * @param {string} [opts.actor_type] — override actor_type (default: derived from req.user)
 * @param {string} [opts.actor_email]— override actor_email (for parent actors)
 * @param {number} [opts.actor_id]  — override actor_id (used at login before req.user is set)
 */
async function recordAudit({ req, action, entity_type, entity_id, diff, meta, actor_type, actor_email, actor_id }) {
  try {
    const db = getPool();
    const user = req && req.user;

    const aType = actor_type || (user ? (user.role === 'parent' ? 'parent' : 'staff') : 'anonymous');
    const aId   = actor_id !== undefined ? actor_id
      : (user && user.role !== 'parent') ? (user.id || null) : null;
    const aEmail = actor_email || (user && user.role === 'parent' ? user.name : null);

    const edition = req ? ((req.app && req.app.get('wren_edition')) || process.env.WREN_EDITION || null) : null;

    const ip = req && req.headers ? (   // a job may pass { user } alone (24 Dec 2026: no emailed invoice had its own audit row)
      req.headers['cf-connecting-ip'] ||
      req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
      req.ip ||
      null
    ) : null;

    const ua = req && req.headers ? (req.headers['user-agent'] || null) : null;

    // b320 — a view-as session carries two identities, and the log must keep
    // both. The actor stays the person being VIEWED (that is what the row is
    // about), and the manager doing the looking is stamped alongside. This is
    // the whole reason "view as" exists instead of a master password: with a
    // shared password every row here would read as the real person and there
    // would be no way, afterwards, to answer "who actually did that?".
    const vas = req && req.viewAs;
    const metaOut = vas
      ? Object.assign({}, meta || {}, {
          view_as: { by_staff_id: vas.by, session: vas.jti },
        })
      : meta;
    // 28 Dec 2026: an entry a tablet kept off Wi-Fi. The actor is the person it is recorded under; who made it, when, and who was signed in
    // when it was sent are kept beside it (src/lib/off-wifi.js).
    const metaAll = req && req.offWifi ? Object.assign({}, metaOut || {}, { off_wifi: req.offWifi }) : metaOut;

    await db.query(
      `INSERT INTO audit_log
         (actor_type, actor_id, actor_email, action, entity_type, entity_id,
          edition, ip, user_agent, diff, meta)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        aType,
        aId,
        aEmail,
        action,
        entity_type,
        entity_id !== undefined && entity_id !== null ? String(entity_id) : null,
        edition,
        ip,
        ua,
        diff ? JSON.stringify(diff) : null,
        metaAll ? JSON.stringify(metaAll) : null,
      ]
    );
  } catch (err) {
    // Never surface audit failures to callers
    console.error('[audit] write failed:', err.message);
  }
}

/**
 * diffObjects — return only the keys that changed between oldObj and newObj.
 * Returns { old: {changedKeys…}, new: {changedKeys…} }
 */
function diffObjects(oldObj, newObj) {
  if (!oldObj || !newObj) return null;
  const changed = Object.keys(newObj).filter(k => {
    const a = JSON.stringify(oldObj[k]);
    const b = JSON.stringify(newObj[k]);
    return a !== b;
  });
  if (!changed.length) return null;
  const old_ = {};
  const new_ = {};
  for (const k of changed) {
    old_[k] = oldObj[k];
    new_[k] = newObj[k];
  }
  return { old: old_, new: new_ };
}

module.exports = { recordAudit, diffObjects };
