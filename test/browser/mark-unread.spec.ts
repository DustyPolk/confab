import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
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
const SHOTS = process.env.CONFAB_UNREAD_SHOTS;
async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS !== undefined) {
    await page.screenshot({ path: `${SHOTS}/${name}.png` });
  }
}

const EMAIL = "bob-unread@example.test";

/** Bob in #general and in another Channel, with three Messages of Ada's in #general. */
async function setUp(app: RunningApp) {
  const setup = await completeFirstRunSetup(app);
  const password = uniquePassword("bob-unread");
  const joined = await joinViaInvite(app, setup.client, {
    email: EMAIL,
    handle: "bob",
    displayName: "Bob",
    password,
  });
  const generalId = setup.response.json<AuthSessionResponse>().generalChannel.id;
  const other = (await createChannel(setup.client, { slug: "elsewhere", visibility: "public" })).channel.id;
  expect((await joined.client.post(`/api/channels/${other}/join`)).status).toBe(200);
  const ids: string[] = [];
  for (const body of ["Good morning", "@bob can you look at the budget?", "No hurry"]) {
    ids.push(await say(setup.client, generalId, body));
  }
  return { admin: setup.client, bob: joined.client, generalId, other, password, ids };
}

const say = async (client: HttpClient, conversationId: string, body: string) =>
  (await sendMessage(client, conversationId, { body })).message.id;
