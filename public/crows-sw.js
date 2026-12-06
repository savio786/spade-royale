// Crows Haven's service worker: Spade Haven's offline cache (sw.js) plus notifications.
importScripts('./sw.js');

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Crows Haven', {
    body: d.body || '',
    tag: d.tag || 'crows',
    icon: '/crows/icon-192.png',
    badge: '/crows/icon-192.png',
    data: { url: d.url || '/#play' },
  }));
});

// tapping a notification opens the game (or brings it to the front if it's already open)
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/#play', self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
    const open = wins.find((w) => new URL(w.url).origin === self.location.origin);
    return open ? open.focus() : self.clients.openWindow(url);
  }));
});
