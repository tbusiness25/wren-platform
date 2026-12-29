'use strict';

const { getPool } = require('../db/pool');
const IDD = require('../lib/id-documents');

// 03:40 London. After the 03:00 backup (so a file the sweep destroys is in last
// night's dump — a deletion that cannot be audited after the fact is worse than
// one that happens an hour later) and well before anybody is in the building.
const RUN_HOUR = 3;
const RUN_MIN  = 40;

async function runSweep(opts = {}) {
  const db = getPool();
  try {
    if (!(await IDD.hasCheckColumns(db))) {
      console.log('[b569] retention sweep: migration not applied on this database — nothing to do');
      return null;
    }
    const r = await IDD.sweep(db, opts);
    console.log(
      `[b569] retention sweep ${r.as_of} · ${r.retention_days}d · `
      + `candidates ${r.candidates} · due ${r.due} (after a check ${r.after_check}, never checked ${r.never_checked}) · `
      + `deleted ${r.deleted} · already gone ${r.already_gone} · failed ${r.failed} · held ${r.held}`);
    if (r.failed) {
      // A file still on disk after the sweep said it should go is the one thing
      // here worth waking somebody for: the promise to the family is broken
      // until it is fixed. No ids, no names — just the count and the path to look.
      console.error(`[b569] ⚠️  ${r.failed} file(s) could NOT be removed from disk — check permissions under the person-documents store`);
    }
    return r;
  } catch (e) {
    console.error('[b569] retention sweep failed:', e.message);
    return null;
  }
}

function startCron() {
  let lastFiredDate = null;

  setInterval(() => {
    const now = new Date();
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/London', hour: 'numeric', minute: 'numeric', hour12: false,
      }).formatToParts(now).map(p => [p.type, p.value]));
    const h = parseInt(parts.hour, 10);
    const m = parseInt(parts.minute, 10);
    const today = now.toDateString();

    if (h === RUN_HOUR && m === RUN_MIN && lastFiredDate !== today) {
      lastFiredDate = today;
      runSweep().catch(e => console.error('[b569] sweep tick:', e.message));
    }
  }, 60 * 1000);

  console.log(`[b569] ID-document retention sweep scheduled for ${String(RUN_HOUR).padStart(2, '0')}:${String(RUN_MIN).padStart(2, '0')} Europe/London`);
}

module.exports = { startCron, runSweep, RUN_HOUR, RUN_MIN };
