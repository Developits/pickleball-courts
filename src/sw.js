import { precacheAndRoute } from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import { CacheFirst } from "workbox-strategies";
import { CacheableResponsePlugin } from "workbox-cacheable-response";
import { ExpirationPlugin } from "workbox-expiration";

// Precache (injected by vite-plugin-pwa injectManifest strategy).
precacheAndRoute(self.__WB_MANIFEST);

// Google Fonts runtime caches (previously generateSW runtimeCaching).
for (const [origin, cacheName] of [
  ["https://fonts.googleapis.com", "google-fonts-cache"],
  ["https://fonts.gstatic.com", "gstatic-fonts-cache"],
]) {
  registerRoute(
    ({ url }) => url.origin === origin,
    new CacheFirst({
      cacheName,
      plugins: [
        new CacheableResponsePlugin({ statuses: [0, 200] }),
        new ExpirationPlugin({ maxEntries: 10, maxAgeSeconds: 60 * 60 * 24 * 365 }),
      ],
    }),
  );
}

// Browser push (BR-17): payload is JSON {title, body, url, tag}.
self.addEventListener("push", (event) => {
  let payload;
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : "" };
  }
  const title = payload.title || "Pickleball Courts";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: payload.body || "",
      icon: "/favicon.svg",
      tag: payload.tag || "pickleball",
      data: { url: payload.url || "/dashboard" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = new URL(event.notification.data?.url || "/dashboard", self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url === targetUrl && "focus" in client) return client.focus();
      }
      const anyClient = windowClients.find((client) => "focus" in client);
      if (anyClient) {
        anyClient.navigate(targetUrl);
        return anyClient.focus();
      }
      return self.clients.openWindow(targetUrl);
    }),
  );
});
