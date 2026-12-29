'use strict';
/**
 * telnyx.js — b552 (2026-11-04). STUB. Method list only, deliberately.
 *
 * Telnyx is the phase-2 candidate for the productised "paste a key" flow,
 * because it is the only provider in the research (§3.1) where the credential
 * really is ONE value — a v2 API key — and its WebRTC leg is $0.002/min against
 * Twilio's $0.004 (§4). Two things are UNVERIFIED and both have to be settled
 * before a line of this is written:
 *
 *   1. Whether Telnyx sells London 020 numbers at all. Its UK page lists 161,
 *      29, 191, 23 and 151 as examples and does not mention 020.
 *   2. Whether UK emergency calling is available on its WebRTC leg — the same
 *      question that makes 999 a hard block on Twilio (§6 item 2).
 *
 * This file exists so that the shape of the provider interface is visible from
 * a second implementation, and so adding Telnyx is an edit to one file rather
 * than a hunt through the routes. Every method throws; nothing half-works. A
 * stub that returns plausible empty objects is worse than one that refuses,
 * because the former gets shipped.
 *
 * Spike notes for whoever picks this up: wren-docs/research/
 * 2026-11-04-wren-phone-market-research.md §2.2, spike 4.
 */

function _ni(method) {
  const e = new Error(`telnyx.${method}: not implemented (b552 stub — see the header of this file)`);
  e.code = 'provider_not_implemented';
  throw e;
}

module.exports = {
  name: 'telnyx',
  displayName: 'Telnyx (not implemented — phase 2)',
  implemented: false,
  credentialFields: [
    { key: 'telnyx_api_key', label: 'API v2 key', hint: 'Telnyx portal → API keys', secret: true },
  ],

  /** Read the account and its numbers. */
  validate:        () => _ni('validate'),
  /** Dry-run diff of what Apply would create or change. */
  provisionPlan:   () => _ni('provisionPlan'),
  /** The one mutating call. */
  applyPlan:       () => _ni('applyPlan'),
  /** A WebRTC credential/JWT for one device identity. */
  accessToken:     () => _ni('accessToken'),
  /** Verify an inbound webhook's signature (Telnyx signs with Ed25519, not HMAC). */
  validateWebhook: () => _ni('validateWebhook'),
  /** Render a routing plan as the provider's call-control instructions (TeXML or Call Control). */
  buildRouting:    () => _ni('buildRouting'),
  /** Current state of one call. */
  callStatus:      () => _ni('callStatus'),
};
