'use strict';
/**
 * push.js — b552 (2026-11-04). "Call waiting — tap to answer".
 *
 * ── WHAT THIS IS AND IS NOT ────────────────────────────────────────────────
 * It is a NUDGE, not a ringer. Research §5.1 is unambiguous: an iOS
 * home-screen PWA cannot ring like a phone when it is closed — Safari supports
 * neither `requireInteraction` nor notification `actions` nor a looping sound,
 * and PushKit needs CallKit, which the web does not have. Android Chrome does
 * better but is still best-effort against Doze and OEM battery killers. So the
 * dependable way to reach a staff member's phone is the PSTN leg in step 2,
 * which dials their mobile for real. This is the extra: a banner that says a
 * call is waiting, with a link that opens Wren where the softphone can answer.
 *
 * NOTHING IN WREN SHOULD EVER TELL A MEMBER OF STAFF THAT THEIR PHONE WILL
 * RING. The softphone's own copy is careful about this, and so is the Phone
 * page. A promise the platform cannot keep is worse than no feature.
 *
 * ── WHY IT DOES NOT GO THROUGH THE DISPATCHER ──────────────────────────────
 * src/services/notification-dispatcher.js queues a push and a poller picks it
 * up every 30 seconds. A ring step lasts 20. By the time the queue fired, the
 * call would be two steps further on or in voicemail. So this sends directly,
 * fire-and-forget, with a `tag` so a second step replaces the first banner
 * rather than stacking.
 *
 * The voicemail notification, which is not time-critical, DOES go through the
 * dispatcher — see src/lib/phone/voicemail.js notifyOffice().
 *
 * ── PORTAL SCOPE ───────────────────────────────────────────────────────────
 * Nest (learning) subscriptions only, plus Roost. Seed (`portal='hr'`) is
 * excluded: the HR app is personal-device use at home, and somebody's evening
 * is not where the nursery phone belongs. A subscription with no recorded
 * portal predates the 30 Oct column and is treated as Seed — i.e. skipped —
 * which is the same conservative reading the dispatcher takes.
 */

const { getPool } = require('../../db/pool');

let webpush = null;
try {
  webpush = require('web-push');
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT || 'mailto:info@example-nursery.co.uk',
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY);
  } else {
    webpush = null;      // keys not configured → this whole module no-ops
  }
} catch (_) { webpush = null; }

const ALLOWED_PORTALS = new Set(['learning', 'admin']);

/**
 * Nudge the staff a ring step is targeting, on the phones they are NOT currently
 * looking at. Returns the number of endpoints that accepted it.
 *
 * @param {number[]} staffIds staff whose devices this step is ringing
 * @param {object} call {sid, from, group_name}
 */
async function callWaiting(staffIds, call = {}) {
  if (!webpush) return 0;
  const ids = [...new Set((staffIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return 0;

  let subs = [];
  try {
    const { rows } = await getPool().query(
      `SELECT id, endpoint, p256dh, auth, portal, staff_id
         FROM push_subscriptions WHERE staff_id = ANY($1)`, [ids]);
    subs = rows.filter(s => s.portal && ALLOWED_PORTALS.has(s.portal));
  } catch (e) {
    console.error('[phone-push] subscription lookup failed:', e.message);
    return 0;
  }
  if (!subs.length) return 0;

  // The caller's number and nothing else. A push banner is read on a lock
  // screen in public, so it must not carry a matched family name even where
  // Wren could resolve one — the name is behind the app, on the banner that
  // appears once they have opened it.
  const payload = JSON.stringify({
    title: 'Call waiting',
    body: call.group_name
      ? `${call.from || 'Someone'} is calling ${call.group_name}. Tap to answer in Wren.`
      : `${call.from || 'Someone'} is calling the nursery. Tap to answer in Wren.`,
    url: '/ey/home',
    // One tag for the whole call, so step 2 replaces step 1's banner instead of
    // leaving two "call waiting" notifications on the lock screen.
    tag: 'wren-phone-' + (call.sid || 'call'),
  });

  let ok = 0;
  await Promise.all(subs.map(async (sub) => {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        payload,
        // RFC 8030 'high' is defined for "incoming call or time-sensitive alert",
        // which is exactly this, and it is what gets a push through on a phone
        // on low battery. TTL 25s: a push that arrives after the step has moved
        // on is worse than no push, because it sends somebody to a dead call.
        { urgency: 'high', TTL: 25 });
      ok++;
    } catch (err) {
      if (err && (err.statusCode === 404 || err.statusCode === 410)) {
        await getPool().query(`DELETE FROM push_subscriptions WHERE id=$1`, [sub.id]).catch(() => {});
      }
    }
  }));
  return ok;
}

async function screenWaiting(staffIds, screen = {}) {
  if (!webpush) return 0;
  const ids = [...new Set((staffIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return 0;

  let subs = [];
  try {
    const { rows } = await getPool().query(
      `SELECT id, endpoint, p256dh, auth, portal, staff_id
         FROM push_subscriptions WHERE staff_id = ANY($1)`, [ids]);
    subs = rows.filter(s => s.portal === 'admin');
  } catch (e) {
    console.error('[phone-push] screen subscription lookup failed:', e.message);
    return 0;
  }
  if (!subs.length) return 0;

  const who = screen.caller_name || screen.caller_number || 'Someone';
  const payload = JSON.stringify({
    title: screen.urgency === 'urgent' ? '\u{1F6A8} Urgent call — James is holding' : '\u{1F4DE} James has a call for you',
    body: `${who} is on the line. Tap to see why and choose.`,
    url: '/admin/phone?screen=' + (screen.id || ''),
    tag: 'wren-screen-' + (screen.id || 'call'),
    requireInteraction: true,
    renotify: true,
    vibrate: [200, 100, 200, 100, 400],
  });

  let ok = 0;
  await Promise.all(subs.map(async (sub) => {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        payload,
        // TTL 30s, one window plus a beat. A screen push that arrives after the
        // decision has been taken sends somebody to a card that is already gone.
        { urgency: 'high', TTL: 30 });
      ok++;
    } catch (err) {
      if (err && (err.statusCode === 404 || err.statusCode === 410)) {
        await getPool().query(`DELETE FROM push_subscriptions WHERE id=$1`, [sub.id]).catch(() => {});
      }
    }
  }));
  return ok;
}

function isConfigured() { return Boolean(webpush); }

module.exports = { callWaiting, screenWaiting, isConfigured, ALLOWED_PORTALS };
