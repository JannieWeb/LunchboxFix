self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

const APP_ICON =
  "/LunchboxFix/D11631A9-8449-4AFF-B8F4-3751F653C5B5.png";

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let payload = {};

    if (event.data) {
      const rawData = event.data.text();

      try {
        payload = JSON.parse(rawData);
      } catch {
        payload = { body: rawData };
      }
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
        // Остаётся адрес приложения.
      }
    }

    await self.registration.showNotification(title, {
      body,
      icon: APP_ICON,
      badge: APP_ICON,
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
        // Остаётся адрес приложения.
      }
    }

    const windowClients = await self.clients.matchAll({
      type: "window",
      includeUncontrolled: true
    });

    for (const client of windowClients) {
      if (
        new URL(client.url).origin === scopeUrl.origin &&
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
