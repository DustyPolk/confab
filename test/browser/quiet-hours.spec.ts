/** Quiet hours and pausing: the Member's own menu, the settings, and what stays quiet. */
import { expect, test, type Page } from "@playwright/test";

import type { AlertSettingsResponse, AuthSessionResponse } from "../../src/shared/api";
import {
  completeFirstRunSetup,
  joinViaInvite,
  sendDirectMessage,
  uniquePassword,
  type RunningApp,
} from "../harness";
import {
  horizontalOverflow,
  monitorPage,
  openAccountMenu,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

/** Set to a directory to keep pictures of each screen. */
const SHOTS = process.env.CONFAB_QUIET_SHOTS;
async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS === undefined) {
    return;
  }
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    // The colors fade over.
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOTS}/${name}-${colorScheme}.png`, animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: null });
}

const EMAIL = "bob-quiet@example.test";
const OWN = "/api/auth/me/alert-settings";
const mark = (page: Page) => page.getByTestId("alerts-off-mark").filter({ visible: true });
const pauseDialog = (page: Page) => page.getByTestId("pause-dialog");
const settingsPanel = (page: Page) => page.getByRole("tabpanel", { name: "Notifications" });
const shown = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { shownNotifications: string[] }).shownNotifications);

async function setUp(app: RunningApp) {
  const { client: admin } = await completeFirstRunSetup(app, { handle: "ada", displayName: "Ada" });
  const password = uniquePassword("bob-quiet");
  const joined = await joinViaInvite(app, admin, {
    email: EMAIL,
    handle: "bob",
    displayName: "Bob",
    password,
  });
  const bobId = joined.response.json<AuthSessionResponse>().user.id;
  const say = (body: string) => sendDirectMessage(admin, bobId, { body });
  return { admin, bob: joined.client, password, say };
}

async function openSettings(page: Page) {
  await (await openAccountMenu(page)).getByRole("menuitem", { name: "Notifications", exact: true }).click();
  await expect(settingsPanel(page)).toBeVisible();
  return settingsPanel(page);
}

/** Counts the desktop notifications of this tab, which start turned on. */
async function fakeNotifications(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const titles: string[] = [];
    class FakeNotification extends EventTarget {
      static permission = "granted";
      static requestPermission = () => Promise.resolve("granted");
      onclick = null;
      constructor(_title: string, options: { body: string }) {
        super();
        titles.push(options.body);
      }
      close(): void {}
    }
    Object.assign(window, { Notification: FakeNotification, shownNotifications: titles });
    localStorage.setItem(
      "confab:notification-settings",
      JSON.stringify({ desktopEnabled: true, soundEnabled: false }),
    );
  });
}

test.use({ timezoneId: "Europe/Berlin" });

test("a Member pauses notifications, on every device, and turns them on again", async ({ page, context }) => {
  await withApp(async (app) => {
    const { admin, password, say } = await setUp(app);
    const problems = monitorPage(page, app, [401]);
    await fakeNotifications(page);
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    const second = await context.newPage();
    await second.goto(`${app.baseUrl}/`);
    await waitForRealtimeConnected(second);
    await expect(mark(page)).toHaveCount(0);

    await (await openAccountMenu(page)).getByRole("menuitem", { name: "Pause notifications" }).click();
    await expect(pauseDialog(page).getByRole("button", { name: "For 30 minutes" })).toBeFocused();
    await shot(page, "dialog");
    await pauseDialog(page).getByLabel("Or until").fill("2020-01-01T10:00");
    await page.keyboard.press("Enter");
    await expect(pauseDialog(page).getByRole("alert")).toHaveText("Choose a time in the future.");
    await pauseDialog(page).getByRole("button", { name: "For 1 hour" }).click();
    await expect(pauseDialog(page)).toHaveCount(0);
    for (const tab of [page, second]) {
      await expect(mark(tab)).toHaveAccessibleName(/^Notifications are off until /);
    }
    await expect(page.getByTestId("account-menu-trigger")).toHaveAccessibleDescription(/are off until/);

    // The Message waits as unread, without a notification.
    await say("held back");
    await expect(page.getByTestId("conversation-unread-badge")).toHaveCount(1);
    await expect(page).toHaveTitle(/^\(1\)/);
    expect(await shown(page)).toEqual([]);

    const menu = await openAccountMenu(second);
    await expect(menu.getByText(/^Notifications are off until/)).toBeVisible();
    await shot(second, "account-menu");
    await menu.getByRole("menuitem", { name: /Turn notifications on/ }).click();
    for (const tab of [page, second]) {
      await expect(mark(tab)).toHaveCount(0);
    }
    await say("heard");
    await expect.poll(() => shown(page)).toEqual(["heard"]);

    // Nobody else hears about any of it.
    expect((await admin.get(OWN)).json<AlertSettingsResponse>().alertSettings.pausedUntil).toBeNull();
    expect(problems.externalRequests).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });
});

test("Quiet hours are set in the settings, and changed with the keyboard", async ({ page }) => {
  await withApp(async (app) => {
    const { bob, password } = await setUp(app);
    const saved = async () => (await bob.get(OWN)).json<AlertSettingsResponse>().alertSettings.quietHours;
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    const panel = await openSettings(page);
    const toggle = panel.getByRole("checkbox", { name: /^Quiet hours/ });
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toHaveAccessibleDescription(/Other people don’t see it/);
    await toggle.focus();
    await page.keyboard.press("Space");
    await expect(toggle).toBeChecked();
    const all = [0, 1, 2, 3, 4, 5, 6];
    expect(await saved()).toEqual({ start: "22:00", end: "07:00", days: all, timeZone: "Europe/Berlin" });
    await expect(panel.getByText(/They end on the next day\. Times are in the time zone Europe\/Berlin/)).toBeVisible();
    await shot(page, "settings");

    await panel.getByLabel("From").fill("07:00");
    await panel.getByRole("button", { name: "Save quiet hours" }).click();
    await expect(panel.getByRole("alert")).toHaveText("The end must differ from the start.");
    await panel.getByLabel("From").fill("20:30");
    await panel.getByRole("checkbox", { name: "Saturday" }).uncheck();
    await panel.getByRole("checkbox", { name: "Sunday" }).uncheck();
    await panel.getByLabel("From").press("Enter");
    await expect(panel.getByRole("button", { name: "Save quiet hours" })).toHaveCount(0);
    expect(await saved()).toEqual({ start: "20:30", end: "07:00", days: [1, 2, 3, 4, 5], timeZone: "Europe/Berlin" });

    // Set in another time zone: nothing changes until the Member says so.
    const elsewhere = { start: "20:30", end: "07:00", days: [1], timeZone: "America/New_York" };
    expect((await bob.put("/api/auth/me/quiet-hours", { json: elsewhere })).status).toBe(200);
    await expect(panel.getByText("This device is in Europe/Berlin.")).toBeVisible();
    await shot(page, "settings-other-zone");
    expect(await saved()).toEqual(elsewhere);
    await panel.getByRole("button", { name: "Use this time zone" }).click();
    await expect(panel.getByText("This device is in Europe/Berlin.")).toHaveCount(0);
    expect(await saved()).toEqual({ ...elsewhere, timeZone: "Europe/Berlin" });

    await toggle.click();
    await expect(panel.getByLabel("From")).toHaveCount(0);
    expect(await saved()).toBeNull();
  });
});

test("Quiet hours start and end on time in a tab that stays open or slept", async ({ page }) => {
  await withApp(async (app) => {
    const { bob, password, say } = await setUp(app);
    await fakeNotifications(page);
    await page.clock.install();
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    // They start in five minutes and last an hour.
    const start = Math.ceil(Date.now() / 60_000) * 60_000 + 5 * 60_000;
    const time = (ms: number) => new Date(ms).toISOString().slice(11, 16);
    const quietHours = {
      start: time(start),
      end: time(start + 3_600_000),
      days: [0, 1, 2, 3, 4, 5, 6],
      timeZone: "UTC",
    };
    expect((await bob.put("/api/auth/me/quiet-hours", { json: quietHours })).status).toBe(200);
    await openSettings(page);
    await expect(page.getByTestId("quiet-hours-toggle")).toBeChecked();
    await page.keyboard.press("Escape");
    await say("before");
    await expect.poll(() => shown(page)).toEqual(["before"]);
    await expect(mark(page)).toHaveCount(0);

    await page.clock.runFor(start - Date.now() + 1_000);
    await expect(mark(page)).toHaveCount(1);
    await say("during");
    await expect(page).toHaveTitle(/^\(2\)/);
    expect(await shown(page)).toEqual(["before"]);

    // Asleep past the end.
    await page.clock.fastForward(61 * 60_000);
    await expect(mark(page)).toHaveCount(0);
    await say("after");
    await expect.poll(() => shown(page)).toEqual(["before", "after"]);
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("pausing and the settings fit, and the mark shows on the You tab", async ({ page }) => {
    await withApp(async (app) => {
      const { password } = await setUp(app);
      await signInThroughUi(page, app, EMAIL, password);
      await waitForRealtimeConnected(page);
      await (await openAccountMenu(page)).getByRole("menuitem", { name: "Pause notifications" }).tap();
      await shot(page, "phone-dialog");
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
      const tomorrow = pauseDialog(page).getByRole("button", { name: /^Until tomorrow at/ });
      expect((await tomorrow.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await tomorrow.tap();
      await expect(mark(page)).toHaveCount(1);
      await shot(page, "phone-home");
      const panel = await openSettings(page);
      await expect(panel.getByText(/Notifications are off until/)).toBeVisible();
      await panel.getByRole("checkbox", { name: /^Quiet hours/ }).tap();
      await expect(panel.getByLabel("From")).toBeVisible();
      const monday = panel.locator("label").filter({ has: page.getByLabel("Monday") });
      expect((await monday.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await shot(page, "phone-settings");
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
      await panel.getByRole("button", { name: "Turn on" }).tap();
      await expect(mark(page)).toHaveCount(0);
    });
  });
});
