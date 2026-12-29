// Service worker for PII Sanitiser PWA — enables offline usage

const CACHE_NAME = 'pii-sanitiser-v2';
const urlsToCache = [
  '/tools/sanitiser/',
  '/tools/sanitiser/index.html',
  '/tools/sanitiser/manifest.json'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(urlsToCache))
  );
});

self.addEventListener('fetch', event => {
  event.respondWith(
    caches.match(event.request)
      .then(response => {
        // Cache hit - return response
        if (response) {
          return response;
        }
        return fetch(event.request);
      })
  );
});

self.addEventListener('activate', event => {
  // b575c (2026-11-12) — Cache Storage is shared per ORIGIN, not per service
  // worker. This used to delete every cache name that wasn't ITS OWN current
  // version, which on the real Wren host also deletes other pages' buckets —
  // e.g. "wren-music-v1" (music.html's offline tracks) and the Nest sw.js's own
  // "wren-ey-v*" shell cache — any time this tool's worker activates. Only ever
  // touch caches that carry this tool's own prefix.
  const CACHE_PREFIX = 'pii-sanitiser-';
  event.waitUntil(
    caches.keys().then(cacheNames => {
      return Promise.all(
        cacheNames
          .filter(cacheName => cacheName.startsWith(CACHE_PREFIX) && cacheName !== CACHE_NAME)
          .map(cacheName => caches.delete(cacheName))
      );
    })
  );
});
