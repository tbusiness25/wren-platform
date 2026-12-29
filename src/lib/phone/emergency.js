'use strict';
/**
 * emergency.js — b552 (2026-11-04). What Wren Phone will not dial, and why.
 *
 * RESEARCH §6 ITEM 2, which is the load-bearing fact in this whole build:
 * Twilio offers UK emergency calling ONLY through Elastic SIP Trunking and
 * Programmable Voice SIP Interfaces, from a number with a registered emergency
 * address. The Voice JS SDK — which is what rings a Wren tablet — is not in
 * that scope, and Twilio's own terms forbid using the service to contact
 * emergency services outside that exception. A 999 call placed from a tablet
 * would therefore fail, or arrive with no location, from a building full of
 * children. So it is refused in the dial pad AND in the API, with the one
 * sentence that is actually useful to the person holding the tablet:
 *
 *     "Use your mobile or a landline to call 999."
 *
 * This file is the ONE place that decides. Both the UI and the route import it
 * so they cannot drift: a check that exists only in the browser is a styling
 * choice, not a rule.
 */

/**
 * Blocked exactly. Not a prefix list — 999 is blocked, 01999 is a real
 * Caithness number and must still be dialable.
 *
 *   999 / 112       UK + EU emergency
 *   911             dialled by habit, and by anybody American on the premises
 *   18000           emergency SMS/relay for deaf and speech-impaired callers
 *   18001999, 18002 BT TextRelay prefixed emergency
 *   101 / 111       police and NHS non-emergency — these DO work on a normal
 *                   line, but they are location-routed the same way 999 is, so
 *                   a call from Wren would reach the wrong force or the wrong
 *                   ICB. Same message, same reason.
 *   116000 / 116123 EU harmonised social-value numbers (missing children,
 *                   Samaritans). Free, location-irrelevant — but they are
 *                   calls somebody makes in a crisis and must not fail, and
 *                   Twilio does not list them as supported destinations.
 *   933 / 9330      US/Twilio emergency-address TEST codes. Dialling one on a
 *                   configured trunk reads your registered address back; on an
 *                   unconfigured one it is a live PSAP call in some carriers'
 *                   implementations. Never from here.
 */
const BLOCKED_EXACT = new Set([
  '999', '112', '911', '101', '111',
  '18000', '18001999', '18002', '18001112',
  '116000', '116123',
  '933', '9330', '9331',
  '000', '110', '119', '122', '911112',
]);

/** Premium / special-rate UK ranges Wren will not dial (research §4 + §6 item 9). */
const BLOCKED_PREFIXES = [
  '+4470',   // UK Personal numbering  — $0.5577/min
  '+4487',   // premium
  '+4490',   // premium
  '+4491',   // premium
  '+4498',   // premium
  '+44118',  // (kept dialable — see UK_ALLOW; listed here only so the reader sees it was considered)
];
// 118xxx directory enquiries are the classic runaway bill. Blocked by national prefix below.
const BLOCKED_NATIONAL_PREFIXES = ['070', '087', '090', '091', '098', '118'];

/**
 * Normalise what somebody typed into E.164, assuming GB when they type a
 * national number. Returns null when it cannot be read as a number at all.
 */
function normalise(raw, defaultCountry = 'GB') {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  // Keep a leading + ; strip everything that is not a digit.
  const plus = s.startsWith('+') || s.startsWith('00');
  s = s.replace(/^00/, '').replace(/[^\d]/g, '');
  if (!s) return null;
  if (plus) return '+' + s;
  if (defaultCountry === 'GB') {
    if (s.startsWith('44')) return '+' + s;
    if (s.startsWith('0')) return '+44' + s.slice(1);
  }
  // A short code (3–6 digits) is not a phone number — hand it back bare so the
  // emergency check below can see it for what it is.
  if (s.length <= 6) return s;
  return '+' + s;
}

/**
 * Is this an emergency / blocked-by-policy destination?
 * @returns {{blocked:boolean, reason?:string, message?:string}}
 */
