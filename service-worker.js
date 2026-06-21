/* ============================================================
   Crease — Service Worker
   ============================================================
   Caches the app shell (HTML/JS/icons) so the app installs properly
   and opens instantly even on a flaky connection. Deliberately does
   NOT cache anything from api.jsonbin.io — live match data must
   always come from the network, or viewers would see stale scores
   frozen at whatever was last cached.
   ================================================================= */

const CACHE_NAME = 'crease-shell-v1';
const SHELL_FILES = [
  './index.html',
  './app.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_FILES))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(
        names.filter((name) => name !== CACHE_NAME).map((name) => caches.delete(name))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Never intercept live data calls — always go to the network so scores
  // are never served stale from cache.
  if (url.hostname.includes('jsonbin.io')) {
    return;
  }

  // Only handle same-origin GET requests for the app shell.
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      const networkFetch = fetch(event.request)
        .then((response) => {
          if (response && response.status === 200) {
            const responseClone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, responseClone));
          }
          return response;
        })
        .catch(() => cached); // offline fallback to whatever's cached

      // Cache-first for speed, but refresh the cache in the background
      // so updates to the app shell still propagate on next load.
      return cached || networkFetch;
    })
  );
});
