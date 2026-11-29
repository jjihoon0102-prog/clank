// Service worker: network-first for the app shell (always fresh when online), cache fallback offline.
const CACHE = 'gold-ai-v1';
const SHELL = ['./', './index.html', './app.js', './worker.js', './feeds.js', './store.js', './manifest.webmanifest',
  './engine/features.js', './engine/sim.js', './engine/model.js', './engine/data.js', './engine/live.js', './engine/evolve.js',
  './vendor/lightweight-charts.standalone.production.js', './icons/icon-192.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))); self.clients.claim(); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return; // live market APIs are never cached
  e.respondWith(fetch(e.request).then((r) => { if (r.ok) { const cp = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, cp)); } return r; })
    .catch(() => caches.match(e.request)));
});
