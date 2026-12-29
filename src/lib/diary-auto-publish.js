'use strict';

const { TZ, closingTimeSetting, revealedTodayClause } = require('./child-day-gate');

const DEFAULT_FROM = '2026-10-28';

async function _setting(db, key) {
  try {
    const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
    return rows[0] ? String(rows[0].value == null ? '' : rows[0].value).trim() : null;
  } catch (_) { return null; }
}

async function publishRevealedDiaries(db, { childId } = {}) {
  const sw = await _setting(db, 'diary_auto_publish');
  if (sw && /^(off|false|0|no)$/i.test(sw)) return { skipped: 'off', entries: 0, diary: 0 };

  const fromRaw = await _setting(db, 'diary_auto_publish_from');
  const from = fromRaw && /^\d{4}-\d{2}-\d{2}$/.test(fromRaw) ? fromRaw : DEFAULT_FROM;
  const closing = await closingTimeSetting(db);
  const cid = childId ? parseInt(childId, 10) : null;

  const params = [from];
  if (cid) params.push(cid);
  const childSql = (col) => (cid ? ` AND ${col} = $2` : '');
  const today = `(now() AT TIME ZONE '${TZ}')::date`;

  const de = await db.query(`
    UPDATE diary_entries de SET status = 'published'
     WHERE de.status = 'draft' AND de.deleted_at IS NULL
       AND (de.occurred_at AT TIME ZONE '${TZ}')::date >= $1::date
       AND ( (de.occurred_at AT TIME ZONE '${TZ}')::date < ${today}
             OR ((de.occurred_at AT TIME ZONE '${TZ}')::date = ${today}
                 AND ${revealedTodayClause('de.child_id', closing)}) )
       ${childSql('de.child_id')}`, params);

  const dd = await db.query(`
    UPDATE daily_diary d SET status = 'published'
     WHERE d.status = 'draft'
       AND d.date >= $1::date
       AND ( d.date < ${today}
             OR (d.date = ${today} AND ${revealedTodayClause('d.child_id', closing)}) )
       ${childSql('d.child_id')}`, params).catch(() => ({ rowCount: 0 }));

  return { entries: de.rowCount, diary: dd.rowCount };
}

module.exports = { publishRevealedDiaries, DEFAULT_FROM };
