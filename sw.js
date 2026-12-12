// FORMA service worker: keeps the app working offline at the gym.
// VERSION is rewritten with a timestamp by deploy.sh on every deploy,
// so each deploy gets a fresh cache name and phones replace the old copy.
const VERSION = 'forma-20261212-050645';
const SHELL = ['./', 'index.html', 'manifest.json', 'icons/favicon.ico', 'icons/favicon-32.png', 'icons/favicon-16.png', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-512-maskable.png', 'icons/apple-touch-icon.png', 'fonts/poppins-700.woff2', 'fonts/syncopate-700.woff2'];

// Install: download a fresh copy of the app (skipping the browser's HTTP cache),
// then take over right away instead of waiting for old tabs to close.
self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(VERSION)
      .then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

// Activate: delete every older cache, then control all open copies of the app.
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const isPage = req.mode === 'navigate' ||
    (url.origin === location.origin && (url.pathname.endsWith('/') || url.pathname.endsWith('/index.html')));

  // The app page: network first, always checking with the server (no HTTP cache),
  // and the saved copy only when offline.
  if (isPage) {
    e.respondWith(
      fetch(req, { cache: 'no-cache' }).then(res => {
        // Only the app's own page becomes the offline copy (never another page like haptics.html).
        const app = url.pathname.endsWith('/') || url.pathname.endsWith('/index.html');
        if (res.ok && app && url.origin === location.origin) { const copy = res.clone(); caches.open(VERSION).then(c => c.put('index.html', copy)); }
        return res;
      }).catch(() => caches.match('index.html').then(hit => hit || caches.match('./')))
    );
    return;
  }

  // Icons, fonts and manifest: cache first, filled as they load.
  if (url.origin === location.origin || url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
      if (res.ok || res.type === 'opaque') { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
      return res;
    })));
  }
});

// Reminders: show each push as a notification (iOS requires one for every push).
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'FORMA', {
    body: d.body || '', icon: 'icons/icon-192.png', badge: 'icons/icon-192.png',
    tag: d.tag || 'forma', data: { url: d.url || '#log' }
  }));
});

// Tapping a notification opens FORMA on the right tab (Workout by default).
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const hash = /^#(log|progress|history|settings)$/.test(e.notification.data && e.notification.data.url) ? e.notification.data.url : '#log';
  const url = new URL('./' + hash, self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const c = list.find(x => x.url.startsWith(self.registration.scope));
    if (c) { c.postMessage({ open: hash }); return c.focus(); }
    return self.clients.openWindow(url);
  }));
});
