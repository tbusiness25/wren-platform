'use strict';
/**
 * rotation-rules.js — b718. The rules for "Rotate" on Roost → Security keys, in one place,
 * used by the page's API (to say why a button is off) and by the host-side runner (which
 * is the one that enforces them). Pure functions: no file, database or env access.
 */
// key roots: never rotated before `wren-secrets separate` has given the data at rest its own key
const ROOTS = ['ladn-jwt-secret', 'wren-encryption-key'];
const COOLDOWN_HOURS = 24;
const CODE_MINUTES = 5;
const MAX_ATTEMPTS = 5;
const WINDOW_TEXT = '18:00–07:00 on a weekday, or any time at the weekend';

/** A button only where the inventory says so AND the CLI can do the whole job with nobody's hands. */
function canButton(s) { return !!s && s.button === true && s.method === 'env' && s.type === 'generated'; }

function whyNoButton(s) {
  if (canButton(s)) return null;
  if (s.method === 'manual') return 'Plan only: it needs hands on a device, or a step no script should take.';
  if (s.method === 'pg-role') return 'The database password: the dev container and two n8n credentials are changed by hand, so run it at a terminal.';
  if (s.type === 'provider') return 'Somebody else issues it: the new value is pasted (hidden) at a terminal. This page never handles a key.';
  if (s.method === 'provider') return 'The other system must be given the new value by hand, so run it at a terminal.';
  return 'Something has to be restarted or changed by hand, so run it at a terminal.';
}

/** Weekdays: only 18:00–07:00 (UK time), because prod restarts. */
function inWindow(date = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(date).map(x => [x.type, x.value]));
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return true;
  const h = Number(p.hour);
  return h >= 18 || h < 7;
}

function ageDays(text, now = Date.now()) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(text || ''));
  if (!m) return null;
  return Math.max(0, Math.floor((now - new Date(m[1] + 'T00:00:00Z').getTime()) / 86400000));
}

/**
 * overdue = the inventory's own warning (until a rotation is recorded) or older than 12 months.
 * `rotatedSince` = the ledger or a finished request shows it has been changed.
 */
function isDue(s, lastChanged, rotatedSince) {
  if (rotatedSince) return ageDays(lastChanged) !== null && ageDays(lastChanged) > 365;
  if (s.overdue) return true;
  const a = ageDays(lastChanged);
  return a !== null && a > 365;
}

/** When the cool-down on a key ends (ms), or null. */
function cooldownUntil(lastAttemptAt, now = Date.now()) {
  if (!lastAttemptAt) return null;
  const end = new Date(lastAttemptAt).getTime() + COOLDOWN_HOURS * 3600000;
  return end > now ? end : null;
}

/**
 * "Rotate everything due": the steps in the review pack's order (the inventory's `order`).
 * Separation goes first if it has not happened. Due keys without a button are returned in `byHand`.
 */
function dueList(secrets, { separated, due, cooling }) {
  const sorted = [...secrets].sort((a, b) => a.order - b.order);
  const run = [], skipped = [], byHand = [];
  for (const s of sorted) {
    if (!due(s)) continue;
    if (!canButton(s)) { byHand.push(s.id); continue; }
    if (cooling(s.id)) { skipped.push({ id: s.id, why: 'changed or tried in the last 24 hours' }); continue; }
    run.push(s.id);
  }
  if (!separated && !cooling('separate')) run.unshift('separate');
  else if (!separated) {
    for (const id of ROOTS) { const i = run.indexOf(id); if (i >= 0) { run.splice(i, 1); skipped.push({ id, why: 'the keys are not separated yet' }); } }
  }
  return { run, skipped, byHand };
}

module.exports = { ROOTS, COOLDOWN_HOURS, CODE_MINUTES, MAX_ATTEMPTS, WINDOW_TEXT, canButton, whyNoButton, inWindow, ageDays, isDue, cooldownUntil, dueList };
