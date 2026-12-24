import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  sendMessage,
  uniqueClientMessageId,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import type { AuthSessionResponse, ScheduledMessageListResponse } from "../../src/shared/api";
import { monitorPage, signInThroughUi, waitForRealtimeConnected, withApp } from "./support";

/** Scheduled messages in the app: from the composer to the list, and what the list can do. */

const EMAIL = "bob-schedules@example.test";
const shotsDir = process.env.CONFAB_SCHEDULE_SHOTS;
const shot = async (page: Page, name: string): Promise<void> => {
  if (shotsDir !== undefined) {
    // Menus and dialogs fade in.
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${shotsDir}/${name}.png` });
  }
};

async function setUp(app: RunningApp) {
  const { client: admin, response } = await completeFirstRunSetup(app);
  const password = uniquePassword("bob-schedules");
  const joined = await joinViaInvite(app, admin, {
    email: EMAIL,
    handle: "bob-schedules",
    displayName: "Bob",
    password,
  });
  return {
    admin,
    bob: joined.client,
    bobId: joined.response.json<AuthSessionResponse>().user.id,
    password,
    generalId: response.json<AuthSessionResponse>().generalChannel.id,
  };
}

const composer = (page: Page) => page.locator("#message-composer-input");
const clock = (page: Page) => page.getByRole("button", { name: "Schedule message" });
const notice = (page: Page) => page.getByTestId("later-notice");
const items = (page: Page) => page.getByTestId("scheduled-item");
const navLink = (page: Page) => page.getByRole("link", { name: "Scheduled", exact: true });
const listOf = async (client: HttpClient) =>
  (await client.get("/api/scheduled-messages")).json<ScheduledMessageListResponse>().scheduledMessages;
async function schedule(client: HttpClient, conversationId: string, body: string, ms: number): Promise<void> {
  const response = await client.post("/api/scheduled-messages", {
    json: {
      conversationId,
      body,
      sendAt: new Date(Date.now() + ms).toISOString(),
      clientMessageId: uniqueClientMessageId(),
    },
  });
  expect(response.status, response.bodyText).toBe(201);
}

test("a Message is scheduled from the composer, changed on the list, sent early, and deleted", async ({ page }) => {
  await withApp(async (app) => {
    const { bob, password } = await setUp(app);
    const problems = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    await expect(navLink(page)).toHaveCount(0);
    await expect(clock(page)).toBeDisabled();

    await composer(page).fill("**Good morning** team");
    await clock(page).click();
    await shot(page, "menu");
    await page.getByRole("menuitem", { name: /^Tomorrow at/ }).click();
    await expect(notice(page)).toContainText("Scheduled for");
    await expect(composer(page)).toHaveValue("");
    await expect(composer(page)).toBeFocused();
    expect(await listOf(bob)).toMatchObject([{ body: "**Good morning** team", failure: null }]);
    await expect(page.getByText("Good morning")).toHaveCount(0);

    // A second one with the keyboard, for a time of choice.
    await composer(page).fill("Second");
    await clock(page).press("Enter");
    await expect(page.getByRole("menuitem", { name: "In 1 hour" })).toBeFocused();
    await page.keyboard.press("c");
    await page.keyboard.press("Enter");
    const picker = page.getByRole("dialog", { name: "Schedule message" });
    await picker.getByLabel("Date and time").fill("2020-01-01T10:00");
    await picker.getByRole("button", { name: "Schedule" }).click();
    await expect(picker.getByRole("alert")).toHaveText("Choose a time in the future.");
    // The dialog's submit must not reach the composer, which would send the Message now.
    await expect(composer(page)).toHaveValue("Second");
    await expect(page.locator("[data-message-id]")).toHaveCount(0);
    const inTwoDays = await page.evaluate(() => {
      const at = new Date(Date.now() + 2 * 86_400_000);
      return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}T10:00`;
    });
    await picker.getByLabel("Date and time").fill(inTwoDays);
    await picker.getByRole("button", { name: "Schedule" }).click();
    await expect(picker).toHaveCount(0);
    await expect.poll(async () => (await listOf(bob)).length).toBe(2);

    await navLink(page).click();
    await expect(page).toHaveTitle(/^Scheduled · /);
    await expect(items(page)).toHaveCount(2);
    await expect(items(page).first().locator("strong")).toHaveText("Good morning");
    await expect(items(page).nth(1)).toContainText("10:00");
    await shot(page, "list");

    await items(page).nth(1).getByRole("button", { name: "Edit the message to #general" }).click();
    const edit = page.getByTestId("scheduled-edit-dialog");
    await expect(edit.getByLabel("Message")).toBeFocused();
    await expect(edit.getByLabel("Date and time")).toHaveValue(inTwoDays);
    await edit.getByLabel("Message").fill("");
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(edit.getByRole("alert")).toHaveText("Enter a message.");
    // As the composer does, though it asks in a Channel of any size.
    await edit.getByLabel("Message").fill("Second, @channel");
    await edit.getByRole("button", { name: "Save" }).click();
    await page.getByTestId("channel-mention-dialog").getByRole("button", { name: "Cancel" }).click();
    await expect(edit.getByLabel("Message")).toHaveValue("Second, @channel");
    await edit.getByLabel("Message").fill("Second, changed");
    await shot(page, "edit");
    await edit.getByRole("button", { name: "Save" }).click();
    await expect(edit).toHaveCount(0);
    await expect(items(page).nth(1)).toContainText("Second, changed");

    await items(page).nth(1).getByRole("button", { name: "Delete the message to #general" }).click();
    await page.getByTestId("scheduled-delete-dialog").getByRole("button", { name: "Delete" }).click();
    await expect(items(page)).toHaveCount(1);
    await items(page).getByRole("button", { name: "Send the message to #general now" }).click();
    await expect(page.getByTestId("scheduled-empty")).toBeVisible();
    await page.goto(app.url("/"));
    await expect(page.locator("[data-message-id]").getByText("Good morning")).toBeVisible();
    await expect(navLink(page)).toHaveCount(0);
    expect(problems.externalRequests).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });
});

