import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  deleteMessage,
  editMessage,
  joinViaInvite,
  sendMessage,
  sendReply,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import type { AuthSessionResponse } from "../../src/shared/api";
import {
  horizontalOverflow,
  monitorPage,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

/** Set to a directory to keep pictures of each screen. */
const SHOTS = process.env.CONFAB_LATER_SHOTS;
async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS !== undefined) {
    await page.screenshot({ path: `${SHOTS}/${name}.png` });
  }
}

const EMAIL = "bob-later@example.test";

async function setUp(app: RunningApp) {
  const setup = await completeFirstRunSetup(app);
  const password = uniquePassword("bob-later");
  const joined = await joinViaInvite(app, setup.client, {
    email: EMAIL,
    handle: "bob",
    displayName: "Bob",
    password,
  });
  return {
    admin: setup.client,
    bob: joined.client,
    bobId: joined.response.json<AuthSessionResponse>().user.id,
    generalId: setup.response.json<AuthSessionResponse>().generalChannel.id,
    password,
  };
}

const row = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`).first();
const mark = (page: Page, id: string) => row(page, id).getByTestId("message-later-mark");
const entries = (page: Page) => page.getByTestId("later-item");
const laterLink = (page: Page) =>
  page.getByRole("complementary", { name: "Workspace sidebar" }).getByRole("link", { name: "Later", exact: true });

async function pick(page: Page, id: string, item: string): Promise<void> {
  await row(page, id).click({ button: "right" });
  await page.getByTestId("context-menu").getByRole("menuitem", { name: item }).click();
}
async function saveByApi(client: HttpClient, id: string): Promise<void> {
  expect((await client.put(`/api/later/${id}`, { json: {} })).status).toBe(200);
}

test("a Message and a Reply are saved, opened, done, and undone in every tab", async ({ page, context }) => {
  await withApp(async (app) => {
    const { admin, generalId, password } = await setUp(app);
    const { message: root } = await sendMessage(admin, generalId, { body: "Read the **plan**" });
    const { message: reply } = await sendReply(admin, generalId, root.id, { body: "And the budget" });
    const { message: last } = await sendMessage(admin, generalId, { body: "Book a room" });
    const problems = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);

    await laterLink(page).click();
    await expect(page).toHaveURL(/\/later$/);
    await expect(page.getByTestId("later-empty")).toContainText("Save for later");
    await shot(page, "empty");

    const other = await context.newPage();
    await other.goto(`${app.baseUrl}/`);
    await waitForRealtimeConnected(other);
    await pick(other, root.id, "Save for later");
    await expect(mark(other, root.id)).toBeVisible();
    await expect(other.getByTestId("later-notice")).toHaveText("Saved for later.");
    await row(other, root.id).getByTestId("thread-reply-count").click();
    const thread = other.getByTestId("thread-panel");
    const replyRow = thread.locator(`[data-message-id="${reply.id}"]`);
    const replyMark = replyRow.getByTestId("message-later-mark");
    await replyRow.click({ button: "right" });
    await other.getByRole("menuitem", { name: "Save for later" }).click();
    await pick(other, last.id, "Save for later");
    await shot(other, "marks");

    // The first tab shows them, newest entry first.
    await expect(entries(page)).toHaveCount(3);
    await expect(entries(page).nth(0)).toContainText("Book a room");
    await expect(entries(page).nth(1)).toContainText("And the budget");
    await expect(entries(page).nth(1)).toContainText("Replying in Thread");
    await expect(entries(page).nth(2)).toContainText("Read the plan");
    await shot(page, "list");

    // Done and Undo with the keyboard. The entry returns to its place, and the mark follows.
    const middle = entries(page).nth(1);
    await middle.getByRole("button", { name: /^Done/ }).press("Enter");
    const undo = page.getByRole("button", { name: "Undo" });
    await expect(undo).toBeFocused();
    await expect(entries(page)).toHaveCount(2);
    await expect(replyMark).toHaveCount(0);
    await shot(page, "undo");
    await undo.press("Enter");
    await expect(entries(page)).toHaveCount(3);
    await expect(entries(page).nth(1)).toContainText("And the budget");
    await expect(entries(page).nth(1)).toBeFocused();
    await expect(replyMark).toBeVisible();

    // The menu takes one off in the other tab.
    await pick(other, last.id, "Remove from Later");
    await expect(mark(other, last.id)).toHaveCount(0);
    await expect(entries(page)).toHaveCount(2);

    // Opens the Reply in its Thread, and the mark is there after a reload.
    await entries(page).nth(0).getByTestId("later-open").click();
    await expect(page.getByTestId("thread-panel")).toContainText("And the budget");
    await page.goto(`${app.baseUrl}/`);
    await expect(mark(page, root.id)).toBeVisible();
    expect(problems.externalRequests).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });
});

test("edits, deletions, and lost access show at once, and access brings an entry back", async ({ page }) => {
  await withApp(async (app) => {
    const { admin, bob, bobId, generalId, password } = await setUp(app);
    const secret = (await createChannel(admin, { visibility: "private" })).channel.id;
    const join = () => admin.post(`/api/channels/${secret}/members`, { json: { userId: bobId } });
    expect((await join()).status).toBe(200);
    const { message: kept } = await sendMessage(admin, generalId, { body: "Draft" });
    const { message: gone } = await sendMessage(admin, generalId, { body: "Oops" });
    const { message: hidden } = await sendMessage(admin, secret, { body: "Secret plan" });
    for (const { id } of [kept, gone, hidden]) {
      await saveByApi(bob, id);
    }
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    await laterLink(page).click();
    await expect(entries(page)).toHaveCount(3);

    await editMessage(admin, kept.id, { body: "Final" });
    await expect(entries(page).nth(2)).toContainText("Final");
    await deleteMessage(admin, gone.id);
    await expect(entries(page)).toHaveCount(2);
    expect((await admin.delete(`/api/channels/${secret}/members/${bobId}`)).status).toBe(200);
    await expect(entries(page)).toHaveCount(1);
    await expect(page.getByTestId("later-view")).not.toContainText("Secret plan");
    expect((await join()).status).toBe(200);
    await expect(entries(page).nth(0)).toContainText("Secret plan");
  });
});

test("older entries load on request, and a refused change says why", async ({ page }) => {
  await withApp(async (app) => {
    const { admin, bob, generalId, password } = await setUp(app);
    for (let index = 0; index < 55; index += 1) {
      await saveByApi(bob, (await sendMessage(admin, generalId, { body: `Item ${index}` })).message.id);
    }
    await signInThroughUi(page, app, EMAIL, password);
    await laterLink(page).click();
    await expect(entries(page)).toHaveCount(50);
    await page.getByRole("button", { name: "Load older entries" }).click();
    await expect(entries(page)).toHaveCount(55);
    await expect(entries(page).last()).toContainText("Item 0");

    await page.route("**/api/later/*", (route) => route.abort());
    await entries(page).first().getByRole("button", { name: /^Done/ }).click();
    await expect(page.getByTestId("later-notice")).toContainText("Could not reach the server");
    await expect(entries(page)).toHaveCount(55);
  });
});

test("the Later list works on a phone", async ({ browser }) => {
  await withApp(async (app) => {
    const { admin, generalId, password } = await setUp(app);
    const { message } = await sendMessage(admin, generalId, { body: `A long one ${"word ".repeat(80)}` });
    const context = await browser.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true });
    const page = await context.newPage();
    try {
      await signInThroughUi(page, app, EMAIL, password);
      await page.goto(`${app.baseUrl}/`);
      await row(page, message.id).getByTestId("message-more-button").tap();
      await page.getByRole("menuitem", { name: "Save for later" }).tap();
      await expect(mark(page, message.id)).toBeVisible();
      await page.getByTestId("phone-back").tap();
      await shot(page, "phone-home");
      await laterLink(page).tap();
      await expect(entries(page)).toHaveCount(1);
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      const done = entries(page).getByRole("button", { name: /^Done/ });
      expect((await done.boundingBox())!.height).toBeGreaterThanOrEqual(40);
      await shot(page, "phone-list");
      await done.tap();
      await page.getByRole("button", { name: "Undo" }).tap();
      await expect(entries(page)).toHaveCount(1);
    } finally {
      await context.close();
    }
  });
});
