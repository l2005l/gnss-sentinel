const C = 'haniajam-v8', FILES = ['./index.html', './jam.webmanifest', './jam-icon-192.png', './jam-icon-512.png', './jam-report.css', './jam-app.js', './jam-ui.js', './jam-live.js', './jam-sky.js', './vendor/satellite.min.js'];
self.addEventListener('install', e => { e.waitUntil(caches.open(C).then(c => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== C).map(x => caches.delete(x))))); self.clients.claim(); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  if (u.origin !== location.origin || u.pathname.endsWith('.apk') || u.pathname.endsWith('version.json')) return;
  // network first so updates arrive; cache is the offline fallback
  e.respondWith(fetch(e.request).then(r => { const cp = r.clone(); caches.open(C).then(c => c.put(e.request, cp)); return r; }).catch(() => caches.match(e.request)));
});