test("one that comes due shows in the Channel, and one that can't be sent says why", async ({ page }) => {
  await withApp(async (app) => {
    const { admin, bob, bobId, password, generalId } = await setUp(app);
    const secret = (await createChannel(admin, { slug: "secret-plans", visibility: "private" })).channel.id;
    expect((await admin.post(`/api/channels/${secret}/members`, { json: { userId: bobId } })).ok).toBe(true);
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    await schedule(bob, generalId, "Right on time", 2_000);
    await schedule(bob, secret, "Too late", 2_500);
    await expect(navLink(page)).toBeVisible();
    expect((await admin.delete(`/api/channels/${secret}/members/${bobId}`)).status).toBe(200);

    await expect(page.locator("[data-message-id]").getByText("Right on time")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("scheduled-failed-badge")).toHaveText("1", { timeout: 10_000 });
    await expect(notice(page)).toContainText("could not be sent");
    await notice(page).getByRole("link", { name: "Open" }).click();
    await expect(items(page)).toHaveCount(1);
    await expect(items(page)).toContainText("Not sent");
    await expect(items(page)).toContainText("you can’t open this conversation any more");
    await expect(page.locator("body")).not.toContainText("secret-plans");
    await expect(items(page).getByRole("button", { name: /^Send/ })).toBeDisabled();
    await shot(page, "failed");
  });
});

