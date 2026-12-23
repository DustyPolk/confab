import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import type { AuthSessionResponse } from "../../src/shared/api";
import type { BotKeyResponse, BotMessageResponse } from "../../src/shared/bots";
import {
  completeFirstRunSetup,
  createChannel,
  joinViaInvite,
  uniquePassword,
  type RunningApp,
} from "../harness";
import {
  openChannelMembers,
  openProfileDialog,
  signInThroughUi,
  waitForRealtimeConnected,
  withApp,
} from "./support";

const DANA = { email: "bots-dana@example.test", password: uniquePassword("bots-dana") };
const ALICE = { email: "bots-alice@example.test", password: uniquePassword("bots-alice") };

/** Dana, signed in on `page` and looking at #plans, where Alice is too. */
async function openPlans(page: Page, app: RunningApp) {
  const setup = await completeFirstRunSetup(app, {
    ...DANA,
    workspaceName: "Bots",
    handle: "dana",
    displayName: "Dana Admin",
  });
  const dana = setup.client;
  const general = setup.response.json<AuthSessionResponse>().generalChannel;
  const alice = (
    await joinViaInvite(app, dana, { ...ALICE, handle: "alice", displayName: "Alice Member" })
  ).client;
  const { channel } = await createChannel(dana, { slug: "plans" });
  await alice.post(`/api/channels/${channel.id}/join`);
  await signInThroughUi(page, app, DANA.email, DANA.password);
  await page.goto(`${app.baseUrl}/channels/plans`);
  await waitForRealtimeConnected(page);
  return { dana, alice, channel, general };
}

async function openBots(page: Page) {
  const dialog = await openProfileDialog(page);
  await dialog.getByRole("tab", { name: "Bots" }).click();
  return dialog;
}

/** Calls the API as the bot's script would: with the key and no cookie. */
function asBot(request: APIRequestContext, app: RunningApp, key: string) {
  return (path: string, data: object) =>
    request.post(app.baseUrl + path, { headers: { authorization: `Bearer ${key}` }, data });
}

/** Adds a bot through the open Channel's member list. */
async function addBot(page: Page, name: string, label: "Add a Member" | "Add a bot") {
  const panel = await openChannelMembers(page);
  await panel.getByRole("combobox", { name: label }).fill(name);
  await panel.getByRole("option", { name: new RegExp(name) }).click();
  await panel.getByRole("button", { name: "Add to Channel" }).click();
  await expect(panel.getByRole("listitem").filter({ hasText: name })).toContainText("Bot");
  return panel;
}