function check(raw) {
  const typed = String(raw == null ? '' : raw).replace(/[^\d+]/g, '');
  const bare = typed.replace(/^\+?44/, '').replace(/^\+/, '').replace(/^0/, '');
  const digitsOnly = typed.replace(/^\+/, '');

  // Compare against the exact list in three shapes: what was typed, what it is
  // with the UK country code taken off, and the plain digits. A person tapping
  // 9-9-9 and a tool posting "+44999" must both be refused.
  for (const candidate of [digitsOnly, bare, typed.replace(/^\+/, '')]) {
    if (BLOCKED_EXACT.has(candidate)) {
      return {
        blocked: true,
        reason: 'emergency_number',
        message: 'Use your mobile or a landline to call 999. Wren cannot place emergency calls — '
               + 'they would not carry this building’s address.',
      };
    }
  }

  // Short codes that are not emergency but are not dialable either. 118xxx
  // directory enquiries are the classic runaway bill (and 118118 is six digits,
  // so it never reaches the E.164 branch below).
  if (/^\d{3,6}$/.test(digitsOnly) && (digitsOnly.startsWith('118') || digitsOnly.startsWith('116'))) {
    return { blocked: true, reason: 'premium_rate',
             message: 'Wren does not dial directory enquiries or short codes.' };
  }

  const e164 = normalise(raw);
  if (e164 && e164.startsWith('+')) {
    for (const p of BLOCKED_PREFIXES) {
      if (p === '+44118') continue;         // see the note above
      if (e164.startsWith(p)) {
        return { blocked: true, reason: 'premium_rate',
                 message: 'Wren does not dial premium-rate or personal-redirect numbers.' };
      }
    }
    if (e164.startsWith('+44')) {
      const nat = '0' + e164.slice(3);
      for (const p of BLOCKED_NATIONAL_PREFIXES) {
        if (nat.startsWith(p)) {
          return { blocked: true, reason: 'premium_rate',
                   message: 'Wren does not dial premium-rate, directory-enquiry or personal-redirect numbers.' };
        }
      }
    }
  }
  return { blocked: false };
}

/**
 * Destination allow-list (research §6 item 9). Default: UK landline + UK mobile
 * only. Everything else is refused with the destination named, so somebody who
 * genuinely needs to ring a family abroad gets a sentence they can act on
 * rather than a dead button.
 *
 * @param {string} raw what the user typed
 * @param {string[]} allow from phone_config.outbound.allow
 */
function classify(raw, allow = ['uk_landline', 'uk_mobile']) {
  const e = check(raw);
  if (e.blocked) return { ok: false, ...e };

  const e164 = normalise(raw);
  if (!e164 || !e164.startsWith('+') || e164.length < 8) {
    return { ok: false, reason: 'not_a_number', message: 'That does not look like a phone number.' };
  }
  let kind = 'international';
  if (e164.startsWith('+44')) {
    const nat = '0' + e164.slice(3);
    if (/^07[1-9]/.test(nat)) kind = 'uk_mobile';
    else if (/^0(1|2|3)/.test(nat)) kind = 'uk_landline';
    else if (/^08(0|8)/.test(nat)) kind = 'uk_freephone';
    else kind = 'uk_other';
  }
  if (!allow.includes(kind)) {
    return {
      ok: false, reason: 'destination_not_allowed', kind,
      message: kind === 'international'
        ? 'Wren only dials UK numbers. Ask the office to add this country if you need it.'
        : `Wren is not set up to dial ${kind.replace(/_/g, ' ')} numbers.`,
    };
  }
  return { ok: true, kind, e164 };
}

/** What the softphone shows on its dial pad, straight from this file. */
const EMERGENCY_NOTICE = 'Wren cannot call 999, 112, 101 or 111. Use your mobile or a landline.';

module.exports = {
  BLOCKED_EXACT, BLOCKED_PREFIXES, BLOCKED_NATIONAL_PREFIXES,
  normalise, check, classify, EMERGENCY_NOTICE,
};
