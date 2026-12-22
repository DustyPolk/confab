// Confab's service worker. It only shows push notifications and opens the page
// they point to. It caches nothing and handles no fetches, so it can never
// serve an old build. The payload is `PushPayload` in src/shared/push.ts.

self.addEventListener("install", () => {
  void self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data?.json() ?? {};
  } catch {
    // Fall through to the generic notification: browsers require one per push.
  }
  event.waitUntil(
    self.registration.showNotification(payload.title ?? "Confab", {
      body: payload.body ?? "New message",
      tag: payload.tag ?? "confab",
      icon: "/icon-192.png",
      data: { path: payload.path ?? "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.path ?? "/", self.location.origin);
  if (url.origin !== self.location.origin) {
    return;
  }
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window" });
      const open = windows.find((client) => client.focused) ?? windows[0];
      if (open === undefined) {
        await self.clients.openWindow(url.href);
        return;
      }
      await open.focus();
      open.postMessage({ type: "confab:open", path: url.pathname + url.search });
    })(),
  );
});
