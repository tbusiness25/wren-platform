'use strict';
/**
 * src/lib/phone/index.js — b552 (2026-11-04). The Wren Phone provider interface.
 *
 * ── THE INTERFACE ───────────────────────────────────────────────────────────
 * Every provider exports exactly these seven, so nothing above this layer ever
 * names a carrier:
 *
 *   validate(creds)            → {ok, account, numbers, applications} | {ok:false, error}
 *                                READ-ONLY. Proves the credentials work and shows what is
 *                                already on the account.
 *   provisionPlan(account, o)  → {ok, errors, steps[], intent}
 *                                PURE. A dry-run diff of what Apply would create or change.
 *                                Computes from the object validate() returned; calls nothing.
 *   applyPlan(creds, plan)     → {ok, applied[]}
 *                                The ONLY mutating method. Reachable from exactly one route,
 *                                which requires phone.manage and a confirm token matching the
 *                                preview being applied.
 *   accessToken(identity, o)   → {token, identity, expires_in, provider, transport?}
 *                                What a browser needs to register and ring.
 *   validateWebhook(req, o)    → {ok, reason?}
 *                                Fails CLOSED. A public endpoint that accepts an unsigned
 *                                request can make the nursery's phone ring anywhere.
 *   buildRouting(plan, ctx)    → string
 *                                Render a routing-engine plan as the carrier's instructions.
 *   callStatus(sid)            → {sid, status, duration, …}
 *
 * ── WHY AN ADAPTER AT ALL, FOR ONE NURSERY ──────────────────────────────────
 * Because the research's phase 2 is "paste your own provider key" (§2.2) and the
 * named phase-2 swap is Telnyx or LiveKit. If Twilio's names were spread through
 * the routes, "swap the provider" would mean rewriting the phone. Here it is one
 * file and one row in phone_config.
 *
 * ── WHAT SHIPS ENABLED ──────────────────────────────────────────────────────
 * Nothing. phone_config.provider = 'simulator' and enabled = false. The
 * simulator contacts no carrier and dials no number; it runs the real routing
 * engine and rings real browsers over SSE. Twilio becomes live only when
 * somebody pastes credentials on the Connect page, reads the preview and
 * presses Apply.
 */

const store = require('./store');

const PROVIDERS = {
  simulator: require('./simulator'),
  twilio: require('./twilio'),
  telnyx: require('./telnyx'),
};

/** Named provider, or the simulator. Never throws for an unknown name — an
 *  unreadable config must not take the phone page down with it. */
function getProvider(name) {
  const key = String(name || '').toLowerCase();
  return PROVIDERS[key] || PROVIDERS.simulator;
}

/** The provider this install is configured for. */
async function activeProvider() {
  let name = 'simulator';
  try { name = await store.getConfigValue('provider', 'simulator'); } catch (_) { /* default */ }
  return getProvider(name);
}

async function isEnabled() {
  try { return Boolean(await store.getConfigValue('enabled', false)); } catch (_) { return false; }
}

/** For the Connect page: which providers exist and what each one needs. */
function providerCatalogue() {
  return Object.values(PROVIDERS).map(p => ({
    name: p.name,
    display_name: p.displayName,
    implemented: p.implemented !== false,
    credential_fields: p.credentialFields || [],
  }));
}

module.exports = {
  PROVIDERS, getProvider, activeProvider, isEnabled, providerCatalogue,
  store,
  routing: require('./routing'),
  presence: require('./presence'),
  emergency: require('./emergency'),
  twiml: require('./twiml'),
  voicemail: require('./voicemail'),
  limits: require('./limits'),
  push: require('./push'),
  // b556 (2026-11-05) — James's call screening: the card in Roost that decides
  // whether a screened caller is put through.
  screening: require('./screening'),
  // b573 (2026-11-09) — app-to-app WebRTC calls (staff <-> staff/tablet, and the
  // parents app). Wren is the signalling relay only; see the file header.
  appCalls: require('./app-calls'),
};
