'use strict';
/**
 * upload-scans.js — task 2373 (25 Dec 2026) collector. Uploads kept while the virus scanner was away.
 *
 * TWO cases only, everything else is on the security page:
 *   - one card per upload where a later scan found something, until the saved file is gone. When no saved copy was
 *     found there is nothing to watch, so that card stays for a week;
 *   - ONE card when something has waited over a day: the scanner has probably not come back.
 * Counts, dates and upload numbers. Never a file name or who sent it. The list and the second look are
 * src/lib/virus-scan-pending.js. Idle without the upload_scans table.
 */
const { getPool } = require('../../db/pool');
const { classify } = require('./rag');
const pending = require('../../lib/virus-scan-pending');

const SOURCE = 'upload-scans';
const PAGE = '/security.html';

async function collect() {
  const db = getPool();
  let bad, s;
  try {
    ({ rows: bad } = await db.query(
      `SELECT id, created_at, files_left FROM upload_scans
        WHERE status = 'infected' AND (files_left > 0 OR (files_found = 0 AND done_at > now() - interval '7 days')) ORDER BY id`));
    s = await pending.summary(db);
  } catch (e) {
    if (e.code === '42P01') return { ok: true, items: [], note: 'no upload_scans table yet' };
    return { ok: false, items: [], note: `upload_scans unreadable: ${e.message}` };
  }
  if (!s) return { ok: false, items: [], note: 'upload_scans could not be counted' };

  const { rag } = classify({ securityOff: true });
  const card = (key, title, detail, why, evidence) => ({
    source: SOURCE, source_key: key, title, detail, why, rag, category: 'ops', due_date: null,
    blocked_on: 'toby', effort_minutes: 10, action_url: PAGE, evidence,
  });
  const items = bad.map((r) => card(`found-${r.id}`, `Upload ${r.id} did not pass the virus check`,
    `Sent on ${pending.when(r.created_at)} while the virus scanner was away, and checked since. ${pending.whereItIs(r.files_left)}`,
    'The virus scanner found something in a file that was already saved.', { upload_scan_id: r.id, files_left: r.files_left }));
  if (s.waiting_over_a_day) {
    const n = s.waiting_over_a_day;
    items.push(card('waiting', `${n} ${n === 1 ? 'upload has' : 'uploads have'} waited over a day for a virus check`,
      'They were saved while the virus scanner was away. Wren tries again every five minutes, so the scanner has probably not come back.',
      'The virus scanner is not answering.', { waiting_over_a_day: n, waiting: s.waiting }));
  }
  return { ok: true, items };
}

module.exports = { name: SOURCE, owns: [SOURCE], collect };
