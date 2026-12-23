import { expect, test, type Page } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import type { PushSubscriptionInput } from "../../src/shared/push";
import { completeFirstRunSetup, joinViaInvite, sendDirectMessage, uniquePassword, type RunningApp } from "../harness";
import { startFakePushService } from "../harness/push-service";
import { monitorPage, openAccountMenu, openProfileDialog, signInThroughUi, withApp } from "./support";

// The full browser in headless mode: the default headless shell denies every notification permission.
test.use({ channel: "chromium" });

/** The parts of the service worker's global scope that the test touches. */
interface WorkerScope {
  shown: Array<{ title: string; body: string; data: unknown }>;
  registration: {
    showNotification(title: string, options: { body: string; data: unknown }): Promise<void>;
  };
  WindowClient: { prototype: object };
  dispatchEvent(event: Event): boolean;
}

test.use({ serviceWorkers: "allow" });

/**
 * A test browser cannot reach a vendor's push service, so `PushManager` hands
 * out a subscription to the fake one. The service worker is the real one.
 */
async function stubPushManager(page: Page, subscription: PushSubscriptionInput): Promise<void> {
  await page.addInitScript((input) => {
    const KEY = "test:push-subscription";
    const build = (serverKey: string) => ({
      endpoint: input.endpoint,
      options: {
        applicationServerKey: Uint8Array.from(
          atob(serverKey.replace(/-/g, "+").replace(/_/g, "/")),
          (char) => char.charCodeAt(0),
        ).buffer,
      },
      toJSON: () => input,
      unsubscribe: async () => {
        localStorage.removeItem(KEY);
        return true;
      },
    });
    Object.assign(PushManager.prototype, {
      getSubscription: async () => {
        const key = localStorage.getItem(KEY);
        return key === null ? null : build(key);
      },
      subscribe: async (options: { applicationServerKey: string }) => {
        localStorage.setItem(KEY, options.applicationServerKey);
        return build(options.applicationServerKey);
      },
    });
  }, subscription);
}

/** Delivers one push to the page's real service worker through DevTools. */
async function deliverToServiceWorker(page: Page, app: RunningApp, payload: unknown): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const registered = new Promise<string>((resolve) => {
    cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => {
      const match = registrations.find((entry) => entry.scopeURL === `${app.baseUrl}/`);
      if (match !== undefined) {
        resolve(match.registrationId);
      }
    });
  });
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.deliverPushMessage", {
    origin: app.baseUrl,
    registrationId: await registered,
    data: JSON.stringify(payload),
  });
}

