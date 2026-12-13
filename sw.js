self.addEventListener('push', event => {
  let data = {};

  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { body: event.data ? event.data.text() : '' };
  }

  const title = data.title || 'Lunchbox Fix';

  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || 'Пора заняться ланчбоксом!',
      icon: './icon-192.png',
      badge: './icon-192.png',
      data: { url: './' }
    })
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();

  event.waitUntil(
    clients.openWindow(event.notification.data.url || './')
  );
});