test("a Member makes a bot, adds it to Channels, its script posts, and the Member stops it", async ({
  page,
  request,
}) => {
  await withApp(async (app) => {
    const { channel, general } = await openPlans(page, app);
    let dialog = await openBots(page);
    await expect(dialog).toContainText("You have no bots.");
    await expect(dialog.getByLabel(/Code from the app/)).toHaveCount(0);

    await dialog.getByLabel("Name", { exact: true }).fill("Deploys");
    await dialog.getByLabel("Handle").fill("deploys");
    await dialog.getByLabel("Your password").fill("not my password at all");
    await dialog.getByRole("button", { name: "Make bot" }).click();
    await expect(dialog.getByLabel("Your password")).toHaveAttribute("aria-invalid", "true");
    await expect(dialog.getByRole("alert")).toBeVisible();

    await dialog.getByLabel("Your password").fill(DANA.password);
    await page.keyboard.press("Enter");
    const field = dialog.getByRole("textbox", { name: "Key of Deploys" });
    await expect(field).toBeFocused();
    const key = await field.inputValue();
    expect(key).toMatch(/^bot_/);
    await expect(dialog).toContainText("Authorization: Bearer <key>");
    // Neither another tab, a stray click, nor Escape loses the key.
    await expect(dialog.getByRole("tab", { name: "Devices" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await page.mouse.click(5, 5);
    await expect(field).toBeVisible();
    await dialog.getByRole("button", { name: "Copy key" }).click();
    await expect(dialog.getByText("Copied to clipboard.")).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).click();

    // The key is gone for good once the dialog closes.
    dialog = await openBots(page);
    await expect(dialog.getByRole("list", { name: "Your bots" })).toContainText("@deploys");
    await expect(dialog.getByRole("textbox", { name: "Key of Deploys" })).toHaveCount(0);
    expect(await dialog.innerHTML()).not.toContain(key);
    await dialog.getByRole("button", { name: "Close" }).click();

    await addBot(page, "Deploys", "Add a Member");
    await page.goto(app.baseUrl);
    await waitForRealtimeConnected(page);
    const inGeneral = await addBot(page, "Deploys", "Add a bot");
    // Only bots come and go in #general, and nothing offers a DM with one.
    await expect(inGeneral.getByRole("button", { name: /^Remove / })).toHaveCount(1);
    await inGeneral.getByText("@deploys").click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Copy handle" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Message" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    const send = asBot(request, app, key);
    const posted = await send(`/api/bot/channels/${channel.id}/messages`, { text: "Deploy done" });
    expect(posted.status()).toBe(201);
    const { message } = (await posted.json()) as BotMessageResponse;
    expect(
      (await send(`/api/bot/messages/${message.id}/replies`, { text: "All green" })).status(),
    ).toBe(201);
    expect(
      (await send(`/api/bot/channels/${general.id}/messages`, { text: "Hello all" })).status(),
    ).toBe(201);
    await expect(
      page.locator("li.message-item").filter({ hasText: "Hello all" }).locator(".message-head"),
    ).toContainText("DeploysBot");

    await page.goto(`${app.baseUrl}/channels/plans`);
    const row = page.locator("li.message-item").filter({ hasText: "Deploy done" });
    await expect(row.locator(".message-head")).toContainText("DeploysBot");
    await row.locator(".message-author").click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Copy handle" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Message" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await row.locator(".thread-count").click();
    await expect(
      page.getByTestId("thread-panel").locator("li.message-item").filter({ hasText: "All green" }),
    ).toContainText("DeploysBot");

    await page.goto(`${app.baseUrl}/dm/new`);
    const people = page.getByRole("region", { name: "Choose people" });
    await people.getByRole("combobox").click();
    await expect(people.getByRole("option", { name: /Alice Member/ })).toBeVisible();
    await expect(people.getByRole("option", { name: /Deploys/ })).toHaveCount(0);

    await page.goto(app.baseUrl);
    const inList = (await openChannelMembers(page))
      .getByRole("listitem")
      .filter({ hasText: "@deploys" });
    await expect(inList).toContainText("Reads messages that mention it, and its threads");
    dialog = await openBots(page);
    const readsAll = dialog.getByRole("checkbox", {
      name: "Deploys reads every message in its Channels",
    });
    await expect(readsAll).not.toBeChecked();
    await readsAll.check();
    await expect(dialog).toContainText("receives everything posted there");
    await expect(inList).toContainText("Reads every message here");
    await dialog.getByRole("button", { name: "Stop Deploys" }).click();
    await expect(dialog).toContainText(
      "Stop it? This is final. Its handle can't be used again, and its messages stay.",
    );
    await dialog.getByRole("button", { name: "Stop bot" }).click();
    await expect(dialog).toContainText("You have no bots.");
    expect(
      (await send(`/api/bot/channels/${channel.id}/messages`, { text: "Too late" })).status(),
    ).toBe(401);
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(
      page.locator("li.message-item").filter({ hasText: "Hello all" }),
    ).toBeVisible();
  });
});

test("a new key asks for the password and ends the old one", async ({ page, request }) => {
  await withApp(async (app) => {
    const { dana, channel } = await openPlans(page, app);
    const made = await dana.post("/api/bots", {
      json: { displayName: "Deploys", handle: "deploys", password: DANA.password },
    });
    const { bot, key } = made.json<BotKeyResponse>();
    await dana.post(`/api/channels/${channel.id}/members`, { json: { userId: bot.id } });

    const dialog = await openBots(page);
    await dialog.getByRole("button", { name: "New key for Deploys" }).click();
    const form = dialog.getByRole("form", { name: "New key for Deploys" });
    await form.getByRole("button", { name: "Make new key" }).click();
    await expect(form.getByRole("alert")).toHaveText("Password is required.");
    await form.getByLabel("Your password").fill(DANA.password);
    await form.getByRole("button", { name: "Make new key" }).click();
    const next = await dialog.getByRole("textbox", { name: "Key of Deploys" }).inputValue();
    expect(next).not.toBe(key);

    const path = `/api/bot/channels/${channel.id}/messages`;
    expect((await asBot(request, app, key)(path, { text: "Old" })).status()).toBe(401);
    expect((await asBot(request, app, next)(path, { text: "New" })).status()).toBe(201);
  });
});

test("a bot whose key never arrived is listed, and the code field stays while typing", async ({
  page,
}) => {
  await withApp(async (app) => {
    await openPlans(page, app);
    const dialog = await openBots(page);
    await dialog.getByLabel("Name", { exact: true }).fill("Deploys");
    await dialog.getByLabel("Handle").fill("deploys");
    await dialog.getByLabel("Your password").fill(DANA.password);
    // The server makes the bot, and its answer is lost.
    await page.route("**/api/bots", async (route) => {
      if (route.request().method() === "POST") {
        await route.fetch();
        await route.abort();
      } else {
        await route.continue();
      }
    });
    await dialog.getByRole("button", { name: "Make bot" }).click();
    await expect(dialog.getByRole("list", { name: "Your bots" })).toContainText("@deploys");
    await expect(dialog.getByRole("alert")).toBeVisible();

    // The server asks for a code that this device didn't know is needed.
    await page.route("**/api/bots/*/key", (route) =>
      route.fulfill({
        status: 403,
        json: { error: { code: "two_factor_wrong_code", message: "No", fields: { code: "No" } } },
      }),
    );
    await dialog.getByRole("button", { name: "New key for Deploys" }).click();
    const form = dialog.getByRole("form", { name: "New key for Deploys" });
    await form.getByLabel("Your password").fill(DANA.password);
    await form.getByRole("button", { name: "Make new key" }).click();
    const code = form.getByLabel(/^Code from the app/);
    await code.pressSequentially("123456");
    await expect(code).toHaveValue("123456");
  });
});

test("an Admin sees every bot and stops one, and a bot stays with its maker", async ({
  page,
  request,
}) => {
  await withApp(async (app) => {
    const { dana, alice } = await openPlans(page, app);
    const made = await alice.post("/api/bots", {
      json: { displayName: "Monitor", handle: "monitor", password: ALICE.password },
    });
    const { key } = made.json<BotKeyResponse>();
    await createChannel(dana, { slug: "leads", visibility: "private" });

    await page.goto(`${app.baseUrl}/channels/leads`);
    await waitForRealtimeConnected(page);
    const panel = await openChannelMembers(page);
    await panel.getByRole("combobox", { name: "Add a Member" }).fill("Monitor");
    await panel.getByRole("option", { name: /Monitor/ }).click();
    await panel.getByRole("button", { name: "Add to Channel" }).click();
    await expect(panel.getByRole("alert")).toHaveText("Its maker isn't in this Channel.");
    await expect(panel.getByRole("listitem")).toHaveCount(1);

    await page.goto(`${app.baseUrl}/admin/members`);
    const bots = page.getByRole("region", { name: "Bots" });
    await expect(bots.getByRole("listitem")).toContainText("@monitor · made by Alice Member");
    await bots.getByRole("button", { name: "Stop Monitor" }).click();
    await bots.getByRole("button", { name: "Stop bot" }).click();
    await expect(bots).toHaveCount(0);
    const stopped = await request.get(`${app.baseUrl}/api/bot/channels`, {
      headers: { authorization: `Bearer ${key}` },
    });
    expect(stopped.status()).toBe(401);
  });
});