test("turns push on, receives a message while closed, and opens the DM from the notification", async ({ browser }) => {
  const push = await startFakePushService();
  try {
    await withApp(async (app) => {
      const setup = await completeFirstRunSetup(app, {
        workspaceName: "Push Browser",
        email: "push-admin@example.test",
        handle: "push-admin",
        displayName: "Push Admin",
        password: uniquePassword("push-admin"),
      });
      const bob = await joinViaInvite(app, setup.client, {
        email: "push-bob@example.test",
        handle: "push-bob",
        displayName: "Push Bob",
        password: uniquePassword("push-bob"),
      });
      const bobId = bob.response.json<AuthSessionResponse>().user.id;
      const device = push.createDevice();
      const context = await browser.newContext();
      await context.grantPermissions(["notifications"], { origin: app.baseUrl });
      const page = await context.newPage();
      await stubPushManager(page, device.subscription);
      const monitor = monitorPage(page, app, [401]);

      await signInThroughUi(page, app, bob.email, bob.password);
      await openProfileDialog(page);
      await page.getByTestId("profile-tab-notifications").click();
      const setting = page.getByTestId("push-setting");
      await expect(setting).toHaveAttribute("data-push-status", "off");
      await page.getByTestId("push-notifications-toggle").click();
      await expect(setting).toHaveAttribute("data-push-status", "on");
      await page.getByTestId("test-push-notification").click();
      await expect(setting.getByRole("status")).toContainText("Test sent");
      expect(device.received).toHaveLength(1);

      // It stays on after a reload.
      await page.reload();
      await (await openAccountMenu(page)).getByRole("menuitem", { name: "Notifications", exact: true }).click();
      await expect(page.getByRole("tab", { name: "Notifications" })).toBeFocused();
      await expect(setting).toHaveAttribute("data-push-status", "on");
      await page.keyboard.press("Escape");

      const { conversation } = await sendDirectMessage(setup.client, bobId, { body: "Are you there?" });
      await expect.poll(() => device.received.length, { timeout: 10_000 }).toBe(2);
      const payload = device.received[1]!;
      expect(payload).toMatchObject({ title: "Push Admin", body: "Are you there?" });

      // Record what the worker shows. Chromium's own list, getNotifications(), can lose
      // a notification when it is read within milliseconds of being shown.
      const worker = context.serviceWorkers()[0]!;
      await worker.evaluate(() => {
        const scope = self as unknown as WorkerScope;
        scope.shown = [];
        const show = scope.registration.showNotification.bind(scope.registration);
        scope.registration.showNotification = async (title, options) => {
          await show(title, options);
          scope.shown.push({ title, body: options.body, data: options.data });
        };
      });
      await deliverToServiceWorker(page, app, payload);
      await expect.poll(() => worker.evaluate(() => (self as unknown as WorkerScope).shown)).toEqual([
        { title: "Push Admin", body: "Are you there?", data: { path: `/dm/${conversation.id}` } },
      ]);

      // Nothing can click a system notification here, so run the worker's own click handler.
      const closed = await worker.evaluate(async () => {
        const scope = self as unknown as WorkerScope;
        // Focusing a window needs a real click; only the navigation is under test.
        Object.defineProperty(scope.WindowClient.prototype, "focus", { value: async () => undefined });
        let closeCalls = 0;
        const event = new Event("notificationclick");
        await new Promise<void>((resolve) => {
          Object.assign(event, {
            notification: { data: scope.shown[0]!.data, close: () => (closeCalls += 1) },
            waitUntil: (work: Promise<unknown>) => void work.then(() => resolve()),
          });
          scope.dispatchEvent(event);
        });
        return closeCalls;
      });
      expect(closed).toBe(1);
      await expect(page).toHaveURL(`${app.baseUrl}/dm/${conversation.id}`);

      expect(monitor).toEqual({ externalRequests: [], failedRequests: [], consoleErrors: [] });
      await context.close();
    }, push.app);
  } finally {
    await push.stop();
  }
});

test("offers an installable app and explains what an iPhone needs", async ({ browser }) => {
  const push = await startFakePushService();
  try {
    await withApp(async (app) => {
      const password = uniquePassword("iphone-admin");
      await completeFirstRunSetup(app, {
        workspaceName: "Install Browser",
        email: "iphone-admin@example.test",
        handle: "iphone-admin",
        displayName: "Phone Admin",
        password,
      });
      const context = await browser.newContext({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
        viewport: { width: 390, height: 844 },
      });
      const page = await context.newPage();
      // Safari on iPhone has none of these outside a Home Screen app.
      await page.addInitScript(() => {
        Reflect.deleteProperty(window, "PushManager");
        Reflect.deleteProperty(window, "Notification");
      });
      await signInThroughUi(page, app, "iphone-admin@example.test", password);
      await openProfileDialog(page);
      await page.getByTestId("profile-tab-notifications").click();
      await expect(page.getByTestId("push-setting")).toHaveAttribute("data-push-status", "needs_install");
      await expect(page.getByTestId("push-setting")).toContainText("Add to Home Screen");
      await expect(page.getByTestId("push-notifications-toggle")).toBeDisabled();

      const manifest = await page.request.get(`${app.baseUrl}/manifest.webmanifest`);
      const { icons, display } = (await manifest.json()) as { icons: Array<{ src: string }>; display: string };
      expect(display).toBe("standalone");
      for (const src of [...icons.map((icon) => icon.src), "/apple-touch-icon.png"]) {
        const icon = await page.request.get(`${app.baseUrl}${src}`);
        expect(icon.headers()["content-type"]).toBe("image/png");
      }
      await context.close();
    }, push.app);
  } finally {
    await push.stop();
  }
});
