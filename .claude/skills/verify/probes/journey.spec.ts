/**
 * Two people use Confab in real browsers, from the first start to a server restart. Only the invite's mail is
 * skipped: the Admin passes on the link. Leaves screenshots to look at.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { devices, expect, test, type Page } from "@playwright/test";

import { createInvite, HttpClient, startApp, tinyPngBytes, waitForSetupInfo } from "../harness";
import { horizontalOverflow, monitorPage, signInThroughUi, waitForRealtimeConnected } from "../browser/support";
import { evidence } from "./lib";

const messages = (page: Page) => page.getByRole("region", { name: "#general Messages" }).getByRole("list", { name: "Messages" }).getByRole("listitem");
// Without "disabled", a change of colors is caught halfway and looks like a bug.
const shot = (page: Page, name: string) => page.screenshot({ path: evidence(`journey/${name}.png`), animations: "disabled" });

async function say(page: Page, text: string, shown = text): Promise<void> {
  await page.getByLabel("Message text").fill(text);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(messages(page).filter({ hasText: shown })).toHaveAttribute("data-message-state", "sent");
}

test("set up, invite, talk, restart, and carry on", async ({ page, browser }) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "journey-"));
  let app = await startApp({ dataDir, stopTimeoutMs: 1_000 });
  const password = "journey-password-1";
  const monitor = monitorPage(page, app, [401]);

  const { setupToken } = await waitForSetupInfo(app);
  await page.goto(app.baseUrl);
  for (const [label, value] of Object.entries({ "Setup token": setupToken, "Workspace name": "Journey", Email: "ada@verify.test", Handle: "ada", "Display name": "Ada Admin", Password: password })) {
    await page.getByLabel(label).fill(value);
  }
  await shot(page, "1-setup");
  await page.getByRole("button", { name: "Create Workspace" }).click();
  await expect(page.locator(".shell")).toBeVisible();
  await waitForRealtimeConnected(page);

  const cookies = await page.context().cookies();
  const admin = new HttpClient(app.baseUrl, { defaultHeaders: { cookie: cookies.map(({ name, value }) => `${name}=${value}`).join("; ") } });
  const invite = await createInvite(admin, "bo@verify.test");
  // Bo is on a phone.
  const { defaultBrowserType: _, ...phone } = devices["Pixel 7"];
  const phoneContext = await browser.newContext(phone);
  const bo = await phoneContext.newPage();
  const boMonitor = monitorPage(bo, app, [401]);
  await bo.goto(invite.inviteUrl);
  await bo.getByLabel("Handle").fill("bo");
  await bo.getByLabel("Display name").fill("Bo Member");
  await bo.getByLabel("Password", { exact: true }).fill(password);
  await shot(bo, "2-invite-phone");
  await bo.getByRole("button", { name: /join|accept|create/i }).click();
  await expect(bo.locator(".shell")).toBeVisible();
  await waitForRealtimeConnected(bo);

  // Each sees the other's Message without a reload.
  await say(page, "Hello Bo, **welcome**", "Hello Bo, welcome");
  await expect(messages(bo).filter({ hasText: "Hello Bo, welcome" })).toHaveCount(1);
  await say(bo, "Hi Ada 👋");
  await expect(messages(page).filter({ hasText: "Hi Ada 👋" })).toHaveCount(1);
  await page.locator('input[type="file"]').first().setInputFiles({ name: "plan.png", mimeType: "image/png", buffer: Buffer.from(tinyPngBytes()) });
  await say(page, "The plan is attached");
  await expect(messages(bo).filter({ hasText: "The plan is attached" }).getByRole("img", { name: /plan\.png/ })).toBeVisible();
  // Text is text.
  await say(bo, "<img src=x onerror=\"document.title='owned'\">");
  await expect(messages(page).filter({ hasText: "onerror" })).toHaveCount(1);
  expect(await page.title()).not.toBe("owned");

  await shot(page, "3-desktop-light");
  await shot(bo, "3-phone");
  expect(await horizontalOverflow(bo), "sideways scrolling on the phone").toBe(0);
  await page.emulateMedia({ colorScheme: "dark" });
  await shot(page, "4-desktop-dark");
  for (const [who, seen] of Object.entries({ Ada: monitor, Bo: boMonitor })) {
    expect(seen, `${who}'s browser before the restart`).toEqual({ externalRequests: [], failedRequests: [], consoleErrors: [] });
  }

  // The server goes away and comes back at the same address; the open pages recover without a reload.
  const { port } = app;
  await app.stop();
  await expect(page.locator(".shell")).not.toHaveAttribute("data-realtime-status", "open");
  await shot(page, "5-server-gone");
  app = await startApp({ dataDir, port, stopTimeoutMs: 1_000 });
  try {
    await expect(page.locator(".shell")).toHaveAttribute("data-realtime-status", "open", { timeout: 45_000 });
    await expect(bo.locator(".shell")).toHaveAttribute("data-realtime-status", "open", { timeout: 45_000 });
    await say(page, "Back again");
    await expect(messages(bo).filter({ hasText: "Back again" })).toHaveCount(1);
    await page.reload();
    await expect(messages(page)).toHaveCount(5);
    await shot(page, "6-after-restart");

    const elsewhere = await browser.newContext();
    const fresh = await elsewhere.newPage();
    await signInThroughUi(fresh, app, "bo@verify.test", password);
    await expect(messages(fresh).filter({ hasText: "Back again" })).toHaveCount(1);
  } finally {
    await app.stop();
  }
});
