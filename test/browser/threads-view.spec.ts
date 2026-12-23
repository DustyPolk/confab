import { expect, test, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  createChannel,
  deleteMessage,
  editMessage,
  joinViaInvite,
  markThreadRead,
  sendMessage,
  sendReply,
  uniquePassword,
  type HttpClient,
  type RunningApp,
} from "../harness";
import type { AuthSessionResponse } from "../../src/shared/api";
import {
  controlRealtime,
  horizontalOverflow,
  monitorPage,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

/** Set to a directory to keep pictures of each screen. */
const SHOTS = process.env.CONFAB_THREADS_SHOTS;
async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS !== undefined) {
    await page.screenshot({ path: `${SHOTS}/${name}.png` });
  }
}

const EMAIL = "bob-threads@example.test";

async function setUp(app: RunningApp) {
  const setup = await completeFirstRunSetup(app);
  const password = uniquePassword("bob-threads");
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

const items = (page: Page) => page.getByTestId("thread-list-item");
const badge = (page: Page) => page.getByTestId("threads-nav-badge");
const threadsLink = (page: Page) =>
  page.getByRole("complementary", { name: "Workspace sidebar" }).getByRole("link", { name: "Threads", exact: true });
const filter = (page: Page, name: "All" | "Unread") =>
  page.getByRole("group", { name: "Show" }).getByRole("button", { name });
const say = async (client: HttpClient, conversationId: string, body: string) =>
  (await sendMessage(client, conversationId, { body })).message;
const answer = async (client: HttpClient, conversationId: string, rootId: string, body: string) =>
  (await sendReply(client, conversationId, rootId, { body })).message;

test("Threads arrive, change, and are read without a reload, and open at the first unread Reply", async ({ page }) => {
  await withApp(async (app) => {
    const { admin, bob, generalId, password } = await setUp(app);
    const plan = await say(bob, generalId, "Shall we **ship** on Friday?");
    const lunch = await say(bob, generalId, "Lunch?");
    const problems = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    await expect(badge(page)).toHaveCount(0);

    // With the keyboard, to an empty list that says what will be here.
    await threadsLink(page).press("Enter");
    await expect(page).toHaveURL(/\/threads$/);
    await expect(page.getByTestId("threads-empty")).toContainText("When someone replies to your Message");
    await shot(page, "empty");

    const first = await answer(admin, generalId, plan.id, "Friday works");
    await expect(items(page)).toHaveCount(1);
    await expect(badge(page)).toHaveText("1");
    await expect(badge(page)).toHaveAccessibleName("1 thread with unread replies");
    await answer(admin, generalId, lunch.id, "Yes!");
    const last = await answer(admin, generalId, plan.id, "Or Monday");
    await expect(badge(page)).toHaveText("2");
    await expect(items(page).nth(0)).toContainText("Shall we ship on Friday?");
    await expect(items(page).nth(0)).toContainText("Or Monday");
    await expect(items(page).nth(0)).toContainText("2 replies");
    await expect(items(page).nth(0).getByTestId("thread-list-unread")).toHaveText("2 unread replies");
    await expect(items(page).nth(1)).toContainText("Yes!");
    await shot(page, "list");

    // An edit, and a deletion that brings the Reply before it back.
    await editMessage(admin, last.id, { body: "Or Tuesday" });
    await expect(items(page).nth(0)).toContainText("Or Tuesday");
    await deleteMessage(admin, last.id);
    await expect(items(page).nth(0)).toContainText("Yes!");
    await expect(items(page).nth(1)).toContainText("Friday works");
    await expect(items(page).nth(1).getByTestId("thread-list-unread")).toHaveText("1 unread reply");

    // Read on another device: gone from the unread ones, and still in the list.
    await filter(page, "Unread").click();
    await expect(filter(page, "Unread")).toHaveAttribute("aria-pressed", "true");
    await expect(items(page)).toHaveCount(2);
    await markThreadRead(bob, generalId, lunch.id);
    await expect(items(page)).toHaveCount(1);
    await expect(badge(page)).toHaveText("1");
    await shot(page, "unread");

    // Opens in its Conversation, at the first unread Reply, and that reads it.
    await answer(admin, generalId, plan.id, "Deal");
    await expect(items(page)).toContainText("Deal");
    const open = items(page).getByTestId("thread-list-open");
    await expect(open).toHaveAttribute("href", new RegExp(`reply=${first.id}`));
    await open.press("Enter");
    const panel = page.getByTestId("thread-panel");
    await expect(panel.locator(`[data-message-id="${first.id}"]`)).toBeInViewport();
    await expect(panel).toContainText("Deal");
    await expect(badge(page)).toHaveCount(0);

    await threadsLink(page).click();
    await expect(items(page)).toHaveCount(2);
    await expect(page.getByTestId("thread-list-unread")).toHaveCount(0);
    await filter(page, "Unread").click();
    await expect(page.getByTestId("threads-empty")).toContainText("No unread threads");
    expect(problems.externalRequests).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });
});

test("lost access, muting, and a lost connection show at once", async ({ page }) => {
  await withApp(async (app) => {
    const realtime = await controlRealtime(page);
    const { admin, bob, bobId, generalId, password } = await setUp(app);
    const secret = (await createChannel(admin, { visibility: "private" })).channel.id;
    const join = () => admin.post(`/api/channels/${secret}/members`, { json: { userId: bobId } });
    expect((await join()).status).toBe(200);
    const hidden = await say(bob, secret, "Secret plan");
    const open = await say(bob, generalId, "Open plan");
    await answer(admin, secret, hidden.id, "Quiet, please");
    await answer(admin, generalId, open.id, "Sure");
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    await expect(badge(page)).toHaveText("2");
    await threadsLink(page).click();
    await expect(items(page)).toHaveCount(2);

    const mute = (level: string) =>
      bob.put(`/api/conversations/${secret}/notifications`, { json: { level } });
    expect((await mute("muted")).status).toBe(200);
    await expect(badge(page)).toHaveText("1");
    await expect(items(page)).toHaveCount(2);
    expect((await mute("all")).status).toBe(200);
    await expect(badge(page)).toHaveText("2");

    expect((await admin.delete(`/api/channels/${secret}/members/${bobId}`)).status).toBe(200);
    await expect(items(page)).toHaveCount(1);
    await expect(badge(page)).toHaveText("1");
    await expect(page.getByTestId("threads-view")).not.toContainText("Secret plan");
    expect((await join()).status).toBe(200);
    await expect(page.getByTestId("threads-view")).toContainText("Secret plan");

    // What a load brings that no event did: the list is asked for again after a reconnect.
    const again = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/threads");
    await realtime.reconnect();
    expect((await again).status()).toBe(200);
    await answer(admin, generalId, open.id, "While you were away");
    await expect(items(page).nth(0)).toContainText("While you were away");
  });
});

test("older Threads load on request", async ({ page }) => {
  await withApp(async (app) => {
    const { admin, bob, generalId, password } = await setUp(app);
    for (let index = 0; index < 53; index += 1) {
      const root = await say(bob, generalId, `Question ${index}.`);
      await answer(admin, generalId, root.id, "Answer");
    }
    await signInThroughUi(page, app, EMAIL, password);
    await threadsLink(page).click();
    await expect(items(page)).toHaveCount(50);
    await expect(badge(page)).toHaveText("53");
    await page.getByRole("button", { name: "Load older threads" }).click();
    await expect(items(page)).toHaveCount(53);
    await expect(items(page).last()).toContainText("Question 0.");
  });
});

test("the Threads view works on a phone", async ({ browser }) => {
  await withApp(async (app) => {
    const { admin, bob, generalId, password } = await setUp(app);
    const root = await say(bob, generalId, `A long one ${"word ".repeat(60)}`);
    await answer(admin, generalId, root.id, `An answer https://example.test/${"a".repeat(120)}`);
    const context = await browser.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true });
    const page = await context.newPage();
    try {
      await signInThroughUi(page, app, EMAIL, password);
      await page.goto(`${app.baseUrl}/home`);
      await expect(badge(page)).toHaveText("1");
      await shot(page, "phone-home");
      await threadsLink(page).tap();
      await expect(items(page)).toHaveCount(1);
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
      for (const target of [filter(page, "Unread"), items(page).getByTestId("thread-list-open")]) {
        expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(40);
      }
      await shot(page, "phone-list");
      await items(page).getByTestId("thread-list-open").tap();
      await expect(page.getByTestId("thread-panel")).toContainText("An answer");
    } finally {
      await context.close();
    }
  });
});
