// Receives alerts while the app is closed and opens the Kalshi market when one is tapped.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let d = {}; try { d = e.data.json(); } catch { d = { title: 'Game-Pal', body: e.data?.text() || '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Game-Pal', { body: d.body || '', tag: d.tag, icon: '/icon-180.png', data: { url: d.url || '/' } }));
});
self.addEventListener('notificationclick', e => { e.notification.close(); e.waitUntil(self.clients.openWindow(e.notification.data?.url || '/')); });
