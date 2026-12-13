self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});
 
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let payload = {};

    try {
      if (event.data) {
        payload = event.data.json();
      }
    } catch {
      payload = {
        body: event.data ? event.data.text() : ""
      };
    }

    const title =
      typeof payload.title === "string" && payload.title.trim()
        ? payload.title
        : "Lunchbox Fix";

    const body =
      typeof payload.body === "string" && payload.body.trim()
        ? payload.body
        : "Пора заняться ланчбоксом!";

    const scopeUrl = new URL(self.registration.scope);
    let targetUrl = new URL("./", scopeUrl);

    if (typeof payload.url === "string" && payload.url.trim()) {
      try {
        const requestedUrl = new URL(payload.url, scopeUrl);

        if (
          requestedUrl.origin === scopeUrl.origin &&
          requestedUrl.pathname.startsWith(scopeUrl.pathname)
        ) {
          targetUrl = requestedUrl;
        }
      } catch {
        // Используется адрес приложения по умолчанию.
      }
    }

    await self.registration.showNotification(title, {
      body,
      icon: "./icon-192.png",
      badge: "./icon-192.png",
      data: {
        url: targetUrl.href
      }
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  event.waitUntil((async () => {
    const scopeUrl = new URL(self.registration.scope);
    let targetUrl = new URL("./", scopeUrl);

    const savedUrl = event.notification.data?.url;

    if (typeof savedUrl === "string") {
      try {
        const requestedUrl = new URL(savedUrl);

        if (
          requestedUrl.origin === scopeUrl.origin &&
          requestedUrl.pathname.startsWith(scopeUrl.pathname)
        ) {
          targetUrl = requestedUrl;
        }
      } catch {
        // Используется адрес приложения по умолчанию.
      }
    }

    const windowClients = await self.clients.matchAll({
      type: "window",
      includeUncontrolled: true
    });

    for (const client of windowClients) {
      if (
        client.url.startsWith(scopeUrl.origin) &&
        "navigate" in client &&
        "focus" in client
      ) {
        await client.navigate(targetUrl.href);
        return client.focus();
      }
    }

    return self.clients.openWindow(targetUrl.href);
  })());
});
