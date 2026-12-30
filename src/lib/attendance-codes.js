'use strict';
// b561 — ONE classification of the DfE attendance codes (loaded into dfe_code_sets by
// scripts/dfe/load-code-sets.js, b560), shared by the register stats, the attendance
// analysis module and the nursery absence-reason mapping. Nothing else should hand-roll a
// present/absent split — that is exactly the bug this build was asked to fix
// (attendance-register.js /stats counted only '/' as present).
//
// Classification basis (School Attendance (Pupil Registration) (England) Regulations 2024,
// wren-docs/research/mis-specs/pupil-registration-regs-2024.txt):
//   PRESENT   — Table 1 (/, \, L) and Table 2 (K,V,P,W,B — "approved educational activity
//               elsewhere, still counted as attending"), plus U: reg 10(8)(b) — attendance
//               established after the register closed but before the session ended.
//   ABSENT    — Table 3 minus X (C1,M,J1,S,C2,D,C,T,R,I,Q,Y1,Y2,Y3,Y5,Y6,E,Y7,G,N,O).
//   EXCLUDED  — not a possible session at all: X (not of compulsory school age), Y4 (whole
//               session cancelled — recorded for everyone, not a real attendance fact), and
//               '#' (Wren's own marker for a planned non-session/closure day).

const PRESENT_CODES = new Set(['/', '\\', 'L', 'U', 'K', 'V', 'P', 'W', 'B']);
const EXCLUDED_CODES = new Set(['X', 'Y4', '#']);
// Everything else loaded under code_set 'attendance' that isn't PRESENT/EXCLUDED is ABSENT.

// Codes whose circumstances are an unavoidable absence (medical leave of this institution's
// own definition, used nowhere statutory — kept only as a convenience grouping for the UI).
const LATE_CODES = new Set(['L', 'U']);          // L = before register closes, U = after
const NEEDS_DETAIL_CODES = new Set(['B', 'K', 'Y7']); // reg 10(5)/(6): nature must be recorded

function classify(code) {
  if (!code) return 'unmarked';
  if (EXCLUDED_CODES.has(code)) return 'excluded';
  if (PRESENT_CODES.has(code)) return 'present';
  return 'absent';
}

/** Possible sessions for an attendance % = present + absent (excludes unmarked + excluded). */
function isPossibleSession(code) {
  const c = classify(code);
  return c === 'present' || c === 'absent';
}

// Nursery (EYFS) absence_reason values (attendance.absence_reason, free text today —
// register.html's fixed <select> options) mapped onto the school-form codes so persistent/
// severe-absence analysis can run the SAME maths for both forms. 'not-booked' isn't an
// absence at all (the child was never expected that day) so it maps to the excluded marker.
const NURSERY_REASON_TO_DFE = {
  sick: 'I', holiday: 'G', appointment: 'M', other: 'C', unknown: 'N',
  'not-booked': '#',
};
function nurseryReasonToDfeCode(reason) {
  return NURSERY_REASON_TO_DFE[String(reason || '').toLowerCase()] || 'N';
}

// reg 10(7)/(9)(b): a pending 'N' must be replaced within 5 SCHOOL days (weekends/closures
// don't count), after which it becomes 'O' automatically if still unresolved.
function addSchoolDays(dateStr, n, isClosedOn) {
  let d = new Date(dateStr + 'T00:00:00Z');
  let added = 0;
  while (added < n) {
    d.setUTCDate(d.getUTCDate() + 1);
    const ymd = d.toISOString().slice(0, 10);
    if (!isClosedOn(ymd)) added++;
  }
  return d.toISOString().slice(0, 10);
}

module.exports = {
  PRESENT_CODES, EXCLUDED_CODES, LATE_CODES, NEEDS_DETAIL_CODES,
  classify, isPossibleSession,
  NURSERY_REASON_TO_DFE, nurseryReasonToDfeCode,
  addSchoolDays,
};
