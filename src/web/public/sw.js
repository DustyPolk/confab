// Confab's service worker. It shows push notifications, and it keeps the current
// build of the web app for opening Confab when the server can't be reached. Every
// opening asks the server first, so a reachable server always decides which build
// runs. It keeps nothing else: no API answers, no Attachments. The push payload is
// `PushPayload` in src/shared/push.ts.

const BUILD_CACHE_PREFIX = "confab-build-";
const PAGE = "/";
const ASSET_PATH = /\/assets\/[\w./-]+\.(?:js|css|woff2)/g;

self.addEventListener("install", () => {
  void self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // The answer then doesn't have to wait until this worker has started.
      await self.registration.navigationPreload?.enable();
      await self.clients.claim();
      await keepBuild(await fetch(PAGE, { cache: "no-store" })).catch(() => undefined);
    })().catch(() => undefined),
  );
});

/** The kept page, or undefined. It is stored last, so everything it needs is there. */
async function keptPage() {
  for (const name of await caches.keys()) {
    if (name.startsWith(BUILD_CACHE_PREFIX)) {
      const page = await (await caches.open(name)).match(PAGE);
      if (page !== undefined) {
        return page;
      }
    }
  }
  return undefined;
}

/** The kept page, marked so that it looks for a newer build once the server answers. */
async function openKeptPage() {
  const page = await keptPage();
  if (page === undefined) {
    return undefined;
  }
  const html = (await page.text()).replace("<head>", '<head><meta name="confab-kept-build">');
  return new Response(html, { headers: page.headers });
}

/** Keeps the build that this page belongs to, in place of the one before. */
async function keepBuild(page) {
  if (!page.ok || !page.headers.get("content-type")?.startsWith("text/html")) {
    return;
  }
  const html = await page.clone().text();
  const assets = html.match(ASSET_PATH) ?? [];
  if (assets.length === 0 || (await (await keptPage())?.text()) === html) {
    return;
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html));
  const name =
    BUILD_CACHE_PREFIX +
    Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const cache = await caches.open(name);
  await cache.addAll(new Set(assets));
  // The interface font. The stylesheet names one file for each script; this one is for Latin.
  const fonts = [];
  for (const path of assets.filter((asset) => asset.endsWith(".css"))) {
    const css = await (await cache.match(path)).text();
    fonts.push(...(css.match(ASSET_PATH) ?? []).filter((font) => /instrument-sans-latin-wght/.test(font)));
  }
  await cache.addAll(new Set(fonts));
  await cache.put(PAGE, page);
  for (const other of await caches.keys()) {
    if (other.startsWith(BUILD_CACHE_PREFIX) && other !== name) {
      await caches.delete(other);
    }
  }
}

async function openPage(event) {
  let answer;
  try {
    answer = (await event.preloadResponse) ?? (await fetch(event.request));
  } catch (error) {
    const kept = await openKeptPage();
    if (kept === undefined) {
      throw error;
    }
    return kept;
  }
  // The proxy answers in place of a server that is down.
  if (answer.status >= 502 && answer.status <= 504) {
    return (await openKeptPage()) ?? answer;
  }
  event.waitUntil(keepBuild(answer.clone()).catch(() => undefined));
  return answer;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) {
    return;
  }
  if (request.mode === "navigate") {
    if (!/^\/(?:api|ws|assets)(?:\/|$)/.test(url.pathname)) {
      event.respondWith(openPage(event));
    }
  } else if (url.pathname.startsWith("/assets/")) {
    // An asset's name changes with its content, so a kept one is never out of date.
    event.respondWith(caches.match(request).then((kept) => kept ?? fetch(request)));
  }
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
