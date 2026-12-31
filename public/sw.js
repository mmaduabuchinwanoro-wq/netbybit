// NETBYBIT Service Worker - v8 Kill-Switch
// Immediately clears all caches and unregisters itself so browsers never
// intercept requests or throw FetchEvent.respondWith errors.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        if (typeof caches !== 'undefined') {
          const keys = await caches.keys();
          await Promise.all(keys.map((key) => caches.delete(key).catch(() => false)));
        }
      } catch (e) {}

      try {
        await self.registration.unregister();
      } catch (e) {}

      try {
        const windowClients = await self.clients.matchAll({ type: 'window' });
        await Promise.all(
          windowClients.map((client) => {
            if (client && 'navigate' in client && client.url) {
              return client.navigate(client.url).catch(() => null);
            }
            return Promise.resolve(null);
          })
        );
      } catch (e) {}
    })()
  );
});
