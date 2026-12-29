'use strict';
/* 27 Dec 2026 (question 26): the cook can use Seed for their own holiday, policies and training, and nothing else.
 *
 * A cook is shut out of everything but the kitchen on every address (COOK_ALLOW, editions/ladn/server-unified.js). This is the short
 * list that is added for them on SEED ONLY: exact addresses, not whole parts of Wren. Each one answers from the signed-in person's
 * own number, or (a number in the address) the router checks that the record is theirs. Left out on purpose:
 *   /absence/calendar     who else is off, by name (the page hides that box for a cook)
 *   /my-hr                contract, pay documents, rota and TOIL
 *   anything that lists, approves, or belongs to somebody else
 * Nest, Roost and the parents' app are not touched. A new address is refused until it is written here.
 * The menu's copy of PAGES is COOK_PAGES in public/js/wren-hr-nav.js; scripts/yes27-staff/test-cook.js checks the two agree. */

const N = '[1-9]\\d{0,9}';
const rx = s => new RegExp('^' + s.replace(/:n/g, N) + '/?$');
const RULES = {
  GET: [
    // holiday
    '/leave/allowance/my', '/leave/policy', '/leave/switch', '/leave/bank-holidays', '/absence/my', '/absence/entitlement/my',
    '/absence/:n/proof', '/absence/:n/proof/meta', '/hr-warnings/my', '/hr-warnings/my-ladder',
    // policies
    '/policies', '/policies/mandatory/mine', '/policies/:n',
    '/handbook/document', '/handbook/document/search',
    // training
    '/cpd', '/cpd/certificate/[\\w-]+\\.\\w{2,5}', '/courses/my-courses', '/courses/certificates', '/courses/:n', '/ey-reader/url',
  ].map(rx),
  POST: ['/absence/request', '/absence/preview', '/absence/:n/proof', '/policies/:n/acknowledge', '/handbook/document/acknowledge', '/cpd', '/courses/:n/attempt', '/courses/:n/practice-task'].map(rx),
  DELETE: ['/absence/:n/proof'].map(rx),
};
const isCook = role => ['cook', 'chef'].includes(String(role || '').toLowerCase());

/** May this cook ask Seed for this address (the part after /api)? `staffId` is the number in their sign-in. */
function allows(method, path, staffId) {
  const m = method === 'HEAD' ? 'GET' : method, me = Number(staffId);
  if (!(me > 0)) return false;
  if (m === 'GET' && (path === `/staff/${me}/training` || path === `/staff/${me}/training/`)) return true;   // their own training list, nobody else's number
  return (RULES[m] || []).some(r => r.test(path));
}

/* The Seed pages that work for a cook. Being off sick, "Report that I'm off" and the absence line code were already open to them (COOK_ALLOW). */
const PAGES = ['/seed/time-off.html', '/my-absences.html', '/seed/documents.html', '/policies.html', '/handbook.html', '/seed/development.html', '/my-cpd.html',
  '/being-off-sick.html', '/im-off.html', '/my-absence-code.html', '/absence-help.html', '/my-notifications.html', '/more.html', '/layout.html'];
const showsPage = url => PAGES.includes(String(url || '').split(/[?#]/)[0]);

module.exports = { allows, showsPage, isCook, PAGES, RULES };
