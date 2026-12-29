'use strict';
const { execSync } = require('child_process');
const fs = require('fs');

// ClamAV check works in two modes:
// 1. Host mode (direct systemctl) — when the check runner has systemd access
// 2. Container mode (socket + log file) — when running inside the Wren app container
//    Requires the customer compose to mount:
//      /var/run/clamav:/var/run/clamav:ro
//      /var/log/clamav:/var/log/clamav:ro

function systemctlIsActive(unit) {
  try {
    const out = execSync(`systemctl is-active ${unit} 2>/dev/null`, { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim();
    return out === 'active';
  } catch {
    return null; // null = systemctl unavailable (container context)
  }
}

function clamdSocketExists() {
  const sockets = [
    '/var/run/clamav/clamd.ctl',
    '/run/clamav/clamd.ctl',
    '/tmp/clamd.socket',
  ];
  return sockets.some(p => { try { fs.statSync(p); return true; } catch { return false; } });
}

function freshclamLogAge() {
  // freshclam rotates logs daily; skip empty files (log rotated but freshclam not yet run)
  const candidates = [
    '/var/log/clamav/freshclam.log',
    '/var/log/clamav/freshclam.log.1',
    '/var/log/clamav/clamav.log',
  ];
  let bestAge = Infinity;
  for (const p of candidates) {
    try {
      const stat = fs.statSync(p);
      if (stat.size === 0) continue; // rotated but not yet written
      const ageHours = (Date.now() - stat.mtimeMs) / 3600000;
      if (ageHours < bestAge) bestAge = ageHours;
    } catch { /* try next */ }
  }
  return bestAge;
}

// 2373: uploads kept while the scanner was away. Counts only; the list is src/lib/virus-scan-pending.js.
async function uploadsKept() {
  let s = null, room = true;
  try {
    const pending = require('../../lib/virus-scan-pending');
    s = await pending.summary(require('../../db/pool').getPool());
    if (s) room = await pending.canHold();
  } catch { /* no database here */ }
  if (!s) return { counts: 'could not be counted', worst: 'pass', text: '', room: true };
  const n = (k, one, many) => (k ? `${k} ${k === 1 ? one : many}` : null);
  const parts = [
    n(s.infected_still_saved, 'upload did not pass a later check and is still saved', 'uploads did not pass a later check and are still saved'),
    n(s.waiting, 'upload is waiting to be scanned', 'uploads are waiting to be scanned'),
    n(s.waiting_over_a_day, 'has waited over a day', 'have waited over a day'),
    n(s.too_large, 'was too large to scan', 'were too large to scan'),
    n(s.no_copy, 'could not be kept for a later scan', 'could not be kept for a later scan'),
  ].filter(Boolean);
  return {
    counts: s,
    worst: s.infected_still_saved ? 'fail' : (s.waiting_over_a_day || !room) ? 'warn' : 'pass',
    text: (parts.length ? ` Uploads kept without a scan: ${parts.join(', ')}.` : '')
      + (room ? '' : ' If the scanner stops, uploads could not be kept for a later scan: the folder for them cannot be written.'),
    room,
  };
}

module.exports = {
  key: 'clamav_active',
  category: 'malware',
  title: 'ClamAV anti-malware',
  description: 'Asserts that ClamAV daemon and freshclam are active and signatures are ≤7 days old. In container mode, requires /var/run/clamav and /var/log/clamav to be mounted read-only from the host.',
  async run() {
    const daemonSystemctl = systemctlIsActive('clamav-daemon');
    const freshclamSystemctl = systemctlIsActive('clamav-freshclam');
    const sigAgeHours = freshclamLogAge();
    const sigStale = sigAgeHours > 168;

    let daemonActive;
    let detectionMode;

    if (daemonSystemctl !== null) {
      // Direct systemctl access (running on host or privileged)
      daemonActive = daemonSystemctl && freshclamSystemctl;
      detectionMode = 'systemctl';
    } else {
      // Container fallback: check socket file + freshclam log accessibility
      const socketFound = clamdSocketExists();
      const logAccessible = sigAgeHours !== Infinity;
      daemonActive = socketFound;
      detectionMode = `container-fallback (socket=${socketFound}, log=${logAccessible})`;

      if (!socketFound && !logAccessible) {
        return {
          status: 'warn',
          finding: 'ClamAV status cannot be determined from inside the container — /var/run/clamav and /var/log/clamav are not mounted. Add these read-only host mounts to the wren-ladn compose to enable this check.',
          remediation: 'Add to wren-ladn compose volumes: /var/run/clamav:/var/run/clamav:ro and /var/log/clamav:/var/log/clamav:ro. Then verify ClamAV is running on the host: systemctl status clamav-daemon clamav-freshclam',
          evidence: { mode: detectionMode },
        };
      }
    }

    const kept = await uploadsKept();
    const evidence = {
      detection_mode: detectionMode,
      daemon_active: daemonActive,
      signature_age_hours: sigAgeHours === Infinity ? 'log-not-found' : Math.round(sigAgeHours),
      uploads_kept_without_a_scan: kept.counts,
    };

    if (!daemonActive) {
      return {
        status: 'fail',
        finding: `ClamAV daemon is not running. Malware protection is not active on the host.${kept.text}`,
        remediation: 'Run on host: sudo systemctl enable --now clamav-daemon clamav-freshclam',
        evidence,
      };
    }

    if (kept.worst === 'fail') {
      return {
        status: 'fail',
        finding: `A file that did not pass the virus check is still saved in Wren.${kept.text}`,
        remediation: 'Do not open it. Where it is saved is in upload_scans.saved_paths for that upload number. This clears by itself within five minutes of the file being removed.',
        evidence,
      };
    }

    if (sigStale) {
      return {
        status: 'warn',
        finding: `ClamAV daemon is running but virus signatures are stale (~${Math.round(sigAgeHours / 24)} days old). Signatures should update daily via freshclam.${kept.text}`,
        remediation: 'Run on host: sudo freshclam && sudo systemctl status clamav-freshclam',
        evidence,
      };
    }

    return {
      status: kept.worst,
      finding: `ClamAV active (${detectionMode}), signatures updated ${Math.round(sigAgeHours)} hours ago.${kept.text}`,
      remediation: kept.worst === 'pass' ? null : !kept.room ? 'Make the folder uploads-not-scanned, inside the data folder, writable for the app.' : 'Uploads have waited over a day. Check that the scanner is running and that the app can reach its socket.',
      evidence,
    };
  },
};
