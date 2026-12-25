// صوت صافي — service worker.
// Caches the app shell and the model so it opens and works with no network.
//
// !! BUMP `BUILD` ON EVERY PUBLISH !!
// A browser only installs a new service worker when sw.js itself changes. If a
// publish leaves this file byte-identical, everyone who already opened the app
// keeps the old cached app.js and sees nothing new.

const VERSION = '1.2.0';
const BUILD = 'b2'; // bump on every publish, even when only app code changed
const CACHE = 'sawt-safi-v' + VERSION + '-' + BUILD;

const SHELL = [
  './',
  './index.html',
  './app.js',
  './worker.js',
  './pipeline.js',
  './engines.js',
  './storage.js',
  './lamejs.js',
  './recorder-worklet.js',
  './df.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

// The 34 MB model is not precached here: worker.js downloads it once from the
// version-pinned CDN and keeps it in its own Cache ('sawt-safi-model-1'), which
// is what makes the app work offline afterwards.

self.addEventListener('install', (e) => {
  e.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(SHELL);
      self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  e.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) {
        // Refresh in the background, serve fast from cache.
        fetch(req)
          .then((res) => {
            if (res && res.ok) cache.put(req, res.clone());
          })
          .catch(() => {});
        return hit;
      }
      try {
        const res = await fetch(req);
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      } catch (err) {
        const shell = await cache.match('./index.html');
        if (shell && req.mode === 'navigate') return shell;
        throw err;
      }
    })()
  );
});
