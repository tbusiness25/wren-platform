'use strict';
/**
 * b757 — the staff picture: runs and stored reports (ladn.staff_picture_reports).
 *   start(db, { trigger, startedBy, from, to, wait })  one run at a time; returns the row id (and the report if wait)
 *   latest(db)                                         the newest finished report
 * The run reads settings.staff_picture_scope when set (wren_dev: the b757 synthetic people only). Prod has no such
 * row, so it looks at everyone who is active and not a demo record.
 */
const A = require('./analyse');

const STALE_MIN = 45;
let running = null;

async function scopeOf(db) {
  try {
    const { rows } = await db.query(`SELECT value FROM settings WHERE key = 'staff_picture_scope'`);
    const v = rows[0] ? JSON.parse(rows[0].value) : null;
    return v && typeof v === 'object' ? v : {};
  } catch (_) { return {}; }
}

async function start(db, opts = {}) {
  const { rows: busy } = await db.query(`SELECT id FROM staff_picture_reports WHERE status = 'running' AND created_at > now() - ($1 || ' minutes')::interval ORDER BY id DESC LIMIT 1`, [String(STALE_MIN)]);
  if (busy.length || running) return { id: busy.length ? busy[0].id : running, already: true };
  const { rows: [row] } = await db.query(`INSERT INTO staff_picture_reports (started_by, trigger, status, progress) VALUES ($1, $2, 'running', 'collecting') RETURNING id`,
    [opts.startedBy || null, opts.trigger || 'manual']);
  running = row.id;
  const job = (async () => {
    try {
      const scope = opts.scope || await scopeOf(db);
      const report = await A.run(db, { from: opts.from, to: opts.to, scope, noModel: opts.noModel,
        onProgress: (n, of) => db.query(`UPDATE staff_picture_reports SET progress = $2 WHERE id = $1`, [row.id, `theme ${n} of ${of}`]).catch(() => {}) });
      await db.query(`UPDATE staff_picture_reports SET status = 'done', finished_at = now(), period_from = $2, period_to = $3, model = $4, num_ctx = $5, duration_ms = $6, progress = NULL, report = $7 WHERE id = $1`,
        [row.id, report.range.from, report.range.to, report.model, report.num_ctx, report.duration_ms, JSON.stringify(report)]);
      return report;
    } catch (e) {
      await db.query(`UPDATE staff_picture_reports SET status = 'failed', finished_at = now(), error = $2 WHERE id = $1`, [row.id, String(e.message).slice(0, 500)]).catch(() => {});
      throw e;
    } finally { running = null; }
  })();
  if (opts.wait) return { id: row.id, report: await job };
  job.catch(e => console.error('[staff-picture] run failed:', e.message));
  return { id: row.id };
}

async function latest(db, id) {
  const { rows } = id
    ? await db.query(`SELECT * FROM staff_picture_reports WHERE id = $1`, [id])
    : await db.query(`SELECT * FROM staff_picture_reports WHERE status = 'done' ORDER BY finished_at DESC NULLS LAST, id DESC LIMIT 1`);
  return rows[0] || null;
}
async function status(db) {
  const { rows } = await db.query(`SELECT id, status, progress, created_at, finished_at, error, trigger FROM staff_picture_reports ORDER BY id DESC LIMIT 5`);
  return rows;
}

module.exports = { start, latest, status, scopeOf };
