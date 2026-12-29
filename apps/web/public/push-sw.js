/* global self */
// DekhoRasta Push-Only Service Worker (Phase 2 Guardian Advisory Alerts).
// Intentionally has ZERO fetch or Cache API handlers (ADR-001 / no offline caching SW).

self.addEventListener("push", (event) => {
  if (!event.data) return;

  let payload = {
    title: "DekhoRasta · Safe Trip Check-In",
    body: "Please check in with the traveler.",
    data: { url: "/" },
  };

  try {
    const parsed = event.data.json();
    if (parsed && typeof parsed === "object") {
      payload = {
        title: typeof parsed.title === "string" ? parsed.title : payload.title,
        body: typeof parsed.body === "string" ? parsed.body : payload.body,
        data:
          parsed.data && typeof parsed.data === "object" && typeof parsed.data.url === "string"
            ? { url: parsed.data.url }
            : { url: "/" },
      };
    }
  } catch {
    // Fall back to safe generic advisory text.
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: "/icon-192.svg",
      badge: "/icon-192.svg",
      tag: "dekhorasta-safe-trip-alert",
      renotify: true,
      data: payload.data,
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl =
    event.notification &&
    event.notification.data &&
    typeof event.notification.data.url === "string"
      ? event.notification.data.url
      : "/";

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client && client.url.includes(targetUrl)) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
