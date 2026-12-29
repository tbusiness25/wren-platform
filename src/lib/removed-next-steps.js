'use strict';
const REASON = 'observation_removed';
const notRemoved = (alias) => {
  const a = alias ? alias + '.' : '';
  return `NOT (COALESCE(${a}status, '') = 'cancelled' AND COALESCE(${a}close_reason, '') = '${REASON}')`;
};

/* Not every edition has these tables. The names resolve through the request's own search_path. */
async function tables(db) {
  const { rows: [t] } = await db.query(`SELECT to_regclass('next_steps') IS NOT NULL AS steps, to_regclass('next_step_plan_items') IS NOT NULL AS plans`);
  return t;
}

/* Call it inside the transaction that marks the observation as removed, after that mark. Returns how many came off. */
async function takeOff(db, observationId, userId) {
  const t = await tables(db);
  if (!t.steps) return 0;
  const r = await db.query(`
    UPDATE next_steps n
       SET status = 'cancelled', close_reason = '${REASON}', closed_at = now(), closed_by = $2
     WHERE n.observation_id = $1 AND n.status = 'pending' AND n.closed_at IS NULL
       AND n.updated_at IS NOT DISTINCT FROM n.created_at
       AND n.last_reviewed_at IS NULL AND n.planned_activity_id IS NULL AND n.completed_observation_id IS NULL
       ${t.plans ? 'AND NOT EXISTS (SELECT 1 FROM next_step_plan_items p WHERE p.next_step_id = n.id AND p.removed_at IS NULL)' : ''}
       AND NOT EXISTS (SELECT 1 FROM observations o
                        WHERE o.child_id = n.child_id AND o.id <> n.observation_id AND o.deleted_at IS NULL
                          AND btrim(o.next_steps) = btrim(n.description)
                          AND NOT EXISTS (SELECT 1 FROM next_steps own WHERE own.observation_id = o.id))`,
  [observationId, userId || null]);
  return r.rowCount;
}

/* updated_at was not moved when it came off, so it is back as if nothing had happened. */
async function putBack(db, observationId) {
  if (!(await tables(db)).steps) return 0;
  const r = await db.query(`
    UPDATE next_steps SET status = 'pending', close_reason = NULL, closed_at = NULL, closed_by = NULL
     WHERE observation_id = $1 AND status = 'cancelled' AND close_reason = '${REASON}'`, [observationId]);
  return r.rowCount;
}

module.exports = { REASON, notRemoved, takeOff, putBack };
