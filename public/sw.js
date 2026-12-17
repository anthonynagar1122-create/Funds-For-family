'use strict';
// Service worker: keeps the app shell available offline and shows phone alerts (D-11).
// Alerts arrive with no content; the notification opens the app, where the member reads them.
// The API lives on another origin and is never cached here.
const CACHE_VERSION = 'ff-v20';
const SHELL = ['/app/', '/app/app.js', '/app/app.css', '/app/config.js', '/app/vendor/firebase.js', '/styles.css', '/icons/icon-192.png', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE_VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});

// Network first, so a new release shows at once; the saved copy is only used offline.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const key = url.pathname === '/app' ? '/app/' : url.pathname;
  if (!SHELL.includes(key)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_VERSION);
    try {
      const res = await fetch(req);
      if (res.ok) await cache.put(key, res.clone());
      return res;
    } catch (err) {
      const hit = await cache.match(key);
      if (hit) return hit;
      throw err;
    }
  })());
});

self.addEventListener('push', (event) => {
  event.waitUntil(self.registration.showNotification('Funds For Family', {
    body: 'Something needs you. Open the app to see it.',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: 'ff-alert',
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = all.find((c) => new URL(c.url).pathname.startsWith('/app'));
    if (open) { await open.focus(); return open.navigate('/app/#alerts'); }
    return self.clients.openWindow('/app/#alerts');
  })());
});