const row = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`).first();
const entry = (page: Page, conversationId: string) =>
  page.locator(`li[data-conversation-id="${conversationId}"]`);
const unread = (page: Page, conversationId: string) =>
  entry(page, conversationId).getByTestId("conversation-unread-badge");
const line = (page: Page) => page.getByTestId("new-messages-line");

async function markUnread(page: Page, id: string): Promise<void> {
  await row(page, id).click({ button: "right" });
  await page.getByTestId("context-menu").getByRole("menuitem", { name: "Mark unread" }).click();
}

/** The line is right above this Message. */
async function expectLineAbove(page: Page, id: string): Promise<void> {
  await expect(line(page)).toHaveCount(1);
  await expect(page.locator(`[data-testid="new-messages-line"] + [data-message-id="${id}"]`)).toHaveCount(1);
}

/** Longer than marking as read waits. */
const settle = (page: Page) => page.waitForTimeout(600);

test("a Message stays unread in every tab until the Member comes back to it", async ({ page, context }) => {
  await withApp(async (app) => {
    const { admin, generalId, other, password, ids } = await setUp(app);
    const problems = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    await expect(row(page, ids[2]!)).toBeVisible();
    await expect(unread(page, generalId)).toHaveCount(0);
    await expect(line(page)).toHaveCount(0);
    const second = await context.newPage();
    await second.goto(`${app.baseUrl}/`);
    await waitForRealtimeConnected(second);
    await expect(row(second, ids[2]!)).toBeVisible();

    await markUnread(page, ids[1]!);
    for (const tab of [page, second]) {
      await expect(unread(tab, generalId)).toHaveAttribute("data-unread-count", "2");
      await expect(entry(tab, generalId).getByTestId("conversation-mention-badge")).toHaveText("@ 1");
      await expectLineAbove(tab, ids[1]!);
    }
    await expect(page).toHaveTitle(/^\(\d+\)/);
    await shot(page, "marked");

    // Neither focus, nor a new Message, nor the other tab reads it.
    for (const tab of [page, second]) {
      await tab.evaluate(() => window.dispatchEvent(new Event("focus")));
    }
    await say(admin, generalId, "One more thing");
    await settle(page);
    for (const tab of [page, second]) {
      await expect(unread(tab, generalId)).toHaveAttribute("data-unread-count", "3");
      await expectLineAbove(tab, ids[1]!);
    }

    // The Mentions view agrees.
    await second.goto(`${app.baseUrl}/mentions`);
    await expect(second.getByTestId("mentions-nav-badge")).toBeVisible();

    // Coming back reads it, and the line shows where to start.
    await entry(page, other).getByRole("link").click();
    await expect(page).toHaveURL(/elsewhere/);
    await settle(page);
    await expect(unread(page, generalId)).toHaveAttribute("data-unread-count", "3");
    await entry(page, generalId).getByRole("link").click();
    await expectLineAbove(page, ids[1]!);
    await expect(unread(page, generalId)).toHaveCount(0);
    await expect(unread(second, generalId)).toHaveCount(0);
    await expect(second.getByTestId("mentions-nav-badge")).toHaveCount(0);
    await expectLineAbove(page, ids[1]!);
    await entry(page, other).getByRole("link").click();
    await entry(page, generalId).getByRole("link").click();
    await expect(row(page, ids[1]!)).toBeVisible();
    await expect(line(page)).toHaveCount(0);

    // So does choosing the Conversation that is open already.
    await markUnread(page, ids[2]!);
    await expect(unread(page, generalId)).toHaveAttribute("data-unread-count", "2");
    await entry(page, generalId).getByRole("link").click();
    await expect(unread(page, generalId)).toHaveCount(0);
    expect(problems.externalRequests).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });
});

test("sending something reads it, and a refusal puts everything back and says why", async ({ page }) => {
  await withApp(async (app) => {
    const { bob, generalId, password, ids } = await setUp(app);
    const mine = await say(bob, generalId, "Mine");
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);

    // One's own Messages are never unread.
    await row(page, mine).click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Copy text" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Mark unread" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await markUnread(page, ids[0]!);
    await expect(unread(page, generalId)).toHaveAttribute("data-unread-count", "3");
    const composer = page.getByLabel("Message text");
    await composer.fill("On it");
    await composer.press("Enter");
    await expect(unread(page, generalId)).toHaveCount(0);
    await expect(line(page)).toHaveCount(0);

    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/unread", async (route) => {
      await held;
      await route.abort();
    });
    await markUnread(page, ids[0]!);
    await expect(unread(page, generalId)).toHaveAttribute("data-unread-count", "3");
    await expectLineAbove(page, ids[0]!);
    release();
    await expect(page.getByTestId("later-notice")).toContainText("Could not reach the server");
    await expect(unread(page, generalId)).toHaveCount(0);
    await expect(line(page)).toHaveCount(0);
    await shot(page, "refused");
  });
});

test("a Reply is unread in its Thread until the Thread is opened again", async ({ page }) => {
  await withApp(async (app) => {
    const { admin, bob, generalId, password, ids } = await setUp(app);
    const root = await say(bob, generalId, "Lunch?");
    const replies: string[] = [];
    for (const body of ["Yes", "At noon"]) {
      replies.push((await sendReply(admin, generalId, root, { body })).message.id);
    }
    const alone = (await sendReply(admin, generalId, ids[0]!, { body: "To myself" })).message.id;
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    const badge = page.getByTestId("threads-nav-badge");
    const panel = page.getByTestId("thread-panel");
    const openThread = async (id: string) => {
      await row(page, id).getByTestId("thread-reply-count").click();
      await expect(panel).toBeVisible();
    };
    await expect(badge).toHaveText("1");
    await openThread(root);
    await expect(badge).toHaveCount(0);

    await markUnread(page, replies[1]!);
    await expect(badge).toHaveText("1");
    await expect(row(page, root).getByTestId("thread-unread-indicator")).toBeVisible();
    await expectLineAbove(page, replies[1]!);
    await shot(page, "thread");
    await sendReply(admin, generalId, root, { body: "Or one" });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await settle(page);
    await expect(badge).toHaveText("1");
    await expect(unread(page, generalId)).toHaveCount(0);

    await panel.getByRole("button", { name: /close/i }).click();
    await openThread(root);
    await expectLineAbove(page, replies[1]!);
    await expect(badge).toHaveCount(0);

    // So does choosing the Thread that is open already.
    await markUnread(page, replies[0]!);
    await expect(badge).toHaveText("1");
    await openThread(root);
    await expect(badge).toHaveCount(0);

    // Nothing is unread in a Thread that Bob takes no part in.
    await openThread(ids[0]!);
    await row(page, alone).click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Copy text" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Mark unread" })).toHaveCount(0);
  });
});

test("it is still unread when Confab opens from the Device copy", async ({ page }) => {
  await withApp(async (app) => {
    const { generalId, other, password, ids } = await setUp(app);
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    await markUnread(page, ids[1]!);
    await expect(unread(page, generalId)).toHaveAttribute("data-unread-count", "2");
    await entry(page, other).getByRole("link").click();
    await expect(page).toHaveURL(/elsewhere/);
    await settle(page);
    await page.route("**/api/**", (route) => route.abort());
    await expect(async () => {
      await page.reload();
      await expect(unread(page, generalId)).toHaveAttribute("data-unread-count", "2", { timeout: 2_000 });
    }).toPass({ timeout: 15_000 });
  });
});

test("marking unread works on a phone", async ({ browser }) => {
  await withApp(async (app) => {
    const { generalId, password, ids } = await setUp(app);
    const context = await browser.newContext({
      viewport: { width: 360, height: 740 },
      hasTouch: true,
      colorScheme: "dark",
    });
    const page = await context.newPage();
    try {
      await signInThroughUi(page, app, EMAIL, password);
      await page.goto(`${app.baseUrl}/`);
      await waitForRealtimeConnected(page);
      await row(page, ids[1]!).getByTestId("message-more-button").tap();
      const item = page.getByRole("menuitem", { name: "Mark unread" });
      expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(40);
      await shot(page, "phone-menu");
      await item.tap();
      await expectLineAbove(page, ids[1]!);
      await shot(page, "phone-marked");
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      await page.getByTestId("phone-back").tap();
      await expect(unread(page, generalId)).toHaveAttribute("data-unread-count", "2");
      await shot(page, "phone-home");
      await entry(page, generalId).getByRole("link").tap();
      await expectLineAbove(page, ids[1]!);
      await settle(page);
      await page.getByTestId("phone-back").tap();
      await expect(unread(page, generalId)).toHaveCount(0);
    } finally {
      await context.close();
    }
  });
});
