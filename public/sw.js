// NETBYBIT Service Worker - v7 (Push Notifications Only)
// Deliberately does NOT intercept fetch requests or call event.respondWith(),
// so Safari and mobile browsers load every page directly from the network
// and never hit "FetchEvent.respondWith received an error: Returned response is null."

self.addEventListener('install', () => {
  self.skipWaiting();
});

// Clear all legacy caches immediately and take control of open tabs
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) => Promise.all(cacheNames.map((cacheName) => caches.delete(cacheName))))
      .catch(() => {})
      .then(() => self.clients.claim())
  );
});

// Web Push Notification Handler (Android & iOS 16.4+ installed PWA lock screens)
self.addEventListener('push', (event) => {
  let payload = {
    title: 'NETBYBIT Support',
    body: 'You have a new support chat notification.',
    url: '/?page=support',
    tag: 'netbybit-support',
    icon: '/pwa-192x192.png?v=2',
    badge: '/favicon-32x32.png?v=2',
  };

  try {
    if (event.data) {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = {
          title: typeof parsed.title === 'string' && parsed.title ? parsed.title : payload.title,
          body: typeof parsed.body === 'string' && parsed.body ? parsed.body : payload.body,
          url: typeof parsed.url === 'string' && parsed.url.startsWith('/') ? parsed.url : payload.url,
          tag: typeof parsed.tag === 'string' && parsed.tag ? parsed.tag : payload.tag,
          icon: typeof parsed.icon === 'string' && parsed.icon ? parsed.icon : payload.icon,
          badge: typeof parsed.badge === 'string' && parsed.badge ? parsed.badge : payload.badge,
        };
      }
    }
  } catch (err) {
    try {
      const text = event.data ? event.data.text() : '';
      if (text) payload.body = text;
    } catch (e) {}
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: payload.icon,
      badge: payload.badge,
      tag: payload.tag,
      renotify: true,
      data: { url: payload.url },
    })
  );
});

// Focus existing app window or open target page when user/admin taps a push notification
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = event.notification && event.notification.data && event.notification.data.url;
  const targetPath = typeof rawUrl === 'string' && rawUrl.startsWith('/') ? rawUrl : '/?page=support';
  const targetUrl = new URL(targetPath, self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url && client.url.startsWith(self.location.origin) && 'focus' in client) {
          if ('navigate' in client) {
            client.navigate(targetUrl).catch(() => {});
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
