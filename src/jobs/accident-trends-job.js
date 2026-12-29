'use strict';
const { getPool } = require('../db/pool');
const AT = require('../lib/accident-trends');
const T = require('../lib/lookback-terms');

function londonYmdNow() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
}

function yesterdayOf(ymd) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  return T.ymd(d);
}

async function notifyStaff1(db, title, body, reportId) {
  await db.query(
    `INSERT INTO notifications (recipient_type, recipient_id, category, title, body, link, related_table, related_id, priority, created_at)
     VALUES ('staff', 1, 'accident_trends_ready', $1, $2, '/accident-trends.html', 'reports', $3, 'normal', NOW())`,
    [title, body, reportId]);
}

/** Point the standing "Incident & accident log review" monthly task at the new report, if one exists for that month. */
async function linkMonthlyTask(db, endYmd, reportId) {
  const ref = `monthly-checklist-${endYmd.slice(0, 4)}-${endYmd.slice(5, 7)}`;
  await db.query(
    `UPDATE tasks SET linked_to='reports', linked_id=$1
       WHERE source='monthly_checklist' AND source_ref=$2 AND title='Incident & accident log review'`,
    [reportId, ref]).catch((e) => console.error('[accident-trends-job] task link failed:', e.message));
}

/** Generate + store the report for one resolved window, if not already done. Returns the row or null if it already existed. */
async function generateFor(db, windows, list, window) {
  const prev = AT.previousWindow(list, window.key);
  const report = await AT.buildReport(db, {
    from: window.start, to: window.end,
    compareFrom: prev ? prev.start : null, compareTo: prev ? prev.end : null,
    label: window.label, windowKey: window.key, scope: window.type === 'term' ? 'term' : 'half_term',
  });
  report.summary = await AT.generateSummary(report).catch(() => null);
  const { rows } = await db.query(
    `INSERT INTO reports (report_type, content, ai_generated, created_at)
     VALUES ('accident_trends', $1::jsonb, $2, NOW())
     ON CONFLICT ((content->>'window_key')) WHERE report_type = 'accident_trends' DO NOTHING
     RETURNING id`,
    [JSON.stringify(report), !!report.summary]);
  if (!rows.length) return null; // already generated for this window — nothing to do
  return { id: rows[0].id, report };
}

/** The real check. Exported so it can be driven with a fake `today` for testing. */
async function runDailyCheck(db, opts = {}) {
  const today = opts.today || londonYmdNow();
  const yesterday = yesterdayOf(today);
  const windows = await AT.termWindows(db);
  const out = { today, yesterday, generated: [], notified: [] };

  // b595 review (17 Nov): catch up — a window that ended in the last 7 days with no report yet (the 06:10
  // tick can be missed by a restart). generateFor() is idempotent, so an existing report is never redone.
  const weekAgo = (() => { let d = today; for (let i = 0; i < 7; i++) d = yesterdayOf(d); return d; })();
  const recent = w => w.end <= yesterday && w.end >= weekAgo;
  const termEnded = windows.terms.filter(recent).sort((a, b) => b.end.localeCompare(a.end))[0];
  if (termEnded) {
    const r = await generateFor(db, windows, windows.terms, termEnded);
    if (r) {
      out.generated.push({ window: termEnded.key, report_id: r.id });
      await notifyStaff1(db, `${termEnded.label} accident trends are ready`,
        `${r.report.current.totals.count} accident/incident record(s) logged for ${termEnded.label}. Open the report in Roost.`,
        r.id);
      out.notified.push(termEnded.key);
      await linkMonthlyTask(db, termEnded.end, r.id);
    }
  }

  const halfEnded = windows.halves.filter(recent).sort((a, b) => b.end.localeCompare(a.end))[0];
  if (halfEnded) {
    const r = await generateFor(db, windows, windows.halves, halfEnded);
    if (r) {
      out.generated.push({ window: halfEnded.key, report_id: r.id });
      if (AT.halfTermIsAlarming(r.report)) {
        await notifyStaff1(db, `Accident trends: ${halfEnded.label} is worth a look`,
          `${r.report.current.totals.count} accident/incident record(s) logged for ${halfEnded.label} — ` +
          `${r.report.current.head_injuries.count} head injury record(s), ` +
          `${r.report.change_pct == null ? 'no comparable previous half-term' : r.report.change_pct + '% change on the previous half-term'}.`,
          r.id);
        out.notified.push(halfEnded.key);
      }
    }
  }

  return out;
}

let _timer = null;
let _lastFired = null;

function startCron() {
  if (_timer) return;
  _timer = setInterval(() => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/London', hour: 'numeric', minute: 'numeric', hour12: false,
    }).formatToParts(new Date()).map(p => [p.type, p.value]));
    const today = new Date().toDateString();
    const hh = parseInt(parts.hour, 10), mm = parseInt(parts.minute, 10);
    if ((hh > 6 || (hh === 6 && mm >= 10)) && _lastFired !== today) { // b595 review: any time from 06:10, once a day
      _lastFired = today;
      runDailyCheck(getPool())
        .then(r => { if (r.generated.length) console.log('[accident-trends-job]', JSON.stringify(r)); })
        .catch(e => console.error('[accident-trends-job]', e.message));
    }
  }, 60000);
  if (_timer.unref) _timer.unref();
  console.log('[accident-trends-job] started (06:10 Europe/London — checks for a term/half-term that ended yesterday)');
}

module.exports = { startCron, runDailyCheck, generateFor, londonYmdNow, yesterdayOf };