test("what can't be scheduled stays in the composer", async ({ page }) => {
  await withApp(async (app) => {
    const { admin, bob, bobId, password } = await setUp(app);
    const { channel } = await createChannel(admin, { slug: "closing", visibility: "public" });
    expect((await admin.post(`/api/channels/${channel.id}/members`, { json: { userId: bobId } })).ok).toBe(true);
    const { message: root } = await sendMessage(admin, channel.id, { body: "Any questions?" });
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    await page.goto(app.url("/channels/closing"));
    await waitForRealtimeConnected(page);

    // In a Thread.
    await page.locator(`[data-message-id="${root.id}"]`).hover();
    await page.locator(`[data-message-id="${root.id}"]`).getByRole("button", { name: /reply/i }).first().click();
    const thread = page.locator(".thread-panel");
    await thread.locator("textarea").fill("Yes, one");
    await clock(page).last().click();
    await page.getByRole("menuitem", { name: "In 1 hour" }).click();
    await expect(notice(page)).toContainText("Scheduled for");
    expect(await listOf(bob)).toMatchObject([{ body: "Yes, one", thread: { rootMessageId: root.id } }]);

    // The server refuses.
    await composer(page).fill("Do not lose me");
    await page.route("**/api/scheduled-messages", (route) =>
      route.request().method() === "POST" ? route.abort() : route.continue(),
    );
    await clock(page).first().click();
    await page.getByRole("menuitem", { name: "In 1 hour" }).click();
    await expect(page.getByText("Could not reach the server")).toBeVisible();
    await expect(composer(page)).toHaveValue("Do not lose me");

    // It fails after they went elsewhere, and works on the way back.
    await page.unroute("**/api/scheduled-messages");
    let answer = (): void => undefined;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/api/scheduled-messages", async (route) => {
      await held;
      await route.abort();
    });
    await clock(page).first().click();
    await page.getByRole("menuitem", { name: "In 1 hour" }).click();
    await page.getByRole("link", { name: "#general" }).click();
    await expect(page.getByRole("heading", { name: "#general" })).toBeVisible();
    answer();
    await expect(notice(page)).toContainText("Your message was not scheduled.");
    await page.unroute("**/api/scheduled-messages");
    await page.getByRole("link", { name: "#closing" }).click();
    await expect(composer(page)).toHaveValue("Do not lose me");

    // The answer gets lost, and the Message is sent before they try again.
    await composer(page).fill("Only once");
    await page.route("**/api/scheduled-messages", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await route.fetch();
      await route.abort();
    });
    const inAnHour = async () => {
      await clock(page).first().click();
      await page.getByRole("menuitem", { name: "In 1 hour" }).click();
    };
    const lostAnswer = page.waitForEvent("requestfailed");
    await inAnHour();
    await lostAnswer;
    await expect(composer(page)).toBeEnabled();
    await page.unroute("**/api/scheduled-messages");
    const lost = (await listOf(bob)).find(({ body }) => body === "Only once")!;
    expect((await bob.post(`/api/scheduled-messages/${lost.id}/send`)).ok).toBe(true);
    await inAnHour();
    await expect(page.getByText("has been sent or changed since")).toBeVisible();
    await expect(composer(page)).toHaveValue("Only once");
    await inAnHour();
    await expect(composer(page)).toHaveValue("");
    expect((await listOf(bob)).filter(({ body }) => body === "Only once")).toHaveLength(1);

    // Scheduling in another Conversation between the two tries doesn't make a second one.
    await composer(page).fill("Still one");
    await page.route("**/api/scheduled-messages", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await route.fetch();
      await route.abort();
    });
    const lostAgain = page.waitForEvent("requestfailed");
    await inAnHour();
    await lostAgain;
    await expect(composer(page)).toBeEnabled();
    await page.unroute("**/api/scheduled-messages");
    await page.getByRole("link", { name: "#general" }).click();
    await composer(page).fill("Elsewhere");
    await inAnHour();
    await expect(composer(page)).toHaveValue("");
    await page.getByRole("link", { name: "#closing" }).click();
    await expect(composer(page)).toHaveValue("Still one");
    await inAnHour();
    await expect(composer(page)).toHaveValue("");
    expect((await listOf(bob)).filter(({ body }) => body === "Still one")).toHaveLength(1);

    // Written again after the composer was emptied, the same text is another Message.
    await composer(page).fill("Every week");
    await page.route("**/api/scheduled-messages", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await route.fetch();
      await route.abort();
    });
    const lostOnceMore = page.waitForEvent("requestfailed");
    await inAnHour();
    await lostOnceMore;
    await expect(composer(page)).toBeEnabled();
    await page.unroute("**/api/scheduled-messages");
    await composer(page).fill("");
    await composer(page).fill("Every week");
    await inAnHour();
    await expect(composer(page)).toHaveValue("");
    expect((await listOf(bob)).filter(({ body }) => body === "Every week")).toHaveLength(2);

    // Files can't wait.
    await page.locator("#message-composer-attachments").setInputFiles({
      name: "a.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("a"),
    });
    await expect(clock(page).first()).toHaveAttribute("title", "Files can’t be scheduled");
    await expect(clock(page).first()).toBeDisabled();
  });
});
