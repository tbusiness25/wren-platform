;(function () {
  'use strict';
  if (window.WrenOutsideLinkGuard) return;

  function deviceEnrolled() {
    try { return !!localStorage.getItem('wrenDevice'); } catch (e) { return false; }
  }

  // Only ever active on a nursery device. Staff's own phones (HR/Seed, or an
  // un-enrolled browser) never set wrenDevice, so this whole file is a no-op there.
  if (!deviceEnrolled()) {
    window.WrenOutsideLinkGuard = { active: false };
    return;
  }

  var ALLOWED_BASES = ['example-nursery.co.uk', 'getwren.co.uk'];
  var KITCHEN_SHOP_EXCEPTION = 'sainsburys.co.uk';
  var KITCHEN_SHOP_PATH = '/ey/kitchen-shop.html';

  function hostMatches(hostname, base) {
    hostname = String(hostname || '').toLowerCase();
    base = base.toLowerCase();
    return hostname === base || hostname.endsWith('.' + base);
  }

  function isAllowedHost(hostname) {
    if (hostname === location.hostname) return true;
    for (var i = 0; i < ALLOWED_BASES.length; i++) {
      if (hostMatches(hostname, ALLOWED_BASES[i])) return true;
    }
    // Kitchen-shop's one-page exception for the Sainsbury's trolley link.
    if (location.pathname === KITCHEN_SHOP_PATH && hostMatches(hostname, KITCHEN_SHOP_EXCEPTION)) return true;
    return false;
  }

  // Resolve a possibly-relative href against the current page, defensively.
  function parseUrl(href) {
    try { return new URL(href, location.href); } catch (e) { return null; }
  }

  function outsideLinkUrl(title, site, href) {
    var p = new URLSearchParams();
    p.set('title', title || '');
    p.set('site', site || '');
    p.set('href', href || '');
    return '/ey/outside-link?' + p.toString();
  }

  // Decide what to do with a navigation target. Returns null if it should proceed
  // normally, or a redirect URL (to /ey/outside-link) if it should be blocked.
  function evaluate(rawHref, visibleText) {
    if (!rawHref) return null;
    var href = String(rawHref).trim();

    // In-page anchors and no-op links never navigate anywhere outside — leave them alone.
    if (href === '' || href === '#' || /^javascript:/i.test(href)) return null;

    // Always-allowed schemes regardless of device/origin.
    if (/^(tel|blob|data):/i.test(href)) return null;

    // mailto: has no real "site" — its own case, always treated as outside.
    if (/^mailto:/i.test(href)) {
      var addr = href.replace(/^mailto:/i, '').split('?')[0];
      return outsideLinkUrl(visibleText || addr, 'Email', href);
    }

    var u = parseUrl(href);
    if (!u) return null; // can't parse it — don't block something we don't understand
    // Not an http(s) navigation (e.g. an app/intent scheme) — not ours to police.
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;

    if (isAllowedHost(u.hostname)) return null;

    return outsideLinkUrl(visibleText || u.hostname, u.hostname, u.href);
  }

  // ── 1. Real <a href> clicks ───────────────────────────────────────────────
  document.addEventListener('click', function (e) {
    if (!deviceEnrolled()) return;
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    var href = a.getAttribute('href');
    var text = (a.textContent || '').trim() || a.getAttribute('aria-label') || href;
    var dest = evaluate(href, text);
    if (!dest) return;
    e.preventDefault();
    e.stopPropagation();
    // Same tab always — a nursery device never opens an outside site in a new
    // tab either, regardless of the link's own target="_blank".
    location.href = dest;
  }, true);

  // ── 2. window.open ───────────────────────────────────────────────────────
  var _origOpen = window.open;
  window.open = function (url) {
    if (deviceEnrolled()) {
      var dest = evaluate(url, url);
      if (dest) { location.href = dest; return null; }
    }
    return _origOpen.apply(window, arguments);
  };

  window.WrenOutsideLinkGuard = { active: true, evaluate: evaluate };
})();
