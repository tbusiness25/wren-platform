'use strict';
/**
 * limits.js — b552 (2026-11-04). The cost guards.
 *
 * Research §6 item 9, and it is not theoretical: Twilio's UK outbound list
 * includes destinations at $0.32, $0.56 and $1.05 per minute. A phone a dozen
 * staff can dial from, reachable from any browser they are signed in on, is a
 * thing that can spend money while everybody is asleep. So:
 *
 *   - a per-user hourly rate limit (in memory — a rate limiter that needs a
 *     round-trip to decide whether to allow a round-trip is not a rate limiter;
 *     wren-ladn is a single process, same reasoning as src/lib/clock-devices.js)
 *   - a per-day call count and estimated-cost cap in ladn.phone_spend_day, so a
 *     restart does not reset the daily budget
 *   - destination classification in src/lib/phone/emergency.js, which is where
 *     the premium ranges are refused outright
 *
 * The cost figures are ESTIMATES from the research's list prices, used only to
 * decide when to stop. The real bill is Twilio's. The estimate is deliberately
 * pessimistic (rounds a call up to a whole minute) so the cap bites early.
 */

const { getPool } = require('../../db/pool');
const store = require('./store');

/** USD per minute, Twilio UK list prices read 2026-11-04 (research §4).
 *  Converted at a flat 0.80 for the GBP cap, which is a guess that only has to
 *  be in the right order of magnitude to make a cap useful. */
const RATE_USD_PER_MIN = {
  uk_landline: 0.0158,
  uk_mobile: 0.0305,
  uk_freephone: 0.0158,
  uk_other: 0.0305,
  client: 0.0040,         // the browser leg
  inbound: 0.0100,
  international: 0.30,    // never allowed by default; priced high on purpose
};
const USD_TO_GBP = 0.80;

function estimateCostGbp(kind, seconds) {
  const mins = Math.max(1, Math.ceil((Number(seconds) || 0) / 60));
  const usd = (RATE_USD_PER_MIN[kind] || RATE_USD_PER_MIN.uk_mobile) * mins
            + RATE_USD_PER_MIN.client * mins;   // every call has a browser leg too
  return Math.round(usd * USD_TO_GBP * 10000) / 10000;
}

// ── Per-user hourly rate limit ───────────────────────────────────────────────

const _buckets = new Map();   // staffId -> {count, resetAt}

function checkUserRate(staffId, perHour) {
  const limit = Math.max(1, Number(perHour) || 30);
  const now = Date.now();
  const key = String(staffId || 'anon');
  let b = _buckets.get(key);
  if (!b || now > b.resetAt) { b = { count: 0, resetAt: now + 3600000 }; _buckets.set(key, b); }
  if (b.count >= limit) {
    return { ok: false, reason: 'rate_limited', retry_after_s: Math.ceil((b.resetAt - now) / 1000),
             message: `You have placed ${limit} calls in the last hour. Wren limits outbound calls per person.` };
  }
  b.count++;
  return { ok: true, used: b.count, limit };
}

// ── Daily caps ───────────────────────────────────────────────────────────────

async function todaySpend() {
  try {
    const { rows } = await getPool().query(
      `SELECT * FROM phone_spend_day WHERE day = CURRENT_DATE`);
    return rows[0] || { day: null, calls: 0, minutes: 0, est_cost_gbp: 0 };
  } catch (_) {
    return { day: null, calls: 0, minutes: 0, est_cost_gbp: 0 };
  }
}

/**
 * May this outbound call be placed? Checks, in order: outbound switched on,
 * destination allowed, per-user rate, daily call count, daily cost.
 *
 * FAILS CLOSED on an unreadable config: if we cannot read the cap we do not
 * know how much has been spent, and the safe answer to "may I spend money"
 * when the budget is unknown is no.
 */
async function canDial(raw, staffId) {
  const emergency = require('./emergency');
  let cfg;
  try { cfg = await store.getConfigValue('outbound'); }
  catch (_) { return { ok: false, reason: 'config_unreadable',
                       message: 'Wren cannot read its phone settings, so outbound calls are paused.' }; }
  if (!cfg || cfg.enabled === false) {
    return { ok: false, reason: 'outbound_disabled',
             message: 'Dialling out from Wren is switched off. Ask the office to turn it on.' };
  }

  const dest = emergency.classify(raw, cfg.allow || ['uk_landline', 'uk_mobile']);
  if (!dest.ok) return dest;

  const rate = checkUserRate(staffId, cfg.per_user_per_hour);
  if (!rate.ok) return rate;

  const spend = await todaySpend();
  const callCap = Number(cfg.daily_call_cap) || 0;
  if (callCap && Number(spend.calls) >= callCap) {
    return { ok: false, reason: 'daily_call_cap',
             message: `Wren has placed ${spend.calls} calls today, which is the daily limit. `
                    + 'The office can raise it on the Phone page.' };
  }
  const costCap = Number(cfg.daily_cost_cap_gbp) || 0;
  if (costCap && Number(spend.est_cost_gbp) >= costCap) {
    return { ok: false, reason: 'daily_cost_cap',
             message: `Today’s estimated call spend has reached the £${costCap} limit. `
                    + 'The office can raise it on the Phone page.' };
  }
  return { ok: true, kind: dest.kind, e164: dest.e164,
           spend: { calls: Number(spend.calls), est_cost_gbp: Number(spend.est_cost_gbp) },
           rate };
}

/** Record what a call cost us, after it ends. */
async function recordSpend(kind, seconds) {
  const mins = Math.max(0, Number(seconds) || 0) / 60;
  const gbp = estimateCostGbp(kind, seconds);
  try {
    await getPool().query(`
      INSERT INTO phone_spend_day (day, calls, minutes, est_cost_gbp, updated_at)
      VALUES (CURRENT_DATE, 1, $1, $2, now())
      ON CONFLICT (day) DO UPDATE SET
        calls = ladn.phone_spend_day.calls + 1,
        minutes = ladn.phone_spend_day.minutes + $1,
        est_cost_gbp = ladn.phone_spend_day.est_cost_gbp + $2,
        updated_at = now()
    `, [Math.round(mins * 100) / 100, gbp]);
  } catch (e) {
    console.error('[phone-limits] recordSpend failed:', e.message);
  }
  return gbp;
}

module.exports = {
  RATE_USD_PER_MIN, USD_TO_GBP, estimateCostGbp,
  checkUserRate, todaySpend, canDial, recordSpend,
};
