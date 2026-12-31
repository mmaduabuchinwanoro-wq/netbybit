// NETBYBIT Service Worker - Mobile & Tablet Progressive Web App
const CACHE_NAME = 'netbybit-pwa-v6';
const ASSETS_TO_CACHE = [
  '/manifest.webmanifest?v=2',
  '/apple-touch-icon.png?v=2',
  '/pwa-192x192.png?v=2',
  '/pwa-512x512.png?v=2',
  '/favicon-32x32.png?v=2',
  '/favicon-16x16.png?v=2',
  '/favicon.ico?v=2'
];

const OFFLINE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <title>NETBYBIT – Connection Interrupted</title>
    <style>
      body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #09090b; color: #f4f4f5; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 24px; box-sizing: border-box; text-align: center; }
      .card { max-width: 360px; width: 100%; background: #111114; border: 1px solid rgba(245, 158, 11, 0.35); border-radius: 20px; padding: 28px 22px; }
      h1 { font-size: 18px; margin: 0 0 10px; color: #fbbf24; }
      p { font-size: 13px; line-height: 1.5; color: #a1a1aa; margin: 0 0 20px; }
      button { width: 100%; padding: 12px 16px; border: 0; border-radius: 12px; font-weight: 700; font-size: 13px; color: #09090b; background: linear-gradient(90deg, #f59e0b, #facc15); cursor: pointer; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>Connection Problem</h1>
      <p>Network problem. Please check your connection and try again.</p>
      <button type="button" onclick="window.location.reload()">Try Again</button>
    </div>
  </body>
</html>`;

function createOfflineHtmlResponse() {
  return new Response(OFFLINE_HTML, {
    status: 503,
    statusText: 'Service Unavailable',
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

// Service Worker Install Event (resilient so one slow icon never blocks upgrade)
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.allSettled(
          ASSETS_TO_CACHE.map((assetUrl) =>
            fetch(assetUrl, { cache: 'no-cache' })
              .then((res) => (res && res.ok ? cache.put(assetUrl, res) : null))
              .catch(() => null)
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

// Service Worker Activate Event (delete all older caches immediately)
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames.map((cache) => {
            if (cache !== CACHE_NAME) {
              return caches.delete(cache);
            }
            return Promise.resolve(false);
          })
        )
      )
      .then(() => self.clients.claim())
  );
});

// Fetch Intercept: Never allow event.respondWith() to resolve to null or undefined (fixes Safari crash)
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') {
    return;
  }

  let url;
  try {
    url = new URL(event.request.url);
  } catch (e) {
    return;
  }

  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
    return;
  }

  // Always bypass SW cache for SW file itself and hashed Vite /assets/* bundles
  if (url.pathname === '/sw.js' || url.pathname.startsWith('/assets/')) {
    return;
  }

  // Network-first for HTML navigations with guaranteed valid Response fallback (never null/undefined)
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request, { cache: 'no-store' })
        .then((response) => {
          if (response && response instanceof Response) {
            return response;
          }
          return createOfflineHtmlResponse();
        })
        .catch(async () => {
          try {
            const cachedIndex = await caches.match('/index.html');
            if (cachedIndex) return cachedIndex;
            const cachedRoot = await caches.match('/');
            if (cachedRoot) return cachedRoot;
          } catch (e) {}
          return createOfflineHtmlResponse();
        })
    );
    return;
  }

  // Static same-origin resources: network-first, cache fallback, never return null/undefined
  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        if (!networkResponse || !(networkResponse instanceof Response)) {
          return caches.match(event.request).then(
            (cached) => cached || new Response('', { status: 504, statusText: 'Gateway Timeout' })
          );
        }
        const contentType = networkResponse.headers.get('content-type') || '';
        const isAssetFile = /\.(js|css|png|jpg|jpeg|svg|ico|webp|woff2?)$/i.test(url.pathname);
        if (
          networkResponse.status === 200 &&
          networkResponse.type === 'basic' &&
          !(isAssetFile && contentType.includes('text/html'))
        ) {
          const responseToCache = networkResponse.clone();
          caches
            .open(CACHE_NAME)
            .then((cache) => cache.put(event.request, responseToCache))
            .catch(() => {});
        }
        return networkResponse;
      })
      .catch(async () => {
        try {
          const cached = await caches.match(event.request);
          if (cached) return cached;
        } catch (e) {}
        return new Response('', { status: 504, statusText: 'Offline' });
      })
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

