import { expect, test, type Page } from "@playwright/test";

import { completeFirstRunSetup, uniquePassword, type RunningApp } from "../harness";
import { openProfileDialog, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

// Screens whose code is loaded after the first one shows (ticket 09 of speed-and-security).

const email = "later-admin@example.test";
const password = uniquePassword("later-admin");

async function signedIn(page: Page, app: RunningApp): Promise<void> {
  await completeFirstRunSetup(app, {
    workspaceName: "Later",
    email,
    handle: "later-admin",
    displayName: "Later Admin",
    password,
  });
  await signInThroughUi(page, app, email, password);
  await waitForRealtimeConnected(page);
  await page.waitForLoadState("networkidle");
}

// Requests that go through the service worker can't be stopped by a test.
test.use({ serviceWorkers: "block" });

const isScript = (url: string): boolean => /\/assets\/.*\.js$/.test(url);

test("every screen is ready before it is needed, and none of them delays the first one", async ({ page }) => {
  await withApp(async (app) => {
    await signedIn(page, app);
    const scripts: { url: string; afterMessages: boolean }[] = [];
    let messagesShown = false;
    page.on("request", (request) => {
      if (isScript(request.url())) {
        scripts.push({ url: request.url(), afterMessages: messagesShown });
      }
    });
    await page.route("**/api/opening*", async (route) => {
      await page.waitForTimeout(500);
      messagesShown = true;
      await route.continue();
    });
    await page.goto(`${app.baseUrl}/`);
    await page.waitForLoadState("networkidle");
    expect(scripts.filter(({ afterMessages }) => !afterMessages)).toHaveLength(1);
    expect(scripts.some(({ url }) => url.includes("AdminMembersPage"))).toBe(true);

    // Without a wait: the first frame after the click has the screen.
    const before = scripts.length;
    const heading = await page.evaluate(async () => {
      document.querySelector<HTMLAnchorElement>('a[href="/admin/members"]')!.click();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      return document.querySelector(".shell-main h2")?.textContent ?? null;
    });
    expect(heading).toBe("Members");
    expect(scripts.length).toBe(before);
  });
});

test("a screen whose code can't be loaded says so and can be tried again", async ({ page }) => {
  await withApp(async (app) => {
    await signedIn(page, app);
    let blocked = true;
    await page.route(/\/assets\/SearchPage.*\.js$/, (route) => (blocked ? route.abort() : route.continue()));
    await page.goto(`${app.baseUrl}/search`);
    const alert = page.getByRole("alert").filter({ hasText: "could not be loaded" });
    await expect(alert).toBeVisible();
    // The rest of Confab goes on working.
    await expect(page.getByLabel("Workspace sidebar")).toBeVisible();
    blocked = false;
    await page.getByRole("button", { name: "Reload" }).click();
    await expect(page.getByRole("searchbox").first()).toBeVisible();
  });
});

test("two-factor settings that can't be loaded leave the rest of the profile working", async ({ page }) => {
  await withApp(async (app) => {
    await signedIn(page, app);
    await page.route(/\/assets\/TwoFactorSettings.*\.js$/, (route) => route.abort());
    await page.goto(`${app.baseUrl}/`);
    await waitForRealtimeConnected(page);
    const dialog = await openProfileDialog(page);
    await dialog.getByRole("tab", { name: "Password" }).click();
    await expect(dialog.getByRole("alert")).toContainText("could not be loaded");
    await expect(dialog.getByLabel("Current password")).toBeVisible();
  });
});
