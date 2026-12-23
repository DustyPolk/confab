import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  joinViaInvite,
  sendMessage,
  sendReply,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import type { AuthSessionResponse, LaterIdsResponse } from "../../src/shared/api";
import { horizontalOverflow, monitorPage, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/** Reminders in the app: setting one, what happens at that time, and a phone. */

const EMAIL = "bob-reminders@example.test";
const shotsDir = process.env.CONFAB_REMINDER_SHOTS;
const shot = async (page: Page, name: string): Promise<void> => {
  if (shotsDir !== undefined) {
    // Menus and dialogs fade in.
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${shotsDir}/${name}.png` });
  }
};

async function setUp(app: RunningApp) {
  const { client: admin, response } = await completeFirstRunSetup(app);
  const password = uniquePassword("bob-reminders");
  const { client: bob } = await joinViaInvite(app, admin, {
    email: EMAIL,
    handle: "bob-reminders",
    displayName: "Bob",
    password,
  });
  return { admin, bob, password, generalId: response.json<AuthSessionResponse>().generalChannel.id };
}
const row = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`).first();
const entries = (page: Page) => page.getByTestId("later-item");
const laterLink = (page: Page) => page.getByRole("link", { name: "Later", exact: true });
const badge = (page: Page) => page.getByTestId("later-due-badge");
const notice = (page: Page) => page.getByTestId("later-notice");
const remindersOf = async (client: HttpClient) =>
  (await client.get("/api/later/ids")).json<LaterIdsResponse>().reminders;
const remindSoon = async (client: HttpClient, id: string, ms = 1_500): Promise<void> => {
  const remindAt = new Date(Date.now() + ms).toISOString();
  expect((await client.put(`/api/later/${id}`, { json: { remindAt } })).status).toBe(200);
};

/** Records the desktop notifications of the page, with permission given. */
async function recordNotifications(page: Page): Promise<() => Promise<Array<{ title: string; tag: string }>>> {
  await page.addInitScript(() => {
    const shown: Array<{ title: string; tag: string }> = [];
    class FakeNotification extends EventTarget {
      static permission = "granted";
      static requestPermission = () => Promise.resolve("granted");
      onclick = null;
      constructor(title: string, options: { tag: string }) {
        super();
        shown.push({ title, tag: options.tag });
      }
      close(): void {}
    }
    Object.assign(window, { Notification: FakeNotification, shownNotifications: shown });
    localStorage.setItem(
      "confab:notification-settings",
      JSON.stringify({ desktopEnabled: true, soundEnabled: false }),
    );
  });
  return () =>
    page.evaluate(
      () => (window as unknown as { shownNotifications: Array<{ title: string; tag: string }> }).shownNotifications,
    );
}

test("a Reminder is set from the menu, changed on the list, and removed", async ({ page }) => {
  await withApp(async (app) => {
    const { admin, bob, generalId, password } = await setUp(app);
    const { message } = await sendMessage(admin, generalId, { body: "Send the report" });
    const problems = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);

    await row(page, message.id).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Remind me" }).click();
    await shot(page, "menu");
    await page.getByRole("menuitem", { name: /^Tomorrow at/ }).click();
    await expect(notice(page)).toContainText("Reminder set for");
    await expect(notice(page)).toContainText("only inside Confab");
    await expect(row(page, message.id).getByTestId("message-later-mark")).toContainText("9:00");
    const [set] = await remindersOf(bob);
    const local = await page.evaluate((at) => [new Date(at).getHours(), new Date(at).getMinutes()], set!.at);
    expect(local).toEqual([9, 0]);

    // On the list, with the keyboard, for a time of choice.
    await laterLink(page).click();
    await expect(page.getByTestId("later-reminder")).toContainText("9:00");
    const change = entries(page).getByRole("button", { name: /^Change the reminder/ });
    await change.press("Enter");
    await expect(page.getByRole("menuitem", { name: "In 1 hour" })).toBeFocused();
    await page.keyboard.press("c");
    await page.keyboard.press("Enter");
    const dialog = page.getByTestId("reminder-dialog");
    const field = dialog.getByLabel("Date and time");
    await expect(field).toBeFocused();
    await field.fill("2020-01-01T10:00");
    await field.press("Enter");
    await expect(dialog.getByRole("alert")).toHaveText("Choose a time in the future.");
    await shot(page, "dialog");
    const chosen = await page.evaluate(() => {
      const next = new Date();
      next.setDate(next.getDate() + 2);
      return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}T23:59`;
    });
    await field.fill(chosen);
    await dialog.getByRole("button", { name: "Set reminder" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("later-reminder")).toContainText("11:59");
    await expect(change).toBeFocused();

    await change.click();
    await page.getByRole("menuitem", { name: "Remove reminder" }).click();
    await expect(page.getByTestId("later-reminder")).toHaveCount(0);
    await expect(entries(page)).toHaveCount(1);
    expect(await remindersOf(bob)).toEqual([]);
    expect(problems.externalRequests).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });
});

test("a due Reminder alerts once, counts in the sidebar, and opens its Message", async ({ page }) => {
  await withApp(async (app) => {
    const { admin, bob, generalId, password } = await setUp(app);
    const { message: root } = await sendMessage(admin, generalId, { body: "Budget" });
    const { message: reply } = await sendReply(admin, generalId, root.id, { body: "Needs an answer" });
    const { message: other } = await sendMessage(admin, generalId, { body: "Not urgent" });
    const shown = await recordNotifications(page);
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    expect((await bob.put(`/api/later/${reply.id}`, { json: {} })).status).toBe(200);
    expect((await bob.put(`/api/later/${other.id}`, { json: {} })).status).toBe(200);
    await laterLink(page).click();
    await expect(entries(page).nth(0)).toContainText("Not urgent");
    await expect(badge(page)).toHaveCount(0);

    await remindSoon(bob, reply.id);
    await expect(badge(page)).toHaveText("1");
    await expect(entries(page).nth(0)).toContainText("Needs an answer");
    await expect(entries(page).nth(0).getByTestId("later-reminder")).toContainText("Due since");
    await expect(notice(page)).toContainText("Reminder: Reply in #general");
    await shot(page, "due");
    expect(await shown()).toEqual([
      { title: "Reminder: Reply in #general", tag: expect.stringContaining(`confab:reminder:${reply.id}:`) },
    ]);
    await notice(page).getByRole("link", { name: "Open" }).click();
    await expect(page.getByTestId("thread-panel")).toContainText("Needs an answer");
    await expect(notice(page)).toBeEmpty();

    // The count comes with the answer that opens Confab.
    await page.reload();
    await expect(badge(page)).toHaveText("1");
    await laterLink(page).click();

    // Done takes it off the count; Undo brings it back as due, without another alert.
    await entries(page).nth(0).getByRole("button", { name: /^Done/ }).click();
    await expect(badge(page)).toHaveCount(0);
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(badge(page)).toHaveText("1");
    expect(await shown()).toEqual([]);

    // A new time moves it down, and the keyboard keeps its place.
    const first = entries(page).nth(0).getByRole("button", { name: /^Change the reminder/ });
    await first.press("Enter");
    await page.keyboard.press("Enter");
    await expect(badge(page)).toHaveCount(0);
    await expect(entries(page).nth(0)).toContainText("Not urgent");
    expect(
      await page.evaluate(() => document.activeElement?.closest("[data-later-id]")?.getAttribute("data-later-id")),
    ).toBe(reply.id);
  });
});

test("Reminders work on a phone", async ({ browser }) => {
  await withApp(async (app) => {
    const { admin, bob, generalId, password } = await setUp(app);
    const { message } = await sendMessage(admin, generalId, { body: `Call back ${"soon ".repeat(60)}` });
    const context = await browser.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true });
    const page = await context.newPage();
    try {
      await signInThroughUi(page, app, EMAIL, password);
      await page.goto(`${app.baseUrl}/`);
      await row(page, message.id).getByTestId("message-more-button").tap();
      await page.getByRole("menuitem", { name: "Remind me" }).tap();
      await shot(page, "phone-menu");
      await page.getByRole("menuitem", { name: "Choose a date and time…" }).tap();
      await expect(page.getByTestId("reminder-dialog")).toBeVisible();
      await shot(page, "phone-dialog");
      await page.getByRole("button", { name: "Set reminder" }).tap();
      await expect(notice(page)).toContainText("Reminder set for");
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);

      await remindSoon(bob, message.id);
      await expect(notice(page)).toContainText("Reminder: #general");
      await shot(page, "phone-due");
      await page.getByTestId("phone-back").tap();
      await expect(badge(page)).toHaveText("1");
      await shot(page, "phone-home");
      await laterLink(page).tap();
      await expect(entries(page).getByTestId("later-reminder")).toContainText("Due since");
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      await shot(page, "phone-list");
    } finally {
      await context.close();
    }
  });
});
