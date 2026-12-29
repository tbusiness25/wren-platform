'use strict';
// b793 (22 Dec 2026): what the app can honestly say about backups. Backups are made by the
// host's cron; the Docker image has no bash and must not get host access to run them.
const fs = require('fs');
const path = require('path');

const DUMP_DIR = () => process.env.BACKUP_DUMP_DIR || '/var/backups/wren';

/** Can this process run that shell script at all? */
function canRunScript(script) {
  return ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash'].some((p) => fs.existsSync(p)) && fs.existsSync(script);
}

/** ISO time of the newest finished database dump this process can see, or null. */
function lastBackupAt() {
  try {
    let newest = 0;
    for (const f of fs.readdirSync(DUMP_DIR())) {
      if (!/^wren-\d{8}-\d{4}\.sql\.gz$/.test(f)) continue;
      const st = fs.statSync(path.join(DUMP_DIR(), f));
      if (st.size > 0 && st.mtimeMs > newest) newest = st.mtimeMs;
    }
    return newest ? new Date(newest).toISOString() : null;
  } catch (_) { return null; }
}

function automaticMessage() {
  const at = lastBackupAt();
  const when = at && new Date(at).toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium', timeStyle: 'short' });
  return 'Backups run on their own and can\'t be started from here.' + (when ? ` The last one was made on ${when}.` : '');
}

module.exports = { canRunScript, lastBackupAt, automaticMessage };
