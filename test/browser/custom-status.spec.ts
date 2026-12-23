import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  completeFirstRunSetup,
  joinViaInvite,
  sendDirectMessage,
  sendMessage,
  sendReply,
  uniquePassword,
  type RunningApp,
} from "../harness";
import type { AuthSessionResponse, Message } from "../../src/shared/api";
import {
  horizontalOverflow,
  monitorPage,
  openAccountMenu,
  openChannelMembers,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

/** Set to a directory to keep pictures of each screen. */
const SHOTS = process.env.CONFAB_STATUS_SHOTS;
async function shot(page: Page, name: string): Promise<void> {
  if (SHOTS !== undefined) {
    await page.screenshot({ path: `${SHOTS}/${name}.png`, animations: "disabled" });
  }
}

const EMAIL = "bob-status@example.test";
const PATH = "/api/auth/me/custom-status";
const mark = (page: Page | Locator) => page.getByTestId("custom-status-mark");
const dialog = (page: Page) => page.getByTestId("custom-status-dialog");

/** Bob, with a DM from Ada, and a Message and a Reply of hers in #general. */
async function setUp(app: RunningApp) {
  const setup = await completeFirstRunSetup(app, { handle: "ada", displayName: "Ada" });
  const { user: ada, generalChannel } = setup.response.json<AuthSessionResponse>();
  const password = uniquePassword("bob-status");
  const joined = await joinViaInvite(app, setup.client, {
    email: EMAIL,
    handle: "bob",
    displayName: "Bob",
    password,
  });
  const bob = joined.response.json<AuthSessionResponse>().user;
  const root = (await sendMessage(setup.client, generalChannel.id, { body: "Good morning" })).message.id;
  await sendReply(setup.client, generalChannel.id, root, { body: "And welcome" });
  const dm = await sendDirectMessage(setup.client, bob.id, { body: "Hi Bob" });
  const setStatus = async (json: object) =>
    expect((await setup.client.put(PATH, { json })).status).toBe(200);
  return { admin: setup.client, ada, bob, password, root, dmId: dm.message.conversationId, setStatus };
}

test("a Member sets, changes, and clears a Custom status", async ({ page, context }) => {
  await withApp(async (app) => {
    const { password } = await setUp(app);
    const problems = monitorPage(page, app, [401]);
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    const second = await context.newPage();
    await second.goto(`${app.baseUrl}/`);
    await waitForRealtimeConnected(second);

    await (await openAccountMenu(page)).getByRole("menuitem", { name: "Set a status" }).click();
    await expect(dialog(page)).toBeVisible();
    await dialog(page).getByRole("button", { name: "In a meeting" }).click();
    await expect(dialog(page).getByLabel("What are you up to?")).toHaveValue("In a meeting");
    await expect(dialog(page).getByLabel("Ends")).toHaveValue("1h");
    await shot(page, "dialog");
    await dialog(page).getByRole("button", { name: "Save status" }).click();
    await expect(dialog(page)).toHaveCount(0);
    for (const tab of [page, second]) {
      await expect(mark(tab)).toHaveAccessibleName(/^Custom status: In a meeting · until /);
    }

    // Changing it starts from what is set, and Escape in the picker leaves the dialog open.
    const menu = await openAccountMenu(page);
    await expect(menu.getByTestId("custom-status-text")).toHaveText("In a meeting");
    await shot(page, "account-menu");
    await menu.getByRole("menuitem", { name: "Change your status" }).click();
    await dialog(page).getByRole("button", { name: /^Emoji/ }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("reaction-picker")).toHaveCount(0);
    await dialog(page).getByRole("button", { name: /^Emoji/ }).click();
    await shot(page, "dialog-picker");
    await page.getByRole("button", { name: "Use 🚀" }).click();
    await dialog(page).getByLabel("What are you up to?").fill("x".repeat(81));
    await dialog(page).getByLabel("Ends").selectOption("custom");
    await dialog(page).getByLabel("End date and time").fill("2020-01-01T10:00");
    await page.keyboard.press("Enter");
    await expect(dialog(page).getByRole("alert")).toHaveText([
      "The text can be at most 80 characters.",
      "Choose a time in the future.",
    ]);
    await dialog(page).getByLabel("What are you up to?").fill("Launching");
    await dialog(page).getByLabel("Ends").selectOption("never");
    await dialog(page).getByLabel("What are you up to?").press("Enter");
    for (const tab of [page, second]) {
      await expect(mark(tab)).toHaveAccessibleName("Custom status: Launching");
      await expect(mark(tab)).toHaveText("🚀");
    }

    await (await openAccountMenu(page)).getByRole("menuitem", { name: "Clear your status" }).click();
    await expect(page.getByTestId("later-notice")).toHaveText("Status cleared.");
    for (const tab of [page, second]) {
      await expect(mark(tab)).toHaveCount(0);
    }
    expect(problems.externalRequests).toEqual([]);
    expect(problems.consoleErrors).toEqual([]);
  });
});

test("others see it beside the name, and its text where they look someone up", async ({ page }) => {
  await withApp(async (app) => {
    const { admin, ada, bob, password, root, dmId, setStatus } = await setUp(app);
    const cat = (await joinViaInvite(app, admin, { displayName: "Cat" })).response.json<AuthSessionResponse>();
    const group = await admin.post("/api/group-dms/messages", {
      json: { recipientUserIds: [bob.id, cat.user.id], body: "All of us", clientMessageId: "all-of-us" },
    });
    expect(group.status, group.bodyText).toBe(201);
    const groupId = group.json<{ message: Message }>().message.conversationId;
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    await expect(mark(page)).toHaveCount(0);

    const long = `Out until Thursday, ${"please ask someone else about the budget ".repeat(2)}`.slice(0, 80);
    await setStatus({ emoji: "🌴", text: long });
    const sidebarRow = page.locator(`li[data-conversation-id="${dmId}"]`);
    await expect(mark(sidebarRow)).toHaveAccessibleName(`Custom status: ${long.trim()}`);
    await expect(mark(sidebarRow)).toHaveAttribute("title", long.trim());
    await expect(mark(page.locator(`[data-message-id="${root}"]`).first())).toHaveText("🌴");
    // The green dot stays, and is heard as something else.
    await expect(sidebarRow.getByRole("link")).toHaveAccessibleName(/Ada.*Custom status: Out until/);
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
    await shot(page, "channel");

    const members = await openChannelMembers(page);
    await expect(members.getByTestId("custom-status-text")).toHaveText(long.trim());
    await shot(page, "members");

    await page.goto(`${app.baseUrl}/dm/${dmId}`);
    await expect(page.locator(".dm-header").getByTestId("custom-status-text")).toHaveText(long.trim());
    await shot(page, "dm");

    await page.goto(`${app.baseUrl}/dm/${groupId}`);
    await expect(page.locator(".dm-header").getByTestId("custom-status-mark")).toHaveCount(0);

    await page.goto(`${app.baseUrl}/channels/general?thread=${root}`);
    await expect(page.getByRole("region", { name: "Thread", exact: true }).getByTestId("custom-status-mark").first()).toBeVisible();

    // A change of name keeps it, and clearing takes it away everywhere at once.
    expect((await admin.patch("/api/auth/me", { json: { displayName: "Ada L" } })).status).toBe(200);
    await expect(sidebarRow).toContainText("Ada L");
    await expect(sidebarRow.getByTestId("custom-status-mark")).toHaveCount(1);
    expect((await admin.delete(PATH)).status).toBe(200);
    await expect(mark(page)).toHaveCount(0);
    expect(ada.id).not.toBe(bob.id);
  });
});

test("it goes by itself when it ends, also in a tab left open overnight", async ({ page }) => {
  await withApp(async (app) => {
    const { password, setStatus } = await setUp(app);
    await page.clock.install();
    const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
    await setStatus({ emoji: "🍽️", text: "At lunch", endsAt: inHours(1) });
    await signInThroughUi(page, app, EMAIL, password);
    await waitForRealtimeConnected(page);
    await expect(mark(page).first()).toHaveText("🍽️");
    await page.clock.fastForward(30 * 60_000);
    await expect(mark(page).first()).toHaveText("🍽️");
    await page.clock.fastForward(31 * 60_000);
    await expect(mark(page)).toHaveCount(0);

    await setStatus({ emoji: "🤒", text: "Out sick", endsAt: inHours(8) });
    await expect(mark(page).first()).toHaveText("🤒");
    await page.clock.fastForward(12 * 3_600_000);
    await expect(mark(page)).toHaveCount(0);
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the text can be read without pointing", async ({ page }) => {
    await withApp(async (app) => {
      const { password, dmId, setStatus } = await setUp(app);
      const text = "Working from the other office today, and slow to answer until about four";
      await setStatus({ emoji: "🎧", text });
      await signInThroughUi(page, app, EMAIL, password);
      await page.goto(`${app.baseUrl}/dm/${dmId}`);
      await expect(page.locator(".dm-header").getByTestId("custom-status-text")).toBeVisible();
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
      await shot(page, "phone-dm");
      await page.goto(`${app.baseUrl}/`);
      const menu = await openAccountMenu(page);
      await shot(page, "phone-menu");
      await menu.getByRole("menuitem", { name: "Set a status" }).click();
      await dialog(page).getByRole("button", { name: "Focusing" }).click();
      await shot(page, "phone-dialog");
      await dialog(page).getByRole("button", { name: /^Emoji/ }).click();
      await shot(page, "phone-picker");
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1);
    });
  });
});
